import type { Db } from "./db.ts";

export interface AuditEntry {
  id: number;
  at: string;
  action: string;
  target: string;
  detail: Record<string, string | number | boolean | null>;
}

/** Records what happened to which object. Callers pass names and IDs only, never values. */
export function audit(db: Db, action: string, target: string, detail: AuditEntry["detail"] = {}) {
  db.prepare("INSERT INTO audit_log (at, action, target, detail) VALUES (?, ?, ?, ?)").run(
    new Date().toISOString(),
    action,
    target,
    JSON.stringify(detail),
  );
}

export function listAudit(db: Db, limit = 100): AuditEntry[] {
  return (
    db.prepare("SELECT id, at, action, target, detail FROM audit_log ORDER BY id DESC LIMIT ?").all(
      Math.min(Math.max(limit, 1), 500),
    ) as unknown as Array<Omit<AuditEntry, "detail"> & { detail: string }>
  ).map((row) => ({ ...row, detail: JSON.parse(row.detail) }));
}
