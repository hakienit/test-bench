// TB-082 (ADR 0066) acceptance gaps on top of load.test.ts: name rules at their edges, the UNIQUE branch, cascades, the gate
// beside budgets, the stored table, and the panel read at its worst case (PERF). Criteria numbers are the spec's.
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
  createSuite,
  type Db,
  evaluateGate,
  getRun,
  importLoadSummary,
  InputError,
  loadPrecheck,
  type LoadSummary,
  openDb,
  parseLoadSummary,
  prepareDataDir,
  runLoad,
  saveGateRules,
  saveResults,
  saveRunMetrics,
  searchAudit,
  updateRunStatus,
} from "./index.ts";

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb082-core-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  return { base, db, project: createProject(db, { name: "P" }) };
}
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const file = (scenarios: unknown[]) => encode({ format: "test-bench-load-summary", version: 1, scenarios });
const invalid = (e: unknown) => e instanceof InputError && e.field === "summary" && e.code === "summary-invalid";
const nameOf = (name: string) => parseLoadSummary(file([{ name }])).scenarios[0]!.name;
const thresholdOf = (name: string) => parseLoadSummary(file([{ name: "a", thresholds: [{ name, ok: true }] }])).scenarios[0]!.thresholds[0]!.name;
const summary = (...names: string[]): LoadSummary => ({ scenarios: names.map((name) => ({ name, requests: null, errorRate: null, avgMs: null, p95Ms: 100, p99Ms: null, requestsPerSecond: null, thresholds: [{ name: "t", ok: false }] })) });
let clock = Date.parse("2026-11-02T00:00:00.000Z");
const finished = (db: Db, projectId: string, over: { suiteId?: string | null; status?: "passed" | "failed" } = {}) =>
  createRun(db, { projectId, suiteId: over.suiteId ?? null, label: "r", status: over.status ?? "passed", createdAt: new Date((clock += 1000)).toISOString() });
const rows = (db: Db, runId: string) => (db.prepare("SELECT COUNT(*) AS n FROM load_scenarios WHERE run_id = ?").get(runId) as { n: number }).n;

test("AC8: a name is trimmed before the character test (JS white space only), and lengths count UTF-16 units", () => {
  // Trimmed first: white space at the ends is not an unsafe character, and it does not count toward the length.
  for (const edge of [" ", " ", "﻿", " ", "\t", "\n", " "]) assert.equal(nameOf(`${edge}a${edge}`), "a", JSON.stringify(edge));
  assert.equal(nameOf(" ".repeat(10) + "x".repeat(80) + " ".repeat(10)), "x".repeat(80), "80 after the trim");
  // Not white space for the trim, so still tested and refused at the ends.
  for (const bad of ["​", "\u0085", "‎", "⁦", "­"]) assert.throws(() => nameOf(`${bad}a`), invalid, "edge " + JSON.stringify(bad));
  // A trimmed-empty name is empty.
  assert.throws(() => nameOf("  \t "), invalid);
  // UTF-16 units: an emoji is 2 units, so 40 fit in 80 and 41 do not; the same for 120 in a threshold name.
  assert.equal(nameOf("😀".repeat(40)), "😀".repeat(40));
  assert.throws(() => nameOf("😀".repeat(41)), invalid);
  assert.equal(thresholdOf("😀".repeat(60)), "😀".repeat(60));
  assert.throws(() => thresholdOf("😀".repeat(61)), invalid);
  assert.throws(() => nameOf("x".repeat(81)), invalid);
  assert.equal(thresholdOf("x".repeat(120)), "x".repeat(120));
  assert.throws(() => thresholdOf("x".repeat(121)), invalid);
  // The same character test on threshold names.
  for (const bad of ["a‮b", "a​b", "a b", "a\u0007b", "a\u0000b"]) assert.throws(() => thresholdOf(bad), invalid, "threshold " + JSON.stringify(bad));
  // Inside the name: control, format, surrogate, private-use, unassigned and non-character code points are refused.
  for (const bad of ["a﻿b", "a­b", "ab", "a͸b", "a\u{10ffff}b", "a\u{e0041}b", "a\u0009b", "a b", "a‏b"]) assert.throws(() => nameOf(bad), invalid, JSON.stringify(bad));
  // Printable text of other scripts, a space and an inner no-break space pass.
  for (const good of ["Zażółć gęślą jaźń", "日本語 テスト", "checkout 🚀 flow", "a b", "ünï-cödé"]) assert.equal(nameOf(good), good);
  // Names are compared after the trim and are case-sensitive.
  assert.throws(() => parseLoadSummary(file([{ name: "a" }, { name: "\ta\n" }])), invalid);
  assert.equal(parseLoadSummary(file([{ name: "a" }, { name: "A" }, { name: "a b" }, { name: "a  b" }])).scenarios.length, 4);
});

