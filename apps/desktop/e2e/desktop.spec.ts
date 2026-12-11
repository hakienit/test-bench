import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  alive,
  allFiles,
  api,
  appArgs,
  appEnv,
  activeTree,
  cleanup,
  clickClosing,
  dashboard,
  defaultDataDirFor,
  dialogs,
  ELECTRON,
  enterPassphrase,
  environmentOf,
  executableOf,
  exitWithin,
  FIXTURES,
  freePort,
  homeEnv,
  killProcess,
  killTree,
  launch,
  launcher,
  logFiles,
  newScratch,
  portFree,
  prepareDir,
  processes,
  query,
  requestQuit,
  ROOT,
  runCore,
  seedActiveRun,
  serverProcesses,
  sessionToken,
  stubDialogs,
  track,
  type Session,
} from "./fixtures/launch";

// TB-030 acceptance, criteria 1-36, on the unpackaged shell (Playwright `_electron`). The packaged build, the real OS keystore
// and platform behaviour are in MANUAL.md. Each test names its criterion; criteria with no test here (12, 15, 16, 29; 30 and 36 are tested elsewhere) are in MANUAL.md.
const WINDOWS = process.platform === "win32";
const CLI = join(ROOT, "packages", "cli", "bin", "test-bench.mjs");
const SAMPLE = join(ROOT, "examples", "sample-project");
const PASSPHRASE = "correct horse battery staple";

let scratch = "";
test.beforeEach(async () => {
  scratch = await newScratch();
});
test.afterEach(async () => {
  await cleanup(scratch);
});

/** The dashboard's port. */
const portOf = (url: string) => Number(new URL(url).port);

/**
 * TB-084: the `[shutdown]` and `[stop]` lines of an app session. `[stop]` is the last thing written before `app.quit()`, so its
 * chunk can arrive after the process exited: wait for it, or a loop over these lines would pass on none.
 */
async function stopLines(output: { text: string }): Promise<string[]> {
  await expect.poll(() => /^\[stop\] (ended|killed) \d+ ms\r?$/m.test(output.text), { message: "the [stop] line in the app's output", timeout: 30_000 }).toBe(true);
  return output.text.split(/\r?\n/).filter((line) => /^\[(shutdown|stop)\] /.test(line));
}

/** The error screen of the launcher: plain cause, no stack, a Quit button that ends the app. */
/** `others`: servers of other programs on this data directory that stay (the app left none of its own). */
async function expectErrorScreen(session: Session, cause: RegExp, others = 0, advice: RegExp = /Try again\. If this keeps happening|Check that the data folder|Close the programs/) {
  const page = await launcher(session.app);
  await expect(page.getByRole("heading", { name: "Test Bench could not start" })).toBeVisible();
  const message = await page.locator("#error-message").innerText();
  expect(message).toMatch(cause);
  // TB-045 A4: the cause and the advice are two elements; the advice is never part of the cause.
  await expect(page.locator("#error-advice")).toHaveText(advice);
  expect(message).not.toMatch(advice);
  expect(message, "a plain sentence, not a stack").not.toMatch(/\n\s+at |\.ts:\d+|ERR_[A-Z_]+/);
  expect(session.app.windows().some((window) => window.url().startsWith("http")), "no dashboard behind the error").toBe(false);
  const quit = page.getByRole("button", { name: "Quit" });
  await expect(quit).toBeVisible();
  const done = exitWithin(session.app);
  await clickClosing(quit);
  await done;
  expect(await serverProcesses(session.dataDir), "the app left no server of its own").toHaveLength(others);
}

test("fixture: processes() lists a process whose command line holds 0x1A and an arrow", async () => {
  // Windows prints PowerShell's output in the OEM code page (437 here), where "→" becomes the raw byte 0x1A:
  // JSON.parse refuses it ("Bad control character in string literal"). A real 0x1A in a command line is escaped by PowerShell.
  const line = `tb-ctl-${process.pid}-${Date.now()}\x1Atail→end`;
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)", line], { stdio: "ignore", windowsHide: true });
  track(child.pid!);
  let command = "";
  await expect
    .poll(async () => (command = (await processes()).find((item) => item.pid === child.pid)?.command ?? ""), { message: "the process in the list", timeout: 60_000 })
    .not.toBe("");
  if (WINDOWS) expect(command).toContain(line);
  else expect(command).toContain(line.slice(0, line.indexOf("\x1A")));
});

test("AC1: the window shows the dashboard of an empty instance, signed in", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  expect(new URL(page.url()).hostname).toBe("127.0.0.1");
  await expect(page.locator("body")).not.toContainText("session-required");
  await expect(page.getByRole("heading", { name: /sign in/i })).toHaveCount(0);
  await expect(page.locator("input[type=password]")).toHaveCount(0);
  expect(await api(page, "GET", "/projects")).toEqual({ status: 200, body: [] });
});

test("AC3: the session token is in no window title, menu label or address", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  const token = await sessionToken(app);
  const shown = await app.evaluate(({ BrowserWindow, Menu }) => {
    const menu: string[] = [];
    const walk = (items: any[]) => {
      for (const item of items) {
        menu.push(String(item.label ?? "") + " " + String(item.sublabel ?? "") + " " + String(item.toolTip ?? ""));
        if (item.submenu) walk(item.submenu.items);
      }
    };
    const root = Menu.getApplicationMenu();
    if (root) walk(root.items);
    return { titles: BrowserWindow.getAllWindows().map((window: { getTitle(): string }) => window.getTitle()), menu };
  });
  const everything = [page.url(), await page.title(), ...shown.titles, ...shown.menu];
  for (const text of everything) {
    expect(text).not.toContain(token);
    expect(text).not.toMatch(/[?&]token=/);
  }
});

test("AC4: no log file or process output holds the token or the sign-in link", async () => {
  const { app, userData, dataDir, output } = await launch(scratch);
  const page = await dashboard(app);
  const token = await sessionToken(app);
  // Some activity, so that anything that logs requests or navigation has done so.
  await api(page, "POST", "/projects", { name: "Logs" });
  await page.reload();
  const done = exitWithin(app);
  await requestQuit(app);
  await done;
  // TB-084 AC7: the server's first stage line is forwarded and the stop's own line is written; `killed` is allowed, it is the
  // 45 s fallback this ticket makes visible. `closed` and `exit` can still be in the pipe when the app quits, so they are not required.
  const lines = await stopLines(output);
  expect(lines.filter((line) => /^\[stop\] (ended|killed) \d+ ms$/.test(line)), "one [stop] line").toHaveLength(1);
  expect(lines).toContain("[shutdown] begin 0 ms");
  const texts = [output.text];
  for (const file of await logFiles(userData, dataDir)) texts.push(await readFile(file, "latin1"));
  for (const text of texts) {
    expect(text).not.toContain(token);
    expect(text).not.toMatch(/[?&]token=[0-9a-f]{16}/);
  }
});

