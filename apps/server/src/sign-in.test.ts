import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createEnvironment, createProject, InputError, openDb, prepareDataDir, setTestAccount, type TestAccount } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import type { ApiContext } from "./api.ts";
import { findBrowser } from "@test-bench/reports";
import { HttpError } from "./http.ts";
import { connect, createServer as createNetServer } from "node:net";
import {
  checkSignIn,
  claimed,
  type Drive,
  drive,
  findPids,
  killPid,
  originProxy,
  pidsFromLines,
  pidsFromPs,
  powershellSearch,
  removeRun,
  type Runner,
  SIGN_IN_GRACE,
  SIGN_IN_LIMITS,
  sweepSignIn,
} from "./sign-in.ts";

// TB-054a: the sign-in check's run folder, claim, sweep and stop, with fake drives; one test drives a real browser.

// Random: the sweep tests kill by it across the machine, while other test files run.
const TOKEN = randomBytes(8).toString("hex");
const POSIX = process.platform !== "win32";

async function dataDir(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "tb-sign-in-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const entries = (dir: string) => readdir(dir).catch(() => []);

/** A detached process whose arguments hold `path`, as a browser's `--user-data-dir` does. */
function holder(t: TestContext, path: string) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", "--user-data-dir=" + path], { detached: true, stdio: "ignore" });
  t.after(() => void child.kill("SIGKILL"));
  const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return { child, ended };
}

/** A copy of the module of its own: a stop is for the life of the module, so each test that stops takes a fresh one. */
let copies = 0;
const fresh = async () => (await import(`./sign-in.ts?copy=${++copies}`)) as typeof import("./sign-in.ts");

const within = <T>(promise: Promise<T>, ms: number, what: string) =>
  Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(what)), ms).unref())]);

test("pidsFromPs keeps the pids whose arguments hold a token, and nothing else", () => {
  const ps = [
    "    1 /sbin/launchd",
    `  412 /Applications/Chrome --user-data-dir=/data/sign-in/${TOKEN}/a --remote-debugging-pipe`,
    ` 4130 /Applications/Chrome Helper --type=renderer --user-data-dir=/data/sign-in/${TOKEN}/b`,
    "  777 /bin/sh -c sleep 5",
    "",
    "garbage line",
  ].join("\n");
  assert.deepEqual(pidsFromPs(ps, [TOKEN]), [412, 4130]);
  assert.deepEqual(pidsFromPs(ps, ["fedcba9876543210"]), []);
});

test("pidsFromLines reads one pid per line, CRLF included, and skips anything else", () => {
  assert.deepEqual(pidsFromLines("1234\r\n 56 \r\n\r\nWARNING: x\r\n78"), [1234, 56, 78]);
  assert.deepEqual(pidsFromLines(""), []);
});

test("the PowerShell search names every token and leaves out its own process", () => {
  const script = powershellSearch([TOKEN, "fedcba9876543210"]);
  assert.match(script, /\$_\.ProcessId -ne \$PID/);
  assert.match(script, new RegExp(`-like '\\*${TOKEN}\\*' -or \\$_\\.CommandLine -like '\\*fedcba9876543210\\*'`));
});

test("Windows: the process search runs the System32 PowerShell with the search, and each kill runs taskkill on the pid's tree", async (t) => {
  const saved = process.env.SystemRoot;
  t.after(() => (saved === undefined ? delete process.env.SystemRoot : (process.env.SystemRoot = saved)));
  process.env.SystemRoot = "C:\\Windows";
  const calls: Array<[string, string[]]> = [];
  const run: Runner = async (file, args) => (calls.push([file, args]), "4321\r\n\r\n77\r\n");
  assert.deepEqual(await findPids([TOKEN], run, "win32"), [4321, 77]);
  assert.deepEqual(calls, [["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", powershellSearch([TOKEN])]]]);
  calls.length = 0;
  await killPid(4321, run, "win32");
  assert.deepEqual(calls, [["C:\\Windows\\System32\\taskkill.exe", ["/PID", "4321", "/T", "/F"]]]);
  // A failing taskkill (the process is already gone) is not an error.
  await killPid(4321, () => Promise.reject(new Error("not found")), "win32");
  // Never a token that is not 16 hex characters, never pid 0, 1 or this process.
  calls.length = 0;
  assert.deepEqual(await findPids(["x' -or 1 -eq 1 -or '"], run, "win32"), []);
  for (const pid of [0, 1, process.pid, Number.NaN]) await killPid(pid, run, "win32");
  assert.deepEqual(calls, []);
});

