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

// TB-080a server side (ADR 0070): the token path `/api/v1/ingest/accessibility` (token, run id 404, actor) and the URL and
// rule id redaction. Local mode over HTTP; QA's tb080a-accessibility.test.ts covers the acceptance criteria.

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
const file = (value: unknown) => Buffer.from(JSON.stringify(value));
const one = (url: string, ...ids: string[]) => ({ url, violations: ids.map((id) => ({ id, impact: "serious", nodes: [{}] })) });

const actions = (action: string) => (db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = ?").get(action) as { n: number }).n;
const stored = () => db.prepare("SELECT run_id, url, violations FROM accessibility_scans ORDER BY url").all() as Array<{ run_id: string; url: string; violations: string }>;

/** A project with a token, a Staging environment and one finished ingested run in it. */
async function project(name: string) {
  const id = (await call("POST", "/projects", { json: { name } })).body.id as string;
  const token = (await call("POST", `/projects/${id}/ingest-tokens`, { json: { name: "CI" } })).body.token as string;
  const environment = (await call("POST", `/projects/${id}/environments`, { json: { name: "Staging", baseUrl: "https://staging.example.test" } })).body.id as string;
  const run = (await call("POST", "/ingest?environment=Staging", { binary: junit, bearer: token })).body.id as string;
  return { id, token, environment, run };
}

useTestDeadline();

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb080a-server-a11y-"));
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

test("token path: 201 with the file's URL count, the token is the actor, and the url parameter names a single result", async () => {
  const p = await project("Token OK");
  const reply = await call("POST", `/ingest/accessibility?runId=${p.run}&url=${encodeURIComponent("https://p.test/page")}`, { binary: file({ violations: [] }), bearer: p.token });
  assert.deepEqual([reply.status, reply.body], [201, { id: p.run, urls: 1 }]);
  const row = db.prepare("SELECT actor_kind, actor_name, detail FROM audit_log WHERE action = 'a11y.import' AND target = ?").get(p.run) as Record<string, string>;
  assert.deepEqual({ ...row }, { actor_kind: "token", actor_name: "CI", detail: JSON.stringify({ projectId: p.id, runId: p.run, urls: 1 }) });
  assert.deepEqual((await call("GET", `/runs/${p.run}/accessibility`)).body.urls.map((u: { url: string }) => u.url), ["https://p.test/page"]);
});

test("token path: a missing, malformed, unknown or other project's run id answers 404, never 500; a wrong token 401", async () => {
  const a = await project("Token A");
  const b = await project("Token B");
  const before = stored().length;
  for (const query of ["", "?runId=", "?runId=nope", `?runId=${a.run.toLowerCase()}`, "?runId=RUN-20260101T000000Z-ABCDEF12", `?runId=${b.run}`]) {
    const reply = await call("POST", "/ingest/accessibility" + query, { binary: file(one("https://a.test/", "x")), bearer: a.token });
    assert.deepEqual([reply.status, reply.body], [404, { error: "not-found" }], query);
  }
  for (const bearer of ["tbi_" + "x".repeat(32), undefined]) {
    const reply = await call("POST", `/ingest/accessibility?runId=${a.run}`, { binary: file(one("https://a.test/", "x")), bearer });
    assert.deepEqual([reply.status, reply.body], [401, { error: "token-invalid" }]);
  }
  // A conflict passes through as 409, before the body is read; a foreign Origin is refused.
  db.prepare("UPDATE runs SET status = 'running' WHERE id = ?").run(a.run);
  const running = await call("POST", `/ingest/accessibility?runId=${a.run}`, { json: {}, bearer: a.token });
  assert.deepEqual([running.status, running.body], [409, { error: "run-not-finished" }]);
  const foreign = await call("POST", `/ingest/accessibility?runId=${b.run}`, { binary: file(one("https://a.test/", "x")), bearer: b.token, origin: "https://evil.example" });
  assert.deepEqual([foreign.status, foreign.body], [403, { error: "same-origin-required" }]);
  assert.equal(stored().length, before);
});

test("page route: URL cleaned (query token, userinfo, fragment), project and environment secrets redacted in URLs and rule ids, short ones kept", async () => {
  const p = await project("Redact");
  vault.set({ projectId: p.id, name: "PROJECT_SECRET", value: "projsecret1" });
  vault.set({ projectId: p.id, environmentId: p.environment, name: "ENV_SECRET", value: "envsecret22" });
  vault.set({ projectId: p.id, name: "SHORT", value: "abc" });
  const resolves = actions("secret.resolve");
  const reply = await call("POST", `/runs/${p.run}/accessibility`, {
    binary: file([
      one("https://user:pw@host.test/projsecret1/abc?token=abc&q=envsecret22#frag", "rule-projsecret1", "plain"),
      one("https://host.test/envsecret22", "envsecret22"),
    ]),
  });
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  assert.equal(actions("secret.resolve") - resolves, 2);
  const rows = stored().filter((row) => row.run_id === p.run);
  assert.deepEqual(
    rows.map((row) => [row.url, JSON.parse(row.violations).map((v: { id: string }) => v.id)]),
    [
      ["https://host.test/[redacted]", ["[redacted]"]],
      ["https://host.test/[redacted]/abc?token=[redacted]&q=[redacted]", ["rule-[redacted]", "plain"]],
    ],
  );
  // The panel carries no rule id.
  assert.doesNotMatch(JSON.stringify(reply.body), /plain|rule-/);
});

test("page route: a parse failure or a bad URL resolves no secret and stores nothing; ftp and javascript URLs are url-invalid", async () => {
  const p = await project("No resolve");
  vault.set({ projectId: p.id, name: "PROJECT_SECRET", value: "projsecret1" });
  const resolves = actions("secret.resolve");
  const before = stored().length;
  for (const [body, expected] of [
    ["{", { error: "report-invalid", field: "file" }],
    [JSON.stringify(one("ftp://host.test/", "x")), { error: "url-invalid", field: "url" }],
    [JSON.stringify(one("javascript:alert(1)", "x")), { error: "url-invalid", field: "url" }],
    [JSON.stringify(one("https://host.test/" + "a".repeat(2000), "x")), { error: "url-invalid", field: "url" }],
  ] as const) {
    const reply = await call("POST", `/runs/${p.run}/accessibility`, { binary: Buffer.from(body) });
    assert.deepEqual([reply.status, reply.body], [400, expected], body.slice(0, 40));
  }
  assert.equal(actions("secret.resolve"), resolves);
  assert.equal(stored().length, before);
  const missing = await call("GET", "/runs/RUN-20260101T000000Z-ABCDEF12/accessibility");
  assert.equal(missing.status, 404);
});
