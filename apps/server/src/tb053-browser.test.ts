// TB-053 slice a, server half (criteria 1-3, 4-7 refusals, 13-15 relay, 18 cycle end, 22, 24, 27-31, 33, 34, 35 hosted and no shell).
// The shell is a fake behind the relay's `send`: it records every message the server sends and answers captures as a test says.
// The unit tests of the relay and of the line formatting are browser.test.ts; here each test names its criterion and goes
// through HTTP. The view itself (origin lock, blocked windows, cookies) is apps/desktop/e2e/manual-browser.spec.ts.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  addArtifact,
  bootstrapAdmin,
  closeCycle,
  createCase,
  createCycle,
  createEnvironment,
  createProject,
  type Db,
  listAudit,
  openDb,
  prepareDataDir,
  setMember,
  updateCase,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { BrowserRelay } from "./browser.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type Message = Record<string, any>;
const MiB = 1024 * 1024;
const PASSWORD = "temporary password 1";
const UNKNOWN = "00000000-0000-4000-8000-000000000000";
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]), Buffer.from("JFIF"), Buffer.alloc(200, 7)]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const PROJECT_SECRET = "proj-secret/val+1";
const ENV_SECRET = "env secret&value=2";
const OTHER_SECRET = "other-env-secret-9";

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    }),
  );
}

interface Reply {
  status: number;
  body: Buffer;
  headers: Record<string, string | string[] | undefined>;
}
// agent: false, as the idle keep-alive sockets close after 5 s and a slow seed would reuse a dead one.
function send(port: number, method: string, path: string, options: { cookie?: string; json?: unknown } = {}): Promise<Reply> {
  const body = options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
    ...(options.cookie ? { Cookie: options.cookie } : {}),
  };
  return new Promise((done, fail) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => done({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), headers: res.headers }));
    });
    req.on("error", fail);
    req.end(body);
  });
}
const parse = (reply: Reply): Json => JSON.parse(reply.body.toString("utf8"));
const outcome = (reply: Reply) => [reply.status, reply.body.length ? parse(reply).error : null];

interface Instance {
  port: number;
  db: Db;
  vault: Vault;
  dir: string;
  cookie?: string;
  close(): Promise<void>;
}
let base: string;
const instances: Instance[] = [];

async function start(name: string, options: { relay?: BrowserRelay; hosted?: boolean } = {}): Promise<Instance> {
  const dir = await prepareDataDir(join(base, name));
  const db = openDb(dir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dir);
  const port = await freePort();
  const bench = createBenchServer({
    db,
    vault,
    runs,
    agent: new AgentManager(db, vault, runs, dir),
    dataDir: dir,
    version: "test",
    port,
    browser: options.relay,
    ...(options.hosted ? { publicOrigin: "https://bench.example.test" } : {}),
  });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  const instance: Instance = {
    port,
    db,
    vault,
    dir,
    cookie: options.hosted ? undefined : `test_bench_session=${bench.token}`,
    close: async () => {
      await new Promise((done) => bench.server.close(done));
      await runs.stop();
      db.close();
    },
  };
  instances.push(instance);
  return instance;
}

// ---------------------------------------------------------------- the fake shell

const sent: Message[] = [];
const quiet = { lines: [], more: 0 };
/** What the fake shell answers to a capture; null answers nothing (the relay's timeout decides). */
let answer: (message: Message) => Message | null = () => ({ jpeg: JPEG.toString("base64"), console: quiet, requests: quiet });
const relay: BrowserRelay = new BrowserRelay((message) => {
  sent.push(message as Message);
  if (message.type === "browser-capture") {
    const reply = answer(message as Message);
    if (reply) setImmediate(() => relay.receive({ type: "browser-captured", id: message.id, session: message.session, ...reply }));
  }
  return true;
}, 400);
const opens = () => sent.filter((message) => message.type === "browser-open");
const sessionId = () => opens().at(-1)!.session as string;
const shellState = (extra: Message = {}) => relay.receive({ type: "browser-state", session: sessionId(), url: "http://127.0.0.1:1/", loading: false, crashed: false, unresponsive: false, loadError: null, ...extra });

// ---------------------------------------------------------------- seed

let local: Instance;
let bare: Instance;
let hosted: Instance;
let project: string;
let dev: Json;
let prod: Json;
let off: Json;
let foreign: Json;
const cookies: Record<string, string> = {};
const call = (who: Instance, method: string, path: string, json?: unknown) => send(who.port, method, "/api/v1" + path, { cookie: who.cookie, json });
const lc = (method: string, path: string, json?: unknown) => call(local, method, path, json);
const as = (who: string | null, method: string, path: string, json?: unknown) => send(hosted.port, method, "/api/v1" + path, { cookie: who ? cookies[who] : undefined, json });
let counter = 0;
const uniq = (prefix: string) => `${prefix}${++counter}`;

