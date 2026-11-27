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
  createPlan,
  createProject,
  createRequirement,
  createEnvironment,
  createRun,
  createSuite,
  cycleItems,
  deleteCase,
  deletePlan,
  deleteProject,
  evaluateGate,
  failureSignature,
  gateView,
  getCase,
  importCanonicalCases,
  ingestResults,
  InputError,
  linkDefect,
  listCases,
  openDb,
  prepareDataDir,
  projectForToken,
  overrideGate,
  recordResults,
  runGate,
  saveGateRules,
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

test("TB-075b AC24a: a case a frozen baseline holds cannot be deleted (case-in-baseline, before case-in-cycle); the plan's deletion frees it; the project's deletion removes every row", async () => {
  const { base, db, project } = await setup();
  try {
    const [held, heldAndRun, free] = ["B01", "B02", "B03"].map((key) => createCase(db, project.id, { key, title: key, steps: [step] }));
    const plan = createPlan(db, project.id, { name: "Release" });
    const baselineRows = (planId: string, ids: string[]) => {
      db.prepare("INSERT INTO plan_baselines (plan_id, case_count, skipped, by_id, by_name, at) VALUES (?, ?, 0, NULL, '', ?)").run(planId, ids.length, new Date().toISOString());
      for (const id of ids) db.prepare("INSERT INTO plan_baseline_items (plan_id, case_id, case_key, case_version) VALUES (?, ?, 'K', 1)").run(planId, id);
    };
    baselineRows(plan.id, [held!.id, heldAndRun!.id]);
    createCycle(db, project.id, { name: "C1", caseIds: [heldAndRun!.id], planId: plan.id });
    for (const item of [held!, heldAndRun!]) {
      assert.throws(() => deleteCase(db, item.id), (e: unknown) => e instanceof ConflictError && e.message === "case-in-baseline", item.id);
      assert.equal(getCase(db, item.id).id, item.id, "the case stays");
    }
    assert.equal(caseVersions(db, held!.id).length, 1, "versions are still there");
    deleteCase(db, free!.id);
    // The plan's deletion removes its baseline; the cycle of the plan goes with it, so the case is free.
    deletePlan(db, plan.id);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM plan_baselines").get() as { n: number }).n, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM plan_baseline_items").get() as { n: number }).n, 0);
    deleteCase(db, held!.id);
    deleteCase(db, heldAndRun!.id);
    assert.throws(() => getCase(db, held!.id));
    // A project with a frozen plan deletes: the plan, its baseline and its cases go in one statement.
    const [again] = ["B04"].map((key) => createCase(db, project.id, { key, title: key, steps: [step] }));
    const frozen = createPlan(db, project.id, { name: "Frozen release" });
    baselineRows(frozen.id, [again!.id]);
    deleteProject(db, project.id);
    for (const name of ["plans", "cases", "plan_baselines", "plan_baseline_items"]) assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get() as { n: number }).n, 0, name);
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

// ---------------------------------------------------------------- TB-073 (ADR 0057): the release gate

const gateResult = (caseId: string, status: "passed" | "failed" | "skipped", flaky = false) => ({
  caseId,
  title: caseId,
  file: null,
  status,
  durationMs: 1,
  retries: flaky ? 1 : 0,
  flaky,
  errorCode: status === "failed" ? "assertion-failed" : null,
  message: null,
});
const gateRules = (over: Partial<{ maxFailed: number; minPassRate: number | null; maxFlaky: number | null; requireEnvironment: boolean }> = {}) => ({
  maxFailed: 100_000,
  minPassRate: null,
  maxFlaky: null,
  requireEnvironment: false,
  ...over,
});
/** `n` results named `<prefix>-1..n` of one status. */
const many = (prefix: string, status: "passed" | "failed" | "skipped", n: number, flaky = false) => Array.from({ length: n }, (_, i) => gateResult(`${prefix}-${i + 1}`, status, flaky));
type GateCheck = { rule: string; limit: number | boolean | null; actual: number | string | null; met: boolean };
const checkOf = (gate: { checks: GateCheck[] }, rule: string) => gate.checks.find((item) => item.rule === rule);

