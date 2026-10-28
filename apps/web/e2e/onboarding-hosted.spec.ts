import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { type FakeLauncher, startFakeLauncher } from "./fake-launcher";
import { axe, caller } from "./helpers";

// TB-002 on its own hosted server with a fresh data directory. The tests run in order: the first ones see an
// untouched instance, later ones add data through the API, so the checklist moves from 0 of 6 to all done.
const PORT = 4401;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const TEMPORARY = "onboarding temporary password";
const OWN = "onboarding own password";
const TITLES = ["Add accounts and roles", "Create a project", "Connect the repository", "Add an environment", "Add a suite", "Create a CI upload token"];
const LINKS = ["Open Settings", "Go to Projects", "Open Repositories", "Open Environments", "Open Run suites", "Open Integrations"];

test.describe.configure({ mode: "serial" });

let server: ChildProcess;
// TB-003: the instance asks the `runner` service which folders exist; this one answers from a script.
let fake: FakeLauncher;
let admin: Page;
let call: ReturnType<typeof caller>;
let project = "";
let accountsReady = false;

async function signIn(page: Page, username: string, password: string) {
  await page.goto(ORIGIN + "/");
  await page.getByRole("textbox", { name: "Username" }).fill(username);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

async function changePassword(page: Page, current: string) {
  await page.getByLabel("Current password").fill(current);
  await page.getByLabel("New password", { exact: true }).fill(OWN);
  await page.getByLabel("Repeat new password").fill(OWN);
  await page.getByRole("button", { name: "Change password" }).click();
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  const scratch = mkdtempSync(join(tmpdir(), "tb-web-onboarding-hosted-"));
  writeFileSync(join(scratch, "admin_password"), TEMPORARY + "\n");
  fake = await startFakeLauncher(join(scratch, "r.sock"), join(scratch, "data"));
  server = spawn(
    process.execPath,
    ["../server/src/main.ts", "--port", String(PORT), "--data-dir", join(scratch, "data"), "--insecure-memory-key",
      "--run-socket", fake.socket, "--git-hosts", "gitlab.example.com",
      "--public-origin", "https://bench.example.test", "--bootstrap-admin", "admin", "--bootstrap-password-file", join(scratch, "admin_password")],
    { stdio: "ignore" },
  );
  await expect.poll(() => fetch(ORIGIN + "/healthz").then((r) => r.status, () => 0), { timeout: 20_000 }).toBe(200);
  admin = await browser.newPage();
  await signIn(admin, "admin", TEMPORARY);
  await changePassword(admin, TEMPORARY);
  await expect(admin.getByRole("button", { name: "Administrator" })).toBeVisible();
  call = caller(admin);
});

test.afterAll(async () => {
  await admin?.close();
  server?.kill();
  await fake?.close();
});

/** A fresh session for one account; `requests` collects every request from the first page load on. */
async function as(browser: Browser, username: string, requests: string[] = [], width = 1440, height = 900) {
  const context = await browser.newContext({ viewport: { width, height } });
  context.on("request", (request) => requests.push(request.method() + " " + new URL(request.url()).pathname));
  const page = await context.newPage();
  await signIn(page, username, OWN);
  const fresh = page.getByRole("alert");
  const app = page.getByRole("button", { name: /^Project:/ });
  await expect(fresh.or(app)).toBeVisible();
  if (await fresh.isVisible()) {
    await signIn(page, username, TEMPORARY);
    await changePassword(page, TEMPORARY);
  }
  await expect(app).toBeVisible();
  return page;
}

const go = async (page: Page, hash: string) => {
  await page.goto(`${ORIGIN}/#/${hash}`);
  await expect(page.locator("main h1:visible")).toHaveCount(1);
};

/** Loads Overview from scratch so the checklist reads the data again. */
const overview = async (page: Page) => {
  await go(page, "overview");
  await page.reload();
  await expect(page.locator("main h1:visible")).toHaveText("Overview");
};

const checklist = (page: Page) => page.locator("main section").filter({ has: page.getByRole("heading", { level: 2, name: "Set up this instance" }) });
const steps = (page: Page) => checklist(page).getByRole("listitem");

/** Presses Tab from the top of the page until every named link has had the focus (or 80 presses). */
async function tabReaches(page: Page, names: string[]) {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const seen = new Set<string>();
  for (let press = 0; press < 80 && seen.size < names.length; press++) {
    await page.keyboard.press("Tab");
    const name = await page.evaluate(() => (document.activeElement?.textContent ?? "").replace(/\s+/g, " ").trim());
    if (names.includes(name)) seen.add(name);
  }
  expect([...seen].sort()).toEqual([...names].sort());
}

/** Lead, Viewer and an external account on the project, plus an account with no project. Once; not part of the first checks. */
async function accounts() {
  if (accountsReady) return;
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const username of ["lead.one", "viewer.one", "loner"]) await call("POST", "/users", { username, password: TEMPORARY });
  await call("POST", "/users", { username: "client.qa", password: TEMPORARY, kind: "external", expiresAt: week });
  for (const [username, roleId] of [["lead.one", "lead"], ["viewer.one", "viewer"], ["client.qa", "viewer"]]) await call("PUT", `/projects/${project}/members`, { username, roleId });
  accountsReady = true;
}