/** A project case with `steps` steps and a cycle holding it, in the local instance. */
function cycleWith(steps = 3, cases = 1) {
  const keys = Array.from({ length: cases }, () => `CAP-${++counter}`);
  const made = keys.map((key) => createCase(local.db, project, { key, title: "Case " + key, status: "ready", steps: Array.from({ length: steps }, (_, at) => ({ action: `${key} step ${at + 1}`, expected: "ok" })) }));
  const cycle = createCycle(local.db, project, { name: uniq("cycle"), caseIds: made.map((item) => item.id) });
  return { cycle: cycle.id, caseId: made[0]!.id, caseIds: made.map((item) => item.id) };
}
const open = (cycle: string, environment: Json = dev) => lc("POST", "/browser", { action: "open", cycleId: cycle, environmentId: environment.id });
const capture = (cycle: string, caseId: string, step: unknown) => lc("POST", `/cycles/${cycle}/items/${caseId}/capture`, { step });
const listed = async (cycle: string, caseId: string): Promise<Json[]> => parse(await lc("GET", `/cycles/${cycle}/items/${caseId}/artifacts`)).items;
const text = async (id: string) => (await lc("GET", `/artifacts/${id}`)).body.toString("utf8");
const evidenceFiles = async (cycle: string) => (existsSync(join(local.dir, "evidence", "cycles", cycle)) ? readdir(join(local.dir, "evidence", "cycles", cycle)) : []);
/** Ends whatever session a test left open and forgets what the fake shell was sent. */
async function reset() {
  await lc("POST", "/browser", { action: "close" });
  sent.length = 0;
  answer = () => ({ jpeg: JPEG.toString("base64"), console: quiet, requests: quiet });
}

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-053-browser-"));
  local = await start("local", { relay });
  bare = await start("bare");
  hosted = await start("hosted", { hosted: true, relay: new BrowserRelay(() => true) });
  project = createProject(local.db, { name: "Browser" }).id;
  const other = createProject(local.db, { name: "Other" }).id;
  dev = createEnvironment(local.db, project, { name: "dev", baseUrl: "http://127.0.0.1:4801", allowedOrigins: [], manualBrowser: true });
  off = createEnvironment(local.db, project, { name: "off", baseUrl: "http://127.0.0.1:4802", allowedOrigins: [] });
  prod = createEnvironment(local.db, project, { name: "prod", baseUrl: "http://127.0.0.1:4803", allowedOrigins: [], production: true });
  foreign = createEnvironment(local.db, other, { name: "foreign", baseUrl: "http://127.0.0.1:4804", allowedOrigins: [], manualBrowser: true });

  // Hosted accounts: a lead (settings.manage), a tester (manual.execute), a viewer, an external viewer, a non-member.
  bootstrapAdmin(hosted.db, "admin", PASSWORD);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  const login = async (username: string) => String((await send(hosted.port, "POST", "/api/v1/auth/login", { json: { username, password: PASSWORD } })).headers["set-cookie"] ?? "").split(";")[0]!;
  cookies.admin = await login("admin");
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const body of [
    { username: "lead", password: PASSWORD },
    { username: "tester", password: PASSWORD },
    { username: "viewer", password: PASSWORD },
    { username: "outsider", password: PASSWORD },
    { username: "client", password: PASSWORD, kind: "external", expiresAt: week },
  ])
    assert.equal((await send(hosted.port, "POST", "/api/v1/users", { cookie: cookies.admin, json: body })).status, 201, body.username);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  const testerRole = parse(await send(hosted.port, "POST", "/api/v1/roles", { cookie: cookies.admin, json: { name: "Tester", permissions: ["manual.execute"] } })).id;
  const hp = parse(await send(hosted.port, "POST", "/api/v1/projects", { cookie: cookies.admin, json: { name: "Hosted53", lead: "lead" } })).id as string;
  hosted.cookie = undefined;
  for (const [username, roleId] of [["tester", testerRole], ["viewer", "viewer"], ["client", "viewer"]] as const) setMember(hosted.db, hp, { username, roleId });
  for (const username of ["lead", "tester", "viewer", "outsider", "client"]) cookies[username] = await login(username);
  (hosted as Json).project = hp;
});

