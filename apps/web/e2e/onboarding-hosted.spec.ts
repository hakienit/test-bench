import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { type FakeLauncher, startFakeLauncher } from "./fake-launcher";
import { axe, caller } from "./helpers";

// TB-002 on its own hosted server with a fresh data directory, moved to TB-057's "Getting started" panel (eleven items for the
// admin, "N of 10", the collapse after "Run it once") and extended with the hosted criteria 14 to 16, 19 and 36. The tests run in
// order: the first ones see an untouched instance, later ones add data through the API, so the panel moves from 0 of 10 to collapsed.
const PORT = 4401;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const TEMPORARY = "onboarding temporary password";
const OWN = "onboarding own password";
const TITLES = [
  "Create a project", "Add an environment", "Add a repository", "Add a suite", "Run it once", "Write a case by hand", "Load a requirements document", "Run a manual cycle",
  "Add accounts and roles", "Create a CI upload token", "Verify an AI engine",
];
const LINKS = [
  "Open Projects", "Open Environments", "Open Repositories", "Open Run suites", "Start a run", "Open Test cases", "Open Requirement documents", "Open Manual QC",
  "Open Settings", "Open Integrations", "Open AI workbench",
];
const MEMBER_TITLES = ["Run it once", "Write a case by hand", "Load a requirements document", "Run a manual cycle"];
const JUNIT = '<testsuite><testcase name="L01 sign in" time="2"/><testcase name="L02 sign out"/></testsuite>';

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
  fake = await startFakeLauncher(join(scratch, "data"));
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

const main = (page: Page) => page.locator("main");
const panelHeading = (page: Page) => page.getByRole("heading", { level: 2, name: /^Getting started/ });
const checklist = (page: Page) => page.locator("main section").filter({ has: panelHeading(page) });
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

/** Lead, Member, Viewer, a suites-only role and an external account on the project, plus an account with no project. Once; not part of the first checks. */
async function accounts() {
  if (accountsReady) return;
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const username of ["lead.one", "member.one", "suite.only", "viewer.one", "loner"]) await call("POST", "/users", { username, password: TEMPORARY });
  await call("POST", "/users", { username: "client.qa", password: TEMPORARY, kind: "external", expiresAt: week });
  const suitesOnly = (await call("POST", "/roles", { name: "Suites only", permissions: ["suites.manage"] })) as { id: string };
  for (const [username, roleId] of [["lead.one", "lead"], ["member.one", "member"], ["suite.only", suitesOnly.id], ["viewer.one", "viewer"], ["client.qa", "viewer"]])
    await call("PUT", `/projects/${project}/members`, { username, roleId });
  accountsReady = true;
}

