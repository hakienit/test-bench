import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  ConflictError,
  createEnvironment,
  createProject,
  createRun,
  createSuite,
  deleteSuite,
  evaluateGate,
  gateView,
  getRun,
  importLoadSummary,
  InputError,
  loadDrops,
  loadPrecheck,
  LOAD_MAX_BYTES,
  MIGRATIONS,
  NotFoundError,
  openDb,
  overrideGate,
  parseGateRules,
  parseLoadSummary,
  prepareDataDir,
  runLoad,
  saveGateRules,
  searchAudit,
  type LoadSummary,
  type LoadValues,
  type RunStatus,
} from "./index.ts";

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-load-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  const db = openDb(dataDir);
  return { base, dataDir, db, project: createProject(db, { name: "P" }) };
}

const encode = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const file = (scenarios: unknown[], extra: Record<string, unknown> = {}) => encode({ format: "test-bench-load-summary", version: 1, scenarios, ...extra });
const scenario = (name: string, extra: Record<string, unknown> = {}) => ({ name, requests: 100, errorRate: 0.01, avgMs: 100, p95Ms: 200, p99Ms: 300, requestsPerSecond: 50, ...extra });
const invalid = (e: unknown) => e instanceof InputError && e.field === "summary" && e.code === "summary-invalid";
const refused = (bytes: Uint8Array, why: string) => assert.throws(() => parseLoadSummary(bytes), invalid, why);
const conflict = (code: string) => (e: unknown) => e instanceof ConflictError && e.message === code;
const values = (over: Partial<LoadValues> = {}): LoadValues => ({ requests: null, errorRate: null, avgMs: null, p95Ms: null, p99Ms: null, requestsPerSecond: null, ...over });
const summary = (...scenarios: Array<{ name: string; thresholds?: boolean[]; p95Ms?: number | null; errorRate?: number | null; requestsPerSecond?: number | null }>): LoadSummary => ({
  scenarios: scenarios.map((s) => ({ ...values({ p95Ms: s.p95Ms ?? null, errorRate: s.errorRate ?? null, requestsPerSecond: s.requestsPerSecond ?? null }), name: s.name, thresholds: (s.thresholds ?? []).map((ok, i) => ({ name: "t" + i, ok })) })),
});
let clock = Date.parse("2026-11-01T00:00:00.000Z");
const finishedRun = (db: ReturnType<typeof openDb>, projectId: string, extra: { suiteId?: string | null; environmentId?: string | null; status?: RunStatus } = {}) =>
  createRun(db, { projectId, suiteId: extra.suiteId ?? null, label: "r", status: extra.status ?? "passed", environmentId: extra.environmentId ?? null, createdAt: new Date((clock += 1000)).toISOString() });

