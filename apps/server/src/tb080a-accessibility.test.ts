// TB-080a (ADR 0070): accessibility scans over HTTP, on one local and one hosted server in this process. Projects, runs and
// plans are seeded with the core functions on the server's own database; imports, reads, rules, overrides and decisions go
// through HTTP. Fixtures are generic result objects. No sleeps. Criteria numbers are the spec's (A1-A42).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { useTestDeadline } from "@test-bench/cases";
import {
  bootstrapAdmin,
  createCase,
  createEnvironment,
  createRole,
  createRun,
  createSuite,
  type Db,
  openDb,
  prepareDataDir,
  saveResults,
  setMember,
  updateRunStatus,
  type Run,
  type RunStatus,
} from "@test-bench/core";
import { renderHtml } from "@test-bench/reports";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { buildReportData } from "./report-data.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const PASSWORD = "temporary password 1";
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Reply {
  status: number;
  json: Json;
  cookie: string;
}
interface Options {
  cookie?: string;
  bearer?: string;
  json?: unknown;
  body?: Buffer;
  /** Content-Type of `body`; octet-stream by default. */
  type?: string;
  origin?: string;
  /** No Content-Length: the body is sent in pieces. */
  chunked?: boolean;
}
interface Instance {
  db: Db;
  vault: Vault;
  port: number;
  call(method: string, path: string, options?: Options): Promise<Reply>;
  close(): Promise<void>;
}

const freePort = () => {
  const probe = createServer();
  return new Promise<number>((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    }),
  );
};

async function start(base: string, name: string, hosted: boolean): Promise<Instance> {
  const dir = await prepareDataDir(join(base, name));
  const db = openDb(dir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dir);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dir), dataDir: dir, version: "test", port, ...(hosted ? { publicOrigin: "https://bench.example.test" } : {}) });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  const call: Instance["call"] = (method, path, options = {}) => {
    const body = options.body ?? (options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json)));
    const session = options.cookie ?? (hosted ? "" : "test_bench_session=" + bench.token);
    const headers: Record<string, string> = {
      Host: `127.0.0.1:${port}`,
      ...(options.bearer ? { Authorization: "Bearer " + options.bearer } : session ? { Cookie: session } : {}),
      ...(method !== "GET" && !options.bearer ? { Origin: `http://127.0.0.1:${port}` } : {}),
      ...(options.origin ? { Origin: options.origin } : {}),
      ...(options.json !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(options.body ? { "Content-Type": options.type ?? "application/octet-stream" } : {}),
    };
    return new Promise((done, fail) => {
      let reply: Reply | undefined;
      // agent: false, as idle keep-alive sockets close after 5 s and a slow step would reuse a dead one.
      const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          reply = { status: res.statusCode ?? 0, json: text && String(res.headers["content-type"] ?? "").includes("json") ? JSON.parse(text) : null, cookie: String(res.headers["set-cookie"] ?? "").split(";")[0]! };
          done(reply);
        });
      });
      // The server may close the socket on an oversized body once it has answered.
      req.on("error", (error) => {
        if (!reply) fail(error);
      });
      if (options.chunked && body) {
        for (let at = 0; at < body.length; at += 65_536) req.write(body.subarray(at, at + 65_536));
        req.end();
      } else req.end(body);
    });
  };
  return {
    db,
    vault,
    port,
    call,
    close: async () => {
      await runs.stop();
      await new Promise((done) => bench.server.close(done));
      db.close();
    },
  };
}

const FOUR = { maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false };
const REASON = "Release approved by the product owner";
const LIMIT = 10 * 1024 * 1024;
const RULE = "maxNewSerious";
const LABEL = "New serious accessibility violations";
const encode = (value: unknown) => Buffer.from(JSON.stringify(value));
/** A violation: `nodes` is the element count (an array of that many objects); null leaves `nodes` out, undefined impact leaves `impact` out. */
const v = (id: string, impact?: string | null, nodes: number | null = 1) => ({ id, ...(impact === undefined ? {} : { impact }), ...(nodes === null ? {} : { nodes: Array.from({ length: nodes }, () => ({})) }) });
const result = (url: string, ...violations: unknown[]) => ({ url, violations });
const U1 = "https://app.example.test/";
const U2 = "https://app.example.test/pricing";
const U3 = "https://app.example.test/contact";
const ONE = () => encode(result(U1, v("color-contrast", "serious", 2), v("image-alt", "minor", 1)));
const COUNTS = { critical: 0, serious: 1, moderate: 0, minor: 1, notRated: 0, elements: 3 };
const allowedKeys = new Set(["urls", "url", "rows", "runId", "createdAt", "environmentName", "counts", "critical", "serious", "moderate", "minor", "notRated", "elements", "newSerious"]);
const keysOf = (value: unknown, found = new Set<string>()): Set<string> => {
  if (Array.isArray(value)) value.forEach((item) => keysOf(item, found));
  else if (value && typeof value === "object")
    for (const [key, inner] of Object.entries(value)) {
      found.add(key);
      keysOf(inner, found);
    }
  return found;
};

let base = "";
let local: Instance;
let hosted: Instance;
let counter = 0;
const cookies: Record<string, string> = {};
const unique = (label: string) => `${label} ${++counter}`;
let clock = Date.parse("2026-11-03T00:00:00.000Z");
const at = () => new Date((clock += 1000)).toISOString();

interface Mode {
  name: string;
  inst: Instance;
  cookie: string | undefined;
  project: string;
}
const withCookie = (mode: { cookie: string | undefined }, extra: Options = {}): Options => ({ ...(mode.cookie ? { cookie: mode.cookie } : {}), ...extra });
let runnerRole = "";
let executorRole = "";
const newHostedProject = async () => {
  const id = (await hosted.call("POST", "/projects", { cookie: cookies.admin, json: { name: unique("A11y"), lead: "admin" } })).json.id as string;
  for (const [username, roleId] of [["lena", "lead"], ["rita", runnerRole], ["eve", executorRole], ["vic", "viewer"], ["client", "viewer"]] as const) setMember(hosted.db, id, { username, roleId });
  return id;
};
const modes = async (): Promise<Mode[]> => [
  { name: "local", inst: local, cookie: undefined, project: (await local.call("POST", "/projects", { json: { name: unique("A11y") } })).json.id },
  { name: "hosted lead", inst: hosted, cookie: cookies.lena, project: await newHostedProject() },
];

/** A finished (or other status) run of the mode's project, with one passed result unless `failing`. */
const makeRun = (mode: Mode, over: { status?: RunStatus; suiteId?: string | null; environmentId?: string | null; failing?: boolean; now?: boolean; source?: Run["source"] } = {}) => {
  const db = mode.inst.db;
  const run = createRun(db, { projectId: mode.project, suiteId: over.suiteId ?? null, label: unique("R"), target: "all", status: "running", environmentId: over.environmentId ?? null, createdAt: over.now ? new Date().toISOString() : at(), ...(over.source ? { source: over.source } : {}) });
  saveResults(db, run.id, [{ caseId: "P1", title: "P1", file: null, status: over.failing ? "failed" : "passed", durationMs: 1, retries: 0, flaky: false, errorCode: over.failing ? "assertion-failed" : null, message: null }]);
  updateRunStatus(db, run.id, over.status ?? (over.failing ? "failed" : "passed"));
  return run.id;
};
const importTo = (mode: Mode, run: string, body: Buffer = ONE(), extra: Options = {}, query = "") => mode.inst.call("POST", `/runs/${run}/accessibility${query}`, withCookie(mode, { body, ...extra }));
const readPanel = (mode: Mode, run: string, cookie = mode.cookie) => mode.inst.call("GET", `/runs/${run}/accessibility`, { ...(cookie ? { cookie } : {}) });
const importResults = async (mode: Mode, run: string, ...results: unknown[]) => {
  const reply = await importTo(mode, run, encode(results.length === 1 ? results[0] : results));
  assert.equal(reply.status, 201, mode.name + " import: " + JSON.stringify(reply.json));
  return reply.json;
};
const stored = (db: Db, run?: string) => (db.prepare(run ? "SELECT COUNT(*) AS n FROM accessibility_scans WHERE run_id = ?" : "SELECT COUNT(*) AS n FROM accessibility_scans").get(...(run ? [run] : [])) as { n: number }).n;
const storedRows = (db: Db, run: string) => db.prepare("SELECT * FROM accessibility_scans WHERE run_id = ? ORDER BY url").all(run) as Array<Record<string, unknown>>;
const auditRows = (db: Db, action: string, target?: string) =>
  db.prepare(`SELECT * FROM audit_log WHERE action = ?${target ? " AND target = ?" : ""} ORDER BY id`).all(...(target ? [action, target] : [action])) as Array<Record<string, string>>;
const putRules = (mode: Mode, baseVersion: number, rules: unknown) => mode.inst.call("PUT", `/projects/${mode.project}/gate-rules`, withCookie(mode, { json: { baseVersion, rules } }));
const getGate = (mode: Mode, run: string, cookie = mode.cookie) => mode.inst.call("GET", `/runs/${run}/gate`, { ...(cookie ? { cookie } : {}) });
const storedRules = (db: Db, project: string, version: number) => (db.prepare("SELECT rules FROM gate_rules WHERE project_id = ? AND version = ?").get(project, version) as { rules: string } | undefined)?.rules;
const versions = (db: Db, project: string) => (db.prepare("SELECT COUNT(*) AS n FROM gate_rules WHERE project_id = ?").get(project) as { n: number }).n;
const check = (gate: Json) => (gate.checks as Json[]).filter((item) => item.rule === RULE);
const rowsOf = (panel: Json, url: string): Json[] => panel.urls.find((item: Json) => item.url === url)?.rows ?? [];
const countsOf = (panel: Json, url: string, index = 0): Json => rowsOf(panel, url)[index]?.counts;
const newSeriousOf = (panel: Json, url: string, index = 0): unknown => rowsOf(panel, url)[index]?.newSerious;
const overrides = (db: Db, run: string) => (db.prepare("SELECT COUNT(*) AS n FROM gate_overrides WHERE run_id = ?").get(run) as { n: number }).n;
const override = async (mode: Mode, run: string, fingerprint?: string) =>
  mode.inst.call("POST", `/runs/${run}/gate/override`, withCookie(mode, { json: { reason: REASON, fingerprint: fingerprint ?? (await getGate(mode, run)).json.fingerprint } }));
/** A previous run and a run in a new suite, so no other test's run is in their group; both finished. */
const pair = (mode: Mode, over: { failing?: boolean; environmentId?: string | null } = {}) => {
  const suiteId = createSuite(mode.inst.db, mode.project, { name: unique("A11y suite"), kind: "playwright" }).id;
  const group = { suiteId, ...(over.environmentId === undefined ? {} : { environmentId: over.environmentId }) };
  return { suiteId, previous: makeRun(mode, group), run: makeRun(mode, { ...group, ...(over.failing ? { failing: true } : {}) }) };
};
const token = async (project: string, name = "CI") => (await hosted.call("POST", `/projects/${project}/ingest-tokens`, { cookie: cookies.lena, json: { name } })).json.token as string;
const viaToken = (bearer: string, run: string, body: Buffer = ONE(), extra: Options = {}, query = "") => hosted.call("POST", `/ingest/accessibility?runId=${run}${query}`, { bearer, body, ...extra });

