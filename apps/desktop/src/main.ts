// Main process of the desktop app (ADR 0016): starts the server, shows the launcher page and then the dashboard,
// and stops the server on quit. It imports no @test-bench package; the server runs in its own process.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, safeStorage, session, shell, type MenuItemConstructorOptions } from "electron";
import {
  debugRequested, devArgs, EXIT, externalUrl, FIRST_PORT, LAST_PORT, type LauncherState, LOGIN_ENV_SCRIPT, MIN_PASSPHRASE,
  keepTlsChecks, parseLoginEnv, pickedFolder, sameOrigin, serverEnvironment, sshAuthSockArgs, startFailure, stopConfirmation,
} from "./logic.ts";
import { IDLE, Server, type Ready } from "./server.ts";
import { serveTrace } from "./trace.ts";
import {
  check, type CheckReason, type CheckResult, clearFolder, download, encryptToken, fetchSums, loadSettings, markDownloaded, saveSettings, type Settings, sha256,
  storedToken, UpdateError, verify,
} from "./updater.ts";
import { aptCommand, due, installerSuffix, percent, type UpdatesState, validateReleaseSource, validToken, type View } from "./updates.ts";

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
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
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

/** A window the page cannot steer: no new windows, no navigation away from `inside`; an http(s) target goes to the system browser unless `external` is false. */
function lock(window: BrowserWindow, inside: (url: string) => boolean, external = true) {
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
  window.once("ready-to-show", () => {
    window.show();
    // The launcher goes only now, so the app never has no window. destroy: its close would quit the app.
    launcher?.destroy();
    launcher = undefined;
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
  started.onOpenTrace((viewer, trace) => void openTrace(viewer, trace));
  // The token goes into the window's session directly: never into an address, a log or an argument (criteria 3, 4).
  void session.defaultSession.cookies
    .set({ url: info.origin, name: "test_bench_session", value: info.token, path: "/", httpOnly: true, sameSite: "strict" })
    .then(() => showDashboard(info));
  started.onExit((code, stderr) => {
    // "stopping": the quit is stopping this server, so its end is no failure (and must not replace that screen).
    if (quitting || replacing || state.screen === "stopping") return;
    ready = undefined;
    // The error screen first: destroying the last window emits window-all-closed at once, which would quit the app.
    show({ ...startFailure(code, stderr), kind: "stopped", message: "Test Bench stopped unexpectedly." });
    dashboard?.destroy();
    dashboard = undefined;
  });
}

/** Quit (menu, Cmd+Q, window close, Alt+F4): confirm when work is active, then end the server, then leave. */
function beforeQuit(event: Electron.Event) {
  if (quitting) return;
  event.preventDefault();
  if (asking || leaving) return;
  asking = true;
  void (async () => {
    try {
      if (!(await confirmStop("quit"))) return;
      // After the stop is confirmed (a refusal must keep the dashboard) and before anything is torn down: Stay cancels the whole quit.
      if (!(await leaveDashboard())) return;
      // A running download ends with the app and its partial file is deleted; nothing asks for it (AC32).
      if (view.screen === "downloading") {
        downloading?.controller.abort();
        await downloading?.done;
      }
      // The launcher shows "stopping" (created first, so the app is never without a window); the other pages go: their
      // open connections would keep the server from closing. `asking` holds the quit meanwhile.
      show({ screen: "stopping" });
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

/** Asks before a quit or an install stops the server: when work is active or the status cannot be read. */
async function confirmStop(action: "quit" | "install"): Promise<boolean> {
  const ask = stopConfirmation(server ? await server.status() : IDLE, action);
  if (!ask) return true;
  const parent = (action === "install" ? [updatesWindow, dashboard] : [dashboard, launcher, updatesWindow]).find((window) => window && !window.isDestroyed());
  const { response } = parent ? await dialog.showMessageBox(parent, ask) : await dialog.showMessageBox(ask);
  return response === 0;
}

// Update check (TB-033, ADR 0020): one Updates window with its own preload; requests and files in updater.ts.

const HOUR_MS = 60 * 60 * 1000;
const OS: UpdatesState["os"] = process.platform === "darwin" ? "macos" : WINDOWS ? "windows" : "linux";
const CHECK_LABEL = "Check for Updates…";

let source: string | undefined;
let suffix: string | null = null;
let settingsFile = "";
let updatesDir = "";
let settings: Settings = { autoCheck: true, includePrerelease: false };
let view: View = { screen: "idle" };
let tokenError = false;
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

/** Only a packaged app's build file names the release host; an unpackaged shell takes its dev argument (AC52). */
function releaseSource(): string | undefined {
  if (!app.isPackaged) return validateReleaseSource(dev.releaseSource, false);
  try {
    return validateReleaseSource((JSON.parse(readFileSync(join(root, "dist", "main", "release.json"), "utf8")) as { source?: unknown }).source, true);
  } catch {
    return undefined;
  }
}

function setupUpdates() {
  source = releaseSource();
  suffix = installerSuffix(process.platform, process.arch, app.runningUnderARM64Translation);
  const userData = app.getPath("userData");
  settingsFile = join(userData, "settings.json");
  updatesDir = join(userData, "updates");
  try {
    clearFolder(updatesDir);
  } catch {
    // A file held open by another program: the next start empties the folder; a download then fails with its cause.
  }
  settings = loadSettings(settingsFile);
  view = source ? { screen: "idle" } : { screen: "not-configured" };

  const on = (name: string, handle: (value: unknown) => unknown) =>
    ipcMain.on(name, (event, value: unknown) => void (fromUpdates(event.sender) && handle(value)));
  on("updates:ready", sendState);
  on("updates:check", () => void manualCheck());
  on("updates:download", startDownload);
  on("updates:cancel", () => view.screen === "downloading" && downloading?.controller.abort());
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
  on("updates:token", (value) => {
    if (tokenState() !== "unavailable") {
      tokenError = !validToken(value);
      if (validToken(value)) {
        settings.token = encryptToken(value, (plain) => safeStorage.encryptString(plain));
        save();
      }
    }
    sendState();
  });
  on("updates:token-remove", () => {
    delete settings.token;
    tokenError = false;
    save();
    sendState();
  });
  on("updates:release-page", () => {
    const target = releasePage && externalUrl(releasePage);
    if (target) void shell.openExternal(target);
  });
  on("updates:copy-command", () => view.screen === "installer-opened" && clipboard.writeText(view.command));
}

const fromUpdates = (sender: Electron.WebContents) => updatesWindow !== undefined && !updatesWindow.isDestroyed() && sender === updatesWindow.webContents;

function save() {
  try {
    saveSettings(settingsFile, settings);
  } catch {
    // An unwritable profile: the choice holds until quit.
  }
}

/** The OS keystore protects the token; Linux `basic_text` is no keystore (AC54). */
const keystore = () => safeStorage.isEncryptionAvailable() && (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text");
const tokenState = (): UpdatesState["token"] => (!keystore() ? "unavailable" : settings.token ? "stored" : "none");
const token = () => (keystore() ? storedToken(settings, (cipher) => safeStorage.decryptString(cipher)) : undefined);
const host = () => ({ source: source!, token: token() });

function sendState() {
  if (!updatesWindow || updatesWindow.isDestroyed()) return;
  const state: UpdatesState = {
    installed: app.getVersion(),
    configured: source !== undefined,
    os: OS,
    options: { autoCheck: settings.autoCheck, includePrerelease: settings.includePrerelease },
    token: tokenState(),
    ...(tokenError ? { tokenError: "invalid" as const } : {}),
    view,
  };
  updatesWindow.webContents.send("updates:state", state);
}

function setView(next: View) {
  view = next;
  sendState();
  const label = updatesLabel();
  if (label !== menuLabel) Menu.setApplicationMenu(Menu.buildFromTemplate(menu()));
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
  if (updatesWindow && !updatesWindow.isDestroyed()) {
    if (updatesWindow.isMinimized()) updatesWindow.restore();
    updatesWindow.show();
    updatesWindow.focus();
    return;
  }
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
const busy = () => installing || downloading !== undefined || view.screen === "ready" || view.screen === "installer-opened";

/** Records the attempt (success or failure counts, AC3, 23) and asks the release host. */
async function runCheck(): Promise<CheckResult> {
  settings.lastAttempt = Date.now();
  save();
  checks++;
  try {
    return await check(host(), app.getVersion(), { includePrerelease: settings.includePrerelease, suffix });
  } finally {
    checks--;
  }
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
  try {
    const found = await runCheck();
    if (found.kind !== "found" || found.label === settings.skipped || announced.has(found.label) || busy()) return;
    offer = found;
    releasePage = found.releasePage;
    const status = server ? await server.status() : IDLE;
    if (busy() || offer !== found) return;
    if (!status || status.runs.length > 0 || status.jobs.length > 0) {
      // Work is active or unknown: the menu names the version, no window (AC10).
      held = found.label;
      setView(availableView(found));
      return;
    }
    announced.add(found.label);
    setView(availableView(found));
    showUpdates();
  } catch {
    // An automatic check fails quietly (AC23).
  }
}

/** Runs now whatever the 24 hours (AC6); shows every result, a skipped version included (AC22, 24). */
async function manualCheck() {
  if (busy() || view.screen === "checking") return;
  if (!source) return setView({ screen: "not-configured" });
  setView({ screen: "checking" });
  try {
    const found = await runCheck();
    if (busy()) return;
    releasePage = found.kind === "up-to-date" ? undefined : found.releasePage;
    if (found.kind === "found") {
      offer = found;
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
    if (busy()) return;
    const reason: CheckReason = error instanceof UpdateError && ["offline", "timeout", "sign-in"].includes(error.reason) ? (error.reason as CheckReason) : "unexpected";
    setView({ screen: "failed", step: "check", reason });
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

/** One download at a time (AC30), then the check of the file against a fresh SHA256SUMS (AC34-36). */
function startDownload() {
  const current = offer;
  if (!current?.name || downloading || installing) return;
  if (view.screen !== "available" && !(view.screen === "failed" && view.step !== "check")) return;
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
 * Contract G: the file is hashed again, active or unknown work is confirmed, the pages and the server end as on
 * quit, the file is marked as downloaded from the internet (TB-034), and only then the OS opens the installer. macOS and
 * Windows quit; Linux stays to show the apt command. Nothing else is run, no mark is removed and no elevation is asked (AC43).
 */
async function install() {
  if (view.screen !== "ready" || !verified || installing) return;
  const version = view.version;
  const { file, hash } = verified;
  installing = true;
  try {
    if ((await sha256(file)) !== hash) {
      rmSync(file, { force: true });
      verified = undefined;
      return setView({ screen: "failed", step: "verify", version, reason: "mismatch" });
    }
    if (!(await confirmStop("install"))) return;
    if (!(await leaveDashboard())) return;
    replacing = true;
    for (const window of [dashboard, launcher]) if (window && !window.isDestroyed()) window.destroy();
    dashboard = launcher = undefined;
    await server?.stop();
    // Hashed again: the confirmation can stay open for any length of time. The pages and server are gone now,
    // so a failure from here on ends the app instead of leaving it without a dashboard.
    // Marked before the hash, which reads the content only, so the check still covers what the OS opens.
    const marked = await markDownloaded(file, source!).then(() => true, () => false);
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
