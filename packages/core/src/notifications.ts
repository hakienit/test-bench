import { randomUUID } from "node:crypto";
import type { Db } from "./db.ts";
import { getMeta, setMeta, transaction } from "./db.ts";
import { NotFoundError } from "./projects.ts";
import { localDate } from "./schedules.ts";
import { InputError } from "./validate.ts";

// Notifications (TB-046, ADR 0023): one row per end of a run, clone or update, AI job or shared-folder sync, written by core
// in local mode only. Text is built from names and validated codes, never from addresses, paths or output. Nothing here
// may break the end write it follows: every notify function swallows its own failure.

export const NOTIFICATION_KINDS = ["run.passed", "run.failed", "run.error", "repository.cloned", "repository.failed", "ai.review", "ai.failed", "share.conflict", "schedule.missed", "quarantine.expiring"] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

// Named NotificationItem, not Notification: the DOM and Electron globals carry that name.
export interface NotificationItem {
  id: number;
  kind: NotificationKind;
  projectId: string;
  projectName: string;
  text: string;
  createdAt: string;
  read: boolean;
  link: string | null;
}

export interface NotificationSettings {
  kinds: Record<NotificationKind, boolean>;
  /** TB-047: OS notifications and the icon badge of the desktop shell; on unless stored as "false". */
  desktop: boolean;
}

type Created = { id: number; kind: NotificationKind; link: string | null } | null;
interface Options {
  changed?: (created: Created) => void;
}

const MUTED = "notifications.muted";
const DESKTOP = "notifications.desktop";
const KEEP = 200;
const DAYS = 30;
const PAGE = 50;
const TEXT_MAX = 300;
const CODE = /^[a-z0-9-]{1,40}$/;

/** Only handles the server enabled write or call anything: tests, the CLI, the MCP server and hosted instances stay silent. */
const enabled = new WeakMap<Db, Options>();

export function enableNotifications(db: Db, options: Options = {}): void {
  enabled.set(db, options);
}

/** Runs `work` on an enabled handle and swallows any failure (a throw would turn a finished run into `error`). */
function attempt(db: Db, work: (options: Options) => void) {
  const options = enabled.get(db);
  if (!options) return;
  try {
    work(options);
  } catch {
    // Code only, never a value: the failure itself is not shown to anyone (a throw would break the end write).
    process.stderr.write("notifications: write-failed\n");
  }
}

const kinds = new Set<string>(NOTIFICATION_KINDS);

function mutedKinds(db: Db): Set<string> {
  try {
    const list: unknown = JSON.parse(getMeta(db, MUTED) ?? "[]");
    return new Set(Array.isArray(list) ? list.filter((item) => typeof item === "string" && kinds.has(item)) : []);
  } catch {
    return new Set();
  }
}

/** A code or reason goes into the text only when it looks like one. */
const codeText = (value: unknown): string | null => (typeof value === "string" && CODE.test(value) ? value : null);

const linkFor = (kind: NotificationKind, projectId: string, objectId: string): string => {
  if (kind.startsWith("run.")) return "runs/" + objectId;
  if (kind.startsWith("ai.")) return "ai/jobs/" + objectId;
  // TB-078b: the project Overview; the object is a suite, which may be gone while the project is not.
  if (kind === "schedule.missed") return "overview?project=" + projectId;
  // TB-083b: the quarantine table lives on the Integrations tab.
  if (kind === "quarantine.expiring") return "projects/" + projectId + "?tab=integrations";
  return "projects/" + projectId + (kind === "share.conflict" ? "?tab=share" : "?tab=repositories");
};

function store(db: Db, options: Options, kind: NotificationKind, projectId: string, objectType: string, objectId: string, eventKey: string, body: string) {
  if (mutedKinds(db).has(kind)) return;
  const row = db
    .prepare("INSERT OR IGNORE INTO notifications (kind, project_id, object_type, object_id, event_key, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id")
    .get(kind, projectId, objectType, objectId, eventKey, body.slice(0, TEXT_MAX), new Date().toISOString()) as { id: number } | undefined;
  if (!row) return;
  db.prepare("DELETE FROM notifications WHERE created_at < ?").run(new Date(Date.now() - DAYS * 86_400_000).toISOString());
  db.prepare("DELETE FROM notifications WHERE id NOT IN (SELECT id FROM notifications ORDER BY id DESC LIMIT ?)").run(KEEP);
  options.changed?.({ id: row.id, kind, link: linkFor(kind, projectId, objectId) });
}

