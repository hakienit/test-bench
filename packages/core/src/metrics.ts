import type { Db } from "./db.ts";
import { environmentKeySql, getRun, type Run } from "./runs.ts";
import type { SuiteKind } from "./suites.ts";

/** One URL's Lighthouse values (TB-077): ms and score as integers, cls to 0.001, scores 0-100; null: not measured. */
export interface Metrics {
  lcpMs: number | null;
  fcpMs: number | null;
  tbtMs: number | null;
  speedIndexMs: number | null;
  cls: number | null;
  performance: number | null;
  accessibility: number | null;
  bestPractices: number | null;
  seo: number | null;
}

/** `runs`: the reports that counted (the median basis), at least 1. */
export type UrlMetrics = Metrics & { url: string; runs: number };
/** At most 50 rows in manifest order; `truncated` when the manifest listed more distinct URLs. */
export interface RunMetrics {
  rows: UrlMetrics[];
  truncated: boolean;
}

export interface Drop {
  metric: "performance" | "accessibility" | "bestPractices" | "seo" | "lcpMs" | "tbtMs" | "cls";
  previous: number;
  current: number;
  /** Scores: points lower; lcpMs/tbtMs: percent worse (null when previous is 0); cls: the increase. */
  change: number | null;
}

export interface PerformanceRow {
  runId: string;
  createdAt: string;
  environmentName: string | null;
  runs: number;
  values: Metrics;
  previous: Metrics | null;
  drops: Drop[];
}

export interface Performance {
  applicable: boolean;
  truncated: boolean;
  urls: Array<{ url: string; occurrence: number; rows: PerformanceRow[] }>;
}

const MAX_ROWS = 50;
const SHOWN = 20;
const WINDOW_RUNS = 500;
const COLUMNS: Array<[keyof Metrics, string]> = [
  ["lcpMs", "lcp_ms"],
  ["fcpMs", "fcp_ms"],
  ["tbtMs", "tbt_ms"],
  ["speedIndexMs", "speed_index_ms"],
  ["cls", "cls"],
  ["performance", "performance"],
  ["accessibility", "accessibility"],
  ["bestPractices", "best_practices"],
  ["seo", "seo"],
];

/**
 * Replaces a run's metric rows inside its own savepoint, so a failure rolls back only these rows and the caller's
 * transaction (the run's results) goes on (ADR 0061). Never throws: false when nothing was saved.
 */
export function saveRunMetrics(db: Db, runId: string, suiteId: string, metrics: RunMetrics): boolean {
  try {
    db.exec("SAVEPOINT run_metrics");
  } catch {
    process.stderr.write(`runner: metrics-failed ${runId}\n`);
    return false;
  }
  try {
    db.prepare("DELETE FROM run_metrics WHERE run_id = ?").run(runId);
    const insert = db.prepare(
      `INSERT INTO run_metrics (run_id, suite_id, seq, url, report_count, ${COLUMNS.map(([, column]) => column).join(", ")}, truncated)
       VALUES (?, ?, ?, ?, ?, ${COLUMNS.map(() => "?").join(", ")}, ?)`,
    );
    metrics.rows.slice(0, MAX_ROWS).forEach((row, seq) => insert.run(runId, suiteId, seq, row.url, row.runs, ...COLUMNS.map(([key]) => row[key]), metrics.truncated ? 1 : 0));
    db.exec("RELEASE run_metrics");
    return true;
  } catch {
    try {
      db.exec("ROLLBACK TO run_metrics");
      db.exec("RELEASE run_metrics");
    } catch {
      // Some errors end the savepoint themselves.
    }
    process.stderr.write(`runner: metrics-failed ${runId}\n`);
    return false;
  }
}

const SCORE_DROP: Array<Drop["metric"]> = ["performance", "accessibility", "bestPractices", "seo"];

/**
 * The drop rule (TB-077, decision 077a-6): a score lower by more than 10 points; LCP worse by more than 20% and at least
 * 300 ms; TBT worse by more than 20% and at least 100 ms; CLS higher by more than 0.05. A null on either side is no drop.
 */
export function metricDrops(current: Metrics, previous: Metrics): Drop[] {
  const drops: Drop[] = [];
  for (const metric of SCORE_DROP) {
    const [c, p] = [current[metric as keyof Metrics], previous[metric as keyof Metrics]];
    if (c !== null && p !== null && p - c > 10) drops.push({ metric, previous: p, current: c, change: p - c });
  }
  for (const [metric, floor] of [["lcpMs", 300], ["tbtMs", 100]] as const) {
    const [c, p] = [current[metric], previous[metric]];
    // More than 20% in integers: 5 × (c − p) > p.
    if (c !== null && p !== null && c - p >= floor && 5 * (c - p) > p)
      drops.push({ metric, previous: p, current: c, change: p === 0 ? null : Math.round(((c - p) / p) * 100) });
  }
  const [c, p] = [current.cls, previous.cls];
  if (c !== null && p !== null && Math.round(c * 1000) - Math.round(p * 1000) > 50)
    drops.push({ metric: "cls", previous: p, current: c, change: (Math.round(c * 1000) - Math.round(p * 1000)) / 1000 });
  return drops;
}

