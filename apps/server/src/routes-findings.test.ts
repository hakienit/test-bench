import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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

// TB-081a server side (ADR 0068): the token path `/api/v1/ingest/findings`, the browser import and the redaction with
// every project and environment secret. Local mode over HTTP; QA's tb081a-findings.test.ts covers the acceptance criteria.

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

const sarif = (results: Array<{ message: string; uri?: string }>) =>
  Buffer.from(
    JSON.stringify({
      version: "2.1.0",
      runs: [{ tool: { driver: { name: "Scanner" } }, results: results.map((r, i) => ({ ruleId: "R" + i, message: { text: r.message }, locations: [{ physicalLocation: { artifactLocation: { uri: r.uri ?? "src/a.ts" } } }] })) }],
    }),
  );

const actions = (action: string) => (db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = ?").get(action) as { n: number }).n;
const stored = (projectId: string) => (db.prepare("SELECT COUNT(*) AS n FROM findings WHERE project_id = ?").get(projectId) as { n: number }).n;

async function project(name: string) {
  const id = (await call("POST", "/projects", { json: { name } })).body.id as string;
  const token = (await call("POST", `/projects/${id}/ingest-tokens`, { json: { name: "CI" } })).body.token as string;
  return { id, token };
}

useTestDeadline();

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb081-server-findings-"));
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

test("token path: project and environment secrets masked in message and path, a 3-character one kept; one resolve per scope; the token is the actor", async () => {
  const p = await project("Redact");
  const environment = (await call("POST", `/projects/${p.id}/environments`, { json: { name: "Staging", baseUrl: "https://staging.example.test" } })).body.id as string;
  vault.set({ projectId: p.id, name: "PROJECT_ONLY", value: "proj-secret-1" });
  vault.set({ projectId: p.id, environmentId: environment, name: "ENV_ONLY", value: "env-secret-2" });
  vault.set({ projectId: p.id, name: "SHORT", value: "abc" });
  const resolves = actions("secret.resolve");
  const reply = await call("POST", "/ingest/findings?projectId=" + randomUUID(), {
    binary: sarif([{ message: "leak proj-secret-1 and env-secret-2 and abc", uri: "src/env-secret-2/proj-secret-1.ts" }]),
    bearer: p.token,
  });
  assert.deepEqual([reply.status, reply.body], [201, { added: 1, seen: 0, reopened: 0, skipped: 0 }]);
  assert.equal(actions("secret.resolve") - resolves, 2);
  const { items } = (await call("GET", `/projects/${p.id}/findings`)).body;
  assert.deepEqual([items[0].message, items[0].path], ["leak [redacted] and [redacted] and abc", "src/[redacted]/[redacted].ts"]);
  const row = db.prepare("SELECT actor_kind, actor_name, detail FROM audit_log WHERE action = 'finding.import' AND target = ?").get(p.id) as Record<string, string>;
  assert.deepEqual([row.actor_kind, row.actor_name, JSON.parse(row.detail!)], ["token", "CI", { projectId: p.id, added: 1, seen: 0, reopened: 0, skipped: 0, downgraded: 0 }]);
});

test("a secret with a line break is masked in single-line fields when the file writes the break as CRLF or beside a zero-width character", async () => {
  const p = await project("Line break");
  vault.set({ projectId: p.id, name: "TWO_LINES", value: "line-one\nline-two" });
  vault.set({ projectId: p.id, name: "SHORT_BREAK", value: "ab\nc" });
  const body = Buffer.from(
    JSON.stringify({
      version: "2.1.0",
      runs: [{
        tool: { driver: { name: "Scanner", rules: [{ id: "R0", name: "title line-one​\nline-two" }] } },
        results: [{ ruleId: "R0", message: { text: "msg line-one\r\nline-two" }, locations: [{ physicalLocation: { artifactLocation: { uri: "src/line-one\r\nline-two/ab\r\nc.ts" } } }] }],
      }],
    }),
  );
  assert.equal((await call("POST", "/ingest/findings", { binary: body, bearer: p.token })).status, 201);
  const [item] = (await call("GET", `/projects/${p.id}/findings`)).body.items;
  // The 3-character cleaned form "abc" stays (ADR 0044).
  assert.deepEqual([item.title, item.message, item.path], ["title [redacted]", "msg [redacted]", "src/[redacted]/abc.ts"]);
});

test("a file with no finding to store decrypts no secret and still writes its import audit row", async () => {
  const p = await project("Empty file");
  vault.set({ projectId: p.id, name: "PROJECT_ONLY", value: "proj-secret-7" });
  const resolves = actions("secret.resolve");
  const reply = await call("POST", "/ingest/findings", { binary: Buffer.from(JSON.stringify({ version: "2.1.0", runs: [{ tool: { driver: { name: "S" } }, results: [{ message: { text: "no rule" } }] }] })), bearer: p.token });
  assert.deepEqual([reply.status, reply.body], [201, { added: 0, seen: 0, reopened: 0, skipped: 1 }]);
  assert.equal(actions("secret.resolve"), resolves);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'finding.import' AND target = ?").get(p.id) as { n: number }).n, 1);
});

test("token path: a file that does not parse resolves no secret and stores nothing", async () => {
  const p = await project("Parse first");
  vault.set({ projectId: p.id, name: "PROJECT_ONLY", value: "proj-secret-9" });
  const resolves = actions("secret.resolve");
  for (const [body, error, field] of [[Buffer.from("not json"), "report-invalid", "file"], [Buffer.from('{"version":"2.0.0","runs":[]}'), "unsupported-version", "version"]] as const) {
    const reply = await call("POST", "/ingest/findings", { binary: body, bearer: p.token });
    assert.deepEqual([reply.status, reply.body], [400, { error, field }]);
  }
  assert.equal(actions("secret.resolve"), resolves);
  assert.equal(stored(p.id), 0);
});

test("token path: no, malformed or wrong token is 401; a session without a bearer is 401; a foreign Origin is 403; only the token's project changes", async () => {
  const a = await project("Token A");
  const b = await project("Token B");
  for (const bearer of [undefined, "tbi_short", "tbi_" + "x".repeat(32)]) {
    const reply = await call("POST", "/ingest/findings", { binary: sarif([{ message: "m" }]), ...(bearer ? { bearer } : {}) });
    assert.deepEqual([reply.status, reply.body], [401, { error: "token-invalid" }], String(bearer));
  }
  const foreign = await call("POST", "/ingest/findings", { binary: sarif([{ message: "m" }]), bearer: a.token, origin: "https://evil.example" });
  assert.deepEqual([foreign.status, foreign.body], [403, { error: "same-origin-required" }]);
  assert.equal((await call("POST", "/ingest/findings", { binary: sarif([{ message: "m" }]), bearer: a.token })).status, 201);
  assert.deepEqual([stored(a.id), stored(b.id)], [1, 0]);
  const binary = await call("POST", "/ingest/findings", { json: {}, bearer: a.token });
  assert.deepEqual([binary.status, binary.body], [415, { error: "binary-required" }]);
});

test("browser import: 201 with the same counts and the local actor; an unknown project is 404 before the body; the routes answer", async () => {
  const p = await project("Browser");
  const reply = await call("POST", `/projects/${p.id}/findings/import`, { binary: sarif([{ message: "one" }, { message: "two" }]) });
  assert.deepEqual([reply.status, reply.body], [201, { added: 2, seen: 0, reopened: 0, skipped: 0 }]);
  assert.equal((db.prepare("SELECT actor_kind FROM audit_log WHERE action = 'finding.import' AND target = ?").get(p.id) as { actor_kind: string }).actor_kind, "local");
  const unknown = await call("POST", `/projects/${randomUUID()}/findings/import`, { json: {} });
  assert.deepEqual([unknown.status, unknown.body], [404, { error: "not-found" }]);
  const list = (await call("GET", `/projects/${p.id}/findings?limit=1&severity=medium`)).body;
  assert.deepEqual([list.total, list.items.length, list.owners], [2, 1, []]);
  assert.deepEqual((await call("GET", `/projects/${p.id}/findings?status=closed`)).body, { error: "invalid", field: "status" });
  const id = list.items[0].id as string;
  const fixed = await call("POST", `/findings/${id}/status`, { json: { status: "fixed", reason: "Fixed in main", version: 1 } });
  assert.deepEqual([fixed.status, fixed.body.status, fixed.body.version], [200, "fixed", 2]);
  const stale = await call("POST", `/findings/${id}/accept-risk`, { json: { reason: "Fixed in main", days: 30, version: 1 } });
  assert.deepEqual([stale.status, stale.body], [409, { error: "changed" }]);
  const owner = await call("PATCH", `/findings/${id}`, { json: { owner: "Ann", version: 2 } });
  assert.deepEqual([owner.status, owner.body.owner], [200, "Ann"]);
  const detail = (await call("GET", `/findings/${id}`)).body;
  assert.deepEqual([detail.historyTotal, detail.history[0].actor, "identity" in detail], [1, { kind: "local", name: "" }, false]);
  assert.equal((await call("GET", `/findings/${randomUUID()}`)).status, 404);
});

test("TB-081b links over HTTP: PATCH saves keys, the list route passes the requirement and risk filters, a bad filter is 400", async () => {
  const p = await project("Links");
  assert.equal((await call("POST", `/projects/${p.id}/findings/import`, { binary: sarif([{ message: "one" }, { message: "two" }]) })).status, 201);
  assert.equal((await call("POST", `/projects/${p.id}/requirements`, { json: { key: "REQ-1", title: "Login" } })).status, 201);
  const [first] = (await call("GET", `/projects/${p.id}/findings`)).body.items;
  const unknown = await call("PATCH", `/findings/${first.id}`, { json: { version: 1, requirementKeys: ["REQ-2"] } });
  assert.deepEqual([unknown.status, unknown.body], [400, { error: "unknown-requirement", field: "requirementKeys" }]);
  const linked = await call("PATCH", `/findings/${first.id}`, { json: { version: 1, requirementKeys: ["REQ-1"], riskKeys: ["Pay"] } });
  assert.deepEqual([linked.status, linked.body.requirementKeys, linked.body.riskKeys, linked.body.version], [200, ["REQ-1"], ["Pay"], 2]);
  for (const filter of ["requirement=REQ-1", "risk=Pay", "requirement=REQ-1&risk=Pay&status=open"]) {
    const page = (await call("GET", `/projects/${p.id}/findings?${filter}`)).body;
    assert.deepEqual([page.total, page.items[0].id, page.requirements, page.risks], [1, first.id, ["REQ-1"], ["Pay"]], filter);
  }
  assert.equal((await call("GET", `/projects/${p.id}/findings?risk=Other`)).body.total, 0);
  for (const field of ["requirement", "risk"]) assert.deepEqual((await call("GET", `/projects/${p.id}/findings?${field}=${"x".repeat(61)}`)).body, { error: "invalid", field });
});