test("TB-073 AC1: with no saved rules the gate answers as before, ruleVersion 0, and the quarantine flow holds through expiry", async (t) => {
  const { base, db, project } = await setup();
  // The clock is the test's: Date only, so the file system and the database keep working.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const run = ingestResults(db, project.id, { label: "CI", results: [gateResult("A01", "failed"), gateResult("B01", "passed")] });
    const legacy = (id: string) => {
      const { passed, blockingFailures, quarantinedFailures, quarantined } = evaluateGate(db, id);
      return { passed, blockingFailures, quarantinedFailures, quarantined };
    };
    assert.deepEqual(legacy(run.id), { passed: false, blockingFailures: 1, quarantinedFailures: 0, quarantined: [] });
    const wrapped = runGate(db, run.id);
    assert.deepEqual([wrapped.passed, wrapped.blockingFailures, wrapped.quarantinedFailures, wrapped.quarantined], [false, 1, 0, []], "runGate gives the same four fields");
    const gate = evaluateGate(db, run.id);
    assert.equal(gate.ruleVersion, 0);
    assert.deepEqual(checkOf(gate, "maxFailed"), { rule: "maxFailed", limit: 0, actual: 1, met: false });
    assert.ok(!Number.isNaN(Date.parse(gate.evaluatedAt)));
    // Quarantined: "Gate passes with quarantine" (passed, with quarantined failures) ...
    setQuarantine(db, project.id, { caseKey: "A01", reason: "Flaky selector", owner: "QA", days: 7 });
    assert.deepEqual(legacy(run.id), { passed: true, blockingFailures: 0, quarantinedFailures: 1, quarantined: ["A01"] });
    assert.equal(evaluateGate(db, run.id).ruleVersion, 0);
    // ... still on the last day, and after the entry expires (the clock moves past 7 days) the failure blocks again.
    t.mock.timers.tick(7 * 86_400_000 - 60_000);
    assert.deepEqual(legacy(run.id), { passed: true, blockingFailures: 0, quarantinedFailures: 1, quarantined: ["A01"] });
    t.mock.timers.tick(120_000);
    assert.deepEqual(legacy(run.id), { passed: false, blockingFailures: 1, quarantinedFailures: 0, quarantined: [] });
    // A run that passed outright passes with no check unmet.
    const green = ingestResults(db, project.id, { label: "Green", results: [gateResult("B01", "passed")] });
    assert.equal(evaluateGate(db, green.id).passed, true);
    assert.ok(evaluateGate(db, green.id).checks.every((item) => item.met));
    // A run that has not finished: one check, "completed", not met.
    const queued = createRun(db, { projectId: project.id, suiteId: null, label: "Queued" });
    const waiting = evaluateGate(db, queued.id);
    assert.equal(waiting.passed, false);
    assert.deepEqual(waiting.checks.map((item) => [item.rule, item.met]), [["completed", false]]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("TB-073 AC6: rule math, one case per rule on both sides of its limit", async () => {
  const { base, db, project } = await setup();
  try {
    let version = 0;
    const use = (rules: ReturnType<typeof gateRules>) => {
      saveGateRules(db, project.id, { baseVersion: version, rules });
      version += 1;
    };
    const gateOf = (results: ReturnType<typeof gateResult>[], extra: { environment?: string } = {}) => evaluateGate(db, ingestResults(db, project.id, { label: "R", results, ...extra }).id);

    // maxFailed: 2 passes with 2 blocking failures, fails with 3.
    use(gateRules({ maxFailed: 2 }));
    const two = gateOf([...many("F", "failed", 2), gateResult("P-1", "passed")]);
    assert.equal(two.ruleVersion, 1);
    assert.deepEqual(checkOf(two, "maxFailed"), { rule: "maxFailed", limit: 2, actual: 2, met: true });
    assert.equal(two.passed, true);
    const three = gateOf([...many("F", "failed", 3), gateResult("P-1", "passed")]);
    assert.deepEqual(checkOf(three, "maxFailed"), { rule: "maxFailed", limit: 2, actual: 3, met: false });
    assert.equal(three.passed, false);
    assert.equal(three.blockingFailures, 3);

    // minPassRate: 95 is met by 19 of 20 and not by 18 of 20; quarantined failures and skips leave the divisor.
    use(gateRules({ minPassRate: 95 }));
    const nineteen = gateOf([...many("P", "passed", 19), gateResult("F-1", "failed")]);
    assert.deepEqual(checkOf(nineteen, "minPassRate"), { rule: "minPassRate", limit: 95, actual: 95, met: true });
    assert.equal(nineteen.passed, true);
    const eighteen = gateOf([...many("P", "passed", 18), ...many("F", "failed", 2)]);
    assert.deepEqual(checkOf(eighteen, "minPassRate"), { rule: "minPassRate", limit: 95, actual: 90, met: false });
    assert.equal(eighteen.passed, false);
    setQuarantine(db, project.id, { caseKey: "Q01", reason: "Known", owner: "QA", days: 7 });
    const quarantined = gateOf([...many("P", "passed", 8), gateResult("Q01", "failed"), gateResult("F-1", "failed")]);
    assert.equal(checkOf(quarantined, "minPassRate")?.actual, 88.9, "8 of (10 - 1 quarantined failure) = 88.9");
    const skipped = gateOf([...many("P", "passed", 19), gateResult("S-1", "skipped")]);
    assert.equal(checkOf(skipped, "minPassRate")?.actual, 100, "a skipped case is not in the divisor");
    const nothing = gateOf([gateResult("S-1", "skipped")]);
    assert.deepEqual(checkOf(nothing, "minPassRate"), { rule: "minPassRate", limit: 95, actual: null, met: true }, "no divisor: met");

    // maxFlaky: 0 fails on one pass-on-retry.
    use(gateRules({ maxFlaky: 0 }));
    const flaky = gateOf([...many("P", "passed", 3), gateResult("FL-1", "passed", true)]);
    assert.deepEqual(checkOf(flaky, "maxFlaky"), { rule: "maxFlaky", limit: 0, actual: 1, met: false });
    assert.equal(flaky.passed, false);
    const steady = gateOf(many("P", "passed", 4));
    assert.deepEqual(checkOf(steady, "maxFlaky"), { rule: "maxFlaky", limit: 0, actual: 0, met: true });
    assert.equal(steady.passed, true);

    // requireEnvironment: an ingested run with no environment fails (actual null); one with environment= passes (TB-071).
    createEnvironment(db, project.id, { name: "Staging", baseUrl: "https://staging.example.test" });
    use(gateRules({ requireEnvironment: true }));
    const bare = gateOf([gateResult("P-1", "passed")]);
    assert.deepEqual(checkOf(bare, "requireEnvironment"), { rule: "requireEnvironment", limit: true, actual: null, met: false });
    assert.equal(bare.passed, false);
    const named = gateOf([gateResult("P-1", "passed")], { environment: "Staging" });
    assert.deepEqual(checkOf(named, "requireEnvironment"), { rule: "requireEnvironment", limit: true, actual: "Staging", met: true });
    assert.equal(named.passed, true);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("TB-073 AC7, AC8: an override keeps the evaluation it overrode; the live answer moves on and the override stays listed", async () => {
  const { base, db, project } = await setup();
  try {
    const run = ingestResults(db, project.id, { label: "CI", results: [gateResult("A01", "failed"), gateResult("B01", "passed")] });
    const refused = (reason: unknown, code: string, field?: string) =>
      assert.throws(
        () => overrideGate(db, run.id, { reason }),
        (e: unknown) => (e instanceof InputError ? e.code === code && (field === undefined || e.field === field) : e instanceof ConflictError && e.message === code),
        String(code),
      );
    refused("too short", "invalid", "reason");
    refused("x".repeat(501), "invalid", "reason");
    refused(undefined, "invalid", "reason");
    const frozen = gateView(db, run.id, { external: false });
    assert.equal(frozen.override, null, "nothing stored by a refused override");
    assert.equal(frozen.decision, "failed");
    overrideGate(db, run.id, { reason: "x".repeat(10) });
    const overridden = gateView(db, run.id, { external: false });
    assert.equal(overridden.decision, "overridden");
    assert.equal(overridden.passed, false, "an override never reads as passed");
    assert.equal(overridden.override?.reason, "x".repeat(10));
    assert.deepEqual(overridden.override?.evaluation.checks, frozen.checks);
    refused("another long reason", "already-overridden");

    // The live answer changes with the rules or the quarantine; the frozen evaluation does not.
    saveGateRules(db, project.id, { baseVersion: 0, rules: gateRules({ maxFailed: 5 }) });
    setQuarantine(db, project.id, { caseKey: "A01", reason: "Known", owner: "QA", days: 7 });
    const later = gateView(db, run.id, { external: false });
    assert.equal(later.passed, true);
    assert.equal(later.decision, "passed", "if the live answer passes, the decision is passed");
    assert.ok(later.override, "the override stays listed");
    assert.equal(later.ruleVersion, 1);
    assert.equal(later.override?.evaluation.ruleVersion, 0);
    assert.deepEqual(later.override?.evaluation.checks, frozen.checks);
    assert.deepEqual(later.override?.evaluation.quarantined, [], "quarantine at the time of the override");

    // A passing gate and an unfinished run cannot be overridden.
    const green = ingestResults(db, project.id, { label: "Green", results: [gateResult("B01", "passed")] });
    assert.throws(() => overrideGate(db, green.id, { reason: "a perfectly good reason" }), (e: unknown) => e instanceof ConflictError && e.message === "gate-passed");
    const queued = createRun(db, { projectId: project.id, suiteId: null, label: "Queued" });
    assert.throws(() => overrideGate(db, queued.id, { reason: "a perfectly good reason" }), (e: unknown) => e instanceof ConflictError && e.message === "run-not-finished");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

/** n results of every kind the gate counts: blocking and quarantined failures (by case id and by base key), skips, flaky and plain passes. */
function mixedResults(n: number) {
  const out: ReturnType<typeof gateResult>[] = [];
  const expected = { blocking: 0, quarantinedFailures: 0, skipped: 0, flaky: 0, passed: 0 };
  for (let i = 0; i < n; i++) {
    const kind = i % 10;
    if (kind === 0) (out.push(gateResult(`C${i}`, "failed")), expected.blocking++);
    else if (kind === 1) (out.push(gateResult(`QB-${i.toString(16).toUpperCase().padStart(6, "0")}`, "failed")), expected.quarantinedFailures++);
    else if (kind === 2) (out.push(gateResult(`C${i}`, "skipped")), expected.skipped++);
    else if (kind === 3) (out.push(gateResult(`C${i}`, "passed", true)), expected.passed++, expected.flaky++);
    else (out.push(gateResult(`C${i}`, "passed")), expected.passed++);
  }
  return { results: out, expected };
}

test("TB-073: the gate math on a mixed run equals a count made from the fixture (twin of the PERF test, no time assertion)", async () => {
  const { base, db, project } = await setup();
  try {
    setQuarantine(db, project.id, { caseKey: "QB", reason: "Known", owner: "QA", days: 7 });
    saveGateRules(db, project.id, { baseVersion: 0, rules: gateRules({ maxFailed: 100, minPassRate: 50, maxFlaky: 5, requireEnvironment: false }) });
    const { results, expected } = mixedResults(300);
    const gate = evaluateGate(db, ingestResults(db, project.id, { label: "Mixed", results }).id);
    const divisor = results.length - expected.skipped - expected.quarantinedFailures;
    const rate = Math.round((expected.passed * 1000) / divisor) / 10;
    assert.deepEqual([gate.blockingFailures, gate.quarantinedFailures, gate.quarantined], [expected.blocking, expected.quarantinedFailures, ["QB"]]);
    assert.deepEqual(checkOf(gate, "maxFailed"), { rule: "maxFailed", limit: 100, actual: expected.blocking, met: true });
    assert.deepEqual(checkOf(gate, "minPassRate"), { rule: "minPassRate", limit: 50, actual: rate, met: true });
    assert.deepEqual(checkOf(gate, "maxFlaky"), { rule: "maxFlaky", limit: 5, actual: expected.flaky, met: false });
    assert.equal(gate.passed, false, "30 flaky passes against 5 allowed");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

// Alone: 16 to 31 ms of CPU for the gate (two queries); the bound is 1 s, over 30x above it. Before the two-query change it took about 1.5 s.
test("PERF: a finished run with 20000 results evaluates the gate in well under a second of CPU time, with the same answer as the count", async (t) => {
  const { base, db, project } = await setup();
  try {
    setQuarantine(db, project.id, { caseKey: "QB", reason: "Known", owner: "QA", days: 7 });
    const { results, expected } = mixedResults(20_000);
    const run = ingestResults(db, project.id, { label: "Big", results });
    const before = process.cpuUsage();
    const gate = evaluateGate(db, run.id);
    const spent = process.cpuUsage(before);
    const cpuMs = (spent.user + spent.system) / 1000;
    assert.deepEqual([gate.blockingFailures, gate.quarantinedFailures], [expected.blocking, expected.quarantinedFailures]);
    assert.equal(checkOf(gate, "maxFlaky")?.actual, expected.flaky);
    t.diagnostic(`gate CPU ms: ${cpuMs.toFixed(1)}`);
    assert.ok(cpuMs < 1000, `the gate of 20000 results took ${cpuMs.toFixed(0)} ms of CPU`);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("TB-073: the gate fingerprint names the state the person saw; an override with an older one is refused with gate-changed and stores nothing; the new one, or none, is accepted", async () => {
  const { base, db, project } = await setup();
  try {
    const fingerprint = (id: string) => (gateView(db, id, { external: false }) as unknown as { fingerprint: string }).fingerprint;
    const stored = (id: string) => gateView(db, id, { external: false }).override;
    const run = ingestResults(db, project.id, { label: "CI", results: [gateResult("A01", "failed"), gateResult("B01", "failed"), gateResult("C01", "passed")] });
    const first = fingerprint(run.id);
    assert.equal(typeof first, "string");
    assert.ok(first.length > 0);
    assert.equal(fingerprint(run.id), first, "the same state reads the same fingerprint (evaluatedAt does not count)");

    // The quarantine changes (the gate still fails: B01 blocks): another state.
    setQuarantine(db, project.id, { caseKey: "A01", reason: "Known", owner: "QA", days: 7 });
    const second = fingerprint(run.id);
    assert.notEqual(second, first);
    assert.equal(gateView(db, run.id, { external: false }).decision, "failed");
    const stale = (value: string) => () => overrideGate(db, run.id, { reason: "a perfectly good reason", fingerprint: value });
    assert.throws(stale(first), (e: unknown) => e instanceof ConflictError && e.message === "gate-changed");
    assert.equal(stored(run.id), null, "nothing stored by the refused override");

    // The rules change: another state again.
    saveGateRules(db, project.id, { baseVersion: 0, rules: gateRules({ maxFailed: 0, minPassRate: 10 }) });
    const third = fingerprint(run.id);
    assert.ok(third !== second && third !== first);
    assert.throws(stale(second), (e: unknown) => e instanceof ConflictError && e.message === "gate-changed");
    assert.throws(stale("not a fingerprint"), (e: unknown) => e instanceof ConflictError && e.message === "gate-changed");
    assert.equal(stored(run.id), null);

    // The one the person read now: accepted; the frozen evaluation is that state.
    overrideGate(db, run.id, { reason: "a perfectly good reason", fingerprint: third });
    assert.equal(stored(run.id)?.evaluation.ruleVersion, 1);
    // A second run, no fingerprint: the live state, as before.
    const other = ingestResults(db, project.id, { label: "CI 2", results: [gateResult("D01", "failed"), gateResult("E01", "failed")] });
    overrideGate(db, other.id, { reason: "a perfectly good reason" });
    assert.equal(stored(other.id)?.reason, "a perfectly good reason");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("TB-073: an errored or a cancelled run cannot be overridden: run-not-finished, nothing stored", async () => {
  const { base, db, project } = await setup();
  try {
    for (const status of ["error", "cancelled"] as const) {
      const run = createRun(db, { projectId: project.id, suiteId: null, label: status });
      updateRunStatus(db, run.id, "running");
      updateRunStatus(db, run.id, status);
      assert.deepEqual(evaluateGate(db, run.id).checks.map((item) => [item.rule, item.met]), [["completed", false]], status);
      assert.throws(() => overrideGate(db, run.id, { reason: "a perfectly good reason" }), (e: unknown) => e instanceof ConflictError && e.message === "run-not-finished", status);
      assert.equal(gateView(db, run.id, { external: false }).override, null, status);
    }
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
