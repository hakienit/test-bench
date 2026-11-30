import type { Db } from "./db.ts";
import { getProject } from "./projects.ts";
import { environmentKeySql } from "./runs.ts";

export type CaseOutcome = "passed" | "failed" | "flaky" | "skipped";

export interface CatalogEntry {
  key: string;
  title: string;
  /** manual: only in the case repository; auto: only seen in run results; both: linked by key. */
  source: "manual" | "auto" | "both";
  caseId: string | null;
  folder: string;
  priority: string | null;
  owner: string;
  file: string | null;
  suite: string | null;
  latest: CaseOutcome | null;
  latestRunId: string | null;
  latestAt: string | null;
  /** Newest first, at most 10. */
  history: Array<{ runId: string; status: CaseOutcome }>;
  /** Status changes between consecutive runs in that history. */
  flips: number;
  failedInLast5: number;
  manual: { status: string; at: string } | null;
}

type Row = Record<string, string | number | null>;

const outcome = (status: string, flaky: number): CaseOutcome =>
  status === "passed" ? (flaky ? "flaky" : "passed") : status === "failed" ? "failed" : "skipped";

/** Case IDs with a hash suffix (repeats per account) fold into their title ID for the catalog. */
const baseKey = (caseId: string) => caseId.replace(/-[A-F0-9]{6}$/, "");

/**
 * Every case the project knows: repository cases plus cases seen only in automated results, with
 * their last ten automated outcomes and latest manual result.
 */
export function catalog(db: Db, projectId: string): CatalogEntry[] {
  getProject(db, projectId);
  const rows = db
    .prepare(
      `SELECT case_id, title, file, status, flaky, run_id, created_at, suite FROM (
         SELECT r.case_id, r.title, r.file, r.status, r.flaky, r.run_id, u.created_at, s.name AS suite, u.rowid AS seq,
                ROW_NUMBER() OVER (PARTITION BY r.case_id ORDER BY u.created_at DESC, u.rowid DESC) AS rn
           FROM results r JOIN runs u ON u.id = r.run_id LEFT JOIN suites s ON s.id = u.suite_id
          WHERE u.project_id = ? AND u.status IN ('passed', 'failed'))
        WHERE rn <= 10 ORDER BY created_at DESC, seq DESC, case_id`,
    )
    .all(projectId) as Row[];
  const automated = new Map<string, { title: string; file: string | null; suite: string | null; history: CatalogEntry["history"]; at: string }>();
  // Rows come newest first across case_ids, so hash-suffixed IDs merged under one key keep their history in time order.
  for (const row of rows) {
    const key = baseKey(row.case_id as string);
    const entry = automated.get(key) ?? { title: row.title as string, file: row.file as string | null, suite: row.suite as string | null, history: [], at: row.created_at as string };
    if (entry.history.length < 10) entry.history.push({ runId: row.run_id as string, status: outcome(row.status as string, row.flaky as number) });
    automated.set(key, entry);
  }
  const manual = new Map(
    (
      db
        .prepare(
          `SELECT c.key, i.status, i.executed_at AS at FROM cycle_items i JOIN cases c ON c.id = i.case_id
            WHERE c.project_id = ? AND i.executed_at IS NOT NULL
              AND i.executed_at = (SELECT MAX(i2.executed_at) FROM cycle_items i2 WHERE i2.case_id = i.case_id)`,
        )
        .all(projectId) as Array<{ key: string; status: string; at: string }>
    ).map((row) => [row.key, { status: row.status, at: row.at }]),
  );
  const cases = db.prepare("SELECT id, key, title, folder, priority, owner FROM cases WHERE project_id = ?").all(projectId) as Row[];
  const entries = new Map<string, CatalogEntry>();
  const build = (key: string, partial: Partial<CatalogEntry>): CatalogEntry => {
    const auto = automated.get(key);
    const history = auto?.history ?? [];
    let flips = 0;
    for (let i = 1; i < history.length; i++) {
      const a = history[i - 1]!.status === "failed";
      const b = history[i]!.status === "failed";
      if (a !== b) flips++;
    }
    return {
      key,
      title: auto?.title ?? key,
      source: "auto",
      caseId: null,
      folder: "",
      priority: null,
      owner: "",
      file: auto?.file ?? null,
      suite: auto?.suite ?? null,
      latest: history[0]?.status ?? null,
      latestRunId: history[0]?.runId ?? null,
      latestAt: auto?.at ?? null,
      history,
      flips,
      failedInLast5: history.slice(0, 5).filter((item) => item.status === "failed").length,
      manual: manual.get(key) ?? null,
      ...partial,
    };
  };
  for (const row of cases) {
    const key = row.key as string;
    entries.set(key, build(key, {
      title: row.title as string,
      source: automated.has(key) ? "both" : "manual",
      caseId: row.id as string,
      folder: row.folder as string,
      priority: row.priority as string,
      owner: row.owner as string,
    }));
  }
  for (const key of automated.keys()) if (!entries.has(key)) entries.set(key, build(key, {}));
  return [...entries.values()].sort((a, b) => a.key.localeCompare(b.key));
}

