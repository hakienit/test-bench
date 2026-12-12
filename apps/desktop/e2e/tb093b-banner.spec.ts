import { readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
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
  dialogsIn,
  ELECTRON,
  endSession,
  environmentOf,
  exitWithin,
  newScratch,
  processes,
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
import { HAS_INSTALLER, installerName, MB, minorAbove, ReleaseHost } from "./fixtures/release-host";
import { calls, logged, makeSelfInstall, snapshot, stages, type Knobs, type SelfInstall } from "./fixtures/self-install";

// TB-093b (ADR 0081): the update banner and the in-app self-install of macOS, on the unpackaged shell. The shell is in
// self-install mode only with `--update-target` and `--update-tools`, so these tests run on Linux CI and on a Mac alike: the
// fake app, the fake disk image and the stub tools are in fixtures/self-install.ts, and the stubs log every call. The real
// hdiutil, ditto, codesign, open, LaunchServices, Gatekeeper and keychain run only in the hand checks of TB-093c.
// Each test names its criterion. "Order" is shown by holding a stub (the test releases it), never by time.
const INSTALLED = (JSON.parse(readFileSync(join(ROOT, "apps", "desktop", "package.json"), "utf8")) as { version: string }).version;
const NEW = minorAbove(INSTALLED);
const NAME = installerName(NEW);
const NOTES = "NOTES-MARKER-4f2a";
// installCommand of the loopback source, as the contract words it: the `o/r` of the source on raw.githubusercontent.com.
const COMMAND = "curl -fsSL https://raw.githubusercontent.com/hakienit/test-bench-releases/main/install.sh | bash";
const BOX_TITLE = "Update Test Bench?";

let scratch = "";
let host: ReleaseHost;
let si: SelfInstall;
const sessions: Session[] = [];
let restarts = 0;

test.beforeEach(async () => {
  test.skip(!HAS_INSTALLER, "no installer is built for this computer (Intel Mac, Windows on ARM, Linux arm64)");
  scratch = await newScratch();
  host = await ReleaseHost.start();
  host.releases = [{ tag: "v" + NEW, notes: NOTES }];
  si = makeSelfInstall(scratch, INSTALLED, NEW);
  restarts = 0;
});
test.afterEach(async () => {
  // A stub a failed test left held would keep its helper alive: release first, then end the app and what names the scratch folder.
  si?.releaseAll();
  const stuck: Error[] = [];
  for (const session of sessions.splice(0)) await endSession(session).catch((error: Error) => stuck.push(error));
  await host?.close();
  if (scratch) await cleanup(scratch);
  if (stuck[0]) throw stuck[0];
});

const tick = (ms: number) => new Promise((done) => setTimeout(done, ms));

interface StartOptions extends Options {
  /** The seam arguments; default the fake target and the stub folder. */
  seam?: string[];
}

async function start(options: StartOptions = {}): Promise<Session> {
  const args = appArgs(scratch, options);
  args.push("--release-source", host.source, ...(options.seam ?? si.args()));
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
  await stubDialogs(app, "decline");
  return session;
}

// ---- pages, banner view, menu ----

/** The banner page: the only page with the `testBenchBanner` bridge. A view may not be in `windows()`: the context's pages are read too. */
async function bannerPage(app: ElectronApplication, timeout = 90_000): Promise<Page> {
  let found: Page | undefined;
  await expect
    .poll(
      async () => {
        for (const page of new Set([...app.windows(), ...app.context().pages()])) {
          const kind = await page.evaluate(() => typeof (window as unknown as { testBenchBanner?: unknown }).testBenchBanner).catch(() => "");
          if (kind === "object") {
            found = page;
            return true;
          }
        }
        return false;
      },
      { message: "the banner page", timeout },
    )
    .toBe(true);
  return found!;
}

/** The banner's native view in the dashboard window: whether it is shown, and where. */
const bannerView = (app: ElectronApplication) =>
  app
    .evaluate(({ BrowserWindow }) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (window.isDestroyed()) continue;
        for (const view of window.contentView.children as any[]) {
          const contents = view.webContents;
          if (contents && !contents.isDestroyed() && /banner\.html/.test(contents.getURL())) return { visible: view.getVisible() as boolean, bounds: view.getBounds(), content: window.getContentBounds() };
        }
      }
      return null;
    })
    .catch(() => null);

const windowUrls = (app: ElectronApplication): Promise<string[]> =>
  app
    .evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .filter((window: { isDestroyed(): boolean; webContents: { isDestroyed(): boolean } }) => !window.isDestroyed() && !window.webContents.isDestroyed())
        .map((window: { webContents: { getURL(): string } }) => window.webContents.getURL()),
    )
    .catch(() => []);
