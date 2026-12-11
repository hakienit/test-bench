import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller, setProject, type Call } from "./helpers";

// TB-074 in the browser, on the shared local e2e server (no desktop shell, so no folder picker): the dialog flow with the
// real server (criteria 41-45), the keyboard path and axe at WCAG 2.2 AA (48), the Getting started link before and Done
// after (46, 47). Nothing here installs or runs the generated tests: that is packages/runners (AC50-AC54).

const root = realpathSync(mkdtempSync(join(tmpdir(), "tb-074-e2e-")));
const FILES = ["lighthouserc.js", "package.json", "playwright.config.ts", "tests/smoke.spec.ts"];
let counter = 0;

async function open(page: Page): Promise<Call> {
  await page.goto("/?token=" + TOKEN);
  return caller(page);
}

/** A project with one environment and an empty parent folder of its own. */
async function seed(call: Call, production = false) {
  const n = `${Date.now().toString(36)}${counter++}`;
  const project = (await call("POST", "/projects", { name: "Starter " + n })) as { id: string };
  const env = (await call("POST", `/projects/${project.id}/environments`, { name: "staging-" + n, baseUrl: "https://example.com/app/", allowedOrigins: [], production })) as { id: string; name: string };
  const parent = join(root, "p" + n);
  mkdirSync(parent);
  return { id: project.id, env, parent, target: join(parent, "starter") };
}

async function openDialog(page: Page, id: string, envName: string) {
  await page.goto("/#/projects/" + id + "?tab=environments");
  await page.getByRole("button", { name: "Create starter tests for " + envName }).click();
  const dialog = page.getByRole("dialog", { name: "Create starter tests" });
  await expect(dialog.getByRole("textbox", { name: "Folder" })).toBeVisible();
  return dialog;
}

const filesIn = (folder: string) => readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(folder.length + 1).replaceAll("\\", "/")).sort();
const panel = (page: Page) => page.locator("main section").filter({ has: page.getByRole("heading", { level: 2, name: /^Getting started/ }) });
const step = (page: Page, title: string) => panel(page).getByRole("listitem").filter({ hasText: title });

