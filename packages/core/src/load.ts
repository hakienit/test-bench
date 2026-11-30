// Load-test summaries (TB-082, ADR 0066): a documented JSON shape is parsed as untrusted input, stored once per finished
// run in load_scenarios, and read back as a trend per scenario name. The gate reads the table with its own query (gate.ts).
import { audit } from "./audit.ts";
import { type Db, transaction } from "./db.ts";
import { environmentKeySql, getRun, type Run } from "./runs.ts";
import { ConflictError, InputError } from "./validate.ts";

export const LOAD_MAX_BYTES = 1024 * 1024;

export interface LoadValues {
  /** Integer >= 0. */
  requests: number | null;
  /** 0-1, 4 decimals. */
  errorRate: number | null;
  /** Integer ms 0-3,600,000. */
  avgMs: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  /** 0-10,000,000, 1 decimal. */
  requestsPerSecond: number | null;
}
export interface LoadThreshold {
  name: string;
  ok: boolean;
}
export type LoadScenario = LoadValues & { name: string; thresholds: LoadThreshold[] };
/** 1-20 scenarios in file order. */
export interface LoadSummary {
  scenarios: LoadScenario[];
}
export interface LoadDrop {
  metric: "p95Ms" | "errorRate" | "requestsPerSecond";
  previous: number;
  current: number;
  /** p95Ms and requestsPerSecond: percent worse (p95Ms: null when previous is 0); errorRate: the increase. */
  change: number | null;
}
export interface LoadRow {
  runId: string;
  createdAt: string;
  environmentName: string | null;
  values: LoadValues;
  breached: number;
  thresholdCount: number;
  previous: LoadValues | null;
  drops: LoadDrop[];
}
export interface LoadPanel {
  scenarios: Array<{ name: string; occurrence: number; thresholds: LoadThreshold[]; rows: LoadRow[] }>;
}

const MAX_SCENARIOS = 20;
const MAX_THRESHOLDS = 20;
const SHOWN = 20;
const WINDOW_ROWS = 500;
/**
 * Control, format (bidi, zero-width), surrogate, private-use and unassigned characters, line and paragraph separators, and
 * characters that render as nothing (Hangul fillers U+115F, U+1160, U+3164 and the like).
 */
export const UNSAFE = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
const COLUMNS: Array<[keyof LoadValues, string]> = [
  ["requests", "requests"],
  ["errorRate", "error_rate"],
  ["avgMs", "avg_ms"],
  ["p95Ms", "p95_ms"],
  ["p99Ms", "p99_ms"],
  ["requestsPerSecond", "requests_per_second"],
];

const invalid = () => new InputError("summary", "summary-invalid");
export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** Own properties only: an inherited or `__proto__` lookup never reaches the prototype. */
export const own = (object: Record<string, unknown>, key: string): unknown => (Object.hasOwn(object, key) ? object[key] : undefined);

function checkedName(value: unknown, max: number): string {
  if (typeof value !== "string") throw invalid();
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || UNSAFE.test(trimmed)) throw invalid();
  return trimmed;
}

/** A finite number from 0 to max, rounded to 1/scale; anything else is null. `+ 0` turns -0 into 0. */
const bounded = (value: unknown, max: number, scale: number): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max ? Math.round(value * scale) / scale + 0 : null;

/**
 * The summary file (shared decision 1): UTF-8 JSON of at most 1 MiB with the format marker and version 1, then 1-20
 * scenarios of unique names with optional bounded numbers and 0-20 thresholds. Reads only the listed own fields; a bad
 * number is null for that metric only; every other refusal is `summary-invalid`.
 */
