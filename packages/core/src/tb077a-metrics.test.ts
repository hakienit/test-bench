// TB-077a (ADR 0061): stored performance metrics, below the HTTP layer. Criteria numbers are the spec's: the save and its
// savepoint (12, 13), the deletions (9c), the drop rule at its boundaries (17), the panel read (16 to 21) and, as PERF:,
// the 1,000-run bound (21). Rows are written with saveRunMetrics, the one writer; runs are made with createRun at set times.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createEnvironment,
  createProject,
  createRun,
  createSuite,
  deleteEnvironment,
  deleteProject,
  deleteSuite,
  getRun,
  ingestResults,
  listResults,
  type Metrics,
  metricDrops,
  NotFoundError,
  openDb,
  prepareDataDir,
  runPerformance,
  saveResults,
  saveRunMetrics,
  transaction,
  updateRunStatus,
  type Db,
  type NewResult,
  type UrlMetrics,
} from "./index.ts";

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tbq077-core-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  const project = createProject(db, { name: "P" });
  const suite = createSuite(db, project.id, { name: "Lighthouse", kind: "lighthouse" });
  const staging = createEnvironment(db, project.id, { name: "Staging", baseUrl: "https://staging.example.test" });
  const production = createEnvironment(db, project.id, { name: "Production", baseUrl: "https://shop.example.test", production: true });
  return { base, db, project, suite, staging, production };
}
type Fixture = Awaited<ReturnType<typeof setup>>;
const finish = (f: Fixture) => rm(f.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

const URL_A = "https://shop.example.test/";
const URL_B = "https://shop.example.test/cart";
const m = (over: Partial<Metrics> = {}): Metrics => ({ lcpMs: 2000, fcpMs: 1000, tbtMs: 200, speedIndexMs: 3000, cls: 0.1, performance: 90, accessibility: 90, bestPractices: 90, seo: 90, ...over });
const row = (url: string, over: Partial<Metrics> = {}, runs = 1): UrlMetrics => ({ url, runs, ...m(over) });
const NULLS: Metrics = { lcpMs: null, fcpMs: null, tbtMs: null, speedIndexMs: null, cls: null, performance: null, accessibility: null, bestPractices: null, seo: null };
/** The n-th minute of a fixed day: runs are created at set times so their order is the test's, not the clock's. */
const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + n * 60_000).toISOString();
const result = (caseId: string, status: "passed" | "failed"): NewResult => ({ caseId, title: caseId, file: null, status, durationMs: 1, retries: 0, flaky: false, errorCode: null, message: null });

interface MadeRun {
  minute: number;
  environmentId?: string | null;
  rows?: UrlMetrics[];
  truncated?: boolean;
  suiteId?: string;
  record?: Parameters<typeof createRun>[1]["record"];
}
/** A finished native Lighthouse run created at minute `minute`, with its metric rows when given. */
function made(f: Fixture, input: MadeRun) {
  const suiteId = input.suiteId ?? f.suite.id;
  const run = createRun(f.db, { projectId: f.project.id, suiteId, label: "LH " + input.minute, environmentId: input.environmentId ?? null, status: "passed", createdAt: at(input.minute), record: input.record });
  if (input.rows) assert.equal(saveRunMetrics(f.db, run.id, suiteId, { rows: input.rows, truncated: input.truncated ?? false }), true);
  return run.id;
}
const count = (d: Db, table: string) => (d.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
/** stderr lines written while `work` runs. */
function captureStderr(t: test.TestContext) {
  const lines: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: unknown) => (lines.push(String(chunk)), true));
  return lines;
}

// ---------------------------------------------------------------- the save: 12, 13, 9, caps

