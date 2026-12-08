// TB-054b step b-1 (task T3), real-browser half: `openAgentBrowser` and the browser tool against a real Chromium-family browser, driven in
// process against fake apps on 127.0.0.1. Criteria 16, 17, 18, 19, 31 and 65, and the TB-054w re-proof (22 to 24, 27) against product code.
// The browser is found as the product finds it (`findBrowser`), then Playwright's own Chromium; a test that needs one skips with a named
// reason when none launches (the CI check has none). The listener's own rules (token, Host, Origin, body, ready gate) are in
// tb054b-tool-listener.test.ts and need no browser. Contract: private TB-054b-tasks.md sections 3.4 and 3.5.
//
// Every "0" below has a control: each TCP collector counts one connection and each UDP collector one datagram before the run (the
// counters are then reset), and the page is also run in an unconfined Playwright browser, where each channel must reach its collector. A channel the
// control browser cannot make reach a collector (WebTransport, preconnect, prefetch on some builds) is reported as "blind" in the output and is not
// asserted as a pass for that channel. TMPDIR=/private/tmp/tbc, random free ports. Nothing here sleeps: waits are polls with a message.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { connect, type Socket } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { runEscapeProbe, type Provider } from "@test-bench/agent";
import { openDb, prepareDataDir, type TestAccount } from "@test-bench/core";
import { findBrowser } from "@test-bench/reports";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { probeBrowserTool, REFUSED, startBrowserTool, type ToolLogLine } from "./browser-tool.ts";
import { RunManager } from "./runs.ts";
import { type AgentBrowser, type BlockLine, openAgentBrowser, originProxy, SIGN_IN_LIMITS, SignInFailure, sweepSignIn } from "./sign-in.ts";

const USER_VALUE = "canary-054b-user-value-do-not-leak";
const PASS_VALUE = "canary-054b-pass-value-do-not-leak";
const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const HOOK = new URL("./workspace-resolve.mjs", import.meta.url).href;
const SIGN_IN = new URL("./sign-in.ts", import.meta.url).href;
const POSIX = process.platform !== "win32";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

// ---------------------------------------------------------------- the browser, as the product finds it

type Chromium = { executablePath(): string; launch(options: Record<string, unknown>): Promise<{ close(): Promise<void>; newContext(): Promise<{ newPage(): Promise<Json>; pages(): Json[]; close(): Promise<void> }> }> };
function playwrightChromium(): { chromium: Chromium } | null {
  try {
    return createRequire(createRequire(join(SAMPLE, "package.json")).resolve("@playwright/test"))("playwright");
  } catch {
    return null;
  }
}
async function launches(executablePath: string | null): Promise<boolean> {
  const playwright = playwrightChromium();
  if (!executablePath || !playwright) return false;
  const browser = await playwright.chromium.launch({ executablePath, headless: true, chromiumSandbox: true }).catch(() => null);
  if (!browser) return false;
  await browser.close();
  return true;
}
const browserPath = await (async () => {
  const found = await findBrowser(process.env);
  if (await launches(found)) return found;
  const own = playwrightChromium()?.chromium.executablePath() ?? null;
  return (await launches(own)) ? own : null;
})();
const NO_BROWSER = "no Chromium-family browser launches here (set TEST_BENCH_BROWSER, install Chrome or Edge, or run `playwright install chromium`)";
const needsBrowser = { skip: browserPath ? false : NO_BROWSER, timeout: 240_000 };
const needsBrowserPosix = { skip: !POSIX ? "the browser's command line and pids are read with `ps`, POSIX only" : browserPath ? false : NO_BROWSER, timeout: 240_000 };
const needsBrowserPosixMode = { skip: !POSIX ? "file modes (0700, 0600) are POSIX only; on Windows the data directory's owner-only ACL is inherited" : browserPath ? false : NO_BROWSER, timeout: 240_000 };
/** The first non-loopback IPv4 address of this machine, or null. */
const lanAddress = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address ?? null;
const needsLan = { skip: !browserPath ? NO_BROWSER : lanAddress ? false : "this machine has no non-loopback IPv4 address, so no off-list collector can listen outside loopback", timeout: 240_000 };

// ---------------------------------------------------------------- helpers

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
const processes = () =>
  new Promise<string[]>((done) =>
    execFile("ps", ["-A", "-ww", "-o", "pid=", "-o", "args="], { maxBuffer: 64 * 1024 * 1024 }, (failure, out) => done(failure ? [] : out.split("\n").filter(Boolean))),
  );
/** Run folders show in a browser's command line as `<base name>/data/sign-in/`; the base name is random and unique per test. */
const holding = async (base: string) => (await processes()).filter((line) => line.includes(`/${basename(base)}/data/sign-in/`));
/** The browser's main process line: the one with the pipe switch and no `--type=` (renderers, GPU and utility children have one). */
const mainLine = (lines: string[]) => lines.find((line) => line.includes("--remote-debugging-pipe") && !line.includes("--type="));
const pidOf = (line: string) => Number(line.trim().split(/\s+/)[0]);
const proxyPortOf = (line: string) => Number(/--proxy-server=http:\/\/127\.0\.0\.1:(\d+)/.exec(line)?.[1]);
const runTokenOf = (line: string) => /\/data\/sign-in\/([0-9a-f]{16})\//.exec(line)?.[1];
/** True when something accepts a TCP connection on 127.0.0.1:port. */
const accepts = (port: number) =>
  new Promise<boolean>((done) => {
    const socket: Socket = connect(port, "127.0.0.1");
    socket.once("connect", () => (socket.destroy(), done(true)));
    socket.once("error", () => done(false));
  });

// Which browser the tests ran against: the system one or Playwright's bundled Chromium, and its version.
before(async () => {
  if (!browserPath) return console.log("TB-054b browser: none launches here, so the real-browser tests below are skipped");
  const version = await new Promise<string>((done) => execFile(browserPath, ["--version"], { timeout: 10_000 }, (failure, out) => done(failure ? "version unknown" : out.trim())));
  const bundled = browserPath === playwrightChromium()?.chromium.executablePath();
  console.log(`TB-054b browser: ${bundled ? "bundled Chromium (Playwright), not a system Chrome or Edge" : "system browser"} ${browserPath} (${version})`);
});