/** A run that ended passed, failed or error; reads the run, so call it after its results and status are written. */
export function notifyRun(db: Db, runId: string): void {
  attempt(db, (options) => {
    const run = db
      .prepare("SELECT project_id, label, status, failed, error_code, (SELECT uploads FROM run_keys WHERE run_id = runs.id) AS uploads FROM runs WHERE id = ?")
      .get(runId) as { project_id: string; label: string; status: string; failed: number; error_code: string | null; uploads: number | null } | undefined;
    if (!run) return;
    const code = codeText(run.error_code);
    const [kind, body] =
      run.status === "passed" ? (["run.passed", run.label + " passed"] as const)
      : run.status === "failed" ? (["run.failed", run.label + ": " + run.failed + " failed"] as const)
      : run.status === "error" ? (["run.error", code ? run.label + " stopped: " + code : run.label + " stopped with an error"] as const)
      : [null, ""];
    // A run merged from CI shards (ADR 0067) ends once per upload; the merge calls this only when the status changed.
    if (kind) store(db, options, kind, run.project_id, "run", runId, "run:" + runId + (run.uploads === null ? "" : ":" + run.uploads), body);
  });
}

/** An AI job that reached `review` (unless it was a cancelled rework) or `failed`. */
export function notifyJob(db: Db, jobId: string): void {
  attempt(db, (options) => {
    const job = db.prepare("SELECT project_id, title, status, error_code, updated_at FROM agent_jobs WHERE id = ?").get(jobId) as
      | { project_id: string; title: string; status: string; error_code: string | null; updated_at: string }
      | undefined;
    if (!job) return;
    const key = "job:" + jobId + ":" + job.status + ":" + job.updated_at;
    if (job.status === "review" && job.error_code !== "cancelled") store(db, options, "ai.review", job.project_id, "job", jobId, key, job.title + " finished");
    else if (job.status === "failed") {
      const code = codeText(job.error_code);
      store(db, options, "ai.failed", job.project_id, "job", jobId, key, job.title + " failed" + (code ? " (" + code + ")" : ""));
    }
  });
}

/**
 * A clone or update that ended `cloned`, `failed` or `update-failed` (the caller filters the state); a cut-off by a restart
 * (`interrupted`) is not one. The same end again as this repository's newest notice (an offline laptop failing at every
 * run and start) adds nothing, so it cannot push other notices out of the window.
 */
export function notifyClone(db: Db, repositoryId: string, state: string, reason: string | null): void {
  if (reason === "interrupted") return;
  attempt(db, (options) => {
    const repository = db.prepare("SELECT project_id, name FROM repositories WHERE id = ?").get(repositoryId) as { project_id: string; name: string } | undefined;
    if (!repository) return;
    const code = codeText(reason);
    const why = code ? " (" + code + ")" : "";
    // Random, not the clock: two ends in one millisecond (a frozen clock, a fast retry) are two notices. The repeat check below, not this key, is what drops a repeat.
    const key = "repository:" + repositoryId + ":" + state + ":" + randomUUID();
    const [kind, body] =
      state === "cloned" ? (["repository.cloned", repository.name + " cloned"] as const)
      : state === "failed" ? (["repository.failed", repository.name + ": clone failed" + why] as const)
      : (["repository.failed", repository.name + ": update failed" + why] as const);
    const last = db.prepare("SELECT text FROM notifications WHERE object_type = 'repository' AND object_id = ? ORDER BY id DESC LIMIT 1").get(repositoryId) as { text: string } | undefined;
    if (last?.text === body.slice(0, TEXT_MAX)) return;
    store(db, options, kind, repository.project_id, "repository", repositoryId, key, body);
  });
}

