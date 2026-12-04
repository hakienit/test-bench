// TB-082 (ADR 0066): load-test summaries over HTTP, on one local and one hosted server in this process. Projects, runs and
// plans are seeded with the core functions on the server's own database; imports, reads, rules, overrides and decisions go
// through HTTP. Complements load.test.ts (token path basics, per-scope redaction). No sleeps. Criteria numbers are the spec's.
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
const LIMIT = 1024 * 1024;
const file = (scenarios: unknown[], extra: Record<string, unknown> = {}) => Buffer.from(JSON.stringify({ format: "test-bench-load-summary", version: 1, scenarios, ...extra }));
const TWO = () =>
  file([
    { name: "checkout", requests: 12000, errorRate: 0.01234, avgMs: 210.4, p95Ms: 431.6, p99Ms: 890, requestsPerSecond: 199.94, thresholds: [{ name: "p95 under 500 ms", ok: true }, { name: "errors under 1%", ok: false }] },
    { name: "search", requests: 500, p95Ms: 120, thresholds: [] },
  ]);
const EXPECTED_VALUES = [
  { name: "checkout", requests: 12000, errorRate: 0.0123, avgMs: 210, p95Ms: 432, p99Ms: 890, requestsPerSecond: 199.9 },
  { name: "search", requests: 500, errorRate: null, avgMs: null, p95Ms: 120, p99Ms: null, requestsPerSecond: null },
];
const valuesOf = (panel: Json) => (panel.scenarios as Json[]).map((s) => ({ name: s.name, ...s.rows[0].values }));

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
  const id = (await hosted.call("POST", "/projects", { cookie: cookies.admin, json: { name: unique("Load"), lead: "admin" } })).json.id as string;
  for (const [username, roleId] of [["lena", "lead"], ["rita", runnerRole], ["eve", executorRole], ["vic", "viewer"], ["client", "viewer"]] as const) setMember(hosted.db, id, { username, roleId });
  return id;
};
const modes = async (): Promise<Mode[]> => [
  { name: "local", inst: local, cookie: undefined, project: (await local.call("POST", "/projects", { json: { name: unique("Load") } })).json.id },
  { name: "hosted lead", inst: hosted, cookie: cookies.lena, project: await newHostedProject() },
];

/** A finished (or other status) run of the mode's project, with one passed result unless `failing`. */
const makeRun = (mode: Mode, over: { status?: RunStatus; suiteId?: string | null; environmentId?: string | null; failing?: boolean; now?: boolean } = {}) => {
  const db = mode.inst.db;
  const run = createRun(db, { projectId: mode.project, suiteId: over.suiteId ?? null, label: unique("R"), target: "all", status: "running", environmentId: over.environmentId ?? null, createdAt: over.now ? new Date().toISOString() : at() });
  saveResults(db, run.id, [{ caseId: "P1", title: "P1", file: null, status: over.failing ? "failed" : "passed", durationMs: 1, retries: 0, flaky: false, errorCode: over.failing ? "assertion-failed" : null, message: null }]);
  updateRunStatus(db, run.id, over.status ?? (over.failing ? "failed" : "passed"));
  return run.id;
};
const importTo = (mode: Mode, run: string, body: Buffer = TWO(), extra: Options = {}) => mode.inst.call("POST", `/runs/${run}/load`, withCookie(mode, { body, ...extra }));
const readPanel = (mode: Mode, run: string, cookie = mode.cookie) => mode.inst.call("GET", `/runs/${run}/load`, { ...(cookie ? { cookie } : {}) });
const stored = (db: Db, run?: string) => (db.prepare(run ? "SELECT COUNT(*) AS n FROM load_scenarios WHERE run_id = ?" : "SELECT COUNT(*) AS n FROM load_scenarios").get(...(run ? [run] : [])) as { n: number }).n;
const auditRows = (db: Db, action: string, target?: string) =>
  db.prepare(`SELECT * FROM audit_log WHERE action = ?${target ? " AND target = ?" : ""} ORDER BY id`).all(...(target ? [action, target] : [action])) as Array<Record<string, string>>;
const putRules = (mode: Mode, baseVersion: number, rules: unknown) => mode.inst.call("PUT", `/projects/${mode.project}/gate-rules`, withCookie(mode, { json: { baseVersion, rules } }));
const getGate = (mode: Mode, run: string, cookie = mode.cookie) => mode.inst.call("GET", `/runs/${run}/gate`, { ...(cookie ? { cookie } : {}) });
const storedRules = (db: Db, project: string, version: number) => (db.prepare("SELECT rules FROM gate_rules WHERE project_id = ? AND version = ?").get(project, version) as { rules: string } | undefined)?.rules;
const versions = (db: Db, project: string) => (db.prepare("SELECT COUNT(*) AS n FROM gate_rules WHERE project_id = ?").get(project) as { n: number }).n;
const loadCheck = (gate: Json) => (gate.checks as Json[]).filter((check) => check.rule === "loadThresholds");

useTestDeadline();

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb082-load-http-"));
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

// ---------- 1, 2, 13: import, read back, audit ----------