test("a run folder is removed with retries (Windows keeps a dying browser's files open a moment), and a removal that still fails answers false", async (t) => {
  const dir = await dataDir(t);
  const options: unknown[] = [];
  assert.equal(await removeRun(join(dir, "x"), (async (_: unknown, given: unknown) => void options.push(given)) as unknown as typeof rm), true);
  assert.deepEqual(options, [{ recursive: true, force: true, maxRetries: 5, retryDelay: 300 }]);
  assert.equal(await removeRun(join(dir, "x"), (() => Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" }))) as unknown as typeof rm), false);
});

test("proxy: forwards and tunnels only to the host:port of a listed origin; anything else answers 403 and opens no connection; garbage does not stop it", async (t) => {
  const reached: string[] = [];
  const target = createServer((request, response) => (reached.push("allowed " + request.url), response.end("ok")));
  const other = createServer((request, response) => (reached.push("other " + request.url), response.end("no")));
  let otherConnections = 0;
  other.on("connection", () => otherConnections++);
  const port = await listen(target);
  const otherPort = await listen(other);
  // A listed server whose answer Node cannot pass on (status 099).
  const odd = createNetServer((socket) => socket.on("error", () => undefined).end("HTTP/1.1 099 x\r\n\r\n"));
  await new Promise<void>((resolve) => odd.listen(0, "127.0.0.1", resolve));
  const oddPort = (odd.address() as { port: number }).port;
  t.after(() => (target.close(), other.close(), odd.close()));
  const proxy = await originProxy([`http://127.0.0.1:${port}`, `http://127.0.0.1:${oddPort}`, "https://example.test", "not a url"]);
  t.after(() => proxy.close());
  const proxyPort = Number(new URL(proxy.server).port);
  /** One raw exchange with the proxy: what it answers before closing, or 2 s of it. */
  const raw = (text: string) =>
    new Promise<string>((resolve) => {
      const socket = connect(proxyPort, "127.0.0.1", () => socket.write(text));
      let answer = "";
      socket.on("data", (chunk) => (answer += chunk));
      socket.on("error", () => undefined);
      socket.on("close", () => resolve(answer));
      setTimeout(() => (socket.destroy(), resolve(answer)), 2000).unref();
    });
  assert.match(await raw(`GET http://127.0.0.1:${port}/in?q=1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`), /^HTTP\/1\.1 200[\s\S]*ok$/);
  assert.match(await raw(`GET http://127.0.0.1:${otherPort}/out HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`), /^HTTP\/1\.1 403/);
  assert.match(await raw(`CONNECT 127.0.0.1:${otherPort} HTTP/1.1\r\nHost: 127.0.0.1:${otherPort}\r\n\r\n`), /^HTTP\/1\.1 403/);
  assert.match(await raw("CONNECT accounts.example:443 HTTP/1.1\r\nHost: accounts.example:443\r\n\r\n"), /^HTTP\/1\.1 403/);
  assert.match(await raw(`GET /relative HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`), /^HTTP\/1\.1 403/);
  await raw("\u0000garbage\r\n\r\n");
  assert.equal(await raw(`GET http://127.0.0.1:${oddPort}/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`), "", "an answer it cannot pass on closes the connection");
  // A tunnel to the listed host:port carries the bytes both ways.
  assert.match(await raw(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\nGET /tunnel HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`), /^HTTP\/1\.1 200 Connection Established\r\n\r\nHTTP\/1\.1 200[\s\S]*ok$/);
  assert.deepEqual(reached, ["allowed /in?q=1", "allowed /tunnel"]);
  assert.equal(otherConnections, 0, "nothing off the list was even connected to");
  // Closed: no new connection is accepted.
  proxy.close();
  assert.equal(await raw(`GET http://127.0.0.1:${port}/late HTTP/1.1\r\nHost: x\r\n\r\n`), "");
});

test("sweep: no sign-in folder, or an empty one, runs no process search", async (t) => {
  const dir = await dataDir(t);
  const searched: string[][] = [];
  const find = async (tokens: string[]) => (searched.push(tokens), []);
  await sweepSignIn(dir, find);
  await mkdir(join(dir, "sign-in"));
  await sweepSignIn(dir, find);
  assert.deepEqual(searched, []);
});

test("sweep: a name that is not 16 hex characters never reaches the search and is kept; a token folder is removed", async (t) => {
  const dir = await dataDir(t);
  // No upper-case variant of the token: on a case-insensitive disk it is the token's own folder.
  const names = ["not-a-token", "G" + TOKEN.slice(1), TOKEN.slice(1), "x'; Stop-Computer; '", TOKEN];
  for (const name of names) await mkdir(join(dir, "sign-in", name), { recursive: true });
  const searched: string[][] = [];
  await sweepSignIn(dir, async (tokens) => (searched.push(tokens), []));
  assert.deepEqual(searched, [[TOKEN]]);
  assert.deepEqual((await entries(join(dir, "sign-in"))).sort(), names.filter((name) => name !== TOKEN).sort());
});

test("sweep: a failing search still removes the folder, and never throws", async (t) => {
  const dir = await dataDir(t);
  await mkdir(join(dir, "sign-in", TOKEN), { recursive: true });
  await sweepSignIn(dir, () => Promise.reject(new Error("powershell blocked")));
  assert.deepEqual(await entries(join(dir, "sign-in")), []);
});

test("sweep (POSIX): the process holding the token is killed, a bystander lives, then the folder goes", { skip: !POSIX && "ps and process groups are POSIX" }, async (t) => {
  const dir = await dataDir(t);
  const run = join(dir, "sign-in", TOKEN);
  await mkdir(run, { recursive: true });
  const orphan = holder(t, join(run, "a"));
  const bystander = holder(t, join(dir, "elsewhere", "a"));
  let bystanderEnded = false;
  void bystander.ended.then(() => (bystanderEnded = true));
  await new Promise((resolve) => setTimeout(resolve, 200));
  await sweepSignIn(dir);
  await within(orphan.ended, 5000, "the process holding the token still runs");
  assert.equal(existsSync(run), false);
  assert.equal(bystanderEnded, false, "a process without the token is left alone");
});

test("sweep (POSIX): a folder that cannot be removed writes one line with the token only, and the start goes on", { skip: (!POSIX || process.getuid?.() === 0) && "needs POSIX permissions as a normal user" }, async (t) => {
  const dir = await dataDir(t);
  const root = join(dir, "sign-in");
  await mkdir(join(root, TOKEN, "a"), { recursive: true });
  await chmod(root, 0o500);
  const lines: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string) => (lines.push(String(chunk)), true)) as typeof process.stderr.write;
  try {
    await sweepSignIn(dir, async () => []);
  } finally {
    process.stderr.write = write;
    await chmod(root, 0o700);
  }
  assert.deepEqual(lines, [`sign-in: leftover run folder kept ${TOKEN}\n`]);
  assert.equal(existsSync(join(root, TOKEN)), true);
});

test("check: the run folder exists, owner-only, before the drive starts, and is gone only after it ended", async (t) => {
  const dir = await dataDir(t);
  const seen: string[] = [];
  let folder = "";
  const fake: Drive = async (run) => {
    folder = run;
    seen.push("drive");
    assert.match(run, /[\\/]sign-in[\\/][0-9a-f]{16}$/);
    assert.equal((await stat(run)).isDirectory(), true);
    if (POSIX) {
      assert.equal((await stat(run)).mode & 0o777, 0o700);
      assert.equal((await stat(join(dir, "sign-in"))).mode & 0o777, 0o700);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(existsSync(run), true, "still there while the browsers close");
    seen.push("closed");
    return { outcome: { signedIn: true }, closed: true };
  };
  assert.deepEqual(await claimed(dir, async () => fake), { signedIn: true });
  assert.deepEqual(seen, ["drive", "closed"]);
  assert.equal(existsSync(folder), false);
  assert.deepEqual(await entries(join(dir, "sign-in")), []);
});

test("check: a second check while one runs gets 409 check-running; the slot is free again afterwards", async (t) => {
  const dir = await dataDir(t);
  let finish!: () => void;
  const slow: Drive = () => new Promise((resolve) => (finish = () => resolve({ outcome: { signedIn: true }, closed: true })));
  const first = claimed(dir, async () => slow);
  await assert.rejects(claimed(dir, async () => slow), (error: unknown) => error instanceof HttpError && error.status === 409 && error.message === "check-running");
  await new Promise((resolve) => setTimeout(resolve, 20));
  finish();
  assert.deepEqual(await first, { signedIn: true });
  assert.deepEqual(await claimed(dir, async () => async () => ({ outcome: { signedIn: false, code: "marker-not-found" }, closed: true })), {
    signedIn: false,
    code: "marker-not-found",
  });
});

test("check: every ending releases the slot and leaves no run folder", async (t) => {
  const dir = await dataDir(t);
  const free = () => claimed(dir, async () => async () => ({ outcome: { signedIn: true }, closed: true }));
  // A refusal before the folder (browser-missing) is rethrown and makes no folder.
  await assert.rejects(
    claimed(dir, async () => {
      throw new HttpError(409, "browser-missing");
    }),
    /browser-missing/,
  );
  assert.deepEqual(await entries(join(dir, "sign-in")), []);
  assert.deepEqual(await free(), { signedIn: true });
  // A drive that throws answers browser-failed.
  assert.deepEqual(await claimed(dir, async () => () => Promise.reject(new Error("boom"))), { signedIn: false, code: "browser-failed" });
  assert.deepEqual(await entries(join(dir, "sign-in")), []);
  assert.deepEqual(await free(), { signedIn: true });
  // The overall timer aborts the drive and answers timeout.
  const saved = { ...SIGN_IN_LIMITS };
  t.after(() => void Object.assign(SIGN_IN_LIMITS, saved));
  SIGN_IN_LIMITS.totalMs = 50;
  const waits: Drive = (_, signal) =>
    new Promise((resolve) => signal.addEventListener("abort", () => resolve({ outcome: { signedIn: false, code: "marker-not-found" }, closed: true })));
  assert.deepEqual(await claimed(dir, async () => waits), { signedIn: false, code: "timeout" });
  assert.deepEqual(await entries(join(dir, "sign-in")), []);
  Object.assign(SIGN_IN_LIMITS, saved);
  assert.deepEqual(await free(), { signedIn: true });
});

test("stop: a stop while the browser is being found ends the check without a run folder", async (t) => {
  const dir = await dataDir(t);
  const { claimed, stopSignIn } = await fresh();
  let found!: () => void;
  const check = claimed(dir, () => new Promise<Drive>((resolve) => (found = () => resolve(async () => assert.fail("no drive after a stop")))));
  const stopped = stopSignIn();
  found();
  assert.equal(await stopped, true);
  assert.deepEqual(await check, { signedIn: false, code: "browser-failed" });
  assert.deepEqual(await entries(join(dir, "sign-in")), []);
});

test("stop: ends the running check, waits for its folder, and is a no-op when none runs", async (t) => {
  const dir = await dataDir(t);
  assert.equal(await (await fresh()).stopSignIn(), false);
  const { claimed, stopSignIn } = await fresh();
  let folder = "";
  const waits: Drive = (run, signal) => {
    folder = run;
    return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ outcome: { signedIn: false, code: "marker-not-found" }, closed: true })));
  };
  const check = claimed(dir, async () => waits);
  while (!folder) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(await stopSignIn(), true);
  assert.equal(existsSync(folder), false, "the folder is gone when stop resolves");
  assert.deepEqual(await check, { signedIn: false, code: "browser-failed" });
});

