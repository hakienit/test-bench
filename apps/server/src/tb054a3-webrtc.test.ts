// TB-054a-3: the "Check sign-in" browser may not send UDP around the allowlist proxy. Chrome 158 ignores `--force-webrtc-ip-handling-policy`
// and honours `--webrtc-ip-handling-policy`; the tests fail on the first and see raw UDP at an off-list collector, so a Chrome that stops
// honouring the switch is caught too. The fake app is on 127.0.0.1; its sign-in page and its home page open an RTCPeerConnection whose STUN
// server is the collector (on loopback, or on the machine's first non-loopback IPv4 address). A test that needs a browser skips with a
// named reason when none launches here, as tb054a-sign-in.test.ts does. AC2 and AC3 take about 3 s alone, the two AC1 tests about 9 s (fixed 2 s waits; macOS, Chrome 158).
// Revert runs (by hand, macOS, Chrome 158, then restored): with the old `--force-` switch back and the Preferences entry removed, all four tests fail and
// AC2 and AC3 each saw 12 packets on their off-list collector (loopback and LAN). With only the switch reverted, the Preferences entry alone keeps AC2 and
// AC3 at 0 packets, so AC1 (command line) is the test that fails; the two controls are proven separately.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { networkInterfaces, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { type Db, openDb, prepareDataDir } from "@test-bench/core";
import { findBrowser } from "@test-bench/reports";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";
import { stopSignIn } from "./sign-in.ts";

const USER_VALUE = "canary-054a3-user-value";
const PASS_VALUE = "canary-054a3-pass-value";
const POLICY = "--webrtc-ip-handling-policy=disable_non_proxied_udp";
const OLD_POLICY = "--force-webrtc-ip-handling-policy=disable_non_proxied_udp";
const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
const POSIX = process.platform !== "win32";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

// ---------------------------------------------------------------- the browser, as the product finds it

function playwrightChromium(): { chromium: { executablePath(): string; launch(options: Record<string, unknown>): Promise<{ close(): Promise<void> }> } } | null {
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
const needsBrowser = { skip: browserPath ? false : NO_BROWSER, timeout: 180_000 };
const needsBrowserPosix = { skip: !POSIX ? "the browser's command line is read with `ps`, POSIX only" : browserPath ? false : NO_BROWSER, timeout: 180_000 };
/** The first non-loopback IPv4 address of this machine, or null. */
const lanAddress = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address ?? null;
const needsLan = { skip: !browserPath ? NO_BROWSER : lanAddress ? false : "this machine has no non-loopback IPv4 address, so no off-list UDP collector can listen outside loopback", timeout: 180_000 };

// ---------------------------------------------------------------- helpers

async function until<T>(what: string, read: () => T | false | undefined | null | Promise<T | false | undefined | null>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > end) throw new Error("timed out waiting for " + what);
    await new Promise((done) => setTimeout(done, 50));
  }
}
const processes = () =>
  new Promise<string[]>((done) =>
    execFile("ps", ["-A", "-ww", "-o", "pid=", "-o", "args="], { maxBuffer: 64 * 1024 * 1024 }, (failure, out) => done(failure ? [] : out.split("\n").filter(Boolean))),
  );
/** Run folders show in a browser's command line as `<base name>/data/sign-in/`; the base name is random and unique. */
const holding = async (base: string) => (await processes()).filter((line) => line.includes(`/${basename(base)}/data/sign-in/`));
const freePort = () =>
  new Promise<number>((done) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    });
  });

