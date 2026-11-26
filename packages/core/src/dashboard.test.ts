import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  catalog,
  createCase,
  createCycle,
  createProject,
  createRun,
  createRequirement,
  createSuite,
  openDb,
  prepareDataDir,
  projectDashboard,
  projectSummary,
  recordResults,
  saveResults,
  search,
  updateRunStatus,
} from "./index.ts";

test("catalog, summary, dashboard and search read one project's cases and runs", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-dash-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const project = createProject(db, { name: "P" });
    const suite = createSuite(db, project.id, { name: "UI", kind: "playwright" });
    const result = (caseId: string, status: "passed" | "failed", message: string | null = null) => ({
      caseId,
      title: caseId + " title",
      file: "e2e/a.spec.ts",
      status,
      durationMs: 1,
      retries: 0,
      flaky: false,
      errorCode: status === "failed" ? "assertion-failed" : null,
      message,
    });
    const statuses: Array<Record<string, "passed" | "failed">> = [
      { L01: "failed", L02: "passed", L03: "passed" },
      { L01: "failed", L02: "failed", L03: "passed" },
      { L01: "failed", L02: "passed", L03: "passed" },
    ];
    for (const set of statuses) {
      const run = createRun(db, { projectId: project.id, suiteId: suite.id, label: "UI" });
      updateRunStatus(db, run.id, "running");
      saveResults(db, run.id, Object.entries(set).map(([key, status]) => result(key, status, status === "failed" ? "Timeout waiting for node" : null)));
      updateRunStatus(db, run.id, Object.values(set).includes("failed") ? "failed" : "passed");
    }
    createCase(db, project.id, { key: "L03", title: "Repository L03", steps: [{ action: "a", expected: "b" }] });
    createCase(db, project.id, { key: "M01", title: "Manual only", owner: "Lan", steps: [{ action: "a", expected: "b" }] });
    const blocked = createCase(db, project.id, { key: "M02", title: "Blocked manual", steps: [{ action: "a", expected: "b" }] });
    const cycle = createCycle(db, project.id, { name: "Sprint", caseIds: [blocked.id] });
    recordResults(db, cycle.id, [{ caseId: blocked.id, status: "blocked" }]);

    const entries = catalog(db, project.id);
    const byKey = Object.fromEntries(entries.map((entry) => [entry.key, entry]));
    assert.equal(byKey.L03!.source, "both");
    assert.equal(byKey.L03!.title, "Repository L03");
    assert.equal(byKey.L01!.source, "auto");
    assert.equal(byKey.L01!.failedInLast5, 3);
    assert.equal(byKey.L02!.flips, 2);
    assert.equal(byKey.M01!.latest, null);
    assert.equal(byKey.M01!.owner, "Lan");
    assert.equal(byKey.L01!.owner, "");

    const summary = projectSummary(db, project.id);
    assert.deepEqual(summary.views, { failing: 1, neverRun: 1, flaky: 1 });
    assert.equal(summary.cases, 5);

    const dashboard = projectDashboard(db, project.id);
    assert.deepEqual(dashboard.counts, { failed: 1, flaky: 1, noResult: 1 });
    assert.deepEqual(dashboard.attention.items.map((item) => [item.key, item.kind]), [
      ["L01", "Failed 3 of 3"],
      ["L02", "2 flips in 3"],
      ["M02", "Blocked"],
      ["M01", "Never run"],
    ]);
    assert.equal(dashboard.suites[0]!.history.length, 3);
    assert.equal(dashboard.qc?.counts.blocked, 1);

    const found = search(db, project.id, "timeout", true);
    assert.equal(found.errors.length, 4);
    assert.deepEqual(search(db, project.id, "manual", true).cases.map((item) => item.key), ["M01", "M02"]);
    assert.match(String(found.errors[0]!.createdAt), /^\d{4}-\d\d-\d\dT/);

    for (const key of ["REQ-9", "REQ-1"]) createRequirement(db, project.id, { key, title: "Pay by Card 100%" });
    createRequirement(db, project.id, { key: "OTHER", title: "Unrelated" });
    const hits = search(db, project.id, "req-", true).requirements;
    assert.deepEqual(hits.map((item) => item.key), ["REQ-1", "REQ-9"]);
    assert.deepEqual(Object.keys(hits[0]!).sort(), ["id", "key", "title"]);
    assert.deepEqual(search(db, project.id, "pay by CARD", true).requirements.length, 2);
    assert.equal(search(db, project.id, "100%", true).requirements.length, 2);
    assert.equal(search(db, project.id, "%%", true).requirements.length, 0);
    assert.deepEqual(search(db, project.id, "req-", false).requirements, []);
    assert.deepEqual(search(db, project.id, "r", true).requirements, []);
    const long = search(db, project.id, "x".repeat(5000), true);
    assert.deepEqual([long.cases, long.runs, long.errors, long.requirements], [[], [], [], []]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("catalog keeps hash-suffixed case IDs in time order under their title ID", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-dash-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const project = createProject(db, { name: "P" });
    const suite = createSuite(db, project.id, { name: "UI", kind: "playwright" });
    const runs = [
      { caseId: "H01-ABC123", status: "failed", at: "2026-01-01T00:00:00.000Z" },
      { caseId: "H01-DEF456", status: "passed", at: "2026-01-02T00:00:00.000Z" },
    ] as const;
    const ids = runs.map(({ caseId, status, at }) => {
      const run = createRun(db, { projectId: project.id, suiteId: suite.id, label: "UI", createdAt: at });
      updateRunStatus(db, run.id, "running");
      saveResults(db, run.id, [{ caseId, title: "H01", file: null, status, durationMs: 1, retries: 0, flaky: false, errorCode: null, message: null }]);
      updateRunStatus(db, run.id, status);
      return run.id;
    });
    const entry = catalog(db, project.id).find((item) => item.key === "H01")!;
    assert.deepEqual(entry.history.map((item) => item.runId), [ids[1], ids[0]]);
    assert.deepEqual([entry.latest, entry.latestRunId, entry.latestAt], ["passed", ids[1], runs[1].at]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("catalog orders runs with equal created_at by insertion, newest first", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-dash-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const project = createProject(db, { name: "P" });
    const suite = createSuite(db, project.id, { name: "UI", kind: "playwright" });
    const statuses = ["passed", "failed", "passed", "failed", "passed"] as const;
    const ids = statuses.map((status) => {
      const run = createRun(db, { projectId: project.id, suiteId: suite.id, label: "UI" });
      updateRunStatus(db, run.id, "running");
      saveResults(db, run.id, [{ caseId: "T01", title: "T01", file: null, status, durationMs: 1, retries: 0, flaky: false, errorCode: null, message: null }]);
      updateRunStatus(db, run.id, status);
      return run.id;
    });
    db.prepare("UPDATE runs SET created_at = '2026-01-01T00:00:00.000Z' WHERE project_id = ?").run(project.id);
    const entry = catalog(db, project.id).find((item) => item.key === "T01")!;
    assert.deepEqual(entry.history.map((item) => item.runId), [...ids].reverse());
    assert.equal(entry.latestRunId, ids[4]);
    assert.equal(entry.flips, 4);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

const TIE = "2026-03-01T10:00:00.000Z";
const outcome = { title: "T01", file: null, durationMs: 1, retries: 0, flaky: false, errorCode: null, message: null };

test("AC13: a suite's 12-run history keeps the later of two tied oldest runs", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-dash-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const project = createProject(db, { name: "P" });
    const suite = createSuite(db, project.id, { name: "UI", kind: "playwright" });
    const ids = Array.from({ length: 13 }, (_, i) => {
      // The two oldest (A, B) are tied; each later run is one minute newer.
      const createdAt = i < 2 ? TIE : new Date(Date.parse(TIE) + i * 60_000).toISOString();
      const run = createRun(db, { projectId: project.id, suiteId: suite.id, label: "UI", createdAt });
      updateRunStatus(db, run.id, "running");
      saveResults(db, run.id, [{ ...outcome, caseId: "T01", status: "passed" }]);
      updateRunStatus(db, run.id, "passed");
      return run.id;
    });
    const history = projectDashboard(db, project.id).suites.find((s) => s.id === suite.id)!.history;
    assert.equal(history.length, 12);
    assert.equal(history[0]!.id, ids[1], "oldest shown is B, not A");
    assert.equal(history.at(-1)!.id, ids[12]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC14: recent runs keep the later of two tied oldest runs", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-dash-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const project = createProject(db, { name: "P" });
    const suite = createSuite(db, project.id, { name: "UI", kind: "playwright" });
    const ids = Array.from({ length: 6 }, (_, i) => {
      const createdAt = i < 2 ? TIE : new Date(Date.parse(TIE) + i * 60_000).toISOString();
      return createRun(db, { projectId: project.id, suiteId: suite.id, label: "UI", createdAt }).id;
    });
    const { recent } = projectDashboard(db, project.id);
    assert.equal(recent.length, 5);
    assert.equal(recent.at(-1)!.id, ids[1], "oldest shown is B, not A");
    assert.equal(recent[0]!.id, ids[5]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
