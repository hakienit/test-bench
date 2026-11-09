import { randomUUID } from "node:crypto";
import { audit } from "./audit.ts";
import { caseDefaults, type TestCase, listCases } from "./cases.ts";
import type { Db } from "./db.ts";
import { transaction } from "./db.ts";
import { getEnvironment, getProject, NotFoundError } from "./projects.ts";
import { ConflictError, InputError, multilineText, text } from "./validate.ts";

export const ITEM_STATUSES = ["untested", "passed", "failed", "blocked", "skipped"] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

export interface Plan {
  id: string;
  projectId: string;
  name: string;
  description: string;
  createdAt: string;
}

export interface Cycle {
  id: string;
  projectId: string;
  planId: string | null;
  name: string;
  environmentId: string | null;
  tester: string;
  status: "open" | "closed";
  createdAt: string;
  closedAt: string | null;
  counts: Record<ItemStatus, number>;
}

export interface StepResult {
  status: ItemStatus;
  actual: string;
}

export interface CycleItem {
  caseId: string;
  seq: number;
  caseVersion: number;
  status: ItemStatus;
  note: string;
  defectKey: string | null;
  executedAt: string | null;
  /** Who saved it (ADR 0031): hosted the username, local the tester name; null when unknown or untested. */
  executedBy: string | null;
  executedByName: string | null;
  /** Plus one on every save; a save that sends an older one is refused (409 conflict). */
  revision: number;
  /** One entry per step the tester reached; the case status is still set on its own. */
  stepResults: StepResult[];
  /** Read from the pinned version; never holds the automation link. */
  case: Pick<TestCase, "key" | "title" | "folder" | "priority" | "preconditions" | "steps" | "version" | "objective" | "testData" | "postconditions">;
}

/** One save of an item, newest first; a reset to untested is a row too. */
export interface HistoryEntry {
  status: ItemStatus;
  executedBy: string | null;
  executedByName: string | null;
  at: string;
}

/** What a save stored for one item, with its newest 50 history rows. */
export type ItemResult = Pick<CycleItem, "caseId" | "status" | "note" | "defectKey" | "executedAt" | "executedBy" | "executedByName" | "revision" | "stepResults"> & {
  history: HistoryEntry[];
};

/** Who saves: set by the server from the session or the tester name, never from the request. */
export interface Executor {
  executedBy: string | null;
  executedByName: string | null;
  /** False on a hosted account without defects.write: a result naming a new defect key is refused. */
  mayLinkDefects: boolean;
}

type Row = Record<string, string | number | null>;

export function listPlans(db: Db, projectId: string): Plan[] {
  getProject(db, projectId);
  return (db.prepare("SELECT * FROM plans WHERE project_id = ? ORDER BY created_at DESC").all(projectId) as Row[]).map((row) => ({
    id: row.id as string,
    projectId: row.project_id as string,
    name: row.name as string,
    description: row.description as string,
    createdAt: row.created_at as string,
  }));
}

export function createPlan(db: Db, projectId: string, input: Record<string, unknown>): Plan {
  getProject(db, projectId);
  const id = randomUUID();
  const name = text(input.name, "name", 80);
  try {
    db.prepare("INSERT INTO plans (id, project_id, name, description, created_at) VALUES (?, ?, ?, ?, ?)").run(
      id,
      projectId,
      name,
      multilineText(input.description, "description", 1000, false),
      new Date().toISOString(),
    );
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint/.test(error.message)) throw new InputError("name", "taken");
    throw error;
  }
  audit(db, "plan.create", id, { projectId, name });
  return listPlans(db, projectId).find((plan) => plan.id === id)!;
}