test("AC5: About shows the version the server reports", async () => {
  const version = /VERSION = "([^"]+)"/.exec(readFileSync(join(ROOT, "apps", "server", "src", "main.ts"), "utf8"))![1]!;
  const { app } = await launch(scratch);
  await dashboard(app);
  await stubDialogs(app, "decline");
  const clicked = await app.evaluate(({ Menu }) => {
    const find = (items: any[]): any => {
      for (const item of items) {
        if (/about/i.test(String(item.label ?? ""))) return item;
        const inner = item.submenu ? find(item.submenu.items) : undefined;
        if (inner) return inner;
      }
    };
    const item = find(Menu.getApplicationMenu()?.items ?? []);
    item?.click();
    return item !== undefined;
  });
  expect(clicked, "the application menu has an About entry").toBe(true);
  await expect.poll(async () => JSON.stringify(await dialogs(app))).toContain(version);
});

test("AC6: no sign-in, Users, Roles or Members entry exists", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  await expect(page.getByRole("link", { name: /^(Users|Roles|Members)$/i })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /sign in|sign out|log in|log out/i })).toHaveCount(0);
  for (const hash of ["#/users", "#/roles", "#/members"]) {
    await page.evaluate((value) => (location.hash = value), hash);
    await expect(page.locator("main h1:visible")).toHaveCount(1);
    await expect(page.getByRole("heading", { name: /^(Users|Roles|Members)\b/i })).toHaveCount(0);
  }
  expect((await api(page, "GET", "/users")).status, "no accounts API in local mode").not.toBe(200);
  expect((await api(page, "POST", "/auth/login", { username: "admin", password: "x" })).status).not.toBe(200);
});

test("AC7: a data directory that is a file shows its cause and a Quit button", async () => {
  const file = join(scratch, "not-a-directory");
  writeFileSync(file, "x");
  await expectErrorScreen(await launch(scratch, { dataDir: file }), /Data directory is not a plain directory/);
});

test("AC7: a data directory other accounts can read shows its cause and a Quit button", async () => {
  const dir = join(scratch, "shared");
  prepareDir(dir);
  if (WINDOWS) execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"), [dir, "/grant", "*S-1-1-0:(OI)(CI)R"], { stdio: "ignore" });
  else chmodSync(dir, 0o750);
  await expectErrorScreen(await launch(scratch, { dataDir: dir }), WINDOWS ? /Data directory is shared with/ : /must be owned by you with mode 700/);
});

test("AC7: a database written by a newer Test Bench shows its line and a Quit button", async () => {
  const dir = join(scratch, "newer");
  prepareDir(dir, "PRAGMA user_version = 9999");
  await expectErrorScreen(await launch(scratch, { dataDir: dir }), /written by a newer Test Bench\. Install that version or newer to open it/);
});

// TB-031 AC20: data written by a newer Test Bench is refused as it is: the line names the directory, no dashboard opens,
// and the database file is byte for byte what it was.
test("TB-031 AC20: a newer database is refused with its line and bench.db keeps the same SHA-256", async () => {
  const dir = join(scratch, "newer-data");
  // The real app keeps its database in WAL mode, so the fixture does too; a rollback-journal file would be rewritten by the switch to WAL alone.
  prepareDir(dir, "PRAGMA journal_mode = WAL; PRAGMA user_version = 9999");
  const sha = () => createHash("sha256").update(readFileSync(join(dir, "bench.db"))).digest("hex");
  const before = sha();
  const session = await launch(scratch, { dataDir: dir });
  await expectErrorScreen(session, /written by a newer Test Bench\. Install that version or newer to open it: .*newer-data/);
  expect(session.app.windows().some((window) => window.url().startsWith("http")), "no dashboard window opened").toBe(false);
  expect(sha(), "bench.db is unchanged").toBe(before);
  expect(query<{ user_version: number }>(dir, "PRAGMA user_version")[0]!.user_version, "not migrated or downgraded").toBe(9999);
  expect(existsSync(join(dir, "backups")), "no migration was attempted").toBe(false);
});

// TB-031 AC18: Settings, panel "This computer", shows the installed version as the guide says.
test("TB-031 AC18: Settings shows `Test Bench <version of apps/desktop/package.json>`", async () => {
  const version = JSON.parse(readFileSync(join(ROOT, "apps", "desktop", "package.json"), "utf8")).version as string;
  expect(version).toMatch(/^\d+\.\d+\.\d+$/);
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  expect((await api(page, "GET", "/health")).body.version, "the server reports the version of the app").toBe(version);
  await page.evaluate(() => (location.hash = "#/settings"));
  await expect(page.getByText("This computer", { exact: true })).toBeVisible();
  await expect(page.getByText(`Test Bench ${version}`, { exact: true })).toBeVisible();
});

test("AC8: with port 4319 in use, the app serves the dashboard on the next free port", async () => {
  const blocker = createServer();
  // If another program already holds 4319, the situation under test is the same.
  await new Promise<void>((done) => {
    blocker.once("error", () => done());
    blocker.listen(4319, "127.0.0.1", () => done());
  });
  try {
    const nextFree = await portFree(4320);
    const { app } = await launch(scratch);
    const page = await dashboard(app);
    const port = portOf(page.url());
    expect(port).toBeGreaterThan(4319);
    expect(port).toBeLessThanOrEqual(4338);
    if (nextFree) expect(port).toBe(4320);
  } finally {
    blocker.close();
  }
});

test("AC9: a second launch starts no second server and brings the first window forward", async () => {
  const first = await launch(scratch);
  await dashboard(first.app);
  expect(await serverProcesses(first.dataDir)).toHaveLength(1);
  await first.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.minimize());
  await expect.poll(() => first.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isMinimized())).toBe(true);

  // Same Electron profile: this is the app opened again (Playwright cannot attach to a process that quits at once).
  const second = spawn(ELECTRON, appArgs(scratch), { env: appEnv(), stdio: "ignore" });
  track(second.pid!);
  const code = await new Promise<number | null>((done) => second.once("exit", done));
  expect(code, "the second launch ends by itself").toBe(0);

  await expect.poll(() => first.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isMinimized())).toBe(false);
  expect(await first.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isVisible())).toBe(true);
  // A window manager may refuse to give focus to a program started from a script.
  expect.soft(await first.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isFocused()), "the window has the focus").toBe(true);
  expect(await serverProcesses(first.dataDir), "still one server").toHaveLength(1);
});

