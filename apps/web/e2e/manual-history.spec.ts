import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { caller } from "./helpers";

// TB-051 slice b (criteria 25-27, 29, 32, 33, 36, 40, 41): who and when in the runner, the history, the 409 conflict that keeps
// the marks, a typed defect key and the refusal of a new key. Local mode first, then a hosted server with three kinds of account.
// Every test makes its own project, cases and cycle.

interface Item {
  caseId: string;
  status: string;
  defectKey: string | null;
  revision: number;
  executedBy: string | null;
  executedByName: string | null;
  case: { key: string };
}
type Call = (method: string, path: string, body?: unknown) => Promise<any>;

const unique = () => Math.random().toString(36).slice(2, 7);
const mark = (page: Page, step: number, label: "P" | "F" | "B" | "S") =>
  page.getByRole("radiogroup", { name: `Status, step ${step}` }).getByRole("radio", { name: label, exact: true });
const row = (page: Page, key: string) => page.getByRole("list", { name: "Cases in this cycle" }).getByRole("button", { name: new RegExp(key) });
const region = (page: Page, key: string) => page.getByRole("region", { name: "Case " + key });
const defect = (page: Page) => page.getByRole("textbox", { name: "Defect", exact: true });
const saveButton = (page: Page) => page.getByRole("button", { name: /^Save & next/ });

/** Cases are `[key, step count]`. */
async function seedCycle(call: Call, name: string, cases: Array<[string, number]>) {
  const project = await call("POST", "/projects", { name: name + " " + unique() });
  for (const [key, count] of cases)
    await call("POST", `/projects/${project.id}/cases`, { key, title: `Case ${key}`, status: "ready", steps: Array.from({ length: count }, (_, at) => ({ action: `${key} action ${at + 1}`, expected: `${key} expect ${at + 1}` })) });
  const cycle = await call("POST", `/projects/${project.id}/cycles`, { name, filter: {} });
  return { project: project.id as string, cycle: cycle.id as string, name };
}

async function openRunner(page: Page, origin: string, seeded: { cycle: string; name: string }, first: string) {
  await page.goto(`${origin}/#/manual/${seeded.cycle}`);
  await expect(page.getByRole("heading", { level: 1, name: seeded.name })).toBeVisible();
  await expect(region(page, first)).toBeVisible();
}

const itemsOf = async (call: Call, cycle: string): Promise<Item[]> => (await call("GET", `/cycles/${cycle}`)).items;

