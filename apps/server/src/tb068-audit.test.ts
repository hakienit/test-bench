// TB-068 step 2: TS-SEC-10, one reading of the audit log after one of each audited action a local instance offers.
// Values a person types (secrets, case text, a document's sentences, a quarantine reason, a result note, a suite variable,
// file content, an ingest token) are planted as canaries; the log may name actions, projects, keys, counts and sizes, and
// holds none of them. Each action is also counted, so a missing or doubled entry fails the test. The AI generation entries
// are read in tb058b-generation.test (AC56, AC57); the hosted account entries in tb068-hosted-signin.test.
// Alone: 4 s on a quiet laptop (one real vitest run of the sample project); no test timeout is set.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type Db, openDb, prepareDataDir } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

// Fake values, one per kind of input, so a failure names the surface that leaked.
const V = {
  secret: "audit-canary-secret-v1-4f2a",
  rotated: "audit-canary-secret-v2-9b71",
  objective: "audit-canary-objective-31cc",
  testData: "audit-canary-testdata-70de",
  step: "audit-canary-step-text-1a8f",
  sentence: "audit-canary-document-sentence-c04b",
  reason: "audit-canary-quarantine-reason-5e2d",
  note: "audit-canary-result-note-86f0",
  variable: "audit-canary-suite-variable-2d93",
  content: "audit-canary-file-content-b7a4",
  description: "audit-canary-project-description-e1c6",
};

let base = "";
let db: Db;
let runs: RunManager;
let port = 0;
let token = "";
let close: () => Promise<void> = async () => {};
// What this test did, per action: the audit log must hold exactly this many entries of each.
const done = new Map<string, number>();
const did = (action: string, times = 1) => done.set(action, (done.get(action) ?? 0) + times);

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((resolvePort) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address() as { port: number };
      probe.close(() => resolvePort(free));
    }),
  );
}

/** One HTTP call as the signed-in person; `binary` sends raw bytes. `agent: false` as idle keep-alive sockets close after 5 s. */
function call(method: string, path: string, body?: unknown, binary?: Buffer): Promise<{ status: number; body: Json }> {
  const payload = binary ?? (body === undefined ? undefined : Buffer.from(JSON.stringify(body)));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    Cookie: "test_bench_session=" + token,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(payload ? { "Content-Type": binary ? "application/octet-stream" : "application/json" } : {}),
  };
  return new Promise((resolveCall, fail) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolveCall({ status: res.statusCode ?? 0, body: text && res.headers["content-type"]?.includes("json") && !res.headers["content-type"].includes("ndjson") ? JSON.parse(text) : text }));
    });
    req.on("error", fail);
    req.end(payload);
  });
}
async function ok(method: string, path: string, body?: unknown, status = 200, binary?: Buffer): Promise<Json> {
  const reply = await call(method, path, body, binary);
  assert.equal(reply.status, status, `${method} ${path}: ${JSON.stringify(reply.body).slice(0, 300)}`);
  return reply.body;
}

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-068-audit-"));
  const dir = await prepareDataDir(join(base, "data"));
  db = openDb(dir);
  const vault = Vault.open(db, new MemoryProvider());
  runs = new RunManager(db, vault, dir);
  port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dir), dataDir: dir, version: "test", port });
  token = bench.token;
  await new Promise<void>((listening) => bench.server.listen(port, "127.0.0.1", listening));
  close = async () => {
    await runs.stop();
    await new Promise((closed) => bench.server.close(closed));
    db.close();
  };
});

after(async () => {
  await close();
  await rm(base, { recursive: true, force: true });
});