test("AC10: the app refuses a later `test-bench start`, and itself refuses a data directory a server uses", async () => {
  // A server started first: the app shows the refusal and starts none of its own.
  const dir = join(scratch, "shared-data");
  const cli = spawn(process.execPath, [CLI, "start", "--port", String(await freePort()), "--data-dir", dir, "--insecure-memory-key"], { stdio: ["ignore", "pipe", "pipe"] });
  track(cli.pid!);
  let said = "";
  cli.stdout.on("data", (chunk) => (said += chunk));
  cli.stderr.on("data", (chunk) => (said += chunk));
  await expect.poll(() => said, { message: "the first server to print its link" }).toContain("Open:");
  expect(await serverProcesses(dir)).toHaveLength(1);
  await expectErrorScreen(await launch(scratch, { dataDir: dir }), /Another Test Bench is using this data directory/, 1);
  expect(await serverProcesses(dir), "the app started no server of its own").toHaveLength(1);
  killTree(cli.pid!);

  // The app first: a `test-bench start` on the same directory is refused with exit code 6.
  const { app, dataDir } = await launch(scratch, { dataDir: join(scratch, "app-data"), userData: join(scratch, "user-data-2") });
  await dashboard(app);
  const later = spawn(process.execPath, [CLI, "start", "--port", String(await freePort()), "--data-dir", dataDir, "--insecure-memory-key"], { stdio: ["ignore", "pipe", "pipe"] });
  track(later.pid!);
  let refusal = "";
  later.stdout.on("data", (chunk) => (refusal += chunk));
  later.stderr.on("data", (chunk) => (refusal += chunk));
  const code = await new Promise<number | null>((done) => later.once("close", done));
  expect(code, refusal).toBe(6);
  expect(refusal).toMatch(/Another Test Bench is using this data directory/);
});

/** Starts a server of another program on `dir` with `test-bench start`; returns its process. */
async function startOtherServer(dir: string) {
  const cli = spawn(process.execPath, [CLI, "start", "--port", String(await freePort()), "--data-dir", dir, "--insecure-memory-key"], { stdio: ["ignore", "pipe", "pipe"] });
  track(cli.pid!);
  let said = "";
  cli.stdout.on("data", (chunk) => (said += chunk));
  cli.stderr.on("data", (chunk) => (said += chunk));
  await expect.poll(() => said, { message: "the first server to print its link" }).toContain("Open:");
  return cli;
}

/** Calls the shell's `launcher:retry` handler as `sender` and returns the states it sent to the launcher page, synchronously. */
function emitRetry(app: Session["app"], spoofed: boolean): Promise<string[]> {
  return app.evaluate(({ BrowserWindow, ipcMain }, spoofed) => {
    const window = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL().endsWith("launcher.html"))!;
    const sent: string[] = [];
    const send = window.webContents.send.bind(window.webContents);
    window.webContents.send = ((channel: string, ...args: Array<{ screen?: string }>) => {
      if (channel === "state") sent.push(String(args[0]?.screen));
      return send(channel, ...args);
    }) as typeof window.webContents.send;
    // begin() shows the starting screen before its first await, so what it sent is known when emit returns.
    ipcMain.emit("launcher:retry", { sender: spoofed ? {} : window.webContents });
    window.webContents.send = send;
    return sent;
  }, spoofed);
}

test("TB-045 A4: a data directory in use shows the data-folder advice and no dashboard, and Try again fails the same way while it is in use", async () => {
  const dir = join(scratch, "shared-data");
  await startOtherServer(dir);
  const { app } = await launch(scratch, { dataDir: dir });
  const page = await launcher(app);
  await expect(page.getByRole("heading", { name: "Test Bench could not start" })).toBeVisible();
  await expect(page.locator("#error-message")).toHaveText(/Another Test Bench is using this data directory/);
  await expect(page.locator("#error-advice")).toHaveText(/Check that the data folder exists/);
  const retry = page.getByRole("button", { name: "Try again", exact: true });
  await expect(retry).toBeVisible();
  // Try again with the other server still there is the same refusal, on the same screen, and no second server of the app.
  await retry.click();
  await expect(page.locator("#error-message")).toHaveText(/Another Test Bench is using this data directory/);
  await expect(page.getByRole("heading", { name: "Test Bench could not start" })).toBeVisible();
  expect(app.windows().some((window) => window.url().startsWith("http")), "still no dashboard").toBe(false);
  expect(await serverProcesses(dir), "only the other program's server").toHaveLength(1);
});

test("TB-045 A4: Try again starts the app once the cause is gone (a data directory that was a file)", async () => {
  // The dev memory key does not survive a restart, so the cause fixed here is one that leaves no data behind.
  const target = join(scratch, "later-a-folder");
  writeFileSync(target, "x");
  const { app } = await launch(scratch, { dataDir: target });
  const page = await launcher(app);
  await expect(page.locator("#error-message")).toHaveText(/Data directory is not a plain directory/);
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(page.locator("#error-message")).toHaveText(/Data directory is not a plain directory/);
  expect(app.windows().some((window) => window.url().startsWith("http")), "still no dashboard").toBe(false);
  rmSync(target);
  // The launcher closes when the dashboard opens, possibly before the click returns.
  await clickClosing(page.getByRole("button", { name: "Try again", exact: true }));
  const dash = await dashboard(app);
  expect(await serverProcesses(target), "one server of the app").toHaveLength(1);
  expect((await api(dash, "GET", "/health")).status).toBe(200);
});

test("TB-045 A4: launcher:retry is honoured from the launcher on the error screen only", async () => {
  // The error screen: a data directory that is a file ends the server at once.
  const file = join(scratch, "not-a-directory");
  writeFileSync(file, "x");
  const { app } = await launch(scratch, { dataDir: file });
  const page = await launcher(app);
  await expect(page.locator("#error-message")).toHaveText(/Data directory is not a plain directory/);
  expect(await emitRetry(app, true), "a sender that is not the launcher is ignored").toEqual([]);
  expect(await emitRetry(app, false), "the launcher on the error screen restarts the start").toEqual(["starting"]);
  await expect(page.locator("#error-message")).toHaveText(/Data directory is not a plain directory/);
});

test("TB-045 A4: launcher:retry is ignored on the passphrase screen, so no passphrase-less start begins", async () => {
  const { app, dataDir } = await launch(scratch, { passphrase: true });
  const page = await launcher(app);
  await expect(page.getByRole("heading", { name: "Enter your passphrase" })).toBeVisible();
  expect(await emitRetry(app, false), "retry on the passphrase screen does nothing").toEqual([]);
  expect(await serverProcesses(dataDir), "no server started").toEqual([]);
  await expect(page.getByRole("heading", { name: "Enter your passphrase" })).toBeVisible();
});