/** A shared-folder sync that ended with `conflicts` items in conflict; the caller decides that there are more than before. */
export function notifyShare(db: Db, projectId: string, conflicts: number, at: string): void {
  if (!(conflicts >= 1)) return;
  attempt(db, (options) =>
    store(db, options, "share.conflict", projectId, "project", projectId, "share:" + projectId + ":" + at,
      conflicts === 1 ? "1 conflict in the shared folder" : conflicts + " conflicts in the shared folder"),
  );
}

/** TB-078b: `count` (at least 1) dates of a suite that one scheduler check settled as missed; one notice per suite per check. */
export function notifyScheduleMissed(db: Db, suiteId: string, count: number, at: Date): void {
  if (!(count >= 1)) return;
  attempt(db, (options) => {
    const suite = db.prepare("SELECT project_id, name FROM suites WHERE id = ?").get(suiteId) as { project_id: string; name: string } | undefined;
    if (!suite) return;
    store(db, options, "schedule.missed", suite.project_id, "suite", suiteId, "schedule:" + suiteId + ":" + at.toISOString(),
      suite.name + (count === 1 ? ": 1 scheduled run missed" : ": " + count + " scheduled runs missed"));
  });
}

const QUARANTINE_WARN_MS = 3 * 86_400_000;

/**
 * TB-083b: one notice per quarantine entry and expiry inside 3 days: not expired yet, expiring within 3 days, set for more
 * than 3 days (a short entry is already known to be short), and no notice with its key yet. Stateless: read at each check;
 * the unique key makes a repeat a no-op. Local, enabled handle only; never throws.
 * shortcut: the dedupe is the notice row, which `store`'s 200-row cap can delete. With a full table, an entry whose window
 * opened before the oldest surviving row is taken as noticed and pruned, and skipped (else it would come back unread at every
 * check and push the next one out). Cost: when the table is full of newer notices as this version first starts, or the kind
 * is unmuted, that entry gets no notice. Upgrade to a nullable `quarantine.noticed_for` column (new migration) if that matters.
 */
export function notifyQuarantineExpiring(db: Db, now: Date, timeZone: string): void {
  attempt(db, (options) => {
    const rows = db
      .prepare(
        `SELECT project_id, case_key, expires_at, created_at FROM quarantine q WHERE expires_at > ? AND expires_at <= ?
         AND NOT EXISTS (SELECT 1 FROM notifications WHERE event_key = 'quarantine:' || q.project_id || ':' || q.case_key || ':' || q.expires_at)`,
      )
      .all(now.toISOString(), new Date(now.getTime() + QUARANTINE_WARN_MS).toISOString()) as Array<{ project_id: string; case_key: string; expires_at: string; created_at: string }>;
    if (!rows.length) return;
    const table = db.prepare("SELECT count(*) AS n, min(created_at) AS oldest FROM notifications").get() as { n: number; oldest: string | null };
    const full = table.n >= KEEP && table.oldest !== null ? Date.parse(table.oldest) : null;
    for (const row of rows) {
      if (Date.parse(row.expires_at) - Date.parse(row.created_at) <= QUARANTINE_WARN_MS) continue;
      if (full !== null && Math.max(Date.parse(row.created_at), Date.parse(row.expires_at) - QUARANTINE_WARN_MS) < full) continue;
      const day = localDate(new Date(row.expires_at), timeZone);
      store(db, options, "quarantine.expiring", row.project_id, "quarantine", row.case_key, "quarantine:" + row.project_id + ":" + row.case_key + ":" + row.expires_at, row.case_key + ": quarantine ends on " + day);
    }
  });
}

/** Tells the enabled handle that rows went away (a project delete); the server pushes the new count on it. */
export function notificationsChanged(db: Db): void {
  attempt(db, (options) => options.changed?.(null));
}

export function unreadCount(db: Db): number {
  return (db.prepare("SELECT count(*) AS n FROM notifications WHERE read_at IS NULL").get() as { n: number }).n;
}