useTestDeadline();

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb080a-a11y-http-"));
  local = await start(base, "local", false);
  hosted = await start(base, "hosted", true);
  bootstrapAdmin(hosted.db, "admin", PASSWORD);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  runnerRole = createRole(hosted.db, { name: "Runner", permissions: ["runs.start"] }).id;
  executorRole = createRole(hosted.db, { name: "Executor only", permissions: ["manual.execute"] }).id;
  const login = async (username: string) => {
    const reply = await hosted.call("POST", "/auth/login", { json: { username, password: PASSWORD } });
    assert.equal(reply.status, 200, username + ": " + JSON.stringify(reply.json));
    return reply.cookie;
  };
  cookies.admin = await login("admin");
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const body of [
    { username: "lena", name: "Lena Display", password: PASSWORD },
    { username: "rita", name: "Rita Display", password: PASSWORD },
    { username: "eve", name: "Eve Display", password: PASSWORD },
    { username: "nora", name: "Nora Display", password: PASSWORD },
    { username: "vic", name: "Vic Display", password: PASSWORD },
    { username: "client", password: PASSWORD, kind: "external", expiresAt: week },
  ]) assert.equal((await hosted.call("POST", "/users", { cookie: cookies.admin, json: body })).status, 201, body.username);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  for (const username of ["lena", "rita", "eve", "nora", "vic", "client"]) cookies[username] = await login(username);
});

after(async () => {
  await local.close();
  await hosted.close();
  await rm(base, { recursive: true, force: true });
});

// ---------- A1, A2, A3, A19, A20: import, read back, audit ----------

test("A1, A19, A20: one result is 201 with the counts by impact and the element sum; GET equals the answer; the run is unchanged; one audit row with counts only; a native and an ingested run take it in local mode", async () => {
  for (const mode of await modes()) {
    for (const source of ["native", "ingest"] as const) {
      // A new suite each time, so the second run is not compared with the first.
      const run = makeRun(mode, { source, suiteId: createSuite(mode.inst.db, mode.project, { name: unique("A11y suite"), kind: "playwright" }).id });
      const results = () => mode.inst.call("GET", `/runs/${run}/results`, withCookie(mode));
      const before = [(await mode.inst.call("GET", `/runs/${run}`, withCookie(mode))).json, (await results()).json];
      const reply = await importTo(mode, run);
      assert.equal(reply.status, 201, `${mode.name} ${source} ${JSON.stringify(reply.json)}`);
      assert.deepEqual(reply.json.urls.map((item: Json) => item.url), [U1]);
      assert.deepEqual(countsOf(reply.json, U1), COUNTS, `${mode.name} ${source}: A1`);
      assert.deepEqual([rowsOf(reply.json, U1).length, rowsOf(reply.json, U1)[0].runId, newSeriousOf(reply.json, U1)], [1, run, null]);
      assert.deepEqual([reply.json.urls.length, Object.keys(reply.json)], [1, ["urls"]]);
      const read = await readPanel(mode, run);
      assert.deepEqual([read.status, read.json], [200, reply.json], mode.name + ": GET equals the import answer");
      assert.deepEqual([(await mode.inst.call("GET", `/runs/${run}`, withCookie(mode))).json, (await results()).json], before, mode.name + ": run, results and totals unchanged");
      const rows = auditRows(mode.inst.db, "a11y.import", run);
      assert.equal(rows.length, 1, mode.name);
      assert.deepEqual(JSON.parse(rows[0]!.detail!), { projectId: mode.project, runId: run, urls: 1 });
      const rest = rows[0]!.detail!.replaceAll(mode.project, "").replaceAll(run, "");
      for (const secret of ["app.example", "color-contrast", "image-alt", "serious"]) assert.ok(!rest.includes(secret), "no URL, rule or impact in detail: " + secret);
      if (mode.name === "local") assert.equal(rows[0]!.actor_kind, "local");
      else assert.deepEqual([rows[0]!.actor_kind, rows[0]!.actor_name], ["account", "lena"], "the account is the actor");
    }
  }
});

test("A3: impact null and impact missing count as not rated, never as serious or critical; nodes missing counts 0 elements", async () => {
  for (const mode of await modes()) {
    const run = makeRun(mode);
    const reply = await importTo(mode, run, encode(result(U1, v("a-rule", null, 2), v("b-rule", undefined, 3), v("c-rule", undefined, null))));
    assert.equal(reply.status, 201, mode.name + JSON.stringify(reply.json));
    assert.deepEqual(countsOf(reply.json, U1), { critical: 0, serious: 0, moderate: 0, minor: 0, notRated: 3, elements: 5 }, mode.name);
    // They never make a violation "new serious" either.
    const next = makeRun(mode);
    assert.equal((await importTo(mode, next, encode(result(U1, v("x-rule", null))))).status, 201);
    assert.equal(newSeriousOf((await readPanel(mode, next)).json, U1), 0, mode.name + ": a not rated rule is not new serious");
  }
});

test("A2: an array of 3 results is 3 entries, whatever their order; a one-element array and a violation-free result are accepted", async () => {
  for (const mode of await modes()) {
    const run = makeRun(mode);
    const reply = await importTo(mode, run, encode([result(U2, v("a", "critical")), result(U1, v("b", "moderate", 4)), result(U3)]));
    assert.equal(reply.status, 201, mode.name + JSON.stringify(reply.json));
    assert.deepEqual(reply.json.urls.map((item: Json) => item.url), [U3, U1, U2].sort(), "sorted by code unit");
    assert.deepEqual(countsOf(reply.json, U1), { critical: 0, serious: 0, moderate: 1, minor: 0, notRated: 0, elements: 4 });
    assert.deepEqual(countsOf(reply.json, U2), { critical: 1, serious: 0, moderate: 0, minor: 0, notRated: 0, elements: 1 });
    assert.deepEqual(countsOf(reply.json, U3), { critical: 0, serious: 0, moderate: 0, minor: 0, notRated: 0, elements: 0 });
    assert.equal(stored(mode.inst.db, run), 3);
    assert.equal(JSON.parse(auditRows(mode.inst.db, "a11y.import", run)[0]!.detail!).urls, 3);
    const single = makeRun(mode);
    assert.equal((await importTo(mode, single, encode([result(U1, v("a", "minor"))]))).status, 201, "an array of one");
  }
});

// ---------- A4, A5: the token path ----------

test("A4: hosted, a token imports a finished run of its project: 201 {id, urls} with no panel, the same values read back, the token is the actor; 409, 415 and 413 are those of the page route", async () => {
  const project = await newHostedProject();
  const mode: Mode = { name: "hosted", inst: hosted, cookie: cookies.lena, project };
  const bearer = await token(project, "CI main");
  const run = makeRun(mode);
  const reply = await viaToken(bearer, run);
  assert.deepEqual([reply.status, reply.json], [201, { id: run, urls: 1 }]);
  assert.deepEqual(countsOf((await readPanel(mode, run)).json, U1), COUNTS, "the values of A1");
  const audit = auditRows(hosted.db, "a11y.import", run);
  assert.deepEqual(audit.map((row) => [row.actor_kind, row.actor_name]), [["token", "CI main"]]);
  assert.deepEqual(JSON.parse(audit[0]!.detail!), { projectId: project, runId: run, urls: 1 });
  assert.equal((await viaToken(bearer, run, encode([result(U1), result(U2)]))).json.urls, 2, "urls is the file's count");
  const queued = makeRun(mode, { status: "queued" });
  for (const [body, extra] of [[ONE(), {}], [Buffer.from("{"), {}], [ONE(), { type: "application/json" }]] as const) {
    const early = await viaToken(bearer, queued, body, extra);
    assert.deepEqual([early.status, early.json], [409, { error: "run-not-finished" }], "409 before the body is looked at");
  }
  assert.equal(stored(hosted.db, queued), 0);
  const typed = await viaToken(bearer, run, ONE(), { type: "application/json" });
  assert.deepEqual([typed.status, typed.json], [415, { error: "binary-required" }]);
  const bad = await viaToken(bearer, run, Buffer.from("{"));
  assert.deepEqual([bad.status, bad.json], [400, { error: "report-invalid", field: "file" }]);
  const big = await viaToken(bearer, run, Buffer.alloc(LIMIT + 1, 0x20)).catch((failure: NodeJS.ErrnoException) => failure);
  if (big instanceof Error) assert.match(String(big.code), /ECONNRESET|EPIPE/);
  else assert.deepEqual([big.status, big.json], [413, { error: "body-too-large" }]);
});

test("A5: hosted, a token of project X with a run of project Y is 404 and Y is unchanged; a missing, malformed or wrong token is 401 token-invalid; a malformed run id is 404; a foreign Origin is refused; a session alone imports nothing", async () => {
  const a = await newHostedProject();
  const b = await newHostedProject();
  const modeB: Mode = { name: "hosted", inst: hosted, cookie: cookies.lena, project: b };
  const tokenA = (await hosted.call("POST", `/projects/${a}/ingest-tokens`, { cookie: cookies.lena, json: { name: "A" } })).json;
  const foreign = makeRun(modeB);
  assert.equal((await importTo(modeB, foreign, encode(result(U1, v("keep", "minor"))))).status, 201);
  const before = JSON.stringify(storedRows(hosted.db, foreign));
  const total = stored(hosted.db);
  const answers = [];
  for (const query of ["", "?runId=", "?runId=nope", "?runId=RUN-20260101T000000Z-ABCDEF12", `?runId=${foreign}`, `?runId=${foreign.toLowerCase()}`, `?runId=${foreign}&runId=x`, "?runId=RUN-1-2", "?runId=../x"]) {
    const reply = await hosted.call("POST", "/ingest/accessibility" + query, { bearer: tokenA.token, body: ONE() });
    assert.deepEqual([reply.status, reply.json?.error], [404, "not-found"], query);
    answers.push(JSON.stringify(reply.json));
  }
  assert.equal(new Set(answers).size, 1, "one identical 404 for an unknown, foreign, missing and malformed run id");
  assert.equal(JSON.stringify(storedRows(hosted.db, foreign)), before, "Y is unchanged");
  assert.equal(stored(hosted.db), total, "nothing stored");
  const mine = makeRun({ name: "hosted", inst: hosted, cookie: cookies.lena, project: a });
  for (const bearer of [undefined, "", "tbi_short", "tbi_" + "x".repeat(32), "Bearer"]) {
    const reply = await hosted.call("POST", `/ingest/accessibility?runId=${mine}`, { ...(bearer === undefined ? {} : { bearer }), body: ONE() });
    assert.deepEqual([reply.status, reply.json], [401, { error: "token-invalid" }], String(bearer));
  }
  const site = await hosted.call("POST", `/ingest/accessibility?runId=${mine}`, { bearer: tokenA.token, body: ONE(), origin: "https://evil.example" });
  assert.deepEqual([site.status, site.json], [403, { error: "same-origin-required" }]);
  for (const who of ["lena", "admin"] as const) {
    const reply = await hosted.call("POST", `/ingest/accessibility?runId=${mine}`, { cookie: cookies[who], body: ONE() });
    assert.deepEqual([reply.status, reply.json?.error], [401, "token-invalid"], who + ": the path is always a token upload");
  }
  assert.equal(stored(hosted.db, mine), 0);
  assert.equal((await hosted.call("DELETE", `/ingest-tokens/${tokenA.id}`, { cookie: cookies.lena })).status, 204);
  const deleted = await hosted.call("POST", `/ingest/accessibility?runId=${mine}`, { bearer: tokenA.token, body: ONE() });
  assert.deepEqual([deleted.status, deleted.json], [401, { error: "token-invalid" }]);
  // A GET of the token path is not an upload.
  assert.notEqual((await hosted.call("GET", "/ingest/accessibility", { bearer: tokenA.token })).status, 201);
});

