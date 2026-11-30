import { randomBytes } from "node:crypto";
import type { Db } from "./db.ts";
import { transaction } from "./db.ts";
import { notifyRun } from "./notifications.ts";
import { NotFoundError } from "./projects.ts";
import { InputError } from "./validate.ts";

export type RunStatus = "queued" | "running" | "passed" | "failed" | "error" | "cancelled";

export interface Run {
  id: string;
  projectId: string;
  suiteId: string | null;
  label: string;
  target: string;
  environmentId: string | null;
  status: RunStatus;
  errorCode: string | null;
  rerunOf: string | null;
  caseFilter: string[] | null;
  source: "native" | "legacy" | "ingest";
  /** Set when the run verifies an AI job: the job's worktree replaces the repository folder. */
  worktree: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  flaky: number;
  durationMs: number;
  /** Run plan settings passed to the test tool. */
  options: RunOptions;
  /** What the run ran on and with (TB-052, ADR 0036); null for runs made before it. */
  record: RunRecord | null;
}

/**
 * A run's traceability record: the environment as used (kept when it is renamed or deleted), the app version the
 * environment reported, the test code commit and the requested case keys that matched no test (sorted).
 * `appVersion` null: not recorded (not Playwright, or the run ended before its config loaded); `testCommit` null: not reached.
 */
export interface RunRecord {
  environment: { id: string; name: string; baseUrl: string; production: boolean } | null;
  appVersion: { version: string | null; commit: string | null } | "unknown" | "not-exposed" | null;
  testCommit: { sha: string; dirty: boolean | null } | "unknown" | null;
  notFound: string[];
}

/**
 * SQL for a run's environment key (ADR 0055): `environment_id` is cleared when the environment is deleted, the record's
 * snapshot keeps its id. `alias` is the table alias with its dot, for joins.
 */
export const environmentKeySql = (alias = "") => `COALESCE(${alias}environment_id, json_extract(${alias}record, '$.environment.id'))`;

/** The same key for a loaded run; null when the run never had an environment. */
export const environmentKey = (run: Pick<Run, "environmentId" | "record">): string | null => run.environmentId ?? run.record?.environment?.id ?? null;

export function setRunRecord(db: Db, id: string, record: RunRecord) {
  db.prepare("UPDATE runs SET record = ? WHERE id = ?").run(JSON.stringify(record), id);
}

export interface RunOptions {
  workers?: number;
  retries?: number;
  /** A visible browser, one worker, no live picture (TB-052, local Playwright runs only); absent means headless. */
  headed?: true;
}

/** Workers 1-16, retries 0-5 and headed a boolean; anything else is refused before the run is queued. */
export function runOptions(input: { workers?: unknown; retries?: unknown; headed?: unknown }): RunOptions {
  const options: RunOptions = {};
  if (input.workers !== undefined && input.workers !== null) {
    if (!Number.isInteger(input.workers) || (input.workers as number) < 1 || (input.workers as number) > 16) throw new InputError("workers", "invalid");
    options.workers = input.workers as number;
  }
  if (input.retries !== undefined && input.retries !== null) {
    if (!Number.isInteger(input.retries) || (input.retries as number) < 0 || (input.retries as number) > 5) throw new InputError("retries", "invalid");
    options.retries = input.retries as number;
  }
  if (input.headed !== undefined && input.headed !== null && typeof input.headed !== "boolean") throw new InputError("headed", "invalid");
  if (input.headed === true) options.headed = true;
  return options;
}

export interface Result {
  seq: number;
  caseId: string;
  title: string;
  file: string | null;
  status: "passed" | "failed" | "skipped";
  durationMs: number;
  retries: number;
  flaky: boolean;
  errorCode: string | null;
  message: string | null;
  /** The case key and its version at run start (TB-052); null when the title names no case key or the case has no version then. */
  caseKey: string | null;
  caseVersion: number | null;
  /** The test's numbered `N.` steps, last attempt; null when not recorded or not Playwright, [] when it has none. */
  steps: ResultStep[] | null;
}

export interface ResultStep {
  number: number;
  title: string;
  status: "passed" | "failed" | "skipped";
  durationMs: number;
  /** Failed steps only: redacted, at most 2,000 characters. */
  error?: string;
}

/** A result as saved: the traceability fields are optional (ingest and legacy results have none). */
export type NewResult = Omit<Result, "seq" | "caseKey" | "caseVersion" | "steps"> & Partial<Pick<Result, "caseKey" | "caseVersion" | "steps">>;

