import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller } from "./helpers";

// TB-046 (ADR 0023), local mode in a real browser: the bell counts what CI uploads end as, the panel lists it newest first, a link
// opens the run and marks it read, "Mark read" and "Mark all read" work, the keyboard opens and closes the panel with focus kept,
// a kind switched off stays off, a hidden tab asks for nothing, a failed poll keeps the count, and a hosted instance has no bell.
// The other specs share this server and its data, so the bell may hold unread items of theirs: every assertion is relative to
// the count before the test's own upload and finds its own items by their unique text.

// A click that cannot land fails in 15 s with its locator, not at the test's timeout.
test.use({ actionTimeout: 15_000 });

const unique = () => Math.random().toString(36).slice(2, 8);
const FAIL = '<testsuite><testcase name="N01 sign in" time="1"/><testcase name="N02 sign out"><failure message="Timeout 5000ms"/></testcase></testsuite>';
const PASS = '<testsuite><testcase name="N01 sign in" time="1"/></testsuite>';
// The bell is behind the modal while the panel is open, so Playwright's role queries skip it; a CSS locator does not.
const bell = (page: Page) => page.locator('button[aria-label^="Notifications"]');
const unread = async (page: Page) => Number(/(\d+) unread/.exec((await bell(page).getAttribute("aria-label")) ?? "")?.[1] ?? 0);

