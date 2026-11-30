import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProject, createRun, flakyRates, flakyTrend, openDb, prepareDataDir, saveResults, type NewResult } from "./index.ts";

// TB-083a: flaky means a passed result with the retry flag. A failed result that carries the flag counts in `results`, never in `flaky`.

const row = (caseId: string, status: "passed" | "failed", flaky: boolean): NewResult => ({ caseId, title: caseId, file: null, status, durationMs: 1, retries: 0, flaky, errorCode: null, message: null });

test("a failed result with flaky=1 is a result but not a flaky one, in the ranking and in the trend", async () => {
  const base = await mkdtemp(join(tmpdir(), "tbq083a-core-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const project = createProject(db, { name: "P" });
    const run = createRun(db, { projectId: project.id, suiteId: null, label: "R", status: "failed", createdAt: new Date(Date.now() - 3_600_000).toISOString() });
    saveResults(db, run.id, [row("A", "failed", true), row("A", "passed", true), row("A", "passed", false), row("B", "failed", true)]);
    assert.deepEqual(flakyRates(db, project.id, { days: 30 }), [{ caseKey: "A", flaky: 1, results: 3, rate: 1 / 3 }]);
    const [point] = flakyTrend(db, project.id, "A", { days: 30 }).points;
    assert.deepEqual([point!.flaky, point!.results, point!.rate], [1, 3, 1 / 3]);
    assert.deepEqual(flakyTrend(db, project.id, "B", { days: 30 }).points.map((item) => [item.flaky, item.results]), [[0, 1]]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
