import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { hostname, userInfo } from "node:os";
import { join, relative } from "node:path";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import {
  activeTree,
  allFiles,
  api,
  appArgs,
  appEnv,
  cleanup,
  clickClosing,
  dashboard,
  dialogs,
  dialogsIn,
  ELECTRON,
  endSession,
  exitWithin,
  freePort,
  logFiles,
  newScratch,
  query,
  requestQuit,
  ROOT,
  seedActiveRun,
  serverProcesses,
  stubDialogs,
  whenClosed,
  type Options,
  type Session,
} from "./fixtures/launch";
import { makeSelfInstall } from "./fixtures/self-install";
import { checksumOf, downloadPath, HAS_INSTALLER, installerName, MB, minorAbove, OS_NAME, PAGE, ReleaseHost, type Release } from "./fixtures/release-host";

// TB-033 acceptance (ADR 0020) and TB-093a (ADR 0080: the GitHub feed, no token, the failure notice) on the unpackaged shell with a
// loopback release host that answers as GitHub does (`--release-source`, a dev argument).
// The packaged build, the real installers and the OS warnings are in MANUAL.md and RELEASE-CHECKLIST.md. Each test names its
// criterion. Pure rules (24 h, version order, suffix map, command quoting, source rules) are in src/acceptance.test.ts.
// "Nothing happens" is shown by `expectQuiet`: a bounded watch (about 2 s) over windows, menu and dialogs, because no event marks a non-event.
const WINDOWS = process.platform === "win32";
const INSTALLED = (JSON.parse(readFileSync(join(ROOT, "apps", "desktop", "package.json"), "utf8")) as { version: string }).version;
const NEW = minorAbove(INSTALLED);
const NEWER = minorAbove(INSTALLED, 2);
const HOUR = 3_600_000;
const NAME = installerName(NEW);
const needInstaller = () => test.skip(!HAS_INSTALLER, "no installer is built for this computer (Intel Mac, Windows on ARM, Linux arm64)");

let scratch = "";
let host: ReleaseHost;
let other: ReleaseHost;
const sessions: Session[] = [];
let restarts = 0;

test.beforeEach(async () => {
  scratch = await newScratch();
  host = await ReleaseHost.start();
  other = await ReleaseHost.start();
  restarts = 0;
});
test.afterEach(async () => {
  const stuck: Error[] = [];
  for (const session of sessions.splice(0)) await endSession(session).catch((error: Error) => stuck.push(error));
  await host.close();
  await other.close();
  await cleanup(scratch);
  if (stuck[0]) throw stuck[0];
});

const tick = (ms: number) => new Promise((done) => setTimeout(done, ms));
const newRelease = (extra: Partial<Release> = {}) => (host.releases = [{ tag: "v" + NEW, notes: "Fixes things.", ...extra }]);

interface StartOptions extends Options {
  /** The `--release-source` value; `null` passes none; default the loopback host. */
  source?: string | null;
  /** A file that records every message box (`dialogsIn` reads it, also after the app has exited). */
  dialogFile?: string;
  /** Dev arguments added after the release source (TB-093b: `--update-target` and `--update-tools`, the self-install seam). */
  extraArgs?: string[];
}

/** Starts the app with the release source argument and the quit/install confirmations answered "keep running". */
async function start(options: StartOptions = {}): Promise<Session> {
  const args = appArgs(scratch, options);
  const source = options.source === undefined ? host.source : options.source;
  if (source !== null) args.push("--release-source", source);
  args.push(...(options.extraArgs ?? []));
  const app = await electron.launch({ executablePath: ELECTRON, args, env: appEnv(options.env) });
  const output = { text: "" };
  for (const stream of [app.process().stdout, app.process().stderr]) stream?.on("data", (chunk) => (output.text += chunk));
  const session: Session = {
    app,
    pid: app.process().pid!,
    dataDir: options.dataDir ?? join(scratch, "data"),
    userData: options.userData ?? join(scratch, "user-data"),
    scratch,
    output,
    closed: whenClosed(app),
  };
  sessions.push(session);
  await stubDialogs(app, "decline", options.dialogFile);
  return session;
}

async function quit(session: Session) {
  const done = exitWithin(session.app, 90_000);
  await requestQuit(session.app);
  await done;
}

/**
 * The same app profile again (settings and updates folder), on a new data directory: a memory key does not survive a restart.
 * `afterQuit` runs once the old app is gone, so a test can edit settings.json without the app writing over it.
 */
async function restart(previous: Session, options: StartOptions = {}, afterQuit?: () => void): Promise<Session> {
  await quit(previous);
  afterQuit?.();
  return start({ ...options, userData: previous.userData, dataDir: join(scratch, "data-" + ++restarts) });
}

// ---- settings file ----

const settingsFile = (userData: string) => join(userData, "settings.json");
function readSettings(userData: string): Record<string, any> {
  try {
    return (JSON.parse(readFileSync(settingsFile(userData), "utf8")) as { updates?: Record<string, any> }).updates ?? {};
  } catch {
    return {};
  }
}
function writeSettings(userData: string, updates: Record<string, unknown>) {
  mkdirSync(userData, { recursive: true });
  writeFileSync(settingsFile(userData), JSON.stringify({ updates }));
}
const patchSettings = (userData: string, patch: Record<string, unknown>) => writeSettings(userData, { ...readSettings(userData), ...patch });
/** No automatic check at start: the last attempt was an hour ago. */
const recently = (extra: Record<string, unknown> = {}) => ({ lastAttempt: Date.now() - HOUR, ...extra });
const longAgo = () => Date.now() - 25 * HOUR;

// ---- windows and menu ----

const windowUrls = (app: ElectronApplication): Promise<string[]> =>
  // A window that is closing is destroyed between the list and the read: skip it.
  app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .filter((window: { isDestroyed(): boolean; webContents: { isDestroyed(): boolean } }) => !window.isDestroyed() && !window.webContents.isDestroyed())
      .map((window: { webContents: { getURL(): string } }) => window.webContents.getURL()),
  );
const isUpdatesUrl = (url: string) => url.startsWith("file:") && /updates\.html/.test(url);

/** The Updates window: the only page with the `testBenchUpdates` bridge. */
async function updatesWindow(app: ElectronApplication, timeout = 60_000): Promise<Page> {
  let found: Page | undefined;
  await expect
    .poll(
      async () => {
        for (const page of app.windows()) {
          const kind = await page.evaluate(() => typeof (window as unknown as { testBenchUpdates?: unknown }).testBenchUpdates).catch(() => "");
          if (kind === "object") {
            found = page;
            return true;
          }
        }
        return false;
      },
      { message: "the Updates window", timeout },
    )
    .toBe(true);
  return found!;
}
const updatesWindows = async (app: ElectronApplication) => (await windowUrls(app)).filter(isUpdatesUrl).length;

const heading = (page: Page) => page.locator("h1:visible");
const expectHeading = (page: Page, text: string | RegExp, timeout?: number) => expect(heading(page)).toHaveText(text, timeout === undefined ? {} : { timeout });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
/** The primary button of `Ready to install`; its label depends on the system (Close and install, Open disk image, Open installer). */
const install = (page: Page) => page.locator("#install:visible");
/**
 * Install stops the server before it opens the installer. `Server.stop` (src/server.ts) gives the server 45 s to end after
 * `shutdown`, asks its status for up to 5 s more, then kills it. On CI the server sometimes does not end within that grace
 * (cause unknown; quit tests such as AC23, AC24, AC32, AC37 then take 46 to 52 s), and the heading appears only after the
 * stop. A wait across that stop covers the status check, the grace and the kill, like the 90 s waits of the stop-and-install test.
 */
const STOP_WAIT_MS = 90_000;

/** Settings is a closed <details>: its controls cannot be used before the summary is opened. */
async function openSettings(page: Page) {
  const details = page.locator("details#settings");
  if (!(await details.evaluate((element: HTMLDetailsElement) => element.open))) await details.locator("summary").click();
  await expect(details).toHaveAttribute("open", "");
}

/** The label of the update item of the application menu (Help on Windows and Linux, the app menu on macOS). */
const menuLabel = (app: ElectronApplication): Promise<string | undefined> =>
  app.evaluate(({ Menu }) => {
    const find = (items: any[]): string | undefined => {
      for (const item of items) {
        if (/^(Check for Updates|Update available|Downloading)/.test(String(item.label ?? ""))) return String(item.label);
        const inner = item.submenu ? find(item.submenu.items) : undefined;
        if (inner !== undefined) return inner;
      }
    };
    return find(Menu.getApplicationMenu()?.items ?? []);
  });

async function clickUpdateItem(app: ElectronApplication) {
  const clicked = await app.evaluate(({ Menu }) => {
    const find = (items: any[]): any => {
      for (const item of items) {
        if (/^(Check for Updates|Update available|Downloading)/.test(String(item.label ?? ""))) return item;
        const inner = item.submenu ? find(item.submenu.items) : undefined;
        if (inner) return inner;
      }
    };
    const item = find(Menu.getApplicationMenu()?.items ?? []);
    item?.click();
    return item !== undefined;
  });
  expect(clicked, "the menu has an update item").toBe(true);
}

/** A manual check from the menu; returns the Updates window. */
async function manualCheck(app: ElectronApplication): Promise<Page> {
  await clickUpdateItem(app);
  return updatesWindow(app);
}

/** Nothing shown for about 2 s: no Updates window, the default menu label, no message box. */
async function expectQuiet(session: Session, label = /^Check for Updates/) {
  for (let i = 0; i < 10; i++) {
    expect((await windowUrls(session.app)).filter(isUpdatesUrl), "no Updates window").toEqual([]);
    expect(await menuLabel(session.app), "the menu label").toMatch(label);
    expect(await dialogs(session.app), "no message box").toEqual([]);
    await tick(200);
  }
}

/** Starts a new check from the open window and waits until it is running (held at the gate), so a stale screen cannot pass. */
async function recheck(win: Page, releases: Release[]) {
  host.releases = releases;
  host.hold("releases");
  await win.evaluate(() => (window as unknown as { testBenchUpdates: { check(): void } }).testBenchUpdates.check());
  await expectHeading(win, "Checking for updates…");
  host.open("releases");
}

// ---- the update flow ----

const updatesDir = (session: Session) => join(session.userData, "updates");
const names = async (session: Session) => (await allFiles(updatesDir(session))).map((file) => relative(updatesDir(session), file)).sort();

/** The shell's `shell.openPath` replaced: each path is appended to a file (the app may exit right after), and with `hold` the call stays pending. */
async function stubOpenPath(session: Session, hold = false, answer = "") {
  const file = join(scratch, "opened.log");
  await session.app.evaluate(({ shell }, { file, hold, answer }) => {
    const g = globalThis as any;
    (shell as any).openPath = (path: string) => {
      process.getBuiltinModule("node:fs").appendFileSync(file, path + "\n");
      g.__openCalls = (g.__openCalls ?? 0) + 1;
      return new Promise<string>((done) => {
        g.__openDone = () => done(answer);
        if (!hold) done(answer);
      });
    };
  }, { file, hold, answer });
  return {
    file,
    opened: () => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []),
    release: () => session.app.evaluate(() => (globalThis as any).__openDone?.()).catch(() => undefined),
  };
}

