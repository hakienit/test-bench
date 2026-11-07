import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  createCase,
  createEnvironment,
  createProject,
  createRun,
  type Db,
  getRun,
  InputError,
  latestAutomatedResult,
  listAudit,
  listResults,
  NotFoundError,
  openDb,
  prepareDataDir,
  type RunRecord,
  saveResults,
  setRunRecord,
  updateEnvironment,
  updateRunStatus,
} from "./index.ts";

let base: string;
let db: Db;
let projectId: string;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-run-record-"));
  db = openDb(await prepareDataDir(join(base, "data")));
  projectId = createProject(db, { name: "Record" }).id;
});

after(async () => {
  db.close();
  await rm(base, { recursive: true, force: true });
});

const refused = (work: () => unknown, field: string, code: string) =>
  assert.throws(work, (error: unknown) => error instanceof InputError && error.field === field && error.code === code);

test("TB-052 AC4: production and the version URL are stored and audited; a partial update keeps them; null clears the URL", () => {
  const created = createEnvironment(db, projectId, {
    name: "prod",
    baseUrl: "https://app.example.test",
    allowedOrigins: ["https://status.example.test"],
    production: true,
    versionUrl: "https://status.example.test/version",
  });
  assert.deepEqual([created.production, created.versionUrl], [true, "https://status.example.test/version"]);
  assert.deepEqual(createEnvironment(db, projectId, { name: "dev", baseUrl: "https://dev.example.test" }).production, false);
  const renamed = updateEnvironment(db, created.id, { name: "prod-eu" });
  assert.deepEqual([renamed.production, renamed.versionUrl], [true, "https://status.example.test/version"]);
  const cleared = updateEnvironment(db, created.id, { production: false, versionUrl: null });
  assert.deepEqual([cleared.production, cleared.versionUrl], [false, null]);
  const entries = listAudit(db, 10).filter((entry) => entry.target === created.id);
  assert.deepEqual(entries.map((entry) => [entry.action, entry.detail.production]), [["environment.update", false], ["environment.update", true], ["environment.create", true]]);
});

test("TB-052: production must be a boolean; the version URL an http(s) URL of 2000 characters at most on an allowed origin", () => {
  const input = { name: "edge", baseUrl: "https://edge.example.test" };
  refused(() => createEnvironment(db, projectId, { ...input, production: "yes" }), "production", "invalid");
  refused(() => createEnvironment(db, projectId, { ...input, production: 1 }), "production", "invalid");
  refused(() => createEnvironment(db, projectId, { ...input, versionUrl: "ftp://edge.example.test/v" }), "versionUrl", "invalid");
  refused(() => createEnvironment(db, projectId, { ...input, versionUrl: 42 }), "versionUrl", "invalid");
  refused(() => createEnvironment(db, projectId, { ...input, versionUrl: "https://edge.example.test/" + "a".repeat(1975) }), "versionUrl", "invalid");
  // The base URL's own origin is allowed, so its version URL is accepted at 2000 characters.
  const long = "https://edge.example.test/" + "a".repeat(1974);
  assert.equal(long.length, 2000);
  const edge = createEnvironment(db, projectId, { ...input, versionUrl: long });
  assert.equal(edge.versionUrl, long);
  refused(() => createEnvironment(db, projectId, { name: "other", baseUrl: "https://a.example.test", versionUrl: "https://b.example.test/v" }), "versionUrl", "origin-not-allowed");
  // Removing the origin the version URL uses is refused, checked after the merge.
  const two = createEnvironment(db, projectId, { name: "two", baseUrl: "https://a.example.test", allowedOrigins: ["https://b.example.test"], versionUrl: "https://b.example.test/v" });
  refused(() => updateEnvironment(db, two.id, { allowedOrigins: [] }), "versionUrl", "origin-not-allowed");
  assert.deepEqual(updateEnvironment(db, two.id, { allowedOrigins: [], versionUrl: null }).allowedOrigins, ["https://a.example.test"]);
});