interface Seed {
  origin: string;
  token: string;
  name: string;
  call: (method: string, path: string, body?: unknown) => Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

/** A decoy project that sorts first, then the test's own (chosen in the top bar), an ingest token, and the page loaded with the bell visible. */
async function setup(page: Page): Promise<Seed> {
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  const call = caller(page) as Seed["call"];
  const id = unique();
  // Earlier specs share this server and leave unread entries; read them all first, so the count the test starts from is a settled 0
  // and not a value the bell has not fetched yet (a first read of 0 followed by 22 old entries failed the delta).
  await call("POST", "/notifications/read-all");
  await call("POST", "/projects", { name: "A decoy " + id });
  const project = await call("POST", "/projects", { name: "Notif e2e " + id });
  const { token } = await call("POST", `/projects/${project.id}/ingest-tokens`, { name: "CI" });
  await page.evaluate((chosen) => localStorage.setItem("test-bench-project", chosen), project.id);
  await page.reload();
  await expect(bell(page)).toBeVisible();
  return { origin, token, name: project.name, call };
}

async function upload(seed: Seed, label: string, xml: string): Promise<string> {
  const response = await fetch(`${seed.origin}/api/v1/ingest?label=${encodeURIComponent(label)}`, {
    method: "POST",
    headers: { Authorization: "Bearer " + seed.token, "Content-Type": "application/octet-stream" },
    body: xml,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

/** The bell count, waited for; the page polls every 5 s. Only the test of criterion 15 asks for the spec's own 10 s bound, the rest wait out a loaded machine. */
const countIs = (page: Page, expected: number, what: string, timeout = 30_000) => expect.poll(() => unread(page), { timeout, message: what }).toBe(expected);

/** Puts the kind back on with the session token, so it does not depend on the page (it may be closed after a timeout). */
const restore = (origin: string) =>
  fetch(`${origin}/api/v1/notifications/settings`, {
    method: "PUT",
    headers: { Cookie: "test_bench_session=" + TOKEN, Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ kinds: { "run.failed": true } }),
  });

const open = async (page: Page) => {
  await bell(page).click();
  const panel = page.getByRole("dialog", { name: "Notifications" });
  await expect(panel).toBeVisible();
  return panel;
};
const row = (panel: ReturnType<Page["locator"]>, text: string) => panel.getByRole("listitem").filter({ hasText: text });

test("AC1, AC6, AC15, AC20, AC23: a CI upload that fails raises the bell within 10 s; the panel lists newest first with New; its link opens the run and the item loses New", async ({ page }) => {
  test.setTimeout(90_000);
  const seed = await setup(page);
  const id = unique();
  const before = await unread(page);

  const failedLabel = "Failed " + id;
  const failedRun = await upload(seed, failedLabel, FAIL);
  await countIs(page, before + 1, "the bell count after a failed upload (criterion 15: within 10 s)", 10_000);
  const passedLabel = "Passed " + id;
  await upload(seed, passedLabel, PASS);
  await countIs(page, before + 2, "the bell count after a passed upload");

  const panel = await open(page);
  const failed = row(panel, `${failedLabel}: 1 failed`);
  const passed = row(panel, `${passedLabel} passed`);
  await expect(failed).toBeVisible();
  await expect(passed).toBeVisible();
  for (const item of [failed, passed]) {
    await expect(item.getByText("New", { exact: true })).toBeVisible();
    await expect(item).toContainText(seed.name);
    await expect(item).toContainText(/just now|\d+m ago/);
  }
  const texts = await panel.getByRole("listitem").allInnerTexts();
  expect(texts.findIndex((text) => text.includes(passedLabel)), "the newer one is listed first").toBeLessThan(texts.findIndex((text) => text.includes(failedLabel)));

  await failed.getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`#/runs/${failedRun}$`));
  await expect(panel).toBeHidden();
  // Focus lands on the page title of the run, not on the bell the drawer was opened from.
  await expect(page.locator("main h1")).toBeFocused();
  await countIs(page, before + 1, "the bell count after following the link");
  const again = await open(page);
  await expect(row(again, `${failedLabel}: 1 failed`)).toBeVisible();
  await expect(row(again, `${failedLabel}: 1 failed`).getByText("New", { exact: true })).toHaveCount(0);
  await expect(row(again, `${passedLabel} passed`).getByText("New", { exact: true })).toBeVisible();
});

test("AC25, AC26: Mark read drops the count by 1 and the item loses New; Mark all read clears the count and disables itself", async ({ page }) => {
  test.setTimeout(90_000);
  const seed = await setup(page);
  const id = unique();
  const before = await unread(page);
  for (const n of [1, 2, 3]) await upload(seed, `Batch ${n} ${id}`, PASS);
  await countIs(page, before + 3, "the bell count after three uploads");

  const panel = await open(page);
  const first = row(panel, `Batch 1 ${id} passed`);
  await first.getByRole("button", { name: "Mark read" }).click();
  await expect(first.getByText("New", { exact: true })).toHaveCount(0);
  await expect(first.getByRole("button", { name: "Mark read" })).toHaveCount(0);
  await countIs(page, before + 2, "the bell count after Mark read");
  await expect(row(panel, `Batch 2 ${id} passed`).getByText("New", { exact: true })).toBeVisible();

  await panel.getByRole("button", { name: "Mark all read" }).click();
  await countIs(page, 0, "the bell count after Mark all read");
  await expect(panel.getByRole("button", { name: "Mark all read" })).toBeDisabled();
  await expect(panel.getByText("New", { exact: true })).toHaveCount(0);
  await expect(page.locator('button[aria-label="Notifications"]')).toHaveCount(1);
});

test("AC28: Enter or Space opens the panel, Tab stays inside it, Escape closes it and focus returns to the bell; axe finds nothing on the list or the settings", async ({ page }) => {
  test.setTimeout(90_000);
  const seed = await setup(page);
  const id = unique();
  const before = await unread(page);
  await upload(seed, "Keys " + id, FAIL);
  await countIs(page, before + 1, "the bell count after the upload");

  await bell(page).focus();
  await page.keyboard.press("Enter");
  const panel = page.getByRole("dialog", { name: "Notifications" });
  await expect(panel).toBeVisible();
  await expect(row(panel, `Keys ${id}: 1 failed`)).toBeVisible();
  for (let step = 1; step <= 12; step++) {
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]'))), `Tab stop ${step} is inside the panel`).toBe(true);
  }
  await axe(page);
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(bell(page)).toBeFocused();
  await page.keyboard.press(" ");
  await expect(panel).toBeVisible();

  await panel.getByRole("button", { name: "Notification settings" }).click();
  const settings = page.getByRole("dialog", { name: "Notification settings" });
  await expect(settings.getByRole("switch")).toHaveCount(10);
  await axe(page);
  await settings.getByRole("button", { name: "Back" }).click();
  await expect(page.getByRole("dialog", { name: "Notifications" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(bell(page)).toBeFocused();
});

test("AC31: a kind switched off stays off after a reload and stops its notifications; the other kinds still arrive", async ({ page }) => {
  test.setTimeout(120_000);
  const seed = await setup(page);
  const id = unique();
  try {
    const panel = await open(page);
    await panel.getByRole("button", { name: "Notification settings" }).click();
    const settings = page.getByRole("dialog", { name: "Notification settings" });
    const labels = ["Run passed", "Run failed", "Run stopped with an error", "Repository cloned", "Repository clone or update failed", "AI job ready for review", "AI job failed", "Shared folder conflict", "Scheduled run missed", "Quarantine expiring"];
    for (const label of labels) await expect(settings.getByRole("switch", { name: label })).toBeChecked();
    const failedSwitch = settings.getByRole("switch", { name: "Run failed" });
    await settings.locator("label", { has: page.getByRole("switch", { name: "Run failed" }) }).click();
    await expect(failedSwitch).not.toBeChecked();
    await expect.poll(async () => (await seed.call("GET", "/notifications/settings")).kinds["run.failed"], { timeout: 10_000, message: "the stored setting" }).toBe(false);

    await page.reload();
    await expect(bell(page)).toBeVisible();
    const again = await open(page);
    await again.getByRole("button", { name: "Notification settings" }).click();
    const reloaded = page.getByRole("dialog", { name: "Notification settings" });
    await expect(reloaded.getByRole("switch", { name: "Run failed" })).not.toBeChecked();
    for (const label of labels.filter((label) => label !== "Run failed")) await expect(reloaded.getByRole("switch", { name: label })).toBeChecked();
    await reloaded.getByRole("button", { name: "Back" }).click();

    // Muted: the failed upload gives nothing; the passed one after it does, so the poll that shows it has also seen the failed one.
    await upload(seed, "Muted " + id, FAIL);
    await upload(seed, "Shown " + id, PASS);
    await expect(row(again, `Shown ${id} passed`)).toBeVisible({ timeout: 12_000 });
    await expect(again.getByRole("listitem").filter({ hasText: `Muted ${id}` })).toHaveCount(0);
  } finally {
    await restore(seed.origin);
  }
});

test("AC16: a hidden tab sends no notification request for 30 s; when it becomes visible one is sent at once", async ({ page }) => {
  test.setTimeout(90_000);
  // A fake clock: the 30 s pass at once, and the page's own 5 s timer fires on that clock.
  await page.clock.install();
  let polls = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname === "/api/v1/notifications" && !url.search) polls++;
  });
  await setup(page);
  await expect.poll(() => polls, { timeout: 10_000, message: "the first notification request" }).toBeGreaterThan(0);

  // Control: while the tab is visible the fake clock does drive the bell's 5 s timer (6 ticks in 30 s), so the silence below means something.
  const visibleAt = polls;
  await page.clock.runFor(10_000);
  await expect.poll(() => polls, { timeout: 5_000, message: "requests while the tab is visible and the clock runs" }).toBeGreaterThan(visibleAt);

  await page.evaluate(() => Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" }));
  const hiddenAt = polls;
  await page.clock.runFor(30_000);
  await page.evaluate(() => 0); // a round trip, so every request the clock caused has been reported
  expect(polls, "no request while the tab is hidden").toBe(hiddenAt);

  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => polls, { timeout: 3_000, message: "the request on becoming visible" }).toBeGreaterThan(hiddenAt);
});

