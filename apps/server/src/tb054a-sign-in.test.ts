// TB-054 slice 054a-2: the sign-in check against a real browser (criteria 71, 19, 20, and the own-browser part of 65 and 66), driven over HTTP
// against fake apps on 127.0.0.1 (`node:http`): a sign-in form, a signed-in marker, and a second server on another port that stands for an
// origin outside the environment's list. The browser is found as the product finds it (`findBrowser`: TEST_BENCH_BROWSER, then the usual
// places), then Playwright's own Chromium; a test that needs one skips with a named reason when none launches (the CI check has none).
// The refusals that need no browser (criterion 72, the order of the error codes) are in tb054a-environment.test.ts.
import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { type Db, openDb, prepareDataDir } from "@test-bench/core";
import { findBrowser } from "@test-bench/reports";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";
import { SIGN_IN_LIMITS, stopSignIn, sweepSignIn } from "./sign-in.ts";

const USER_VALUE = "canary-054a2-user-value-do-not-leak";
const PASS_VALUE = "canary-054a2-pass-value-do-not-leak";
const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
// A URL, not a path: `--import` reads `D:\...` as a URL scheme on Windows.
const HOOK = new URL("./workspace-resolve.mjs", import.meta.url).href;
const POSIX = process.platform !== "win32";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

// ---------------------------------------------------------------- the browser, as the product finds it

/** Playwright's own Chromium and `playwright install chromium`, from the sample project; null when it is not installed. */
function playwrightChromium(): { chromium: { executablePath(): string; launch(options: Record<string, unknown>): Promise<{ close(): Promise<void> }> } } | null {
  try {
    return createRequire(createRequire(join(SAMPLE, "package.json")).resolve("@playwright/test"))("playwright");
  } catch {
    return null;
  }
}

/** Starts the file as the product would (headless, sandbox on) and closes it; false when it does not launch here. */
async function launches(executablePath: string | null): Promise<boolean> {
  const playwright = playwrightChromium();
  if (!executablePath || !playwright) return false;
  const browser = await playwright.chromium.launch({ executablePath, headless: true, chromiumSandbox: true }).catch(() => null);
  if (!browser) return false;
  await browser.close();
  return true;
}

const WITHOUT_OVERRIDE = { PATH: process.env.PATH, HOME: process.env.HOME, LOCALAPPDATA: process.env.LOCALAPPDATA, PROGRAMFILES: process.env.PROGRAMFILES, "PROGRAMFILES(X86)": process.env["PROGRAMFILES(X86)"] };
/** The browser for in-process servers: the product's own discovery, then Playwright's Chromium. */
const browserPath = await (async () => {
  const found = await findBrowser(process.env);
  if (await launches(found)) return found;
  const own = playwrightChromium()?.chromium.executablePath() ?? null;
  return (await launches(own)) ? own : null;
})();
/** The browser a child server finds by itself: main.ts drops TEST_BENCH_BROWSER from its environment, so only the usual places count. */
const childBrowser = (await launches(await findBrowser(WITHOUT_OVERRIDE))) ? await findBrowser(WITHOUT_OVERRIDE) : null;

const NO_BROWSER = "no Chromium-family browser launches here (set TEST_BENCH_BROWSER, install Chrome or Edge, or run `playwright install chromium`)";
const NO_CHILD_BROWSER = "no browser in the usual places launches here (a child server drops TEST_BENCH_BROWSER); install Chrome, Edge or Chromium";
const needsBrowser = { skip: browserPath ? false : NO_BROWSER, timeout: 180_000 };
const needsChildBrowser = { skip: !POSIX ? "process listing by `ps` is POSIX only" : childBrowser ? false : NO_CHILD_BROWSER, timeout: 180_000 };
const needsBrowserPosix = { skip: !POSIX ? "the browser is found and killed by `ps` and pid, POSIX only; Windows has no run of it here" : browserPath ? false : NO_BROWSER, timeout: 180_000 };
const needsBrowserPosixMode = { skip: !POSIX ? "file modes (0600) are POSIX only; on Windows the data directory's owner-only ACL is inherited" : browserPath ? false : NO_BROWSER, timeout: 180_000 };
const posixOnly = { skip: POSIX ? false : "the token sweep is `ps` and process groups on POSIX; the Windows branch (PowerShell search, taskkill) is covered by the unit tests of its command builders in sign-in.test.ts, not by a run here", timeout: 60_000 };

// ---------------------------------------------------------------- helpers

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    }),
  );
}

/** Polls `read` for a value and fails with what it waited for. */
async function until<T>(what: string, read: () => T | false | undefined | null | Promise<T | false | undefined | null>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > end) throw new Error("timed out waiting for " + what);
    await new Promise((done) => setTimeout(done, 50));
  }
}

const entries = (dir: string) => readdir(dir).catch(() => [] as string[]);

/** Every process line (`pid args`) of this computer. */
const processes = () =>
  new Promise<string[]>((done) =>
    execFile("ps", ["-A", "-ww", "-o", "pid=", "-o", "args="], { maxBuffer: 64 * 1024 * 1024 }, (failure, out) => done(failure ? [] : out.split("\n").filter(Boolean))),
  );
/** The process lines holding the text in their command line. */
const holding = async (needle: string) => (await processes()).filter((line) => line.includes(needle));

/** The run folders of one data directory show in a browser's command line as `<base name>/data/sign-in/`; the base name is random and unique. */
const needleOf = (base: string) => `/${basename(base)}/data/sign-in/`;

// The server's stderr, to prove that no secret reaches it.
const stderrLog: string[] = [];
let realWrite: typeof process.stderr.write;
let realBrowserVariable: string | undefined;

interface Server054 {
  db: Db;
  vault: Vault;
  base: string;
  dataDir: string;
  send: (method: string, path: string, json?: unknown) => Promise<{ status: number; json: Json }>;
  close: () => Promise<void>;
}