const updatesUrls = async (app: ElectronApplication) => (await windowUrls(app)).filter((url) => url.startsWith("file:") && /updates\.html/.test(url));

async function updatesWindow(app: ElectronApplication): Promise<Page> {
  let found: Page | undefined;
  await expect
    .poll(
      async () => {
        for (const page of app.windows()) {
          if ((await page.evaluate(() => typeof (window as unknown as { testBenchUpdates?: unknown }).testBenchUpdates).catch(() => "")) === "object") {
            found = page;
            return true;
          }
        }
        return false;
      },
      { message: "the Updates window", timeout: 60_000 },
    )
    .toBe(true);
  return found!;
}

const region = (page: Page) => page.getByRole("region", { name: "Test Bench update" });
const bannerButton = (page: Page, name: string) => region(page).getByRole("button", { name, exact: true });
const expectBanner = (page: Page, text: string | RegExp, timeout = 60_000) => expect(region(page), "the banner text").toContainText(text, { timeout });
const available = () => `Test Bench ${NEW} is available`;
const failedText = (reason: string) => `Update failed: ${reason}. You are still on ${INSTALLED}.`;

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

// ---- settings, files ----

const settingsOf = (userData: string): Record<string, any> => {
  try {
    return (JSON.parse(readFileSync(join(userData, "settings.json"), "utf8")) as { updates?: Record<string, any> }).updates ?? {};
  } catch {
    return {};
  }
};
const updatesDir = (session: Session) => join(session.userData, "updates");
const relativeFiles = async (root: string) => (await allFiles(root)).map((file) => relative(root, file).replaceAll("\\", "/")).sort();
const updateFiles = async (session: Session) => (await readdir(updatesDir(session)).catch(() => [] as string[])).sort();
// `Network Persistent State` is written by Chromium when the app exits (AC47 in updates.spec.ts never exits).
const BROWSER_OWN = /^(Network Persistent State|Network|Local Storage|Session Storage|Cache|Code Cache|GPUCache|Dawn[A-Za-z]*Cache|Shared ?Dictionary|SharedStorage|blob_storage|Partitions|IndexedDB|Service Worker|WebStorage|DIPS|Trust Tokens|Preferences|Local State|Cookies|Crashpad|VideoDecodeStats|Sessions|Dictionaries|Crash Reports|component_crx_cache|extensions_crx_cache|ShaderCache|GrShaderCache|segmentation_platform|optimization_guide|first_party_sets|Local Extension Settings|databases|Safe Browsing|TransportSecurity|Reporting and NEL|lockfile|SingletonLock|SingletonCookie|SingletonSocket)(\/|$|-)/;

// ---- the helper (a detached bash script that outlives the app) ----

const helpers = async (session: Session) => (await processes()).filter((item) => item.command.includes("update-helper.sh") && item.command.includes(session.scratch));

/** Waits until the helper of this session has ended: it runs on after the app exits, and a tree read before that proves nothing. */
async function helperGone(session: Session) {
  await expect.poll(async () => (await helpers(session)).length, { message: "the helper process ended", timeout: 60_000 }).toBe(0);
}

/** Waits until the helper of this session runs (it is held at a stub, so it stays). */
async function helperRuns(session: Session) {
  await expect.poll(async () => (await helpers(session)).length, { message: "the helper process runs", timeout: 120_000 }).toBeGreaterThan(0);
}

// ---- boxes ----

/**
 * The message boxes replaced; each is appended to `file`. The update confirmation (title `Update Test Bench?`) follows `mode`:
 * `keep` answers "Keep running", `stop` answers "Stop and update", `hold` stays open until `answer`. Every other box answers
 * its cancel button, as `stubDialogs(app, "decline")` does.
 */