test("AC1, AC2, AC13: a 2-scenario summary is 201 with rounded values; GET reads the same; the run, results and totals are unchanged; one audit row with counts only", async () => {
  for (const mode of await modes()) {
    const run = makeRun(mode, { failing: true });
    const results = () => mode.inst.call("GET", `/runs/${run}/results`, withCookie(mode));
    const before = [(await mode.inst.call("GET", `/runs/${run}`, withCookie(mode))).json, (await results()).json];
    const reply = await importTo(mode, run);
    assert.equal(reply.status, 201, mode.name + JSON.stringify(reply.json));
    assert.deepEqual(valuesOf(reply.json), EXPECTED_VALUES, mode.name);
    assert.deepEqual(reply.json.scenarios.map((s: Json) => s.thresholds), [[{ name: "p95 under 500 ms", ok: true }, { name: "errors under 1%", ok: false }], []]);
    assert.deepEqual(reply.json.scenarios[0].rows.map((row: Json) => [row.runId, row.breached, row.thresholdCount, row.previous, row.drops]), [[run, 1, 2, null, []]]);
    const read = await readPanel(mode, run);
    assert.deepEqual([read.status, read.json], [200, reply.json], mode.name + ": GET equals the import answer");
    assert.deepEqual([(await mode.inst.call("GET", `/runs/${run}`, withCookie(mode))).json, (await results()).json], before, mode.name + ": run, results and totals unchanged");
    const rows = auditRows(mode.inst.db, "load.import", run);
    assert.equal(rows.length, 1, mode.name);
    assert.deepEqual(JSON.parse(rows[0]!.detail!), { projectId: mode.project, runId: run, scenarios: 2 });
    // The two ids are random, so "431" can occur inside one by chance; look for names and values in what is left.
    const rest = rows[0]!.detail!.replaceAll(mode.project, "").replaceAll(run, "");
    for (const secret of ["checkout", "search", "431", "p95", "errors"]) assert.ok(!rest.includes(secret), "no name or value in detail: " + secret);
    if (mode.name === "local") assert.equal(rows[0]!.actor_kind, "local");
    else assert.deepEqual([rows[0]!.actor_kind, rows[0]!.actor_name], ["account", "lena"], "the account is the actor");
  }
});

// ---------- 3, 4, 5: state ----------

test("AC3: queued, running, cancelled and error runs are 409 run-not-finished and store nothing; an unknown run is 404; the 409 comes before the body is looked at", async () => {
  for (const mode of await modes()) {
    for (const status of ["queued", "running", "cancelled", "error"] as const) {
      const run = makeRun(mode, { status });
      for (const extra of [{}, { type: "application/json" }, { body: Buffer.from("not a summary") }]) {
        const reply = await importTo(mode, run, (extra as Json).body ?? TWO(), extra);
        assert.deepEqual([reply.status, reply.json], [409, { error: "run-not-finished" }], `${mode.name} ${status} ${JSON.stringify(extra).slice(0, 40)}`);
      }
      assert.equal(stored(mode.inst.db, run), 0, mode.name + " " + status);
      assert.deepEqual((await readPanel(mode, run)).json, { scenarios: [] }, "a read of a run with no summary, any status");
    }
    const unknown = await importTo(mode, "RUN-20260101T000000Z-ABCDEF12", TWO(), { type: "application/json" });
    assert.deepEqual([unknown.status, unknown.json?.error], [404, "not-found"], mode.name);
    assert.equal((await readPanel(mode, "RUN-20260101T000000Z-ABCDEF12")).status, 404);
    for (const status of ["passed", "failed"] as const) assert.equal((await importTo(mode, makeRun(mode, { status }))).status, 201, mode.name + " " + status);
  }
});

test("AC4: a second import is 409 already-imported before the body is read, and the stored summary is the same bytes", async () => {
  for (const mode of await modes()) {
    const run = makeRun(mode);
    assert.equal((await importTo(mode, run)).status, 201);
    const bytes = () => JSON.stringify(mode.inst.db.prepare("SELECT * FROM load_scenarios WHERE run_id = ? ORDER BY seq").all(run));
    const before = bytes();
    for (const body of [file([{ name: "other", p95Ms: 1 }]), Buffer.from("not json"), TWO()]) {
      const again = await importTo(mode, run, body);
      assert.deepEqual([again.status, again.json], [409, { error: "already-imported" }], mode.name);
    }
    assert.deepEqual([(await importTo(mode, run, TWO(), { type: "application/json" })).status], [409]);
    assert.equal(bytes(), before, mode.name);
    assert.equal(auditRows(mode.inst.db, "load.import", run).length, 1, mode.name);
  }
});

test("AC5: two imports started together give one 201 and one 409 already-imported, and exactly one set of rows", async () => {
  for (const mode of await modes()) {
    for (let round = 0; round < 3; round++) {
      const run = makeRun(mode);
      const both = await Promise.all([importTo(mode, run, file([{ name: "a" }, { name: "b" }])), importTo(mode, run, file([{ name: "c" }, { name: "d" }, { name: "e" }]))]);
      assert.deepEqual(both.map((reply) => reply.status).sort(), [201, 409], mode.name);
      assert.deepEqual(both.find((reply) => reply.status === 409)!.json, { error: "already-imported" });
      const names = (mode.inst.db.prepare("SELECT name FROM load_scenarios WHERE run_id = ? ORDER BY seq").all(run) as Array<{ name: string }>).map((row) => row.name);
      assert.ok(["a,b", "c,d,e"].includes(names.join()), "one whole set, never a mix: " + names.join());
      assert.equal(auditRows(mode.inst.db, "load.import", run).length, 1);
    }
  }
});

// ---------- 6 to 11: the body ----------

