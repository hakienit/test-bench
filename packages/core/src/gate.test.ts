import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ConflictError,
  createEnvironment,
  createPlan,
  DEFAULT_GATE_RULES,
  getPlan,
  createProject,
  createRun,
  createSuite,
  evaluateGate,
  gateRuleHistory,
  gateRules,
  gateView,
  ingestResults,
  InputError,
  openDb,
  overrideGate,
  prepareDataDir,
  saveGateRules,
  saveResults,
  saveRunMetrics,
  searchAudit,
  setQuarantine,
  updateRunStatus,
  withActor,
  type Metrics,
  type NewResult,
  type UrlMetrics,
} from "./index.ts";

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-gate-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  return { base, db, project: createProject(db, { name: "P" }) };
}

const result = (caseId: string, status: NewResult["status"], flaky = false): NewResult => ({
  caseId,
  title: caseId + " works",
  file: null,
  status,
  durationMs: 1,
  retries: flaky ? 1 : 0,
  flaky,
  errorCode: status === "failed" ? "assertion-failed" : null,
  message: null,
});
const many = (prefix: string, n: number, status: NewResult["status"], flaky = false) => Array.from({ length: n }, (_, i) => result(`${prefix}${i}`, status, flaky));
const rules = (overrides: Record<string, unknown> = {}) => ({ maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false, ...overrides });
const check = (gate: ReturnType<typeof evaluateGate>, rule: string) => gate.checks.find((item) => item.rule === rule)!;
const code = (field: string, value: string) => (e: unknown) => e instanceof InputError && e.field === field && e.code === value;
const conflict = (value: string) => (e: unknown) => e instanceof ConflictError && e.message === value;