async function stubBoxes(session: Session, mode: "keep" | "stop" | "hold" = "keep") {
  const file = join(scratch, "boxes-" + session.pid + ".log");
  await session.app.evaluate(({ dialog }, { file, mode }) => {
    const g = globalThis as any;
    g.__boxMode = mode;
    const fs = process.getBuiltinModule("node:fs");
    const pick = (options: any) => {
      fs.appendFileSync(file, JSON.stringify(options) + "\n");
      if (options?.title === "Update Test Bench?") return g.__boxMode === "stop" ? 0 : 1;
      const buttons: string[] = options?.buttons ?? [];
      const cancel = typeof options?.cancelId === "number" ? options.cancelId : 0;
      // Another box (the quit question): the cancel button, or with `confirmOthers` the button that stops work.
      return g.__confirmOthers ? Math.max(buttons.findIndex((label, index) => index !== cancel && /quit|stop/i.test(label)), 0) : cancel;
    };
    (dialog as any).showMessageBox = (...args: any[]) => {
      const options = args[args.length - 1];
      if (options?.title === "Update Test Bench?" && g.__boxMode === "hold") {
        fs.appendFileSync(file, JSON.stringify(options) + "\n");
        return new Promise((done) => (g.__boxDone = (response: number) => done({ response, checkboxChecked: false })));
      }
      return Promise.resolve({ response: pick(options), checkboxChecked: false });
    };
    (dialog as any).showMessageBoxSync = (...args: any[]) => pick(args[args.length - 1]);
  }, { file, mode });
  return {
    shown: async () => (await dialogsIn(file)) as Array<{ type: string; title: string; message: string; detail: string; buttons: string[]; defaultId: number; cancelId: number }>,
    mode: (next: "keep" | "stop" | "hold") => session.app.evaluate((_, next) => void ((globalThis as any).__boxMode = next), next),
    /** Every other box answers its confirming button (Stop and quit). */
    confirmOthers: () => session.app.evaluate(() => void ((globalThis as any).__confirmOthers = true)),
    answer: (response: number) => session.app.evaluate((_, response) => (globalThis as any).__boxDone(response), response),
  };
}

// ---- flows ----

/** The app up to the banner for `NEW`: returns the session, the dashboard and the banner page. */
async function toBanner(options: StartOptions = {}) {
  const session = await start(options);
  const dash = await dashboard(session.app);
  const banner = await bannerPage(session.app);
  await expectBanner(banner, available());
  return { session, dash, banner };
}

/** Banner Update pressed with no work: the app exits and the helper ends. Returns once the helper is gone. */
async function updateThrough(session: Session, banner: Page) {
  const exited = exitWithin(session.app, 150_000);
  await clickClosing(bannerButton(banner, "Update"));
  expect(await exited, "the app exits").toBe(0);
  await helperGone(session);
}

const openLines = () => calls(si, "open");
const noMoveOrOpen = () => expect(si.lines().filter((line) => /^(mv|open) /.test(line)), "no mv and no open call").toEqual([]);

// =====================================================================================================================
// 51-53: the banner
// =====================================================================================================================

test("TB-093 AC51: an automatic find shows the banner with the heading and the three buttons, and opens no Updates window", async () => {
  const { session, banner } = await toBanner();
  await expect(region(banner).getByRole("heading")).toHaveText(available());
  await expect(region(banner).getByRole("button")).toHaveText(["Update", "Later", "Skip this version"]);
  expect(await bannerView(session.app), "the banner view is shown").toMatchObject({ visible: true });
  // A non-event: the window of the 0020 flow does not open beside the banner (a bounded watch, as `expectQuiet` in updates.spec.ts).
  for (let i = 0; i < 8; i++) {
    expect(await updatesUrls(session.app), "no Updates window").toEqual([]);
    await tick(200);
  }
});

test("TB-093 AC51: the banner shows while a run is active", async () => {
  test.setTimeout(240_000);
  host.hold("releases");
  const session = await start();
  const dash = await dashboard(session.app);
  await expect.poll(() => host.held("releases"), { message: "the check waits at the host" }).toBe(1);
  const seed = await seedActiveRun(dash, scratch, "Banner run");
  await activeTree(seed);
  expect((await api(dash, "GET", "/runs/" + seed.runId)).body.status).toBe("running");
  host.open("releases");
  const banner = await bannerPage(session.app);
  await expectBanner(banner, available());
  await expect(region(banner).getByRole("button")).toHaveText(["Update", "Later", "Skip this version"]);
  expect(await bannerView(session.app)).toMatchObject({ visible: true });
  expect(await updatesUrls(session.app), "no Updates window").toEqual([]);
});

test("TB-093 AC52: Later hides the banner for this start, and the menu reads Update available with the version", async () => {
  const { session, banner } = await toBanner();
  await bannerButton(banner, "Later").click();
  await expect.poll(() => bannerView(session.app), { message: "the banner is hidden" }).toMatchObject({ visible: false });
  await expect.poll(() => menuLabel(session.app)).toBe(`Update available: ${NEW}`);
  expect(session.app.process().exitCode, "the app stays open").toBeNull();
  expect(await updatesUrls(session.app), "no Updates window").toEqual([]);
  expect(settingsOf(session.userData).skipped, "Later skips nothing").toBeUndefined();
});