async function boot(): Promise<Server054> {
  const base = await mkdtemp(join(tmpdir(), "tb-054a2-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  const db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const agent = new AgentManager(db, vault, runs, dataDir);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent, dataDir, version: "test", port });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  const send: Server054["send"] = (method, path, json) =>
    new Promise((done, fail) => {
      const headers: Record<string, string> = {
        Host: `127.0.0.1:${port}`,
        Cookie: `test_bench_session=${bench.token}`,
        ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
        ...(json !== undefined ? { "Content-Type": "application/json" } : {}),
      };
      // agent: false, as idle keep-alive sockets close after 5 s and a long check would reuse a dead one.
      const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => done({ status: res.statusCode ?? 0, json: chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null }));
      });
      req.on("error", fail);
      req.end(json === undefined ? undefined : JSON.stringify(json));
    });
  return {
    db,
    vault,
    base,
    dataDir,
    send,
    close: async () => {
      await stopSignIn();
      await agent.stop(5000);
      await new Promise((done) => bench.server.close(done));
      await runs.stop();
      db.close();
      await rm(base, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------- the fake apps

interface Quirks {
  /** GET /login answers a 302 to this URL. */
  loginRedirect?: string;
  /** The form posts here instead of /login. */
  formAction?: string;
  /** A correct sign-in POST answers this status (307, 308, 302, 303) with a Location of `postRedirectTo`. */
  postRedirect?: number;
  postRedirectTo?: string;
  /** The form has no password field. */
  missingPassword?: boolean;
  /** Where the page keeps its signed-in token: `local` is carried by a storage state, `session` is not. */
  store?: "local" | "session";
  /** The session is accepted on its first visit of /home only (a session a second browser is not given). */
  singleVisit?: boolean;
  /** /home never answers. */
  hangHome?: boolean;
  /** /home answers at once but never shows the marker (a session that is never accepted). */
  noMarker?: boolean;
  /** The sign-in page loads an image from this URL (a subresource of an origin that is not listed). */
  image?: string;
  /** The second visit of /home (the second browser, which carries the saved state) never answers, so the check sits in phase two. */
  hangSecond?: boolean;
  /** On the first input in the user field, the page opens a WebSocket, a dedicated worker and a shared worker towards this origin (a worker script of the app's own origin does the same). */
  escape?: string;
}
interface Hit {
  method: string;
  url: string;
  body: string;
  headers: string;
}
interface App {
  origin: string;
  /** Every request the app received. */
  hits: Hit[];
  /** Each visit of /home: whether the session was accepted, and whether a session cookie came with it. */
  home: Array<{ valid: boolean; cookie: boolean }>;
  close: () => Promise<void>;
}

const bodyOf = (request: IncomingMessage) =>
  new Promise<string>((done) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => done(Buffer.concat(chunks).toString("utf8")));
    request.on("error", () => done(""));
  });

async function listen(handler: (request: IncomingMessage, respond: ServerResponse, hit: Hit) => void | Promise<void>): Promise<{ server: Server; origin: string; hits: Hit[]; connections: () => number; close: () => Promise<void> }> {
  const hits: Hit[] = [];
  const sockets = new Set<Socket>();
  let connections = 0;
  const server = createServer(async (request, response) => {
    const hit = { method: request.method ?? "", url: request.url ?? "", body: await bodyOf(request), headers: JSON.stringify(request.headers) };
    hits.push(hit);
    await handler(request, response, hit);
  });
  // A WebSocket upgrade has no 'request': it is recorded here, and every TCP connection counts, even one that sends nothing.
  server.on("upgrade", (request, socket) => {
    hits.push({ method: request.method ?? "", url: request.url ?? "", body: "", headers: JSON.stringify(request.headers) });
    socket.destroy();
  });
  server.on("connection", (socket) => {
    connections++;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  const port = await freePort();
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  return {
    server,
    origin: `http://127.0.0.1:${port}`,
    hits,
    connections: () => connections,
    close: () =>
      new Promise<void>((done) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => done());
      }),
  };
}

/** The origin that is not on the environment's list. Whatever reaches it is recorded. */
async function offList() {
  const app = await listen((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end("<!doctype html><title>Off the list</title><p>not allowed</p>");
  });
  return { origin: app.origin, hits: app.hits, connections: app.connections, close: app.close };
}

/** What a page and a worker of the app try towards an origin outside the list. Every outcome is reported to /beacon of the app's own origin. */
function workerScript(off: string): string {
  return `const off = ${JSON.stringify(off)};
function attempt(post) {
  const seen = [];
  const done = (what) => { seen.push(what); if (seen.length === 3) post(seen.join(",")) };
  fetch(off + "/fetch-from-worker", { mode: "no-cors" }).then(() => done("fetch-answered"), () => done("fetch-failed"));
  try { const s = new WebSocket(off.replace("http", "ws") + "/ws-from-worker"); s.onopen = () => done("ws-open"); s.onerror = () => done("ws-blocked"); } catch { done("ws-blocked") }
  try { importScripts(off + "/import-from-worker.js"); done("import-open") } catch { done("import-blocked") }
}
self.onconnect = (event) => attempt((message) => event.ports[0].postMessage(message));
if (typeof SharedWorkerGlobalScope === "undefined") attempt((message) => postMessage(message));`;
}
function escapeScript(off: string): string {
  return `<script>
const off = ${JSON.stringify(off)};
const beacon = (key, value) => fetch("/beacon?" + key + "=" + value, { keepalive: true }).catch(() => undefined);
document.getElementById("user").addEventListener("input", () => {
  if (window.fired) return;
  window.fired = true;
  try { const s = new WebSocket(off.replace("http", "ws") + "/ws-from-page"); s.onopen = () => beacon("ws", "open"); s.onerror = () => beacon("ws", "blocked"); } catch { beacon("ws", "blocked") }
  try { const w = new Worker("/w.js"); w.onmessage = (event) => beacon("worker", event.data); } catch { beacon("worker", "none") }
  try { const w = new SharedWorker("/w.js"); w.port.onmessage = (event) => beacon("shared", event.data); } catch { beacon("shared", "none") }
});
</script>`;
}

async function fakeApp(quirks: Quirks = {}): Promise<App> {
  const sessions = new Map<string, number>();
  const home: App["home"] = [];
  const store = `${quirks.store ?? "local"}Storage`;
  const html = (response: ServerResponse, body: string, headers: Record<string, string> = {}) => {
    response.writeHead(200, { "Content-Type": "text/html", ...headers });
    response.end(`<!doctype html><meta charset="utf-8">${body}`);
  };
  const app = await listen((request, response, hit) => {
    const path = new URL(hit.url, "http://app.test").pathname;
    if (path === "/login" && hit.method === "GET") {
      if (quirks.loginRedirect) {
        response.writeHead(302, { Location: quirks.loginRedirect });
        return void response.end();
      }
      return html(
        response,
        `<title>Sign in</title>${quirks.image ? `<img alt="" src="${quirks.image}">` : ""}<form method="post" action="${quirks.formAction ?? "/login"}">` +
          `<input id="user" name="user" autocomplete="off">${quirks.escape ? escapeScript(quirks.escape) : ""}${quirks.missingPassword ? "" : '<input id="pass" name="pass" type="password">'}<button type="submit">Sign in</button></form>`,
      );
    }
    if (path === "/login" && hit.method === "POST") {
      const form = new URLSearchParams(hit.body);
      if (form.get("user") !== USER_VALUE || form.get("pass") !== PASS_VALUE) return html(response, "<title>Sign in</title><p>Wrong user name or password.</p>");
      if (quirks.postRedirect) {
        response.writeHead(quirks.postRedirect, { Location: quirks.postRedirectTo ?? "/home" });
        return void response.end();
      }
      const session = randomUUID();
      sessions.set(session, 0);
      // The cookie is HttpOnly (the marker needs the server's word); the token is set by the page, as a single-page app would.
      return html(response, `<script>${store}.setItem("tok", "${session}"); location.replace("/home")</script>`, { "Set-Cookie": `sid=${session}; HttpOnly; Path=/; SameSite=Lax` });
    }
    if (path === "/w.js") {
      response.writeHead(200, { "Content-Type": "text/javascript" });
      return void response.end(quirks.escape ? workerScript(quirks.escape) : "");
    }
    if (path === "/beacon") {
      response.writeHead(204);
      return void response.end();
    }
    if (path === "/home") {
      if (quirks.hangHome) return; // never answers; the socket is dropped on close
      const session = /(?:^|; )sid=([^;]+)/.exec(String(request.headers.cookie ?? ""))?.[1];
      const visits = session ? sessions.get(session) : undefined;
      if (quirks.hangSecond && visits !== undefined && visits > 0) return;
      const valid = !quirks.noMarker && visits !== undefined && (!quirks.singleVisit || visits === 0);
      if (session && visits !== undefined) sessions.set(session, visits + 1);
      home.push({ valid, cookie: Boolean(session) });
      // The marker needs both the cookie (checked here) and the token the page kept (checked by the script).
      return html(
        response,
        `<title>Home</title>${valid ? '<p id="signed-in" hidden>Signed in</p>' : "<p>Signed out</p>"}` +
          `<script>if (${store}.getItem("tok")) { const marker = document.getElementById("signed-in"); if (marker) marker.hidden = false }</script>`,
      );
    }
    response.writeHead(404);
    response.end();
  });
  return { origin: app.origin, hits: app.hits, home, close: app.close };
}

// ---------------------------------------------------------------- the account of an environment

let counter = 0;
const RECIPE = { signInPath: "/login", usernameField: "#user", passwordField: "#pass", submitButton: "button[type=submit]", signedInMarker: "#signed-in", usernameSecret: "TB_USER", passwordSecret: "TB_PASS", noPersonalData: true };

/** A project and an environment on `baseUrl`, with the two secrets and a confirmed recipe. */
async function account(server: Server054, baseUrl: string) {
  const project = (await server.send("POST", "/projects", { name: "Check " + ++counter })).json.id as string;
  const made = await server.send("POST", `/projects/${project}/environments`, { name: "staging" + ++counter, baseUrl });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const environmentId = made.json.id as string;
  server.vault.set({ projectId: project, environmentId, name: "TB_USER", kind: "env", value: USER_VALUE });
  server.vault.set({ projectId: project, environmentId, name: "TB_PASS", kind: "env", value: PASS_VALUE });
  const saved = await server.send("PUT", `/environments/${environmentId}/test-account`, RECIPE);
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  return { project, environmentId, name: made.json.name as string };
}

let local: Server054;
// The production limits (the contract's values), to prove that a test that lowered them put them back.
const ORIGINAL_LIMITS = { ...SIGN_IN_LIMITS };

before(async () => {
  realWrite = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    stderrLog.push(String(chunk));
    return (realWrite as (...args: unknown[]) => boolean).call(process.stderr, chunk, ...rest);
  }) as typeof process.stderr.write;
  realBrowserVariable = process.env.TEST_BENCH_BROWSER;
  if (browserPath) process.env.TEST_BENCH_BROWSER = browserPath;
  local = await boot();
}, { timeout: 60_000 });