test("save: rows get seq in order, the run's own suite and report count; the truncated flag is on every row", async () => {
  const f = await setup();
  try {
    const run = createRun(f.db, { projectId: f.project.id, suiteId: f.suite.id, label: "x", status: "passed" });
    assert.equal(saveRunMetrics(f.db, run.id, f.suite.id, { rows: [row(URL_A, {}, 3), row(URL_B, { cls: null })], truncated: true }), true);
    const stored = f.db.prepare("SELECT run_id, suite_id, seq, url, report_count, lcp_ms, cls, performance, truncated FROM run_metrics WHERE run_id = ? ORDER BY seq").all(run.id).map((r) => ({ ...r }));
    assert.deepEqual(stored, [
      { run_id: run.id, suite_id: f.suite.id, seq: 0, url: URL_A, report_count: 3, lcp_ms: 2000, cls: 0.1, performance: 90, truncated: 1 },
      { run_id: run.id, suite_id: f.suite.id, seq: 1, url: URL_B, report_count: 1, lcp_ms: 2000, cls: null, performance: 90, truncated: 1 },
    ]);
    // A second save of the same run replaces the first.
    assert.equal(saveRunMetrics(f.db, run.id, f.suite.id, { rows: [row(URL_B)], truncated: false }), true);
    assert.deepEqual(f.db.prepare("SELECT seq, url, truncated FROM run_metrics WHERE run_id = ?").all(run.id).map((r) => ({ ...r })), [{ seq: 0, url: URL_B, truncated: 0 }]);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("AC9: at most 50 rows are stored, the first 50 in order", async () => {
  const f = await setup();
  try {
    const run = createRun(f.db, { projectId: f.project.id, suiteId: f.suite.id, label: "x", status: "passed" });
    const rows = Array.from({ length: 55 }, (_, n) => row(`https://shop.example.test/p${n}`));
    assert.equal(saveRunMetrics(f.db, run.id, f.suite.id, { rows, truncated: true }), true);
    const stored = f.db.prepare("SELECT seq, url FROM run_metrics WHERE run_id = ? ORDER BY seq").all(run.id) as Array<{ seq: number; url: string }>;
    assert.equal(stored.length, 50);
    assert.deepEqual(stored.map((r) => r.url), rows.slice(0, 50).map((r) => r.url));
    assert.equal(stored[49]!.seq, 49);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("AC12: a metrics failure keeps the results and summary, restores the rows the run had, returns false and logs one line", async (t) => {
  const f = await setup();
  try {
    const lines = captureStderr(t);
    const run = createRun(f.db, { projectId: f.project.id, suiteId: f.suite.id, label: "x", status: "running" });
    assert.equal(saveRunMetrics(f.db, run.id, f.suite.id, { rows: [row(URL_A), row(URL_B)], truncated: false }), true);
    f.db.exec("CREATE TRIGGER test_metrics_fail BEFORE INSERT ON run_metrics BEGIN SELECT RAISE(ABORT, 'boom'); END");
    let saved: boolean | undefined;
    transaction(f.db, () => {
      saveResults(f.db, run.id, [result("LH-PERFORMANCE", "passed"), result("LH-SEO", "failed")]);
      saved = saveRunMetrics(f.db, run.id, f.suite.id, { rows: [row("https://shop.example.test/new")], truncated: false });
    });
    assert.equal(saved, false);
    // The results and the summary are in; the run's earlier rows are as they were (the delete was rolled back with the insert).
    assert.deepEqual(listResults(f.db, run.id).items.map((r) => r.caseId).sort(), ["LH-PERFORMANCE", "LH-SEO"]);
    const after = getRun(f.db, run.id);
    assert.deepEqual([after.total, after.passed, after.failed], [2, 1, 1]);
    assert.deepEqual((f.db.prepare("SELECT url FROM run_metrics WHERE run_id = ? ORDER BY seq").all(run.id) as Array<{ url: string }>).map((r) => r.url), [URL_A, URL_B]);
    assert.deepEqual(lines.filter((line) => line.includes("metrics-failed")), [`runner: metrics-failed ${run.id}\n`]);
    assert.ok(!lines.join("").includes("boom"), "the database's message is not logged");
    // The outer transaction is whole: it committed, and the connection takes the next write.
    assert.equal(f.db.isTransaction, false);
    updateRunStatus(f.db, run.id, "passed");
    assert.equal(getRun(f.db, run.id).status, "passed");
    f.db.exec("DROP TRIGGER test_metrics_fail");
    assert.equal(saveRunMetrics(f.db, run.id, f.suite.id, { rows: [row("https://shop.example.test/new")], truncated: false }), true);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("AC12: a failed save with no rows before leaves none, and the other runs' rows are untouched", async (t) => {
  const f = await setup();
  try {
    captureStderr(t);
    const other = made(f, { minute: 1, rows: [row(URL_A)] });
    const run = createRun(f.db, { projectId: f.project.id, suiteId: f.suite.id, label: "x", status: "passed" });
    f.db.exec("CREATE TRIGGER test_metrics_fail BEFORE INSERT ON run_metrics WHEN NEW.seq = 1 BEGIN SELECT RAISE(ABORT, 'boom'); END");
    assert.equal(saveRunMetrics(f.db, run.id, f.suite.id, { rows: [row(URL_A), row(URL_B)], truncated: false }), false, "the second row fails: the first goes too");
    assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM run_metrics WHERE run_id = ?").get(run.id) as { n: number }).n, 0);
    assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM run_metrics WHERE run_id = ?").get(other) as { n: number }).n, 1);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("AC13: results and metric rows land in one transaction: both stay when it commits, both go when it rolls back", async () => {
  const f = await setup();
  try {
    const run = createRun(f.db, { projectId: f.project.id, suiteId: f.suite.id, label: "x", status: "running" });
    const both = () => [listResults(f.db, run.id).total, count(f.db, "run_metrics")];
    assert.throws(
      () =>
        transaction(f.db, () => {
          saveResults(f.db, run.id, [result("LH-PERFORMANCE", "passed")]);
          assert.equal(saveRunMetrics(f.db, run.id, f.suite.id, { rows: [row(URL_A)], truncated: false }), true);
          assert.deepEqual(both(), [1, 1], "visible inside the transaction");
          throw new Error("later step fails");
        }),
      /later step fails/,
    );
    assert.deepEqual(both(), [0, 0], "rolled back together");
    transaction(f.db, () => {
      saveResults(f.db, run.id, [result("LH-PERFORMANCE", "passed")]);
      saveRunMetrics(f.db, run.id, f.suite.id, { rows: [row(URL_A)], truncated: false });
    });
    assert.deepEqual(both(), [1, 1], "committed together");
  } finally {
    f.db.close();
    await finish(f);
  }
});

// ---------------------------------------------------------------- 9c: deletions

test("AC9c: a run's rows go with the run, nothing else changes", async () => {
  const f = await setup();
  try {
    const one = made(f, { minute: 1, rows: [row(URL_A), row(URL_B)] });
    const two = made(f, { minute: 2, rows: [row(URL_A)] });
    f.db.prepare("DELETE FROM runs WHERE id = ?").run(one);
    assert.deepEqual((f.db.prepare("SELECT run_id FROM run_metrics").all() as Array<{ run_id: string }>).map((r) => r.run_id), [two]);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("AC9c: a suite's deletion removes its rows and keeps its runs, which then have no panel", async () => {
  const f = await setup();
  try {
    const other = createSuite(f.db, f.project.id, { name: "Other", kind: "lighthouse" });
    const run = made(f, { minute: 1, rows: [row(URL_A)] });
    const kept = made(f, { minute: 2, rows: [row(URL_A)], suiteId: other.id });
    assert.equal(runPerformance(f.db, run).applicable, true);
    deleteSuite(f.db, f.suite.id);
    assert.equal(getRun(f.db, run).suiteId, null, "the run stays");
    assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM run_metrics WHERE run_id = ?").get(run) as { n: number }).n, 0);
    assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM run_metrics WHERE run_id = ?").get(kept) as { n: number }).n, 1, "another suite's rows stay");
    assert.deepEqual(runPerformance(f.db, run), { applicable: false, truncated: false, urls: [] });
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("AC9c: a project's deletion removes its rows, and only its rows", async () => {
  const f = await setup();
  try {
    const second = createProject(f.db, { name: "Second" });
    const suite = createSuite(f.db, second.id, { name: "Lighthouse", kind: "lighthouse" });
    made(f, { minute: 1, rows: [row(URL_A)] });
    const run = createRun(f.db, { projectId: second.id, suiteId: suite.id, label: "x", status: "passed" });
    saveRunMetrics(f.db, run.id, suite.id, { rows: [row(URL_A), row(URL_B)], truncated: false });
    deleteProject(f.db, f.project.id);
    assert.deepEqual((f.db.prepare("SELECT run_id FROM run_metrics").all() as Array<{ run_id: string }>).map((r) => r.run_id), [run.id, run.id]);
  } finally {
    f.db.close();
    await finish(f);
  }
});

// ---------------------------------------------------------------- 17: the drop rule at its boundaries

const names = (drops: ReturnType<typeof metricDrops>) => drops.map((d) => d.metric);

test("AC17: a score is a drop when more than 10 points lower: 10 is not, 11 is; a rise or equal is not", () => {
  for (const metric of ["performance", "accessibility", "bestPractices", "seo"] as const) {
    assert.deepEqual(metricDrops(m({ [metric]: 80 }), m({ [metric]: 90 })), [], metric + " 10 points");
    assert.deepEqual(metricDrops(m({ [metric]: 79 }), m({ [metric]: 90 })), [{ metric, previous: 90, current: 79, change: 11 }], metric + " 11 points");
    assert.deepEqual(metricDrops(m({ [metric]: 100 }), m({ [metric]: 90 })), []);
    assert.deepEqual(metricDrops(m({ [metric]: 90 }), m({ [metric]: 90 })), []);
  }
  assert.deepEqual(metricDrops(m({ performance: 0 }), m({ performance: 100 })), [{ metric: "performance", previous: 100, current: 0, change: 100 }], "a zero score is a value");
});

test("AC17: LCP is a drop when worse by more than 20% AND by at least 300 ms", () => {
  const lcp = (previous: number, current: number) => metricDrops(m({ lcpMs: current }), m({ lcpMs: previous }));
  assert.deepEqual(lcp(500, 799), [], "299 ms (60%): under the floor");
  assert.deepEqual(lcp(500, 800), [{ metric: "lcpMs", previous: 500, current: 800, change: 60 }], "300 ms (60%): at the floor");
  assert.deepEqual(lcp(2000, 2400), [], "400 ms but exactly 20%");
  assert.deepEqual(lcp(2000, 2401), [{ metric: "lcpMs", previous: 2000, current: 2401, change: 20 }], "401 ms, just over 20%: change is the rounded percent");
  assert.deepEqual(lcp(1500, 1800), [], "300 ms and exactly 20%");
  assert.deepEqual(lcp(1500, 1801), [{ metric: "lcpMs", previous: 1500, current: 1801, change: 20 }]);
  assert.deepEqual(lcp(1000, 1340), [{ metric: "lcpMs", previous: 1000, current: 1340, change: 34 }], "34%");
  assert.deepEqual(lcp(8000, 8299), [], "better or small: no drop");
  assert.deepEqual(lcp(3000, 1000), [], "faster is not a drop");
  assert.deepEqual(lcp(0, 299), [], "from 0: under the floor");
  assert.deepEqual(lcp(0, 300), [{ metric: "lcpMs", previous: 0, current: 300, change: null }], "from 0 the percent is null");
});

test("AC17: TBT is a drop when worse by more than 20% AND by at least 100 ms", () => {
  const tbt = (previous: number, current: number) => metricDrops(m({ tbtMs: current }), m({ tbtMs: previous }));
  assert.deepEqual(tbt(100, 199), [], "99 ms (99%)");
  assert.deepEqual(tbt(100, 200), [{ metric: "tbtMs", previous: 100, current: 200, change: 100 }], "100 ms");
  assert.deepEqual(tbt(500, 600), [], "100 ms but exactly 20%");
  assert.deepEqual(tbt(500, 601), [{ metric: "tbtMs", previous: 500, current: 601, change: 20 }]);
  assert.deepEqual(tbt(0, 99), []);
  assert.deepEqual(tbt(0, 100), [{ metric: "tbtMs", previous: 0, current: 100, change: null }]);
  assert.deepEqual(tbt(900, 100), []);
});

test("AC17: CLS is a drop when higher by more than 0.05: 0.05 is not, 0.051 is", () => {
  const cls = (previous: number, current: number) => metricDrops(m({ cls: current }), m({ cls: previous }));
  assert.deepEqual(cls(0.1, 0.15), [], "0.05 (floating point makes it 0.04999 or 0.05001)");
  assert.deepEqual(cls(0.1, 0.151), [{ metric: "cls", previous: 0.1, current: 0.151, change: 0.051 }]);
  assert.deepEqual(cls(0, 0.05), []);
  assert.deepEqual(cls(0, 0.051), [{ metric: "cls", previous: 0, current: 0.051, change: 0.051 }]);
  assert.deepEqual(cls(0.3, 0.2), [], "lower is better");
  assert.deepEqual(cls(0.123, 0.173), [], "0.050 apart");
  assert.deepEqual(cls(0.123, 0.174), [{ metric: "cls", previous: 0.123, current: 0.174, change: 0.051 }], "0.051 apart");
});

test("AC17: a null on either side is never a drop; FCP and speed index are never marked", () => {
  for (const key of Object.keys(NULLS) as Array<keyof Metrics>) {
    const worse = m({ lcpMs: 9000, tbtMs: 9000, cls: 5, performance: 0, accessibility: 0, bestPractices: 0, seo: 0 });
    const without = (side: Metrics) => ({ ...side, [key]: null });
    const expected = names(metricDrops(worse, m())).filter((metric) => metric !== key);
    assert.deepEqual(names(metricDrops(without(worse), m())), expected, "current " + key + " null");
    assert.deepEqual(names(metricDrops(worse, without(m()))), expected, "previous " + key + " null");
  }
  assert.deepEqual(metricDrops(NULLS, m()), []);
  assert.deepEqual(metricDrops(m(), NULLS), []);
  assert.deepEqual(metricDrops(m({ fcpMs: 99_999, speedIndexMs: 99_999 }), m({ fcpMs: 100, speedIndexMs: 100 })), []);
});

test("AC17: drops come in the fixed order: performance, accessibility, bestPractices, seo, lcpMs, tbtMs, cls", () => {
  const worse = m({ lcpMs: 9000, tbtMs: 9000, cls: 5, performance: 0, accessibility: 0, bestPractices: 0, seo: 0 });
  assert.deepEqual(names(metricDrops(worse, m())), ["performance", "accessibility", "bestPractices", "seo", "lcpMs", "tbtMs", "cls"]);
  assert.deepEqual(metricDrops(m(), m()), []);
});

// ---------------------------------------------------------------- 16 to 21: the panel read

test("unknown run: NotFoundError", async () => {
  const f = await setup();
  try {
    assert.throws(() => runPerformance(f.db, "RUN-20260101T000000000Z-00000000"), NotFoundError);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("AC20: a run that is not a native Lighthouse run is not applicable: other kinds, ingested, a deleted suite, no suite", async () => {
  const f = await setup();
  try {
    const playwright = createSuite(f.db, f.project.id, { name: "UI", kind: "playwright" });
    const vitest = createSuite(f.db, f.project.id, { name: "Unit", kind: "vitest" });
    const none = { applicable: false, truncated: false, urls: [] };
    assert.deepEqual(runPerformance(f.db, made(f, { minute: 1, suiteId: playwright.id })), none);
    assert.deepEqual(runPerformance(f.db, made(f, { minute: 2, suiteId: vitest.id })), none);
    // Rows that should not exist for such runs are still not shown (nothing writes them; the read does not trust the table alone).
    const stray = made(f, { minute: 3, suiteId: playwright.id });
    f.db.prepare("INSERT INTO run_metrics (run_id, suite_id, seq, url, report_count) VALUES (?, ?, 0, ?, 1)").run(stray, playwright.id, URL_A);
    assert.deepEqual(runPerformance(f.db, stray), none);
    const ingested = ingestResults(f.db, f.project.id, { label: "Imported", suiteId: f.suite.id, results: [result("LH-PERFORMANCE", "passed")] });
    f.db.prepare("INSERT INTO run_metrics (run_id, suite_id, seq, url, report_count) VALUES (?, ?, 0, ?, 1)").run(ingested.id, f.suite.id, URL_A);
    assert.deepEqual(runPerformance(f.db, ingested.id), none, "an ingested run of a Lighthouse suite");
    const orphan = createRun(f.db, { projectId: f.project.id, suiteId: null, label: "no suite", status: "passed" });
    assert.deepEqual(runPerformance(f.db, orphan.id), none);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("AC19, AC23b: a Lighthouse run with no rows is applicable with no urls and not truncated", async () => {
  const f = await setup();
  try {
    assert.deepEqual(runPerformance(f.db, made(f, { minute: 1 })), { applicable: true, truncated: false, urls: [] });
    // Rows of other runs do not make this one's panel non-empty.
    made(f, { minute: 2, rows: [row(URL_A)] });
    assert.deepEqual(runPerformance(f.db, made(f, { minute: 3 })), { applicable: true, truncated: false, urls: [] });
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("AC16: one URL, three runs: newest first, this run first; values, runs and the exact keys", async () => {
  const f = await setup();
  try {
    const r1 = made(f, { minute: 1, environmentId: f.staging.id, rows: [row(URL_A, { lcpMs: 2000, performance: 90 }, 3)] });
    const r2 = made(f, { minute: 2, environmentId: f.staging.id, rows: [row(URL_A, { lcpMs: 2100, performance: 88 })] });
    const r3 = made(f, { minute: 3, environmentId: f.staging.id, rows: [row(URL_A, { lcpMs: 2200, performance: 86, cls: null })] });
    const view = runPerformance(f.db, r3);
    assert.deepEqual(Object.keys(view).sort(), ["applicable", "truncated", "urls"]);
    assert.equal(view.urls.length, 1);
    const url = view.urls[0]!;
    assert.deepEqual([url.url, url.occurrence], [URL_A, 1]);
    assert.deepEqual(url.rows.map((r) => r.runId), [r3, r2, r1]);
    assert.deepEqual(Object.keys(url.rows[0]!).sort(), ["createdAt", "drops", "environmentName", "previous", "runId", "runs", "values"]);
    assert.deepEqual(url.rows[0], { runId: r3, createdAt: at(3), environmentName: "Staging", runs: 1, values: m({ lcpMs: 2200, performance: 86, cls: null }), previous: m({ lcpMs: 2100, performance: 88 }), drops: [] });
    assert.equal(url.rows[2]!.runs, 3);
    assert.equal(url.rows[2]!.previous, null, "the oldest has none");
    assert.deepEqual(url.rows[2]!.drops, []);
    assert.equal(url.rows[0]!.values.cls, null, "null stays null, never 0");
    // "Up to and including this run": viewing r2 does not show r3.
    assert.deepEqual(runPerformance(f.db, r2).urls[0]!.rows.map((r) => r.runId), [r2, r1]);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("AC17: a row that drops against its predecessor carries the drops; a row that does not carries none", async () => {
  const f = await setup();
  try {
    made(f, { minute: 1, rows: [row(URL_A, { performance: 90, lcpMs: 1000, cls: 0.1 })] });
    const bad = made(f, { minute: 2, rows: [row(URL_A, { performance: 78, lcpMs: 1340, cls: 0.18 })] });
    const fine = made(f, { minute: 3, rows: [row(URL_A, { performance: 77, lcpMs: 1350, cls: 0.18 })] });
    const view = runPerformance(f.db, fine).urls[0]!.rows;
    assert.deepEqual(view.map((r) => names(r.drops)), [[], ["performance", "lcpMs", "cls"], []]);
    assert.deepEqual(view[1]!.drops, [
      { metric: "performance", previous: 90, current: 78, change: 12 },
      { metric: "lcpMs", previous: 1000, current: 1340, change: 34 },
      { metric: "cls", previous: 0.1, current: 0.18, change: 0.08 },
    ]);
    assert.equal(view[1]!.runId, bad);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("AC18: previous and drops come only from the run's own environment; no environment compares with no environment", async () => {
  const f = await setup();
  try {
    const a1 = made(f, { minute: 1, environmentId: f.staging.id, rows: [row(URL_A, { performance: 90 })] });
    const b1 = made(f, { minute: 2, environmentId: f.production.id, rows: [row(URL_A, { performance: 50 })] });
    const a2 = made(f, { minute: 3, environmentId: f.staging.id, rows: [row(URL_A, { performance: 70 })] });
    const n1 = made(f, { minute: 4, rows: [row(URL_A, { performance: 85 })] });
    const b2 = made(f, { minute: 5, environmentId: f.production.id, rows: [row(URL_A, { performance: 20 })] });
    const n2 = made(f, { minute: 6, rows: [row(URL_A, { performance: 60 })] });
    const rows = runPerformance(f.db, n2).urls[0]!.rows;
    assert.deepEqual(rows.map((r) => r.runId), [n2, b2, n1, a2, b1, a1]);
    const by = new Map(rows.map((r) => [r.runId, r]));
    assert.equal(by.get(a1)!.previous, null, "the first of Staging");
    assert.equal(by.get(b1)!.previous, null, "the first of Production: Staging's run is not its previous");
    assert.equal(by.get(a2)!.previous!.performance, 90, "Staging 2 against Staging 1, not Production 1");
    assert.deepEqual(names(by.get(a2)!.drops), ["performance"]);
    assert.equal(by.get(n1)!.previous, null, "the first without an environment, though others exist");
    assert.equal(by.get(b2)!.previous!.performance, 50);
    assert.equal(by.get(n2)!.previous!.performance, 85, "no environment against no environment, skipping Production and Staging");
    assert.deepEqual(by.get(n2)!.drops, [{ metric: "performance", previous: 85, current: 60, change: 25 }]);
    assert.deepEqual([by.get(a1)!.environmentName, by.get(b1)!.environmentName, by.get(n1)!.environmentName], ["Staging", "Production", null]);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("AC18: the environment name is the record's, else the environment's current name, else null; a deleted environment keeps its key and name", async () => {
  const f = await setup();
  try {
    const snapshot = { environment: { id: f.staging.id, name: "Staging at the time", baseUrl: "https://staging.example.test", production: false }, appVersion: null, testCommit: null, notFound: [] };
    const withRecord = made(f, { minute: 1, environmentId: f.staging.id, record: snapshot, rows: [row(URL_A)] });
    const withoutRecord = made(f, { minute: 2, environmentId: f.production.id, rows: [row(URL_A)] });
    f.db.prepare("UPDATE environments SET name = 'Production renamed' WHERE id = ?").run(f.production.id);
    const names1 = (id: string) => runPerformance(f.db, id).urls[0]!.rows.map((r) => r.environmentName);
    assert.deepEqual(names1(withoutRecord), ["Production renamed", "Staging at the time"]);
    // Deleting an environment clears environment_id; the run keeps its key (ADR 0055) and the name.
    deleteEnvironment(f.db, f.production.id);
    const afterDelete = made(f, { minute: 3, rows: [row(URL_A)] });
    assert.equal(getRun(f.db, withoutRecord).environmentId, null);
    const view = runPerformance(f.db, afterDelete).urls[0]!.rows;
    assert.equal(view[0]!.previous, null, "a run with no environment does not compare with the deleted environment's run");
    assert.equal(view.find((r) => r.runId === withoutRecord)!.environmentName, "Production renamed", "the snapshot taken at the deletion");
    assert.equal(view.find((r) => r.runId === withRecord)!.environmentName, "Staging at the time");
    const secondOfDeleted = made(f, { minute: 4, environmentId: null, record: { environment: { id: f.production.id, name: "Production renamed", baseUrl: "x", production: true }, appVersion: null, testCommit: null, notFound: [] }, rows: [row(URL_A, { performance: 10 })] });
    assert.equal(runPerformance(f.db, secondOfDeleted).urls[0]!.rows[0]!.previous!.performance, 90, "same environment key through the record: it finds the earlier run of the deleted environment");
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("AC16: a run lists only its own URLs, in manifest order; another suite's rows and a URL the run lacks are not shown", async () => {
  const f = await setup();
  try {
    const other = createSuite(f.db, f.project.id, { name: "Other", kind: "lighthouse" });
    made(f, { minute: 1, rows: [row(URL_A), row("https://shop.example.test/old-page")] });
    made(f, { minute: 2, suiteId: other.id, rows: [row(URL_A, { performance: 1 })] });
    const run = made(f, { minute: 3, rows: [row(URL_B), row(URL_A)] });
    const view = runPerformance(f.db, run);
    assert.deepEqual(view.urls.map((u) => u.url), [URL_B, URL_A]);
    assert.equal(view.urls[0]!.rows.length, 1, "the cart page has one run");
    assert.equal(view.urls[1]!.rows.length, 2, "the home page: this run and the first, not the other suite's");
    assert.equal(view.urls[1]!.rows[1]!.values.performance, 90);
    assert.equal(view.truncated, false);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("occurrence: two rows of one run with the same stored URL are told apart, and each compares with its own earlier place", async () => {
  const f = await setup();
  try {
    const same = "https://shop.example.test/p?keyword=[redacted]";
    const first = made(f, { minute: 1, rows: [row(same, { performance: 60 }), row(same, { performance: 80 }), row(URL_A)] });
    const second = made(f, { minute: 2, rows: [row(same, { performance: 61 }), row(same, { performance: 81 }), row(URL_A)] });
    const view = runPerformance(f.db, second);
    assert.deepEqual(view.urls.map((u) => [u.url, u.occurrence]), [[same, 1], [same, 2], [URL_A, 1]]);
    assert.deepEqual(view.urls.map((u) => u.rows.map((r) => r.runId)), [[second, first], [second, first], [second, first]]);
    assert.deepEqual(view.urls.map((u) => u.rows[0]!.values.performance), [61, 81, 90]);
    assert.deepEqual(view.urls.map((u) => u.rows[0]!.previous!.performance), [60, 80, 90], "occurrence 2 compares with occurrence 2");
    assert.deepEqual(view.urls.map((u) => u.rows[1]!.previous), [null, null, null]);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("AC21: more than 20 stored runs of a URL: exactly the newest 20 show, and the oldest shown still has its previous from the 21st", async () => {
  const f = await setup();
  try {
    const ids: string[] = [];
    for (let n = 1; n <= 25; n++) ids.push(made(f, { minute: n, rows: [row(URL_A, { performance: 50 + n })] }));
    const newest = runPerformance(f.db, ids[24]!).urls[0]!.rows;
    assert.equal(newest.length, 20);
    assert.deepEqual(newest.map((r) => r.runId), ids.slice(5).reverse());
    assert.equal(newest[19]!.previous!.performance, 50 + 5, "the 21st newest is not shown but is the previous of the 20th");
    // Exactly 20 and 21 stored.
    assert.equal(runPerformance(f.db, ids[19]!).urls[0]!.rows.length, 20);
    assert.equal(runPerformance(f.db, ids[20]!).urls[0]!.rows.length, 20);
    assert.deepEqual(runPerformance(f.db, ids[20]!).urls[0]!.rows.map((r) => r.runId), ids.slice(1, 21).reverse());
    assert.equal(runPerformance(f.db, ids[18]!).urls[0]!.rows.length, 19);
    // An older run's panel: the 20 up to it, not the newest 20.
    assert.deepEqual(runPerformance(f.db, ids[11]!).urls[0]!.rows.map((r) => r.runId), ids.slice(0, 12).reverse());
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("AC16: runs created at the same instant are ordered by insertion; the earlier one's panel does not show the later", async () => {
  const f = await setup();
  try {
    const first = made(f, { minute: 5, rows: [row(URL_A, { performance: 90 })] });
    const second = made(f, { minute: 5, rows: [row(URL_A, { performance: 70 })] });
    assert.deepEqual(runPerformance(f.db, first).urls[0]!.rows.map((r) => r.runId), [first]);
    const view = runPerformance(f.db, second).urls[0]!.rows;
    assert.deepEqual(view.map((r) => r.runId), [second, first]);
    assert.equal(view[0]!.previous!.performance, 90);
    assert.deepEqual(names(view[0]!.drops), ["performance"]);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("AC9: the panel says truncated for a run whose manifest listed more than 50 URLs, and only for it", async () => {
  const f = await setup();
  try {
    const big = made(f, { minute: 1, rows: Array.from({ length: 50 }, (_, n) => row(`https://shop.example.test/p${n}`)), truncated: true });
    const small = made(f, { minute: 2, rows: [row(URL_A)] });
    const view = runPerformance(f.db, big);
    assert.equal(view.truncated, true);
    assert.equal(view.urls.length, 50);
    assert.equal(runPerformance(f.db, small).truncated, false);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("AC24: the panel data holds no person field", async () => {
  const f = await setup();
  try {
    const run = made(f, { minute: 1, rows: [row(URL_A)] });
    made(f, { minute: 2, rows: [row(URL_A)] });
    const keys = new Set<string>();
    JSON.parse(JSON.stringify(runPerformance(f.db, run)), function (key, value) {
      if (key && !/^[0-9]+$/.test(key)) keys.add(key);
      return value;
    });
    const allowed = ["applicable", "truncated", "urls", "url", "occurrence", "rows", "runId", "createdAt", "environmentName", "runs", "values", "previous", "drops", "metric", "current", "change", ...Object.keys(NULLS)];
    assert.deepEqual([...keys].filter((key) => !allowed.includes(key)), [], "only the contract's fields");
  } finally {
    f.db.close();
    await finish(f);
  }
});

// ---------------------------------------------------------------- 21: 1,000 runs, 2 s

// The reference bound is the spec's: 1,000 stored runs of one suite with 50 URLs each. CPU time of this process (the
// query runs in-process); alone about 0.55 s (measured: 546 ms CPU). The gate keeps the small-fixture twins above (the 20-row cap, the environment
// partition) with no time assertion.
test("PERF: AC21: 1,000 runs x 50 URLs: the panel of the newest run reads in under 2 s of CPU time", { timeout: 60_000 }, async (t) => {
  const f = await setup();
  try {
    const urls = Array.from({ length: 50 }, (_, n) => `https://shop.example.test/page-${n}`);
    const insertRun = f.db.prepare("INSERT INTO runs (id, project_id, suite_id, label, target, environment_id, status, source, created_at) VALUES (?, ?, ?, ?, '', ?, 'passed', 'native', ?)");
    const insertRow = f.db.prepare("INSERT INTO run_metrics (run_id, suite_id, seq, url, report_count, lcp_ms, fcp_ms, tbt_ms, speed_index_ms, cls, performance, accessibility, best_practices, seo, truncated) VALUES (?, ?, ?, ?, 1, ?, 1000, 100, 2000, 0.05, ?, 90, 90, 90, 0)");
    let newest = "";
    transaction(f.db, () => {
      for (let n = 0; n < 1000; n++) {
        newest = `RUN-20260101T000000-${String(n).padStart(8, "0")}`;
        insertRun.run(newest, f.project.id, f.suite.id, "run " + n, n % 2 ? f.staging.id : null, at(n));
        urls.forEach((url, seq) => insertRow.run(newest, f.suite.id, seq, url, 1500 + ((n * 7 + seq) % 900), 60 + ((n + seq) % 40)));
      }
    });
    assert.equal(count(f.db, "run_metrics"), 50_000);
    const before = process.cpuUsage();
    const view = runPerformance(f.db, newest);
    const spent = process.cpuUsage(before);
    const ms = (spent.user + spent.system) / 1000;
    t.diagnostic(`panel read: ${Math.round(ms)} ms of CPU time`);
    assert.equal(view.urls.length, 50);
    assert.ok(view.urls.every((u) => u.rows.length === 20));
    assert.ok(ms < 2000, `the panel read took ${Math.round(ms)} ms of CPU time (bound 2000 ms)`);
  } finally {
    f.db.close();
    await finish(f);
  }
});

// ---------------------------------------------------------------- round 2: the panel looks at the suite's newest 500 runs

/** `total` runs of one suite at minutes 1..total (no rows); returns their ids, oldest first. */
function manyRuns(f: Fixture, suiteId: string, total: number): string[] {
  const insert = f.db.prepare("INSERT INTO runs (id, project_id, suite_id, label, target, status, source, created_at) VALUES (?, ?, ?, ?, '', 'passed', 'native', ?)");
  const ids: string[] = [];
  transaction(f.db, () => {
    for (let n = 1; n <= total; n++) {
      const id = `RUN-20260101T000000-${suiteId.slice(0, 4)}${String(n).padStart(8, "0")}`;
      insert.run(id, f.project.id, suiteId, "run " + n, at(n));
      ids.push(id);
    }
  });
  return ids;
}
const put1 = (f: Fixture, runId: string, suiteId: string, over: Partial<Metrics> = {}) => assert.equal(saveRunMetrics(f.db, runId, suiteId, { rows: [row(URL_A, over)], truncated: false }), true);

test("AC21: the previous row is looked up in the suite's newest 500 runs: one 499 runs back is found, one 500 runs back reads none", async () => {
  const f = await setup();
  try {
    // Window of the newest run: runs 101 to 600 (500 runs, itself included).
    const inside = createSuite(f.db, f.project.id, { name: "Inside", kind: "lighthouse" });
    const insideRuns = manyRuns(f, inside.id, 600);
    put1(f, insideRuns[100]!, inside.id, { performance: 95 });
    put1(f, insideRuns[599]!, inside.id, { performance: 60 });
    const found = runPerformance(f.db, insideRuns[599]!).urls[0]!.rows;
    assert.deepEqual(found.map((r) => r.runId), [insideRuns[599], insideRuns[100]]);
    assert.equal(found[0]!.previous!.performance, 95, "run 101 is the 500th newest: inside");
    assert.deepEqual(names(found[0]!.drops), ["performance"]);

    const outside = createSuite(f.db, f.project.id, { name: "Outside", kind: "lighthouse" });
    const outsideRuns = manyRuns(f, outside.id, 600);
    put1(f, outsideRuns[99]!, outside.id, { performance: 95 });
    put1(f, outsideRuns[599]!, outside.id, { performance: 60 });
    const lost = runPerformance(f.db, outsideRuns[599]!).urls[0]!.rows;
    assert.deepEqual(lost.map((r) => r.runId), [outsideRuns[599]], "run 100 is the 501st newest: outside the window");
    assert.equal(lost[0]!.previous, null);
    assert.deepEqual(lost[0]!.drops, []);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("PERF: AC21: 10,000 runs x 3 URLs: the panel of the newest run reads in under 2 s of CPU time, 20 rows a URL at most", { timeout: 120_000 }, async (t) => {
  const f = await setup();
  try {
    const urls = ["https://shop.example.test/", "https://shop.example.test/cart", "https://shop.example.test/pay"];
    const insertRun = f.db.prepare("INSERT INTO runs (id, project_id, suite_id, label, target, environment_id, status, source, created_at) VALUES (?, ?, ?, ?, '', ?, 'passed', 'native', ?)");
    const insertRow = f.db.prepare("INSERT INTO run_metrics (run_id, suite_id, seq, url, report_count, lcp_ms, fcp_ms, tbt_ms, speed_index_ms, cls, performance, accessibility, best_practices, seo, truncated) VALUES (?, ?, ?, ?, 1, ?, 1000, 100, 2000, 0.05, ?, 90, 90, 90, 0)");
    let newest = "";
    transaction(f.db, () => {
      for (let n = 0; n < 10_000; n++) {
        newest = `RUN-20260101T000000-${String(n).padStart(8, "0")}`;
        insertRun.run(newest, f.project.id, f.suite.id, "run " + n, n % 2 ? f.staging.id : null, new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString());
        urls.forEach((url, seq) => insertRow.run(newest, f.suite.id, seq, url, 1500 + ((n * 7 + seq) % 900), 60 + ((n + seq) % 40)));
      }
    });
    assert.equal(count(f.db, "run_metrics"), 30_000);
    const before = process.cpuUsage();
    const view = runPerformance(f.db, newest);
    const spent = process.cpuUsage(before);
    const ms = (spent.user + spent.system) / 1000;
    t.diagnostic(`panel read: ${Math.round(ms)} ms of CPU time`);
    assert.equal(view.urls.length, 3);
    assert.ok(view.urls.every((u) => u.rows.length === 20));
    assert.ok(ms < 2000, `the panel read took ${Math.round(ms)} ms of CPU time (bound 2000 ms)`);
  } finally {
    f.db.close();
    await finish(f);
  }
});
