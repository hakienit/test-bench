import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { type FakeLauncher, full, resultLine, startFakeLauncher } from "./fake-launcher";
import { axe, caller, setProject } from "./helpers";

// TB-004: "Update now", the update before a run and branch change, on a hosted server of its own with a fake
// `runner` service (fake-launcher.ts). No real git or container is involved. A run reaches the fake only up to its
// update and install: the suite step ends `tool-not-installed` on this host (no /data/repos). Criterion numbers are
// the ticket's. The token and its user name are canaries: no page text or response body may hold them.
const PORT = 4403;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const TEMPORARY = "update temporary password";
const OWN = "update own password";
const TOKEN = ["glpat", "canary-e2e-update-77c1d2e8-do-not-leak"].join("-");
const USERNAME = "gitlab+deploy-token-e2e-update-3315";
const ADDRESS = "https://gitlab.example.com/group/";
const A1 = "a1a1a1a1a1a1";
const B2 = "b2b2b2b2b2b2";
const C3 = "c3c3c3c3c3c3";

test.describe.configure({ mode: "serial" });

let server: ChildProcess;
let fake: FakeLauncher;
let admin: Page;
let call: ReturnType<typeof caller>;
let project = "";
let counter = 0;
const bodies: string[] = [];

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
  const scratch = mkdtempSync(join(tmpdir(), "tb-web-run-update-hosted-"));
  writeFileSync(join(scratch, "admin_password"), TEMPORARY + "\n");
  fake = await startFakeLauncher(join(scratch, "data"));
  server = spawn(
    process.execPath,
    ["../server/src/main.ts", "--port", String(PORT), "--data-dir", join(scratch, "data"), "--insecure-memory-key",
      "--public-origin", "https://bench.example.test", "--bootstrap-admin", "admin", "--bootstrap-password-file", join(scratch, "admin_password"),
      "--run-socket", fake.socket, "--git-hosts", "gitlab.example.com"],
    { stdio: "ignore" },
  );
  await expect.poll(() => fetch(ORIGIN + "/healthz").then((r) => r.status, () => 0), { timeout: 20_000 }).toBe(200);
  admin = await browser.newPage();
  await signIn(admin, "admin", TEMPORARY);
  await changePassword(admin, TEMPORARY);
  await expect(admin.getByRole("button", { name: "Administrator" })).toBeVisible();
  call = caller(admin);
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const username of ["lead.one", "viewer.one"]) await call("POST", "/users", { username, password: TEMPORARY });
  await call("POST", "/users", { username: "client.qa", password: TEMPORARY, kind: "external", expiresAt: week });
  project = ((await call("POST", "/projects", { name: "Shop", lead: "lead.one" })) as { id: string }).id;
  for (const username of ["viewer.one", "client.qa"]) await call("PUT", `/projects/${project}/members`, { username, roleId: "viewer" });
});

test.afterAll(async () => {
  await admin?.close();
  server?.kill();
  await fake?.close();
});

test.beforeEach(() => {
  fake.reset(true);
});

/** A fresh session for one account; every response body is kept for the "no secret anywhere" check. */
async function as(browser: Browser, username: string) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await setProject(page, project);
  page.on("response", (response) => void response.text().then((text) => bodies.push(text), () => {}));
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

const open = async (page: Page) => {
  await page.goto(`${ORIGIN}/#/projects/${project}?tab=repositories`);
  await expect(page.getByRole("tab", { name: "Repositories", selected: true })).toBeVisible();
};
/** Waits until the run is over, so it is in the Finished lists when they load. */
const ended = (id: string) =>
  expect.poll(async () => ((await call("GET", `/runs/${id}`)) as { status: string }).status, { timeout: 30_000 }).toMatch(/^(passed|failed|error|cancelled)$/);
const row = (page: Page, name: string) => page.getByRole("row", { name: new RegExp(name) });

interface Repository {
  id: string;
  name: string;
  git: { state: string; dependencies: string; commit?: string } | null;
}
const repositories = async () => (await call("GET", `/projects/${project}/repositories`)) as Repository[];