/**
 * Message boxes replaced, each appended as JSON to a file (the app may exit right after the last one). Every box answers
 * the first button at once, except the install confirmation when `holdConfirmation` is set: it stays open until `answer`.
 */
async function stubMessageBoxes(session: Session, holdConfirmation = false) {
  const file = join(scratch, "boxes.log");
  await session.app.evaluate(({ dialog }, { file, holdConfirmation }) => {
    const g = globalThis as any;
    (dialog as any).showMessageBox = (...args: any[]) => {
      const options = args[args.length - 1];
      process.getBuiltinModule("node:fs").appendFileSync(file, JSON.stringify(options) + "\n");
      if (holdConfirmation && options.title === "Install the update?") return new Promise((done) => (g.__confirm = () => done({ response: 0, checkboxChecked: false })));
      return Promise.resolve({ response: 0, checkboxChecked: false });
    };
  }, { file, holdConfirmation });
  return {
    shown: (): Array<{ type: string; title: string; message: string; detail: string; buttons: string[] }> =>
      existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [],
    answer: () => session.app.evaluate(() => (globalThis as any).__confirm()),
  };
}

/** The app up to "Update available" for `NEW`; returns the dashboard and the Updates window. */
async function toAvailable(options: StartOptions = {}) {
  if (host.releases.length === 0) newRelease();
  const session = await start(options);
  const dash = await dashboard(session.app);
  const win = await updatesWindow(session.app);
  await expectHeading(win, "Update available");
  return { session, dash, win };
}

async function toReady(options: StartOptions = {}) {
  const found = await toAvailable(options);
  await button(found.win, "Download").click();
  await expectHeading(found.win, "Ready to install");
  return found;
}

/** `userData/updates/<name>` of the standard release. */
const installerPath = (session: Session, label = NEW) => join(updatesDir(session), installerName(label));

// =====================================================================================================================
// When the check runs
// =====================================================================================================================

test("AC1: with no attempt in the last 24 hours, one check request is made, after the dashboard is shown", async () => {
  newRelease();
  writeSettings(join(scratch, "user-data"), { lastAttempt: longAgo() });
  const ref: { app?: ElectronApplication } = {};
  let shown: boolean | undefined;
  host.onRequest = async (request) => {
    if (!request.path.endsWith("/releases")) return;
    while (!ref.app) await tick(20);
    shown = await ref.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().some((window: any) => /^http:\/\/127\.0\.0\.1:\d+\//.test(window.webContents.getURL()) && window.isVisible()),
    );
  };
  const session = await start();
  ref.app = session.app;
  await dashboard(session.app);
  await expect.poll(() => host.releasesRequests().length, { message: "the check request" }).toBe(1);
  expect(shown, "the dashboard was visible when the request arrived").toBe(true);
  const [request] = host.releasesRequests();
  expect([request!.method, request!.query]).toEqual(["GET", "per_page=30"]);
  await updatesWindow(session.app);
  expect(host.requests.filter((item) => !item.path.endsWith("/SHA256SUMS")), "one check, nothing else yet").toHaveLength(1);
  expect(readSettings(session.userData).lastAttempt, "the attempt is recorded").toBeGreaterThan(Date.now() - 5 * 60_000);
});

test("AC2: a release host that answers late does not delay the dashboard", async () => {
  newRelease();
  host.hold("releases");
  const session = await start();
  await dashboard(session.app, 60_000);
  await expect.poll(() => host.held("releases"), { message: "the check request is waiting at the host" }).toBe(1);
  expect(await updatesWindows(session.app), "nothing shown while the host is silent").toBe(0);
  host.open("releases");
  await expectHeading(await updatesWindow(session.app), "Update available");
});

test("AC3: an attempt less than 24 hours ago, successful or not, makes no request at start", async () => {
  newRelease();
  const attempt = Date.now() - 23 * HOUR;
  writeSettings(join(scratch, "user-data"), { lastAttempt: attempt });
  const session = await start();
  await dashboard(session.app);
  await expectQuiet(session);
  expect(host.requests, "no request at all").toEqual([]);
  expect(readSettings(session.userData).lastAttempt, "the start did not count as an attempt").toBe(attempt);
  // The host is reachable: a manual check (AC6) reaches it.
  await manualCheck(session.app);
  await expect.poll(() => host.releasesRequests().length).toBe(1);
});

test("AC5: with automatic check off nothing is requested at start, and the choice survives a restart", async () => {
  host.releases = [{ tag: "v" + INSTALLED }];
  writeSettings(join(scratch, "user-data"), recently());
  const first = await start();
  await dashboard(first.app);
  const win = await manualCheck(first.app);
  await expectHeading(win, `Test Bench ${INSTALLED} is up to date`);
  const box = win.getByLabel("Check for updates automatically");
  await expect(box).toBeChecked();
  await openSettings(win);
  await box.uncheck();
  await expect.poll(() => readSettings(first.userData).autoCheck, { message: "the switch is saved" }).toBe(false);

  host.requests.length = 0;
  const second = await restart(first, {}, () => patchSettings(first.userData, { lastAttempt: longAgo() }));
  await dashboard(second.app);
  await expectQuiet(second);
  expect(host.requests, "no request with the switch off, even after 24 hours").toEqual([]);
  const again = await manualCheck(second.app);
  await expect(again.getByLabel("Check for updates automatically")).not.toBeChecked();
  expect(readSettings(second.userData).autoCheck).toBe(false);
});

test("AC6: a manual check from the menu runs now, whatever the 24 hours", async () => {
  host.releases = [{ tag: "v" + INSTALLED }];
  writeSettings(join(scratch, "user-data"), recently({ lastAttempt: Date.now() - 60_000 }));
  const session = await start();
  await dashboard(session.app);
  expect(await menuLabel(session.app)).toMatch(/^Check for Updates/);
  const win = await manualCheck(session.app);
  await expect.poll(() => host.releasesRequests().length).toBe(1);
  await expectHeading(win, `Test Bench ${INSTALLED} is up to date`);
  // From the open window too (any state).
  await button(win, "Check for updates").click();
  await expect.poll(() => host.releasesRequests().length).toBe(2);
});

test("AC7: a shell with no release source makes no automatic or manual request", async () => {
  newRelease();
  const session = await start({ source: null });
  await dashboard(session.app);
  await expectQuiet(session);
  const win = await manualCheck(session.app);
  await expectHeading(win, "Updates are not set up in this build");
  expect(host.requests, "no request to any host").toEqual([]);
  expect(other.requests).toEqual([]);
});

test("TB-093 AC2: a release source that is not the GitHub form (the old GitLab form, a trailing slash, a query) is refused and the app checks nothing", async () => {
  newRelease();
  const refused = [`${host.origin}/api/v4/projects/1`, `${host.source}/`];
  let session = await start({ source: refused[0]! });
  for (const [index, source] of refused.entries()) {
    if (index > 0) session = await restart(session, { source });
    await dashboard(session.app);
    await expectQuiet(session);
    const win = await manualCheck(session.app);
    await expectHeading(win, "Updates are not set up in this build");
    expect(host.requests, `no request for ${source}`).toEqual([]);
  }
});

// =====================================================================================================================
// What the check finds
// =====================================================================================================================

test("AC8: a manual check on the newest installed version says it is up to date; an automatic one shows nothing", async () => {
  host.releases = [{ tag: "v" + INSTALLED }];
  writeSettings(join(scratch, "user-data"), { lastAttempt: longAgo() });
  const session = await start();
  await dashboard(session.app);
  await expect.poll(() => host.releasesRequests()[0]?.done, { message: "the automatic check was answered" }).toBe(true);
  await expectQuiet(session);
  const win = await manualCheck(session.app);
  await expectHeading(win, `Test Bench ${INSTALLED} is up to date`);
});

test("AC9: an automatic check that finds a newer version opens the Updates window once, with the notes and the three choices", async () => {
  needInstaller();
  newRelease({ notes: "Release notes: faster runs." });
  const { session, win } = await toAvailable();
  await expect(win.getByText(INSTALLED, { exact: true }).first()).toBeVisible();
  await expect(win.getByText(NEW, { exact: true }).first()).toBeVisible();
  await expect(win.locator("#notes")).toHaveText("Release notes: faster runs.");
  for (const name of ["Download", "Later", "Skip this version"]) await expect(button(win, name)).toBeVisible();
  expect(await updatesWindows(session.app), "one window").toBe(1);
});

test("AC10: while a run is active a found update opens no window; the menu says Update available until the tester opens it", async () => {
  needInstaller();
  newRelease();
  host.hold("releases");
  const session = await start();
  const page = await dashboard(session.app);
  await expect.poll(() => host.held("releases"), { message: "the check waits at the host" }).toBe(1);
  const seed = await seedActiveRun(page, scratch, "Update run");
  await activeTree(seed);
  expect((await api(page, "GET", "/runs/" + seed.runId)).body.status).toBe("running");
  host.open("releases");
  await expect.poll(() => menuLabel(session.app), { message: "the menu names the version" }).toBe(`Update available: ${NEW}`);
  await expectQuiet(session, new RegExp(`^Update available: ${NEW.replaceAll(".", "\\.")}$`));
  const requests = host.releasesRequests().length;
  await clickUpdateItem(session.app);
  await expectHeading(await updatesWindow(session.app), "Update available");
  expect(host.releasesRequests().length, "opening it from the menu runs no new check").toBe(requests);
});

test("AC11 and AC13: versions compare as numbers per part, and the highest is chosen, not the latest published", async () => {
  needInstaller();
  host.releases = [{ tag: "v0.9.0" }, { tag: "v0.10.0" }, { tag: "v0.3.0" }, { tag: "v" + INSTALLED }];
  const { win } = await toAvailable();
  await expect(win.getByText("0.10.0", { exact: true })).toBeVisible();
  expect(host.sumsRequests().map((request) => request.path), "only the chosen release's checksums were read").toEqual(
    [downloadPath("0.10.0", "SHA256SUMS")],
  );
});

test("AC12: a published version lower than or equal to the installed one is up to date and never offered", async () => {
  needInstaller();
  host.releases = [{ tag: "v" + INSTALLED }];
  writeSettings(join(scratch, "user-data"), recently());
  const session = await start();
  await dashboard(session.app);
  const win = await manualCheck(session.app);
  await expectHeading(win, `Test Bench ${INSTALLED} is up to date`);
  await recheck(win, [{ tag: "v0.0.1" }]);
  await expectHeading(win, `Test Bench ${INSTALLED} is up to date`);
  await recheck(win, [{ tag: "v0.0.1" }, { tag: "v" + NEW }]);
  await expectHeading(win, "Update available");
  expect(host.installerRequests(), "no installer file was requested").toEqual([]);
  expect(host.sumsRequests().every((request) => request.path.includes(`/v${NEW}/`)), "the older release was not looked at").toBe(true);
});

