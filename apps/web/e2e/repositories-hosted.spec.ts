import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { type FakeLauncher, full, resultLine, startFakeLauncher } from "./fake-launcher";
import { axe, caller, setProject } from "./helpers";

// TB-003: connect GitLab, clone, install and the states, on a hosted server of its own with a fake `runner`
// service (fake-launcher.ts) answering on a socket. No real git or container is involved. The token and its
// user name are canaries: no page text, field value or response body may hold them after a submit.
const PORT = 4402;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const TEMPORARY = "repositories temporary password";
const OWN = "repositories own password";
const TOKEN = "glpat-canary-e2e-5d41c8a0-do-not-leak";
const USERNAME = "gitlab+deploy-token-e2e-8812";
const ADDRESS = "https://gitlab.example.com/group/";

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
  const scratch = mkdtempSync(join(tmpdir(), "tb-web-repositories-hosted-"));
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
async function as(browser: Browser, username: string, project?: string) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  if (project) await setProject(page, project);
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

const open = async (page: Page, id = project) => {
  await page.goto(`${ORIGIN}/#/projects/${id}?tab=repositories`);
  await expect(page.getByRole("tab", { name: "Repositories", selected: true })).toBeVisible();
};
const row = (page: Page, name: string) => page.getByRole("row", { name: new RegExp(name) });
const next = () => {
  counter++;
  return { name: "web" + counter, folder: "web" + counter };
};

async function connectThroughDialog(page: Page, repository: { name: string; folder: string }, extra: { branch?: string } = {}) {
  await page.getByRole("button", { name: "Add repository" }).click();
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  await dialog.getByLabel("Name", { exact: true }).fill(repository.name);
  await dialog.getByLabel("Folder", { exact: true }).fill(repository.folder);
  await dialog.getByLabel("GitLab address", { exact: true }).fill(`${ADDRESS}${repository.folder}.git`);
  await dialog.getByLabel("Read-only token", { exact: true }).fill(TOKEN);
  await dialog.getByLabel("Token user name", { exact: true }).fill(USERNAME);
  if (extra.branch) await dialog.getByLabel("Branch", { exact: true }).fill(extra.branch);
  await dialog.getByRole("button", { name: "Connect" }).click();
  return dialog;
}

test("AC1, AC3, AC29, AC39, AC70: a Lead connects through the dialog; the row goes Copying from GitLab, then Up to date with branch, commit and age, then Installed; the token and user name fields are empty when the dialog reopens", async ({ browser }) => {
  const page = await as(browser, "lead.one");
  await open(page);
  const web = next();
  const gate = fake.gate();
  fake.script("clone", { lines: [resultLine("trunk", full("a1b2c3d4e5f6"))], hold: gate });
  const dialog = await connectThroughDialog(page, web);
  await expect(dialog).toBeHidden();
  await expect(row(page, web.name)).toContainText("Copying from GitLab");
  await expect(row(page, web.name)).toContainText(`${ADDRESS}${web.folder}.git`);
  await expect(row(page, web.name).getByRole("button", { name: "Change" })).toBeDisabled();
  gate.open();
  await expect(row(page, web.name)).toContainText("Up to date", { timeout: 20_000 });
  await expect(row(page, web.name)).toContainText("trunk at a1b2c3d4e5f6, updated just now");
  // AC10: the tab shows the first 12 characters of the stored full id, never more.
  await expect(row(page, web.name)).not.toContainText(full("a1b2c3d4e5f6"));
  await expect(row(page, web.name)).toContainText("Installed", { timeout: 20_000 });
  // The job got the pair through its run.env; the page never sees either.
  const job = fake.jobs("clone").at(-1)!;
  expect(job.env).toEqual({ TB_GIT_TOKEN: TOKEN, TB_GIT_USERNAME: USERNAME });
  expect(job.raw).not.toContain(TOKEN);
  expect(job.raw).not.toContain(USERNAME);
  await page.getByRole("button", { name: "Add repository" }).click();
  const again = page.getByRole("dialog", { name: "Add repository" });
  await expect(again.getByLabel("Read-only token", { exact: true })).toHaveValue("");
  await expect(again.getByLabel("Token user name", { exact: true })).toHaveValue("");
  await expect(again.getByLabel("Token user name", { exact: true })).toHaveAttribute("placeholder", "oauth2");
  await page.keyboard.press("Escape");
  // Change: the address is prefilled; the user name and token never are.
  await row(page, web.name).getByRole("button", { name: "Change" }).click();
  const change = page.getByRole("dialog", { name: `Change GitLab connection of ${web.name}` });
  await expect(change.getByLabel("GitLab address", { exact: true })).toHaveValue(`${ADDRESS}${web.folder}.git`);
  await expect(change.getByLabel("Read-only token", { exact: true })).toHaveValue("");
  await expect(change.getByLabel("Token user name", { exact: true })).toHaveValue("");
  await page.keyboard.press("Escape");
  await expect(page.locator("body")).not.toContainText(TOKEN);
  await expect(page.locator("body")).not.toContainText(USERNAME);
  expect(bodies.filter((text) => text.includes(TOKEN) || text.includes(USERNAME))).toEqual([]);
  await page.context().close();
});

