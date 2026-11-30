import { createHash, randomBytes, randomUUID } from "node:crypto";
import { audit } from "./audit.ts";
import { type Db, transaction } from "./db.ts";
import { evaluateGate } from "./gate.ts";
import { getProject, listEnvironments, NotFoundError } from "./projects.ts";
import { notifyRun } from "./notifications.ts";
import { allResults, createRun, environmentKey, environmentKeySql, getRun, mergeResults, type NewResult, type Result, type Run, type RunRecord, saveResults, updateRunStatus } from "./runs.ts";
import { ConflictError, httpUrl, InputError, multilineText, secretName, text } from "./validate.ts";

type Row = Record<string, string | number | null>;

// ---------------------------------------------------------------- quarantine

export interface Quarantine {
  caseKey: string;
  reason: string;
  owner: string;
  expiresAt: string;
  /** When the entry was last set (a renewal sets it again), so `expiresAt - createdAt` is the length it was set for. */
  createdAt: string;
}

/** Quarantined cases still run; their failures do not fail the gate until the entry expires. */
export function setQuarantine(db: Db, projectId: string, input: Record<string, unknown>): Quarantine {
  getProject(db, projectId);
  const caseKey = text(input.caseKey, "caseKey", 60);
  const days = Number(input.days ?? 14);
  if (!Number.isInteger(days) || days < 1 || days > 90) throw new InputError("days", "invalid");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + days * 86_400_000).toISOString();
  db.prepare(
    "INSERT INTO quarantine (project_id, case_key, reason, owner, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (project_id, case_key) DO UPDATE SET reason = excluded.reason, owner = excluded.owner, expires_at = excluded.expires_at, created_at = excluded.created_at",
  ).run(projectId, caseKey, multilineText(input.reason, "reason", 500), text(input.owner, "owner", 80), expiresAt, now.toISOString());
  audit(db, "quarantine.set", projectId, { caseKey, days });
  return listQuarantine(db, projectId).find((item) => item.caseKey === caseKey)!;
}

export function listQuarantine(db: Db, projectId: string, activeOnly = false): Quarantine[] {
  const rows = db
    .prepare("SELECT * FROM quarantine WHERE project_id = ?" + (activeOnly ? " AND expires_at > ?" : "") + " ORDER BY case_key")
    .all(...(activeOnly ? [projectId, new Date().toISOString()] : [projectId])) as Row[];
  return rows.map((row) => ({
    caseKey: row.case_key as string,
    reason: row.reason as string,
    owner: row.owner as string,
    expiresAt: row.expires_at as string,
    createdAt: row.created_at as string,
  }));
}

export function removeQuarantine(db: Db, projectId: string, caseKey: string) {
  db.prepare("DELETE FROM quarantine WHERE project_id = ? AND case_key = ?").run(projectId, caseKey);
  audit(db, "quarantine.remove", projectId, { caseKey });
}

/** Gate result: failures of cases under active quarantine are reported but do not fail it; the project's rules decide the rest (gate.ts). */
export function runGate(db: Db, runId: string) {
  return evaluateGate(db, runId);
}

// ---------------------------------------------------------------- run comparison

/** The previous finished run of the same suite, target and environment key (ADR 0055; none matches none), if any. */
export function previousRun(db: Db, run: Run): Run | null {
  if (!run.suiteId) return null;
  const row = db
    .prepare(
      `SELECT id FROM runs WHERE suite_id = ? AND target = ? AND ${environmentKeySql()} IS ? AND (created_at, rowid) < (?, (SELECT rowid FROM runs WHERE id = ?)) AND status IN ('passed', 'failed') AND case_filter IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(run.suiteId, run.target, environmentKey(run), run.createdAt, run.id) as { id: string } | undefined;
  return row ? getRun(db, row.id) : null;
}

/** Normalised failure text: numbers, IDs and quoted values replaced, so one cause groups together. */
export function failureSignature(result: Pick<Result, "errorCode" | "message">): string {
  const message = (result.message ?? "")
    .replace(/\b[0-9a-f]{8,}\b/gi, "#")
    .replace(/\d+(\.\d+)?/g, "#")
    .replace(/(["'`]).*?\1/g, "…")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
  return (result.errorCode ?? "failed") + (message ? ": " + message : "");
}