test("parse: the documented shape, rounded numbers, a leading BOM, own listed fields only", () => {
  const before = Object.getOwnPropertyNames(Object.prototype).sort();
  const json = JSON.stringify({
    format: "test-bench-load-summary",
    version: 1,
    extra: { deep: [1, 2] },
    scenarios: [
      { name: "  checkout ", requests: 12000, errorRate: 0.01234, avgMs: 210.4, p95Ms: 431.6, p99Ms: 890, requestsPerSecond: 199.94, thresholds: [{ name: "p95 under 500 ms", ok: true, extra: 1 }], unknown: "x" },
      { name: "__proto__", thresholds: null },
      { name: "constructor", requests: -0, thresholds: [{ name: "a", ok: false }, { name: "a", ok: true }] },
    ],
  }).replace('"extra"', '"__proto__":{"polluted":true},"extra"');
  const parsed = parseLoadSummary(new Uint8Array([0xef, 0xbb, 0xbf, ...encode(json)]));
  assert.deepEqual(parsed, {
    scenarios: [
      { name: "checkout", requests: 12000, errorRate: 0.0123, avgMs: 210, p95Ms: 432, p99Ms: 890, requestsPerSecond: 199.9, thresholds: [{ name: "p95 under 500 ms", ok: true }] },
      { name: "__proto__", requests: null, errorRate: null, avgMs: null, p95Ms: null, p99Ms: null, requestsPerSecond: null, thresholds: [] },
      { name: "constructor", requests: 0, errorRate: null, avgMs: null, p95Ms: null, p99Ms: null, requestsPerSecond: null, thresholds: [{ name: "a", ok: false }, { name: "a", ok: true }] },
    ],
  });
  assert.ok(Object.is(parsed.scenarios[2]!.requests, 0), "-0 is stored as 0");
  assert.equal(Object.getPrototypeOf(parsed.scenarios[1]), Object.prototype);
  assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).sort(), before);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("parse: every refusal is summary-invalid", () => {
  const long = (n: number) => "x".repeat(n);
  const cases: Array<[string, Uint8Array]> = [
    ["empty", new Uint8Array()],
    ["not JSON", encode("{")],
    ["array", encode("[]")],
    ["string", encode('"x"')],
    ["null", encode("null")],
    ["wrong format", encode({ format: "other", version: 1, scenarios: [scenario("a")] })],
    ["version 2", file([scenario("a")], { version: 2 })],
    ["version as text", file([scenario("a")], { version: "1" })],
    ["inherited marker", encode('{"__proto__":{"format":"test-bench-load-summary","version":1},"scenarios":[{"name":"a"}]}')],
    ["invalid UTF-8", new Uint8Array([...encode('{"format":"test-bench-load-summary","version":1,"scenarios":[{"name":"a'), 0xff, ...encode('"}]}')])],
    ["no scenarios key", encode({ format: "test-bench-load-summary", version: 1 })],
    ["0 scenarios", file([])],
    ["21 scenarios", file(Array.from({ length: 21 }, (_, i) => scenario("s" + i)))],
    ["scenario not an object", file([["a"]])],
    ["duplicate after trim", file([scenario("a"), scenario(" a")])],
    ["empty name", file([scenario("  ")])],
    ["name not text", file([scenario(1 as unknown as string)])],
    ["81 characters", file([scenario(long(81))])],
    ["BEL", file([scenario("a\u0007b")])],
    ["RLO", file([scenario("a‮b")])],
    ["zero width", file([scenario("a​b")])],
    ["line separator", file([scenario("a b")])],
    ["Hangul filler U+3164", file([scenario("ㅤ")])],
    ["Hangul choseong filler U+115F", file([scenario("aᅟb")])],
    ["Hangul jungseong filler U+1160", file([scenario("aᅠb")])],
    ["threshold Hangul filler", file([scenario("a", { thresholds: [{ name: "tㅤ", ok: true }] })])],
    ["lone surrogate", encode('{"format":"test-bench-load-summary","version":1,"scenarios":[{"name":"a\\ud800b"}]}')],
    ["thresholds not a list", file([scenario("a", { thresholds: {} })])],
    ["21 thresholds", file([scenario("a", { thresholds: Array.from({ length: 21 }, () => ({ name: "t", ok: true })) })])],
    ["threshold not an object", file([scenario("a", { thresholds: [true] })])],
    ["empty threshold name", file([scenario("a", { thresholds: [{ name: "", ok: true }] })])],
    ["121 characters", file([scenario("a", { thresholds: [{ name: long(121), ok: true }] })])],
    ["threshold control", file([scenario("a", { thresholds: [{ name: "a\nb", ok: true }] })])],
    ["ok as text", file([scenario("a", { thresholds: [{ name: "t", ok: "true" }] })])],
    ["ok missing", file([scenario("a", { thresholds: [{ name: "t" }] })])],
  ];
  for (const [why, bytes] of cases) refused(bytes, why);
  // The limits themselves pass.
  const thresholds = Array.from({ length: 20 }, () => ({ name: long(120), ok: true }));
  const largest = Array.from({ length: 20 }, (_, i) => scenario(long(79) + String.fromCharCode(65 + i), { thresholds }));
  assert.equal(parseLoadSummary(file(largest)).scenarios.length, 20);
  // A valid file padded with spaces: 1 MiB passes, one byte more is refused.
  const padded = (size: number) => {
    const bytes = new Uint8Array(size).fill(0x20);
    bytes.set(file([scenario("a")]));
    return bytes;
  };
  assert.equal(parseLoadSummary(padded(LOAD_MAX_BYTES)).scenarios.length, 1);
  refused(padded(LOAD_MAX_BYTES + 1), "over 1 MiB");
});