after(async () => {
  process.stderr.write = realWrite;
  if (realBrowserVariable === undefined) delete process.env.TEST_BENCH_BROWSER;
  else process.env.TEST_BENCH_BROWSER = realBrowserVariable;
  await local.close();
});

const check = (environmentId: string) => local.send("POST", `/environments/${environmentId}/test-account/check`);
const rows = (sql: string, ...args: string[]) => local.db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
const audits = (action: string) => rows("SELECT * FROM audit_log WHERE action = ? ORDER BY id", action).map((row) => ({ ...row, target: row.target as string | null, detail: JSON.parse(String(row.detail)) as Record<string, unknown> }));

/** Lowers SIGN_IN_LIMITS; they go back to the production values after the test (whatever the order of the hooks). */
function lower(t: TestContext, patch: Partial<typeof SIGN_IN_LIMITS>) {
  Object.assign(SIGN_IN_LIMITS, patch);
  t.after(() => void Object.assign(SIGN_IN_LIMITS, ORIGINAL_LIMITS));
}

/** Nothing of a check is left: no run folder, and (POSIX) no process that holds a run folder in its command line. */
const leaked = new Set<string>();
async function assertNothingLeft(server: Server054, what: string) {
  // The browser first (it can still be writing its profile for a moment after the answer), then the folder: with no browser alive, nothing may remain.
  if (POSIX) await until(`${what}: no process holds a run folder`, async () => (await holding(needleOf(server.base))).length === 0, 20_000);
  // A folder an earlier test already reported stays on disk (the product left it); it must not fail every later test too.
  const left = (await entries(join(server.dataDir, "sign-in"))).filter((name) => !leaked.has(name));
  for (const name of left) leaked.add(name);
  assert.deepEqual(left, [], what + ": no run folder under <dataDir>/sign-in once no browser is alive");
}