test("AC17: a failed poll keeps the bell's count and the page keeps working; the next good poll updates it", async ({ page }) => {
  test.setTimeout(90_000);
  const seed = await setup(page);
  const id = unique();
  const before = await unread(page);
  await upload(seed, "Kept " + id, PASS);
  await countIs(page, before + 1, "the bell count before the failure");

  let failed = 0;
  await page.route("**/api/v1/notifications", (route) => {
    failed++;
    return route.abort();
  });
  await expect.poll(() => failed, { timeout: 12_000, message: "a poll that was refused" }).toBeGreaterThan(0);
  expect(await unread(page), "the count stays after the failed poll").toBe(before + 1);
  await page.goto(seed.origin + "/#/runs");
  await expect(page.getByRole("heading", { level: 1, name: "Live runs" })).toBeVisible();
  await expect(bell(page)).toBeVisible();

  await page.unroute("**/api/v1/notifications");
  await upload(seed, "Back " + id, PASS);
  await countIs(page, before + 2, "the bell count after the poll works again");
});

// ------------------------------------------------------------------ hosted: no bell

test.describe("hosted", () => {
  const PORT = 4401;
  const ORIGIN = `http://127.0.0.1:${PORT}`;
  const FIRST = "first admin password";
  const OWN = "the admin's own password";
  let server: ChildProcess;

  test.beforeAll(async () => {
    const scratch = mkdtempSync(join(tmpdir(), "tb-web-notif-hosted-"));
    writeFileSync(join(scratch, "admin_password"), FIRST + "\n");
    server = spawn(
      process.execPath,
      ["../server/src/main.ts", "--port", String(PORT), "--data-dir", join(scratch, "data"), "--insecure-memory-key",
        "--public-origin", "https://bench.example.test", "--bootstrap-admin", "admin", "--bootstrap-password-file", join(scratch, "admin_password")],
      { stdio: "ignore" },
    );
    await expect.poll(() => fetch(ORIGIN + "/healthz").then((r) => r.status, () => 0), { timeout: 20_000, message: "the hosted server's health check" }).toBe(200);
  });
  test.afterAll(() => {
    server.kill();
  });

  test("a signed-in hosted account has no Notifications button, nothing asks for notifications, and the route answers 404", async ({ page }) => {
    test.setTimeout(90_000);
    await page.clock.install();
    const asked: string[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.startsWith("/api/v1/notifications")) asked.push(request.method() + " " + request.url());
    });
    await page.goto(ORIGIN + "/");
    await page.getByRole("textbox", { name: "Username" }).fill("admin");
    await page.getByLabel("Password", { exact: true }).fill(FIRST);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByLabel("Current password").fill(FIRST);
    await page.getByLabel("New password", { exact: true }).fill(OWN);
    await page.getByLabel("Repeat new password").fill(OWN);
    await page.getByRole("button", { name: "Change password" }).click();
    await expect(page.getByRole("button", { name: /Project:/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /theme/ })).toBeVisible();
    await page.clock.runFor(30_000); // six of the bell's polls, had it been mounted
    await page.evaluate(() => 0);
    await expect(page.getByRole("button", { name: /^Notifications/ })).toHaveCount(0);
    expect(asked, "no notification request on a hosted instance").toEqual([]);
    const status = await page.evaluate(() => fetch("/api/v1/notifications").then((r) => r.status));
    expect(status).toBe(404);
  });
});