test("parse: fields inherited from Object.prototype are never read", () => {
  const proto = Object.prototype as Record<string, unknown>;
  let root: unknown;
  let item: unknown;
  try {
    Object.assign(proto, { format: "test-bench-load-summary", version: 1, scenarios: [{ name: "a" }] });
    try {
      parseLoadSummary(encode("{}"));
    } catch (error) {
      root = error;
    }
  } finally {
    for (const key of ["format", "version", "scenarios"]) delete proto[key];
  }
  try {
    Object.assign(proto, { p95Ms: 5, thresholds: [{ name: "t", ok: true }] });
    item = parseLoadSummary(file([{ name: "a" }])).scenarios[0];
  } finally {
    for (const key of ["p95Ms", "thresholds"]) delete proto[key];
  }
  assert.ok(invalid(root), "the root's marker, version and scenarios must be its own");
  assert.equal((item as { p95Ms: unknown }).p95Ms, null);
  assert.deepEqual((item as { thresholds: unknown }).thresholds, []);
});

test("parse: a bad number is null for that metric only; range limits are kept", () => {
  const one = (extra: Record<string, unknown>) => parseLoadSummary(file([scenario("a", extra)])).scenarios[0]!;
  const kept = { requests: 100, errorRate: 0.01, avgMs: 100, p95Ms: 200, p99Ms: 300, requestsPerSecond: 50 };
  for (const [key, bad] of [
    ["requests", -1], ["requests", 1.5], ["requests", "5"], ["requests", 2 ** 53],
    ["errorRate", -0.1], ["errorRate", 1.0001], ["errorRate", "0.1"],
    ["avgMs", -1], ["avgMs", 3_600_001], ["p95Ms", "431"], ["p99Ms", true],
    ["requestsPerSecond", 10_000_000.1], ["requestsPerSecond", -5],
  ] as const) {
    const parsed = one({ [key]: bad }) as unknown as Record<string, unknown>;
    assert.equal(parsed[key], null, `${key} ${String(bad)}`);
    for (const [other, value] of Object.entries(kept)) if (other !== key) assert.equal(parsed[other], value, `${other} kept beside ${key}`);
  }
  // A big exponent parses as Infinity.
  assert.equal(parseLoadSummary(encode('{"format":"test-bench-load-summary","version":1,"scenarios":[{"name":"a","p95Ms":1e999}]}')).scenarios[0]!.p95Ms, null);
  assert.deepEqual({ ...one({ requests: 0, errorRate: 1, avgMs: 3_600_000, p95Ms: 0, p99Ms: 0.4, requestsPerSecond: 10_000_000 }), name: "a", thresholds: [] }, {
    name: "a", requests: 0, errorRate: 1, avgMs: 3_600_000, p95Ms: 0, p99Ms: 0, requestsPerSecond: 10_000_000, thresholds: [],
  });
});

test("parse: a 100,000-deep nest under an unknown key is ignored or refused, never another error", () => {
  const deep = "[".repeat(100_000) + "]".repeat(100_000);
  const bytes = encode(`{"format":"test-bench-load-summary","version":1,"junk":${deep},"scenarios":[{"name":"a"}]}`);
  try {
    assert.equal(parseLoadSummary(bytes).scenarios[0]!.name, "a");
  } catch (error) {
    assert.ok(invalid(error));
  }
});