test("AC6, AC8, AC9: every refused body is 400 summary-invalid with field summary, nothing is stored, no audit row, and no secret is decrypted", async () => {
  for (const mode of await modes()) {
    mode.inst.vault.set({ projectId: mode.project, name: "SOME_SECRET", value: "very-secret-value" });
    const run = makeRun(mode);
    const long = (n: number) => "x".repeat(n);
    const th = (name: unknown, ok: unknown = true) => file([{ name: "a", thresholds: [{ name, ok }] }]);
    const bodies: Array<[string, Buffer]> = [
      ["empty", Buffer.alloc(0)],
      ["not JSON", Buffer.from("{")],
      ["array", Buffer.from("[]")],
      ["string", Buffer.from('"x"')],
      ["wrong format", Buffer.from(JSON.stringify({ format: "other", version: 1, scenarios: [{ name: "a" }] }))],
      ["version 2", file([{ name: "a" }], { version: 2 })],
      ["invalid UTF-8", Buffer.concat([Buffer.from('{"format":"test-bench-load-summary","version":1,"scenarios":[{"name":"a'), Buffer.from([0xff]), Buffer.from('"}]}')])],
      ["0 scenarios", file([])],
      ["21 scenarios", file(Array.from({ length: 21 }, (_, i) => ({ name: "s" + i })))],
      ["duplicate", file([{ name: "a" }, { name: "a" }])],
      ["duplicate after trim", file([{ name: "a" }, { name: " a" }])],
      ["empty name", file([{ name: "" }])],
      ["81 characters", file([{ name: long(81) }])],
      ["U+0007", file([{ name: "a\u0007b" }])],
      ["U+202E", file([{ name: "a‮b" }])],
      ["U+200B", file([{ name: "a​b" }])],
      ["U+2028", file([{ name: "a b" }])],
      ["U+3164", file([{ name: "aㅤb" }])],
      ["U+115F", file([{ name: "ᅟ" }])],
      ["U+1160 in a threshold", file([{ name: "a", thresholds: [{ name: "tᅠ", ok: true }] }])],
      ["21 thresholds", file([{ name: "a", thresholds: Array.from({ length: 21 }, () => ({ name: "t", ok: true })) }])],
      ["empty threshold name", th("")],
      ["121 characters", th(long(121))],
      ["ok as text", th("t", "true")],
    ];
    for (const [why, body] of bodies) {
      const reply = await importTo(mode, run, body);
      assert.deepEqual([reply.status, reply.json], [400, { error: "summary-invalid", field: "summary" }], `${mode.name}: ${why}`);
    }
    assert.equal(stored(mode.inst.db, run), 0, mode.name);
    assert.equal(auditRows(mode.inst.db, "load.import", run).length, 0, mode.name);
    assert.equal(auditRows(mode.inst.db, "secret.resolve").length, 0, mode.name + ": a refused body decrypts nothing");
    assert.equal((await importTo(mode, run, file([{ name: "ok" }]))).status, 201, mode.name + ": the run still takes a good summary");
  }
});

test("AC10: a bad metric is null and the others of the scenario are kept", async () => {
  for (const mode of await modes()) {
    const run = makeRun(mode);
    const body = file([{ name: "a", requests: 1.5, errorRate: 2, avgMs: "5", p95Ms: -1, p99Ms: 3_600_001, requestsPerSecond: 50 }, { name: "b", requests: 7, errorRate: 0.5, avgMs: 1, p95Ms: 2, p99Ms: 3, requestsPerSecond: 10_000_001 }]);
    const reply = await importTo(mode, run, Buffer.from(body.toString().replace('"requestsPerSecond":10000001', '"requestsPerSecond":1e999')));
    assert.equal(reply.status, 201, mode.name + JSON.stringify(reply.json));
    assert.deepEqual(valuesOf(reply.json), [
      { name: "a", requests: null, errorRate: null, avgMs: null, p95Ms: null, p99Ms: null, requestsPerSecond: 50 },
      { name: "b", requests: 7, errorRate: 0.5, avgMs: 1, p95Ms: 2, p99Ms: 3, requestsPerSecond: null },
    ], mode.name);
  }
});

test("AC11: __proto__, constructor and unknown keys at every level store only the listed fields, and Object.prototype is unchanged", async () => {
  const before = Object.getOwnPropertyNames(Object.prototype).sort();
  for (const mode of await modes()) {
    const run = makeRun(mode);
    const text =
      '{"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":2}},"format":"test-bench-load-summary","version":1,"extra":{"a":[1]},' +
      '"scenarios":[{"__proto__":{"p95Ms":9},"constructor":"x","unknown":{"deep":true},"name":"__proto__","p95Ms":5,' +
      '"thresholds":[{"__proto__":{"ok":false},"name":"constructor","ok":true,"more":1}]}]}';
    const reply = await importTo(mode, run, Buffer.from(text));
    assert.equal(reply.status, 201, mode.name + JSON.stringify(reply.json));
    const body = (await readPanel(mode, run)).json;
    assert.deepEqual(body.scenarios.map((s: Json) => [s.name, s.rows[0].values.p95Ms, s.thresholds]), [["__proto__", 5, [{ name: "constructor", ok: true }]]]);
    assert.deepEqual(Object.keys(body.scenarios[0]), ["name", "occurrence", "thresholds", "rows"]);
    assert.deepEqual(Object.keys(body.scenarios[0].rows[0].values), ["requests", "errorRate", "avgMs", "p95Ms", "p99Ms", "requestsPerSecond"]);
    const row = mode.inst.db.prepare("SELECT * FROM load_scenarios WHERE run_id = ?").get(run) as Record<string, unknown>;
    assert.ok(!JSON.stringify(row).includes("polluted") && !JSON.stringify(row).includes("deep"), "nothing else is stored");
  }
  assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).sort(), before);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("AC11: a body of about 1 MB of nesting under an unknown key is a 201 or a 400 summary-invalid, never a 500, and the server keeps answering", async () => {
  const mode = (await modes())[0]!;
  const run = makeRun(mode);
  const depth = 520_000;
  const body = Buffer.from(`{"format":"test-bench-load-summary","version":1,"junk":${"[".repeat(depth)}${"]".repeat(depth)},"scenarios":[{"name":"deep"}]}`);
  assert.ok(body.length < LIMIT && body.length > LIMIT - 20_000, "close to the limit: " + body.length);
  const reply = await importTo(mode, run, body);
  assert.ok(reply.status === 201 || (reply.status === 400 && reply.json.error === "summary-invalid"), `${reply.status} ${JSON.stringify(reply.json)}`);
  assert.equal(stored(mode.inst.db, run), reply.status === 201 ? 1 : 0);
  assert.equal((await readPanel(mode, run)).status, 200, "the server still answers");
});

// ---------- 7: size, content type ----------

