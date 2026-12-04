import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { api, cleanup, dashboard, dialogs, enterPassphrase, exitWithin, killProcess, launch, launcher, newScratch, requestQuit, serverProcesses, stubDialogs } from "./fixtures/launch";

// TB-047 acceptance (ADR 0024) on the unpackaged shell: the OS notice, its suppression, the click, the badge and the switch. The
// operating system's own part (the real toast, Focus and Do Not Disturb, the badge look, the macOS prompt) is in MANUAL.md.
// The native calls are replaced through their module objects in the main process, as `stubDialogs` does: `Notification.isSupported`,
// `Notification.prototype.show`, `BrowserWindow.getFocusedWindow`, `app.setBadgeCount` and `BrowserWindow.prototype.setOverlayIcon`
// record what the shell asks for, so no toast shows and the test does not depend on the window manager's idea of focus. A click
// is `emit("click")` on a recorded instance. Opt-in suite, run by `pnpm test:e2e:desktop` and the CI job desktop-e2e.
//
// Not asserted here, by design: the "within 2 seconds" of criterion 5 (a bound on elapsed time proves nothing under load; the tests
// wait on the recorded call), the burst rule (criteria 8, 9: pure, in src/tb047-notices.test.ts), a quit that stops work (12: only
// `cancelled` ends then, which is never notified), the update notice (16: needs a release host, MANUAL.md N7) and the real focus.
// Criterion 23 is the existing "AC35" permission test in desktop.spec.ts, unchanged.

const WINDOWS = process.platform === "win32";
const PASSPHRASE = "correct horse battery staple";
const XML = '<testsuite><testcase name="N01 pay" time="1"/><testcase name="N02 refund"><failure message="Timeout 5000ms"/></testcase></testsuite>';

let scratch = "";
test.beforeEach(async () => {
  scratch = await newScratch();
});
test.afterEach(async () => {
  await cleanup(scratch);
});

type Focus = "none" | "dashboard" | "updates";

/** Records instead of showing; `supported` is what `Notification.isSupported()` answers. Call after the dashboard shows. */
async function stubNotices(app: ElectronApplication, supported = true, badgeThrows = false) {
  await app.evaluate(
    ({ Notification, BrowserWindow, app: electron }, options) => {
      const g = globalThis as any;
      g.__notices = [];
      g.__badge = [];
      g.__focus = "none";
      g.__focusCalls = [];
      (Notification as any).isSupported = () => options.supported;
      (Notification.prototype as any).show = function (this: any) {
        g.__notices.push({ title: this.title, body: this.body, urgency: this.urgency, instance: this });
      };
      (BrowserWindow as any).getFocusedWindow = () => {
        if (g.__focus === "none") return null;
        const pattern = g.__focus === "updates" ? /^file:.*updates\.html/ : /^http:\/\/127\.0\.0\.1:/;
        return BrowserWindow.getAllWindows().find((window) => !window.isDestroyed() && pattern.test(window.webContents.getURL())) ?? null;
      };
      const focus = BrowserWindow.prototype.focus;
      (BrowserWindow.prototype as any).focus = function (this: any, ...args: unknown[]) {
        g.__focusCalls.push(this.webContents.getURL());
        return (focus as any).apply(this, args);
      };
      (electron as any).setBadgeCount = (count: number) => {
        if (options.badgeThrows) throw new Error("no badge support on this launcher");
        g.__badge.push(String(count));
        return true;
      };
      // Windows: the overlay carries the count in its description; no image is the removed badge.
      (BrowserWindow.prototype as any).setOverlayIcon = function (_image: unknown, description: string) {
        g.__badge.push(_image ? description : "");
      };
    },
    { supported, badgeThrows },
  );
}

const setFocus = (app: ElectronApplication, focus: Focus) => app.evaluate((_, focus) => void ((globalThis as any).__focus = focus), focus);
const shown = (app: ElectronApplication): Promise<Array<{ title: string; body: string; urgency?: string }>> =>
  app.evaluate(() => ((globalThis as any).__notices as any[]).map(({ title, body, urgency }) => ({ title, body, urgency })));