test("TB-093 AC52: Skip this version hides the banner and saves the version as skipped", async () => {
  const { session, banner } = await toBanner();
  await bannerButton(banner, "Skip this version").click();
  await expect.poll(() => bannerView(session.app), { message: "the banner is hidden" }).toMatchObject({ visible: false });
  await expect.poll(() => settingsOf(session.userData).skipped).toBe(NEW);
});

test("TB-093 AC53: Update shows the percent and Cancel; Cancel ends the download within 2 seconds, deletes the partial file and shows the banner again", async () => {
  host.cfg.installerSize = 4 * MB;
  host.cfg.installerHoldAt = MB;
  host.hold("installer");
  const { session, banner } = await toBanner();
  await bannerButton(banner, "Update").click();
  await expect.poll(() => host.held("installer")).toBe(1);
  await expectBanner(banner, new RegExp(`Downloading Test Bench ${NEW.replaceAll(".", "\\.")}: \\d+%`));
  await expect(region(banner).getByRole("progressbar")).toBeVisible();
  await expect.poll(async () => (await updateFiles(session)).join(), { message: "a partial file exists" }).toBe(NAME + ".part");
  await expect(region(banner).getByRole("button")).toHaveText(["Cancel"]);
  // Same proof of the 2 s bound as AC27 in updates.spec.ts: the wait is bounded by an expect timeout of 2.5 s.
  await bannerButton(banner, "Cancel").click();
  await expect(region(banner).getByRole("heading")).toHaveText(available(), { timeout: 2_500 });
  await expect(region(banner)).toContainText("Download cancelled.");
  expect(await updateFiles(session), "the partial file is deleted").toEqual([]);
  await expect.poll(() => host.installerRequests()[0]?.aborted, { message: "the connection was closed" }).toBe(true);
  await expect(region(banner).getByRole("button")).toHaveText(["Update", "Later", "Skip this version"]);
  noMoveOrOpen();
});

// =====================================================================================================================
// 54-55: the install, with and without work
// =====================================================================================================================

test("TB-093 AC54: Update with nothing active goes on with no further click, the app exits, and the target then holds the new tree", async () => {
  test.setTimeout(240_000);
  const before = snapshot(si.target);
  const { session, banner } = await toBanner();
  await updateThrough(session, banner);
  expect(snapshot(si.target), "the target holds the new app").toEqual(snapshot(si.image));
  expect(snapshot(si.target)).not.toEqual(before);
  expect(stages(si), "no stage folder remains").toEqual([]);
  expect(readdirSync(si.applications), "the folder holds only the app").toEqual(["Test Bench.app"]);
  // D4 step 4: after open succeeds the helper removes the stage, and that is the only call after it.
  const lines = si.lines();
  const last = lines.lastIndexOf(`open ${si.target}`);
  expect(last, "the helper opened the target").toBeGreaterThanOrEqual(0);
  expect(lines.slice(last + 1).map((line) => line.replace(/\.test-bench-update-.*$/, ".test-bench-update-*")), "after open only the stage is removed").toEqual([`rm -rf ${si.applications}/.test-bench-update-*`]);
  expect(openLines()).toHaveLength(1);
});

test("TB-093 AC54: a checksum that does not match ends in the failure banner, the file is deleted and nothing closes", async () => {
  host.cfg.sumsMode = "wrong-hash";
  const { session, banner } = await toBanner();
  await bannerButton(banner, "Update").click();
  await expectBanner(banner, failedText("the download does not match the published checksum"));
  await expect(region(banner).getByRole("button")).toHaveText(["Update again", "Later"]);
  expect(await updateFiles(session), "the file is deleted").toEqual([]);
  expect(session.app.process().exitCode, "the app is still running").toBeNull();
  expect(await bannerView(session.app)).toMatchObject({ visible: true });
  expect(si.lines(), "nothing was mounted or started").toEqual([]);
});