test("AC7: 1,048,577 bytes are 413 body-too-large before anything is read into a summary, with a Content-Length and chunked; exactly 1,048,576 is taken; nothing stored on a refusal", async () => {
  for (const mode of await modes()) {
    const run = makeRun(mode);
    const padded = (size: number) => {
      const bytes = Buffer.alloc(size, 0x20);
      file([{ name: "big" }]).copy(bytes);
      return bytes;
    };
    for (const chunked of [false, true]) {
      const reply = await importTo(mode, run, padded(LIMIT + 1), { chunked }).catch((failure: NodeJS.ErrnoException) => failure);
      // The server may answer before it has read the whole body; a reset after the answer is the same refusal.
      if (reply instanceof Error) assert.match(String(reply.code), /ECONNRESET|EPIPE/, `${mode.name} chunked=${chunked}`);
      else assert.deepEqual([reply.status, reply.json], [413, { error: "body-too-large" }], `${mode.name} chunked=${chunked}`);
    }
    assert.equal(stored(mode.inst.db, run), 0, mode.name);
    assert.equal(auditRows(mode.inst.db, "load.import", run).length, 0);
    for (const type of ["application/json", "text/plain"]) {
      const reply = await importTo(mode, run, file([{ name: "a" }]), { type });
      assert.deepEqual([reply.status, reply.json], [415, { error: "binary-required" }], mode.name + " " + type);
    }
    assert.equal(stored(mode.inst.db, run), 0);
    const exact = await importTo(mode, run, padded(LIMIT), { chunked: true });
    assert.equal(exact.status, 201, mode.name + JSON.stringify(exact.json));
  }
});

// ---------- 12: secrets ----------

test("AC12: a 4-character secret is masked, a 3-character one is not, another environment's secret is not applied, and no secret value is in the answer, the rows or the audit log", async () => {
  const mode = (await modes())[1]!;
  const inst = mode.inst;
  const staging = createEnvironment(inst.db, mode.project, { name: "Staging", baseUrl: "https://staging.example.test" });
  const other = createEnvironment(inst.db, mode.project, { name: "Other", baseUrl: "https://other.example.test" });
  inst.vault.set({ projectId: mode.project, name: "FOUR", value: "ab12" });
  inst.vault.set({ projectId: mode.project, name: "THREE", value: "xyz" });
  inst.vault.set({ projectId: mode.project, environmentId: staging.id, name: "STAGING_ONLY", value: "staging-secret-77" });
  inst.vault.set({ projectId: mode.project, environmentId: other.id, name: "OTHER_ONLY", value: "other-secret-88" });
  const run = makeRun(mode, { environmentId: staging.id });
  const reply = await importTo(mode, run, file([
    { name: "ab12 login", thresholds: [{ name: "xyz", ok: true }, { name: "staging-secret-77", ok: false }, { name: "other-secret-88", ok: true }] },
  ]));
  assert.equal(reply.status, 201, JSON.stringify(reply.json));
  const scenario = (await readPanel(mode, run)).json.scenarios[0];
  assert.deepEqual([scenario.name, scenario.thresholds.map((t: Json) => t.name)], ["[redacted] login", ["xyz", "[redacted]", "other-secret-88"]]);
  const stash = JSON.stringify(inst.db.prepare("SELECT * FROM load_scenarios WHERE run_id = ?").all(run)) + JSON.stringify(auditRows(inst.db, "load.import", run));
  assert.ok(!stash.includes("ab12") && !stash.includes("staging-secret-77"), "no secret value stored");
  // The token path hides them the same way.
  const token = (await inst.call("POST", `/projects/${mode.project}/ingest-tokens`, { cookie: cookies.lena, json: { name: "CI" } })).json.token as string;
  const run2 = makeRun(mode, { environmentId: staging.id });
  assert.equal((await inst.call("POST", `/ingest/load?runId=${run2}`, { bearer: token, body: file([{ name: "staging-secret-77" }]) })).status, 201);
  assert.equal((await readPanel(mode, run2)).json.scenarios[0].name, "[redacted]");
});

// ---------- 14: hosted permissions ----------

test("AC14: hosted, importing needs runs.start: no session 401, executor-only 403, external 403, non-member 404, a custom runs.start role and the Lead 201; a refusal comes first and stores nothing", async () => {
  const project = await newHostedProject();
  const mode: Mode = { name: "hosted", inst: hosted, cookie: cookies.lena, project };
  const post = (cookie: string | undefined, run: string, body = TWO(), type?: string) => hosted.call("POST", `/runs/${run}/load`, { ...(cookie ? { cookie } : {}), body, ...(type ? { type } : {}) });
  const finishedRun = makeRun(mode);
  const runningRun = makeRun(mode, { status: "running" });
  const before = stored(hosted.db);
  const anonymous = await post(undefined, finishedRun);
  assert.deepEqual([anonymous.status, anonymous.json?.error], [401, "login-required"]);
  for (const [who, status, error] of [["eve", 403, "forbidden"], ["vic", 403, "forbidden"], ["client", 403, "forbidden"], ["nora", 404, "not-found"]] as const) {
    // A good body, a bad body, a wrong content type and a run that is not finished: the same refusal each time.
    for (const [run, body, type] of [[finishedRun, TWO(), undefined], [finishedRun, Buffer.from("{"), undefined], [finishedRun, TWO(), "application/json"], [runningRun, TWO(), undefined]] as const) {
      const refused = await post(cookies[who], run, body, type);
      assert.deepEqual([refused.status, refused.json?.error], [status, error], `${who} ${run === runningRun ? "running" : "finished"}`);
    }
  }
  assert.equal(stored(hosted.db), before);
  assert.equal(auditRows(hosted.db, "load.import", finishedRun).length, 0);
  // Reads: no session 401, non-member 404.
  assert.equal((await hosted.call("GET", `/runs/${finishedRun}/load`)).status, 401);
  assert.equal((await hosted.call("GET", `/runs/${finishedRun}/load`, { cookie: cookies.nora })).status, 404);
  const granted = await post(cookies.rita, finishedRun);
  assert.equal(granted.status, 201, JSON.stringify(granted.json));
  assert.equal(auditRows(hosted.db, "load.import", finishedRun)[0]!.actor_name, "rita");
  assert.equal((await post(cookies.lena, makeRun(mode))).status, 201);
});

// ---------- 15, 16: the token path ----------