test("A5: a run deleted while the body streams in is a 404 not-found on the token path, never a 500", async () => {
  const project = await newHostedProject();
  const mode: Mode = { name: "hosted", inst: hosted, cookie: cookies.lena, project };
  const bearer = await token(project);
  const run = makeRun(mode);
  const body = ONE();
  const reply = await new Promise<{ status: number; text: string }>((done, fail) => {
    const req = httpRequest(
      { host: "127.0.0.1", port: hosted.port, method: "POST", path: `/api/v1/ingest/accessibility?runId=${run}`, agent: false, headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/octet-stream", "Transfer-Encoding": "chunked" } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => done({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", fail);
    // The first half is flushed, the run goes, then the rest follows: the handler's write finds no run.
    req.write(body.subarray(0, 20), () => {
      hosted.db.prepare("DELETE FROM runs WHERE id = ?").run(run);
      req.end(body.subarray(20));
    });
  });
  assert.equal(reply.status, 404, reply.text);
  assert.deepEqual(JSON.parse(reply.text), { error: "not-found" });
});

// ---------- A6, A7: replace and concurrency ----------

test("A6: a re-import of a URL replaces its scan and the panel shows only the new values; the run's other URLs stay; an import without it keeps all", async () => {
  for (const mode of await modes()) {
    const run = makeRun(mode);
    await importResults(mode, run, result(U1, v("a", "serious"), v("b", "minor")), result(U2, v("c", "critical")));
    const again = await importTo(mode, run, encode(result(U1, v("z", "moderate", 5))));
    assert.equal(again.status, 201, mode.name);
    assert.deepEqual(countsOf(again.json, U1), { critical: 0, serious: 0, moderate: 1, minor: 0, notRated: 0, elements: 5 });
    assert.equal(rowsOf(again.json, U1).length, 1);
    assert.deepEqual(countsOf(again.json, U2), { critical: 1, serious: 0, moderate: 0, minor: 0, notRated: 0, elements: 1 }, "the other URL stays");
    assert.equal(stored(mode.inst.db, run), 2, "one row per URL");
    assert.deepEqual((await readPanel(mode, run)).json, again.json);
    assert.equal(auditRows(mode.inst.db, "a11y.import", run).length, 2, "each import is audited");
    // A third file with a new URL adds it and keeps the rest.
    assert.equal((await importTo(mode, run, encode(result(U3)))).status, 201);
    assert.equal(stored(mode.inst.db, run), 3);
  }
});

test("A7: two imports of one URL started together are both 201, and exactly one whole row of it remains, the counts of one file", async () => {
  for (const mode of await modes()) {
    for (let round = 0; round < 3; round++) {
      const run = makeRun(mode);
      const first = encode(result(U1, v("a", "serious"), v("b", "serious")));
      const second = encode(result(U1, v("c", "critical"), v("d", "moderate"), v("e", "minor")));
      const both = await Promise.all([importTo(mode, run, first), importTo(mode, run, second)]);
      assert.deepEqual(both.map((reply) => reply.status), [201, 201], `${mode.name} round ${round}: ${JSON.stringify(both.map((reply) => reply.json))}`);
      const rows = storedRows(mode.inst.db, run);
      assert.equal(rows.length, 1, "one row of the URL");
      const row = rows[0] as Record<string, number>;
      const mine = [row.critical, row.serious, row.moderate, row.minor, row.not_rated].join();
      assert.ok(["0,2,0,0,0", "1,0,1,1,0"].includes(mine), "one whole file, never a mix: " + mine);
      assert.equal(JSON.parse(String(row.violations)).length, mine === "0,2,0,0,0" ? 2 : 3);
      assert.equal(auditRows(mode.inst.db, "a11y.import", run).length, 2);
    }
  }
});

// ---------- A8, A9: state ----------

test("A8, A9: queued, running, cancelled and error runs are 409 run-not-finished and store nothing, before the body is looked at; an unknown run is 404; passed and failed take it", async () => {
  for (const mode of await modes()) {
    for (const status of ["queued", "running", "cancelled", "error"] as const) {
      const run = makeRun(mode, { status });
      for (const extra of [{}, { type: "application/json" }, { body: Buffer.from("not a result") }]) {
        const reply = await importTo(mode, run, (extra as Json).body ?? ONE(), extra);
        assert.deepEqual([reply.status, reply.json], [409, { error: "run-not-finished" }], `${mode.name} ${status} ${JSON.stringify(extra).slice(0, 40)}`);
      }
      assert.equal(stored(mode.inst.db, run), 0, mode.name + " " + status);
      assert.equal(auditRows(mode.inst.db, "a11y.import", run).length, 0);
      assert.deepEqual((await readPanel(mode, run)).json, { urls: [] }, "a read of a run with no scan, any status");
    }
    const unknown = await importTo(mode, "RUN-20260101T000000Z-ABCDEF12", ONE(), { type: "application/json" });
    assert.deepEqual([unknown.status, unknown.json?.error], [404, "not-found"], mode.name);
    assert.equal((await readPanel(mode, "RUN-20260101T000000Z-ABCDEF12")).status, 404);
    for (const status of ["passed", "failed"] as const) assert.equal((await importTo(mode, makeRun(mode, { status }))).status, 201, mode.name + " " + status);
  }
});

// ---------- A10, A12: the body ----------

test("A10: every refused body is 400 report-invalid with field file, nothing is stored, no audit row, and no secret is decrypted; the boundaries next to them are accepted", async () => {
  for (const mode of await modes()) {
    mode.inst.vault.set({ projectId: mode.project, name: "SOME_SECRET", value: "very-secret-value" });
    const resolved = auditRows(mode.inst.db, "secret.resolve").length;
    const run = makeRun(mode);
    const long = (n: number) => "x".repeat(n);
    const one = (...violations: unknown[]) => encode(result(U1, ...violations));
    const bodies: Array<[string, Buffer]> = [
      ["empty", Buffer.alloc(0)],
      ["not JSON", Buffer.from("{")],
      ["trailing text", Buffer.from('{"url":"https://a.example.test/","violations":[]} x')],
      ["empty array", Buffer.from("[]")],
      ["string", Buffer.from('"x"')],
      ["number", Buffer.from("5")],
      ["null", Buffer.from("null")],
      ["array of numbers", Buffer.from("[1]")],
      ["invalid UTF-8", Buffer.concat([Buffer.from('{"url":"https://a.example.test/","violations":[{"id":"a'), Buffer.from([0xff]), Buffer.from('"}]}')])],
      ["no violations", encode({ url: U1 })],
      ["violations null", encode({ url: U1, violations: null })],
      ["violations an object", encode({ url: U1, violations: {} })],
      ["violations a string", encode({ url: U1, violations: "x" })],
      ["a violation that is a number", encode({ url: U1, violations: [1] })],
      ["a violation that is null", encode({ url: U1, violations: [null] })],
      ["id missing", one({ impact: "minor", nodes: [] })],
      ["id a number", one({ id: 5, impact: "minor" })],
      ["id empty", one(v(""))],
      ["id 101 characters", one(v(long(101), "minor"))],
      ["id upper case", one(v("A", "minor"))],
      ["id with a space", one(v("a b", "minor"))],
      ["id with a slash", one(v("a/b", "minor"))],
      ["id with an accent", one(v("é", "minor"))],
      ["duplicate id", one(v("same", "minor"), v("same", "serious"))],
      ["impact unknown", one(v("a", "severe"))],
      ["impact upper case", one(v("a", "Serious"))],
      ["impact a number", one(v("a", 5 as unknown as string))],
      ["impact an array", one(v("a", [] as unknown as string))],
      ["nodes an object", one({ id: "a", impact: "minor", nodes: {} })],
      ["nodes a string", one({ id: "a", impact: "minor", nodes: "1" })],
      ["501 violations", one(...Array.from({ length: 501 }, (_, i) => v("r" + i, "minor", 0)))],
      ["a valid first result and an invalid second", encode([result(U1, v("a", "serious")), result(U2, v("a/b", "serious"))])],
      ["a valid first result and a non-object second", encode([result(U1, v("a", "serious")), 1])],
      ["a valid first result and a second without violations", encode([result(U1, v("a", "serious")), { url: U2 }])],
    ];
    for (const [why, body] of bodies) {
      const reply = await importTo(mode, run, body);
      assert.deepEqual([reply.status, reply.json], [400, { error: "report-invalid", field: "file" }], `${mode.name}: ${why}`);
    }
    assert.equal(stored(mode.inst.db, run), 0, mode.name);
    assert.equal(auditRows(mode.inst.db, "a11y.import", run).length, 0, mode.name);
    assert.equal(auditRows(mode.inst.db, "secret.resolve").length, resolved, mode.name + ": a refused body decrypts nothing");
    // The boundaries are accepted: 500 violations, an id of 100 characters, no violations, the whole class of characters.
    for (const [why, body, rows] of [
      ["500 violations", one(...Array.from({ length: 500 }, (_, i) => v("r" + i, "minor", 0))), 500],
      ["id of 100 characters", one(v(long(100), "minor")), 1],
      ["every allowed character", one(v("a.b_c:d-9", "minor")), 1],
      ["no violations", one(), 0],
    ] as const) {
      const reply = await importTo(mode, run, body);
      assert.equal(reply.status, 201, `${mode.name}: ${why}: ${JSON.stringify(reply.json)}`);
      assert.equal(JSON.parse(String(storedRows(mode.inst.db, run)[0]!.violations)).length, rows, why);
    }
  }
});

test("A12: __proto__ and constructor keys at every level, 100,000 empty nodes items and 10,000 levels of nesting are answered; Object.prototype is unchanged; the stored row holds no other text; the server keeps answering", async () => {
  const names = Object.getOwnPropertyNames(Object.prototype).sort();
  for (const mode of await modes()) {
    const run = makeRun(mode);
    const text =
      '{"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":2}},"url":"https://app.example.test/proto","extra":{"deep":[1]},' +
      '"violations":[{"__proto__":{"impact":"critical","id":"x"},"constructor":"y","id":"__proto__","impact":"serious","help":"secret help text","html":"<b>markup</b>","nodes":[{"html":"<i>markup</i>","target":["#sel"],"__proto__":{"a":1}}],"tags":["wcag2aa"]},' +
      '{"id":"constructor","impact":"minor","nodes":[]}],"passes":[{"id":"ok"}],"incomplete":[{"id":"maybe"}]}';
    const reply = await importTo(mode, run, Buffer.from(text));
    assert.equal(reply.status, 201, mode.name + JSON.stringify(reply.json));
    assert.deepEqual(countsOf(reply.json, "https://app.example.test/proto"), { critical: 0, serious: 1, moderate: 0, minor: 1, notRated: 0, elements: 1 }, "own keys only: the inherited impact is never read");
    const row = storedRows(mode.inst.db, run)[0]!;
    const rowText = JSON.stringify(row);
    for (const leak of ["polluted", "deep", "secret help text", "markup", "#sel", "wcag2aa", "maybe", '"ok"']) assert.ok(!rowText.includes(leak), `${mode.name}: nothing else is stored (${leak})`);
    for (const value of Object.values(row)) assert.ok(typeof value === "string" || typeof value === "number", "every column is plain text or a number");
    // Own reads only: a result or violations that are inherited are not read.
    const bare = await importTo(mode, makeRun(mode), Buffer.from('{"__proto__":{"url":"https://app.example.test/p"},"violations":[]}'));
    assert.deepEqual([bare.status, bare.json], [400, { error: "url-missing", field: "url" }], mode.name + ": url read from __proto__");
    const noList = await importTo(mode, makeRun(mode), Buffer.from('{"url":"https://app.example.test/p","__proto__":{"violations":[]}}'));
    assert.deepEqual([noList.status, noList.json], [400, { error: "report-invalid", field: "file" }], mode.name + ": violations read from __proto__");
    const arrayRoot = await importTo(mode, makeRun(mode), Buffer.from('[{"__proto__":{"x":1},"url":"https://app.example.test/p","violations":[{"id":"a","impact":"minor","constructor":{}}]}]'));
    assert.equal(arrayRoot.status, 201, mode.name + JSON.stringify(arrayRoot.json));

    const wide = makeRun(mode);
    const nodes = await importTo(mode, wide, Buffer.from(`{"url":"https://app.example.test/wide","violations":[{"id":"wide","impact":"serious","nodes":[${Array.from({ length: 100_000 }, () => "{}").join(",")}]}]}`));
    assert.equal(nodes.status, 201, mode.name + JSON.stringify(nodes.json));
    assert.deepEqual(countsOf(nodes.json, "https://app.example.test/wide"), { critical: 0, serious: 1, moderate: 0, minor: 0, notRated: 0, elements: 100_000 });

    const deep = makeRun(mode);
    const levels = 10_000;
    const nested = await importTo(mode, deep, Buffer.from(`{"url":"https://app.example.test/deep","junk":${"[".repeat(levels)}${"]".repeat(levels)},"violations":[]}`));
    assert.deepEqual([nested.status, nested.json], [400, { error: "report-invalid", field: "file" }], mode.name + ": 10,000 levels");
    assert.equal(stored(mode.inst.db, deep), 0);
    const nestedKeys = await importTo(mode, deep, Buffer.from('{"url":"https://app.example.test/deep","violations":[],' + '"a":{'.repeat(levels) + "}".repeat(levels) + "}"));
    assert.deepEqual([nestedKeys.status, nestedKeys.json?.error], [400, "report-invalid"], mode.name + ": 10,000 levels of objects");
    assert.equal((await readPanel(mode, run)).status, 200, "the server still answers");
    assert.equal((await importTo(mode, deep)).status, 201, "and still imports");
  }
  assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).sort(), names);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

// ---------- A11: size, content type ----------

test("A11: 10 MiB + 1 byte is 413 body-too-large, with a Content-Length and chunked, and nothing is stored; exactly 10 MiB is taken; another content type is 415 binary-required", async () => {
  const mode = (await modes())[0]!;
  const run = makeRun(mode);
  const padded = (size: number) => {
    const bytes = Buffer.alloc(size, 0x20);
    ONE().copy(bytes);
    return bytes;
  };
  for (const chunked of [false, true]) {
    const reply = await importTo(mode, run, padded(LIMIT + 1), { chunked }).catch((failure: NodeJS.ErrnoException) => failure);
    // The server may answer before it has read the whole body; a reset after the answer is the same refusal.
    if (reply instanceof Error) assert.match(String(reply.code), /ECONNRESET|EPIPE/, `chunked=${chunked}`);
    else assert.deepEqual([reply.status, reply.json], [413, { error: "body-too-large" }], `chunked=${chunked}`);
  }
  assert.equal(stored(mode.inst.db, run), 0);
  assert.equal(auditRows(mode.inst.db, "a11y.import", run).length, 0);
  for (const type of ["application/json", "text/plain"]) {
    const reply = await importTo(mode, run, ONE(), { type });
    assert.deepEqual([reply.status, reply.json], [415, { error: "binary-required" }], type);
  }
  assert.equal(stored(mode.inst.db, run), 0);
  const exact = await importTo(mode, run, padded(LIMIT), { chunked: true });
  assert.equal(exact.status, 201, JSON.stringify(exact.json));
});

// ---------- A13 to A17: URLs ----------

test("A13: a result's url is stored; a single result without one takes ?url=; the parameter is ignored when the result has a url; neither is 400 url-missing; an array of one never takes the parameter", async () => {
  for (const mode of await modes()) {
    const param = encodeURIComponent("https://param.example.test/page");
    const urls = async (run: string) => (await readPanel(mode, run)).json.urls.map((item: Json) => item.url);
    const own = makeRun(mode);
    assert.equal((await importTo(mode, own)).status, 201);
    assert.deepEqual(await urls(own), [U1]);
    const single = makeRun(mode);
    assert.equal((await importTo(mode, single, encode({ violations: [v("a", "minor")] }), {}, "?url=" + param)).status, 201, mode.name);
    assert.deepEqual(await urls(single), ["https://param.example.test/page"]);
    for (const empty of [{ url: null }, { url: "" }]) {
      const run = makeRun(mode);
      assert.equal((await importTo(mode, run, encode({ ...empty, violations: [] }), {}, "?url=" + param)).status, 201, `${mode.name} ${JSON.stringify(empty)}: an empty url takes the parameter`);
      assert.deepEqual(await urls(run), ["https://param.example.test/page"]);
    }
    const ignored = makeRun(mode);
    assert.equal((await importTo(mode, ignored, ONE(), {}, "?url=" + param)).status, 201);
    assert.deepEqual(await urls(ignored), [U1], "the parameter is ignored when the result names a URL");
    const none = makeRun(mode);
    for (const [body, query] of [[encode({ violations: [] }), ""], [encode({ violations: [] }), "?url="], [encode({ url: null, violations: [] }), ""], [encode({ url: "", violations: [] }), ""], [encode([{ violations: [] }]), "?url=" + param], [encode([result(U1), { violations: [] }]), "?url=" + param]] as const) {
      const reply = await importTo(mode, none, body, {}, query);
      assert.deepEqual([reply.status, reply.json], [400, { error: "url-missing", field: "url" }], `${mode.name}: ${body.toString().slice(0, 50)} ${query.slice(0, 12)}`);
    }
    assert.equal(stored(mode.inst.db, none), 0);
    // A URL that is present and not a string is a different refusal.
    for (const bad of [5, true, {}, []]) {
      const reply = await importTo(mode, none, encode({ url: bad, violations: [] }), {}, "?url=" + param);
      assert.deepEqual([reply.status, reply.json], [400, { error: "url-invalid", field: "url" }], mode.name + " " + JSON.stringify(bad));
    }
    // The parameter goes through the same checks as a url field.
    const badParam = await importTo(mode, none, encode({ violations: [] }), {}, "?url=" + encodeURIComponent("ftp://x.example.test/"));
    assert.deepEqual([badParam.status, badParam.json], [400, { error: "url-invalid", field: "url" }]);
  }
});

test("A14: ?token=abc, userinfo and a fragment are cleaned, and a project secret and an environment secret in a path or query are [redacted]; a 3-character secret and another environment's secret stay; no secret value is stored anywhere", async () => {
  for (const mode of await modes()) {
    const inst = mode.inst;
    const staging = createEnvironment(inst.db, mode.project, { name: "Staging", baseUrl: "https://staging.example.test" });
    const other = createEnvironment(inst.db, mode.project, { name: "Other", baseUrl: "https://other.example.test" });
    inst.vault.set({ projectId: mode.project, name: "PROJECT_ONE", value: "proj-secret-1" });
    inst.vault.set({ projectId: mode.project, name: "SHORT", value: "xyz" });
    inst.vault.set({ projectId: mode.project, environmentId: staging.id, name: "STAGING_ONLY", value: "staging-secret-77" });
    inst.vault.set({ projectId: mode.project, environmentId: other.id, name: "OTHER_ONLY", value: "other-secret-88" });
    const run = makeRun(mode, { environmentId: staging.id });
    const resolved = auditRows(inst.db, "secret.resolve").length;
    const pairs: Array<[string, string]> = [
      ["https://user:pw@host.example.test/a?token=abc&q=1#frag", "https://host.example.test/a?token=[redacted]&q=1"],
      ["https://host.example.test/p/proj-secret-1/x", "https://host.example.test/p/[redacted]/x"],
      ["https://host.example.test/p?q=staging-secret-77", "https://host.example.test/p?q=[redacted]"],
      ["https://host.example.test/p/other-secret-88/x", "https://host.example.test/p/other-secret-88/x"],
      ["https://host.example.test/p/xyz/x", "https://host.example.test/p/xyz/x"],
    ];
    const reply = await importTo(mode, run, encode(pairs.map(([url]) => result(url, v("proj-secret-1", "serious"), v("staging-secret-77", "minor")))));
    assert.equal(reply.status, 201, mode.name + JSON.stringify(reply.json));
    assert.deepEqual(reply.json.urls.map((item: Json) => item.url).sort(), pairs.map(([, stored]) => stored).sort(), mode.name);
    const stash = JSON.stringify(storedRows(inst.db, run).map((row) => [row.url, row.violations])) + JSON.stringify(auditRows(inst.db, "a11y.import", run).map((row) => row.detail)) + JSON.stringify(reply.json);
    for (const secret of ["proj-secret-1", "staging-secret-77", "token=abc", "pw@", "#frag"]) assert.ok(!stash.includes(secret), `${mode.name}: not stored: ${secret}`);
    assert.ok(storedRows(inst.db, run).every((row) => String(row.violations).includes("[redacted]")), "a rule id equal to a secret is redacted too");
    assert.ok(auditRows(inst.db, "secret.resolve").length > resolved, "an accepted file resolves the secrets");
    // The token path hides them the same way.
    if (mode.name !== "local") {
      const bearer = await token(mode.project);
      const run2 = makeRun(mode, { environmentId: staging.id });
      assert.equal((await viaToken(bearer, run2, encode(result("https://host.example.test/q/staging-secret-77?a=1")))).status, 201);
      assert.deepEqual((await readPanel(mode, run2)).json.urls.map((item: Json) => item.url), ["https://host.example.test/q/[redacted]?a=1"]);
    }
  }
});

test("A15: an address that is not http or https is 400 url-invalid and nothing is stored; 2,000 characters are accepted and 2,001 are not", async () => {
  for (const mode of await modes()) {
    const run = makeRun(mode);
    const head = "https://app.example.test/";
    for (const url of ["ftp://app.example.test/", "javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "app.example.test/page", "not a url", "//app.example.test/", head + "x".repeat(2001 - head.length)]) {
      const reply = await importTo(mode, run, encode(result(url, v("a", "serious"))));
      assert.deepEqual([reply.status, reply.json], [400, { error: "url-invalid", field: "url" }], `${mode.name}: ${url.slice(0, 40)}`);
    }
    // A valid first result and an invalid URL second: nothing of the file is stored.
    const mixed = await importTo(mode, run, encode([result(U1, v("a", "serious")), result("ftp://x.example.test/")]));
    assert.deepEqual([mixed.status, mixed.json], [400, { error: "url-invalid", field: "url" }]);
    assert.equal(stored(mode.inst.db, run), 0, mode.name);
    assert.equal(auditRows(mode.inst.db, "a11y.import", run).length, 0);
    const edge = head + "x".repeat(2000 - head.length);
    assert.equal(edge.length, 2000);
    const reply = await importTo(mode, run, encode(result(edge, v("a", "serious"))));
    assert.equal(reply.status, 201, mode.name + JSON.stringify(reply.json).slice(0, 200));
    assert.equal(storedRows(mode.inst.db, run)[0]!.url, edge);
    assert.equal((await importTo(mode, run, encode(result("http://app.example.test/plain")))).status, 201, "http is accepted");
  }
});

test("A16: two results whose URLs are the same after cleaning are 400 duplicate-url and nothing is stored, including URLs that differ only by a secret value", async () => {
  for (const mode of await modes()) {
    mode.inst.vault.set({ projectId: mode.project, name: "TWO_SECRETS", value: "secret-aaaa" });
    mode.inst.vault.set({ projectId: mode.project, name: "TWO_MORE", value: "secret-bbbb" });
    const run = makeRun(mode);
    for (const [why, urls] of [
      ["two secret values", ["https://host.example.test/secret-aaaa/x", "https://host.example.test/secret-bbbb/x"]],
      ["the same URL twice", [U1, U1]],
      ["a fragment", [U1, U1 + "#top"]],
      ["userinfo", [U1, "https://user:pw@app.example.test/"]],
      ["a secret query value", ["https://host.example.test/?token=aaa", "https://host.example.test/?token=bbb"]],
    ] as const) {
      const reply = await importTo(mode, run, encode(urls.map((url) => result(url, v("a", "serious")))));
      assert.deepEqual([reply.status, reply.json], [400, { error: "duplicate-url", field: "url" }], `${mode.name}: ${why}`);
    }
    assert.equal(stored(mode.inst.db, run), 0, mode.name);
    assert.equal(auditRows(mode.inst.db, "a11y.import", run).length, 0);
  }
});

test("A17: 50 stored URLs and a file with a 51st are 400 too-many-urls and store nothing; a file that replaces stored URLs passes; a file of 51 results is too-many-urls; 50 in one file are taken", async () => {
  for (const mode of await modes()) {
    const urls = Array.from({ length: 51 }, (_, i) => `https://app.example.test/page-${String(i).padStart(2, "0")}`);
    const run = makeRun(mode);
    const fifty = await importTo(mode, run, encode(urls.slice(0, 50).map((url) => result(url, v("a", "minor")))));
    assert.equal(fifty.status, 201, mode.name + JSON.stringify(fifty.json).slice(0, 200));
    assert.equal(fifty.json.urls.length, 50);
    const before = JSON.stringify(storedRows(mode.inst.db, run));
    const audits = auditRows(mode.inst.db, "a11y.import", run).length;
    for (const body of [encode(result(urls[50]!, v("a", "serious"))), encode([result(urls[0]!, v("b", "serious")), result(urls[50]!)])]) {
      const reply = await importTo(mode, run, body);
      assert.deepEqual([reply.status, reply.json], [400, { error: "too-many-urls", field: "file" }], mode.name);
    }
    assert.equal(JSON.stringify(storedRows(mode.inst.db, run)), before, mode.name + ": nothing stored, nothing replaced");
    assert.equal(auditRows(mode.inst.db, "a11y.import", run).length, audits);
    const replace = await importTo(mode, run, encode([result(urls[0]!, v("c", "critical")), result(urls[49]!)]));
    assert.equal(replace.status, 201, mode.name + ": 50 stored with two of them replaced");
    assert.equal(stored(mode.inst.db, run), 50);
    const big = await importTo(mode, makeRun(mode), encode(urls.map((url) => result(url))));
    assert.deepEqual([big.status, big.json], [400, { error: "too-many-urls", field: "file" }], mode.name + ": 51 results");
  }
});

// ---------- A18, A29: hosted permissions ----------

test("A18: hosted, importing needs runs.start: no session 401, executor-only 403, Viewer 403, external 403, non-member 404, a custom runs.start role and the Lead 201; a refusal comes first and stores nothing", async () => {
  const project = await newHostedProject();
  const mode: Mode = { name: "hosted", inst: hosted, cookie: cookies.lena, project };
  const post = (cookie: string | undefined, run: string, body = ONE(), type?: string) => hosted.call("POST", `/runs/${run}/accessibility`, { ...(cookie ? { cookie } : {}), body, ...(type ? { type } : {}) });
  const finishedRun = makeRun(mode);
  const runningRun = makeRun(mode, { status: "running" });
  const before = stored(hosted.db);
  const anonymous = await post(undefined, finishedRun);
  assert.deepEqual([anonymous.status, anonymous.json?.error], [401, "login-required"]);
  for (const [who, status, error] of [["eve", 403, "forbidden"], ["vic", 403, "forbidden"], ["client", 403, "forbidden"], ["nora", 404, "not-found"]] as const) {
    // A good body, a bad body, a wrong content type and a run that is not finished: the same refusal each time.
    for (const [run, body, type] of [[finishedRun, ONE(), undefined], [finishedRun, Buffer.from("{"), undefined], [finishedRun, ONE(), "application/json"], [runningRun, ONE(), undefined]] as const) {
      const refused = await post(cookies[who], run, body, type);
      assert.deepEqual([refused.status, refused.json?.error], [status, error], `${who} ${run === runningRun ? "running" : "finished"}`);
    }
  }
  assert.equal(stored(hosted.db), before);
  assert.equal(auditRows(hosted.db, "a11y.import", finishedRun).length, 0);
  const granted = await post(cookies.rita, finishedRun);
  assert.equal(granted.status, 201, JSON.stringify(granted.json));
  assert.equal(auditRows(hosted.db, "a11y.import", finishedRun)[0]!.actor_name, "rita");
  assert.equal((await post(cookies.lena, makeRun(mode))).status, 201);
});

test("A29: an external account reads the same body as the Lead, with no person field and only the contract's keys; a non-member is 404; no session is 401", async () => {
  const project = await newHostedProject();
  const mode: Mode = { name: "hosted", inst: hosted, cookie: cookies.lena, project };
  const older = makeRun(mode);
  await importResults(mode, older, result(U1, v("a", "serious")));
  const run = makeRun(mode);
  await importResults(mode, run, result(U1, v("a", "serious"), v("b", "critical"), v("c", "minor", 2)));
  const lead = await readPanel(mode, run);
  const external = await readPanel(mode, run, cookies.client);
  assert.deepEqual([external.status, external.json], [200, lead.json]);
  assert.equal(newSeriousOf(lead.json, U1), 1, "the trend is there");
  for (const key of keysOf(external.json)) assert.ok(allowedKeys.has(key), "unexpected key " + key);
  const text = JSON.stringify(external.json);
  for (const person of ["lena", "Lena", "admin", "rita", "client"]) assert.ok(!text.includes(person), "no person: " + person);
  for (const rule of ['"a"', '"b"', '"c"', "id"]) assert.ok(!text.includes(rule), "no rule id: " + rule);
  for (const who of ["vic", "rita"]) assert.equal((await readPanel(mode, run, cookies[who])).status, 200, who + " reads");
  assert.equal((await readPanel(mode, run, cookies.nora)).status, 404);
  assert.equal((await hosted.call("GET", `/runs/${run}/accessibility`)).status, 401);
});

// ---------- A21 to A24, A28: the panel ----------

test("A21, A22, A24: rows of the run's group are newest first with date, environment, counts and new serious; a row of a run newer than the viewed one never appears; new serious is the rules of serious or critical absent from the previous scan", async () => {
  for (const mode of await modes()) {
    const env = createEnvironment(mode.inst.db, mode.project, { name: unique("Staging"), baseUrl: "https://staging.example.test" });
    const suite = createSuite(mode.inst.db, mode.project, { name: unique("A11y suite"), kind: "playwright" });
    const group = { suiteId: suite.id, environmentId: env.id };
    const [r1, r2, r3, r4] = [makeRun(mode, group), makeRun(mode, group), makeRun(mode, group), makeRun(mode, group)];
    // A22: previous {a serious}; current {a serious, b serious, c minor, d critical} is 2 new (b, d).
    await importResults(mode, r1, result(U1, v("a", "serious")), result(U2, v("m", "moderate")));
    await importResults(mode, r2, result(U1, v("a", "serious"), v("b", "serious"), v("c", "minor"), v("d", "critical", 3)), result(U2, v("m", "serious", 2)));
    await importResults(mode, r3, result(U1, v("a", "critical", 4), v("b", "serious", 9), v("d", "serious")));
    await importResults(mode, r4, result(U1, v("zzz", "critical")));
    const panel = (await readPanel(mode, r3)).json;
    assert.deepEqual(rowsOf(panel, U1).map((row) => row.runId), [r3, r2, r1], mode.name + ": newest first, r4 is newer and never appears");
    assert.deepEqual(rowsOf(panel, U1).map((row) => row.newSerious), [0, 2, null], "A22: 2 new in r2 (b, d); moved rules and more elements are not new; A24: the first scan is null, not 0");
    assert.deepEqual(rowsOf(panel, U1).map((row) => row.environmentName), [env.name, env.name, env.name]);
    assert.deepEqual(countsOf(panel, U1, 1), { critical: 1, serious: 2, moderate: 0, minor: 1, notRated: 0, elements: 6 });
    const run3 = (await mode.inst.call("GET", `/runs/${r3}`, withCookie(mode))).json;
    assert.equal(rowsOf(panel, U1)[0].createdAt, run3.createdAt, "the run's own date");
    for (const row of rowsOf(panel, U1)) assert.ok(Number.isFinite(Date.parse(row.createdAt)), "an ISO date");
    assert.deepEqual(panel.urls.map((item: Json) => item.url), [U1], "r3 has no scan of U2, so U2 is not in its panel");
    // A moderate rule that becomes serious is not new: it was in the previous scan at any impact.
    const second = (await readPanel(mode, r2)).json;
    assert.deepEqual(rowsOf(second, U2).map((row) => [row.runId, row.newSerious]), [[r2, 0], [r1, null]], mode.name);
  }
});

test("A21: the panel lists only this run's URLs, each URL's rows come from the group, and an earlier run's other URL never shows", async () => {
  for (const mode of await modes()) {
    const { previous, run } = pair(mode);
    await importResults(mode, previous, result(U1, v("a", "serious")), result(U2, v("z", "serious")));
    await importResults(mode, run, result(U1, v("a", "serious")));
    const panel = (await readPanel(mode, run)).json;
    assert.deepEqual(panel.urls.map((item: Json) => item.url), [U1], mode.name);
    assert.deepEqual(rowsOf(panel, U1).map((row) => row.runId), [run, previous]);
    assert.deepEqual((await readPanel(mode, makeRun(mode))).json, { urls: [] });
  }
});

test("A22: a rule that moves from moderate to serious is not new; a second element on a known rule is not new; a serious rule absent before is new even when the previous scan had other rules", async () => {
  for (const mode of await modes()) {
    const { previous, run } = pair(mode);
    await importResults(mode, previous, result(U1, v("moved", "moderate"), v("many", "serious", 1), v("gone", "critical")), result(U2, v("only-minor", "minor")));
    await importResults(mode, run, result(U1, v("moved", "serious"), v("many", "serious", 7), v("fresh", "critical")), result(U2, v("only-minor", "critical"), v("fresh-two", "serious")));
    const panel = (await readPanel(mode, run)).json;
    assert.equal(newSeriousOf(panel, U1), 1, mode.name + ": only fresh");
    assert.equal(newSeriousOf(panel, U2), 1, mode.name + ": only-minor was in the previous scan at minor; fresh-two is new");
  }
});

test("A23: two environments of one suite compare only within their own; a run with no suite or no environment compares only with such runs", async () => {
  for (const mode of await modes()) {
    const db = mode.inst.db;
    const [one, two] = [createEnvironment(db, mode.project, { name: unique("Env one"), baseUrl: "https://one.example.test" }), createEnvironment(db, mode.project, { name: unique("Env two"), baseUrl: "https://two.example.test" })];
    const suite = createSuite(db, mode.project, { name: unique("A11y suite"), kind: "playwright" }).id;
    const a1 = makeRun(mode, { suiteId: suite, environmentId: one.id });
    const b1 = makeRun(mode, { suiteId: suite, environmentId: two.id });
    const a2 = makeRun(mode, { suiteId: suite, environmentId: one.id });
    const b2 = makeRun(mode, { suiteId: suite, environmentId: two.id });
    await importResults(mode, a1, result(U1, v("a", "serious")));
    await importResults(mode, b1, result(U1, v("a", "serious"), v("b", "serious"), v("c", "serious")));
    await importResults(mode, a2, result(U1, v("a", "serious"), v("b", "serious")));
    await importResults(mode, b2, result(U1, v("a", "serious"), v("b", "serious"), v("c", "serious"), v("d", "serious")));
    const forA = (await readPanel(mode, a2)).json;
    assert.deepEqual(rowsOf(forA, U1).map((row) => [row.runId, row.environmentName, row.newSerious]), [[a2, one.name, 1], [a1, one.name, null]], mode.name + ": env one never sees env two's runs");
    const forB = (await readPanel(mode, b2)).json;
    assert.deepEqual(rowsOf(forB, U1).map((row) => [row.runId, row.environmentName, row.newSerious]), [[b2, two.name, 1], [b1, two.name, null]]);
    // A run with no suite compares with runs of no suite, whatever their environment.
    const n1 = makeRun(mode);
    const s1 = makeRun(mode, { suiteId: suite });
    const n2 = makeRun(mode);
    const s2 = makeRun(mode, { suiteId: suite });
    await importResults(mode, n1, result(U1, v("a", "serious")));
    await importResults(mode, s1, result(U1, v("a", "serious"), v("b", "serious"), v("c", "serious")));
    await importResults(mode, n2, result(U1, v("a", "serious"), v("b", "serious")));
    await importResults(mode, s2, result(U1, v("a", "serious"), v("b", "serious"), v("c", "serious"), v("e", "serious")));
    assert.deepEqual(rowsOf((await readPanel(mode, n2)).json, U1).map((row) => [row.runId, row.environmentName, row.newSerious]), [[n2, null, 1], [n1, null, null]], mode.name + ": no suite, no environment");
    assert.deepEqual(rowsOf((await readPanel(mode, s2)).json, U1).map((row) => [row.runId, row.newSerious]), [[s2, 1], [s1, null]], mode.name + ": a suite without an environment is its own group");
  }
});

test("A28: 25 scans of a URL show exactly the newest 20 rows, newest first; a new serious count is still read from the 21st when it is the previous scan", async () => {
  const mode = (await modes())[0]!;
  const suite = createSuite(mode.inst.db, mode.project, { name: unique("A11y suite"), kind: "playwright" }).id;
  const runs = Array.from({ length: 25 }, () => makeRun(mode, { suiteId: suite }));
  for (const [index, run] of runs.entries()) await importResults(mode, run, result(U1, v("a", "serious"), v("r" + index, "serious")));
  const panel = (await readPanel(mode, runs[24]!)).json;
  assert.deepEqual(rowsOf(panel, U1).map((row) => row.runId), runs.slice(5).reverse(), "the newest 20");
  assert.equal(newSeriousOf(panel, U1, 19), 1, "the 20th row compares with the run before it, past the shown rows");
  assert.deepEqual(rowsOf((await readPanel(mode, runs[4]!)).json, U1).map((row) => row.runId), runs.slice(0, 5).reverse(), "an older run shows what is before it");
});

// ---------- A30: deletion ----------

test("A30: deleting a run (SQL) and deleting the project over HTTP remove the scans; deleting the suite keeps the run's scans and the run then compares with runs of no suite", async () => {
  for (const mode of await modes()) {
    const db = mode.inst.db;
    // A run's deletion.
    const gone = makeRun(mode);
    await importResults(mode, gone, result(U1, v("a", "serious")));
    db.prepare("DELETE FROM runs WHERE id = ?").run(gone);
    assert.equal(stored(db, gone), 0, mode.name + ": the run's scans go with it");
    // A suite's deletion keeps the run and its scans.
    const noSuite = makeRun(mode);
    await importResults(mode, noSuite, result(U1, v("a", "serious")));
    const suite = createSuite(db, mode.project, { name: unique("A11y suite"), kind: "playwright" });
    const inSuite = makeRun(mode, { suiteId: suite.id });
    await importResults(mode, inSuite, result(U1, v("a", "serious"), v("b", "serious")));
    assert.equal(newSeriousOf((await readPanel(mode, inSuite)).json, U1), null, mode.name + ": first scan in its suite");
    const removed = await mode.inst.call("DELETE", `/suites/${suite.id}`, withCookie(mode));
    assert.ok(removed.status === 204 || removed.status === 200, mode.name + removed.status);
    assert.equal((await mode.inst.call("GET", `/runs/${inSuite}`, withCookie(mode))).status, 200, "the run stays");
    assert.equal(stored(db, inSuite), 1, "its scans stay");
    const after = (await readPanel(mode, inSuite)).json;
    assert.deepEqual(rowsOf(after, U1).map((row) => [row.runId, row.newSerious]), [[inSuite, 1], [noSuite, null]], mode.name + ": now compared with the no-suite runs");
    // The project's deletion.
    const total = stored(db, noSuite) + stored(db, inSuite);
    assert.equal(total, 2);
    const project = await mode.inst.call("DELETE", `/projects/${mode.project}`, withCookie(mode, mode.cookie ? { cookie: cookies.admin } : {}));
    assert.equal(project.status, 204, mode.name + JSON.stringify(project.json));
    assert.equal(stored(db, noSuite) + stored(db, inSuite), 0, mode.name + ": the project's scans go with it");
  }
});

// ---------- A31 to A33: the rules ----------

test("A31: a version without the key gives the same checks, passed and fingerprint before and after a scan is imported, for the four keys, a budget, the load switch and the findings switch; a four-key save stays the exact old JSON", async () => {
  const { createHash } = await import("node:crypto");
  for (const mode of await modes()) {
    const variants: Array<[string, Record<string, unknown>]> = [
      ["four keys", FOUR],
      ["a budget", { ...FOUR, maxLcpMs: 2500 }],
      ["the load switch", { ...FOUR, maxLcpMs: 2500, loadThresholds: true }],
      ["the findings switch", { ...FOUR, maxLcpMs: 2500, loadThresholds: true, noOpenHighFindings: true }],
    ];
    const strip = (gate: Json) => ({ ...gate, evaluatedAt: undefined });
    for (const [index, [why, rules]] of variants.entries()) {
      assert.equal((await putRules(mode, index, rules)).status, 200, `${mode.name} ${why}`);
      if (index === 0) assert.equal(storedRules(mode.inst.db, mode.project, 1), '{"maxFailed":0,"minPassRate":null,"maxFlaky":null,"requireEnvironment":false}', mode.name);
      const { previous, run } = pair(mode, { failing: index % 2 === 0 });
      const before = (await getGate(mode, run)).json;
      assert.ok(!before.checks.some((item: Json) => item.rule === RULE));
      if (index === 0) {
        const checks = '[{"rule":"maxFailed","limit":0,"actual":' + (before.checks[0].actual as number) + ',"met":' + before.checks[0].met + '},{"rule":"minPassRate","limit":null,"actual":' + before.checks[1].actual + ',"met":true},{"rule":"maxFlaky","limit":null,"actual":0,"met":true},{"rule":"requireEnvironment","limit":false,"actual":null,"met":true}]';
        assert.equal(before.fingerprint, createHash("sha256").update(`{"ruleVersion":1,"checks":${checks},"quarantined":[]}`).digest("hex"), mode.name + ": the formula of before");
      }
      await importResults(mode, previous, result(U1, v("a", "serious")));
      await importResults(mode, run, result(U1, v("a", "serious"), v("b", "critical")));
      const after = (await getGate(mode, run)).json;
      assert.deepEqual(strip(after), strip(before), `${mode.name} ${why}: checks, passed and fingerprint are the same with scans present`);
    }
  }
});

test("A32: 0, 3 and 100000 are saved as the next version with the key last and one gate.rules audit row; earlier versions are unchanged; null and absent store nothing", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, FOUR)).status, 200);
    const v1 = storedRules(mode.inst.db, mode.project, 1);
    assert.equal(v1, JSON.stringify(FOUR), mode.name);
    let version = 1;
    for (const limit of [0, 3, 100_000]) {
      const audits = auditRows(mode.inst.db, "gate.rules", mode.project).length;
      const saved = await putRules(mode, version, { ...FOUR, maxLcpMs: 2500, loadThresholds: true, noOpenHighFindings: true, [RULE]: limit });
      assert.equal(saved.status, 200, `${mode.name} ${limit} ${JSON.stringify(saved.json)}`);
      version++;
      assert.equal(saved.json.version, version);
      assert.equal(saved.json.rules[RULE], limit);
      assert.equal(Object.keys(saved.json.rules).at(-1), RULE, "stored last, after the switches");
      assert.equal(storedRules(mode.inst.db, mode.project, version), `{"maxFailed":0,"minPassRate":null,"maxFlaky":null,"requireEnvironment":false,"maxLcpMs":2500,"loadThresholds":true,"noOpenHighFindings":true,"${RULE}":${limit}}`);
      assert.equal(auditRows(mode.inst.db, "gate.rules", mode.project).length, audits + 1, "one audit row");
      assert.equal(storedRules(mode.inst.db, mode.project, 1), v1, "the first version is unchanged");
    }
    assert.equal((await putRules(mode, version, { ...FOUR, [RULE]: 0 })).status, 200);
    assert.equal(storedRules(mode.inst.db, mode.project, version + 1), `{"maxFailed":0,"minPassRate":null,"maxFlaky":null,"requireEnvironment":false,"${RULE}":0}`, mode.name + ": 0 is stored, it means on");
    version++;
    for (const off of [null, undefined]) {
      const saved = await putRules(mode, version, { ...FOUR, ...(off === undefined ? {} : { [RULE]: off }) });
      assert.equal(saved.status, 200, mode.name);
      version++;
      assert.equal(storedRules(mode.inst.db, mode.project, version), JSON.stringify(FOUR), `${mode.name}: ${off} is stored without the key`);
      assert.ok(!(RULE in saved.json.rules));
    }
    const history = (await mode.inst.call("GET", `/projects/${mode.project}/gate-rules/history`, withCookie(mode))).json as Json[];
    assert.deepEqual(history.map((item) => RULE in item.rules), [false, false, true, true, true, true, false], mode.name + ": newest first; the key is read only where it was saved");
    assert.deepEqual(history.filter((item) => RULE in item.rules).map((item) => item.rules[RULE]), [0, 100_000, 3, 0]);
  }
});