type Row = Record<string, string | number | null>;

/**
 * The kind of the suite a run ran (TB-077): null for an imported or legacy run or when the suite is gone. A Lighthouse
 * run is one whose kind is "lighthouse" (shared decision 1).
 */
export function suiteKind(db: Db, run: Pick<Run, "suiteId" | "source">): SuiteKind | null {
  if (!run.suiteId || run.source !== "native") return null;
  return (db.prepare("SELECT kind FROM suites WHERE id = ?").get(run.suiteId) as { kind: SuiteKind } | undefined)?.kind ?? null;
}

const metricsOf = (row: Row, prefix = ""): Metrics => Object.fromEntries(COLUMNS.map(([key, column]) => [key, row[prefix + column] as number | null])) as unknown as Metrics;

/**
 * The Performance panel of a run (TB-077, decision 077a-6): for each of its URLs, the newest 20 rows of its suite up to
 * this run, each with the newest older row of the same URL, occurrence and environment key. Both are looked up within
 * the suite's newest 500 runs up to this run (security review: a read never scans a suite's whole history), so a
 * predecessor older than that window reads as none.
 */
export function runPerformance(db: Db, runId: string): Performance {
  const run = getRun(db, runId);
  if (suiteKind(db, run) !== "lighthouse") return { applicable: false, truncated: false, urls: [] };
  const own = db.prepare("SELECT url, truncated FROM run_metrics WHERE run_id = ? ORDER BY seq").all(runId) as Array<{ url: string; truncated: number }>;
  if (!own.length) return { applicable: true, truncated: false, urls: [] };
  const rows = db
    .prepare(
      `WITH recent AS (
        SELECT id FROM runs
        WHERE suite_id = ? AND (created_at, rowid) <= (SELECT created_at, rowid FROM runs WHERE id = ?)
        ORDER BY created_at DESC, rowid DESC LIMIT ${WINDOW_RUNS}
      ), stored AS (
        SELECT m.run_id, m.url, m.report_count, ${COLUMNS.map(([, column]) => "m." + column).join(", ")},
          r.created_at, r.rowid AS run_row, ${environmentKeySql("r.")} AS env_key,
          COALESCE(json_extract(r.record, '$.environment.name'), e.name) AS environment_name,
          ROW_NUMBER() OVER (PARTITION BY m.run_id, m.url ORDER BY m.seq) AS occurrence
        FROM recent JOIN runs r ON r.id = recent.id JOIN run_metrics m ON m.run_id = recent.id LEFT JOIN environments e ON e.id = r.environment_id
        WHERE m.url IN (SELECT url FROM run_metrics WHERE run_id = ?)
      ), ranked AS (
        SELECT *, LAG(run_id) OVER earlier AS previous_run, ${COLUMNS.map(([, column]) => `LAG(${column}) OVER earlier AS previous_${column}`).join(", ")},
          ROW_NUMBER() OVER (PARTITION BY url, occurrence ORDER BY created_at DESC, run_row DESC) AS n
        FROM stored
        WINDOW earlier AS (PARTITION BY url, occurrence, env_key ORDER BY created_at, run_row)
      )
      SELECT * FROM ranked WHERE n <= ${SHOWN} ORDER BY url, occurrence, n`,
    )
    .all(run.suiteId, runId, runId) as Row[];
  const groups = new Map<string, PerformanceRow[]>();
  for (const row of rows) {
    const values = metricsOf(row);
    const previous = row.previous_run === null ? null : metricsOf(row, "previous_");
    const key = row.url + "\n" + row.occurrence;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push({
      runId: row.run_id as string,
      createdAt: row.created_at as string,
      environmentName: (row.environment_name as string | null) ?? null,
      runs: row.report_count as number,
      values,
      previous,
      drops: previous ? metricDrops(values, previous) : [],
    });
  }
  const seen = new Map<string, number>();
  return {
    applicable: true,
    truncated: own.some((row) => row.truncated === 1),
    urls: own.map(({ url }) => {
      const occurrence = (seen.get(url) ?? 0) + 1;
      seen.set(url, occurrence);
      return { url, occurrence, rows: groups.get(url + "\n" + occurrence) ?? [] };
    }),
  };
}