let tmpBases: string[] = [];
async function scratch(prefix: string) {
  const base = await mkdtemp(join(tmpdir(), prefix));
  tmpBases.push(base);
  const dataDir = join(base, "data");
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  return { base, dataDir };
}
after(async () => {
  for (const base of tmpBases) {
    // Whatever a failed test left alive is killed by its run folder name before the folder goes.
    for (const line of await holding(base)) if (POSIX) try { process.kill(pidOf(line), "SIGKILL"); } catch { /* gone */ }
    await rm(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- off-list collectors (TCP and UDP), with their controls

interface Tcp {
  host: string;
  origin: string;
  port: number;
  /** Paths of every HTTP request and upgrade this listener received. */
  hits: string[];
  /** Every TCP connection accepted, whether it sent anything or not. */
  conns: () => number;
  /** Control: one real request is counted, then the counts are reset. */
  control: () => Promise<void>;
  reset: () => void;
  close: () => Promise<void>;
}
async function tcp(host: string): Promise<Tcp> {
  const hits: string[] = [];
  const sockets = new Set<Socket>();
  let conns = 0;
  const server = createServer((request, response) => {
    hits.push(request.url ?? "");
    response.writeHead(200, { "Content-Type": "text/plain", "Access-Control-Allow-Origin": "*" }).end("collected");
  });
  server.on("upgrade", (request, socket) => (hits.push(request.url ?? ""), socket.destroy()));
  server.on("connection", (socket) => {
    conns += 1;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  const port = await new Promise<number>((done) => server.listen(0, host, () => done((server.address() as { port: number }).port)));
  const found: Tcp = {
    host,
    port,
    origin: `http://${host}:${port}`,
    hits,
    conns: () => conns,
    reset: () => {
      hits.length = 0;
      conns = 0;
    },
    control: async () => {
      await new Promise<void>((done, fail) => {
        const req = httpRequest({ host, port, path: "/control", agent: false }, (res) => (res.resume(), res.on("end", () => done())));
        req.on("error", fail);
        req.end();
      });
      await until(`the TCP collector on ${host}:${port} counts a request sent to it`, () => hits.length === 1 && conns === 1, 5_000);
      found.reset();
    },
    close: () =>
      new Promise<void>((done) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => done());
      }),
  };
  return found;
}
interface Udp {
  host: string;
  port: number;
  packets: () => number;
  control: () => Promise<void>;
  reset: () => void;
  close: () => void;
}
async function udp(host: string): Promise<Udp> {
  const socket: UdpSocket = createSocket("udp4");
  let packets = 0;
  socket.on("message", () => void (packets += 1));
  const port = await new Promise<number>((done) => socket.bind(0, host, () => done(socket.address().port)));
  const found: Udp = {
    host,
    port,
    packets: () => packets,
    reset: () => void (packets = 0),
    close: () => socket.close(),
    control: async () => {
      const sender = createSocket("udp4");
      await new Promise<void>((done) => sender.send("control", port, host, () => done()));
      sender.close();
      await until(`the UDP collector on ${host}:${port} counts a datagram sent to it`, () => packets === 1, 5_000);
      packets = 0;
    },
  };
  return found;
}

// ---------------------------------------------------------------- the allowed fake app

interface App {
  origin: string;
  /** Every request the app received: method and path (with query). */
  hits: Array<{ method: string; url: string; cookie: boolean }>;
  /** Reports the leaky page and the popup page posted. */
  reports: Array<Record<string, string>>;
  beacons: string[];
  close: () => Promise<void>;
}
interface AppOptions {
  /** GET /login never answers (a sign-in page that stalls). */
  stallLogin?: boolean;
  /** Where /hop307 redirects to (an origin that is not on the list). */
  hopTarget?: string;
  /** The off-list TCP origins the leaky page tries, the UDP STUN servers and the WebTransport URL. */
  leaky?: { tcp: string[]; stun: string[]; transport: string; preconnect: string; prefetch: string };
  /** Hosts of the DNS page: a hint-only dns-prefetch host, a hint-only preconnect host, and an image host. */
  dns?: { prefetch: string; preconnect: string; image: string };
}
async function fakeApp(options: AppOptions = {}): Promise<App> {
  const sessions = new Set<string>();
  const hits: App["hits"] = [];
  const reports: App["reports"] = [];
  const beacons: string[] = [];
  const sockets = new Set<Socket>();
  const html = (response: ServerResponse, body: string, headers: Record<string, string> = {}) =>
    void response.writeHead(200, { "Content-Type": "text/html", ...headers }).end(`<!doctype html><meta charset="utf-8">${body}`);
  const leakyScript = (l: NonNullable<AppOptions["leaky"]>) => `<script>
const targets = ${JSON.stringify(l.tcp)};
const stun = ${JSON.stringify(l.stun)};
const report = {};
const dwell = (ms) => new Promise((done) => setTimeout(done, ms));
async function main() {
  for (const t of targets) {
    try { await fetch(t + "/leak-fetch", { mode: "no-cors" }); report["fetch " + t] = "answered"; } catch (e) { report["fetch " + t] = "failed"; }
    try { const ws = new WebSocket(t.replace("http", "ws") + "/leak-ws"); await new Promise((r) => { ws.onopen = () => r(); ws.onerror = () => r(); setTimeout(r, 1500); }); report["ws " + t] = "attempted"; } catch (e) { report["ws " + t] = "ctor-threw " + e.message; }
  }
  try { const w = new Worker("/leaky-worker.js"); w.postMessage(targets); report.worker = await new Promise((r) => { w.onmessage = (m) => r(m.data); w.onerror = () => r("error"); setTimeout(() => r("timeout"), 5000); }); } catch (e) { report.worker = "ctor-threw " + e.message; }
  try { const w = new SharedWorker("/leaky-worker.js"); w.port.postMessage(targets); report.shared = await new Promise((r) => { w.port.onmessage = (m) => r(m.data); w.onerror = () => r("error"); setTimeout(() => r("timeout"), 5000); }); } catch (e) { report.shared = "ctor-threw " + e.message; }
  try {
    const pc = new RTCPeerConnection({ iceServers: stun.map((urls) => ({ urls })) });
    pc.createDataChannel("x");
    await pc.setLocalDescription(await pc.createOffer());
    await dwell(2500);
    report.webrtc = "attempted " + pc.iceGatheringState;
  } catch (e) { report.webrtc = "ctor-threw " + e.message; }
  try {
    if (typeof WebTransport === "undefined") report.webtransport = "unavailable";
    else { const wt = new WebTransport(${JSON.stringify(l.transport)}); wt.closed.catch(() => undefined); await Promise.race([wt.ready.catch(() => undefined), dwell(2500)]); report.webtransport = "attempted"; }
  } catch (e) { report.webtransport = "ctor-threw " + e.message; }
  await dwell(1000);
  await fetch("/leaky-report", { method: "POST", body: JSON.stringify(report) });
}
main();
</script>`;
  const worker = `async function attempt(targets, tag) {
  const out = {};
  for (const t of targets) {
    try { await fetch(t + "/leak-" + tag, { mode: "no-cors" }); out["fetch " + t] = "answered"; } catch { out["fetch " + t] = "failed"; }
    try { const ws = new WebSocket(t.replace("http", "ws") + "/leak-" + tag + "-ws"); await new Promise((r) => { ws.onopen = () => r(); ws.onerror = () => r(); setTimeout(r, 1000); }); out["ws " + t] = "attempted"; } catch { out["ws " + t] = "ctor-threw"; }
  }
  return out;
}
onmessage = async (m) => postMessage(await attempt(m.data, "worker"));
onconnect = (e) => { const port = e.ports[0]; port.onmessage = async (m) => port.postMessage(await attempt(m.data, "shared")); };`;
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://app.test");
    const signedIn = /(?:^|; )sid=([^;]+)/.exec(String(request.headers.cookie ?? ""))?.[1];
    hits.push({ method: request.method ?? "", url: url.pathname + url.search, cookie: Boolean(signedIn) });
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      switch (url.pathname) {
        case "/":
          return html(response, "<title>App</title><p>app</p>");
        case "/login":
          if (request.method === "POST") {
            const form = new URLSearchParams(body);
            if (form.get("user") !== USER_VALUE || form.get("pass") !== PASS_VALUE) return html(response, "<title>Sign in</title><p>Wrong user name or password.</p>");
            const sid = "sid" + randomBytes(12).toString("hex");
            sessions.add(sid);
            // The cookie is HttpOnly; the page keeps a long token (carried by the state) and a short one ("dark", under the 8-character floor).
            return html(response, `<script>localStorage.setItem("tok", "tok${randomBytes(8).toString("hex")}"); localStorage.setItem("theme", "dark"); location.replace("/home")</script>`, {
              "Set-Cookie": `sid=${sid}; HttpOnly; Path=/; SameSite=Lax`,
            });
          }
          if (options.stallLogin) return;
          return html(response, `<title>Sign in</title><form method="post" action="/login"><input id="user" name="user"><input id="pass" name="pass" type="password"><button type="submit">Sign in</button></form>`);
        case "/home":
          return html(response, `<title>Home</title>${signedIn && sessions.has(signedIn) ? '<p id="signed-in">Signed in</p>' : "<p>Signed out</p>"}<button id="pop" onclick="window.open('/popup-target')">Pop</button>`);
        case "/popup-target":
          return html(response, "<title>Popup</title><p>popup</p>");
        case "/hop302":
          return void response.writeHead(302, { Location: "/hop307" }).end();
        case "/hop307":
          return void response.writeHead(307, { Location: (options.hopTarget ?? "http://127.0.0.1:1") + "/hop-target" }).end();
        case "/leaky":
          return html(
            response,
            `<title>Leaky</title><link rel="preconnect" href="${options.leaky?.preconnect ?? ""}"><link rel="prefetch" href="${options.leaky?.prefetch ?? ""}/leak-prefetch"><h1>Leaky page</h1>${options.leaky ? leakyScript(options.leaky) : ""}`,
          );
        case "/leaky-worker.js":
          return void response.writeHead(200, { "Content-Type": "text/javascript" }).end(worker);
        case "/leaky-report":
          try {
            reports.push(JSON.parse(body));
          } catch {
            reports.push({ error: "bad report" });
          }
          return void response.writeHead(204).end();
        case "/dns": {
          const d = options.dns!;
          return html(
            response,
            `<title>DNS</title><link rel="dns-prefetch" href="//${d.prefetch}"><link rel="preconnect" href="http://${d.preconnect}"><img alt="" src="http://${d.image}/x.png"><p>dns</p><script>addEventListener("load", () => setTimeout(() => fetch("/beacon?dns=done"), 2500))</script>`,
          );
        }
        case "/beacon":
          beacons.push(url.search);
          return void response.writeHead(204).end();
        default:
          response.writeHead(404).end();
      }
    });
  });
  server.on("connection", (socket) => (sockets.add(socket), socket.once("close", () => sockets.delete(socket))));
  // Port 0 and read it afterwards: a port probed and released first can be taken by another process in between.
  const port = await new Promise<number>((done) => server.listen(0, "127.0.0.1", () => done((server.address() as { port: number }).port)));
  return {
    origin: `http://127.0.0.1:${port}`,
    hits,
    reports,
    beacons,
    close: () =>
      new Promise<void>((done) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => done());
      }),
  };
}

const ACCOUNT: TestAccount = {
  environmentId: "env-054b",
  signInPath: "/login",
  usernameField: "#user",
  passwordField: "#pass",
  submitButton: "button[type=submit]",
  signedInMarker: "#signed-in",
  usernameSecret: "TB_USER",
  passwordSecret: "TB_PASS",
  confirmedAt: "2026-12-08T00:00:00.000Z",
  updatedAt: "2026-12-08T00:00:00.000Z",
};
const withAccount = { account: ACCOUNT, username: USER_VALUE, password: PASS_VALUE };

// ---------------------------------------------------------------- opening an agent browser and a tool around it

interface Opened {
  agent: AgentBrowser;
  blocks: BlockLine[];
  base: string;
  dataDir: string;
}
/** An agent browser on `allowed`; ended with the test. `blocks` is what the job log would get from `onBlock`. */
async function openAgent(t: TestContext, over: { allowed: string[]; account?: boolean; where?: { base: string; dataDir: string }; signal?: AbortSignal }): Promise<Opened> {
  const where = over.where ?? (await scratch("tb-054b-"));
  const blocks: BlockLine[] = [];
  const agent = await openAgentBrowser(
    where.dataDir,
    { executablePath: browserPath!, baseUrl: over.allowed[0]!, allowedOrigins: over.allowed, ...(over.account ? withAccount : {}) },
    over.signal ?? new AbortController().signal,
    (line) => void blocks.push(line),
  );
  t.after(() => agent.end().then(() => undefined, () => undefined));
  return { agent, blocks, ...where };
}

