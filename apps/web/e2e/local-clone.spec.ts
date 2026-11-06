import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller, type Call } from "./helpers";

// TB-042 in the browser, on the shared local e2e server (`pnpm start` style: no desktop shell, so no folder picker).
// What this file proves: AC47 (typed path, no Choose folder), AC48 (labels, keyboard only, axe), AC13 and AC16 through the
// real server, AC37 in a real page, and AC42 (Add repository is unchanged). The e2e server has the machine's own PATH, so
// the git and ssh probes depend on the machine: the setup check answer is replaced where a test needs both found, and no
// test here clones. A clone with a fake ssh is the server tests' job (apps/server/src/local-clone.test.ts), and the native
// picker is the desktop e2e's (apps/desktop/e2e/local-clone.spec.ts).

const FOUND = { git: { found: true, version: "2.43.0" }, ssh: { found: true, version: "OpenSSH_9.6p1" }, host: null, folderPicker: false };
const root = realpathSync(mkdtempSync(join(tmpdir(), "tb-clone-e2e-")));

async function open(page: Page): Promise<Call> {
  await page.goto("/?token=" + TOKEN);
  return caller(page);
}

async function newProject(call: Call, label: string): Promise<string> {
  const project = (await call("POST", "/projects", { name: `Clone ${label} ${Date.now().toString(36)}` })) as { id: string };
  return project.id;
}

async function openForm(page: Page, id: string, setup: object | null = FOUND) {
  // Both probes answer found, whatever this machine has; null leaves the real server's answer.
  if (setup) await page.route("**/api/v1/git-setup*", (route) => route.fulfill({ json: setup }));
  await page.goto("/#/projects/" + id + "?tab=repositories");
  await page.getByRole("button", { name: "Clone from GitLab" }).click();
  const dialog = page.getByRole("dialog", { name: "Clone from GitLab" });
  await expect(dialog.getByRole("textbox", { name: "GitLab SSH address" })).toBeVisible();
  return dialog;
}

test("AC47: a plain browser shows a typed parent-folder field and no Choose folder button", async ({ page }) => {
  const call = await open(page);
  const id = await newProject(call, "browser");
  // The real server answers the setup check: no desktop shell, so no folder picker.
  const answer = page.waitForResponse((response) => response.url().includes("/api/v1/git-setup"));
  const dialog = await openForm(page, id, null);
  const setup = await (await answer).json();
  expect(setup.folderPicker).toBe(false);
  await expect(dialog.getByRole("textbox", { name: "Parent folder" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Choose folder" })).toHaveCount(0);
  await axe(page);
});

test("AC37: the form has the four text fields and no token, password or key field", async ({ page }) => {
  const call = await open(page);
  const dialog = await openForm(page, await newProject(call, "secret"));
  await expect(dialog.getByRole("textbox")).toHaveCount(4);
  await expect(dialog.locator('input[type="password"], input[type="file"]')).toHaveCount(0);
  for (const label of ["Name", "GitLab SSH address", "Parent folder", "Branch"]) await expect(dialog.getByRole("textbox", { name: label })).toBeVisible();
  await expect(dialog.getByLabel(/token|password|passphrase|private key|credential/i).and(page.locator("input, textarea, select"))).toHaveCount(0);
});

test("AC48, AC13, AC16: keyboard only, every field is labelled, refusals of the real server are announced and the dialog closes with Escape", async ({ page }) => {
  // TB-056: the (?) buttons sit in the tab order before each field (help.spec.ts, AC1); this test walks the fields, so help is off.
  await page.addInitScript(() => localStorage.setItem("test-bench-help", "off"));
  const call = await open(page);
  const id = await newProject(call, "keyboard");
  const dialog = await openForm(page, id);
  const url = dialog.getByRole("textbox", { name: "GitLab SSH address" });
  const parent = dialog.getByRole("textbox", { name: "Parent folder" });

  // Tab order: Name, address, parent, branch, then the buttons; Cancel is reachable and Clone is last.
  await dialog.getByRole("textbox", { name: "Name" }).focus();
  await page.keyboard.type("web");
  await page.keyboard.press("Tab");
  await expect(url).toBeFocused();
  await page.keyboard.type("https://gitlab.example.com/group/web.git");
  await page.keyboard.press("Tab");
  await expect(parent).toBeFocused();
  await page.keyboard.type(join(root, "parent"));
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("textbox", { name: "Branch" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "Clone" })).toBeFocused();

  // AC13: Enter on the button sends it; the real server refuses an https address with the fixed text, next to the address.
  await page.keyboard.press("Enter");
  await expect(dialog.getByText("Use the SSH address from GitLab's Clone button.")).toBeVisible();
  await expect(url).toHaveAttribute("aria-invalid", "true");
  await expect(dialog).toBeVisible();
  await axe(page);

  // AC16: a relative parent is refused next to the parent field (the address is fine now).
  await url.fill("git@gitlab.example.com:group/web.git");
  await parent.fill("relative/folder");
  await dialog.getByRole("textbox", { name: "Branch" }).focus();
  await page.keyboard.press("Enter");
  await expect(dialog.getByText("Enter a full path to a folder.")).toBeVisible();
  await expect(parent).toHaveAttribute("aria-invalid", "true");

  // The preview names the folder the clone would create.
  await parent.fill(join(root, "parent"));
  await expect(dialog.getByRole("status")).toHaveText("Test Bench creates " + join(root, "parent", "web"));

  // AC48: Escape closes the form; nothing was created.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(await call("GET", `/projects/${id}/repositories`)).toEqual([]);
});

test("AC42: Add repository still adds a hand-made folder, with no clone state", async ({ page }) => {
  const call = await open(page);
  const id = await newProject(call, "hand");
  await page.goto("/#/projects/" + id + "?tab=repositories");
  await page.getByRole("button", { name: "Add repository" }).click();
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  await dialog.getByRole("textbox", { name: "Name" }).fill("hand-made");
  await dialog.getByRole("textbox", { name: "Location" }).fill(join(root, "hand-made"));
  await dialog.getByRole("button", { name: "Add repository" }).click();
  const row = page.getByRole("row", { name: /hand-made/ });
  await expect(row).toBeVisible();
  await expect(row.getByText(/^(Cloning|Cloned|Failed|Cancelled)$/)).toHaveCount(0);
  const rows = (await call("GET", `/projects/${id}/repositories`)) as Array<Record<string, unknown>>;
  expect(rows).toHaveLength(1);
  expect("clone" in rows[0]!).toBe(false);
});