const badgeLog = (app: ElectronApplication): Promise<string[]> => app.evaluate(() => [...((globalThis as any).__badge as string[])]);
const focusCalls = (app: ElectronApplication): Promise<string[]> => app.evaluate(() => [...((globalThis as any).__focusCalls as string[])]);
const clickNotice = (app: ElectronApplication, index: number) => app.evaluate((_, index) => void (globalThis as any).__notices[index].instance.emit("click"), index);

/** What the badge log ends with for `n` unread entries: the count (macOS, Linux) or the overlay description (Windows). */
const badgeFor = (n: number) => (n === 0 ? (WINDOWS ? "" : "0") : WINDOWS ? `${n} unread` : String(n));
async function expectBadge(app: ElectronApplication, n: number) {
  await expect.poll(async () => (await badgeLog(app)).at(-1), { message: `the badge for ${n} unread`, timeout: 30_000 }).toBe(badgeFor(n));
}
async function expectShown(app: ElectronApplication, count: number, message = `${count} notices shown`) {
  await expect.poll(async () => (await shown(app)).length, { message, timeout: 30_000 }).toBe(count);
}

const unique = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

/** A project and an ingest token; a CI upload is the way a run ends while the app is up. */
async function ingestSetup(page: Page): Promise<{ projectId: string; token: string }> {
  const project = await api(page, "POST", "/projects", { name: "Notices " + unique() });
  expect([200, 201], JSON.stringify(project.body)).toContain(project.status);
  const token = await api(page, "POST", `/projects/${project.body.id}/ingest-tokens`, { name: "CI" });
  expect(token.status, JSON.stringify(token.body)).toBe(201);
  return { projectId: project.body.id, token: token.body.token };
}

/** Uploads a result file with one failure: a `failed` run, one `run.failed` entry. Returns the run's id. */
async function uploadFailed(page: Page, token: string, label: string): Promise<string> {
  const reply = await page.evaluate(
    async ({ token, label, xml }) => {
      const answer = await fetch(`/api/v1/ingest?label=${encodeURIComponent(label)}`, {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" },
        body: xml,
      });
      return { status: answer.status, body: await answer.json() };
    },
    { token, label, xml: XML },
  );
  expect(reply.status, JSON.stringify(reply.body)).toBe(201);
  return reply.body.id;
}

const bell = (page: Page) => page.getByRole("button", { name: /^Notifications(, \d+ unread)?$/ });
const unreadOf = async (page: Page) => (await api(page, "GET", "/notifications")).body.unread as number;

test("AC1, AC5, AC10, AC20: with no window focused one run that failed gives exactly one notice with the fixed text; with the dashboard focused, none (and the badge still counts)", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  await stubNotices(app);
  const { token } = await ingestSetup(page);

  // Focused: the badge proves the shell handled the message, so the empty list proves a suppression, not a missing message.
  await setFocus(app, "dashboard");
  await uploadFailed(page, token, "Focused " + unique());
  await expectBadge(app, 1);
  expect(await shown(app), "AC10: the dashboard has focus").toEqual([]);

  await setFocus(app, "none");
  await uploadFailed(page, token, "Away " + unique());
  await expectBadge(app, 2);
  await expectShown(app, 1);
  const [notice] = await shown(app);
  expect(notice).toMatchObject({ title: "Run failed", body: "A run has failed." });
  expect(notice!.urgency, "AC13: the app asks for no urgent level").not.toBe("critical");
  expect(JSON.stringify(notice), "AC20: no label, count or error text").not.toMatch(/Away|Focused|Notices|Timeout|failed\)|1 failed/);
});

test("AC11: with the Updates window focused, no notice", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  await stubNotices(app);
  const { token } = await ingestSetup(page);
  await app.evaluate(({ Menu }) => {
    const find = (items: any[]): any => {
      for (const item of items) {
        if (/^(Check for Updates|Update available|Downloading)/.test(String(item.label ?? ""))) return item;
        const inner = item.submenu ? find(item.submenu.items) : undefined;
        if (inner) return inner;
      }
    };
    find(Menu.getApplicationMenu()?.items ?? [])?.click();
  });
  await expect
    .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((window) => !window.isDestroyed() && /^file:.*updates\.html/.test(window.webContents.getURL()))), { message: "the Updates window", timeout: 60_000 })
    .toBe(true);
  await setFocus(app, "updates");
  await uploadFailed(page, token, "Updates " + unique());
  await expectBadge(app, 1);
  expect(await shown(app)).toEqual([]);
  // The control: the same event with nothing focused is shown.
  await setFocus(app, "none");
  await uploadFailed(page, token, "Away " + unique());
  await expectShown(app, 1);
});