/** One check against `app`, with the limits lowered so a failure does not wait for the production limits. */
async function run(t: TestContext, quirks: Quirks, options: { limits?: Partial<typeof SIGN_IN_LIMITS>; prepare?: (made: { app: App; project: string; environmentId: string }) => Promise<void> | void } = {}) {
  const app = await fakeApp(quirks);
  t.after(() => app.close());
  // Production limits unless a test asks for a shorter wait: a success must not depend on a short bound under load.
  if (options.limits) lower(t, options.limits);
  const { environmentId, project, name } = await account(local, app.origin);
  await options.prepare?.({ app, project, environmentId });
  const reply = await check(environmentId);
  return { app, reply, environmentId, project, name };
}

/** The audit row of the last check of an environment. */
const lastAudit = (environmentId: string) => audits("environment.sign-in-check").filter((row) => row.target === environmentId).at(-1);

function assertNoSecret(extra: unknown[] = []) {
  const text = JSON.stringify(extra) + JSON.stringify(audits("environment.sign-in-check")) + JSON.stringify(audits("secret.resolve")) + stderrLog.join("") + JSON.stringify(rows("SELECT * FROM audit_log"));
  for (const value of [USER_VALUE, PASS_VALUE]) assert.ok(!text.includes(value), "a secret value leaked: " + value.slice(0, 14));
}

// ---------------------------------------------------------------- 71 and 19: a correct account

test("AC71 and AC19: a correct account answers 200 { signedIn: true }; the second browser reached the signed-in page with the session of the first; nothing is left", needsBrowser, async (t) => {
  const { app, reply, environmentId, project, name } = await run(t, {});
  assert.deepEqual([reply.status, reply.json], [200, { signedIn: true }]);
  // The password was typed once, into the app's own form.
  const posts = app.hits.filter((hit) => hit.method === "POST");
  assert.equal(posts.length, 1, "one sign-in POST");
  // Two visits of /home: the landing of the first browser, then the second browser carrying the saved session (criterion 19).
  assert.ok(app.home.length >= 2, "phase two visited the landing page again: " + JSON.stringify(app.home));
  assert.deepEqual(app.home.slice(0, 2), [{ valid: true, cookie: true }, { valid: true, cookie: true }], "the second browser came in signed in, not by signing in again");
  await assertNothingLeft(local, "after ok");
  const audit = lastAudit(environmentId);
  assert.deepEqual(audit?.detail, { projectId: project, environment: name, signedIn: true, code: null });
  assert.ok(audits("secret.resolve").length > 0, "the vault resolved the two secrets and audited their names");
  assertNoSecret([reply.json]);
});

test("AC71: a check that has started runs the browser over a pipe (no debugging port) in an owner-only run folder under <dataDir>/sign-in, outside <dataDir>/tmp; the folder and the browser are gone when it ends", needsBrowser, async (t) => {
  const pending = run(t, { noMarker: true }, { limits: { markerMs: 8000 } });
  const lines = await until("a browser holding its run folder", async () => {
    const found = await holding(needleOf(local.base));
    return found.length > 0 ? found : false;
  });
  assert.ok(lines.some((line) => line.includes("--remote-debugging-pipe")), "the browser is driven over a pipe: " + lines[0]?.slice(0, 120));
  assert.ok(lines.every((line) => !line.includes("--remote-debugging-port")), "no debugging port is opened");
  const folders = await entries(join(local.dataDir, "sign-in"));
  assert.equal(folders.length, 1);
  assert.match(folders[0]!, /^[0-9a-f]{16}$/, "the run folder is named by a 16-character hex token");
  if (POSIX) {
    assert.equal((await stat(join(local.dataDir, "sign-in", folders[0]!))).mode & 0o777, 0o700, "the run folder is owner-only");
    assert.equal((await stat(join(local.dataDir, "sign-in"))).mode & 0o777, 0o700, "so is the sign-in folder");
    // No listening TCP socket of the browser (lsof may be missing: then the command-line check above stands alone).
    const pids = lines.map((line) => line.trim().split(/\s+/)[0]!).join(",");
    const sockets = await new Promise<string | null>((done) => execFile("lsof", ["-nP", "-a", "-p", pids, "-iTCP", "-sTCP:LISTEN"], (failure, out) => done(failure && (failure as NodeJS.ErrnoException).code === "ENOENT" ? null : out)));
    if (sockets !== null) assert.equal(sockets.trim(), "", "the browser listens on no TCP port");
  }
  assert.equal(await entries(join(local.dataDir, "tmp")).then((names) => names.filter((entry) => /^[0-9a-f]{16}$/.test(entry))).then((names) => names.length), 0, "no run folder in the agents' scratch root");
  const { reply } = await pending;
  assert.deepEqual([reply.status, reply.json], [200, { signedIn: false, code: "marker-not-found" }]);
  await assertNothingLeft(local, "after the marker wait");
});

// ---------------------------------------------------------------- 19: the saved state must be enough

test("AC19: an app that gives the saved session to the first browser only answers state-not-accepted: the check passes only when the second browser is signed in from the saved state", needsBrowser, async (t) => {
  const { app, reply, environmentId } = await run(t, { singleVisit: true }, { limits: { markerMs: 8000 } });
  assert.deepEqual([reply.status, reply.json], [200, { signedIn: false, code: "state-not-accepted" }]);
  assert.deepEqual(app.home.slice(0, 2), [{ valid: true, cookie: true }, { valid: false, cookie: true }], "the second browser sent the saved cookie and was refused");
  assert.deepEqual(lastAudit(environmentId)?.detail.code, "state-not-accepted");
  await assertNothingLeft(local, "after state-not-accepted");
});

test("AC19: an app that keeps its signed-in state in sessionStorage answers state-not-accepted (a storage state does not carry it), and nothing is left", needsBrowser, async (t) => {
  const { reply } = await run(t, { store: "session" }, { limits: { markerMs: 8000 } });
  assert.deepEqual([reply.status, reply.json], [200, { signedIn: false, code: "state-not-accepted" }]);
  await assertNothingLeft(local, "after sessionStorage");
});

// ---------------------------------------------------------------- 20: every ending leaves nothing, and the password goes nowhere else