test("AC15: hosted, a token imports a finished run of its project: 201 with this run's counts only, the same values read back, the token is the actor, an older summary of the scenario stays out of the answer", async () => {
  const project = await newHostedProject();
  const mode: Mode = { name: "hosted", inst: hosted, cookie: cookies.lena, project };
  const token = (await hosted.call("POST", `/projects/${project}/ingest-tokens`, { cookie: cookies.lena, json: { name: "CI main" } })).json.token as string;
  const older = makeRun(mode);
  assert.equal((await importTo(mode, older, file([{ name: "checkout", p95Ms: 100 }]))).status, 201);
  const run = makeRun(mode);
  const reply = await hosted.call("POST", `/ingest/load?runId=${run}`, { bearer: token, body: TWO() });
  assert.deepEqual([reply.status, reply.json], [201, { id: run, scenarios: 2, thresholds: 2, breached: 1 }]);
  assert.ok(!JSON.stringify(reply.json).includes(older), "no other run's id");
  const read = await readPanel(mode, run);
  assert.deepEqual(valuesOf(read.json), EXPECTED_VALUES, "the values of AC1");
  assert.equal(read.json.scenarios[0].rows.length, 2, "the older run is in the trend, not in the token answer");
  const audit = auditRows(hosted.db, "load.import", run);
  assert.deepEqual(audit.map((row) => [row.actor_kind, row.actor_name]), [["token", "CI main"]]);
  assert.deepEqual(JSON.parse(audit[0]!.detail!), { projectId: project, runId: run, scenarios: 2 });
  // Again, and a run that is not finished: 409 on the token path too.
  const again = await hosted.call("POST", `/ingest/load?runId=${run}`, { bearer: token, body: TWO() });
  assert.deepEqual([again.status, again.json], [409, { error: "already-imported" }]);
  const running = makeRun(mode, { status: "running" });
  const early = await hosted.call("POST", `/ingest/load?runId=${running}`, { bearer: token, body: TWO() });
  assert.deepEqual([early.status, early.json], [409, { error: "run-not-finished" }]);
  assert.equal(stored(hosted.db, running), 0);
});

test("AC16: hosted, an unknown, foreign, missing or malformed run id gives one identical 400; a wrong or deleted token 401 token-invalid; a foreign Origin is refused; nothing is stored", async () => {
  const a = await newHostedProject();
  const b = await newHostedProject();
  const modeB: Mode = { name: "hosted", inst: hosted, cookie: cookies.lena, project: b };
  const tokenA = (await hosted.call("POST", `/projects/${a}/ingest-tokens`, { cookie: cookies.lena, json: { name: "A" } })).json;
  const foreign = makeRun(modeB);
  const before = stored(hosted.db);
  for (const query of ["", "?runId=", "?runId=nope", "?runId=RUN-20260101T000000Z-ABCDEF12", `?runId=${foreign}`, `?runId=${foreign.toLowerCase()}`, `?runId=${foreign}&runId=x`]) {
    const reply = await hosted.call("POST", "/ingest/load" + query, { bearer: tokenA.token, body: TWO() });
    assert.deepEqual([reply.status, reply.json], [400, { error: "unknown", field: "runId" }], query);
  }
  const mine = makeRun({ name: "hosted", inst: hosted, cookie: cookies.lena, project: a });
  const wrong = await hosted.call("POST", `/ingest/load?runId=${mine}`, { bearer: "tbi_" + "x".repeat(32), body: TWO() });
  assert.deepEqual([wrong.status, wrong.json], [401, { error: "token-invalid" }]);
  const site = await hosted.call("POST", `/ingest/load?runId=${mine}`, { bearer: tokenA.token, body: TWO(), origin: "https://evil.example" });
  assert.deepEqual([site.status, site.json], [403, { error: "same-origin-required" }]);
  assert.equal((await hosted.call("DELETE", `/ingest-tokens/${tokenA.id}`, { cookie: cookies.lena })).status, 204);
  const deleted = await hosted.call("POST", `/ingest/load?runId=${mine}`, { bearer: tokenA.token, body: TWO() });
  assert.deepEqual([deleted.status, deleted.json], [401, { error: "token-invalid" }]);
  assert.equal(stored(hosted.db), before, "nothing stored");
});

test("AC16: hosted, a session asking for the token path without a bearer imports nothing: 401 token-invalid with no session, for a Lead and for the admin (TB-083c: the path is always a token upload)", async () => {
  const project = await newHostedProject();
  const mode: Mode = { name: "hosted", inst: hosted, cookie: cookies.lena, project };
  const run = makeRun(mode);
  const none = await hosted.call("POST", `/ingest/load?runId=${run}`, { body: TWO() });
  assert.deepEqual([none.status, none.json?.error], [401, "token-invalid"]);
  for (const who of ["lena", "admin"] as const) {
    const reply = await hosted.call("POST", `/ingest/load?runId=${run}`, { cookie: cookies[who], body: TWO() });
    assert.deepEqual([reply.status, reply.json?.error], [401, "token-invalid"], who);
  }
  assert.equal(stored(hosted.db, run), 0);
});

// ---------- 17: the page route and a deleted suite ----------

test("AC17: deleting the suite over HTTP keeps the run and removes its summary; the panel of the run then reads empty", async () => {
  for (const mode of await modes()) {
    const suite = createSuite(mode.inst.db, mode.project, { name: unique("Load suite"), kind: "playwright" });
    const run = makeRun(mode, { suiteId: suite.id });
    assert.equal((await importTo(mode, run)).status, 201);
    const gone = await mode.inst.call("DELETE", `/suites/${suite.id}`, withCookie(mode));
    assert.ok(gone.status === 204 || gone.status === 200, mode.name + gone.status);
    assert.equal((await mode.inst.call("GET", `/runs/${run}`, withCookie(mode))).status, 200, "the run stays");
    assert.deepEqual((await readPanel(mode, run)).json, { scenarios: [] });
    assert.equal(stored(mode.inst.db, run), 0);
    // The run was imported once: a second import is refused although its rows are gone.
    const again = await importTo(mode, run);
    assert.deepEqual([again.status, again.json], [409, { error: "already-imported" }], mode.name);
    assert.equal(stored(mode.inst.db, run), 0, mode.name);
    assert.equal(auditRows(mode.inst.db, "load.import", run).length, 1, mode.name);
  }
});

// ---------- 19 to 22: the rule ----------