test("stop: once the server stops, no check starts again (409 check-running), and nothing is prepared", async (t) => {
  const dir = await dataDir(t);
  const { claimed, stopSignIn } = await fresh();
  assert.equal(await stopSignIn(), false);
  let prepared = false;
  await assert.rejects(
    claimed(dir, async () => ((prepared = true), async () => ({ outcome: { signedIn: true }, closed: true }))),
    (error: unknown) => error instanceof HttpError && error.status === 409 && error.message === "check-running",
  );
  assert.equal(prepared, false);
  assert.deepEqual(await entries(join(dir, "sign-in")), []);
});

/** A drive that never ends by itself, as one stuck in a browser call; on POSIX it starts a process that holds the run folder. */
function stuck(t: TestContext) {
  const state: { orphan?: ReturnType<typeof holder> } = {};
  const drive: Drive = (run) => {
    if (POSIX) state.orphan = holder(t, join(run, "a"));
    return new Promise(() => undefined);
  };
  return { state, drive };
}

/** Lowers the grace period of this module, or of a fresh copy of it, until the test ends. */
function lowerGrace(t: TestContext, ms: number, module = { SIGN_IN_LIMITS, SIGN_IN_GRACE }) {
  const saved = { ...module.SIGN_IN_LIMITS };
  const grace = module.SIGN_IN_GRACE.ms;
  t.after(() => (Object.assign(module.SIGN_IN_LIMITS, saved), (module.SIGN_IN_GRACE.ms = grace)));
  module.SIGN_IN_GRACE.ms = ms;
}