test("TB-045 A4: Copy details copies the cause to the clipboard from the real launcher window", async () => {
  const dir = join(scratch, "shared-data");
  await startOtherServer(dir);
  const { app } = await launch(scratch, { dataDir: dir });
  const page = await launcher(app);
  await expect(page.locator("#error-message")).toHaveText(/Another Test Bench is using this data directory/);
  await page.getByRole("button", { name: "Copy details", exact: true }).click();
  await expect(page.locator("#error-copied")).toHaveText("Details copied.");
  expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toContain("Another Test Bench is using this data directory");
});

test("TB-045 A4: a server that ends by itself shows the stopped screen with a Restart button, and Restart starts again", async () => {
  // A passphrase start, so that the first start is the one the shell makes without a keystore.
  const { app, dataDir } = await launch(scratch, { passphrase: true });
  await enterPassphrase(await launcher(app), PASSPHRASE);
  await dashboard(app);
  const [server] = await serverProcesses(dataDir);
  expect(server, "the server process").toBeDefined();
  killProcess(server!.pid);
  const page = await launcher(app);
  await expect(page.getByRole("heading", { name: "Test Bench could not start" })).toBeVisible();
  await expect(page.locator("#error-message")).toHaveText("Test Bench stopped unexpectedly.");
  await expect(page.locator("#error-advice")).toHaveText(/Restart Test Bench to continue/);
  await expect(page.locator("#error-retry")).toHaveText("Restart");
  expect(app.windows().some((window) => window.url().startsWith("http")), "the dashboard is gone").toBe(false);
  await page.locator("#error-retry").click();
  // Restart began a new start: it runs as the first launch did, with no passphrase. Where the computer has a keystore
  // (a Mac), that start meets a keystore with no key for the new data directory and ends with a different cause. Where it
  // has none (a CI container), the server says so and the launcher asks for the passphrase instead.
  await expect
    .poll(async () => (await page.getByRole("heading", { name: "Enter your passphrase" }).isVisible()) || (await page.locator("#error-retry").textContent()) === "Try again", {
      message: "the restart began a new start",
      timeout: 30_000,
    })
    .toBe(true);
  if (!(await page.getByRole("heading", { name: "Enter your passphrase" }).isVisible())) {
    await expect(page.locator("#error-message")).not.toHaveText("Test Bench stopped unexpectedly.");
    await expect(page.locator("#error-advice")).not.toHaveText(/Restart Test Bench to continue/);
  }
});

test("TB-045 A4: quitting shows the stopping screen while the server ends, and never the error screen", async () => {
  test.skip(WINDOWS, "a held stop needs SIGSTOP, which Windows has no equivalent of in a test");
  const { app, dataDir } = await launch(scratch);
  await dashboard(app);
  await stubDialogs(app, "confirm");
  // The quit ends so fast that the launcher window of the stopping screen opened and closed before the test could attach (the
  // heading was never seen, or `waitForEvent` never fired). A frozen server cannot answer the shutdown message, so the screen
  // stays until the server is released. The status question to it times out first (5 s), so the quit asks as in TB-030 F5;
  // the stub confirms.
  const [server] = await serverProcesses(dataDir);
  expect(server, "the server process").toBeDefined();
  process.kill(server!.pid, "SIGSTOP");
  const opened = app.waitForEvent("window", { timeout: 60_000 });
  const done = exitWithin(app, 120_000);
  try {
    await requestQuit(app);
    const page = await opened;
    await expect(page.getByRole("heading", { name: "Stopping Test Bench…" })).toBeVisible({ timeout: 20_000 });
    await expect(page.locator("#error")).toBeHidden();
  } finally {
    try {
      process.kill(server!.pid, "SIGCONT");
    } catch {
      // The shell's own stop ended it first (its grace has passed).
    }
  }
  await done;
});

test("AC14: a run written by `test-bench ingest` into the same data directory shows after a reload", async () => {
  const { app, dataDir } = await launch(scratch);
  const page = await dashboard(app);
  await api(page, "POST", "/projects", { name: "Shop" });
  const report = join(scratch, "junit.xml");
  writeFileSync(report, '<testsuite><testcase name="A01 checkout" time="1"/><testcase name="A02 refund"><failure message="500"/></testcase></testsuite>');
  const out = execFileSync(process.execPath, [CLI, "ingest", "--project", "shop", "--file", report, "--label", "Beside the app", "--data-dir", dataDir], { encoding: "utf8" });
  expect(out).toMatch(/2 results \(junit\), 1 failed/);
  await page.reload();
  await page.evaluate(() => (location.hash = "#/history"));
  await expect(page.getByRole("row", { name: /Beside the app/ })).toBeVisible();
});