export interface FlakyRate { caseKey: string; flaky: number; results: number; rate: number }
export interface FlakyPoint { day: string; flaky: number; results: number; rate: number }
/** days: 7 or 30. environmentId: undefined = all runs, null = runs without one, a string = that key (as listRuns). */
export interface FlakyFilter { days: 7 | 30; environmentId?: string | null }

/** Window start and the environment clause shared by both flaky reads; only finished runs and results count. */
function flakyWindow(filter: FlakyFilter) {
  const clause =
    filter.environmentId === null ? ` AND ${environmentKeySql("u.")} IS NULL` : filter.environmentId ? ` AND ${environmentKeySql("u.")} = ?` : "";
  return {
    since: new Date(Date.now() - filter.days * 86_400_000),
    clause,
    values: typeof filter.environmentId === "string" && filter.environmentId ? [filter.environmentId] : [],
  };
}

/** The server's local calendar day, as the reports bucket days. */
const localDay = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** Cases with flaky results in the window, highest rate first (flaky / finished results), ties by case key. */
export function flakyRates(db: Db, projectId: string, filter: FlakyFilter): FlakyRate[] {
  getProject(db, projectId);
  const { since, clause, values } = flakyWindow(filter);
  const rows = db
    .prepare(
      `SELECT r.case_id, SUM(r.status = 'passed' AND r.flaky = 1) AS flaky, COUNT(*) AS results FROM runs u JOIN results r ON r.run_id = u.id
        WHERE u.project_id = ? AND u.created_at >= ? AND u.status IN ('passed', 'failed') AND r.status IN ('passed', 'failed')${clause}
        GROUP BY r.case_id`,
    )
    .all(projectId, since.toISOString(), ...values) as Array<{ case_id: string; flaky: number; results: number }>;
  const folded = new Map<string, { flaky: number; results: number }>();
  for (const row of rows) {
    const key = baseKey(row.case_id);
    const sum = folded.get(key) ?? { flaky: 0, results: 0 };
    sum.flaky += row.flaky;
    sum.results += row.results;
    folded.set(key, sum);
  }
  return [...folded]
    .filter(([, sum]) => sum.flaky > 0)
    .map(([caseKey, sum]) => ({ caseKey, flaky: sum.flaky, results: sum.results, rate: sum.flaky / sum.results }))
    .sort((a, b) => b.flaky * a.results - a.flaky * b.results || a.caseKey.localeCompare(b.caseKey));
}

/** One case's flaky rate per server-local day, oldest first; a day without a finished result has no point. */
export function flakyTrend(db: Db, projectId: string, caseKey: string, filter: FlakyFilter): { from: string; to: string; points: FlakyPoint[] } {
  getProject(db, projectId);
  const { since, clause, values } = flakyWindow(filter);
  // Every id equal to the key or starting with key + "-" sorts in this range: no pattern is built from user text.
  const rows = db
    .prepare(
      `SELECT r.case_id, (r.status = 'passed' AND r.flaky = 1) AS flaky, u.created_at FROM results r CROSS JOIN runs u ON u.id = r.run_id
        WHERE r.case_id >= ? AND r.case_id < ? AND length(r.case_id) IN (?, ?) AND u.project_id = ? AND u.created_at >= ? AND u.status IN ('passed', 'failed')
          AND r.status IN ('passed', 'failed')${clause}`,
    )
    // length: the key itself or key + "-XXXXXX" (baseKey's 7 characters), so a short key does not read every "TC-*" id.
    .all(caseKey, caseKey + ".", [...caseKey].length, [...caseKey].length + 7, projectId, since.toISOString(), ...values) as Array<{ case_id: string; flaky: number; created_at: string }>;
  const days = new Map<string, { flaky: number; results: number }>();
  for (const row of rows) {
    if (baseKey(row.case_id) !== caseKey) continue;
    const day = localDay(new Date(row.created_at));
    const sum = days.get(day) ?? { flaky: 0, results: 0 };
    sum.flaky += row.flaky;
    sum.results++;
    days.set(day, sum);
  }
  const points = [...days]
    .map(([day, sum]) => ({ day, flaky: sum.flaky, results: sum.results, rate: sum.flaky / sum.results }))
    .sort((a, b) => a.day.localeCompare(b.day));
  return { from: localDay(since), to: localDay(new Date()), points };
}