test("AC14: a pre-release is not offered unless the option is on", async () => {
  needInstaller();
  host.releases = [{ tag: `v${NEWER}-rc.1` }, { tag: "v" + INSTALLED }];
  writeSettings(join(scratch, "user-data"), recently());
  const session = await start();
  await dashboard(session.app);
  const win = await manualCheck(session.app);
  await expect(win.getByLabel("Include pre-release versions")).not.toBeChecked();
  await expectHeading(win, `Test Bench ${INSTALLED} is up to date`);
  expect(host.sumsRequests(), "the rc was not even looked at").toEqual([]);
});

test("AC15: with the option on, an rc of a higher X.Y.Z is offered as a pre-release; an rc of the same X.Y.Z is not; a final beats its rc", async () => {
  needInstaller();
  host.releases = [{ tag: `v${NEWER}-rc.1` }];
  writeSettings(join(scratch, "user-data"), recently({ includePrerelease: true }));
  const session = await start();
  await dashboard(session.app);
  const win = await manualCheck(session.app);
  await expect(win.getByLabel("Include pre-release versions")).toBeChecked();
  await expectHeading(win, "Update available");
  await expect(win.getByText("Pre-release", { exact: true })).toBeVisible();
  await expect(win.getByText(`${NEWER}-rc.1`)).toBeVisible();

  await recheck(win, [{ tag: `v${INSTALLED}-rc.2` }]);
  await expectHeading(win, `Test Bench ${INSTALLED} is up to date`);

  await recheck(win, [{ tag: `v${NEWER}-rc.9` }, { tag: `v${NEWER}-rc.10` }]);
  await expectHeading(win, "Update available");
  await expect(win.getByText(`${NEWER}-rc.10`)).toBeVisible();

  await recheck(win, [{ tag: `v${NEWER}-rc.10` }, { tag: `v${NEWER}` }, { tag: `v${NEWER}-rc.9` }]);
  await expectHeading(win, "Update available");
  await expect(win.getByText("Pre-release", { exact: true })).toBeHidden();
  await expect(win.getByText(NEWER, { exact: true })).toBeVisible();

  // Untagged, draft and odd tags are ignored.
  await recheck(win, [{ tag: `v${NEWER}`, draft: true }, { tag: NEWER }, { tag: "v9.9" }, { tag: "v9.9.9-beta.1" }, { tag: "v" + NEW }]);
  await expectHeading(win, "Update available");
  await expect(win.getByText(NEW, { exact: true })).toBeVisible();
});

test("AC15: the pre-release switch is saved, and a tester who turns it on sees the rc at the next check", async () => {
  needInstaller();
  host.releases = [{ tag: `v${NEWER}-rc.1` }];
  writeSettings(join(scratch, "user-data"), recently());
  const session = await start();
  await dashboard(session.app);
  const win = await manualCheck(session.app);
  await expectHeading(win, `Test Bench ${INSTALLED} is up to date`);
  await openSettings(win);
  await win.getByLabel("Include pre-release versions").check();
  await expect.poll(() => readSettings(session.userData).includePrerelease).toBe(true);
  await recheck(win, host.releases);
  await expectHeading(win, "Update available");
});

test("AC16: a release without the installer link, or without its line in SHA256SUMS, is not offered; a manual check says so", async () => {
  needInstaller();
  // Automatic: nothing shown.
  newRelease({ assets: [`test-bench-${NEW}-other.bin`, "SHA256SUMS"] });
  writeSettings(join(scratch, "user-data"), { lastAttempt: longAgo() });
  const session = await start();
  await dashboard(session.app);
  await expect.poll(() => host.releasesRequests()[0]?.done).toBe(true);
  await expectQuiet(session);
  // Manual: the version exists, no installer yet.
  const win = await manualCheck(session.app);
  const no = `Test Bench ${NEW} has no installer for this computer yet`;
  await expectHeading(win, no);
  await expect(button(win, "Download")).toHaveCount(0);

  // The dmg is there and the SHA256SUMS asset is not (criterion 4): nothing is offered, and the sums are not even asked for.
  await recheck(win, [{ tag: "v" + NEW, assets: [NAME] }]);
  await expectHeading(win, no);
  expect(host.sumsRequests(), "the SHA256SUMS asset is missing: its file is not requested").toEqual([]);

  await recheck(win, [{ tag: "v" + NEW }]);
  await expectHeading(win, "Update available");

  host.cfg.sumsMode = "missing-line";
  await recheck(win, host.releases);
  await expectHeading(win, no);

  host.cfg.sumsMode = "ok";
  host.cfg.sumsStatus = 404;
  await recheck(win, host.releases);
  await expectHeading(win, no);
  expect(host.installerRequests(), "nothing was downloaded").toEqual([]);
});

test("AC17: where no installer is built, the window offers no Download", async () => {
  test.skip(HAS_INSTALLER, "this computer has an installer; the suffix map is in src/acceptance.test.ts");
  newRelease();
  const { win } = await toAvailable();
  await expect(button(win, "Download")).toBeHidden();
  expect(host.sumsRequests(), "no file name was built for this computer").toEqual([]);
});

test("AC18: release notes are shown as plain text; markup and script in them do not run; notes are cut at 4000 characters", async () => {
  needInstaller();
  const markup = `<script>window.__pwned = 1</script><img src=x onerror="window.__pwned = 2"><b>bold</b> [link](http://127.0.0.1:1/)`;
  newRelease({ notes: markup + "\n" + "\u03a9".repeat(5000), htmlUrl: "http://127.0.0.1:1/release" });
  const { win } = await toAvailable();
  const text = await win.locator("#notes").innerText();
  expect(text).toContain("<script>window.__pwned = 1</script>");
  expect(text).toContain('<img src=x onerror="window.__pwned = 2">');
  expect(text).toContain("<b>bold</b>");
  expect((await win.locator("#notes").textContent())!.length, "cut at 4000").toBe(4000);
  await expect(win.getByText("(shortened)")).toBeVisible();
  expect(await win.evaluate(() => (window as any).__pwned), "no script ran").toBeUndefined();
  expect(await win.locator("#notes img, #notes b, #notes a, #notes script").count(), "no element made from the notes").toBe(0);
  // Only an https page on the release host is offered; this host is http.
  await expect(button(win, "Open release page")).toBeHidden();
});

// =====================================================================================================================
// Dismiss and skip
// =====================================================================================================================

test("AC19: Later closes the window and it does not open again; the menu names the version; closing with the window button keeps the app", async () => {
  needInstaller();
  newRelease();
  writeSettings(join(scratch, "user-data"), { lastAttempt: longAgo() });
  const { session, win } = await toAvailable();
  await clickClosing(button(win, "Later"));
  await expect.poll(() => updatesWindows(session.app), { message: "the window closes" }).toBe(0);
  await expectQuiet(session, new RegExp(`^Update available: ${NEW.replaceAll(".", "\\.")}$`));
  expect(session.app.process().exitCode, "the app stays open").toBeNull();
  // From the menu it opens again; closing it with the window's own close keeps the app and the label.
  await clickUpdateItem(session.app);
  const again = await updatesWindow(session.app);
  await expectHeading(again, "Update available");
  await session.app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) if (/updates\.html/.test(window.webContents.getURL())) window.close();
  });
  await expect.poll(() => updatesWindows(session.app)).toBe(0);
  expect(session.app.process().exitCode).toBeNull();
  expect((await windowUrls(session.app)).some((url) => url.startsWith("http://127.0.0.1:")), "the dashboard is still there").toBe(true);
  expect(await menuLabel(session.app)).toBe(`Update available: ${NEW}`);
  // The next start (24 hours later) announces it again.
  const next = await restart(session, {}, () => patchSettings(session.userData, { lastAttempt: longAgo() }));
  await dashboard(next.app);
  await expectHeading(await updatesWindow(next.app), "Update available");
});

test("AC20 and AC21: a skipped version is not announced after a restart; a higher one is", async () => {
  needInstaller();
  newRelease();
  writeSettings(join(scratch, "user-data"), { lastAttempt: longAgo() });
  const first = (await toAvailable()).session;
  await clickClosing(button(await updatesWindow(first.app), "Skip this version"));
  await expect.poll(() => readSettings(first.userData).skipped).toBe(NEW);
  await expect.poll(() => updatesWindows(first.app)).toBe(0);

  host.requests.length = 0;
  const second = await restart(first, {}, () => patchSettings(first.userData, { lastAttempt: longAgo() }));
  await dashboard(second.app);
  await expect.poll(() => host.releasesRequests()[0]?.done, { message: "the check ran" }).toBe(true);
  await expectQuiet(second);
  expect(readSettings(second.userData).skipped, "the choice survived the restart").toBe(NEW);

  host.releases = [{ tag: "v" + NEW }, { tag: "v" + NEWER }];
  const third = await restart(second, {}, () => patchSettings(second.userData, { lastAttempt: longAgo() }));
  await dashboard(third.app);
  const win = await updatesWindow(third.app);
  await expectHeading(win, "Update available");
  await expect(win.getByText(NEWER, { exact: true })).toBeVisible();
});

test("AC22: a manual check shows a skipped version as available again and clears the skip", async () => {
  needInstaller();
  newRelease();
  writeSettings(join(scratch, "user-data"), recently({ skipped: NEW }));
  const session = await start();
  await dashboard(session.app);
  await expectQuiet(session);
  const win = await manualCheck(session.app);
  await expectHeading(win, "Update available");
  await expect(win.getByText(NEW, { exact: true })).toBeVisible();
  await expect.poll(() => readSettings(session.userData).skipped, { message: "the skip is cleared" }).toBeUndefined();
});

// =====================================================================================================================
// Offline and failures of the check
// =====================================================================================================================

const RATE_LIMITED = /GitHub is limiting requests from this network\. Try again in a few minutes\./;
type Failure = { name: string; arrange: () => Promise<string | void>; ended: () => boolean | undefined; text: RegExp };
const failures: Failure[] = [
  { name: "no network", arrange: async () => `http://127.0.0.1:${await freePort()}/repos/hakienit/test-bench-releases`, ended: () => true, text: /cannot reach the release page/i },
  { name: "HTTP 500", arrange: async () => void (host.cfg.releasesStatus = 500), ended: () => host.releasesRequests()[0]?.done, text: /unexpected answer/i },
  { name: "HTTP 401", arrange: async () => void (host.cfg.releasesStatus = 401), ended: () => host.releasesRequests()[0]?.done, text: /unexpected answer/i },
  { name: "HTTP 403 without the rate limit header", arrange: async () => void (host.cfg.releasesStatus = 403), ended: () => host.releasesRequests()[0]?.done, text: /unexpected answer/i },
  { name: "HTTP 403 with x-ratelimit-remaining above 0", arrange: async () => void Object.assign(host.cfg, { releasesStatus: 403, releasesHeaders: { "x-ratelimit-remaining": "7" } }), ended: () => host.releasesRequests()[0]?.done, text: /unexpected answer/i },
  { name: "HTTP 429", arrange: async () => void (host.cfg.releasesStatus = 429), ended: () => host.releasesRequests()[0]?.done, text: RATE_LIMITED },
  { name: "HTTP 403 with x-ratelimit-remaining 0", arrange: async () => void Object.assign(host.cfg, { releasesStatus: 403, releasesHeaders: { "x-ratelimit-remaining": "0" } }), ended: () => host.releasesRequests()[0]?.done, text: RATE_LIMITED },
  { name: "HTTP 404", arrange: async () => void (host.cfg.releasesStatus = 404), ended: () => host.releasesRequests()[0]?.done, text: /unexpected answer/i },
  { name: "an answer over 1 MB", arrange: async () => void (host.cfg.releasesOversize = true), ended: () => host.releasesRequests()[0]?.done || host.releasesRequests()[0]?.aborted, text: /unexpected answer/i },
  { name: "text that is not JSON", arrange: async () => void (host.cfg.releasesBody = "<html>not json"), ended: () => host.releasesRequests()[0]?.done, text: /unexpected answer/i },
  { name: "JSON that is not a list", arrange: async () => void (host.cfg.releasesBody = '{"message":"oops"}'), ended: () => host.releasesRequests()[0]?.done, text: /unexpected answer/i },
  { name: "no answer in 10 seconds", arrange: async () => void host.hold("releases"), ended: () => host.releasesRequests()[0]?.aborted, text: /did not answer within 10 seconds|cannot reach/i },
];