test("AC19, AC20, AC21: loadThresholds true is stored last, false and null are not stored, a four-key save is the exact old JSON, anything but a boolean or null is 400 invalid rules.loadThresholds", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, FOUR)).status, 200);
    assert.equal(storedRules(mode.inst.db, mode.project, 1), '{"maxFailed":0,"minPassRate":null,"maxFlaky":null,"requireEnvironment":false}', mode.name);
    const on = await putRules(mode, 1, { loadThresholds: true, ...FOUR, maxLcpMs: 2500 });
    assert.equal(on.status, 200, mode.name + JSON.stringify(on.json));
    assert.deepEqual(Object.keys(on.json.rules), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment", "maxLcpMs", "loadThresholds"], mode.name);
    assert.equal(on.json.rules.loadThresholds, true);
    assert.equal(storedRules(mode.inst.db, mode.project, 2), '{"maxFailed":0,"minPassRate":null,"maxFlaky":null,"requireEnvironment":false,"maxLcpMs":2500,"loadThresholds":true}');
    for (const [version, off] of [[2, false], [3, null], [4, undefined]] as const) {
      const saved = await putRules(mode, version, { ...FOUR, ...(off === undefined ? {} : { loadThresholds: off }) });
      assert.equal(saved.status, 200, mode.name);
      assert.equal(storedRules(mode.inst.db, mode.project, version + 1), JSON.stringify(FOUR), `${mode.name}: ${off} is stored without the key`);
      assert.ok(!("loadThresholds" in saved.json.rules));
    }
    const count = versions(mode.inst.db, mode.project);
    const audits = auditRows(mode.inst.db, "gate.rules", mode.project).length;
    for (const bad of [1, 0, "true", "false", {}, [], [true]]) {
      const reply = await putRules(mode, count, { ...FOUR, loadThresholds: bad });
      assert.deepEqual([reply.status, reply.json], [400, { error: "invalid", field: "rules.loadThresholds" }], `${mode.name} ${JSON.stringify(bad)}`);
    }
    assert.equal(versions(mode.inst.db, mode.project), count, "nothing stored");
    assert.equal(auditRows(mode.inst.db, "gate.rules", mode.project).length, audits);
    // The history and the read carry the key only where it was saved.
    const history = (await mode.inst.call("GET", `/projects/${mode.project}/gate-rules/history`, withCookie(mode))).json as Json[];
    assert.deepEqual(history.map((item) => "loadThresholds" in item.rules), [false, false, false, true, false], mode.name);
  }
});

test("AC22: hosted, saving the load rule needs settings.manage: no session 401, runs.start-only 403, executor 403, external 403, non-member 404, Lead 200; a refusal stores nothing", async () => {
  const project = await newHostedProject();
  const put = (cookie: string | undefined, rules: unknown) => hosted.call("PUT", `/projects/${project}/gate-rules`, { ...(cookie ? { cookie } : {}), json: { baseVersion: 0, rules } });
  const on = { ...FOUR, loadThresholds: true };
  assert.deepEqual([(await put(undefined, on)).status], [401]);
  for (const [who, status] of [["rita", 403], ["eve", 403], ["client", 403], ["nora", 404]] as const)
    for (const rules of [on, { ...FOUR, loadThresholds: 1 }]) assert.equal((await put(cookies[who], rules)).status, status, who);
  assert.equal(versions(hosted.db, project), 0);
  const saved = await put(cookies.lena, on);
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  for (const who of ["client", "rita"]) assert.equal((await hosted.call("GET", `/projects/${project}/gate-rules`, { cookie: cookies[who] })).json.rules.loadThresholds, true, who + " reads the rule");
});

// ---------- 18, 23 to 26, 29: the gate of a run ----------

test("AC18, AC23 to AC26, AC29: the gate over HTTP: a version without the key is the same bytes before and after the import; with the key the check counts breaches, no summary adds none, no thresholds is not met", async () => {
  const { createHash } = await import("node:crypto");
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, FOUR)).status, 200);
    const [breached, ok, empty, none] = [makeRun(mode), makeRun(mode), makeRun(mode), makeRun(mode)];
    const oldGate = (await getGate(mode, breached)).json;
    const checks = '[{"rule":"maxFailed","limit":0,"actual":0,"met":true},{"rule":"minPassRate","limit":null,"actual":100,"met":true},{"rule":"maxFlaky","limit":null,"actual":0,"met":true},{"rule":"requireEnvironment","limit":false,"actual":null,"met":true}]';
    assert.equal(oldGate.fingerprint, createHash("sha256").update(`{"ruleVersion":1,"checks":${checks},"quarantined":[]}`).digest("hex"), mode.name + ": the formula of before");
    assert.equal((await importTo(mode, breached, file([{ name: "a", thresholds: [{ name: "t", ok: false }, { name: "u", ok: true }] }, { name: "b", thresholds: [{ name: "t", ok: false }, { name: "u", ok: false }] }]))).status, 201);
    assert.equal((await importTo(mode, ok, file([{ name: "a", thresholds: [{ name: "t", ok: true }] }, { name: "b" }]))).status, 201);
    assert.equal((await importTo(mode, empty, file([{ name: "a" }]))).status, 201);
    const strip = (gate: Json) => ({ ...gate, evaluatedAt: undefined });
    assert.deepEqual(strip((await getGate(mode, breached)).json), strip(oldGate), mode.name + ": AC18, the key is off");
    assert.equal((await getGate(mode, none)).json.checks.length, 4);

    assert.equal((await putRules(mode, 1, { ...FOUR, loadThresholds: true })).status, 200);
    const gate = (await getGate(mode, breached)).json;
    assert.deepEqual(gate.checks.map((c: Json) => c.rule), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment", "loadThresholds"], mode.name);
    assert.deepEqual(loadCheck(gate), [{ rule: "loadThresholds", limit: 0, actual: 3, met: false }]);
    assert.deepEqual([gate.passed, gate.decision], [false, "failed"], "AC24");
    assert.deepEqual([loadCheck((await getGate(mode, ok)).json), (await getGate(mode, ok)).json.passed], [[{ rule: "loadThresholds", limit: 0, actual: 0, met: true }], true], "AC23");
    assert.deepEqual(loadCheck((await getGate(mode, empty)).json), [{ rule: "loadThresholds", limit: 0, actual: null, met: false }], "AC26");
    assert.equal((await getGate(mode, empty)).json.passed, false);
    assert.deepEqual(loadCheck((await getGate(mode, none)).json), [], "AC25");
    assert.equal((await getGate(mode, none)).json.passed, true);
  }
});

