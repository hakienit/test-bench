import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { caller } from "./helpers";

// TB-051 slice d, hosted (criteria 74-76, 83): a Lead assigns one and several cases to a member, the list filters Mine and
// Unassigned, an account that cannot be assigned gets the message, a Viewer and an external account get no assign controls
// and the external account sees no names. Own hosted server on port 4405 (the other hosted specs on it run before or after).

type Call = (method: string, path: string, body?: unknown) => Promise<any>;

const PORT = 4405;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const TEMPORARY = "assign temporary password";
const OWN = "assign own password";
const accounts = ["bob", "ann", "vera", "client"];
let server: ChildProcess;
let admin: Call;
let adminPage: Page;

const unique = () => Math.random().toString(36).slice(2, 7);
const list = (page: Page) => page.getByRole("list", { name: "Cases in this cycle" });
const row = (page: Page, key: string) => list(page).getByRole("button", { name: new RegExp(key) });
const filter = (page: Page, name: "All" | "Mine" | "Unassigned") => page.getByRole("radiogroup", { name: "Assignee" }).getByRole("radio", { name, exact: true });
const picker = (page: Page) => page.getByRole("button", { name: /^(?!Help).* Assign to$/ });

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

/** A fresh session for one account, with its own password. */
async function as(browser: Browser, username: string) {
  const page = await (await browser.newContext()).newPage();
  await signIn(page, username, OWN);
  await expect(page.getByRole("button", { name: /^Project:/ })).toBeVisible();
  return { page, call: caller(page) as Call };
}

/** A project led by admin with bob and ann as Members, vera as Viewer and an external account as Viewer; four ready cases and a cycle of them. */
async function seeded(name: string) {
  const project = (await admin("POST", "/projects", { name: name + " " + unique(), lead: "admin" })).id as string;
  for (const [username, roleId] of [["bob", "member"], ["ann", "member"], ["vera", "viewer"], ["client", "viewer"]]) await admin("PUT", `/projects/${project}/members`, { username, roleId });
  const ids: Record<string, string> = {};
  for (const key of ["AS-1", "AS-2", "AS-3", "AS-4"])
    ids[key] = (await admin("POST", `/projects/${project}/cases`, { key, title: `Case ${key}`, status: "ready", steps: [{ action: `${key} act`, expected: `${key} ok` }] })).id;
  const cycleName = name + " cycle " + unique();
  const cycle = (await admin("POST", `/projects/${project}/cycles`, { name: cycleName, filter: {} })).id as string;
  return { project, ids, cycle, name: cycleName };
}

async function openRunner(page: Page, cycle: { cycle: string; name: string }, first: string) {
  await page.goto(`${ORIGIN}/#/manual/${cycle.cycle}`);
  // The page loaded /me before this project existed; a reload reads the memberships again.
  await page.reload();
  await expect(page.getByRole("heading", { level: 1, name: cycle.name })).toBeVisible();
  await expect(page.getByRole("region", { name: "Case " + first })).toBeVisible();
}

const assigneeOf = async (cycle: string) => Object.fromEntries(((await admin("GET", `/cycles/${cycle}`)).items as Array<{ case: { key: string }; assignee: { username: string } | null }>).map((item) => [item.case.key, item.assignee?.username ?? null]));

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  const scratch = mkdtempSync(join(tmpdir(), "tb-web-assign-"));
  writeFileSync(join(scratch, "admin_password"), TEMPORARY + "\n");
  // A server left by an earlier, interrupted run would answer instead of ours, with old accounts: fail at once.
  expect(await fetch(ORIGIN + "/healthz").then(() => "held", () => "free"), `port ${PORT} is held by a leftover test server`).toBe("free");
  server = spawn(
    process.execPath,
    ["../server/src/main.ts", "--port", String(PORT), "--data-dir", join(scratch, "data"), "--insecure-memory-key", "--public-origin", "https://bench.example.test", "--bootstrap-admin", "admin", "--bootstrap-password-file", join(scratch, "admin_password")],
    { stdio: "ignore" },
  );
  await expect.poll(() => fetch(ORIGIN + "/healthz").then((r) => r.status, () => 0), { timeout: 20_000, message: "hosted server up" }).toBe(200);

  adminPage = await browser.newPage();
  await signIn(adminPage, "admin", TEMPORARY);
  await changePassword(adminPage, TEMPORARY);
  await expect(adminPage.getByRole("button", { name: "Administrator" })).toBeVisible();
  admin = caller(adminPage) as Call;
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  await admin("POST", "/users", { username: "bob", name: "Bob K", password: TEMPORARY });
  await admin("POST", "/users", { username: "ann", name: "Ann L", password: TEMPORARY });
  await admin("POST", "/users", { username: "vera", name: "Vera V", password: TEMPORARY });
  await admin("POST", "/users", { username: "client", name: "Client C", password: TEMPORARY, kind: "external", expiresAt: week });
  // The forced password change, once per account; the tests then sign in with the new password.
  for (const username of accounts) {
    const fresh = await browser.newPage();
    await signIn(fresh, username, TEMPORARY);
    await changePassword(fresh, TEMPORARY);
    await expect(fresh.getByRole("button", { name: /^Project:/ })).toBeVisible();
    await fresh.context().close();
  }
});

