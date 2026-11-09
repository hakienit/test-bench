// TB-053 slice a (A1): the manual browser relay, its routes, the environment switch and the per-step capture.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  addArtifact,
  createCase,
  createCycle,
  createEnvironment,
  createProject,
  type Db,
  getArtifact,
  getEnvironment,
  InputError,
  listAudit,
  listItemArtifacts,
  openDb,
  prepareDataDir,
  replaceAutoArtifact,
  updateEnvironment,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { BrowserRelay, type Captured, consoleText, networkText, parseCaptured } from "./browser.ts";
import { HttpError } from "./http.ts";
import { browserRoutes } from "./routes-browser.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60, 1)]);
const NONE = { lines: [], more: 0 };
type Message = Record<string, unknown>;

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    }),
  );
}

// ---- The relay on its own -------------------------------------------------------------------------------------------

function fakeShell(timeoutMs = 50) {
  const sent: Message[] = [];
  const relay = new BrowserRelay((message) => (sent.push(message), true), timeoutMs);
  return { sent, relay };
}

const environment = { id: "e1", name: "staging", baseUrl: "https://staging.example.test/", allowedOrigins: ["https://staging.example.test"] };

test("relay: open sends the environment without a cycle id; actions carry the session; end and endCycle send browser-end", () => {
  const { sent, relay } = fakeShell();
  relay.navigate("https://x.test/");
  assert.equal(sent.length, 0, "nothing is sent without a session");
  relay.open("cycle-1", environment);
  const session = sent[0]!.session as string;
  assert.deepEqual(sent[0], { type: "browser-open", session, environment: { name: "staging", baseUrl: "https://staging.example.test/", allowedOrigins: ["https://staging.example.test"] } });
  assert.doesNotMatch(JSON.stringify(sent[0]), /cycle-1/);
  relay.navigate("https://staging.example.test/a");
  relay.reload();
  relay.layout({ x: 1, y: 2, width: 3, height: 4 });
  relay.layout(null);
  assert.deepEqual(sent.slice(1), [
    { type: "browser-navigate", session, url: "https://staging.example.test/a" },
    { type: "browser-reload", session },
    { type: "browser-layout", session, bounds: { x: 1, y: 2, width: 3, height: 4 } },
    { type: "browser-layout", session, bounds: null },
  ]);
  relay.endCycle("other");
  assert.equal(relay.state().open, true);
  relay.endCycle("cycle-1");
  assert.deepEqual(sent.at(-1), { type: "browser-end" });
  assert.deepEqual([relay.state().open, relay.session], [false, null]);
  relay.end();
  assert.equal(sent.filter((message) => message.type === "browser-end").length, 1, "ending twice sends once");
});

test("relay: a new open is a new session; messages of the old one are ignored", () => {
  const { sent, relay } = fakeShell();
  relay.open("c", environment);
  const first = sent[0]!.session;
  relay.open("c", environment);
  const second = sent[1]!.session;
  assert.notEqual(first, second);
  relay.receive({ type: "browser-state", session: first, url: "https://old.test/", loading: false, crashed: true, unresponsive: false, loadError: null });
  assert.equal(relay.state().crashed, false);
  relay.receive({ type: "browser-ended", session: first });
  assert.equal(relay.state().open, true);
  relay.receive({ type: "browser-ended", session: second });
  assert.equal(relay.state().open, false);
});