for (const failure of failures) {
  test(`AC23: an automatic check that meets ${failure.name} shows nothing and is not repeated`, async () => {
    newRelease();
    const source = await failure.arrange();
    writeSettings(join(scratch, "user-data"), { lastAttempt: longAgo() });
    const session = await start({ source: typeof source === "string" ? source : undefined });
    await dashboard(session.app);
    await expect.poll(() => readSettings(session.userData).lastAttempt, { message: "the attempt is recorded, success or not", timeout: 60_000 }).toBeGreaterThan(Date.now() - 10 * 60_000);
    await expect.poll(() => failure.ended(), { message: "the attempt ended", timeout: 60_000 }).toBeTruthy();
    await expectQuiet(session);
    expect(host.releasesRequests().length, "no second attempt").toBeLessThanOrEqual(1);
    // The same start counts: a restart within 24 hours makes no request.
    host.releases = [{ tag: "v" + NEW }];
    host.cfg = { ...host.cfg, releasesStatus: 200, releasesBody: undefined, releasesOversize: false };
    host.open("releases");
    host.requests.length = 0;
    const next = await restart(session);
    await dashboard(next.app);
    await expectQuiet(next);
    expect(host.requests, "no automatic attempt before 24 hours").toEqual([]);
  });

  test(`AC24: a manual check that meets ${failure.name} says what failed and offers Try again`, async () => {
    newRelease();
    const source = await failure.arrange();
    writeSettings(join(scratch, "user-data"), recently());
    const session = await start({ source: typeof source === "string" ? source : undefined });
    await dashboard(session.app);
    const win = await manualCheck(session.app);
    await expectHeading(win, "Could not check for updates", 60_000);
    await expect(win.locator("#failed-text")).toHaveText(failure.text);
    await expect(button(win, "Try again")).toBeVisible();
    await expect(button(win, "Download")).toBeHidden();
    expect(await win.evaluate(() => document.body.textContent), "no wording about signing in or a token (criterion 12)").not.toMatch(/token|\bsign[ -]?in\b/i);
  });
}

test("AC24: Try again checks again and shows the result", async () => {
  needInstaller();
  newRelease();
  host.cfg.releasesStatus = 500;
  writeSettings(join(scratch, "user-data"), recently());
  const session = await start();
  await dashboard(session.app);
  const win = await manualCheck(session.app);
  await expectHeading(win, "Could not check for updates");
  host.cfg.releasesStatus = 200;
  await button(win, "Try again").click();
  await expectHeading(win, "Update available");
  expect(host.releasesRequests()).toHaveLength(2);
});

// =====================================================================================================================
// Download and progress
// =====================================================================================================================

test("AC25: Download marks the Download step and shows percent, size, speed, time left, refreshed at least once a second", async () => {
  needInstaller();
  host.cfg.installerSize = 3 * MB;
  host.cfg.installerChunk = 64 * 1024;
  host.cfg.installerEveryMs = 100;
  const { win } = await toAvailable();
  await win.evaluate(() => {
    const seen: Array<{ at: number; text: string }> = [];
    (window as any).__progress = seen;
    new MutationObserver(() => {
      const text = document.getElementById("progress-size")!.textContent ?? "";
      if (text && text !== seen.at(-1)?.text) seen.push({ at: Date.now(), text });
    }).observe(document.getElementById("progress-size")!, { childList: true, characterData: true, subtree: true });
  });
  await button(win, "Download").click();
  await expectHeading(win, "Downloading");
  await expect(heading(win)).toBeFocused();
  await expect(win.locator('[aria-current="step"]')).toHaveText("Download");
  await expect(win.getByRole("progressbar")).toBeVisible();
  await expect(win.getByText(/^\d+\.\d of \d+\.\d MB$/)).toBeVisible();
  await expect(win.getByText(/^\d+%$/)).toBeVisible();
  await expect(win.getByText(/^Speed: /)).toBeVisible();
  await expect(win.getByText(/^Time left: /)).toBeVisible();
  await expect(button(win, "Cancel")).toBeVisible();
  await expectHeading(win, "Ready to install", 60_000);
  const seen = (await win.evaluate(() => (window as any).__progress)) as Array<{ at: number; text: string }>;
  expect(seen.length, "the size text changed several times").toBeGreaterThanOrEqual(3);
  const gaps = seen.slice(1).map((item, index) => item.at - seen[index]!.at);
  expect(Math.max(...gaps), `gaps between updates in ms: ${gaps.join(",")}`).toBeLessThanOrEqual(1500);
  const span = seen.at(-1)!.at - seen[0]!.at;
  expect(seen.length, "at most about four updates a second").toBeLessThanOrEqual(Math.ceil(span / 250) + 2);
});

test("AC56: the progress bar is a progressbar whose value moves in steps of 10 percent", async () => {
  needInstaller();
  host.cfg.installerSize = 4 * MB;
  host.cfg.installerChunk = 256 * 1024;
  host.cfg.installerEveryMs = 150;
  host.cfg.installerHoldAt = 2 * MB;
  host.hold("installer");
  const { win } = await toAvailable();
  await button(win, "Download").click();
  const bar = win.getByRole("progressbar");
  await expect(bar).toBeVisible();
  await expect.poll(() => host.held("installer")).toBe(1);
  const values = new Set<number>();
  await expect
    .poll(async () => {
      const value = await bar.getAttribute("aria-valuenow");
      if (value !== null) values.add(Number(value));
      return value !== null && Number(value) >= 10;
    })
    .toBe(true);
  for (const value of values) expect(value % 10, `aria-valuenow ${value}`).toBe(0);
  expect(await bar.getAttribute("aria-valuemin")).toBe("0");
  expect(await bar.getAttribute("aria-valuemax")).toBe("100");
  host.open("installer");
  await expectHeading(win, "Ready to install", 60_000);
});

test("AC26: a download with no announced size shows bytes and speed with an unfilled bar and no percent", async () => {
  needInstaller();
  host.cfg.installerNoLength = true;
  host.cfg.installerHoldAt = MB;
  host.hold("installer");
  const { win } = await toAvailable();
  await button(win, "Download").click();
  await expect.poll(() => host.held("installer")).toBe(1);
  const bar = win.getByRole("progressbar");
  await expect(bar).toBeVisible();
  await expect(win.getByText(/^\d+\.\d MB downloaded$/)).toBeVisible();
  await expect(win.getByText(/^Speed: /)).toBeVisible();
  await expect(bar).not.toHaveAttribute("aria-valuenow");
  await expect(win.getByText(/^\d+%$/)).toBeHidden();
  // TB-045 B2: with no size the bar is indeterminate (it moves), not a fill at a width that would claim progress.
  await expect(bar).toHaveClass(/indeterminate/);
  await expect(bar).toHaveAttribute("aria-valuetext", "Size unknown");
  expect(await win.locator("#bar-fill").evaluate((element) => element.style.width), "no width set").toBe("");
  host.open("installer");
  await expectHeading(win, "Ready to install", 60_000);
});

test("AC27: Cancel stops the download within 2 seconds, deletes the partial file and shows Update available with `Download cancelled`", async () => {
  needInstaller();
  host.cfg.installerSize = 4 * MB;
  host.cfg.installerHoldAt = MB;
  host.hold("installer");
  const { session, win } = await toAvailable();
  await button(win, "Download").click();
  await expect.poll(() => host.held("installer")).toBe(1);
  await expect.poll(async () => (await names(session)).join(), { message: "a partial file exists" }).toBe(NAME + ".part");
  await button(win, "Cancel").click();
  await expectHeading(win, "Update available", 2_500);
  await expect(win.getByText("Download cancelled")).toBeVisible();
  await expect(win.getByRole("alert").filter({ hasText: /interrupted|could not/i })).toHaveCount(0);
  expect(await names(session), "the partial file is deleted").toEqual([]);
  await expect.poll(() => host.installerRequests()[0]?.aborted, { message: "the connection was closed" }).toBe(true);
  await expect(button(win, "Download")).toBeVisible();
});

test("AC28: a connection that drops ends in `Download interrupted`, nothing is left, and Try again starts from zero", async () => {
  needInstaller();
  host.cfg.installerSize = 4 * MB;
  host.cfg.installerDropAt = MB;
  const { session, win } = await toAvailable();
  await button(win, "Download").click();
  await expectHeading(win, "Download interrupted");
  await expect(win.locator("#failed-text")).toContainText("Nothing was installed");
  await expect(button(win, "Try again")).toBeVisible();
  await expect(install(win)).toHaveCount(0);
  expect(await names(session), "the partial file is deleted").toEqual([]);

  host.cfg.installerDropAt = undefined;
  await button(win, "Try again").click();
  await expectHeading(win, "Ready to install", 60_000);
  const requests = host.installerRequests();
  expect(requests).toHaveLength(2);
  expect(requests[1]!.headers.range, "from zero: no range request").toBeUndefined();
  expect(await names(session)).toEqual([NAME]);
});

test("AC28: 30 seconds without data ends in `Download interrupted` and deletes the partial file", async () => {
  needInstaller();
  test.setTimeout(150_000);
  host.cfg.installerSize = 4 * MB;
  host.cfg.installerStallAt = MB;
  const { session, win } = await toAvailable();
  await button(win, "Download").click();
  await expect.poll(async () => (await names(session)).join(), { message: "a partial file exists" }).toBe(NAME + ".part");
  await expectHeading(win, "Download interrupted", 60_000);
  await expect(win.locator("#failed-text")).toContainText(/30 seconds/);
  await expect(win.locator("#failed-text")).toContainText("Nothing was installed");
  expect(await names(session)).toEqual([]);
  await expect(button(win, "Try again")).toBeVisible();
});

