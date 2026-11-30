import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { caseTemplate, useTestDeadline } from "@test-bench/cases";
import { openDb, prepareDataDir, type Db } from "@test-bench/core";
import { findBrowser } from "@test-bench/reports";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

function managers(db: Db, vault: Vault, dataDir: string) {
  const runs = new RunManager(db, vault, dataDir);
  return { runs, agent: new AgentManager(db, vault, runs, dataDir) };
}

let base: string;
let db: Db;
let vault: Vault;
let port: number;
let token: string;
let server: Server;
let tracker: Server;
let trackerPort: number;
const trackerCalls: Array<{ headers: Record<string, unknown>; body: string }> = [];

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

function call(
  method: string,
  path: string,
  options: { json?: unknown; binary?: Buffer; headers?: Record<string, string>; session?: boolean; origin?: string | null } = {},
): Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }> {
  const origin = `http://127.0.0.1:${port}`;
  const body = options.binary ?? (options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json)));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    ...(method !== "GET" && options.origin !== null ? { Origin: options.origin ?? origin } : {}),
    ...(options.binary ? { "Content-Type": "application/octet-stream" } : options.json !== undefined ? { "Content-Type": "application/json" } : {}),
    ...(options.session === false ? {} : { Cookie: `test_bench_session=${token}` }),
    ...options.headers,
  };
  return new Promise((resolve, reject) => {
    // agent: false, as the idle keep-alive sockets close after 5 s and a slow seed would reuse a dead one.
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

const json = async (method: string, path: string, value?: unknown) => {
  const reply = await call(method, path, { json: value });
  return { status: reply.status, body: reply.body.length ? JSON.parse(reply.body.toString("utf8")) : null };
};

useTestDeadline();

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-mgmt-api-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  vault = Vault.open(db, new MemoryProvider());
  port = await freePort();
  const bench = createBenchServer({ db, vault, ...managers(db, vault, dataDir), dataDir, version: "test", port });
  token = bench.token;
  server = bench.server;
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  // A stand-in for GitLab's issue API.
  tracker = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      trackerCalls.push({ headers: req.headers, body });
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ iid: 42, web_url: "https://gitlab.example.test/team/app/-/issues/42" }));
    });
  });
  trackerPort = await freePort();
  await new Promise<void>((done) => tracker.listen(trackerPort, "127.0.0.1", done));
});

after(async () => {
  await new Promise((done) => server.close(done));
  await new Promise((done) => tracker.close(done));
  db.close();
  await rm(base, { recursive: true, force: true });
});

test("case repository: create, version, import a template upload and export", async () => {
  const project = (await json("POST", "/api/v1/projects", { name: "Cases" })).body;
  await json("POST", `/api/v1/projects/${project.id}/requirements`, { key: "FRD-1", title: "Sign in" });
  const created = await json("POST", `/api/v1/projects/${project.id}/cases`, {
    key: "AUTH-02",
    title: "Sign out",
    steps: [{ action: "Press sign out", expected: "The sign-in page opens" }],
    requirementKeys: ["FRD-1"],
  });
  assert.equal(created.status, 201);
  assert.equal((await json("PATCH", `/api/v1/cases/${created.body.id}`, { title: "Sign out everywhere" })).body.version, 2);
  assert.equal((await json("GET", `/api/v1/cases/${created.body.id}/versions`)).body.length, 2);

  const upload = await call("POST", `/api/v1/projects/${project.id}/cases/import?format=xlsx`, {
    binary: (await caseTemplate("xlsx")).buffer,
  });
  assert.deepEqual(JSON.parse(upload.body.toString("utf8")), { created: 1, updated: 0, unchanged: 0 });
  const bad = await call("POST", `/api/v1/projects/${project.id}/cases/import?format=json`, { binary: Buffer.from("{}") });
  assert.equal(bad.status, 400);
  assert.equal(JSON.parse(bad.body.toString("utf8")).error, "import-case-invalid");

  const exported = await call("GET", `/api/v1/projects/${project.id}/cases/export?format=csv`);
  assert.equal(exported.status, 200);
  assert.match(String(exported.headers["content-disposition"]), /attachment; filename="Cases-cases-\d{4}-\d{2}-\d{2}\.csv"/);
  // The specification as HTML and Word; templates only in importable formats.
  const spec = await call("GET", `/api/v1/projects/${project.id}/cases/export?format=html&style=formal`);
  assert.equal(spec.headers["content-type"], "text/html; charset=utf-8");
  assert.match(spec.body.toString("utf8"), /Test specification[\s\S]*LOGIN-01/);
  assert.equal((await call("GET", `/api/v1/projects/${project.id}/cases/export?format=docx`)).body.subarray(0, 2).toString(), "PK");
  assert.equal((await call("GET", `/api/v1/case-template?format=pdf`)).status, 400);
  assert.match(exported.body.toString("utf8"), /LOGIN-01/);

  const matrix = (await json("GET", `/api/v1/projects/${project.id}/traceability`)).body;
  assert.equal(matrix.requirements[0].cases[0].key, "AUTH-02");
});

