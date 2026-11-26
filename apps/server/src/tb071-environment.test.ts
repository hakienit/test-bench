import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { useTestDeadline } from "@test-bench/cases";
import { getRun, openDb, prepareDataDir, type Db } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { buildReportData } from "./report-data.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

// TB-071 (ADR 0055): ingest names an environment of the token's project, app version and commit (criteria 1-4), runs list
// by environment (7), and comparison and reports stay inside one environment (6, 10). Local mode, HTTP; two projects with
// two tokens for the cross-project cases. Counts are of runs, results and audit rows (a token's last_used_at changes).

let base: string;
let db: Db;
let port: number;
let session: string;
let server: Server;

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

function call(method: string, path: string, options: { json?: unknown; binary?: Buffer; bearer?: string } = {}): Promise<{ status: number; body: Buffer }> {
  const body = options.binary ?? (options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json)));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    ...(options.json !== undefined ? { "Content-Type": "application/json", Origin: `http://127.0.0.1:${port}` } : {}),
    ...(options.binary ? { "Content-Type": "application/octet-stream" } : {}),
    // An ingest is the token's; every other call is the browser session's.
    ...(options.bearer ? { Authorization: "Bearer " + options.bearer } : { Cookie: `test_bench_session=${session}`, ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}) }),
  };
  return new Promise((resolve, reject) => {
    // agent: false, as the idle keep-alive sockets close after 5 s and a slow seed would reuse a dead one.
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

const api = async (method: string, path: string, value?: unknown) => {
  const reply = await call(method, "/api/v1" + path, { json: value });
  return { status: reply.status, body: reply.body.length ? JSON.parse(reply.body.toString("utf8")) : null };
};

const junit = (cases: Array<[name: string, failed: boolean, seconds?: number]>) =>
  Buffer.from(`<testsuite>${cases.map(([name, failed, seconds = 1]) => `<testcase name="${name} title" time="${seconds}">${failed ? '<failure message="boom"/>' : ""}</testcase>`).join("")}</testsuite>`);

const ingest = async (token: string, query: string, body: Buffer = junit([["X01", false]])) => {
  const reply = await call("POST", "/api/v1/ingest" + query, { binary: body, bearer: token });
  return { status: reply.status, body: reply.body.length ? JSON.parse(reply.body.toString("utf8")) : null };
};

const counts = () => ({
  runs: (db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n,
  results: (db.prepare("SELECT COUNT(*) AS n FROM results").get() as { n: number }).n,
  audit: (db.prepare("SELECT COUNT(*) AS n FROM audit_log").get() as { n: number }).n,
});

/** A project with a token, a suite and the named environments. */
async function project(name: string, environments: Array<{ name: string; production?: boolean }>) {
  const created = (await api("POST", "/projects", { name })).body;
  const token = (await api("POST", `/projects/${created.id}/ingest-tokens`, { name: "CI" })).body.token as string;
  const suite = (await api("POST", `/projects/${created.id}/suites`, { name: "Unit", kind: "vitest" })).body;
  const made: Record<string, { id: string; name: string; baseUrl: string; production: boolean }> = {};
  for (const item of environments) {
    const reply = await api("POST", `/projects/${created.id}/environments`, { name: item.name, baseUrl: `https://${item.name.toLowerCase()}.example.test`, production: item.production ?? false });
    assert.equal(reply.status, 201, JSON.stringify(reply.body));
    made[item.name] = reply.body;
  }
  return { id: created.id as string, token, suite: suite.id as string, environments: made };
}

useTestDeadline();

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb071-env-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  port = await freePort();
  const runs = new RunManager(db, vault, dataDir);
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dataDir), dataDir, version: "test", port });
  session = bench.token;
  server = bench.server;
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
});

after(async () => {
  await new Promise((done) => server.close(done));
  db.close();
  await rm(base, { recursive: true, force: true });
});

test("AC1: environment=Staging stores environment_id and the snapshot {id, name, baseUrl, production}; the 201 body names it", async () => {
  const p = await project("AC1", [{ name: "Staging" }, { name: "Production", production: true }]);
  const staging = p.environments.Staging!;
  const reply = await ingest(p.token, `?label=Nightly&suiteId=${p.suite}&environment=Staging`);
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  assert.deepEqual([reply.body.format, reply.body.total, reply.body.failed, reply.body.environment], ["junit", 1, 0, "Staging"]);
  const saved = (await api("GET", `/runs/${reply.body.id}`)).body;
  assert.equal(saved.environmentId, staging.id);
  assert.deepEqual(saved.record.environment, { id: staging.id, name: "Staging", baseUrl: staging.baseUrl, production: false });
  assert.equal(saved.record.appVersion ?? null, null);
  assert.equal(saved.record.testCommit ?? null, null);
  assert.equal(saved.source, "ingest");
  // The production flag is part of the snapshot.
  const prod = await ingest(p.token, "?environment=Production");
  assert.equal((await api("GET", `/runs/${prod.body.id}`)).body.record.environment.production, true);
});