test("TS-SEC-10: one of each audited action leaves its entries, and no entry holds a typed value, document sentence, file content or token", async () => {
  // Projects, environments, repositories, suites.
  const project = (await ok("POST", "/projects", { name: "Audit sweep", description: V.description }, 201)).id;
  did("project.create");
  await ok("PATCH", `/projects/${project}`, { name: "Audit sweep 2", description: V.description });
  did("project.update");
  const environment = (await ok("POST", `/projects/${project}/environments`, { name: "staging", baseUrl: "https://staging.example.test" }, 201)).id;
  did("environment.create");
  await ok("PATCH", `/environments/${environment}`, { name: "staging", baseUrl: "https://staging.example.test", production: false });
  did("environment.update");
  const repository = (await ok("POST", `/projects/${project}/repositories`, { name: "sample", location: SAMPLE }, 201)).id;
  did("repository.create");
  const suite = (await ok("POST", `/projects/${project}/suites`, { name: "Unit", kind: "vitest", repositoryId: repository, env: { SAMPLE_NOTE: V.variable }, secretNames: ["SAMPLE_TOKEN", "SAMPLE_KEY_FILE"] }, 201)).id;
  did("suite.create");
  await ok("PATCH", `/suites/${suite}`, { timeoutMinutes: 30 });
  did("suite.update");

  // Secrets: set, replace, a run that resolves it, delete.
  const stored = await ok("PUT", `/projects/${project}/secrets`, { name: "SAMPLE_TOKEN", value: V.secret });
  did("secret.create");
  // The sample project reads this file when it gets the token.
  const keyFile = await ok("PUT", `/projects/${project}/secrets`, { name: "SAMPLE_KEY_FILE", kind: "file", value: "{\"ok\":true}" });
  did("secret.create");
  await ok("PUT", `/projects/${project}/secrets`, { name: "SAMPLE_TOKEN", value: V.rotated });
  did("secret.rotate");
  const run = (await ok("POST", `/suites/${suite}/runs`, {}, 201)).id;
  did("run.start");
  did("secret.resolve");
  await runs.whenIdle();
  assert.equal((await ok("GET", `/runs/${run}`)).status, "passed", "the run ended, so its start and its secret read are both written");
  await ok("DELETE", `/secrets/${stored.id}`, undefined, 204);
  await ok("DELETE", `/secrets/${keyFile.id}`, undefined, 204);
  did("secret.delete", 2);

  // Cases, requirements, a document, plans, cycles, results, defects.
  const item = await ok("POST", `/projects/${project}/cases`, { key: "AUD-01", title: "Audited case", objective: V.objective, testData: [V.testData], steps: [{ action: V.step, expected: V.step }] }, 201);
  did("case.create");
  await ok("PATCH", `/cases/${item.id}`, { title: "Audited case, edited", objective: V.objective + " again" });
  did("case.update");
  const requirement = await ok("POST", `/projects/${project}/requirements`, { key: "AUD-REQ-1", title: "A requirement" }, 201);
  did("requirement.create");
  await ok("DELETE", `/requirements/${requirement.id}`, undefined, 204);
  did("requirement.delete");
  const sheet = Buffer.from(`# Login\n\nThe system shall let users sign in. ${V.sentence}\n\n## Lockout\n\nThe account locks after five failed attempts. ${V.sentence}\n`);
  const preview = await ok("POST", `/projects/${project}/documents/extract?name=${encodeURIComponent("audit.md")}`, undefined, 200, sheet);
  await ok("POST", `/projects/${project}/documents/previews/${preview.previewId}/confirm`, {}, 200);
  did("requirement.import");
  const plan = (await ok("POST", `/projects/${project}/plans`, { name: "Plan" }, 201)).id;
  did("plan.create");
  const cycle = (await ok("POST", `/projects/${project}/cycles`, { name: "Cycle", caseIds: [item.id] }, 201)).id;
  did("cycle.create");
  await ok("PUT", "/tester", { name: "Test Person" });
  await ok("POST", `/cycles/${cycle}/results`, { results: [{ caseId: item.id, status: "failed", note: V.note, defectKey: "BUG-7" }] });
  did("cycle.record");
  did("defect.link"); // the typed key on a failed result links a defect
  const evidence = await ok("POST", `/cycles/${cycle}/items/${item.id}/artifacts?kind=file&name=${encodeURIComponent("proof.txt")}`, undefined, 201, Buffer.from(V.content));
  did("artifact.upload");
  await ok("DELETE", `/cycles/${cycle}/artifacts/${evidence.id}`, undefined, 204);
  did("artifact.delete");
  await ok("POST", `/cycles/${cycle}/close`, {});
  did("cycle.close");
  const defect = (await ok("POST", `/projects/${project}/defects`, { key: "BUG-8", title: "A defect" }, 201)).id;
  did("defect.link");
  await ok("DELETE", `/defects/${defect}`, undefined, 204);
  did("defect.unlink");
  await ok("PUT", `/projects/${project}/quarantine`, { caseKey: "AUD-01", reason: V.reason, owner: "Test Person", days: 7 });
  did("quarantine.set");
  await ok("DELETE", `/projects/${project}/quarantine/AUD-01`, undefined, 204);
  did("quarantine.remove");

  // Integrations and switches.
  await ok("PUT", `/projects/${project}/tracker`, { kind: "gitlab", baseUrl: "https://tracker.example.test/some/path?x=" + V.secret, projectKey: "group/project", tokenSecret: "TRACKER_TOKEN" });
  did("tracker.set");
  await ok("DELETE", `/projects/${project}/tracker`, undefined, 204);
  did("tracker.remove");
  const ingest = await ok("POST", `/projects/${project}/ingest-tokens`, { name: "CI" }, 201);
  did("ingest-token.create");
  await ok("DELETE", `/ingest-tokens/${ingest.id}`, undefined, 204);
  did("ingest-token.delete");
  const shared = join(base, "shared");
  await mkdir(shared);
  await ok("PUT", `/projects/${project}/share`, { path: shared });
  did("share.connect");
  await ok("DELETE", `/projects/${project}/share`, undefined, 204);
  did("share.disconnect");
  for (const [field, actions] of [["enabled", ["ai.enable", "ai.disable"]], ["allowToolIsolation", ["ai.tool-isolation.allow", "ai.tool-isolation.forbid"]], ["codeJobs", ["ai.code-jobs.allow", "ai.code-jobs.forbid"]], ["documents", ["ai.documents.allow", "ai.documents.forbid"]]] as const) {
    await ok("PUT", "/agent/settings", { [field]: true });
    await ok("PUT", "/agent/settings", { [field]: false });
    for (const action of actions) did(action);
  }
  await ok("DELETE", `/plans/${plan}`, undefined, 204);
  did("plan.delete");
  await ok("DELETE", `/cycles/${cycle}`, undefined, 204);
  did("cycle.delete");
  await ok("DELETE", `/cases/${item.id}`, undefined, 204);
  did("case.delete");
  await ok("DELETE", `/suites/${suite}`, undefined, 204);
  did("suite.delete");
  await ok("DELETE", `/environments/${environment}`, undefined, 204);
  did("environment.delete");
  await ok("DELETE", `/repositories/${repository}`, undefined, 204);
  did("repository.delete");
  await ok("DELETE", `/projects/${project}`, undefined, 204);
  did("project.delete");

  // Read the log the way a person does (Settings, Audit log) and every row the database holds.
  const shown = (await ok("GET", "/audit?limit=500")) as Array<{ action: string; target: string; detail: Record<string, unknown> }>;
  const stored_ = db.prepare("SELECT action, target, detail FROM audit_log").all() as Array<{ action: string; target: string; detail: string }>;
  assert.equal(shown.length, stored_.length, "the log fits the 500 the page reads: " + stored_.length);
  const counts = new Map<string, number>();
  for (const row of stored_) counts.set(row.action, (counts.get(row.action) ?? 0) + 1);
  // Entries the sweep does not count on purpose: `case.automation` and `cycle.*` side effects of the calls above.
  for (const [action, times] of done) assert.equal(counts.get(action) ?? 0, times, `entries of ${action}`);
  assert.ok(stored_.length > 40);
  const everything = JSON.stringify(stored_);
  const page = JSON.stringify(shown);
  const planted: Array<[string, string]> = [...Object.entries(V), ["ingest token", ingest.token as string]];
  for (const [kind, value] of planted) assert.ok(!everything.includes(value), `an audit entry holds the ${kind}`);
  for (const [kind, value] of planted) assert.ok(!page.includes(value), `the Audit log page holds the ${kind}`);
  // Shape: every detail value is a name, key, count, size or flag; nothing long enough to be a sentence.
  for (const row of stored_) {
    for (const [field, value] of Object.entries(JSON.parse(row.detail) as Record<string, unknown>)) {
      assert.ok(value === null || ["string", "number", "boolean"].includes(typeof value), `${row.action}.${field} is a scalar`);
      if (typeof value === "string") assert.ok(value.length <= 120, `${row.action}.${field} is short (${value.length})`);
    }
  }
  // The tracker address keeps its origin only: the path and query a person typed are not logged.
  assert.deepEqual(stored_.filter((row) => row.action === "tracker.set").map((row) => JSON.parse(row.detail)), [{ kind: "gitlab", baseUrl: "https://tracker.example.test" }]);

  // TB-072: the downloads (CSV, JSON Lines) hold the same rows and none of the planted values; every row names the local actor.
  const csv = (await ok("GET", "/audit?format=csv")) as string;
  const jsonl = (await ok("GET", "/audit?format=jsonl")) as string;
  assert.equal(typeof csv, "string");
  assert.equal(jsonl.trimEnd().split("\n").length, stored_.length, "JSON Lines: one entry per row");
  for (const [kind, value] of planted) {
    assert.ok(!csv.includes(value), `the CSV holds the ${kind}`);
    assert.ok(!jsonl.includes(value), `the JSON Lines hold the ${kind}`);
  }
  const full = db.prepare("SELECT action, target, project_id, actor_kind, actor_id, actor_name FROM audit_log ORDER BY id").all() as Array<Record<string, string | null>>;
  for (const row of full) {
    assert.equal(row.actor_kind, "local", `actor of ${row.action}`);
    assert.equal(row.actor_id, null, `actor id of ${row.action}`);
  }
  assert.equal(full.find((row) => row.action === "project.create")!.actor_name, "", "no tester name yet");
  assert.equal(full.find((row) => row.action === "cycle.record")!.actor_name, "Test Person");
  assert.ok(full.filter((row) => row.action === "secret.resolve").every((row) => row.project_id === row.target && row.project_id !== null), "secret.resolve reads its project from the target");
  assert.ok(full.every((row) => !/^(case|cycle)\./.test(String(row.action)) || row.project_id !== null), "case and cycle rows carry their project");
});
