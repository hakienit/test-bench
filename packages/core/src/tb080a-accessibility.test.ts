// TB-080a (ADR 0070) acceptance gaps on top of accessibility.test.ts: the group window at its two caps (A42), the gate of a
// version without the key at core level (A31, no accessibility query at all), and the panel read at its worst case (PERF, A28).
// Criteria numbers are the spec's.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ACCESSIBILITY_LIMITS,
  accessibilityNewSerious,
  createProject,
  createRun,
  createSuite,
  type Db,
  evaluateGate,
  importAccessibility,
  openDb,
  type ParsedScan,
  prepareDataDir,
  runAccessibility,
  saveGateRules,
} from "./index.ts";

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb080a-core-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  return { base, db, project: createProject(db, { name: "P" }) };
}
const URL_A = "https://app.example.test/";
const scan = (url: string, ...violations: Array<[string, "critical" | "serious" | "moderate" | "minor" | null]>): ParsedScan => ({ url, violations: violations.map(([id, impact]) => ({ id, impact, nodes: 1 })) });
let clock = Date.parse("2026-11-02T00:00:00.000Z");
const finished = (db: Db, projectId: string, suiteId: string | null = null, status: "passed" | "failed" = "passed") =>
  createRun(db, { projectId, suiteId, label: "r", status, createdAt: new Date((clock += 1000)).toISOString() });
/** Runs inserted in one transaction, for the caps. */
const many = (db: Db, count: number, make: () => string): string[] => {
  db.exec("BEGIN");
  try {
    return Array.from({ length: count }, make);
  } finally {
    db.exec("COMMIT");
  }
};
const limits = { window: ACCESSIBILITY_LIMITS.window, walk: ACCESSIBILITY_LIMITS.walk };