test("manual cycle: record results in bulk, close it and export its report", async () => {
  const project = (await json("POST", "/api/v1/projects", { name: "Manual" })).body;
  for (const key of ["M01", "M02", "M03"])
    await json("POST", `/api/v1/projects/${project.id}/cases`, { key, title: key, steps: [{ action: "Do", expected: "Done" }] });
  const cycle = (await json("POST", `/api/v1/projects/${project.id}/cycles`, { name: "Sprint 1", tester: "QC" })).body;
  const detail = (await json("GET", `/api/v1/cycles/${cycle.id}`)).body;
  assert.equal(detail.items.length, 3);
  const results = detail.items.map((item: { caseId: string }) => ({ caseId: item.caseId, status: "passed" }));
  results[1].status = "blocked";
  assert.equal((await json("POST", `/api/v1/cycles/${cycle.id}/results`, { results })).body.counts.blocked, 1);
  await json("POST", `/api/v1/cycles/${cycle.id}/close`);
  assert.equal((await json("POST", `/api/v1/cycles/${cycle.id}/results`, { results })).status, 400);
  const report = await call("GET", `/api/v1/cycles/${cycle.id}/report?format=xlsx`);
  assert.equal(report.status, 200);
  assert.ok(report.body.length > 1000);
});

test("TB-049: deleting a case a cycle holds answers 409 case-in-cycle and keeps its results; a free case deletes", async () => {
  const project = (await json("POST", "/api/v1/projects", { name: "Keep results" })).body;
  const made = async (key: string) => (await json("POST", `/api/v1/projects/${project.id}/cases`, { key, title: key, steps: [{ action: "a", expected: "b" }] })).body;
  const [run, planned, free] = [await made("K01"), await made("K02"), await made("K03")];
  const cycle = (await json("POST", `/api/v1/projects/${project.id}/cycles`, { name: "C", caseIds: [run.id, planned.id] })).body;
  await json("POST", `/api/v1/cycles/${cycle.id}/results`, { results: [{ caseId: run.id, status: "passed" }] });
  for (const item of [run, planned]) {
    const refused = await json("DELETE", `/api/v1/cases/${item.id}`);
    assert.deepEqual([refused.status, refused.body], [409, { error: "case-in-cycle" }]);
    assert.equal((await json("GET", `/api/v1/cases/${item.id}`)).status, 200);
  }
  const detail = (await json("GET", `/api/v1/cycles/${cycle.id}`)).body;
  assert.equal(detail.counts.passed, 1, "the result survived");
  assert.equal((await json("DELETE", `/api/v1/cases/${free.id}`)).status, 204);
});