export function compareRun(db: Db, runId: string) {
  const run = getRun(db, runId);
  const previous = previousRun(db, run);
  const current = allResults(db, runId);
  const before = new Map(previous ? allResults(db, previous.id).map((item) => [item.caseId, item.status]) : []);
  const everFailed = new Set(
    run.suiteId
      ? (
          db
            .prepare(
              `SELECT DISTINCT r.case_id AS caseId FROM results r JOIN runs u ON u.id = r.run_id WHERE u.suite_id = ? AND ${environmentKeySql("u.")} IS ? AND (u.created_at, u.rowid) < (?, (SELECT rowid FROM runs WHERE id = ?)) AND r.status = 'failed'`,
            )
            .all(run.suiteId, environmentKey(run), run.createdAt, run.id) as Array<{ caseId: string }>
        ).map((row) => row.caseId)
      : [],
  );
  const pick = (item: Result) => ({ caseId: item.caseId, title: item.title });
  const failed = current.filter((item) => item.status === "failed");
  const groups = new Map<string, Array<{ caseId: string; title: string }>>();
  for (const item of failed) groups.set(failureSignature(item), [...(groups.get(failureSignature(item)) ?? []), pick(item)]);
  return {
    previousRunId: previous?.id ?? null,
    newFailures: failed.filter((item) => before.get(item.caseId) !== "failed").map(pick),
    stillFailing: failed.filter((item) => before.get(item.caseId) === "failed").map(pick),
    recovered: current.filter((item) => item.status === "passed" && before.get(item.caseId) === "failed").map(pick),
    firstTimeFailures: failed.filter((item) => !everFailed.has(item.caseId)).map(pick),
    groups: [...groups].map(([signature, cases]) => ({ signature, cases })).sort((a, b) => b.cases.length - a.cases.length),
  };
}

// ---------------------------------------------------------------- defects and trackers

export interface Defect {
  id: string;
  projectId: string;
  key: string;
  url: string | null;
  title: string;
  caseKey: string | null;
  runId: string | null;
  createdAt: string;
}

const toDefect = (row: Row): Defect => ({
  id: row.id as string,
  projectId: row.project_id as string,
  key: row.key as string,
  url: row.url as string | null,
  title: row.title as string,
  caseKey: row.case_key as string | null,
  runId: row.run_id as string | null,
  createdAt: row.created_at as string,
});

export function linkDefect(db: Db, projectId: string, input: Record<string, unknown>): Defect {
  getProject(db, projectId);
  const id = randomUUID();
  const key = text(input.key, "key", 60);
  const runId = typeof input.runId === "string" && input.runId ? input.runId : null;
  if (runId && getRun(db, runId).projectId !== projectId) throw new InputError("runId", "invalid");
  db.prepare("INSERT INTO defects (id, project_id, key, url, title, case_key, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    id,
    projectId,
    key,
    input.url ? httpUrl(input.url, "url") : null,
    text(input.title ?? key, "title", 300),
    input.caseKey ? text(input.caseKey, "caseKey", 60) : null,
    runId,
    new Date().toISOString(),
  );
  audit(db, "defect.link", id, { projectId, key });
  return toDefect(db.prepare("SELECT * FROM defects WHERE id = ?").get(id) as Row);
}

export function listDefects(db: Db, projectId: string, filters: { caseKey?: string; runId?: string } = {}): Defect[] {
  getProject(db, projectId);
  const where = ["project_id = ?"];
  const values = [projectId];
  if (filters.caseKey) (where.push("case_key = ?"), values.push(filters.caseKey));
  if (filters.runId) (where.push("run_id = ?"), values.push(filters.runId));
  return (db.prepare("SELECT * FROM defects WHERE " + where.join(" AND ") + " ORDER BY created_at DESC").all(...values) as Row[]).map(toDefect);
}

