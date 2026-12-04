import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { activeTree, api, cleanup, dashboard, dialogsIn, exitWithin, launch, newScratch, requestQuit, seedActiveRun, serverProcesses, stubDialogs } from "./fixtures/launch";

// TB-051 slice a, criterion 23 in the desktop shell: closing the window or quitting while a manual cycle has unsaved marks
// asks "Leave anyway?" (Leave / Stay, default Stay). The native boxes are replaced as in desktop.spec.ts (stubDialogs), with a
// log file in the scratch folder: a confirmed Leave ends the app within moments, and a poll of the app's own list then fails
// with "Target page, context or browser has been closed" (the flake of these tests in CI). The file outlives the app.
const LEAVE = /unsaved results in a manual cycle/;

let scratch = "";
test.beforeEach(async () => {
  scratch = await newScratch();
});
test.afterEach(async () => {
  await cleanup(scratch);
});

/** Playwright also sees the page's beforeunload prompt; the shell answers it first (will-prevent-unload), so its own dismissal may find no dialog. */
const ignorePrompt = (page: Page) => page.on("dialog", (prompt) => void prompt.dismiss().catch(() => undefined));

/** A project with one two-step case and an open cycle; returns the cycle's address. */
async function seedCycle(page: Page, projectId?: string) {
  const project = projectId ?? (await api(page, "POST", "/projects", { name: "Leave project" })).body.id;
  const made = await api(page, "POST", `/projects/${project}/cases`, {
    key: "LV01",
    title: "Leave case",
    status: "ready",
    steps: [{ action: "LV01 action 1", expected: "ok" }, { action: "LV01 action 2", expected: "ok" }],
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const cycle = await api(page, "POST", `/projects/${project}/cycles`, { name: "Leave cycle", filter: {} });
  expect(cycle.status, JSON.stringify(cycle.body)).toBe(201);
  return cycle.body.id as string;
}

const markP = (page: Page) => page.getByRole("radiogroup", { name: "Status, step 1" }).getByRole("radio", { name: "P", exact: true });

/** Opens the cycle in the window; with `mark` the first step is marked passed and stays unsaved. */
async function openCycle(page: Page, cycle: string, mark: boolean) {
  await page.evaluate((id) => (location.hash = "#/manual/" + id), cycle);
  await expect(page.getByRole("region", { name: "Case LV01" })).toBeVisible();
  if (mark) {
    // A click on the title and a key press are the user activation that a beforeunload prompt needs; the title takes the keys to the page.
    await page.getByRole("heading", { level: 2, name: "Leave case" }).click();
    await page.keyboard.press("p");
    await expect(markP(page)).toBeChecked();
    await expect(page.getByText("1 unsaved")).toBeVisible();
  }
}

test("AC23: unsaved marks and a close or quit show Leave / Stay; Stay keeps the window, the server and the mark; Leave quits", async () => {
  const { app, dataDir } = await launch(scratch);
  const log = join(scratch, "dialogs.log");
  const page = await dashboard(app);
  ignorePrompt(page);
  const cycle = await seedCycle(page);
  await openCycle(page, cycle, true);
  await stubDialogs(app, "decline", log);

  for (const [how, count] of [["window", 1], ["app", 2]] as const) {
    await requestQuit(app, how);
    await expect.poll(async () => (await dialogsIn(log)).length, { message: `the question after a ${how} quit` }).toBe(count);
    const asked = (await dialogsIn(log))[count - 1];
    expect(JSON.stringify(asked)).toMatch(LEAVE);
    expect(asked.buttons).toEqual(["Leave", "Stay"]);
    expect(asked.defaultId, "the default is Stay").toBe(1);
    expect(app.process().exitCode).toBeNull();
    expect(app.windows().some((window) => window.url().startsWith("http")), "the dashboard window is still open").toBe(true);
    expect(await serverProcesses(dataDir), "the server runs on").toHaveLength(1);
    expect((await api(page, "GET", "/projects")).status).toBe(200);
    await expect(markP(page)).toBeChecked();
    await expect(page.getByText("1 unsaved")).toBeVisible();
  }

  await stubDialogs(app, "confirm", log);
  const done = exitWithin(app);
  await requestQuit(app, "window");
  await expect.poll(async () => (await dialogsIn(log)).length, { message: "the question again" }).toBe(3);
  await done;
  expect(await serverProcesses(dataDir), "the server is gone after Leave").toEqual([]);
});

test("AC23: with no unsaved mark, closing or quitting asks nothing", async () => {
  const { app, dataDir } = await launch(scratch);
  const log = join(scratch, "dialogs.log");
  const page = await dashboard(app);
  ignorePrompt(page);
  const cycle = await seedCycle(page);
  await openCycle(page, cycle, false);
  // Any box would be declined, and a declined box would keep the app open: the exit proves none was shown.
  await stubDialogs(app, "decline", log);
  const done = exitWithin(app);
  await requestQuit(app, "window");
  await done;
  expect(await dialogsIn(log)).toEqual([]);
  expect(await serverProcesses(dataDir)).toEqual([]);
});

test("AC23: with a run active and an unsaved mark, the stop confirmation comes first, then Leave / Stay", async () => {
  test.setTimeout(240_000);
  const { app } = await launch(scratch);
  const log = join(scratch, "dialogs.log");
  const page = await dashboard(app);
  ignorePrompt(page);
  const seed = await seedActiveRun(page, scratch, "Leave run");
  const tree = await activeTree(seed);
  expect(tree.worker).toBeGreaterThan(0);
  const cycle = await seedCycle(page, seed.projectId);
  await openCycle(page, cycle, true);

  // Declining the stop confirmation ends the quit: the Leave question never comes.
  await stubDialogs(app, "decline", log);
  await requestQuit(app);
  await expect.poll(async () => (await dialogsIn(log)).length, { message: "the stop confirmation" }).toBe(1);
  expect(JSON.stringify((await dialogsIn(log))[0])).toContain(seed.suiteName);
  expect(JSON.stringify((await dialogsIn(log))[0])).not.toMatch(LEAVE);
  expect(app.process().exitCode).toBeNull();
  await expect(markP(page)).toBeChecked();

  // Confirming it brings the Leave question; Leave then quits.
  await stubDialogs(app, "confirm", log);
  const done = exitWithin(app, 90_000);
  await requestQuit(app);
  await expect.poll(async () => (await dialogsIn(log)).length, { message: "both questions again" }).toBe(3);
  const all = (await dialogsIn(log)).map((options) => JSON.stringify(options));
  expect(all[1]).toContain(seed.suiteName);
  expect(all[2]).toMatch(LEAVE);
  await done;
});

