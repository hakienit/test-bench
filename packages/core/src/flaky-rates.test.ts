import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProject, createRun, createSuite, flakyRates, flakyTrend, openDb, prepareDataDir, saveResults, updateRunStatus, type Db, type NewResult } from "./index.ts";

// TB-083a B1: flaky rate ranking and per-case trend, below the HTTP layer.

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb083a-core-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  const project = createProject(db, { name: "P" });
  const suite = createSuite(db, project.id, { name: "UI", kind: "playwright" });
  return { base, db, project, suite };
}

const DAY = 86_400_000;
const result = (caseId: string, status: "passed" | "failed" | "skipped", flaky = false): NewResult => ({
  caseId, title: caseId, file: null, status, durationMs: 1, retries: 0, flaky, errorCode: null, message: null,
});

/** One run of the given status `ago` ms in the past holding `results`. */
function seed(db: Db, projectId: string, suiteId: string, results: NewResult[], ago = 0, status: "passed" | "failed" | "cancelled" = "passed") {
  const run = createRun(db, { projectId, suiteId, label: "R", createdAt: new Date(Date.now() - ago).toISOString() });
  updateRunStatus(db, run.id, "running");
  saveResults(db, run.id, results);
  updateRunStatus(db, run.id, status);
  return run;
}

const window30 = { days: 30 as const };