test("defects open in the configured tracker with the vault token and are linked", async () => {
  const project = (await json("POST", "/api/v1/projects", { name: "Tracked" })).body;
  assert.equal((await json("POST", `/api/v1/projects/${project.id}/defects/create`, { title: "x" })).body.error, "tracker-not-configured");
  assert.equal(
    (await json("PUT", `/api/v1/projects/${project.id}/tracker`, { kind: "gitlab", baseUrl: "http://gitlab.example.test", projectKey: "team/app", tokenSecret: "GITLAB_TOKEN" })).body.error,
    "https-required",
  );
  await json("PUT", `/api/v1/projects/${project.id}/secrets`, { name: "GITLAB_TOKEN", value: "glpat-canary-do-not-leak" });
  // Point the tracker at the local stand-in (the API only accepts https).
  db.prepare("INSERT INTO trackers (project_id, kind, base_url, project_key, token_secret) VALUES (?, 'gitlab', ?, 'team/app', 'GITLAB_TOKEN')").run(
    project.id,
    `http://127.0.0.1:${trackerPort}`,
  );
  const defect = await json("POST", `/api/v1/projects/${project.id}/defects/create`, {
    title: "L01 fails on sign-in",
    description: "Run RUN-1, case L01",
    caseKey: "L01",
  });
  assert.equal(defect.status, 201);
  assert.equal(defect.body.key, "team/app#42");
  assert.equal(trackerCalls.at(-1)!.headers["private-token"], "glpat-canary-do-not-leak");
  assert.ok(!JSON.stringify(defect.body).includes("canary"));
  assert.equal((await json("GET", `/api/v1/projects/${project.id}/defects?caseKey=L01`)).body.length, 1);
  // A bad link is refused before the tracker sees anything, so retries do not pile up orphan issues.
  const calls = trackerCalls.length;
  assert.equal((await json("POST", `/api/v1/projects/${project.id}/defects/create`, { title: "x", caseKey: "L".repeat(61) })).status, 400);
  assert.equal((await json("POST", `/api/v1/projects/${project.id}/defects/create`, { title: "x", runId: "RUN-20260101T000000Z-DEADBEEF" })).status, 404);
  assert.equal(trackerCalls.length, calls);
});

test("CI ingest needs a project token; browsers from other origins stay blocked", async () => {
  const project = (await json("POST", "/api/v1/projects", { name: "CI" })).body;
  const { token: ingest } = (await json("POST", `/api/v1/projects/${project.id}/ingest-tokens`, { name: "GitLab" })).body;
  const junit = Buffer.from('<testsuite><testcase name="A01 ok" time="0.1"/><testcase name="A02 bad"><failure message="no"/></testcase></testsuite>');
  const upload = (headers: Record<string, string>, origin: string | null = null) =>
    call("POST", "/api/v1/ingest?label=Pipeline%20123", { binary: junit, session: false, origin, headers });
  const ok = await upload({ Authorization: "Bearer " + ingest });
  assert.equal(ok.status, 201);
  const run = JSON.parse(ok.body.toString("utf8"));
  assert.deepEqual([run.format, run.total, run.failed], ["junit", 2, 1]);
  assert.equal((await upload({ Authorization: "Bearer tbi_" + "x".repeat(32) })).status, 401);
  assert.equal((await upload({ Authorization: "Bearer " + ingest }, "http://evil.test")).status, 403);
  assert.equal((await upload({})).status, 401, "no token: token-invalid, not an origin refusal (TB-083c)");
  const saved = (await json("GET", `/api/v1/runs/${run.id}`)).body;
  assert.equal(saved.source, "ingest");
  assert.equal(saved.label, "Pipeline 123");
});

test("quarantine turns a failing run's gate green and compare lists the failures", async () => {
  const project = (await json("POST", "/api/v1/projects", { name: "Gate" })).body;
  const { token: ingest } = (await json("POST", `/api/v1/projects/${project.id}/ingest-tokens`, { name: "CI" })).body;
  const reply = await call("POST", "/api/v1/ingest", {
    binary: Buffer.from('<testsuite><testcase name="Q01 flaky"><failure message="timeout"/></testcase></testsuite>'),
    session: false,
    origin: null,
    headers: { Authorization: "Bearer " + ingest },
  });
  const runId = JSON.parse(reply.body.toString("utf8")).id;
  assert.equal((await json("GET", `/api/v1/runs/${runId}/gate`)).body.passed, false);
  await json("PUT", `/api/v1/projects/${project.id}/quarantine`, { caseKey: "Q01", reason: "Flaky", owner: "QA", days: 3 });
  assert.equal((await json("GET", `/api/v1/runs/${runId}/gate`)).body.passed, true);
  assert.equal((await json("GET", `/api/v1/runs/${runId}/compare`)).body.groups[0].cases[0].caseId, "Q01");
  // Reports: HTML in each layout, formats each kind offers, a clear answer when no browser can print a PDF.
  const html = await call("GET", `/api/v1/runs/${runId}/report?format=html`);
  assert.equal(html.headers["content-type"], "text/html; charset=utf-8");
  assert.match(html.body.toString("utf8"), /Test run report[\s\S]*Q01/);
  assert.doesNotMatch(html.body.toString("utf8"), /<script/i);
  for (const style of ["executive", "formal", "analysis"]) assert.equal((await call("GET", `/api/v1/runs/${runId}/report?format=html&style=${style}`)).status, 200);
  assert.equal((await call("GET", `/api/v1/runs/${runId}/report?format=docx`)).status, 400, "a run report has no Word version");
  assert.equal((await call("GET", `/api/v1/runs/${runId}/report?format=html&style=fancy`)).status, 400);
  assert.equal((await call("GET", `/api/v1/runs/${runId}/report?format=html&release=${"x".repeat(81)}`)).status, 400);
  const gate = await call("GET", `/api/v1/projects/${project.id}/reports/gate?format=html&release=2.4.0&author=QA`);
  assert.match(gate.body.toString("utf8"), /Release readiness report[\s\S]*2\.4\.0/);
  assert.equal((await call("GET", `/api/v1/projects/${project.id}/reports/gate?format=docx`)).body.subarray(0, 2).toString(), "PK");
  assert.equal((await call("GET", `/api/v1/projects/${project.id}/reports/summary?format=html&from=2020-01-01&to=2999-01-01`)).status, 200);
  assert.equal((await call("GET", `/api/v1/projects/${project.id}/reports/summary?format=html&from=yesterday`)).status, 400);
  const pdf = await call("GET", `/api/v1/runs/${runId}/report?format=pdf`);
  if (await findBrowser()) assert.equal(pdf.headers["content-type"], "application/pdf", pdf.body.toString("utf8").slice(0, 200));
  else assert.equal(JSON.parse(pdf.body.toString("utf8")).error, "pdf-browser-missing");
});