test("A33: -1, 1.5, \"3\", 100001, true and {} are 400 invalid rules.maxNewSerious and store nothing; a stale baseVersion is 409 version-changed; hosted, no settings.manage is 403 and a non-member 404", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, FOUR)).status, 200);
    const count = versions(mode.inst.db, mode.project);
    const audits = auditRows(mode.inst.db, "gate.rules", mode.project).length;
    for (const bad of [-1, 1.5, "3", "", 100_001, true, false, {}, [], [3]]) {
      const reply = await putRules(mode, count, { ...FOUR, [RULE]: bad });
      assert.deepEqual([reply.status, reply.json], [400, { error: "invalid", field: "rules.maxNewSerious" }], `${mode.name} ${JSON.stringify(bad)}`);
    }
    assert.equal(versions(mode.inst.db, mode.project), count, "nothing stored");
    assert.equal(auditRows(mode.inst.db, "gate.rules", mode.project).length, audits);
    const stale = await putRules(mode, count - 1, { ...FOUR, [RULE]: 1 });
    assert.deepEqual([stale.status, stale.json], [409, { error: "version-changed" }], mode.name);
    assert.equal(versions(mode.inst.db, mode.project), count);
  }
  const project = await newHostedProject();
  const put = (cookie: string | undefined, rules: unknown) => hosted.call("PUT", `/projects/${project}/gate-rules`, { ...(cookie ? { cookie } : {}), json: { baseVersion: 0, rules } });
  const on = { ...FOUR, [RULE]: 0 };
  assert.deepEqual([(await put(undefined, on)).status], [401]);
  for (const [who, status] of [["rita", 403], ["eve", 403], ["vic", 403], ["client", 403], ["nora", 404]] as const)
    for (const rules of [on, { ...FOUR, [RULE]: -1 }]) assert.equal((await put(cookies[who], rules)).status, status, who);
  assert.equal(versions(hosted.db, project), 0);
  assert.equal((await put(cookies.lena, on)).status, 200);
  for (const who of ["client", "rita"]) assert.equal((await hosted.call("GET", `/projects/${project}/gate-rules`, { cookie: cookies[who] })).json.rules[RULE], 0, who + " reads the rule, 0 included");
});

