import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ConflictError,
  createEnvironment,
  createProject,
  createRun,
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
  searchAudit,
  setQuarantine,
  updateRunStatus,
  withActor,
  type NewResult,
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
