import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ConflictError,
  createEnvironment,
  createPlan,
  createProject,
  createSuite,
  enableNotifications,
  getRun,
  ingestMeta,
  ingestResults,
  InputError,
  searchAudit,
  mergeResults,
  type NewResult,
  openDb,
  prepareDataDir,
  RUN_KEY_LIMITS,
  runUploads,
  transaction,
  type Db,
} from "./index.ts";

// TB-083c (ADR 0067): uploads with one run key merge into one ingested run of the project, below the HTTP layer.

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb083c-run-keys-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  const db = openDb(dataDir);
  const project = createProject(db, { name: "P" });
  const other = createProject(db, { name: "Q" });
  const suite = createSuite(db, project.id, { name: "UI", kind: "playwright" });
  const suite2 = createSuite(db, project.id, { name: "API", kind: "playwright" });
  createEnvironment(db, project.id, { name: "Staging", baseUrl: "https://staging.example.test" });
  createEnvironment(db, project.id, { name: "Production", baseUrl: "https://shop.example.test", production: true });
  return { base, dataDir, db, project, other, suite, suite2, close: () => (db.close(), rm(base, { recursive: true, force: true })) };
}

const r = (caseId: string, status: NewResult["status"], extra: Partial<NewResult> = {}): NewResult => ({
  caseId, title: caseId, file: "a.spec.ts", status, durationMs: 1, retries: 0, flaky: false, errorCode: status === "failed" ? "assertion-failed" : null, message: null, ...extra,
});
/** A third-party CTRF result: the parser's positional fallback id at `index`. */
const ctrf = (index: number, title: string, status: NewResult["status"]): NewResult => r("CASE-" + String(index).padStart(12, "0"), status, { title });

const rows = (db: Db, runId: string) =>
  db.prepare("SELECT seq, case_id AS caseId, title, status, flaky FROM results WHERE run_id = ? ORDER BY seq").all(runId) as Array<{ seq: number; caseId: string; title: string; status: string; flaky: number }>;