test("decision 3: each rule's actual, limit and met; version 0 is today's gate", async () => {
  const { base, db, project } = await setup();
  try {
    const run = (items: NewResult[], status?: "running") => {
      const r = createRun(db, { projectId: project.id, suiteId: null, label: "UI" });
      updateRunStatus(db, r.id, "running");
      saveResults(db, r.id, items);
      if (!status) updateRunStatus(db, r.id, items.some((i) => i.status === "failed") ? "failed" : "passed");
      return r.id;
    };
    const two = run([...many("F", 2, "failed"), ...many("P", 18, "passed")]);
    const three = run([...many("F", 3, "failed"), ...many("P", 17, "passed")]);
    const clean = run(many("P", 20, "passed"));

    // Version 0: no blocking failure allowed, the other rules off.
    let gate = evaluateGate(db, clean);
    assert.equal(gate.ruleVersion, 0);
    assert.equal(gate.passed, true);
    assert.deepEqual(gate.checks.map((item) => [item.rule, item.limit, item.met]), [["maxFailed", 0, true], ["minPassRate", null, true], ["maxFlaky", null, true], ["requireEnvironment", false, true]]);
    assert.equal(evaluateGate(db, two).passed, false);

    saveGateRules(db, project.id, { baseVersion: 0, rules: rules({ maxFailed: 2 }) });
    gate = evaluateGate(db, two);
    assert.deepEqual([gate.ruleVersion, gate.passed, check(gate, "maxFailed").actual], [1, true, 2]);
    assert.deepEqual([evaluateGate(db, three).passed, check(evaluateGate(db, three), "maxFailed").actual], [false, 3]);

    // 19 of 20 is 95.0 and meets 95; 18 of 20 does not.
    saveGateRules(db, project.id, { baseVersion: 1, rules: rules({ maxFailed: 100, minPassRate: 95 }) });
    const nineteen = run([...many("F", 1, "failed"), ...many("P", 19, "passed")]);
    assert.deepEqual([check(evaluateGate(db, nineteen), "minPassRate").actual, evaluateGate(db, nineteen).passed], [95, true]);
    assert.deepEqual([check(evaluateGate(db, two), "minPassRate").actual, evaluateGate(db, two).passed], [90, false]);
    // Skipped results and quarantined failures leave the divisor; nothing left to divide is null and met.
    const skipped = run([...many("S", 10, "skipped"), ...many("Q", 1, "failed"), ...many("P", 19, "passed")]);
    setQuarantine(db, project.id, { caseKey: "Q0", reason: "Known", owner: "QA" });
    gate = evaluateGate(db, skipped);
    assert.deepEqual([check(gate, "minPassRate").actual, gate.blockingFailures, gate.quarantinedFailures, gate.passed], [100, 0, 1, true]);
    const empty = run(many("S", 3, "skipped"));
    assert.deepEqual([check(evaluateGate(db, empty), "minPassRate").actual, check(evaluateGate(db, empty), "minPassRate").met], [null, true]);

    // One pass on a retry fails maxFlaky 0.
    saveGateRules(db, project.id, { baseVersion: 2, rules: rules({ maxFlaky: 0 }) });
    const flaky = run([...many("P", 4, "passed"), result("K0", "passed", true)]);
    assert.deepEqual([check(evaluateGate(db, flaky), "maxFlaky").actual, evaluateGate(db, flaky).passed], [1, false]);
    assert.equal(evaluateGate(db, clean).passed, true);

    // An unfinished run has one check, not met.
    const running = run(many("P", 2, "passed"), "running");
    assert.deepEqual(evaluateGate(db, running).checks, [{ rule: "completed", limit: true, actual: "running", met: false }]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("decision 3: requireEnvironment reads the run record's environment (TB-071 ingest)", async () => {
  const { base, db, project } = await setup();
  try {
    createEnvironment(db, project.id, { name: "staging", baseUrl: "https://staging.example.test" });
    saveGateRules(db, project.id, { baseVersion: 0, rules: rules({ requireEnvironment: true }) });
    const without = ingestResults(db, project.id, { label: "CI", results: [result("A", "passed")] });
    const withEnv = ingestResults(db, project.id, { label: "CI", environment: "staging", results: [result("A", "passed")] });
    assert.deepEqual(check(evaluateGate(db, without.id), "requireEnvironment"), { rule: "requireEnvironment", limit: true, actual: null, met: false });
    assert.deepEqual(check(evaluateGate(db, withEnv.id), "requireEnvironment"), { rule: "requireEnvironment", limit: true, actual: "staging", met: true });
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("rules: validation, versions, conflicts and append-only rows", async () => {
  const { base, db, project } = await setup();
  try {
    assert.deepEqual(gateRules(db, project.id), { version: 0, rules: rules(), note: "", createdAt: null, createdByName: null });
    assert.throws(() => saveGateRules(db, project.id, { baseVersion: 0, rules: { ...rules(), extra: 1 } }), code("rules.extra", "invalid"));
    assert.throws(() => saveGateRules(db, project.id, { baseVersion: 0, rules: { ...rules(), "<b>": 1 } }), code("rules", "invalid"));
    const { maxFlaky: _, ...missing } = rules();
    assert.throws(() => saveGateRules(db, project.id, { baseVersion: 0, rules: missing }), code("rules.maxFlaky", "invalid"));
    assert.throws(() => saveGateRules(db, project.id, { baseVersion: 0, rules: rules({ maxFailed: 100_001 }) }), code("rules.maxFailed", "invalid"));
    assert.throws(() => saveGateRules(db, project.id, { baseVersion: 0, rules: rules({ minPassRate: 95.25 }) }), code("rules.minPassRate", "invalid"));
    assert.throws(() => saveGateRules(db, project.id, { baseVersion: 0, rules: rules({ requireEnvironment: "yes" }) }), code("rules.requireEnvironment", "invalid"));
    assert.throws(() => saveGateRules(db, project.id, { baseVersion: 0, rules: [] }), code("rules", "invalid"));
    assert.throws(() => saveGateRules(db, project.id, { baseVersion: -1, rules: rules() }), code("baseVersion", "invalid"));
    assert.throws(() => saveGateRules(db, project.id, { baseVersion: 0, rules: rules(), note: "x".repeat(501) }), code("note", "invalid"));

    const saved = withActor({ kind: "account", id: "u1", name: "lead" }, () => saveGateRules(db, project.id, { baseVersion: 0, rules: rules({ minPassRate: 99.5 }), note: "Stricter" }));
    assert.deepEqual([saved.version, saved.rules.minPassRate, saved.note, saved.createdByName], [1, 99.5, "Stricter", "lead"]);
    assert.equal(gateRules(db, project.id, { external: true }).createdByName, null);
    assert.throws(() => saveGateRules(db, project.id, { baseVersion: 0, rules: rules() }), conflict("version-changed"));
    saveGateRules(db, project.id, { baseVersion: 1, rules: rules() });
    assert.deepEqual(gateRuleHistory(db, project.id).map((item) => item.version), [2, 1]);
    assert.throws(() => db.prepare("UPDATE gate_rules SET note = 'x'").run(), /append-only/);
    const entries = searchAudit(db, { action: "gate.rules" });
    assert.deepEqual(entries.map((item) => item.detail), [{ projectId: project.id, version: 2 }, { projectId: project.id, version: 1 }]);
    assert.equal(entries[1]!.actor?.name, "lead");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("override: refusals, frozen evaluation, live pass wins, reason never audited", async () => {
  const { base, db, project } = await setup();
  try {
    const r = createRun(db, { projectId: project.id, suiteId: null, label: "UI" });
    updateRunStatus(db, r.id, "running");
    const reason = "Known issue, fix in the next patch";
    assert.throws(() => overrideGate(db, r.id, { reason }), conflict("run-not-finished"));
    saveResults(db, r.id, [result("A01", "failed"), result("B01", "passed")]);
    updateRunStatus(db, r.id, "failed");
    assert.throws(() => overrideGate(db, r.id, { reason: "too short" }), code("reason", "invalid"));
    assert.throws(() => overrideGate(db, r.id, { reason: "x".repeat(501) }), code("reason", "invalid"));

    const view = withActor({ kind: "account", id: "u1", name: "lead" }, () => overrideGate(db, r.id, { reason }));
    assert.deepEqual([view.passed, view.decision, view.override?.reason, view.override?.byName], [false, "overridden", reason, "lead"]);
    assert.equal(gateView(db, r.id, { external: true }).override?.byName, null);
    assert.throws(() => overrideGate(db, r.id, { reason }), conflict("already-overridden"));
    assert.throws(() => db.prepare("UPDATE gate_overrides SET reason = 'x'").run(), /append-only/);

    // Rules change: the live answer follows, the frozen evaluation does not; a live pass reads passed.
    const frozen = gateView(db, r.id).override!.evaluation;
    saveGateRules(db, project.id, { baseVersion: 0, rules: rules({ maxFailed: 5 }) });
    const after = gateView(db, r.id);
    assert.deepEqual([after.decision, after.ruleVersion, after.override?.evaluation], ["passed", 1, frozen]);
    assert.equal(frozen.ruleVersion, 0);
    assert.equal(frozen.checks.find((item) => item.rule === "maxFailed")?.met, false);

    const audit = searchAudit(db, { action: "gate.override" });
    assert.deepEqual(audit.map((item) => item.detail), [{ projectId: project.id, runId: r.id }]);
    assert.ok(!JSON.stringify(searchAudit(db, {})).includes("Known issue"));

    const other = createRun(db, { projectId: project.id, suiteId: null, label: "UI" });
    saveResults(db, other.id, [result("A01", "passed")]);
    updateRunStatus(db, other.id, "passed");
    assert.throws(() => overrideGate(db, other.id, { reason }), conflict("gate-passed"));

    // Errored and cancelled runs are not finished for an override either.
    for (const status of ["error", "cancelled"] as const) {
      const stopped = createRun(db, { projectId: project.id, suiteId: null, label: "UI" });
      updateRunStatus(db, stopped.id, status);
      assert.throws(() => overrideGate(db, stopped.id, { reason }), conflict("run-not-finished"));
    }
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("override precondition: the fingerprint names the answer seen, without its time", async () => {
  const { base, db, project } = await setup();
  try {
    const r = createRun(db, { projectId: project.id, suiteId: null, label: "UI" });
    saveResults(db, r.id, [result("A01", "failed"), result("B01", "failed")]);
    updateRunStatus(db, r.id, "failed");
    const reason = "Known issue, fix in the next patch";
    const seen = evaluateGate(db, r.id).fingerprint;
    assert.match(seen, /^[0-9a-f]{64}$/);
    assert.equal(evaluateGate(db, r.id).fingerprint, seen, "stable between reads");
    assert.throws(() => overrideGate(db, r.id, { reason, fingerprint: 1 }), code("fingerprint", "invalid"));
    // Quarantine changes the answer (still failing): the stale fingerprint is refused and nothing is stored.
    setQuarantine(db, project.id, { caseKey: "A01", reason: "Known", owner: "QA" });
    assert.throws(() => overrideGate(db, r.id, { reason, fingerprint: seen }), conflict("gate-changed"));
    assert.equal(gateView(db, r.id).override, null);
    const now = evaluateGate(db, r.id);
    assert.notEqual(now.fingerprint, seen);
    const made = overrideGate(db, r.id, { reason, fingerprint: now.fingerprint });
    assert.equal(made.decision, "overridden");
    // already-overridden comes before gate-changed.
    assert.throws(() => overrideGate(db, r.id, { reason, fingerprint: seen }), conflict("already-overridden"));
    // Without a fingerprint, the live answer is overridden (as before).
    const other = createRun(db, { projectId: project.id, suiteId: null, label: "UI" });
    saveResults(db, other.id, [result("C01", "failed")]);
    updateRunStatus(db, other.id, "failed");
    assert.equal(overrideGate(db, other.id, { reason }).decision, "overridden");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("TB-075c AC35: an evaluation at a pinned rule version uses that version's rules (0 is the defaults); without one it uses the current rules", async () => {
  const { base, db, project } = await setup();
  try {
    const run = createRun(db, { projectId: project.id, suiteId: null, label: "UI" });
    updateRunStatus(db, run.id, "running");
    saveResults(db, run.id, [...many("F", 2, "failed"), ...many("P", 18, "passed")]);
    updateRunStatus(db, run.id, "failed");
    saveGateRules(db, project.id, { baseVersion: 0, rules: rules({ maxFailed: 2 }) }); // v1 lets two failures pass
    saveGateRules(db, project.id, { baseVersion: 1, rules: rules({ maxFailed: 0, minPassRate: 99 }) }); // v2 is strict
    saveGateRules(db, project.id, { baseVersion: 2, rules: rules({ maxFailed: 5, maxFlaky: 3 }) }); // v3 is current and loose
    const summary = (version?: number) => {
      const gate = version === undefined ? evaluateGate(db, run.id) : evaluateGate(db, run.id, version);
      return [gate.ruleVersion, gate.passed, gate.checks.map((item) => [item.rule, item.limit])];
    };
    assert.deepEqual(summary(), [3, true, [["maxFailed", 5], ["minPassRate", null], ["maxFlaky", 3], ["requireEnvironment", false]]], "no version: the current one");
    assert.deepEqual(summary(2), [2, false, [["maxFailed", 0], ["minPassRate", 99], ["maxFlaky", null], ["requireEnvironment", false]]], "pinned v2");
    assert.deepEqual(summary(1), [1, true, [["maxFailed", 2], ["minPassRate", null], ["maxFlaky", null], ["requireEnvironment", false]]], "pinned v1");
    assert.deepEqual(summary(0), [0, false, [["maxFailed", 0], ["minPassRate", null], ["maxFlaky", null], ["requireEnvironment", false]]], "version 0 is the defaults");
    // The fingerprint names the rules that were used: two versions, two fingerprints; the same version, the same one.
    assert.notEqual(evaluateGate(db, run.id, 1).fingerprint, evaluateGate(db, run.id, 2).fingerprint);
    assert.equal(evaluateGate(db, run.id, 2).fingerprint, evaluateGate(db, run.id, 2).fingerprint);
    // The view passes the version on.
    const strict = gateView(db, run.id, { ruleVersion: 2 });
    assert.deepEqual([strict.ruleVersion, strict.decision, strict.override], [2, "failed", null]);
    assert.equal(gateView(db, run.id, { ruleVersion: 1 }).decision, "passed");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("TB-075c: a pinned rule version that is gone falls back to the built-in defaults in the gate and in the plan read, without throwing", async () => {
  const { base, db, project } = await setup();
  try {
    const run = createRun(db, { projectId: project.id, suiteId: null, label: "UI" });
    updateRunStatus(db, run.id, "running");
    saveResults(db, run.id, [...many("F", 2, "failed"), ...many("P", 18, "passed")]);
    updateRunStatus(db, run.id, "failed");
    saveGateRules(db, project.id, { baseVersion: 0, rules: rules({ maxFailed: 5 }) });
    const plan = createPlan(db, project.id, { name: "Pinned", exitRuleVersion: 1 });
    assert.deepEqual([evaluateGate(db, run.id, 1).passed, getPlan(db, plan.id).exitCriteria.rules.maxFailed], [true, 5]);
    db.prepare("DELETE FROM gate_rules WHERE project_id = ? AND version = 1").run(project.id);
    const gate = evaluateGate(db, run.id, 1);
    assert.deepEqual([gate.ruleVersion, gate.passed, gate.checks[0]!.limit], [1, false, 0], "the gate uses the defaults");
    assert.equal(gateView(db, run.id, { ruleVersion: 1 }).decision, "failed");
    assert.deepEqual(getPlan(db, plan.id).exitCriteria.rules, DEFAULT_GATE_RULES, "the plan read uses the same defaults");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- TB-077b (ADR 0061): budgets are optional gate rule keys

const finish = (f: { base: string }) => rm(f.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const NO_METRICS: Metrics = { lcpMs: null, fcpMs: null, tbtMs: null, speedIndexMs: null, cls: null, performance: null, accessibility: null, bestPractices: null, seo: null };
const urlRow = (url: string, over: Partial<Metrics> = {}): UrlMetrics => ({ url, runs: 1, ...NO_METRICS, lcpMs: 2000, fcpMs: 1000, tbtMs: 100, speedIndexMs: 3000, cls: 0.05, performance: 90, accessibility: 90, bestPractices: 90, seo: 90, ...over });
const FOUR = { maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false };
const ALL_BUDGETS = { maxLcpMs: 2500, maxTbtMs: 200, maxCls: 0.1, minPerformanceScore: 80 };
const BUDGET_RULES = ["maxLcpMs", "maxTbtMs", "maxCls", "minPerformanceScore"];
// The four checks of a run with one passed result, written out by hand: the expected value never comes from evaluateGate.
const PASSED_FOUR = `[{"rule":"maxFailed","limit":0,"actual":0,"met":true},{"rule":"minPassRate","limit":null,"actual":100,"met":true},{"rule":"maxFlaky","limit":null,"actual":0,"met":true},{"rule":"requireEnvironment","limit":false,"actual":null,"met":true}]`;
const fingerprintOf = (version: number, checksJson: string) => sha(`{"ruleVersion":${version},"checks":${checksJson},"quarantined":[]}`);

async function lighthouse() {
  const f = await setup();
  const suite = createSuite(f.db, f.project.id, { name: "Lighthouse", kind: "lighthouse" });
  let minute = 0;
  /** A finished native Lighthouse run of the suite with one passed result (so it counts) and these rows. */
  const run = (rows: UrlMetrics[] | null, status: "passed" | "failed" | "running" | "cancelled" | "error" = "passed") => {
    const made = createRun(f.db, { projectId: f.project.id, suiteId: suite.id, label: "LH " + ++minute, status: "running", createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString() });
    saveResults(f.db, made.id, [result("P1", "passed")]);
    if (rows) assert.equal(saveRunMetrics(f.db, made.id, suite.id, { rows, truncated: false }), true);
    updateRunStatus(f.db, made.id, status);
    return made.id;
  };
  return { ...f, suite, run };
}
const budgetChecks = (gate: ReturnType<typeof evaluateGate>) => gate.checks.filter((item) => BUDGET_RULES.includes(item.rule));
const stored = (db: ReturnType<typeof openDb>, project: string, version: number) => (db.prepare("SELECT rules FROM gate_rules WHERE project_id = ? AND version = ?").get(project, version) as { rules: string }).rules;

test("TB-077b AC25: a four-key version saved before this change gives the same checks, passed and fingerprint as the TB-073 formula, on a Lighthouse run with stored rows", async () => {
  const f = await lighthouse();
  try {
    // A version as the code before this change stored it, inserted as a row (not through today's parser).
    f.db.prepare("INSERT INTO gate_rules (project_id, version, rules, note, created_by, created_by_name, created_at) VALUES (?, 1, ?, '', NULL, '', ?)").run(
      f.project.id,
      '{"maxFailed":0,"minPassRate":null,"maxFlaky":null,"requireEnvironment":false}',
      new Date().toISOString(),
    );
    const run = f.run([urlRow("https://shop.example.test/", { lcpMs: 99_999, cls: 9, performance: 1 })]); // values that would breach any budget
    const gate = evaluateGate(f.db, run);
    assert.equal(JSON.stringify(gate.checks), PASSED_FOUR, "checks, key order included");
    assert.equal(gate.passed, true);
    assert.equal(gate.fingerprint, fingerprintOf(1, PASSED_FOUR));
    assert.deepEqual(gateRules(f.db, f.project.id).rules, FOUR);
    assert.equal(evaluateGate(f.db, run, 0).fingerprint, fingerprintOf(0, PASSED_FOUR), "version 0 is the same formula");
    // A failed run: the same four checks as before.
    const failing = createRun(f.db, { projectId: f.project.id, suiteId: f.suite.id, label: "LH failing", status: "running" });
    saveResults(f.db, failing.id, [result("F1", "failed")]);
    saveRunMetrics(f.db, failing.id, f.suite.id, { rows: [urlRow("https://shop.example.test/")], truncated: false });
    updateRunStatus(f.db, failing.id, "failed");
    const failed = evaluateGate(f.db, failing.id);
    assert.equal(JSON.stringify(failed.checks), '[{"rule":"maxFailed","limit":0,"actual":1,"met":false},{"rule":"minPassRate","limit":null,"actual":0,"met":true},{"rule":"maxFlaky","limit":null,"actual":0,"met":true},{"rule":"requireEnvironment","limit":false,"actual":null,"met":true}]');
    assert.equal(failed.passed, false);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("TB-077b AC25, AC26: a save with the four keys stores exactly the four-key JSON; a null or absent budget is omitted; the answer and GET never carry a null budget key", async () => {
  const f = await setup();
  try {
    const FOUR_JSON = '{"maxFailed":0,"minPassRate":null,"maxFlaky":null,"requireEnvironment":false}';
    const first = saveGateRules(f.db, f.project.id, { baseVersion: 0, rules: FOUR });
    assert.equal(stored(f.db, f.project.id, 1), FOUR_JSON);
    assert.deepEqual(Object.keys(first.rules), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment"]);
    // Explicit nulls mean off and are not stored.
    const second = saveGateRules(f.db, f.project.id, { baseVersion: 1, rules: { ...FOUR, maxLcpMs: null, maxTbtMs: null, maxCls: null, minPerformanceScore: null } });
    assert.equal(stored(f.db, f.project.id, 2), FOUR_JSON);
    assert.deepEqual(Object.keys(second.rules), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment"]);
    assert.deepEqual(Object.keys(gateRules(f.db, f.project.id).rules), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment"]);
    assert.deepEqual(gateRuleHistory(f.db, f.project.id).map((item) => Object.keys(item.rules).length), [4, 4]);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("TB-077b AC27, AC29: budgets are stored in the contract's key order whatever the input order; earlier versions read unchanged; the audit row is as before; baseVersion rule as today", async () => {
  const f = await setup();
  try {
    saveGateRules(f.db, f.project.id, { baseVersion: 0, rules: FOUR });
    const before = stored(f.db, f.project.id, 1);
    // Scrambled input: budgets first, one budget off (null), the others on.
    const saved = saveGateRules(f.db, f.project.id, { baseVersion: 1, rules: { minPerformanceScore: 85, maxCls: 0.25, requireEnvironment: true, maxTbtMs: 300, maxLcpMs: 4000, maxFlaky: null, minPassRate: 99.5, maxFailed: 2 }, note: "Budgets" });
    assert.equal(saved.version, 2);
    assert.equal(stored(f.db, f.project.id, 2), '{"maxFailed":2,"minPassRate":99.5,"maxFlaky":null,"requireEnvironment":true,"maxLcpMs":4000,"maxTbtMs":300,"maxCls":0.25,"minPerformanceScore":85}');
    assert.deepEqual(Object.keys(gateRules(f.db, f.project.id).rules), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment", "maxLcpMs", "maxTbtMs", "maxCls", "minPerformanceScore"]);
    // Only the budgets that are on are stored.
    saveGateRules(f.db, f.project.id, { baseVersion: 2, rules: { ...FOUR, maxCls: 0.3 } });
    assert.equal(stored(f.db, f.project.id, 3), '{"maxFailed":0,"minPassRate":null,"maxFlaky":null,"requireEnvironment":false,"maxCls":0.3}');
    assert.equal(stored(f.db, f.project.id, 1), before, "an earlier version is unchanged");
    assert.deepEqual(gateRuleHistory(f.db, f.project.id).map((item) => item.version), [3, 2, 1]);
    // The audit entry names the project and the version, no budget value.
    assert.deepEqual(searchAudit(f.db, { action: "gate.rules" }).map((item) => item.detail), [{ projectId: f.project.id, version: 3 }, { projectId: f.project.id, version: 2 }, { projectId: f.project.id, version: 1 }]);
    assert.throws(() => saveGateRules(f.db, f.project.id, { baseVersion: 1, rules: { ...FOUR, maxCls: 0.1 } }), conflict("version-changed"));
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("TB-077b AC27, AC28: the edges are accepted (zero is a limit, not off)", async () => {
  const f = await setup();
  try {
    let version = 0;
    for (const budgets of [
      { maxLcpMs: 1, maxTbtMs: 1, maxCls: 0, minPerformanceScore: 0 },
      { maxLcpMs: 600_000, maxTbtMs: 600_000, maxCls: 10, minPerformanceScore: 100 },
      { maxCls: 0.001 },
      { maxCls: 0.999 },
    ]) {
      const saved = saveGateRules(f.db, f.project.id, { baseVersion: version, rules: { ...FOUR, ...budgets } });
      assert.deepEqual(saved.rules, { ...FOUR, ...budgets });
      assert.equal(stored(f.db, f.project.id, saved.version), JSON.stringify({ ...FOUR, ...budgets }));
      version = saved.version;
    }
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("TB-077b AC28: each bad kind of each budget is refused as invalid rules.<key> and nothing is stored; so is an unknown key", async () => {
  const f = await setup();
  try {
    const bad: Array<[string, unknown[]]> = [
      ["maxLcpMs", [0, -1, 600_001, 1.5, "2500", true, false, [], {}, NaN, Infinity, -Infinity, 1e21]],
      ["maxTbtMs", [0, -1, 600_001, 0.5, "200", true, [], {}, NaN, Infinity]],
      ["maxCls", [-0.001, 10.001, 11, 0.0001, 0.1234, 1.0005, "0.1", true, [], {}, NaN, Infinity, -Infinity]],
      ["minPerformanceScore", [-1, 101, 50.5, 0.5, "90", true, [], {}, NaN, Infinity]],
    ];
    for (const [key, values] of bad)
      for (const value of values) assert.throws(() => saveGateRules(f.db, f.project.id, { baseVersion: 0, rules: { ...FOUR, [key]: value } }), code("rules." + key, "invalid"), `${key}: ${String(value)}`);
    assert.throws(() => saveGateRules(f.db, f.project.id, { baseVersion: 0, rules: { ...FOUR, maxLcp: 2500 } }), code("rules.maxLcp", "invalid"), "unknown key");
    assert.throws(() => saveGateRules(f.db, f.project.id, { baseVersion: 0, rules: { ...FOUR, maxInpMs: 200 } }), code("rules.maxInpMs", "invalid"), "another metric's budget is unknown too");
    assert.throws(() => saveGateRules(f.db, f.project.id, { baseVersion: 0, rules: { ...FOUR, "<b>": 1 } }), code("rules", "invalid"), "a key that does not look like one is not echoed");
    assert.throws(() => saveGateRules(f.db, f.project.id, { baseVersion: 0, rules: { ...FOUR, maxLcpMs: 100, maxCls: 99 } }), code("rules.maxCls", "invalid"), "one bad budget refuses the save");
    // The four keys stay required and checked as before.
    assert.throws(() => saveGateRules(f.db, f.project.id, { baseVersion: 0, rules: { minPassRate: null, maxFlaky: null, requireEnvironment: false, maxLcpMs: 2500 } }), code("rules.maxFailed", "invalid"));
    assert.deepEqual([gateRules(f.db, f.project.id).version, gateRuleHistory(f.db, f.project.id), searchAudit(f.db, { action: "gate.rules" })], [0, [], []], "nothing was stored");
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("TB-077b AC31: one check per budget that is on, after the four, in the order LCP, TBT, CLS, score; actual is the worst over the URLs; equal to the limit is met", async () => {
  const f = await lighthouse();
  try {
    saveGateRules(f.db, f.project.id, { baseVersion: 0, rules: { ...FOUR, ...ALL_BUDGETS, minPerformanceScore: 88 } });
    const run = f.run([urlRow("https://shop.example.test/", { lcpMs: 2400, tbtMs: 150, cls: 0.05, performance: 92 }), urlRow("https://shop.example.test/cart", { lcpMs: 2500, tbtMs: 100, cls: 0.1, performance: 88 })]);
    const gate = evaluateGate(f.db, run);
    assert.deepEqual(gate.checks.map((item) => item.rule), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment", ...BUDGET_RULES]);
    assert.equal(JSON.stringify(budgetChecks(gate)), '[{"rule":"maxLcpMs","limit":2500,"actual":2500,"met":true},{"rule":"maxTbtMs","limit":200,"actual":150,"met":true},{"rule":"maxCls","limit":0.1,"actual":0.1,"met":true},{"rule":"minPerformanceScore","limit":88,"actual":88,"met":true}]');
    assert.equal(gate.passed, true);
    assert.equal(gate.fingerprint, sha(JSON.stringify({ ruleVersion: 1, checks: gate.checks, quarantined: [] })), "the fingerprint names the budget checks too");
    // One step over the limit, one budget at a time: only that check fails, with the worst value.
    const steps: Array<[Record<string, number>, string, number]> = [
      [{ maxLcpMs: 2499 }, "maxLcpMs", 2500],
      [{ maxTbtMs: 149 }, "maxTbtMs", 150],
      [{ maxCls: 0.099 }, "maxCls", 0.1],
      [{ minPerformanceScore: 89 }, "minPerformanceScore", 88],
    ];
    let version = 1;
    for (const [change, rule, actual] of steps) {
      saveGateRules(f.db, f.project.id, { baseVersion: version++, rules: { ...FOUR, maxLcpMs: 2500, maxTbtMs: 200, maxCls: 0.1, minPerformanceScore: 88, ...change } });
      const read = evaluateGate(f.db, run);
      assert.deepEqual(budgetChecks(read).filter((item) => !item.met).map((item) => [item.rule, item.actual]), [[rule, actual]], rule);
      assert.equal(read.passed, false, rule);
    }
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("TB-077b AC31: only the budgets that are on appear; zero is a limit (maxCls 0, minPerformanceScore 0) with its own check", async () => {
  const f = await lighthouse();
  try {
    saveGateRules(f.db, f.project.id, { baseVersion: 0, rules: { ...FOUR, maxTbtMs: 200 } });
    const run = f.run([urlRow("https://shop.example.test/", { cls: 0, performance: 0, tbtMs: 0 })]);
    assert.deepEqual(budgetChecks(evaluateGate(f.db, run)), [{ rule: "maxTbtMs", limit: 200, actual: 0, met: true }]);
    assert.equal(evaluateGate(f.db, run).checks.length, 5);
    saveGateRules(f.db, f.project.id, { baseVersion: 1, rules: { ...FOUR, maxCls: 0, minPerformanceScore: 0 } });
    const zero = evaluateGate(f.db, run);
    assert.deepEqual(budgetChecks(zero), [{ rule: "maxCls", limit: 0, actual: 0, met: true }, { rule: "minPerformanceScore", limit: 0, actual: 0, met: true }], "a value of 0 is measured, not missing");
    assert.equal(zero.passed, true);
    const worse = f.run([urlRow("https://shop.example.test/", { cls: 0.001, performance: 0 })]);
    assert.deepEqual(budgetChecks(evaluateGate(f.db, worse)).map((item) => [item.rule, item.actual, item.met]), [["maxCls", 0.001, false], ["minPerformanceScore", 0, true]]);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("TB-077b AC32: two URLs, one breaching and one within: not met, the actual is the breaching value (highest for a maximum, lowest for the score)", async () => {
  const f = await lighthouse();
  try {
    saveGateRules(f.db, f.project.id, { baseVersion: 0, rules: { ...FOUR, ...ALL_BUDGETS } });
    for (const order of [0, 1]) {
      const rows = [urlRow("https://a.example.test/", { lcpMs: 1000, tbtMs: 50, cls: 0.01, performance: 99 }), urlRow("https://b.example.test/", { lcpMs: 3000, tbtMs: 400, cls: 0.4, performance: 50 })];
      const gate = evaluateGate(f.db, f.run(order ? rows.reverse() : rows));
      assert.deepEqual(budgetChecks(gate).map((item) => [item.rule, item.limit, item.actual, item.met]), [["maxLcpMs", 2500, 3000, false], ["maxTbtMs", 200, 400, false], ["maxCls", 0.1, 0.4, false], ["minPerformanceScore", 80, 50, false]], "URL order does not matter");
      assert.equal(gate.passed, false);
    }
    // The worst of the passing URLs is shown when all pass.
    const fine = evaluateGate(f.db, f.run([urlRow("https://a.example.test/", { lcpMs: 1000, tbtMs: 50, cls: 0.01, performance: 99 }), urlRow("https://b.example.test/", { lcpMs: 2000, tbtMs: 60, cls: 0.02, performance: 81 })]));
    assert.deepEqual(budgetChecks(fine).map((item) => [item.actual, item.met]), [[2000, true], [60, true], [0.02, true], [81, true]]);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("TB-077b AC33: a budget is on and the run has no metric rows: not met with actual null for each budget, and the gate fails", async () => {
  const f = await lighthouse();
  try {
    saveGateRules(f.db, f.project.id, { baseVersion: 0, rules: { ...FOUR, ...ALL_BUDGETS } });
    for (const label of ["no rows saved", "an empty list of rows"]) {
      const run = f.run(label === "no rows saved" ? null : []);
      const gate = evaluateGate(f.db, run);
      assert.deepEqual(budgetChecks(gate), [
        { rule: "maxLcpMs", limit: 2500, actual: null, met: false },
        { rule: "maxTbtMs", limit: 200, actual: null, met: false },
        { rule: "maxCls", limit: 0.1, actual: null, met: false },
        { rule: "minPerformanceScore", limit: 80, actual: null, met: false },
      ], label);
      assert.equal(gate.passed, false, label);
      assert.equal(gateView(f.db, run).decision, "failed", label);
    }
    // A single budget: only that check, still not met.
    saveGateRules(f.db, f.project.id, { baseVersion: 1, rules: { ...FOUR, maxCls: 0.5 } });
    assert.deepEqual(budgetChecks(evaluateGate(f.db, f.run(null))), [{ rule: "maxCls", limit: 0.5, actual: null, met: false }]);
    // Rows of another run do not stand in.
    f.run([urlRow("https://shop.example.test/")]);
    assert.equal(budgetChecks(evaluateGate(f.db, f.run(null)))[0]!.met, false);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("TB-077b AC33a: one URL has the metric null and another has a value: never a pass; a breaching value wins over a null one", async () => {
  const f = await lighthouse();
  try {
    saveGateRules(f.db, f.project.id, { baseVersion: 0, rules: { ...FOUR, ...ALL_BUDGETS } });
    const A = "https://a.example.test/";
    const B = "https://b.example.test/";
    const NULL_ALL = { lcpMs: null, tbtMs: null, cls: null, performance: null };
    const read = (rows: UrlMetrics[]) => budgetChecks(evaluateGate(f.db, f.run(rows))).map((item) => [item.rule, item.actual, item.met]);
    // The other URL is within every limit: actual null, not met.
    assert.deepEqual(read([urlRow(A, NULL_ALL), urlRow(B, { lcpMs: 1000, tbtMs: 50, cls: 0.01, performance: 99 })]), [["maxLcpMs", null, false], ["maxTbtMs", null, false], ["maxCls", null, false], ["minPerformanceScore", null, false]]);
    // The other URL breaches: its value is the actual (wherever the null row is).
    assert.deepEqual(read([urlRow(A, NULL_ALL), urlRow(B, { lcpMs: 3000, tbtMs: 400, cls: 0.4, performance: 50 })]), [["maxLcpMs", 3000, false], ["maxTbtMs", 400, false], ["maxCls", 0.4, false], ["minPerformanceScore", 50, false]]);
    assert.deepEqual(read([urlRow(B, { lcpMs: 3000, tbtMs: 400, cls: 0.4, performance: 50 }), urlRow(A, NULL_ALL)]), [["maxLcpMs", 3000, false], ["maxTbtMs", 400, false], ["maxCls", 0.4, false], ["minPerformanceScore", 50, false]]);
    // Mixed per metric: LCP null on A and breaching on B; TBT null on B and fine on A.
    assert.deepEqual(read([urlRow(A, { lcpMs: null, tbtMs: 50 }), urlRow(B, { lcpMs: 3000, tbtMs: null })]), [["maxLcpMs", 3000, false], ["maxTbtMs", null, false], ["maxCls", 0.05, true], ["minPerformanceScore", 90, true]]);
    // Every URL null: null, not met.
    assert.deepEqual(read([urlRow(A, NULL_ALL), urlRow(B, NULL_ALL)]).map((row) => [row[1], row[2]]), [[null, false], [null, false], [null, false], [null, false]]);
    // A null on a metric whose budget is off is not looked at.
    saveGateRules(f.db, f.project.id, { baseVersion: 1, rules: { ...FOUR, maxLcpMs: 2500 } });
    assert.deepEqual(read([urlRow(A, { tbtMs: null, cls: null, performance: null }), urlRow(B)]), [["maxLcpMs", 2000, true]]);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("TB-077b AC34: with budgets set, a Vitest, Playwright or ingested run, an upload into a Lighthouse suite, a run whose suite is gone and an unfinished Lighthouse run get no budget check", async () => {
  const f = await lighthouse();
  try {
    saveGateRules(f.db, f.project.id, { baseVersion: 0, rules: { ...FOUR, ...ALL_BUDGETS } });
    const native = (suiteId: string | null) => {
      const made = createRun(f.db, { projectId: f.project.id, suiteId, label: "N", status: "running" });
      saveResults(f.db, made.id, [result("P1", "passed")]);
      updateRunStatus(f.db, made.id, "passed");
      return made.id;
    };
    const vitest = createSuite(f.db, f.project.id, { name: "Unit", kind: "vitest" });
    const playwright = createSuite(f.db, f.project.id, { name: "UI", kind: "playwright" });
    const uploaded = ingestResults(f.db, f.project.id, { label: "CI", suiteId: f.suite.id, results: [result("A", "passed")] }).id;
    // Rows stored against the Lighthouse suite for an upload must not matter either.
    saveRunMetrics(f.db, uploaded, f.suite.id, { rows: [urlRow("https://shop.example.test/", { lcpMs: 99_999 })], truncated: false });
    const finishedRuns: Array<[string, string]> = [
      ["vitest", native(vitest.id)],
      ["playwright", native(playwright.id)],
      ["ingested, no suite", ingestResults(f.db, f.project.id, { label: "CI", results: [result("A", "passed")] }).id],
      ["ingested into the Lighthouse suite", uploaded],
      ["native, suite gone", native(null)],
    ];
    for (const [label, id] of finishedRuns) {
      const gate = evaluateGate(f.db, id);
      assert.equal(JSON.stringify(gate.checks), PASSED_FOUR, label);
      assert.equal(gate.passed, true, label);
      assert.equal(gate.fingerprint, fingerprintOf(1, PASSED_FOUR), label + ": the TB-073 formula");
    }
    // An unfinished (or errored, cancelled) Lighthouse run keeps its one check.
    for (const status of ["running", "cancelled", "error"] as const) assert.deepEqual(evaluateGate(f.db, f.run(null, status)).checks, [{ rule: "completed", limit: true, actual: status, met: false }], status);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("TB-077b AC36, AC36a: an override under a budget keeps the budget checks (limit and actual); changing the limit afterwards changes the live answer, never the recorded evaluation", async () => {
  const f = await lighthouse();
  try {
    saveGateRules(f.db, f.project.id, { baseVersion: 0, rules: { ...FOUR, maxLcpMs: 2500, minPerformanceScore: 80 } });
    const run = f.run([urlRow("https://shop.example.test/", { lcpMs: 3100, performance: 72 })]);
    const view = overrideGate(f.db, run, { reason: "Accepted for the release by the owner" });
    assert.deepEqual([view.decision, view.passed], ["overridden", false]);
    const frozen = view.override!.evaluation;
    assert.equal(frozen.ruleVersion, 1);
    assert.deepEqual(frozen.checks.filter((item) => BUDGET_RULES.includes(item.rule)), [{ rule: "maxLcpMs", limit: 2500, actual: 3100, met: false }, { rule: "minPerformanceScore", limit: 80, actual: 72, met: false }]);
    const bytes = () => (f.db.prepare("SELECT evaluation FROM gate_overrides WHERE run_id = ?").get(run) as { evaluation: string }).evaluation;
    const frozenJson = bytes();
    // The limits move: the live gate follows, the evidence does not.
    saveGateRules(f.db, f.project.id, { baseVersion: 1, rules: { ...FOUR, maxLcpMs: 4000, minPerformanceScore: 50 } });
    const after = gateView(f.db, run);
    assert.deepEqual([after.decision, after.ruleVersion], ["passed", 2]);
    assert.deepEqual(budgetChecks(after).map((item) => [item.rule, item.limit, item.actual, item.met]), [["maxLcpMs", 4000, 3100, true], ["minPerformanceScore", 50, 72, true]]);
    assert.deepEqual(after.override!.evaluation, frozen);
    assert.equal(bytes(), frozenJson, "the stored row is the same bytes");
    // Budgets removed: still the same evidence.
    saveGateRules(f.db, f.project.id, { baseVersion: 2, rules: FOUR });
    assert.deepEqual(gateView(f.db, run).override!.evaluation, frozen);
    assert.equal(budgetChecks(gateView(f.db, run)).length, 0);
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("TB-077b AC37: an override recorded before budgets existed keeps its four checks when budgets are set later", async () => {
  const f = await lighthouse();
  try {
    const failing = createRun(f.db, { projectId: f.project.id, suiteId: f.suite.id, label: "LH failing", status: "running" });
    saveResults(f.db, failing.id, [result("F1", "failed")]);
    saveRunMetrics(f.db, failing.id, f.suite.id, { rows: [urlRow("https://shop.example.test/", { lcpMs: 9000, performance: 10 })], truncated: false });
    updateRunStatus(f.db, failing.id, "failed");
    overrideGate(f.db, failing.id, { reason: "Accepted for the release by the owner" });
    const frozen = gateView(f.db, failing.id).override!.evaluation;
    assert.deepEqual(frozen.checks.map((item) => item.rule), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment"]);
    saveGateRules(f.db, f.project.id, { baseVersion: 0, rules: { ...FOUR, maxFailed: 5, ...ALL_BUDGETS } });
    const after = gateView(f.db, failing.id);
    assert.deepEqual(after.override!.evaluation, frozen, "four checks, as recorded");
    assert.deepEqual(after.checks.map((item) => item.rule), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment", ...BUDGET_RULES], "the live gate has budgets; the record does not");
  } finally {
    f.db.close();
    await finish(f);
  }
});

test("TB-077b AC38: an evaluation at a pinned version uses that version's rules: budgets off when it has none, and the four-check fingerprint", async () => {
  const f = await lighthouse();
  try {
    saveGateRules(f.db, f.project.id, { baseVersion: 0, rules: FOUR }); // v1: no budgets
    saveGateRules(f.db, f.project.id, { baseVersion: 1, rules: { ...FOUR, maxLcpMs: 2500 } }); // v2: a budget
    const run = f.run([urlRow("https://shop.example.test/", { lcpMs: 3100 })]);
    const at = (version?: number) => (version === undefined ? evaluateGate(f.db, run) : evaluateGate(f.db, run, version));
    assert.deepEqual([at().ruleVersion, at().passed, budgetChecks(at()).length], [2, false, 1], "current: v2");
    assert.deepEqual([at(2).passed, budgetChecks(at(2))], [false, [{ rule: "maxLcpMs", limit: 2500, actual: 3100, met: false }]]);
    const pinned = at(1);
    assert.equal(JSON.stringify(pinned.checks), PASSED_FOUR);
    assert.deepEqual([pinned.passed, pinned.fingerprint], [true, fingerprintOf(1, PASSED_FOUR)]);
    assert.deepEqual([at(0).passed, at(0).fingerprint], [true, fingerprintOf(0, PASSED_FOUR)]);
    assert.deepEqual([gateView(f.db, run, { ruleVersion: 1 }).decision, gateView(f.db, run, { ruleVersion: 2 }).decision], ["passed", "failed"]);
    // A pin to a version that is gone falls back to the defaults: no budgets either.
    f.db.prepare("DELETE FROM gate_rules WHERE project_id = ? AND version = 2").run(f.project.id);
    assert.equal(budgetChecks(evaluateGate(f.db, run, 2)).length, 0);
  } finally {
    f.db.close();
    await finish(f);
  }
});