test("AC20: a wrong password answers marker-not-found (the contract has no sign-in-failed code), the form got the attempt, and nothing is left", needsBrowser, async (t) => {
  const { app, reply, environmentId } = await run(t, {}, {
    limits: { markerMs: 2500 },
    prepare: ({ project, environmentId: id }) => void local.vault.set({ projectId: project, environmentId: id, name: "TB_PASS", kind: "env", value: "a wrong password" }),
  });
  assert.deepEqual([reply.status, reply.json], [200, { signedIn: false, code: "marker-not-found" }]);
  assert.equal(app.hits.filter((hit) => hit.method === "POST").length, 1, "the attempt reached the form");
  assert.deepEqual(app.home, [], "the app never signed the browser in");
  assert.equal(lastAudit(environmentId)?.detail.signedIn, false);
  assert.equal(lastAudit(environmentId)?.detail.code, "marker-not-found");
  await assertNothingLeft(local, "after a wrong password");
  assertNoSecret([reply.json]);
});

test("AC20: a form with no password field answers field-not-found at passwordField, and nothing is left", needsBrowser, async (t) => {
  const { reply, environmentId } = await run(t, { missingPassword: true }, { limits: { fieldMs: 2500 } });
  assert.deepEqual([reply.status, reply.json], [200, { signedIn: false, code: "field-not-found", field: "passwordField" }]);
  assert.deepEqual(lastAudit(environmentId)?.detail.code, "field-not-found");
  await assertNothingLeft(local, "after field-not-found");
});

test("AC20: a base URL that nothing listens on answers environment-unreachable, and nothing is left", needsBrowser, async (t) => {
  const app = await fakeApp();
  const { environmentId } = await account(local, app.origin);
  await app.close();
  const reply = await check(environmentId);
  assert.deepEqual([reply.status, reply.json], [200, { signedIn: false, code: "environment-unreachable" }]);
  await assertNothingLeft(local, "after environment-unreachable");
});

test("AC20: a sign-in page that redirects to an origin outside the list answers origin-blocked before anything is typed; the off-list server never gets the password", needsBrowser, async (t) => {
  const off = await offList();
  t.after(() => off.close());
  const { app, reply } = await run(t, { loginRedirect: off.origin + "/landing" });
  assert.deepEqual([reply.status, reply.json], [200, { signedIn: false, code: "origin-blocked" }]);
  assert.equal(app.hits.filter((hit) => hit.method === "POST").length, 0, "nothing was typed into the app");
  assert.ok(!JSON.stringify(off.hits).includes(PASS_VALUE) && !JSON.stringify(off.hits).includes(USER_VALUE), "no credential reached the off-list origin");
  await assertNothingLeft(local, "after origin-blocked");
});

test("AC20: a form that posts to an origin outside the list reaches that server with nothing; the check does not sign in", needsBrowser, async (t) => {
  const off = await offList();
  t.after(() => off.close());
  const { reply } = await run(t, { formAction: off.origin + "/collect" }, { limits: { markerMs: 2500 } });
  assert.equal(reply.status, 200);
  assert.equal(reply.json.signedIn, false);
  // The contract does not name the code of a blocked form post: the request is aborted before it leaves, which a check may report as either.
  assert.ok(["origin-blocked", "marker-not-found"].includes(reply.json.code), JSON.stringify(reply.json));
  assert.deepEqual(off.hits, [], "the off-list server received no request at all");
  await assertNothingLeft(local, "after a blocked form post");
});

test("AC20, security: a sign-in POST answered with a 307 or 308 to an origin outside the list never delivers the password or the user name there (the browser resends the body of those statuses to the Location)", needsBrowser, async (t) => {
  for (const status of [307, 308]) {
    const off = await offList();
    t.after(() => off.close());
    const { reply } = await run(t, { postRedirect: status, postRedirectTo: off.origin + "/collect" }, { limits: { markerMs: 2500 } });
    assert.ok(!JSON.stringify(off.hits).includes(PASS_VALUE), `${status}: the password reached the origin outside the list`);
    assert.ok(!JSON.stringify(off.hits).includes(USER_VALUE), `${status}: the user name reached the origin outside the list`);
    assert.equal(reply.json.signedIn, false, `${status}: ${JSON.stringify(reply.json)}`);
    await assertNothingLeft(local, `after the ${status} hop`);
  }
});

test("AC20: a sign-in POST answered with a 302, 303, 307 or 308 to an origin outside the list answers origin-blocked (a main-frame hop out of the list, whatever the status), and nothing is left", needsBrowser, async (t) => {
  for (const status of [302, 303, 307, 308]) {
    const off = await offList();
    t.after(() => off.close());
    const { reply } = await run(t, { postRedirect: status, postRedirectTo: off.origin + "/collect" }, { limits: { markerMs: 2500 } });
    assert.deepEqual([reply.status, reply.json], [200, { signedIn: false, code: "origin-blocked" }], String(status));
    await assertNothingLeft(local, `after the ${status} hop`);
  }
});

test("AC20: a subresource from an origin outside the list is blocked and the check still signs in; the off-list server receives nothing", needsBrowser, async (t) => {
  const off = await offList();
  t.after(() => off.close());
  const { reply } = await run(t, { image: off.origin + "/pixel.png" });
  assert.deepEqual([reply.status, reply.json], [200, { signedIn: true }]);
  assert.deepEqual(off.hits, [], "the image request was aborted before it left the browser");
  await assertNothingLeft(local, "after a blocked subresource");
});

test("AC20: a /home that never shows the marker gives marker-not-found at the marker limit, and timeout when the total limit is below it", needsBrowser, async (t) => {
  const first = await run(t, { noMarker: true }, { limits: { markerMs: 2500 } });
  assert.deepEqual([first.reply.status, first.reply.json], [200, { signedIn: false, code: "marker-not-found" }]);
  assert.equal(lastAudit(first.environmentId)?.detail.code, "marker-not-found");
  await assertNothingLeft(local, "after the marker limit");
  const second = await run(t, { noMarker: true }, { limits: { markerMs: 60_000, totalMs: 6000 } });
  assert.deepEqual([second.reply.status, second.reply.json], [200, { signedIn: false, code: "timeout" }]);
  assert.deepEqual(lastAudit(second.environmentId)?.detail.code, "timeout");
  await assertNothingLeft(local, "after timeout");
});