/** Newest first (at most 50); with `after`, only newer ones, oldest first (at most 50). Links are null when the object is gone. */
export function listNotifications(db: Db, options: { after?: number } = {}): { items: NotificationItem[]; unread: number } {
  const after = options.after;
  const rows = db
    .prepare(
      `SELECT n.id, n.kind, n.project_id, p.name AS project_name, n.text, n.created_at, n.read_at, n.object_id,
        CASE n.object_type
          WHEN 'run' THEN EXISTS (SELECT 1 FROM runs WHERE id = n.object_id)
          WHEN 'job' THEN EXISTS (SELECT 1 FROM agent_jobs WHERE id = n.object_id)
          WHEN 'repository' THEN EXISTS (SELECT 1 FROM repositories WHERE id = n.object_id)
          ELSE 1 END AS alive
       FROM notifications n JOIN projects p ON p.id = n.project_id
       ${after === undefined ? "" : "WHERE n.id > ?"} ORDER BY n.id ${after === undefined ? "DESC" : "ASC"} LIMIT ${PAGE}`,
    )
    .all(...(after === undefined ? [] : [after])) as Array<{
    id: number; kind: NotificationKind; project_id: string; project_name: string; text: string; created_at: string; read_at: string | null; object_id: string; alive: number;
  }>;
  return {
    items: rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      projectId: row.project_id,
      projectName: row.project_name,
      text: row.text,
      createdAt: row.created_at,
      read: row.read_at !== null,
      link: row.alive ? linkFor(row.kind, row.project_id, row.object_id) : null,
    })),
    unread: unreadCount(db),
  };
}

/** Marks one notification read and returns the unread count; the same answer when it already was. */
export function markNotificationRead(db: Db, id: number): number {
  const result = db.prepare("UPDATE notifications SET read_at = ? WHERE id = ? AND read_at IS NULL").run(new Date().toISOString(), id);
  if (!result.changes && !db.prepare("SELECT 1 FROM notifications WHERE id = ?").get(id)) throw new NotFoundError("notification");
  notificationsChanged(db);
  return unreadCount(db);
}

export function markAllNotificationsRead(db: Db): number {
  db.prepare("UPDATE notifications SET read_at = ? WHERE read_at IS NULL").run(new Date().toISOString());
  notificationsChanged(db);
  return 0;
}

export function notificationSettings(db: Db): NotificationSettings {
  const muted = mutedKinds(db);
  return {
    kinds: Object.fromEntries(NOTIFICATION_KINDS.map((kind) => [kind, !muted.has(kind)])) as Record<NotificationKind, boolean>,
    desktop: getMeta(db, DESKTOP) !== "false",
  };
}

/**
 * `{ kinds?: { <kind>: boolean }, desktop?: boolean }`, partial: kinds left out keep their value, and at least one of the two
 * keys is needed. Everything is checked before anything is stored.
 */
export function setNotificationSettings(db: Db, input: unknown): NotificationSettings {
  const body = typeof input === "object" && input !== null ? (input as { kinds?: unknown; desktop?: unknown }) : {};
  if (body.kinds === undefined && body.desktop === undefined) throw new InputError("kinds", "invalid");
  const entries: Array<[string, unknown]> = [];
  if (body.kinds !== undefined) {
    if (typeof body.kinds !== "object" || body.kinds === null || Array.isArray(body.kinds)) throw new InputError("kinds", "invalid");
    entries.push(...Object.entries(body.kinds));
    if (entries.some(([kind]) => !kinds.has(kind))) throw new InputError("kinds", "unknown-kind");
    if (entries.some(([, on]) => typeof on !== "boolean")) throw new InputError("kinds", "invalid");
  }
  if (body.desktop !== undefined && typeof body.desktop !== "boolean") throw new InputError("desktop", "invalid");
  transaction(db, () => {
    if (body.kinds !== undefined) {
      const muted = mutedKinds(db);
      for (const [kind, on] of entries) on ? muted.delete(kind) : muted.add(kind);
      setMeta(db, MUTED, JSON.stringify([...muted]));
    }
    if (body.desktop !== undefined) setMeta(db, DESKTOP, String(body.desktop));
  });
  notificationsChanged(db);
  return notificationSettings(db);
}