test("TB-093 AC55: the box comes after staging; Keep running leaves everything, removes the stage and shows the banner ready", async () => {
  test.setTimeout(240_000);
  const before = snapshot(si.target);
  const { session, dash, banner } = await toBanner();
  const boxes = await stubBoxes(session, "hold");
  const seed = await seedActiveRun(dash, scratch, "Update run");
  await activeTree(seed);
  await bannerButton(banner, "Update").click();
  await expect.poll(async () => (await boxes.shown()).length, { message: "the confirmation", timeout: 120_000 }).toBe(1);
  const [asked] = await boxes.shown();
  expect(asked).toMatchObject({ type: "warning", title: BOX_TITLE, message: "Test Bench is still working.", buttons: ["Stop and update", "Keep running"], defaultId: 1, cancelId: 1 });
  expect(asked!.detail).toContain(seed.suiteName);
  expect(asked!.detail).toMatch(/If you update now, this work is stopped and recorded as cancelled\.$/);
  // The question comes after staging: the new app is already copied and checked, and nothing is swapped.
  for (const call of ["hdiutil attach", "ditto", "codesign"]) expect(logged(si, call), `${call} ran before the box`).toBe(true);
  noMoveOrOpen();
  await boxes.answer(1);
  await expectBanner(banner, `Test Bench ${NEW} is downloaded and checked.`);
  await expect(region(banner).getByRole("button")).toHaveText(["Update", "Later"]);
  await expect.poll(() => stages(si), { message: "the stage folder is removed" }).toEqual([]);
  noMoveOrOpen();
  expect((await api(dash, "GET", "/runs/" + seed.runId)).body.status, "the run continues").toBe("running");
  expect(session.app.process().exitCode).toBeNull();
  expect(snapshot(si.target), "the target is untouched").toEqual(before);
  expect(calls(si, "hdiutil", "detach").length, "the image was detached").toBe(calls(si, "hdiutil", "attach").length);
});

test("TB-093 AC55: Stop and update records the run cancelled and stops the server before the helper's first mv", async () => {
  test.setTimeout(240_000);
  si.write({ holds: [{ tool: "mv", name: "mv" }] });
  si.hold("mv");
  const { session, dash, banner } = await toBanner();
  const boxes = await stubBoxes(session, "stop");
  const seed = await seedActiveRun(dash, scratch, "Stop run");
  await activeTree(seed);
  const exited = exitWithin(session.app, 150_000);
  await clickClosing(bannerButton(banner, "Update"));
  // The helper is held at its first mv: the app has ended and the order is read from the database and the processes.
  await expect.poll(() => logged(si, "mv "), { message: "the helper reached its first mv", timeout: 150_000 }).toBe(true);
  const [asked] = await boxes.shown();
  expect(asked).toMatchObject({ title: BOX_TITLE, buttons: ["Stop and update", "Keep running"] });
  expect(query<{ status: string }>(session.dataDir, "SELECT status FROM runs WHERE id = ?", seed.runId)[0]?.status, "recorded cancelled before the swap").toBe("cancelled");
  expect(await exited, "the app has exited").toBe(0);
  expect(await serverProcesses(session.dataDir), "the server stopped").toEqual([]);
  expect(snapshot(si.target), "nothing is swapped yet").not.toEqual(snapshot(si.image));
  si.release("mv");
  await helperGone(session);
  expect(snapshot(si.target)).toEqual(snapshot(si.image));
});

test("TB-093 AC55: a run started while the image is being staged is asked about too", async () => {
  test.setTimeout(240_000);
  si.write({ holds: [{ tool: "hdiutil", first: "attach", name: "attach" }] });
  si.hold("attach");
  const { session, dash, banner } = await toBanner();
  const boxes = await stubBoxes(session, "hold");
  await bannerButton(banner, "Update").click();
  await expect.poll(() => logged(si, "hdiutil attach"), { message: "staging reached the mount", timeout: 120_000 }).toBe(true);
  expect(await boxes.shown(), "no work yet, no question yet").toEqual([]);
  const seed = await seedActiveRun(dash, scratch, "Late run");
  await activeTree(seed);
  si.release("attach");
  await expect.poll(async () => (await boxes.shown()).length, { message: "the confirmation after staging", timeout: 120_000 }).toBe(1);
  expect((await boxes.shown())[0]!.detail).toContain(seed.suiteName);
  noMoveOrOpen();
  await boxes.answer(1);
  await expect.poll(() => stages(si), { message: "the stage folder is removed" }).toEqual([]);
  expect((await api(dash, "GET", "/runs/" + seed.runId)).body.status).toBe("running");
});

test("TB-093 AC55: a quit asked while the image is staged waits until staging returns", async () => {
  test.setTimeout(240_000);
  si.write({ holds: [{ tool: "ditto", name: "ditto" }] });
  si.hold("ditto");
  const { session, banner } = await toBanner();
  await bannerButton(banner, "Update").click();
  await expect.poll(() => logged(si, "ditto "), { message: "staging reached the copy", timeout: 120_000 }).toBe(true);
  await requestQuit(session.app);
  // A non-event: nothing closes while the copy runs (a bounded watch).
  for (let i = 0; i < 8; i++) {
    expect(session.app.process().exitCode, "the app is still open").toBeNull();
    expect((await windowUrls(session.app)).some((url) => url.startsWith("http://127.0.0.1:")), "the dashboard is still there").toBe(true);
    noMoveOrOpen();
    await tick(200);
  }
  si.release("ditto");
  await expect.poll(() => logged(si, "codesign "), { message: "staging went on to the check", timeout: 60_000 }).toBe(true);
});

