// Accessibility criterion matrix (TB-080b, ADR 0071): the project's pinned catalogue target, append-only result records
// per target and criterion, the criterion evidence rows and the data of the conformance report. The server writes,
// opens and deletes the evidence files; this module holds the rows and the checks, in the contracts' order.
import { A11Y_STATEMENT, A11Y_TARGETS, A11Y_VALUES, type A11yTarget, type A11yTargetId, type A11yValue } from "./a11y-catalogue.ts";
import { audit, currentActor } from "./audit.ts";
import { type Db, transaction } from "./db.ts";
import { LIMITS } from "./artifacts.ts";
import { getProject, NotFoundError } from "./projects.ts";
import { ConflictError, InputError, multilineText } from "./validate.ts";

export interface A11yRow {
  criterion: string;
  level: "A" | "AA";
  title: string;
  value: A11yValue;
  note: string;
  /** The actor name of the newest record ("" for an unnamed local tester); null when never recorded. */
  by: string | null;
  at: string | null;
  /** Evidence files of the criterion under the pinned target. */
  evidence: number;
}

export interface A11yMatrix {
  targets: Array<{ id: A11yTargetId; name: string; version: string; criteria: number }>;
  target: null | { id: A11yTargetId; name: string; version: string; attribution: string };
  statement: string;
  counts: Record<A11yValue, number>;
  rows: A11yRow[];
}

export interface A11yEvidence {
  id: string;
  name: string;
  type: string;
  size: number;
  createdAt: string;
  createdBy: string | null;
}

/** An evidence row with what only the server reads: never sent. */
export type StoredA11yEvidence = A11yEvidence & { projectId: string; target: string; criterion: string; path: string };

const NOTE_MAX = 2000;
const NEEDS_NOTE: ReadonlySet<string> = new Set(["partially supports", "does not support"]);

const findTarget = (id: unknown) => A11Y_TARGETS.find((target) => target.id === id);

/** The project's pinned target; null when none is pinned or the stored id is not in this catalogue. NotFoundError for no project. */
export function pinnedA11yTarget(db: Db, projectId: string): A11yTarget | null {
  const row = db.prepare("SELECT a11y_target FROM projects WHERE id = ?").get(projectId) as { a11y_target: string | null } | undefined;
  if (!row) throw new NotFoundError("project");
  return findTarget(row.a11y_target) ?? null;
}

const zeroCounts = () => Object.fromEntries(A11Y_VALUES.map((value) => [value, 0])) as Record<A11yValue, number>;

/** Every criterion of the pinned target with its current (newest) record and evidence count, in catalogue order. */
export function a11yMatrix(db: Db, projectId: string): A11yMatrix {
  const target = pinnedA11yTarget(db, projectId);
  const counts = zeroCounts();
  const matrix: A11yMatrix = {
    targets: A11Y_TARGETS.map(({ id, name, version, criteria }) => ({ id, name, version, criteria: criteria.length })),
    target: target && { id: target.id, name: target.name, version: target.version, attribution: target.attribution },
    statement: A11Y_STATEMENT,
    counts,
    rows: [],
  };
  if (!target) return matrix;
  // SQLite takes the bare columns from the row holding MAX(id): the newest record of each criterion.
  const current = new Map(
    (
      db
        .prepare("SELECT criterion, value, note, at, actor_name, MAX(id) AS id FROM a11y_results WHERE project_id = ? AND target = ? GROUP BY criterion")
        .all(projectId, target.id) as Array<{ criterion: string; value: A11yValue; note: string; at: string; actor_name: string }>
    ).map((row) => [row.criterion, row]),
  );
  const files = new Map(
    (db.prepare("SELECT criterion, COUNT(*) AS n FROM a11y_evidence WHERE project_id = ? AND target = ? GROUP BY criterion").all(projectId, target.id) as Array<{ criterion: string; n: number }>).map(
      (row) => [row.criterion, row.n],
    ),
  );
  for (const { criterion, level, title } of target.criteria) {
    const record = current.get(criterion);
    const value = record?.value ?? "not evaluated";
    counts[value]++;
    matrix.rows.push({ criterion, level, title, value, note: record?.note ?? "", by: record ? record.actor_name : null, at: record?.at ?? null, evidence: files.get(criterion) ?? 0 });
  }
  return matrix;
}