test("AC20: a landing page that answers slower than the click limit but within the marker limit is a marker problem (marker-not-found), not a missing sign-in button", needsBrowser, async (t) => {
  // A real sign-in answers its POST with a redirect to the landing page; the page then hangs. The click starts that navigation.
  const { reply } = await run(t, { postRedirect: 302, postRedirectTo: "/home", hangHome: true }, { limits: { fieldMs: 2000, markerMs: 8000 } });
  await assertNothingLeft(local, "after a hanging landing page");
  assert.deepEqual([reply.status, reply.json], [200, { signedIn: false, code: "marker-not-found" }]);
});

test("AC71: a second check that starts while one runs answers 409 check-running, and the first still ends with a result; the claim is free afterwards", needsBrowser, async (t) => {
  const app = await fakeApp({ noMarker: true });
  t.after(() => app.close());
  lower(t, { markerMs: 4000 });
  const { environmentId } = await account(local, app.origin);
  const replies = await Promise.all([check(environmentId), check(environmentId)]);
  const refused = replies.filter((reply) => reply.status === 409);
  assert.equal(refused.length, 1, JSON.stringify(replies));
  assert.equal(refused[0]!.json.error, "check-running");
  const ran = replies.find((reply) => reply.status === 200)!;
  assert.deepEqual(ran.json, { signedIn: false, code: "marker-not-found" });
  await assertNothingLeft(local, "after two overlapping checks");
  const healthy = await fakeApp();
  t.after(() => healthy.close());
  const again = await account(local, healthy.origin);
  assert.deepEqual((await check(again.environmentId)).json, { signedIn: true }, "the claim was released");
});

test("L1: a browser that dies during the marker wait (every process of it killed) answers browser-failed, and no folder and no process is left", needsBrowserPosix, async (t) => {
  const app = await fakeApp({ noMarker: true });
  t.after(() => app.close());
  // The recipe's marker never shows; the wait is long, so only the death of the browser can end it (the production limit would be 20 s).
  lower(t, { markerMs: 60_000 });
  const { environmentId } = await account(local, app.origin);
  const pending = check(environmentId);
  // The landing page was visited: the check is in the marker wait.
  await until("the check to reach the landing page", () => app.home.length > 0, 60_000);
  const victims = await until("a browser holding its run folder", async () => {
    const found = await holding(needleOf(local.base));
    return found.length > 0 ? found : false;
  });
  for (const line of victims) {
    try {
      process.kill(Number(line.trim().split(/\s+/)[0]), "SIGKILL");
    } catch {
      // already gone
    }
  }
  const reply = await pending;
  assert.deepEqual([reply.status, reply.json], [200, { signedIn: false, code: "browser-failed" }]);
  assert.equal(lastAudit(environmentId)?.detail.code, "browser-failed");
  await assertNothingLeft(local, "after the browser died");
  const healthy = await fakeApp();
  t.after(() => healthy.close());
  assert.deepEqual((await check((await account(local, healthy.origin)).environmentId)).json, { signedIn: true }, "the claim was released and a new check runs");
});

test("S1: the profile of the first browser has a Preferences file that turns off password leak detection and autofill", needsBrowser, async (t) => {
  const pending = run(t, { noMarker: true }, { limits: { markerMs: 8000 } });
  try {
    const preferences = await until("a Preferences file in the run folder", async () => {
      for (const folder of await entries(join(local.dataDir, "sign-in"))) {
        const text = await readFile(join(local.dataDir, "sign-in", folder, "a", "Default", "Preferences"), "utf8").catch(() => null);
        if (text) return text;
      }
      return false;
    }, 60_000);
    const parsed = JSON.parse(preferences) as { credentials_enable_service?: unknown; profile?: Record<string, unknown>; autofill?: Record<string, unknown> };
    assert.equal(parsed.profile?.password_manager_leak_detection, false, "password leak detection is off (it sends hashed credentials to the vendor)");
    assert.equal(parsed.credentials_enable_service, false, "the password manager does not offer to save");
    assert.equal(parsed.autofill?.profile_enabled, false, "address autofill is off");
    assert.equal(parsed.autofill?.credit_card_enabled, false, "card autofill is off");
  } finally {
    // A failed assertion must not leave the check running into the next test (409 check-running).
    await pending;
  }
  await assertNothingLeft(local, "after the Preferences check");
});

test("S2: the browser reaches only the environment's origins: a WebSocket, a dedicated worker and a shared worker started by the login page towards an origin outside the list reach nothing, and the check still signs in", needsBrowser, async (t) => {
  const off = await offList();
  t.after(() => off.close());
  const { app, reply } = await run(t, { escape: off.origin });
  assert.deepEqual([reply.status, reply.json], [200, { signedIn: true }]);
  // The page's own WebSocket attempt ended (it is reported to the app's own origin), and none of what the page and the workers report says it opened.
  assert.deepEqual(off.hits, [], "the origin outside the list received no request and no upgrade");
  assert.equal(off.connections(), 0, "the origin outside the list received no TCP connection at all");
  const beacons = app.hits.filter((hit) => hit.url.startsWith("/beacon?")).map((hit) => decodeURIComponent(hit.url));
  assert.ok(beacons.some((url) => url.startsWith("/beacon?ws=")), "the page attempted its WebSocket and saw it end: " + JSON.stringify(beacons));
  // A fetch that "answered" is the proxy's own refusal (a shared worker's request is not routed by the page, so the proxy is its only gate); what proves that nothing reached the server is its own record above.
  assert.ok(beacons.every((url) => !/ws=open|ws-open|import-open/.test(url)), "a WebSocket or script of the origin outside the list opened: " + JSON.stringify(beacons));
  await assertNothingLeft(local, "after a blocked WebSocket and workers");
});

test("S3: while the check runs, state.json (the saved session) is owner-only 0600", needsBrowserPosixMode, async (t) => {
  // The second browser's visit never answers: the check sits in phase two, with the saved state on disk.
  const app = await fakeApp({ hangSecond: true });
  t.after(() => app.close());
  lower(t, { navigationMs: 10_000 });
  const { environmentId } = await account(local, app.origin);
  const pending = check(environmentId);
  try {
    await until("the second browser to ask for the landing page", () => app.hits.filter((hit) => hit.url === "/home").length >= 2, 60_000);
    const folders = await entries(join(local.dataDir, "sign-in"));
    assert.equal(folders.length, 1);
    const state = join(local.dataDir, "sign-in", folders[0]!, "state.json");
    assert.equal((await stat(state)).mode & 0o777, 0o600, "state.json is owner-only while the check runs");
  } finally {
    await pending.catch(() => undefined);
  }
  const reply = await pending;
  assert.equal(reply.status, 200);
  assert.equal(reply.json.signedIn, false);
  await assertNothingLeft(local, "after phase two hung");
});