test("AC17: a passphrase under 12 characters is refused and the prompt stays", async () => {
  const { app } = await launch(scratch, { passphrase: true });
  const page = await launcher(app);
  await expect(page.getByRole("heading", { name: "Enter your passphrase" })).toBeVisible();
  // The page's own check.
  await enterPassphrase(page, "too short");
  await expect(page.getByRole("alert").filter({ hasText: "at least 12 characters" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Enter your passphrase" })).toBeVisible();
  // TB-045 A3: the field is marked invalid, and the show toggle reveals and hides what was typed.
  await expect(page.getByLabel("Passphrase", { exact: true })).toHaveAttribute("aria-invalid", "true");
  await page.getByRole("button", { name: "Show", exact: true }).click();
  await expect(page.getByLabel("Passphrase", { exact: true })).toHaveAttribute("type", "text");
  await page.getByRole("button", { name: "Hide", exact: true }).click();
  await expect(page.getByLabel("Passphrase", { exact: true })).toHaveAttribute("type", "password");
  // The shell checks again: a page that skips its own check still gets the same answer.
  await page.evaluate(() => (window as unknown as { testBench: { submitPassphrase(value: string): void } }).testBench.submitPassphrase("short"));
  await expect(page.getByRole("alert").filter({ hasText: "at least 12 characters" })).toBeVisible();
  expect(app.windows().some((window) => window.url().startsWith("http")), "no dashboard before a valid passphrase").toBe(false);
  expect(await serverProcesses(join(scratch, "data")), "no server started with it").toEqual([]);
  // A valid one opens the dashboard.
  await enterPassphrase(page, PASSPHRASE);
  await dashboard(app);
});

test("AC18: a different passphrase on a passphrase-created data directory says it does not match and asks again", async () => {
  const first = await launch(scratch, { passphrase: true });
  await enterPassphrase(await launcher(first.app), PASSPHRASE);
  await dashboard(first.app);
  const done = exitWithin(first.app);
  await requestQuit(first.app);
  await done;

  const { app } = await launch(scratch, { passphrase: true });
  const page = await launcher(app);
  await enterPassphrase(page, "another long passphrase");
  await expect(page.getByRole("alert").filter({ hasText: "does not match this data directory" })).toBeVisible();
  await expect(page.getByLabel("Passphrase", { exact: true })).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByRole("heading", { name: "Enter your passphrase" })).toBeVisible();
  expect(app.windows().some((window) => window.url().startsWith("http"))).toBe(false);
  await enterPassphrase(page, PASSPHRASE);
  await dashboard(app);
});

test("AC19: the passphrase is in no command line, environment or file", async () => {
  const unique = "never-in-a-command-line-7731";
  const { app, dataDir, userData, output } = await launch(scratch, { passphrase: true });
  await enterPassphrase(await launcher(app), unique);
  await dashboard(app);
  const token = await sessionToken(app);
  const servers = await serverProcesses(dataDir);
  expect(servers.length).toBeGreaterThan(0);
  for (const server of servers) {
    expect(server.command, "server command line").not.toContain(unique);
    expect(server.command).toContain("--passphrase-stdin");
    const environment = await environmentOf(server.pid);
    // Windows offers no way to read another process's environment from a script; the server's is also cleared at start.
    if (environment !== null) expect(environment, "server environment").not.toContain(unique);
  }
  for (const item of await processes()) if (item.command.includes(unique)) throw new Error(`pid ${item.pid} has the passphrase on its command line`);
  expect(output.text).not.toContain(unique);

  const done = exitWithin(app);
  await requestQuit(app);
  await done;
  // TB-084 AC9: the shutdown and stop lines hold stage names and milliseconds only, never the folder, the passphrase or the token.
  const lines = await stopLines(output);
  expect(lines.some((line) => line.startsWith("[stop] ")), "a [stop] line").toBe(true);
  for (const line of lines) {
    expect(line).toMatch(/^\[(shutdown|stop)\] [a-z]+( [a-z]+)? \d+ ms$/);
    for (const secret of [dataDir, unique, token]) expect(line, "a secret in a shutdown or stop line").not.toContain(secret);
  }
  // No file under the profile or the data directory holds it (the vault stores a key check, never the passphrase).
  for (const file of await allFiles(userData, dataDir)) {
    if (statSync(file).size > 64 * 1024 * 1024) continue;
    expect((await readFile(file, "latin1")).includes(unique), file).toBe(false);
  }
});

for (const how of ["app", "window"] as const) {
  test(`AC24: quitting with nothing active (${how === "app" ? "application quit" : "window close"}) ends the server and frees the port before the app exits`, async () => {
    const { app, dataDir } = await launch(scratch);
    const page = await dashboard(app);
    const port = portOf(page.url());
    expect(await serverProcesses(dataDir)).toHaveLength(1);
    expect(await portFree(port)).toBe(false);
    const done = exitWithin(app);
    await requestQuit(app, how);
    // A confirmation here would be a defect: nothing is active, so the exit must not wait for an answer.
    await done;
    expect(await serverProcesses(dataDir), "the server process is gone").toEqual([]);
    expect(await portFree(port), "the port is free").toBe(true);
  });
}

for (const kind of ["run", "AI job"] as const) {
  test(`AC25-27: quitting with an active ${kind} asks first, declining keeps it, confirming ends it with its process tree`, async () => {
    test.setTimeout(240_000);
    const agents = join(scratch, "agents");
    cpSync(join(FIXTURES, "agents"), agents, { recursive: true });
    const { app, dataDir } = await launch(scratch, { agents });
    const page = await dashboard(app);
    await stubDialogs(app, "decline");

    let name: string;
    let alivePids: () => number[];
    let id: string;
    if (kind === "run") {
      const seed = await seedActiveRun(page, scratch, "Quit run");
      const tree = await activeTree(seed);
      name = seed.suiteName;
      id = seed.runId;
      alivePids = () => [tree.worker, tree.child].filter(alive);
      expect((await api(page, "GET", "/runs/" + id)).body.status).toBe("running");
    } else {
      const project = await api(page, "POST", "/projects", { name: "Quit job" });
      name = "Hold the quit test";
      const job = await api(page, "POST", `/projects/${project.body.id}/jobs`, {
        scenario: "cases-from-requirements",
        requirement: "3.1 Sum\n\nUsers sum two numbers.\n- Negative numbers are allowed.",
        title: name,
      });
      expect(job.status, JSON.stringify(job.body)).toBe(201);
      id = job.body.id;
      const script = join(agents, "text-agent.mjs");
      let pid = 0;
      await expect
        .poll(async () => (pid = (await processes()).find((item) => item.command.includes(script))?.pid ?? 0), { message: "the agent process to start", timeout: 60_000 })
        .toBeGreaterThan(0);
      track(pid);
      alivePids = () => [pid].filter(alive);
    }

    // Declined: the window stays and the work goes on.
    await requestQuit(app);
    await expect.poll(async () => (await dialogs(app)).length, { message: "the confirmation" }).toBe(1);
    expect(JSON.stringify((await dialogs(app))[0]), "the confirmation names what is active").toContain(name);
    expect(app.process().exitCode).toBeNull();
    expect(app.windows().length).toBeGreaterThan(0);
    expect(alivePids().length, "the work is still running").toBeGreaterThan(0);
    expect((await api(page, "GET", kind === "run" ? "/runs/" + id : "/jobs/" + id)).body.status).toBe("running");

    // Confirmed: the work ends and nothing of its tree is left.
    await stubDialogs(app, "confirm");
    const done = exitWithin(app, 90_000);
    await requestQuit(app);
    await done;
    expect(await serverProcesses(dataDir)).toEqual([]);
    await expect.poll(alivePids, { message: "no process of the tree is left", timeout: 20_000 }).toEqual([]);
    if (kind === "run") expect(query<{ status: string }>(dataDir, "SELECT status FROM runs WHERE id = ?", id)[0]?.status).toBe("cancelled");
    else expect(query<{ status: string }>(dataDir, "SELECT status FROM agent_jobs WHERE id = ?", id)[0]?.status).not.toBe("running");
  });
}

test("AC28: after the app and server were killed during a run, the next start works and the run shows server-restarted", async () => {
  test.setTimeout(240_000);
  // A memory key does not survive a restart; a passphrase does.
  const first = await launch(scratch, { passphrase: true });
  await enterPassphrase(await launcher(first.app), PASSPHRASE);
  const page = await dashboard(first.app);
  const seed = await seedActiveRun(page, scratch, "Killed run");
  const tree = await activeTree(seed);

  const servers = await serverProcesses(first.dataDir);
  expect(servers).toHaveLength(1);
  const appPid = first.app.process().pid!;
  // The server first and alone, and gone before anything else ends: the app then has no server to stop gracefully (it only shows
  // its error screen), and the run's suite process, which the server would see end and record, is still alive.
  killProcess(servers[0]!.pid);
  await expect.poll(() => alive(servers[0]!.pid), { message: "the server to be gone" }).toBe(false);
  // The app survives the server's death and says so: it shows its error screen instead of quitting by itself
  // (destroying the last window before the launcher is shown would end the app).
  const stopped = await launcher(first.app);
  await expect(stopped.locator("#error-message")).toContainText("Test Bench stopped unexpectedly");
  expect(alive(appPid), "the app is still running").toBe(true);
  killTree(appPid);
  await exitWithin(first.app);
  killTree(tree.worker);
  killTree(tree.child);
  await expect.poll(async () => (await serverProcesses(first.dataDir)).length, { message: "the server to be gone" }).toBe(0);
  expect(query<{ status: string }>(first.dataDir, "SELECT status FROM runs WHERE id = ?", seed.runId)[0]?.status, "the kill left the run unfinished").toBe("running");

  const again = await launch(scratch, { passphrase: true });
  await enterPassphrase(await launcher(again.app), PASSPHRASE);
  const restarted = await dashboard(again.app);
  const run = await api(restarted, "GET", "/runs/" + seed.runId);
  expect(run.body.status).toBe("error");
  expect(query<{ error_code: string }>(again.dataDir, "SELECT error_code FROM runs WHERE id = ?", seed.runId)[0]?.error_code).toBe("server-restarted");
});

test("AC31: exports are saved under the name the server gave", async () => {
  test.setTimeout(240_000);
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  const project = await api(page, "POST", "/projects", { name: "Exports" });
  const repository = await api(page, "POST", `/projects/${project.body.id}/repositories`, { name: "sample", location: SAMPLE });
  const suite = await api(page, "POST", `/projects/${project.body.id}/suites`, { name: "Unit", kind: "vitest", repositoryId: repository.body.id });
  const run = await api(page, "POST", `/suites/${suite.body.id}/runs`, {});
  expect(run.status, JSON.stringify(run.body)).toBe(201);
  await expect.poll(async () => (await api(page, "GET", "/runs/" + run.body.id)).body.status, { timeout: 120_000 }).toMatch(/^(passed|failed)$/);

  // Downloads go to a folder of this test; a save dialog, if the shell shows one, is answered with the offered name there.
  const downloads = join(scratch, "downloads");
  mkdirSync(downloads);
  await app.evaluate(({ app, dialog }, dir) => {
    app.setPath("downloads", dir);
    const answer = (...args: any[]) => ({ canceled: false, filePath: dir + "/" + String(args[args.length - 1]?.defaultPath ?? "download").split(/[\\/]/).pop() });
    (dialog as any).showSaveDialog = async (...args: any[]) => answer(...args);
    (dialog as any).showSaveDialogSync = (...args: any[]) => answer(...args).filePath;
  }, downloads);

  // HTML through the dialog, as a person does.
  await page.evaluate((id) => (location.hash = "#/runs/" + id), run.body.id as string);
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Export report…" }).click();
  await page.getByRole("dialog", { name: "Export test run report" }).getByRole("button", { name: "Download HTML" }).click();
  await expect.poll(() => readdir(downloads), { message: "the HTML report", timeout: 30_000 }).toEqual([expect.stringMatching(/^RUN-.+-report\.html$/)]);

  // The other formats, the way the export dialog saves them: fetch, blob, a link with a download name.
  // A run report has no Word version (400); the gate report of the project does.
  const sources = {
    csv: `/api/v1/runs/${run.body.id}/report?format=csv`,
    json: `/api/v1/runs/${run.body.id}/report?format=json`,
    xlsx: `/api/v1/runs/${run.body.id}/report?format=xlsx`,
    docx: `/api/v1/projects/${project.body.id}/reports/gate?format=docx`,
  };
  for (const [format, url] of Object.entries(sources)) {
    const name = await page.evaluate(
      async (url) => {
        const reply = await fetch(url);
        const given = /filename="([^"]+)"/.exec(reply.headers.get("content-disposition") ?? "")?.[1] ?? "";
        const link = Object.assign(document.createElement("a"), { href: URL.createObjectURL(await reply.blob()), download: given });
        link.click();
        return given;
      },
      url,
    );
    expect(name, `the server names the ${format} file`).toMatch(new RegExp(`\\.${format}$`));
    await expect.poll(() => readdir(downloads), { message: `the ${format} file`, timeout: 30_000 }).toContain(name);
    // The file is listed before its bytes are written, so the size is polled too.
    await expect.poll(() => { try { return statSync(join(downloads, name)).size; } catch { return 0; } }, { message: `the ${format} file has content`, timeout: 30_000 }).toBeGreaterThan(0);
  }
});