/** A connected repository through the API, cloned and installed at `commit`; the fake's record is emptied afterwards. */
async function connected(commit = A1, branch?: string) {
  counter++;
  const web = { name: "upd" + counter, folder: "upd" + counter };
  fake.script("clone", { lines: [resultLine(branch ?? "main", full(commit))] });
  await call("POST", `/projects/${project}/repositories/connect`, { ...web, url: `${ADDRESS}${web.folder}.git`, token: TOKEN, tokenUsername: USERNAME, ...(branch ? { branch } : {}) });
  await expect
    .poll(async () => (await repositories()).find((item) => item.name === web.name)?.git?.dependencies, { timeout: 20_000 })
    .toBe("installed");
  fake.requests.length = 0;
  const id = (await repositories()).find((item) => item.name === web.name)!.id;
  const suite = ((await call("POST", `/projects/${project}/suites`, { name: "suite-" + web.name, kind: "vitest", repositoryId: id })) as { id: string }).id;
  return { ...web, id, suite };
}

test("AC23, AC27, AC65: a Lead presses Update now: the row reads Updating from GitLab with its buttons disabled, then Up to date with the new commit and the age", async ({ browser }) => {
  const web = await connected();
  const page = await as(browser, "lead.one");
  await open(page);
  const mine = row(page, web.name);
  await expect(mine).toContainText(`main at ${A1}`);
  const gate = fake.gate();
  fake.script("update", { lines: [resultLine("main", full(B2), false)], hold: gate });
  const button = mine.getByRole("button", { name: `Update now ${web.name}` });
  await button.click();
  await expect(mine).toContainText("Updating from GitLab");
  await expect(button).toBeDisabled();
  await expect(mine.getByRole("button", { name: `Change ${web.name}` })).toBeDisabled();
  gate.open();
  await expect(mine).toContainText("Up to date", { timeout: 20_000 });
  await expect(mine).toContainText(`main at ${B2}, updated just now`);
  await expect(button).toBeEnabled();
  const [job] = fake.jobs("update");
  expect(job!.body!.base).toBe(full(A1));
  expect(job!.env).toEqual({ TB_GIT_TOKEN: TOKEN, TB_GIT_USERNAME: USERNAME });
  expect(job!.raw).not.toContain(TOKEN);
  expect(job!.raw).not.toContain(USERNAME);
  await expect(page.locator("body")).not.toContainText(TOKEN);
  await expect(page.locator("body")).not.toContainText(USERNAME);
  await page.context().close();
});

test("AC44, AC65: while another job holds the one slot Update now reads Waiting for another job with its button disabled, then it goes on", async ({ browser }) => {
  const web = await connected();
  const page = await as(browser, "lead.one");
  await open(page);
  const slot = fake.gate();
  fake.script("clone", { lines: [resultLine("main", full(C3))], hold: slot });
  await call("POST", `/projects/${project}/repositories/connect`, { name: "holder" + counter, folder: "holder" + counter, url: `${ADDRESS}holder${counter}.git`, token: TOKEN });
  await slot.reached;
  fake.script("update", { lines: [resultLine("main", full(B2), false)] });
  await row(page, web.name).getByRole("button", { name: `Update now ${web.name}` }).click();
  await expect(row(page, web.name)).toContainText("Waiting for another job");
  await expect(row(page, web.name).getByRole("button", { name: `Update now ${web.name}` })).toBeDisabled();
  slot.open();
  await expect(row(page, web.name)).toContainText(`main at ${B2}`, { timeout: 30_000 });
  await page.context().close();
});