test.afterAll(() => server.kill());

test("AC75: a Lead assigns three ticked cases to a member; each shows the name and the list filters to Mine and Unassigned", async ({ browser }) => {
  const cycle = await seeded("Bulk");
  await openRunner(adminPage, cycle, "AS-1");
  for (const key of ["AS-1", "AS-2", "AS-3"]) await adminPage.getByRole("checkbox", { name: "Select " + key }).check({ force: true });
  await picker(adminPage).click();
  await adminPage.getByRole("option", { name: "Bob K (bob)" }).click();
  await adminPage.getByRole("button", { name: "Assign 3 selected" }).click();
  await expect(adminPage.getByRole("status").filter({ hasText: "assigned" })).toHaveText("3 assigned to Bob K.");
  for (const key of ["AS-1", "AS-2", "AS-3"]) await expect(row(adminPage, key)).toContainText("Bob K");
  await expect(row(adminPage, "AS-4")).not.toContainText("Bob K");
  expect(await assigneeOf(cycle.cycle)).toEqual({ "AS-1": "bob", "AS-2": "bob", "AS-3": "bob", "AS-4": null });

  // Unassigned shows the open case (it always stays) and the cases nobody has: open A4 first so that only it remains.
  await row(adminPage, "AS-4").click();
  await filter(adminPage, "Unassigned").click();
  await expect(list(adminPage).getByRole("listitem")).toHaveCount(1);
  await expect(row(adminPage, "AS-4")).toBeVisible();
  await filter(adminPage, "All").click();
  await expect(list(adminPage).getByRole("listitem")).toHaveCount(4);

  // Bob sees his three under Mine; the open case is his first one.
  const bob = await as(browser, "bob");
  await openRunner(bob.page, cycle, "AS-1");
  await expect(filter(bob.page, "Mine")).toBeVisible();
  await filter(bob.page, "Mine").click();
  await expect(list(bob.page).getByRole("listitem")).toHaveCount(3);
  await expect(row(bob.page, "AS-4")).toHaveCount(0);
  await filter(bob.page, "Unassigned").click();
  await expect(list(bob.page).getByRole("listitem")).toHaveCount(2);
  await expect(row(bob.page, "AS-4")).toBeVisible();
  await bob.page.context().close();
});

test("AC75: with nothing ticked the button assigns the open case; picking Unassigned clears it", async () => {
  const cycle = await seeded("Single");
  await openRunner(adminPage, cycle, "AS-1");
  await picker(adminPage).click();
  await adminPage.getByRole("option", { name: "Ann L (ann)" }).click();
  await adminPage.getByRole("button", { name: "Assign this case" }).click();
  await expect(adminPage.getByRole("status").filter({ hasText: "assigned" })).toHaveText("1 assigned to Ann L.");
  await expect(row(adminPage, "AS-1")).toContainText("Ann L");
  expect(await assigneeOf(cycle.cycle)).toEqual({ "AS-1": "ann", "AS-2": null, "AS-3": null, "AS-4": null });

  await picker(adminPage).click();
  await adminPage.getByRole("option", { name: "Unassigned" }).click();
  await adminPage.getByRole("button", { name: "Assign this case" }).click();
  await expect(adminPage.getByRole("status").filter({ hasText: "unassigned" })).toHaveText("1 unassigned.");
  await expect(row(adminPage, "AS-1")).not.toContainText("Ann L");
  expect((await assigneeOf(cycle.cycle))["AS-1"]).toBeNull();
});