// ---------- A34 to A36: the check ----------

test("A34, A35: the check is last, after the findings check when both are on; limit 2 with 1 + 2 new is actual 3, not met and the gate fails; limit 0 with a baseline only is actual 0 and met; a second element or a moved rule is not counted", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, { ...FOUR, noOpenHighFindings: true, [RULE]: 2 })).status, 200);
    const { previous, run } = pair(mode);
    // The check is for a run of any source: the scanned run is an ingested one in the second round below.
    await importResults(mode, previous, result(U1, v("x", "serious")), result(U2, v("y", "critical"), v("moved", "moderate")));
    await importResults(mode, run, result(U1, v("x", "serious", 5), v("a", "serious"), v("m", "minor")), result(U2, v("y", "critical"), v("b", "critical"), v("c", "serious"), v("d", "moderate"), v("moved", "serious")));
    const gate = (await getGate(mode, run)).json;
    assert.deepEqual(gate.checks.map((item: Json) => item.rule), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment", "noOpenHighFindings", RULE], mode.name + ": last, after the findings check");
    assert.deepEqual(check(gate), [{ rule: RULE, limit: 2, actual: 3, met: false }], mode.name);
    assert.deepEqual([gate.passed, gate.decision], [false, "failed"]);
    // The same, with the limit at the actual: met.
    assert.equal((await putRules(mode, 1, { ...FOUR, [RULE]: 3 })).status, 200);
    const met = (await getGate(mode, run)).json;
    assert.deepEqual([check(met), met.passed], [[{ rule: RULE, limit: 3, actual: 3, met: true }], true], mode.name + ": limit 3, boundary");
    // A35: limit 0 with a baseline only.
    assert.equal((await putRules(mode, 2, { ...FOUR, [RULE]: 0 })).status, 200);
    const baseline = pair(mode);
    await importResults(mode, baseline.run, result(U1, v("a", "critical"), v("b", "serious")));
    const first = (await getGate(mode, baseline.run)).json;
    assert.deepEqual([check(first), first.passed], [[{ rule: RULE, limit: 0, actual: 0, met: true }], true], mode.name + ": a baseline counts 0");
    // Limit 0 is on: one new serious is not met.
    await importResults(mode, baseline.previous, result(U1, v("a", "critical")));
    const one = (await getGate(mode, baseline.run)).json;
    assert.deepEqual([check(one), one.passed, one.decision], [[{ rule: RULE, limit: 0, actual: 1, met: false }], false, "failed"], mode.name + ": 0 means on");
    // Moderate and minor rules never count, new or not.
    const only = pair(mode);
    await importResults(mode, only.previous, result(U1, v("a", "serious")));
    await importResults(mode, only.run, result(U1, v("a", "moderate"), v("b", "minor")));
    assert.deepEqual(check((await getGate(mode, only.run)).json), [{ rule: RULE, limit: 0, actual: 0, met: true }], mode.name + ": no new serious or critical");
    // An ingested run is checked like a native one.
    const suite = createSuite(mode.inst.db, mode.project, { name: unique("A11y ingest suite"), kind: "playwright" }).id;
    const [fromCi, fromCiLater] = [makeRun(mode, { suiteId: suite, source: "ingest" }), makeRun(mode, { suiteId: suite, source: "ingest" })];
    await importResults(mode, fromCi, result(U1, v("x", "serious")));
    await importResults(mode, fromCiLater, result(U1, v("x", "serious"), v("fresh", "critical")));
    assert.deepEqual(check((await getGate(mode, fromCiLater)).json), [{ rule: RULE, limit: 0, actual: 1, met: false }], mode.name + ": an ingested run");
  }
});

