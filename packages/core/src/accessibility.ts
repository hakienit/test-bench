// Accessibility scans (TB-080, ADR 0070): an accessibility result file is parsed as untrusted input, stored per finished run
// and URL in accessibility_scans (a re-import of a URL replaces its row), and read back as a trend per URL with the number of
// new serious or critical rules since the previous scan of the URL in the run's group. The gate reads the same window.
import { audit } from "./audit.ts";
import { type Db, transaction } from "./db.ts";
import { tooDeep } from "./findings.ts";
import { isObject, own } from "./load.ts";
import { environmentKeySql, getRun, type Run } from "./runs.ts";
import { ConflictError, InputError } from "./validate.ts";

export const ACCESSIBILITY_LIMITS = { bytes: 10 * 1024 * 1024, results: 50, violations: 500, urlsPerRun: 50, ruleId: 100, shown: 20, window: 500, walk: 5000 };

export type AccessibilityImpact = "critical" | "serious" | "moderate" | "minor" | null;
/** One result of the file; `url` is the raw text (the server cleans and redacts it before the store). */
export interface ParsedScan {
  url: string;
  violations: Array<{ id: string; impact: AccessibilityImpact; nodes: number }>;
}
export interface AccessibilityCounts {
  critical: number;
  serious: number;
  moderate: number;
  minor: number;
  notRated: number;
  elements: number;
}
export interface AccessibilityRow {
  runId: string;
  createdAt: string;
  environmentName: string | null;
  counts: AccessibilityCounts;
  /** Null: the first scan of this URL in the group, no comparison. */
  newSerious: number | null;
}
export interface AccessibilityPanel {
  /** This run's URLs by code unit; rows newest first, rows[0] is this run, at most 20. */
  urls: Array<{ url: string; rows: AccessibilityRow[] }>;
}

const IMPACTS: readonly unknown[] = ["critical", "serious", "moderate", "minor"];
const RULE_ID = new RegExp(`^[a-z0-9._:-]{1,${ACCESSIBILITY_LIMITS.ruleId}}$`);
const fileInvalid = () => new InputError("file", "report-invalid");

/**
 * The result file (shared decisions 1 and 2): UTF-8 JSON at most 64 levels deep, one result object or an array of 1 to 50.
 * Every result's structure is checked before any URL; reads only own `url`, `violations[].id`, `.impact` and the length of
 * `.nodes`. The `url` parameter names the page of a single object without its own URL, never of an array.
 */
export function parseAccessibility(bytes: Uint8Array, urlParam: string | null): ParsedScan[] {
  if (tooDeep(bytes)) throw fileInvalid();
  let root: unknown;
  try {
    // fatal: invalid UTF-8 throws; a leading BOM is dropped by default. An empty body is a parse error.
    root = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw fileInvalid();
  }
  const single = isObject(root);
  if (!single && !(Array.isArray(root) && root.length > 0)) throw fileInvalid();
  const results: unknown[] = single ? [root] : (root as unknown[]);
  if (results.length > ACCESSIBILITY_LIMITS.results) throw new InputError("file", "too-many-urls");
  const checked = results.map((result) => {
    if (!isObject(result)) throw fileInvalid();
    const list = own(result, "violations");
    if (!Array.isArray(list) || list.length > ACCESSIBILITY_LIMITS.violations) throw fileInvalid();
    const seen = new Set<string>();
    const violations = list.map((violation: unknown) => {
      if (!isObject(violation)) throw fileInvalid();
      const id = own(violation, "id");
      if (typeof id !== "string" || !RULE_ID.test(id) || seen.has(id)) throw fileInvalid();
      seen.add(id);
      const impact = own(violation, "impact") ?? null;
      if (impact !== null && !IMPACTS.includes(impact)) throw fileInvalid();
      const nodes = own(violation, "nodes");
      if (nodes !== undefined && !Array.isArray(nodes)) throw fileInvalid();
      return { id, impact: impact as AccessibilityImpact, nodes: nodes === undefined ? 0 : nodes.length };
    });
    return { result, violations };
  });
  return checked.map(({ result, violations }) => {
    const raw = own(result, "url");
    if (typeof raw === "string" && raw !== "") return { url: raw, violations };
    if (raw !== undefined && raw !== null && raw !== "") throw new InputError("url", "url-invalid");
    if (single && urlParam) return { url: urlParam, violations };
    throw new InputError("url", "url-missing");
  });
}

