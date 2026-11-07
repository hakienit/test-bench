import { randomUUID } from "node:crypto";
import { audit } from "./audit.ts";
import { caseDefaults, type TestCase, listCases } from "./cases.ts";
import type { Db } from "./db.ts";
import { transaction } from "./db.ts";
import { getEnvironment, getProject, NotFoundError } from "./projects.ts";
import { InputError, multilineText, text } from "./validate.ts";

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
  /** One entry per step the tester reached; the case status is still set on its own. */
  stepResults: StepResult[];
  /** Read from the pinned version; never holds the automation link. */
  case: Pick<TestCase, "key" | "title" | "folder" | "priority" | "preconditions" | "steps" | "version" | "objective" | "testData" | "postconditions">;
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

export function cycleItems(db: Db, cycleId: string): CycleItem[] {
  getCycle(db, cycleId);
  const rows = db
    .prepare(
      `SELECT i.*, v.data FROM cycle_items i
         JOIN case_versions v ON v.case_id = i.case_id AND v.version = i.case_version
        WHERE i.cycle_id = ? ORDER BY i.seq`,
    )
    .all(cycleId) as Row[];
  return rows.map((row) => {
    const data = JSON.parse(row.data as string);
    const { objective, testData, postconditions, steps } = caseDefaults(data);
    return {
      caseId: row.case_id as string,
      seq: row.seq as number,
      caseVersion: row.case_version as number,
      status: row.status as ItemStatus,
      note: row.note as string,
      defectKey: row.defect_key as string | null,
      executedAt: row.executed_at as string | null,
      stepResults: JSON.parse(row.step_results as string) as StepResult[],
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

/** Records results for one or more cases (bulk "set all below" sends several); `steps` replaces the step results when sent. */
export function recordResults(
  db: Db,
  cycleId: string,
  results: Array<{ caseId?: unknown; status?: unknown; note?: unknown; defectKey?: unknown; steps?: unknown }>,
) {
  const cycle = getCycle(db, cycleId);
  if (cycle.status === "closed") throw new InputError("cycle", "cycle-closed");
  if (!Array.isArray(results) || !results.length || results.length > 2000) throw new InputError("results", "invalid");
  transaction(db, () => {
    for (const result of results) {
      if (!ITEM_STATUSES.includes(result.status as ItemStatus)) throw new InputError("status", "invalid");
      const defectKey = result.defectKey ? text(result.defectKey, "defectKey", 60) : null;
      const changed = db
        .prepare(
          "UPDATE cycle_items SET status = ?, note = ?, defect_key = ?, executed_at = ?, step_results = COALESCE(?, step_results) WHERE cycle_id = ? AND case_id = ?",
        )
        .run(
          result.status as string,
          multilineText(result.note, "note", 4000, false),
          defectKey,
          result.status === "untested" ? null : new Date().toISOString(),
          result.steps === undefined ? null : JSON.stringify(stepResults(result.steps)),
          cycleId,
          String(result.caseId),
        );
      if (!changed.changes) throw new InputError("caseId", "not-in-cycle");
    }
  });
  audit(db, "cycle.record", cycleId, { projectId: cycle.projectId, results: results.length });
  return getCycle(db, cycleId);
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