test("dashboard, catalog, search and live routes; run filters and run options are validated", async () => {
  const project = (await json("POST", "/api/v1/projects", { name: "Routes" })).body;
  const suite = (await json("POST", `/api/v1/projects/${project.id}/suites`, { name: "Unit", kind: "vitest" })).body;
  const { token: ingest } = (await json("POST", `/api/v1/projects/${project.id}/ingest-tokens`, { name: "CI" })).body;
  await call("POST", "/api/v1/ingest?label=Nightly", {
    binary: Buffer.from('<testsuite><testcase name="R01 ok" time="1"/><testcase name="R02 bad"><failure message="Timeout 5000ms"/></testcase></testsuite>'),
    session: false,
    origin: null,
    headers: { Authorization: "Bearer " + ingest },
  });

  const summary = (await json("GET", `/api/v1/projects/${project.id}/summary`)).body;
  assert.equal(summary.views.failing, 1);
  assert.deepEqual(Object.keys((await json("GET", `/api/v1/projects/${project.id}/dashboard`)).body).sort(), ["attention", "counts", "qc", "recent", "requirements", "suites"]);
  assert.deepEqual((await json("GET", `/api/v1/projects/${project.id}/catalog?view=failing`)).body.map((e: { key: string }) => e.key), ["R02"]);
  assert.equal((await json("GET", `/api/v1/projects/${project.id}/catalog?view=nonsense`)).status, 400);
  assert.equal((await json("GET", `/api/v1/projects/${project.id}/search?q=timeout`)).body.errors.length, 1);
  assert.deepEqual((await json("GET", "/api/v1/live")).body, { active: null, queued: [] });

  // Runs: date range and flaky filter; a bad date is refused, not ignored.
  assert.equal((await json("GET", `/api/v1/runs?projectId=${project.id}&from=2000-01-01`)).body.total, 1);
  assert.equal((await json("GET", `/api/v1/runs?projectId=${project.id}&to=2000-01-01`)).body.total, 0);
  assert.equal((await json("GET", `/api/v1/runs?projectId=${project.id}&status=flaky`)).body.total, 0);
  assert.equal((await json("GET", `/api/v1/runs?projectId=${project.id}&from=yesterday`)).status, 400);

  // Run plan options and single cases are checked before anything is queued.
  const refused = async (body: unknown, field: string, code: string) => {
    const reply = await json("POST", `/api/v1/suites/${suite.id}/runs`, body);
    assert.deepEqual([reply.status, reply.body.field, reply.body.error], [400, field, code], JSON.stringify(body));
  };
  await refused({ workers: 0 }, "workers", "invalid");
  await refused({ retries: 9 }, "retries", "invalid");
  await refused({ caseIds: ["R01"] }, "run", "rerun-not-supported");
});