test("AC29: an unwritable updates folder ends in `Download interrupted` with the cause named", async () => {
  needInstaller();
  test.skip(!WINDOWS && process.getuid?.() === 0, "root can write to any folder");
  const { session, win } = await toAvailable();
  const folder = updatesDir(session);
  const lock = () => (WINDOWS ? execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"), [folder, "/deny", "*S-1-1-0:(OI)(CI)(WD,AD)"], { stdio: "ignore" }) : chmodSync(folder, 0o500));
  const unlock = () => (WINDOWS ? execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"), [folder, "/remove:d", "*S-1-1-0"], { stdio: "ignore" }) : chmodSync(folder, 0o700));
  lock();
  try {
    await button(win, "Download").click();
    await expectHeading(win, "Download interrupted");
    await expect(win.locator("#failed-text")).toContainText(/cannot write/i);
    await expect(win.locator("#failed-text")).toContainText("Nothing was installed");
    await expect(button(win, "Try again")).toBeVisible();
  } finally {
    unlock();
  }
  // Writable again: Try again works.
  await button(win, "Try again").click();
  await expectHeading(win, "Ready to install", 60_000);
});

test("AC30: Download picked again while it runs starts no second download", async () => {
  needInstaller();
  host.cfg.installerSize = 4 * MB;
  host.cfg.installerHoldAt = MB;
  host.hold("installer");
  const { win } = await toAvailable();
  await win.evaluate(() => {
    const bridge = (window as any).testBenchUpdates;
    bridge.download();
    bridge.download();
  });
  await expectHeading(win, "Downloading");
  await expect.poll(() => host.held("installer")).toBe(1);
  await win.evaluate(() => (window as any).testBenchUpdates.download());
  host.open("installer");
  await expectHeading(win, "Ready to install", 60_000);
  expect(host.installerRequests(), "one download").toHaveLength(1);
});

test("AC31: closing the Updates window during a download keeps downloading; the menu reads `Downloading <n>%`", async () => {
  needInstaller();
  host.cfg.installerSize = 4 * MB;
  host.cfg.installerHoldAt = MB;
  host.hold("installer");
  const { session, win } = await toAvailable();
  await button(win, "Download").click();
  await expect.poll(() => host.held("installer")).toBe(1);
  await session.app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) if (/updates\.html/.test(window.webContents.getURL())) window.close();
  });
  await expect.poll(() => updatesWindows(session.app)).toBe(0);
  expect(session.app.process().exitCode, "the app stays open").toBeNull();
  expect((await windowUrls(session.app)).some((url) => url.startsWith("http://127.0.0.1:"))).toBe(true);
  await expect.poll(() => menuLabel(session.app)).toMatch(/^Downloading( \d+%|…)$/);
  host.open("installer");
  await expect.poll(async () => (await names(session)).join(), { message: "the download finished by itself", timeout: 60_000 }).toBe(NAME);
});

test("AC32: quitting during a download deletes the partial file and asks nothing", async () => {
  needInstaller();
  host.cfg.installerSize = 4 * MB;
  host.cfg.installerHoldAt = MB;
  host.hold("installer");
  const { session, win } = await toAvailable();
  await button(win, "Download").click();
  await expect.poll(() => host.held("installer")).toBe(1);
  await expect.poll(async () => (await names(session)).join()).toBe(NAME + ".part");
  // The message boxes answer "keep running": a confirmation would keep the app open.
  await quit(session);
  expect(await names(session), "the partial file is gone").toEqual([]);
});

test("AC33: the file is in the app's updates folder under the expected name, never a name the host sent; old files are deleted at start", async () => {
  needInstaller();
  newRelease();
  const folder = join(scratch, "user-data", "updates");
  mkdirSync(folder, { recursive: true });
  for (const stale of ["old-installer.exe", "x.part", "test-bench-0.0.1-linux-x64.deb"]) writeFileSync(join(folder, stale), "stale");
  host.cfg.installerSuggests = "../../evil-name.exe";
  const session = await start();
  await dashboard(session.app);
  const downloads = await session.app.evaluate(({ app }) => app.getPath("downloads"));
  const before = existsSync(downloads) ? readdirSync(downloads).sort() : [];
  const win = await updatesWindow(session.app);
  await expectHeading(win, "Update available");
  expect(await names(session), "files of an earlier start are deleted").toEqual([]);
  await button(win, "Download").click();
  await expectHeading(win, "Ready to install");
  expect(await names(session), "only the expected name").toEqual([NAME]);
  const bytes = await readFile(installerPath(session));
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(checksumOf(NEW, host.cfg.installerSize));
  const after = existsSync(downloads) ? readdirSync(downloads).sort() : [];
  expect(after, "the downloads folder is untouched").toEqual(before);
  expect(existsSync(join(scratch, "evil-name.exe"))).toBe(false);
});

// =====================================================================================================================
// Checking the file
// =====================================================================================================================

test("AC34: after the download the window shows the step Check, then Ready to install when the SHA-256 matches", async () => {
  needInstaller();
  const { win } = await toAvailable();
  host.hold("sums");
  await button(win, "Download").click();
  await expectHeading(win, "Checking the file");
  await expect(win.locator('[aria-current="step"]')).toHaveText("Check");
  await expect(heading(win)).toBeFocused();
  await expect.poll(() => host.held("sums")).toBe(1);
  host.open("sums");
  await expectHeading(win, "Ready to install");
  await expect(win.locator('[aria-current="step"]')).toHaveText("Install");
  const sums = host.sumsRequests().map((request) => request.path);
  expect(sums, "checksums read at check time and again at verify time, from the same tag").toEqual(Array(2).fill(downloadPath(NEW, "SHA256SUMS")));
});

test("AC35 and AC36: a wrong hash, a missing line, a missing or unreadable SHA256SUMS delete the file, open nothing and offer no Install; `hash *name` is accepted", async () => {
  needInstaller();
  const { session, win } = await toAvailable();
  const opener = await stubOpenPath(session);
  const download = async () => {
    await button(win, "Try again").or(button(win, "Download")).click();
  };

  const refused = async (title: string | RegExp, text: RegExp) => {
    await expectHeading(win, title, 60_000);
    await expect(win.locator("#failed-text")).toContainText(text);
    await expect(button(win, "Try again")).toBeVisible();
    await expect(install(win)).toHaveCount(0);
    expect(await names(session), "the file is deleted").toEqual([]);
    expect(opener.opened(), "nothing was opened").toEqual([]);
  };

  host.cfg.sumsMode = "wrong-hash";
  await download();
  await refused("The file does not match the published checksum", /deleted/);

  // The release page's SHA256SUMS had the line when the check ran; now it has none, then it is gone, then unreadable.
  for (const change of [{ sumsMode: "missing-line" as const }, { sumsMode: "empty" as const }, { sumsMode: "ok" as const, sumsStatus: 404 }, { sumsMode: "ok" as const, sumsStatus: 500 }]) {
    Object.assign(host.cfg, { sumsStatus: 200 }, change);
    await download();
    await refused("The file could not be checked", /deleted/);
  }
  expect(host.installerRequests().length, "each Try again downloads again").toBe(5);

  // The other published form, `hash *name`, is accepted.
  Object.assign(host.cfg, { sumsStatus: 200, sumsMode: "star" });
  await download();
  await expectHeading(win, "Ready to install", 60_000);
  expect(await names(session)).toEqual([NAME]);
});

test("AC34: the hash is compared without regard to the case of the hex", async () => {
  needInstaller();
  const { win } = await toAvailable();
  host.cfg.sumsMode = "upper";
  await button(win, "Download").click();
  await expectHeading(win, "Ready to install", 60_000);
});

test("AC37: a file changed after `Ready to install` is hashed again at Install, deleted and never opened", async () => {
  needInstaller();
  const { session, win } = await toReady();
  const opener = await stubOpenPath(session);
  appendFileSync(installerPath(session), "x");
  await install(win).click();
  await expectHeading(win, "The file does not match the published checksum");
  await expect(win.locator("#failed-text")).toContainText("deleted");
  await expect(install(win)).toHaveCount(0);
  await expect(button(win, "Try again")).toBeVisible();
  expect(await names(session)).toEqual([]);
  expect(opener.opened()).toEqual([]);
  expect(await dialogs(session.app), "no confirmation for a refused file").toEqual([]);
});

// =====================================================================================================================
// Starting the install
// =====================================================================================================================