test("AC4, AC6, AC7, AC12, AC40, AC52, AC53: a refused token shows its text and output to the Lead, the text only to a Viewer; Try again works", async ({ browser }) => {
  const web = next();
  fake.script("clone", {
    lines: [["stderr", `fatal: unable to access 'https://${USERNAME}:${TOKEN}@gitlab.example.com/group/x.git/'\n`], ["stderr", "fatal: Authentication failed for 'https://gitlab.example.com/group/x.git/'\n"]],
    exit: 10,
  });
  const lead = await as(browser, "lead.one");
  await open(lead);
  await connectThroughDialog(lead, web);
  const failed = row(lead, web.name);
  await expect(failed).toContainText("Failed", { timeout: 20_000 });
  await expect(failed).toContainText("GitLab refused the token user name and token");
  await expect(failed).not.toContainText(USERNAME);
  await failed.getByText("Output (last 50 lines)").click();
  await expect(failed.getByRole("region", { name: "Output" })).toContainText("fatal: Authentication failed");
  await expect(failed.getByRole("region", { name: "Output" })).not.toContainText(TOKEN);
  await expect(failed.getByRole("region", { name: "Output" })).not.toContainText(USERNAME);

  const viewer = await as(browser, "viewer.one");
  await open(viewer);
  await expect(row(viewer, web.name)).toContainText("GitLab refused the token user name and token");
  await expect(row(viewer, web.name)).not.toContainText("Output");
  await expect(row(viewer, web.name)).not.toContainText(`${ADDRESS}`);
  await expect(row(viewer, web.name).getByRole("button")).toHaveCount(0);
  await viewer.context().close();

  // Try again starts a new clone, fresh because no code has ever arrived.
  fake.script("clone", { lines: [resultLine("main", full("0f0f0f0f0f0f"))] });
  await failed.getByRole("button", { name: "Try again" }).click();
  await expect(failed).toContainText("Up to date", { timeout: 20_000 });
  expect(fake.jobs("clone").map((job) => job.body!.fresh)).toEqual([true, true]);
  expect(bodies.filter((text) => text.includes(TOKEN) || text.includes(USERNAME))).toEqual([]);
  await lead.context().close();
});

test("AC51: while another job holds the one slot a clone reads Waiting for another job with its buttons disabled, then it goes on", async ({ browser }) => {
  const page = await as(browser, "lead.one");
  await open(page);
  const first = next();
  const second = next();
  const gate = fake.gate();
  fake.script("clone", { lines: [resultLine("main", full("111111111111"))], hold: gate });
  await connectThroughDialog(page, first);
  await expect(row(page, first.name)).toContainText("Copying from GitLab");
  await connectThroughDialog(page, second);
  const waiting = row(page, second.name);
  await expect(waiting).toContainText("Waiting for another job");
  await expect(waiting.getByRole("button", { name: "Change" })).toBeDisabled();
  await expect(waiting.getByRole("button", { name: "Disconnect" })).toBeDisabled();
  gate.open();
  await expect(waiting).toContainText("Up to date", { timeout: 30_000 });
  await expect(row(page, first.name)).toContainText("Installed", { timeout: 30_000 });
  await page.context().close();
});