/**
 * The code a hosted run on a GitLab-connected repository used (TB-004, ADR 0008). `phase` follows the run's turn;
 * `updateReason` is a failed update's reason (the run used the last good commit), `dependenciesReason` is set when
 * dependencies were `failed` as the suite started. Kept beside `Run`, so reports and exports stay as they are.
 */
export interface RunCode {
  phase: "waiting" | "updating" | "installing" | "ready";
  commit: string | null;
  updateReason: string | null;
  dependenciesReason: string | null;
  /** Local clones (TB-043): what the warning names; `updateReason` is then the update's skipped or failed reason. */
  local?: { host: string; branch: string | null; defaultBranch: string };
}

export function setRunCode(db: Db, id: string, code: RunCode | null) {
  db.prepare("UPDATE runs SET code = ? WHERE id = ?").run(code ? JSON.stringify(code) : null, id);
}

/** The code of each run that has one, in one query. */
export function runCodes(db: Db, ids: string[]): Map<string, RunCode> {
  if (!ids.length) return new Map();
  const rows = db
    .prepare(`SELECT id, code FROM runs WHERE code IS NOT NULL AND id IN (${ids.map(() => "?").join(", ")})`)
    .all(...ids) as Array<{ id: string; code: string }>;
  return new Map(rows.map((row) => [row.id, JSON.parse(row.code) as RunCode]));
}

export const runCode = (db: Db, id: string): RunCode | null => runCodes(db, [id]).get(id) ?? null;

export const MAX_RUN_EVENTS = 1000;

type Row = Record<string, string | number | null>;

const run = (row: Row): Run => ({
  id: row.id as string,
  projectId: row.project_id as string,
  suiteId: row.suite_id as string | null,
  label: row.label as string,
  target: row.target as string,
  environmentId: row.environment_id as string | null,
  status: row.status as RunStatus,
  errorCode: row.error_code as string | null,
  rerunOf: row.rerun_of as string | null,
  caseFilter: row.case_filter ? JSON.parse(row.case_filter as string) : null,
  source: row.source as Run["source"],
  worktree: (row.worktree as string | null) ?? null,
  createdAt: row.created_at as string,
  startedAt: row.started_at as string | null,
  finishedAt: row.finished_at as string | null,
  total: row.total as number,
  passed: row.passed as number,
  failed: row.failed as number,
  skipped: row.skipped as number,
  flaky: row.flaky as number,
  durationMs: row.duration_ms as number,
  options: JSON.parse((row.options as string | null) ?? "{}") as RunOptions,
  record: row.record ? (JSON.parse(row.record as string) as RunRecord) : null,
});

/** RUN-<UTC timestamp>-<8 hex>: sortable and readable in folder names. */
export function newRunId(now = new Date()): string {
  return "RUN-" + now.toISOString().replace(/[-:.]/g, "") + "-" + randomBytes(4).toString("hex").toUpperCase();
}

export function createRun(
  db: Db,
  input: {
    id?: string;
    projectId: string;
    suiteId: string | null;
    label: string;
    target?: string;
    environmentId?: string | null;
    status?: RunStatus;
    rerunOf?: string | null;
    caseFilter?: string[] | null;
    source?: Run["source"];
    createdAt?: string;
    worktree?: string | null;
    options?: RunOptions;
    record?: RunRecord | null;
  },
): Run {
  const id = input.id ?? newRunId();
  db.prepare(
    "INSERT INTO runs (id, project_id, suite_id, label, target, environment_id, status, rerun_of, case_filter, source, created_at, worktree, options, record) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    id,
    input.projectId,
    input.suiteId,
    input.label,
    input.target ?? "",
    input.environmentId ?? null,
    input.status ?? "queued",
    input.rerunOf ?? null,
    input.caseFilter ? JSON.stringify(input.caseFilter) : null,
    input.source ?? "native",
    input.createdAt ?? new Date().toISOString(),
    input.worktree ?? null,
    JSON.stringify(input.options ?? {}),
    input.record ? JSON.stringify(input.record) : null,
  );
  return getRun(db, id);
}

export function getRun(db: Db, id: string): Run {
  const row = db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new NotFoundError("run");
  return run(row);
}