test("AC4, AC27, AC32: switched off, an eligible end gives no notice and no badge; switched on again it follows at once, with no restart", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  await stubNotices(app);
  const { token } = await ingestSetup(page);
  const off = await api(page, "PUT", "/notifications/settings", { desktop: false });
  expect(off.body.desktop).toEqual({ available: true, on: false });

  await uploadFailed(page, token, "Off " + unique());
  await expect.poll(() => unreadOf(page), { message: "the entry is in the app", timeout: 30_000 }).toBe(1);
  // The switch itself is the sentinel: its message comes after the end's, on one channel, so the end was handled before it.
  await api(page, "PUT", "/notifications/settings", { desktop: true });
  await expectBadge(app, 1);
  expect(await shown(app), "off: nothing was shown for the end").toEqual([]);
  // The shell redraws only when the icon would change (shownBadge in main.ts), so the switch off and the end while off leave
  // no call at all, and the badge log is what the switch on drew. Whether a zero is redrawn or not, a count never shows while off.
  const log = await badgeLog(app);
  expect(log.at(-1), "AC27: the switch on shows the count").toBe(badgeFor(1));
  expect(log.slice(0, -1).filter((drawn) => drawn !== badgeFor(0)), "AC27: no badge for a count while off").toEqual([]);

  await uploadFailed(page, token, "On " + unique());
  await expectShown(app, 1, "on again: the next end is shown");
});

test("AC29, AC31, AC32: the settings show the Desktop notifications switch, on at first start; turning it off survives a restart", async () => {
  test.setTimeout(300_000);
  // A memory key does not survive a restart; a passphrase does.
  const first = await launch(scratch, { passphrase: true });
  await enterPassphrase(await launcher(first.app), PASSPHRASE);
  let page = await dashboard(first.app);
  const open = async () => {
    await bell(page).click();
    await page.getByRole("button", { name: "Notification settings" }).click();
    const dialog = page.getByRole("dialog");
    const toggle = dialog.getByRole("switch", { name: "Desktop notifications" });
    await expect(toggle).toBeVisible();
    // The switch's input is visually hidden: the click goes to its label. `has` is matched inside the label, so the inner
    // locator must not start at the dialog (a locator through `dialog` never matches inside the label and the click timed out).
    const label = dialog.locator("label").filter({ has: page.getByRole("switch", { name: "Desktop notifications" }) });
    return { dialog, toggle, label };
  };
  let { dialog, toggle, label } = await open();
  await expect(toggle, "AC29: on at first start").toBeChecked();
  await expect(dialog.getByText("Your operating system can also block these in its own settings.")).toBeVisible();
  await label.click();
  await expect(toggle).not.toBeChecked();
  await expect.poll(async () => (await api(page, "GET", "/notifications/settings")).body.desktop.on, { message: "the switch is saved", timeout: 30_000 }).toBe(false);

  await requestQuit(first.app);
  await exitWithin(first.app, 90_000);

  const again = await launch(scratch, { passphrase: true });
  await enterPassphrase(await launcher(again.app), PASSPHRASE);
  page = await dashboard(again.app);
  ({ dialog, toggle, label } = await open());
  await expect(toggle, "AC31: still off after the restart").not.toBeChecked();
  // AC32 in the window: on again, no restart; the next end is shown.
  await stubNotices(again.app);
  await label.click();
  await expect(toggle).toBeChecked();
  await expect.poll(async () => (await api(page, "GET", "/notifications/settings")).body.desktop.on, { timeout: 30_000 }).toBe(true);
  const { token } = await ingestSetup(page);
  await uploadFailed(page, token, "Restarted " + unique());
  await expectShown(again.app, 1);
});