test("AC1, AC24: a fresh instance shows the checklist to the admin: 0 of 6, 'Create a project' with a link to Projects, axe clean, links reachable by Tab", async ({ browser }) => {
  const page = await as(browser, "admin");
  await go(page, "overview");
  const panel = checklist(page);
  await expect(page.getByRole("heading", { level: 2, name: "Set up this instance" })).toBeVisible();
  await expect(panel.getByText("0 of 6 done")).toBeVisible();
  await expect(steps(page)).toHaveCount(6);
  await expect(steps(page).nth(1)).toContainText("Create a project");
  await expect(steps(page).nth(1).getByRole("link", { name: "Go to Projects" })).toHaveAttribute("href", "#/projects");
  await expect(page.locator("main").getByText(/No project yet/)).toHaveCount(0);
  await axe(page);
  await tabReaches(page, ["Open Settings", "Go to Projects"]);
  await page.context().close();
});

test("AC2, AC3, AC24: with a project the six steps are listed in order, 'Create a project' is done, every link is reachable by Tab", async ({ browser }) => {
  project = ((await call("POST", "/projects", { name: "Shop" })) as { id: string }).id;
  const page = await as(browser, "admin");
  await overview(page);
  await expect(steps(page)).toHaveCount(6);
  for (const [index, title] of TITLES.entries()) await expect(steps(page).nth(index), title).toContainText(title);
  await expect(steps(page).nth(1)).toContainText("Done");
  await expect(steps(page).nth(0)).toContainText("To do");
  await expect(steps(page).nth(2)).toContainText("To do");
  await expect(checklist(page).getByText("1 of 6 done")).toBeVisible();
  for (const [index, name] of LINKS.entries()) await expect(steps(page).nth(index).getByRole("link", { name }), name).toBeVisible();
  await axe(page);
  await tabReaches(page, LINKS);
  await page.context().close();
});

test("AC6: each link lands on its page and tab", async ({ browser }) => {
  const page = await as(browser, "admin");
  await overview(page);
  const open = async (name: string) => {
    await go(page, "overview");
    await steps(page).getByRole("link", { name }).click();
  };
  await open("Open Settings");
  await expect(page).toHaveURL(`${ORIGIN}/#/settings`);
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  await open("Go to Projects");
  await expect(page).toHaveURL(`${ORIGIN}/#/projects`);
  await expect(page.getByRole("heading", { level: 1, name: "Projects" })).toBeVisible();
  for (const [link, tab] of [["Open Repositories", "Repositories"], ["Open Environments", "Environments"], ["Open Integrations", "Integrations"]]) {
    await open(link!);
    await expect(page).toHaveURL(new RegExp(`/#/projects/${project}\\?tab=${tab!.toLowerCase()}$`));
    await expect(page.getByRole("tab", { name: tab!, selected: true })).toBeVisible();
  }
  await open("Open Run suites");
  await expect(page).toHaveURL(`${ORIGIN}/#/run`);
  await expect(page.getByRole("heading", { level: 1, name: "Run suites" })).toBeVisible();
  await page.context().close();
});

test("AC3, AC7: each step turns done from its data; all six collapse to one line that opens, closes and is collapsed again after a reload", async ({ browser }) => {
  const page = await as(browser, "admin");
  const state = async (index: number, text: "Done" | "To do") => expect(steps(page).nth(index)).toContainText(text);

  await call("POST", "/users", { username: "helper", password: TEMPORARY });
  await overview(page);
  await state(0, "Done");

  // TB-003 AC73: a location under /data/repos is not enough; the runner service must see the folder.
  const repository = (await call("POST", `/projects/${project}/repositories`, { name: "web", location: "/data/repos/web" })) as { id: string };
  await overview(page);
  await state(2, "To do");
  fake.repositories.set("web", { origin: null, managed: false });
  await overview(page);
  await state(2, "Done");
  // ... and not when the runner service cannot be asked.
  fake.down = true;
  await overview(page);
  await state(2, "To do");
  fake.down = false;
  await overview(page);
  await state(2, "Done");

  await state(3, "To do");
  await call("POST", `/projects/${project}/environments`, { name: "staging", baseUrl: "https://staging.example.test", allowedOrigins: [] });
  await overview(page);
  await state(3, "Done");

  await state(4, "To do");
  await call("POST", `/projects/${project}/suites`, { name: "Unit", kind: "vitest", repositoryId: repository.id });
  await overview(page);
  await state(4, "Done");

  await state(5, "To do");
  await call("POST", `/projects/${project}/ingest-tokens`, { name: "CI" });
  await overview(page);

  const panel = checklist(page);
  await expect(panel.getByText("6 of 6 done")).toBeVisible();
  await expect(panel.getByText("Every step is done.")).toBeVisible();
  await expect(steps(page)).toHaveCount(0);
  const show = panel.getByRole("button", { name: "Show steps" });
  await expect(show).toHaveAttribute("aria-expanded", "false");
  await show.click();
  await expect(steps(page)).toHaveCount(6);
  const hide = panel.getByRole("button", { name: "Hide steps" });
  await expect(hide).toHaveAttribute("aria-expanded", "true");
  await hide.click();
  await expect(steps(page)).toHaveCount(0);
  await show.click();
  await expect(steps(page)).toHaveCount(6);
  await axe(page);

  await page.reload();
  await expect(checklist(page).getByRole("button", { name: "Show steps" })).toBeVisible();
  await expect(steps(page)).toHaveCount(0);
  await page.context().close();
});