test("A36: the rule is on and the run has no scan: no check appears and the gate passes as before; the same run with a scan has it; an unfinished run has none", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, { ...FOUR, [RULE]: 0 })).status, 200);
    const { previous, run } = pair(mode);
    assert.deepEqual(check((await getGate(mode, run)).json), []);
    assert.deepEqual([(await getGate(mode, run)).json.checks.length, (await getGate(mode, run)).json.passed], [4, true], mode.name);
    // An older run with a scan does not give this run a check.
    await importResults(mode, previous, result(U1, v("a", "serious")));
    assert.deepEqual(check((await getGate(mode, run)).json), [], mode.name + ": the scan is on another run");
    await importResults(mode, run, result(U1, v("a", "serious")));
    assert.deepEqual(check((await getGate(mode, run)).json), [{ rule: RULE, limit: 0, actual: 0, met: true }], mode.name);
    const running = makeRun(mode, { status: "running" });
    assert.deepEqual(check((await getGate(mode, running)).json), [], mode.name);
  }
});

test("A37: the readiness report data and its HTML carry the check with its label and no raw key; an external account reads the same gate", async () => {
  const mode = (await modes())[1]!;
  assert.equal((await putRules(mode, 0, { ...FOUR, [RULE]: 2 })).status, 200);
  const suite = createSuite(hosted.db, mode.project, { name: unique("A11y report"), kind: "playwright" });
  const previous = makeRun(mode, { suiteId: suite.id });
  const run = makeRun(mode, { suiteId: suite.id });
  await importResults(mode, previous, result(U1, v("x", "serious")));
  await importResults(mode, run, result(U1, v("x", "serious"), v("a", "serious"), v("b", "critical"), v("c", "serious")));
  const day = 86_400_000;
  const data = buildReportData(hosted.db, { projectId: mode.project, kind: "gate", from: new Date(Date.now() - 365 * day).toISOString(), to: new Date(Date.now() + day).toISOString() });
  const gate = data.gates!.find((item) => item.runId === run)!;
  assert.deepEqual(gate.checks.at(-1), { rule: RULE, limit: 2, actual: 3, met: false });
  const html = renderHtml("gate", "formal", data);
  const text = html.replace(/<[^>]+>/g, " ");
  assert.ok(text.includes(LABEL), "the label");
  assert.ok(!html.includes(RULE), "no raw key");
  const lead = await getGate(mode, run);
  const external = await getGate(mode, run, cookies.client);
  assert.deepEqual([external.status, external.json.checks], [200, lead.json.checks]);
  assert.equal((await getGate(mode, run, cookies.nora)).status, 404);
});