/**
 * Clicks a link on the page with the mouse, as a person does (a script click may be treated as a popup). The shell may refuse
 * the navigation and the browser aborts it; Playwright never sees it end, so `locator.click` and locator assertions on this
 * page wait for it forever. The mouse is used instead (no wait) and the caller asserts what the shell did.
 */
async function clickLink(page: import("@playwright/test").Page, href: string, target?: string) {
  await page.evaluate(
    ({ href, target }) => {
      document.getElementById("e2e-link")?.remove();
      const link = Object.assign(document.createElement("a"), { id: "e2e-link", href, textContent: "e2e link" });
      if (target) {
        link.target = target;
        link.rel = "noreferrer noopener";
      }
      link.style.cssText = "position:fixed;top:0;left:0;z-index:2147483647;padding:20px;background:#fff;color:#000";
      document.body.append(link);
    },
    { href, target },
  );
  await page.mouse.click(10, 10);
  await page.evaluate(() => document.getElementById("e2e-link")?.remove());
}

/** Stands in for the system browser: records what the shell asked it to open. */
async function stubExternal(app: Session["app"]) {
  await app.evaluate(({ shell }) => {
    (globalThis as any).__opened = [];
    (shell as any).openExternal = async (url: string) => void (globalThis as any).__opened.push(url);
  });
  return () => app.evaluate(() => (globalThis as any).__opened as string[]);
}

test("AC32: an https link opens in the system browser and the window stays on the dashboard", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  const opened = await stubExternal(app);
  const before = { url: page.url(), windows: app.windows().length };
  await clickLink(page, "https://tracker.example.test/ISSUE-42", "_blank");
  await expect.poll(opened).toEqual(["https://tracker.example.test/ISSUE-42"]);
  expect(page.url()).toBe(before.url);
  expect(app.windows().length, "no new window").toBe(before.windows);
  await expect(page.locator("main h1:visible")).toHaveCount(1);
});

