import { execFile, execFileSync } from "node:child_process";
import { cpSync, existsSync, symlinkSync } from "node:fs";
import { mkdtemp, readdir, readFile, readlink, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { _electron as electron, expect, type ElectronApplication, type Locator, type Page } from "@playwright/test";

// Helpers for the Electron end-to-end tests of the desktop shell (TB-030). The shell runs unpackaged with the
// dev-only arguments of contract E, on a temporary data directory and a temporary Electron profile.
// playwright.config.ts fixes TMPDIR on macOS (realpath-tmpdir.mjs); the workers inherit it.

// `pnpm --filter @test-bench/desktop e2e` runs from apps/desktop.
export const DESKTOP = resolve(process.cwd());
export const ROOT = resolve(DESKTOP, "../..");
export const FIXTURES = join(DESKTOP, "e2e", "fixtures");
export const ELECTRON = createRequire(join(DESKTOP, "package.json"))("electron") as string;
const WINDOWS = process.platform === "win32";

export interface Options {
  /** The server's data directory (default `<scratch>/data`). */
  dataDir?: string;
  /** Electron's own profile; two launches that share it are the same app for the single-instance lock. */
  userData?: string;
  /** The shell asks for a passphrase first (`--passphrase`) and the server gets no memory key. */
  passphrase?: boolean;
  /** A folder with text-agent.mjs and write-agent.mjs (`--insecure-agent-scripts`). */
  agents?: string;
  /** Variables added to the app's environment; a value of undefined removes the variable. */
  env?: Record<string, string | undefined>;
  /** No `--data-dir`: the server uses `defaultDataDir()` as the `env` above sees it (see `homeEnv`). */
  defaultDataDir?: boolean;
}

export const newScratch = () => mkdtemp(join(tmpdir(), "tb-desktop-"));

/** The command line after the entry folder: Electron's profile switch, then the dev-only shell arguments. */
export function appArgs(scratch: string, options: Options = {}): string[] {
  const args = [DESKTOP, `--user-data-dir=${options.userData ?? join(scratch, "user-data")}`];
  if (process.env.TB_E2E_NO_SANDBOX) args.push("--no-sandbox");
  // macOS: the unpackaged app is also named "Test Bench", so os_crypt and safeStorage would open the real keychain item and prompt for it.
  args.push("--use-mock-keychain");
  args.push("--");
  if (!options.defaultDataDir) args.push("--data-dir", options.dataDir ?? join(scratch, "data"));
  if (!options.passphrase) args.push("--insecure-memory-key");
  if (options.agents) args.push("--insecure-agent-scripts", options.agents);
  if (options.passphrase) args.push("--passphrase");
  return args;
}

export function appEnv(extra: Options["env"] = {}): Record<string, string> {
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  // With this variable Electron behaves as plain Node and opens no window.
  delete env.ELECTRON_RUN_AS_NODE;
  for (const [name, value] of Object.entries(extra)) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  return env;
}

export interface Session {
  app: ElectronApplication;
  /** The app process, kept from the start: `app.process()` throws once Playwright has closed the app. */
  pid: number;
  dataDir: string;
  userData: string;
  scratch: string;
  /** Everything the Electron process wrote to stdout and stderr. */
  output: { text: string };
  /** Resolves when Playwright reports the app closed (`whenClosed`); read by `endSession`. */
  closed: Promise<true>;
}

/** Playwright's `close` event of the app: its process has ended and every pipe it gave the app is closed (not only `exit`). */
export const whenClosed = (app: ElectronApplication) => new Promise<true>((done) => app.once("close", () => done(true)));

const sessions: Session[] = [];
const extraPids = new Set<number>();

/** Starts the app and returns before any window is ready; wait with `dashboard` or `launcher`. */
export async function launch(scratch: string, options: Options = {}): Promise<Session> {
  const env = appEnv(options.env);
  const dataDir = options.dataDir ?? (options.defaultDataDir ? defaultDataDirFor(env) : join(scratch, "data"));
  const app = await electron.launch({ executablePath: ELECTRON, args: appArgs(scratch, options), env });
  launched.set(app, app.process());
  const output = { text: "" };
  for (const stream of [app.process().stdout, app.process().stderr]) stream?.on("data", (chunk) => (output.text += chunk));
  const session = {
    app,
    pid: app.process().pid!,
    dataDir,
    userData: options.userData ?? join(scratch, "user-data"),
    scratch,
    output,
    closed: whenClosed(app),
  };
  sessions.push(session);
  return session;
}

/** Remember a process of a test (a suite process, an agent) so `cleanup` ends it even when the test failed early. */
export const track = (pid: number) => extraPids.add(pid);

// The app's process, captured at launch: `app.process()` throws once Playwright has closed the app (the app quit by itself).
const launched = new WeakMap<ElectronApplication, ReturnType<ElectronApplication["process"]>>();

export function exited(app: ElectronApplication): Promise<number | null> {
  let child = launched.get(app);
  // An app that did not come through `launch` and is already closed has exited.
  if (!child)
    try {
      child = app.process();
    } catch {
      return Promise.resolve(null);
    }
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((done) => child.once("exit", (code) => done(code)));
}

/** Waits for the app to exit; fails with the reason when it does not (a dialog it should not show, a hang). */
export async function exitWithin(app: ElectronApplication, ms = 60_000): Promise<number | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, fail) => (timer = setTimeout(() => fail(new Error(`the app did not exit within ${ms} ms`)), ms)));
  try {
    return await Promise.race([exited(app), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Ends the app tree, every server on the used data directories and every tracked process; removes the scratch folder. */
export async function cleanup(scratch: string) {
  const stuck: Error[] = [];
  // First: a tracked process that already lost its parent would keep the app's pipes open past `endSession`'s wait.
  for (const pid of extraPids) killTree(pid);
  extraPids.clear();
  for (const session of sessions.splice(0)) await endSession(session).catch((error: Error) => stuck.push(error));
  await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  if (stuck[0]) throw stuck[0];
}

/** The pids that descend from `pid`, by parent links; read while the app still lives, because orphans lose the link. */
async function descendantsOf(pid: number): Promise<number[]> {
  if (WINDOWS) return [];
  const rows = await new Promise<string>((done) => execFile("ps", ["-axo", "pid=,ppid="], { maxBuffer: 16 * 1024 * 1024 }, (_error, out) => done(out ?? "")));
  const children = new Map<number, number[]>();
  for (const [child, parent] of rows.split("\n").map((line) => line.trim().split(/\s+/).map(Number))) if (child && parent) children.set(parent, [...(children.get(parent) ?? []), child]);
  const found: number[] = [];
  const pending = [pid];
  while (pending.length) for (const child of children.get(pending.pop()!) ?? []) (found.push(child), pending.push(child));
  return found;
}

/**
 * Ends one app session completely: the app, its Chromium helpers, its server and whatever those started. Playwright reports an
 * app closed only when its process has ended and every pipe it gave the app is closed; a survivor that inherited one (a Chromium
 * helper, the server or what it started: assumed, not seen on CI) keeps the app "open", and the worker teardown, which has no
 * deadline of its own, waits for it until "Worker teardown timeout of 180000ms".
 * The app is a process group leader (Playwright starts it detached), so its whole group goes at once, then the processes that
 * descend from it (some start their own group) and the ones whose command line names the session's folders. Then it waits,
 * bounded, for Playwright's report; if that does not come, the error names the processes of the session that are left. It
 * does not release the teardown wait: it only says which process to look at.
 */
export async function endSession(session: Session, waitMs = 20_000) {
  // Test-owned temporary folders; an empty string would match every process.
  const folders = [session.scratch, session.userData, session.dataDir].filter((folder) => folder.length > 0);
  const tree = await descendantsOf(session.pid).catch((): number[] => []);
  killTree(session.pid);
  if (!WINDOWS)
    try {
      process.kill(-session.pid, "SIGKILL");
    } catch {
      // Nothing of the group is left.
    }
  for (const item of await processes().catch(() => [])) if (item.pid !== process.pid && folders.some((folder) => same(item.command, folder))) killTree(item.pid);
  for (const pid of tree) killProcess(pid);
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((done) => (timer = setTimeout(() => done(false), waitMs)));
  const closed = await Promise.race([session.closed, late]);
  clearTimeout(timer);
  // TB-084: the server's shutdown stages and the shell's stop time reach the test console, so the desktop-e2e job log shows them.
  // Only the exact shapes the product writes (the pattern of `SHUTDOWN_LINE` in apps/desktop/src/logic.ts, and the stop line): nothing else of the app's output reaches the log.
  for (const line of session.output.text.split(/\r?\n/)) if (/^\[shutdown\] (begin|runs|agents|signin|closed|exit) \d{1,10} ms$/.test(line) || /^\[stop\] (ended|killed) \d+ ms$/.test(line)) console.log(line);
  if (closed) return;
  const left = (await processes().catch(() => [])).filter((item) => tree.includes(item.pid) || folders.some((folder) => same(item.command, folder)));
  throw new Error(
    `Playwright still sees the app (pid ${session.pid}) as open ${waitMs} ms after it was killed. Processes of it left: ` +
      (left.length ? left.map((item) => `${item.pid} ${item.command.slice(0, 120)}`).join("; ") : "none that name it or descend from it (something else holds its pipes)"),
  );
}

export function killTree(pid: number) {
  kill(pid, true);
}

/** Ends one process and leaves what it started running (the crash of a server whose suite process lives on). */
export function killProcess(pid: number) {
  kill(pid, false);
}

function kill(pid: number, tree: boolean) {
  try {
    if (WINDOWS) execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/pid", String(pid), ...(tree ? ["/T"] : []), "/F"], { stdio: "ignore" });
    else process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but is not ours.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The launcher page (starting, passphrase, error): the only page with the `testBench` bridge. */
export async function launcher(app: ElectronApplication): Promise<Page> {
  let found: Page | undefined;
  await expect
    .poll(
      async () => {
        for (const page of app.windows()) {
          const kind = await page.evaluate(() => typeof (window as unknown as { testBench?: unknown }).testBench).catch(() => "");
          if (kind === "object") {
            found = page;
            return true;
          }
        }
        return false;
      },
      { message: "the launcher page", timeout: 60_000 },
    )
    .toBe(true);
  return found!;
}

/** The dashboard window: a page on the instance's own origin, loaded. */
export async function dashboard(app: ElectronApplication, timeout = 90_000): Promise<Page> {
  let found: Page | undefined;
  await expect
    .poll(
      () => {
        found = app.windows().find((page) => /^http:\/\/127\.0\.0\.1:\d+\//.test(page.url()));
        return found !== undefined;
      },
      { message: "the dashboard window", timeout },
    )
    .toBe(true);
  await found!.waitForLoadState("domcontentloaded");
  await expect(found!.locator("main h1:visible")).toHaveCount(1, { timeout: 30_000 });
  return found!;
}

/** Types a passphrase into the launcher and presses Continue (the passphrase screen must be showing). */
export async function enterPassphrase(page: Page, passphrase: string) {
  await page.getByLabel("Passphrase").fill(passphrase);
  await page.getByRole("button", { name: "Continue" }).click();
}

/** Calls the server's API from the dashboard page: same origin, session cookie, `Origin` header, as the web app does. */
export async function api(page: Page, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  return page.evaluate(
    async ({ method, path, body }) => {
      const reply = await fetch("/api/v1" + path, {
        method,
        headers: body === undefined ? {} : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await reply.text();
      return { status: reply.status, body: text ? JSON.parse(text) : null };
    },
    { method, path, body },
  );
}

/** The per-start session token, read from the window's session cookie in the main process (it is HttpOnly). */
export async function sessionToken(app: ElectronApplication): Promise<string> {
  const token = await app.evaluate(async ({ session }) => {
    const found = await session.defaultSession.cookies.get({ name: "test_bench_session" });
    return found[0]?.value ?? "";
  });
  expect(token, "the window holds the session cookie").toMatch(/^[0-9a-f]{64}$/);
  return token;
}

/**
 * Replaces the native message boxes: records their options and answers by button label. With `file`, every box is also
 * appended there as one JSON line (read it with `dialogsIn`): a quit the test confirms ends the app, and its memory with it.
 */
export async function stubDialogs(app: ElectronApplication, mode: "confirm" | "decline", file?: string) {
  await app.evaluate(({ dialog }, { mode, file }) => {
    const g = globalThis as any;
    g.__dialogs ??= [];
    g.__mode = mode;
    const pick = (options: any) => {
      g.__dialogs.push(options);
      if (file) process.getBuiltinModule("node:fs").appendFileSync(file, JSON.stringify(options) + "\n");
      const buttons: string[] = options?.buttons ?? [];
      const cancel = typeof options?.cancelId === "number" ? options.cancelId : buttons.findIndex((label) => !/quit|stop/i.test(label));
      const confirm = buttons.findIndex((label, index) => index !== cancel && /quit|stop/i.test(label));
      return g.__mode === "confirm" ? Math.max(confirm, 0) : Math.max(cancel, 0);
    };
    (dialog as any).showMessageBox = async (...args: any[]) => ({ response: pick(args[args.length - 1]), checkboxChecked: false });
    (dialog as any).showMessageBoxSync = (...args: any[]) => pick(args[args.length - 1]);
  }, { mode, file });
}

/** The options of every message box shown since `stubDialogs`. */
export const dialogs = (app: ElectronApplication): Promise<any[]> => app.evaluate(() => (globalThis as any).__dialogs ?? []);

/** The boxes `stubDialogs(app, mode, file)` wrote to `file`; works after the app has exited. */
export const dialogsIn = async (file: string): Promise<any[]> =>
  (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line));

/** Starts a quit the way a person does: the application quit (menu, Cmd+Q, Ctrl+Q) or closing the window. */
export async function requestQuit(app: ElectronApplication, how: "app" | "window" = "app") {
  await app
    .evaluate(({ app, BrowserWindow }, how) => {
      if (how === "window") for (const window of BrowserWindow.getAllWindows()) window.close();
      else app.quit();
    }, how)
    // The process may end while this call is still answering.
    .catch(() => undefined);
}

/**
 * Clicks a button whose action ends its own window or the app (Later, Skip this version, Quit). The page can close before
 * Playwright gets the answer to the click (Linux, under load: "Target page, context or browser has been closed"); like
 * `requestQuit`, this ignores that one error. The caller's next assertion proves the click had its effect.
 */
export async function clickClosing(target: Locator) {
  await target.click().catch((error: Error) => {
    if (!/Target page, context or browser has been closed/.test(error.message)) throw error;
  });
}

export interface ProcessInfo {
  pid: number;
  command: string;
}

/** Every process of this computer with its command line (PowerShell on Windows: `wmic` is gone from current Windows). */
export async function processes(): Promise<ProcessInfo[]> {
  const run = (file: string, args: string[]) =>
    new Promise<string>((done, fail) => execFile(file, args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, out) => (error ? fail(error) : done(out))));
  if (WINDOWS) {
    const shell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    // UTF-8 out: in the OEM code page (437) a "→" in some process's command line is printed as the raw byte 0x1A, which JSON.parse refuses.
    const query = "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress";
    const out = await run(shell, ["-NoProfile", "-NonInteractive", "-Command", query]);
    const rows = JSON.parse(out) as Array<{ ProcessId: number; CommandLine: string | null }> | { ProcessId: number; CommandLine: string | null };
    return (Array.isArray(rows) ? rows : [rows]).map((row) => ({ pid: row.ProcessId, command: row.CommandLine ?? "" }));
  }
  const out = await run("ps", ["-axww", "-o", "pid=,command="]);
  return out.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    return match ? [{ pid: Number(match[1]), command: match[2]! }] : [];
  });
}

const same = (a: string, b: string) => (WINDOWS ? a.toLowerCase().includes(b.toLowerCase()) : a.includes(b));

/** Server processes (apps/server/src/main.ts) started on this data directory, by their command line. */
export async function serverProcesses(dataDir: string): Promise<ProcessInfo[]> {
  return (await processes()).filter((item) => /main\.ts/.test(item.command) && same(item.command, dataDir));
}

/** The environment of a process, or null where this platform gives no way to read it (Windows). */
export async function environmentOf(pid: number): Promise<string | null> {
  if (process.platform === "linux") return (await readFile(`/proc/${pid}/environ`, "latin1")).split("\0").join("\n");
  if (process.platform === "darwin")
    return new Promise((done, fail) => execFile("ps", ["eww", "-p", String(pid), "-o", "command="], (error, out) => (error ? fail(error) : done(out))));
  return null;
}

/** A port nothing listens on now. */
export async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

/**
 * Creates a data directory the way the server does (owner-only; on Windows an ACL without other accounts) and runs
 * `sql` on its database. A directory made by mkdir alone may inherit other accounts' rights on Windows.
 */
export function prepareDir(dir: string, sql = ""): void {
  const core = pathToFileURL(join(ROOT, "packages", "core", "src", "index.ts")).href;
  const script = `import { prepareDataDir } from ${JSON.stringify(core)};
    import { DatabaseSync } from "node:sqlite";
    const dir = await prepareDataDir(process.argv[1]);
    if (process.argv[2]) { const db = new DatabaseSync(dir + "/bench.db"); db.exec(process.argv[2]); db.close(); }`;
  execFileSync(process.execPath, ["--input-type=module", "-e", script, dir, sql], { stdio: "pipe" });
}

/** Variables that make `defaultDataDir()` (app, server and CLI alike) resolve under `home` on every platform. */
export const homeEnv = (home: string): Record<string, string | undefined> => ({
  HOME: home,
  USERPROFILE: home,
  LOCALAPPDATA: join(home, "AppData", "Local"),
  // The server drops it, so a value here would split the app's and the server's idea of the default.
  XDG_DATA_HOME: undefined,
});

/** Runs `body` in a Node child with the core package as `core` and `DatabaseSync`; `process.argv[1]` is the first of `args`. */
export function runCore(env: Record<string, string>, body: string, ...args: string[]): string {
  const url = pathToFileURL(join(ROOT, "packages", "core", "src", "index.ts")).href;
  const script = `import * as core from ${JSON.stringify(url)};\nimport { DatabaseSync } from "node:sqlite";\n${body}`;
  return execFileSync(process.execPath, ["--input-type=module", "-e", script, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** `defaultDataDir()` for an environment, asked of the real function. */
export const defaultDataDirFor = (env: Record<string, string>) => runCore(env, "process.stdout.write(core.defaultDataDir());");

/** The program file a running process was started from (the app's binary or a plain `node`). */
export async function executableOf(pid: number): Promise<string> {
  const run = (file: string, args: string[]) =>
    new Promise<string>((done, fail) => execFile(file, args, { windowsHide: true }, (error, out) => (error ? fail(error) : done(out.trim()))));
  if (process.platform === "linux") return readlink(`/proc/${pid}/exe`);
  if (process.platform === "darwin") return run("ps", ["-p", String(pid), "-o", "comm="]);
  const shell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return run(shell, ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid}).Path`]);
}

/** True when nothing listens on the port on 127.0.0.1. */
export function portFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const probe = createServer();
    probe.once("error", () => done(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => done(true)));
  });
}

/** Rows of the data directory's database, read after the server ended (or from a copy-safe handle). */
export function query<T = Record<string, unknown>>(dataDir: string, sql: string, ...values: Array<string | number>): T[] {
  const db = new DatabaseSync(join(dataDir, "bench.db"), { timeout: 10_000 });
  try {
    return db.prepare(sql).all(...values) as T[];
  } finally {
    db.close();
  }
}

/** The text files that may hold a log: `*.log`, `*.txt`, `*.old`, and anything in a folder named `logs`. */
export async function logFiles(...roots: string[]): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, inLogs: boolean) => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path, inLogs || /^logs?$/i.test(entry.name));
      else if (inLogs || /\.(log|txt|old)$/i.test(entry.name)) found.push(path);
    }
  };
  for (const root of roots) if (existsSync(root)) await walk(root, false);
  return found;
}

/** Every file under the roots (a missing root is skipped). */
export async function allFiles(...roots: string[]): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory()) await walk(join(dir, entry.name));
      else found.push(join(dir, entry.name));
    }
  };
  for (const root of roots) await walk(root);
  return found;
}

export interface Seeded {
  projectId: string;
  suiteId: string;
  runId: string;
  pidsFile: string;
  suiteName: string;
}

/**
 * A project with a Vitest suite whose one test stays active and writes `{ worker, child }` process IDs to a file.
 * Starts a run. Uses the page's own session, as a person does.
 */
export async function seedActiveRun(page: Page, scratch: string, name: string): Promise<Seeded> {
  const repository = join(scratch, "tree-" + name.replace(/\W+/g, "-"));
  cpSync(join(FIXTURES, "tree-project"), repository, { recursive: true });
  // The suite's own node_modules: Vitest from the sample project, as the web tests do.
  symlinkSync(join(ROOT, "examples", "sample-project", "node_modules"), join(repository, "node_modules"), WINDOWS ? "junction" : "dir");
  const pidsFile = join(scratch, "pids-" + name.replace(/\W+/g, "-") + ".json");
  const project = await api(page, "POST", "/projects", { name });
  expect([200, 201], JSON.stringify(project.body)).toContain(project.status);
  const repo = await api(page, "POST", `/projects/${project.body.id}/repositories`, { name: "tree", location: repository });
  expect(repo.status, JSON.stringify(repo.body)).toBe(201);
  const suiteName = "Tree " + name;
  const suite = await api(page, "POST", `/projects/${project.body.id}/suites`, { name: suiteName, kind: "vitest", repositoryId: repo.body.id, env: { TREE_PIDS_FILE: pidsFile } });
  expect(suite.status, JSON.stringify(suite.body)).toBe(201);
  const run = await api(page, "POST", `/suites/${suite.body.id}/runs`, {});
  expect(run.status, JSON.stringify(run.body)).toBe(201);
  return { projectId: project.body.id, suiteId: suite.body.id, runId: run.body.id, pidsFile, suiteName };
}

/** Waits until the active suite has written its process IDs; tracks them for cleanup. */
export async function activeTree(seed: Seeded): Promise<{ worker: number; child: number }> {
  let tree: { worker: number; child: number } | undefined;
  await expect
    .poll(
      async () => {
        tree = await readFile(seed.pidsFile, "utf8").then((text) => JSON.parse(text), () => undefined);
        return tree !== undefined;
      },
      { message: "the suite process to start", timeout: 90_000 },
    )
    .toBe(true);
  track(tree!.worker);
  track(tree!.child);
  return tree!;
}