test.describe("local mode", () => {
  /** Calls with the local session; the page must have visited "/?token=". */
  async function local(page: Page): Promise<Call> {
    await page.goto("/?token=" + TOKEN);
    const origin = new URL(page.url()).origin;
    return async (method, path, body) => {
      const reply = await page.request.fetch("/api/v1" + path, { method, data: body, headers: { Origin: origin } });
      expect(reply.status(), method + " " + path).toBeLessThan(300);
      return reply.status() === 204 ? null : reply.json();
    };
  }

  test("AC25, AC26, AC29: the case shows who saved it (the tester name, a dash when none) and when; the history lists both saves newest first", async ({ page }) => {
    const call = await local(page);
    // Other specs may have stored a tester name; the page must show whatever the install holds.
    const tester = ((await call("GET", "/tester")) as { name: string | null }).name ?? "—";
    const seeded = await seedCycle(call, "History local", [["H01", 1], ["H02", 1]]);
    await openRunner(page, "", seeded, "H01");
    await page.keyboard.press("p");
    await expect(row(page, "H01")).toContainText("pass");
    await row(page, "H01").click();
    // TB-067 75: with no saved name the line says so, with a link to Settings, instead of showing a dash.
    const line = page.getByText(/^Executed by/);
    await expect(line).toHaveText(tester === "—" ? /^Executed by: your name is not set\. Set it in Settings\./ : new RegExp(`^Executed by ${tester} · \\S.*\\d`));

    // A second result for the same case: F on the last step, then Esc leaves the Actual box and saves.
    await page.keyboard.press("f");
    await page.keyboard.press("Escape");
    await expect(row(page, "H01")).toContainText("fail");
    // The save moved on to the next case; come back to read the history.
    await row(page, "H01").click();
    await page.getByRole("button", { name: "Show history" }).click();
    const history = page.getByRole("list", { name: "History of H01" }).getByRole("listitem");
    await expect(history).toHaveCount(2);
    await expect(history.nth(0)).toContainText("fail");
    await expect(history.nth(1)).toContainText("pass");
    await expect(history.nth(0)).toContainText(tester);
    const item = await call("GET", `/cycles/${seeded.cycle}/items/${(await itemsOf(call, seeded.cycle))[0]!.caseId}`);
    expect(item.history.map((entry: { status: string }) => entry.status)).toEqual(["failed", "passed"]);
    expect(item.revision).toBe(2);
    expect(item.executedBy ?? "—").toBe(tester);
  });

  test("AC32, AC33: a save from an older state answers 409; the runner keeps both marks, Reload shows who saved, a second save stores them", async ({ page }) => {
    const call = await local(page);
    const seeded = await seedCycle(call, "Conflict local", [["C01", 2], ["C02", 1]]);
    await openRunner(page, "", seeded, "C01");
    await page.keyboard.press("p");
    await expect(mark(page, 1, "P")).toBeChecked();
    // Someone else saves C01 meanwhile.
    const caseId = (await itemsOf(call, seeded.cycle)).find((item) => item.case.key === "C01")!.caseId;
    await call("POST", `/cycles/${seeded.cycle}/results`, { results: [{ caseId, status: "failed", note: "other tester" }] });

    await page.keyboard.press("p");
    await expect(page.getByRole("alert")).toContainText("Your marks are kept");
    await expect(mark(page, 1, "P")).toBeChecked();
    await expect(mark(page, 2, "P")).toBeChecked();
    await expect(row(page, "C01")).toContainText("unsaved");
    expect((await itemsOf(call, seeded.cycle)).find((item) => item.caseId === caseId)!.status, "nothing of the older state was stored").toBe("failed");

    await page.getByRole("button", { name: "Reload case" }).click();
    await expect(page.getByText(/^Executed by/)).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(mark(page, 1, "P")).toBeChecked();
    await expect(mark(page, 2, "P")).toBeChecked();
    await saveButton(page).click();
    await expect.poll(async () => (await itemsOf(call, seeded.cycle)).find((item) => item.caseId === caseId)!.status, { timeout: 10_000, message: "the second save stored the marks" }).toBe("passed");
    const stored = await call("GET", `/cycles/${seeded.cycle}/items/${caseId}`);
    expect([stored.revision, stored.history.length]).toEqual([2, 2]);
  });

  test("AC36, AC40: a typed defect key is saved on the case; a key over 60 characters is refused next to the box and nothing is stored", async ({ page }) => {
    const call = await local(page);
    const seeded = await seedCycle(call, "Defect local", [["D01", 1], ["D02", 1]]);
    await openRunner(page, "", seeded, "D01");
    await defect(page).fill("X".repeat(61));
    await page.keyboard.press("Escape");
    await page.keyboard.press("f");
    await page.keyboard.press("Escape");
    await expect(page.getByText(/too long/i).first()).toBeVisible();
    expect((await itemsOf(call, seeded.cycle)).every((item) => item.status === "untested"), "the long key stored nothing").toBe(true);
    await defect(page).fill("BUG-12");
    await saveButton(page).click();
    await expect.poll(async () => (await itemsOf(call, seeded.cycle)).find((item) => item.case.key === "D01")!.defectKey, { timeout: 10_000, message: "BUG-12 saved" }).toBe("BUG-12");
    const defects = (await call("GET", `/projects/${seeded.project}/defects`)) as Array<{ key: string; caseKey: string }>;
    expect(defects.filter((item) => item.key === "BUG-12").map((item) => item.caseKey)).toEqual(["D01"]);
  });
});

