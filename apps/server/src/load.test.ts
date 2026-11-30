import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { useTestDeadline } from "@test-bench/cases";
import { openDb, prepareDataDir, type Db } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

// TB-082 server side (ADR 0066): the token path `/api/v1/ingest/load` (token, run id, 409 mapping, Origin) and the
// per-scope secret redaction of names. Local mode over HTTP; QA's tb082-load.test.ts covers the acceptance criteria.

let base: string;
let db: Db;
let vault: Vault;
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

function call(method: string, path: string, options: { json?: unknown; binary?: Buffer; bearer?: string; origin?: string } = {}) {
  const body = options.binary ?? (options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json)));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    ...(options.json !== undefined ? { "Content-Type": "application/json" } : {}),
    ...(options.binary ? { "Content-Type": "application/octet-stream" } : {}),
    ...(options.bearer ? { Authorization: "Bearer " + options.bearer } : { Cookie: `test_bench_session=${session}`, ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}) }),
    ...(options.origin ? { Origin: options.origin } : {}),
  };
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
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

const junit = Buffer.from('<testsuite><testcase name="X01 title" time="1"></testcase></testsuite>');

const summary = (scenarios: Array<{ name: string; thresholds?: Array<{ name: string; ok: boolean }> }>) =>
  Buffer.from(JSON.stringify({ format: "test-bench-load-summary", version: 1, scenarios: scenarios.map((s) => ({ p95Ms: 400, ...s })) }));

const actions = (action: string) => (db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = ?").get(action) as { n: number }).n;
const stored = () => (db.prepare("SELECT COUNT(*) AS n FROM load_scenarios").get() as { n: number }).n;

/** A project with a token, a Staging environment and one finished ingested run in it. */
async function project(name: string) {
  const id = (await call("POST", "/projects", { json: { name } })).body.id as string;
  const token = (await call("POST", `/projects/${id}/ingest-tokens`, { json: { name: "CI" } })).body.token as string;
  const environment = (await call("POST", `/projects/${id}/environments`, { json: { name: "Staging", baseUrl: "https://staging.example.test" } })).body.id as string;
  const run = (await call("POST", "/ingest?environment=Staging", { binary: junit, bearer: token })).body.id as string;
  return { id, token, environment, run };
}

const ingestLoad = (token: string, query: string, body = summary([{ name: "checkout" }]), origin?: string) =>
  call("POST", "/ingest/load" + query, { binary: body, bearer: token, origin });

useTestDeadline();

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb082-server-load-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  vault = Vault.open(db, new MemoryProvider());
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

test("token path: 201 with this run's counts only, the token is the actor, and no secret is resolved without secrets", async () => {
  const p = await project("Token OK");
  const resolves = actions("secret.resolve");
  const reply = await ingestLoad(p.token, `?runId=${p.run}`, summary([
    { name: "checkout", thresholds: [{ name: "p95", ok: true }, { name: "errors", ok: false }] },
    { name: "search" },
  ]));
  assert.deepEqual([reply.status, reply.body], [201, { id: p.run, scenarios: 2, thresholds: 2, breached: 1 }]);
  assert.equal(actions("secret.resolve"), resolves);
  const row = db.prepare("SELECT actor_kind, actor_name FROM audit_log WHERE action = 'load.import' AND target = ?").get(p.run) as Record<string, string>;
  assert.deepEqual({ ...row }, { actor_kind: "token", actor_name: "CI" });
});

test("token path: a missing, malformed, unknown or other project's run id gives the same 400; a wrong token 401; nothing stored", async () => {
  const a = await project("Token A");
  const b = await project("Token B");
  const before = stored();
  for (const query of ["", "?runId=", "?runId=nope", `?runId=${a.run.toLowerCase()}`, "?runId=RUN-20260101T000000Z-ABCDEF12", `?runId=${b.run}`]) {
    const reply = await ingestLoad(a.token, query);
    assert.deepEqual([reply.status, reply.body], [400, { error: "unknown", field: "runId" }], query);
  }
  const wrong = await ingestLoad("tbi_" + "x".repeat(32), `?runId=${a.run}`);
  assert.deepEqual([wrong.status, wrong.body], [401, { error: "token-invalid" }]);
  assert.equal(stored(), before);
});

test("token path: conflicts answer 409 (not 500), before the body is read; another site's Origin is refused", async () => {
  const p = await project("Token 409");
  db.prepare("UPDATE runs SET status = 'running' WHERE id = ?").run(p.run);
  // Not octet-stream: the 409 comes before the body is looked at.
  const running = await call("POST", `/ingest/load?runId=${p.run}`, { json: {}, bearer: p.token });
  assert.deepEqual([running.status, running.body], [409, { error: "run-not-finished" }]);
  db.prepare("UPDATE runs SET status = 'passed' WHERE id = ?").run(p.run);
  assert.equal((await ingestLoad(p.token, `?runId=${p.run}`)).status, 201);
  const again = await call("POST", `/ingest/load?runId=${p.run}`, { json: {}, bearer: p.token });
  assert.deepEqual([again.status, again.body], [409, { error: "already-imported" }]);
  const foreign = await ingestLoad(p.token, `?runId=${p.run}`, summary([{ name: "x" }]), "https://evil.example");
  assert.deepEqual([foreign.status, foreign.body], [403, { error: "same-origin-required" }]);
});

test("a session request to the token path without a bearer is 401 token-invalid and imports nothing", async () => {
  const p = await project("Session");
  const reply = await call("POST", `/ingest/load?runId=${p.run}`, { binary: summary([{ name: "x" }]) });
  assert.deepEqual([reply.status, reply.body], [401, { error: "token-invalid" }]);
  assert.equal((await call("GET", `/runs/${p.run}/load`)).body.scenarios.length, 0);
});

test("page route: names are redacted with project, environment and overridden project secrets, each scope resolved once", async () => {
  const p = await project("Redact");
  vault.set({ projectId: p.id, name: "PROJECT_ONLY", value: "proj-secret-1" });
  vault.set({ projectId: p.id, name: "OVERRIDDEN", value: "proj-value-2" });
  vault.set({ projectId: p.id, environmentId: p.environment, name: "OVERRIDDEN", value: "env-value-3" });
  vault.set({ projectId: p.id, environmentId: p.environment, name: "ENV_ONLY", value: "env-secret-4" });
  vault.set({ projectId: p.id, name: "SHORT", value: "abc" });
  const resolves = actions("secret.resolve");
  const reply = await call("POST", `/runs/${p.run}/load`, { binary: summary([
    { name: "login proj-secret-1", thresholds: [{ name: "proj-value-2", ok: true }, { name: "env-value-3", ok: false }] },
    { name: "env-secret-4", thresholds: [{ name: "abc", ok: true }] },
  ]) });
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  assert.equal(actions("secret.resolve") - resolves, 2);
  const read = (await call("GET", `/runs/${p.run}/load`)).body;
  for (const body of [reply.body, read])
    assert.deepEqual(
      body.scenarios.map((s: { name: string; thresholds: Array<{ name: string }> }) => [s.name, s.thresholds.map((t) => t.name)]),
      [["login [redacted]", ["[redacted]", "[redacted]"]], ["[redacted]", ["abc"]]],
    );
});