interface Bench {
  db: Db;
  vault: Vault;
  base: string;
  dataDir: string;
  send: (method: string, path: string, json?: unknown) => Promise<{ status: number; json: Json }>;
  close: () => Promise<void>;
}
async function boot(): Promise<Bench> {
  const base = await mkdtemp(join(tmpdir(), "tb-054a3-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  const db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const agent = new AgentManager(db, vault, runs, dataDir);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent, dataDir, version: "test", port });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  const send: Bench["send"] = (method, path, json) =>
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

// ---------------------------------------------------------------- the off-list UDP collector and the leaky app

interface Collector {
  host: string;
  port: number;
  packets: number;
  close: () => void;
}
async function collector(host: string): Promise<Collector> {
  const socket: UdpSocket = createSocket("udp4");
  const found: Collector = { host, port: 0, packets: 0, close: () => socket.close() };
  socket.on("message", () => void (found.packets += 1));
  found.port = await new Promise<number>((done) => socket.bind(0, host, () => done(socket.address().port)));
  return found;
}
/** Positive control: the collector counts a datagram sent to it (so a count of 0 later means the browser sent nothing), then it is reset. */
async function control(found: Collector) {
  const sender = createSocket("udp4");
  await new Promise<void>((done) => sender.send("control", found.port, found.host, () => done()));
  sender.close();
  await until(`the collector on ${found.host} counts a datagram sent to it`, () => found.packets === 1, 5_000);
  found.packets = 0;
}

/** The app on 127.0.0.1: /login and /home each open an RTCPeerConnection with `stun` as ICE server and enable their button / marker after ICE gathering ends or 2 s
 * (`fixedWait`: after 2 s always, so a test that reads the browser's command line or run folder has 2 s per page, not the time ICE takes). */
async function leakyApp(stun: string, fixedWait = false) {
  const sessions = new Set<string>();
  const pages: Array<{ page: string; by: string }> = [];
  const script = (page: string, enable: string) => `<script>
const stun = ${JSON.stringify(stun)};
let finished = false;
const finish = (by) => { if (finished) return; finished = true; ${enable}; fetch("/beacon?page=${page}&by=" + by).catch(() => undefined); };
try {
  const pc = new RTCPeerConnection({ iceServers: [{ urls: stun }] });
  pc.createDataChannel("x");
  ${fixedWait ? "" : `pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === "complete") finish("complete"); };`}
  pc.createOffer().then((offer) => pc.setLocalDescription(offer)).catch(() => finish("error"));
} catch { finish("error"); }
setTimeout(() => finish("timeout"), 2000);
</script>`;
  const html = (response: ServerResponse, body: string, headers: Record<string, string> = {}) =>
    void response.writeHead(200, { "Content-Type": "text/html", ...headers }).end(`<!doctype html><meta charset="utf-8">${body}`);
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://app.test");
    if (url.pathname === "/login" && request.method === "GET") {
      return html(
        response,
        `<title>Sign in</title><form method="post" action="/login"><input id="user" name="user"><input id="pass" name="pass" type="password"><button type="submit" disabled>Sign in</button></form>` +
          script("login", `document.querySelector("button").disabled = false`),
      );
    }
    if (url.pathname === "/login" && request.method === "POST") {
      const chunks: Buffer[] = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        if (form.get("user") !== USER_VALUE || form.get("pass") !== PASS_VALUE) return html(response, "<title>Sign in</title><p>Wrong user name or password.</p>");
        sessions.add("s1");
        html(response, `<script>location.replace("/home")</script>`, { "Set-Cookie": "sid=s1; HttpOnly; Path=/; SameSite=Lax" });
      });
      return;
    }
    if (url.pathname === "/home") {
      const signedIn = /(?:^|; )sid=s1/.test(String(request.headers.cookie ?? ""));
      return html(response, `<title>Home</title>${signedIn ? '<p id="signed-in" hidden>Signed in</p>' : "<p>Signed out</p>"}` + script("home", `document.getElementById("signed-in")?.removeAttribute("hidden")`));
    }
    if (url.pathname === "/beacon") {
      pages.push({ page: url.searchParams.get("page") ?? "", by: url.searchParams.get("by") ?? "" });
      return void response.writeHead(204).end();
    }
    response.writeHead(404).end();
  });
  const port = await freePort();
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  return { origin: `http://127.0.0.1:${port}`, pages, close: () => void (server.close(), server.closeAllConnections()) };
}

const RECIPE = { signInPath: "/login", usernameField: "#user", passwordField: "#pass", submitButton: "button[type=submit]", signedInMarker: "#signed-in", usernameSecret: "TB_USER", passwordSecret: "TB_PASS", noPersonalData: true };
let counter = 0;
/** A project and an environment on `baseUrl` with the two secrets and a confirmed recipe; the id of the environment. */
async function account(server: Bench, baseUrl: string) {
  const project = (await server.send("POST", "/projects", { name: "Webrtc " + ++counter })).json.id as string;
  const made = await server.send("POST", `/projects/${project}/environments`, { name: "staging" + ++counter, baseUrl });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const environmentId = made.json.id as string;
  server.vault.set({ projectId: project, environmentId, name: "TB_USER", kind: "env", value: USER_VALUE });
  server.vault.set({ projectId: project, environmentId, name: "TB_PASS", kind: "env", value: PASS_VALUE });
  const saved = await server.send("PUT", `/environments/${environmentId}/test-account`, RECIPE);
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  return environmentId;
}