test("AC14, AC19: clicking the notice of a run restores and focuses the dashboard, shows that run's page and marks the entry read", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  await stubNotices(app);
  const { token } = await ingestSetup(page);
  const label = "Click " + unique();
  const runId = await uploadFailed(page, token, label);
  await expectShown(app, 1);
  expect(await unreadOf(page)).toBe(1);

  // Minimised, when the window manager allows it (a bare xvfb session may not): the click must bring the window back.
  const isMinimised = () =>
    app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((item) => /^http:\/\/127\.0\.0\.1:/.test(item.webContents.getURL()))!.isMinimized());
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((item) => /^http:\/\/127\.0\.0\.1:/.test(item.webContents.getURL()))!.minimize());
  const minimised = await expect.poll(isMinimised, { message: "the window minimised", timeout: 5_000 }).toBe(true).then(() => true, () => false);
  test.info().annotations.push({ type: "minimised", description: String(minimised) });
  const calls = (await focusCalls(app)).length;

  await clickNotice(app, 0);
  await expect.poll(() => page.url(), { message: "the dashboard is on the run", timeout: 30_000 }).toMatch(new RegExp(`#/runs/${runId}$`));
  await expect(page.getByText(label).first()).toBeVisible();
  const state = await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find((item) => /^http:\/\/127\.0\.0\.1:/.test(item.webContents.getURL()))!;
    return { minimised: window.isMinimized(), visible: window.isVisible() };
  });
  expect(state, "restored and shown").toEqual({ minimised: false, visible: true });
  expect((await focusCalls(app)).slice(calls).some((url) => /^http:\/\/127\.0\.0\.1:/.test(url)), "the dashboard was focused").toBe(true);
  await expect.poll(() => unreadOf(page), { message: "AC19: the entry is read", timeout: 30_000 }).toBe(0);
  await expectBadge(app, 0);
});

test("TB-078b AC28, AC30: nights the scheduler found missed give one notice with the fixed OS text; clicking it shows that project's Overview and marks the entry read", async () => {
  test.setTimeout(240_000);
  const { app, dataDir } = await launch(scratch);
  const page = await dashboard(app);
  await stubNotices(app);
  const id = unique();
  // A decoy that sorts first, so the dashboard shows another project when the notice is clicked.
  const decoy = await api(page, "POST", "/projects", { name: "A decoy " + id });
  expect([200, 201], JSON.stringify(decoy.body)).toContain(decoy.status);
  const project = await api(page, "POST", "/projects", { name: "Missed nights " + id });
  expect([200, 201], JSON.stringify(project.body)).toContain(project.status);
  const repository = await api(page, "POST", `/projects/${project.body.id}/repositories`, { name: "web", location: scratch });
  expect([200, 201], JSON.stringify(repository.body)).toContain(repository.status);
  const suite = await api(page, "POST", `/projects/${project.body.id}/suites`, { name: "Nightly " + id, kind: "vitest", repositoryId: repository.body.id });
  expect([200, 201], JSON.stringify(suite.body)).toContain(suite.status);
  // 12 hours from now: no night is on time, so every night since the save is a missed one, whatever the hour the test runs at.
  const time = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(Date.now() + 12 * 3_600_000));
  const saved = await api(page, "PUT", `/suites/${suite.body.id}/schedule`, { enabled: true, time });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  // The save is stamped now; move it two days back, in the shell's own data directory, as if the app had been closed since then.
  const db = new DatabaseSync(join(dataDir, "bench.db"), { timeout: 10_000 });
  try {
    db.prepare("UPDATE schedules SET saved_at = ? WHERE suite_id = ?").run(new Date(Date.now() - 2 * 86_400_000).toISOString(), suite.body.id);
  } finally {
    db.close();
  }

  // The scheduler checks every 30 s: wait for its notice (one per suite per check).
  await expect.poll(async () => (await shown(app)).length, { message: "the scheduler's missed-night notice", timeout: 90_000 }).toBe(1);
  const [notice] = await shown(app);
  expect(notice).toMatchObject({ title: "Scheduled run missed", body: "A scheduled run did not start." });
  expect(JSON.stringify(notice), "AC30: no suite or project name, no count").not.toMatch(/Nightly|Missed nights|[0-9]/);
  expect(await unreadOf(page)).toBe(1);

  await clickNotice(app, 0);
  await expect.poll(() => page.url(), { message: "the dashboard is on the project's Overview", timeout: 30_000 }).toMatch(new RegExp(`#/overview\\?project=${project.body.id}$`));
  await expect(page.getByRole("button", { name: "Project: Missed nights " + id })).toBeVisible();
  await expect(page.getByText(/^Next run: Nightly /)).toBeVisible();
  await expect(page.getByRole("list", { name: "Scheduled runs" }).getByText(/scheduled runs? missed at/).first()).toBeVisible();
  // The address still equals the link (the web never rewrites it), so the shell's mark-read rule holds.
  await expect.poll(() => unreadOf(page), { message: "the entry is read", timeout: 30_000 }).toBe(0);
  await expectBadge(app, 0);
});

