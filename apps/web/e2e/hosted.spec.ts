import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";

// A second server in hosted mode, with accounts, next to the local one the other specs use.
const PORT = 4396;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const FIRST = "first admin password";
let server: ChildProcess;

test.beforeAll(async () => {
  const scratch = mkdtempSync(join(tmpdir(), "tb-web-hosted-"));
  writeFileSync(join(scratch, "admin_password"), FIRST + "\n");
  server = spawn(
    process.execPath,
    ["../server/src/main.ts", "--port", String(PORT), "--data-dir", join(scratch, "data"), "--insecure-memory-key",
      "--public-origin", "https://bench.example.test", "--bootstrap-admin", "admin", "--bootstrap-password-file", join(scratch, "admin_password")],
    { stdio: "ignore" },
  );
  await expect.poll(() => fetch(ORIGIN + "/healthz").then((r) => r.status, () => 0), { timeout: 20_000 }).toBe(200);
});

test.afterAll(() => {
  server.kill();
});

async function signIn(page: Page, username: string, password: string) {
  await page.goto(ORIGIN + "/");
  await page.getByRole("textbox", { name: "Username" }).fill(username);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

async function changePassword(page: Page, current: string, next: string) {
  await page.getByLabel("Current password").fill(current);
  await page.getByLabel("New password", { exact: true }).fill(next);
  await page.getByLabel("Repeat new password").fill(next);
  await page.getByRole("button", { name: "Change password" }).click();
}

/** A call from the page itself, with its session cookie (Playwright's request context leaves Secure cookies off over http). */
function api(page: Page, method: string, path: string, body?: unknown): Promise<number> {
  return page.evaluate(
    ([method, path, body]) =>
      fetch(path, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined }).then((r) => r.status),
    [method, path, body] as const,
  );
}

/** The project's page, by name, among the projects this account may see. */
async function openProject(page: Page, name: string) {
  const id = await page.evaluate(
    (name) => fetch("/api/v1/projects").then((r) => r.json()).then((list: Array<{ id: string; name: string }>) => list.find((p) => p.name === name)?.id),
    name,
  );
  await page.goto(ORIGIN + "/#/projects/" + id);
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
}

async function signOut(page: Page) {
  await page.getByRole("button", { name: /Administrator|lead\.one|client\.qa/ }).first().click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
}

test("hosted: the first admin signs in, adds accounts and a project; a lead adds an external viewer who only views", async ({ page }) => {
  // First sign-in with the configured temporary password, then a forced change.
  await signIn(page, "admin", "wrong password!");
  await expect(page.getByText(/user name or password|username or password/i)).toBeVisible();
  await signIn(page, "admin", FIRST);
  await changePassword(page, FIRST, "the admin's own password");
  await expect(page.getByRole("button", { name: "Administrator" })).toBeVisible();

  // Accounts: an internal lead through the form; an external client through the API the form calls.
  await page.goto(ORIGIN + "/#/settings");
  await page.getByRole("button", { name: "New user" }).click();
  const dialog = page.getByRole("dialog", { name: "New user" });
  await dialog.getByRole("textbox", { name: "Username" }).fill("lead.one");
  await dialog.getByLabel("Temporary password", { exact: true }).fill("lead temporary password");
  await dialog.getByRole("button", { name: /Create|Add|Save/ }).click();
  await expect(page.getByRole("row", { name: /lead\.one/ })).toBeVisible();
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  expect(await api(page, "POST", "/api/v1/users", { username: "client.qa", password: "client temporary password", kind: "external", expiresAt: week })).toBe(201);

  // A project with its lead.
  await page.goto(ORIGIN + "/#/projects");
  await page.getByRole("button", { name: "New project" }).first().click();
  const project = page.getByRole("dialog", { name: "New project" });
  await project.getByRole("textbox", { name: "Name", exact: true }).fill("Shop");
  await project.getByRole("textbox", { name: /Lead/ }).fill("lead.one");
  await project.getByRole("button", { name: /Create|Add|Save/ }).click();
  await expect(page.getByText("Shop").first()).toBeVisible();
  await signOut(page);

  // The lead adds the client as a viewer on the Members tab.
  await signIn(page, "lead.one", "lead temporary password");
  await changePassword(page, "lead temporary password", "the lead's own password");
  await openProject(page, "Shop");
  await page.getByRole("tab", { name: "Members" }).click();
  await page.getByRole("button", { name: "Add member" }).click();
  const add = page.getByRole("dialog", { name: "Add member" });
  await add.getByRole("textbox", { name: "Username" }).fill("client.qa");
  await add.getByRole("button", { name: /Role/ }).and(page.locator("[aria-haspopup=listbox]")).click();
  await page.getByRole("option", { name: "Viewer" }).click();
  await add.getByRole("button", { name: /Add|Save/ }).click();
  await expect(page.getByRole("row", { name: /client\.qa/ })).toBeVisible();
  await signOut(page);

  // The external client sees the project but none of its settings, and cannot create projects.
  await signIn(page, "client.qa", "client temporary password");
  await changePassword(page, "client temporary password", "the client's own password");
  await page.goto(ORIGIN + "/#/projects");
  await expect(page.getByText("Shop").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "New project" })).toHaveCount(0);
  await openProject(page, "Shop");
  await expect(page.getByRole("tab", { name: "Environments" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Members" })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "Secrets" })).toHaveCount(0);
  // TB-003 (criterion 65): the Repositories tab is there for an external account, with state codes only.
  await expect(page.getByRole("tab", { name: "Repositories" })).toHaveCount(1);
  await page.getByRole("tab", { name: "Repositories" }).click();
  await expect(page.getByText("No repositories.")).toBeVisible();
  expect(await api(page, "GET", `/api/v1/projects/${await page.evaluate(() => location.hash.match(/projects\/([0-9a-f-]{36})/)?.[1])}/repositories`)).toBe(403);
  expect(await api(page, "GET", "/api/v1/users")).toBe(403);
});