test("TB-093 AC55: a quit at the confirmation ends the app and no stage folder remains", async () => {
  test.setTimeout(240_000);
  const { session, dash, banner } = await toBanner();
  const boxes = await stubBoxes(session, "hold");
  const seed = await seedActiveRun(dash, scratch, "Quit run");
  await activeTree(seed);
  await bannerButton(banner, "Update").click();
  await expect.poll(async () => (await boxes.shown()).length, { message: "the confirmation", timeout: 120_000 }).toBe(1);
  expect(stages(si), "the staged copy is beside the app while the box is open").toHaveLength(1);
  await boxes.confirmOthers();
  const exited = exitWithin(session.app, 150_000);
  await requestQuit(session.app);
  await exited;
  expect(stages(si), "no stage folder remains").toEqual([]);
  noMoveOrOpen();
  expect(snapshot(si.target), "the app is unchanged").not.toEqual(snapshot(si.image));
});

// =====================================================================================================================
// 56: a folder the app cannot replace itself in
// =====================================================================================================================

test("TB-093 AC56: when the app cannot replace itself the banner shows the install command, Copy copies it, and nothing is downloaded", async () => {
  const seam = ["--update-target", join(scratch, "missing-folder", "Test Bench.app"), "--update-tools", si.tools];
  const { session, banner } = await toBanner({ seam });
  await expect(region(banner)).toContainText("Test Bench cannot replace itself in this folder. Quit Test Bench, then run this command in Terminal:");
  await expect(region(banner).locator("code")).toHaveText(COMMAND);
  await expect(region(banner).getByRole("button")).toHaveText(["Copy", "Later", "Skip this version"]);
  await expect(bannerButton(banner, "Update")).toHaveCount(0);
  await bannerButton(banner, "Copy").click();
  await expect.poll(() => session.app.evaluate(({ clipboard }) => clipboard.readText())).toBe(COMMAND);
  expect(host.installerRequests(), "no installer request reaches the host").toEqual([]);
  expect(await updateFiles(session), "nothing is downloaded").toEqual([]);
});

// =====================================================================================================================
// 59 and 60: a launch that fails
// =====================================================================================================================

test("TB-093 AC59 and AC60: when open fails the old tree is back and opened, no stage remains, and the next start says Update failed and offers Update again", async () => {
  test.setTimeout(300_000);
  si.write({ fail: { open: [1] } });
  const before = snapshot(si.target);
  const { session, banner } = await toBanner();
  await updateThrough(session, banner);
  expect(snapshot(si.target), "the old tree is back, identical").toEqual(before);
  expect(stages(si), "no stage folder remains").toEqual([]);
  expect(readdirSync(si.applications), "the folder holds only the app").toEqual(["Test Bench.app"]);
  expect(openLines(), "open ran for the new app and again for the old one").toEqual([`open ${si.target}`, `open ${si.target}`]);

  // The same profile again, with the same seam: the reason the helper wrote is shown.
  const second = await start({ userData: session.userData, dataDir: join(scratch, "data-2") });
  await dashboard(second.app);
  const again = await bannerPage(second.app);
  await expectBanner(again, failedText("the new version could not be started"));
  await expect(region(again).getByRole("button")).toHaveText(["Update again", "Later"]);
  expect(await bannerView(second.app)).toMatchObject({ visible: true });
  const checks = host.releasesRequests().length;
  host.requests.length = 0;
  const exited = exitWithin(second.app, 150_000);
  await clickClosing(bannerButton(again, "Update again"));
  expect(await exited, "Update again goes on to the install").toBe(0);
  await helperGone(second);
  expect(checks, "the first start made one check").toBe(1);
  expect(host.releasesRequests(), "Update again runs a check").toHaveLength(1);
  expect(host.installerRequests(), "and a new download").toHaveLength(1);
  expect(snapshot(si.target), "the second try installed the new app").toEqual(snapshot(si.image));
});

// =====================================================================================================================
// 58 and 60: a copy or a check that fails in the shell, before anything closes
// =====================================================================================================================