const READY_TEXT: Record<string, RegExp[]> = {
  macos: [/drag Test Bench to Applications/i, /choose Replace/i, /open it again/i],
  windows: [/starts the setup/i, /Test Bench closes/i],
  linux: [/system's installer/i, /Test Bench stays open/i],
};

test("AC38: `Ready to install` says what happens on this OS and that the app is unsigned, and never suggests turning off protection", async () => {
  needInstaller();
  const { win } = await toReady();
  const text = await win.locator("main").innerText();
  for (const pattern of READY_TEXT[OS_NAME]!) expect(text).toMatch(pattern);
  expect(text).toMatch(/not signed/i);
  expect(text).toMatch(/warning/i);
  expect(text).toMatch(/install guide/i);
  expect(text, "no advice to switch protection off").not.toMatch(/turn(ing)? off|switch(ing)? off|disabl|bypass|allow anyway|ignore the warning/i);
});

test("TB-093 AC54 and AC38: in self-install mode `Ready to install` says `Install and restart` and what the install does, and keeps the unsigned-app warning", async () => {
  needInstaller();
  newRelease();
  const si = makeSelfInstall(scratch, INSTALLED, NEW);
  const session = await start({ extraArgs: si.args() });
  await dashboard(session.app);
  // The banner replaces the automatic window in this mode: the window opens from the menu.
  const win = await manualCheck(session.app);
  await expectHeading(win, "Update available");
  await button(win, "Download").click();
  await expectHeading(win, "Ready to install");
  await expect(install(win)).toHaveText("Install and restart");
  await expect(win.locator("#ready-text")).toHaveText(
    "Install closes Test Bench, replaces it in its folder with the new version and opens it again. Your data stays. The app is not signed by Apple and macOS shows no warning for it; the install guide explains what this means.",
  );
  const text = await win.locator("main").innerText();
  expect(text).toMatch(/not signed/i);
  expect(text).toMatch(/warning/i);
  expect(text).toMatch(/install guide/i);
  expect(text, "no advice to switch protection off").not.toMatch(/turn(ing)? off|switch(ing)? off|disabl|bypass|allow anyway|ignore the warning/i);
  expect(si.lines(), "nothing ran before Install").toEqual([]);
});

test("AC43-AC46: Install with nothing active opens the installer file with the system, asks nothing, and then exits (Windows, macOS) or shows the command (Linux)", async () => {
  needInstaller();
  const { session, win } = await toReady();
  const opener = await stubOpenPath(session);
  const exited = OS_NAME === "linux" ? undefined : exitWithin(session.app, 60_000);
  await install(win).click();
  if (OS_NAME === "linux") {
    // If the heading still stays `Ready to install`, the failure says whether the shell asked a box (the stub answered it)
    // or its main process did not answer at all, which tells a declined question from a stuck stop.
    await expectHeading(win, "Finish the install in a terminal", STOP_WAIT_MS).catch(async (error: Error) => {
      const boxes = await Promise.race([dialogs(session.app), new Promise((done) => setTimeout(() => done("the main process does not answer"), 5_000))]);
      throw new Error(`${error.message}\nshell boxes: ${JSON.stringify(boxes)}; installer opened: ${opener.opened().length}`);
    });
    expect(opener.opened()).toHaveLength(1);
    const command = `sudo apt install '${installerPath(session)}'`;
    await expect(win.locator("#command")).toHaveText(command);
    await expect(win.locator("main")).toContainText("Quit Test Bench first");
    await button(win, "Copy").click();
    await expect.poll(() => session.app.evaluate(({ clipboard }) => clipboard.readText())).toBe(command);
    expect(session.app.process().exitCode, "Test Bench stays open on Linux").toBeNull();
    expect((await dialogs(session.app)).length, "no confirmation").toBe(0);
    await quit(session);
  } else {
    expect(await exited, "the app exits").toBe(0);
  }
  const calls = opener.opened();
  expect(calls, "the installer file only, once").toHaveLength(1);
  expect(calls[0]!.toLowerCase().endsWith(join("updates", NAME).toLowerCase()), calls[0]).toBe(true);
});

test("AC39-AC41: with a run active, Install asks first; Keep running leaves everything; Stop and install cancels the run, stops the server, then opens the installer", async () => {
  needInstaller();
  test.setTimeout(240_000);
  const { session, dash, win } = await toReady();
  const opener = await stubOpenPath(session, true);
  const seed = await seedActiveRun(dash, scratch, "Install run");
  await activeTree(seed);

  // AC39 and AC40: asked, kept running.
  await install(win).click();
  await expect.poll(async () => (await dialogs(session.app)).length, { message: "the confirmation" }).toBe(1);
  const [asked] = await dialogs(session.app);
  expect(asked).toMatchObject({ type: "warning", title: "Install the update?", message: "Test Bench is still working.", buttons: ["Stop and install", "Keep running"], defaultId: 1, cancelId: 1 });
  expect(asked.detail).toContain(seed.suiteName);
  expect(asked.detail).toContain("If you install now, this work is stopped and recorded as cancelled.");
  await expectHeading(win, "Ready to install");
  expect((await api(dash, "GET", "/runs/" + seed.runId)).body.status, "the run continues").toBe("running");
  expect(opener.opened()).toEqual([]);

  // AC41: confirmed.
  await stubDialogs(session.app, "confirm");
  await install(win).click();
  await expect.poll(() => opener.opened().length, { message: "the installer is about to start", timeout: 90_000 }).toBe(1);
  expect(query<{ status: string }>(session.dataDir, "SELECT status FROM runs WHERE id = ?", seed.runId)[0]?.status, "recorded cancelled before the installer starts").toBe("cancelled");
  expect(await serverProcesses(session.dataDir), "the server stopped before the installer starts").toEqual([]);
  expect(opener.opened()[0]!.toLowerCase().endsWith(NAME.toLowerCase())).toBe(true);
  const exited = OS_NAME === "linux" ? undefined : exitWithin(session.app, 60_000);
  await opener.release();
  if (OS_NAME === "linux") await expectHeading(win, "Finish the install in a terminal");
  else expect(await exited).toBe(0);
});

test("AC42: when the server's status cannot be read, Install still asks, naming that work could not be checked", async () => {
  needInstaller();
  test.skip(WINDOWS, "a stopped server needs SIGSTOP, which Windows has no equivalent of in a test");
  test.setTimeout(240_000);
  // The boxes go to a file: after the last Install the app exits on macOS and Windows, and a read from the app would race that exit.
  const dialogFile = join(scratch, "ac42-boxes.log");
  const { session, win } = await toReady({ dialogFile });
  const opener = await stubOpenPath(session);
  const [server] = await serverProcesses(session.dataDir);
  expect(server, "the server process").toBeDefined();
  process.kill(server!.pid, "SIGSTOP");
  try {
    await install(win).click();
    await expect.poll(async () => (await dialogs(session.app)).length, { message: "the confirmation (status times out after 5 s)", timeout: 60_000 }).toBe(1);
    const [asked] = await dialogs(session.app);
    expect(asked).toMatchObject({ type: "warning", title: "Install the update?", message: "Test Bench could not check for active work.", buttons: ["Stop and install", "Keep running"], defaultId: 1, cancelId: 1 });
    expect(asked.detail).toContain("Test Bench could not check whether a test run or AI job is active.");
    await expectHeading(win, "Ready to install");
    expect(opener.opened(), "kept running: nothing opened").toEqual([]);
  } finally {
    process.kill(server!.pid, "SIGCONT");
  }
  // Readable again and nothing active: no question.
  await install(win).click();
  await expect.poll(() => opener.opened().length, { timeout: 60_000 }).toBe(1);
  expect((await dialogsIn(dialogFile)).length, "still the one question").toBe(1);
});

test("AC43: when the system cannot open the installer, an error box says the app will close, and the app exits (Linux: the apt command is shown)", async () => {
  needInstaller();
  const { session, win } = await toReady();
  const opener = await stubOpenPath(session, false, "No application is associated with the file");
  const boxes = await stubMessageBoxes(session);
  const exited = OS_NAME === "linux" ? undefined : exitWithin(session.app, 60_000);
  await install(win).click();
  if (OS_NAME === "linux") {
    await expectHeading(win, "Finish the install in a terminal", STOP_WAIT_MS);
    expect(boxes.shown(), "no error box on Linux: the command is the install").toEqual([]);
    expect(session.app.process().exitCode).toBeNull();
    await quit(session);
  } else {
    expect(await exited, "the app exits instead of staying without a dashboard").toBe(0);
    expect(boxes.shown()).toEqual([
      expect.objectContaining({ type: "error", message: "The installer could not be opened.", detail: "Test Bench will close. Open it again to go on.", buttons: ["OK"] }),
    ]);
  }
  expect(opener.opened(), "the system was asked once").toHaveLength(1);
});

test("AC37: a file changed while the stop-and-install confirmation is open is deleted, never opened, and the app exits", async () => {
  needInstaller();
  test.setTimeout(240_000);
  const { session, dash, win } = await toReady();
  const opener = await stubOpenPath(session);
  const boxes = await stubMessageBoxes(session, true);
  const seed = await seedActiveRun(dash, scratch, "Changed run");
  await activeTree(seed);
  await install(win).click();
  await expect.poll(() => boxes.shown().length, { message: "the confirmation is open" }).toBe(1);
  // The first hash already passed; the file changes while the question waits.
  appendFileSync(installerPath(session), "x");
  const exited = exitWithin(session.app, 90_000);
  await boxes.answer();
  expect(await exited, "the app exits").toBe(0);
  const [, error] = boxes.shown();
  expect(error, "an error box follows the confirmation").toMatchObject({ type: "error", message: "The update file changed after it was checked and was deleted.", detail: "Test Bench will close. Open it again to go on.", buttons: ["OK"] });
  expect(existsSync(installerPath(session)), "the changed file is deleted").toBe(false);
  expect(opener.opened(), "nothing was opened").toEqual([]);
});

// =====================================================================================================================
// Data kept, no tracking, safe transport
// =====================================================================================================================

const relativeFiles = async (root: string) => (await allFiles(root)).map((file) => relative(root, file).replaceAll("\\", "/")).sort();
const BROWSER_OWN = /^(Network|Local Storage|Session Storage|Cache|Code Cache|GPUCache|Dawn[A-Za-z]*Cache|Shared ?Dictionary|SharedStorage|blob_storage|Partitions|IndexedDB|Service Worker|WebStorage|DIPS|Trust Tokens|Preferences|Local State|Cookies|Crashpad|VideoDecodeStats|Sessions|Dictionaries|Crash Reports|component_crx_cache|extensions_crx_cache|ShaderCache|GrShaderCache|segmentation_platform|optimization_guide|first_party_sets|Local Extension Settings|databases|Safe Browsing|TransportSecurity|Reporting and NEL|lockfile|SingletonLock|SingletonCookie|SingletonSocket)(\/|$|-)/;

test("AC47: the flow writes only the updates folder and the settings file: the data directory is unchanged, the profile gains nothing else", async () => {
  needInstaller();
  newRelease();
  host.hold("releases");
  const session = await start();
  const dash = await dashboard(session.app);
  await api(dash, "GET", "/projects");
  const dataBefore = await relativeFiles(session.dataDir);
  const profileBefore = await relativeFiles(session.userData);
  host.open("releases");
  const win = await updatesWindow(session.app);
  await expectHeading(win, "Update available");
  await button(win, "Download").click();
  await expectHeading(win, "Ready to install");
  await openSettings(win);
  await win.getByLabel("Include pre-release versions").check();
  await expect.poll(() => readSettings(session.userData).includePrerelease).toBe(true);

  expect(await relativeFiles(session.dataDir), "the data directory has the same files").toEqual(dataBefore);
  const added = (await relativeFiles(session.userData)).filter((file) => !profileBefore.includes(file));
  const foreign = added.filter((file) => file !== "settings.json" && !file.startsWith("updates/") && !BROWSER_OWN.test(file));
  expect(foreign, "no other file in the profile").toEqual([]);
  expect(added.filter((file) => /\.tmp$/.test(file)), "no temporary settings file is left").toEqual([]);
  expect((await relativeFiles(updatesDir(session))).join()).toBe(NAME);
  expect(Object.keys(readSettings(session.userData)).sort().every((key) => ["autoCheck", "includePrerelease", "skipped", "lastAttempt", "failingSince", "failureNotified"].includes(key))).toBe(true);
});

test("AC49: the requests are plain GETs to the three paths, with no cookie, body, identifying query or header", async () => {
  needInstaller();
  const { session, win } = await toAvailable();
  await button(win, "Download").click();
  await expectHeading(win, "Ready to install");
  const allowedPath = host.allowedPath(NEW);
  expect(host.requests.length).toBeGreaterThanOrEqual(4);
  const identifying = [scratch, hostname(), userInfo().username, session.userData, session.dataDir, "Electron", "TestBench", "Test Bench", INSTALLED].filter((value) => value.length >= 4);
  for (const request of host.requests) {
    const text = `${request.path}?${request.query} ${JSON.stringify(request.headers)}`;
    expect(request.method, text).toBe("GET");
    expect(request.path, "only the three paths of GitHub's shape").toMatch(allowedPath);
    expect(request.bodyLength, "no body").toBe(0);
    expect(request.query, "only per_page on the check").toBe(request.path.endsWith("/releases") ? "per_page=30" : "");
    const names = request.rawHeaders.map((name) => name.toLowerCase());
    for (const forbidden of ["cookie", "authorization", "referer", "origin", "private-token", "x-forwarded-for", "range"]) expect(names, `header ${forbidden}`).not.toContain(forbidden);
    expect(names.filter((name) => name.startsWith("x-") || name.startsWith("sec-ch")), "no custom headers").toEqual([]);
    for (const value of identifying) expect(text.toLowerCase(), `${value} must not be sent`).not.toContain(value.toLowerCase());
    expect(request.headers["user-agent"] ?? "", "no user agent with a version").not.toMatch(/\d+\.\d+|Electron|Chrome/i);
  }
  expect(other.requests).toEqual([]);
});

/** The headers a request carried, lower case; a redirect must carry no state of the first host (criterion 15). */
const headerNames = (request: { rawHeaders: string[] }) => request.rawHeaders.map((name) => name.toLowerCase());
const noState = (request: { rawHeaders: string[] }) => headerNames(request).filter((name) => ["cookie", "authorization", "private-token", "referer", "origin"].includes(name) || name.startsWith("x-"));

test("TB-093 AC50: up to three redirect hops are followed, for the check and for the download", async () => {
  needInstaller();
  newRelease();
  host.cfg.releasesRedirects = 3;
  host.cfg.installerRedirects = 3;
  writeSettings(join(scratch, "user-data"), recently());
  const session = await start();
  await dashboard(session.app);
  const win = await manualCheck(session.app);
  await expectHeading(win, "Update available");
  expect(host.seen(/\/hop\/\d+$/), "three hops of the check").toHaveLength(3);
  await button(win, "Download").click();
  await expectHeading(win, "Ready to install", 60_000);
  expect(host.seen(/\/dhop\/\d+\//), "three hops of the download").toHaveLength(3);
  expect(await names(session)).toEqual([NAME]);
});

test("TB-093 AC50: a fourth hop fails, for the check and for the download, and no file is left", async () => {
  needInstaller();
  newRelease();
  writeSettings(join(scratch, "user-data"), recently());
  const session = await start();
  await dashboard(session.app);
  const win = await manualCheck(session.app);
  await expectHeading(win, "Update available");
  const bridge = () => win.evaluate(() => (window as any).testBenchUpdates.check());
  host.cfg.releasesRedirects = 4;
  const before = host.releasesRequests().length;
  await bridge();
  // The refused redirect fails before the host's answer, so no gate holds "Checking": wait on the request instead.
  await expect.poll(() => host.seen(/\/hop\/\d+$/).length, { message: "three hops were followed" }).toBe(3);
  await expectHeading(win, "Could not check for updates");
  await expect(win.locator("#failed-text")).toContainText(/unexpected answer/i);
  expect(host.seen(/\/hop\/0$/), "the fourth hop's target was never requested").toHaveLength(0);
  expect(host.releasesRequests().length).toBeGreaterThan(before);

  host.cfg.releasesRedirects = 0;
  host.cfg.installerRedirects = 4;
  host.hold("releases");
  await bridge();
  await expectHeading(win, "Checking for updates…");
  host.open("releases");
  await expectHeading(win, "Update available");
  await button(win, "Download").click();
  await expectHeading(win, "Download interrupted");
  expect(host.seen(/\/dhop\/0\//), "the fourth hop's target was never requested").toHaveLength(0);
  expect(await names(session), "nothing is left").toEqual([]);
});

test("TB-093 AC50: a redirect to a second loopback server is followed, and that request carries no cookie, authorization or x- header", async () => {
  needInstaller();
  newRelease();
  other.releases = [{ tag: "v" + NEW }];
  Object.assign(host.cfg, { releasesRedirectTo: `${other.source}/releases?per_page=30`, installerRedirectTo: `${other.origin}${downloadPath(NEW, NAME)}` });
  writeSettings(join(scratch, "user-data"), recently());
  const session = await start();
  await dashboard(session.app);
  const win = await manualCheck(session.app);
  await expectHeading(win, "Update available");
  await button(win, "Download").click();
  await expectHeading(win, "Ready to install", 60_000);
  expect(other.releasesRequests(), "the check followed the redirect").toHaveLength(1);
  expect(other.installerRequests(), "the download followed the redirect").toHaveLength(1);
  expect(await names(session)).toEqual([NAME]);
  expect(other.requests.length).toBeGreaterThanOrEqual(2);
  for (const request of other.requests) {
    expect(request.method).toBe("GET");
    expect(noState(request), `headers of ${request.path}`).toEqual([]);
    expect(request.bodyLength).toBe(0);
  }
});

test("TB-093 AC50: a redirect to a host that is not allowed, to https on the test host or to a name for the same machine fails and nothing is sent there", async () => {
  needInstaller();
  newRelease();
  writeSettings(join(scratch, "user-data"), recently());
  const session = await start();
  await dashboard(session.app);
  const win = await manualCheck(session.app);
  await expectHeading(win, "Update available");
  const bridge = () => win.evaluate(() => (window as any).testBenchUpdates.check());
  const targets = [`http://localhost:${other.port}`, `https://127.0.0.1:${other.port}`, `http://127.0.0.2:${other.port}`, "https://evil.test"];
  for (const target of targets) {
    Object.assign(host.cfg, { releasesRedirectTo: `${target}${new URL(other.source).pathname}/releases?per_page=30` });
    const before = host.releasesRequests().length;
    await bridge();
    await expect.poll(() => host.releasesRequests().length, { message: `the check reached the host (${target})` }).toBe(before + 1);
    await expectHeading(win, "Could not check for updates");
    await expect(win.locator("#failed-text")).toContainText(/unexpected answer/i);
  }
  expect(other.requests, "nothing was sent to the other server").toEqual([]);

  // The download: the installer's address redirects elsewhere.
  host.cfg.releasesRedirectTo = undefined;
  host.hold("releases");
  await bridge();
  await expectHeading(win, "Checking for updates…");
  host.open("releases");
  await expectHeading(win, "Update available");
  for (const target of targets) {
    host.cfg.installerRedirectTo = `${target}${downloadPath(NEW, NAME)}`;
    const attempts = host.installerRequests().length;
    await button(win, "Download").or(button(win, "Try again")).click();
    await expect.poll(() => host.installerRequests().length, { message: `the download reached the host (${target})` }).toBe(attempts + 1);
    await expectHeading(win, "Download interrupted");
    expect(await names(session), `nothing is left (${target})`).toEqual([]);
  }
  expect(other.requests, "the download sent nothing to the other server").toEqual([]);
});

test("AC51: an asset whose name is not the expected one is refused, and no address from the answer is ever requested", async () => {
  needInstaller();
  host.trap = other.origin;
  writeSettings(join(scratch, "user-data"), recently());
  host.releases = [{ tag: "v" + NEW, assets: ["evil.exe", "SHA256SUMS", `test-bench-${NEW}-windows-x64.zip`, `../test-bench-${NEW}-${installerName(NEW).split("-").pop()}`] }];
  const session = await start();
  await dashboard(session.app);
  const win = await manualCheck(session.app);
  await expectHeading(win, `Test Bench ${NEW} has no installer for this computer yet`);
  expect(host.installerRequests(), "no download").toEqual([]);
  // The right name listed, with an address on another host: the app builds its own address.
  await recheck(win, [{ tag: "v" + NEW, assets: [NAME, "SHA256SUMS"] }]);
  await expectHeading(win, "Update available");
  await button(win, "Download").click();
  await expectHeading(win, "Ready to install", 60_000);
  expect(other.requests, "no address of the answer was requested").toEqual([]);
  expect(host.installerRequests()).toHaveLength(1);
  expect(host.installerRequests()[0]!.path, "the address is built from owner, repository, tag and name").toBe(downloadPath(NEW, NAME));
  expect((await names(session)).join()).toBe(NAME);
});

test("AC52: an environment variable does not change the release source of the shell", async () => {
  newRelease();
  const env = Object.fromEntries(["TEST_BENCH_RELEASE_SOURCE", "TB_RELEASE_SOURCE", "RELEASE_SOURCE", "TEST_BENCH_UPDATE_URL", "CI_API_V4_URL"].map((name) => [name, other.source]));
  writeSettings(join(scratch, "user-data"), recently());
  const first = await start({ source: null, env });
  await dashboard(first.app);
  const win = await manualCheck(first.app);
  await expectHeading(win, "Updates are not set up in this build");
  const second = await restart(first, { env });
  await dashboard(second.app);
  await manualCheck(second.app);
  await expect.poll(() => host.releasesRequests().length, { message: "the argument's host is the one asked" }).toBe(1);
  expect(other.requests, "the variables' address was never used").toEqual([]);
});

test("AC53: the dashboard page has no require, process or bridge; the Updates window has only its fixed bridge", async () => {
  needInstaller();
  const { session, dash, win } = await toAvailable();
  const seen = await dash.evaluate(() => {
    const w = window as any;
    return { require: typeof w.require, process: typeof w.process, testBench: typeof w.testBench, testBenchUpdates: typeof w.testBenchUpdates, ipc: typeof w.ipcRenderer, electron: typeof w.electron };
  });
  expect(seen).toEqual({ require: "undefined", process: "undefined", testBench: "undefined", testBenchUpdates: "undefined", ipc: "undefined", electron: "undefined" });
  const inUpdates = await win.evaluate(() => {
    const w = window as any;
    return { require: typeof w.require, process: typeof w.process, testBench: typeof w.testBench, ipc: typeof w.ipcRenderer, methods: Object.keys(w.testBenchUpdates).sort() };
  });
  expect(inUpdates).toEqual({
    require: "undefined",
    process: "undefined",
    testBench: "undefined",
    ipc: "undefined",
    methods: ["cancel", "check", "copyCommand", "download", "install", "later", "onState", "openReleasePage", "setOptions", "skip"],
  });
  expect(session.app.windows().length).toBeGreaterThanOrEqual(2);
});

// =====================================================================================================================
// No token (TB-093a, ADR 0080)
// =====================================================================================================================

test("TB-093 AC26: a token left in settings.json is never sent, is gone from the file after start, and the window has no token field", async () => {
  needInstaller();
  const token = ["glpat", "x".repeat(20)].join("-");
  newRelease();
  writeSettings(join(scratch, "user-data"), { lastAttempt: longAgo(), token, skipped: "0.0.1" });
  const session = await start();
  await dashboard(session.app);
  const win = await updatesWindow(session.app);
  await expectHeading(win, "Update available");
  await expect.poll(() => readSettings(session.userData).token, { message: "the field is gone after start" }).toBeUndefined();
  const file = readFileSync(settingsFile(session.userData), "utf8");
  expect(file, "the value is not in the file").not.toContain(token);
  expect(file).not.toContain(Buffer.from(token).toString("base64"));
  expect(readSettings(session.userData).skipped, "other settings are kept").toBe("0.0.1");

  await button(win, "Download").click();
  await expectHeading(win, "Ready to install", 60_000);
  expect(host.requests.length).toBeGreaterThanOrEqual(4);
  for (const request of host.requests) {
    const text = JSON.stringify([request.path, request.query, request.headers]);
    expect(text, request.path).not.toContain(token);
    expect(headerNames(request), request.path).not.toEqual(expect.arrayContaining(["private-token"]));
    expect(request.headers.authorization, request.path).toBeUndefined();
  }

  // The window.
  expect(await win.locator("#token-form, #add-token, #token-input").count(), "no token element").toBe(0);
  await expect(win.getByText("Add a token")).toHaveCount(0);
  await openSettings(win);
  await expect(win.getByLabel(/token/i)).toHaveCount(0);
  expect(await win.evaluate(() => document.body.textContent), "no wording about a token or signing in").not.toMatch(/token|\bsign[ -]?in\b|keystore/i);
  expect(await win.locator('[id*="token" i]').count(), "no element named for a token").toBe(0);
  expect(await win.evaluate(() => Object.keys((window as any).testBenchUpdates).sort()), "no token method on the bridge").not.toEqual(expect.arrayContaining(["storeToken"]));

  // Not in the output or any log.
  await quit(session);
  const texts = [session.output.text];
  for (const log of await logFiles(session.userData, session.dataDir)) texts.push(await readFile(log, "latin1"));
  for (const text of texts) expect(text).not.toContain(token);
});

// =====================================================================================================================
// Accessibility
// =====================================================================================================================

test("AC56: every control is reachable by keyboard in a sensible order and focus moves to the heading on each screen change", async () => {
  needInstaller();
  const { win } = await toAvailable();
  await expect(heading(win)).toBeFocused();
  const reachable = await win.evaluate(
    () => [...document.querySelectorAll<HTMLElement>("button, input, summary, [tabindex='0']")].filter((element) => element.checkVisibility() && !(element as HTMLInputElement).disabled).length,
  );
  const order: string[] = [];
  for (let i = 0; i < reachable; i++) {
    await win.keyboard.press("Tab");
    order.push(
      await win.evaluate(() => {
        const element = document.activeElement as HTMLElement;
        const label = element.labels?.[0]?.textContent ?? element.getAttribute("aria-label") ?? element.textContent ?? element.id;
        return (label ?? "").trim();
      }),
    );
  }
  expect(new Set(order).size, `every control was reached: ${order.join(" | ")}`).toBe(reachable);
  const at = (name: string) => order.indexOf(name);
  expect(at("Download")).toBeGreaterThanOrEqual(0);
  expect(at("Download"), "Download before Later").toBeLessThan(at("Later"));
  expect(at("Later"), "Later before Skip this version").toBeLessThan(at("Skip this version"));
  expect(at("Settings"), "Settings is one stop (its summary), after the actions").toBeGreaterThan(at("Skip this version"));
  expect(at("Check for updates automatically"), "a closed Settings has no stops inside").toBe(-1);
  // Enter on the summary opens it; its controls then follow in order.
  await win.locator("details#settings > summary").focus();
  await win.keyboard.press("Enter");
  await expect(win.locator("details#settings")).toHaveAttribute("open", "");
  const expected = ["Check for updates automatically", "Include pre-release versions"];
  const inside: string[] = [];
  for (let i = 0; i < expected.length; i++) {
    await win.keyboard.press("Tab");
    inside.push(await win.evaluate(() => (document.activeElement as HTMLInputElement).labels?.[0]?.textContent ?? ""));
  }
  expect(inside).toEqual(expected);
  await win.locator("details#settings > summary").focus();
  await win.keyboard.press("Enter");
  // Focus follows each state change.
  await button(win, "Download").click();
  await expectHeading(win, "Ready to install", 60_000);
  await expect(heading(win)).toBeFocused();
});

test("TB-030 F5: quitting while the server's status cannot be read still asks before stopping", async () => {
  test.skip(WINDOWS, "a stopped server needs SIGSTOP, which Windows has no equivalent of in a test");
  const session = await start({ source: null });
  await dashboard(session.app);
  const [server] = await serverProcesses(session.dataDir);
  expect(server, "the server process").toBeDefined();
  process.kill(server!.pid, "SIGSTOP");
  try {
    await requestQuit(session.app);
    await expect.poll(async () => (await dialogs(session.app)).length, { message: "the confirmation (status times out after 5 s)", timeout: 60_000 }).toBe(1);
    const [asked] = await dialogs(session.app);
    expect(asked).toMatchObject({ type: "warning", title: "Quit Test Bench?", buttons: ["Stop and quit", "Keep running"], defaultId: 1, cancelId: 1 });
    expect(JSON.stringify(asked)).toMatch(/could not check/i);
    expect(session.app.process().exitCode, "kept running: the app stays").toBeNull();
  } finally {
    process.kill(server!.pid, "SIGCONT");
  }
});

// =====================================================================================================================
// TB-093a: what the feed may hold, the release page, the failure notice
// =====================================================================================================================

test("TB-093 AC5: a draft and a tag that is not vX.Y.Z or vX.Y.Z-rc.N are ignored", async () => {
  needInstaller();
  host.releases = [{ tag: `v${NEWER}`, draft: true }, { tag: "v9.9" }, { tag: "9.9.9" }, { tag: "v9.9.9-beta.1" }, { tag: "v" + NEW }];
  writeSettings(join(scratch, "user-data"), recently({ includePrerelease: true }));
  const session = await start();
  await dashboard(session.app);
  const win = await manualCheck(session.app);
  await expectHeading(win, "Update available");
  await expect(win.getByText(NEW, { exact: true })).toBeVisible();
  await expect(win.getByText(NEWER, { exact: true })).toBeHidden();
  expect(host.sumsRequests().map((request) => request.path), "only the published release's checksums were read").toEqual([expect.stringContaining(`/v${NEW}/SHA256SUMS`)]);
  await recheck(win, [{ tag: `v${NEWER}`, draft: true }]);
  await expectHeading(win, `Test Bench ${INSTALLED} is up to date`);
});

test("TB-093 AC6: a final tag with prerelease: true is not offered while the pre-release switch is off, and is when it is on", async () => {
  needInstaller();
  host.releases = [{ tag: "v" + NEW, prerelease: true }];
  writeSettings(join(scratch, "user-data"), recently());
  const session = await start();
  await dashboard(session.app);
  const win = await manualCheck(session.app);
  await expectHeading(win, `Test Bench ${INSTALLED} is up to date`);
  expect(host.sumsRequests(), "not even looked at").toEqual([]);
  await openSettings(win);
  await win.getByLabel("Include pre-release versions").check();
  await expect.poll(() => readSettings(session.userData).includePrerelease).toBe(true);
  await recheck(win, host.releases);
  await expectHeading(win, "Update available");
  await expect(win.getByText("Pre-release", { exact: true })).toBeVisible();
});

test("TB-093 AC9: Open release page shows and opens the page for https on github.com only", async () => {
  needInstaller();
  newRelease();
  const { session, win } = await toAvailable();
  const file = join(scratch, "external.log");
  await session.app.evaluate(({ shell }, { file }) => {
    (shell as any).openExternal = (url: string) => {
      process.getBuiltinModule("node:fs").appendFileSync(file, url + "\n");
      return Promise.resolve();
    };
  }, { file });
  const opened = () => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
  await button(win, "Open release page").click();
  await expect.poll(opened, { message: "the page was handed to the system browser" }).toEqual([PAGE + "v" + NEW]);
  for (const htmlUrl of [`http://github.com/hakienit/test-bench-releases/releases/tag/v${NEW}`, "https://example.test/releases", "https://github.com.evil.test/x", `https://github.com:8443/x`, "https://api.github.com/repos/hakienit/test-bench-releases/releases/1"]) {
    await recheck(win, [{ tag: "v" + NEW, htmlUrl }]);
    await expectHeading(win, "Update available");
    await expect(button(win, "Open release page"), htmlUrl).toBeHidden();
  }
  expect(opened(), "no other page was opened").toEqual([PAGE + "v" + NEW]);
});

test("TB-093 AC28 and AC29: after 7 days of failed automatic checks one message box says so; Later keeps the flag and a later failure shows none", async () => {
  newRelease();
  host.cfg.releasesStatus = 500;
  const dialogFile = join(scratch, "notice-boxes.log");
  const boxes = () => dialogsIn(dialogFile);
  const answered = () => expect.poll(() => host.releasesRequests()[0]?.done, { message: "the check was answered", timeout: 60_000 }).toBe(true);

  // 6 days of failures: no box, and the start of the run is kept.
  const sixDays = Date.now() - 6 * 24 * HOUR;
  writeSettings(join(scratch, "user-data"), { lastAttempt: longAgo(), failingSince: sixDays });
  const first = await start({ dialogFile });
  await dashboard(first.app);
  await answered();
  await expectQuiet(first);
  expect(await boxes(), "6 days: no box").toEqual([]);
  expect(readSettings(first.userData).failingSince, "the start of the run is kept").toBe(sixDays);
  expect(readSettings(first.userData).failureNotified).toBeUndefined();

  // 8 days: exactly one box; Later is chosen.
  host.requests.length = 0;
  const second = await restart(first, { dialogFile }, () => patchSettings(first.userData, { lastAttempt: longAgo(), failingSince: Date.now() - 8 * 24 * HOUR }));
  await dashboard(second.app);
  await expect.poll(async () => (await boxes()).length, { message: "the notice", timeout: 60_000 }).toBe(1);
  const [box] = await boxes();
  expect(box).toMatchObject({
    type: "warning",
    title: "Update checks keep failing",
    message: "Test Bench could not check for updates for 7 days.",
    buttons: ["Check for Updates…", "Later"],
    defaultId: 0,
    cancelId: 1,
  });
  expect(box.detail).toContain("Check for Updates…");
  await expect.poll(() => readSettings(second.userData).failureNotified, { message: "the flag is saved" }).toBe(true);
  expect(await updatesWindows(second.app), "Later opens nothing").toBe(0);
  expect((await windowUrls(second.app)).some((url) => url.startsWith("http://127.0.0.1:")), "the dashboard is shown").toBe(true);

  // The flag is set: a later failure shows no second box.
  host.requests.length = 0;
  const third = await restart(second, { dialogFile }, () => patchSettings(second.userData, { lastAttempt: longAgo() }));
  await dashboard(third.app);
  await answered();
  for (let i = 0; i < 10; i++) {
    expect(await dialogs(third.app), "no second box").toEqual([]);
    await tick(200);
  }
  expect(await boxes(), "still the one box").toHaveLength(1);
  expect(readSettings(third.userData).failureNotified, "the flag stays").toBe(true);
});

test("TB-093 AC29: a manual success after the notice clears the failure start and the flag", async () => {
  newRelease();
  host.cfg.releasesStatus = 500;
  const dialogFile = join(scratch, "notice-open.log");
  writeSettings(join(scratch, "user-data"), { lastAttempt: longAgo(), failingSince: Date.now() - 8 * 24 * HOUR });
  const session = await start({ dialogFile });
  await dashboard(session.app);
  await expect.poll(async () => (await dialogsIn(dialogFile)).length, { message: "the notice", timeout: 60_000 }).toBe(1);
  // The host is back: a manual check succeeds and clears the count and the flag.
  host.cfg.releasesStatus = 200;
  const win = await manualCheck(session.app);
  await expectHeading(win, "Update available");
  await expect.poll(() => readSettings(session.userData).failingSince, { message: "a success clears the start" }).toBeUndefined();
  expect(readSettings(session.userData).failureNotified).toBeUndefined();
});
