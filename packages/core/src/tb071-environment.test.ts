import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  compareRun,
  createEnvironment,
  createProject,
  createRun,
  createSuite,
  deleteEnvironment,
  environmentKey,
  getRun,
  ingestMeta,
  ingestResults,
  InputError,
  listRuns,
  openDb,
  prepareDataDir,
  previousRun,
  saveResults,
  updateRunStatus,
  type Db,
  type NewResult,
} from "./index.ts";

// TB-071 (ADR 0055): a run's environment key is COALESCE(environment_id, record.environment.id). Criterion 6 (comparison,
// incl. a deleted environment), criterion 7 (listRuns filter) and the all-or-nothing ingest of criteria 1-4, below the HTTP layer.

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb071-core-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  const project = createProject(db, { name: "P" });
  const suite = createSuite(db, project.id, { name: "UI", kind: "playwright" });
  const staging = createEnvironment(db, project.id, { name: "Staging", baseUrl: "https://staging.example.test" });
  const production = createEnvironment(db, project.id, { name: "Production", baseUrl: "https://shop.example.test", production: true });
  return { base, db, project, suite, staging, production };
}

const result = (caseId: string, status: "passed" | "failed"): NewResult => ({
  caseId, title: caseId, file: null, status, durationMs: 1, retries: 0, flaky: false, errorCode: status === "failed" ? "assertion-failed" : null, message: status === "failed" ? "boom" : null,
});

/** One ingested run; `environment` is an environment name, undefined for a run without one. */
const ingest = (db: Db, projectId: string, suiteId: string, label: string, environment: string | undefined, results: NewResult[]) =>
  ingestResults(db, projectId, { label, suiteId, environment, results });