// ---------- A38 to A40: overrides, decisions, pinned plans ----------

test("A38: an override made while the check was not met keeps its limit and actual after the limit is raised; the stored row does not change and the live gate shows the new answer", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, { ...FOUR, [RULE]: 0 })).status, 200);
    const { previous, run } = pair(mode);
    await importResults(mode, previous, result(U1, v("x", "serious")));
    await importResults(mode, run, result(U1, v("x", "serious"), v("a", "serious")));
    const live = (await getGate(mode, run)).json;
    assert.equal(live.passed, false, mode.name);
    const made = await override(mode, run, live.fingerprint);
    assert.equal(made.status, 201, mode.name + JSON.stringify(made.json));
    assert.deepEqual(check(made.json.override.evaluation), [{ rule: RULE, limit: 0, actual: 1, met: false }], mode.name);
    const bytes = () => (mode.inst.db.prepare("SELECT evaluation FROM gate_overrides WHERE run_id = ?").get(run) as { evaluation: string }).evaluation;
    const before = bytes();
    assert.equal((await putRules(mode, 1, { ...FOUR, [RULE]: 5 })).status, 200, "the limit is raised");
    const after = (await getGate(mode, run)).json;
    assert.deepEqual(check(after), [{ rule: RULE, limit: 5, actual: 1, met: true }], mode.name + ": the live gate shows the new answer");
    assert.deepEqual(check(after.override.evaluation), [{ rule: RULE, limit: 0, actual: 1, met: false }], mode.name + ": the frozen evaluation is as recorded");
    assert.equal(bytes(), before);
    assert.equal((await putRules(mode, 2, FOUR)).status, 200, "the rule is turned off");
    assert.deepEqual(check((await getGate(mode, run)).json.override.evaluation), [{ rule: RULE, limit: 0, actual: 1, met: false }]);
    assert.equal(bytes(), before);
  }
});