export function deleteDefect(db: Db, id: string) {
  const row = db.prepare("SELECT project_id, key FROM defects WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new NotFoundError("defect");
  db.prepare("DELETE FROM defects WHERE id = ?").run(id);
  audit(db, "defect.unlink", id, { projectId: row.project_id as string, key: row.key as string });
}

export interface Tracker {
  kind: "gitlab" | "jira";
  baseUrl: string;
  projectKey: string;
  /** Vault secret holding the API token; `userSecret` holds the Jira account e-mail. */
  tokenSecret: string;
  userSecret: string | null;
}

export function getTracker(db: Db, projectId: string): Tracker | null {
  const row = db.prepare("SELECT * FROM trackers WHERE project_id = ?").get(projectId) as Row | undefined;
  return row
    ? {
        kind: row.kind as Tracker["kind"],
        baseUrl: row.base_url as string,
        projectKey: row.project_key as string,
        tokenSecret: row.token_secret as string,
        userSecret: row.user_secret as string | null,
      }
    : null;
}

export function setTracker(db: Db, projectId: string, input: Record<string, unknown> | null): Tracker | null {
  getProject(db, projectId);
  if (!input) {
    db.prepare("DELETE FROM trackers WHERE project_id = ?").run(projectId);
    audit(db, "tracker.remove", projectId);
    return null;
  }
  if (input.kind !== "gitlab" && input.kind !== "jira") throw new InputError("kind", "invalid");
  const baseUrl = new URL(httpUrl(input.baseUrl, "baseUrl")).origin;
  if (!baseUrl.startsWith("https://")) throw new InputError("baseUrl", "https-required");
  const userSecret = input.userSecret ? secretName(input.userSecret, "userSecret") : null;
  if (input.kind === "jira" && !userSecret) throw new InputError("userSecret", "required");
  db.prepare(
    "INSERT INTO trackers (project_id, kind, base_url, project_key, token_secret, user_secret) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (project_id) DO UPDATE SET kind = excluded.kind, base_url = excluded.base_url, project_key = excluded.project_key, token_secret = excluded.token_secret, user_secret = excluded.user_secret",
  ).run(projectId, input.kind, baseUrl, text(input.projectKey, "projectKey", 200), secretName(input.tokenSecret, "tokenSecret"), userSecret);
  audit(db, "tracker.set", projectId, { kind: input.kind, baseUrl });
  return getTracker(db, projectId);
}

// ---------------------------------------------------------------- traceability

/**
 * Requirement → cases → latest automated result → latest manual result → linked defects. Requirements a document version
 * removed (TB-058d) are left out unless `removed` asks for them (the document coverage matrix lists them apart).
 */
export function traceability(db: Db, projectId: string, options: { removed?: boolean } = {}) {
  getProject(db, projectId);
  // The MCP server's read-only handle skips migrations: before migration 22 there is no removed_at to filter on.
  const live =
    !options.removed && db.prepare("SELECT 1 FROM pragma_table_info('requirements') WHERE name = 'removed_at'").get() ? " AND removed_at IS NULL" : "";
  const automated = new Map(
    (
      db
        .prepare(
          `SELECT caseKey, status, runId, at FROM (
             SELECT r.case_id AS caseKey, r.status, u.id AS runId, u.created_at AS at,
                    ROW_NUMBER() OVER (PARTITION BY r.case_id ORDER BY u.created_at DESC, u.rowid DESC, r.seq DESC) AS rn
               FROM results r JOIN runs u ON u.id = r.run_id
              WHERE u.project_id = ?)
            WHERE rn = 1`,
        )
        .all(projectId) as Array<{ caseKey: string; status: string; runId: string; at: string }>
    ).map((row) => [row.caseKey, row]),
  );
  const manual = new Map(
    (
      db
        .prepare(
          `SELECT c.key AS caseKey, i.status, i.executed_at AS at, i.cycle_id AS cycleId FROM cycle_items i JOIN cases c ON c.id = i.case_id
            WHERE c.project_id = ? AND i.executed_at IS NOT NULL AND i.executed_at = (SELECT MAX(i2.executed_at) FROM cycle_items i2 WHERE i2.case_id = i.case_id)`,
        )
        .all(projectId) as Array<{ caseKey: string; status: string; at: string; cycleId: string }>
    ).map((row) => [row.caseKey, row]),
  );
  const defects = listDefects(db, projectId);
  const cases = db.prepare("SELECT id, key, title, status FROM cases WHERE project_id = ? ORDER BY key").all(projectId) as Array<{
    id: string;
    key: string;
    title: string;
    status: string;
  }>;
  const links = db
    .prepare("SELECT cr.case_id AS caseId, r.key FROM case_requirements cr JOIN requirements r ON r.id = cr.requirement_id WHERE r.project_id = ?")
    .all(projectId) as Array<{ caseId: string; key: string }>;
  const requirements = db.prepare(`SELECT id, key, title, url FROM requirements WHERE project_id = ?${live} ORDER BY key`).all(projectId) as Array<{
    id: string;
    key: string;
    title: string;
    url: string | null;
  }>;
  const caseRow = (item: (typeof cases)[number]) => ({
    key: item.key,
    title: item.title,
    status: item.status,
    automated: automated.get(item.key) ?? null,
    manual: manual.get(item.key) ?? null,
    defects: defects.filter((defect) => defect.caseKey === item.key).map((defect) => ({ key: defect.key, url: defect.url })),
  });
  const linked = new Set(links.map((link) => link.caseId));
  const savedKeys = new Set(cases.map((item) => item.key));
  return {
    /** Cases that exist only as automatic results: they are not part of this matrix. */
    resultOnlyCases: [...automated.keys()].filter((key) => !savedKeys.has(key)).length,
    requirements: requirements.map((requirement) => {
      const ids = new Set(links.filter((link) => link.key === requirement.key).map((link) => link.caseId));
      const rows = cases.filter((item) => ids.has(item.id)).map(caseRow);
      return { ...requirement, covered: rows.length > 0, cases: rows };
    }),
    unlinkedCases: cases.filter((item) => !linked.has(item.id)).map(caseRow),
  };
}

// ---------------------------------------------------------------- ingest

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

/** Creates a project-scoped token for CI uploads. The token is shown once; only its hash is kept. */
export function createIngestToken(db: Db, projectId: string, name: unknown) {
  getProject(db, projectId);
  const token = "tbi_" + randomBytes(24).toString("base64url");
  const id = randomUUID();
  db.prepare("INSERT INTO ingest_tokens (id, project_id, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)").run(
    id,
    projectId,
    text(name, "name", 60),
    hash(token),
    new Date().toISOString(),
  );
  audit(db, "ingest-token.create", id, { projectId });
  return { id, token };
}

export function listIngestTokens(db: Db, projectId: string) {
  getProject(db, projectId);
  return db
    .prepare("SELECT id, name, created_at AS createdAt, last_used_at AS lastUsedAt FROM ingest_tokens WHERE project_id = ? ORDER BY created_at")
    .all(projectId) as Array<{ id: string; name: string; createdAt: string; lastUsedAt: string | null }>;
}

export function deleteIngestToken(db: Db, id: string) {
  const row = db.prepare("SELECT project_id FROM ingest_tokens WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new NotFoundError("token");
  db.prepare("DELETE FROM ingest_tokens WHERE id = ?").run(id);
  audit(db, "ingest-token.delete", id, { projectId: row.project_id as string });
}

/** The token's id, name and project, or null; marks it used. */
export function tokenFor(db: Db, token: string): { id: string; name: string; projectId: string } | null {
  if (!/^tbi_[A-Za-z0-9_-]{32}$/.test(token)) return null;
  const row = db.prepare("SELECT id, name, project_id FROM ingest_tokens WHERE token_hash = ?").get(hash(token)) as Row | undefined;
  if (!row) return null;
  db.prepare("UPDATE ingest_tokens SET last_used_at = ? WHERE id = ?").run(new Date().toISOString(), row.id as string);
  return { id: row.id as string, name: row.name as string, projectId: row.project_id as string };
}

/** The project a token belongs to, or null. */
export function projectForToken(db: Db, token: string): string | null {
  return tokenFor(db, token)?.projectId ?? null;
}

export interface IngestMeta {
  label: string;
  suiteId?: string | null;
  /** Exact name of an environment of the project (ADR 0055); a name that is not one of its own is refused. */
  environment?: string | null;
  appVersion?: string | null;
  /** The test code's commit: 40 or 64 hex characters. */
  commit?: string | null;
  /** CI shard merge (ADR 0067): uploads of the project with the same key within 24 hours write one run; 1-80 printable characters. */
  runKey?: string | null;
}

/** A keyed run takes uploads for 24 hours after its first, at most 100 of them and 100,000 results (ADR 0067). */
export const RUN_KEY_LIMITS = { hours: 24, uploads: 100, results: 100_000 } as const;

/**
 * Checks what an ingest names, before any body is read or anything stored: label, app version, commit, environment
 * (resolved inside `projectId` only, so another project's name answers `unknown` like a missing one), suite. The
 * record exists only when one of the three optional values is given. A run key that names a run of this project (and only
 * this project) gives `merge`, once the run passed the refusals of ADR 0067 (ConflictError run-key-judged, run-key-closed,
 * run-key-full, run-key-conflict with the field), in that order.
 */
export function ingestMeta(db: Db, projectId: string, input: IngestMeta) {
  const label = text(input.label, "label", 80);
  const given = (value: unknown) => value !== undefined && value !== null;
  const appVersion = given(input.appVersion) ? printable(input.appVersion, "appVersion", 80) : null;
  if (given(input.commit) && !(typeof input.commit === "string" && /^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(input.commit))) throw new InputError("commit", "invalid");
  const sha = given(input.commit) ? (input.commit as string).toLowerCase() : null;
  let environment: RunRecord["environment"] = null;
  if (given(input.environment)) {
    const found = typeof input.environment === "string" ? listEnvironments(db, projectId).find((item) => item.name === input.environment) : undefined;
    if (!found) throw new InputError("environment", "unknown");
    environment = { id: found.id, name: found.name, baseUrl: found.baseUrl, production: found.production };
  }
  if (input.suiteId) {
    const suite = db.prepare("SELECT project_id FROM suites WHERE id = ?").get(input.suiteId) as Row | undefined;
    if (suite?.project_id !== projectId) throw new InputError("suiteId", "invalid");
  }
  const record: RunRecord | null =
    environment || appVersion || sha
      ? { environment, appVersion: appVersion ? { version: appVersion, commit: null } : null, testCommit: sha ? { sha, dirty: null } : null, notFound: [] }
      : null;
  const runKey = given(input.runKey) ? printable(input.runKey, "runKey", 80) : null;
  let merge: { runId: string; uploads: number; total: number } | null = null;
  const keyed =
    runKey === null
      ? undefined
      : (db
          .prepare("SELECT k.run_id, k.created_at, k.uploads, r.total, r.suite_id, r.environment_id, r.record FROM run_keys k JOIN runs r ON r.id = k.run_id WHERE k.project_id = ? AND k.run_key = ?")
          .get(projectId, runKey) as Row | undefined);
  if (keyed) {
    const runId = keyed.run_id as string;
    const judged =
      db.prepare("SELECT 1 FROM gate_overrides WHERE run_id = ?").get(runId) ||
      db
        .prepare("SELECT 1 FROM plan_decisions d JOIN plans p ON p.id = d.plan_id, json_each(d.evaluations) e WHERE p.project_id = ? AND json_extract(e.value, '$.runId') = ? LIMIT 1")
        .get(projectId, runId);
    if (judged) throw new ConflictError("run-key-judged");
    if (Date.now() > Date.parse(keyed.created_at as string) + RUN_KEY_LIMITS.hours * 3_600_000) throw new ConflictError("run-key-closed");
    if ((keyed.uploads as number) >= RUN_KEY_LIMITS.uploads) throw new ConflictError("run-key-full");
    // A value the upload names must be the run's; one the run lacks counts as different, so every shard sends the same.
    const old = keyed.record ? (JSON.parse(keyed.record as string) as RunRecord) : null;
    const oldVersion = typeof old?.appVersion === "object" && old.appVersion ? old.appVersion.version : null;
    const oldCommit = typeof old?.testCommit === "object" && old.testCommit ? old.testCommit.sha : null;
    if (input.suiteId && input.suiteId !== keyed.suite_id) throw new ConflictError("run-key-conflict", "suiteId");
    if (environment && environment.id !== environmentKey({ environmentId: keyed.environment_id as string | null, record: old })) throw new ConflictError("run-key-conflict", "environment");
    if (appVersion && appVersion !== oldVersion) throw new ConflictError("run-key-conflict", "appVersion");
    if (sha && sha !== oldCommit) throw new ConflictError("run-key-conflict", "commit");
    merge = { runId, uploads: keyed.uploads as number, total: keyed.total as number };
  }
  return { label, suiteId: input.suiteId || null, environmentId: environment?.id ?? null, record, runKey, merge };
}

/** 1 to `max` printable characters, trimmed; control and Unicode format characters (bidi overrides, zero-width) and any other refusal answer `invalid`. */
function printable(value: unknown, field: string, max: number): string {
  let clean: string;
  try {
    clean = text(value, field, max);
  } catch {
    throw new InputError(field, "invalid");
  }
  if (/\p{Cf}/u.test(clean)) throw new InputError(field, "invalid");
  return clean;
}

/**
 * Stores results produced elsewhere (CI, another tool) as a finished run; all or nothing. With a run key (ADR 0067) the
 * first upload of the key in the project opens the run and later ones merge into it; the write lock is taken before the
 * key is read (BEGIN IMMEDIATE), so concurrent uploads of a new key, from this process or the CLI, make one run.
 */
export function ingestResults(db: Db, projectId: string, input: IngestMeta & { results: NewResult[]; durationMs?: number }): Run & { runKey: string | null; uploads: number | null } {
  getProject(db, projectId);
  return transaction(
    db,
    () => {
      const { label, suiteId, environmentId, record, runKey, merge } = ingestMeta(db, projectId, input);
      if (merge) {
        // Counted before replacements, so a run near the limit refuses even a re-sent shard.
        if (merge.total + input.results.length > RUN_KEY_LIMITS.results) throw new ConflictError("run-key-full");
        mergeResults(db, merge.runId, input.results);
        db.prepare("UPDATE run_keys SET uploads = uploads + 1 WHERE project_id = ? AND run_key = ?").run(projectId, runKey);
        // Not updateRunStatus: the first upload's start and duration stay; only the end time moves.
        const { failed, status: before } = db.prepare("SELECT failed, status FROM runs WHERE id = ?").get(merge.runId) as { failed: number; status: string };
        const status = failed ? "failed" : "passed";
        db.prepare("UPDATE runs SET status = ?, finished_at = ? WHERE id = ?").run(status, new Date().toISOString(), merge.runId);
        audit(db, "run.merge", merge.runId, { projectId, results: input.results.length, uploads: merge.uploads + 1 });
        // One notice per change of status (key run:<id>:<uploads>), so failed, passed, failed tells all three.
        if (status !== before) notifyRun(db, merge.runId);
        return { ...getRun(db, merge.runId), runKey, uploads: merge.uploads + 1 };
      }
      const run = createRun(db, { projectId, suiteId, label, environmentId, record, status: "running", source: "ingest" });
      // Before the status write, so the run's notice already uses the keyed event key.
      if (runKey !== null)
        db.prepare("INSERT INTO run_keys (project_id, run_key, run_id, created_at, uploads) VALUES (?, ?, ?, ?, 1)").run(projectId, runKey, run.id, new Date().toISOString());
      saveResults(db, run.id, input.results);
      updateRunStatus(db, run.id, input.results.some((item) => item.status === "failed") ? "failed" : "passed");
      db.prepare("UPDATE runs SET started_at = created_at, duration_ms = ? WHERE id = ?").run(Math.max(0, Math.round(input.durationMs ?? 0)), run.id);
      audit(db, "run.ingest", run.id, runKey === null ? { projectId, results: input.results.length } : { projectId, results: input.results.length, uploads: 1 });
      return { ...getRun(db, run.id), runKey, uploads: runKey === null ? null : 1 };
    },
    true,
  );
}