test("AC14, TB-003 AC69: the Add repository dialog opens on Connect GitLab; Already on the VM shows the hosted Location hint", async ({ browser }) => {
  const page = await as(browser, "admin");
  await go(page, `projects/${project}?tab=repositories`);
  await page.getByRole("button", { name: "Add repository" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("radio", { name: "Connect GitLab" })).toBeChecked();
  await expect(dialog.getByLabel("Read-only token")).toHaveAttribute("type", "password");
  await dialog.getByRole("radio", { name: "Already on the VM" }).check();
  await expect(dialog).toContainText("/data/repos/<name> on this instance, prepared on the VM. https URLs and other paths do not run suites here. Never include a token.");
  await expect(dialog).not.toContainText("Absolute local path");
  await page.context().close();
});

test("AC17, AC19: a Lead sees the hosted CI how-to and a command that starts from this page's origin", async ({ browser }) => {
  await accounts();
  const page = await as(browser, "lead.one");
  await go(page, `projects/${project}?tab=integrations`);
  await expect(page.getByRole("tab", { name: "Integrations", selected: true })).toBeVisible();
  const panel = page.locator("main section").filter({ has: page.getByRole("heading", { name: "CI uploads" }) });
  await expect(panel).toContainText("this instance");
  await expect(panel).not.toContainText("this computer");
  await expect(panel).toContainText("TEST_BENCH_TOKEN");
  await expect(panel).toContainText("masked variable");
  await expect(panel.getByRole("listitem")).toHaveCount(4);
  await expect(panel.getByLabel("Upload command")).toContainText(`"${ORIGIN}/api/v1/ingest?label=Pipeline"`);
  await expect(panel).toContainText("suiteId");
  await page.context().close();
});

for (const username of ["viewer.one", "client.qa"])
  test(`AC10, AC12, AC20: ${username} on a project with suites and no runs: no checklist, no Run suites link in main, Run history and Test cases links, no Integrations tab`, async ({ browser }) => {
    await accounts();
    const page = await as(browser, username);
    await go(page, "overview");
    const main = page.locator("main");
    await expect(main.getByText("No runs yet. Runs are started by someone with permission to run suites.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Set up this instance" })).toHaveCount(0);
    await expect(main.getByRole("link", { name: /Run suites/ })).toHaveCount(0);
    await expect(main.getByRole("button", { name: /Run suites/ })).toHaveCount(0);
    await expect(main.getByRole("link", { name: "Run history" })).toHaveAttribute("href", "#/history");
    await expect(main.getByRole("link", { name: "Test cases" })).toHaveAttribute("href", "#/cases");
    if (username === "client.qa") expect(await main.innerText()).not.toMatch(/repositor|token|member|\/data\/repos/i);
    await go(page, `projects/${project}`);
    await expect(page.getByRole("tab", { name: "Environments" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Integrations" })).toHaveCount(0);
    await expect(page.getByText("CI uploads")).toHaveCount(0);
    await page.context().close();
  });

test("AC13: Lead, Viewer, an external account and an account with no project ask for no admin-only data from Overview", async ({ browser }) => {
  await accounts();
  for (const username of ["lead.one", "viewer.one", "client.qa", "loner"]) {
    const requests: string[] = [];
    const page = await as(browser, username, requests);
    await go(page, "overview");
    const main = page.locator("main");
    // Wait for what the account's Overview ends up showing, so the page's requests have been sent.
    if (username === "loner") await expect(main.getByText("No project yet. Ask an admin to add you to one.")).toBeVisible();
    else await expect(main.getByRole("heading", { name: "Needs attention" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Set up this instance" })).toHaveCount(0);
    expect(requests.filter((request) => /\/api\/v1\/users$/.test(request)), username + " users").toEqual([]);
    expect(requests.filter((request) => /\/ingest-tokens$/.test(request)), username + " ingest-tokens").toEqual([]);
    if (username === "client.qa") expect(requests.filter((request) => /\/repositories$/.test(request)), username + " repositories").toEqual([]);
    await page.context().close();
  }
});

test("AC8: an account with no project gets the sentence and no link or button in the block", async ({ browser }) => {
  await accounts();
  const page = await as(browser, "loner");
  await go(page, "overview");
  const main = page.locator("main");
  await expect(main.getByText("No project yet. Ask an admin to add you to one.")).toBeVisible();
  await expect(main.getByRole("link")).toHaveCount(0);
  await expect(main.getByRole("button")).toHaveCount(0);
  await page.context().close();
});
