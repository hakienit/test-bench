// Main process of the desktop app (ADR 0016): starts the server, shows the launcher page and then the dashboard,
// and stops the server on quit. It imports no @test-bench package; the server runs in its own process.
import { execFile, spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { lstat, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, Notification, session, shell, WebContentsView, type MenuItemConstructorOptions } from "electron";
import {
  addHidingStyle, allowedTop, blockedOrigin, type Bounds, type BrowserCommand, type BrowserEnvironment, Buffers, fitJpeg, HIDE_PASSWORDS, loadError,
  placeBounds, REMOVE_HIDING_STYLE, testBenchRequest,
} from "./browser.ts";
import {
  debugRequested, devArgs, EXIT, externalUrl, FIRST_PORT, LAST_PORT, type LauncherState, LOGIN_ENV_SCRIPT, MIN_PASSPHRASE,
  keepTlsChecks, parseLoginEnv, pickedFolder, sameOrigin, serverEnvironment, sshAuthSockArgs, startFailure, stopConfirmation,
} from "./logic.ts";
import { badgeText, Burst, CHECKS_FAILING_BOX, OS_TEXT, overlayBitmap, parseNotifications, shouldShow, UPDATE_TEXT } from "./notices.ts";
import { IDLE, Server, type Ready } from "./server.ts";
import { bundleOf, HELPER_FILE, InstallError, readResult, replaceable, RESULT_FILE, type RunTool, stage, sweepStages } from "./selfupdate.ts";
import { serveTrace } from "./trace.ts";
import {
  check, type CheckReason, type CheckResult, clearFolder, download, fetchSums, holdsToken, loadSettings, markDownloaded, saveSettings, type Settings, sha256,
  UpdateError, verify,
} from "./updater.ts";
import {
  aptCommand, type BannerState, downloadUrl, due, installCommand, installedVersion, installerSuffix, nextFailureState, percent, type UpdatesState,
  validateReleaseSource, type Version, type View,
} from "./updates.ts";

// First, before any request: the update check uses Node's fetch, which obeys this variable (TB-034).
keepTlsChecks(process.env);
const dev = devArgs(process.argv, app.isPackaged);
const root = app.getAppPath();
const icon = join(root, "static", "icon.png");
const WINDOWS = process.platform === "win32";

let launcher: BrowserWindow | undefined;
let dashboard: BrowserWindow | undefined;
let state: LauncherState = { screen: "starting" };
let server: Server | undefined;
let ready: Ready | undefined;
let starting = false;
let asking = false;
let quitting = false;
/** The dashboard is being closed on purpose so its beforeunload can ask; the close and the last-window quit must not restart a quit. */
let leaving = false;
// A quit has begun: the stop may still be waiting for the server, so state shows "stopping" before `quitting` is set.
const stopping = () => quitting || state.screen === "stopping";
/** Install confirmed: the server is being stopped on purpose, its end is no failure. */
let replacing = false;

if (app.isPackaged && debugRequested(process.argv, (name) => app.commandLine.hasSwitch(name))) {
  app.exit(1);
} else if (!app.requestSingleInstanceLock()) {
  // Another copy owns this profile: it brings its window forward (second-instance below).
  app.exit(0);
} else {
  app.on("second-instance", () => {
    const window = [dashboard, launcher, updatesWindow].find((candidate) => candidate && !candidate.isDestroyed());
    if (window) bringForward(window);
  });
  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", beforeQuit);
  void app.whenReady().then(open);
}

const webPreferences = { sandbox: true, contextIsolation: true, nodeIntegration: false } as const;

function open() {
  if (WINDOWS) app.setAppUserModelId("dev.testbench.desktop");
  const defaults = session.defaultSession;
  // The dashboard and the launcher ask only for clipboard writes (Copy buttons): no camera, location, notifications, device access.
  const allowed = (permission: string, contents: Electron.WebContents | null) =>
    permission === "clipboard-sanitized-write" && contents !== null &&
    ((ready !== undefined && sameOrigin(contents.getURL(), ready.origin)) || (launcher !== undefined && !launcher.isDestroyed() && contents === launcher.webContents));
  defaults.setPermissionRequestHandler((contents, permission, answer) => answer(allowed(permission, contents)));
  defaults.setPermissionCheckHandler((contents, permission) => allowed(permission, contents));
  defaults.on("will-download", (_event, item) => item.setSavePath(downloadPath(item.getFilename())));
  app.on("web-contents-created", (_event, contents) => contents.on("will-attach-webview", (attach) => attach.preventDefault()));
  // Never offer an OS client certificate to any page but the dashboard: without this the first one would be chosen.
  app.on("select-client-certificate", (event, contents, _url, _list, answer) => {
    if (dashboard && !dashboard.isDestroyed() && contents === dashboard.webContents) return;
    event.preventDefault();
    answer();
  });
  setupUpdates();
  Menu.setApplicationMenu(Menu.buildFromTemplate(menu()));

  ipcMain.on("launcher:ready", (event) => fromLauncher(event.sender) && launcher?.webContents.send("state", state));
  ipcMain.on("launcher:quit", (event) => fromLauncher(event.sender) && app.quit());
  ipcMain.on("launcher:passphrase", (event, value: unknown) => {
    if (!fromLauncher(event.sender) || state.screen !== "passphrase" || typeof value !== "string") return;
    if (value.length < MIN_PASSPHRASE) show({ screen: "passphrase", error: "too-short" });
    else void begin(value);
  });
  // A passphrase is never kept after a start, so a retry starts as the first launch did (and asks again when needed).
  ipcMain.on("launcher:retry", (event) => fromLauncher(event.sender) && state.screen === "error" && void begin());

  showLauncher();
  if (dev.passphrase) show({ screen: "passphrase" });
  else void begin();
}

function bringForward(window: BrowserWindow) {
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

/** F6 in the dashboard window: the dashboard, then the manual browser, then the update banner, each when visible. */
function focusNext(event: Electron.Event, input: Electron.Input, from: Electron.WebContents) {
  if (input.type !== "keyDown" || input.key !== "F6" || !dashboard || dashboard.isDestroyed()) return;
  const view = browsing?.view;
  const order = [dashboard.webContents, ...(view?.getVisible() ? [view.webContents] : []), ...(banner?.getVisible() ? [banner.webContents] : [])];
  const at = order.indexOf(from);
  // Alone, the dashboard keeps its own F6; a hidden view that still has the focus hands it to the dashboard.
  if (at === 0 && order.length < 2) return;
  event.preventDefault();
  order[(at + 1) % order.length]!.focus();
}

const fromLauncher = (sender: Electron.WebContents) => launcher !== undefined && !launcher.isDestroyed() && sender === launcher.webContents;

function show(next: LauncherState) {
  state = next;
  if (!launcher || launcher.isDestroyed()) showLauncher();
  else launcher.webContents.send("state", state);
}

/** Closing a window quits the app, on every system. */
function closeQuits(window: BrowserWindow) {
  window.on("close", (event) => {
    if (quitting || leaving) return;
    event.preventDefault();
    app.quit();
  });
}

/** A window or view the page cannot steer: no new windows, no navigation away from `inside`; an http(s) target goes to the system browser unless `external` is false. */
function lock(window: { webContents: Electron.WebContents }, inside: (url: string) => boolean, external = true) {
  const contents = window.webContents;
  const outside = (url: string) => {
    const target = external ? externalUrl(url) : null;
    if (target) void shell.openExternal(target);
  };
  contents.setWindowOpenHandler(({ url }) => (outside(url), { action: "deny" }));
  const guard = (event: Electron.Event, url: string) => {
    if (inside(url)) return;
    event.preventDefault();
    outside(url);
  };
  contents.on("will-navigate", (event, url) => guard(event, url));
  contents.on("will-redirect", (event, url) => guard(event, url));
}

function showLauncher() {
  const window = new BrowserWindow({
    width: 520,
    height: 420,
    useContentSize: true,
    resizable: false,
    maximizable: false,
    title: "Test Bench",
    icon,
    webPreferences: { ...webPreferences, preload: join(root, "preload.cjs") },
  });
  launcher = window;
  closeQuits(window);
  // Nothing navigates the launcher; its own file is the only page.
  lock(window, () => false);
  window.setMenuBarVisibility(false);
  void window.loadFile(join(root, "static", "launcher.html"));
  window.once("ready-to-show", () => window.show());
}

function showDashboard(info: Ready) {
  const window = new BrowserWindow({ width: 1360, height: 900, minWidth: 1024, minHeight: 600, show: false, title: "Test Bench", icon, webPreferences });
  dashboard = window;
  closeQuits(window);
  lock(window, (url) => sameOrigin(url, info.origin));
  // A new document (a reload) has no manual page to drive the view; did-navigate, not did-start: a download link starts a
  // navigation that never commits.
  window.webContents.on("did-navigate", () => void endBrowser(true));
  window.on("closed", () => void endBrowser(true));
  window.webContents.on("before-input-event", (event, input) => focusNext(event, input, window.webContents));
  if (SELF_INSTALL) addBanner(window);
  window.once("ready-to-show", () => {
    window.show();
    // The launcher goes only now, so the app never has no window. destroy: its close would quit the app.
    launcher?.destroy();
    launcher = undefined;
    // The count sent right after ready came before this window existed (Windows draws it on the window).
    shownBadge = undefined;
    showBadge();
    scheduleUpdates();
  });
  void window.loadURL(info.origin + "/");
}

let traces = 0;
const traceWindows = new Set<BrowserWindow>();

/**
 * A run's trace in the project's own viewer (ADR 0027): its own in-memory session with no preload, no permission, no
 * download and no request outside the listener's random prefix; the listener ends with the window.
 */
async function openTrace(viewer: string, trace: string) {
  const page = await lstat(join(viewer, "index.html")).catch(() => null);
  const file = await lstat(trace).catch(() => null);
  if (stopping() || !page?.isFile() || !file?.isFile() || extname(trace).toLowerCase() !== ".zip") return;
  const served = await serveTrace(viewer, trace).catch(() => null);
  if (!served) return;
  // No "persist:" prefix: the session lives in memory only.
  const partition = "trace-" + ++traces;
  const own = session.fromPartition(partition);
  own.webRequest.onBeforeRequest((details, answer) =>
    answer({ cancel: !(details.url.startsWith(served.prefix) || details.url.startsWith("blob:") || details.url.startsWith("data:")) }),
  );
  own.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  own.setPermissionCheckHandler(() => false);
  own.on("will-download", (event) => event.preventDefault());
  const window = new BrowserWindow({ width: 1280, height: 860, title: "Trace", icon, webPreferences: { ...webPreferences, partition } });
  traceWindows.add(window);
  // A trace is untrusted content: its links open nothing, not even the system browser.
  lock(window, (url) => url.startsWith(served.prefix), false);
  window.on("page-title-updated", (event) => event.preventDefault());
  window.on("closed", () => {
    traceWindows.delete(window);
    void served.close();
  });
  window.setMenuBarVisibility(false);
  void window.loadURL(served.url);
}

// Manual browser (TB-053, ADR 0037): one view in the dashboard window, driven by the server over IPC, showing only the
// picked environment's origins, in an in-memory session that ends with the pick.

interface Browsing {
  session: string;
  environment: BrowserEnvironment;
  view: WebContentsView;
  own: Electron.Session;
  buffers: Buffers;
  crashed: boolean;
  unresponsive: boolean;
  loadError: string | null;
}

type Blocked = { kind: "window" | "download" | "origin"; origin: string | null };

let browsers = 0;
let browsing: Browsing | undefined;
// A world of its own, so the page's script cannot answer for the paint the screenshot waits for.
const PAINT_WORLD = 1053;
const EMPTY = { lines: [], more: 0 };

function steerBrowser(command: BrowserCommand) {
  if (command.type === "browser-end") return void endBrowser(false);
  if (command.type === "browser-open") return openBrowser(command.session, command.environment);
  const current = browsing;
  if (current?.session !== command.session) {
    // A session this shell does not have (any more): the server learns it now instead of waiting.
    if (command.type === "browser-capture") server?.sendBrowser({ type: "browser-captured", id: command.id, session: command.session, jpeg: null, console: EMPTY, requests: EMPTY });
    return server?.sendBrowser({ type: "browser-ended", session: command.session });
  }
  if (command.type === "browser-navigate") navigateBrowser(current, command.url);
  else if (command.type === "browser-reload") reloadBrowser(current);
  else if (command.type === "browser-layout") layoutBrowser(current, command.bounds);
  else void captureBrowser(current, command.id);
}

function openBrowser(id: string, environment: BrowserEnvironment) {
  // The old view goes at once (its clearing finishes later), so a quick second pick cannot race the first.
  void endBrowser(false);
  const window = dashboard;
  const origin = ready?.origin;
  if (!window || window.isDestroyed() || !origin || stopping()) return server?.sendBrowser({ type: "browser-ended", session: id });
  // No "persist:" prefix: the session lives in memory only, and each pick gets a new one (criteria 18, 19).
  const partition = "browser-" + ++browsers;
  const own = session.fromPartition(partition);
  // No preload, sandboxed, no developer tools; no spellcheck, which would download dictionaries into the profile.
  // safeDialogs: a page that keeps opening alert or confirm boxes is offered to suppress them.
  const view = new WebContentsView({ webPreferences: { ...webPreferences, partition, devTools: false, spellcheck: false, safeDialogs: true } });
  const b: Browsing = { session: id, environment, view, own, buffers: new Buffers(), crashed: false, unresponsive: false, loadError: null };
  browsing = b;
  const live = () => browsing === b;
  const changed = () => live() && sendBrowserState(b);
  const block = (kind: Blocked["kind"], blocked: string | null) => live() && sendBrowserState(b, { kind, origin: blocked });

  own.webRequest.onBeforeRequest((details, answer) => {
    // The view never talks to Test Bench itself, under any loopback name.
    if (testBenchRequest(details.url, origin)) return answer({ cancel: true });
    // Covers every hop of a server redirect and history navigation; sub-resources are not filtered (out of scope).
    if (details.resourceType === "mainFrame" && !allowedTop(details.url, environment.allowedOrigins)) {
      block("origin", blockedOrigin(details.url));
      return answer({ cancel: true });
    }
    answer({});
  });
  own.webRequest.onCompleted((details) => {
    if (details.statusCode >= 400 && live()) b.buffers.addRequest(details.method, details.url, details.statusCode, details.resourceType, null);
  });
  own.webRequest.onErrorOccurred((details) => {
    // Aborted: a newer navigation or the page itself cancelled it; no fault of the site.
    if (details.error !== "net::ERR_ABORTED" && live()) b.buffers.addRequest(details.method, details.url, null, details.resourceType, details.error);
  });
  own.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  own.setPermissionCheckHandler(() => false);
  own.setDevicePermissionHandler(() => false);
  own.setDisplayMediaRequestHandler((_request, answer) => answer(null));
  own.on("select-hid-device", (event, _details, answer) => (event.preventDefault(), answer()));
  own.on("select-usb-device", (event, _details, answer) => (event.preventDefault(), answer()));
  own.on("select-serial-port", (event, _ports, _contents, answer) => (event.preventDefault(), answer("")));
  own.on("will-download", (event) => (event.preventDefault(), block("download", null)));
  const contents = view.webContents;
  contents.setWindowOpenHandler(() => (block("window", null), { action: "deny" }));
  // Without preventDefault the first device found would be chosen.
  contents.on("select-bluetooth-device", (event, _devices, answer) => (event.preventDefault(), answer("")));
  // Never send an OS client certificate to a site: no certificate is chosen (the typed callback wants one, an empty call declines).
  contents.on("select-client-certificate", (event, _url, _list, answer) => (event.preventDefault(), (answer as () => void)()));
  // Page-started navigations of the top frame and redirects; loadURL is checked by navigateBrowser. No certificate-error
  // handler: Electron then refuses the certificate and shows its error page (criterion 17).
  const top = (details: { url: string; isMainFrame: boolean; preventDefault(): void }) => {
    if (!details.isMainFrame || allowedTop(details.url, environment.allowedOrigins)) return;
    details.preventDefault();
    block("origin", blockedOrigin(details.url));
  };
  contents.on("will-frame-navigate", top);
  contents.on("will-redirect", top);
  contents.on("did-start-navigation", (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    b.loadError = null;
    b.crashed = false;
  });
  contents.on("did-start-loading", changed);
  contents.on("did-stop-loading", changed);
  contents.on("did-navigate", changed);
  contents.on("did-navigate-in-page", (_event, _url, isMainFrame) => isMainFrame && changed());
  contents.on("did-fail-load", (_event, code, description, _url, isMainFrame) => {
    const error = isMainFrame ? loadError(code, description) : null;
    if (error === null) return;
    b.loadError = error;
    changed();
  });
  contents.on("render-process-gone", () => ((b.crashed = true), changed()));
  contents.on("unresponsive", () => ((b.unresponsive = true), changed()));
  contents.on("responsive", () => ((b.unresponsive = false), changed()));
  // Errors and uncaught exceptions (Chromium logs both at level error).
  contents.on("console-message", (details) => {
    if (details.level === "error" && live()) b.buffers.addConsole(details.message, details.sourceId, details.lineNumber);
  });
  contents.on("before-input-event", (event, input) => focusNext(event, input, contents));

  // Hidden until the page sends its rectangle.
  view.setVisible(false);
  window.contentView.addChildView(view);
  // Added again, the update banner moves back on top (ADR 0081).
  if (banner) window.contentView.addChildView(banner);
  navigateBrowser(b, environment.baseUrl);
}

function sendBrowserState(b: Browsing, blocked?: Blocked) {
  const contents = b.view.webContents;
  const url = contents.isDestroyed() ? "" : contents.getURL();
  server?.sendBrowser({
    type: "browser-state", session: b.session, url: url ? url.slice(0, 2000) : null, loading: !contents.isDestroyed() && contents.isLoading(),
    crashed: b.crashed, unresponsive: b.unresponsive, loadError: b.loadError, ...(blocked ? { blocked } : {}),
  });
}

function navigateBrowser(b: Browsing, url: string) {
  if (!allowedTop(url, b.environment.allowedOrigins)) return sendBrowserState(b, { kind: "origin", origin: blockedOrigin(url) });
  // A failed load is reported by did-fail-load.
  void b.view.webContents.loadURL(url).catch(() => undefined);
}

/** Reload view (criterion 21): a hung page is crashed first, so the reload starts a new renderer. */
function reloadBrowser(b: Browsing) {
  const contents = b.view.webContents;
  if (b.unresponsive && !b.crashed) contents.forcefullyCrashRenderer();
  b.crashed = b.unresponsive = false;
  if (contents.getURL()) contents.reload();
  else navigateBrowser(b, b.environment.baseUrl);
  sendBrowserState(b);
}

/** The page's rectangle in CSS pixels, or null to hide the view (a dashboard dialog is open, or the panel closed). */
function layoutBrowser(b: Browsing, rect: Bounds | null) {
  const window = dashboard;
  if (!window || window.isDestroyed()) return;
  const [width = 0, height = 0] = window.getContentSize();
  const placed = rect && placeBounds(rect, window.webContents.getZoomFactor(), { width, height });
  if (!placed || placed.width === 0 || placed.height === 0) return b.view.setVisible(false);
  b.view.setBounds(placed);
  b.view.setVisible(true);
}

/** The visible page with password text hidden, and the console errors and failed requests since the last capture. */
async function captureBrowser(b: Browsing, id: number) {
  let jpeg: string | null = null;
  const contents = b.view.webContents;
  try {
    // A hidden view would give an empty or stale image.
    if (b.view.getVisible() && !b.crashed && !contents.isDestroyed()) {
      // "user" origin: a page's own !important rules cannot show the text again.
      const key = await contents.insertCSS(HIDE_PASSWORDS, { cssOrigin: "user" });
      // Frames cannot take a user sheet (WebFrameMain has no insertCSS or isolated worlds): a style element in the frame, which the page could in theory remove (ADR 0037).
      const frames = contents.mainFrame.framesInSubtree.filter((frame) => frame !== contents.mainFrame);
      const inFrames = (code: string) => Promise.allSettled(frames.map((frame) => frame.executeJavaScript(code)));
      try {
        // A frame that did not take the style in time (a rejection or 500 ms) could show its passwords: no screenshot then.
        const hidden = await Promise.race([
          inFrames(addHidingStyle(HIDE_PASSWORDS)).then((done) => done.every((one) => one.status === "fulfilled")),
          new Promise<false>((done) => setTimeout(done, 500, false)),
        ]);
        if (hidden) {
          // Two frames, so the capture shows the page after the CSS applied; at most 500 ms for a page that does not paint.
          await Promise.race([
            contents.executeJavaScriptInIsolatedWorld(PAINT_WORLD, [{ code: "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))" }]),
            new Promise((done) => setTimeout(done, 500)),
          ]).catch(() => undefined);
          jpeg = fitJpeg(await contents.capturePage())?.toString("base64") ?? null;
        }
      } finally {
        await contents.removeInsertedCSS(key).catch(() => undefined);
        await inFrames(REMOVE_HIDING_STYLE);
      }
    }
  } catch {
    // The page went away or failed: no screenshot, which the server reports as "not captured".
  }
  server?.sendBrowser({ type: "browser-captured", id, session: b.session, jpeg, ...b.buffers.drain() });
}

/** Ends the session: the view goes, its cookies, storage, cache and HTTP credentials are cleared. */
async function endBrowser(notify: boolean) {
  const b = browsing;
  if (!b) return;
  browsing = undefined;
  if (dashboard && !dashboard.isDestroyed()) dashboard.contentView.removeChildView(b.view);
  // Without waiting for beforeunload: the page cannot keep itself open.
  if (!b.view.webContents.isDestroyed()) b.view.webContents.close();
  if (notify) server?.sendBrowser({ type: "browser-ended", session: b.session });
  await Promise.all([b.own.clearStorageData(), b.own.clearCache(), b.own.clearAuthCache()]).catch(() => undefined);
}

function menu(): MenuItemConstructorOptions[] {
  const about: MenuItemConstructorOptions = { label: "About Test Bench", click: () => void showAbout() };
  menuLabel = updatesLabel();
  const updates: MenuItemConstructorOptions = { label: menuLabel, click: openUpdates };
  const mac = process.platform === "darwin";
  return [
    mac ? { label: app.name, submenu: [about, updates, { type: "separator" }, { role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, { type: "separator" }, { role: "quit" }] } : { label: "File", submenu: [{ role: "quit" }] },
    { role: "editMenu" },
    { label: "View", submenu: [{ role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" }, { role: "togglefullscreen" }] },
    { role: "windowMenu" },
    ...(mac ? [] : [{ label: "Help", submenu: [about, updates] }]),
  ];
}

async function showAbout() {
  await dialog.showMessageBox({ type: "info", title: "About Test Bench", message: "Test Bench", detail: ready ? `Version ${ready.version}` : "Starting…", buttons: ["OK"] });
}

/** Where a download goes: the downloads folder, under the name the server gave, never over an existing file. */
function downloadPath(name: string): string {
  const folder = app.getPath("downloads");
  // A missing downloads folder would make the download fail with no message.
  mkdirSync(folder, { recursive: true });
  const base = basename(name) || "download";
  const extension = extname(base);
  const stem = base.slice(0, base.length - extension.length);
  let path = join(folder, base);
  for (let n = 1; existsSync(path); n++) path = join(folder, `${stem} (${n})${extension}`);
  return path;
}

function freePort(from: number): Promise<number | undefined> {
  if (from > LAST_PORT) return Promise.resolve(undefined);
  return new Promise((done) => {
    const probe = createServer();
    probe.once("error", () => void freePort(from + 1).then(done));
    probe.listen(from, "127.0.0.1", () => probe.close(() => done(from)));
  });
}

// A launch from the Dock or Start menu gets a smaller PATH than a terminal, and may get no SSH agent socket; the user's
// login shell knows the real ones.
function loginEnv(): Promise<{ path?: string; sshAuthSock?: string }> {
  if (WINDOWS || !app.isPackaged) return Promise.resolve({});
  return new Promise((done) =>
    execFile(process.env.SHELL || "/bin/sh", ["-ilc", LOGIN_ENV_SCRIPT], { timeout: 5000, encoding: "utf8" }, (error, out) => done(error ? {} : parseLoginEnv(out))),
  );
}

let picking = false;

/** The native folder dialog on the dashboard, for the clone form (ADR 0022); null when cancelled, busy or no dashboard. */
async function pickFolder(): Promise<string | null> {
  const window = dashboard;
  if (!window || window.isDestroyed() || picking) return null;
  picking = true;
  try {
    // Through the module object, so that a test can replace it.
    return pickedFolder(await dialog.showOpenDialog(window, { title: "Choose the parent folder", buttonLabel: "Choose", properties: ["openDirectory", "createDirectory"] }));
  } finally {
    picking = false;
  }
}

/**
 * The native open-file dialog on the dashboard, for the Workbook tab (TB-055a): .xlsx files only, starting in `folder` when
 * it is an absolute path; null when cancelled, busy or no dashboard. Shares the busy flag with the folder dialog.
 */
async function pickWorkbook(folder: string | null): Promise<string | null> {
  const window = dashboard;
  if (!window || window.isDestroyed() || picking) return null;
  picking = true;
  try {
    const defaultPath = typeof folder === "string" && folder.length <= 1024 && isAbsolute(folder) ? { defaultPath: folder } : {};
    // Through the module object, so that a test can replace it.
    return pickedFolder(
      await dialog.showOpenDialog(window, { title: "Choose the workbook", buttonLabel: "Choose", ...defaultPath, filters: [{ name: "Excel workbook", extensions: ["xlsx"] }], properties: ["openFile"] }),
    );
  } finally {
    picking = false;
  }
}

function runtime() {
  if (!app.isPackaged) return { node: "node", nodeArgs: [], script: join(root, "..", "server", "src", "main.ts") };
  const server = join(process.resourcesPath, "server", "apps", "server", "src");
  return {
    node: join(process.resourcesPath, "node", WINDOWS ? "node.exe" : "node"),
    nodeArgs: ["--import", pathToFileURL(join(server, "workspace-resolve.mjs")).href],
    script: join(server, "main.ts"),
  };
}

/** Starts the server (on the next free port when one is busy) and shows the dashboard or the reason it did not start. */
async function begin(passphrase?: string) {
  if (starting) return;
  starting = true;
  show({ screen: "starting" });
  try {
    const login = await loginEnv();
    const env = serverEnvironment(process.env, process.platform, login.path);
    let port = await freePort(FIRST_PORT);
    for (;;) {
      if (stopping()) return;
      if (port === undefined) return show({ screen: "error", kind: "port", message: `Test Bench found no free port between ${FIRST_PORT} and ${LAST_PORT}.` });
      const args = ["--port", String(port)];
      if (dev.dataDir) args.push("--data-dir", dev.dataDir);
      if (dev.memoryKey) args.push("--insecure-memory-key");
      if (dev.agentScripts) args.push("--insecure-agent-scripts", dev.agentScripts);
      if (passphrase !== undefined) args.push("--passphrase-stdin");
      args.push(...sshAuthSockArgs(login.sshAuthSock, process.env.SSH_AUTH_SOCK));
      const started = new Server({ ...runtime(), args, env, cwd: homedir(), passphrase });
      server = started;
      const outcome = await started.outcome;
      if (stopping()) return;
      if (outcome.kind === "ready") return opened(started, outcome.ready);
      if (outcome.code === EXIT.portBusy) {
        port = await freePort(port + 1);
        continue;
      }
      if (outcome.code === EXIT.noKeystore) return show({ screen: "passphrase" });
      if (outcome.code === EXIT.keyMismatch && passphrase !== undefined) return show({ screen: "passphrase", error: "mismatch" });
      return show(startFailure(outcome.code, outcome.stderr));
    }
  } finally {
    starting = false;
  }
}

function opened(started: Server, info: Ready) {
  ready = info;
  started.onPickFolder(pickFolder);
  started.onPickWorkbook(pickWorkbook);
  started.onOpenTrace((viewer, trace) => void openTrace(viewer, trace));
  started.onBrowser(steerBrowser);
  started.onNotifications((message) => onNotices(message, info.origin));
  // The token goes into the window's session directly: never into an address, a log or an argument (criteria 3, 4).
  void session.defaultSession.cookies
    .set({ url: info.origin, name: "test_bench_session", value: info.token, path: "/", httpOnly: true, sameSite: "strict" })
    .then(() => showDashboard(info));
  started.onExit((code, stderr) => {
    // "stopping": the quit is stopping this server, so its end is no failure (and must not replace that screen).
    if (quitting || replacing || state.screen === "stopping") return;
    ready = undefined;
    // No count beside the error screen (the Dock badge outlives the window).
    unread = 0;
    showBadge();
    // The error screen first: destroying the last window emits window-all-closed at once, which would quit the app.
    show({ ...startFailure(code, stderr), kind: "stopped", message: "Test Bench stopped unexpectedly." });
    dashboard?.destroy();
    dashboard = undefined;
  });
}

// OS notifications and the unread badge (TB-047, ADR 0024): the server announces, notices.ts decides, this part shows.

let unread = 0;
/** The switch as the server last sent it; off until it says, so an older server raises no OS notice. */
let desktopOn = false;
/** The highest created id handled: a repeat is never shown again (criterion 7). */
let lastId = 0;
const burst = new Burst(Date.now);
let burstTimer: NodeJS.Timeout | undefined;
/**
 * Shown notices, kept until clicked or failed: a collected instance loses its click. Not dropped on close: a Windows toast
 * that times out moves to the notification centre and can still be clicked. The oldest go beyond MAX_NOTICES.
 */
const notices = new Set<Notification>();
const MAX_NOTICES = 20;
// A world of its own for the click's hash change (as PAINT_WORLD): page script cannot answer for it.
const NOTICE_WORLD = 1047;
/** What the icon shows now; a message that changes nothing redraws nothing. */
let shownBadge: string | undefined;
const halting = () => stopping() || replacing || installing;
// Any Test Bench window counts: the dashboard, Updates, a trace.
const focused = () => BrowserWindow.getFocusedWindow() !== null;
const quiet = () => !desktopOn || focused() || halting();

/** One `notifications` message: only the fields notices.ts lets through are used. */
function onNotices(message: unknown, origin: string) {
  const parsed = parseNotifications(message);
  if (!parsed) return;
  ({ unread, desktop: desktopOn } = parsed);
  showBadge();
  const created = parsed.created;
  if (!created) return;
  const show = shouldShow({ desktop: desktopOn, focused: focused(), stopping: halting(), lastId }, created);
  lastId = Math.max(lastId, created.id);
  const link = created.link;
  if (!show || link === null) return;
  burstTimer ??= setInterval(summarise, 1000);
  if (burst.add().show === "single") notify(OS_TEXT[created.kind]!, () => openNotice({ origin, link, id: created.id }));
}

function summarise() {
  const summary = burst.tick();
  if (summary && !quiet()) notify(summary, () => openNotice());
  if (burst.idle) {
    clearInterval(burstTimer);
    burstTimer = undefined;
  }
}

/** Fixed text only; no urgency, so the OS's Do Not Disturb and Focus hold it back (criterion 13). */
function notify(text: { title: string; body: string }, click: () => void) {
  // Linux without a notification service: the in-app entry is all there is (criterion 33).
  if (!Notification.isSupported()) return;
  try {
    const notice = new Notification({ title: text.title, body: text.body, icon });
    const forget = () => notices.delete(notice);
    notice.on("click", () => (forget(), click()));
    notice.on("failed", forget);
    notices.add(notice);
    if (notices.size > MAX_NOTICES) notices.delete(notices.values().next().value!);
    notice.show();
  } catch {
    // The OS refused it: the in-app entry still holds the event.
  }
}

/**
 * A click: when the launcher is open it only comes forward (criterion 18). Otherwise the dashboard does and, for an
 * event, shows its page and marks it read (14-19); a summary only brings the dashboard forward.
 */
function openNotice(target?: { origin: string; link: string; id: number }) {
  if (launcher && !launcher.isDestroyed()) return bringForward(launcher);
  const window = dashboard;
  if (!window || window.isDestroyed() || halting()) return;
  bringForward(window);
  // A notice from a server that has since been replaced (its origin is gone), or a page that is not the dashboard's own.
  const contents = window.webContents;
  if (!target || target.origin !== ready?.origin || !sameOrigin(contents.getURL(), target.origin)) return;
  // Only the fragment changes, so the page's router and its leave guard decide. This listener comes after the router's: it
  // reads the answer, and on Stay the router has put the old hash back. The same hash fires no event and is already shown.
  // In a world of its own, so page script cannot fake the answer; an error page keeps the failed URL but its origin is "null".
  const hash = JSON.stringify("#/" + target.link);
  const go = `new Promise((done) => { if (location.origin !== ${JSON.stringify(target.origin)}) return done(false); if (location.hash === ${hash}) return done(true); addEventListener("hashchange", () => done(location.hash === ${hash}), { once: true }); location.hash = ${hash}; })`;
  void contents.executeJavaScriptInIsolatedWorld(NOTICE_WORLD, [{ code: go }]).then((arrived) => arrived === true && server?.markRead(target.id), () => undefined);
}

/** The unread count on the app icon, none while the switch is off (24-28); follows every message, also while focused. */
function showBadge() {
  const count = desktopOn ? unread : 0;
  // The Dock shows the number; the Windows overlay only its text, the same for every count above 99.
  const shown = WINDOWS ? badgeText(count) : String(count);
  if (shown === shownBadge) return;
  try {
    if (!WINDOWS) app.setBadgeCount(count);
    else if (dashboard && !dashboard.isDestroyed()) {
      dashboard.setOverlayIcon(shown ? nativeImage.createFromBitmap(overlayBitmap(shown), { width: 16, height: 16 }) : null, shown ? `${count} unread` : "");
    } else return;
    shownBadge = shown;
  } catch {
    // A launcher without badge support: nothing to show.
  }
}

/** Quit (menu, Cmd+Q, window close, Alt+F4): confirm when work is active, then end the server, then leave. */
function beforeQuit(event: Electron.Event) {
  if (quitting) return;
  event.preventDefault();
  // holdQuit: staging ends within the tools' time limit, and from the helper's start the install quits by itself.
  if (asking || leaving || holdQuit) return;
  asking = true;
  void (async () => {
    try {
      if (!(await confirmStop("quit"))) return;
      // After the stop is confirmed (a refusal must keep the dashboard) and before anything is torn down: Stay cancels the whole quit.
      if (!(await leaveDashboard())) return;
      // A staged update that this quit overtook (at its question) goes; the install then stops by itself.
      await dropStage();
      // A running download ends with the app and its partial file is deleted; nothing asks for it (AC32).
      if (view.screen === "downloading") {
        downloading?.controller.abort();
        await downloading?.done;
      }
      // The launcher shows "stopping" (created first, so the app is never without a window); the other pages go: their
      // open connections would keep the server from closing. `asking` holds the quit meanwhile.
      show({ screen: "stopping" });
      await endBrowser(false);
      for (const window of [dashboard, updatesWindow, ...traceWindows]) if (window && !window.isDestroyed()) window.destroy();
      dashboard = undefined;
      await server?.stop();
      quitting = true;
    } finally {
      asking = false;
    }
    if (quitting) app.quit();
  })();
}

/**
 * destroy() skips beforeunload, so the dashboard is closed instead and its page may object (unsaved manual-cycle marks).
 * The page's objection becomes a Leave / Stay question; false means Stay and the window is still open. The page gets no preload.
 */
async function leaveDashboard(): Promise<boolean> {
  const window = dashboard;
  if (!window || window.isDestroyed()) return true;
  leaving = true;
  try {
    return await new Promise<boolean>((resolve) => {
      window.once("closed", () => resolve(true));
      window.webContents.once("will-prevent-unload", (event) => {
        const answer = dialog.showMessageBoxSync(window, {
          type: "warning",
          title: "Test Bench",
          message: "You have unsaved results in a manual cycle. Leave anyway?",
          buttons: ["Leave", "Stay"],
          defaultId: 1,
          cancelId: 1,
        });
        if (answer === 0) event.preventDefault();
        else resolve(false);
      });
      window.close();
    });
  } finally {
    // Later than the last-window quit that the close raises.
    setImmediate(() => (leaving = false));
  }
}

/** Asks before a quit, an install or a self-update stops the server: when work is active or the status cannot be read. */
async function confirmStop(action: "quit" | "install" | "update"): Promise<boolean> {
  const ask = stopConfirmation(server ? await server.status() : IDLE, action);
  if (!ask) return true;
  const parent = (action === "quit" ? [dashboard, launcher, updatesWindow] : [updatesWindow, dashboard]).find((window) => window && !window.isDestroyed());
  const { response } = parent ? await dialog.showMessageBox(parent, ask) : await dialog.showMessageBox(ask);
  return response === 0;
}

// Update check (TB-033, ADR 0020, ADR 0080): one Updates window with its own preload; requests and files in updater.ts.

const HOUR_MS = 60 * 60 * 1000;
const OS: UpdatesState["os"] = process.platform === "darwin" ? "macos" : WINDOWS ? "windows" : "linux";
const CHECK_LABEL = "Check for Updates…";

let source: string | undefined;
let installed: Version = { major: 0, minor: 0, patch: 0 };
/** What the Updates page names as installed: the build's label when valid, else the app's version. */
let installedText = "";
let suffix: string | null = null;
let settingsFile = "";
let updatesDir = "";
let settings: Settings = { autoCheck: true, includePrerelease: false };
let view: View = { screen: "idle" };
/** The release on offer; its page address and installer name stay in this process. */
let offer: Extract<CheckResult, { kind: "found" }> | undefined;
let releasePage: string | undefined;
let downloading: { controller: AbortController; done: Promise<void> } | undefined;
let verified: { file: string; hash: string } | undefined;
let installing = false;
/** The version the menu names after an automatic find during work, or after Later (AC10, 19). */
let held: string | undefined;
/** Versions whose window opened, or was dismissed, in this start: never opened again automatically (AC9, 19). */
const announced = new Set<string>();
let checks = 0;
let scheduled = false;
let menuLabel = CHECK_LABEL;
let updatesWindow: BrowserWindow | undefined;

// Self-install (ADR 0081): the shell stages the new app and a helper outside the bundle swaps it in after the quit.
/** A packaged app on macOS; an unpackaged shell only with both dev arguments (tests), so it never touches Electron's own app. */
const SELF_INSTALL = app.isPackaged ? process.platform === "darwin" : dev.updateTarget !== undefined;
/** The bundle the self-install replaces; undefined when the app does not run from an `.app`. */
const selfBundle = !SELF_INSTALL ? undefined : app.isPackaged ? bundleOf(process.execPath) : dev.updateTarget;
/** The PATH of the update tools and of the helper: the system folders, or the test's stub folder. */
const PATH = app.isPackaged ? "/usr/bin:/bin:/usr/sbin:/sbin" : (dev.updateTools ?? "");
/** The banner in the dashboard window (self-install mode) and whether it shows (contract D6); its height is the page's. */
let banner: WebContentsView | undefined;
let bannerOpen = false;
let bannerHeight = 96;
/** The stage folder from the end of staging until the helper owns it; a quit meanwhile removes it. */
let stageDir: string | undefined;
/** Staging runs, or the windows are gone and the helper is being started: a quit request is ignored. */
let holdQuit = false;

const writable = (path: string) => {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
};
/** This user can replace the bundle in its folder (criterion 56); read again at each use, the folder may change. */
const canReplace = () => replaceable(selfBundle, writable);

/** A staging tool by fixed path: no shell, the fixed PATH only, at most 5 minutes (contract D5). */
const runTool: RunTool = (tool, args) =>
  new Promise((done, fail) => {
    const file = app.isPackaged ? join("/usr/bin", tool) : join(PATH, tool);
    const child = execFile(file, args, { env: { PATH }, timeout: 300_000, killSignal: "SIGKILL" }, (error) => (error ? fail(error) : done()));
    // Nothing answers a prompt (a licence in an image): the tool ends instead of waiting.
    child.stdin?.end();
  });

/**
 * Only a packaged app's build file names the release host and the build's label; an unpackaged shell takes its dev
 * argument and has no label (AC52, ADR 0080).
 */
function releaseSource(): { source?: string; label?: unknown } {
  if (!app.isPackaged) return { source: validateReleaseSource(dev.releaseSource, false) };
  try {
    const build = JSON.parse(readFileSync(join(root, "dist", "main", "release.json"), "utf8")) as { source?: unknown; label?: unknown };
    return { source: validateReleaseSource(build.source, true), label: build.label };
  } catch {
    return {};
  }
}

function setupUpdates() {
  const build = releaseSource();
  source = build.source;
  installed = installedVersion(app.getVersion(), build.label);
  installedText = installed.rc === undefined ? app.getVersion() : `${installed.major}.${installed.minor}.${installed.patch}-rc.${installed.rc}`;
  suffix = installerSuffix(process.platform, process.arch, app.runningUnderARM64Translation);
  const userData = app.getPath("userData");
  settingsFile = join(userData, "settings.json");
  updatesDir = join(userData, "updates");
  // The helper's reason when the last update failed after the app closed, read before the folder is emptied (ADR 0081).
  const failedInstall = SELF_INSTALL ? readResult(updatesDir) : undefined;
  try {
    // Gone even when the folder cannot be emptied, so the failure shows once.
    rmSync(join(updatesDir, RESULT_FILE), { force: true });
    clearFolder(updatesDir);
  } catch {
    // A file held open by another program: the next start empties the folder; a download then fails with its cause.
  }
  if (selfBundle) sweepStages(selfBundle);
  settings = loadSettings(settingsFile);
  // A token kept by an older version is never read; this save removes it from the file now (ADR 0080).
  if (holdsToken(settingsFile)) save();
  view = failedInstall ? { screen: "failed", step: "install", reason: failedInstall } : source ? { screen: "idle" } : { screen: "not-configured" };
  bannerOpen = failedInstall !== undefined;

  const on = (name: string, handle: (value: unknown) => unknown) =>
    ipcMain.on(name, (event, value: unknown) => void (fromUpdates(event.sender) && handle(value)));
  const cancel = () => view.screen === "downloading" && downloading?.controller.abort();
  on("updates:ready", sendState);
  on("updates:check", () => void manualCheck());
  // No value passes: only the banner's Update installs with no further click (criterion 54).
  on("updates:download", () => startDownload());
  on("updates:cancel", cancel);
  on("updates:later", () => updatesWindow?.close());
  on("updates:skip", skip);
  on("updates:install", () => void install());
  on("updates:options", (value) => {
    if (typeof value !== "object" || value === null) return;
    const { autoCheck, includePrerelease } = value as Record<string, unknown>;
    if (typeof autoCheck === "boolean") settings.autoCheck = autoCheck;
    if (typeof includePrerelease === "boolean") settings.includePrerelease = includePrerelease;
    save();
    sendState();
  });
  on("updates:release-page", () => {
    const target = releasePage && externalUrl(releasePage);
    if (target) void shell.openExternal(target);
  });
  on("updates:copy-command", copyCommand);

  const onBanner = (name: string, handle: (value: unknown) => unknown) =>
    ipcMain.on(name, (event, value: unknown) => void (fromBanner(event.sender) && handle(value)));
  onBanner("banner:ready", sendBanner);
  onBanner("banner:update", () => void bannerUpdate());
  onBanner("banner:cancel", cancel);
  onBanner("banner:later", later);
  onBanner("banner:skip", skip);
  onBanner("banner:copy-command", copyCommand);
  onBanner("banner:fit", (value) => {
    if (typeof value !== "number" || !Number.isFinite(value)) return;
    bannerHeight = Math.min(240, Math.max(56, Math.round(value)));
    placeBanner();
  });
}

const fromUpdates = (sender: Electron.WebContents) => updatesWindow !== undefined && !updatesWindow.isDestroyed() && sender === updatesWindow.webContents;
const fromBanner = (sender: Electron.WebContents) => banner !== undefined && !banner.webContents.isDestroyed() && sender === banner.webContents;

/** Copy: the install command when this app cannot replace itself (criterion 56), else the Linux command as before. */
function copyCommand() {
  if (SELF_INSTALL && !canReplace()) {
    if (source) clipboard.writeText(installCommand(source));
  } else if (view.screen === "installer-opened") clipboard.writeText(view.command);
}

function save() {
  try {
    saveSettings(settingsFile, settings);
  } catch {
    // An unwritable profile: the choice holds until quit.
  }
}

const host = () => ({ source: source! });

function sendState() {
  if (!updatesWindow || updatesWindow.isDestroyed()) return;
  const state: UpdatesState = {
    installed: installedText,
    configured: source !== undefined,
    os: OS,
    options: { autoCheck: settings.autoCheck, includePrerelease: settings.includePrerelease },
    view,
    selfInstall: SELF_INSTALL,
    replaceable: canReplace(),
    installCommand: source ? installCommand(source) : "",
  };
  updatesWindow.webContents.send("updates:state", state);
}

function sendBanner() {
  if (!banner || banner.webContents.isDestroyed()) return;
  const state: BannerState = { installed: installedText, replaceable: canReplace(), installCommand: source ? installCommand(source) : "", view };
  banner.webContents.send("banner:state", state);
}

function setView(next: View) {
  // The banner opens for a failure to name and closes when there is nothing to offer (contract D6).
  if (next.screen === "idle" || next.screen === "up-to-date" || next.screen === "no-installer") bannerOpen = false;
  else if (next.screen === "failed" && next.step !== "check") bannerOpen = true;
  view = next;
  refresh();
}

/** Sends the view to the Updates window and the banner, places the banner, and renames the menu item when it changed. */
function refresh() {
  sendState();
  sendBanner();
  placeBanner();
  const label = updatesLabel();
  if (label !== menuLabel) Menu.setApplicationMenu(Menu.buildFromTemplate(menu()));
}

/**
 * The update banner (contract D7): a view of its own in the dashboard window, with its own bridge, at the bottom right
 * and above the manual browser. The dashboard page still has no bridge. It goes with the window.
 */
function addBanner(window: BrowserWindow) {
  const view = new WebContentsView({ webPreferences: { ...webPreferences, preload: join(root, "banner-preload.cjs"), devTools: !app.isPackaged, spellcheck: false } });
  banner = view;
  view.setBackgroundColor("#00000000");
  lock(view, () => false);
  view.webContents.on("before-input-event", (event, input) => focusNext(event, input, view.webContents));
  view.setVisible(false);
  window.contentView.addChildView(view);
  window.on("resize", placeBanner);
  window.on("closed", () => {
    if (banner === view) banner = undefined;
    if (!view.webContents.isDestroyed()) view.webContents.close();
  });
  void view.webContents.loadFile(join(root, "static", "banner.html"));
  // A failure read at start shows as soon as the dashboard does.
  placeBanner();
}

/** Shown only while open; never focused when it appears (F6 reaches it). */
function placeBanner() {
  const window = dashboard;
  const view = banner;
  if (!view || view.webContents.isDestroyed() || !window || window.isDestroyed()) return;
  if (!bannerOpen) {
    // Later or Skip was pressed in it: the focus goes back to the dashboard, not to a hidden view.
    if (view.getVisible() && view.webContents.isFocused()) window.webContents.focus();
    return view.setVisible(false);
  }
  const [contentWidth = 0, contentHeight = 0] = window.getContentSize();
  const width = Math.max(0, Math.min(420, contentWidth - 32));
  const height = Math.max(0, Math.min(bannerHeight, contentHeight - 32));
  view.setBounds({ x: contentWidth - 16 - width, y: contentHeight - 16 - height, width, height });
  view.setVisible(true);
}

/** Later: the banner hides for this start and the menu names the version (criterion 52). */
function later() {
  const version = "version" in view ? view.version : undefined;
  if (version) {
    held = version;
    announced.add(version);
  }
  bannerOpen = false;
  refresh();
}

/** The banner's Update (contract D5): download (then install with no further click), install, or check first. */
async function bannerUpdate() {
  if (view.screen === "ready") return void install();
  if (view.screen === "available") return startDownload(true);
  if (view.screen !== "failed") return;
  if (offer && view.step !== "check") return startDownload(true);
  // A failure read at start (no offer in this start) or a failed check: check now, then download what it finds.
  await manualCheck();
  // The check changed the view (TypeScript keeps the narrowing across the await).
  if ((view as View).screen === "available") startDownload(true);
}

function updatesLabel() {
  if (view.screen === "downloading") {
    const done = percent(view.received, view.total);
    return done === null ? "Downloading…" : `Downloading ${done}%`;
  }
  return held ? `Update available: ${held}` : CHECK_LABEL;
}

/** The menu item: opens the window; with the plain label it also checks now (AC6). */
function openUpdates() {
  const plain = updatesLabel() === CHECK_LABEL;
  showUpdates();
  if (plain) void manualCheck();
}

function showUpdates() {
  if (updatesWindow && !updatesWindow.isDestroyed()) return bringForward(updatesWindow);
  const window = new BrowserWindow({
    width: 560,
    height: 540,
    minWidth: 480,
    useContentSize: true,
    show: false,
    title: "Test Bench updates",
    icon,
    webPreferences: { ...webPreferences, preload: join(root, "updates-preload.cjs") },
  });
  updatesWindow = window;
  // Not closeQuits: closing this window leaves the app and a download running (AC31).
  lock(window, () => false);
  window.setMenuBarVisibility(false);
  window.on("closed", () => {
    if (updatesWindow === window) updatesWindow = undefined;
    // Later or close: the menu names the version and the window does not open again in this start (AC19).
    if (view.screen === "available") {
      held = view.version;
      announced.add(view.version);
      setView(view);
    }
  });
  void window.loadFile(join(root, "static", "updates.html"));
  window.once("ready-to-show", () => window.show());
}

/** The first automatic check once the dashboard shows, then a test every hour while the app is open (AC1-5). */
function scheduleUpdates() {
  if (scheduled) return;
  scheduled = true;
  void automaticCheck();
  setInterval(() => void automaticCheck(), HOUR_MS);
}

/** The download, check and install steps own the window; no check interrupts them. */
const busy = () => installing || downloading !== undefined || view.screen === "ready" || view.screen === "installer-opened" || view.screen === "installing";

/** Records the attempt (success or failure counts, AC3, 23) and asks the release host. */
async function runCheck(): Promise<CheckResult> {
  settings.lastAttempt = Date.now();
  save();
  checks++;
  try {
    return await check(host(), installed, { includePrerelease: settings.includePrerelease, suffix });
  } finally {
    checks--;
  }
}

/** A check's failure as a reason the window names; anything else is `unexpected`. */
const checkReason = (error: unknown): CheckReason =>
  error instanceof UpdateError && ["offline", "timeout", "rate-limited"].includes(error.reason) ? (error.reason as CheckReason) : "unexpected";

/**
 * Records a check's outcome (ADR 0080). After 7 days of failing automatic checks, one message box says so: not an OS
 * notice, which focus and the desktop switch would mute. The flag is set when the box shows, so one skipped while
 * halting is tried again on the next failure.
 */
function recordOutcome(outcome: "ok" | CheckReason, automatic: boolean) {
  const { failingSince: _since, failureNotified: _notified, ...rest } = settings;
  const { notify, ...failure } = nextFailureState(settings, outcome, automatic, Date.now());
  settings = { ...rest, ...failure };
  const show = notify && !halting();
  if (show) settings.failureNotified = true;
  save();
  if (show) void dialog.showMessageBox({ ...CHECKS_FAILING_BOX, buttons: [...CHECKS_FAILING_BOX.buttons] }).then(({ response }) => response === 0 && !halting() && openUpdates(), () => undefined);
}

function availableView(found: Extract<CheckResult, { kind: "found" }>): Extract<View, { screen: "available" }> {
  return {
    screen: "available", version: found.label, prerelease: found.prerelease, notes: found.notes, notesCut: found.notesCut,
    releasePage: found.releasePage !== undefined, installable: found.name !== undefined,
  };
}

/** Shows nothing unless a newer version that is not skipped was found (AC8, 16, 20, 23). */
async function automaticCheck() {
  if (!source || !settings.autoCheck || checks > 0 || busy() || !due(settings.lastAttempt, Date.now())) return;
  let found: CheckResult;
  try {
    found = await runCheck();
  } catch (error) {
    // An automatic check fails quietly (AC23); only a long run of failures is named.
    return recordOutcome(checkReason(error), true);
  }
  recordOutcome("ok", true);
  try {
    if (found.kind !== "found" || found.label === settings.skipped || announced.has(found.label) || busy()) return;
    offer = found;
    releasePage = found.releasePage;
    if (SELF_INSTALL) {
      // The banner, also while work is active; the Updates window does not open (criterion 51).
      updateNotice();
      bannerOpen = true;
      return setView(availableView(found));
    }
    const status = server ? await server.status() : IDLE;
    if (busy() || offer !== found) return;
    if (!status || status.runs.length > 0 || status.jobs.length > 0) {
      // Work is active or unknown: the menu names the version, no window (AC10).
      held = found.label;
      setView(availableView(found));
      updateNotice();
      return;
    }
    // Before showUpdates takes the focus.
    updateNotice();
    announced.add(found.label);
    setView(availableView(found));
    showUpdates();
  } catch {
    // The work status could not be read: nothing shows.
  }
}

/** The update-available notice (TB-047 Q5): outside the burst, no badge; a click opens the Updates window (16). */
function updateNotice() {
  if (!quiet()) notify(UPDATE_TEXT, () => (launcher && !launcher.isDestroyed() ? bringForward(launcher) : !halting() && showUpdates()));
}

/** Runs now whatever the 24 hours (AC6); shows every result, a skipped version included (AC22, 24). */
async function manualCheck() {
  if (busy() || view.screen === "checking") return;
  if (!source) return setView({ screen: "not-configured" });
  setView({ screen: "checking" });
  try {
    const found = await runCheck();
    recordOutcome("ok", false);
    if (busy()) return;
    releasePage = found.kind === "up-to-date" ? undefined : found.releasePage;
    if (found.kind === "found") {
      offer = found;
      // The banner opens unless the version was skipped, or put off in this start (contract D6).
      if (settings.skipped !== found.label && !announced.has(found.label)) bannerOpen = true;
      if (settings.skipped === found.label) {
        delete settings.skipped;
        save();
      }
      return setView(availableView(found));
    }
    offer = undefined;
    held = undefined;
    setView(found.kind === "up-to-date" ? { screen: "up-to-date" } : { screen: "no-installer", version: found.label, releasePage: releasePage !== undefined });
  } catch (error) {
    // A manual failure leaves the failure state as it is (ADR 0080).
    if (busy()) return;
    setView({ screen: "failed", step: "check", reason: checkReason(error) });
  }
}

function skip() {
  if (view.screen !== "available") return;
  settings.skipped = view.version;
  save();
  announced.add(view.version);
  held = undefined;
  // Not `available` any more, so closing the window does not name the version in the menu.
  setView({ screen: "idle" });
  updatesWindow?.close();
}

/**
 * One download at a time (AC30), then the check of the file against a fresh SHA256SUMS (AC34-36). `auto`: started by
 * the banner's Update, so a checked file goes on to install with no further click (criterion 54).
 */
function startDownload(auto = false) {
  const current = offer;
  if (!current?.name || downloading || installing) return;
  if (view.screen !== "available" && !(view.screen === "failed" && view.step !== "check")) return;
  // An app that cannot replace itself downloads nothing; the banner and the window show the command (criterion 56).
  if (SELF_INSTALL && !canReplace()) return;
  const { label: version, name } = current;
  const controller = new AbortController();
  held = undefined;
  verified = undefined;
  setView({ screen: "downloading", version, received: 0, total: null, bytesPerSecond: 0, secondsLeft: null });
  const done = (async () => {
    try {
      const file = await download(host(), {
        label: version, name, folder: updatesDir, signal: controller.signal,
        onProgress: (progress) => setView({ screen: "downloading", version, ...progress }),
      });
      setView({ screen: "verifying", version });
      const sums = await fetchSums(host(), version).catch(() => undefined);
      const result = await verify(file, name, sums);
      if (result.ok) verified = { file, hash: result.hash };
      setView(result.ok ? { screen: "ready", version } : { screen: "failed", step: "verify", version, reason: result.reason });
      if (result.ok && auto) void install();
    } catch (error) {
      const reason = error instanceof UpdateError ? error.reason : "interrupted";
      if (reason === "cancelled") setView({ ...availableView(current), notice: "cancelled" });
      else setView({ screen: "failed", step: "download", version, reason: reason as Extract<View, { screen: "failed" }>["reason"] });
    } finally {
      downloading = undefined;
    }
  })();
  downloading = { controller, done };
}

/**
 * Contract G: the file is hashed again; in self-install mode the app then replaces itself (selfInstall). Otherwise
 * active or unknown work is confirmed, the pages and the server end as on quit, the file is marked as downloaded from
 * the internet on Windows (TB-034), and only then the OS opens the installer. Windows and an unpackaged Mac quit;
 * Linux stays to show the apt command. Nothing else is run, no mark is removed and no elevation is asked (AC43).
 */
async function install() {
  // A quit in progress is never overtaken by an install.
  if (view.screen !== "ready" || !verified || installing || asking || leaving) return;
  const version = view.version;
  const { file, hash } = verified;
  installing = true;
  try {
    if ((await sha256(file)) !== hash) {
      rmSync(file, { force: true });
      verified = undefined;
      return setView({ screen: "failed", step: "verify", version, reason: "mismatch" });
    }
    // The image is not read again after staging, so this one hash covers it.
    if (SELF_INSTALL) return await selfInstall(version, file);
    if (!(await confirmStop("install"))) return;
    if (!(await leaveDashboard())) return;
    replacing = true;
    for (const window of [dashboard, launcher]) if (window && !window.isDestroyed()) window.destroy();
    dashboard = launcher = undefined;
    await server?.stop();
    // Hashed again: the confirmation can stay open for any length of time. The pages and server are gone now,
    // so a failure from here on ends the app instead of leaving it without a dashboard.
    // Marked before the hash, which reads the content only, so the check still covers what the OS opens.
    // The download's origin (https://github.com), not the API's (ADR 0080).
    const marked = await markDownloaded(file, downloadUrl(source!, version, basename(file))).then(() => true, () => false);
    const changed = marked && (await sha256(file)) !== hash;
    if (changed) rmSync(file, { force: true });
    // Through the module object, so that a test can replace it.
    const failed = !marked || changed || Boolean(await shell.openPath(file));
    // On Linux the apt command is the install, whether or not the desktop could open the package.
    if (marked && !changed && OS === "linux") return setView({ screen: "installer-opened", version, command: aptCommand(file) });
    if (failed) {
      const message = !marked
        ? "The update file could not be marked as downloaded from the internet, so it was not opened."
        : changed ? "The update file changed after it was checked and was deleted." : "The installer could not be opened.";
      const options = { type: "error" as const, title: "Install the update", message, detail: "Test Bench will close. Open it again to go on.", buttons: ["OK"] };
      if (updatesWindow && !updatesWindow.isDestroyed()) await dialog.showMessageBox(updatesWindow, options);
      else await dialog.showMessageBox(options);
    }
    quitting = true;
    app.quit();
  } finally {
    installing = false;
  }
}

/**
 * The macOS install (contract D5, ADR 0081). While the app still runs: stage and check the new app beside the bundle;
 * a failure shows on the banner and nothing closes. Then ask about active work, close the pages and the server as a
 * quit does, start the helper outside the bundle and quit; the helper swaps the bundles once this process has ended.
 */
async function selfInstall(version: string, dmg: string) {
  const bundle = selfBundle;
  if (!bundle) return;
  setView({ screen: "installing", version });
  let staged: string;
  holdQuit = true;
  try {
    staged = await stage({ dmg, bundle, updatesDir, version: version.replace(/-.*$/, ""), run: runTool });
  } catch (error) {
    return setView({ screen: "failed", step: "install", version, reason: error instanceof InstallError ? error.reason : "copy" });
  } finally {
    holdQuit = false;
  }
  stageDir = staged;
  // Asked only now, so a run started during staging is asked about too (criterion 55). A quit that started meanwhile
  // wins: the stage goes and this install stops, so a quit never turns into an update. Its own question may still keep
  // the app open, so the view goes back to ready.
  // A quit removes the stage once it is confirmed; `asking` is set while its own question is open.
  const quitStarted = () => asking || stageDir !== staged;
  const confirmed = await confirmStop("update");
  // `leaving` here is a quit's; after this install's own leaveDashboard it stays set for one tick, so it is not read again.
  const left = confirmed && !quitStarted() && !leaving && (await leaveDashboard());
  if (!left || quitStarted()) {
    // A no-op when the quit already removed the stage.
    await dropStage();
    return setView({ screen: "ready", version });
  }
  stageDir = undefined;
  holdQuit = true;
  replacing = true;
  const result = join(updatesDir, RESULT_FILE);
  try {
    await endBrowser(false);
    for (const window of [dashboard, launcher, updatesWindow, ...traceWindows]) if (window && !window.isDestroyed()) window.destroy();
    dashboard = launcher = undefined;
    await server?.stop();
    // A fresh copy in the private updates folder, outside the bundle it replaces (criterion 61).
    const helper = join(updatesDir, HELPER_FILE);
    rmSync(helper, { force: true });
    writeFileSync(helper, readFileSync(join(root, "update-helper.sh")), { mode: 0o700, flag: "wx" });
    // Arguments the app computed, and no variable of this process: no credential and no NODE_OPTIONS reach it.
    const child = spawn("/bin/bash", [helper, String(process.pid), bundle, staged, result], {
      detached: true, stdio: "ignore", cwd: "/", env: { PATH, HOME: homedir() },
    });
    await new Promise<void>((done, fail) => {
      child.once("spawn", done);
      child.once("error", fail);
    });
    child.unref();
  } catch {
    await rm(staged, { recursive: true, force: true }).catch(() => undefined);
    try {
      writeFileSync(result, "helper\n");
    } catch {
      // The box below names it now.
    }
    const box = { type: "error" as const, title: "Update Test Bench", message: "Update failed: the update could not start.", detail: "Test Bench will close. Open it again to go on.", buttons: ["OK"] };
    await dialog.showMessageBox(box).catch(() => undefined);
  }
  quitting = true;
  app.quit();
}

/** Removes the stage of an install that did not go on (Keep running, Stay, or a quit at the question). */
async function dropStage() {
  const dir = stageDir;
  stageDir = undefined;
  if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}