test("AC2: an unknown name answers 400 {error: unknown, field: environment}; no run, no result and no audit row; the name is exact", async () => {
  const p = await project("AC2", [{ name: "Staging" }]);
  const before = counts();
  for (const name of ["Nope", "staging", "Staging%20", "Stag"]) {
    const reply = await ingest(p.token, `?suiteId=${p.suite}&environment=${name}`, junit([["X01", true]]));
    assert.deepEqual([reply.status, reply.body], [400, { error: "unknown", field: "environment" }], name);
  }
  assert.deepEqual(counts(), before);
});

test("AC2: another project's environment name answers exactly like a name nobody has, and stores nothing in either project", async () => {
  const a = await project("AC2 A", [{ name: "Staging" }]);
  const b = await project("AC2 B", [{ name: "Staging" }, { name: "Only-B" }]);
  const before = counts();
  const missing = await ingest(a.token, "?environment=Nobody-has-this");
  const foreign = await ingest(a.token, "?environment=Only-B");
  assert.deepEqual([foreign.status, foreign.body], [missing.status, missing.body]);
  assert.deepEqual([foreign.status, foreign.body], [400, { error: "unknown", field: "environment" }]);
  assert.deepEqual(counts(), before);
  // The same name in both projects resolves to each token's own environment.
  const ra = await ingest(a.token, "?environment=Staging");
  const rb = await ingest(b.token, "?environment=Staging");
  assert.equal(getRun(db, ra.body.id).environmentId, a.environments.Staging!.id);
  assert.equal(getRun(db, rb.body.id).environmentId, b.environments.Staging!.id);
  assert.notEqual(a.environments.Staging!.id, b.environments.Staging!.id);
});

test("AC3: appVersion (1-80 printable) and commit (40 or 64 hex, either case, stored lower) are recorded; each refusal names its field and stores nothing", async () => {
  const p = await project("AC3", [{ name: "Staging" }]);
  const upper = "ABCDEF0123456789ABCDEF0123456789ABCDEF01";
  const ok = await ingest(p.token, `?appVersion=${"v".repeat(80)}&commit=${upper}`);
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const record = (await api("GET", `/runs/${ok.body.id}`)).body.record;
  assert.deepEqual([record.appVersion, record.testCommit, record.environment], [{ version: "v".repeat(80), commit: null }, { sha: upper.toLowerCase(), dirty: null }, null]);
  const long = await ingest(p.token, `?commit=${"Ab".repeat(32)}`);
  assert.equal((await api("GET", `/runs/${long.body.id}`)).body.record.testCommit.sha, "ab".repeat(32), "64 hex characters");

  const before = counts();
  const refused = async (query: string, field: string) => {
    const reply = await ingest(p.token, query);
    assert.deepEqual([reply.status, reply.body], [400, { error: "invalid", field }], query);
  };
  await refused(`?appVersion=${"v".repeat(81)}`, "appVersion");
  await refused("?appVersion=", "appVersion");
  await refused("?appVersion=1.0%07", "appVersion");
  for (const unicode of ["%E2%80%AE", "%E2%80%8B", "%EF%BB%BF"]) await refused(`?appVersion=1${unicode}.0`, "appVersion"); // U+202E, U+200B, U+FEFF inside the text
  for (const commit of ["a".repeat(39), "a".repeat(41), "a".repeat(63), "a".repeat(65), "z".repeat(40)]) await refused(`?environment=Staging&commit=${commit}`, "commit");
  assert.deepEqual(counts(), before);
});

test("AC4: an ingest without the three parameters is stored as before: environment_id null, record null, body environment null", async () => {
  const p = await project("AC4", [{ name: "Staging" }]);
  const reply = await ingest(p.token, `?label=Plain&suiteId=${p.suite}`);
  assert.equal(reply.status, 201);
  assert.equal(reply.body.environment, null);
  const saved = (await api("GET", `/runs/${reply.body.id}`)).body;
  assert.deepEqual([saved.environmentId, saved.record, saved.label], [null, null, "Plain"]);
});

test("AC1-AC4: errors come in the contract order: token, label/appVersion/commit, environment, suiteId, then the body", async () => {
  const a = await project("Order A", [{ name: "Staging" }]);
  const b = await project("Order B", []);
  const bad = Buffer.from("not a report");
  const before = counts();
  const answer = async (token: string, query: string, body = bad) => {
    const reply = await ingest(token, query, body);
    return [reply.status, reply.body?.error, reply.body?.field];
  };
  // The token is checked before any parameter.
  assert.deepEqual(await answer("tbi_" + "x".repeat(32), "?environment=Nope&commit=zz"), [401, "token-invalid", undefined]);
  // Parameters are checked before the body is read: every refusal below carries a body that is not a report.
  assert.deepEqual(await answer(a.token, "?commit=zz&environment=Nope&suiteId=00000000-0000-4000-8000-000000000000"), [400, "invalid", "commit"]);
  assert.deepEqual(await answer(a.token, "?label=bad%07&environment=Nope"), [400, "invalid", "label"]);
  assert.deepEqual(await answer(a.token, "?environment=Nope&suiteId=00000000-0000-4000-8000-000000000000"), [400, "unknown", "environment"]);
  assert.deepEqual(await answer(a.token, `?environment=Staging&suiteId=${b.suite}`), [400, "invalid", "suiteId"], "another project's suite");
  assert.deepEqual(await answer(a.token, "?environment=Staging"), [400, "report-invalid", undefined]);
  assert.deepEqual(counts(), before);
});