test("hash suffix folds into the title key; other suffixes do not", async () => {
  const { base, db, project, suite } = await setup();
  try {
    seed(db, project.id, suite.id, [
      result("login", "passed", true), result("login-A1B2C3", "passed"), result("login-a1b2c3", "passed", true),
      result("login-A1B2C", "passed", true), result("login-foo", "passed", true), result("login!", "passed", true), result("loginX", "passed", true),
    ]);
    const rates = flakyRates(db, project.id, window30);
    assert.deepEqual(rates.find((row) => row.caseKey === "login"), { caseKey: "login", flaky: 1, results: 2, rate: 0.5 });
    for (const key of ["login-a1b2c3", "login-A1B2C", "login-foo", "login!", "loginX"]) assert.equal(rates.find((row) => row.caseKey === key)?.results, 1, key);
    assert.equal(rates.some((row) => row.caseKey === "login-A1B2C3"), false);
    // The trend of `login` counts `login` and `login-A1B2C3` only: a lower-case or longer suffix and a prefix match are other cases.
    const trend = flakyTrend(db, project.id, "login", window30);
    assert.equal(trend.points.length, 1);
    assert.deepEqual([trend.points[0]!.flaky, trend.points[0]!.results], [1, 2]);
    // A hash-suffixed id is not itself a key, and an unknown key has no points.
    assert.deepEqual(flakyTrend(db, project.id, "login-A1B2C3", window30).points, []);
    assert.deepEqual(flakyTrend(db, project.id, "nope", window30).points, []);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("a case whose folded ids span runs sums both counts; clean cases are left out", async () => {
  const { base, db, project, suite } = await setup();
  try {
    seed(db, project.id, suite.id, [result("a", "passed", true), result("clean", "passed")]);
    seed(db, project.id, suite.id, [result("a-ABCDEF", "passed"), result("clean", "passed")], DAY);
    assert.deepEqual(flakyRates(db, project.id, window30), [{ caseKey: "a", flaky: 1, results: 2, rate: 0.5 }]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("ranking: highest rate first, equal rates (1/3 and 2/6) tied by key, exact compare", async () => {
  const { base, db, project, suite } = await setup();
  try {
    const flakyOf = (key: string, flaky: number, total: number) =>
      Array.from({ length: total }, (_, i) => result(key, "passed", i < flaky));
    // One run per result so each case's results come from distinct finished runs.
    const plan: Array<[string, number, number]> = [["zeta", 2, 6], ["alpha", 1, 3], ["top", 1, 2], ["low", 1, 10]];
    for (const [key, flaky, total] of plan) for (const item of flakyOf(key, flaky, total)) seed(db, project.id, suite.id, [item]);
    assert.deepEqual(
      flakyRates(db, project.id, window30).map((row) => [row.caseKey, row.flaky, row.results]),
      [["top", 1, 2], ["alpha", 1, 3], ["zeta", 2, 6], ["low", 1, 10]],
    );
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("only finished runs and passed-or-failed results count; the window is rolling", async () => {
  const { base, db, project, suite } = await setup();
  try {
    seed(db, project.id, suite.id, [result("x", "passed", true), result("x", "skipped")], 0);
    seed(db, project.id, suite.id, [result("x", "passed", true)], 0, "cancelled");
    seed(db, project.id, suite.id, [result("x", "failed")], 5 * DAY);
    seed(db, project.id, suite.id, [result("x", "passed")], 20 * DAY);
    seed(db, project.id, suite.id, [result("x", "passed", true)], 40 * DAY);
    assert.deepEqual(flakyRates(db, project.id, window30), [{ caseKey: "x", flaky: 1, results: 3, rate: 1 / 3 }]);
    assert.deepEqual(flakyRates(db, project.id, { days: 7 }), [{ caseKey: "x", flaky: 1, results: 2, rate: 0.5 }]);
    const trend = flakyTrend(db, project.id, "x", window30);
    assert.equal(trend.points.length, 3);
    assert.deepEqual(trend.points.map((p) => p.day), [...trend.points.map((p) => p.day)].sort());
    assert.ok(trend.from <= trend.points[0]!.day && trend.points[2]!.day <= trend.to);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("a failed result carrying the flaky flag counts as a result, not as flaky", async () => {
  const { base, db, project, suite } = await setup();
  try {
    seed(db, project.id, suite.id, [result("x", "failed", true), result("y", "passed", true), result("y", "failed", true)]);
    assert.deepEqual(flakyRates(db, project.id, window30), [{ caseKey: "y", flaky: 1, results: 2, rate: 0.5 }]);
    assert.deepEqual(flakyTrend(db, project.id, "x", window30).points.map((p) => [p.flaky, p.results, p.rate]), [[0, 1, 0]]);
    assert.deepEqual(flakyTrend(db, project.id, "y", window30).points.map((p) => [p.flaky, p.results]), [[1, 2]]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("a short key's trend ignores longer ids that share its prefix, hash suffix still folds", async () => {
  const { base, db, project, suite } = await setup();
  try {
    seed(db, project.id, suite.id, [result("TC", "passed", true), result("TC-ABCDEF", "passed"), result("TC-1", "passed"), result("TC-ABCDEFG", "passed")]);
    const [point] = flakyTrend(db, project.id, "TC", window30).points;
    assert.deepEqual([point!.flaky, point!.results], [1, 2]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("another project's runs never count", async () => {
  const { base, db, project, suite } = await setup();
  try {
    const other = createProject(db, { name: "Q" });
    const otherSuite = createSuite(db, other.id, { name: "UI", kind: "playwright" });
    seed(db, other.id, otherSuite.id, [result("x", "passed", true)]);
    assert.deepEqual(flakyRates(db, project.id, window30), []);
    assert.deepEqual(flakyTrend(db, project.id, "x", window30).points, []);
    assert.equal(suite.projectId, project.id);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("query plans: ranking is driven by runs_project, the trend by results_case", async () => {
  const { base, db } = await setup();
  try {
    const plan = (sql: string, ...values: string[]) =>
      (db.prepare("EXPLAIN QUERY PLAN " + sql).all(...values) as Array<{ detail: string }>).map((row) => row.detail).join("\n");
    const ranking = plan(
      `SELECT r.case_id, SUM(r.status = 'passed' AND r.flaky = 1) AS flaky, COUNT(*) AS results FROM runs u JOIN results r ON r.run_id = u.id
        WHERE u.project_id = ? AND u.created_at >= ? AND u.status IN ('passed', 'failed') AND r.status IN ('passed', 'failed') GROUP BY r.case_id`,
      "p", "2026-01-01",
    );
    assert.match(ranking, /SEARCH u USING INDEX runs_project/);
    const trend = plan(
      `SELECT r.case_id, (r.status = 'passed' AND r.flaky = 1) AS flaky, u.created_at FROM results r CROSS JOIN runs u ON u.id = r.run_id
        WHERE r.case_id >= ? AND r.case_id < ? AND length(r.case_id) IN (?, ?) AND u.project_id = ? AND u.created_at >= ? AND u.status IN ('passed', 'failed')
          AND r.status IN ('passed', 'failed')`,
      "k", "k.", "1", "8", "p", "2026-01-01",
    );
    assert.match(trend, /SEARCH r USING INDEX results_case/);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