test("AC15: clicking the notice of an AI job opens that job's page", async () => {
  test.setTimeout(240_000);
  // Agents that exit at once: the job ends `failed` (an `ai.failed` notice) without waiting for a model.
  const agents = join(scratch, "agents");
  mkdirSync(agents);
  for (const file of ["text-agent.mjs", "write-agent.mjs"]) writeFileSync(join(agents, file), "process.exit(1);\n");
  const { app } = await launch(scratch, { agents });
  const page = await dashboard(app);
  await stubNotices(app);
  const project = await api(page, "POST", "/projects", { name: "Notices job " + unique() });
  const title = "Notice job " + unique();
  const job = await api(page, "POST", `/projects/${project.body.id}/jobs`, { scenario: "cases-from-requirements", requirement: "3.1 Sum\n\nUsers sum two numbers.\n- Negative numbers are allowed.", title });
  expect(job.status, JSON.stringify(job.body)).toBe(201);
  await expectShown(app, 1, "the job ended and the notice is shown");
  expect((await shown(app))[0]!.title).toMatch(/^AI job (finished|failed)$/);
  await clickNotice(app, 0);
  await expect.poll(() => page.url(), { message: "the dashboard is on the job", timeout: 30_000 }).toMatch(new RegExp(`#/ai/jobs/${job.body.id}$`));
  await expect(page.getByText(title).first()).toBeVisible();
});

test("AC17: clicking the notice of an object that was deleted since shows the normal not-found message, and the app keeps running", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  await stubNotices(app);
  const { projectId, token } = await ingestSetup(page);
  const runId = await uploadFailed(page, token, "Gone " + unique());
  await expectShown(app, 1);
  const removed = await api(page, "DELETE", "/projects/" + projectId);
  expect([200, 204], JSON.stringify(removed.body)).toContain(removed.status);

  await clickNotice(app, 0);
  await expect.poll(() => page.url(), { timeout: 30_000 }).toMatch(new RegExp(`#/runs/${runId}$`));
  await expect(page.locator("main").getByText(/no longer exists|not found/i).first()).toBeVisible();
  expect(app.process().exitCode, "the app keeps running").toBeNull();
  expect((await api(page, "GET", "/projects")).status).toBe(200);
});

test("AC18: with only the launcher open, clicking a notice focuses the launcher and navigates nothing", async () => {
  test.setTimeout(240_000);
  const { app, dataDir } = await launch(scratch);
  const page = await dashboard(app);
  await stubNotices(app);
  const { token } = await ingestSetup(page);
  await uploadFailed(page, token, "Launcher " + unique());
  await expectShown(app, 1);
  // The server dies: the app shows its error screen in the launcher window (as in desktop.spec.ts AC28).
  const servers = await serverProcesses(dataDir);
  expect(servers).toHaveLength(1);
  killProcess(servers[0]!.pid);
  const screen = await launcher(app);
  await expect(screen.locator("#error-message")).toContainText("Test Bench stopped unexpectedly");
  const urls = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((window) => !window.isDestroyed()).map((window) => window.webContents.getURL()));
  const before = await urls();
  expect(before.some((url) => url.startsWith("http")), "no dashboard behind the error").toBe(false);
  const calls = (await focusCalls(app)).length;

  await clickNotice(app, 0);
  await expect.poll(async () => (await focusCalls(app)).length, { message: "the launcher was focused", timeout: 30_000 }).toBeGreaterThan(calls);
  const focused = (await focusCalls(app)).slice(calls);
  expect(focused.every((url) => url.startsWith("file:")), "only the launcher: " + focused.join(", ")).toBe(true);
  expect(await urls(), "nothing navigated and no window opened").toEqual(before);
});