test("relay: browser-state is checked field by field; blocked attempts become events, the last 20 with rising seq", () => {
  const { sent, relay } = fakeShell();
  relay.open("c", environment);
  const session = sent[0]!.session;
  const good = { type: "browser-state", session, url: "https://staging.example.test/", loading: true, crashed: false, unresponsive: false, loadError: null };
  relay.receive(good);
  assert.deepEqual([relay.state().url, relay.state().loading], ["https://staging.example.test/", true]);
  for (const bad of [
    { loading: "yes" },
    { url: 5 },
    { url: "https://a.test/\n" },
    { loadError: "x".repeat(101) },
    { blocked: { kind: "popup", origin: null } },
    { blocked: { kind: "origin", origin: 3 } },
  ])
    relay.receive({ ...good, loading: false, ...bad });
  assert.equal(relay.state().loading, true, "every bad message ignored");
  relay.receive({ ...good, loadError: "ERR_CERT_AUTHORITY_INVALID", loading: false });
  assert.equal(relay.state().loadError, "ERR_CERT_AUTHORITY_INVALID");
  for (let n = 0; n < 25; n++) relay.receive({ ...good, blocked: { kind: n % 2 ? "window" : "origin", origin: n % 2 ? null : `https://evil${n}.test` } });
  const { events } = relay.state();
  assert.equal(events.length, 20);
  assert.deepEqual([events[0]!.seq, events.at(-1)!.seq], [6, 25]);
  assert.deepEqual([events.at(-1)!.kind, events.at(-1)!.origin], ["origin", "https://evil24.test"]);
  relay.receive({ type: "something-else", session });
  relay.receive(null);
});

test("relay: a capture is matched by id and session, times out to null and settles null when the shell goes", async () => {
  const { sent, relay } = fakeShell(40);
  assert.equal(await relay.capture(), null, "no session");
  relay.open("c", environment);
  const session = sent[0]!.session;
  const pending = relay.capture();
  const ask = sent.at(-1)!;
  assert.deepEqual(ask, { type: "browser-capture", id: ask.id, session });
  const answer = { type: "browser-captured", id: ask.id, session, jpeg: null, console: NONE, requests: NONE };
  relay.receive({ ...answer, id: (ask.id as number) + 1 });
  relay.receive({ ...answer, session: "other" });
  relay.receive({ ...answer, extra: { headers: { cookie: "c" } } });
  assert.deepEqual(await pending, { jpeg: null, console: NONE, requests: NONE });

  assert.equal(await relay.capture(), null, "no answer within the timeout");
  const lost = relay.capture();
  relay.lost();
  assert.equal(await lost, null);
  assert.equal(relay.state().open, false);

  const closed = new BrowserRelay(() => false);
  closed.open("c", environment);
  assert.equal(await closed.capture(), null, "the channel is closed");
});

test("relay: refresh keeps a renamed environment and ends the session when its origins change", () => {
  const { sent, relay } = fakeShell();
  relay.open("c", environment);
  assert.equal(relay.refresh({ ...environment, name: "renamed" }), true);
  assert.equal(relay.state().environment?.name, "renamed");
  assert.equal(relay.refresh({ ...environment, allowedOrigins: [...environment.allowedOrigins, "https://sso.test"] }), false);
  assert.deepEqual([relay.state().open, sent.at(-1)], [false, { type: "browser-end" }]);
});

test("parseCaptured copies only contract fields and refuses anything outside the limits", () => {
  const line = { text: "boom", source: "https://a.test/app.js", line: 3, extra: "x" };
  const request = { method: "GET", url: "https://a.test/api", status: 500, resourceType: "fetch", error: null, headers: { authorization: "Bearer t" }, body: "secret body" };
  const parsed = parseCaptured({ jpeg: JPEG.toString("base64"), console: { lines: [line], more: 2 }, requests: { lines: [request], more: 0 } });
  assert.deepEqual(parsed, {
    jpeg: JPEG.toString("base64"),
    console: { lines: [{ text: "boom", source: "https://a.test/app.js", line: 3 }], more: 2 },
    requests: { lines: [{ method: "GET", url: "https://a.test/api", status: 500, resourceType: "fetch", error: null }], more: 0 },
  });
  const valid = { jpeg: null, console: NONE, requests: NONE };
  for (const bad of [
    { jpeg: "not base64!" },
    { jpeg: "A".repeat(Math.ceil((1024 * 1024) / 3) * 4 + 4) },
    { console: { lines: Array.from({ length: 51 }, () => ({ text: "a", source: null, line: null })), more: 0 } },
    { console: { lines: [{ text: "a".repeat(4001), source: null, line: null }], more: 0 } },
    { console: { lines: [], more: -1 } },
    { requests: { lines: [{ ...request, method: "G".repeat(17) }], more: 0 } },
    { requests: { lines: [{ ...request, status: 1.5 }], more: 0 } },
    { requests: { lines: [{ ...request, resourceType: "a".repeat(33) }], more: 0 } },
    { requests: NONE.lines },
  ])
    assert.equal(parseCaptured({ ...valid, ...bad }), null, JSON.stringify(bad).slice(0, 80));
});