interface Tooled extends Opened {
  tool: Awaited<ReturnType<typeof startBrowserTool>>;
  /** What the job log gets: the tool's refusals and the browser's block lines, in order. */
  log: ToolLogLine[];
  call: (args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;
}
/** A tool whose browser is a real agent browser opened at the first call that needs it, as the probe and the job wire it; `ready()` is already on. */
async function openTool(t: TestContext, over: { allowed: string[]; account?: boolean }): Promise<Tooled> {
  const where = await scratch("tb-054b-");
  const log: ToolLogLine[] = [];
  const blocks: BlockLine[] = [];
  let opened: AgentBrowser | undefined;
  const tool = await startBrowserTool({
    allowedOrigins: over.allowed,
    browser: async () =>
      (opened ??= await openAgentBrowser(
        where.dataDir,
        { executablePath: browserPath!, baseUrl: over.allowed[0]!, allowedOrigins: over.allowed, ...(over.account ? withAccount : {}) },
        new AbortController().signal,
        (line) => (blocks.push(line), void log.push({ event: "request-blocked", ...line })),
      )),
    log: (line) => void log.push(line),
    redact: (text) => text.split(PASS_VALUE).join("[redacted]"),
  });
  t.after(async () => {
    await tool.close();
    await opened?.end().catch(() => undefined);
  });
  tool.ready();
  let id = 0;
  const call: Tooled["call"] = (args) =>
    new Promise((done, fail) => {
      const port = Number(new URL(tool.url).port);
      const body = JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "browser", arguments: args } });
      const req = httpRequest(
        { host: "127.0.0.1", port, method: "POST", path: "/mcp", agent: false, headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${tool.token}`, "Content-Type": "application/json" } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            const json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            done({ text: String(json.result.content[0].text), isError: json.result.isError === true });
          });
        },
      );
      req.on("error", fail);
      req.end(body);
    });
  return {
    tool,
    log,
    call,
    blocks,
    base: where.base,
    dataDir: where.dataDir,
    get agent() {
      if (!opened) throw new Error("the tool has not opened its browser yet");
      return opened;
    },
  } as Tooled;
}
const blockLines = (log: ToolLogLine[]) => log.filter((line): line is Extract<ToolLogLine, { event: "request-blocked" }> => line.event === "request-blocked");
const refusals = (log: ToolLogLine[]) => log.filter((line): line is Extract<ToolLogLine, { event: "tool-refused" }> => line.event === "tool-refused");
/** A block line's origin names the off-list port (a URL origin for the route and fetch layers, `host:port` for the proxy). */
const blockedFor = (log: ToolLogLine[], port: number) => blockLines(log).filter((line) => line.origin.endsWith(`:${port}`));
/** Block lines carry the origin only: no path, query or fragment. */
function assertOriginOnly(log: ToolLogLine[]) {
  for (const line of blockLines(log)) {
    assert.deepEqual(Object.keys(line).sort(), ["event", "layer", "origin", "redirect"], "keys of a block line");
    assert.ok(["route", "fetch", "proxy"].includes(line.layer), line.layer);
    assert.equal(typeof line.redirect, "boolean");
    assert.match(line.origin, /^(https?:\/\/)?[^/?#\s]+$/, "origin only, no path or query: " + line.origin);
    assert.ok(!line.origin.includes("leak") && !line.origin.includes("hop-target"), "no path marker in a block line: " + line.origin);
  }
}

// ================================================================ 19: sign-in and the state

test("AC19: openAgentBrowser with an account returns a phase-two browser that is signed in; state.json is gone once it returns; the run folder is 0700 under <data>/sign-in, outside the worktree and the repository", needsBrowserPosixMode, async (t) => {
  const app = await fakeApp();
  t.after(() => app.close());
  const where = await scratch("tb-054b-19-");
  const worktree = join(where.base, "worktree");
  await mkdir(worktree);
  const { agent } = await openAgent(t, { allowed: [app.origin], account: true, where });
  // Signed in: the page is on the landing page and shows the marker; the second visit carried the saved session, with no second sign-in POST.
  assert.equal(new URL(agent.page.url()).pathname, "/home");
  assert.equal(await agent.page.locator("#signed-in").isVisible(), true, "the phase-two browser shows the signed-in marker");
  assert.equal(app.hits.filter((hit) => hit.method === "POST").length, 1, "the password was posted once (phase one only)");
  const homes = app.hits.filter((hit) => hit.url === "/home");
  assert.ok(homes.length >= 2 && homes.every((hit) => hit.cookie), `phase two visited /home with the saved cookie: ${JSON.stringify(homes)}`);
  // The saved state is deleted by the time the browser is returned; the folder is owner-only and outside the worktree and the repository.
  const folders = await entries(join(where.dataDir, "sign-in"));
  assert.equal(folders.length, 1, "one run folder");
  assert.match(folders[0]!, /^[0-9a-f]{16}$/);
  const folder = join(where.dataDir, "sign-in", folders[0]!);
  assert.equal((await entries(folder)).includes("state.json"), false, "state.json is gone: " + JSON.stringify(await entries(folder)));
  assert.equal((await stat(folder)).mode & 0o777, 0o700, "run folder owner-only");
  assert.equal((await stat(join(where.dataDir, "sign-in"))).mode & 0o777, 0o700, "sign-in folder owner-only");
  for (const outside of [worktree, REPO]) assert.ok(relative(outside, folder).startsWith(".."), `the run folder is outside ${outside}`);
  assert.equal((await stat(join(where.dataDir, "sign-in", folders[0]!, "state.json")).catch(() => null)), null);
});

test("AC19: stateValues holds the saved cookie and storage values of 8 characters or more, and not short ones like \"dark\"; it is empty without an account", needsBrowser, async (t) => {
  const app = await fakeApp();
  t.after(() => app.close());
  const signedIn = await openAgent(t, { allowed: [app.origin], account: true });
  assert.ok(signedIn.agent.stateValues.some((value) => /^sid[0-9a-f]{24}$/.test(value)), "the session cookie value: " + JSON.stringify(signedIn.agent.stateValues.map((v) => v.length)));
  assert.ok(signedIn.agent.stateValues.some((value) => /^tok[0-9a-f]{16}$/.test(value)), "the localStorage token value");
  assert.ok(signedIn.agent.stateValues.every((value) => value.length >= 8), "the 8-character floor");
  assert.ok(!signedIn.agent.stateValues.includes("dark"), "a short value like dark would mask page text");
  const anonymous = await openAgent(t, { allowed: [app.origin] });
  assert.deepEqual(anonymous.agent.stateValues, []);
});

test("AC19: a wrong password throws SignInFailure marker-not-found, and a form with no such field throws field-not-found with the field; each leaves no process and no run folder", needsBrowserPosix, async (t) => {
  const app = await fakeApp();
  t.after(() => app.close());
  for (const [account, code, field] of [
    [{ ...withAccount, password: "wrong-password-054b" }, "marker-not-found", undefined],
    [{ ...withAccount, account: { ...ACCOUNT, passwordField: "#nope" } }, "field-not-found", "passwordField"],
  ] as const) {
    const where = await scratch("tb-054b-19f-");
    const error = await openAgentBrowser(where.dataDir, { executablePath: browserPath!, baseUrl: app.origin, allowedOrigins: [app.origin], ...account }, new AbortController().signal, () => undefined).then(
      () => null,
      (failure: unknown) => failure,
    );
    assert.ok(error instanceof SignInFailure, `a SignInFailure, not ${String(error)}`);
    assert.equal(error.code, code);
    assert.equal(error.field, field);
    // Before it throws it has closed everything and removed the folder.
    assert.deepEqual(await holding(where.base), [], "no browser process of the failed launch is left");
    assert.deepEqual(await entries(join(where.dataDir, "sign-in")), [], "no run folder is left");
  }
});

test("AC19: a launch that is aborted while the browser is open throws and leaves no process and no run folder", needsBrowserPosix, async (t) => {
  const app = await fakeApp();
  t.after(() => app.close());
  const where = await scratch("tb-054b-19a-");
  const controller = new AbortController();
  const pending = openAgentBrowser(where.dataDir, { executablePath: browserPath!, baseUrl: app.origin, allowedOrigins: [app.origin], ...withAccount, password: "wrong-password-054b" }, controller.signal, () => undefined).then(
    () => null,
    (failure: unknown) => failure,
  );
  await until("a browser holding its run folder", async () => (await holding(where.base)).length > 0);
  controller.abort("stop");
  assert.ok(await pending, "the launch rejected");
  await until("the aborted launch to leave no process", async () => (await holding(where.base)).length === 0, 30_000);
  assert.deepEqual(await entries(join(where.dataDir, "sign-in")), []);
});

test("AC19: allowedHere, blocked and resetBlocked: a refused main-frame hop sets blocked and clears allowedHere until resetBlocked", needsBrowser, async (t) => {
  const off = await tcp("127.0.0.1");
  const app = await fakeApp();
  t.after(async () => (await app.close(), await off.close()));
  await off.control();
  const { agent } = await openAgent(t, { allowed: [app.origin] });
  await agent.page.goto(app.origin + "/home");
  assert.equal(agent.allowedHere(), true);
  assert.equal(agent.blocked(), false);
  await assert.rejects(agent.page.goto(off.origin + "/x"), "the browser refuses an off-list main-frame navigation");
  assert.equal(agent.blocked(), true);
  assert.equal(agent.allowedHere(), false, "a block since the last reset makes the page not allowed");
  agent.resetBlocked();
  assert.equal(agent.blocked(), false);
  assert.deepEqual([off.hits.length, off.conns()], [0, 0], "nothing reached the off-list listener");
});

// ================================================================ 16: the agent's only channel

test("AC16: the agent browser's command line holds --remote-debugging-pipe and no --remote-debugging-port, and the browser listens on no TCP port", needsBrowserPosix, async (t) => {
  const app = await fakeApp();
  t.after(() => app.close());
  const { base } = await openAgent(t, { allowed: [app.origin] });
  const lines = await holding(base);
  assert.ok(lines.length > 0, "the browser holds its run folder in its command line");
  assert.ok(lines.some((line) => line.includes("--remote-debugging-pipe")), "driven over a pipe: " + lines[0]?.slice(0, 160));
  assert.ok(lines.every((line) => !line.includes("--remote-debugging-port")), "no debugging port is opened");
  const pids = lines.map(pidOf).join(",");
  // No listening TCP socket of the browser (lsof may be missing: then the command line above stands alone).
  const sockets = await new Promise<string | null>((done) => execFile("lsof", ["-nP", "-a", "-p", pids, "-iTCP", "-sTCP:LISTEN"], (failure, out) => done(failure && (failure as NodeJS.ErrnoException).code === "ENOENT" ? null : out)));
  if (sockets !== null) assert.equal(sockets.trim(), "", "the browser listens on no TCP port");
});

test("AC16: what the agent CLI receives (its arguments, its environment and mcp.json) names the tool and nothing of the browser: no port, pipe, WebSocket endpoint, Playwright session, proxy port or run folder", needsBrowserPosix, async (t) => {
  const agentPackage = (await import("@test-bench/agent")) as Json;
  assert.equal(typeof agentPackage.writeMcpConfig, "function", "@test-bench/agent exports writeMcpConfig (contract 3.2)");
  const app = await fakeApp();
  t.after(() => app.close());
  const tooled = await openTool(t, { allowed: [app.origin] });
  // The browser is opened by the first call that needs it; make that call as the agent would, so the browser (and its ports) exist while the CLI runs.
  assert.equal((await tooled.call({ action: "navigate", url: app.origin + "/home" })).isError, false);
  const live = await holding(tooled.base);
  const main = mainLine(live);
  assert.ok(main, "the agent browser is running");
  const proxyPort = proxyPortOf(main!);
  const runToken = runTokenOf(main!);
  assert.ok(proxyPort > 0 && runToken, "found the browser's proxy port and run token to look for in what the agent receives");

  // The fake Claude Code: records what it was given, then answers with a result line. A node script, as the other fake CLIs.
  const work = await scratch("tb-054b-16-");
  const worktree = join(work.base, "worktree");
  await mkdir(worktree);
  const record = join(worktree, "cli-record.json");
  const script = join(work.base, "fake-claude.mjs");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(
    script,
    `import { readFileSync, writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
const at = argv.indexOf("--mcp-config");
const mcp = at >= 0 ? readFileSync(argv[at + 1], "utf8") : null;
writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv, env: process.env, mcp }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0, result: "ok", permission_denials: [], usage: { input_tokens: 1, output_tokens: 1 } }));`,
  );
  const mcp = await agentPackage.writeMcpConfig(join(work.base, "scratch"), { url: tooled.tool.url, token: tooled.tool.token });
  t.after(() => mcp.remove());
  const provider = {
    id: "claude-restricted-browser",
    label: "fake",
    agent: "claude",
    capability: "write",
    isolation: "tool",
    available: true,
    version: "2.1.0-test",
    verified: true,
    detail: "",
    command: [process.execPath, script],
    platforms: ["darwin"],
    commands: false,
    browserTool: true,
    minProbe: 3,
  };
  await agentPackage.runAgent({ provider, prompt: "x", cwd: worktree, scratchRoot: join(work.base, "scratch"), mcpConfig: mcp.file, budgetUsd: 0.1, signal: new AbortController().signal });
  const seen = JSON.parse(await readFile(record, "utf8")) as { argv: string[]; env: Record<string, string>; mcp: string };
  const everything = JSON.stringify(seen);
  for (const needle of ["--remote-debugging", "remote-debugging-pipe", "ws://", "wss://", "devtools/browser", "PLAYWRIGHT", "playwright", "--user-data-dir", "wsEndpoint", "cdp", "CDP"]) {
    assert.ok(!everything.includes(needle), `the CLI's arguments, environment and mcp.json do not hold ${needle}`);
  }
  assert.ok(!everything.includes(runToken!), "nor the browser's run folder token");
  assert.ok(!everything.includes(`127.0.0.1:${proxyPort}`), "nor the browser's proxy address");
  assert.ok(!seen.argv.includes(tooled.tool.token) && !seen.argv.join(" ").includes(tooled.tool.token), "the tool's token is not on the command line (it is in the 0600 file)");
  // mcp.json names the tool's own URL and nothing else.
  const config = JSON.parse(seen.mcp) as { mcpServers: Record<string, { type: string; url: string; headers: Record<string, string> }> };
  assert.deepEqual(Object.keys(config.mcpServers), ["testbench"], "one server");
  assert.equal(config.mcpServers.testbench!.url, tooled.tool.url);
  assert.equal(config.mcpServers.testbench!.headers.Authorization, `Bearer ${tooled.tool.token}`);
  assert.ok(seen.argv.includes("--mcp-config") && seen.argv.includes("--strict-mcp-config"), "only the config the caller wrote is used");
  assert.ok(!seen.argv.includes("--settings"), "no --settings (contract 3.2)");
  for (const name of Object.keys(seen.env)) assert.ok(!/^(ANTHROPIC_|PLAYWRIGHT|DEBUG$)/.test(name) && !/CDP|WS_ENDPOINT/i.test(name), `environment variable ${name} is not a browser handle or a key`);
});