test("AC33: file:, javascript: and an app scheme open nothing", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  const opened = await stubExternal(app);
  const before = { url: page.url(), windows: app.windows().length };
  const file = WINDOWS ? "file:///C:/Windows/win.ini" : "file:///etc/hosts";
  for (const href of [file, "javascript:void(0)", "tbtest-app://open/thing"]) {
    await clickLink(page, href, "_blank");
    await clickLink(page, href);
  }
  // Events are handled in order: once this one is recorded, every earlier one has been decided.
  await clickLink(page, "https://control.example.test/after", "_blank");
  await expect.poll(opened).toEqual(["https://control.example.test/after"]);
  expect(page.url()).toBe(before.url);
  expect(app.windows().length).toBe(before.windows);
});

test("AC34: navigating to another origin is refused in the window; an http(s) target opens in the system browser", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  const opened = await stubExternal(app);
  const before = page.url();
  const sibling = `http://127.0.0.1:${portOf(before) + 1}/`;
  await page.evaluate(() => (location.href = "https://elsewhere.example.test/away"));
  await clickLink(page, sibling);
  await clickLink(page, "https://link.example.test/plain");
  await expect.poll(async () => [...(await opened())].sort()).toEqual(["https://elsewhere.example.test/away", sibling, "https://link.example.test/plain"].sort());
  expect(page.url(), "the window did not leave the dashboard").toBe(before);
  // Not a locator: it would wait for the refused navigation (see clickLink).
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll("main h1")].filter((h) => h.getClientRects().length > 0).length)).toBe(1);
});

test("AC35: the dashboard page has no require, process or bridge", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  expect(
    await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      return [typeof require, typeof process, typeof module, typeof w.testBench, typeof w.electron];
    }),
  ).toEqual(["undefined", "undefined", "undefined", "undefined", "undefined"]);
});

test("AC35: the dashboard may write to the clipboard (Copy buttons) and is refused every other permission", async () => {
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  // The system clipboard is shared with the person running the test: put back what was there.
  const before = await app.evaluate(({ clipboard }) => clipboard.readText());
  const text = "tb-copy-" + basename(scratch);
  try {
    // A page may write the clipboard only while it has focus.
    await expect.poll(() => page.evaluate(() => document.hasFocus()), { message: "the dashboard page has focus" }).toBe(true);
    const asked = await page.evaluate(async (text) => {
      const reply: Record<string, string> = {};
      await navigator.clipboard.writeText(text).then(
        () => (reply.clipboard = "written"),
        (error) => (reply.clipboard = `${error.name}: ${error.message}`),
      );
      reply.notifications = await Notification.requestPermission();
      reply.geolocation = await new Promise<string>((done) =>
        navigator.geolocation.getCurrentPosition(
          () => done("granted"),
          (error) => done(error.code === error.PERMISSION_DENIED ? "denied" : `error ${error.code}`),
          { timeout: 20_000 },
        ),
      );
      reply.queried = (await Promise.all(["notifications", "geolocation", "camera", "microphone"].map((name) => navigator.permissions.query({ name: name as PermissionName }).then((status) => status.state, () => "unknown")))).join();
      return reply;
    }, text);
    expect(asked.clipboard, "the Copy buttons work").toBe("written");
    expect(await app.evaluate(({ clipboard }) => clipboard.readText()), "the text reached the system clipboard").toBe(text);
    expect(asked.notifications, "notifications are refused").toBe("denied");
    expect(asked.geolocation, "location is refused").toBe("denied");
    expect(asked.queried, "notifications, location, camera and microphone are not granted").not.toContain("granted");
  } finally {
    await app.evaluate(({ clipboard }, saved) => clipboard.writeText(saved), before).catch(() => undefined);
  }
});

// Data directory, runs and environment: criteria 2, 11, 13, 20-22 (23 is a unit test in src/logic.test.ts and MANUAL.md: the shell reads the login shell's PATH only when packaged). A test that starts the app on `defaultDataDir()` gives it a
// scratch home (`homeEnv`), so no test touches the real one; the server and the CLI see the same home, as they do for a user.
const RUN_DONE = /^(passed|failed|error|cancelled)$/;

/** Waits until a run has an end status; returns the run. */
async function finished(page: import("@playwright/test").Page, runId: string, timeout = 120_000) {
  let run: any;
  await expect.poll(async () => (run = (await api(page, "GET", "/runs/" + runId)).body).status, { message: "the run to end", timeout }).toMatch(RUN_DONE);
  return run;
}

/** Creates a project, a repository at `location` and a Vitest suite; starts a run. */
async function startSuiteRun(page: import("@playwright/test").Page, name: string, location: string, env: Record<string, string> = {}) {
  const project = await api(page, "POST", "/projects", { name });
  const repository = await api(page, "POST", `/projects/${project.body.id}/repositories`, { name: "repo", location });
  expect(repository.status, JSON.stringify(repository.body)).toBe(201);
  const suite = await api(page, "POST", `/projects/${project.body.id}/suites`, { name: "Suite " + name, kind: "vitest", repositoryId: repository.body.id, env });
  expect(suite.status, JSON.stringify(suite.body)).toBe(201);
  const run = await api(page, "POST", `/suites/${suite.body.id}/runs`, {});
  expect(run.status, JSON.stringify(run.body)).toBe(201);
  return run.body.id as string;
}

test("AC2: the first start creates defaultDataDir() owner-only and the server uses it", async () => {
  // The shell starts the server in the user's home folder, so it must exist; the data directory below it must not.
  mkdirSync(join(scratch, "home"));
  const env = homeEnv(join(scratch, "home"));
  const expected = defaultDataDirFor(appEnv(env));
  expect(existsSync(expected), "no data directory before the first start").toBe(false);
  const session = await launch(scratch, { defaultDataDir: true, env });
  expect(session.dataDir).toBe(expected);
  const page = await dashboard(session.app);
  expect(await api(page, "GET", "/projects")).toEqual({ status: 200, body: [] });
  expect(existsSync(join(expected, "bench.db")), "the server's database is in the default directory").toBe(true);
  if (!WINDOWS) {
    const details = statSync(expected);
    expect(details.mode & 0o777, "mode 700").toBe(0o700);
    expect(details.uid, "owned by this user").toBe(process.getuid!());
  }
  // prepareDataDir is the rule the server applies (an ACL check on Windows): it accepts this directory as it is.
  runCore(appEnv(env), "await core.prepareDataDir(process.argv[1]);", expected);
});