test("A42: a scan in the group's 500th-newest run is the previous scan; one in the 501st-newest is not, and the run reads as a baseline in the panel (null) and in the gate (0)", async () => {
  assert.deepEqual(limits, { window: 500, walk: 5000 });
  const { base, db, project } = await setup();
  try {
    for (const [runs, previous] of [[500, true], [501, false]] as const) {
      const suite = createSuite(db, project.id, { name: "Suite " + runs, kind: "playwright" });
      const ids = many(db, runs, () => finished(db, project.id, suite.id).id);
      importAccessibility(db, ids[0]!, [scan(URL_A, ["a", "serious"])]);
      const last = ids.at(-1)!;
      const panel = importAccessibility(db, last, [scan(URL_A, ["a", "serious"], ["b", "critical"])]);
      assert.equal(panel.urls[0]!.rows[0]!.newSerious, previous ? 1 : null, `${runs} runs in the group`);
      assert.equal(accessibilityNewSerious(db, last), previous ? 1 : 0, `${runs} runs: the gate reads 0 for a baseline`);
      assert.deepEqual(runAccessibility(db, last), panel);
      assert.equal(panel.urls[0]!.rows.length, previous ? 2 : 1, "the 501st-newest run is outside the rows too");
    }
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("A42: the walk reads the project's newest 5,000 runs: a group scan at position 5,000 is used, at 5,001 it reads as absent, whatever the group", async () => {
  const { base, db, project } = await setup();
  try {
    for (const [between, previous] of [[ACCESSIBILITY_LIMITS.walk - 2, true], [ACCESSIBILITY_LIMITS.walk - 1, false]] as const) {
      const mine = createSuite(db, project.id, { name: "Mine " + between, kind: "playwright" });
      const other = createSuite(db, project.id, { name: "Other " + between, kind: "playwright" });
      const first = finished(db, project.id, mine.id);
      importAccessibility(db, first.id, [scan(URL_A, ["a", "serious"])]);
      many(db, between, () => finished(db, project.id, other.id).id);
      const last = finished(db, project.id, mine.id);
      importAccessibility(db, last.id, [scan(URL_A, ["a", "serious"], ["b", "serious"])]);
      assert.equal(runAccessibility(db, last.id).urls[0]!.rows.length, previous ? 2 : 1, `${between} runs of another group between`);
      assert.equal(accessibilityNewSerious(db, last.id), previous ? 1 : 0, `${between} runs between`);
    }
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

/** The SQL text of every statement a handle prepares. */
const watched = (db: Db) => {
  const sql: string[] = [];
  const proxy = new Proxy(db, {
    get(target, key) {
      if (key === "prepare")
        return (text: string) => {
          sql.push(text);
          return target.prepare(text);
        };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { proxy, sql };
};
const FOUR = { maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false };

test("A31: a version without the key reads the same gate with scans present, and no query touches accessibility_scans; with the key and a scan, it does", async () => {
  const { base, db, project } = await setup();
  try {
    const variants: Array<Record<string, unknown>> = [FOUR, { ...FOUR, maxLcpMs: 2500 }, { ...FOUR, maxLcpMs: 2500, loadThresholds: true }, { ...FOUR, maxLcpMs: 2500, loadThresholds: true, noOpenHighFindings: true }];
    const strip = (gate: ReturnType<typeof evaluateGate>) => ({ ...gate, evaluatedAt: "" });
    const suite = createSuite(db, project.id, { name: "Gate", kind: "playwright" });
    const previous = finished(db, project.id, suite.id);
    const run = finished(db, project.id, suite.id, "failed");
    for (const [index, rules] of variants.entries()) {
      saveGateRules(db, project.id, { baseVersion: index, rules });
      const before = strip(evaluateGate(db, run.id));
      const seen = watched(db);
      assert.deepEqual(strip(evaluateGate(seen.proxy, run.id)), before, "index " + index);
      assert.ok(!seen.sql.some((text) => text.includes("accessibility")), `variant ${index}: no accessibility query with the key absent`);
    }
    importAccessibility(db, previous.id, [scan(URL_A, ["a", "serious"])]);
    importAccessibility(db, run.id, [scan(URL_A, ["a", "serious"], ["b", "critical"])]);
    // The last saved version is the fourth variant: byte-identical with scans present.
    const withScans = strip(evaluateGate(db, run.id));
    assert.ok(!withScans.checks.some((check) => check.rule === "maxNewSerious"));
    assert.equal(withScans.ruleVersion, 4);
    // The key on: the check, and its query.
    saveGateRules(db, project.id, { baseVersion: 4, rules: { ...FOUR, maxNewSerious: 0 } });
    const seen = watched(db);
    const on = evaluateGate(seen.proxy, run.id);
    assert.deepEqual(on.checks.at(-1), { rule: "maxNewSerious", limit: 0, actual: 1, met: false });
    assert.ok(seen.sql.some((text) => text.includes("accessibility_scans")), "the key on reads the scans");
    // Pinned to the version without the key: no check, whatever the live rules.
    assert.ok(!evaluateGate(db, run.id, 4).checks.some((check) => check.rule === "maxNewSerious"), "pinned to v4");
    assert.deepEqual(evaluateGate(db, run.id, 5).checks.at(-1), { rule: "maxNewSerious", limit: 0, actual: 1, met: false }, "pinned to v5");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("A28: 1,000 stored scans across 20 runs of one group give 50 URLs of 20 rows each, newest first, each compared with the run before it", async () => {
  const { base, db, project } = await setup();
  try {
    const suite = createSuite(db, project.id, { name: "Many", kind: "playwright" });
    const urls = Array.from({ length: 50 }, (_, i) => `https://app.example.test/page-${String(i).padStart(2, "0")}`);
    const runs = Array.from({ length: 20 }, () => finished(db, project.id, suite.id).id);
    for (const [index, run] of runs.entries()) importAccessibility(db, run, urls.map((url) => scan(url, ["stable", "serious"], ["r" + index, "serious"])));
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM accessibility_scans").get() as { n: number }).n, 1000);
    const panel = runAccessibility(db, runs[19]!);
    assert.deepEqual(panel.urls.map((item) => item.url), urls);
    for (const item of panel.urls) {
      assert.deepEqual(item.rows.map((row) => row.runId), [...runs].reverse());
      assert.deepEqual(item.rows.map((row) => row.newSerious), [1, ...Array.from({ length: 18 }, () => 1), null]);
    }
    assert.equal(accessibilityNewSerious(db, runs[19]!), 50, "one new rule per URL");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

// The reference-laptop bound of A28; not part of `pnpm check`, run by `pnpm test:perf`. CPU time, as the work is in-process.
test("PERF: A28 1,000 stored scans load the panel in under 2 seconds of CPU, and the gate reads the same window in under 2", async () => {
  const { base, db, project } = await setup();
  try {
    const suite = createSuite(db, project.id, { name: "Many", kind: "playwright" });
    const urls = Array.from({ length: 50 }, (_, i) => `https://app.example.test/page-${String(i).padStart(2, "0")}`);
    const runs = Array.from({ length: 20 }, () => finished(db, project.id, suite.id).id);
    for (const [index, run] of runs.entries()) importAccessibility(db, run, urls.map((url) => scan(url, ["stable", "serious"], ["r" + index, "serious"])));
    const cpuMs = (work: () => void) => {
      const start = process.cpuUsage();
      work();
      const used = process.cpuUsage(start);
      return (used.user + used.system) / 1000;
    };
    // Quiet time on a development laptop: well under 100 ms for each read; the bound is the spec's.
    const panel = cpuMs(() => runAccessibility(db, runs[19]!));
    const gate = cpuMs(() => accessibilityNewSerious(db, runs[19]!));
    assert.ok(panel < 2000, `panel ${panel} ms of CPU`);
    assert.ok(gate < 2000, `gate ${gate} ms of CPU`);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