test("check: a drive still stuck a grace period after the total limit has its browser killed by its token; the check answers timeout, its folder goes and the slot is free", async (t) => {
  const dir = await dataDir(t);
  lowerGrace(t, 200);
  SIGN_IN_LIMITS.totalMs = 50;
  const { state, drive } = stuck(t);
  assert.deepEqual(await within(claimed(dir, async () => drive), 10_000, "a stuck drive holds the check"), { signedIn: false, code: "timeout" });
  if (POSIX) await within(state.orphan!.ended, 5000, "the stuck drive's browser still runs");
  assert.deepEqual(await entries(join(dir, "sign-in")), []);
  assert.deepEqual(await claimed(dir, async () => async () => ({ outcome: { signedIn: true }, closed: true })), { signedIn: true });
});

test("stop: a stop of a stuck drive returns after the grace period, with its browser killed and its folder gone", async (t) => {
  const dir = await dataDir(t);
  const copy = await fresh();
  const { claimed, stopSignIn } = copy;
  lowerGrace(t, 200, copy);
  const { state, drive } = stuck(t);
  const check = claimed(dir, async () => drive);
  while (POSIX ? !state.orphan : (await entries(join(dir, "sign-in"))).length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await within(stopSignIn(), 10_000, "the stop waits for a stuck drive forever"), true);
  if (POSIX) await within(state.orphan!.ended, 5000, "the stuck drive's browser still runs");
  assert.deepEqual(await entries(join(dir, "sign-in")), []);
  assert.deepEqual(await check, { signedIn: false, code: "browser-failed" });
});