test("drops: p95, error rate and requests per second at their boundaries; a null side is no drop", () => {
  const drop = (current: Partial<LoadValues>, previous: Partial<LoadValues>) => loadDrops(values(current), values(previous));
  // p95: more than 20% and at least 50 ms.
  assert.deepEqual(drop({ p95Ms: 600 }, { p95Ms: 500 }), [], "+20% exactly");
  assert.deepEqual(drop({ p95Ms: 601 }, { p95Ms: 500 }), [{ metric: "p95Ms", previous: 500, current: 601, change: 20 }], "+20.2%");
  assert.deepEqual(drop({ p95Ms: 149 }, { p95Ms: 100 }), [], "49 ms");
  assert.deepEqual(drop({ p95Ms: 150 }, { p95Ms: 100 }), [{ metric: "p95Ms", previous: 100, current: 150, change: 50 }], "50 ms");
  assert.deepEqual(drop({ p95Ms: 50 }, { p95Ms: 0 }), [{ metric: "p95Ms", previous: 0, current: 50, change: null }], "from 0");
  // Error rate: more than 0.01.
  assert.deepEqual(drop({ errorRate: 0.0200 }, { errorRate: 0.0100 }), [], "+0.0100");
  assert.deepEqual(drop({ errorRate: 0.0201 }, { errorRate: 0.0100 }), [{ metric: "errorRate", previous: 0.01, current: 0.0201, change: 0.0101 }], "+0.0101");
  // Requests per second: more than 20% lower.
  assert.deepEqual(drop({ requestsPerSecond: 80 }, { requestsPerSecond: 100 }), [], "-20%");
  assert.deepEqual(drop({ requestsPerSecond: 79.9 }, { requestsPerSecond: 100 }), [{ metric: "requestsPerSecond", previous: 100, current: 79.9, change: 20 }], "-20.1%");
  assert.deepEqual(drop({ requestsPerSecond: 0 }, { requestsPerSecond: 0 }), []);
  // Nulls on either side, and the order.
  assert.deepEqual(drop({ p95Ms: null, errorRate: 0.5, requestsPerSecond: null }, { p95Ms: 100, errorRate: null, requestsPerSecond: 100 }), []);
  assert.deepEqual(drop({ p95Ms: 1000, errorRate: 0.5, requestsPerSecond: 1 }, { p95Ms: 100, errorRate: 0, requestsPerSecond: 100 }).map((d) => d.metric), ["p95Ms", "errorRate", "requestsPerSecond"]);
});