test("AC5: a UNIQUE clash inside the transaction is `already-imported` and rolls the whole import back, audit row included", async () => {
  const { base, db, project } = await setup();
  try {
    const run = finished(db, project.id);
    // Another handle committed seq 1 between this call's pre-check and its insert: the pre-check is made to see nothing.
    db.prepare("INSERT INTO load_scenarios (run_id, seq, project_id, suite_id, name, thresholds, threshold_count, breached, imported_at) VALUES (?, 1, ?, NULL, 'late', '[]', 0, 0, 'x')").run(run.id, project.id);
    let blinded = 0;
    const blind = new Proxy(db, {
      get(target, key) {
        if (key === "prepare")
          return (sql: string) => {
            if (!sql.startsWith("SELECT 1 FROM load_scenarios")) return target.prepare(sql);
            blinded++;
            return { get: () => undefined };
          };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    assert.throws(() => importLoadSummary(blind, run.id, summary("first", "second")), (e: unknown) => e instanceof ConflictError && e.message === "already-imported");
    assert.equal(blinded, 1, "the pre-check was blinded, so the refusal came from the UNIQUE branch");
    assert.deepEqual(db.prepare("SELECT seq, name FROM load_scenarios WHERE run_id = ?").all(run.id).map((r) => ({ ...r })), [{ seq: 1, name: "late" }], "seq 0 of the failed import was rolled back");
    assert.equal(searchAudit(db, { action: "load.import" }).length, 0, "no audit row for the import that failed");
    assert.equal(db.isTransaction, false, "no transaction is left open");
    // The same handle still works for another run.
    const other = finished(db, project.id);
    assert.equal(importLoadSummary(db, other.id, summary("ok")).scenarios.length, 1);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC17: the run's deletion and the project's deletion remove the summary; another suite's deletion keeps it", async () => {
  const { base, db, project } = await setup();
  try {
    const mine = createSuite(db, project.id, { name: "Mine", kind: "playwright" });
    const other = createSuite(db, project.id, { name: "Other", kind: "playwright" });
    const inMine = finished(db, project.id, { suiteId: mine.id });
    const loose = finished(db, project.id);
    importLoadSummary(db, inMine.id, summary("a"));
    importLoadSummary(db, loose.id, summary("a"));
    db.prepare("DELETE FROM suites WHERE id = ?").run(other.id);
    assert.equal(rows(db, inMine.id), 1, "another suite's deletion keeps the rows");
    assert.equal(rows(db, loose.id), 1);
    db.prepare("DELETE FROM runs WHERE id = ?").run(inMine.id);
    assert.equal(rows(db, inMine.id), 0, "the run's deletion removes its rows");
    assert.equal(rows(db, loose.id), 1, "the other run is untouched");
    const second = createProject(db, { name: "Second" });
    const run = finished(db, second.id);
    importLoadSummary(db, run.id, summary("a"));
    db.prepare("DELETE FROM projects WHERE id = ?").run(second.id);
    assert.equal(rows(db, run.id), 0, "the project's deletion removes its rows");
    assert.equal(rows(db, loose.id), 1);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("migration: load_scenarios has the contract's columns, key, foreign keys and indexes", async () => {
  const { base, db } = await setup();
  try {
    const columns = (db.prepare("PRAGMA table_info(load_scenarios)").all() as Array<{ name: string; notnull: number; pk: number }>).map((c) => [c.name, c.notnull, c.pk]);
    assert.deepEqual(columns, [
      ["run_id", 1, 1], ["seq", 1, 2], ["project_id", 1, 0], ["suite_id", 0, 0], ["name", 1, 0], ["requests", 0, 0], ["error_rate", 0, 0], ["avg_ms", 0, 0],
      ["p95_ms", 0, 0], ["p99_ms", 0, 0], ["requests_per_second", 0, 0], ["thresholds", 1, 0], ["threshold_count", 1, 0], ["breached", 1, 0], ["imported_at", 1, 0],
    ]);
    const keys = (db.prepare("PRAGMA foreign_key_list(load_scenarios)").all() as Array<{ table: string; from: string; on_delete: string }>).map((k) => [k.table, k.from, k.on_delete]).sort();
    assert.deepEqual(keys, [["projects", "project_id", "CASCADE"], ["runs", "run_id", "CASCADE"], ["suites", "suite_id", "CASCADE"]]);
    const indexes = (db.prepare("PRAGMA index_list(load_scenarios)").all() as Array<{ name: string }>).map((i) => i.name);
    assert.ok(indexes.includes("load_scenarios_name") && indexes.includes("load_scenarios_suite"), indexes.join());
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

const NO_METRICS = { lcpMs: null, fcpMs: null, tbtMs: null, speedIndexMs: null, cls: null, performance: null, accessibility: null, bestPractices: null, seo: null };
const FOUR = { maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false };

test("AC18, AC23, AC24: beside budgets on a Lighthouse run the load check is last; a version without the key is byte-identical with or without a summary", async () => {
  const { base, db, project } = await setup();
  try {
    const suite = createSuite(db, project.id, { name: "LH", kind: "lighthouse" });
    const lighthouse = () => {
      const run = createRun(db, { projectId: project.id, suiteId: suite.id, label: "LH", status: "running", createdAt: new Date((clock += 1000)).toISOString() });
      saveResults(db, run.id, [{ caseId: "P1", title: "P1", file: null, status: "passed", durationMs: 1, retries: 0, flaky: false, errorCode: null, message: null }]);
      assert.equal(saveRunMetrics(db, run.id, suite.id, { rows: [{ url: "https://shop.example.test/", runs: 1, ...NO_METRICS, lcpMs: 3100, cls: 0.05 }] as never, truncated: false }), true);
      updateRunStatus(db, run.id, "passed");
      return run.id;
    };
    // v1: four keys; v2: with budgets (a version saved before this change).
    saveGateRules(db, project.id, { baseVersion: 0, rules: FOUR });
    saveGateRules(db, project.id, { baseVersion: 1, rules: { ...FOUR, maxLcpMs: 2500 } });
    const strip = ({ evaluatedAt, ...rest }: ReturnType<typeof evaluateGate>) => rest;
    const withSummary = lighthouse();
    const without = lighthouse();
    const [before, beforeWithout] = [strip(evaluateGate(db, withSummary)), strip(evaluateGate(db, without))];
    assert.deepEqual(before.checks.map((c) => c.rule), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment", "maxLcpMs"]);
    importLoadSummary(db, withSummary, summary("a"));
    assert.deepEqual(strip(evaluateGate(db, withSummary)), before, "v2 without the key: checks, passed, fingerprint as before the import");
    assert.deepEqual(strip(evaluateGate(db, without)), beforeWithout);
    // v3: the key on: the load check follows the budget check, and only a run with a summary has it.
    saveGateRules(db, project.id, { baseVersion: 2, rules: { ...FOUR, maxLcpMs: 2500, loadThresholds: true } });
    const on = evaluateGate(db, withSummary);
    assert.deepEqual(on.checks.map((c) => c.rule), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment", "maxLcpMs", "loadThresholds"]);
    assert.deepEqual(on.checks.at(-1), { rule: "loadThresholds", limit: 0, actual: 1, met: false });
    assert.notEqual(on.fingerprint, before.fingerprint, "the new check is in the fingerprint");
    assert.deepEqual(strip(evaluateGate(db, without)).checks.map((c) => c.rule), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment", "maxLcpMs"]);
    // Pinned to v2 (no key): the same bytes as before the import, whatever the summary says.
    assert.deepEqual(strip(evaluateGate(db, withSummary, 2)), before);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC23: an all-ok summary adds a met check and does not rescue a failing gate", async () => {
  const { base, db, project } = await setup();
  try {
    saveGateRules(db, project.id, { baseVersion: 0, rules: { ...FOUR, loadThresholds: true } });
    const failing = createRun(db, { projectId: project.id, suiteId: null, label: "f", status: "running", createdAt: new Date((clock += 1000)).toISOString() });
    saveResults(db, failing.id, [{ caseId: "X1", title: "X1", file: null, status: "failed", durationMs: 1, retries: 0, flaky: false, errorCode: "assertion-failed", message: null }]);
    updateRunStatus(db, failing.id, "failed");
    const ok: LoadSummary = { scenarios: [{ ...summary("a").scenarios[0]!, thresholds: [{ name: "t", ok: true }] }] };
    importLoadSummary(db, failing.id, ok);
    const gate = evaluateGate(db, failing.id);
    assert.equal(gate.checks.at(-1)!.met, true);
    assert.equal(gate.passed, false, "an all-ok summary does not rescue a failing gate");
    assert.equal(getRun(db, failing.id).status, "failed");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

/** Raw INSERTs, one transaction: `runsCount` finished runs of one project, each with the scenarios s0..s(width-1). */
function seed(db: Db, projectId: string, runsCount: number, width: number) {
  const run = db.prepare("INSERT INTO runs (id, project_id, label, status, created_at) VALUES (?, ?, 'r', 'passed', ?)");
  const row = db.prepare(
    "INSERT INTO load_scenarios (run_id, seq, project_id, suite_id, name, requests, error_rate, avg_ms, p95_ms, p99_ms, requests_per_second, thresholds, threshold_count, breached, imported_at) VALUES (?, ?, ?, NULL, ?, 100, 0.01, 100, ?, 300, 50, '[]', 0, 0, 'x')",
  );
  const ids: string[] = [];
  db.exec("BEGIN");
  for (let i = 0; i < runsCount; i++) {
    const id = `RUN-20261101T000000Z-${i.toString(16).toUpperCase().padStart(8, "0")}`;
    run.run(id, projectId, new Date(Date.parse("2026-11-01T00:00:00.000Z") + i * 1000).toISOString());
    for (let s = 0; s < width; s++) row.run(id, s, projectId, "s" + s, 200 + i);
    ids.push(id);
  }
  db.exec("COMMIT");
  return ids;
}

test("AC35: 30 summaries of 20 scenarios give each scenario exactly its newest 20 rows, newest first (the behaviour the PERF twin times)", async () => {
  const { base, db, project } = await setup();
  try {
    const ids = seed(db, project.id, 30, 20);
    const panel = runLoad(db, ids[24]!);
    assert.deepEqual(panel.scenarios.map((s) => s.name), Array.from({ length: 20 }, (_, i) => "s" + i), "this run's file order");
    for (const scenario of panel.scenarios) {
      assert.deepEqual(scenario.rows.map((r) => r.runId), ids.slice(5, 25).reverse(), scenario.name + ": 20 rows, newest first, later runs left out");
      assert.equal(scenario.rows[0]!.previous!.p95Ms, 223);
    }
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("PERF: AC35: the panel of a run among 1,000 summaries of 20 scenarios reads in under 2 seconds of CPU", async () => {
  const { base, db, project } = await setup();
  try {
    const ids = seed(db, project.id, 1000, 20);
    const start = process.cpuUsage();
    const panel = runLoad(db, ids[999]!);
    const used = process.cpuUsage(start);
    assert.equal(panel.scenarios.length, 20);
    assert.ok(panel.scenarios.every((s) => s.rows.length === 20));
    const ms = (used.user + used.system) / 1000;
    // Alone: about 0.35 s of CPU for 20,000 stored rows (seeding excluded); the bound is the spec's 2 s.
    assert.ok(ms < 2000, `${ms} ms of CPU`);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC31: with two named environments and none interleaved, each row's previous value and drop come only from its own environment", async () => {
  const { base, db, project } = await setup();
  try {
    const a = createEnvironment(db, project.id, { name: "A", baseUrl: "https://a.example.test" });
    const b = createEnvironment(db, project.id, { name: "B", baseUrl: "https://b.example.test" });
    const p95 = { A: [100, 110, 120], B: [200, 210, 400], none: [300, 310, 320] };
    const runs: Array<{ id: string; env: keyof typeof p95; round: number }> = [];
    for (let round = 0; round < 3; round++)
      for (const [env, id] of [["A", a.id], ["B", b.id], ["none", null]] as const) {
        const run = createRun(db, { projectId: project.id, suiteId: null, label: "r", status: "passed", environmentId: id, createdAt: new Date((clock += 1000)).toISOString() });
        importLoadSummary(db, run.id, { scenarios: [{ ...summary("checkout").scenarios[0]!, p95Ms: p95[env][round]! }] });
        runs.push({ id: run.id, env, round });
      }
    const target = runs.find((run) => run.env === "B" && run.round === 2)!;
    const rows = runLoad(db, target.id).scenarios[0]!.rows;
    // Newest first up to the target (the later run without an environment is left out): B, A, none, B, A, none, B, A.
    assert.deepEqual(rows.map((row) => [row.environmentName, row.values.p95Ms, row.previous?.p95Ms ?? null]), [
      ["B", 400, 210], ["A", 120, 110], [null, 310, 300], ["B", 210, 200], ["A", 110, 100], [null, 300, null], ["B", 200, null], ["A", 100, null],
    ]);
    assert.deepEqual(rows[0]!.drops, [{ metric: "p95Ms", previous: 210, current: 400, change: 90 }]);
    assert.deepEqual(rows.slice(1).flatMap((row) => row.drops), [], "no other environment shows a drop");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("AC8: names with Default_Ignorable code points (Hangul fillers) are refused, in scenario and threshold names, inside or at the ends", () => {
  for (const bad of ["ㅤ", "ᅟ", "ᅠ", "ﾠ"]) {
    const where = "U+" + bad.codePointAt(0)!.toString(16);
    for (const name of [bad, `a${bad}b`, `${bad}a`, `a${bad}`]) {
      assert.throws(() => nameOf(name), invalid, `scenario ${where} ${JSON.stringify(name)}`);
      assert.throws(() => thresholdOf(name), invalid, `threshold ${where} ${JSON.stringify(name)}`);
    }
  }
});

test("AC4, AC17: a second import to the same run is already-imported even after the suite's deletion removed the rows", async () => {
  const { base, db, project } = await setup();
  try {
    const suite = createSuite(db, project.id, { name: "Load", kind: "playwright" });
    const run = finished(db, project.id, { suiteId: suite.id });
    importLoadSummary(db, run.id, summary("a"));
    db.prepare("DELETE FROM suites WHERE id = ?").run(suite.id);
    assert.equal(rows(db, run.id), 0, "the rows went with the suite");
    const refused = (e: unknown) => e instanceof ConflictError && e.message === "already-imported";
    assert.throws(() => loadPrecheck(db, run.id), refused);
    assert.throws(() => importLoadSummary(db, run.id, summary("b")), refused);
    assert.equal(rows(db, run.id), 0, "nothing was stored by the second import");
    assert.equal(searchAudit(db, { action: "load.import" }).length, 1, "and no second audit row");
    // A run that never had a summary is still open.
    assert.equal(importLoadSummary(db, finished(db, project.id).id, summary("c")).scenarios.length, 1);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

/** Raw INSERTs: `count` summaries of the scenario "checkout" in time order; the first and the last in environment A, the rest in B. */
function seedWindow(db: Db, projectId: string, a: string, b: string, count: number, tag: string) {
  const run = db.prepare("INSERT INTO runs (id, project_id, label, status, environment_id, created_at) VALUES (?, ?, 'r', 'passed', ?, ?)");
  const row = db.prepare("INSERT INTO load_scenarios (run_id, seq, project_id, suite_id, name, p95_ms, thresholds, threshold_count, breached, imported_at) VALUES (?, 0, ?, NULL, 'checkout', ?, '[]', 0, 0, 'x')");
  const ids: string[] = [];
  db.exec("BEGIN");
  for (let i = 0; i < count; i++) {
    const id = `RUN-2026110${tag}T000000Z-${i.toString(16).toUpperCase().padStart(8, "0")}`;
    run.run(id, projectId, i === 0 || i === count - 1 ? a : b, new Date(Date.parse("2026-11-01T00:00:00.000Z") + i * 1000).toISOString());
    row.run(id, projectId, 100 + i);
    ids.push(id);
  }
  db.exec("COMMIT");
  return ids;
}

test("AC35: a predecessor older than the newest 500 rows of a name reads as none; inside the window it is found", async () => {
  const { base, db, project } = await setup();
  try {
    const a = createEnvironment(db, project.id, { name: "A", baseUrl: "https://a.example.test" });
    const b = createEnvironment(db, project.id, { name: "B", baseUrl: "https://b.example.test" });
    // 502 rows: the newest is in A and its only predecessor in A is the oldest row, the 502nd, outside the window of 500.
    const outside = seedWindow(db, project.id, a.id, b.id, 502, "1");
    const rows = runLoad(db, outside.at(-1)!).scenarios[0]!.rows;
    assert.equal(rows.length, 20, "20 shown");
    assert.equal(rows[0]!.runId, outside.at(-1));
    assert.equal(rows[0]!.previous, null, "the environment's earlier run is beyond the window: none");
    assert.equal(rows[1]!.previous!.p95Ms, 599, "a row inside the window still finds its predecessor (the run before it in B)");
    // 500 rows: the oldest is the 500th, inside the window, so the newest in A finds it.
    const other = createProject(db, { name: "Inside" });
    const a2 = createEnvironment(db, other.id, { name: "A", baseUrl: "https://a.example.test" });
    const b2 = createEnvironment(db, other.id, { name: "B", baseUrl: "https://b.example.test" });
    const inside = seedWindow(db, other.id, a2.id, b2.id, 500, "2");
    assert.equal(runLoad(db, inside.at(-1)!).scenarios[0]!.rows[0]!.previous!.p95Ms, 100, "window not exceeded: the previous value is there");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