test("AC29, AC38: the readiness report data and its HTML carry the load check with its label; an external account reads the same gate", async () => {
  const mode = (await modes())[1]!;
  assert.equal((await putRules(mode, 0, { ...FOUR, loadThresholds: true })).status, 200);
  const suite = createSuite(hosted.db, mode.project, { name: unique("Load report"), kind: "playwright" });
  const run = makeRun(mode, { suiteId: suite.id });
  assert.equal((await importTo(mode, run, file([{ name: "a", thresholds: [{ name: "t", ok: false }] }]))).status, 201);
  const day = 86_400_000;
  const data = buildReportData(hosted.db, { projectId: mode.project, kind: "gate", from: new Date(Date.now() - 365 * day).toISOString(), to: new Date(Date.now() + day).toISOString() });
  const gate = data.gates!.find((item) => item.runId === run)!;
  assert.deepEqual(gate.checks.at(-1), { rule: "loadThresholds", limit: 0, actual: 1, met: false });
  const html = renderHtml("gate", "formal", data);
  const text = html.replace(/<[^>]+>/g, " ");
  assert.ok(text.includes("Load thresholds breached at most") && text.includes("1 breached"));
  assert.ok(!html.includes("loadThresholds"), "no raw key");
  const lead = await getGate(mode, run);
  const external = await getGate(mode, run, cookies.client);
  assert.deepEqual([external.status, external.json.checks], [200, lead.json.checks]);
  assert.equal((await getGate(mode, run, cookies.nora)).status, 404);
});

// ---------- 27, 28: overrides, decisions, pinned plans ----------

test("AC27: an override made while the load check failed keeps that check with its limit and actual after the rule is turned off; the stored row does not change", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, { ...FOUR, loadThresholds: true })).status, 200);
    const run = makeRun(mode);
    assert.equal((await importTo(mode, run, file([{ name: "a", thresholds: [{ name: "t", ok: false }, { name: "u", ok: false }] }]))).status, 201);
    const live = (await getGate(mode, run)).json;
    assert.equal(live.passed, false, mode.name);
    const made = await mode.inst.call("POST", `/runs/${run}/gate/override`, withCookie(mode, { json: { reason: REASON, fingerprint: live.fingerprint } }));
    assert.equal(made.status, 201, mode.name + JSON.stringify(made.json));
    assert.deepEqual(loadCheck(made.json.override.evaluation), [{ rule: "loadThresholds", limit: 0, actual: 2, met: false }], mode.name);
    const bytes = () => (mode.inst.db.prepare("SELECT evaluation FROM gate_overrides WHERE run_id = ?").get(run) as { evaluation: string }).evaluation;
    const before = bytes();
    assert.equal((await putRules(mode, 1, FOUR)).status, 200, "the rule is turned off");
    const after = (await getGate(mode, run)).json;
    assert.deepEqual(loadCheck(after), [], mode.name + ": the live gate has no load check");
    assert.deepEqual(loadCheck(after.override.evaluation), [{ rule: "loadThresholds", limit: 0, actual: 2, met: false }], mode.name + ": the frozen evaluation still has it");
    assert.equal(bytes(), before);
  }
});

test("AC27: an override covers only the checks that failed when it was made: a load check that fails because of an import after it makes the gate `failed`; one that failed then stays `overridden`", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, { ...FOUR, loadThresholds: true })).status, 200);
    const override = async (run: string) => {
      const made = await mode.inst.call("POST", `/runs/${run}/gate/override`, withCookie(mode, { json: { reason: REASON, fingerprint: (await getGate(mode, run)).json.fingerprint } }));
      assert.equal(made.status, 201, mode.name + JSON.stringify(made.json));
    };
    // The run fails on a test result; the rule is on but no summary exists yet, so only maxFailed fails. Override it.
    const early = makeRun(mode, { failing: true });
    await override(early);
    assert.equal((await getGate(mode, early)).json.decision, "overridden", mode.name);
    // A breached summary is imported afterwards: a failing check the override never saw.
    assert.equal((await importTo(mode, early, file([{ name: "a", thresholds: [{ name: "t", ok: false }] }]))).status, 201);
    const after = (await getGate(mode, early)).json;
    assert.deepEqual([after.decision, after.passed, loadCheck(after)], ["failed", false, [{ rule: "loadThresholds", limit: 0, actual: 1, met: false }]], mode.name);
    assert.deepEqual(loadCheck(after.override.evaluation), [], mode.name + ": the frozen evaluation is as recorded");
    // A summary that was already breached when the override was made stays covered by it.
    const late = makeRun(mode, { failing: true });
    assert.equal((await importTo(mode, late, file([{ name: "a", thresholds: [{ name: "t", ok: false }] }]))).status, 201);
    await override(late);
    const covered = (await getGate(mode, late)).json;
    assert.deepEqual([covered.decision, loadCheck(covered).map((c: Json) => c.met), loadCheck(covered.override.evaluation).map((c: Json) => c.met)], ["overridden", [false], [false]], mode.name);
  }
});

