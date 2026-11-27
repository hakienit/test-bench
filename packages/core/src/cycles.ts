import { randomUUID } from "node:crypto";
import { assignableUser } from "./accounts.ts";
import { audit } from "./audit.ts";
import { caseDefaults, type TestCase, listCases } from "./cases.ts";
import type { Db } from "./db.ts";
import { transaction } from "./db.ts";
import { planDecided, planForCycle, planFrozen, planInProject } from "./plans.ts";
import { getEnvironment, getProject, NotFoundError } from "./projects.ts";
import { ConflictError, InputError, multilineText, text } from "./validate.ts";

export const ITEM_STATUSES = ["untested", "passed", "failed", "blocked", "skipped"] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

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
  /** The version the cycle's frozen plan holds; null without a frozen plan or when the case is not in its baseline (TB-075). */
  baselineVersion: number | null;
  /** True when the cycle's plan is frozen and the pinned version is not the baseline's (also for a case outside it). */
  differsFromBaseline: boolean;
  status: ItemStatus;
  note: string;
  defectKey: string | null;
  executedAt: string | null;
  /** Who saved it (ADR 0031): hosted the username, local the tester name; null when unknown or untested. */
  executedBy: string | null;
  executedByName: string | null;
  /** Plus one on every save; a save that sends an older one is refused (409 conflict). */
  revision: number;
  /** Hosted only and a hint, never a lock (ADR 0033); null locally and when unassigned. */
  assignee: { username: string; name: string } | null;
  /** One entry per step the tester reached; the case status is still set on its own. */
  stepResults: StepResult[];
  /** Read from the pinned version; never holds the automation link. */
  case: Pick<TestCase, "key" | "title" | "folder" | "priority" | "preconditions" | "steps" | "version" | "objective" | "testData" | "postconditions">;
}

/** One save of an item, newest first; a reset to untested is a row too. Rows before migration 23 hold null in the last four. */
export interface HistoryEntry {
  status: ItemStatus;
  executedBy: string | null;
  executedByName: string | null;
  at: string;
  note: string | null;
  defectKey: string | null;
  /** The item's revision after this save. */
  revision: number | null;
  /** Only when the save sent steps. */
  stepResults: StepResult[] | null;
}

/** A history row without its note and step results: what a save answers, so a bulk save stays small. */
export type HistorySummary = Omit<HistoryEntry, "note" | "stepResults">;

/** What a save stored for one item, with its newest 50 history rows (summaries; the item read has them whole). */
export type ItemResult = Pick<CycleItem, "caseId" | "status" | "note" | "defectKey" | "executedAt" | "executedBy" | "executedByName" | "revision" | "stepResults"> & {
  history: HistorySummary[];
};

/** Who saves: set by the server from the session or the tester name, never from the request. */
export interface Executor {
  executedBy: string | null;
  executedByName: string | null;
  /** False on a hosted account without defects.write: a result naming a new defect key is refused. */
  mayLinkDefects: boolean;
}

type Row = Record<string, string | number | null>;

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
  input: { name?: unknown; planId?: unknown; environmentId?: unknown; tester?: unknown; caseIds?: unknown; includeDrafts?: unknown; filter?: Record<string, string> },
): Cycle {
  getProject(db, projectId);
  const planId = typeof input.planId === "string" && input.planId ? input.planId : null;
  if (planId && !planInProject(db, projectId, planId)) throw new InputError("planId", "invalid");
  // A decided release takes no new cycle; results still save in its open ones (TB-075).
  if (planId && planDecided(db, planId)) throw new ConflictError("plan-decided");
  const plan = planId ? planForCycle(db, planId) : null;
  // Without one chosen, the cycle takes the plan's environment while it still exists (TB-075).
  const environmentId = typeof input.environmentId === "string" && input.environmentId ? input.environmentId : (plan?.environmentId ?? null);
  if (environmentId && getEnvironment(db, environmentId).projectId !== projectId) throw new InputError("environmentId", "invalid");
  if (input.includeDrafts !== undefined && typeof input.includeDrafts !== "boolean") throw new InputError("includeDrafts", "invalid");
  const baseline = plan?.baseline;
  if (baseline && Array.isArray(input.caseIds) && input.caseIds.some((caseId) => !baseline.has(caseId as string))) throw new InputError("caseIds", "not-in-baseline");
  // A frozen plan runs its baseline at the frozen versions, which were ready, so today's status does not apply.
  // Otherwise drafts only on request, deprecated never (ADR 0033).
  const all = listCases(db, projectId, input.filter ?? {}).filter((item) =>
    baseline ? baseline.has(item.id) : item.status !== "deprecated" && (input.includeDrafts || item.status !== "draft"),
  );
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
    chosen.forEach((item, seq) => insert.run(id, item.id, seq, baseline?.get(item.id) ?? item.version));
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
    "SELECT status, executed_by, executed_by_name, at, note, defect_key, revision, step_results FROM cycle_item_history WHERE cycle_id = ? AND case_id = ? ORDER BY id DESC LIMIT 50",
  );
  return new Map(
    caseIds.map((caseId) => [
      caseId,
      (read.all(cycleId, caseId) as Row[]).map((row) => ({
        ...summary(row),
        note: row.note as string | null,
        stepResults: row.step_results === null ? null : (JSON.parse(row.step_results as string) as StepResult[]),
      })),
    ]),
  );
}