test("import: only a finished run without a summary; rows in file order, one audit row, the run unchanged; a second handle gets 409", async () => {
  const { base, dataDir, db, project } = await setup();
  let other: ReturnType<typeof openDb> | undefined;
  try {
    for (const status of ["queued", "running", "cancelled", "error"] as const) {
      const run = finishedRun(db, project.id, { status });
      assert.throws(() => importLoadSummary(db, run.id, summary({ name: "a" })), conflict("run-not-finished"), status);
    }
    assert.throws(() => loadPrecheck(db, "RUN-20260101T000000Z-00000000"), NotFoundError);
    const run = finishedRun(db, project.id, { status: "failed" });
    const before = getRun(db, run.id);
    const panel = importLoadSummary(db, run.id, summary({ name: "b", thresholds: [true, false] }, { name: "a" }));
    assert.deepEqual(panel.scenarios.map((s) => [s.name, s.occurrence, s.thresholds, s.rows.length, s.rows[0]!.runId, s.rows[0]!.breached, s.rows[0]!.thresholdCount]), [
      ["b", 1, [{ name: "t0", ok: true }, { name: "t1", ok: false }], 1, run.id, 1, 2],
      ["a", 1, [], 1, run.id, 0, 0],
    ]);
    assert.deepEqual(getRun(db, run.id), before, "status, results and totals unchanged");
    assert.deepEqual(db.prepare("SELECT seq, name, suite_id, project_id FROM load_scenarios WHERE run_id = ? ORDER BY seq").all(run.id).map((row) => ({ ...row })), [
      { seq: 0, name: "b", suite_id: null, project_id: project.id },
      { seq: 1, name: "a", suite_id: null, project_id: project.id },
    ]);
    const audit = searchAudit(db, { action: "load.import" });
    assert.equal(audit.length, 1);
    assert.equal(audit[0]!.target, run.id);
    assert.deepEqual(audit[0]!.detail, { projectId: project.id, runId: run.id, scenarios: 2 });

    assert.throws(() => importLoadSummary(db, run.id, summary({ name: "c" })), conflict("already-imported"));
    other = openDb(dataDir);
    assert.throws(() => importLoadSummary(other!, run.id, summary({ name: "c" })), conflict("already-imported"));
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM load_scenarios").get() as { n: number }).n, 2, "the first summary is unchanged");
    assert.equal(searchAudit(db, { action: "load.import" }).length, 1);
  } finally {
    other?.close();
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("storage: a suite's deletion keeps its runs and removes their summaries; a run without a suite keeps its own", async () => {
  const { base, db, project } = await setup();
  try {
    const suite = createSuite(db, project.id, { name: "Load", kind: "playwright" });
    const withSuite = finishedRun(db, project.id, { suiteId: suite.id });
    const without = finishedRun(db, project.id);
    importLoadSummary(db, withSuite.id, summary({ name: "a", thresholds: [false] }));
    importLoadSummary(db, without.id, summary({ name: "a" }));
    assert.equal((db.prepare("SELECT suite_id FROM load_scenarios WHERE run_id = ?").get(withSuite.id) as { suite_id: string }).suite_id, suite.id);
    deleteSuite(db, suite.id);
    assert.equal(getRun(db, withSuite.id).suiteId, null, "the run stays");
    assert.deepEqual(runLoad(db, withSuite.id), { scenarios: [] });
    // Its rows are gone, but the run had a summary: a second one is never taken (no replace, ADR 0066).
    assert.throws(() => importLoadSummary(db, withSuite.id, summary({ name: "a", thresholds: [true] })), conflict("already-imported"));
    assert.deepEqual(runLoad(db, withSuite.id), { scenarios: [] });
    assert.equal(runLoad(db, without.id).scenarios.length, 1);
    const plan = (db.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM audit_log WHERE action = 'load.import' AND target = ? LIMIT 1").all(without.id) as Array<{ detail: string }>).map((row) => row.detail).join("\n");
    assert.match(plan, /USING (COVERING )?INDEX audit_log_load_import/);
    db.prepare("DELETE FROM projects WHERE id = ?").run(project.id);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM load_scenarios").get() as { n: number }).n, 0);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("gate rules: loadThresholds is stored last and only when true; anything but a boolean or null is refused", async () => {
  const base4 = { maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false };
  assert.equal(JSON.stringify(parseGateRules(base4)), '{"maxFailed":0,"minPassRate":null,"maxFlaky":null,"requireEnvironment":false}');
  for (const off of [false, null]) assert.equal(JSON.stringify(parseGateRules({ ...base4, loadThresholds: off })), JSON.stringify(base4));
  assert.equal(JSON.stringify(parseGateRules({ loadThresholds: true, ...base4, maxLcpMs: 2500 })), '{"maxFailed":0,"minPassRate":null,"maxFlaky":null,"requireEnvironment":false,"maxLcpMs":2500,"loadThresholds":true}');
  for (const bad of [1, "true", {}, []])
    assert.throws(() => parseGateRules({ ...base4, loadThresholds: bad }), (e: unknown) => e instanceof InputError && e.field === "rules.loadThresholds" && e.code === "invalid", JSON.stringify(bad));
  const { base, db, project } = await setup();
  try {
    saveGateRules(db, project.id, { baseVersion: 0, rules: base4 });
    saveGateRules(db, project.id, { baseVersion: 1, rules: { ...base4, loadThresholds: true } });
    assert.deepEqual(db.prepare("SELECT rules FROM gate_rules WHERE project_id = ? ORDER BY version").all(project.id).map((row) => row.rules), [
      '{"maxFailed":0,"minPassRate":null,"maxFlaky":null,"requireEnvironment":false}',
      '{"maxFailed":0,"minPassRate":null,"maxFlaky":null,"requireEnvironment":false,"loadThresholds":true}',
    ]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("gate: the load check counts breaches, last; no summary means none; no thresholds is not met; an old version is unchanged", async () => {
  const { base, db, project } = await setup();
  try {
    const base4 = { maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false };
    saveGateRules(db, project.id, { baseVersion: 0, rules: base4 });
    const breached = finishedRun(db, project.id);
    const ok = finishedRun(db, project.id);
    const empty = finishedRun(db, project.id);
    const none = finishedRun(db, project.id);
    const unfinished = finishedRun(db, project.id, { status: "running" });
    const strip = ({ evaluatedAt, ...rest }: ReturnType<typeof evaluateGate>) => rest;
    const old = strip(evaluateGate(db, breached.id));
    importLoadSummary(db, breached.id, summary({ name: "a", thresholds: [false, true] }, { name: "b", thresholds: [false, false] }));
    importLoadSummary(db, ok.id, summary({ name: "a", thresholds: [true] }, { name: "b" }));
    importLoadSummary(db, empty.id, summary({ name: "a" }));
    assert.deepEqual(strip(evaluateGate(db, breached.id)), old, "a version without the key: same checks, passed and fingerprint");

    saveGateRules(db, project.id, { baseVersion: 1, rules: { ...base4, loadThresholds: true } });
    const gate = evaluateGate(db, breached.id);
    assert.deepEqual(gate.checks.at(-1), { rule: "loadThresholds", limit: 0, actual: 3, met: false });
    assert.equal(gate.passed, false);
    assert.deepEqual(evaluateGate(db, ok.id).checks.at(-1), { rule: "loadThresholds", limit: 0, actual: 0, met: true });
    assert.equal(evaluateGate(db, ok.id).passed, true);
    assert.deepEqual(evaluateGate(db, empty.id).checks.at(-1), { rule: "loadThresholds", limit: 0, actual: null, met: false });
    assert.ok(!evaluateGate(db, none.id).checks.some((c) => c.rule === "loadThresholds"), "no summary, no check");
    assert.deepEqual(evaluateGate(db, unfinished.id).checks.map((c) => c.rule), ["completed"]);
    assert.deepEqual(strip(evaluateGate(db, breached.id, 1)), old, "pinned to the version without the key");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("gate view: a load check failing after an override that never saw it reads failed; one the override saw stays overridden", async () => {
  const { base, db, project } = await setup();
  try {
    saveGateRules(db, project.id, { baseVersion: 0, rules: { maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: true, loadThresholds: true } });
    const reason = "Accepted for the release by the owner";
    // Overridden while only another rule failed; a breaching summary comes later.
    const before = finishedRun(db, project.id);
    assert.equal(overrideGate(db, before.id, { reason }).decision, "overridden");
    importLoadSummary(db, before.id, summary({ name: "a", thresholds: [false] }));
    const later = gateView(db, before.id);
    assert.deepEqual([later.decision, later.passed, later.override?.reason], ["failed", false, reason]);
    assert.ok(!later.override!.evaluation.checks.some((check) => check.rule === "loadThresholds"), "the frozen evaluation is unchanged");
    // Overridden with the load check already failing: it stays overridden.
    const after = finishedRun(db, project.id);
    importLoadSummary(db, after.id, summary({ name: "a", thresholds: [false] }));
    assert.equal(overrideGate(db, after.id, { reason }).decision, "overridden");
    assert.equal(gateView(db, after.id).decision, "overridden");
    // An all-ok summary after an override adds a met check: still overridden for the other rule.
    const ok = finishedRun(db, project.id);
    overrideGate(db, ok.id, { reason });
    importLoadSummary(db, ok.id, summary({ name: "a", thresholds: [true] }));
    assert.equal(gateView(db, ok.id).decision, "overridden");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("panel: newest 20 per name up to this run, previous from the same environment key, other projects and later runs left out", async () => {
  const { base, db, project } = await setup();
  try {
    assert.throws(() => runLoad(db, "RUN-20260101T000000Z-00000000"), NotFoundError);
    const staging = createEnvironment(db, project.id, { name: "staging", baseUrl: "https://staging.example.test" });
    const otherProject = createProject(db, { name: "Other" });
    const s = (p95Ms: number, thresholds: boolean[] = []) => summary({ name: "checkout", p95Ms, errorRate: 0.01, requestsPerSecond: 100, thresholds });
    // Alternating environments: staging, none, staging, none, ...
    const runs = Array.from({ length: 22 }, (_, i) => {
      const run = finishedRun(db, project.id, { environmentId: i % 2 === 0 ? staging.id : null });
      importLoadSummary(db, run.id, s(100 + i * 10));
      return run;
    });
    importLoadSummary(db, finishedRun(db, otherProject.id).id, s(1));
    const target = runs[20]!; // staging, p95 300; runs[21] is later and left out
    const panel = runLoad(db, target.id);
    assert.equal(panel.scenarios.length, 1);
    const rows = panel.scenarios[0]!.rows;
    assert.equal(rows.length, 20);
    assert.deepEqual(rows.map((row) => row.runId), runs.slice(1, 21).reverse().map((run) => run.id), "newest first, this run first");
    assert.equal(rows[0]!.environmentName, "staging");
    assert.equal(rows[1]!.environmentName, null);
    assert.equal(rows[0]!.previous!.p95Ms, 280, "the previous staging run, not the run just before");
    assert.equal(rows[1]!.previous!.p95Ms, 270, "the previous run without an environment");
    assert.equal(rows.at(-1)!.previous, null, "runs[1]: no older run without an environment");
    assert.deepEqual(rows[0]!.drops, []);
    assert.ok(rows.every((row) => row.values.p95Ms !== 1), "another project's row never shows");

    // A drop, and two names that became equal after redaction stay apart by occurrence.
    const slow = finishedRun(db, project.id, { environmentId: staging.id });
    importLoadSummary(db, slow.id, summary({ name: "checkout", p95Ms: 600, errorRate: 0.01, requestsPerSecond: 100 }, { name: "[redacted]", p95Ms: 1 }, { name: "[redacted]", p95Ms: 2, thresholds: [false] }));
    const later = runLoad(db, slow.id);
    assert.deepEqual(later.scenarios.map((x) => [x.name, x.occurrence, x.rows[0]!.values.p95Ms, x.rows[0]!.runId]), [
      ["checkout", 1, 600, slow.id],
      ["[redacted]", 1, 1, slow.id],
      ["[redacted]", 2, 2, slow.id],
    ]);
    // runs[20] is the newest staging run before it (runs[21] has no environment).
    assert.deepEqual(later.scenarios[0]!.rows[0]!.drops, [{ metric: "p95Ms", previous: 300, current: 600, change: 100 }]);
    assert.deepEqual(later.scenarios[2]!.thresholds, [{ name: "t0", ok: false }]);

    const plan = (db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM load_scenarios s WHERE s.project_id = ? AND s.name IN (SELECT name FROM load_scenarios WHERE run_id = ?)`).all(project.id, slow.id) as Array<{ detail: string }>).map((row) => row.detail).join("\n");
    assert.match(plan, /SEARCH s USING INDEX load_scenarios_name/);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("migration: a database from the step before load_scenarios keeps its runs and gets the empty table; a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-load-migrate-"));
  try {
    const at = MIGRATIONS.findIndex((step) => step.includes("CREATE TABLE load_scenarios"));
    assert.ok(at > 0, "a migration step creates load_scenarios");
    const dataDir = await prepareDataDir(join(base, "data"));
    const raw = new DatabaseSync(join(dataDir, "bench.db"));
    raw.exec("PRAGMA foreign_keys = ON");
    for (const step of MIGRATIONS.slice(0, at)) raw.exec(step);
    raw.exec(`PRAGMA user_version = ${at}`);
    const then = "2026-11-01T00:00:00.000Z";
    raw.exec(`
      INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p-old', 'Old', '${then}', '${then}');
      INSERT INTO runs (id, project_id, label, status, created_at) VALUES ('RUN-20261101T000000Z-AAAAAAAA', 'p-old', 'Before', 'passed', '${then}');
    `);
    raw.close();
    const db = openDb(dataDir);
    try {
      assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
      assert.equal(getRun(db, "RUN-20261101T000000Z-AAAAAAAA").status, "passed");
      assert.deepEqual(runLoad(db, "RUN-20261101T000000Z-AAAAAAAA"), { scenarios: [] });
      importLoadSummary(db, "RUN-20261101T000000Z-AAAAAAAA", summary({ name: "a" }));
      assert.equal(runLoad(db, "RUN-20261101T000000Z-AAAAAAAA").scenarios.length, 1);
    } finally {
      db.close();
    }
    assert.ok((await readdir(join(dataDir, "backups"))).some((name) => new RegExp(`^bench\\.db\\.v${at}-\\d{14}\\.bak$`).test(name)));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