/** The run can take a scan: it exists (NotFoundError "run") and it passed or failed. */
export function accessibilityPrecheck(db: Db, runId: string): Run {
  const run = getRun(db, runId);
  if (run.status !== "passed" && run.status !== "failed") throw new ConflictError("run-not-finished");
  return run;
}

/**
 * Stores scans whose URLs and rule ids the server already cleaned and redacted (shared decision 4): the pre-check again, the
 * URL checks, each URL's row replaced and one audit row with the URL count only, in one immediate transaction. Returns the
 * run's panel.
 */
export function importAccessibility(db: Db, runId: string, scans: ParsedScan[]): AccessibilityPanel {
  transaction(
    db,
    () => {
      const run = accessibilityPrecheck(db, runId);
      const urls = new Set(scans.map((scan) => scan.url));
      if (urls.size !== scans.length) throw new InputError("url", "duplicate-url");
      for (const { url } of db.prepare("SELECT url FROM accessibility_scans WHERE run_id = ?").all(runId) as Array<{ url: string }>) urls.add(url);
      if (urls.size > ACCESSIBILITY_LIMITS.urlsPerRun) throw new InputError("file", "too-many-urls");
      const remove = db.prepare("DELETE FROM accessibility_scans WHERE run_id = ? AND url = ?");
      const insert = db.prepare(
        "INSERT INTO accessibility_scans (run_id, url, critical, serious, moderate, minor, not_rated, elements, violations, imported_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      const at = new Date().toISOString();
      try {
        for (const { url, violations } of scans) {
          const count = (impact: AccessibilityImpact) => violations.filter((violation) => violation.impact === impact).length;
          const elements = violations.reduce((sum, violation) => sum + violation.nodes, 0);
          const list = violations.map(({ id, impact, nodes }) => ({ id, impact, nodes }));
          remove.run(runId, url);
          insert.run(runId, url, count("critical"), count("serious"), count("moderate"), count("minor"), count(null), elements, JSON.stringify(list), at);
        }
      } catch (error) {
        // Cannot happen inside the immediate transaction; a guard against a 500.
        if (error instanceof Error && /UNIQUE constraint/.test(error.message)) throw new ConflictError("changed");
        throw error;
      }
      audit(db, "a11y.import", runId, { projectId: run.projectId, runId, urls: scans.length });
    },
    true,
  );
  return runAccessibility(db, runId);
}

type Row = Record<string, string | number | null>;
type Violation = ParsedScan["violations"][number];

/**
 * Serious or critical rule ids of the scan that the previous scan of the URL lacks at any impact (shared decision 6); null
 * without a previous scan.
 */
function newSerious(current: string, previous: string | null): number | null {
  if (previous === null) return null;
  const before = new Set((JSON.parse(previous) as Violation[]).map((violation) => violation.id));
  const added = (JSON.parse(current) as Violation[]).filter((v) => (v.impact === "serious" || v.impact === "critical") && !before.has(v.id));
  return new Set(added.map((violation) => violation.id)).size;
}

/**
 * The window (shared decision 5, ADR 0070): the project's newest 5,000 runs up to this one, of those the newest 500 of this
 * run's group (suite and environment key, none equal to none), and their scans of this run's URLs, the newest `shown` per URL
 * with the previous scan of the URL in the window. The window function sorts keys only; the stored rows join after. The run
 * is the newest of its own group, so its scans are the rows with n = 1, and no row means it has no scan.
 * shortcut: the 5,000-run walk can miss a sparse group's older scans; index the group key if a team reports it.
 */
function windowRows(db: Db, run: Run, shown: number): Row[] {
  return db
    .prepare(
      `WITH me AS (
        SELECT created_at, rowid AS run_row, suite_id, ${environmentKeySql()} AS env_key FROM runs WHERE id = ?
      ), walk AS (
        SELECT id, created_at, rowid AS run_row, suite_id, ${environmentKeySql()} AS env_key FROM runs
        WHERE project_id = ? AND (created_at, rowid) <= (SELECT created_at, run_row FROM me)
        ORDER BY created_at DESC, rowid DESC LIMIT ${ACCESSIBILITY_LIMITS.walk}
      ), grp AS (
        SELECT id, created_at, run_row FROM walk WHERE suite_id IS (SELECT suite_id FROM me) AND env_key IS (SELECT env_key FROM me)
        ORDER BY created_at DESC, run_row DESC LIMIT ${ACCESSIBILITY_LIMITS.window}
      ), keyed AS (
        SELECT s.run_id, s.url, g.created_at,
          LAG(s.run_id) OVER (PARTITION BY s.url ORDER BY g.created_at, g.run_row) AS previous_run,
          ROW_NUMBER() OVER (PARTITION BY s.url ORDER BY g.created_at DESC, g.run_row DESC) AS n
        FROM grp g JOIN accessibility_scans s ON s.run_id = g.id
        WHERE s.url IN (SELECT url FROM accessibility_scans WHERE run_id = ?)
      )
      SELECT k.run_id, k.url, k.created_at, k.n, s.critical, s.serious, s.moderate, s.minor, s.not_rated, s.elements, s.violations,
        p.violations AS previous_violations, COALESCE(json_extract(r.record, '$.environment.name'), e.name) AS environment_name
      FROM keyed k JOIN accessibility_scans s ON s.run_id = k.run_id AND s.url = k.url
        LEFT JOIN accessibility_scans p ON p.run_id = k.previous_run AND p.url = k.url
        JOIN runs r ON r.id = k.run_id LEFT JOIN environments e ON e.id = r.environment_id
      WHERE k.n <= ?
      ORDER BY k.url, k.n`,
    )
    .all(run.id, run.projectId, run.id, shown) as Row[];
}

/** The Accessibility panel of a run (shared decision 5): `{ urls: [] }` when it has no scan, whatever its status. */
export function runAccessibility(db: Db, runId: string): AccessibilityPanel {
  const run = getRun(db, runId);
  const groups = new Map<string, AccessibilityRow[]>();
  for (const row of windowRows(db, run, ACCESSIBILITY_LIMITS.shown)) {
    const url = row.url as string;
    if (!groups.has(url)) groups.set(url, []);
    groups.get(url)!.push({
      runId: row.run_id as string,
      createdAt: row.created_at as string,
      environmentName: (row.environment_name as string | null) ?? null,
      counts: {
        critical: row.critical as number,
        serious: row.serious as number,
        moderate: row.moderate as number,
        minor: row.minor as number,
        notRated: row.not_rated as number,
        elements: row.elements as number,
      },
      newSerious: newSerious(row.violations as string, row.previous_violations as string | null),
    });
  }
  // Code-unit order (SQLite sorts UTF-8 bytes).
  return { urls: [...groups.keys()].sort().map((url) => ({ url, rows: groups.get(url)! })) };
}

/** New serious summed over the run's URLs, a baseline URL counting 0 (shared decision 8); null when the run has no scan. One window query. */
export function accessibilityNewSerious(db: Db, runId: string): number | null {
  const rows = windowRows(db, getRun(db, runId), 1);
  if (!rows.length) return null;
  return rows.reduce((sum, row) => sum + (newSerious(row.violations as string, row.previous_violations as string | null) ?? 0), 0);
}