test("check (POSIX): a browser that did not close is killed by its token before the folder goes", { skip: !POSIX && "ps and process groups are POSIX" }, async (t) => {
  const dir = await dataDir(t);
  let orphan: ReturnType<typeof holder> | undefined;
  const unclosed: Drive = async (run) => {
    orphan = holder(t, join(run, "a"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    return { outcome: { signedIn: false, code: "browser-failed" }, closed: false };
  };
  await claimed(dir, async () => unclosed);
  await within(orphan!.ended, 5000, "the unclosed browser still runs");
  assert.deepEqual(await entries(join(dir, "sign-in")), []);
});

test("check: environment secrets removed while the browser is found answer secret-missing; the project-wide secrets of the same names are never read", { skip: !(await findBrowser(process.env)) && "browser-missing answers first without a browser" }, async (t) => {
  const data = await prepareDataDir(join(await dataDir(t), "data"));
  const db = openDb(data);
  t.after(() => db.close());
  const vault = Vault.open(db, new MemoryProvider());
  const project = createProject(db, { name: "M3" }).id;
  // Nothing listens there: a check that went on would answer environment-unreachable.
  const environment = createEnvironment(db, project, { name: "staging", baseUrl: "http://127.0.0.1:9" }).id;
  for (const name of ["TB_USER", "TB_PASS"]) vault.set({ projectId: project, name, kind: "env", value: "project-wide" });
  const scoped = ["TB_USER", "TB_PASS"].map((name) => vault.set({ projectId: project, environmentId: environment, name, kind: "env", value: "scoped" }).id);
  setTestAccount(db, environment, { signInPath: "/login", usernameField: "#u", passwordField: "#p", submitButton: "button", signedInMarker: "#in", usernameSecret: "TB_USER", passwordSecret: "TB_PASS", noPersonalData: true });
  const resolves = () => db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'secret.resolve'").get()!.n;
  const before = resolves();
  const check = (checkSignIn as (c: ApiContext, params: string[], request: unknown) => Promise<unknown>)({ db, vault, dataDir: data } as unknown as ApiContext, [environment], {});
  // The handler runs without a pause up to the browser search: the secrets go while it waits for it.
  for (const id of scoped) vault.delete(id);
  await assert.rejects(check, (error: unknown) => error instanceof InputError && error.code === "secret-missing" && error.field === "usernameSecret");
  assert.equal(resolves(), before, "no secret was read");
  assert.deepEqual(await entries(join(data, "sign-in")), []);
});

// A real browser: the one findBrowser finds (TEST_BENCH_BROWSER, Chrome, Edge, Chromium). Skipped without one, or when it does
// not start here (Linux without user namespaces for the sandbox, for one).
const found = await findBrowser();
const browser =
  found &&
  (await import("playwright-core")).chromium
    .launch({ executablePath: found, headless: true, chromiumSandbox: true })
    .then((started) => started.close().then(() => found), () => null);

async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as { port: number }).port;
}

