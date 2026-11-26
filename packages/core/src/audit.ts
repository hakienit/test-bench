import { AsyncLocalStorage } from "node:async_hooks";
import type { Db } from "./db.ts";
import { InputError } from "./validate.ts";

/** Who acted (ADR 0056): an account, the local tester, a sign-in attempt, an upload token, the CLI, or the server itself. */
export interface Actor {
  kind: "account" | "local" | "anonymous" | "token" | "cli" | "system";
  id: string | null;
  name: string;
}

export interface AuditEntry {
  id: number;
  at: string;
  action: string;
  target: string;
  detail: Record<string, string | number | boolean | null>;
  projectId: string | null;
  /** Null on rows written before migration 23. */
  actor: Actor | null;
}

const ACTOR_KINDS: Actor["kind"][] = ["account", "local", "anonymous", "token", "cli", "system"];
const actors = new AsyncLocalStorage<Actor>();
const SYSTEM: Actor = { kind: "system", id: null, name: "" };

/** Runs `work` (and every promise or callback it starts) as `actor`; nested calls name the inner actor. */
export function withActor<T>(actor: Actor, work: () => T): T {
  return actors.run(actor, work);
}

/** The actor of the running request or queued work; `system` outside any (start-up, sweeps). */
export function currentActor(): Actor {
  return actors.getStore() ?? SYSTEM;
}

// Actions whose target is the project id; the same list backfilled migration 23.
const PROJECT_TARGET = new Set([
  "project.create",
  "project.update",
  "project.delete",
  "project.member-set",
  "project.member-remove",
  "quarantine.set",
  "quarantine.remove",
  "tracker.set",
  "tracker.remove",
  "share.connect",
  "share.disconnect",
  "secret.resolve",
]);

/** Records what happened to which object, and who did it. Callers pass names and IDs only, never values. */
export function audit(db: Db, action: string, target: string, detail: Record<string, string | number | boolean | null> = {}) {
  const actor = currentActor();
  const projectId = typeof detail.projectId === "string" ? detail.projectId : PROJECT_TARGET.has(action) ? target : null;
  db.prepare("INSERT INTO audit_log (at, action, target, detail, project_id, actor_kind, actor_id, actor_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    new Date().toISOString(),
    action,
    target,
    JSON.stringify(detail),
    projectId,
    actor.kind,
    actor.id,
    actor.name,
  );
}

export interface AuditFilters {
  projectId?: string;
  /** Action prefix: `run.` or `run.start`. */
  action?: string;
  /** Actor name, exact (ignoring case). */
  actor?: string;
  /** One actor kind; rows before migration 23 have none and never match. */
  actorKind?: string;
  /** ISO timestamps: `from` inclusive, `to` exclusive. */
  from?: string;
  to?: string;
  /** Only entries with a smaller id (paging, newest first). */
  before?: number;
  /** 1 to 500. */
  limit?: number;
}

/** Newest first; an export passes `max` up to 10,000 and gets that many rows, `limit` ignored. */
export function searchAudit(db: Db, filters: AuditFilters = {}, max?: number): AuditEntry[] {
  const where: string[] = [];
  const values: Array<string | number> = [];
  if (filters.projectId !== undefined) {
    if (!/^[0-9a-f-]{36}$/.test(filters.projectId)) throw new InputError("projectId", "invalid");
    where.push("project_id = ?"), values.push(filters.projectId);
  }
  if (filters.action !== undefined) {
    // No `%` or `_` can pass, so LIKE matches the prefix literally.
    if (!/^[a-z.-]{1,40}$/.test(filters.action)) throw new InputError("action", "invalid");
    where.push("action LIKE ?"), values.push(filters.action + "%");
  }
  if (filters.actor !== undefined) {
    const name = filters.actor.trim();
    if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) throw new InputError("actor", "invalid");
    where.push("actor_name = ? COLLATE NOCASE"), values.push(name);
  }
  if (filters.actorKind !== undefined) {
    if (!ACTOR_KINDS.includes(filters.actorKind as Actor["kind"])) throw new InputError("actorKind", "invalid");
    where.push("actor_kind = ?"), values.push(filters.actorKind);
  }
  if (filters.from) where.push("at >= ?"), values.push(filters.from);
  if (filters.to) where.push("at < ?"), values.push(filters.to);
  if (filters.before !== undefined) {
    if (!Number.isSafeInteger(filters.before) || filters.before < 1) throw new InputError("before", "invalid");
    where.push("id < ?"), values.push(filters.before);
  }
  const limit = max ?? filters.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > (max ?? 500)) throw new InputError("limit", "invalid");
  const rows = db
    .prepare(
      `SELECT id, at, action, target, detail, project_id, actor_kind, actor_id, actor_name FROM audit_log${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ?`,
    )
    .all(...values, limit) as Array<Record<string, string | number | null>>;
  return rows.map((row) => ({
    id: row.id as number,
    at: row.at as string,
    action: row.action as string,
    target: row.target as string,
    detail: JSON.parse(row.detail as string),
    projectId: row.project_id as string | null,
    actor: row.actor_kind ? { kind: row.actor_kind as Actor["kind"], id: row.actor_id as string | null, name: (row.actor_name as string | null) ?? "" } : null,
  }));
}

export function listAudit(db: Db, limit = 100): AuditEntry[] {
  return searchAudit(db, { limit: Math.min(Math.max(limit, 1), 500) });
}
