import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { api, cleanup, dashboard, launch, newScratch } from "./fixtures/launch";

// TB-042 criteria 44, 45 and 47 (desktop): the native folder dialog of the clone form. The dialog is replaced through the
// module object in the main process (`dialog.showOpenDialog`, as `stubDialogs` does for message boxes), so no native window
// opens and no clone starts: these tests only fill and keep the parent field. Cloning itself is proven by the server tests
// (apps/server/src/local-clone.test.ts). Opt-in suite, run by `pnpm test:e2e:desktop` and the CI job desktop-e2e.

let scratch = "";
test.beforeEach(async () => {
  scratch = await newScratch();
});
test.afterEach(async () => {
  await cleanup(scratch);
});

/** Replaces `dialog.showOpenDialog`: records its options and answers `result` (changeable with `answerPicker`). */
async function stubPicker(app: ElectronApplication, result: { canceled: boolean; filePaths: string[] }) {
  await app.evaluate(({ dialog }, result) => {
    const g = globalThis as any;
    g.__pickerOptions = [];
    g.__pickerResult = result;
    (dialog as any).showOpenDialog = async (...args: any[]) => {
      g.__pickerOptions.push(args[args.length - 1]);
      return g.__pickerResult;
    };
  }, result);
}

const answerPicker = (app: ElectronApplication, result: { canceled: boolean; filePaths: string[] }) =>
  app.evaluate((_, result) => void ((globalThis as any).__pickerResult = result), result);

const pickerCalls = (app: ElectronApplication): Promise<Array<Record<string, unknown>>> => app.evaluate(() => (globalThis as any).__pickerOptions ?? []);

/** Opens the clone form of a new project. The machine's git and ssh may be missing (CI image): the page is told they are found, the folder picker answer stays the real server's. */
async function openForm(page: Page): Promise<ReturnType<Page["getByRole"]>> {
  const project = await api(page, "POST", "/projects", { name: "Clone desktop " + Date.now().toString(36) });
  expect(project.status).toBe(201);
  await page.route("**/api/v1/git-setup*", async (route) => {
    const real = await route.fetch();
    const body = await real.json();
    await route.fulfill({ response: real, json: { ...body, git: { found: true, version: "2.43.0" }, ssh: { found: true, version: "OpenSSH_9.6p1" } } });
  });
  await page.evaluate((hash) => (location.hash = hash), `#/projects/${project.body.id}?tab=repositories`);
  await page.getByRole("button", { name: "Clone from GitLab" }).click();
  const dialog = page.getByRole("dialog", { name: "Clone from GitLab" });
  await expect(dialog.getByRole("textbox", { name: "GitLab SSH address" })).toBeVisible();
  return dialog;
}

test("AC47: the desktop app's clone form has the Choose folder button and the typed field too", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  const dialog = await openForm(page);
  await expect(dialog.getByRole("button", { name: "Choose folder" })).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Parent folder" })).toBeVisible();
  expect((await api(page, "GET", "/git-setup")).body.folderPicker).toBe(true);
});

test("AC44: Choose folder opens the native folder dialog and the chosen path fills the parent field", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  const chosen = join(scratch, "chosen-parent");
  mkdirSync(chosen);
  await stubPicker(app, { canceled: false, filePaths: [chosen] });
  const dialog = await openForm(page);
  await dialog.getByRole("button", { name: "Choose folder" }).click();
  await expect(dialog.getByRole("textbox", { name: "Parent folder" })).toHaveValue(chosen);
  const calls = await pickerCalls(app);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.properties).toEqual(expect.arrayContaining(["openDirectory"]));
  expect(calls[0]!.title).toBe("Choose the parent folder");
  // A second choice replaces the value.
  const other = join(scratch, "other-parent");
  mkdirSync(other);
  await answerPicker(app, { canceled: false, filePaths: [other] });
  await dialog.getByRole("button", { name: "Choose folder" }).click();
  await expect(dialog.getByRole("textbox", { name: "Parent folder" })).toHaveValue(other);
  // With an address typed, the preview names the folder the clone would create.
  await dialog.getByRole("textbox", { name: "GitLab SSH address" }).fill("git@gitlab.example.com:group/web.git");
  await expect(dialog.getByRole("status")).toContainText("Test Bench creates " + other);
});

test("AC45: cancelling the folder dialog keeps the field's value and sends no clone request", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  await stubPicker(app, { canceled: true, filePaths: [] });
  const dialog = await openForm(page);
  const cloneRequests: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/clone$/.test(request.url())) cloneRequests.push(request.url());
  });
  const parent = dialog.getByRole("textbox", { name: "Parent folder" });
  await parent.fill("/typed/before/the/dialog");
  await dialog.getByRole("button", { name: "Choose folder" }).click();
  await expect.poll(async () => (await pickerCalls(app)).length, { message: "the dialog opened", timeout: 30_000 }).toBe(1);
  await expect(parent).toHaveValue("/typed/before/the/dialog");
  // The same when the dialog answers an empty list without the cancelled flag.
  await answerPicker(app, { canceled: false, filePaths: [] });
  await dialog.getByRole("button", { name: "Choose folder" }).click();
  await expect.poll(async () => (await pickerCalls(app)).length, { message: "the dialog opened again", timeout: 30_000 }).toBe(2);
  await expect(parent).toHaveValue("/typed/before/the/dialog");
  expect(cloneRequests).toEqual([]);
  await expect(dialog.getByRole("button", { name: "Choose folder" })).toBeEnabled();
});
