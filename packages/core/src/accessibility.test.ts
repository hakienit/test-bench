import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ACCESSIBILITY_LIMITS,
  accessibilityNewSerious,
  ConflictError,
  createEnvironment,
  createProject,
  createRun,
  createSuite,
  evaluateGate,
  gateView,
  importAccessibility,
  InputError,
  openDb,
  parseAccessibility,
  parseGateRules,
  prepareDataDir,
  runAccessibility,
  saveGateRules,
  transaction,
  type AccessibilityImpact,
  type Db,
  type GateCheck,
  type ParsedScan,
  type RunStatus,
} from "./index.ts";

// TB-080a unit tests of the accessibility parser, store, window and gate key (ADR 0070). QA's tb080a tests cover the criteria.

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-a11y-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  return { base, db, project: createProject(db, { name: "P" }) };
}
async function withDb(work: (db: Db, projectId: string) => void | Promise<void>) {
  const { base, db, project } = await setup();
  try {
    await work(db, project.id);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
}

const encode = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const v = (id: string, impact: AccessibilityImpact = "serious", nodes = 1) => ({ id, impact, nodes: Array.from({ length: nodes }, () => ({})) });
const result = (url: string | undefined, violations: unknown[]) => (url === undefined ? { violations } : { url, violations });
const code = (field: string, error: string) => (e: unknown) => e instanceof InputError && e.field === field && e.code === error;
const invalid = code("file", "report-invalid");
const refused = (body: unknown, why: string) => assert.throws(() => parseAccessibility(encode(body), null), invalid, why);
/** A stored scan as the server hands it to the store. */
const scan = (url: string, ...violations: Array<[string, AccessibilityImpact] | [string, AccessibilityImpact, number]>): ParsedScan => ({
  url,
  violations: violations.map(([id, impact, nodes]) => ({ id, impact, nodes: nodes ?? 1 })),
});

let clock = Date.parse("2026-11-01T00:00:00.000Z");
const finishedRun = (db: Db, projectId: string, extra: { suiteId?: string | null; environmentId?: string | null; status?: RunStatus } = {}) =>
  createRun(db, { projectId, suiteId: extra.suiteId ?? null, label: "r", status: extra.status ?? "passed", environmentId: extra.environmentId ?? null, createdAt: new Date((clock += 1000)).toISOString() });

test("parse: depth 64 is accepted, 65 refused, and 10,000 levels are refused fast", () => {
  // The root object is level 1, so 63 arrays inside it reach 64.
  const nested = (levels: number) => `{"url":"https://a.test/","violations":[],"x":${"[".repeat(levels)}${"]".repeat(levels)}}`;
  assert.equal(parseAccessibility(encode(nested(63)), null).length, 1);
  refused(nested(64), "65 levels");
  const started = Date.now();
  refused("[".repeat(10_000) + "]".repeat(10_000), "10,000 levels");
  assert.ok(Date.now() - started < 1000);
});

test("parse: __proto__ and constructor keys are data at root, result and violation level; only listed fields are read", () => {
  const body = JSON.stringify({ url: "https://a.test/", violations: [{ id: "x", impact: "minor", nodes: [], help: "text" }], constructor: { prototype: 1 } })
    .replace('{"url"', '{"__proto__":{"polluted":true},"url"')
    .replace('{"id"', '{"__proto__":{"polluted":true},"constructor":"c","id"');
  const parsed = parseAccessibility(encode(body), null);
  assert.deepEqual(parsed, [{ url: "https://a.test/", violations: [{ id: "x", impact: "minor", nodes: 0 }] }]);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  // A result that only inherits `violations` (a `__proto__` key in the file) has none of its own.
  refused('{"__proto__":{"violations":[]},"url":"https://a.test/"}', "inherited violations");
  refused('[{"url":"https://a.test/","violations":[{"__proto__":{"id":"x"}}]}]', "inherited id");
});

test("parse: every report-invalid case at its boundary", () => {
  const ok = (violations: unknown[]) => parseAccessibility(encode(result("https://a.test/", violations)), null);
  refused("", "empty body");
  assert.throws(() => parseAccessibility(new Uint8Array([0x7b, 0xff, 0x7d]), null), invalid, "bad UTF-8");
  for (const body of ["{", "null", "3", '"x"', "true", "[]", "[1]", "[null]"]) refused(body, body);
  refused({ url: "https://a.test/" }, "no violations");
  refused({ url: "https://a.test/", violations: {} }, "violations not an array");
  assert.equal(ok(Array.from({ length: 500 }, (_, i) => v("r" + i)))[0]!.violations.length, 500);
  refused(result("https://a.test/", Array.from({ length: 501 }, (_, i) => v("r" + i))), "501 violations");
  refused(result("https://a.test/", [null]), "violation not an object");
  refused(result("https://a.test/", [[]]), "violation an array");
  assert.equal(ok([v("a".repeat(100))])[0]!.violations[0]!.id.length, 100);
  for (const id of ["a".repeat(101), "", "A", "color contrast", "a/b", 7, null, undefined]) refused(result("https://a.test/", [{ id, impact: "serious", nodes: [] }]), "id " + String(id));
  assert.deepEqual(ok([v("a-b.c_d:9")])[0]!.violations[0]!.id, "a-b.c_d:9");
  refused(result("https://a.test/", [v("dup"), v("dup", "minor")]), "same id twice");
  for (const impact of ["high", "Serious", "", 0, false, {}]) refused(result("https://a.test/", [{ id: "x", impact, nodes: [] }]), "impact " + String(impact));
  refused(result("https://a.test/", [{ id: "x", impact: "minor", nodes: {} }]), "nodes an object");
  refused(result("https://a.test/", [{ id: "x", impact: "minor", nodes: null }]), "nodes null");
  // All or nothing: a valid first result does not save an invalid second one.
  refused([result("https://a.test/", []), result("https://b.test/", [null])], "second result invalid");
});

test("parse: impact null and absent read as not rated, nodes absent as 0 elements", () => {
  const [parsed] = parseAccessibility(encode(result("https://a.test/", [{ id: "a", impact: null, nodes: [{}, {}] }, { id: "b" }])), null);
  assert.deepEqual(parsed!.violations, [
    { id: "a", impact: null, nodes: 2 },
    { id: "b", impact: null, nodes: 0 },
  ]);
});

test("parse: the url parameter names a single result without one only; 50 results pass and 51 answer too-many-urls", () => {
  assert.equal(parseAccessibility(encode({ violations: [] }), "https://p.test/")[0]!.url, "https://p.test/");
  assert.equal(parseAccessibility(encode({ url: "", violations: [] }), "https://p.test/")[0]!.url, "https://p.test/");
  assert.equal(parseAccessibility(encode({ url: null, violations: [] }), "https://p.test/")[0]!.url, "https://p.test/");
  assert.equal(parseAccessibility(encode({ url: "https://own.test/", violations: [] }), "https://p.test/")[0]!.url, "https://own.test/");
  assert.throws(() => parseAccessibility(encode([{ violations: [] }]), "https://p.test/"), code("url", "url-missing"), "array of one");
  assert.throws(() => parseAccessibility(encode({ violations: [] }), null), code("url", "url-missing"));
  assert.throws(() => parseAccessibility(encode({ violations: [] }), ""), code("url", "url-missing"));
  assert.throws(() => parseAccessibility(encode({ url: 5, violations: [] }), "https://p.test/"), code("url", "url-invalid"));
  // The structure of every result is checked before any URL.
  assert.throws(() => parseAccessibility(encode([{ url: 5, violations: [] }, { url: "https://b.test/" }]), null), invalid);
  const many = (n: number) => encode(Array.from({ length: n }, (_, i) => result(`https://a.test/${i}`, [])));
  assert.equal(parseAccessibility(many(50), null).length, 50);
  assert.throws(() => parseAccessibility(many(51), null), code("file", "too-many-urls"));
});

test("store: counts by impact, elements, duplicate URL, the 50-URL run cap, replace keeps other URLs, unfinished runs refused", async () => {
  await withDb((db, projectId) => {
    const run = finishedRun(db, projectId);
    const panel = importAccessibility(db, run.id, [scan("https://a.test/", ["s", "serious", 2], ["c", "critical"], ["m", "moderate"], ["n", "minor", 3], ["x", null, 0]), scan("https://b.test/")]);
    assert.deepEqual(panel.urls.map((u) => [u.url, u.rows[0]!.counts]), [
      ["https://a.test/", { critical: 1, serious: 1, moderate: 1, minor: 1, notRated: 1, elements: 7 }],
      ["https://b.test/", { critical: 0, serious: 0, moderate: 0, minor: 0, notRated: 0, elements: 0 }],
    ]);
    const audit = db.prepare("SELECT detail FROM audit_log WHERE action = 'a11y.import' AND target = ?").all(run.id) as Array<{ detail: string }>;
    assert.deepEqual(audit.map((row) => JSON.parse(row.detail)), [{ projectId, runId: run.id, urls: 2 }]);
    // Replace: only a.test changes.
    const replaced = importAccessibility(db, run.id, [scan("https://a.test/", ["z", "minor"])]);
    assert.deepEqual(replaced.urls.map((u) => [u.url, u.rows.length, u.rows[0]!.counts.minor, u.rows[0]!.counts.critical]), [
      ["https://a.test/", 1, 1, 0],
      ["https://b.test/", 1, 0, 0],
    ]);
    assert.throws(() => importAccessibility(db, run.id, [scan("https://d.test/"), scan("https://d.test/")]), code("url", "duplicate-url"));
    // 50 stored, then one more is refused; replacing one of the 50 passes.
    importAccessibility(db, run.id, Array.from({ length: 48 }, (_, i) => scan(`https://c.test/${i}`)));
    assert.throws(() => importAccessibility(db, run.id, [scan("https://new.test/")]), code("file", "too-many-urls"));
    assert.equal(importAccessibility(db, run.id, [scan("https://c.test/0", ["q", "minor"])]).urls.length, 50);
    const stored = (db.prepare("SELECT COUNT(*) AS n FROM accessibility_scans WHERE run_id = ?").get(run.id) as { n: number }).n;
    assert.equal(stored, 50);
    for (const status of ["queued", "running", "cancelled", "error"] as const) {
      const other = finishedRun(db, projectId, { status });
      assert.throws(() => importAccessibility(db, other.id, [scan("https://a.test/")]), (e: unknown) => e instanceof ConflictError && e.message === "run-not-finished", status);
    }
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM accessibility_scans").get() as { n: number }).n, 50);
  });
});

test("window: new serious against the previous scan, a baseline reads null, and the run's newer scans never show", async () => {
  await withDb((db, projectId) => {
    const first = finishedRun(db, projectId);
    importAccessibility(db, first.id, [scan("https://a.test/", ["a", "serious"], ["m", "moderate"])]);
    const second = finishedRun(db, projectId);
    importAccessibility(db, second.id, [scan("https://a.test/", ["a", "serious"], ["b", "serious"], ["c", "minor"], ["d", "critical"], ["m", "serious"]), scan("https://new.test/", ["z", "critical"])]);
    const later = finishedRun(db, projectId);
    importAccessibility(db, later.id, [scan("https://a.test/", ["e", "critical"])]);
    const panel = runAccessibility(db, second.id);
    // b and d are new; c is minor; m moved from moderate to serious and is not new.
    assert.deepEqual(panel.urls.map((u) => [u.url, u.rows.map((row) => [row.runId, row.newSerious])]), [
      ["https://a.test/", [[second.id, 2], [first.id, null]]],
      ["https://new.test/", [[second.id, null]]],
    ]);
    assert.equal(accessibilityNewSerious(db, second.id), 2);
    assert.equal(accessibilityNewSerious(db, first.id), 0);
    assert.equal(accessibilityNewSerious(db, finishedRun(db, projectId).id), null);
    assert.deepEqual(runAccessibility(db, finishedRun(db, projectId, { status: "running" }).id), { urls: [] });
  });
});

test("window: suite none equals none, environment none equals none, another environment or suite is never compared", async () => {
  await withDb((db, projectId) => {
    const suite = createSuite(db, projectId, { name: "S", kind: "playwright" }).id;
    const staging = createEnvironment(db, projectId, { name: "staging", baseUrl: "https://staging.example.test" }).id;
    const add = (extra: { suiteId?: string | null; environmentId?: string | null }, ...violations: Array<[string, AccessibilityImpact]>) => {
      const run = finishedRun(db, projectId, extra);
      importAccessibility(db, run.id, [scan("https://a.test/", ...violations)]);
      return run.id;
    };
    const bare = add({}, ["a", "serious"]);
    const inSuite = add({ suiteId: suite }, ["b", "serious"]);
    const inStaging = add({ suiteId: suite, environmentId: staging }, ["c", "serious"]);
    const bare2 = add({}, ["a", "serious"], ["x", "serious"]);
    const inSuite2 = add({ suiteId: suite }, ["b", "serious"], ["y", "serious"], ["z", "critical"]);
    const inStaging2 = add({ suiteId: suite, environmentId: staging }, ["d", "serious"]);
    const rows = (runId: string) => runAccessibility(db, runId).urls[0]!.rows.map((row) => [row.runId, row.newSerious, row.environmentName]);
    assert.deepEqual(rows(bare2), [[bare2, 1, null], [bare, null, null]]);
    assert.deepEqual(rows(inSuite2), [[inSuite2, 2, null], [inSuite, null, null]]);
    assert.deepEqual(rows(inStaging2), [[inStaging2, 1, "staging"], [inStaging, null, "staging"]]);
  });
});

test("window: 25 scans show 20 rows; the group's 501st-newest run and a run past the 5,000-run walk read as absent", async () => {
  await withDb((db, projectId) => {
    const suite = createSuite(db, projectId, { name: "S", kind: "playwright" }).id;
    const other = createSuite(db, projectId, { name: "O", kind: "playwright" }).id;
    const runs = (n: number, suiteId: string) => transaction(db, () => Array.from({ length: n }, () => finishedRun(db, projectId, { suiteId }).id));
    // "a" is serious now and was minor in the oldest scan: new only when that scan is out of reach.
    const oldest = runs(1, suite)[0]!;
    importAccessibility(db, oldest, [scan("https://a.test/", ["a", "minor"])]);
    const middle = runs(499, suite);
    for (const runId of middle.slice(-24)) importAccessibility(db, runId, [scan("https://b.test/")]);
    const newest = runs(1, suite)[0]!;
    importAccessibility(db, newest, [scan("https://a.test/", ["a", "serious"]), scan("https://b.test/")]);
    const read = (runId: string) => runAccessibility(db, runId).urls;
    // 501 group runs: oldest is out of the newest 500, so a.test is a first scan.
    assert.deepEqual(read(newest).map((u) => [u.url, u.rows.length, u.rows[0]!.newSerious]), [
      ["https://a.test/", 1, null],
      ["https://b.test/", ACCESSIBILITY_LIMITS.shown, 0],
    ]);
    assert.equal(accessibilityNewSerious(db, newest), 0);
    // 500 group runs: oldest is the previous scan, and "a" is known.
    db.prepare("DELETE FROM runs WHERE id = ?").run(middle[0]!);
    assert.deepEqual(read(newest)[0]!.rows.map((row) => [row.runId, row.newSerious]), [[newest, 0], [oldest, null]]);
    // 5,000 newer runs of another suite put the walk past the whole group.
    runs(ACCESSIBILITY_LIMITS.walk, other);
    const last = runs(1, suite)[0]!;
    importAccessibility(db, last, [scan("https://a.test/", ["a", "serious"], ["n", "critical"])]);
    assert.deepEqual(read(last)[0]!.rows.map((row) => row.newSerious), [null]);
  });
});

test("gate key: 0, 3 and 100000 stored last; null and absent store nothing; bad values refused", () => {
  const four = { maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false };
  assert.equal(JSON.stringify(parseGateRules(four)), '{"maxFailed":0,"minPassRate":null,"maxFlaky":null,"requireEnvironment":false}');
  assert.equal(JSON.stringify(parseGateRules({ ...four, maxNewSerious: null })), JSON.stringify(four));
  for (const value of [0, 3, 100000]) assert.equal(parseGateRules({ maxNewSerious: value, ...four }).maxNewSerious, value);
  assert.equal(
    JSON.stringify(parseGateRules({ maxNewSerious: 0, noOpenHighFindings: true, loadThresholds: true, maxLcpMs: 2500, ...four })),
    '{"maxFailed":0,"minPassRate":null,"maxFlaky":null,"requireEnvironment":false,"maxLcpMs":2500,"loadThresholds":true,"noOpenHighFindings":true,"maxNewSerious":0}',
  );
  for (const value of [-1, 1.5, "3", 100001, true, {}, []]) assert.throws(() => parseGateRules({ ...four, maxNewSerious: value }), code("rules.maxNewSerious", "invalid"), String(value));
});

test("gate check: last, only with the key and a scan, limit 0 is on; override reading by count", async () => {
  await withDb((db, projectId) => {
    const four = { maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false };
    const save = (rules: Record<string, unknown>) => saveGateRules(db, projectId, { baseVersion: (db.prepare("SELECT COALESCE(MAX(version), 0) AS v FROM gate_rules WHERE project_id = ?").get(projectId) as { v: number }).v, rules });
    const last = (runId: string): GateCheck | undefined => evaluateGate(db, runId).checks.at(-1);
    const base = finishedRun(db, projectId);
    importAccessibility(db, base.id, [scan("https://a.test/", ["a", "serious"])]);
    const run = finishedRun(db, projectId);
    importAccessibility(db, run.id, [scan("https://a.test/", ["a", "serious"], ["b", "serious"])]);
    // Key absent: the same answer as a run without scans.
    const unscanned = finishedRun(db, projectId);
    const answer = (runId: string) => {
      const { checks, passed, fingerprint } = evaluateGate(db, runId);
      return { checks, passed, fingerprint };
    };
    assert.deepEqual(answer(run.id), answer(unscanned.id));
    save({ ...four, noOpenHighFindings: true, maxNewSerious: 0 });
    assert.deepEqual(last(run.id), { rule: "maxNewSerious", limit: 0, actual: 1, met: false });
    assert.equal(evaluateGate(db, run.id).checks.at(-2)!.rule, "noOpenHighFindings");
    assert.deepEqual(last(base.id), { rule: "maxNewSerious", limit: 0, actual: 0, met: true });
    assert.notEqual(last(unscanned.id)?.rule, "maxNewSerious");
    // Override at actual 1; a re-import with 1 new keeps it overridden, with 2 new it reads failed.
    db.prepare("INSERT INTO gate_overrides (run_id, rule_version, evaluation, reason, by_id, by_name, at) VALUES (?, ?, ?, 'because', NULL, '', '')").run(
      run.id,
      1,
      JSON.stringify({ ruleVersion: 1, checks: evaluateGate(db, run.id).checks, quarantined: [] }),
    );
    assert.equal(gateView(db, run.id).decision, "overridden");
    importAccessibility(db, run.id, [scan("https://a.test/", ["a", "serious"], ["c", "critical"])]);
    assert.equal(gateView(db, run.id).decision, "overridden");
    importAccessibility(db, run.id, [scan("https://a.test/", ["b", "serious"], ["c", "critical"])]);
    assert.equal(gateView(db, run.id).decision, "failed");
    assert.equal(JSON.parse((db.prepare("SELECT evaluation FROM gate_overrides WHERE run_id = ?").get(run.id) as { evaluation: string }).evaluation).checks.at(-1).actual, 1);
  });
});
