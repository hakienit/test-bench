// Main process of the desktop app (ADR 0016): starts the server, shows the launcher page and then the dashboard,
// and stops the server on quit. It imports no @test-bench package; the server runs in its own process.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, Menu, session, shell, type MenuItemConstructorOptions } from "electron";
import {
  activeWork, devArgs, EXIT, externalUrl, FIRST_PORT, LAST_PORT, type LauncherState, LOGIN_PATH_SCRIPT, MIN_PASSPHRASE,
  parseLoginPath, sameOrigin, serverEnvironment, startFailure,
} from "./logic.ts";
import { Server, type Ready } from "./server.ts";

const dev = devArgs(process.argv, app.isPackaged);
const root = app.getAppPath();
const WINDOWS = process.platform === "win32";

let launcher: BrowserWindow | undefined;
let dashboard: BrowserWindow | undefined;
let state: LauncherState = { screen: "starting" };
let server: Server | undefined;
let ready: Ready | undefined;
let starting = false;
let asking = false;
let quitting = false;

if (!app.requestSingleInstanceLock()) {
  // Another copy owns this profile: it brings its window forward (second-instance below).
  app.exit(0);
} else {
  app.on("second-instance", () => {
    const window = [dashboard, launcher].find((candidate) => candidate && !candidate.isDestroyed());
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
  // The dashboard asks only for clipboard writes (Copy buttons): no camera, location, notifications, device access.
  const allowed = (permission: string, url: string) => permission === "clipboard-sanitized-write" && ready !== undefined && sameOrigin(url, ready.origin);
  defaults.setPermissionRequestHandler((contents, permission, answer) => answer(allowed(permission, contents.getURL())));
  defaults.setPermissionCheckHandler((contents, permission) => allowed(permission, contents?.getURL() ?? ""));
  defaults.on("will-download", (_event, item) => item.setSavePath(downloadPath(item.getFilename())));
  app.on("web-contents-created", (_event, contents) => contents.on("will-attach-webview", (attach) => attach.preventDefault()));
  Menu.setApplicationMenu(Menu.buildFromTemplate(menu()));

  ipcMain.on("launcher:ready", (event) => fromLauncher(event.sender) && launcher?.webContents.send("state", state));
  ipcMain.on("launcher:quit", (event) => fromLauncher(event.sender) && app.quit());
  ipcMain.on("launcher:passphrase", (event, value: unknown) => {
    if (!fromLauncher(event.sender) || state.screen !== "passphrase" || typeof value !== "string") return;
    if (value.length < MIN_PASSPHRASE) show({ screen: "passphrase", error: "too-short" });
    else void begin(value);
  });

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
    if (quitting) return;
    event.preventDefault();
    app.quit();
  });
}

/** A window the page cannot steer: no new windows, no navigation away from `inside`; an http(s) target goes to the system browser. */
function lock(window: BrowserWindow, inside: (url: string) => boolean) {
  const contents = window.webContents;
  const outside = (url: string) => {
    const target = externalUrl(url);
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
  const window = new BrowserWindow({ width: 1360, height: 900, minWidth: 900, minHeight: 600, show: false, title: "Test Bench", webPreferences });
  dashboard = window;
  closeQuits(window);
  lock(window, (url) => sameOrigin(url, info.origin));
  window.once("ready-to-show", () => {
    window.show();
    // The launcher goes only now, so the app never has no window. destroy: its close would quit the app.
    launcher?.destroy();
    launcher = undefined;
  });
  void window.loadURL(info.origin + "/");
}

function menu(): MenuItemConstructorOptions[] {
  const about: MenuItemConstructorOptions = { label: "About Test Bench", click: () => void showAbout() };
  const mac = process.platform === "darwin";
  return [
    mac ? { label: app.name, submenu: [about, { type: "separator" }, { role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, { type: "separator" }, { role: "quit" }] } : { label: "File", submenu: [{ role: "quit" }] },
    { role: "editMenu" },
    { label: "View", submenu: [{ role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" }, { role: "togglefullscreen" }] },
    { role: "windowMenu" },
    ...(mac ? [] : [{ label: "Help", submenu: [about] }]),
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

// A launch from the Dock or Start menu gets a smaller PATH than a terminal; the user's login shell knows the real one.
function loginPath(): Promise<string | undefined> {
  if (WINDOWS || !app.isPackaged) return Promise.resolve(undefined);
  return new Promise((done) =>
    execFile(process.env.SHELL || "/bin/sh", ["-ilc", LOGIN_PATH_SCRIPT], { timeout: 5000, encoding: "utf8" }, (error, out) => done(error ? undefined : parseLoginPath(out))),
  );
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
    const env = serverEnvironment(process.env, process.platform, await loginPath());
    let port = await freePort(FIRST_PORT);
    for (;;) {
      if (quitting) return;
      if (port === undefined) return show({ screen: "error", message: `Test Bench found no free port between ${FIRST_PORT} and ${LAST_PORT}. Close the programs that use them and open Test Bench again.` });
      const args = ["--port", String(port)];
      if (dev.dataDir) args.push("--data-dir", dev.dataDir);
      if (dev.memoryKey) args.push("--insecure-memory-key");
      if (dev.agentScripts) args.push("--insecure-agent-scripts", dev.agentScripts);
      if (passphrase !== undefined) args.push("--passphrase-stdin");
      const started = new Server({ ...runtime(), args, env, cwd: homedir(), passphrase });
      server = started;
      const outcome = await started.outcome;
      if (quitting) return;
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
  // The token goes into the window's session directly: never into an address, a log or an argument (criteria 3, 4).
  void session.defaultSession.cookies
    .set({ url: info.origin, name: "test_bench_session", value: info.token, path: "/", httpOnly: true, sameSite: "strict" })
    .then(() => showDashboard(info));
  started.onExit((code, stderr) => {
    if (quitting) return;
    dashboard?.destroy();
    dashboard = undefined;
    ready = undefined;
    show({ ...startFailure(code, stderr), message: "Test Bench stopped unexpectedly. Quit and open it again." });
  });
}

/** Quit (menu, Cmd+Q, window close, Alt+F4): confirm when work is active, then end the server, then leave. */
function beforeQuit(event: Electron.Event) {
  if (quitting) return;
  event.preventDefault();
  if (asking) return;
  asking = true;
  void (async () => {
    try {
      const work = activeWork((await server?.status()) ?? { runs: [], jobs: [] });
      if (work) {
        const parent = [dashboard, launcher].find((window) => window && !window.isDestroyed());
        const options = {
          type: "warning" as const,
          title: "Quit Test Bench?",
          message: "Test Bench is still working.",
          detail: work + "\n\nIf you quit, this work is stopped and recorded as cancelled.",
          buttons: ["Stop and quit", "Keep running"],
          defaultId: 1,
          cancelId: 1,
        };
        const { response } = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
        if (response !== 0) return;
      }
      // The pages go first: their open connections would keep the server from closing. `asking` holds the quit meanwhile.
      for (const window of BrowserWindow.getAllWindows()) window.destroy();
      await server?.stop();
      quitting = true;
    } finally {
      asking = false;
    }
    if (quitting) app.quit();
  })();
}