test("consoleText and networkText: redacted, one line each, 500 characters, 50 lines and +N more", () => {
  const redact = (text: string) => text.replaceAll("s3cret", "[redacted]");
  assert.equal(consoleText(NONE, redact), null);
  assert.equal(networkText(NONE, redact), null);
  const lines = Array.from({ length: 50 }, (_, n) => ({ text: n === 0 ? "first s3cret\nsecond line" : "x".repeat(600), source: n === 0 ? "https://a.test/app.js" : null, line: n === 0 ? 7 : null }));
  const text = consoleText({ lines, more: 4 }, redact)!.split("\n");
  assert.equal(text.length, 51);
  assert.equal(text[0], "first [redacted] second line (https://a.test/app.js:7)");
  assert.equal(text[1]!.length, 500);
  assert.equal(text[50], "+4 more");
  const requests = {
    lines: [
      { method: "POST", url: "https://a.test/login", status: 401, resourceType: "xhr", error: null },
      { method: "GET", url: "https://a.test/s3cret.js", status: null, resourceType: "script", error: "net::ERR_FAILED" },
      { method: "GET", url: "https://a.test/x", status: null, resourceType: "image", error: null },
    ],
    more: 0,
  };
  assert.equal(networkText(requests, redact), "POST 401 xhr https://a.test/login\nGET failed (net::ERR_FAILED) script https://a.test/[redacted].js\nGET failed (unknown) image https://a.test/x");
});

test("networkText: a long address is redacted whole and cut after, so no half secret is stored", () => {
  const redact = (text: string) => text.replaceAll("SECRETVALUE", "[redacted]");
  const url = "https://a.test/?pad=" + "a".repeat(3960) + "&k=SECRETVALUE";
  const long = { method: "GET", url, status: 500, resourceType: "xhr", error: null };
  const longer = { ...long, url: url + "b".repeat(2000) };
  assert.notEqual(parseCaptured({ jpeg: null, console: NONE, requests: { lines: [longer], more: 0 } }), null, "an address over 4000 characters is within the bound");
  assert.equal(parseCaptured({ jpeg: null, console: NONE, requests: { lines: [{ ...long, url: "x".repeat(100_001) }], more: 0 } }), null);
  const stored = networkText({ lines: [long], more: 0 }, redact)!;
  assert.equal(stored.length, 4000);
  assert.ok(!stored.includes("SECRET"), "no prefix of the secret survives");
});

// ---- The routes on a local server -----------------------------------------------------------------------------------

let base: string;
let dataDir: string;
let db: Db;
let vault: Vault;
let server: Server;
let plain: Server;
let port: number;
let plainPort: number;
let token: string;
let plainToken: string;
const sent: Message[] = [];
/** What the fake shell answers to the next captures; undefined: no answer (timeout). */
let answer: Omit<Captured, never> | undefined;
const relay = new BrowserRelay((message) => {
  sent.push(message);
  if (message.type === "browser-capture" && answer) {
    const reply = { type: "browser-captured", id: message.id, session: message.session, ...answer };
    setImmediate(() => relay.receive(reply));
  }
  return true;
}, 300);