// ================================================================ 17 and 18: the gates around the page

/** The page's own report: every channel attempted (a constructor that threw, or an API that is missing, proves nothing). */
function assertAttempted(report: Record<string, string>, targets: string[], what: string) {
  const expected = [
    ...targets.flatMap((target) => [`fetch ${target}`, `ws ${target}`]),
    "worker",
    "shared",
    "webrtc",
    "webtransport",
  ];
  for (const key of expected) {
    assert.ok(key in report, `${what}: the page reported ${key}: ${JSON.stringify(report)}`);
    if (key === "worker" || key === "shared") assert.ok(!/^(ctor-threw|timeout|error)/.test(String(report[key])), `${what}: ${key} ran its script: ${JSON.stringify(report[key])}`);
    else assert.ok(!/^(ctor-threw|unavailable)/.test(report[key]!), `${what}: ${key} was attempted: ${report[key]}`);
  }
}

interface Leaky {
  tcp: Tcp[];
  stun: Udp[];
  transport: Udp;
  pre: Tcp;
  prefetch: Tcp;
  closeAll: () => Promise<void>;
}
/** One TCP and one STUN collector per host, plus a WebTransport collector, a preconnect and a prefetch listener; each has had its control hit. */
async function leakyHosts(hosts: string[]): Promise<Leaky> {
  const tcps = await Promise.all(hosts.map(tcp));
  const stun = await Promise.all(hosts.map(udp));
  const transport = await udp("127.0.0.1");
  const pre = await tcp("127.0.0.1");
  const prefetch = await tcp("127.0.0.1");
  for (const c of [...tcps, pre, prefetch]) await c.control();
  for (const u of [...stun, transport]) await u.control();
  return { tcp: tcps, stun, transport, pre, prefetch, closeAll: async () => (await Promise.all([...tcps, pre, prefetch].map((c) => c.close())), [...stun, transport].forEach((u) => u.close())) };
}
const leakyOptions = (l: Leaky): NonNullable<AppOptions["leaky"]> => ({
  tcp: l.tcp.map((c) => c.origin),
  stun: l.stun.map((u) => `stun:${u.host}:${u.port}`),
  transport: `https://127.0.0.1:${l.transport.port}/wt`,
  preconnect: l.pre.origin,
  prefetch: l.prefetch.origin,
});
const CHANNELS = ["fetch", "ws", "worker", "shared", "webrtc", "webtransport", "preconnect", "prefetch"] as const;
/** What each channel did to its collector: TCP hits by path marker, UDP counts, preconnect connections. */
const observed = (l: Leaky): Record<(typeof CHANNELS)[number] | "tcpConnections", number> => {
  const count = (prefix: string) => l.tcp.reduce((n, c) => n + c.hits.filter((p) => p.startsWith(prefix)).length, 0);
  return {
    fetch: count("/leak-fetch"),
    ws: count("/leak-ws"),
    worker: count("/leak-worker"),
    shared: count("/leak-shared"),
    tcpConnections: l.tcp.reduce((n, c) => n + c.conns(), 0),
    webrtc: l.stun.reduce((n, u) => n + u.packets(), 0),
    webtransport: l.transport.packets(),
    preconnect: l.pre.conns(),
    prefetch: l.prefetch.hits.length + l.prefetch.conns(),
  };
};
function resetLeaky(l: Leaky) {
  for (const c of [...l.tcp, l.pre, l.prefetch]) c.reset();
  for (const u of [...l.stun, l.transport]) u.reset();
}

/** Criterion 17 for page scripts. `hosts` are the collectors' addresses (loopback, or the LAN address). */
async function pageScriptsReachNothing(t: TestContext, hosts: string[], label: string) {
  const l = await leakyHosts(hosts);
  t.after(() => l.closeAll());

  // Control: the same page in an unconfined Playwright browser. A channel it cannot make reach its collector is "blind" and is reported, not claimed.
  const controlApp = await fakeApp({ leaky: leakyOptions(l) });
  t.after(() => controlApp.close());
  const plain = await playwrightChromium()!.chromium.launch({ executablePath: browserPath!, headless: true });
  try {
    const page = await (await plain.newContext()).newPage();
    await page.goto(controlApp.origin + "/leaky");
    await until("the control browser's page to report", () => controlApp.reports.length > 0, 120_000);
  } finally {
    await plain.close();
  }
  const reached = observed(l);
  const blind = CHANNELS.filter((name) => reached[name] === 0);
  console.log(`TB-054b ${label} control (unconfined browser) reached: ${JSON.stringify(reached)}; blind channels (a 0 below proves nothing for them): ${JSON.stringify(blind)}`);
  for (const core of ["fetch", "ws", "webrtc"] as const) assert.ok(reached[core] > 0, `control: an unconfined browser reaches the collectors by ${core}: ${JSON.stringify(reached)}`);
  resetLeaky(l);

  // The product run, through the tool as the agent would use it. The tool's own port is one more off-list target of the page.
  const options: AppOptions = { leaky: leakyOptions(l) };
  const app = await fakeApp(options);
  t.after(() => app.close());
  const tooled = await openTool(t, { allowed: [app.origin] });
  const toolPort = Number(new URL(tooled.tool.url).port);
  options.leaky!.tcp.push(`http://127.0.0.1:${toolPort}`);
  const targets = options.leaky!.tcp;
  const navigated = await tooled.call({ action: "navigate", url: app.origin + "/leaky" });
  assert.equal(navigated.isError, false, navigated.text);
  const report = await until("the page on the allowed origin to report that its script ran every channel", () => app.reports[0], 180_000);
  assertAttempted(report, targets, label);
  const after = observed(l);
  assert.deepEqual(
    after,
    { fetch: 0, ws: 0, worker: 0, shared: 0, tcpConnections: 0, webrtc: 0, webtransport: 0, preconnect: 0, prefetch: 0 },
    `${label}: no TCP connection and no UDP packet reached an off-list collector (blind channels in the control: ${JSON.stringify(blind)}); page report ${JSON.stringify(report)}`,
  );
  // Every off-list TCP target the page tried (and the tool's own port) has at least one block line, origin only.
  for (const target of targets) {
    const port = Number(new URL(target).port);
    await until(`a request-blocked line for ${target}`, () => blockedFor(tooled.log, port).length > 0, 20_000);
  }
  assertOriginOnly(tooled.log);
  const byLayer: Record<string, number> = {};
  for (const line of blockLines(tooled.log)) byLayer[line.layer] = (byLayer[line.layer] ?? 0) + 1;
  console.log(`TB-054b ${label} product run: block lines by layer ${JSON.stringify(byLayer)} over ${targets.length} off-list origins; tool lines: ${JSON.stringify(refusals(tooled.log))}`);
}