/** Pins a catalogue target (settings.manage); pinning the current one writes nothing. Answers the matrix after the pin. */
export function pinA11yTarget(db: Db, projectId: string, input: { target?: unknown }): A11yMatrix {
  transaction(
    db,
    () => {
      getProject(db, projectId);
      const target = findTarget(input.target);
      if (typeof input.target !== "string" || !target) throw new InputError("target", "invalid");
      const row = db.prepare("SELECT a11y_target FROM projects WHERE id = ?").get(projectId) as { a11y_target: string | null };
      if (row.a11y_target === target.id) return;
      db.prepare("UPDATE projects SET a11y_target = ? WHERE id = ?").run(target.id, projectId);
      audit(db, "a11y.target", projectId, { projectId, target: target.id });
    },
    true,
  );
  return a11yMatrix(db, projectId);
}

/** The pinned target, or 409 target-not-set. */
function requireTarget(db: Db, projectId: string): A11yTarget {
  const target = pinnedA11yTarget(db, projectId);
  if (!target) throw new ConflictError("target-not-set");
  return target;
}

/** The pinned target's criterion `criterion`, or 400 invalid {criterion}. */
function criterionOf(target: A11yTarget, criterion: unknown) {
  const found = typeof criterion === "string" ? target.criteria.find((row) => row.criterion === criterion) : undefined;
  if (!found) throw new InputError("criterion", "invalid");
  return found;
}

/** The target a save or upload names must be the pinned one: 400 invalid {target} when it is not a string, else 409 target-changed. */
function sameTarget(pinned: A11yTarget, given: unknown) {
  if (typeof given !== "string") throw new InputError("target", "invalid");
  if (given !== pinned.id) throw new ConflictError("target-changed", "target");
}

const evidence = (row: Record<string, unknown>): StoredA11yEvidence => ({
  id: row.id as string,
  name: row.name as string,
  type: row.type as string,
  size: row.size as number,
  createdAt: row.created_at as string,
  createdBy: (row.created_by ?? null) as string | null,
  projectId: row.project_id as string,
  target: row.target as string,
  criterion: row.criterion as string,
  path: row.path as string,
});

/** What an answer shows of an evidence row. */
export const shownA11yEvidence = ({ id, name, type, size, createdAt, createdBy }: A11yEvidence): A11yEvidence => ({ id, name, type, size, createdAt, createdBy });

/** A criterion's records (newest first) and evidence files (oldest first) under the pinned target. */
export function a11yDetail(db: Db, projectId: string, criterion: unknown) {
  const target = requireTarget(db, projectId);
  const row = criterionOf(target, criterion);
  const history = (
    db
      .prepare("SELECT value, note, actor_name, at FROM a11y_results WHERE project_id = ? AND target = ? AND criterion = ? ORDER BY id DESC")
      .all(projectId, target.id, row.criterion) as Array<{ value: A11yValue; note: string; actor_name: string; at: string }>
  ).map((record) => ({ value: record.value, note: record.note, by: record.actor_name, at: record.at }));
  const files = (
    db.prepare("SELECT * FROM a11y_evidence WHERE project_id = ? AND target = ? AND criterion = ? ORDER BY created_at, rowid").all(projectId, target.id, row.criterion) as Array<
      Record<string, unknown>
    >
  ).map((item) => shownA11yEvidence(evidence(item)));
  return { criterion: row.criterion, level: row.level, title: row.title, history, evidence: files };
}

/** Records a result (manual.execute) as a new row; the checks run in the contract's order inside the write lock. */
export function saveA11yResult(db: Db, projectId: string, input: { target?: unknown; criterion?: unknown; value?: unknown; note?: unknown }) {
  return transaction(
    db,
    () => {
      const target = requireTarget(db, projectId);
      sameTarget(target, input.target);
      const { criterion } = criterionOf(target, input.criterion);
      if (typeof input.value !== "string" || !(A11Y_VALUES as readonly string[]).includes(input.value)) throw new InputError("value", "invalid");
      const value = input.value as A11yValue;
      let note: string;
      try {
        note = multilineText(input.note, "note", NOTE_MAX, false);
      } catch (error) {
        // `required` (not a string) and `too-long` both answer `invalid` here (B8).
        if (error instanceof InputError) throw new InputError("note", "invalid");
        throw error;
      }
      if (NEEDS_NOTE.has(value) && !note) throw new InputError("note", "note-required");
      const actor = currentActor();
      const at = new Date().toISOString();
      db.prepare("INSERT INTO a11y_results (project_id, target, criterion, value, note, at, actor_kind, actor_id, actor_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        projectId,
        target.id,
        criterion,
        value,
        note,
        at,
        actor.kind,
        actor.id,
        actor.name,
      );
      return { criterion, value, note, by: actor.name, at };
    },
    true,
  );
}