const count = (db: Db, table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const snapshot = (db: Db) => ({ runs: count(db, "runs"), results: count(db, "results"), keys: count(db, "run_keys"), audit: count(db, "audit_log"), uploads: db.prepare("SELECT uploads FROM run_keys ORDER BY run_id").all() });
const upload = (db: Db, projectId: string, runKey: string | undefined, results: NewResult[], extra: Record<string, unknown> = {}) =>
  ingestResults(db, projectId, { label: "Shard", runKey, results, ...extra });
const conflict = (code: string, field?: string) => (error: unknown) => error instanceof ConflictError && error.message === code && error.field === field;

test("TB-083c: the first upload of a key opens a run with a key row; a later one merges into it (2 + 3 = 5 positional CTRF results)", async () => {
  const f = await setup();
  try {
    const first = upload(f.db, f.project.id, " K ", [ctrf(0, "a", "passed"), ctrf(1, "b", "passed")]);
    assert.equal(first.runKey, "K", "trimmed");
    assert.equal(first.uploads, 1);
    assert.equal(runUploads(f.db, first.id), 1);
    const second = upload(f.db, f.project.id, "K", [ctrf(0, "c", "passed"), ctrf(1, "d", "passed"), ctrf(2, "e", "failed")]);
    assert.equal(second.id, first.id);
    assert.equal(second.uploads, 2);
    assert.equal(count(f.db, "runs"), 1);
    // Appended positional ids take their own seq, so no case id repeats in the run.
    assert.deepEqual(rows(f.db, first.id).map((row) => [row.seq, row.title, row.caseId]), [0, 1, 2, 3, 4].map((seq) => [seq, "abcde"[seq], "CASE-" + String(seq).padStart(12, "0")]));
    const run = getRun(f.db, first.id);
    assert.deepEqual([run.total, run.passed, run.failed, run.status], [5, 4, 1, "failed"]);
  } finally {
    await f.close();
  }
});

test("TB-083c: a retry shard holding only the failed test (now at index 0) replaces it in place and marks it flaky; the other rows keep their seq", async () => {
  const f = await setup();
  try {
    const run = upload(f.db, f.project.id, "K", [ctrf(0, "a", "passed"), ctrf(1, "b", "passed"), ctrf(2, "c", "failed")]);
    const before = rows(f.db, run.id);
    const merged = upload(f.db, f.project.id, "K", [ctrf(0, "c", "passed")]);
    const after = rows(f.db, run.id);
    assert.equal(after.length, 3);
    assert.deepEqual(after.slice(0, 2), before.slice(0, 2), "untouched rows unchanged");
    assert.deepEqual({ ...after[2] }, { seq: 2, caseId: "CASE-000000000002", title: "c", status: "passed", flaky: 1 }, "the stored row keeps its id");
    assert.deepEqual([merged.total, merged.passed, merged.failed, merged.flaky, merged.status], [3, 3, 0, 1, "passed"]);
  } finally {
    await f.close();
  }
});

test("TB-083c: no case id repeats in a merged run: a retry of a test that moved index, then new tests at indexes the run already holds", async () => {
  const f = await setup();
  try {
    const run = upload(f.db, f.project.id, "K", [ctrf(0, "B", "passed"), ctrf(1, "A", "failed")]);
    upload(f.db, f.project.id, "K", [ctrf(0, "A", "passed")]);
    upload(f.db, f.project.id, "K", [ctrf(0, "C", "passed"), ctrf(1, "A", "passed"), ctrf(2, "D", "failed"), ctrf(3, "E", "passed")]);
    const ids = rows(f.db, run.id).map((row) => [row.title, row.caseId]);
    assert.deepEqual(ids, [["B", "CASE-000000000000"], ["A", "CASE-000000000001"], ["C", "CASE-000000000002"], ["D", "CASE-000000000003"], ["E", "CASE-000000000004"]]);
    assert.equal(new Set(ids.map(([, id]) => id)).size, ids.length);
    // A real id, or a JUnit hash id that happens to be all digits but lies above every seq, is never renamed.
    const junit = upload(f.db, f.project.id, "J", [r("CASE-123456789012", "passed", { title: "x" })]);
    upload(f.db, f.project.id, "J", [r("CASE-987654321098", "passed", { title: "y" }), r("LOGIN01", "passed")]);
    assert.deepEqual(rows(f.db, junit.id).map((row) => row.caseId), ["CASE-123456789012", "CASE-987654321098", "LOGIN01"]);
  } finally {
    await f.close();
  }
});

test("TB-083c: a failure that turns flaky keeps its error code and message; a pass after a pass carries none; fail then skipped is skipped, not flaky", async () => {
  const f = await setup();
  try {
    const detail = (id: string) => f.db.prepare("SELECT status, flaky, error_code AS code, message FROM results WHERE run_id = ? ORDER BY seq").all(id).map((row) => ({ ...row }));
    const run = upload(f.db, f.project.id, "K", [r("A01", "failed", { message: "expected 2, got 3" }), r("B01", "failed", { message: "timeout" })]);
    upload(f.db, f.project.id, "K", [r("A01", "passed"), r("B01", "skipped")]);
    assert.deepEqual(detail(run.id), [
      { status: "passed", flaky: 1, code: "assertion-failed", message: "expected 2, got 3" },
      { status: "skipped", flaky: 0, code: null, message: null },
    ]);
    upload(f.db, f.project.id, "K", [r("A01", "passed")]);
    assert.deepEqual(detail(run.id)[0], { status: "passed", flaky: 1, code: "assertion-failed", message: "expected 2, got 3" }, "still flaky, still explained");
    assert.deepEqual([getRun(f.db, run.id).status, getRun(f.db, run.id).skipped, getRun(f.db, run.id).failed], ["passed", 1, 0]);
    const plain = upload(f.db, f.project.id, "P", [r("A01", "passed")]);
    upload(f.db, f.project.id, "P", [r("A01", "passed")]);
    assert.deepEqual(detail(plain.id), [{ status: "passed", flaky: 0, code: null, message: null }]);
  } finally {
    await f.close();
  }
});

test("TB-083c: candidates are read by title only, so titles with quotes, backslashes and other scripts still pair, and other titles stay untouched", async () => {
  const f = await setup();
  try {
    const titles = ['says "hi"', "back\\slash", "đăng nhập ✓", "[\"json\"]", "a'b"];
    const run = upload(f.db, f.project.id, "K", [...titles.map((title, index) => ctrf(index, title, "failed")), ctrf(5, "other", "passed")]);
    upload(f.db, f.project.id, "K", titles.map((title, index) => ctrf(4 - index, title, "passed")));
    assert.deepEqual(rows(f.db, run.id).map((row) => [row.title, row.status, row.flaky]), [...titles.map((title) => [title, "passed", 1]), ["other", "passed", 0]]);
  } finally {
    await f.close();
  }
});

test("PERF: TB-083c a one-result merge into a 99,999-result run reads only that title (well under the old full read)", async () => {
  const f = await setup();
  try {
    const run = upload(f.db, f.project.id, "K", [r("A01", "failed")]);
    const insert = f.db.prepare("INSERT INTO results (run_id, seq, case_id, title, file, status, duration_ms, retries, flaky) VALUES (?, ?, ?, ?, 'tests/area/file.spec.ts', 'passed', 1, 0, 0)");
    transaction(f.db, () => {
      for (let seq = 1; seq < 99_999; seq++) insert.run(run.id, seq, "CASE-" + String(seq).padStart(12, "0"), "A fairly long test title number " + seq);
      f.db.prepare("UPDATE runs SET total = 99999, passed = 99998 WHERE id = ?").run(run.id);
    });
    const started = performance.now();
    const merged = upload(f.db, f.project.id, "K", [r("A01", "passed")]);
    const ms = performance.now() - started;
    assert.deepEqual([merged.total, merged.passed, merged.failed, merged.flaky], [99_999, 99_999, 0, 1]);
    assert.ok(ms < 100, `merge took ${ms.toFixed(1)} ms`);
  } finally {
    await f.close();
  }
});

test("TB-083c: same id, title and file replaces; another file or id is another case", async () => {
  const f = await setup();
  try {
    const run = upload(f.db, f.project.id, "K", [r("A01", "failed")]);
    upload(f.db, f.project.id, "K", [r("A01", "passed"), r("A01", "passed", { file: "b.spec.ts" }), r("A02", "passed", { title: "A01" })]);
    assert.deepEqual(rows(f.db, run.id).map((row) => [row.seq, row.caseId, row.status, row.flaky]), [[0, "A01", "passed", 1], [1, "A01", "passed", 0], [2, "A02", "passed", 0]]);
  } finally {
    await f.close();
  }
});

test("TB-083c: a report with one case listed twice, sent twice, keeps 2 rows; the same report twice leaves the same rows and counts", async () => {
  const f = await setup();
  try {
    const report = [r("A01", "passed"), r("A01", "failed"), r("B01", "skipped")];
    const run = upload(f.db, f.project.id, "K", report);
    const once = rows(f.db, run.id);
    const counts = (id: string) => (({ total, passed, failed, skipped, flaky, status }) => ({ total, passed, failed, skipped, flaky, status }))(getRun(f.db, id));
    const before = counts(run.id);
    upload(f.db, f.project.id, "K", report);
    assert.deepEqual(rows(f.db, run.id), once);
    assert.deepEqual(counts(run.id), before);
  } finally {
    await f.close();
  }
});

test("TB-083c: flaky transitions of a merge", async () => {
  const f = await setup();
  try {
    const states = (key: string, ...steps: Array<NewResult["status"]>) => {
      const id = upload(f.db, f.project.id, key, [r("A01", steps[0]!)]).id;
      for (const status of steps.slice(1)) upload(f.db, f.project.id, key, [r("A01", status)]);
      const [row] = rows(f.db, id);
      return [row!.status, row!.flaky, getRun(f.db, id).flaky];
    };
    assert.deepEqual(states("k1", "failed", "passed"), ["passed", 1, 1], "fail then pass is flaky");
    assert.deepEqual(states("k2", "failed", "passed", "passed"), ["passed", 1, 1], "stays flaky");
    assert.deepEqual(states("k3", "passed", "failed"), ["failed", 0, 0], "pass then fail is a failure");
    assert.deepEqual(states("k4", "failed", "passed", "failed"), ["failed", 0, 0], "fail, pass, fail is a failure");
    assert.deepEqual(states("k5", "passed", "passed"), ["passed", 0, 0]);
    assert.deepEqual(states("k6", "skipped", "passed"), ["passed", 0, 0]);
    // The upload's own flaky flag is kept.
    const id = upload(f.db, f.project.id, "k7", [r("A01", "passed")]).id;
    upload(f.db, f.project.id, "k7", [r("A01", "passed", { flaky: true })]);
    assert.equal(rows(f.db, id)[0]!.flaky, 1);
  } finally {
    await f.close();
  }
});

test("TB-083c: counts equal a recount, the status follows the stored results, and label, creation, start and duration of the first upload stay; audit names the token's upload, never the key", async () => {
  const f = await setup();
  try {
    const first = ingestResults(f.db, f.project.id, { label: "Shard 1", runKey: "SECRET-KEY", durationMs: 1234, results: [r("A01", "passed")] });
    const merged = ingestResults(f.db, f.project.id, { label: "Shard 2", runKey: "SECRET-KEY", durationMs: 99, results: [r("B01", "failed"), r("C01", "skipped"), r("D01", "passed", { flaky: true })] });
    assert.equal(merged.status, "failed");
    for (const field of ["label", "createdAt", "startedAt", "durationMs"] as const) assert.equal(merged[field], first[field], field);
    assert.ok(merged.finishedAt! >= first.finishedAt!);
    const recount = f.db
      .prepare("SELECT COUNT(*) AS total, SUM(status = 'passed') AS passed, SUM(status = 'failed') AS failed, SUM(status = 'skipped') AS skipped, SUM(flaky) AS flaky FROM results WHERE run_id = ?")
      .get(first.id) as Record<string, number>;
    assert.deepEqual({ total: merged.total, passed: merged.passed, failed: merged.failed, skipped: merged.skipped, flaky: merged.flaky }, { ...recount });
    upload(f.db, f.project.id, "SECRET-KEY", [r("B01", "passed")]);
    assert.equal(getRun(f.db, first.id).status, "passed", "no stored failure left");
    const entries = searchAudit(f.db, { projectId: f.project.id }).filter((item) => item.target === first.id);
    assert.deepEqual(
      entries.map((item) => [item.action, item.detail]).reverse(),
      [
        ["run.ingest", { projectId: f.project.id, results: 1, uploads: 1 }],
        ["run.merge", { projectId: f.project.id, results: 3, uploads: 2 }],
        ["run.merge", { projectId: f.project.id, results: 1, uploads: 3 }],
      ],
    );
    assert.ok(!JSON.stringify(f.db.prepare("SELECT * FROM audit_log").all()).includes("SECRET-KEY"));
  } finally {
    await f.close();
  }
});

test("TB-083c: without a key nothing changes; a key of another project, or an unkeyed run, is never merged into", async () => {
  const f = await setup();
  try {
    const plain = ingestResults(f.db, f.project.id, { label: "CI", results: [r("A01", "passed")] });
    const again = ingestResults(f.db, f.project.id, { label: "CI", results: [r("A01", "passed")] });
    assert.notEqual(plain.id, again.id);
    assert.equal(plain.runKey, null);
    assert.equal(plain.uploads, null);
    assert.equal(runUploads(f.db, plain.id), null);
    assert.equal(count(f.db, "run_keys"), 0);
    assert.deepEqual(searchAudit(f.db, { projectId: f.project.id }).find((item) => item.target === plain.id)?.detail, { projectId: f.project.id, results: 1 });
    const p = upload(f.db, f.project.id, "K", [r("A01", "passed")]);
    const before = rows(f.db, p.id);
    const q = upload(f.db, f.other.id, "K", [r("A01", "failed")]);
    assert.notEqual(q.id, p.id);
    assert.deepEqual(rows(f.db, p.id), before);
    assert.equal(runUploads(f.db, p.id), 1);
    assert.equal(runUploads(f.db, q.id), 1);
  } finally {
    await f.close();
  }
});

test("TB-083c: an invalid run key is 400 invalid {runKey}, and nothing is stored", async () => {
  const f = await setup();
  try {
    const before = snapshot(f.db);
    for (const runKey of ["", "   ", "k".repeat(81), "a\u0007b", "a‮b", "a​b", 7 as unknown as string])
      assert.throws(() => upload(f.db, f.project.id, runKey, [r("A01", "passed")]), (error: unknown) => error instanceof InputError && error.field === "runKey" && error.code === "invalid", JSON.stringify(runKey));
    assert.deepEqual(snapshot(f.db), before);
    assert.equal(upload(f.db, f.project.id, "k".repeat(80), []).runKey, "k".repeat(80));
    assert.equal(upload(f.db, f.project.id, "K", []).runKey, "K");
    assert.notEqual(upload(f.db, f.project.id, "k", []).id, upload(f.db, f.project.id, "K", []).id, "case-sensitive");
  } finally {
    await f.close();
  }
});

test("TB-083c: refusals in order (judged, closed, full, conflict), before anything is stored; ingestMeta answers the same before the body", async () => {
  const f = await setup();
  try {
    const run = upload(f.db, f.project.id, "K", [r("A01", "passed")]);
    const refused = (check: (error: unknown) => boolean, extra: Record<string, unknown> = {}) => {
      const before = snapshot(f.db);
      assert.throws(() => ingestMeta(f.db, f.project.id, { label: "Shard", runKey: "K", ...extra }), check);
      assert.throws(() => upload(f.db, f.project.id, "K", [r("B01", "failed")], extra), check);
      assert.deepEqual(snapshot(f.db), before, "nothing stored");
    };
    const age = (ms: number) => f.db.prepare("UPDATE run_keys SET created_at = ? WHERE run_id = ?").run(new Date(Date.now() - ms).toISOString(), run.id);
    const minute = 60_000;

    age(RUN_KEY_LIMITS.hours * 60 * minute - minute);
    assert.equal(upload(f.db, f.project.id, "K", []).id, run.id, "23 h 59 min: open");
    age(RUN_KEY_LIMITS.hours * 60 * minute + minute);
    refused(conflict("run-key-closed"));
    f.db.prepare("UPDATE run_keys SET uploads = ? WHERE run_id = ?").run(RUN_KEY_LIMITS.uploads, run.id);
    refused(conflict("run-key-closed"), {}); // closed comes before full
    age(0);
    refused(conflict("run-key-full"));
    f.db.prepare("UPDATE run_keys SET uploads = ? WHERE run_id = ?").run(RUN_KEY_LIMITS.uploads - 1, run.id);
    assert.equal(upload(f.db, f.project.id, "K", []).uploads, RUN_KEY_LIMITS.uploads, "the 100th upload is taken");
    refused(conflict("run-key-full"));
    f.db.prepare("UPDATE run_keys SET uploads = 2 WHERE run_id = ?").run(run.id);

    // Stored plus incoming over 100,000 results: refused inside the transaction only (incoming counted before dedupe).
    f.db.prepare("UPDATE runs SET total = ? WHERE id = ?").run(RUN_KEY_LIMITS.results - 10, run.id);
    const many = (n: number) => Array.from({ length: n }, () => r("A01", "passed"));
    const before = snapshot(f.db);
    assert.throws(() => upload(f.db, f.project.id, "K", many(11)), conflict("run-key-full"));
    assert.deepEqual(snapshot(f.db), before);
    f.db.prepare("UPDATE runs SET total = ? WHERE id = ?").run(RUN_KEY_LIMITS.results - 10, run.id);
    assert.equal(upload(f.db, f.project.id, "K", many(10)).id, run.id, "exactly 100,000 is taken");

    // Judged: an override on the run, and closed too, answers judged first.
    age(RUN_KEY_LIMITS.hours * 60 * minute + minute);
    f.db.prepare("INSERT INTO gate_overrides (run_id, rule_version, evaluation, reason, at) VALUES (?, 0, '{}', 'shipped anyway', ?)").run(run.id, new Date().toISOString());
    refused(conflict("run-key-judged"));
  } finally {
    await f.close();
  }
});

test("TB-083c: a recorded decision whose evaluation names the run refuses run-key-judged; one naming other runs does not", async () => {
  const f = await setup();
  try {
    const run = upload(f.db, f.project.id, "K", [r("A01", "passed")]);
    const decide = (runIds: Array<string | null>) => {
      const plan = createPlan(f.db, f.project.id, { name: "Release " + Math.random() });
      f.db
        .prepare("INSERT INTO plan_decisions (plan_id, decision, reason, rule_version, current_rule_version, environment_id, environment_name, evaluations, cycles, at) VALUES (?, 'go', 'ok', 1, 1, 'e', 'Staging', ?, '[]', ?)")
        .run(plan.id, JSON.stringify(runIds.map((runId) => ({ suiteId: "s", runId }))), new Date().toISOString());
    };
    decide(["RUN-OTHER", null]);
    assert.equal(upload(f.db, f.project.id, "K", []).id, run.id);
    decide([null, run.id]);
    assert.throws(() => upload(f.db, f.project.id, "K", []), conflict("run-key-judged"));
  } finally {
    await f.close();
  }
});

test("TB-083c: a suite, environment, app version or commit different from the run's (or one the run lacks) is run-key-conflict naming the field; the same value or none is fine", async () => {
  const f = await setup();
  try {
    const sha = "a".repeat(40);
    const meta = { suiteId: f.suite.id, environment: "Staging", appVersion: "1.0", commit: sha };
    const run = upload(f.db, f.project.id, "K", [r("A01", "passed")], meta);
    assert.equal(upload(f.db, f.project.id, "K", [], meta).id, run.id);
    assert.equal(upload(f.db, f.project.id, "K", [], { commit: sha.toUpperCase() }).id, run.id, "commit compared in lower case");
    assert.equal(upload(f.db, f.project.id, "K", []).id, run.id, "naming none is fine");
    const before = snapshot(f.db);
    for (const [field, value] of [["suiteId", f.suite2.id], ["environment", "Production"], ["appVersion", "1.1"], ["commit", "b".repeat(40)]] as const)
      assert.throws(() => upload(f.db, f.project.id, "K", [], { [field]: value }), conflict("run-key-conflict", field), field);
    // In field order: suite before environment.
    assert.throws(() => upload(f.db, f.project.id, "K", [], { suiteId: f.suite2.id, environment: "Production" }), conflict("run-key-conflict", "suiteId"));
    assert.deepEqual(snapshot(f.db), before);

    const bare = upload(f.db, f.project.id, "bare", [r("A01", "passed")]);
    for (const [field, value] of [["suiteId", f.suite.id], ["environment", "Staging"], ["appVersion", "1.0"], ["commit", sha]] as const)
      assert.throws(() => upload(f.db, f.project.id, "bare", [], { [field]: value }), conflict("run-key-conflict", field), "the run lacks " + field);
    assert.equal(runUploads(f.db, bare.id), 1);
  } finally {
    await f.close();
  }
});

test("TB-083c: mergeResults on an empty run appends from seq 0 and counts zero results as zero", async () => {
  const f = await setup();
  try {
    const run = upload(f.db, f.project.id, "K", []);
    transaction(f.db, () => mergeResults(f.db, run.id, []));
    assert.deepEqual([getRun(f.db, run.id).total, getRun(f.db, run.id).passed], [0, 0]);
    transaction(f.db, () => mergeResults(f.db, run.id, [r("A01", "passed")]));
    assert.deepEqual(rows(f.db, run.id).map((row) => row.seq), [0]);
  } finally {
    await f.close();
  }
});

test("TB-083c: a keyed run notifies on its first upload and on every change of status (run:<id>:<uploads>); an unkeyed run keeps run:<id>", async () => {
  const f = await setup();
  try {
    enableNotifications(f.db);
    const keys = () => (f.db.prepare("SELECT kind, event_key FROM notifications ORDER BY id").all() as Array<{ kind: string; event_key: string }>).map((row) => [row.kind, row.event_key]);
    const run = upload(f.db, f.project.id, "K", [r("A01", "passed")]);
    upload(f.db, f.project.id, "K", [r("B01", "failed")]);
    upload(f.db, f.project.id, "K", [r("C01", "failed")]);
    upload(f.db, f.project.id, "K", [r("B01", "passed"), r("C01", "passed")]);
    upload(f.db, f.project.id, "K", [r("D01", "passed")]);
    upload(f.db, f.project.id, "K", [r("D01", "failed")]);
    assert.deepEqual(keys(), [
      ["run.passed", `run:${run.id}:1`],
      ["run.failed", `run:${run.id}:2`],
      ["run.passed", `run:${run.id}:4`],
      ["run.failed", `run:${run.id}:6`],
    ]);
    const plain = ingestResults(f.db, f.project.id, { label: "CI", results: [r("A01", "failed")] });
    assert.deepEqual(keys().at(-1), ["run.failed", `run:${plain.id}`]);
    // A refused upload notifies nothing.
    f.db.prepare("UPDATE run_keys SET created_at = '2000-01-01T00:00:00.000Z' WHERE run_id = ?").run(run.id);
    assert.throws(() => upload(f.db, f.project.id, "K", [r("E01", "failed")]), conflict("run-key-closed"));
    assert.equal(keys().length, 5);
  } finally {
    await f.close();
  }
});

test("TB-083c: transaction(..., true) begins IMMEDIATE; ingestResults takes the write lock before it reads or checks anything, and waits then fails with nothing written", async () => {
  const f = await setup();
  const other = openDb(f.dataDir);
  try {
    const canWrite = () => {
      try {
        other.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
        other.exec("ROLLBACK");
        return true;
      } catch {
        return false;
      }
    };
    assert.equal(transaction(f.db, canWrite), true, "a deferred BEGIN holds no write lock before writing");
    assert.equal(transaction(f.db, canWrite, true), false, "BEGIN IMMEDIATE holds it from the start");

    const before = snapshot(f.db);
    other.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
    f.db.exec("PRAGMA busy_timeout = 50");
    let ran = false;
    assert.throws(() => transaction(f.db, () => (ran = true), true), /locked|busy/i);
    assert.equal(ran, false, "work never ran");
    // An invalid key would be an InputError; the lock comes first, so the answer is the busy error.
    assert.throws(() => upload(f.db, f.project.id, "", [r("A01", "passed")]), (error: unknown) => !(error instanceof InputError) && /locked|busy/i.test(String(error)));
    assert.throws(() => upload(f.db, f.project.id, "K", [r("A01", "passed")]), /locked|busy/i);
    assert.equal(f.db.isTransaction, false);
    other.exec("ROLLBACK");
    assert.deepEqual(snapshot(f.db), before, "nothing written");
    assert.equal(upload(f.db, f.project.id, "K", [r("A01", "passed")]).uploads, 1, "works once the lock is free");
  } finally {
    other.close();
    await f.close();
  }
});