function call(method: string, path: string, json?: unknown, options: { port?: number; token?: string } = {}): Promise<{ status: number; body: any }> {
  const target = options.port ?? port;
  const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${target}`,
    Cookie: `test_bench_session=${options.token ?? token}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${target}` } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
  };
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: target, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

const code = (reply: { status: number; body: any }) => [reply.status, reply.body?.error, reply.body?.field];

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-browser-"));
  dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const agent = new AgentManager(db, vault, runs, dataDir);
  [port, plainPort] = [await freePort(), await freePort()];
  const bench = createBenchServer({ db, vault, runs, agent, dataDir, version: "test", port, browser: relay });
  const without = createBenchServer({ db, vault, runs, agent, dataDir, version: "test", port: plainPort });
  [server, token, plain, plainToken] = [bench.server, bench.token, without.server, without.token];
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  await new Promise<void>((done) => plain.listen(plainPort, "127.0.0.1", done));
});

after(async () => {
  await new Promise((done) => server.close(done));
  await new Promise((done) => plain.close(done));
  db.close();
  await rm(base, { recursive: true, force: true });
});

function seed(name: string) {
  const project = createProject(db, { name });
  const item = createCase(db, project.id, { key: "M01", title: "Sign in", steps: [{ action: "Open", expected: "Shown" }, { action: "Sign in", expected: "Signed in" }] });
  const bare = createCase(db, project.id, { key: "M02", title: "No steps" });
  const env = createEnvironment(db, project.id, { name: "staging", baseUrl: "https://staging.example.test", manualBrowser: true });
  const cycle = createCycle(db, project.id, { name: "Cycle", caseIds: [item.id, bare.id], environmentId: env.id });
  return { project, item, bare, env, cycle };
}

const open = (cycleId: string, environmentId: string) => call("POST", "/browser", { action: "open", cycleId, environmentId });
const last = (type: string) => sent.filter((message) => message.type === type).at(-1);

test("AC1-3 (core): the switch is off by default, must be a boolean and never pairs with production, whichever is turned on", () => {
  const project = createProject(db, { name: "Switch" });
  const env = createEnvironment(db, project.id, { name: "dev", baseUrl: "https://dev.example.test" });
  assert.equal(env.manualBrowser, false);
  for (const value of ["yes", null]) assert.throws(() => updateEnvironment(db, env.id, { manualBrowser: value }), (e) => e instanceof InputError && e.field === "manualBrowser" && e.code === "invalid");
  assert.equal(updateEnvironment(db, env.id, { manualBrowser: true }).manualBrowser, true);
  assert.equal(updateEnvironment(db, env.id, { name: "dev2" }).manualBrowser, true, "unchanged when omitted");
  const both = (e: unknown) => e instanceof InputError && e.field === "manualBrowser" && e.code === "production-not-allowed";
  assert.throws(() => updateEnvironment(db, env.id, { production: true }), both);
  assert.throws(() => createEnvironment(db, project.id, { name: "prod", baseUrl: "https://prod.example.test", production: true, manualBrowser: true }), both);
  const prod = createEnvironment(db, project.id, { name: "prod", baseUrl: "https://prod.example.test", production: true });
  assert.throws(() => updateEnvironment(db, prod.id, { manualBrowser: true }), both);
  assert.deepEqual([getEnvironment(db, env.id).production, getEnvironment(db, prod.id).manualBrowser], [false, false], "nothing stored by a refusal");
  const entry = listAudit(db, 50).find((row) => row.action === "environment.update" && row.target === env.id);
  assert.deepEqual(entry?.detail, { projectId: project.id, name: "dev2", production: false, manualBrowser: true });
});

test("AC1 (API): environments carry manualBrowser; a production refusal answers 400 production-not-allowed", async () => {
  const project = createProject(db, { name: "Switch API" });
  const created = await call("POST", `/projects/${project.id}/environments`, { name: "qa", baseUrl: "https://qa.example.test" });
  assert.deepEqual([created.status, created.body.manualBrowser], [201, false]);
  assert.equal((await call("PATCH", `/environments/${created.body.id}`, { manualBrowser: true })).body.manualBrowser, true);
  assert.deepEqual(code(await call("PATCH", `/environments/${created.body.id}`, { production: true })), [400, "production-not-allowed", "manualBrowser"]);
  assert.equal((await call("GET", `/projects/${project.id}/environments`)).body[0].manualBrowser, true);
});

test("AC35: GET me says manualBrowser true only with the shell; the browser routes answer 404 without it and on hosted", async () => {
  assert.equal((await call("GET", "/me")).body.manualBrowser, true);
  const bare = await call("GET", "/me", undefined, { port: plainPort, token: plainToken });
  assert.equal(bare.body.manualBrowser, false);
  const { cycle, item } = seed("No shell");
  for (const [method, path, json] of [
    ["GET", "/browser", undefined],
    ["POST", "/browser", { action: "close" }],
    ["POST", `/cycles/${cycle.id}/items/${item.id}/capture`, { step: 1 }],
  ] as const)
    assert.deepEqual(code(await call(method, path, json, { port: plainPort, token: plainToken })), [404, "not-found", undefined], path);
  // Hosted: the signed-in account is set; the handler refuses before reading anything.
  const hosted = { db, vault, browser: relay, user: { id: "u", username: "u", kind: "internal", admin: true } } as never;
  for (const [, , handler] of browserRoutes)
    await assert.rejects(async () => handler(hosted, [cycle.id, item.id], {} as never), (e) => e instanceof HttpError && e.status === 404);
});

test("AC4-7: open checks the cycle and environment; refusals answer the contract's codes", async () => {
  const { project, cycle, env, item } = seed("Open");
  const off = createEnvironment(db, project.id, { name: "off", baseUrl: "https://off.example.test" });
  const prod = createEnvironment(db, project.id, { name: "prod", baseUrl: "https://prod.example.test", production: true });
  // Only reachable by an older or edited row: core refuses the pair.
  db.prepare("UPDATE environments SET manual_browser = 1 WHERE id = ?").run(prod.id);
  const other = seed("Other project");
  const closed = createCycle(db, project.id, { name: "Closed", caseIds: [item.id] });
  await call("POST", `/cycles/${closed.id}/close`);
  const notAllowed = [400, "environment-not-allowed", "environmentId"];
  assert.deepEqual(code(await open(cycle.id, off.id)), notAllowed);
  assert.deepEqual(code(await open(cycle.id, prod.id)), notAllowed);
  assert.deepEqual(code(await open(cycle.id, other.env.id)), notAllowed);
  assert.deepEqual(code(await open(closed.id, env.id)), [400, "cycle-closed", "cycle"]);
  assert.deepEqual(code(await open("00000000-0000-4000-8000-000000000000", env.id)), [404, "not-found", undefined]);
  assert.deepEqual(code(await open(cycle.id, "nope")), [400, "invalid", "environmentId"]);
  assert.deepEqual(code(await call("POST", "/browser", { action: "fly" })), [400, "invalid", "action"]);

  const opened = await open(cycle.id, env.id);
  assert.equal(opened.status, 200);
  assert.deepEqual(
    { ...opened.body, events: undefined },
    { open: true, cycleId: cycle.id, environment: { id: env.id, name: "staging", baseUrl: "https://staging.example.test/" }, url: null, loading: false, crashed: false, unresponsive: false, loadError: null, events: undefined },
  );
  assert.deepEqual(last("browser-open")!.environment, { name: "staging", baseUrl: "https://staging.example.test/", allowedOrigins: ["https://staging.example.test"] });
  await call("POST", "/browser", { action: "close" });
});

test("AC13-15, 18, 21: navigate, reload, layout and reset need an open view; a switch turned off or a closed cycle ends it", async () => {
  const { cycle, env } = seed("Actions");
  await call("POST", "/browser", { action: "close" });
  const notOpen = [409, "browser-not-open", undefined];
  assert.deepEqual(code(await call("POST", "/browser", { action: "reload" })), notOpen);
  assert.deepEqual(code(await call("POST", "/browser", { action: "navigate", url: "https://staging.example.test/" })), notOpen);
  // Input is checked before the session.
  for (const url of ["", "javascript:alert(1)", "file:///etc/passwd", "/relative", "https://a.test/" + "x".repeat(2000), 5])
    assert.deepEqual(code(await call("POST", "/browser", { action: "navigate", url })), [400, "invalid", "url"], String(url).slice(0, 30));
  for (const bounds of [{ x: -1, y: 0, width: 1, height: 1 }, { x: 0, y: 0, width: 20001, height: 1 }, { x: 0.5, y: 0, width: 1, height: 1 }, [], "a", undefined])
    assert.deepEqual(code(await call("POST", "/browser", { action: "layout", bounds })), [400, "invalid", "bounds"]);

  await open(cycle.id, env.id);
  const session = last("browser-open")!.session;
  assert.equal((await call("POST", "/browser", { action: "navigate", url: "https://elsewhere.test/a?b=1" })).status, 200);
  assert.deepEqual(last("browser-navigate"), { type: "browser-navigate", session, url: "https://elsewhere.test/a?b=1" });
  await call("POST", "/browser", { action: "reload" });
  assert.deepEqual(last("browser-reload"), { type: "browser-reload", session });
  await call("POST", "/browser", { action: "layout", bounds: { x: 10, y: 20, width: 800, height: 600 } });
  await call("POST", "/browser", { action: "layout", bounds: null });
  assert.deepEqual(last("browser-layout"), { type: "browser-layout", session, bounds: null });
  await call("POST", "/browser", { action: "reset" });
  assert.notEqual(last("browser-open")!.session, session, "reset opens a fresh session");

  // The shell's state shows through GET.
  relay.receive({ type: "browser-state", session: last("browser-open")!.session, url: "https://staging.example.test/home", loading: false, crashed: false, unresponsive: true, loadError: null, blocked: { kind: "download", origin: null } });
  const state = (await call("GET", "/browser")).body;
  assert.deepEqual([state.url, state.unresponsive, state.events.map((event: any) => event.kind)], ["https://staging.example.test/home", true, ["download"]]);

  // Switch turned off: the next action ends the view and says why.
  updateEnvironment(db, env.id, { manualBrowser: false });
  const ends = sent.filter((message) => message.type === "browser-end").length;
  assert.deepEqual(code(await call("POST", "/browser", { action: "reload" })), [400, "environment-not-allowed", "environmentId"]);
  assert.equal(sent.filter((message) => message.type === "browser-end").length, ends + 1);
  assert.equal((await call("GET", "/browser")).body.open, false);

  // A production mark (set behind core's back) ends it on the next poll.
  updateEnvironment(db, env.id, { manualBrowser: true });
  await open(cycle.id, env.id);
  db.prepare("UPDATE environments SET production = 1 WHERE id = ?").run(env.id);
  assert.equal((await call("GET", "/browser")).body.open, false);
  db.prepare("UPDATE environments SET production = 0 WHERE id = ?").run(env.id);

  // Closing the cycle ends its session at once.
  await open(cycle.id, env.id);
  assert.equal((await call("POST", `/cycles/${cycle.id}/close`)).status, 200);
  assert.deepEqual([sent.at(-1), relay.state().open], [{ type: "browser-end" }, false]);
});

test("AC18: deleting the cycle ends its session", async () => {
  const { cycle, env } = seed("Delete");
  await open(cycle.id, env.id);
  assert.equal((await call("DELETE", `/cycles/${cycle.id}`)).status, 204);
  assert.equal(relay.state().open, false);
});

test("AC22, 24, 27-31: a capture stores redacted auto evidence on the step and replaces the step's earlier one", async () => {
  const { project, cycle, item, bare, env } = seed("Capture");
  vault.set({ projectId: project.id, name: "API_TOKEN", value: "proj-value-1" });
  vault.set({ projectId: project.id, environmentId: env.id, name: "LOGIN_PASSWORD", value: "p@ss word/9" });
  const capture = (caseId: string, step: unknown) => call("POST", `/cycles/${cycle.id}/items/${caseId}/capture`, { step });
  assert.deepEqual(code(await capture(item.id, 1)), [409, "browser-not-open", undefined]);
  await open(cycle.id, env.id);
  for (const step of [0, 3, 1.5, "1"]) assert.deepEqual(code(await capture(item.id, step)), [400, "invalid", "step"], String(step));
  assert.deepEqual(code(await capture(bare.id, 1)), [400, "invalid", "step"], "a case without steps gets no capture");
  assert.deepEqual(code(await call("POST", `/cycles/${cycle.id}/items/00000000-0000-4000-8000-000000000000/capture`, { step: 1 })), [404, "not-found", undefined]);

  answer = {
    jpeg: JPEG.toString("base64"),
    console: { lines: [{ text: "TypeError at https://staging.example.test/cb?code=abc&x=1 with proj-value-1", source: null, line: null }], more: 3 },
    requests: {
      lines: [
        { method: "POST", url: "https://staging.example.test/login?password=p%40ss%20word%2F9&next=%2Fhome", status: 401, resourceType: "fetch", error: null },
        { method: "GET", url: "https://staging.example.test/u/p%40ss%20word%2F9", status: null, resourceType: "document", error: "net::ERR_ABORTED" },
      ],
      more: 0,
    },
  };
  const first = await capture(item.id, 2);
  assert.equal(first.status, 201);
  assert.equal(first.body.notice, null);
  assert.deepEqual(first.body.artifacts.map((a: any) => [a.source, a.kind, a.step, a.name, a.caseKey, a.caseVersion, a.environment]), [
    ["auto", "screenshot", 2, "step-2.jpg", "M01", 1, "staging"],
    ["auto", "console-log", 2, "step-2-console.txt", "M01", 1, "staging"],
    ["auto", "network-log", 2, "step-2-network.txt", "M01", 1, "staging"],
  ]);
  assert.equal(first.body.artifacts[0].path, undefined, "no path in the answer");
  const read = (id: string) => readFile(join(dataDir, getArtifact(db, id).path), "utf8");
  assert.equal(await read(first.body.artifacts[1].id), "TypeError at https://staging.example.test/cb?code=[redacted]&x=1 with [redacted]\n+3 more");
  assert.equal(
    await read(first.body.artifacts[2].id),
    "POST 401 fetch https://staging.example.test/login?password=[redacted]&next=%2Fhome\nGET failed (net::ERR_ABORTED) document https://staging.example.test/u/[redacted]",
  );
  const resolves = listAudit(db, 50).filter((row) => row.action === "secret.resolve" && row.target === project.id);
  assert.equal(resolves.length, 1, "secrets resolved once for the capture");

  // Marked again: one artifact per kind and step; the earlier files are gone.
  const oldFiles = first.body.artifacts.map((a: any) => join(dataDir, getArtifact(db, a.id).path));
  answer = { jpeg: JPEG.toString("base64"), console: NONE, requests: NONE };
  const second = await capture(item.id, 2);
  assert.deepEqual(second.body.artifacts.map((a: any) => a.kind), ["screenshot"]);
  const kinds = listItemArtifacts(db, cycle.id, item.id).map((a) => [a.kind, a.step, a.id === second.body.artifacts[0].id || a.kind !== "screenshot"]);
  assert.deepEqual(kinds, [["console-log", 2, true], ["network-log", 2, true], ["screenshot", 2, true]], "texts kept (nothing new to store), screenshot replaced");
  assert.equal(existsSync(oldFiles[0]), false);
  assert.equal(existsSync(oldFiles[1]), true);
  assert.equal(listAudit(db, 50).filter((row) => row.action === "secret.resolve" && row.target === project.id).length, 1, "no secret read without text to redact");
  await call("POST", "/browser", { action: "close" });
});

test("AC33, 34: the item cap refuses the screenshot and keeps the earlier one; a failed or missing answer is not-captured", async () => {
  const { project, cycle, item, env } = seed("Caps");
  await open(cycle.id, env.id);
  answer = { jpeg: JPEG.toString("base64"), console: NONE, requests: NONE };
  const kept = (await call("POST", `/cycles/${cycle.id}/items/${item.id}/capture`, { step: 1 })).body.artifacts[0];
  // The item filled to its 50 MB cap (rows only, no file is read); the next screenshot is larger than the one it replaces.
  addArtifact(db, { projectId: project.id, source: "manual", kind: "file", cycleId: cycle.id, caseId: item.id, name: "big.pdf", type: "application/pdf", size: 10 * 1024 * 1024 - JPEG.length, path: `evidence/cycles/${cycle.id}/big-0.pdf` });
  for (let n = 1; n < 4; n++) addArtifact(db, { projectId: project.id, source: "manual", kind: "file", cycleId: cycle.id, caseId: item.id, name: "big.pdf", type: "application/pdf", size: 10 * 1024 * 1024, path: `evidence/cycles/${cycle.id}/big-${n}.pdf` });
  addArtifact(db, { projectId: project.id, source: "manual", kind: "file", cycleId: cycle.id, caseId: item.id, name: "fill.pdf", type: "application/pdf", size: 10 * 1024 * 1024, path: `evidence/cycles/${cycle.id}/fill.pdf` });
  answer = { jpeg: Buffer.concat([JPEG, Buffer.alloc(64)]).toString("base64"), console: NONE, requests: NONE };
  const capped = await call("POST", `/cycles/${cycle.id}/items/${item.id}/capture`, { step: 1 });
  assert.deepEqual([capped.status, capped.body], [201, { artifacts: [], notice: "evidence-cap" }]);
  assert.ok(listItemArtifacts(db, cycle.id, item.id).some((a) => a.id === kept.id), "the earlier screenshot stays");
  assert.equal(existsSync(join(dataDir, getArtifact(db, kept.id).path)), true);

  const { cycle: other, item: otherItem, env: otherEnv } = seed("Not captured");
  await open(other.id, otherEnv.id);
  answer = { jpeg: null, console: NONE, requests: NONE };
  assert.deepEqual((await call("POST", `/cycles/${other.id}/items/${otherItem.id}/capture`, { step: 1 })).body, { artifacts: [], notice: "not-captured" });
  answer = { jpeg: Buffer.from("not a jpeg").toString("base64"), console: NONE, requests: NONE };
  assert.deepEqual((await call("POST", `/cycles/${other.id}/items/${otherItem.id}/capture`, { step: 1 })).body, { artifacts: [], notice: "not-captured" });
  answer = undefined;
  assert.deepEqual((await call("POST", `/cycles/${other.id}/items/${otherItem.id}/capture`, { step: 1 })).body, { artifacts: [], notice: "not-captured" }, "timeout");
  // A capture for another cycle than the open session's.
  assert.deepEqual(code(await call("POST", `/cycles/${cycle.id}/items/${item.id}/capture`, { step: 1 })), [409, "browser-not-open", undefined]);
  await call("POST", "/browser", { action: "close" });
});

test("replaceAutoArtifact: only auto rows; a refused insert keeps the replaced row", () => {
  const { project, cycle, item } = seed("Replace");
  const row = (size: number) => ({ projectId: project.id, source: "auto" as const, kind: "screenshot", cycleId: cycle.id, caseId: item.id, step: 1, name: "step-1.jpg", type: "image/jpeg", size, path: "evidence/cycles/x.jpg" });
  const first = replaceAutoArtifact(db, row(10));
  assert.deepEqual(first.removed, []);
  assert.throws(() => replaceAutoArtifact(db, row(2 * 1024 * 1024)), (e) => e instanceof InputError && e.code === "body-too-large");
  assert.deepEqual(listItemArtifacts(db, cycle.id, item.id).map((a) => a.id), [first.artifact.id]);
  const second = replaceAutoArtifact(db, row(20));
  assert.deepEqual([second.removed, listItemArtifacts(db, cycle.id, item.id).map((a) => a.id)], [["evidence/cycles/x.jpg"], [second.artifact.id]]);
  assert.throws(() => replaceAutoArtifact(db, { ...row(5), source: "manual" }), (e) => e instanceof InputError && e.field === "source");
});