test("AC41, AC43, AC45: the dialog lists what it writes, refuses a non-empty folder next to the field, writes the four files and shows the install command", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const call = await open(page);
  const { id, env, parent, target } = await seed(call);
  const dialog = await openDialog(page, id, env.name);
  await expect(dialog.getByRole("button", { name: "Choose folder" })).toHaveCount(0);
  await expect(dialog.getByText("Test Bench writes these files and nothing else. It does not install anything and does not contact your site.")).toBeVisible();
  for (const file of ["package.json", "playwright.config.ts", "tests/smoke.spec.ts", "lighthouserc.js"]) await expect(dialog.getByText(file, { exact: true })).toBeVisible();
  await expect(dialog.getByText("Smoke · " + env.name)).toBeVisible();
  await expect(dialog.getByText("Lighthouse · " + env.name)).toBeVisible();
  await expect(dialog.getByText("This environment is marked Production.")).toHaveCount(0);
  await axe(page);

  // AC43 with the real server: a folder holding a file is refused next to the field, the typed path stays and nothing is added.
  const full = join(parent, "full");
  mkdirSync(full);
  writeFileSync(join(full, "notes.txt"), "mine");
  const folder = dialog.getByRole("textbox", { name: "Folder" });
  await folder.fill(full);
  await dialog.getByRole("button", { name: "Create" }).click();
  await expect(dialog.getByRole("alert")).toHaveCount(1);
  await expect(dialog.getByRole("alert")).toContainText(/not empty/i);
  await expect(folder).toHaveValue(full);
  await expect(folder).toHaveAttribute("aria-invalid", "true");
  expect(readdirSync(full)).toEqual(["notes.txt"]);
  expect(await call("GET", `/projects/${id}/repositories`)).toEqual([]);
  await axe(page);

  // Success: four files, the result heading takes focus, the command is shown and copied.
  await folder.fill(target);
  await dialog.getByRole("button", { name: "Create" }).click();
  const heading = dialog.getByRole("heading", { name: "Starter tests created" });
  await expect(heading).toBeFocused();
  expect(filesIn(target)).toEqual(FILES);
  await expect(dialog.getByText(target, { exact: true })).toBeVisible();
  await expect(dialog.locator("code", { hasText: /^npm install$/ })).toBeVisible();
  await expect(dialog.getByText("Needs Node.js 22 or later. Open a terminal in this folder (on Windows: Command Prompt) and run:")).toBeVisible();
  await expect(dialog.getByText("Test Bench does not run it.", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Both suites use the Google Chrome installed on this computer.")).toBeVisible();
  await expect(dialog.getByRole("link", { name: "Open Run suites" })).toHaveAttribute("href", "#/run");
  await dialog.getByRole("button", { name: "Copy command" }).click();
  await expect(dialog.getByRole("status")).toHaveText("Copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("npm install");
  await axe(page);
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toBeHidden();

  // The records exist: one repository at the folder, two suites bound to the environment.
  const repositories = (await call("GET", `/projects/${id}/repositories`)) as Array<{ name: string; location: string }>;
  expect(repositories.map((r) => [r.name, r.location])).toEqual([["Starter tests · " + env.name, target]]);
  const suites = (await call("GET", `/projects/${id}/suites`)) as Array<{ name: string; kind: string; environmentId: string }>;
  expect(suites.map((s) => [s.name, s.kind, s.environmentId]).sort()).toEqual([["Lighthouse · " + env.name, "lighthouse", env.id], ["Smoke · " + env.name, "playwright", env.id]]);
  // A node_modules or lock file would mean something was installed.
  expect(readdirSync(target).sort()).toEqual(["lighthouserc.js", "package.json", "playwright.config.ts", "tests"]);
});

test("AC42: a Production environment shows the Production sentence and the dialog is still free of violations", async ({ page }) => {
  const call = await open(page);
  const { id, env } = await seed(call, true);
  const dialog = await openDialog(page, id, env.name);
  await expect(dialog.getByText("This environment is marked Production. The tests only open pages; starting them still asks you to confirm.")).toBeVisible();
  await axe(page);
});

test("AC48: keyboard only: the row button opens the dialog, Tab reaches the field, Cancel and Create in order, Enter in the field creates, and Escape closes the form", async ({ page }) => {
  // TB-056: the (?) buttons sit in the tab order before each field; this test walks the fields, so help is off.
  await page.addInitScript(() => localStorage.setItem("test-bench-help", "off"));
  const call = await open(page);
  const { id, env, target } = await seed(call);
  await page.goto("/#/projects/" + id + "?tab=environments");
  const row = page.getByRole("button", { name: "Create starter tests for " + env.name });
  await row.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Create starter tests" });
  const folder = dialog.getByRole("textbox", { name: "Folder" });
  await expect(folder).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "Create" })).toBeFocused();
  // A relative path is refused and announced.
  await folder.focus();
  await page.keyboard.type("relative/folder");
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(folder).toHaveValue("relative/folder");
  // Escape closes; nothing was created.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(existsSync(target)).toBe(false);
  // Opened again, the full path and Enter create the files. After the dialog closes the table moves the focus to the row (react-aria
  // table behaviour, TB-090): wait for that, then put the focus on the button, or the row takes it back after the Enter is sent.
  await expect(page.getByRole("row").filter({ has: row }), "the table settles the focus on the row").toBeFocused();
  await row.focus();
  await page.keyboard.press("Enter");
  await expect(folder).toBeFocused();
  await page.keyboard.type(target);
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("heading", { name: "Starter tests created" })).toBeFocused();
  expect(filesIn(target)).toEqual(FILES);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("AC46, AC47: Getting started offers 'No test code? Create starter tests' for a project with an environment and no repository; after the action the repository and suite steps read Done", async ({ page }) => {
  const call = await open(page);
  const { id, env, target } = await seed(call);
  await setProject(page, id);
  // A hash change alone would not run the init script again: reload so the app starts with this project.
  await page.goto("/#/overview");
  await page.reload();
  await expect(panel(page)).toBeVisible();
  // The environment step settles first: the link shows only once it reads Done.
  await expect(step(page, "Add an environment").getByText("Done")).toBeVisible();
  const link = step(page, "Add a repository").getByRole("link", { name: "No test code? Create starter tests" });
  await expect(link).toHaveAttribute("href", `#/projects/${id}?tab=environments`);
  await expect(step(page, "Add a repository").getByText("To do")).toBeVisible();
  await expect(step(page, "Add a suite").getByText("To do")).toBeVisible();

  // The link leads to the Environments tab, where the dialog does the work.
  await link.click();
  await expect(page.getByRole("tab", { name: "Environments", selected: true })).toBeVisible();
  await page.getByRole("button", { name: "Create starter tests for " + env.name }).click();
  const dialog = page.getByRole("dialog", { name: "Create starter tests" });
  await dialog.getByRole("textbox", { name: "Folder" }).fill(target);
  await dialog.getByRole("button", { name: "Create" }).click();
  await expect(dialog.getByRole("heading", { name: "Starter tests created" })).toBeVisible();
  await dialog.getByRole("button", { name: "Done" }).click();

  await page.goto("/#/overview");
  await expect(step(page, "Add a repository").getByText("Done")).toBeVisible();
  await expect(step(page, "Add a suite").getByText("Done")).toBeVisible();
  // With a repository the link is gone.
  await expect(page.getByRole("link", { name: "No test code? Create starter tests" })).toHaveCount(0);
});

test("AC46: with no environment there is no starter-tests link on Getting started", async ({ page }) => {
  const call = await open(page);
  const project = (await call("POST", "/projects", { name: "Bare " + Date.now().toString(36) })) as { id: string };
  await setProject(page, project.id);
  await page.goto("/#/overview");
  await page.reload();
  await expect(page.getByRole("button", { name: /^Project: Bare / })).toBeVisible();
  await expect(step(page, "Add an environment").getByText("To do")).toBeVisible();
  await expect(page.getByRole("link", { name: "No test code? Create starter tests" })).toHaveCount(0);
});

test("AC48, round 2: pressing Create with a bad folder announces the alert tied to the field, focus returns to Create, and Escape closes the dialog", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("test-bench-help", "off"));
  const call = await open(page);
  const { id, env, parent } = await seed(call);
  const dialog = await openDialog(page, id, env.name);
  const folder = dialog.getByRole("textbox", { name: "Folder" });
  await expect(folder).not.toHaveAttribute("placeholder", /.+/);
  const full = join(parent, "full");
  mkdirSync(full);
  writeFileSync(join(full, "notes.txt"), "mine");
  await folder.fill(full);
  await dialog.getByRole("button", { name: "Create" }).click();
  const alert = dialog.getByRole("alert");
  await expect(alert).toHaveText("This folder is not empty, or other accounts can write to it. Choose a new or empty folder only you can write to.");
  const alertId = await alert.getAttribute("id");
  expect(alertId).toBeTruthy();
  expect((await folder.getAttribute("aria-describedby")) ?? "").toContain(alertId!);
  // The button was disabled while the request ran, which drops the focus to the page; it comes back to Create.
  await expect(dialog.getByRole("button", { name: "Create" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(readdirSync(full)).toEqual(["notes.txt"]);
});