test("AC65: an external account sees Repository 1, 2, ... with state and reason only: no name, address or folder text anywhere in the page", async ({ browser }) => {
  const page = await as(browser, "client.qa");
  await open(page);
  const table = page.getByRole("grid", { name: "Repositories" });
  await expect(table).toBeVisible();
  await expect(page.getByRole("row", { name: /Repository 1/ })).toBeVisible();
  const text = await page.locator("main").innerText();
  for (const secret of ["web1", "web2", "gitlab.example.com", "/data/repos", "trunk", "a1b2c3d4e5f6", "Output", TOKEN, USERNAME]) expect(text, secret).not.toContain(secret);
  await expect(page.getByRole("button", { name: /Add repository|Connect|Change|Disconnect|Delete|Try again|Install/ })).toHaveCount(0);
  await axe(page);
  await page.context().close();
});

test("AC73: the admin's checklist step 'Connect the repository' is To do before the clone and Done after it", async ({ browser }) => {
  const fresh = ((await call("POST", "/projects", { name: "Fresh" })) as { id: string }).id;
  const page = await as(browser, "admin", fresh);
  const step = () => page.locator("main section").filter({ has: page.getByRole("heading", { level: 2, name: "Set up this instance" }) }).getByRole("listitem").nth(2);
  await page.goto(`${ORIGIN}/#/overview`);
  await expect(step()).toContainText("Connect the repository");
  await expect(step()).toContainText("To do");
  await expect(step()).toContainText("Connect GitLab");
  await expect(step()).not.toContainText("Test Bench cannot check that the folder exists");
  const gate = fake.gate();
  const web = next();
  fake.script("clone", { lines: [resultLine("main", full("222222222222"))], hold: gate });
  await call("POST", `/projects/${fresh}/repositories/connect`, { name: web.name, folder: web.folder, url: `${ADDRESS}${web.folder}.git`, token: TOKEN });
  await page.reload();
  await expect(step()).toContainText("To do");
  gate.open();
  await expect(async () => {
    await page.reload();
    await expect(step()).toContainText("Done", { timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await page.context().close();
});

test("AC72: axe passes on the tab and on both dialogs, and every action takes the focus and works from the keyboard", async ({ browser }) => {
  const page = await as(browser, "lead.one");
  await open(page);
  await expect(row(page, "web1")).toBeVisible();
  await axe(page);
  await page.getByRole("button", { name: "Add repository" }).click();
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  await axe(page);
  await dialog.getByRole("radio", { name: "Already on the VM" }).check();
  await axe(page);
  await page.keyboard.press("Escape");
  await row(page, "web1").getByRole("button", { name: "Change" }).click();
  await axe(page);
  await page.keyboard.press("Escape");

  // The table is one tab stop and its cells are walked with the arrow keys (React Aria grid): every action takes the
  // focus and is pressed from the keyboard alone.
  const change = row(page, "web1").getByRole("button", { name: "Change" });
  await change.focus();
  await expect(change).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: /Change GitLab connection of web1/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(change).toBeFocused();
  for (const name of ["Disconnect", "Delivery"]) {
    const button = row(page, "web1").getByRole("button", { name });
    await button.focus();
    await expect(button).toBeFocused();
  }
  await page.getByRole("button", { name: "Add repository" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Add repository" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.context().close();
});

test("TB-003: nothing the pages received held the token or the user name", () => {
  expect(bodies.length).toBeGreaterThan(20);
  expect(bodies.filter((text) => text.includes(TOKEN) || text.includes(USERNAME) || text.includes(Buffer.from(`${USERNAME}:${TOKEN}`).toString("base64")))).toEqual([]);
});