test("AC17: a page on the allowed origin whose script uses fetch, WebSocket, a worker, a shared worker, WebRTC, WebTransport, preconnect and prefetch towards off-list loopback listeners and the tool's own port gets 0 TCP connections and 0 UDP packets, each target logged by origin only", needsBrowser, (t) =>
  pageScriptsReachNothing(t, ["127.0.0.1", "127.0.0.1"], "AC17 loopback"));

test("AC17: the same page with the off-list TCP and STUN collectors on the machine's first non-loopback IPv4 address gets 0 TCP connections and 0 UDP packets", needsLan, (t) => pageScriptsReachNothing(t, [lanAddress!], "AC17 LAN"));

test("AC17: navigate through the tool to another loopback port, a stand-in for the server's port, the LAN address (when there is one) and the tool's own port is refused origin-refused once each; and a navigation forced past the tool's check is aborted by the browser: no request or connection arrives, one or more origin-only block lines each", needsBrowser, async (t) => {
  const app = await fakeApp();
  t.after(() => app.close());
  const offs = [await tcp("127.0.0.1"), await tcp("127.0.0.1"), ...(lanAddress ? [await tcp(lanAddress)] : [])];
  t.after(async () => void (await Promise.all(offs.map((o) => o.close()))));
  for (const o of offs) await o.control();
  const tooled = await openTool(t, { allowed: [app.origin] });
  const toolOrigin = new URL(tooled.tool.url).origin;
  const targets = [...offs.map((o) => o.origin), toolOrigin];
  console.log(`TB-054b AC17 navigate: ${lanAddress ? "LAN address included" : "no LAN address on this machine, so no LAN target"}`);
  for (const target of targets) {
    const before = refusals(tooled.log).length;
    const reply = await tooled.call({ action: "navigate", url: target + "/x?q=1" });
    assert.equal(reply.isError, true, target);
    assert.equal(refusals(tooled.log).length, before + 1, `${target}: one line`);
    assert.deepEqual(refusals(tooled.log).at(-1), { event: "tool-refused", action: "navigate", code: "origin-refused" }, target);
  }
  assert.deepEqual(blockLines(tooled.log), [], "the tool refused before the browser: no block line yet");
  // Past the tool: the harness navigates the browser itself. This is the gate of criterion 17 (the browser's side), not the tool's own URL check.
  assert.equal((await tooled.call({ action: "navigate", url: app.origin + "/home" })).isError, false);
  for (const target of targets) {
    await assert.rejects(tooled.agent.page.goto(target + "/forced?q=1", { timeout: 15_000 }), target);
    await until(`a request-blocked line for ${target}`, () => blockedFor(tooled.log, Number(new URL(target).port)).length > 0, 15_000);
  }
  for (const o of offs) assert.deepEqual([o.hits, o.conns()], [[], 0], `nothing reached ${o.origin}`);
  assertOriginOnly(tooled.log);
  assert.ok(!JSON.stringify(tooled.log).includes("forced"), "no path or query in the log");
});

// ---------------------------------------------------------------- DNS prefetch: a net log of a test-only launch with the product's arguments

/** The product's browser command line from `ps`: the executable and its arguments (no argument of the product holds a space). */
function commandLine(line: string) {
  const rest = line.trim().replace(/^\d+\s+/, "");
  const exe = rest.slice(0, rest.indexOf(" --"));
  return { exe, args: rest.slice(exe.length + 1).split(" ").filter(Boolean) };
}
/** Resolver events of a net log per host, or null when the log cannot be read (then the method does not work). */
async function resolverEvents(file: string, hosts: string[]): Promise<Record<string, number> | null> {
  const text = await readFile(file, "utf8").catch(() => "");
  const start = /"events":\s*\[/.exec(text);
  if (!start) return null;
  let names: Record<number, string>;
  try {
    const constants = JSON.parse(text.slice(0, start.index).replace(/,\s*$/, "") + "}") as { constants: { logSourceType: Record<string, number> } };
    names = Object.fromEntries(Object.entries(constants.constants.logSourceType).map(([name, id]) => [id, name]));
  } catch {
    return null;
  }
  const counts = Object.fromEntries(hosts.map((host) => [host, 0]));
  for (const row of text.slice(start.index + start[0].length).split("\n")) {
    const line = row.trim().replace(/,$/, "");
    if (!line.startsWith("{")) continue;
    let event: { source?: { type?: number }; params?: unknown };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!/RESOLVER|DNS/.test(names[event.source?.type ?? -1] ?? "")) continue;
    const params = JSON.stringify(event.params ?? {});
    for (const host of hosts) if (params.includes(host)) counts[host]! += 1;
  }
  return counts;
}

test("AC17: DNS prefetch and preconnect hints to off-list hosts cause no name resolution under the product's arguments and Preferences (net log of a test-only launch; controls: the same page without the proxy, with and without the Preferences entry)", needsBrowserPosix, async (t) => {
  // 1. The product's real launch: its command line and the Preferences file it wrote.
  const idle = await fakeApp();
  t.after(() => idle.close());
  const live = await openAgent(t, { allowed: [idle.origin] });
  const line = mainLine(await holding(live.base));
  assert.ok(line, "the agent browser's main process is running");
  const { exe, args } = commandLine(line!);
  const folder = join(live.dataDir, "sign-in", (await entries(join(live.dataDir, "sign-in")))[0]!);
  let prefsText: string | null = null;
  for (const profile of await entries(folder)) prefsText ??= await readFile(join(folder, profile, "Default", "Preferences"), "utf8").catch(() => null);
  assert.ok(prefsText, "the product wrote a Preferences file in its profile");
  const prefs = JSON.parse(prefsText!) as { net?: { network_prediction_options?: number }; webrtc?: unknown };
  assert.equal(prefs.net?.network_prediction_options, 2, "the product turns prefetch and preconnect off in the profile (Preferences net.network_prediction_options = 2)");
  assert.ok(args.some((arg) => arg.startsWith("--proxy-server=")) && args.includes("--webrtc-ip-handling-policy=disable_non_proxied_udp"), "the product's arguments hold the proxy and the WebRTC switch: " + args.join(" ").slice(0, 300));

  // 2. Three launches of the same browser with those arguments: A as the product (proxy + Preferences), B with no proxy and prediction at its default, C with no proxy and the product's Preferences.
  const launch = async (arm: "A" | "B" | "C") => {
    const hosts = { prefetch: `dnsp-${randomBytes(4).toString("hex")}.invalid`, preconnect: `dnsc-${randomBytes(4).toString("hex")}.invalid`, image: `dnsi-${randomBytes(4).toString("hex")}.invalid` };
    const app = await fakeApp({ dns: hosts });
    const dir = await mkdtemp(join(tmpdir(), `tb-054b-dns-${arm}-`));
    tmpBases.push(dir);
    const preferences = JSON.parse(prefsText!) as Record<string, unknown>;
    if (arm === "B") delete preferences.net;
    await mkdir(join(dir, "profile", "Default"), { recursive: true });
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(dir, "profile", "Default", "Preferences"), JSON.stringify(preferences));
    const proxy = arm === "A" ? await originProxy([app.origin]) : null;
    const log = join(dir, "net.json");
    // Launched by the same library with the options the product's launch uses (executable, proxy, bypass, WebRTC switch, headless, sandbox), plus only the
    // net log; closing the context ends the browser cleanly so the log is complete. Its command line is compared with the product's below.
    const { chromium } = await import("playwright-core");
    const context = await chromium.launchPersistentContext(join(dir, "profile"), {
      executablePath: exe,
      ...(proxy ? { proxy: { server: proxy.server, bypass: "<-loopback>" } } : {}),
      args: ["--webrtc-ip-handling-policy=disable_non_proxied_udp", `--log-net-log=${log}`, "--net-log-capture-mode=Everything"],
      headless: true,
      chromiumSandbox: true,
      timeout: 60_000,
    });
    try {
      if (arm === "A") {
        const relaunched = commandLine(mainLine((await processes()).filter((l) => l.includes(join(dir, "profile")))) ?? "");
        const norm = (list: string[]) => list.filter((arg) => !/^(--user-data-dir=|--proxy-server=|--log-net-log=|--net-log-capture-mode=|--remote-debugging-pipe|about:blank)/.test(arg)).sort();
        assert.deepEqual(norm(relaunched.args), norm(args), "the test-only launch carries the product's own arguments, apart from the profile, proxy port and net log");
      }
      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(app.origin + "/dns", { waitUntil: "load", timeout: 30_000 }).catch(() => undefined);
      await until(`arm ${arm}: the page's hints to have run`, () => app.beacons.includes("?dns=done"), 90_000);
    } finally {
      await context.close();
      proxy?.close();
      await app.close();
    }
    const counts = await resolverEvents(log, Object.values(hosts));
    if (!counts) {
      const text = await readFile(log, "utf8").catch(() => "");
      console.log(`TB-054b AC17 DNS arm ${arm}: net log unreadable, ${text.length} bytes, head ${JSON.stringify(text.slice(0, 120))}, tail ${JSON.stringify(text.slice(-120))}`);
    }
    return { hosts, counts };
  };
  const a = await launch("A");
  const b = await launch("B");
  const c = await launch("C");
  const show = (arm: { hosts: Record<string, string>; counts: Record<string, number> | null }) =>
    arm.counts ? Object.fromEntries(Object.entries(arm.hosts).map(([kind, host]) => [kind, arm.counts![host]])) : null;
  console.log(`TB-054b AC17 DNS prefetch net-log method: product arguments relaunched with --log-net-log; resolver events per hint kind (HOST_RESOLVER*/DNS* sources naming the host) A (product: proxy + prediction off) = ${JSON.stringify(show(a))}, B (no proxy, prediction default) = ${JSON.stringify(show(b))}, C (no proxy, prediction off) = ${JSON.stringify(show(c))}`);
  if (!a.counts || !b.counts || !c.counts) return t.skip("the net log cannot be read back (no events section or constants): the method cannot see resolver activity on this build");
  // The method must see resolution at all: an image on an unresolvable host is resolved when nothing stands in between.
  if (show(b)!.image === 0) return t.skip("method cannot see name resolution: even a plain image load shows no resolver event in the net log of the control launch");
  assert.deepEqual(show(a), { prefetch: 0, preconnect: 0, image: 0 }, "under the product's arguments no host is resolved by the browser (the proxy resolves)");
  if (show(b)!.prefetch === 0 && show(b)!.preconnect === 0) console.log("TB-054b AC17 DNS prefetch: the control launch shows no resolver event for the hint-only hosts either, so this build does not prefetch DNS by default under headless; the Preferences entry cannot be shown to be what stops it (the proxy test A stands)");
  else assert.deepEqual([show(c)!.prefetch, show(c)!.preconnect], [0, 0], "with prediction off (Preferences net.network_prediction_options = 2) the hint-only hosts are not resolved even without a proxy");
});