test.describe("hosted", () => {
  const PORT = 4405;
  const ORIGIN = `http://127.0.0.1:${PORT}`;
  const TEMPORARY = "history temporary password";
  const OWN = "history own password";
  let server: ChildProcess;
  let admin: Call;
  let projectOf: (name: string) => Promise<string>;
  const accounts = ["bob", "noname", "execonly"];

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

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(120_000);
    const scratch = mkdtempSync(join(tmpdir(), "tb-web-history-"));
    writeFileSync(join(scratch, "admin_password"), TEMPORARY + "\n");
    // A server left by an earlier, interrupted run would answer instead of ours, with old accounts: fail at once.
    expect(await fetch(ORIGIN + "/healthz").then(() => "held", () => "free"), `port ${PORT} is held by a leftover test server`).toBe("free");
    server = spawn(
      process.execPath,
      ["../server/src/main.ts", "--port", String(PORT), "--data-dir", join(scratch, "data"), "--insecure-memory-key", "--public-origin", "https://bench.example.test", "--bootstrap-admin", "admin", "--bootstrap-password-file", join(scratch, "admin_password")],
      { stdio: "ignore" },
    );
    await expect.poll(() => fetch(ORIGIN + "/healthz").then((r) => r.status, () => 0), { timeout: 20_000, message: "hosted server up" }).toBe(200);

    const page = await browser.newPage();
    await signIn(page, "admin", TEMPORARY);
    await changePassword(page, TEMPORARY);
    await expect(page.getByRole("button", { name: "Administrator" })).toBeVisible();
    admin = caller(page) as Call;
    await admin("POST", "/users", { username: "bob", name: "Bob K", password: TEMPORARY });
    await admin("POST", "/users", { username: "noname", password: TEMPORARY });
    await admin("POST", "/users", { username: "execonly", password: TEMPORARY });
    const role = await admin("POST", "/roles", { name: "Execute only", permissions: ["manual.execute"] });
    projectOf = async (name) => {
      const project = await admin("POST", "/projects", { name: name + " " + unique(), lead: "admin" });
      for (const [username, roleId] of [["bob", "member"], ["noname", "member"], ["execonly", role.id]]) await admin("PUT", `/projects/${project.id}/members`, { username, roleId });
      return project.id as string;
    };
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

  async function hostedCycle(name: string, cases: Array<[string, number]>) {
    const project = await projectOf(name);
    for (const [key, count] of cases)
      await admin("POST", `/projects/${project}/cases`, { key, title: `Case ${key}`, status: "ready", steps: Array.from({ length: count }, (_, at) => ({ action: `${key} action ${at + 1}`, expected: `${key} expect ${at + 1}` })) });
    const cycle = await admin("POST", `/projects/${project}/cycles`, { name, filter: {} });
    return { project, cycle: cycle.id as string, name };
  }

  test("AC27, AC29: the case shows the account's name (the username when it has none) and the history lists both accounts newest first", async ({ browser }) => {
    const seeded = await hostedCycle("Who hosted", [["W01", 1], ["W02", 1]]);
    const bob = await as(browser, "bob");
    await openRunner(bob.page, ORIGIN, seeded, "W01");
    await bob.page.keyboard.press("p");
    await expect(row(bob.page, "W01")).toContainText("pass");
    await row(bob.page, "W01").click();
    await expect(bob.page.getByText(/^Executed by Bob K · /)).toBeVisible();

    // The account with no name saves the same case again.
    const noname = await as(browser, "noname");
    await openRunner(noname.page, ORIGIN, seeded, "W02");
    await row(noname.page, "W01").click();
    await noname.page.keyboard.press("f");
    await noname.page.keyboard.press("Escape");
    await expect(row(noname.page, "W01")).toContainText("fail");
    await row(noname.page, "W01").click();
    await expect(noname.page.getByText(/^Executed by noname · /)).toBeVisible();
    await noname.page.getByRole("button", { name: "Show history" }).click();
    const history = noname.page.getByRole("list", { name: "History of W01" }).getByRole("listitem");
    await expect(history).toHaveCount(2);
    await expect(history.nth(0)).toContainText("noname");
    await expect(history.nth(0)).toContainText("fail");
    await expect(history.nth(1)).toContainText("Bob K");
    await expect(history.nth(1)).toContainText("pass");
    // The stored identity is the session's, whatever the page sent.
    const caseId = (await itemsOf(admin, seeded.cycle)).find((item) => item.case.key === "W01")!.caseId;
    const stored = await admin("GET", `/cycles/${seeded.cycle}/items/${caseId}`);
    expect([stored.executedBy, stored.executedByName]).toEqual(["noname", "noname"]);
  });

  test("AC33: when a save is refused as a conflict the runner says who saved and when, and keeps the marks", async ({ browser }) => {
    const seeded = await hostedCycle("Who conflict", [["K01", 2], ["K02", 1]]);
    const bob = await as(browser, "bob");
    await openRunner(bob.page, ORIGIN, seeded, "K01");
    await bob.page.keyboard.press("p");
    await expect(mark(bob.page, 1, "P")).toBeChecked();
    const caseId = (await itemsOf(admin, seeded.cycle)).find((item) => item.case.key === "K01")!.caseId;
    const noname = await as(browser, "noname");
    await noname.call("POST", `/cycles/${seeded.cycle}/results`, { results: [{ caseId, status: "failed" }] });

    await bob.page.keyboard.press("p");
    // The refusal names the account that saved first, without a further click.
    await expect(bob.page.getByRole("alert")).toContainText("noname");
    await expect(mark(bob.page, 1, "P")).toBeChecked();
    await expect(mark(bob.page, 2, "P")).toBeChecked();
    await bob.page.getByRole("button", { name: "Reload case" }).click();
    await expect(bob.page.getByText(/^Executed by noname · /)).toBeVisible();
    await saveButton(bob.page).click();
    await expect.poll(async () => (await admin("GET", `/cycles/${seeded.cycle}/items/${caseId}`)).executedByName, { timeout: 10_000, message: "Bob's second save stored" }).toBe("Bob K");
  });

  test("AC41: an account with manual.execute but not defects.write cannot save a new defect key (message by the box, nothing stored); the case saves without it", async ({ browser }) => {
    const seeded = await hostedCycle("Defect hosted", [["F01", 1], ["F02", 1]]);
    const exec = await as(browser, "execonly");
    await openRunner(exec.page, ORIGIN, seeded, "F01");
    await expect(exec.page.getByRole("button", { name: /Fail & create defect/ })).toHaveCount(0);
    await defect(exec.page).fill("NEW-1");
    await exec.page.keyboard.press("Escape");
    await exec.page.keyboard.press("f");
    await exec.page.keyboard.press("Escape");
    await expect(exec.page.getByText("Linking a new defect needs the link-defects permission.")).toBeVisible();
    await expect(region(exec.page, "F01")).toBeVisible();
    const caseId = (await itemsOf(admin, seeded.cycle)).find((item) => item.case.key === "F01")!.caseId;
    expect((await admin("GET", `/cycles/${seeded.cycle}/items/${caseId}`)).revision, "nothing stored").toBe(0);
    expect(((await admin("GET", `/projects/${seeded.project}/defects`)) as unknown[]).length).toBe(0);

    // Without the key the same result saves.
    await defect(exec.page).fill("");
    await saveButton(exec.page).click();
    await expect.poll(async () => (await admin("GET", `/cycles/${seeded.cycle}/items/${caseId}`)).status, { timeout: 10_000, message: "saved without the key" }).toBe("failed");
  });
});