export function deletePlan(db: Db, id: string) {
  const row = db.prepare("SELECT project_id, name FROM plans WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new NotFoundError("plan");
  db.prepare("DELETE FROM plans WHERE id = ?").run(id);
  audit(db, "plan.delete", id, { projectId: row.project_id as string, name: row.name as string });
}

function counts(db: Db, cycleId: string): Record<ItemStatus, number> {
  const result = Object.fromEntries(ITEM_STATUSES.map((status) => [status, 0])) as Record<ItemStatus, number>;
  for (const row of db.prepare("SELECT status, COUNT(*) AS n FROM cycle_items WHERE cycle_id = ? GROUP BY status").all(cycleId) as Array<{
    status: ItemStatus;
    n: number;
  }>)
    result[row.status] = row.n;
  return result;
}

const toCycle = (db: Db, row: Row): Cycle => ({
  id: row.id as string,
  projectId: row.project_id as string,
  planId: row.plan_id as string | null,
  name: row.name as string,
  environmentId: row.environment_id as string | null,
  tester: row.tester as string,
  status: row.status as Cycle["status"],
  createdAt: row.created_at as string,
  closedAt: row.closed_at as string | null,
  counts: counts(db, row.id as string),
});

export function listCycles(db: Db, projectId: string): Cycle[] {
  getProject(db, projectId);
  return (db.prepare("SELECT * FROM cycles WHERE project_id = ? ORDER BY created_at DESC").all(projectId) as Row[]).map((row) =>
    toCycle(db, row),
  );
}

export function getCycle(db: Db, id: string): Cycle {
  const row = db.prepare("SELECT * FROM cycles WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new NotFoundError("cycle");
  return toCycle(db, row);
}

/** A cycle fixes the case versions it runs; later edits do not change what was tested. */
export function createCycle(
  db: Db,
  projectId: string,
  input: { name?: unknown; planId?: unknown; environmentId?: unknown; tester?: unknown; caseIds?: unknown; filter?: Record<string, string> },
): Cycle {
  getProject(db, projectId);
  const planId = typeof input.planId === "string" && input.planId ? input.planId : null;
  if (planId && listPlans(db, projectId).every((plan) => plan.id !== planId)) throw new InputError("planId", "invalid");
  const environmentId = typeof input.environmentId === "string" && input.environmentId ? input.environmentId : null;
  if (environmentId && getEnvironment(db, environmentId).projectId !== projectId) throw new InputError("environmentId", "invalid");
  const all = listCases(db, projectId, input.filter ?? {}).filter((item) => item.status !== "deprecated");
  const chosen = Array.isArray(input.caseIds) ? all.filter((item) => (input.caseIds as unknown[]).includes(item.id)) : all;
  if (!chosen.length) throw new InputError("caseIds", "no-cases");
  if (chosen.length > 2000) throw new InputError("caseIds", "too-many");
  const id = randomUUID();
  const name = text(input.name, "name", 80);
  transaction(db, () => {
    db.prepare("INSERT INTO cycles (id, project_id, plan_id, name, environment_id, tester, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      id,
      projectId,
      planId,
      name,
      environmentId,
      text(input.tester, "tester", 80, false),
      new Date().toISOString(),
    );
    const insert = db.prepare("INSERT INTO cycle_items (cycle_id, case_id, seq, case_version) VALUES (?, ?, ?, ?)");
    chosen.forEach((item, seq) => insert.run(id, item.id, seq, item.version));
  });
  audit(db, "cycle.create", id, { projectId, name, cases: chosen.length });
  return getCycle(db, id);
}

const toItemResult = (row: Row): Omit<ItemResult, "history"> => ({
  caseId: row.case_id as string,
  status: row.status as ItemStatus,
  note: row.note as string,
  defectKey: row.defect_key as string | null,
  executedAt: row.executed_at as string | null,
  executedBy: row.executed_by as string | null,
  executedByName: row.executed_by_name as string | null,
  revision: row.revision as number,
  stepResults: JSON.parse(row.step_results as string) as StepResult[],
});

/**
 * The newest 50 history rows of each listed item. One indexed read per item, so the cost is bounded by 50 rows each
 * however long an item's history grows (a window over all rows would read every row of every listed item).
 */
function itemHistory(db: Db, cycleId: string, caseIds: string[]): Map<string, HistoryEntry[]> {
  const read = db.prepare(
    "SELECT status, executed_by, executed_by_name, at FROM cycle_item_history WHERE cycle_id = ? AND case_id = ? ORDER BY id DESC LIMIT 50",
  );
  return new Map(
    caseIds.map((caseId) => [
      caseId,
      (read.all(cycleId, caseId) as Row[]).map((row) => ({
        status: row.status as ItemStatus,
        executedBy: row.executed_by as string | null,
        executedByName: row.executed_by_name as string | null,
        at: row.at as string,
      })),
    ]),
  );
}

/** The cycle's items in order; with `caseId`, that item only (empty when it is not in the cycle). */
export function cycleItems(db: Db, cycleId: string, caseId?: string): CycleItem[] {
  getCycle(db, cycleId);
  const rows = db
    .prepare(
      `SELECT i.*, v.data FROM cycle_items i
         JOIN case_versions v ON v.case_id = i.case_id AND v.version = i.case_version
        WHERE i.cycle_id = ?${caseId === undefined ? "" : " AND i.case_id = ?"} ORDER BY i.seq`,
    )
    .all(...(caseId === undefined ? [cycleId] : [cycleId, caseId])) as Row[];
  return rows.map((row) => {
    const data = JSON.parse(row.data as string);
    const { objective, testData, postconditions, steps } = caseDefaults(data);
    const { caseId: id, ...result } = toItemResult(row);
    return {
      caseId: id,
      seq: row.seq as number,
      caseVersion: row.case_version as number,
      ...result,
      case: {
        key: data.key,
        title: data.title,
        folder: data.folder,
        priority: data.priority,
        preconditions: data.preconditions,
        steps,
        version: row.case_version as number,
        objective,
        testData,
        postconditions,
      },
    };
  });
}

function stepResults(value: unknown): StepResult[] {
  if (!Array.isArray(value) || value.length > 200) throw new InputError("steps", "invalid");
  return value.map((step: { status?: unknown; actual?: unknown }) => {
    if (!ITEM_STATUSES.includes(step?.status as ItemStatus)) throw new InputError("steps", "invalid");
    return { status: step.status as ItemStatus, actual: multilineText(step.actual, "actual", 2000, false) };
  });
}

/** One item with its newest 50 history rows; NotFoundError when the case is not in the cycle. */
export function getCycleItem(db: Db, cycleId: string, caseId: string): CycleItem & { history: HistoryEntry[] } {
  const item = cycleItems(db, cycleId, caseId)[0];
  if (!item) throw new NotFoundError("item");
  return { ...item, history: itemHistory(db, cycleId, [caseId]).get(caseId)! };
}

/**
 * Records results for one or more cases (bulk "set all below" sends several); `steps` replaces the step results when sent.
 * All or nothing: a result whose `revision` differs from the stored one fails the whole request (ConflictError conflict).
 * Each save appends a history row; a defect key becomes a project defect once per key and pinned case key (ADR 0032).
 */
export function recordResults(
  db: Db,
  cycleId: string,
  results: Array<{ caseId?: unknown; status?: unknown; note?: unknown; defectKey?: unknown; steps?: unknown; revision?: unknown }>,
  actor: Executor = { executedBy: null, executedByName: null, mayLinkDefects: true },
): Cycle & { saved: ItemResult[] } {
  const cycle = getCycle(db, cycleId);
  if (cycle.status === "closed") throw new InputError("cycle", "cycle-closed");
  if (!Array.isArray(results) || !results.length || results.length > 2000) throw new InputError("results", "invalid");
  // One result per item: a repeat would save twice and read as its own conflict.
  if (new Set(results.map((result) => String(result?.caseId))).size !== results.length) throw new InputError("results", "invalid");
  const saved = transaction(db, () => {
    const now = new Date().toISOString();
    const stored = db.prepare(
      `SELECT i.defect_key, i.revision, json_extract(v.data, '$.key') AS case_key FROM cycle_items i
         JOIN case_versions v ON v.case_id = i.case_id AND v.version = i.case_version
        WHERE i.cycle_id = ? AND i.case_id = ?`,
    );
    const update = db.prepare(
      `UPDATE cycle_items SET status = ?, note = ?, defect_key = ?, executed_at = ?, executed_by = ?, executed_by_name = ?,
              revision = revision + 1, step_results = COALESCE(?, step_results)
        WHERE cycle_id = ? AND case_id = ? AND revision = ?`,
    );
    const history = db.prepare("INSERT INTO cycle_item_history (cycle_id, case_id, status, executed_by, executed_by_name, at) VALUES (?, ?, ?, ?, ?, ?)");
    const link = db.prepare(
      `INSERT INTO defects (id, project_id, key, url, title, case_key, run_id, created_at)
       SELECT ?, ?, ?, NULL, ?, ?, NULL, ? WHERE NOT EXISTS (SELECT 1 FROM defects WHERE project_id = ? AND case_key = ? AND key = ?)`,
    );
    const caseIds: string[] = [];
    for (const result of results) {
      if (!ITEM_STATUSES.includes(result.status as ItemStatus)) throw new InputError("status", "invalid");
      const defectKey = result.defectKey ? text(result.defectKey, "defectKey", 60) : null;
      const note = multilineText(result.note, "note", 4000, false);
      const steps = result.steps === undefined ? null : JSON.stringify(stepResults(result.steps));
      if (result.revision != null && !(Number.isSafeInteger(result.revision) && (result.revision as number) >= 0)) throw new InputError("revision", "invalid");
      const caseId = String(result.caseId);
      const row = stored.get(cycleId, caseId) as Row | undefined;
      if (!row) throw new InputError("caseId", "not-in-cycle");
      if (result.revision != null && result.revision !== row.revision) throw new ConflictError("conflict");
      // Re-saving or clearing the key a lead linked needs no defects.write; naming another one does.
      if (defectKey && defectKey !== row.defect_key && !actor.mayLinkDefects) throw new InputError("defectKey", "forbidden");
      const untested = result.status === "untested";
      const changed = update.run(
        result.status as string,
        note,
        defectKey,
        untested ? null : now,
        untested ? null : actor.executedBy,
        untested ? null : actor.executedByName,
        steps,
        cycleId,
        caseId,
        row.revision as number,
      );
      if (!changed.changes) throw new ConflictError("conflict");
      // The reset row names who reset the item.
      history.run(cycleId, caseId, result.status as string, actor.executedBy, actor.executedByName, now);
      // Without defects.write the key is the stored one: its row exists already (linked by whoever typed it, or backfilled).
      if (defectKey && actor.mayLinkDefects) {
        const id = randomUUID();
        const caseKey = row.case_key as string;
        if (link.run(id, cycle.projectId, defectKey, defectKey, caseKey, now, cycle.projectId, caseKey, defectKey).changes)
          audit(db, "defect.link", id, { projectId: cycle.projectId, key: defectKey });
      }
      caseIds.push(caseId);
    }
    return caseIds;
  });
  audit(db, "cycle.record", cycleId, { projectId: cycle.projectId, results: results.length });
  const history = itemHistory(db, cycleId, saved);
  const rows = db
    .prepare("SELECT * FROM cycle_items WHERE cycle_id = ? AND case_id IN (SELECT value FROM json_each(?))")
    .all(cycleId, JSON.stringify(saved)) as Row[];
  const byCase = new Map(rows.map((row) => [row.case_id as string, row]));
  return { ...getCycle(db, cycleId), saved: saved.map((caseId) => ({ ...toItemResult(byCase.get(caseId)!), history: history.get(caseId)! })) };
}

export function closeCycle(db: Db, id: string) {
  const cycle = getCycle(db, id);
  db.prepare("UPDATE cycles SET status = 'closed', closed_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  audit(db, "cycle.close", id, { projectId: cycle.projectId, name: cycle.name });
  return getCycle(db, id);
}

export function deleteCycle(db: Db, id: string) {
  const cycle = getCycle(db, id);
  db.prepare("DELETE FROM cycles WHERE id = ?").run(id);
  audit(db, "cycle.delete", id, { projectId: cycle.projectId, name: cycle.name });
}