export function parseLoadSummary(bytes: Uint8Array): LoadSummary {
  if (bytes.length > LOAD_MAX_BYTES) throw invalid();
  let root: unknown;
  try {
    // fatal: invalid UTF-8 throws; a leading BOM is dropped by default. Deep nesting may throw too.
    root = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw invalid();
  }
  if (!isObject(root) || own(root, "format") !== "test-bench-load-summary" || own(root, "version") !== 1) throw invalid();
  const list = own(root, "scenarios");
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_SCENARIOS) throw invalid();
  const seen = new Set<string>();
  const scenarios = list.map((item: unknown): LoadScenario => {
    if (!isObject(item)) throw invalid();
    const scenarioName = checkedName(own(item, "name"), 80);
    if (seen.has(scenarioName)) throw invalid();
    seen.add(scenarioName);
    const given = own(item, "thresholds") ?? [];
    if (!Array.isArray(given) || given.length > MAX_THRESHOLDS) throw invalid();
    const thresholds = given.map((threshold: unknown): LoadThreshold => {
      if (!isObject(threshold)) throw invalid();
      const ok = own(threshold, "ok");
      if (typeof ok !== "boolean") throw invalid();
      return { name: checkedName(own(threshold, "name"), 120), ok };
    });
    const requests = own(item, "requests");
    return {
      name: scenarioName,
      requests: Number.isSafeInteger(requests) && (requests as number) >= 0 ? (requests as number) + 0 : null,
      errorRate: bounded(own(item, "errorRate"), 1, 10_000),
      avgMs: bounded(own(item, "avgMs"), 3_600_000, 1),
      p95Ms: bounded(own(item, "p95Ms"), 3_600_000, 1),
      p99Ms: bounded(own(item, "p99Ms"), 3_600_000, 1),
      requestsPerSecond: bounded(own(item, "requestsPerSecond"), 10_000_000, 10),
      thresholds,
    };
  });
  return { scenarios };
}

/**
 * The run can take a summary: it exists, it passed or failed, and it never had one. A suite's deletion removes the rows
 * but keeps the run, so the append-only audit row decides too: a summary is never replaced (ADR 0066).
 */
export function loadPrecheck(db: Db, runId: string): Run {
  const run = getRun(db, runId);
  if (run.status !== "passed" && run.status !== "failed") throw new ConflictError("run-not-finished");
  if (
    db.prepare("SELECT 1 FROM load_scenarios WHERE run_id = ? LIMIT 1").get(runId) ||
    db.prepare("SELECT 1 FROM audit_log WHERE action = 'load.import' AND target = ? LIMIT 1").get(runId)
  )
    throw new ConflictError("already-imported");
  return run;
}

/**
 * Stores an already redacted summary once (shared decision 2, step 6): the pre-check again, the rows in file order and one
 * audit row with counts only, in one transaction. Returns the run's panel.
 */
export function importLoadSummary(db: Db, runId: string, summary: LoadSummary): LoadPanel {
  transaction(db, () => {
    const run = loadPrecheck(db, runId);
    const insert = db.prepare(
      `INSERT INTO load_scenarios (run_id, seq, project_id, suite_id, name, ${COLUMNS.map(([, column]) => column).join(", ")}, thresholds, threshold_count, breached, imported_at)
       VALUES (?, ?, ?, ?, ?, ${COLUMNS.map(() => "?").join(", ")}, ?, ?, ?, ?)`,
    );
    const at = new Date().toISOString();
    try {
      summary.scenarios.forEach((scenario, seq) => {
        const thresholds = scenario.thresholds.map(({ name, ok }) => ({ name, ok }));
        insert.run(runId, seq, run.projectId, run.suiteId, scenario.name, ...COLUMNS.map(([key]) => scenario[key]), JSON.stringify(thresholds), thresholds.length, thresholds.filter((t) => !t.ok).length, at);
      });
    } catch (error) {
      // Another handle stored this run's summary first.
      if (error instanceof Error && /UNIQUE constraint/.test(error.message)) throw new ConflictError("already-imported");
      throw error;
    }
    audit(db, "load.import", runId, { projectId: run.projectId, runId, scenarios: summary.scenarios.length });
  });
  return runLoad(db, runId);
}

/**
 * The drop rule (shared decision 7), on stored values: p95 worse by more than 20% and at least 50 ms; error rate higher by
 * more than 0.01; requests per second lower by more than 20%. A null on either side is no drop.
 */