test("AC20: the limits the tests lowered are back at the contract's values (90 s total, 30 s navigation, 10 s field, 20 s marker)", () => {
  assert.deepEqual(SIGN_IN_LIMITS, { totalMs: 90_000, navigationMs: 30_000, fieldMs: 10_000, markerMs: 20_000 });
});

test("AC71: no secret value is in any answer, audit row, database row or stderr line of the checks above; the audit rows hold names and codes only", needsBrowser, async () => {
  assertNoSecret();
  for (const row of audits("environment.sign-in-check")) {
    assert.deepEqual(Object.keys(row.detail).sort(), ["code", "environment", "projectId", "signedIn"]);
    assert.ok(!JSON.stringify(row.detail).includes("127.0.0.1"), "no URL in an audit row");
  }
  for (const row of audits("secret.resolve")) assert.ok(!JSON.stringify(row.detail).includes("canary"), "the resolve rows hold names only");
});

// ---------------------------------------------------------------- 65, 66, 20: the start sweep (POSIX)

/** A process that stands for a browser: it leads its own group, as Playwright's browser does on POSIX, and holds the text in its command line. */
function fakeBrowser(holds: string): { child: ChildProcess; ended: () => boolean } {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)", "--", `--user-data-dir=${holds}`], { detached: true, stdio: "ignore" });
  child.unref();
  let ended = false;
  child.once("exit", () => (ended = true));
  return { child, ended: () => ended };
}

// A random token per test: the real `ps` search kills any process on the machine whose command line holds it, and a fixed token would
// reach another worktree's server (the e2e server's own token is e2e-token-0123456789abcdef).
test("AC20 (sweep): at start, a leftover run folder and the process that holds its token are removed; a process that does not hold it, and a folder that is no token, are left alone", posixOnly, async (t) => {
  const TOKEN = randomBytes(8).toString("hex");
  const dir = await mkdtemp(join(tmpdir(), "tb-054a2-sweep-"));
  const spawned: ChildProcess[] = [];
  t.after(async () => {
    for (const child of spawned) child.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  });
  const run = join(dir, "sign-in", TOKEN);
  await mkdir(join(run, "a"), { recursive: true });
  await writeFile(join(run, "state.json"), '{"cookies":[]}');
  const stray = join(dir, "sign-in", "not-a-token-folder");
  await mkdir(stray, { recursive: true });
  const leftover = fakeBrowser(join(run, "a"));
  const bystander = fakeBrowser(join(dir, "elsewhere"));
  const notAToken = fakeBrowser(join(stray, "a"));
  spawned.push(leftover.child, bystander.child, notAToken.child);
  await until("the fake browsers to show in the process list", async () => (await holding(TOKEN)).length > 0 && (await holding("not-a-token-folder")).length > 0);

  await sweepSignIn(dir);

  await until("the process that holds the token to be killed", () => leftover.ended());
  assert.equal(await stat(run).then(() => true, () => false), false, "the leftover run folder is removed");
  assert.equal(bystander.ended(), false, "a process without the token is not touched");
  assert.equal(notAToken.ended(), false, "a folder whose name is no 16-character hex token never reaches the process search");
  assert.equal((await holding(TOKEN)).length, 0);
});

test("AC20 (sweep): with no sign-in folder at all the sweep resolves and touches no process", posixOnly, async (t) => {
  const TOKEN = randomBytes(8).toString("hex");
  const dir = await mkdtemp(join(tmpdir(), "tb-054a2-sweep-none-"));
  const bystander = fakeBrowser(join(dir, "sign-in", TOKEN, "a"));
  t.after(async () => {
    bystander.child.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  });
  await until("the fake browser to show in the process list", async () => (await holding(TOKEN)).length > 0);
  // The folder was never made: its absence is the proof that no check was running, so a process holding such a path is not ours to kill.
  await sweepSignIn(dir);
  assert.equal(bystander.ended(), false);
  await mkdir(join(dir, "sign-in"), { recursive: true });
  await sweepSignIn(dir);
  assert.equal(bystander.ended(), false, "an empty sign-in folder spawns no search either");
});

// ---------------------------------------------------------------- a real server: stop and crash during a check

interface Child {
  child: ChildProcess;
  dir: string;
  port: number;
  token: string;
  exit: Promise<number | null>;
  stderr: () => string;
  call: (method: string, path: string, json?: unknown) => Promise<{ status: number; json: Json }>;
}

/** Starts the server as the desktop shell does (an IPC channel) on `dir`. The vault key comes from a passphrase, so a second start of the same folder (after a crash) opens the same vault. */
async function startChild(dir: string, env: NodeJS.ProcessEnv = {}): Promise<Child> {
  const port = await freePort();
  const child = spawn(process.execPath, ["--import", HOOK, MAIN, "--port", String(port), "--data-dir", dir, "--passphrase-stdin"], { stdio: ["pipe", "ignore", "pipe", "ipc"], env: { ...process.env, ...env } });
  child.stdin!.end("tb-054a2-passphrase\n");
  let text = "";
  child.stderr!.on("data", (chunk: Buffer) => (text += chunk));
  const exit = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
  const ready = await new Promise<{ token: string }>((done, fail) => {
    const timer = setTimeout(() => fail(new Error("no ready message within 30 s; stderr: " + text)), 30_000);
    child.on("message", (message: { type?: string; token?: string }) => {
      if (message.type !== "ready") return;
      clearTimeout(timer);
      done({ token: message.token! });
    });
    void exit.then(() => {
      clearTimeout(timer);
      fail(new Error("exited before ready; stderr: " + text));
    });
  });
  const call: Child["call"] = (method, path, json) =>
    new Promise((done, fail) => {
      const headers: Record<string, string> = {
        Host: `127.0.0.1:${port}`,
        Cookie: `test_bench_session=${ready.token}`,
        ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
        ...(json !== undefined ? { "Content-Type": "application/json" } : {}),
      };
      const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => done({ status: res.statusCode ?? 0, json: chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null }));
      });
      req.on("error", fail);
      req.end(json === undefined ? undefined : JSON.stringify(json));
    });
  return { child, dir, port, token: ready.token, exit, stderr: () => text, call };
}