after(async () => {
  for (const instance of instances) await instance.close();
  await rm(base, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 1-3: the switch

test("AC1, AC2: an environment made without the field reads manualBrowser false; a PATCH without it leaves it alone; every read carries it", async () => {
  const made = parse(await lc("POST", `/projects/${project}/environments`, { name: uniq("plain"), baseUrl: "http://127.0.0.1:4810", allowedOrigins: [] }));
  assert.equal(made.manualBrowser, false);
  const turnedOn = parse(await lc("PATCH", `/environments/${made.id}`, { manualBrowser: true }));
  assert.deepEqual([turnedOn.manualBrowser, turnedOn.name, turnedOn.baseUrl, turnedOn.production], [true, made.name, made.baseUrl, false]);
  const renamed = parse(await lc("PATCH", `/environments/${made.id}`, { name: uniq("renamed") }));
  assert.equal(renamed.manualBrowser, true, "omitted: unchanged");
  const all = parse(await lc("GET", `/projects/${project}/environments`)) as Json[];
  assert.ok(all.every((env) => typeof env.manualBrowser === "boolean"));
  assert.deepEqual(all.filter((env) => env.id === off.id).map((env) => env.manualBrowser), [false]);
  assert.deepEqual(all.filter((env) => env.id === made.id).map((env) => env.manualBrowser), [true], "the list shows the stored switch");
  assert.equal(parse(await lc("PATCH", `/environments/${made.id}`, { manualBrowser: false })).manualBrowser, false);
});

test("AC1: manualBrowser must be a boolean (400 invalid on the field)", async () => {
  for (const value of ["yes", 1, "true", {}, []]) {
    const reply = await lc("POST", `/projects/${project}/environments`, { name: uniq("bad"), baseUrl: "http://127.0.0.1:4811", allowedOrigins: [], manualBrowser: value });
    assert.deepEqual([reply.status, parse(reply)], [400, { error: "invalid", field: "manualBrowser" }], JSON.stringify(value));
  }
});

test("AC1: manualBrowser null is not a boolean: refused on create, and a PATCH with null does not switch it off", async () => {
  const made = parse(await lc("POST", `/projects/${project}/environments`, { name: uniq("nul"), baseUrl: "http://127.0.0.1:4816", allowedOrigins: [], manualBrowser: true }));
  const patched = await lc("PATCH", `/environments/${made.id}`, { manualBrowser: null });
  assert.deepEqual([patched.status, parse(patched).error], [400, "invalid"], "PATCH with null");
  const created = await lc("POST", `/projects/${project}/environments`, { name: uniq("nul"), baseUrl: "http://127.0.0.1:4817", allowedOrigins: [], manualBrowser: null });
  assert.deepEqual([created.status, parse(created).error], [400, "invalid"], "POST with null");
});

test("AC1 (ADR 0038): the switch and production together are refused with production-not-allowed, whichever request turns the second on; nothing changes", async () => {
  const create = await lc("POST", `/projects/${project}/environments`, { name: uniq("both"), baseUrl: "http://127.0.0.1:4812", allowedOrigins: [], manualBrowser: true, production: true });
  assert.deepEqual([create.status, parse(create)], [400, { error: "production-not-allowed", field: "manualBrowser" }]);
  const withSwitch = parse(await lc("POST", `/projects/${project}/environments`, { name: uniq("sw"), baseUrl: "http://127.0.0.1:4813", allowedOrigins: [], manualBrowser: true }));
  const markProduction = await lc("PATCH", `/environments/${withSwitch.id}`, { production: true });
  assert.deepEqual([markProduction.status, parse(markProduction).error], [400, "production-not-allowed"], "production on a switched-on environment");
  const production = parse(await lc("POST", `/projects/${project}/environments`, { name: uniq("pr"), baseUrl: "http://127.0.0.1:4814", allowedOrigins: [], production: true }));
  const switchOn = await lc("PATCH", `/environments/${production.id}`, { manualBrowser: true });
  assert.deepEqual([switchOn.status, parse(switchOn).error], [400, "production-not-allowed"], "the switch on a production environment");
  // One request that turns the switch off and production on is fine.
  const swap = await lc("PATCH", `/environments/${withSwitch.id}`, { production: true, manualBrowser: false });
  assert.deepEqual([swap.status, parse(swap).production, parse(swap).manualBrowser], [200, true, false]);
  const read = (parse(await lc("GET", `/projects/${project}/environments`)) as Json[]).find((env) => env.id === production.id);
  assert.deepEqual([read.production, read.manualBrowser], [true, false], "the refusal changed nothing");
});

test("AC1 (criterion 61, switch part): environment.create and environment.update audit the switch", async () => {
  const name = uniq("audit");
  const made = parse(await lc("POST", `/projects/${project}/environments`, { name, baseUrl: "http://127.0.0.1:4815", allowedOrigins: [], manualBrowser: true }));
  await lc("PATCH", `/environments/${made.id}`, { manualBrowser: false });
  const entries = listAudit(local.db, 50).filter((row) => row.target === made.id);
  assert.deepEqual(entries.map((row) => [row.action, row.detail]).reverse(), [
    ["environment.create", { projectId: project, name, production: false, manualBrowser: true }],
    ["environment.update", { projectId: project, name, production: false, manualBrowser: false }],
  ]);
});

test("AC3: in hosted mode the lead sets the switch; a tester, a viewer and an external account get 403; a non-member gets 404; nothing changes", async () => {
  const hp = (hosted as Json).project as string;
  const created = await as("lead", "POST", `/projects/${hp}/environments`, { name: "hosted-dev", baseUrl: "https://hosted-dev.example.test", allowedOrigins: [], manualBrowser: true });
  assert.deepEqual([created.status, parse(created).manualBrowser], [201, true]);
  const env = parse(created);
  for (const who of ["tester", "viewer", "client"]) {
    assert.deepEqual(outcome(await as(who, "PATCH", `/environments/${env.id}`, { manualBrowser: false })), [403, "forbidden"], who);
    assert.deepEqual(outcome(await as(who, "POST", `/projects/${hp}/environments`, { name: "x" + who, baseUrl: "https://x.example.test", allowedOrigins: [], manualBrowser: true })), [403, "forbidden"], who);
  }
  assert.deepEqual(outcome(await as("outsider", "PATCH", `/environments/${env.id}`, { manualBrowser: false })), [404, "not-found"]);
  assert.deepEqual(outcome(await as("outsider", "POST", `/projects/${hp}/environments`, { name: "x", baseUrl: "https://x.example.test", allowedOrigins: [], manualBrowser: true })), [404, "not-found"]);
  assert.equal(parse(await as("viewer", "GET", `/projects/${hp}/environments`)).find((item: Json) => item.id === env.id).manualBrowser, true, "members read it");
  assert.equal(parse(await as("lead", "PATCH", `/environments/${env.id}`, { manualBrowser: false })).manualBrowser, false);
});

// ---------------------------------------------------------------- 35: who has the view

test("AC35: GET /me says manualBrowser true only on a local server with a shell; false without one and on hosted", async () => {
  assert.equal(parse(await lc("GET", "/me")).manualBrowser, true);
  assert.equal(parse(await call(bare, "GET", "/me")).manualBrowser, false, "pnpm start: no shell");
  for (const who of ["lead", "viewer", "client"]) assert.equal(parse(await as(who, "GET", "/me")).manualBrowser, false, who + " on hosted");
});

test("AC35: the browser routes answer 404 without a shell and on hosted, even when a relay exists there; the capture rule still guards its permission", async () => {
  const cycle = "00000000-0000-4000-8000-0000000000aa";
  for (const [method, path, json] of [
    ["GET", "/browser", undefined],
    ["POST", "/browser", { action: "close" }],
    ["POST", "/browser", { action: "open", cycleId: cycle, environmentId: UNKNOWN }],
    ["POST", `/cycles/${cycle}/items/${UNKNOWN}/capture`, { step: 1 }],
  ] as const)
    assert.deepEqual(outcome(await call(bare, method, path, json)), [404, "not-found"], "no shell: " + method + " " + path);
  const hp = (hosted as Json).project as string;
  const hostedCycle = createCycle(hosted.db, hp, { name: "h", caseIds: [createCase(hosted.db, hp, { key: "H-1", title: "h", steps: [{ action: "a", expected: "b" }] }).id] });
  const hostedCase = (parse(await as("lead", "GET", `/cycles/${hostedCycle.id}`)).items[0] as Json).caseId;
  for (const who of ["lead", "tester", "viewer", "client", "outsider"]) {
    assert.deepEqual(outcome(await as(who, "GET", "/browser")), [404, "not-found"], who + " GET /browser");
    assert.deepEqual(outcome(await as(who, "POST", "/browser", { action: "close" })), [404, "not-found"], who + " POST /browser");
  }
  assert.deepEqual(outcome(await as(null, "GET", "/browser")), [401, "login-required"]);
  // Capture needs manual.execute first: a viewer and an external account are refused 403, a non-member 404; the tester reaches the handler, which answers 404.
  for (const [who, expected] of [["viewer", [403, "forbidden"]], ["client", [403, "forbidden"]], ["outsider", [404, "not-found"]], ["tester", [404, "not-found"]], ["lead", [404, "not-found"]]] as const)
    assert.deepEqual(outcome(await as(who, "POST", `/cycles/${hostedCycle.id}/items/${hostedCase}/capture`, { step: 1 })), expected, who + " capture");
  assert.deepEqual(outcome(await as(null, "POST", `/cycles/${hostedCycle.id}/items/${hostedCase}/capture`, { step: 1 })), [401, "login-required"]);
});

// ---------------------------------------------------------------- 4-7: what may open; 13-15 relay

test("AC4-AC7: open is refused for a switch off, a production environment, another project's environment and a closed cycle; each refusal opens nothing", async () => {
  await reset();
  const { cycle } = cycleWith();
  for (const environment of [off, prod, foreign]) assert.deepEqual([(await open(cycle, environment)).status, parse(await open(cycle, environment))], [400, { error: "environment-not-allowed", field: "environmentId" }], environment.name);
  assert.deepEqual(opens(), [], "the shell was never asked");
  assert.equal(parse(await lc("GET", "/browser")).open, false);
  const closed = cycleWith();
  closeCycle(local.db, closed.cycle);
  assert.deepEqual([(await open(closed.cycle)).status, parse(await open(closed.cycle))], [400, { error: "cycle-closed", field: "cycle" }]);
  assert.deepEqual(outcome(await lc("POST", "/browser", { action: "open", cycleId: UNKNOWN, environmentId: dev.id })), [404, "not-found"]);
  assert.deepEqual(outcome(await lc("POST", "/browser", { action: "open", cycleId: cycle, environmentId: UNKNOWN })), [404, "not-found"]);
  for (const body of [{ action: "open", cycleId: "x", environmentId: dev.id }, { action: "open", cycleId: cycle, environmentId: 7 }, { action: "open" }, { action: "fly" }, {}])
    assert.equal((await lc("POST", "/browser", body)).status, 400, JSON.stringify(body));
  assert.deepEqual(opens(), []);
});

test("AC7: open sends the shell the environment's name, base URL and allowed origins, a session id, and neither a cycle id nor a secret", async () => {
  await reset();
  local.vault.set({ projectId: project, name: "TB53_VISIBLE", value: PROJECT_SECRET });
  const { cycle } = cycleWith();
  const state = parse(await open(cycle));
  assert.deepEqual([state.open, state.cycleId, state.environment], [true, cycle, { id: dev.id, name: "dev", baseUrl: "http://127.0.0.1:4801/" }]);
  assert.equal(opens().length, 1);
  assert.deepEqual(opens()[0], { type: "browser-open", session: opens()[0]!.session, environment: { name: "dev", baseUrl: "http://127.0.0.1:4801/", allowedOrigins: ["http://127.0.0.1:4801"] } });
  assert.match(opens()[0]!.session, /^[0-9a-f-]{36}$/);
  const everything = JSON.stringify(sent);
  assert.ok(!everything.includes(cycle) && !everything.includes(PROJECT_SECRET), "the shell gets no cycle id and no secret");
  // A second pick is a new session; the shell ends the first.
  await open(cycle);
  assert.equal(opens().length, 2);
  assert.notEqual(opens()[0]!.session, opens()[1]!.session);
  await reset();
});

test("AC13-AC15: a blocked attempt the shell reports shows in the state as an event with a rising seq; at most 20 are kept; foreign or malformed reports are ignored", async () => {
  await reset();
  const { cycle } = cycleWith();
  await open(cycle);
  shellState({ blocked: { kind: "window", origin: null } });
  shellState({ blocked: { kind: "download", origin: null } });
  shellState({ blocked: { kind: "origin", origin: "http://localhost:4444" } });
  const events = parse(await lc("GET", "/browser")).events as Json[];
  assert.deepEqual(events.map((event) => [event.seq, event.kind, event.origin]), [[1, "window", null], [2, "download", null], [3, "origin", "http://localhost:4444"]]);
  assert.ok(events.every((event) => !Number.isNaN(Date.parse(event.at))));
  // Ignored: another session, an unknown kind, a state with a wrong field type, an unknown message type.
  relay.receive({ type: "browser-state", session: UNKNOWN, url: null, loading: false, crashed: false, unresponsive: false, loadError: null, blocked: { kind: "window", origin: null } });
  shellState({ blocked: { kind: "popup", origin: null } });
  relay.receive({ type: "browser-state", session: sessionId(), url: null, loading: "no", crashed: false, unresponsive: false, loadError: null, blocked: { kind: "window", origin: null } });
  relay.receive({ type: "browser-evil", session: sessionId() });
  assert.equal((parse(await lc("GET", "/browser")).events as Json[]).length, 3);
  for (let at = 0; at < 25; at++) shellState({ blocked: { kind: "origin", origin: `http://localhost:${5000 + at}` } });
  const kept = parse(await lc("GET", "/browser")).events as Json[];
  assert.equal(kept.length, 20);
  assert.deepEqual([kept[0]!.seq, kept.at(-1)!.seq], [9, 28], "the newest 20, seq never reused");
  shellState({ url: "https://x.test/", loading: true, loadError: "ERR_CERT_AUTHORITY_INVALID", crashed: true, unresponsive: true });
  const state = parse(await lc("GET", "/browser"));
  assert.deepEqual([state.url, state.loading, state.loadError, state.crashed, state.unresponsive], ["https://x.test/", true, "ERR_CERT_AUTHORITY_INVALID", true, true]);
  await reset();
});

test("AC15: navigate passes an absolute http or https address to the shell and refuses every other scheme, a long address and a missing session", async () => {
  await reset();
  const { cycle } = cycleWith();
  assert.deepEqual(outcome(await lc("POST", "/browser", { action: "navigate", url: "http://127.0.0.1:4801/" })), [409, "browser-not-open"]);
  await open(cycle);
  const ok = await lc("POST", "/browser", { action: "navigate", url: "http://localhost:4444/elsewhere" });
  assert.equal(ok.status, 200, "an address off the allowed origins is the shell's to refuse (it reports Blocked)");
  assert.deepEqual(sent.filter((message) => message.type === "browser-navigate").map((message) => message.url), ["http://localhost:4444/elsewhere"]);
  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,x", "ftp://x.test/", "about:blank", "/relative", "", 7, "http://x.test/" + "a".repeat(2000)])
    assert.deepEqual([(await lc("POST", "/browser", { action: "navigate", url })).status], [400], String(url).slice(0, 30));
  assert.equal(sent.filter((message) => message.type === "browser-navigate").length, 1, "nothing refused reached the shell");
  await reset();
});

test("AC8: layout takes four integers 0-20000 or null; anything else is 400; without a session it is 409", async () => {
  await reset();
  const { cycle } = cycleWith();
  assert.deepEqual(outcome(await lc("POST", "/browser", { action: "layout", bounds: null })), [409, "browser-not-open"]);
  await open(cycle);
  for (const bounds of [{ x: 0, y: 0, width: 20000, height: 20000 }, { x: 300, y: 80, width: 640, height: 480 }, null]) assert.equal((await lc("POST", "/browser", { action: "layout", bounds })).status, 200);
  for (const bounds of [{ x: -1, y: 0, width: 1, height: 1 }, { x: 0, y: 0, width: 20001, height: 1 }, { x: 0.5, y: 0, width: 1, height: 1 }, { x: 0, y: 0, width: 1 }, { x: "0", y: 0, width: 1, height: 1 }, "none", undefined])
    assert.deepEqual([(await lc("POST", "/browser", { action: "layout", bounds })).status], [400], JSON.stringify(bounds));
  assert.deepEqual(sent.filter((message) => message.type === "browser-layout").map((message) => message.bounds), [{ x: 0, y: 0, width: 20000, height: 20000 }, { x: 300, y: 80, width: 640, height: 480 }, null]);
  await reset();
});

test("AC18: reset opens a fresh session on the same environment; close ends it; reload goes to the shell; each needs an open session", async () => {
  await reset();
  const { cycle } = cycleWith();
  for (const action of ["reload", "reset"]) assert.deepEqual(outcome(await lc("POST", "/browser", { action })), [409, "browser-not-open"], action);
  assert.equal((await lc("POST", "/browser", { action: "close" })).status, 200, "close with nothing open is fine");
  await open(cycle);
  await lc("POST", "/browser", { action: "reload" });
  assert.equal(sent.filter((message) => message.type === "browser-reload").length, 1);
  const first = sessionId();
  const reset2 = parse(await lc("POST", "/browser", { action: "reset" }));
  assert.deepEqual([reset2.open, reset2.cycleId, reset2.environment.id], [true, cycle, dev.id]);
  assert.notEqual(sessionId(), first, "a new session id, so the shell clears the old one");
  assert.equal(opens().at(-1)!.environment.baseUrl, "http://127.0.0.1:4801/");
  const closed = parse(await lc("POST", "/browser", { action: "close" }));
  assert.deepEqual([closed.open, closed.cycleId, closed.environment, closed.url], [false, null, null, null]);
  assert.equal(sent.at(-1)!.type, "browser-end");
});

test("AC18: closing or deleting a cycle ends its session; another cycle's session stays", async () => {
  await reset();
  const mine = cycleWith();
  const other = cycleWith();
  await open(mine.cycle);
  assert.equal((await lc("POST", `/cycles/${other.cycle}/close`)).status, 200);
  assert.equal(parse(await lc("GET", "/browser")).open, true, "another cycle closed: the session stays");
  assert.equal((await lc("POST", `/cycles/${mine.cycle}/close`)).status, 200);
  assert.equal(parse(await lc("GET", "/browser")).open, false);
  assert.equal(sent.at(-1)!.type, "browser-end");
  const doomed = cycleWith();
  await open(doomed.cycle);
  assert.equal((await lc("DELETE", `/cycles/${doomed.cycle}`)).status, 204);
  assert.equal(parse(await lc("GET", "/browser")).open, false);
  assert.equal(sent.at(-1)!.type, "browser-end");
  await reset();
});

test("AC4, AC18: every action reads the environment again: the switch turned off, a production mark, a deleted environment or a moved base URL ends the session", async () => {
  await reset();
  const { cycle } = cycleWith();
  const fresh = async (name: string) => parse(await lc("POST", `/projects/${project}/environments`, { name: uniq(name), baseUrl: "http://127.0.0.1:4820", allowedOrigins: [], manualBrowser: true }));
  // Switch off: the next call is refused with the reason and the shell is told to end.
  let env = await fresh("sw");
  await open(cycle, env);
  await lc("PATCH", `/environments/${env.id}`, { manualBrowser: false });
  // The PATCH itself ended it (see the test below), so the next call finds no session.
  assert.deepEqual(outcome(await lc("POST", "/browser", { action: "reload" })), [409, "browser-not-open"]);
  assert.equal(parse(await lc("GET", "/browser")).open, false);
  assert.equal(sent.at(-1)!.type, "browser-end");
  // Production mark (needs the switch off in the same request).
  env = await fresh("pr");
  await open(cycle, env);
  await lc("PATCH", `/environments/${env.id}`, { production: true, manualBrowser: false });
  assert.equal(parse(await lc("GET", "/browser")).open, false, "a read notices it too");
  // Deleted.
  env = await fresh("del");
  await open(cycle, env);
  assert.equal((await lc("DELETE", `/environments/${env.id}`)).status, 204);
  assert.deepEqual(outcome(await lc("POST", "/browser", { action: "navigate", url: "http://127.0.0.1:4820/" })), [409, "browser-not-open"]);
  assert.equal(parse(await lc("GET", "/browser")).open, false);
  // A new base URL: the shell's lock still holds the old origins, so the session ends.
  env = await fresh("moved");
  await open(cycle, env);
  await lc("PATCH", `/environments/${env.id}`, { baseUrl: "http://127.0.0.1:4821" });
  assert.equal(parse(await lc("GET", "/browser")).open, false);
  // A rename only: the session stays and shows the new name.
  env = await fresh("name");
  await open(cycle, env);
  await lc("PATCH", `/environments/${env.id}`, { name: "renamed-" + counter });
  const state = parse(await lc("GET", "/browser"));
  assert.deepEqual([state.open, state.environment.name], [true, "renamed-" + counter]);
  await reset();
});

test("security: an environment PATCH or DELETE ends or refreshes the open session at once, with no further browser call", async () => {
  await reset();
  const { cycle } = cycleWith();
  const fresh = async (name: string) => parse(await lc("POST", `/projects/${project}/environments`, { name: uniq(name), baseUrl: "http://127.0.0.1:4830", allowedOrigins: [], manualBrowser: true }));
  const ends = () => sent.filter((message) => message.type === "browser-end").length;
  for (const change of [{ manualBrowser: false }, { baseUrl: "http://127.0.0.1:4831" }]) {
    const env = await fresh("patch");
    await open(cycle, env);
    const before = ends();
    await lc("PATCH", `/environments/${env.id}`, change);
    assert.equal(ends(), before + 1, JSON.stringify(change));
    assert.equal(relay.state().open, false);
  }
  const deleted = await fresh("gone");
  await open(cycle, deleted);
  const before = ends();
  assert.equal((await lc("DELETE", `/environments/${deleted.id}`)).status, 204);
  assert.equal(ends(), before + 1, "delete");
  assert.equal(relay.state().open, false);
  // A rename keeps it; another environment's change does not touch it.
  const kept = await fresh("keep");
  const other = await fresh("other");
  await open(cycle, kept);
  await lc("PATCH", `/environments/${other.id}`, { manualBrowser: false });
  await lc("DELETE", `/environments/${other.id}`);
  await lc("PATCH", `/environments/${kept.id}`, { name: uniq("renamed") });
  assert.equal(relay.state().open, true);
  await reset();
});

test("AC18: the shell reporting browser-ended, or the channel being lost, closes the state; a late answer to a capture is not stored", async () => {
  await reset();
  const { cycle, caseId } = cycleWith();
  await open(cycle);
  relay.receive({ type: "browser-ended", session: UNKNOWN });
  assert.equal(parse(await lc("GET", "/browser")).open, true, "another session's end is ignored");
  relay.receive({ type: "browser-ended", session: sessionId() });
  assert.equal(parse(await lc("GET", "/browser")).open, false);
  assert.deepEqual(outcome(await capture(cycle, caseId, 1)), [409, "browser-not-open"]);
  await open(cycle);
  answer = () => null;
  const pending = capture(cycle, caseId, 1);
  await new Promise((done) => setTimeout(done, 100));
  relay.lost();
  const reply = await pending;
  assert.deepEqual([reply.status, parse(reply).notice, parse(reply).artifacts], [201, "not-captured", []], "lost mid-capture");
  assert.equal(parse(await lc("GET", "/browser")).open, false);
  await reset();
});

// ---------------------------------------------------------------- 22, 24: screenshots and logs per step

const lines = (count: number, make: (n: number) => Message) => Array.from({ length: count }, (_, at) => make(at + 1));
const consoleOf = (texts: string[], more = 0) => ({ lines: texts.map((value) => ({ text: value, source: null, line: null })), more });
const requestsOf = (list: Message[], more = 0) => ({ lines: list, more });
const failure = (url: string, status: number | null = 404, extra: Message = {}) => ({ method: "GET", url, status, resourceType: "xhr", error: status === null ? "net::ERR_CONNECTION_REFUSED" : null, ...extra });

test("AC22: marking a step stores up to three auto artifacts of that step: screenshot, console log and network log, with the case key and version", async () => {
  await reset();
  const { cycle, caseId } = cycleWith();
  await open(cycle);
  answer = () => ({ jpeg: JPEG.toString("base64"), console: consoleOf(["Uncaught Error: boom"]), requests: requestsOf([failure("http://127.0.0.1:4801/missing")]) });
  const reply = await capture(cycle, caseId, 2);
  assert.equal(reply.status, 201);
  const { artifacts, notice } = parse(reply);
  assert.equal(notice, null);
  assert.deepEqual(artifacts.map((item: Json) => [item.kind, item.name, item.type, item.source, item.step]).sort(), [
    ["console-log", "step-2-console.txt", "text/plain; charset=utf-8", "auto", 2],
    ["network-log", "step-2-network.txt", "text/plain; charset=utf-8", "auto", 2],
    ["screenshot", "step-2.jpg", "image/jpeg", "auto", 2],
  ]);
  for (const item of artifacts) {
    assert.ok(!("path" in item), "no stored path reaches a client");
    assert.equal(item.caseId, caseId);
    assert.equal(item.cycleId, cycle);
    assert.equal(item.caseVersion, 1);
    assert.match(item.caseKey, /^CAP/);
    assert.equal(item.createdBy, null, "local mode: no account");
  }
  const stored = await listed(cycle, caseId);
  assert.equal(stored.length, 3, "the item's evidence list shows them");
  assert.deepEqual((await lc("GET", `/artifacts/${artifacts.find((item: Json) => item.kind === "screenshot").id}`)).body, JPEG);
  assert.equal((await evidenceFiles(cycle)).length, 3);
  // The case changes after the capture: the artifacts keep the item's pinned version (ADR 0028).
  updateCase(local.db, caseId, { title: "reworded" });
  assert.ok((await listed(cycle, caseId)).every((item) => item.caseVersion === 1));
  await reset();
});

test("AC22: a kind with nothing to store is left out: no console error and no failed request leave only the screenshot", async () => {
  await reset();
  const { cycle, caseId } = cycleWith();
  await open(cycle);
  const reply = parse(await capture(cycle, caseId, 1));
  assert.deepEqual(reply.artifacts.map((item: Json) => item.kind), ["screenshot"]);
  assert.equal(reply.notice, null);
  await reset();
});

test("AC22: step must be an integer from 1 to the item's step count; a closed cycle, an unknown item and no session are refused with their codes", async () => {
  await reset();
  const { cycle, caseId } = cycleWith(3);
  await open(cycle);
  for (const step of [0, 4, -1, 1.5, "1", null, undefined, 501]) assert.deepEqual([(await capture(cycle, caseId, step)).status], [400], String(step));
  assert.deepEqual(parse(await capture(cycle, caseId, 0)), { error: "invalid", field: "step" });
  assert.equal((await capture(cycle, caseId, 3)).status, 201, "the last step is the boundary");
  assert.equal((await capture(cycle, caseId, 1)).status, 201, "and the first");
  assert.equal(sent.filter((message) => message.type === "browser-capture").length, 2, "refused steps never reached the shell");
  assert.deepEqual(outcome(await capture(cycle, UNKNOWN, 1)), [404, "not-found"]);
  assert.deepEqual(outcome(await capture(UNKNOWN, caseId, 1)), [404, "not-found"]);
  // Another cycle's item while this cycle's session is open: no session for that cycle.
  const other = cycleWith();
  assert.deepEqual(outcome(await capture(other.cycle, other.caseId, 1)), [409, "browser-not-open"]);
  assert.deepEqual(outcome(await capture(cycle, other.caseId, 1)), [404, "not-found"], "an item that is not in the cycle");
  closeCycle(local.db, cycle);
  assert.deepEqual([(await capture(cycle, caseId, 1)).status, parse(await capture(cycle, caseId, 1))], [400, { error: "cycle-closed", field: "cycle" }]);
  await reset();
});

test("AC24: a second capture of the same step replaces the earlier auto artifacts of each kind and removes their files; another step keeps its own", async () => {
  await reset();
  const { cycle, caseId } = cycleWith();
  await open(cycle);
  answer = () => ({ jpeg: JPEG.toString("base64"), console: consoleOf(["first"]), requests: quiet });
  const first = parse(await capture(cycle, caseId, 1)).artifacts as Json[];
  const other = parse(await capture(cycle, caseId, 2)).artifacts as Json[];
  assert.equal((await listed(cycle, caseId)).length, 4);
  const bigger = Buffer.concat([JPEG, Buffer.alloc(500, 9)]);
  answer = () => ({ jpeg: bigger.toString("base64"), console: consoleOf(["second"]), requests: quiet });
  const again = parse(await capture(cycle, caseId, 1)).artifacts as Json[];
  const list = await listed(cycle, caseId);
  assert.equal(list.length, 4, "replaced, not added");
  assert.ok(first.every((old) => !list.some((item) => item.id === old.id)), "the old rows are gone");
  assert.ok(other.every((kept) => list.some((item) => item.id === kept.id)), "step 2 untouched");
  assert.ok(again.every((item) => list.some((entry) => entry.id === item.id)));
  assert.equal(await text(again.find((item) => item.kind === "console-log").id), "second");
  assert.deepEqual((await lc("GET", `/artifacts/${again.find((item) => item.kind === "screenshot").id}`)).body, bigger);
  assert.equal((await lc("GET", `/artifacts/${first[0]!.id}`)).status, 404, "the replaced one cannot be read");
  assert.equal((await evidenceFiles(cycle)).length, 4, "the replaced files were deleted");
  // A capture with no console error this time still replaces the screenshot and keeps the earlier console log (nothing new to store).
  answer = () => ({ jpeg: JPEG.toString("base64"), console: quiet, requests: quiet });
  await capture(cycle, caseId, 1);
  assert.deepEqual((await listed(cycle, caseId)).filter((item) => item.step === 1).map((item) => item.kind).sort(), ["console-log", "screenshot"]);
  await reset();
});

// ---------------------------------------------------------------- 27-31: what is stored from the page

test("AC27: console errors are stored one per line, each cut at 500 characters, at most 50, with '+N more' from the shell's count", async () => {
  await reset();
  const { cycle, caseId } = cycleWith();
  await open(cycle);
  answer = () => ({ jpeg: null, console: consoleOf(Array.from({ length: 50 }, (_, at) => `error ${at + 1} ` + "x".repeat(600)), 17), requests: quiet });
  const reply = parse(await capture(cycle, caseId, 1));
  const log = reply.artifacts.find((item: Json) => item.kind === "console-log");
  const rows = (await text(log.id)).split("\n");
  assert.equal(rows.length, 51, "50 lines and the tail");
  assert.equal(rows.at(-1), "+17 more", "the shell kept 50 and counted 17 more");
  assert.ok(rows.slice(0, 50).every((row, at) => row.startsWith(`error ${at + 1} `) && [...row].length <= 500), "each at most 500 characters");
  assert.equal([...rows[0]!].length, 500);
  // Exactly 50 lines and nothing more carry no tail.
  answer = () => ({ jpeg: null, console: consoleOf(Array.from({ length: 50 }, (_, at) => `e${at + 1}`)), requests: quiet });
  const exact = (await text(parse(await capture(cycle, caseId, 2)).artifacts.find((item: Json) => item.kind === "console-log").id)).split("\n");
  assert.deepEqual([exact.length, exact.at(-1)], [50, "e50"]);
  // A line with a newline is one line, and a control character is not kept.
  answer = () => ({ jpeg: null, console: consoleOf(["a\nb\u0007c"]), requests: quiet });
  assert.equal(await text(parse(await capture(cycle, caseId, 3)).artifacts.find((item: Json) => item.kind === "console-log").id), "a b c");
  await reset();
});

test("AC28: failed requests are stored as '<METHOD> <status or failed (<error>)> <type> <url>', 50 at most, then '+N more'", async () => {
  await reset();
  const { cycle, caseId } = cycleWith();
  await open(cycle);
  const list = [failure("http://127.0.0.1:4801/missing-1", 404, { method: "POST" }), failure("http://127.0.0.1:4801/boom", 500, { resourceType: "fetch" }), failure("http://127.0.0.1:1/never", null)];
  answer = () => ({ jpeg: null, console: quiet, requests: requestsOf(list) });
  const reply = parse(await capture(cycle, caseId, 1));
  assert.deepEqual(reply.artifacts.map((item: Json) => item.kind), ["network-log"]);
  assert.deepEqual((await text(reply.artifacts[0].id)).split("\n"), [
    "POST 404 xhr http://127.0.0.1:4801/missing-1",
    "GET 500 fetch http://127.0.0.1:4801/boom",
    "GET failed (net::ERR_CONNECTION_REFUSED) xhr http://127.0.0.1:1/never",
  ]);
  answer = () => ({ jpeg: null, console: quiet, requests: requestsOf(lines(50, (n) => failure(`http://127.0.0.1:4801/m${n}`)), 3) });
  const capped = (await text(parse(await capture(cycle, caseId, 2)).artifacts[0].id)).split("\n");
  assert.deepEqual([capped.length, capped.at(-1)], [51, "+3 more"]);
  await reset();
});

test("AC29: only method, URL, status, type and the console text are stored; headers, cookies and bodies in a message are dropped, and a message with a field outside the contract is not stored", async () => {
  await reset();
  const { cycle, caseId } = cycleWith();
  await open(cycle);
  const canary = "canary-header-cookie-body-53";
  answer = () => ({
    jpeg: null,
    console: { lines: [{ text: "oops", source: "http://127.0.0.1:4801/app.js", line: 12, extra: canary }], more: 0, cookies: canary },
    requests: requestsOf([failure("http://127.0.0.1:4801/x", 404, { requestHeaders: { cookie: canary }, responseBody: canary, body: canary })]),
    headers: { authorization: canary },
  });
  const reply = parse(await capture(cycle, caseId, 1));
  const stored = await Promise.all((reply.artifacts as Json[]).map((item) => text(item.id)));
  assert.ok(stored.length >= 1 && stored.every((value) => !value.includes(canary)), "no canary reaches storage: " + JSON.stringify(stored));
  // The console source is part of the text as the page gave it.
  const log = reply.artifacts.find((item: Json) => item.kind === "console-log");
  if (log) assert.equal(await text(log.id), "oops (http://127.0.0.1:4801/app.js:12)");
  await reset();
});

test("AC30: the value of a query parameter named like token, key, secret, password, auth, session or code is [redacted] in URLs and in console lines; other parameters stay", async () => {
  await reset();
  const { cycle, caseId } = cycleWith();
  await open(cycle);
  const names = ["token", "api_key", "client_secret", "Password", "AUTH", "sessionid", "code"];
  const url = `http://127.0.0.1:4801/p?${names.map((name, at) => `${name}=value${at}secret`).join("&")}&page=3&q=ok#frag`;
  answer = () => ({ jpeg: null, console: consoleOf([`visit ${url} failed`]), requests: requestsOf([failure(url)]) });
  const reply = parse(await capture(cycle, caseId, 1));
  assert.equal(reply.artifacts.length, 2);
  for (const item of reply.artifacts as Json[]) {
    const body = await text(item.id);
    for (const [at, name] of names.entries()) {
      assert.ok(body.includes(`${name}=[redacted]`), `${item.kind}: ${name} redacted`);
      assert.ok(!body.includes(`value${at}secret`), `${item.kind}: value ${at} gone`);
    }
    assert.ok(body.includes("page=3&q=ok#frag"), item.kind + ": other parameters and the fragment stay");
  }
  await reset();
});

test("AC31: the values of the project's secrets and of the chosen environment's, plain and URL-encoded, are [redacted] in console lines and URLs; another environment's secret is not read", async () => {
  await reset();
  local.vault.set({ projectId: project, name: "TB53_PROJECT", value: PROJECT_SECRET });
  local.vault.set({ projectId: project, environmentId: dev.id, name: "TB53_ENV", value: ENV_SECRET });
  local.vault.set({ projectId: project, environmentId: off.id, name: "TB53_OTHER", value: OTHER_SECRET });
  const { cycle, caseId } = cycleWith();
  await open(cycle);
  const encoded = (value: string) => encodeURIComponent(value);
  answer = () => ({
    jpeg: null,
    console: consoleOf([`sign-in with ${PROJECT_SECRET} and ${ENV_SECRET} failed`, `url ${encoded(PROJECT_SECRET)} ${encoded(ENV_SECRET)}`, `other ${OTHER_SECRET}`]),
    requests: requestsOf([failure(`http://127.0.0.1:4801/p?v=${encoded(PROJECT_SECRET)}&e=${encoded(ENV_SECRET)}`), failure(`http://127.0.0.1:4801/${PROJECT_SECRET}`)]),
  });
  const reply = parse(await capture(cycle, caseId, 1));
  const [consoleLog = "", networkLog = ""] = await Promise.all(["console-log", "network-log"].map((kind) => text(reply.artifacts.find((item: Json) => item.kind === kind).id)));
  for (const body of [consoleLog, networkLog])
    for (const value of [PROJECT_SECRET, ENV_SECRET, encoded(PROJECT_SECRET), encoded(ENV_SECRET)]) assert.ok(!body.includes(value), `a secret form is stored: ${value}`);
  assert.ok(consoleLog.includes("sign-in with [redacted] and [redacted] failed"), consoleLog);
  assert.ok(networkLog.includes("p?v=[redacted]&e=[redacted]"), networkLog);
  assert.ok(consoleLog.includes(OTHER_SECRET), "a secret of another environment is not this capture's to hide (known scope)");
  // Nothing of it is written to the evidence list, the files or the audit.
  for (const file of await evidenceFiles(cycle)) for (const value of [PROJECT_SECRET, ENV_SECRET]) assert.ok(!(await readFile(join(local.dir, "evidence", "cycles", cycle, file))).includes(value), file);
  await reset();
});

// ---------------------------------------------------------------- 33, 34: caps and failures

test("AC33: an item at the 50 MiB evidence cap stores no screenshot and no log: notice evidence-cap, status 201, no rows and no files", async () => {
  await reset();
  const { cycle, caseId } = cycleWith();
  for (let at = 0; at < 5; at++) addArtifact(local.db, { projectId: project, source: "manual", kind: "file", cycleId: cycle, caseId, name: `fill${at}.txt`, type: "text/plain; charset=utf-8", size: 10 * MiB, path: `evidence/cycles/${cycle}/fill${at}.txt` });
  await open(cycle);
  answer = () => ({ jpeg: JPEG.toString("base64"), console: consoleOf(["x"]), requests: quiet });
  const reply = await capture(cycle, caseId, 1);
  assert.deepEqual([reply.status, parse(reply).notice, parse(reply).artifacts], [201, "evidence-cap", []]);
  assert.equal((await listed(cycle, caseId)).filter((item) => item.source === "auto").length, 0);
  assert.deepEqual(await evidenceFiles(cycle), [], "the refused files were removed");
  await reset();
});

test("AC33: a replacement that no longer fits keeps the earlier screenshot; one that fits (it frees its own size) is stored", async () => {
  await reset();
  const { cycle, caseId } = cycleWith();
  await open(cycle);
  const first = parse(await capture(cycle, caseId, 1)).artifacts[0] as Json;
  assert.equal(first.kind, "screenshot");
  // Fill the item to 100 bytes short of the cap, counting the auto row: 4 x 10 MiB + the rest.
  const free = 50 * MiB - first.size;
  for (const size of [10 * MiB, 10 * MiB, 10 * MiB, 10 * MiB, free - 40 * MiB - 100]) addArtifact(local.db, { projectId: project, source: "manual", kind: "file", cycleId: cycle, caseId, name: `fill${size}.txt`, type: "text/plain; charset=utf-8", size, path: `evidence/cycles/${cycle}/fill${size}.txt` });
  const same = Buffer.concat([JPEG, Buffer.alloc(0)]);
  answer = () => ({ jpeg: same.toString("base64"), console: quiet, requests: quiet });
  assert.equal(parse(await capture(cycle, caseId, 1)).notice, null, "same size: the replaced row's size is not counted twice");
  const stillThere = (await listed(cycle, caseId)).filter((item) => item.kind === "screenshot");
  assert.equal(stillThere.length, 1);
  const bigger = Buffer.concat([JPEG, Buffer.alloc(300, 1)]);
  answer = () => ({ jpeg: bigger.toString("base64"), console: quiet, requests: quiet });
  const refused = parse(await capture(cycle, caseId, 1));
  assert.deepEqual([refused.notice, refused.artifacts], ["evidence-cap", []]);
  const after = (await listed(cycle, caseId)).filter((item) => item.kind === "screenshot");
  assert.deepEqual(after.map((item) => item.id), stillThere.map((item) => item.id), "the earlier screenshot stays");
  assert.deepEqual((await lc("GET", `/artifacts/${after[0]!.id}`)).body, same);
  assert.equal((await evidenceFiles(cycle)).filter((name) => name.endsWith(".jpg")).length, 1, "no stray file from the refused one");
  await reset();
});

test("AC34: no answer from the shell in time, an empty screenshot or a malformed answer: the call answers 201 with notice not-captured and stores no screenshot", async () => {
  await reset();
  const { cycle, caseId } = cycleWith();
  await open(cycle);
  answer = () => null;
  const slow = await capture(cycle, caseId, 1);
  assert.deepEqual([slow.status, parse(slow).notice, parse(slow).artifacts], [201, "not-captured", []]);
  answer = () => ({ jpeg: null, console: quiet, requests: quiet });
  assert.deepEqual([parse(await capture(cycle, caseId, 1)).notice, parse(await capture(cycle, caseId, 1)).artifacts], ["not-captured", []]);
  for (const bad of [
    { jpeg: "not base64!", console: quiet, requests: quiet },
    { jpeg: JPEG.toString("base64"), console: { lines: lines(51, () => ({ text: "x", source: null, line: null })), more: 0 }, requests: quiet },
    { jpeg: JPEG.toString("base64"), console: quiet },
    { jpeg: JPEG.toString("base64"), console: quiet, requests: { lines: [{ method: "GET", url: "x".repeat(100_001), status: 1, resourceType: "xhr", error: null }], more: 0 } },
  ]) {
    answer = () => bad as Message;
    const reply = await capture(cycle, caseId, 1);
    assert.deepEqual([reply.status, parse(reply).notice, parse(reply).artifacts], [201, "not-captured", []], JSON.stringify(bad).slice(0, 60));
  }
  assert.deepEqual(await listed(cycle, caseId), []);
  assert.deepEqual(await evidenceFiles(cycle), []);
  await reset();
});

test("AC34: a screenshot over 1 MiB, one that is not a JPEG or an answer for another capture is not stored; the logs of the same capture are", async () => {
  await reset();
  const { cycle, caseId } = cycleWith();
  await open(cycle);
  const withLog = { console: consoleOf(["still stored"]), requests: quiet };
  // Not a JPEG (a PNG): the screenshot is dropped, the log of the same capture is kept.
  answer = () => ({ jpeg: PNG.toString("base64"), ...withLog });
  const notJpeg = parse(await capture(cycle, caseId, 1));
  assert.equal(notJpeg.notice, "not-captured");
  assert.deepEqual(notJpeg.artifacts.map((item: Json) => item.kind), ["console-log"], "the log is kept, the screenshot is not");
  // Over 1 MiB decoded: the shell broke its own limit, so the whole answer is refused.
  answer = () => ({ jpeg: Buffer.concat([JPEG, Buffer.alloc(MiB)]).toString("base64"), ...withLog });
  const huge = parse(await capture(cycle, caseId, 1));
  assert.deepEqual([huge.notice, huge.artifacts.filter((item: Json) => item.kind === "screenshot")], ["not-captured", []]);
  // Exactly 1 MiB is allowed (core LIMITS.autoScreenshot).
  const edge = Buffer.concat([JPEG, Buffer.alloc(MiB - JPEG.length)]);
  assert.equal(edge.length, MiB);
  answer = () => ({ jpeg: edge.toString("base64"), console: quiet, requests: quiet });
  const accepted = parse(await capture(cycle, caseId, 2));
  assert.deepEqual([accepted.notice, accepted.artifacts.map((item: Json) => [item.kind, item.size])], [null, [["screenshot", MiB]]]);
  // An answer carrying another capture's id or session does nothing: the capture times out.
  answer = (message) => {
    setImmediate(() => relay.receive({ type: "browser-captured", id: message.id + 1000, session: message.session, jpeg: JPEG.toString("base64"), console: quiet, requests: quiet }));
    setImmediate(() => relay.receive({ type: "browser-captured", id: message.id, session: UNKNOWN, jpeg: JPEG.toString("base64"), console: quiet, requests: quiet }));
    return null;
  };
  assert.equal(parse(await capture(cycle, caseId, 3)).notice, "not-captured");
  assert.equal((await listed(cycle, caseId)).filter((item) => item.step === 3).length, 0);
  await reset();
});