/**
 * The checks of an evidence upload that need no body, in the contract's order: the pinned target, the named target
 * (`invalid` when missing, `target-changed` when not the pinned one), the criterion, then 20 files per target and
 * criterion (`too-many-files`). Run again with the insert.
 */
export function checkA11yEvidence(db: Db, projectId: string, target: unknown, criterion: unknown): { target: A11yTargetId; criterion: string } {
  const pinned = requireTarget(db, projectId);
  if (!target) throw new InputError("target", "invalid");
  sameTarget(pinned, target);
  const row = criterionOf(pinned, criterion);
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM a11y_evidence WHERE project_id = ? AND target = ? AND criterion = ?").get(projectId, pinned.id, row.criterion) as { n: number };
  if (n >= LIMITS.manualFiles) throw new InputError("file", "too-many-files");
  return { target: pinned.id, criterion: row.criterion };
}

/** Inserts a written evidence file's row with its audit entry; the checks run again inside the write lock, with 50 MiB per target and criterion (`item-quota-exceeded`). */
export function addA11yEvidence(
  db: Db,
  input: { id: string; projectId: string; target: string; criterion: string; name: string; type: string; size: number; sha256: string; path: string; createdBy: string | null },
): A11yEvidence {
  return transaction(
    db,
    () => {
      const { target, criterion } = checkA11yEvidence(db, input.projectId, input.target, input.criterion);
      // The byte cap of a cycle item (LIMITS.item) per target and criterion, on top of 10 MiB per file and 20 files.
      const { bytes } = db.prepare("SELECT COALESCE(SUM(size), 0) AS bytes FROM a11y_evidence WHERE project_id = ? AND target = ? AND criterion = ?").get(input.projectId, target, criterion) as {
        bytes: number;
      };
      if (bytes + input.size > LIMITS.item) throw new InputError("file", "item-quota-exceeded");
      const createdAt = new Date().toISOString();
      db.prepare("INSERT INTO a11y_evidence (id, project_id, target, criterion, name, type, size, sha256, path, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        input.id,
        input.projectId,
        target,
        criterion,
        input.name,
        input.type,
        input.size,
        input.sha256,
        input.path,
        createdAt,
        input.createdBy,
      );
      audit(db, "a11y.evidence", input.id, { projectId: input.projectId, target, criterion, name: input.name, size: input.size });
      return { id: input.id, name: input.name, type: input.type, size: input.size, createdAt, createdBy: input.createdBy };
    },
    true,
  );
}

/** An evidence row of `projectId`; NotFoundError for no row or a row of another project. */
export function getA11yEvidence(db: Db, projectId: string, id: string): StoredA11yEvidence {
  const row = db.prepare("SELECT * FROM a11y_evidence WHERE id = ? AND project_id = ?").get(id, projectId) as Record<string, unknown> | undefined;
  if (!row) throw new NotFoundError("a11y-evidence");
  return evidence(row);
}

/** Deletes an evidence row of `projectId` with its audit entry in one transaction; answers the row so the server removes the file. */
export function deleteA11yEvidence(db: Db, projectId: string, id: string): StoredA11yEvidence {
  return transaction(db, () => {
    const row = getA11yEvidence(db, projectId, id);
    db.prepare("DELETE FROM a11y_evidence WHERE id = ?").run(id);
    audit(db, "a11y.evidence-delete", id, { projectId, target: row.target, criterion: row.criterion, name: row.name, size: row.size });
    return row;
  });
}

/** The conformance report's data (no generation time): the matrix with the evidence names per criterion. 409 target-not-set. */
export function a11yReportData(db: Db, projectId: string) {
  const project = getProject(db, projectId);
  requireTarget(db, projectId);
  const matrix = a11yMatrix(db, projectId);
  const target = matrix.target!;
  const names = new Map<string, string[]>();
  for (const row of db.prepare("SELECT criterion, name FROM a11y_evidence WHERE project_id = ? AND target = ? ORDER BY created_at, rowid").all(projectId, target.id) as Array<{
    criterion: string;
    name: string;
  }>)
    names.set(row.criterion, [...(names.get(row.criterion) ?? []), row.name]);
  return {
    project: project.name,
    statement: matrix.statement,
    target,
    counts: matrix.counts,
    rows: matrix.rows.map(({ evidence: _count, ...row }) => ({ ...row, evidence: names.get(row.criterion) ?? [] })),
  };
}
