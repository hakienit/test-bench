import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  caseVersions,
  closeCycle,
  compareRun,
  ConflictError,
  createCase,
  createCycle,
  createIngestToken,
  createProject,
  createRequirement,
  createRun,
  createSuite,
  cycleItems,
  deleteCase,
  failureSignature,
  getCase,
  importCanonicalCases,
  ingestResults,
  InputError,
  linkDefect,
  listCases,
  openDb,
  prepareDataDir,
  projectForToken,
  recordResults,
  runGate,
  saveResults,
  setQuarantine,
  traceability,
  updateCase,
  updateRunStatus,
} from "./index.ts";

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-mgmt-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  return { base, db, project: createProject(db, { name: "P" }) };
}

const step = { action: "Open the page", expected: "It loads" };

test("cases keep versions, link requirements and import idempotently", async () => {
  const { base, db, project } = await setup();
  try {
    createRequirement(db, project.id, { key: "FRD-1", title: "Sign in" });
    assert.throws(() => createCase(db, project.id, { key: "bad key", title: "x" }), (e: unknown) => e instanceof InputError);
    assert.throws(
      () => createCase(db, project.id, { key: "L01", title: "x", requirementKeys: ["NOPE"] }),
      (e: unknown) => e instanceof InputError && e.code === "unknown-requirement",
    );
    const item = createCase(db, project.id, { key: "L01", title: "Sign in", steps: [step], requirementKeys: ["FRD-1"] });
    assert.equal(updateCase(db, item.id, { title: "Sign in" }).version, 1);
    const edited = updateCase(db, item.id, { title: "Sign in with SSO" });
    assert.equal(edited.version, 2);
    assert.deepEqual(caseVersions(db, item.id).map((v) => [v.version, v.title]), [
      [2, "Sign in with SSO"],
      [1, "Sign in"],
    ]);
    const canonical = [
      { id: "L01", module: "Auth", title: "Sign in with SSO", category: "functional", priority: "medium", preconditions: [], steps: [step], tags: [] },
      { id: "L02", module: "Auth", title: "Sign out", category: "functional", priority: "high", preconditions: [], steps: [step], tags: ["smoke"] },
    ];
    assert.deepEqual(importCanonicalCases(db, project.id, canonical), { created: 1, updated: 1, unchanged: 0 });
    assert.deepEqual(importCanonicalCases(db, project.id, canonical), { created: 0, updated: 0, unchanged: 2 });
    // Re-importing the same file keeps a case's status and version.
    const deprecated = updateCase(db, item.id, { status: "deprecated" });
    assert.deepEqual(importCanonicalCases(db, project.id, canonical), { created: 0, updated: 0, unchanged: 2 });
    const reimported = listCases(db, project.id).find((c) => c.key === "L01")!;
    assert.deepEqual([reimported.status, reimported.version], ["deprecated", deprecated.version]);
    const partlyBad = [
      { ...canonical[0]!, id: "L03" },
      { ...canonical[0]!, id: "L04", title: "x".repeat(400) },
    ];
    assert.throws(() => importCanonicalCases(db, project.id, partlyBad), (e: unknown) => e instanceof InputError);
    assert.equal(listCases(db, project.id).length, 2, "a failed import saves none of its cases");
    assert.deepEqual(listCases(db, project.id, { tag: "smoke" }).map((c) => c.key), ["L02"]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("listCases reads every case's requirement keys in one query, with or without filters", async () => {
  const { base, db, project } = await setup();
  try {
    for (const key of ["FRD-1", "FRD-2"]) createRequirement(db, project.id, { key, title: "Requirement " + key });
    const keys = (n: number) => (n % 3 === 0 ? ["FRD-2", "FRD-1"] : n % 3 === 1 ? ["FRD-1"] : []);
    for (let n = 0; n < 30; n++)
      createCase(db, project.id, { key: `K${String(n).padStart(2, "0")}`, title: "Case " + n, folder: n < 15 ? "A" : "B", tags: n % 2 ? ["odd"] : [], requirementKeys: keys(n) });
    let prepared = 0;
    const counted = new Proxy(db, {
      get: (target, name) => {
        if (name === "prepare") return (sql: string) => (prepared++, target.prepare(sql));
        const value = Reflect.get(target, name);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const expected = (n: number) => [...keys(n)].sort();
    const all = listCases(counted, project.id);
    assert.ok(prepared <= 4, `${prepared} statements for 30 cases`);
    assert.deepEqual(all.map((item) => item.requirementKeys), all.map((item) => expected(Number(item.key.slice(1)))));
    for (const [filters, wanted] of [
      [{ tag: "odd" }, (n: number) => n % 2 === 1],
      [{ folder: "B" }, (n: number) => n >= 15],
      [{ search: "Case 2" }, (n: number) => n === 2 || (n >= 20 && n < 30)],
    ] as const) {
      const found = listCases(counted, project.id, filters);
      assert.deepEqual(found.map((item) => [item.key, item.requirementKeys]), all.filter((item) => wanted(Number(item.key.slice(1)))).map((item) => [item.key, item.requirementKeys]), JSON.stringify(filters));
    }
    assert.deepEqual(getCase(db, all[3]!.id).requirementKeys, ["FRD-1", "FRD-2"]);
    assert.deepEqual(listCases(counted, project.id, { search: "no such case" }), []);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("cycles pin case versions and record manual results in bulk", async () => {
  const { base, db, project } = await setup();
  try {
    const a = createCase(db, project.id, { key: "M01", title: "First", steps: [step] });
    createCase(db, project.id, { key: "M02", title: "Second", steps: [step] });
    const cycle = createCycle(db, project.id, { name: "Release 1", tester: "QC" });
    updateCase(db, a.id, { title: "First, edited" });
    assert.equal(updateCase(db, a.id, { owner: "QC lead" }).owner, "QC lead");
    assert.throws(() => updateCase(db, a.id, { owner: "x".repeat(81) }), (e: unknown) => e instanceof InputError && e.code === "too-long");
    const items = cycleItems(db, cycle.id);
    assert.equal(items[0]!.case.title, "First");
    const after = recordResults(db, cycle.id, items.map((item) => ({ caseId: item.caseId, status: "passed" })));
    assert.equal(after.counts.passed, 2);
    recordResults(db, cycle.id, [{ caseId: a.id, status: "failed", note: "Button missing", defectKey: "BUG-1" }]);
    assert.equal(cycleItems(db, cycle.id)[0]!.defectKey, "BUG-1");
    // Step results: kept when a later save sends none, validated when sent.
    recordResults(db, cycle.id, [{ caseId: a.id, status: "failed", steps: [{ status: "failed", actual: "Badge shows 14\r\nlist shows 12" }] }]);
    recordResults(db, cycle.id, [{ caseId: a.id, status: "failed", note: "again" }]);
    assert.deepEqual(cycleItems(db, cycle.id)[0]!.stepResults, [{ status: "failed", actual: "Badge shows 14\nlist shows 12" }]);
    for (const steps of ["x", [{ status: "maybe", actual: "" }], [{ status: "passed", actual: "a".repeat(2001) }]])
      assert.throws(() => recordResults(db, cycle.id, [{ caseId: a.id, status: "passed", steps }]), (e: unknown) => e instanceof InputError);
    closeCycle(db, cycle.id);
    assert.throws(() => recordResults(db, cycle.id, [{ caseId: a.id, status: "passed" }]), (e: unknown) => e instanceof InputError && e.code === "cycle-closed");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("TB-049: a case any cycle holds cannot be deleted; results survive; free cases delete", async () => {
  const { base, db, project } = await setup();
  try {
    const [run, planned, free] = ["R01", "R02", "R03"].map((key) => createCase(db, project.id, { key, title: key, steps: [step] }));
    const cycle = createCycle(db, project.id, { name: "C1", caseIds: [run!.id, planned!.id] });
    recordResults(db, cycle.id, [{ caseId: run!.id, status: "passed" }]);
    for (const item of [run!, planned!])
      assert.throws(() => deleteCase(db, item.id), (e: unknown) => e instanceof ConflictError && e.message === "case-in-cycle");
    assert.equal(cycleItems(db, cycle.id).length, 2, "cycle rows and results are still there");
    assert.equal(cycleItems(db, cycle.id).find((i) => i.caseId === run!.id)?.status, "passed");
    assert.equal(caseVersions(db, run!.id).length, 1, "versions are still there");
    deleteCase(db, free!.id);
    assert.throws(() => getCase(db, free!.id));
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("run comparison, failure groups and the quarantine gate", async () => {
  const { base, db, project } = await setup();
  try {
    const suite = createSuite(db, project.id, { name: "UI", kind: "playwright" });
    const result = (caseId: string, status: "passed" | "failed", message: string | null = null) => ({
      caseId,
      title: caseId,
      file: null,
      status,
      durationMs: 1,
      retries: 0,
      flaky: false,
      errorCode: status === "failed" ? "assertion-failed" : null,
      message,
    });
    const run = (items: ReturnType<typeof result>[]) => {
      const r = createRun(db, { projectId: project.id, suiteId: suite.id, label: "UI" });
      updateRunStatus(db, r.id, "running");
      saveResults(db, r.id, items);
      updateRunStatus(db, r.id, items.some((i) => i.status === "failed") ? "failed" : "passed");
      return r;
    };
    run([result("A01", "failed", "x"), result("B01", "passed"), result("C01", "passed")]);
    const second = run([
      result("A01", "passed"),
      result("B01", "failed", 'Timeout 5000ms waiting for "Save"'),
      result("C01", "failed", 'Timeout 3000ms waiting for "Cancel"'),
    ]);
    const diff = compareRun(db, second.id);
    assert.deepEqual(diff.recovered.map((c) => c.caseId), ["A01"]);
    assert.deepEqual(diff.newFailures.map((c) => c.caseId), ["B01", "C01"]);
    assert.deepEqual(diff.firstTimeFailures.map((c) => c.caseId), ["B01", "C01"]);
    assert.equal(diff.groups.length, 1);
    assert.equal(failureSignature({ errorCode: "assertion-failed", message: 'Timeout 5000ms waiting for "Save"' }), "assertion-failed: Timeout #ms waiting for …");

    assert.equal(runGate(db, second.id).passed, false);
    setQuarantine(db, project.id, { caseKey: "B01", reason: "Flaky selector", owner: "QA", days: 7 });
    setQuarantine(db, project.id, { caseKey: "C01", reason: "Known bug", owner: "QA" });
    const gate = runGate(db, second.id);
    assert.deepEqual([gate.passed, gate.blockingFailures, gate.quarantinedFailures], [true, 0, 2]);
    // A blocking failure after 500 quarantined ones (past one listResults page) still fails the gate.
    const big = run([...Array.from({ length: 500 }, (_, i) => result("B01-" + i.toString(16).toUpperCase().padStart(6, "0"), "failed")), result("D01", "failed")]);
    const bigGate = runGate(db, big.id);
    assert.deepEqual([bigGate.passed, bigGate.blockingFailures, bigGate.quarantinedFailures], [false, 1, 500]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("run comparison orders runs with equal or back-dated created_at by insertion", async () => {
  const { base, db, project } = await setup();
  try {
    const suite = createSuite(db, project.id, { name: "UI", kind: "playwright" });
    const run = (status: "passed" | "failed", createdAt: string, caseId = "A01") => {
      const r = createRun(db, { projectId: project.id, suiteId: suite.id, label: "UI" });
      updateRunStatus(db, r.id, "running");
      saveResults(db, r.id, [{ caseId, title: caseId, file: null, status, durationMs: 1, retries: 0, flaky: false, errorCode: status === "failed" ? "assertion-failed" : null, message: null }]);
      updateRunStatus(db, r.id, status);
      db.prepare("UPDATE runs SET created_at = ? WHERE id = ?").run(createdAt, r.id);
      return r;
    };
    const t = "2026-01-01T00:00:00.000Z";
    const first = run("failed", t);
    const second = run("failed", t);
    assert.equal(compareRun(db, second.id).previousRunId, first.id);
    assert.equal(compareRun(db, first.id).previousRunId, null);
    // Earlier-inserted run with the same timestamp failed A01 already: not a first-time failure.
    assert.deepEqual(compareRun(db, second.id).firstTimeFailures, []);
    assert.deepEqual(compareRun(db, first.id).firstTimeFailures.map((c) => c.caseId), ["A01"]);
    // Back-dated run inserted later: the previous run is the latest created_at, not the latest insert.
    run("passed", "2025-06-01T00:00:00.000Z");
    const third = run("passed", "2026-02-01T00:00:00.000Z");
    assert.equal(compareRun(db, third.id).previousRunId, second.id);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("traceability joins requirements, cases, automation, manual results and defects", async () => {
  const { base, db, project } = await setup();
  try {
    createRequirement(db, project.id, { key: "FRD-2", title: "Leave" });
    createRequirement(db, project.id, { key: "FRD-3", title: "Uncovered" });
    const item = createCase(db, project.id, { key: "LV01", title: "Request leave", steps: [step], requirementKeys: ["FRD-2"] });
    createCase(db, project.id, { key: "LV02", title: "No requirement", steps: [step] });
    ingestResults(db, project.id, { label: "CI", results: [{ caseId: "LV01", title: "LV01", file: null, status: "failed", durationMs: 1, retries: 0, flaky: false, errorCode: "assertion-failed", message: null }] });
    const cycle = createCycle(db, project.id, { name: "C", caseIds: [item.id] });
    recordResults(db, cycle.id, [{ caseId: item.id, status: "passed" }]);
    linkDefect(db, project.id, { key: "HB-9", url: "https://tracker.example.test/HB-9", caseKey: "LV01" });
    const matrix = traceability(db, project.id);
    const frd2 = matrix.requirements.find((r) => r.key === "FRD-2")!;
    assert.equal(frd2.covered, true);
    assert.equal(frd2.cases[0]!.automated?.status, "failed");
    assert.equal(frd2.cases[0]!.manual?.status, "passed");
    assert.deepEqual(frd2.cases[0]!.defects, [{ key: "HB-9", url: "https://tracker.example.test/HB-9" }]);
    assert.equal(matrix.requirements.find((r) => r.key === "FRD-3")!.covered, false);
    assert.deepEqual(matrix.unlinkedCases.map((c) => c.key), ["LV02"]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("ingest tokens are stored hashed and map to their project", async () => {
  const { base, db, project } = await setup();
  try {
    const { token } = createIngestToken(db, project.id, "GitLab CI");
    assert.equal(projectForToken(db, token), project.id);
    assert.equal(projectForToken(db, token.slice(0, -1) + (token.endsWith("x") ? "y" : "x")), null);
    assert.ok(!JSON.stringify(db.prepare("SELECT * FROM ingest_tokens").all()).includes(token));
    const run = ingestResults(db, project.id, { label: "CI", results: [] });
    assert.equal(run.source, "ingest");
    assert.equal(run.status, "passed");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

const TIE = "2026-03-01T10:00:00.000Z";

test("AC3: traceability shows the later of two tied runs for a case that passed then failed", async () => {
  const { base, db, project } = await setup();
  try {
    const suite = createSuite(db, project.id, { name: "S", kind: "vitest" });
    createCase(db, project.id, { key: "X01", title: "X", steps: [step] });
    const a = createRun(db, { projectId: project.id, suiteId: suite.id, label: "S", createdAt: TIE });
    const b = createRun(db, { projectId: project.id, suiteId: suite.id, label: "S", createdAt: TIE });
    // The old query passed only by accident of the runs_project index scan order (rowid ascending inside a tie).
    // This pins the rule (later run wins a tie) so a planner change cannot flip it.
    for (const [run, status] of [[b, "failed"], [a, "passed"]] as const) {
      updateRunStatus(db, run.id, "running");
      saveResults(db, run.id, [{ caseId: "X01", title: "X", file: null, status, durationMs: 1, retries: 0, flaky: false, errorCode: null, message: null }]);
      updateRunStatus(db, run.id, status);
    }
    const row = traceability(db, project.id).unlinkedCases.find((c) => c.key === "X01")!;
    assert.equal(row.automated?.status, "failed");
    assert.equal(row.automated?.runId, b.id);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("traceability shows the last saved result when one run saves the same case twice", async () => {
  const { base, db, project } = await setup();
  try {
    const suite = createSuite(db, project.id, { name: "S", kind: "vitest" });
    createCase(db, project.id, { key: "X01", title: "X", steps: [step] });
    const run = createRun(db, { projectId: project.id, suiteId: suite.id, label: "S", createdAt: TIE });
    updateRunStatus(db, run.id, "running");
    const result = (status: "passed" | "failed") => ({ caseId: "X01", title: "X", file: null, status, durationMs: 1, retries: 0, flaky: false, errorCode: null, message: null });
    saveResults(db, run.id, [result("passed"), result("failed")]);
    updateRunStatus(db, run.id, "failed");
    const row = traceability(db, project.id).unlinkedCases.find((c) => c.key === "X01")!;
    assert.equal(row.automated?.status, "failed");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC4: traceability picks per case, so a case only in the earlier tied run keeps that run", async () => {
  const { base, db, project } = await setup();
  try {
    const suite = createSuite(db, project.id, { name: "S", kind: "vitest" });
    createCase(db, project.id, { key: "X01", title: "X01", steps: [step] });
    const finish = (caseId: string) => {
      const run = createRun(db, { projectId: project.id, suiteId: suite.id, label: "S", createdAt: TIE });
      updateRunStatus(db, run.id, "running");
      saveResults(db, run.id, [{ caseId, title: caseId, file: null, status: "passed", durationMs: 1, retries: 0, flaky: false, errorCode: null, message: null }]);
      updateRunStatus(db, run.id, "passed");
      return run;
    };
    const a = finish("X01");
    finish("Z01");
    const row = traceability(db, project.id).unlinkedCases.find((c) => c.key === "X01")!;
    assert.equal(row.automated?.runId, a.id);
    assert.equal(row.automated?.status, "passed");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