/** An environment on `baseUrl` of a running child, with the two secrets and a confirmed recipe. */
async function seedChild(server: Child, baseUrl: string): Promise<string> {
  const project = (await server.call("POST", "/projects", { name: "Child check" })).json.id as string;
  const environment = (await server.call("POST", `/projects/${project}/environments`, { name: "staging", baseUrl })).json.id as string;
  for (const [name, value] of [["TB_USER", USER_VALUE], ["TB_PASS", PASS_VALUE]]) assert.equal((await server.call("PUT", `/projects/${project}/secrets`, { environmentId: environment, name, kind: "env", value })).status, 200, name);
  const saved = await server.call("PUT", `/environments/${environment}/test-account`, RECIPE);
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  return environment;
}

async function childSetup(t: TestContext, quirks: Quirks) {
  const base = await mkdtemp(join(tmpdir(), "tb-054a2-child-"));
  const dir = await prepareDataDir(join(base, "data"));
  const app = await fakeApp(quirks);
  const started: Child[] = [];
  t.after(async () => {
    for (const server of started) server.child.kill("SIGKILL");
    await app.close();
    // A browser a failed test left behind must not outlive it.
    for (const line of await holding(needleOf(base))) {
      try {
        process.kill(-Number(line.trim().split(/\s+/)[0]), "SIGKILL");
      } catch {
        // already gone
      }
    }
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  return {
    base,
    dir,
    app,
    start: async (env?: NodeJS.ProcessEnv) => {
      const server = await startChild(dir, env);
      started.push(server);
      return server;
    },
  };
}

test("AC20 (stop): a server stopped during a check exits, and then no browser holds the run folder and no run folder is left", needsChildBrowser, async (t) => {
  const { base, dir, app, start } = await childSetup(t, { hangHome: true });
  const server = await start();
  const environment = await seedChild(server, app.origin);
  const answer = server.call("POST", `/environments/${environment}/test-account/check`).catch(() => null);
  await until("the check's browser to start", async () => (await holding(needleOf(base))).length > 0, 60_000);
  assert.equal((await entries(join(dir, "sign-in"))).length, 1, "the run folder exists while the check runs");
  server.child.send({ type: "shutdown" });
  const code = await Promise.race([server.exit, new Promise<string>((done) => setTimeout(() => done("still running 30 s after shutdown"), 30_000).unref())]);
  assert.equal(code, 0, "the server exits");
  await answer;
  assert.deepEqual(await entries(join(dir, "sign-in")), [], "no run folder is left after the stop");
  await until("no browser holds the run folder after the stop", async () => (await holding(needleOf(base))).length === 0, 20_000);
  for (const value of [USER_VALUE, PASS_VALUE]) assert.ok(!server.stderr().includes(value), "no secret value on the server's stderr");
});

test("AC20 (crash, POSIX): a server killed with SIGKILL during a check leaves nothing once the next start of the same data directory is ready: no browser, no run folder", needsChildBrowser, async (t) => {
  const { base, dir, app, start } = await childSetup(t, { hangHome: true });
  const first = await start();
  const environment = await seedChild(first, app.origin);
  const answer = first.call("POST", `/environments/${environment}/test-account/check`).catch(() => null);
  await until("the check's browser to start", async () => (await holding(needleOf(base))).length > 0, 60_000);
  first.child.kill("SIGKILL");
  await first.exit;
  await answer;
  assert.equal((await entries(join(dir, "sign-in"))).length, 1, "the crash left its run folder: the witness the next start's sweep works from");
  // Either the browser went with its pipe, or it is still there and its folder is the only witness: the sweep of the next start finds it.
  const second = await start();
  const healthy = await new Promise<number>((done, fail) => {
    const req = httpRequest({ host: "127.0.0.1", port: second.port, path: "/healthz", agent: false, headers: { Host: `127.0.0.1:${second.port}` } }, (res) => {
      res.resume();
      res.on("end", () => done(res.statusCode ?? 0));
    });
    req.on("error", fail);
    req.end();
  });
  assert.equal(healthy, 200);
  assert.deepEqual(await entries(join(dir, "sign-in")), [], "the run folder is removed before the server answers");
  // The kill of the sweep is asynchronous: the process list may still show the browser for a moment after the folder is gone.
  await until("no browser of the dead server is left", async () => (await holding(needleOf(base))).length === 0, 10_000);
});

test("AC71 (no secret on stderr): with Playwright's debug log on (DEBUG=pw:*), a successful check from a real server writes no secret value to stderr and leaves nothing", needsChildBrowser, async (t) => {
  const { base, dir, app, start } = await childSetup(t, {});
  const server = await start({ DEBUG: "pw:*" });
  const environment = await seedChild(server, app.origin);
  const reply = await server.call("POST", `/environments/${environment}/test-account/check`);
  assert.deepEqual([reply.status, reply.json], [200, { signedIn: true }]);
  assert.deepEqual(await entries(join(dir, "sign-in")), []);
  await until("no browser holds the run folder", async () => (await holding(needleOf(base))).length === 0, 20_000);
  for (const value of [USER_VALUE, PASS_VALUE]) assert.ok(!server.stderr().includes(value), "no secret value on the server's stderr, DEBUG on");
  assert.ok(!JSON.stringify(reply.json).includes(app.origin), "no URL in the answer");
});

// Last in the file: the stop is for the life of the process, so every later check of this process would be refused too.
test("L2: after stopSignIn (the server is stopping) a new check is refused before a browser starts; nothing is typed and no run folder is made", needsBrowser, async (t) => {
  const app = await fakeApp();
  t.after(() => app.close());
  const { environmentId } = await account(local, app.origin);
  await stopSignIn();
  const reply = await check(environmentId);
  assert.ok(reply.status >= 400, "refused, not run: " + JSON.stringify(reply));
  assert.notEqual(reply.json?.error, "browser-missing", "a refusal for the stop, not a missing browser");
  assert.deepEqual(app.hits, [], "no browser visited the app");
  assert.deepEqual(await entries(join(local.dataDir, "sign-in")).then((names) => names.filter((name) => !leaked.has(name))), [], "no run folder was made");
  assert.equal((await holding(needleOf(local.base))).length, 0, "no browser was started");
});