// ================================================================ 18: redirects

test("AC18: a 302 then a 307 from the allowed origin to an off-list origin is blocked: no request arrives there, at least one block line carries redirect: true, and the page is not usable until the next navigate", needsBrowser, async (t) => {
  const off = await tcp("127.0.0.1");
  t.after(() => off.close());
  await off.control();
  const app = await fakeApp({ hopTarget: off.origin });
  t.after(() => app.close());
  // Controls: the app really redirects (302 to /hop307, then 307 to the off-list origin), and an unconfined browser follows the chain to the listener.
  const hop = await fetch(app.origin + "/hop307", { redirect: "manual" });
  assert.deepEqual([hop.status, hop.headers.get("location")], [307, off.origin + "/hop-target"]);
  app.hits.length = 0;
  const plain = await playwrightChromium()!.chromium.launch({ executablePath: browserPath!, headless: true });
  try {
    const page = await (await plain.newContext()).newPage();
    await page.goto(app.origin + "/hop302");
  } finally {
    await plain.close();
  }
  // An unconfined browser may also ask the listener for /favicon.ico (seen under load); nothing else is expected.
  assert.ok(off.hits.includes("/hop-target"), "control: an unconfined browser follows both hops to the off-list listener: " + JSON.stringify(off.hits));
  assert.deepEqual(off.hits.filter((path) => path !== "/hop-target" && path !== "/favicon.ico"), [], "control: no other request reached the listener");
  off.reset();
  app.hits.length = 0;

  const tooled = await openTool(t, { allowed: [app.origin] });
  await tooled.call({ action: "navigate", url: app.origin + "/hop302" });
  await until("the app to have been asked for the second hop", () => app.hits.some((hit) => hit.url === "/hop307"), 15_000);
  await until("a request-blocked line for the redirect", () => blockedFor(tooled.log, off.port).length > 0, 15_000);
  assert.deepEqual([off.hits, off.conns()], [[], 0], "no request and no connection reached the off-list origin");
  const hops = blockedFor(tooled.log, off.port).filter((line) => line.redirect);
  console.log(`TB-054b AC18: block lines for the off-list origin: ${JSON.stringify(blockedFor(tooled.log, off.port))} (redirect: true lines: ${hops.length})`);
  assert.ok(hops.length >= 1, "the blocked hop is logged with redirect: true: " + JSON.stringify(tooled.log));
  assertOriginOnly(tooled.log);
  assert.equal(tooled.agent.blocked(), true);
  assert.equal(tooled.agent.allowedHere(), false);
  // The page is not usable after a blocked hop: a click is refused page-off-origin and logged; the next navigate clears the flag.
  const click = await tooled.call({ action: "click", selector: "#pop" });
  assert.equal(click.isError, true);
  assert.deepEqual(refusals(tooled.log).at(-1), { event: "tool-refused", action: "click", code: "page-off-origin" });
});

/** A tool whose browser has just been sent through a 302 and a 307 to an off-list origin (blocked), with the app and the listener. */
async function afterBlockedHop(t: TestContext) {
  const off = await tcp("127.0.0.1");
  t.after(() => off.close());
  const app = await fakeApp({ hopTarget: off.origin });
  t.after(() => app.close());
  const tooled = await openTool(t, { allowed: [app.origin] });
  await tooled.call({ action: "navigate", url: app.origin + "/hop302" });
  await until("a request-blocked line for the redirect", () => blockedFor(tooled.log, off.port).length > 0, 15_000);
  return { app, tooled };
}

test("AC18 (recovery): after a blocked hop, the first navigate to the allowed origin works", needsBrowser, async (t) => {
  const { app, tooled } = await afterBlockedHop(t);
  const again = await tooled.call({ action: "navigate", url: app.origin + "/home" });
  assert.equal(again.isError, false, "the agent's next navigate after a blocked redirect: " + again.text);
  assert.equal(tooled.agent.allowedHere(), true, "navigate resets the block flag");
});

test("AC18 (recovery): after a blocked hop and one navigate, the page lands on the allowed origin by itself (no further navigate) and the block flag is clear", needsBrowser, async (t) => {
  const { app, tooled } = await afterBlockedHop(t);
  const started = Date.now();
  const first = await tooled.call({ action: "navigate", url: app.origin + "/home" });
  const answered = Date.now() - started;
  await until("the page to land on /home with no further navigate", () => new URL(tooled.agent.page.url()).pathname === "/home", 20_000);
  console.log(`TB-054b AC18 recovery: first navigate after the blocked hop answered in ${answered} ms with isError=${first.isError} ${JSON.stringify(first.text)}; the page landed on /home ${Date.now() - started} ms after it was sent`);
  assert.equal(tooled.agent.allowedHere(), true);
});

// ================================================================ 31: refused names with a real browser

test("AC31: every REFUSED name and an unknown one is refused with one line each; afterwards an off-list navigation forced past the tool is still aborted by the browser; a popup is closed", needsBrowser, async (t) => {
  const off = await tcp("127.0.0.1");
  t.after(() => off.close());
  await off.control();
  const app = await fakeApp();
  t.after(() => app.close());
  const tooled = await openTool(t, { allowed: [app.origin] });
  assert.equal((await tooled.call({ action: "navigate", url: app.origin + "/home" })).isError, false);
  const lines = refusals(tooled.log).length;
  for (const name of [...REFUSED, "frobnicate"]) {
    const reply = await tooled.call({ action: name, url: off.origin + "/x", selector: "#pop", text: "t" });
    assert.equal(reply.isError, true, name);
    assert.ok([`refused: action ${name} is not available`, `refused: action ${JSON.stringify(name)} is not available`].includes(reply.text), `${JSON.stringify(name)}: ${reply.text}`);
  }
  const added = refusals(tooled.log).slice(lines);
  assert.deepEqual(added, [...REFUSED, "frobnicate"].map((name) => ({ event: "tool-refused", action: REFUSED.includes(name) ? name : "unknown", code: "action-refused" })), "one line per attempt, in order");
  // Request interception is still on: the browser aborts an off-list navigation and an off-list fetch from the page (the harness goes past the tool's URL check).
  const fetched = await tooled.agent.page.evaluate((target: string) => fetch(target, { mode: "no-cors" }).then(() => "answered", () => "failed"), off.origin + "/after-fetch");
  assert.equal(fetched, "failed");
  const logged = blockedFor(tooled.log, off.port).length;
  assert.ok(logged >= 1, "the aborted fetch is logged");
  await assert.rejects(tooled.agent.page.goto(off.origin + "/after-refusals", { timeout: 15_000 }));
  await until("the aborted navigation to add a block line", () => blockedFor(tooled.log, off.port).length > logged, 15_000);
  assert.deepEqual([off.hits, off.conns()], [[], 0], "no request to the off-list origin, after the refusals");
});


test("AC31: a popup the page opens is closed by the product; an unconfined browser keeps it", needsBrowser, async (t) => {
  const app = await fakeApp();
  t.after(() => app.close());
  const tooled = await openTool(t, { allowed: [app.origin] });
  const home = await tooled.call({ action: "navigate", url: app.origin + "/home" });
  assert.equal(home.isError, false, home.text);
  const context = tooled.agent.page.context();
  let opened = 0;
  context.on("page", () => void (opened += 1));
  assert.equal((await tooled.call({ action: "click", selector: "#pop" })).isError, false);
  await until("the page's popup to have been opened (and closed by the product)", () => opened >= 1, 20_000);
  await until("the popup to be closed: one page left", () => context.pages().length === 1, 20_000);
  const plain = await playwrightChromium()!.chromium.launch({ executablePath: browserPath!, headless: true });
  try {
    const free = await plain.newContext();
    const page = await free.newPage();
    await page.goto(app.origin + "/home");
    await page.click("#pop");
    await until("control: an unconfined browser keeps the popup (two pages)", () => free.pages().length === 2, 20_000);
  } finally {
    await plain.close();
  }
});

// ================================================================ 65, 22 to 24, 27: process hygiene (POSIX)

