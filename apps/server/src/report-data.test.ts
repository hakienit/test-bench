import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCase, createProject, createRun, createSuite, openDb, prepareDataDir, saveResults, setQuarantine, updateRunStatus } from "@test-bench/core";
import { facts } from "@test-bench/reports";
import { buildReportData } from "./report-data.ts";

const result = (caseId: string, status: "passed" | "failed") => ({ caseId, title: caseId + " title", file: "e2e/a.spec.ts", status, durationMs: 5, retries: 0, flaky: false, errorCode: status === "failed" ? "assertion-failed" : null, message: status === "failed" ? "expected 1 to be 2" : null });

test("summary and gate read the newest finished run of each suite inside the range", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-report-data-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const project = createProject(db, { name: "Shop" });
    const suite = createSuite(db, project.id, { name: "UI", kind: "playwright" });
    const other = createSuite(db, project.id, { name: "Unit", kind: "vitest" });
    const finished = (createdAt: string, results: ReturnType<typeof result>[]) => {
      const run = createRun(db, { projectId: project.id, suiteId: suite.id, label: "UI", createdAt });
      updateRunStatus(db, run.id, "running");
      saveResults(db, run.id, results);
      updateRunStatus(db, run.id, results.some((r) => r.status === "failed") ? "failed" : "passed");
      return run;
    };
    finished("2026-09-01T10:00:00.000Z", [result("UI01", "passed"), result("UI02", "passed")]); // outside the range
    finished("2026-10-10T10:00:00.000Z", [result("UI01", "passed"), result("UI02", "failed")]);
    // Newer runs that must not stand in for the latest result: cancelled, errored, still queued.
    for (const status of ["cancelled", "error", "queued"] as const) {
      const run = createRun(db, { projectId: project.id, suiteId: suite.id, label: "UI", createdAt: "2026-10-12T10:00:00.000Z" });
      if (status !== "queued") updateRunStatus(db, run.id, status);
    }
    createCase(db, project.id, { key: "UI02", title: "Second", owner: "QA", steps: [{ action: "a", expected: "b" }] });

    const range = { from: "2026-10-01T00:00:00.000Z", to: "2026-10-15T00:00:00.000Z", now: new Date("2026-10-15T00:00:00.000Z") };
    const gate = buildReportData(db, { projectId: project.id, kind: "gate", ...range, release: " 2.4.0 ", author: "QA lead" });
    const ui = gate.suites.find((s) => s.name === "UI")!;
    assert.equal(ui.last?.failed, 1, "the failed run inside the range, not the cancelled one");
    assert.deepEqual(ui.history, ["F"]);
    assert.equal(gate.suites.find((s) => s.name === other.name)!.last, null);
    assert.deepEqual(gate.failures.map((f) => [f.caseId, f.tracked]), [["UI02", false]]);
    assert.equal(gate.release, "2.4.0");
    assert.equal(gate.author, "QA lead");
    const verdict = facts(gate);
    assert.equal(verdict.verdict, "no-go");
    assert.ok(verdict.failedCriteria.some((c) => c.name === "Every suite ran in the period"));

    // A quarantine covers the failure.
    setQuarantine(db, project.id, { caseKey: "UI02", reason: "Known", owner: "QA", days: 3 });
    assert.equal(buildReportData(db, { projectId: project.id, kind: "gate", ...range }).failures[0]!.tracked, true);

    // Before the range: nothing ran.
    const empty = buildReportData(db, { projectId: project.id, kind: "summary", from: "2026-08-01T00:00:00.000Z", to: "2026-08-02T00:00:00.000Z" });
    assert.deepEqual([empty.runs.length, empty.suites.every((s) => s.last === null)], [0, true]);

    const cases = buildReportData(db, { projectId: project.id, kind: "cases", ...range });
    assert.deepEqual(cases.cases.map((c) => [c.key, c.owner, c.last]), [["UI02", "QA", "failed"]]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

/** A project with a fixed report range and a helper that finishes a run of one suite at a fixed created_at. */
async function tieProject() {
  const base = await mkdtemp(join(tmpdir(), "tb-report-data-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  const project = createProject(db, { name: "Tie" });
  const range = { from: "2026-10-01T00:00:00.000Z", to: "2026-10-15T00:00:00.000Z", now: new Date("2026-10-15T00:00:00.000Z") };
  const finish = (suiteId: string, createdAt: string, status: "passed" | "failed") => {
    const run = createRun(db, { projectId: project.id, suiteId, label: "S", createdAt });
    updateRunStatus(db, run.id, "running");
    saveResults(db, run.id, [result(status === "failed" ? "TIE01" : "OK01", status)]);
    updateRunStatus(db, run.id, status);
    return run;
  };
  return { base, db, project, range, finish };
}

test("AC11: report last run and failures come from the later of two tied runs", async () => {
  const { base, db, project, range, finish } = await tieProject();
  try {
    const suite = createSuite(db, project.id, { name: "Two", kind: "vitest" });
    const tiedAt = "2026-10-10T10:00:00.000Z";
    finish(suite.id, tiedAt, "passed"); // A
    const b = finish(suite.id, tiedAt, "failed"); // B
    const data = buildReportData(db, { projectId: project.id, kind: "gate", ...range });
    assert.equal(data.suites.find((s) => s.name === "Two")!.last?.id, b.id);
    assert.deepEqual(data.failures.map((f) => [f.suite, f.caseId]), [["Two", "TIE01"]]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC12: report history of 10 marks starts at the later of two tied oldest runs", async () => {
  const { base, db, project, range, finish } = await tieProject();
  try {
    const suite = createSuite(db, project.id, { name: "Eleven", kind: "vitest" });
    finish(suite.id, "2026-10-02T10:00:00.000Z", "failed"); // A
    finish(suite.id, "2026-10-02T10:00:00.000Z", "passed"); // B
    for (let day = 3; day <= 11; day++) finish(suite.id, `2026-10-${String(day).padStart(2, "0")}T10:00:00.000Z`, "passed");
    const history = buildReportData(db, { projectId: project.id, kind: "gate", ...range }).suites.find((s) => s.name === "Eleven")!.history;
    assert.equal(history.length, 10);
    assert.equal(history[0], "P", "oldest mark is B (passed), not A (failed)");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