test("AC1, AC14, AC24, AC36: a fresh instance shows the panel to the admin: 0 of 10, 'Create a project' with a link to Projects and 'Open Settings' on accounts and no link on the items that need a project, axe clean, no sample button", async ({ browser }) => {
  const page = await as(browser, "admin");
  await go(page, "overview");
  const panel = checklist(page);
  await expect(page.getByRole("heading", { level: 2, name: "Getting started", exact: true })).toBeVisible();
  await expect(panel.getByText("0 of 10 done")).toBeVisible();
  await expect(steps(page)).toHaveCount(11);
  await expect(steps(page).nth(0)).toContainText("Create a project");
  await expect(steps(page).nth(0).getByRole("link", { name: "Open Projects" })).toHaveAttribute("href", "#/projects");
  await expect(steps(page).nth(8).getByRole("link", { name: "Open Settings" })).toHaveAttribute("href", "#/settings");
  for (const index of [1, 2, 3, 4, 5, 6, 7, 9, 10]) await expect(steps(page).nth(index).getByRole("link"), TITLES[index]).toHaveCount(0);
  await expect(page.locator("main").getByText(/No project yet/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Try the sample project" })).toHaveCount(0);
  await axe(page);
  await tabReaches(page, ["Open Projects", "Open Settings"]);
  await page.context().close();
});

test("AC2, AC3, AC14, AC24: with a project the eleven items are listed in order, 'Create a project' is done, 'Next' is on 'Add an environment', every link is reachable by Tab", async ({ browser }) => {
  project = ((await call("POST", "/projects", { name: "Shop" })) as { id: string }).id;
  const page = await as(browser, "admin");
  await overview(page);
  await expect(steps(page)).toHaveCount(11);
  for (const [index, title] of TITLES.entries()) await expect(steps(page).nth(index), title).toContainText(title);
  await expect(steps(page).nth(0)).toContainText("Done");
  await expect(steps(page).nth(1)).toContainText("To do");
  await expect(steps(page).nth(1)).toContainText("Next");
  await expect(steps(page).nth(2)).toContainText("To do");
  await expect(steps(page).nth(10)).toContainText("Optional");
  await expect(checklist(page).getByText("1 of 10 done")).toBeVisible();
  for (const [index, name] of LINKS.entries()) await expect(steps(page).nth(index).getByRole("link", { name }), name).toBeVisible();
  await axe(page);
  await tabReaches(page, LINKS);
  await page.context().close();
});

test("AC6, AC8: each link lands on a page with its own heading, and a tab link on that tab; none falls back to Overview", async ({ browser }) => {
  const page = await as(browser, "admin");
  await overview(page);
  const open = async (name: string) => {
    await go(page, "overview");
    await steps(page).getByRole("link", { name, exact: true }).click();
  };
  for (const [link, hash, heading] of [
    ["Open Settings", "settings", "Settings"],
    ["Open Projects", "projects", "Projects"],
    ["Open Run suites", "run", "Run suites"],
    ["Start a run", "run", "Run suites"],
    ["Open Test cases", "cases", "Test cases"],
    ["Open Requirement documents", "documents", "Requirement documents"],
    ["Open Manual QC", "manual", "Manual QC"],
    ["Open AI workbench", "ai/new", "AI workbench"],
  ] as const) {
    await open(link);
    await expect(page, link).toHaveURL(`${ORIGIN}/#/${hash}`);
    await expect(page.getByRole("heading", { level: 1, name: heading, exact: true }), link).toBeVisible();
  }
  for (const [link, tab] of [["Open Repositories", "Repositories"], ["Open Environments", "Environments"], ["Open Integrations", "Integrations"]]) {
    await open(link!);
    await expect(page).toHaveURL(new RegExp(`/#/projects/${project}\\?tab=${tab!.toLowerCase()}$`));
    await expect(page.getByRole("tab", { name: tab!, selected: true })).toBeVisible();
  }
  await page.context().close();
});

test("AC3, AC7, AC12: each item turns done from its data; after 'Run it once' the panel is one line that opens, closes and is collapsed again after a reload", async ({ browser }) => {
  const page = await as(browser, "admin");
  const state = async (index: number, text: "Done" | "To do") => expect(steps(page).nth(index)).toContainText(text);

  await call("POST", "/users", { username: "helper", password: TEMPORARY });
  await overview(page);
  await state(0, "Done");
  await state(8, "Done");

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

  await state(1, "To do");
  await call("POST", `/projects/${project}/environments`, { name: "staging", baseUrl: "https://staging.example.test", allowedOrigins: [] });
  await overview(page);
  await state(1, "Done");

  await state(3, "To do");
  await call("POST", `/projects/${project}/suites`, { name: "Unit", kind: "vitest", repositoryId: repository.id });
  await overview(page);
  await state(3, "Done");

  await state(9, "To do");
  await call("POST", `/projects/${project}/ingest-tokens`, { name: "CI" });
  await overview(page);
  await state(9, "Done");
  // Still open: "Run it once" is to do, whatever else is done; there is no Show steps.
  await state(4, "To do");
  await expect(page.getByRole("button", { name: "Show steps" })).toHaveCount(0);

  // A second project gets a finished run (the CI upload path), a case and a cycle, so the first project keeps its empty runs for the tests below.
  const second = ((await call("POST", "/projects", { name: "Done once" })) as { id: string }).id;
  const { token } = (await call("POST", `/projects/${second}/ingest-tokens`, { name: "CI" })) as { token: string };
  await call("POST", `/projects/${second}/cases`, { key: "ONB-1", title: "Onboarding case", status: "ready", steps: [{ action: "Open", expected: "Opens" }] });
  await call("POST", `/projects/${second}/cycles`, { name: "Round", filter: {} });
  const upload = await fetch(`${ORIGIN}/api/v1/ingest?label=Pipeline`, { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" }, body: JUNIT });
  expect(upload.status).toBe(201);
  await page.evaluate((id) => localStorage.setItem("test-bench-project", id), second);
  await overview(page);
  // Done: the project, the run, the case, the cycle, the accounts (helper) and the token: one line "Getting started: 6 of 10 done".
  const collapsed = page.getByRole("heading", { level: 2, name: "Getting started: 6 of 10 done" });
  await expect(collapsed).toBeVisible();
  const panel = checklist(page);
  await expect(steps(page)).toHaveCount(0);
  const show = panel.getByRole("button", { name: "Show steps" });
  await expect(show).toHaveAttribute("aria-expanded", "false");
  await show.click();
  await expect(steps(page)).toHaveCount(11);
  await state(4, "Done");
  const hide = panel.getByRole("button", { name: "Hide steps" });
  await expect(hide).toHaveAttribute("aria-expanded", "true");
  await axe(page);
  await hide.click();
  await expect(steps(page)).toHaveCount(0);
  await panel.getByRole("button", { name: "Show steps" }).click();
  await expect(steps(page)).toHaveCount(11);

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
  await expect(dialog.getByLabel("Read-only token", { exact: true })).toHaveAttribute("type", "password");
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
  await expect(panel.getByLabel("Upload command", { exact: true })).toContainText(`"${ORIGIN}/api/v1/ingest?label=Pipeline"`);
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
    await expect(panelHeading(page)).toHaveCount(0);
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

// TB-002 AC13 kept: no /users for a non-admin, /ingest-tokens only with integrations.manage, nothing for an external account.
// Superseded by TB-057: a Lead and a Member now have a panel (and its reads); a Viewer, an external account and an account with no project do not.
test("AC13, AC17, AC18: a Viewer, an external account and an account with no project get no panel and ask for no panel data; a Lead asks for the CI tokens and never /users", async ({ browser }) => {
  await accounts();
  for (const username of ["lead.one", "viewer.one", "client.qa", "loner"]) {
    const requests: string[] = [];
    const page = await as(browser, username, requests);
    await go(page, "overview");
    const main = page.locator("main");
    // Wait for what the account's Overview ends up showing, so the page's requests have been sent.
    if (username === "loner") await expect(main.getByText("No project yet. Ask an admin to add you to one.")).toBeVisible();
    else await expect(main.getByRole("heading", { name: "Needs attention" })).toBeVisible();
    if (username === "lead.one") {
      await expect(panelHeading(page)).toBeVisible();
      await expect(steps(page)).toHaveCount(8);
      await expect(steps(page).filter({ hasText: "Add accounts and roles" })).toHaveCount(0);
      await expect.poll(() => requests.filter((request) => /\/ingest-tokens$/.test(request)).length, { timeout: 10_000, message: "the Lead panel asks for the CI tokens (the page mounts again when the address changes from / to #/overview, so twice is fine)" }).toBeGreaterThanOrEqual(1);
    } else {
      await expect(panelHeading(page)).toHaveCount(0);
      expect(requests.filter((request) => /\/ingest-tokens$/.test(request)), username + " ingest-tokens").toEqual([]);
    }
    expect(requests.filter((request) => /\/api\/v1\/users$/.test(request)), username + " users").toEqual([]);
    if (username !== "lead.one") expect(requests.filter((request) => /\/(repositories|documents)$|agent\/providers/.test(request)), username + " repositories, documents, providers").toEqual([]);
    await page.context().close();
  }
});

test("AC15: a Member with the default role sees only 'Run it once', 'Write a case by hand', 'Load a requirements document' and 'Run a manual cycle'", async ({ browser }) => {
  await accounts();
  const page = await as(browser, "member.one");
  await go(page, "overview");
  await expect(panelHeading(page)).toBeVisible();
  await expect(steps(page)).toHaveCount(4);
  for (const [index, title] of MEMBER_TITLES.entries()) await expect(steps(page).nth(index), title).toContainText(title);
  await expect(main(page).getByRole("link", { name: /^Open (Environments|Repositories|Integrations|Settings)$/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Try the sample project" })).toHaveCount(0);
  await axe(page);
  await page.context().close();
});

test("AC16: an account whose custom role holds only suites.manage sees only 'Add a suite'", async ({ browser }) => {
  await accounts();
  const page = await as(browser, "suite.only");
  await go(page, "overview");
  await expect(panelHeading(page)).toBeVisible();
  // The project already has a suite, so the one counted item is done and the panel is the collapsed line (criterion 12): open it.
  await expect(page.getByRole("heading", { level: 2, name: "Getting started: 1 of 1 done" })).toBeVisible();
  await checklist(page).getByRole("button", { name: "Show steps" }).click();
  await expect(steps(page)).toHaveCount(1);
  await expect(steps(page).first()).toContainText("Add a suite");
  await page.context().close();
});

test("AC19: two accounts in one browser: the first hides the panel, the second signs in and still sees it, and the first still has it hidden", async ({ browser }) => {
  await accounts();
  const page = await as(browser, "member.one");
  await go(page, "overview");
  await expect(panelHeading(page)).toBeVisible();
  await checklist(page).getByRole("button", { name: "Hide", exact: true }).click();
  await expect(panelHeading(page)).toHaveCount(0);
  expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("test-bench-start")).length)).toBe(1);
  expect(await page.evaluate(() => localStorage.getItem("test-bench-start")), "the local key is not used on a hosted instance").toBeNull();

  // The same browser (same storage): another account signs in.
  await page.context().clearCookies();
  await signIn(page, "suite.only", OWN);
  await expect(page.getByRole("button", { name: /^Project:/ })).toBeVisible();
  await go(page, "overview");
  await expect(panelHeading(page)).toBeVisible();
  await checklist(page).getByRole("button", { name: "Show steps" }).click();
  await expect(steps(page)).toHaveCount(1);

  await page.context().clearCookies();
  await signIn(page, "member.one", OWN);
  await expect(page.getByRole("button", { name: /^Project:/ })).toBeVisible();
  await go(page, "overview");
  await expect(page.getByRole("heading", { level: 2, name: "Needs attention" })).toBeVisible();
  await expect(panelHeading(page)).toHaveCount(0);
  await page.context().close();
});

test("AC36: hosted: POST /api/v1/sample-project answers 404 for an admin and for a Member, and no page offers the sample button", async ({ browser }) => {
  await accounts();
  const post = (page: Page) => page.evaluate(async () => (await fetch("/api/v1/sample-project", { method: "POST" })).status);
  expect(await post(admin)).toBe(404);
  const page = await as(browser, "member.one");
  expect(await post(page)).toBe(404);
  await go(page, "help");
  await expect(page.getByRole("heading", { level: 1, name: "Help" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Try the sample project" })).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 2, name: "Sample project" })).toHaveCount(0);
  await page.context().close();
  const projects = (await call("GET", "/projects")) as Array<{ name: string; sample?: boolean }>;
  expect(projects.filter((item) => item.sample || /^Sample project/.test(item.name))).toEqual([]);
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