let local: Bench;
let realBrowserVariable: string | undefined;
before(async () => {
  // Which browser the tests ran against: the system one or Playwright's bundled Chromium, and its version.
  if (browserPath) {
    const version = await new Promise<string>((done) => execFile(browserPath, ["--version"], { timeout: 10_000 }, (failure, out) => done(failure ? "version unknown" : out.trim())));
    const bundled = browserPath === playwrightChromium()?.chromium.executablePath();
    console.log(`TB-054a-3 browser: ${bundled ? "bundled Chromium (Playwright), not a system Chrome or Edge" : "system browser"} ${browserPath} (${version})`);
  }
  realBrowserVariable = process.env.TEST_BENCH_BROWSER;
  if (browserPath) process.env.TEST_BENCH_BROWSER = browserPath;
  local = await boot();
}, { timeout: 60_000 });
after(async () => {
  if (realBrowserVariable === undefined) delete process.env.TEST_BENCH_BROWSER;
  else process.env.TEST_BENCH_BROWSER = realBrowserVariable;
  await local.close();
});

/** A check against the app, started and waited for; the app is closed with the test. */
async function check(t: TestContext, app: { origin: string; close: () => void }) {
  t.after(() => app.close());
  const environmentId = await account(local, app.origin);
  return local.send("POST", `/environments/${environmentId}/test-account/check`);
}

/** Criteria 2 and 3: the check runs to its end with a page that tries to reach a STUN server on `host`; that collector sees no packet. */
async function assertNoUdp(t: TestContext, host: string) {
  const udp = await collector(host);
  t.after(() => udp.close());
  await control(udp);
  const app = await leakyApp(`stun:${host}:${udp.port}`);
  const reply = await check(t, app);
  assert.deepEqual([reply.status, reply.json], [200, { signedIn: true }], "the check ran to its end");
  // Both pages ran their script, so the browser had the chance to send: the button and the marker waited for ICE gathering or 2 s.
  for (const page of ["login", "home"]) assert.ok(app.pages.some((p) => p.page === page), `the ${page} page ran its script: ${JSON.stringify(app.pages)}`);
  // A page whose script threw (no RTCPeerConnection) sends no STUN, so 0 packets would prove nothing; "timeout" (gathering not ended in 2 s) is a real attempt.
  assert.ok(app.pages.every((p) => p.by !== "error"), `every page opened its RTCPeerConnection without error: ${JSON.stringify(app.pages)}`);
  assert.equal(udp.packets, 0, `the off-list UDP collector on ${host}:${udp.port} received ${udp.packets} packet(s) from the check's browser (pages: ${JSON.stringify(app.pages)})`);
}

// ---------------------------------------------------------------- the criteria

test("AC1: the sign-in browser's command line holds --webrtc-ip-handling-policy=disable_non_proxied_udp and not the --force- form", needsBrowserPosix, async (t) => {
  // The page holds its button for a fixed 2 s, so the first browser is alive long enough for its command line to be read.
  const app = await leakyApp("stun:127.0.0.1:9", true);
  const pending = check(t, app);
  try {
    const lines = await until("a browser holding its run folder", async () => {
      const found = await holding(local.base);
      return found.length > 0 ? found : false;
    });
    // The check is always waited for, so a failed assertion does not leave it running into the next test (409 check-running).
    const arguments_ = lines.flatMap((line) => line.trim().split(/\s+/));
    assert.ok(arguments_.includes(POLICY), `the command line holds ${POLICY}; its WebRTC switches: ${JSON.stringify(arguments_.filter((a) => a.includes("webrtc")))}`);
    assert.ok(!arguments_.includes(OLD_POLICY), `the command line does not hold ${OLD_POLICY}`);
  } finally {
    await pending;
  }
});

test("AC1: the first browser's Preferences file sets webrtc.ip_handling_policy to disable_non_proxied_udp (the backup control)", needsBrowser, async (t) => {
  const app = await leakyApp("stun:127.0.0.1:9", true);
  const pending = check(t, app);
  try {
    const preferences = await until("a Preferences file in the run folder", async () => {
      for (const folder of await readdir(join(local.dataDir, "sign-in")).catch(() => [] as string[])) {
        const text = await readFile(join(local.dataDir, "sign-in", folder, "a", "Default", "Preferences"), "utf8").catch(() => null);
        if (text) return text;
      }
      return false;
    }, 20_000);
    assert.equal((JSON.parse(preferences) as { webrtc?: { ip_handling_policy?: unknown } }).webrtc?.ip_handling_policy, "disable_non_proxied_udp");
  } finally {
    await pending;
  }
});

test("AC2: a page on /login and /home that opens an RTCPeerConnection with a STUN server on 127.0.0.1 makes the browser send 0 packets to that off-list collector", needsBrowser, (t) => assertNoUdp(t, "127.0.0.1"));

test("AC3: the same page with the STUN server on the machine's first non-loopback IPv4 address makes the browser send 0 packets to that collector", needsLan, (t) => assertNoUdp(t, lanAddress!));