export const isFlaky = (entry: CatalogEntry) => entry.flips >= 2 || entry.history.slice(0, 10).some((item) => item.status === "flaky");
export const neverRun = (entry: CatalogEntry) => entry.latest === null && entry.manual === null;

/** Counts for the sidebar: saved views, manual work left, live runs, AI jobs waiting for review. */
export function projectSummary(db: Db, projectId: string) {
  const entries = catalog(db, projectId);
  const count = (sql: string, ...values: string[]) => (db.prepare(sql).get(...values) as { n: number }).n;
  const job = db
    .prepare("SELECT id, title, status FROM agent_jobs WHERE project_id = ? AND status IN ('running', 'review') ORDER BY updated_at DESC LIMIT 1")
    .get(projectId) as { id: string; title: string; status: string } | undefined;
  return {
    cases: entries.length,
    views: {
      failing: entries.filter((entry) => entry.latest === "failed").length,
      neverRun: entries.filter(neverRun).length,
      flaky: entries.filter(isFlaky).length,
    },
    manualLeft: count(
      "SELECT COUNT(*) AS n FROM cycle_items i JOIN cycles c ON c.id = i.cycle_id WHERE c.project_id = ? AND c.status = 'open' AND i.status = 'untested'",
      projectId,
    ),
    live: count("SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND status IN ('running', 'queued')", projectId),
    aiReview: count("SELECT COUNT(*) AS n FROM agent_jobs WHERE project_id = ? AND status = 'review'", projectId),
    currentJob: job ?? null,
  };
}