export function loadDrops(current: LoadValues, previous: LoadValues): LoadDrop[] {
  const drops: LoadDrop[] = [];
  let [c, p] = [current.p95Ms, previous.p95Ms];
  // More than 20% in integers: 5 × (c − p) > p.
  if (c !== null && p !== null && c - p >= 50 && 5 * (c - p) > p)
    drops.push({ metric: "p95Ms", previous: p, current: c, change: p === 0 ? null : Math.round(((c - p) / p) * 100) });
  [c, p] = [current.errorRate, previous.errorRate];
  if (c !== null && p !== null && Math.round(c * 10_000) - Math.round(p * 10_000) > 100)
    drops.push({ metric: "errorRate", previous: p, current: c, change: (Math.round(c * 10_000) - Math.round(p * 10_000)) / 10_000 });
  [c, p] = [current.requestsPerSecond, previous.requestsPerSecond];
  if (c !== null && p !== null) {
    const [C, P] = [Math.round(c * 10), Math.round(p * 10)];
    // P is never 0 here: 5 × (0 − C) > 0 needs C < 0.
    if (5 * (P - C) > P) drops.push({ metric: "requestsPerSecond", previous: p, current: c, change: Math.round(((P - C) / P) * 100) });
  }
  return drops;
}

type Row = Record<string, string | number | null>;
const valuesOf = (row: Row, prefix = ""): LoadValues => Object.fromEntries(COLUMNS.map(([key, column]) => [key, row[prefix + column] as number | null])) as unknown as LoadValues;

/**
 * The Load test panel of a run (shared decision 6): for each of its scenarios, in file order, the newest 20 rows of that
 * name and occurrence in the project up to this run, each with the newest older row of the same environment key. Both come
 * from the newest 500 rows per name and occurrence, so an older predecessor reads as none. The index scan is not bounded:
 * shortcut: it reads every stored row of this run's names in the project; add the run's created_at to the row and the index
 * if the PERF test nears 2 s.
 */
export function runLoad(db: Db, runId: string): LoadPanel {
  const run = getRun(db, runId);
  const mine = db.prepare("SELECT name, thresholds FROM load_scenarios WHERE run_id = ? ORDER BY seq").all(runId) as Array<{ name: string; thresholds: string }>;
  if (!mine.length) return { scenarios: [] };
  const rows = db
    .prepare(
      `WITH stored AS (
        SELECT s.run_id, s.name, s.threshold_count, s.breached, ${COLUMNS.map(([, column]) => "s." + column).join(", ")},
          r.created_at, r.rowid AS run_row, ${environmentKeySql("r.")} AS env_key,
          COALESCE(json_extract(r.record, '$.environment.name'), e.name) AS environment_name,
          ROW_NUMBER() OVER (PARTITION BY s.run_id, s.name ORDER BY s.seq) AS occurrence
        FROM load_scenarios s JOIN runs r ON r.id = s.run_id LEFT JOIN environments e ON e.id = r.environment_id
        WHERE s.project_id = ? AND s.name IN (SELECT name FROM load_scenarios WHERE run_id = ?)
          AND (r.created_at, r.rowid) <= (SELECT created_at, rowid FROM runs WHERE id = ?)
      ), numbered AS (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY name, occurrence ORDER BY created_at DESC, run_row DESC) AS n FROM stored
      ), ranked AS (
        SELECT *, LAG(run_id) OVER earlier AS previous_run, ${COLUMNS.map(([, column]) => `LAG(${column}) OVER earlier AS previous_${column}`).join(", ")}
        FROM numbered WHERE n <= ${WINDOW_ROWS}
        WINDOW earlier AS (PARTITION BY name, occurrence, env_key ORDER BY created_at, run_row)
      )
      SELECT * FROM ranked WHERE n <= ${SHOWN} ORDER BY name, occurrence, n`,
    )
    .all(run.projectId, runId, runId) as Row[];
  const groups = new Map<string, LoadRow[]>();
  for (const row of rows) {
    const values = valuesOf(row);
    const previous = row.previous_run === null ? null : valuesOf(row, "previous_");
    const key = row.name + "\n" + row.occurrence;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push({
      runId: row.run_id as string,
      createdAt: row.created_at as string,
      environmentName: (row.environment_name as string | null) ?? null,
      values,
      breached: row.breached as number,
      thresholdCount: row.threshold_count as number,
      previous,
      drops: previous ? loadDrops(values, previous) : [],
    });
  }
  const seen = new Map<string, number>();
  return {
    scenarios: mine.map(({ name, thresholds }) => {
      const occurrence = (seen.get(name) ?? 0) + 1;
      seen.set(name, occurrence);
      const stored = JSON.parse(thresholds) as LoadThreshold[];
      return { name, occurrence, thresholds: stored.map((t) => ({ name: t.name, ok: t.ok })), rows: groups.get(name + "\n" + occurrence) ?? [] };
    }),
  };
}