test("AC8, AC9, AC49, AC12: an update that fails before a run: the run page reads Waiting for another job, then Updating code, then the warning with the reason and the commit; the Finished row warns too", async ({ browser }) => {
  const web = await connected();
  const slot = fake.gate();
  fake.script("clone", { lines: [resultLine("main", full(C3))], hold: slot });
  await call("POST", `/projects/${project}/repositories/connect`, { name: "holder" + counter, folder: "holder" + counter, url: `${ADDRESS}holder${counter}.git`, token: TOKEN });
  await slot.reached;
  const updating = fake.gate();
  fake.script("update", { exit: 13, hold: updating });
  const run = (await call("POST", `/suites/${web.suite}/runs`, {})) as { id: string };
  const page = await as(browser, "lead.one");
  await page.goto(`${ORIGIN}/#/runs/${run.id}`);
  await expect(page.getByText(/^Waiting for another job.* Test Bench updates the code from GitLab before the run starts\.$/)).toBeVisible();
  slot.open();
  await expect(page.getByText("Updating code", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("Updating code from GitLab.")).toBeVisible();
  updating.open();
  const warning = page.getByText(/^Ran on older code because the update failed\./);
  await expect(warning).toBeVisible({ timeout: 30_000 });
  await expect(warning).toContainText("GitLab could not be reached from this instance.");
  await expect(page.getByText(`Commit ${A1}`)).toBeVisible();
  await axe(page);
  // The Live runs list: the warning is a text line in the run's row.
  await ended(run.id);
  await page.goto(`${ORIGIN}/#/runs`);
  const finished = page.getByRole("table", { name: "Finished runs" }).getByRole("row", { name: new RegExp("#" + run.id.slice(-4)) });
  await expect(finished).toContainText("Ran on older code because the update failed");
  // The repository stays on the old commit, failed with its reason, and Update now is still offered (AC12).
  await open(page);
  await expect(row(page, web.name)).toContainText("Failed");
  await expect(row(page, web.name)).toContainText(`Still on main at ${A1}`);
  await expect(row(page, web.name).getByRole("button", { name: `Update now ${web.name}` })).toBeEnabled();
  await axe(page);
  await page.context().close();
});

test("AC1, AC10: a run whose update works shows the new commit and no warning; AC11: the earlier run keeps its warning", async ({ browser }) => {
  const web = await connected();
  const page = await as(browser, "lead.one");
  fake.script("update", { exit: 13 });
  const first = (await call("POST", `/suites/${web.suite}/runs`, {})) as { id: string };
  await page.goto(`${ORIGIN}/#/runs/${first.id}`);
  await expect(page.getByText(/^Ran on older code because the update failed\./)).toBeVisible({ timeout: 30_000 });
  fake.script("update", { lines: [resultLine("main", full(B2), false)] });
  const second = (await call("POST", `/suites/${web.suite}/runs`, {})) as { id: string };
  await page.goto(`${ORIGIN}/#/runs/${second.id}`);
  await expect(page.getByText(`Commit ${B2}`)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(`Commit ${full(B2)}`)).toHaveCount(0);
  await expect(page.getByText(/older code/)).toHaveCount(0);
  // AC11: the run list holds the same 12 characters, never the full id.
  await ended(second.id);
  const listed = (await call("GET", `/runs?projectId=${project}&limit=200`)) as { items?: Array<{ id: string; code?: { commit?: string } }> } | Array<{ id: string; code?: { commit?: string } }>;
  expect((Array.isArray(listed) ? listed : listed.items!).find((item) => item.id === second.id)?.code?.commit).toBe(B2);
  await page.goto(`${ORIGIN}/#/runs/${first.id}`);
  await expect(page.getByText(/^Ran on older code because the update failed\./)).toBeVisible();
  await page.context().close();
});

test("AC43, AC6: dependencies that failed to install and a failed update: both warnings show on the run page, in words; axe passes", async ({ browser }) => {
  const web = await connected();
  const page = await as(browser, "lead.one");
  // An update that changes a lockfile and an install that fails: dependencies end failed, the code stays ready.
  fake.script("update", { lines: [resultLine("main", full(B2), true)] });
  fake.script("install", { exit: 1, lines: [["stderr", "ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE\n"]] });
  await open(page);
  await row(page, web.name).getByRole("button", { name: `Update now ${web.name}` }).click();
  await expect(row(page, web.name)).toContainText("Install failed.", { timeout: 30_000 });
  fake.script("update", { exit: 10 });
  const run = (await call("POST", `/suites/${web.suite}/runs`, {})) as { id: string };
  await page.goto(`${ORIGIN}/#/runs/${run.id}`);
  const older = page.getByText(/^Ran on older code because the update failed\./);
  await expect(older).toBeVisible({ timeout: 30_000 });
  await expect(older).toContainText("GitLab refused the token user name and token");
  await expect(page.getByText(/^Ran with dependencies that failed to install\./)).toContainText("Install failed.");
  await axe(page);
  await ended(run.id);
  await page.goto(`${ORIGIN}/#/history`);
  const listed = page.getByRole("table", { name: "Finished runs" }).getByRole("row", { name: new RegExp("#" + run.id.slice(-4)) });
  await expect(listed).toContainText("Ran on older code because the update failed");
  await expect(listed).toContainText("Ran with dependencies that failed to install");
  await page.context().close();
});

test("AC35, AC36, AC68: a branch saved alone in the Change dialog updates the code: the row ends '<branch> at <commit>'", async ({ browser }) => {
  const web = await connected(A1, "main");
  const page = await as(browser, "lead.one");
  await open(page);
  await row(page, web.name).getByRole("button", { name: `Change ${web.name}` }).click();
  const dialog = page.getByRole("dialog", { name: `Change GitLab connection of ${web.name}` });
  await expect(dialog).toContainText("Saving another branch updates the code to it.");
  await expect(dialog).not.toContainText("Changes only together with a new address");
  fake.script("update", { lines: [resultLine("staging", full(C3), false)] });
  const field = dialog.getByLabel("Branch", { exact: true });
  await expect(field).toHaveValue("main");
  await field.fill("staging");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeHidden();
  await expect(row(page, web.name)).toContainText(`staging at ${C3}`, { timeout: 30_000 });
  const [job] = fake.jobs("update");
  expect([job!.body!.branch, job!.body!.base]).toEqual(["staging", full(A1)]);
  // A branch that does not exist: the update fails, the page keeps the previous branch and commit.
  fake.script("update", { exit: 12 });
  await row(page, web.name).getByRole("button", { name: `Change ${web.name}` }).click();
  const again = page.getByRole("dialog", { name: `Change GitLab connection of ${web.name}` });
  await again.getByLabel("Branch", { exact: true }).fill("missing");
  await again.getByRole("button", { name: "Save" }).click();
  await expect(row(page, web.name)).toContainText("The branch does not exist in GitLab.", { timeout: 30_000 });
  await expect(row(page, web.name)).toContainText(`Still on staging at ${C3}`);
  await page.context().close();
});

test("AC66, AC64: a Viewer reads the failed update as text with no address, commit, output or button; an external account sees the state only", async ({ browser }) => {
  const web = await connected();
  fake.script("update", { exit: 10, lines: [["stderr", `fatal: unable to access 'https://${USERNAME}:${TOKEN}@gitlab.example.com/group/x.git/'\n`], ["stderr", "fatal: Authentication failed\n"]] });
  const lead = await as(browser, "lead.one");
  await open(lead);
  await row(lead, web.name).getByRole("button", { name: `Update now ${web.name}` }).click();
  await expect(row(lead, web.name)).toContainText("Failed", { timeout: 30_000 });
  await row(lead, web.name).getByText("Output (last 50 lines)").click();
  await expect(row(lead, web.name).getByRole("region", { name: "Output" })).toContainText("fatal: Authentication failed");
  await expect(row(lead, web.name).getByRole("region", { name: "Output" })).not.toContainText(TOKEN);
  await expect(row(lead, web.name).getByRole("region", { name: "Output" })).not.toContainText(USERNAME);

  const viewer = await as(browser, "viewer.one");
  await open(viewer);
  const mine = row(viewer, web.name);
  await expect(mine).toContainText("Failed");
  await expect(mine).toContainText(/Still on the code updated/);
  await expect(mine).not.toContainText("Output");
  await expect(mine).not.toContainText(A1);
  await expect(mine).not.toContainText(ADDRESS);
  await expect(mine.getByRole("button")).toHaveCount(0);
  await expect(viewer.getByRole("button", { name: /Update now/ })).toHaveCount(0);
  await viewer.context().close();

  const external = await as(browser, "client.qa");
  await open(external);
  await expect(external.getByRole("row", { name: /Repository 1/ })).toBeVisible();
  const text = await external.locator("main").innerText();
  for (const secret of [web.name, A1, "gitlab.example.com", "/data/repos", "Still on", "Output", TOKEN, USERNAME]) expect(text, secret).not.toContain(secret);
  await expect(external.getByRole("button", { name: /Update now|Try again|Change|Connect|Add repository/ })).toHaveCount(0);
  await lead.context().close();
  await external.context().close();
});

test("AC66: a Viewer reads a run's update warning but not its commit", async ({ browser }) => {
  const web = await connected();
  fake.script("update", { exit: 13 });
  const run = (await call("POST", `/suites/${web.suite}/runs`, {})) as { id: string };
  const viewer = await as(browser, "viewer.one");
  await viewer.goto(`${ORIGIN}/#/runs/${run.id}`);
  await expect(viewer.getByText(/^Ran on older code because the update failed\./)).toBeVisible({ timeout: 30_000 });
  await expect(viewer.getByText(/^Commit /)).toHaveCount(0);
  await expect(viewer.locator("body")).not.toContainText(A1);
  await viewer.context().close();
});

test("TB-004: nothing the pages received held the token or the user name", () => {
  expect(bodies.length).toBeGreaterThan(20);
  expect(bodies.filter((text) => text.includes(TOKEN) || text.includes(USERNAME) || text.includes(Buffer.from(`${USERNAME}:${TOKEN}`).toString("base64")))).toEqual([]);
});