/** The Overview page in one read. */
export function projectDashboard(db: Db, projectId: string) {
  const entries = catalog(db, projectId);
  const suites = (db.prepare("SELECT id, name, kind FROM suites WHERE project_id = ? ORDER BY name COLLATE NOCASE").all(projectId) as Row[]).map((suite) => {
    const runs = db
      .prepare(
        "SELECT id, label, status, total, passed, failed, skipped, flaky, created_at AS createdAt, duration_ms AS durationMs, target FROM runs WHERE suite_id = ? AND case_filter IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 12",
      )
      .all(suite.id as string) as Row[];
    return { id: suite.id as string, name: suite.name as string, kind: suite.kind as string, last: runs[0] ?? null, history: [...runs].reverse() };
  });
  const severity = (entry: CatalogEntry) =>
    entry.latest === "failed" ? 0 : entry.manual?.status === "failed" ? 1 : entry.flips >= 2 ? 2 : entry.manual?.status === "blocked" ? 3 : isFlaky(entry) ? 4 : neverRun(entry) ? 5 : 9;
  const caseItems = entries
    .filter((entry) => severity(entry) < 9)
    .map((entry) => ({
      rank: severity(entry),
      key: entry.key,
      title: entry.title,
      folder: entry.folder || entry.suite || "",
      kind:
        entry.latest === "failed"
          ? entry.failedInLast5 > 1
            ? `Failed ${entry.failedInLast5} of ${Math.min(5, entry.history.length)}`
            : "Failed"
          : entry.manual?.status === "failed"
            ? "Failed (manual)"
            : entry.flips >= 2
              ? `${entry.flips} flips in ${entry.history.length}`
              : entry.manual?.status === "blocked"
                ? "Blocked"
                : isFlaky(entry)
                  ? "Flaky"
                  : "Never run",
      tone: entry.latest === "failed" || entry.manual?.status === "failed" ? "danger" : entry.flips >= 2 || isFlaky(entry) ? "warning" : entry.manual?.status === "blocked" ? "info" : "neutral",
    }));
  // AI work waiting for review ranks after repeated flips and before blocked manual cases (Draft 1 order).
  const drafts = (
    db.prepare("SELECT id, title FROM agent_jobs WHERE project_id = ? AND status = 'review' ORDER BY updated_at DESC LIMIT 3").all(projectId) as Row[]
  ).map((job) => ({ rank: 2.5, key: "JOB-" + (job.id as string).slice(0, 8), title: job.title as string, folder: "AI job", kind: "AI draft", tone: "ai", jobId: job.id as string }));
  const attention = [...caseItems, ...drafts].sort((a, b) => a.rank - b.rank || a.key.localeCompare(b.key));
  const cycle = db
    .prepare("SELECT id, name, tester FROM cycles WHERE project_id = ? AND status = 'open' ORDER BY created_at DESC LIMIT 1")
    .get(projectId) as Row | undefined;
  let qc = null;
  if (cycle) {
    const items = db
      .prepare("SELECT i.status, c.key FROM cycle_items i JOIN cases c ON c.id = i.case_id WHERE i.cycle_id = ? ORDER BY i.seq")
      .all(cycle.id as string) as Array<{ status: string; key: string }>;
    const counts = { passed: 0, failed: 0, blocked: 0, skipped: 0, untested: 0 } as Record<string, number>;
    for (const item of items) counts[item.status] = (counts[item.status] ?? 0) + 1;
    qc = {
      cycleId: cycle.id as string,
      name: cycle.name as string,
      tester: cycle.tester as string,
      total: items.length,
      counts,
      next: items.find((item) => item.status === "untested")?.key ?? null,
    };
  }
  const recent = db
    .prepare("SELECT id, label, status, total, passed, failed, created_at AS createdAt FROM runs WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 5")
    .all(projectId) as Row[];
  // Covered follows traceability(): a requirement with at least one linked case, deprecated cases included.
  const counted = db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM requirements WHERE project_id = ?1 AND removed_at IS NULL) AS total,
              (SELECT COUNT(DISTINCT cr.requirement_id) FROM case_requirements cr
                 JOIN cases c ON c.id = cr.case_id JOIN requirements r ON r.id = cr.requirement_id
                WHERE c.project_id = ?1 AND r.project_id = ?1 AND r.removed_at IS NULL) AS covered`,
    )
    .get(projectId) as { total: number; covered: number };
  const requirements = { total: counted.total, covered: counted.covered };
  return {
    counts: {
      failed: entries.filter((entry) => entry.latest === "failed").length,
      flaky: entries.filter(isFlaky).length,
      noResult: entries.filter(neverRun).length,
    },
    requirements,
    suites,
    attention: { total: attention.length, items: attention.slice(0, 9).map(({ rank: _rank, ...item }) => item) },
    qc,
    recent,
  };
}

/** Global search: cases, runs, error messages and requirements (none for an external account: `internal` false). */
export function search(db: Db, projectId: string, query: string, internal: boolean) {
  const q = query.trim().slice(0, 100);
  if (q.length < 2) return { cases: [], runs: [], errors: [], requirements: [] };
  const like = "%" + q.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
  const lower = q.toLowerCase();
  const cases = catalog(db, projectId)
    .filter((entry) => entry.key.toLowerCase().includes(lower) || entry.title.toLowerCase().includes(lower))
    .slice(0, 8)
    .map(({ key, title, latest, caseId }) => ({ key, title, latest, caseId }));
  const runs = db
    .prepare("SELECT id, label, status, created_at AS createdAt FROM runs WHERE project_id = ? AND (label LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\') ORDER BY created_at DESC LIMIT 6")
    .all(projectId, like, like);
  const errors = db
    .prepare(
      `SELECT r.run_id AS runId, r.case_id AS caseId, r.message, u.created_at AS createdAt FROM results r JOIN runs u ON u.id = r.run_id
        WHERE u.project_id = ? AND r.status = 'failed' AND r.message LIKE ? ESCAPE '\\' ORDER BY u.created_at DESC LIMIT 6`,
    )
    .all(projectId, like);
  // LIKE ignores case for ASCII only (a non-ASCII title matches by exact case); the project's key index orders the scan.
  const requirements = internal
    ? db
        .prepare("SELECT id, key, title FROM requirements WHERE project_id = ? AND (key LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\') ORDER BY key LIMIT 6")
        .all(projectId, like, like)
    : [];
  return { cases, runs, errors, requirements };
}