export function listRuns(
  db: Db,
  filters: { projectIds?: string[]; projectId?: string; suiteId?: string; status?: string; from?: string; to?: string; limit?: number; offset?: number;
    /** An environment key (a deleted environment's id included); null: runs that never had one; undefined: any. */
    environmentId?: string | null;
  } = {},
): { total: number; items: Run[] } {
  const where: string[] = [];
  const values: string[] = [];
  // A hosted account sees only the runs of its projects.
  if (filters.projectIds) (where.push(filters.projectIds.length ? `project_id IN (${filters.projectIds.map(() => "?").join(", ")})` : "0"), values.push(...filters.projectIds));
  if (filters.projectId) (where.push("project_id = ?"), values.push(filters.projectId));
  if (filters.suiteId) (where.push("suite_id = ?"), values.push(filters.suiteId));
  // "flaky": runs where at least one case passed only on a retry (Run history's status filter).
  if (filters.status === "flaky") where.push("flaky > 0");
  else if (filters.status) (where.push("status = ?"), values.push(filters.status));
  if (filters.environmentId === null) where.push(environmentKeySql() + " IS NULL");
  else if (filters.environmentId) (where.push(environmentKeySql() + " = ?"), values.push(filters.environmentId));
  if (filters.from) (where.push("created_at >= ?"), values.push(filters.from));
  if (filters.to) (where.push("created_at < ?"), values.push(filters.to));
  const clause = where.length ? " WHERE " + where.join(" AND ") : "";
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
  const offset = Math.max(filters.offset ?? 0, 0);
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM runs" + clause).get(...values) as { n: number };
  const rows = db
    .prepare("SELECT * FROM runs" + clause + " ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?")
    .all(...values, limit, offset) as Row[];
  return { total: n, items: rows.map(run) };
}

export function updateRunStatus(db: Db, id: string, status: RunStatus, errorCode: string | null = null) {
  const now = new Date().toISOString();
  if (status === "running") db.prepare("UPDATE runs SET status = ?, started_at = ? WHERE id = ?").run(status, now, id);
  else
    db.prepare(
      "UPDATE runs SET status = ?, error_code = ?, finished_at = ?, duration_ms = CASE WHEN started_at IS NULL THEN 0 ELSE CAST((julianday(?) - julianday(started_at)) * 86400000 AS INTEGER) END WHERE id = ?",
    ).run(status, errorCode, now, now, id);
  if (status === "passed" || status === "failed" || status === "error") notifyRun(db, id);
}

/** Stores the final results and summary in one transaction. */
export function saveResults(db: Db, id: string, results: NewResult[]) {
  transaction(db, () => {
    db.prepare("DELETE FROM results WHERE run_id = ?").run(id);
    const insert = db.prepare(
      "INSERT INTO results (run_id, seq, case_id, title, file, status, duration_ms, retries, flaky, error_code, message, case_key, case_version, steps) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    results.forEach((item, seq) =>
      insert.run(
        id, seq, item.caseId, item.title, item.file, item.status, item.durationMs, item.retries, item.flaky ? 1 : 0, item.errorCode, item.message,
        item.caseKey ?? null, item.caseVersion ?? null, item.steps ? JSON.stringify(item.steps) : null,
      ),
    );
    const count = (status: string) => results.filter((item) => item.status === status).length;
    db.prepare("UPDATE runs SET total = ?, passed = ?, failed = ?, skipped = ?, flaky = ? WHERE id = ?").run(
      results.length,
      count("passed"),
      count("failed"),
      count("skipped"),
      results.filter((item) => item.flaky).length,
      id,
    );
  });
}

/**
 * Merges a later CI shard upload into a keyed run in place (TB-083, ADR 0067); the caller holds the transaction. A result
 * is the same case when case id, title and file match, without the positional CTRF fallback id (it moves with the shard's
 * order). The k-th incoming result of a case replaces the k-th stored one at its `seq`; extra ones are appended; nothing is
 * deleted. The later result is flaky when it says so, or when it passed and the earlier one failed or was flaky; such a row
 * keeps the earlier failure's error code and message unless the later result brings its own, so triage still sees why it
 * failed. A replaced row keeps its stored case id. Run counts move by the change of each written row.
 *
 * Cost follows the upload, not the run: only stored rows with an incoming title are read (index results_run_title).
 */