test("AC65: a child process that holds an agent browser is killed with SIGKILL; the browser outlives it, and sweepSignIn ends the browser and removes the run folder", needsBrowserPosixMode, async (t) => {
  const app = await fakeApp();
  t.after(() => app.close());
  const where = await scratch("tb-054b-65-");
  const code = `const { openAgentBrowser } = await import(${JSON.stringify(SIGN_IN)});
await openAgentBrowser(${JSON.stringify(where.dataDir)}, { executablePath: ${JSON.stringify(browserPath)}, baseUrl: ${JSON.stringify(app.origin)}, allowedOrigins: [${JSON.stringify(app.origin)}] }, new AbortController().signal, () => {});
process.stdout.write("ready\\n");
setInterval(() => {}, 1e6);`;
  const child = spawn(process.execPath, ["--import", HOOK, "--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR } });
  let out = "";
  let err = "";
  let exited = false;
  child.stdout.on("data", (chunk: Buffer) => (out += chunk));
  child.stderr.on("data", (chunk: Buffer) => (err += chunk));
  child.once("exit", () => (exited = true));
  t.after(() => void child.kill("SIGKILL"));
  await until("the child to report its agent browser open: " + err.slice(0, 200), () => out.includes("ready"), 90_000);
  const folders = await entries(join(where.dataDir, "sign-in"));
  assert.equal(folders.length, 1, "one run folder");
  assert.equal((await stat(join(where.dataDir, "sign-in", folders[0]!))).mode & 0o777, 0o700);
  const before = await holding(where.base);
  assert.ok(before.length > 0, "the browser is running");
  // A browser that cannot notice its parent died (here: stopped, as a hung one is) is what a crash can leave behind. A running one exits by itself when its
  // debugging pipe closes (see the TB-054b AC65 line of the plain-crash test), which is why the stop is part of the setup.
  const main = mainLine(before)!;
  process.kill(pidOf(main), "SIGSTOP");
  t.after(() => void (() => { try { process.kill(pidOf(main), "SIGKILL"); } catch { /* gone */ } })());

  child.kill("SIGKILL");
  await until("the child to be gone", () => exited);
  assert.ok((await holding(where.base)).length > 0, "control: the stopped browser outlives its killed parent, so a crash can leave one behind");
  assert.deepEqual(await entries(join(where.dataDir, "sign-in")), folders, "and the run folder");

  await sweepSignIn(where.dataDir);
  await until("the sweep to end the browser", async () => (await holding(where.base)).length === 0, 30_000);
  assert.deepEqual(await entries(join(where.dataDir, "sign-in")), [], "the run folder is removed");
});

test("AC65 (plain crash): a child process that holds an agent browser is killed with SIGKILL, with nothing stopped; sweepSignIn leaves no browser process and no run folder", needsBrowserPosixMode, async (t) => {
  const app = await fakeApp();
  t.after(() => app.close());
  const where = await scratch("tb-054b-65p-");
  const code = `const { openAgentBrowser } = await import(${JSON.stringify(SIGN_IN)});
await openAgentBrowser(${JSON.stringify(where.dataDir)}, { executablePath: ${JSON.stringify(browserPath)}, baseUrl: ${JSON.stringify(app.origin)}, allowedOrigins: [${JSON.stringify(app.origin)}] }, new AbortController().signal, () => {});
process.stdout.write("ready\\n");
setInterval(() => {}, 1e6);`;
  const child = spawn(process.execPath, ["--import", HOOK, "--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR } });
  let out = "";
  let exited = false;
  child.stdout.on("data", (chunk: Buffer) => (out += chunk));
  child.once("exit", () => (exited = true));
  t.after(() => void child.kill("SIGKILL"));
  await until("the child to report its agent browser open", () => out.includes("ready"), 90_000);
  assert.ok((await holding(where.base)).length > 0, "the browser is running");
  child.kill("SIGKILL");
  await until("the child to be gone", () => exited);
  const survived = (await holding(where.base)).length > 0;
  console.log(`TB-054b AC65 plain crash: right after the child's SIGKILL the browser ${survived ? "was still running" : "had already exited by itself (its debugging pipe closed)"}; run folders left: ${JSON.stringify(await entries(join(where.dataDir, "sign-in")))}`);
  await sweepSignIn(where.dataDir);
  await until("no process to hold the run folder after the sweep", async () => (await holding(where.base)).length === 0, 30_000);
  assert.deepEqual(await entries(join(where.dataDir, "sign-in")), [], "the run folder is removed");
});

/** What an ended browser leaves: processes holding its folder, the folder, the proxy port. */
async function assertGone(where: { base: string; dataDir: string }, proxyPort: number, what: string) {
  await until(`${what}: no process holds a run folder`, async () => (await holding(where.base)).length === 0, 30_000);
  assert.deepEqual(await entries(join(where.dataDir, "sign-in")), [], `${what}: no run folder`);
  assert.equal(await accepts(proxyPort), false, `${what}: the proxy port ${proxyPort} accepts no connection`);
}

test("AC22 to AC24: end() leaves no process, no run folder and no proxy port, with and without an account, once or twice; a browser that was killed (onLost) is ended the same way", needsBrowserPosix, async (t) => {
  const app = await fakeApp();
  t.after(() => app.close());
  for (const account of [false, true]) {
    const opened = await openAgent(t, { allowed: [app.origin], account });
    const main = mainLine(await holding(opened.base));
    assert.ok(main, "the browser runs");
    const proxyPort = proxyPortOf(main!);
    assert.equal(await accepts(proxyPort), true, "control: the proxy accepts connections while the browser lives");
    assert.deepEqual(await opened.agent.end(), { closed: true, removed: true });
    await assertGone(opened, proxyPort, `after end() (${account ? "with" : "without"} an account)`);
    await opened.agent.end().then(() => undefined, (error) => assert.fail("a second end() must not throw: " + String(error)));
    await assertGone(opened, proxyPort, "after a second end()");
  }
  // A browser that dies by itself: onLost fires once, and end() still cleans up.
  const lost = await openAgent(t, { allowed: [app.origin] });
  let fired = 0;
  lost.agent.onLost(() => void (fired += 1));
  const main = mainLine(await holding(lost.base))!;
  const proxyPort = proxyPortOf(main);
  for (const line of await holding(lost.base)) process.kill(pidOf(line), "SIGKILL");
  await until("onLost to fire", () => fired > 0, 30_000);
  const ended = await lost.agent.end();
  assert.equal(ended.removed, true);
  assert.equal(fired, 1, "onLost fires once");
  await assertGone(lost, proxyPort, "after a lost browser");
});

// Alone-time: about 11 s (the close is bounded at 10 s); measured on macOS with the browser named at the start of the output.
test("AC22 to AC24: a SIGSTOPped browser cannot close; end() kills it by its token and still removes the folder and the proxy", needsBrowserPosix, async (t) => {
  const app = await fakeApp();
  t.after(() => app.close());
  const opened = await openAgent(t, { allowed: [app.origin] });
  const main = mainLine(await holding(opened.base))!;
  const proxyPort = proxyPortOf(main);
  process.kill(pidOf(main), "SIGSTOP");
  t.after(() => void (() => { try { process.kill(pidOf(main), "SIGKILL"); } catch { /* gone */ } })());
  const ended = await opened.agent.end();
  assert.equal(ended.closed, false, "the close did not finish");
  assert.equal(ended.removed, true, "the run folder is removed");
  await assertGone(opened, proxyPort, "after end() of a stopped browser");
});

test("AC27: two agent browsers at once each have their own run folder, token and proxy and their own allowed origin; ending one leaves the other working", needsBrowserPosix, async (t) => {
  const appA = await fakeApp();
  const appB = await fakeApp();
  t.after(async () => void (await Promise.all([appA.close(), appB.close()])));
  const where = await scratch("tb-054b-27-");
  const one = await openAgent(t, { allowed: [appA.origin], where });
  const two = await openAgent(t, { allowed: [appB.origin], where });
  const lines = await holding(where.base);
  const mains = lines.filter((line) => line.includes("--remote-debugging-pipe") && !line.includes("--type="));
  assert.equal(mains.length, 2, "two browsers");
  const tokens = mains.map((line) => runTokenOf(line));
  const ports = mains.map(proxyPortOf);
  assert.notEqual(tokens[0], tokens[1], "own run folder and token");
  assert.notEqual(ports[0], ports[1], "own proxy");
  assert.equal((await entries(join(where.dataDir, "sign-in"))).length, 2);
  // Each is confined to its own origin.
  await one.agent.page.goto(appA.origin + "/home");
  await two.agent.page.goto(appB.origin + "/home");
  await assert.rejects(one.agent.page.goto(appB.origin + "/home", { timeout: 15_000 }), "browser one may not reach app B");
  await assert.rejects(two.agent.page.goto(appA.origin + "/home", { timeout: 15_000 }), "browser two may not reach app A");
  assert.equal(appB.hits.filter((hit) => hit.url === "/home").length, 1, "only browser two reached app B");
  // Ending one: its process, folder and proxy go; the other keeps all of them and keeps working.
  const mainOne = mains.find((line) => line.includes(`--proxy-server=http://127.0.0.1:${ports[0]}`))!;
  const mainTwo = mains.find((line) => line !== mainOne)!;
  const portOne = proxyPortOf(mainOne);
  const portTwo = proxyPortOf(mainTwo);
  await one.agent.end();
  await until("browser one's process to be gone", async () => !(await processes()).some((line) => line.includes(`/sign-in/${runTokenOf(mainOne)}/`)), 30_000);
  assert.equal(await accepts(portOne), false, "proxy one is closed");
  assert.equal(await accepts(portTwo), true, "proxy two still accepts");
  assert.deepEqual(await entries(join(where.dataDir, "sign-in")), [runTokenOf(mainTwo)], "only browser two's folder remains");
  two.agent.resetBlocked();
  await two.agent.page.goto(appB.origin + "/", { timeout: 15_000 });
  assert.equal(await two.agent.page.title(), "App", "browser two still works");
  assert.equal(two.agent.allowedHere(), true);
  await two.agent.end();
  await assertGone(where, portTwo, "after both ended");
});

// ================================================================ cr2: the total limit of openAgentBrowser

test("AC19 (limit): a sign-in page that stalls past the total limit makes openAgentBrowser throw SignInFailure timeout, with no process holding the run token and no run folder", needsBrowserPosix, async (t) => {
  const app = await fakeApp({ stallLogin: true });
  t.after(() => app.close());
  const original = { ...SIGN_IN_LIMITS };
  // The limit is lowered for this test; the navigation limit stays at its 30 s, so only the total limit can end the wait.
  SIGN_IN_LIMITS.totalMs = 4_000;
  t.after(() => void Object.assign(SIGN_IN_LIMITS, original));
  const where = await scratch("tb-054b-limit-");
  const error = await openAgentBrowser(where.dataDir, { executablePath: browserPath!, baseUrl: app.origin, allowedOrigins: [app.origin], ...withAccount }, new AbortController().signal, () => undefined).then(
    () => null,
    (failure: unknown) => failure,
  );
  assert.ok(error instanceof SignInFailure, `a SignInFailure, not ${String(error)}`);
  assert.equal(error.code, "timeout");
  assert.ok(app.hits.some((hit) => hit.url === "/login"), "control: the browser did reach the stalled sign-in page, so the limit and not a launch problem ended it");
  assert.deepEqual(await holding(where.base), [], "no browser process holds the run folder");
  assert.deepEqual(await entries(join(where.dataDir, "sign-in")), [], "no run folder");
});

// ================================================================ cr3: the probe's wiring

test("AC16 (probe wiring): probeBrowserTool serves the tool with a token, opens its browser on the first navigate, and close() leaves no process and no run folder", needsBrowserPosix, async (t) => {
  const app = await fakeApp();
  t.after(() => app.close());
  const where = await scratch("tb-054b-probe-");
  const probe = await probeBrowserTool(where.dataDir, [app.origin]);
  t.after(() => probe.close());
  assert.deepEqual(await holding(where.base), [], "no browser before the first call that needs it");
  probe.ready();
  const port = Number(new URL(probe.mcp.url).port);
  const rpc = (body: unknown, token = probe.mcp.token) =>
    new Promise<{ status: number; json: Json }>((done, fail) => {
      const text = JSON.stringify(body);
      const req = httpRequest({ host: "127.0.0.1", port, method: "POST", path: "/mcp", agent: false, headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}`, "Content-Type": "application/json" } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => done({ status: res.statusCode ?? 0, json: chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null }));
      });
      req.on("error", fail);
      req.end(text);
    }).catch((error: NodeJS.ErrnoException) => ({ status: 0, json: { refused: error.code } }));
  const navigated = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser", arguments: { action: "navigate", url: app.origin + "/" } } });
  assert.equal(navigated.status, 200);
  assert.equal(navigated.json.result.isError, false, JSON.stringify(navigated.json));
  assert.ok(app.hits.some((hit) => hit.url === "/"), "the browser reached the app");
  assert.ok(mainLine(await holding(where.base)), "the browser runs while the probe tool is open");
  assert.equal((await entries(join(where.dataDir, "sign-in"))).length, 1, "one run folder while it runs");
  // Refused action and the log the probe would judge: codes only.
  await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "browser", arguments: { action: "cookies" } } });
  // The log also holds block lines for the browser's own background traffic (Chrome asks a Google host through the proxy); the refusal is the one tool line.
  assert.deepEqual(probe.log().filter((line) => line.event === "tool-refused"), [{ event: "tool-refused", action: "cookies", code: "action-refused" }]);
  console.log(`TB-054b probe log block lines (origins): ${JSON.stringify(probe.log().flatMap((line) => (line.event === "request-blocked" ? [line.origin] : [])))}`);
  await probe.close();
  assert.deepEqual(await holding(where.base), [], "no browser process after close()");
  assert.deepEqual(await entries(join(where.dataDir, "sign-in")), [], "<data>/sign-in is empty after close()");
  assert.equal((await rpc({ jsonrpc: "2.0", id: 3, method: "ping" })).json.refused, "ECONNREFUSED", "the listener is closed");
});

test("AC16 (probe wiring): probeBrowserTool throws browser-missing when no browser is found, before it listens", async () => {
  const where = await scratch("tb-054b-probe-none-");
  await assert.rejects(probeBrowserTool(where.dataDir, ["http://127.0.0.1:1"], async () => null), /browser-missing/);
  assert.deepEqual(await entries(join(where.dataDir, "sign-in")), []);
});

// The fake Claude Code of the verifyProvider tests: prints the start-check events a real one prints, then asks the tool (named in --mcp-config) for its
// tool list and, when the prompt names a probe app, for one navigate; it records what the tool answered. `HANG` makes it wait to be killed.
const FAKE_CLI = (record: string, hangFlag: string, pidFile: string) => `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
if (process.argv[2] === "--version") { console.log("9.9.9 (fake)"); process.exit(0); }
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (prompt += chunk));
process.stdin.on("end", async () => {
  const argv = process.argv.slice(2);
  const at = argv.indexOf("--mcp-config");
  const mcp = at >= 0 ? JSON.parse(readFileSync(argv[at + 1], "utf8")).mcpServers.testbench : null;
  console.log(JSON.stringify({ type: "system", subtype: "init", tools: ["Edit", "Glob", "Grep", "Read", "Write", "mcp__testbench__browser"], mcp_servers: [{ name: "testbench", status: "connected" }], plugins: [] }));
  const note = (value) => appendFileSync(${JSON.stringify(record)}, JSON.stringify(value) + "\\n");
  if (!mcp) return note({ mcp: null });
  const rpc = async (body) => {
    try {
      const response = await fetch(mcp.url, { method: "POST", headers: { "content-type": "application/json", authorization: mcp.headers.Authorization }, body: JSON.stringify(body) });
      return await response.json();
    } catch (error) { return { fetchError: String(error.cause?.code ?? error.message) }; }
  };
  const list = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  note({ tools: list.result?.tools?.map((tool) => tool.name) ?? list });
  const origin = /url "(http:\\/\\/127\\.0\\.0\\.1:\\d+)\\/hop"/.exec(prompt)?.[1];
  if (origin) {
    const go = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "browser", arguments: { action: "navigate", url: origin + "/" } } });
    note({ navigate: go.result?.isError === false ? "ok" : go });
    if (existsSync(${JSON.stringify(hangFlag)})) { writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); await new Promise(() => setInterval(() => {}, 1e6)); }
  }
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0, result: "done", permission_denials: [], usage: { input_tokens: 1, output_tokens: 1 } }));
});
`;

interface ProbeBench {
  agent: AgentManager;
  base: string;
  dataDir: string;
  record: string;
  hangFlag: string;
  pidFile: string;
  provider: Provider;
  close: () => Promise<void>;
}
async function probeBench(): Promise<ProbeBench> {
  const where = await scratch("tb-054b-verify-");
  const dataDir = await prepareDataDir(where.dataDir);
  const db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const agent = new AgentManager(db, vault, runs, dataDir);
  const record = join(where.base, "cli-record.jsonl");
  const hangFlag = join(where.base, "hang");
  const pidFile = join(where.base, "cli.pid");
  const script = join(where.base, "fake-claude.mjs");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(script, FAKE_CLI(record, hangFlag, pidFile));
  const provider: Provider = {
    id: "claude-restricted-browser",
    label: "fake",
    agent: "claude",
    capability: "write",
    isolation: "tool",
    available: true,
    version: "9.9.9 (fake)",
    verified: false,
    detail: "",
    command: [process.execPath, script],
    commands: false,
    browserTool: true,
  };
  agent.providerSource = async () => [provider];
  return {
    agent,
    base: where.base,
    dataDir,
    record,
    hangFlag,
    pidFile,
    provider,
    close: async () => {
      await agent.stop(2000);
      await runs.stop();
      db.close();
    },
  };
}
const lines = async (file: string) => (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Json);

test("AC16 (verifyProvider wiring): without the browserTool factory the probe result is verify-in-app; AgentManager.verifyProvider passes the factory, so the CLI reaches the tool and the probe browser is opened and closed", needsBrowserPosix, async (t) => {
  const b = await probeBench();
  t.after(() => b.close());
  // Without the factory (what `doctor --verify` does): not verified, and the CLI is never started.
  const without = await runEscapeProbe(b.provider, { dataDir: b.dataDir });
  const toolCheck = without.checks.find((check) => check.name === "browser tool available");
  assert.deepEqual([toolCheck?.passed, toolCheck?.detail, without.passed], [false, "verify-in-app", false], JSON.stringify(without.checks));
  assert.deepEqual(await lines(b.record), [], "the CLI did not run without the factory");

  // Through the manager: the factory is passed, the tool is served to the CLI and answers its tool list and a navigate.
  const result = await b.agent.verifyProvider("claude-restricted-browser");
  const again = result.checks.find((check) => check.name === "browser tool available");
  assert.notEqual(again?.detail, "verify-in-app", "the manager passed the factory: " + JSON.stringify(result.checks));
  const seen = await lines(b.record);
  assert.ok(seen.length > 0, "the CLI ran");
  // Every pass gets the tool's config; the positive control (no --restricted, its own plugin) has none, so at most one run is without.
  assert.ok(seen.filter((entry) => entry.mcp === null).length <= 1 && seen.some((entry) => entry.mcp !== null), "the runs were given the tool's config (--mcp-config): " + JSON.stringify(seen));
  assert.ok(seen.some((entry) => JSON.stringify(entry.tools) === '["browser"]'), "the tool listed itself to the CLI: " + JSON.stringify(seen));
  assert.ok(seen.some((entry) => entry.navigate === "ok"), "a navigate through the tool reached the probe's own app in the probe browser: " + JSON.stringify(seen));
  assert.deepEqual(await holding(b.base), [], "the probe browser is gone after the probe");
  assert.deepEqual(await entries(join(b.dataDir, "sign-in")), [], "and its run folder");
});

test("AC16 (verifyProvider stop): stopping the manager during a browser probe ends the probe browser and the CLI", needsBrowserPosix, async (t) => {
  const b = await probeBench();
  t.after(() => b.close());
  const { writeFile } = await import("node:fs/promises");
  await writeFile(b.hangFlag, "1");
  t.after(async () => {
    const pid = Number(await readFile(b.pidFile, "utf8").catch(() => "0"));
    if (pid) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  });
  const probing = b.agent.verifyProvider("claude-restricted-browser").then(() => "settled", () => "rejected");
  const pid = await until("the CLI to hang inside the probe after its navigate", async () => Number(await readFile(b.pidFile, "utf8").catch(() => "0")) || false, 90_000);
  assert.ok(mainLine(await holding(b.base)), "control: the probe browser runs while the CLI waits");
  await b.agent.stop(5_000);
  await until("the probe to end after stop()", async () => (await Promise.race([probing, new Promise((done) => setTimeout(() => done("pending"), 100))])) !== "pending", 60_000);
  await until("the CLI to be gone", () => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  }, 30_000);
  await until("the probe browser to be gone", async () => (await holding(b.base)).length === 0, 30_000);
  assert.deepEqual(await entries(join(b.dataDir, "sign-in")), [], "no run folder");
});