test("AC76: an account that may not run manual tests is refused with the message and nothing is stored", async () => {
  const cycle = await seeded("Invalid");
  await openRunner(adminPage, cycle, "AS-1");
  await picker(adminPage).click();
  await adminPage.getByRole("option", { name: "Vera V (vera)" }).click();
  await adminPage.getByRole("button", { name: "Assign this case" }).click();
  await expect(adminPage.getByRole("alert").filter({ hasText: "Choose an active team member who may run manual tests in this project." })).toBeVisible();
  expect(await assigneeOf(cycle.cycle)).toEqual({ "AS-1": null, "AS-2": null, "AS-3": null, "AS-4": null });
  // The server answer behind the message, for an account that is no member at all.
  const refused = await adminPage.evaluate(
    async ([cycleId, caseId]) => {
      const reply = await fetch(`/api/v1/cycles/${cycleId}/assignee`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ caseIds: [caseId], assignee: "nobody-here" }) });
      return [reply.status, await reply.json()];
    },
    [cycle.cycle, cycle.ids["AS-1"]!] as const,
  );
  expect(refused).toEqual([400, { error: "invalid-assignee", field: "assignee" }]);
});

test("AC83: an item assigned to bob is saved by ann: it is saved, executed by ann, and the assignee stays bob", async ({ browser }) => {
  const cycle = await seeded("Hint");
  await admin("PUT", `/cycles/${cycle.cycle}/assignee`, { caseIds: [cycle.ids["AS-1"]], assignee: "bob" });
  const ann = await as(browser, "ann");
  await openRunner(ann.page, cycle, "AS-1");
  await ann.page.keyboard.press("p");
  await expect(row(ann.page, "AS-1")).toContainText("pass");
  const stored = await admin("GET", `/cycles/${cycle.cycle}/items/${cycle.ids["AS-1"]}`);
  expect([stored.status, stored.executedBy, stored.assignee.username]).toEqual(["passed", "ann", "bob"]);
  await ann.page.context().close();
});

test("AC74: a Viewer sees the assignees but no assign, add or remove controls; an external account sees no names and no filter", async ({ browser }) => {
  const cycle = await seeded("Roles");
  await admin("PUT", `/cycles/${cycle.cycle}/assignee`, { caseIds: [cycle.ids["AS-1"], cycle.ids["AS-2"]], assignee: "bob" });

  const vera = await as(browser, "vera");
  await openRunner(vera.page, cycle, "AS-1");
  await expect(filter(vera.page, "Mine")).toBeVisible();
  await expect(row(vera.page, "AS-1")).toContainText("Bob K");
  await expect(vera.page.getByRole("button", { name: /^(?!Help).* Assign to$/ })).toHaveCount(0);
  await expect(vera.page.getByRole("button", { name: "Add cases" })).toHaveCount(0);
  await expect(vera.page.getByRole("button", { name: "Remove from cycle", exact: true })).toHaveCount(0);
  await expect(vera.page.getByRole("checkbox", { name: /^Select / })).toHaveCount(0);
  await vera.page.context().close();

  const client = await as(browser, "client");
  await openRunner(client.page, cycle, "AS-1");
  await expect(list(client.page).getByRole("listitem")).toHaveCount(4);
  // The shell shows the project button only once /me has answered, so the absences below are about a hosted external account.
  await expect(client.page.getByRole("button", { name: /^Project:/ })).toBeVisible();
  expect(await assigneeOf(cycle.cycle)).toMatchObject({ "AS-1": "bob", "AS-2": "bob" });
  await expect(client.page.getByRole("radiogroup", { name: "Assignee" })).toHaveCount(0);
  await expect(client.page.getByText(/Bob K|Assigned to/)).toHaveCount(0);
  await expect(client.page.getByRole("button", { name: /^(?!Help).* Assign to$|^Add cases$|^Remove from cycle$/ })).toHaveCount(0);
  const seen = await client.call("GET", `/cycles/${cycle.cycle}`);
  expect(seen.items.every((item: { assignee: unknown }) => item.assignee === null)).toBe(true);
  await client.page.context().close();
});