export function mergeResults(db: Db, runId: string, results: NewResult[]) {
  const positional = /^CASE-\d{12}$/;
  const identity = (caseId: string, title: string, file: string | null) => JSON.stringify([positional.test(caseId) ? "" : caseId, title, file ?? ""]);
  type Stored = { seq: number; case_id: string; title: string; file: string | null; status: string; flaky: number; error_code: string | null; message: string | null };
  const candidates = (
    db
      .prepare("SELECT seq, case_id, title, file, status, flaky, error_code, message FROM results WHERE run_id = ? AND title IN (SELECT value FROM json_each(?))")
      .all(runId, JSON.stringify([...new Set(results.map((item) => item.title))])) as Stored[]
  ).sort((a, b) => a.seq - b.seq);
  const stored = new Map<string, Stored[]>();
  for (const row of candidates) {
    const key = identity(row.case_id, row.title, row.file);
    const list = stored.get(key);
    if (list) list.push(row);
    else stored.set(key, [row]);
  }
  let next = ((db.prepare("SELECT MAX(seq) AS m FROM results WHERE run_id = ?").get(runId) as { m: number | null }).m ?? -1) + 1;
  const update = db.prepare(
    "UPDATE results SET case_id = ?, title = ?, file = ?, status = ?, duration_ms = ?, retries = ?, flaky = ?, error_code = ?, message = ?, case_key = ?, case_version = ?, steps = ? WHERE run_id = ? AND seq = ?",
  );
  const insert = db.prepare(
    "INSERT INTO results (case_id, title, file, status, duration_ms, retries, flaky, error_code, message, case_key, case_version, steps, run_id, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const delta = { total: 0, passed: 0, failed: 0, skipped: 0, flaky: 0 };
  const count = (status: string, flaky: number, sign: 1 | -1) => {
    delta[status as "passed" | "failed" | "skipped"] += sign;
    delta.flaky += flaky * sign;
  };
  for (const item of results) {
    const old = stored.get(identity(item.caseId, item.title, item.file))?.shift();
    const turned = item.status === "passed" && (old?.status === "failed" || old?.flaky === 1);
    const flaky = item.flaky || turned ? 1 : 0;
    const seq = old ? old.seq : next++;
    // A positional CTRF id is the shard's index, so an appended one would repeat an id of the run: it takes its own seq
    // instead (free: positional ids of the run are at most their seq). A real id, or a JUnit hash above every seq, stays.
    const caseId = old ? old.case_id : positional.test(item.caseId) && Number(item.caseId.slice(5)) < seq ? "CASE-" + String(seq).padStart(12, "0") : item.caseId;
    (old ? update : insert).run(
      caseId, item.title, item.file, item.status, item.durationMs, item.retries, flaky,
      turned ? (item.errorCode ?? old!.error_code) : item.errorCode, turned ? (item.message ?? old!.message) : item.message,
      item.caseKey ?? null, item.caseVersion ?? null, item.steps ? JSON.stringify(item.steps) : null, runId, seq,
    );
    if (old) count(old.status, old.flaky, -1);
    else delta.total++;
    count(item.status, flaky, 1);
  }
  db.prepare("UPDATE runs SET total = total + ?, passed = passed + ?, failed = failed + ?, skipped = skipped + ?, flaky = flaky + ? WHERE id = ?").run(
    delta.total, delta.passed, delta.failed, delta.skipped, delta.flaky, runId,
  );
}

/** The number of uploads merged into a keyed run (ADR 0067); null for a run uploaded without a run key, or not uploaded. */
export function runUploads(db: Db, runId: string): number | null {
  return (db.prepare("SELECT uploads FROM run_keys WHERE run_id = ?").get(runId) as { uploads: number } | undefined)?.uploads ?? null;
}

export function listResults(
  db: Db,
  id: string,
  filters: { status?: string; search?: string; limit?: number; offset?: number } = {},
): { total: number; items: Result[] } {
  getRun(db, id);
  const where = ["run_id = ?"];
  const values: Array<string | number> = [id];
  // "passed" and "flaky" split the passed cases, so the run page's counts add up to the total.
  if (filters.status === "flaky") where.push("status = 'passed' AND flaky = 1");
  else if (filters.status === "passed") where.push("status = 'passed' AND flaky = 0");
  else if (filters.status) (where.push("status = ?"), values.push(filters.status));
  if (filters.search) {
    where.push("(case_id LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\')");
    const like = "%" + filters.search.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
    values.push(like, like);
  }
  const clause = " WHERE " + where.join(" AND ");
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM results" + clause).get(...values) as { n: number };
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 500);
  const rows = db
    .prepare("SELECT * FROM results" + clause + " ORDER BY CASE status WHEN 'failed' THEN 0 ELSE 1 END, seq LIMIT ? OFFSET ?")
    .all(...values, limit, Math.max(filters.offset ?? 0, 0)) as Row[];
  return {
    total: n,
    items: rows.map((row) => ({
      seq: row.seq as number,
      caseId: row.case_id as string,
      title: row.title as string,
      file: row.file as string | null,
      status: row.status as Result["status"],
      durationMs: row.duration_ms as number,
      retries: row.retries as number,
      flaky: row.flaky === 1,
      errorCode: row.error_code as string | null,
      message: row.message as string | null,
      caseKey: (row.case_key as string | null) ?? null,
      caseVersion: (row.case_version as number | null) ?? null,
      steps: row.steps ? (JSON.parse(row.steps as string) as ResultStep[]) : null,
    })),
  };
}

