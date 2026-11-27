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
  deleteSuite,
  getRun,
  NotFoundError,
  type Metrics,
  metricDrops,
  openDb,
  prepareDataDir,
  runPerformance,
  saveResults,
  saveRunMetrics,
  transaction,
} from "./index.ts";

const NONE: Metrics = { lcpMs: null, fcpMs: null, tbtMs: null, speedIndexMs: null, cls: null, performance: null, accessibility: null, bestPractices: null, seo: null };
const values = (overrides: Partial<Metrics>): Metrics => ({ ...NONE, ...overrides });
const row = (url: string, overrides: Partial<Metrics> = {}) => ({ url, runs: 1, ...values(overrides) });

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-metrics-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  const project = createProject(db, { name: "P" });
  const suite = createSuite(db, project.id, { name: "LH", kind: "lighthouse" });
  let at = 0;
  const run = (environmentId: string | null = null) =>
    createRun(db, { projectId: project.id, suiteId: suite.id, label: "LH", environmentId, status: "passed", createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, at++)).toISOString() });
  return { base, db, project, suite, run };
}

test("metricDrops: thresholds at their boundaries, nulls never drop, fixed order", () => {
  assert.deepEqual(metricDrops(values({ performance: 80 }), values({ performance: 90 })), [], "10 points");
  assert.deepEqual(metricDrops(values({ performance: 79 }), values({ performance: 90 })), [{ metric: "performance", previous: 90, current: 79, change: 11 }]);
  assert.deepEqual(metricDrops(values({ lcpMs: 1800 }), values({ lcpMs: 1500 })), [], "exactly 20%");
  assert.deepEqual(metricDrops(values({ lcpMs: 1299 }), values({ lcpMs: 1000 })), [], "299 ms");
  assert.deepEqual(metricDrops(values({ lcpMs: 1300 }), values({ lcpMs: 1000 })), [{ metric: "lcpMs", previous: 1000, current: 1300, change: 30 }]);
  assert.deepEqual(metricDrops(values({ tbtMs: 100 }), values({ tbtMs: 0 })), [{ metric: "tbtMs", previous: 0, current: 100, change: null }]);
  assert.deepEqual(metricDrops(values({ cls: 0.15 }), values({ cls: 0.1 })), [], "0.05");
  assert.deepEqual(metricDrops(values({ cls: 0.151 }), values({ cls: 0.1 })), [{ metric: "cls", previous: 0.1, current: 0.151, change: 0.051 }]);
  assert.deepEqual(metricDrops(values({ fcpMs: 9000, speedIndexMs: 9000, seo: null }), values({ fcpMs: 1, speedIndexMs: 1, seo: 100 })), []);
  assert.deepEqual(
    metricDrops(values({ cls: 1, tbtMs: 1000, seo: 0, performance: 0 }), values({ cls: 0, tbtMs: 1, seo: 100, performance: 100 })).map((drop) => drop.metric),
    ["performance", "seo", "tbtMs", "cls"],
  );
});

test("saveRunMetrics: one commit with the results; a failure rolls back only the metrics and is logged by run id", async () => {
  const { base, db, suite, run } = await setup();
  try {
    const first = run();
    transaction(db, () => {
      saveResults(db, first.id, []);
      assert.equal(saveRunMetrics(db, first.id, suite.id, { rows: [row("https://e.test/", { lcpMs: 1 })], truncated: true }), true);
    });
    assert.deepEqual(db.prepare("SELECT seq, url, lcp_ms, truncated FROM run_metrics").all().map((r) => ({ ...r })), [{ seq: 0, url: "https://e.test/", lcp_ms: 1, truncated: 1 }]);
    const second = run();
    db.exec("CREATE TRIGGER no_metrics BEFORE INSERT ON run_metrics BEGIN SELECT RAISE(ABORT, 'no'); END");
    const lines: string[] = [];
    const write = process.stderr.write;
    process.stderr.write = ((line: string) => lines.push(line) > 0) as typeof process.stderr.write;
    try {
      transaction(db, () => {
        saveResults(db, second.id, [{ caseId: "LH-SEO", title: "SEO score 90", file: null, status: "passed", durationMs: 0, retries: 0, flaky: false, errorCode: null, message: null }]);
        assert.equal(saveRunMetrics(db, second.id, suite.id, { rows: [row("https://e.test/")], truncated: false }), false);
      });
    } finally {
      process.stderr.write = write;
    }
    assert.deepEqual(lines, [`runner: metrics-failed ${second.id}\n`]);
    assert.equal(getRun(db, second.id).total, 1, "results kept");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM run_metrics WHERE run_id = ?").get(second.id) as { n: number }).n, 0);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("runPerformance: same-environment previous over all rows, newest 20, occurrences, not applicable, suite deletion", async () => {
  const { base, db, project, suite, run } = await setup();
  try {
    const staging = createEnvironment(db, project.id, { name: "Staging", baseUrl: "https://staging.example.test" });
    const save = (environmentId: string | null, rows: ReturnType<typeof row>[]) => {
      const created = run(environmentId);
      saveRunMetrics(db, created.id, suite.id, { rows, truncated: false });
      return created;
    };
    const a = "https://e.test/a";
    const old = save(null, [row(a, { performance: 99 })]);
    for (let index = 0; index < 21; index++) save(staging.id, [row(a, { performance: 90 })]);
    const latest = save(null, [row(a, { performance: 70 }), row("https://e.test/b"), row(a, { performance: 50 })]);
    save(null, [row(a, { performance: 10 })]);

    const panel = runPerformance(db, latest.id);
    assert.equal(panel.applicable, true);
    assert.deepEqual(panel.urls.map((item) => [item.url, item.occurrence, item.rows.length]), [[a, 1, 20], ["https://e.test/b", 1, 1], [a, 2, 1]]);
    const [mine, ...rest] = panel.urls[0]!.rows;
    assert.equal(mine!.runId, latest.id, "newest first, up to this run");
    assert.equal(mine!.environmentName, null);
    // The previous run without an environment is 23 runs older, past the 20 shown.
    assert.equal(mine!.previous?.performance, 99);
    assert.deepEqual(mine!.drops, [{ metric: "performance", previous: 99, current: 70, change: 29 }]);
    assert.equal(rest[0]!.environmentName, "Staging");
    assert.equal(rest[0]!.previous?.performance, 90);
    assert.equal(panel.urls[2]!.rows[0]!.previous, null, "the second occurrence has no earlier match");
    assert.ok(!panel.urls[0]!.rows.some((item) => item.runId === old.id));

    assert.deepEqual(runPerformance(db, run().id), { applicable: true, truncated: false, urls: [] });
    const other = createSuite(db, project.id, { name: "UI", kind: "playwright" });
    const ui = createRun(db, { projectId: project.id, suiteId: other.id, label: "UI" });
    assert.deepEqual(runPerformance(db, ui.id), { applicable: false, truncated: false, urls: [] });
    assert.throws(() => runPerformance(db, "RUN-1-00000000"), NotFoundError);

    deleteSuite(db, suite.id);
    assert.equal(getRun(db, latest.id).suiteId, null, "the run stays");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM run_metrics").get() as { n: number }).n, 0);
    assert.equal(runPerformance(db, latest.id).applicable, false);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