test("AC11: a data directory made by `test-bench start` lists its projects, cases and runs", async () => {
  const env = appEnv(homeEnv(join(scratch, "home")));
  // What `pnpm start` leaves behind: a project and a case written through the core package, a run ingested by the CLI.
  const dataDir = runCore(
    env,
    `const dir = await core.prepareDataDir(core.defaultDataDir());
     const db = core.openDb(dir);
     const project = core.createProject(db, { name: "Shared" });
     core.createCase(db, project.id, { key: "S01", title: "Shared case", steps: [{ action: "open", expected: "shown" }] });
     db.close();
     process.stdout.write(dir);`,
  );
  const report = join(scratch, "junit.xml");
  writeFileSync(report, '<testsuite><testcase name="S01 shared" time="1"/></testsuite>');
  execFileSync(process.execPath, [CLI, "ingest", "--project", "shared", "--file", report, "--label", "From pnpm start", "--data-dir", dataDir], { env });

  const { app } = await launch(scratch, { defaultDataDir: true, env: homeEnv(join(scratch, "home")) });
  const page = await dashboard(app);
  const projects = (await api(page, "GET", "/projects")).body as Array<{ id: string; name: string }>;
  expect(projects.map((project) => project.name)).toEqual(["Shared"]);
  const cases = (await api(page, "GET", `/projects/${projects[0]!.id}/cases`)).body as Array<{ key: string }>;
  expect(cases.map((item) => item.key)).toEqual(["S01"]);
  const runs = (await api(page, "GET", `/runs?projectId=${projects[0]!.id}`)).body.items as Array<{ label: string }>;
  expect(runs.map((run) => run.label)).toEqual(["From pnpm start"]);
});

test("AC13: a data directory at an older schema is migrated and a backup is written under backups/", async () => {
  const env = homeEnv(join(scratch, "home"));
  // Schema 1 (the first migration only) with one project, as an old install left it.
  const seeded = JSON.parse(
    runCore(
      appEnv(env),
      `const dir = await core.prepareDataDir(core.defaultDataDir());
       const db = new DatabaseSync(dir + "/bench.db");
       db.exec(core.MIGRATIONS[0]);
       db.exec("INSERT INTO projects (id, name, created_at, updated_at) VALUES ('11111111-1111-4111-8111-111111111111', 'Old project', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')");
       db.exec("PRAGMA user_version = 1");
       db.close();
       process.stdout.write(JSON.stringify({ dir, latest: core.MIGRATIONS.length }));`,
    ),
  ) as { dir: string; latest: number };
  expect(seeded.latest, "the test needs a migration to run").toBeGreaterThan(1);

  const { app, dataDir } = await launch(scratch, { defaultDataDir: true, env });
  expect(dataDir).toBe(seeded.dir);
  const page = await dashboard(app);
  expect(((await api(page, "GET", "/projects")).body as Array<{ name: string }>).map((project) => project.name)).toEqual(["Old project"]);
  expect(query<{ user_version: number }>(dataDir, "PRAGMA user_version")[0]!.user_version, "migrated to the newest schema").toBe(seeded.latest);

  const backups = await readdir(join(dataDir, "backups"));
  expect(backups).toHaveLength(1);
  expect(backups[0]).toMatch(/^bench\.db\.v1-\d{14}\.bak$/);
  // The backup is the database as it was before the migration: schema 1, the project in it.
  const copy = runCore(
    appEnv(env),
    `const db = new DatabaseSync(process.argv[1], { readOnly: true });
     process.stdout.write(JSON.stringify({ version: db.prepare("PRAGMA user_version").get().user_version, projects: db.prepare("SELECT name FROM projects").all().map((row) => row.name) }));`,
    join(dataDir, "backups", backups[0]!),
  );
  expect(JSON.parse(copy)).toEqual({ version: 1, projects: ["Old project"] });
});

test("AC20: a Vitest run in a project with its own node_modules ends with the results `vitest run` gives", async () => {
  test.setTimeout(240_000);
  // The same suite run directly with Node, as `pnpm start` would run it: one failing test on request (SAMPLE_FAIL).
  const outputFile = join(scratch, "direct.json");
  const direct = spawnSync(process.execPath, [join(SAMPLE, "node_modules", "vitest", "vitest.mjs"), "run", "--reporter=json", `--outputFile=${outputFile}`], {
    cwd: SAMPLE,
    env: { ...appEnv(), SAMPLE_FAIL: "1" },
    encoding: "utf8",
  });
  const byCase = (rows: Array<{ title: string; status: string }>) =>
    Object.fromEntries(rows.map((row) => [/[A-Z]+\d+/.exec(row.title)?.[0] ?? row.title, row.status]));
  const expected = byCase(JSON.parse(readFileSync(outputFile, "utf8")).testResults.flatMap((file: any) => file.assertionResults));
  expect(Object.keys(expected).length, direct.stdout + direct.stderr).toBeGreaterThan(3);
  expect(Object.values(expected)).toContain("failed");

  const { app } = await launch(scratch);
  const page = await dashboard(app);
  const runId = await startSuiteRun(page, "Own modules", SAMPLE, { SAMPLE_FAIL: "1" });
  const run = await finished(page, runId);
  expect(run.status).toBe("failed");
  const results = (await api(page, "GET", `/runs/${runId}/results?limit=500`)).body.items as Array<{ title: string; status: string }>;
  expect(byCase(results)).toEqual(expected);
});

test("AC21: a project without the test tool ends the run with tool-not-installed", async () => {
  const repository = join(scratch, "no-tool");
  mkdirSync(repository);
  writeFileSync(join(repository, "package.json"), '{"name":"no-tool","private":true,"type":"module"}');
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  const run = await finished(page, await startSuiteRun(page, "No tool", repository), 60_000);
  expect(run.status).toBe("error");
  expect(run.errorCode).toBe("tool-not-installed");
});

test("AC22: an active run opens no window and its suite processes run on plain Node 24.15 or newer, not on the app", async () => {
  test.setTimeout(240_000);
  const { app } = await launch(scratch);
  const page = await dashboard(app);
  const windows = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
  const before = await windows();
  const seed = await seedActiveRun(page, scratch, "Plain node");
  const tree = await activeTree(seed);
  expect((await api(page, "GET", "/runs/" + seed.runId)).body.status).toBe("running");
  for (const pid of [tree.worker, tree.child]) {
    const program = await executableOf(pid);
    // The app's own binary would open a window (a Dock or taskbar icon) for every suite process.
    expect(program.toLowerCase(), "the suite process is not the app's binary").not.toBe(ELECTRON.toLowerCase());
    expect(basename(program).toLowerCase(), program).toMatch(/^node(\.exe)?$/);
    const [major, minor] = /^v(\d+)\.(\d+)/.exec(execFileSync(program, ["--version"], { encoding: "utf8" }))!.slice(1).map(Number) as [number, number];
    expect(major > 24 || (major === 24 && minor >= 15), `Node ${major}.${minor} runs the suite`).toBe(true);
  }
  expect(await windows(), "the run opened no window").toBe(before);
  await api(page, "POST", `/runs/${seed.runId}/cancel`);
});