/** Every result of a run, for gates, comparisons and exports (listResults pages at 500). */
export function allResults(db: Db, runId: string, status?: string) {
  const items: Result[] = [];
  for (let offset = 0; ; offset += 500) {
    const page = listResults(db, runId, { status, limit: 500, offset });
    items.push(...page.items);
    if (items.length >= page.total || !page.items.length) return items;
  }
}

/**
 * The case page's automated result (TB-052): of the case's project, the newest finished run's result whose case key is
 * the case's and that has at least one step; the environment is the record's name.
 */
export function latestAutomatedResult(db: Db, caseId: string) {
  const item = db.prepare("SELECT project_id, key FROM cases WHERE id = ?").get(caseId) as { project_id: string; key: string } | undefined;
  if (!item) throw new NotFoundError("case");
  const row = db
    .prepare(
      `SELECT r.run_id, r.status, r.case_version, r.steps, runs.label, runs.finished_at, json_extract(runs.record, '$.environment.name') AS environment
         FROM results r JOIN runs ON runs.id = r.run_id
        WHERE r.case_key = ? AND runs.project_id = ? AND runs.finished_at IS NOT NULL AND r.steps IS NOT NULL AND r.steps <> '[]'
        ORDER BY runs.created_at DESC, runs.rowid DESC, r.seq LIMIT 1`,
    )
    .get(item.key, item.project_id) as Row | undefined;
  if (!row) return null;
  return {
    runId: row.run_id as string,
    runLabel: row.label as string,
    finishedAt: row.finished_at as string | null,
    environment: (row.environment as string | null) ?? null,
    status: row.status as Result["status"],
    caseVersion: (row.case_version as number | null) ?? null,
    steps: JSON.parse(row.steps as string) as ResultStep[],
  };
}

/** Keeps the newest MAX_RUN_EVENTS events of a run. */
export function appendEvent(db: Db, id: string, seq: number, data: object) {
  db.prepare("INSERT INTO run_events (run_id, seq, at, data) VALUES (?, ?, ?, ?)").run(id, seq, new Date().toISOString(), JSON.stringify(data));
  if (seq >= MAX_RUN_EVENTS) db.prepare("DELETE FROM run_events WHERE run_id = ? AND seq <= ?").run(id, seq - MAX_RUN_EVENTS);
}

export function listEvents(db: Db, id: string, since = -1, limit = 200) {
  return (
    db
      .prepare("SELECT seq, at, data FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq LIMIT ?")
      .all(id, since, Math.min(limit, 1000)) as Array<{ seq: number; at: string; data: string }>
  ).map((row) => ({ seq: row.seq, at: row.at, ...JSON.parse(row.data) }));
}

/**
 * Cases whose outcome changed between passed and failed within the suite's last `window` finished
 * runs, or that passed only after a retry.
 */
export function flakyCases(db: Db, suiteId: string, window = 20) {
  const rows = db
    .prepare(
      `SELECT r.case_id AS caseId, MAX(r.title) AS title,
              SUM(r.status = 'passed') AS passed, SUM(r.status = 'failed') AS failed, SUM(r.flaky) AS retried
         FROM results r
         JOIN (SELECT id FROM runs WHERE suite_id = ? AND status IN ('passed', 'failed') ORDER BY created_at DESC, rowid DESC LIMIT ?) recent
           ON recent.id = r.run_id
        GROUP BY r.case_id
       HAVING (SUM(r.status = 'passed') > 0 AND SUM(r.status = 'failed') > 0) OR SUM(r.flaky) > 0
        ORDER BY failed DESC, caseId`,
    )
    .all(suiteId, window) as Array<{ caseId: string; title: string; passed: number; failed: number; retried: number }>;
  return rows;
}