interface Rel {
  plan: Json;
  env: { id: string; name: string };
  suiteId: string;
}
/** A frozen plan with three scoped cases in an environment; `exitRuleVersion` pins its rules. */
const release = async (mode: Mode, exitRuleVersion?: number): Promise<Rel> => {
  const cases = [1, 2, 3].map((n) => createCase(mode.inst.db, mode.project, { key: `L${++counter}-${n}`, title: "Title", steps: [{ action: "a", expected: "b" }] }));
  const env = createEnvironment(mode.inst.db, mode.project, { name: unique("Env"), baseUrl: "http://localhost:3000" });
  const created = await mode.inst.call("POST", `/projects/${mode.project}/plans`, withCookie(mode, { json: { name: unique("Release"), scope: { caseKeys: cases.map((item) => item.key), folders: [] }, environmentId: env.id, ...(exitRuleVersion === undefined ? {} : { exitRuleVersion }) } }));
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const frozen = await mode.inst.call("POST", `/plans/${created.json.id}/baseline`, withCookie(mode, { json: {} }));
  assert.equal(frozen.status, 201, JSON.stringify(frozen.json));
  const suite = createSuite(mode.inst.db, mode.project, { name: unique("Load plan suite"), kind: "playwright" });
  return { plan: created.json, env, suiteId: suite.id };
};

test("AC28: a decision made while the load check failed keeps it (limit, actual) after the rule changes; a plan pinned to a version without the key shows none", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, FOUR)).status, 200); // v1: no key
    assert.equal((await putRules(mode, 1, { ...FOUR, loadThresholds: true })).status, 200); // v2: on
    const pinned = await release(mode, 1);
    const open = await release(mode);
    const run = makeRun(mode, { suiteId: open.suiteId, environmentId: open.env.id, now: true });
    assert.equal((await importTo(mode, run, file([{ name: "a", thresholds: [{ name: "t", ok: false }] }]))).status, 201);
    const ready = await mode.inst.call("GET", `/plans/${open.plan.id}/readiness`, withCookie(mode));
    assert.equal(ready.status, 200, JSON.stringify(ready.json));
    assert.equal(ready.json.gatePassed, false, mode.name);
    const evaluation = (ready.json.evaluations as Json[]).find((item) => item.suiteId === open.suiteId)!;
    assert.deepEqual(loadCheck(evaluation), [{ rule: "loadThresholds", limit: 0, actual: 1, met: false }], mode.name);
    const decided = await mode.inst.call("POST", `/plans/${open.plan.id}/decision`, withCookie(mode, { json: { decision: "no-go", reason: REASON, fingerprint: ready.json.fingerprint } }));
    assert.equal(decided.status, 201, mode.name + JSON.stringify(decided.json));
    const recorded = (decided.json.decision.evaluations as Json[]).find((item) => item.suiteId === open.suiteId)!;
    assert.deepEqual(loadCheck(recorded), [{ rule: "loadThresholds", limit: 0, actual: 1, met: false }], mode.name);
    const bytes = () => (mode.inst.db.prepare("SELECT * FROM plan_decisions WHERE plan_id = ?").all(open.plan.id) as unknown[]).map((row) => JSON.stringify(row)).join("|");
    const before = bytes();
    assert.equal((await putRules(mode, 2, FOUR)).status, 200, "the rule is turned off");
    assert.deepEqual((await mode.inst.call("GET", `/plans/${open.plan.id}`, withCookie(mode))).json.decision, decided.json.decision, mode.name + ": the decision reads as recorded");
    assert.equal(bytes(), before);
    const live = (await mode.inst.call("GET", `/plans/${open.plan.id}/readiness`, withCookie(mode))).json;
    assert.deepEqual(loadCheck((live.evaluations as Json[]).find((item) => item.suiteId === open.suiteId)), [], mode.name + ": the live readiness follows the new rule");
    // The plan pinned to v1 shows no load check, whatever summary a run has.
    const pinnedRun = makeRun(mode, { suiteId: pinned.suiteId, environmentId: pinned.env.id, now: true });
    assert.equal((await importTo(mode, pinnedRun, file([{ name: "a", thresholds: [{ name: "t", ok: false }] }]))).status, 201);
    const pinnedReady = (await mode.inst.call("GET", `/plans/${pinned.plan.id}/readiness`, withCookie(mode))).json;
    assert.equal(pinnedReady.ruleVersion, 1, mode.name);
    const mine = (pinnedReady.evaluations as Json[]).find((item) => item.suiteId === pinned.suiteId)!;
    assert.deepEqual([loadCheck(mine), mine.decision], [[], "passed"], mode.name);
  }
});

// ---------- 38: reads ----------

test("AC38: an external account reads the panel with the same values and no person; the panel holds only the contract's keys; a non-member gets 404", async () => {
  const project = await newHostedProject();
  const mode: Mode = { name: "hosted", inst: hosted, cookie: cookies.lena, project };
  const older = makeRun(mode);
  await importTo(mode, older, file([{ name: "checkout", p95Ms: 100, requestsPerSecond: 100 }]));
  const run = makeRun(mode);
  assert.equal((await importTo(mode, run, file([{ name: "checkout", p95Ms: 400, requestsPerSecond: 50, thresholds: [{ name: "t", ok: false }] }]))).status, 201);
  const lead = await readPanel(mode, run);
  const external = await readPanel(mode, run, cookies.client);
  assert.deepEqual([external.status, external.json], [200, lead.json]);
  assert.deepEqual(lead.json.scenarios[0].rows[0].drops.map((d: Json) => d.metric), ["p95Ms", "requestsPerSecond"], "the trend is there");
  const allowed = new Set(["scenarios", "name", "occurrence", "thresholds", "ok", "rows", "runId", "createdAt", "environmentName", "values", "requests", "errorRate", "avgMs", "p95Ms", "p99Ms", "requestsPerSecond", "breached", "thresholdCount", "previous", "drops", "metric", "previous", "current", "change"]);
  const keys = (value: unknown, found = new Set<string>()): Set<string> => {
    if (Array.isArray(value)) value.forEach((item) => keys(item, found));
    else if (value && typeof value === "object")
      for (const [key, inner] of Object.entries(value)) {
        found.add(key);
        keys(inner, found);
      }
    return found;
  };
  for (const key of keys(external.json)) assert.ok(allowed.has(key), "unexpected key " + key);
  const text = JSON.stringify(external.json);
  for (const person of ["lena", "Lena", "admin", "rita"]) assert.ok(!text.includes(person), "no person: " + person);
  assert.equal((await readPanel(mode, run, cookies.nora)).status, 404);
  assert.equal((await hosted.call("GET", `/runs/${run}/load`)).status, 401);
});