const STAGING_FAILS: Array<{ tool: "ditto" | "codesign"; reason: string; text: string }> = [
  { tool: "ditto", reason: "copy", text: "the new version could not be copied next to the app" },
  { tool: "codesign", reason: "check", text: "the new version did not pass its checks" },
];
for (const { tool, reason, text } of STAGING_FAILS) {
  test(`TB-093 AC58 and AC60: a failing ${tool} (${reason}) keeps the app open, shows Update failed with Update again, and leaves the target, the stage and the log clean`, async () => {
    test.setTimeout(240_000);
    si.write({ fail: { [tool]: [1] } });
    const before = snapshot(si.target);
    const { session, banner } = await toBanner();
    await bannerButton(banner, "Update").click();
    await expectBanner(banner, failedText(text), 120_000);
    await expect(region(banner).getByRole("button")).toHaveText(["Update again", "Later"]);
    expect(session.app.process().exitCode, "the app is still running").toBeNull();
    expect(await bannerView(session.app)).toMatchObject({ visible: true });
    expect(await serverProcesses(session.dataDir), "the server still runs").not.toEqual([]);
    expect(stages(si), "no stage folder remains").toEqual([]);
    expect(snapshot(si.target), "the target tree is unchanged").toEqual(before);
    expect(readdirSync(si.applications), "the folder holds only the app").toEqual(["Test Bench.app"]);
    expect(si.lines().filter((line) => /^(mv|open) /.test(line)), "no mv and no open call").toEqual([]);
    expect(calls(si, tool).length, `${tool} ran once`).toBe(1);
    expect((await updateFiles(session)).filter((file) => file.startsWith("mnt-")), "no mount folder is left").toEqual([]);
    expect(calls(si, "hdiutil", "detach").length, "the image was detached").toBe(calls(si, "hdiutil", "attach").length);
    // Update again runs a new download and a new staging; the second call of the tool succeeds, so the install goes through.
    const exited = exitWithin(session.app, 150_000);
    await clickClosing(bannerButton(banner, "Update again"));
    expect(await exited, "the second try installs").toBe(0);
    await helperGone(session);
    expect(snapshot(si.target)).toEqual(snapshot(si.image));
  });
}

// =====================================================================================================================
// 50, 61, 62, 63: what runs, what changes, one install
// =====================================================================================================================

test("TB-093 AC50 and AC61: the update runs only the fixed tools with arguments the app built, no xattr, no sudo, no feed text; the helper sits outside the bundle with a minimal environment and ends", async () => {
  test.setTimeout(240_000);
  si.write({ holds: [{ tool: "mv", name: "mv" }] });
  si.hold("mv");
  const { session, banner } = await toBanner();
  const exited = exitWithin(session.app, 150_000);
  await clickClosing(bannerButton(banner, "Update"));
  expect(await exited).toBe(0);
  await helperRuns(session);
  await expect.poll(() => logged(si, "mv "), { message: "the helper is held at mv" }).toBe(true);

  const [helper] = await helpers(session);
  const script = join(updatesDir(session), "update-helper.sh");
  expect(helper!.command.startsWith(`/bin/bash ${script} ${session.pid} ${si.target} ${join(si.applications, ".test-bench-update-")}`), helper!.command).toBe(true);
  expect(helper!.command.endsWith(join(updatesDir(session), "update-result")), helper!.command).toBe(true);
  expect(script.startsWith(si.target), "the helper is outside the bundle").toBe(false);
  expect(statSync(script).mode & 0o777, "the helper copy is private").toBe(0o700);
  const env = await environmentOf(helper!.pid);
  if (process.platform === "linux") {
    expect(env!.split("\n").filter(Boolean).map((line) => line.split("=")[0]).sort(), "the helper's environment is PATH and HOME").toEqual(["HOME", "PATH"]);
    expect(readlinkSync(`/proc/${helper!.pid}/cwd`)).toBe("/");
  }
  // macOS hides the environment of a system binary such as /bin/bash from `ps`: read it on Linux only.
  if (process.platform === "linux") {
    expect(env).toContain(`PATH=${si.tools}`);
    expect(env, "no variable of the app's environment").not.toMatch(/NODE_OPTIONS|ELECTRON_|SHELL=|USER=/);
  }
  si.release("mv");
  await helperGone(session);

  const lines = si.lines();
  for (const line of lines) expect(line, "a tool of the fixed list").toMatch(/^(hdiutil|ditto|codesign|sleep|mv|rm|open)( |$)/);
  expect(lines.join("\n"), "no xattr, no sudo, no osascript").not.toMatch(/xattr|sudo|osascript|quarantine/);
  const [attach] = calls(si, "hdiutil", "attach");
  expect(attach!.startsWith("hdiutil attach -nobrowse -readonly -noautoopen -mountpoint " + join(updatesDir(session), "mnt-")), attach).toBe(true);
  expect(attach!.endsWith(" " + join(updatesDir(session), NAME)), "the image is the downloaded file").toBe(true);
  for (const line of lines) expect(line, "no feed text in an argument").not.toMatch(new RegExp(`${NOTES}|github\\.com|https?:|elsewhere`));
  expect(calls(si, "ditto")).toHaveLength(1);
  expect(calls(si, "codesign")[0], "codesign checks the staged copy deeply").toMatch(/^codesign --verify --deep --strict .+\/new\.app$/);
  expect(await helpers(session), "the helper is gone when the update has ended").toEqual([]);
});