test("TB-047: a click while a manual cycle has unsaved marks asks the page's own leave question; Stay keeps the mark and the app keeps running", async () => {
  test.setTimeout(240_000);
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  await stubNotices(app);
  await stubDialogs(app, "decline");
  const asked: string[] = [];
  page.on("dialog", (prompt) => {
    asked.push(prompt.message());
    void prompt.dismiss().catch(() => undefined);
  });
  const { projectId, token } = await ingestSetup(page);
  const made = await api(page, "POST", `/projects/${projectId}/cases`, { key: "NT01", title: "Notice case", status: "ready", steps: [{ action: "NT01 action 1", expected: "ok" }, { action: "NT01 action 2", expected: "ok" }] });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const cycle = await api(page, "POST", `/projects/${projectId}/cycles`, { name: "Notice cycle", filter: {} });
  expect(cycle.status, JSON.stringify(cycle.body)).toBe(201);
  await page.evaluate((id) => (location.hash = "#/manual/" + id), cycle.body.id);
  await expect(page.getByRole("region", { name: "Case NT01" })).toBeVisible();
  await page.getByRole("heading", { level: 2, name: "Notice case" }).click();
  await page.keyboard.press("p");
  await expect(page.getByText("1 unsaved")).toBeVisible();

  await uploadFailed(page, token, "Marks " + unique());
  await expectShown(app, 1);
  await expectBadge(app, 1);
  expect(await unreadOf(page)).toBe(1);
  await clickNotice(app, 0);
  await expect.poll(() => asked.length, { message: "the page asked its leave question", timeout: 30_000 }).toBeGreaterThan(0);
  expect(asked.join(" ")).toMatch(/unsaved marks in this cycle/);
  await expect(page.getByText("1 unsaved"), "Stay: the mark is kept").toBeVisible();
  expect(page.url()).toMatch(new RegExp(`#/manual/${cycle.body.id}$`));
  // The tester did not reach the run: the entry stays unread, in the list and on the badge.
  expect(await unreadOf(page), "Stay: the entry is still unread").toBe(1);
  expect((await badgeLog(app)).at(-1), "Stay: the badge still counts it").toBe(badgeFor(1));
  expect(app.process().exitCode).toBeNull();
  // Electron routes the page's own confirm() through the same message box call (buttons OK / Cancel, answered Cancel = Stay by
  // the stub): that one box is the page's leave question. The shell's own Leave / Stay box (quit flow) would be a second one.
  const shell = (await dialogs(app)).filter((box) => !/unsaved marks in this cycle/.test(JSON.stringify(box)));
  expect(shell, "the shell raised no box of its own").toEqual([]);
});

test("AC24, AC25, AC26: the badge follows the unread count, and reading everything removes it, also while the dashboard has focus", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  await stubNotices(app);
  await setFocus(app, "dashboard");
  const { token } = await ingestSetup(page);
  await uploadFailed(page, token, "Badge one " + unique());
  await expectBadge(app, 1);
  await uploadFailed(page, token, "Badge two " + unique());
  await expectBadge(app, 2);
  expect((await api(page, "POST", "/notifications/read-all")).body.unread).toBe(0);
  await expectBadge(app, 0);
});

test("AC28, AC33: a badge call that throws, and a system without a notification service, show no error and leave the in-app entry alone", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  await stubDialogs(app, "decline");
  // Windows uses the overlay icon, not setBadgeCount: the throwing badge (AC28) is Linux and macOS; AC33 runs everywhere.
  await stubNotices(app, false, !WINDOWS);
  const { token } = await ingestSetup(page);
  await uploadFailed(page, token, "Quiet " + unique());
  await expect.poll(() => unreadOf(page), { message: "the entry is in the app", timeout: 30_000 }).toBe(1);
  await expect(bell(page)).toHaveAccessibleName("Notifications, 1 unread");
  expect(await shown(app), "AC33: isSupported() is false, so nothing is raised").toEqual([]);
  expect(await dialogs(app), "no dialog").toEqual([]);
  expect(app.process().exitCode, "no crash").toBeNull();
  // The shell still answers: the next end gives its entry too.
  await uploadFailed(page, token, "Quiet again " + unique());
  await expect.poll(() => unreadOf(page), { timeout: 30_000 }).toBe(2);
  expect(app.windows().some((window) => window.url().startsWith("http"))).toBe(true);
});