test("A38: an override covers the new serious it saw: a re-import with more is `failed`, a re-import with the same count stays `overridden`, one with fewer new serious passes the live gate", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, { ...FOUR, [RULE]: 0 })).status, 200);
    const make = async () => {
      const { previous, run } = pair(mode);
      await importResults(mode, previous, result(U1, v("x", "serious")));
      await importResults(mode, run, result(U1, v("x", "serious"), v("a", "serious")));
      const made = await override(mode, run);
      assert.equal(made.status, 201, mode.name + JSON.stringify(made.json));
      assert.equal((await getGate(mode, run)).json.decision, "overridden", mode.name);
      return { run };
    };
    const more = await make();
    await importResults(mode, more.run, result(U1, v("x", "serious"), v("a", "serious"), v("b", "critical")));
    const worse = (await getGate(mode, more.run)).json;
    assert.deepEqual([worse.decision, worse.passed, check(worse)], ["failed", false, [{ rule: RULE, limit: 0, actual: 2, met: false }]], mode.name + ": 2 new, the override saw 1");
    assert.deepEqual(check(worse.override.evaluation), [{ rule: RULE, limit: 0, actual: 1, met: false }], "the frozen evaluation is as recorded");
    const same = await make();
    await importResults(mode, same.run, result(U1, v("x", "serious"), v("z", "critical")));
    const equal = (await getGate(mode, same.run)).json;
    assert.deepEqual([equal.decision, check(equal)[0].actual], ["overridden", 1], mode.name + ": one new, as then");
    const fewer = await make();
    await importResults(mode, fewer.run, result(U1, v("x", "serious")));
    const less = (await getGate(mode, fewer.run)).json;
    assert.deepEqual([less.decision, check(less)[0].actual, check(less)[0].met], ["passed", 0, true], mode.name + ": no new serious now");
  }
});

test("A39: a person reads the gate, a scan is imported, the override with the old fingerprint is 409 gate-changed; with a check present, a re-import that changes the actual is 409 too; the fresh fingerprint works", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, { ...FOUR, [RULE]: 0 })).status, 200);
    // No check at the time of the read.
    const { previous, run } = pair(mode, { failing: true });
    const old = (await getGate(mode, run)).json;
    assert.deepEqual(check(old), []);
    await importResults(mode, previous, result(U1, v("x", "serious")));
    await importResults(mode, run, result(U1, v("x", "serious"), v("a", "serious")));
    const stale = await override(mode, run, old.fingerprint);
    assert.deepEqual([stale.status, stale.json], [409, { error: "gate-changed" }], mode.name);
    assert.equal(overrides(mode.inst.db, run), 0, "nothing stored");
    // A check is present; a re-import changes the actual.
    const read = (await getGate(mode, run)).json;
    assert.equal(check(read)[0].actual, 1);
    await importResults(mode, run, result(U1, v("x", "serious"), v("a", "serious"), v("b", "serious")));
    const changed = await override(mode, run, read.fingerprint);
    assert.deepEqual([changed.status, changed.json], [409, { error: "gate-changed" }], mode.name + ": the actual changed");
    assert.equal(overrides(mode.inst.db, run), 0);
    const fresh = await override(mode, run, (await getGate(mode, run)).json.fingerprint);
    assert.equal(fresh.status, 201, mode.name + JSON.stringify(fresh.json));
  }
});

interface Rel {
  plan: Json;
  env: { id: string; name: string };
  suiteId: string;
}
/** A frozen plan with three scoped cases in an environment; `exitRuleVersion` pins its rules. */
const release = async (mode: Mode, exitRuleVersion?: number): Promise<Rel> => {
  const cases = [1, 2, 3].map((n) => createCase(mode.inst.db, mode.project, { key: `A${++counter}-${n}`, title: "Title", steps: [{ action: "a", expected: "b" }] }));
  const env = createEnvironment(mode.inst.db, mode.project, { name: unique("Env"), baseUrl: "http://localhost:3000" });
  const created = await mode.inst.call("POST", `/projects/${mode.project}/plans`, withCookie(mode, { json: { name: unique("Release"), scope: { caseKeys: cases.map((item) => item.key), folders: [] }, environmentId: env.id, ...(exitRuleVersion === undefined ? {} : { exitRuleVersion }) } }));
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const frozen = await mode.inst.call("POST", `/plans/${created.json.id}/baseline`, withCookie(mode, { json: {} }));
  assert.equal(frozen.status, 201, JSON.stringify(frozen.json));
  const suite = createSuite(mode.inst.db, mode.project, { name: unique("A11y plan suite"), kind: "playwright" });
  return { plan: created.json, env, suiteId: suite.id };
};
/** A previous run and a current run of the plan's suite and environment, both scanned: one new serious rule. */
const scanned = async (mode: Mode, rel: Rel) => {
  const previous = makeRun(mode, { suiteId: rel.suiteId, environmentId: rel.env.id });
  const run = makeRun(mode, { suiteId: rel.suiteId, environmentId: rel.env.id, now: true });
  await importResults(mode, previous, result(U1, v("x", "serious")));
  await importResults(mode, run, result(U1, v("x", "serious"), v("a", "serious")));
  return run;
};

test("A38, A40: a decision made while the check was not met keeps it (limit, actual) after the rule changes; a plan pinned to a version without the key shows none and one pinned to a version with it shows it", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, FOUR)).status, 200); // v1: no key
    assert.equal((await putRules(mode, 1, { ...FOUR, [RULE]: 0 })).status, 200); // v2: on
    const pinnedOld = await release(mode, 1);
    const pinnedNew = await release(mode, 2);
    const open = await release(mode);
    await scanned(mode, open);
    const ready = await mode.inst.call("GET", `/plans/${open.plan.id}/readiness`, withCookie(mode));
    assert.equal(ready.status, 200, JSON.stringify(ready.json));
    assert.equal(ready.json.gatePassed, false, mode.name);
    const evaluation = (ready.json.evaluations as Json[]).find((item) => item.suiteId === open.suiteId)!;
    assert.deepEqual(check(evaluation), [{ rule: RULE, limit: 0, actual: 1, met: false }], mode.name);
    const decided = await mode.inst.call("POST", `/plans/${open.plan.id}/decision`, withCookie(mode, { json: { decision: "no-go", reason: REASON, fingerprint: ready.json.fingerprint } }));
    assert.equal(decided.status, 201, mode.name + JSON.stringify(decided.json));
    const recorded = (decided.json.decision.evaluations as Json[]).find((item) => item.suiteId === open.suiteId)!;
    assert.deepEqual(check(recorded), [{ rule: RULE, limit: 0, actual: 1, met: false }], mode.name);
    const bytes = () => (mode.inst.db.prepare("SELECT * FROM plan_decisions WHERE plan_id = ?").all(open.plan.id) as unknown[]).map((row) => JSON.stringify(row)).join("|");
    const before = bytes();
    assert.equal((await putRules(mode, 2, { ...FOUR, [RULE]: 5 })).status, 200, "the limit is raised");
    assert.deepEqual((await mode.inst.call("GET", `/plans/${open.plan.id}`, withCookie(mode))).json.decision, decided.json.decision, mode.name + ": the decision reads as recorded");
    assert.equal(bytes(), before);
    const live = (await mode.inst.call("GET", `/plans/${open.plan.id}/readiness`, withCookie(mode))).json;
    assert.deepEqual(check((live.evaluations as Json[]).find((item) => item.suiteId === open.suiteId)), [{ rule: RULE, limit: 5, actual: 1, met: true }], mode.name + ": the live readiness follows the new limit");
    // A40: a plan pinned to v1 shows no check whatever the scans; one pinned to v2 shows it with v2's limit.
    await scanned(mode, pinnedOld);
    const old = (await mode.inst.call("GET", `/plans/${pinnedOld.plan.id}/readiness`, withCookie(mode))).json;
    assert.equal(old.ruleVersion, 1, mode.name);
    const mineOld = (old.evaluations as Json[]).find((item) => item.suiteId === pinnedOld.suiteId)!;
    assert.deepEqual([check(mineOld), mineOld.decision], [[], "passed"], mode.name);
    await scanned(mode, pinnedNew);
    const fresh = (await mode.inst.call("GET", `/plans/${pinnedNew.plan.id}/readiness`, withCookie(mode))).json;
    assert.equal(fresh.ruleVersion, 2, mode.name);
    const mineNew = (fresh.evaluations as Json[]).find((item) => item.suiteId === pinnedNew.suiteId)!;
    assert.deepEqual(check(mineNew), [{ rule: RULE, limit: 0, actual: 1, met: false }], mode.name + ": v2's limit, not the latest");
  }
});