test("TB-093 AC62: the update writes only the updates folder and the settings file: the data directory gains nothing, the profile gains nothing else", async () => {
  test.setTimeout(240_000);
  const { session, dash, banner } = await toBanner();
  await api(dash, "GET", "/projects");
  const dataBefore = await relativeFiles(session.dataDir);
  const profileBefore = await relativeFiles(session.userData);
  await updateThrough(session, banner);
  const dataAfter = await relativeFiles(session.dataDir);
  // The server's stop may fold the database's -wal and -shm files into it: a file may go, none may come.
  expect(dataAfter.filter((file) => !dataBefore.includes(file)), "no new file in the data directory").toEqual([]);
  expect(dataBefore.filter((file) => !dataAfter.includes(file) && !/\.db-(wal|shm)$/.test(file)), "no file of the data directory is gone").toEqual([]);
  const added = (await relativeFiles(session.userData)).filter((file) => !profileBefore.includes(file));
  expect(added.filter((file) => file !== "settings.json" && !file.startsWith("updates/") && !BROWSER_OWN.test(file)), "no other file in the profile").toEqual([]);
  expect(added.filter((file) => /\.tmp$/.test(file)), "no temporary settings file is left").toEqual([]);
  expect((await updateFiles(session)).filter((file) => file.startsWith("mnt-")), "no mount folder is left").toEqual([]);
});

test("TB-093 AC63: Update pressed twice and Download called from the Updates window start one download and one install", async () => {
  test.setTimeout(240_000);
  host.cfg.installerSize = 4 * MB;
  host.cfg.installerHoldAt = MB;
  host.hold("installer");
  const { session, banner } = await toBanner();
  await banner.evaluate(() => {
    const bridge = (window as unknown as { testBenchBanner: { update(): void } }).testBenchBanner;
    bridge.update();
    bridge.update();
  });
  await expect.poll(() => host.held("installer")).toBe(1);
  await expectBanner(banner, "Downloading Test Bench");
  await clickUpdateItem(session.app);
  const win = await updatesWindow(session.app);
  await expect(win.locator("h1:visible")).toHaveText("Downloading");
  await win.evaluate(() => (window as unknown as { testBenchUpdates: { download(): void } }).testBenchUpdates.download());
  expect(host.held("installer"), "still one request waits at the host").toBe(1);
  const exited = exitWithin(session.app, 150_000);
  host.open("installer");
  expect(await exited, "the install ran and the app exited").toBe(0);
  await helperGone(session);
  expect(host.installerRequests(), "one download").toHaveLength(1);
  expect(calls(si, "hdiutil", "attach"), "one install").toHaveLength(1);
  expect(snapshot(si.target)).toEqual(snapshot(si.image));
});

// =====================================================================================================================
// AC53 of TB-033, extended to the banner
// =====================================================================================================================

test("TB-093 AC53: the banner page has no require, process or Updates bridge, and only its fixed methods; the dashboard still has no bridge", async () => {
  const { session, dash, banner } = await toBanner();
  const seen = await banner.evaluate(() => {
    const w = window as any;
    return { require: typeof w.require, process: typeof w.process, testBench: typeof w.testBench, testBenchUpdates: typeof w.testBenchUpdates, ipc: typeof w.ipcRenderer, methods: Object.keys(w.testBenchBanner).sort() };
  });
  expect(seen).toEqual({
    require: "undefined",
    process: "undefined",
    testBench: "undefined",
    testBenchUpdates: "undefined",
    ipc: "undefined",
    methods: ["cancel", "copyCommand", "fit", "later", "onState", "skip", "update"],
  });
  const onDashboard = await dash.evaluate(() => {
    const w = window as any;
    return { require: typeof w.require, process: typeof w.process, testBench: typeof w.testBench, testBenchUpdates: typeof w.testBenchUpdates, testBenchBanner: typeof w.testBenchBanner, ipc: typeof w.ipcRenderer, electron: typeof w.electron };
  });
  expect(onDashboard).toEqual({ require: "undefined", process: "undefined", testBench: "undefined", testBenchUpdates: "undefined", testBenchBanner: "undefined", ipc: "undefined", electron: "undefined" });
  expect(session.app.windows().length).toBeGreaterThanOrEqual(1);
});