test("TB-052 AC20, AC25: the run record and result steps round-trip as JSON; results without them read null", () => {
  const record: RunRecord = {
    environment: { id: "e1", name: "staging", baseUrl: "https://staging.example.test/", production: false },
    appVersion: { version: "1.4.2", commit: null },
    testCommit: { sha: "a".repeat(40), dirty: true },
    notFound: ["K2", "K9"],
  };
  const run = createRun(db, { projectId, suiteId: null, label: "Recorded", record: { ...record, appVersion: null, testCommit: null } });
  assert.deepEqual(getRun(db, run.id).record, { ...record, appVersion: null, testCommit: null });
  setRunRecord(db, run.id, record);
  assert.deepEqual(getRun(db, run.id).record, record);
  assert.equal(createRun(db, { projectId, suiteId: null, label: "Plain" }).record, null);

  const steps = [
    { number: 1, title: "Open the page", status: "passed" as const, durationMs: 12 },
    { number: 2, title: "Save", status: "failed" as const, durationMs: 30, error: "Expected Saved" },
  ];
  const plain = { file: null, durationMs: 1, retries: 0, flaky: false, errorCode: null, message: null };
  saveResults(db, run.id, [
    { ...plain, caseId: "K1", title: "K1 saves", status: "failed", caseKey: "K1", caseVersion: 3, steps },
    { ...plain, caseId: "K3", title: "K3 no steps", status: "passed", caseKey: "K3", caseVersion: null, steps: [] },
    { ...plain, caseId: "unit", title: "unit", status: "passed" },
  ]);
  const read = listResults(db, run.id).items.map((item) => [item.caseId, item.caseKey, item.caseVersion, item.steps]);
  assert.deepEqual(read, [["K1", "K1", 3, steps], ["K3", "K3", null, []], ["unit", null, null, null]]);
});

test("TB-052 AC26: the case page's result is the newest finished run of its project with steps for the key", () => {
  const project = createProject(db, { name: "Mapping" });
  const other = createProject(db, { name: "Other" });
  const item = createCase(db, project.id, { key: "MAP01", title: "Maps" });
  createCase(db, other.id, { key: "MAP01", title: "Same key elsewhere" });
  const plain = { file: null, durationMs: 1, retries: 0, flaky: false, errorCode: null, message: null };
  const step = (number: number) => [{ number, title: "Step " + number, status: "passed" as const, durationMs: 1 }];
  const finished = (projectId: string, label: string, createdAt: string, result: Record<string, unknown>, environment: string | null = null) => {
    const run = createRun(db, {
      projectId,
      suiteId: null,
      label,
      createdAt,
      record: { environment: environment ? { id: "e", name: environment, baseUrl: "https://x.test/", production: false } : null, appVersion: null, testCommit: null, notFound: [] },
    });
    saveResults(db, run.id, [{ ...plain, caseId: "MAP01", title: "MAP01", status: "passed", caseKey: "MAP01", caseVersion: 1, ...result }]);
    updateRunStatus(db, run.id, "passed");
    return run;
  };
  assert.equal(latestAutomatedResult(db, item.id), null);
  const older = finished(project.id, "Older", "2026-11-01T00:00:00.000Z", { steps: step(1), status: "failed" }, "staging");
  // Newer but not usable: no steps, empty steps, another project, still running.
  finished(project.id, "No steps", "2026-11-02T00:00:00.000Z", { steps: null });
  finished(project.id, "Empty steps", "2026-11-03T00:00:00.000Z", { steps: [] });
  finished(other.id, "Other project", "2026-11-04T00:00:00.000Z", { steps: step(9) });
  const running = createRun(db, { projectId: project.id, suiteId: null, label: "Running", createdAt: "2026-11-05T00:00:00.000Z" });
  saveResults(db, running.id, [{ ...plain, caseId: "MAP01", title: "MAP01", status: "passed", caseKey: "MAP01", caseVersion: 1, steps: step(5) }]);
  const found = latestAutomatedResult(db, item.id)!;
  assert.deepEqual(
    { ...found, finishedAt: typeof found.finishedAt },
    { runId: older.id, runLabel: "Older", finishedAt: "string", environment: "staging", status: "failed", caseVersion: 1, steps: step(1) },
  );
  const newest = finished(project.id, "Newest", "2026-11-06T00:00:00.000Z", { steps: step(2), caseVersion: 2 });
  assert.deepEqual([latestAutomatedResult(db, item.id)!.runId, latestAutomatedResult(db, item.id)!.environment, latestAutomatedResult(db, item.id)!.caseVersion], [newest.id, null, 2]);
  assert.throws(() => latestAutomatedResult(db, "00000000-0000-0000-0000-000000000000"), NotFoundError);
});

test("TB-052: the case page's lookup searches results by case key through its index", () => {
  const plan = db
    .prepare(
      `EXPLAIN QUERY PLAN SELECT r.run_id FROM results r JOIN runs ON runs.id = r.run_id
        WHERE r.case_key = ? AND runs.project_id = ? AND runs.finished_at IS NOT NULL AND r.steps IS NOT NULL AND r.steps <> '[]'
        ORDER BY runs.created_at DESC, runs.rowid DESC, r.seq LIMIT 1`,
    )
    .all("K", "p") as Array<{ detail: string }>;
  assert.ok(plan.some((row) => /SEARCH r USING INDEX results_case_key/.test(row.detail)), JSON.stringify(plan));
});