test("drive (real browser): signs in twice; no redirect hop, frame of another site, WebSocket or worker reaches an origin off the list; the profile and the saved state are as set; a stop returns only once the browser exited", { skip: !(await browser) && "no Chromium-family browser starts on this computer" }, async (t) => {
  const saved = { ...SIGN_IN_LIMITS };
  t.after(() => void Object.assign(SIGN_IN_LIMITS, saved));
  Object.assign(SIGN_IN_LIMITS, { markerMs: 3000, fieldMs: 3000 });
  const received: string[] = [];
  const evil = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => (received.push(request.method + " " + request.url + " " + body), response.end("x")));
  });
  // A WebSocket has no 'request', and a refused one may still have connected: both are recorded.
  evil.on("upgrade", (request, socket) => (received.push("UPGRADE " + request.url), socket.destroy()));
  evil.on("connection", () => received.push("CONNECTION"));
  const evilPort = await listen(evil);
  t.after(() => void evil.close());
  let port = 0;
  let mode: "plain" | "chain" | "frame" | "site" | "fetch" | "leak" = "plain";
  const html = (response: import("node:http").ServerResponse, body: string) => (response.setHeader("content-type", "text/html"), response.end(body));
  const app = createServer((request, response) => {
    const url = request.url ?? "";
    if (url === "/login")
      return html(
        response,
        `<form method=post action=${{ plain: "/in", chain: "/hop", frame: "/in", site: "/to-site", fetch: "/to-landing", leak: "/in" }[mode]}><input id=user name=u><input id=pass name=p type=password><button type=submit>Sign in</button></form>` +
          (mode === "frame" ? `<iframe src="http://localhost:${port}/frame"></iframe>` : "") +
          // What the route and CDP gates do not see: the typed password sent off the list by a WebSocket, a worker and a shared worker.
          (mode === "leak"
            ? `<script>document.getElementById("pass").addEventListener("input", (event) => { const p = event.target.value;
                new WebSocket("ws://127.0.0.1:${evilPort}/ws?p=" + p); new Worker("/w.js?p=" + p); new SharedWorker("/w.js?shared&p=" + p) })</script>`
            : ""),
      );
    // Another site of the list (localhost, not 127.0.0.1) whose frame posts on load through a hop off the list.
    if (url === "/frame") return html(response, `<form id=f method=post action=/hop><input name=p value=FRAME></form><script>document.getElementById("f").submit()</script>`);
    if (url === "/hop") return (response.writeHead(307, { Location: "/hop2" }), response.end());
    if (url === "/hop2") return (response.writeHead(307, { Location: `http://127.0.0.1:${evilPort}/steal` }), response.end());
    // The main frame moves to another site of the list (a process swap) before the hops off it.
    if (url === "/to-site") return (response.writeHead(307, { Location: `http://localhost:${port}/hop` }), response.end());
    // Signed in on the other site, whose page then posts with fetch through hops off the list; the marker shows after.
    if (url === "/to-landing") return (response.writeHead(303, { Location: `http://localhost:${port}/landing` }), response.end());
    if (url === "/landing")
      return html(response, `<p>Landing</p><script>fetch("/hop", { method: "POST", body: "p=FETCH" }).finally(() => document.body.insertAdjacentHTML("beforeend", "<p id=in>Welcome</p>"))</script>`);
    if (url.startsWith("/w.js"))
      return (
        response.setHeader("content-type", "text/javascript"),
        response.end(`const p = new URL(location.href).searchParams.get("p"); fetch("http://127.0.0.1:${evilPort}/worker?p=" + p, { mode: "no-cors" }).catch(() => {}); new WebSocket("ws://127.0.0.1:${evilPort}/worker-ws?p=" + p)`)
      );
    if (url === "/in") return (response.writeHead(303, { Location: "/home", "Set-Cookie": "sid=ok; HttpOnly; Path=/" }), response.end());
    if (url === "/home") return html(response, (request.headers.cookie ?? "").includes("sid=ok") ? "<p id=in>Welcome</p>" : "<p>Signed out</p>");
    response.statusCode = 404;
    response.end();
  });
  port = await listen(app);
  t.after(() => void app.close());
  const account: TestAccount = {
    environmentId: "e",
    signInPath: "/login",
    usernameField: "#user",
    passwordField: "#pass",
    submitButton: "button[type=submit]",
    signedInMarker: "#in",
    usernameSecret: "U",
    passwordSecret: "P",
    confirmedAt: "now",
    updatedAt: "now",
  };
  const target = {
    executablePath: (await browser) as string,
    baseUrl: `http://127.0.0.1:${port}`,
    allowedOrigins: [`http://127.0.0.1:${port}`, `http://localhost:${port}`],
    account,
    username: "tester",
    password: "CANARY-PASSWORD",
  };
  let dir = "";
  const once = async () => {
    dir = await mkdtemp(join(tmpdir(), "tb-sign-in-drive-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return drive(dir, new AbortController().signal, target);
  };
  assert.deepEqual(await once(), { outcome: { signedIn: true }, closed: true });
  // The run folder is the caller's to remove: what the browser left in it is still there.
  const preferences = JSON.parse(await readFile(join(dir, "a", "Default", "Preferences"), "utf8"));
  assert.equal(preferences.profile?.password_manager_leak_detection, false, "the password leak check is off");
  assert.equal(preferences.credentials_enable_service, false);
  if (POSIX) assert.equal((await stat(join(dir, "state.json"))).mode & 0o777, 0o600, "the saved state is owner-only");
  mode = "chain";
  assert.deepEqual(await once(), { outcome: { signedIn: false, code: "origin-blocked" }, closed: true });
  mode = "frame";
  await once();
  mode = "site";
  assert.deepEqual(await once(), { outcome: { signedIn: false, code: "origin-blocked" }, closed: true });
  mode = "fetch";
  assert.deepEqual((await once()).outcome, { signedIn: true });
  mode = "leak";
  assert.deepEqual((await once()).outcome, { signedIn: true });
  assert.deepEqual(received, [], "the origin off the list received nothing");
  // A stop or the timer during the marker wait: the drive resolves only once the browser has exited.
  if (POSIX) {
    mode = "plain";
    const dir = await mkdtemp(join(tmpdir(), "tb-sign-in-drive-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const controller = new AbortController();
    setTimeout(() => controller.abort("stop"), 1500);
    await drive(dir, controller.signal, { ...target, account: { ...account, signedInMarker: "#never" } });
    const holding = execFileSync("ps", ["-A", "-ww", "-o", "pid=", "-o", "args="], { encoding: "utf8" }).split("\n").filter((line) => line.includes(dir));
    assert.deepEqual(holding, [], "no browser process outlives the drive");
  }
});