test("AC7: GET /runs filters by environment id, 'none' and a deleted environment's id; paging totals follow; anything else is 400 invalid", async () => {
  const p = await project("AC7", [{ name: "Staging" }, { name: "Production" }]);
  const Staging = p.environments.Staging!;
  const Production = p.environments.Production!;
  const s1 = (await ingest(p.token, `?suiteId=${p.suite}&environment=Staging&label=S1`)).body.id;
  const s2 = (await ingest(p.token, `?suiteId=${p.suite}&environment=Staging&label=S2`)).body.id;
  const p1 = (await ingest(p.token, `?suiteId=${p.suite}&environment=Production&label=P1`)).body.id;
  const n1 = (await ingest(p.token, `?suiteId=${p.suite}&label=N1`)).body.id;
  const list = async (query: string) => {
    const reply = await api("GET", `/runs?projectId=${p.id}${query}`);
    assert.equal(reply.status, 200, query + " " + JSON.stringify(reply.body));
    return reply.body as { total: number; items: Array<{ id: string }> };
  };
  const ids = (page: { items: Array<{ id: string }> }) => page.items.map((item) => item.id).sort();
  assert.equal((await list("")).total, 4);
  assert.deepEqual(ids(await list(`&environmentId=${Staging.id}`)), [s1, s2].sort());
  assert.deepEqual(ids(await list(`&environmentId=${Production.id}`)), [p1]);
  assert.deepEqual(ids(await list("&environmentId=none")), [n1]);
  const paged = await list(`&environmentId=${Staging.id}&limit=1&offset=1`);
  assert.deepEqual([paged.total, paged.items.length], [2, 1]);
  assert.equal((await list("&environmentId=00000000-0000-4000-8000-000000000000")).total, 0, "a well-formed id nobody has is an empty list, not an error");

  assert.equal((await api("DELETE", `/environments/${Staging.id}`)).status, 204);
  assert.deepEqual(ids(await list(`&environmentId=${Staging.id}`)), [s1, s2].sort(), "the deleted environment's runs still match its id");
  assert.deepEqual(ids(await list("&environmentId=none")), [n1], "and are not 'none'");

  for (const value of ["abc", "all", "None", "1", "%27%20OR%201%3D1", Staging.id + "x"]) {
    const reply = await api("GET", `/runs?projectId=${p.id}&environmentId=${value}`);
    assert.deepEqual([reply.status, reply.body], [400, { error: "invalid", field: "environmentId" }], value);
  }
});

test("AC6, AC10: the compare API, the run report and its slowest-case column name the same previous run, within one environment", async () => {
  const p = await project("AC6", [{ name: "Staging" }, { name: "Production" }]);
  const upload = async (label: string, environment: string, cases: Array<[string, boolean, number]>) => (await ingest(p.token, `?suiteId=${p.suite}&label=${label}&environment=${environment}`, junit(cases))).body.id as string;
  // Staging#1 fails X (0 of 2 pass, X took 1 s); Production#1 passes everything (3 of 3, X took 9 s); Staging#2 fixes X (2 s).
  const s1 = await upload("S1", "Staging", [["X01", true, 1], ["X02", true, 1]]);
  const p1 = await upload("P1", "Production", [["X01", false, 9], ["X02", false, 9], ["X03", false, 9]]);
  const s2 = await upload("S2", "Staging", [["X01", false, 2], ["X02", true, 2]]);

  const compare = (await api("GET", `/runs/${s2}/compare`)).body;
  assert.equal(compare.previousRunId, s1);
  assert.deepEqual(compare.recovered.map((c: { caseId: string }) => c.caseId), ["X01"]);
  assert.deepEqual(compare.stillFailing.map((c: { caseId: string }) => c.caseId), ["X02"]);
  assert.equal((await api("GET", `/runs/${p1}/compare`)).body.previousRunId, null);

  const report = buildReportData(db, { projectId: p.id, kind: "run", runId: s2 }).run!;
  assert.deepEqual(report.previous, { passed: 0, total: 2 }, "the counts of Staging#1, not Production#1 (3 of 3)");
  assert.deepEqual(report.recovered, ["X01"]);
  assert.deepEqual(report.newFailures, []);
  const slowest = buildReportData(db, { projectId: p.id, kind: "run", runId: s2 }).slowest;
  assert.equal(slowest.find((item) => item.caseId === "X01")?.previousMs, 1000, "the case's time in Staging#1, not Production#1");
});