const summary = (row: Row): HistorySummary => ({
  status: row.status as ItemStatus,
  executedBy: row.executed_by as string | null,
  executedByName: row.executed_by_name as string | null,
  at: row.at as string,
  defectKey: row.defect_key as string | null,
  revision: row.revision as number | null,
});

/** itemHistory without note and step results (up to 4000 characters and 200 steps a row): a save's answer. */
function historySummaries(db: Db, cycleId: string, caseIds: string[]): Map<string, HistorySummary[]> {
  const read = db.prepare(
    "SELECT status, executed_by, executed_by_name, at, defect_key, revision FROM cycle_item_history WHERE cycle_id = ? AND case_id = ? ORDER BY id DESC LIMIT 50",
  );
  return new Map(caseIds.map((caseId) => [caseId, (read.all(cycleId, caseId) as Row[]).map(summary)]));
}

/** The cycle's items in order; with `caseId`, that item only (empty when it is not in the cycle). */
export function cycleItems(db: Db, cycleId: string, caseId?: string): CycleItem[] {
  const { planId } = getCycle(db, cycleId);
  const frozen = planId !== null && planFrozen(db, planId);
  const rows = db
    .prepare(
      `SELECT i.*, v.data, u.username AS assignee_username, u.name AS assignee_name, b.case_version AS baseline_version FROM cycle_items i
         JOIN case_versions v ON v.case_id = i.case_id AND v.version = i.case_version
         LEFT JOIN users u ON u.id = i.assignee_id
         LEFT JOIN plan_baseline_items b ON b.plan_id = ? AND b.case_id = i.case_id
        WHERE i.cycle_id = ?${caseId === undefined ? "" : " AND i.case_id = ?"} ORDER BY i.seq`,
    )
    .all(...(caseId === undefined ? [planId, cycleId] : [planId, cycleId, caseId])) as Row[];
  return rows.map((row) => {
    const data = JSON.parse(row.data as string);
    const { objective, testData, postconditions, steps } = caseDefaults(data);
    const { caseId: id, ...result } = toItemResult(row);
    return {
      caseId: id,
      seq: row.seq as number,
      caseVersion: row.case_version as number,
      baselineVersion: frozen ? (row.baseline_version as number | null) : null,
      differsFromBaseline: frozen && row.baseline_version !== row.case_version,
      ...result,
      assignee: row.assignee_username ? { username: row.assignee_username as string, name: (row.assignee_name as string) || (row.assignee_username as string) } : null,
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
    const history = db.prepare(
      "INSERT INTO cycle_item_history (cycle_id, case_id, status, executed_by, executed_by_name, at, note, defect_key, step_results, revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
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
      // The reset row names who reset the item; every row keeps the whole save (ADR 0056).
      history.run(cycleId, caseId, result.status as string, actor.executedBy, actor.executedByName, now, note, defectKey, steps, (row.revision as number) + 1);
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
  const history = historySummaries(db, cycleId, saved);
  const rows = db
    .prepare("SELECT * FROM cycle_items WHERE cycle_id = ? AND case_id IN (SELECT value FROM json_each(?))")
    .all(cycleId, JSON.stringify(saved)) as Row[];
  const byCase = new Map(rows.map((row) => [row.case_id as string, row]));
  return { ...getCycle(db, cycleId), saved: saved.map((caseId) => ({ ...toItemResult(byCase.get(caseId)!), history: history.get(caseId)! })) };
}

/** Distinct case ids of a request: 1 to 2000 strings, in request order. */
function caseIdList(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.some((id) => typeof id !== "string")) throw new InputError("caseIds", "invalid");
  const ids = [...new Set(value as string[])];
  if (ids.length > 2000) throw new InputError("caseIds", "too-many");
  return ids;
}

function openCycle(db: Db, cycleId: string): Cycle {
  const cycle = getCycle(db, cycleId);
  if (cycle.status === "closed") throw new InputError("cycle", "cycle-closed");
  return cycle;
}

/**
 * Adds cases to an open cycle at their current version, after the last item, in request order. Cases already in it are
 * skipped; a deprecated one, another project's or the 2000th-plus item refuses the whole request (ADR 0033).
 */
export function addCycleItems(db: Db, cycleId: string, caseIds: unknown): { added: number; skipped: number; cycle: Cycle } {
  const ids = caseIdList(caseIds);
  const result = transaction(db, () => {
    const cycle = openCycle(db, cycleId);
    const json = JSON.stringify(ids);
    const found = new Map(
      (db.prepare("SELECT id, project_id, status, version FROM cases WHERE id IN (SELECT value FROM json_each(?))").all(json) as Row[]).map((row) => [row.id as string, row]),
    );
    if (ids.some((id) => found.get(id)?.project_id !== cycle.projectId)) throw new InputError("caseIds", "invalid");
    // A frozen plan's cycle takes baseline cases only, at their frozen versions, deprecated since or not (TB-075).
    const baseline = cycle.planId ? planForCycle(db, cycle.planId).baseline : null;
    if (baseline && ids.some((id) => !baseline.has(id))) throw new InputError("caseIds", "not-in-baseline");
    const present = new Set(
      (db.prepare("SELECT case_id FROM cycle_items WHERE cycle_id = ? AND case_id IN (SELECT value FROM json_each(?))").all(cycleId, json) as Row[]).map((row) => row.case_id as string),
    );
    const fresh = ids.filter((id) => !present.has(id));
    if (!baseline && fresh.some((id) => found.get(id)!.status === "deprecated")) throw new InputError("caseIds", "case-deprecated");
    const last = db.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(seq), -1) AS last FROM cycle_items WHERE cycle_id = ?").get(cycleId) as { n: number; last: number };
    if (last.n + fresh.length > 2000) throw new InputError("caseIds", "too-many");
    const insert = db.prepare("INSERT INTO cycle_items (cycle_id, case_id, seq, case_version) VALUES (?, ?, ?, ?)");
    fresh.forEach((id, index) => insert.run(cycleId, id, last.last + 1 + index, baseline?.get(id) ?? (found.get(id)!.version as number)));
    audit(db, "cycle.items-add", cycleId, { projectId: cycle.projectId, added: fresh.length, skipped: ids.length - fresh.length });
    return { added: fresh.length, skipped: ids.length - fresh.length };
  });
  return { ...result, cycle: getCycle(db, cycleId) };
}

/**
 * Removes an item that was never run: untested, no history row, no file. Anything else is a result or evidence that
 * must not be lost, so it stays (ConflictError has-result).
 */
export function removeCycleItem(db: Db, cycleId: string, caseId: string) {
  transaction(db, () => {
    const cycle = openCycle(db, cycleId);
    const item = db
      .prepare(
        `SELECT i.status, json_extract(v.data, '$.key') AS case_key FROM cycle_items i
           JOIN case_versions v ON v.case_id = i.case_id AND v.version = i.case_version WHERE i.cycle_id = ? AND i.case_id = ?`,
      )
      .get(cycleId, caseId) as Row | undefined;
    if (!item) throw new NotFoundError("item");
    const used =
      item.status !== "untested" ||
      db.prepare("SELECT 1 FROM cycle_item_history WHERE cycle_id = ? AND case_id = ? LIMIT 1").get(cycleId, caseId) ||
      db.prepare("SELECT 1 FROM artifacts WHERE cycle_id = ? AND case_id = ? LIMIT 1").get(cycleId, caseId);
    if (used) throw new ConflictError("has-result");
    db.prepare("DELETE FROM cycle_items WHERE cycle_id = ? AND case_id = ?").run(cycleId, caseId);
    audit(db, "cycle.items-remove", cycleId, { projectId: cycle.projectId, removed: 1, caseKey: item.case_key as string });
  });
}

/** Sets (username) or clears (null) the assignee of items in an open cycle; hosted only, the route decides (ADR 0033). */
export function assignCycleItems(db: Db, cycleId: string, caseIds: unknown, assignee: unknown): { assigned: number; cycle: Cycle } {
  const ids = caseIdList(caseIds);
  const assigned = transaction(db, () => {
    const cycle = openCycle(db, cycleId);
    const account = assignee === null ? null : assignableUser(db, cycle.projectId, assignee);
    if (assignee !== null && !account) throw new InputError("assignee", "invalid-assignee");
    const json = JSON.stringify(ids);
    const inCycle = (db.prepare("SELECT COUNT(*) AS n FROM cycle_items WHERE cycle_id = ? AND case_id IN (SELECT value FROM json_each(?))").get(cycleId, json) as { n: number }).n;
    if (inCycle !== ids.length) throw new InputError("caseIds", "not-in-cycle");
    db.prepare("UPDATE cycle_items SET assignee_id = ? WHERE cycle_id = ? AND case_id IN (SELECT value FROM json_each(?))").run(account?.id ?? null, cycleId, json);
    audit(db, "cycle.assign", cycleId, { projectId: cycle.projectId, assigned: ids.length, assignee: account?.username ?? null });
    return ids.length;
  });
  return { assigned, cycle: getCycle(db, cycleId) };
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