const counts = (db: Db) => ({
  runs: (db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n,
  results: (db.prepare("SELECT COUNT(*) AS n FROM results").get() as { n: number }).n,
  audit: (db.prepare("SELECT COUNT(*) AS n FROM audit_log").get() as { n: number }).n,
});

test("AC6: Staging#2 names Staging#1 as previous and lists X as fixed, not Production#1", async () => {
  const { base, db, project, suite } = await setup();
  try {
    const s1 = ingest(db, project.id, suite.id, "S1", "Staging", [result("X", "failed")]);
    const p1 = ingest(db, project.id, suite.id, "P1", "Production", [result("X", "passed")]);
    const s2 = ingest(db, project.id, suite.id, "S2", "Staging", [result("X", "passed")]);
    assert.equal(previousRun(db, getRun(db, s2.id))?.id, s1.id);
    const diff = compareRun(db, s2.id);
    assert.equal(diff.previousRunId, s1.id);
    assert.deepEqual(diff.recovered.map((c) => c.caseId), ["X"]);
    // Production's only run has no earlier run of its own: Staging#1 is not its previous.
    assert.equal(compareRun(db, p1.id).previousRunId, null);
    assert.equal(compareRun(db, s1.id).previousRunId, null);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC6: runs without an environment compare only with runs without one, in both directions", async () => {
  const { base, db, project, suite } = await setup();
  try {
    const n1 = ingest(db, project.id, suite.id, "N1", undefined, [result("X", "failed")]);
    const s1 = ingest(db, project.id, suite.id, "S1", "Staging", [result("X", "passed")]);
    const n2 = ingest(db, project.id, suite.id, "N2", undefined, [result("X", "passed")]);
    const s2 = ingest(db, project.id, suite.id, "S2", "Staging", [result("X", "failed")]);
    assert.equal(compareRun(db, n2.id).previousRunId, n1.id, "a run without an environment skips the Staging run between");
    assert.deepEqual(compareRun(db, n2.id).recovered.map((c) => c.caseId), ["X"]);
    assert.equal(compareRun(db, s2.id).previousRunId, s1.id, "a Staging run does not fall back to a run without an environment");
    assert.equal(compareRun(db, s1.id).previousRunId, null, "the first Staging run has no previous, though N1 exists");
    assert.equal(compareRun(db, n1.id).previousRunId, null);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC6: after Staging is deleted, Staging#2 still compares with Staging#1 through the snapshot, never with runs that had no environment", async () => {
  const { base, db, project, suite, staging } = await setup();
  try {
    const n1 = ingest(db, project.id, suite.id, "N1", undefined, [result("X", "failed")]);
    const s1 = ingest(db, project.id, suite.id, "S1", "Staging", [result("X", "failed")]);
    const s2 = ingest(db, project.id, suite.id, "S2", "Staging", [result("X", "passed")]);
    deleteEnvironment(db, staging.id);
    const kept = getRun(db, s2.id);
    assert.equal(kept.environmentId, null, "environment_id is cleared by the delete (this is what makes the snapshot key necessary)");
    assert.equal(kept.record?.environment?.id, staging.id);
    assert.equal(compareRun(db, s2.id).previousRunId, s1.id);
    assert.deepEqual(compareRun(db, s2.id).recovered.map((c) => c.caseId), ["X"]);
    assert.notEqual(compareRun(db, s2.id).previousRunId, n1.id);
    // A run without an environment made after the delete does not pick up Staging's runs either.
    const n2 = ingest(db, project.id, suite.id, "N2", undefined, [result("X", "passed")]);
    assert.equal(compareRun(db, n2.id).previousRunId, n1.id);
    // Staging created again is a new environment with a new id: it starts its own comparison line.
    createEnvironment(db, project.id, { name: "Staging", baseUrl: "https://staging.example.test" });
    const s3 = ingest(db, project.id, suite.id, "S3", "Staging", [result("X", "failed")]);
    assert.equal(compareRun(db, s3.id).previousRunId, null);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC6: firstTimeFailures looks only at earlier runs of the same environment key", async () => {
  const { base, db, project, suite, staging } = await setup();
  try {
    ingest(db, project.id, suite.id, "P1", "Production", [result("Y", "failed")]);
    ingest(db, project.id, suite.id, "N1", undefined, [result("Z", "failed")]);
    ingest(db, project.id, suite.id, "S1", "Staging", [result("X", "failed"), result("Y", "passed"), result("Z", "passed")]);
    const s2 = ingest(db, project.id, suite.id, "S2", "Staging", [result("X", "failed"), result("Y", "failed"), result("Z", "failed")]);
    // X failed on Staging before; Y failed before only on Production, Z only without an environment.
    assert.deepEqual(compareRun(db, s2.id).firstTimeFailures.map((c) => c.caseId).sort(), ["Y", "Z"]);
    deleteEnvironment(db, staging.id);
    assert.deepEqual(compareRun(db, s2.id).firstTimeFailures.map((c) => c.caseId).sort(), ["Y", "Z"], "the same after the delete");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC6: a native run keyed by environment_id and one keyed only by its snapshot compare with each other", async () => {
  const { base, db, project, suite, staging } = await setup();
  try {
    const finish = (record: boolean) => {
      const run = createRun(db, {
        projectId: project.id, suiteId: suite.id, label: "native", environmentId: record ? null : staging.id,
        record: { environment: { id: staging.id, name: staging.name, baseUrl: staging.baseUrl, production: false }, appVersion: null, testCommit: null, notFound: [] },
      });
      updateRunStatus(db, run.id, "running");
      saveResults(db, run.id, [result("X", "passed")]);
      updateRunStatus(db, run.id, "passed");
      return run;
    };
    const live = finish(false);
    const orphan = finish(true);
    assert.equal(compareRun(db, orphan.id).previousRunId, live.id);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC7: listRuns filters by key; a deleted environment's id still matches; null matches only runs that never had one; totals follow", async () => {
  const { base, db, project, suite, staging, production } = await setup();
  try {
    const s1 = ingest(db, project.id, suite.id, "S1", "Staging", [result("X", "passed")]);
    const s2 = ingest(db, project.id, suite.id, "S2", "Staging", [result("X", "passed")]);
    const p1 = ingest(db, project.id, suite.id, "P1", "Production", [result("X", "passed")]);
    const n1 = ingest(db, project.id, suite.id, "N1", undefined, [result("X", "passed")]);
    const ids = (filters: Parameters<typeof listRuns>[1]) => listRuns(db, { projectId: project.id, ...filters }).items.map((item) => item.id).sort();
    assert.deepEqual(ids({ environmentId: staging.id }), [s1.id, s2.id].sort());
    assert.deepEqual(ids({ environmentId: production.id }), [p1.id]);
    assert.deepEqual(ids({ environmentId: null }), [n1.id]);
    assert.equal(listRuns(db, { projectId: project.id }).total, 4, "no filter: every run");
    const page = listRuns(db, { projectId: project.id, environmentId: staging.id, limit: 1, offset: 1 });
    assert.deepEqual([page.total, page.items.length], [2, 1], "total counts the filtered rows, not the page");
    assert.equal(listRuns(db, { projectId: project.id, environmentId: "00000000-0000-4000-8000-000000000000" }).total, 0);

    deleteEnvironment(db, staging.id);
    assert.deepEqual(ids({ environmentId: staging.id }), [s1.id, s2.id].sort(), "the snapshot keeps the deleted environment's runs findable");
    assert.deepEqual(ids({ environmentId: null }), [n1.id], "runs of a deleted environment are not 'no environment'");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC1, AC3: ingest stores environment_id and a record of the environment snapshot, app version and commit (lower-cased)", async () => {
  const { base, db, project, suite, production } = await setup();
  try {
    const sha = "ABCDEF0123456789ABCDEF0123456789ABCDEF01";
    const run = ingestResults(db, project.id, { label: "CI", suiteId: suite.id, environment: "Production", appVersion: "2.4.0-rc.1", commit: sha, results: [result("X", "passed")] });
    const stored = getRun(db, run.id);
    assert.equal(stored.environmentId, production.id);
    assert.deepEqual(stored.record, {
      environment: { id: production.id, name: "Production", baseUrl: production.baseUrl, production: true },
      appVersion: { version: "2.4.0-rc.1", commit: null },
      testCommit: { sha: sha.toLowerCase(), dirty: null },
      notFound: [],
    });
    const long = ingestResults(db, project.id, { label: "CI", commit: "a".repeat(64), appVersion: "v".repeat(80), results: [] });
    assert.deepEqual([getRun(db, long.id).record?.testCommit, getRun(db, long.id).record?.environment], [{ sha: "a".repeat(64), dirty: null }, null], "64 hex and 80 characters are accepted, an environment is not required");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC4: ingest without the three values stores environment_id null and record null", async () => {
  const { base, db, project, suite } = await setup();
  try {
    const run = ingestResults(db, project.id, { label: "CI", suiteId: suite.id, results: [result("X", "passed")] });
    const stored = getRun(db, run.id);
    assert.deepEqual([stored.environmentId, stored.record], [null, null]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC2, AC3: a refused ingest stores no run, no results and no audit row; another project's environment answers like a missing one", async () => {
  const { base, db, project, suite } = await setup();
  try {
    const other = createProject(db, { name: "Other" });
    createEnvironment(db, other.id, { name: "Elsewhere", baseUrl: "https://elsewhere.example.test" });
    const before = counts(db);
    const refuse = (field: string, code: string, input: { environment?: string; appVersion?: string; commit?: string }) =>
      assert.throws(
        () => ingestResults(db, project.id, { label: "CI", suiteId: suite.id, ...input, results: [result("X", "passed")] }),
        (error: unknown) => error instanceof InputError && error.field === field && error.code === code,
        JSON.stringify(input),
      );
    refuse("environment", "unknown", { environment: "Nope" });
    refuse("environment", "unknown", { environment: "Elsewhere" });
    refuse("environment", "unknown", { environment: "staging" }); // exact, case-sensitive
    refuse("appVersion", "invalid", { appVersion: "v".repeat(81) });
    refuse("appVersion", "invalid", { appVersion: "1.0\u0007" });
    refuse("appVersion", "invalid", { appVersion: "" });
    for (const commit of ["a".repeat(39), "a".repeat(41), "a".repeat(63), "a".repeat(65), "g".repeat(40)]) refuse("commit", "invalid", { commit });
    // A valid environment with an invalid commit stores nothing either.
    refuse("commit", "invalid", { environment: "Staging", commit: "xyz" });
    assert.deepEqual(counts(db), before);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

// Round 2: deleting an environment keeps the key of runs that had no record; appVersion refuses Unicode format characters.

const finished = (db: Db, input: Parameters<typeof createRun>[1], status: "passed" | "failed" = "passed") => {
  const run = createRun(db, input);
  updateRunStatus(db, run.id, "running");
  saveResults(db, run.id, [result("X", status)]);
  updateRunStatus(db, run.id, status);
  return run;
};

test("AC6, AC7: deleting an environment snapshots a record onto a record-less run, so its key, comparison and list filter survive", async () => {
  const { base, db, project, suite, staging } = await setup();
  try {
    const first = finished(db, { projectId: project.id, suiteId: suite.id, label: "A", environmentId: staging.id }, "failed");
    const second = finished(db, { projectId: project.id, suiteId: suite.id, label: "B", environmentId: staging.id });
    const plain = finished(db, { projectId: project.id, suiteId: suite.id, label: "N" });
    assert.equal(getRun(db, second.id).record, null, "the fixture has an environment_id and no record");
    deleteEnvironment(db, staging.id);
    const kept = getRun(db, second.id);
    assert.equal(kept.environmentId, null);
    assert.deepEqual(kept.record?.environment, { id: staging.id, name: "Staging", baseUrl: staging.baseUrl, production: false });
    assert.equal(environmentKey(kept), staging.id);
    assert.equal(previousRun(db, kept)?.id, first.id);
    assert.deepEqual(compareRun(db, second.id).recovered.map((c) => c.caseId), ["X"]);
    const ids = (environmentId: string | null) => listRuns(db, { projectId: project.id, environmentId }).items.map((item) => item.id).sort();
    assert.deepEqual(ids(staging.id), [first.id, second.id].sort());
    assert.deepEqual(ids(null), [plain.id]);
    assert.equal(environmentKey(getRun(db, plain.id)), null);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC6: deleting an environment leaves a run that already has a record unchanged", async () => {
  const { base, db, project, suite, staging } = await setup();
  try {
    const run = ingest(db, project.id, suite.id, "S1", "Staging", [result("X", "passed")]);
    const before = JSON.stringify(getRun(db, run.id).record);
    deleteEnvironment(db, staging.id);
    assert.equal(JSON.stringify(getRun(db, run.id).record), before);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC6: a delete that fails rolls the record update back and leaves the environment and its runs as they were", async () => {
  const { base, db, project, suite, staging } = await setup();
  try {
    const run = finished(db, { projectId: project.id, suiteId: suite.id, label: "A", environmentId: staging.id });
    const before = counts(db);
    db.exec("CREATE TEMP TRIGGER tb071_refuse BEFORE DELETE ON environments BEGIN SELECT RAISE(ABORT, 'refused'); END");
    assert.throws(() => deleteEnvironment(db, staging.id), /refused/);
    db.exec("DROP TRIGGER tb071_refuse");
    const kept = getRun(db, run.id);
    assert.deepEqual([kept.environmentId, kept.record], [staging.id, null]);
    assert.deepEqual(counts(db), before, "no audit row either");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC3: appVersion with Unicode format characters (right-to-left override, zero-width space, byte order mark) is invalid and stores nothing", async () => {
  const { base, db, project } = await setup();
  try {
    const before = counts(db);
    for (const appVersion of ["1.0\u202E", "1\u200B.0", "1\uFEFF.0"])
      assert.throws(
        () => ingestMeta(db, project.id, { label: "CI", appVersion }),
        (error: unknown) => error instanceof InputError && error.field === "appVersion" && error.code === "invalid",
        JSON.stringify(appVersion),
      );
    assert.throws(() => ingestResults(db, project.id, { label: "CI", appVersion: "1.0\u202E", results: [result("X", "passed")] }), (error: unknown) => error instanceof InputError && error.field === "appVersion");
    assert.deepEqual(counts(db), before);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
