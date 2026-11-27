// Plans (TB-075, ADR 0060): a release is a plan with scope, environment, days and a pinned gate rule version. Imports run
// one way: cycles.ts imports this module, never the reverse.
import { randomUUID } from "node:crypto";
import { audit, currentActor } from "./audit.ts";
import type { Db } from "./db.ts";
import { transaction } from "./db.ts";
import { type GateCheck, type GateOverride, type GateRules, gateRules, pinnedGateRules } from "./gate.ts";
import { getProject, NotFoundError } from "./projects.ts";
import { CONTROL, ConflictError, InputError, multilineText, text } from "./validate.ts";

export const MAX_PLANS = 200;
const MAX_KEYS = 200;
const MAX_FOLDERS = 50;
/** The cycle limit: a baseline holds at most as many cases as one cycle can run. */
const MAX_BASELINE = 2000;

/** An external account reads no person's name (ADR 0060). */
export interface PlanReadOptions {
  external?: boolean;
}

export interface BaselineItem {
  caseId: string;
  /** The key at the freeze. */
  key: string;
  /** The frozen version's title. */
  title: string;
  frozenVersion: number;
  currentVersion: number;
  state: "unchanged" | "changed";
}

/** Not frozen: a preview of what a freeze would store now (`count` may exceed the 2000 items listed). */
export interface Baseline {
  frozen: boolean;
  frozenAt: string | null;
  frozenByName: string | null;
  count: number;
  skipped: number;
  items: BaselineItem[];
}

export interface PlanScope {
  caseKeys: string[];
  folders: string[];
}

export interface Plan {
  id: string;
  projectId: string;
  name: string;
  description: string;
  createdAt: string;
  /** Deduplicated and sorted. */
  scope: PlanScope;
  environmentId: string | null;
  /** The environment's current name; the saved one once it is deleted. */
  environmentName: string | null;
  environmentDeleted: boolean;
  startDate: string | null;
  endDate: string | null;
  /** The pinned gate rule version; null means the project's current one when the decision is recorded. */
  exitRuleVersion: number | null;
  exitCriteria: { version: number; rules: GateRules };
  currentRuleVersion: number;
  /** Plus one on every save; a save that sends an older one is refused (409 plan-changed). */
  editCount: number;
  revisionOf: { id: string; name: string } | null;
  baseline: { frozenAt: string; frozenByName: string | null; caseCount: number; skipped: number } | null;
  decision: Decision | null;
}

/** One suite's gate as a release reads it: its newest counted run in the plan's environment, or "no-run". */
export interface Evaluation {
  suiteId: string;
  suite: string;
  /** The run that counted; null with source, target and total when the suite had none. */
  runId: string | null;
  /** "native" (started here), "ingest" (a CI upload) or "legacy". */
  source: "native" | "legacy" | "ingest" | null;
  target: string | null;
  /** Results in the run; a run with none reads "no-run". */
  total: number | null;
  ruleVersion: number;
  checks: GateCheck[];
  quarantined: string[];
  decision: "passed" | "failed" | "overridden" | "no-run";
  /** `byName` is null for external accounts. */
  override: GateOverride | null;
}

export interface CycleSnapshot {
  cycleId: string;
  name: string;
  status: "open" | "closed";
  counts: { untested: number; passed: number; failed: number; blocked: number; skipped: number };
}

/** The go/no-go record (ADR 0060): stored once and never changed; `gatePassed` is derived on read. */
export interface Decision {
  decision: "go" | "no-go";
  reason: string;
  at: string;
  byName: string | null;
  /** True only when every suite's evaluation is "passed": an override or a suite without a run is not a pass. */
  gatePassed: boolean;
  /** The rule version the evaluations used (the pinned one, or the project's current one then). */
  ruleVersion: number;
  /** The project's rule version when the decision was recorded, so a laxer pin shows. */
  currentRuleVersion: number;
  environmentName: string;
  evaluations: Evaluation[];
  cycles: CycleSnapshot[];
}

/** Every suite passed its gate; a project without suites reads true. */
export const gatePassed = (evaluations: Pick<Evaluation, "decision">[]) => evaluations.every((item) => item.decision === "passed");

function toDecision(row: Row, options: PlanReadOptions): Decision {
  const evaluations = (JSON.parse(row.decision_evaluations as string) as Evaluation[]).map((item) =>
    options.external && item.override ? { ...item, override: { ...item.override, byName: null } } : item,
  );
  return {
    decision: row.decision as Decision["decision"],
    reason: row.decision_reason as string,
    at: row.decision_at as string,
    byName: options.external ? null : (row.decision_by as string) || null,
    gatePassed: gatePassed(evaluations),
    ruleVersion: row.decision_rule_version as number,
    currentRuleVersion: row.decision_current_rule_version as number,
    environmentName: row.decision_environment_name as string,
    evaluations,
    cycles: JSON.parse(row.decision_cycles as string) as CycleSnapshot[],
  };
}

type Row = Record<string, string | number | null>;

/** The saved, editable part of a plan. */
interface Fields {
  name: string;
  description: string;
  scope: PlanScope;
  environmentId: string | null;
  environmentName: string | null;
  startDate: string | null;
  endDate: string | null;
  exitRuleVersion: number | null;
}

const EMPTY_SCOPE = (): PlanScope => ({ caseKeys: [], folders: [] });

// The baseline header, the decision and the revised plan's name come with each row, not one read per plan.
const PLAN_SELECT = `SELECT p.*, r.name AS revision_name, b.case_count AS baseline_count, b.skipped AS baseline_skipped, b.by_name AS baseline_by,
         b.at AS baseline_at, d.decision, d.reason AS decision_reason, d.rule_version AS decision_rule_version,
         d.current_rule_version AS decision_current_rule_version, d.environment_name AS decision_environment_name,
         d.evaluations AS decision_evaluations, d.cycles AS decision_cycles, d.by_name AS decision_by, d.at AS decision_at
    FROM plans p LEFT JOIN plans r ON r.id = p.revision_of LEFT JOIN plan_baselines b ON b.plan_id = p.id LEFT JOIN plan_decisions d ON d.plan_id = p.id`;

function toPlans(db: Db, projectId: string, rows: Row[], options: PlanReadOptions = {}): Plan[] {
  // One read of the environments and of the rules for the whole list, not one per plan.
  const environments = new Map((db.prepare("SELECT id, name FROM environments WHERE project_id = ?").all(projectId) as Array<{ id: string; name: string }>).map((row) => [row.id, row.name]));
  const current = gateRules(db, projectId);
  const pinned = new Map<number, GateRules>();
  return rows.map((row) => {
    const version = row.exit_rule_version as number | null;
    if (version !== null && !pinned.has(version)) pinned.set(version, pinnedGateRules(db, projectId, version).rules);
    const environmentId = row.environment_id as string | null;
    return {
      id: row.id as string,
      projectId: row.project_id as string,
      name: row.name as string,
      description: row.description as string,
      createdAt: row.created_at as string,
      scope: JSON.parse(row.scope as string) as PlanScope,
      environmentId,
      environmentName: environmentId === null ? null : (environments.get(environmentId) ?? (row.environment_name as string | null)),
      environmentDeleted: environmentId !== null && !environments.has(environmentId),
      startDate: row.start_date as string | null,
      endDate: row.end_date as string | null,
      exitRuleVersion: version,
      exitCriteria: version === null ? { version: current.version, rules: current.rules } : { version, rules: pinned.get(version)! },
      currentRuleVersion: current.version,
      editCount: row.edit_count as number,
      // Null once the original is deleted.
      revisionOf: row.revision_name === null ? null : { id: row.revision_of as string, name: row.revision_name as string },
      baseline:
        row.baseline_at === null
          ? null
          : {
              frozenAt: row.baseline_at as string,
              frozenByName: options.external ? null : (row.baseline_by as string) || null,
              caseCount: row.baseline_count as number,
              skipped: row.baseline_skipped as number,
            },
      decision: row.decision_at === null ? null : toDecision(row, options),
    };
  });
}

// shortcut: each plan carries its decision's full evaluations (at most 200 plans, one per suite each); upgrade to a summary
// in the list and the evaluations on GET plans/:id when projects with many suites make the list heavy.
export function listPlans(db: Db, projectId: string, options: PlanReadOptions = {}): Plan[] {
  getProject(db, projectId);
  return toPlans(db, projectId, db.prepare(PLAN_SELECT + " WHERE p.project_id = ? ORDER BY p.created_at DESC").all(projectId) as Row[], options);
}

export function getPlan(db: Db, id: string, options: PlanReadOptions = {}): Plan {
  const row = db.prepare(PLAN_SELECT + " WHERE p.id = ?").get(id) as Row | undefined;
  if (!row) throw new NotFoundError("plan");
  return toPlans(db, row.project_id as string, [row], options)[0]!;
}

/** True when the plan exists and belongs to the project. */
export function planInProject(db: Db, projectId: string, planId: string): boolean {
  return db.prepare("SELECT 1 FROM plans WHERE id = ? AND project_id = ?").get(planId, projectId) !== undefined;
}

const invalid = (field: string) => new InputError(field, "invalid");

/** Shape and size only: no lookup, so an oversized request is refused before any read. */
function parseScope(value: unknown): PlanScope {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid("scope");
  const { caseKeys = [], folders = [] } = value as Record<string, unknown>;
  if (!Array.isArray(caseKeys) || !Array.isArray(folders)) throw invalid("scope");
  if (caseKeys.length > MAX_KEYS || folders.length > MAX_FOLDERS) throw new InputError("scope", "too-many");
  const clean = (list: unknown[], max: number) => [
    ...new Set(
      list.map((item) => {
        const value = typeof item === "string" ? item.trim() : "";
        if (!value || value.length > max || CONTROL.test(value)) throw invalid("scope");
        return value;
      }),
    ),
  ].sort();
  return { caseKeys: clean(caseKeys, 60), folders: clean(folders, 120) };
}

/** A real calendar day, `YYYY-MM-DD`. */
function day(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw invalid(field);
  const parsed = new Date(value + "T00:00:00Z");
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) throw invalid(field);
  return value;
}

/**
 * The fields a request leaves as they are, and the new value of those it sends. A value that equals the stored one is not
 * looked up again, so a form that re-sends a case key or environment deleted since still saves. `current` is null on create.
 */
function resolveFields(db: Db, projectId: string, input: Record<string, unknown>, current: Fields | null): Fields {
  const keep = current ?? { name: "", description: "", scope: EMPTY_SCOPE(), environmentId: null, environmentName: null, startDate: null, endDate: null, exitRuleVersion: null };
  const fields: Fields = { ...keep };
  if (input.name !== undefined || !current) fields.name = text(input.name, "name", 80);
  if (input.description !== undefined || !current) fields.description = multilineText(input.description, "description", 1000, false);

  if (input.scope !== undefined) {
    const scope = parseScope(input.scope);
    const added = scope.caseKeys.filter((key) => !keep.scope.caseKeys.includes(key));
    if (added.length) {
      const found = db.prepare(`SELECT key FROM cases WHERE project_id = ? AND key IN (${added.map(() => "?").join(",")})`).all(projectId, ...added);
      if (found.length !== added.length) throw new InputError("scope", "unknown-case");
    }
    fields.scope = scope;
  }

  const environmentId = input.environmentId;
  if (environmentId === null) (fields.environmentId = null), (fields.environmentName = null);
  else if (environmentId !== undefined && environmentId !== keep.environmentId) {
    const row = typeof environmentId === "string" ? (db.prepare("SELECT name, project_id FROM environments WHERE id = ?").get(environmentId) as Row | undefined) : undefined;
    if (!row || row.project_id !== projectId) throw invalid("environmentId");
    (fields.environmentId = environmentId as string), (fields.environmentName = row.name as string);
  }

  const version = input.exitRuleVersion;
  if (version === null) fields.exitRuleVersion = null;
  else if (version !== undefined && version !== keep.exitRuleVersion) {
    if (!Number.isSafeInteger(version) || (version as number) < 0 || (version as number) > gateRules(db, projectId).version) throw invalid("exitRuleVersion");
    fields.exitRuleVersion = version as number;
  }

  if (input.startDate !== undefined) fields.startDate = day(input.startDate, "startDate");
  if (input.endDate !== undefined) fields.endDate = day(input.endDate, "endDate");
  // The merged days, so a save that moves only one of them is checked against the stored other.
  if (fields.startDate && fields.endDate && fields.endDate < fields.startDate) throw invalid("endDate");
  return fields;
}

const uniqueName = (error: unknown) => {
  if (error instanceof Error && /UNIQUE constraint/.test(error.message)) throw new InputError("name", "taken");
  throw error;
};

export function createPlan(db: Db, projectId: string, input: Record<string, unknown>): Plan {
  getProject(db, projectId);
  const fields = resolveFields(db, projectId, input, null);
  const id = randomUUID();
  transaction(db, () => {
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM plans WHERE project_id = ?").get(projectId) as { n: number };
    if (n >= MAX_PLANS) throw new InputError("plans", "too-many");
    try {
      db.prepare(
        "INSERT INTO plans (id, project_id, name, description, created_at, scope, environment_id, environment_name, start_date, end_date, exit_rule_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(id, projectId, fields.name, fields.description, new Date().toISOString(), JSON.stringify(fields.scope), fields.environmentId, fields.environmentName, fields.startDate, fields.endDate, fields.exitRuleVersion);
    } catch (error) {
      uniqueName(error);
    }
    audit(db, "plan.create", id, { projectId, name: fields.name });
  });
  return getPlan(db, id);
}

/** A save names the edit counter it read; a plan saved since gives 409 plan-changed and nothing is stored. */
export function updatePlan(db: Db, id: string, input: Record<string, unknown>): Plan {
  const editCount = input.editCount;
  if (typeof editCount !== "number" || !Number.isSafeInteger(editCount) || editCount < 0) throw invalid("editCount");
  transaction(db, () => {
    const row = db.prepare("SELECT * FROM plans WHERE id = ?").get(id) as Row | undefined;
    if (!row) throw new NotFoundError("plan");
    const projectId = row.project_id as string;
    // A decided release is a record: its start day chose the runs that counted, so no field changes any more.
    if (planDecided(db, id)) throw new ConflictError("plan-decided");
    // A baseline locks what it was frozen from; the same value re-sent by a form is not a change.
    const locked =
      (input.scope !== undefined && JSON.stringify(parseScope(input.scope)) !== row.scope) ||
      (input.environmentId !== undefined && input.environmentId !== row.environment_id) ||
      (input.exitRuleVersion !== undefined && input.exitRuleVersion !== row.exit_rule_version);
    if (locked && planFrozen(db, id)) throw new ConflictError("baseline-frozen");
    const fields = resolveFields(db, projectId, input, {
      name: row.name as string,
      description: row.description as string,
      scope: JSON.parse(row.scope as string) as PlanScope,
      environmentId: row.environment_id as string | null,
      environmentName: row.environment_name as string | null,
      startDate: row.start_date as string | null,
      endDate: row.end_date as string | null,
      exitRuleVersion: row.exit_rule_version as number | null,
    });
    try {
      const changed = db
        .prepare(
          "UPDATE plans SET name = ?, description = ?, scope = ?, environment_id = ?, environment_name = ?, start_date = ?, end_date = ?, exit_rule_version = ?, edit_count = edit_count + 1 WHERE id = ? AND edit_count = ?",
        )
        .run(fields.name, fields.description, JSON.stringify(fields.scope), fields.environmentId, fields.environmentName, fields.startDate, fields.endDate, fields.exitRuleVersion, id, editCount);
      if (!changed.changes) throw new ConflictError("plan-changed");
    } catch (error) {
      if (error instanceof ConflictError) throw error;
      uniqueName(error);
    }
    audit(db, "plan.update", id, { projectId });
  });
  return getPlan(db, id);
}

/** True when the plan has a baseline (ADR 0060: frozen is the header row, not a flag). */
export const planFrozen = (db: Db, planId: string) => db.prepare("SELECT 1 FROM plan_baselines WHERE plan_id = ?").get(planId) !== undefined;

const planRow = (db: Db, id: string) => {
  const row = db.prepare("SELECT project_id, name, scope FROM plans WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new NotFoundError("plan");
  return row;
};

type Resolved = { id: string; key: string; title: string; version: number };

/**
 * The project's cases a freeze would store now: those named by a stored key (their current key) or in a stored folder, once
 * each, ready only. `skipped` counts each stored key that names no case (deleted or re-keyed) and each matched case not ready.
 */
function resolveScope(db: Db, projectId: string, scope: PlanScope): { items: Resolved[]; skipped: number } {
  const rows = db
    .prepare(
      `SELECT id, key, title, status, version FROM cases
        WHERE project_id = ? AND (key IN (SELECT value FROM json_each(?)) OR folder IN (SELECT value FROM json_each(?))) ORDER BY key`,
    )
    .all(projectId, JSON.stringify(scope.caseKeys), JSON.stringify(scope.folders)) as Row[];
  const keys = new Set(rows.map((row) => row.key));
  const items = rows.filter((row) => row.status === "ready").map((row) => ({ id: row.id as string, key: row.key as string, title: row.title as string, version: row.version as number }));
  return { items, skipped: scope.caseKeys.filter((key) => !keys.has(key)).length + rows.length - items.length };
}

/** The stored baseline with each case's current version, or, before the freeze, a preview from the saved scope. */
export function planBaseline(db: Db, planId: string, options: PlanReadOptions = {}): Baseline {
  const plan = planRow(db, planId);
  const header = db.prepare("SELECT case_count, skipped, by_name, at FROM plan_baselines WHERE plan_id = ?").get(planId) as Row | undefined;
  if (!header) {
    const { items, skipped } = resolveScope(db, plan.project_id as string, JSON.parse(plan.scope as string) as PlanScope);
    return {
      frozen: false,
      frozenAt: null,
      frozenByName: null,
      count: items.length,
      skipped,
      items: items.slice(0, MAX_BASELINE).map((item) => ({ caseId: item.id, key: item.key, title: item.title, frozenVersion: item.version, currentVersion: item.version, state: "unchanged" })),
    };
  }
  const items = (
    db
      .prepare(
        `SELECT i.case_id, i.case_key, i.case_version, c.version AS current_version, json_extract(v.data, '$.title') AS title FROM plan_baseline_items i
           JOIN cases c ON c.id = i.case_id
           LEFT JOIN case_versions v ON v.case_id = i.case_id AND v.version = i.case_version
          WHERE i.plan_id = ? ORDER BY i.case_key`,
      )
      .all(planId) as Row[]
  ).map(
    (row): BaselineItem => ({
      caseId: row.case_id as string,
      key: row.case_key as string,
      title: (row.title as string | null) ?? "",
      frozenVersion: row.case_version as number,
      currentVersion: row.current_version as number,
      state: (row.current_version as number) > (row.case_version as number) ? "changed" : "unchanged",
    }),
  );
  return {
    frozen: true,
    frozenAt: header.at as string,
    frozenByName: options.external ? null : (header.by_name as string) || null,
    count: header.case_count as number,
    skipped: header.skipped as number,
    items,
  };
}

/** Stores the ready cases of the saved scope at their current versions, once per plan and never changed (ADR 0060). */
export function freezePlan(db: Db, planId: string, options: PlanReadOptions = {}): Baseline {
  return transaction(db, () => {
    const plan = planRow(db, planId);
    if (planFrozen(db, planId)) throw new ConflictError("already-frozen");
    const projectId = plan.project_id as string;
    const { items, skipped } = resolveScope(db, projectId, JSON.parse(plan.scope as string) as PlanScope);
    if (!items.length) throw new InputError("scope", "no-cases");
    if (items.length > MAX_BASELINE) throw new InputError("scope", "too-many");
    const actor = currentActor();
    try {
      db.prepare("INSERT INTO plan_baselines (plan_id, case_count, skipped, by_id, by_name, at) VALUES (?, ?, ?, ?, ?, ?)").run(
        planId,
        items.length,
        skipped,
        actor.id,
        actor.name,
        new Date().toISOString(),
      );
    } catch (error) {
      // Another freeze got there first (the primary key on plan_id).
      if (error instanceof Error && /UNIQUE constraint/.test(error.message)) throw new ConflictError("already-frozen");
      throw error;
    }
    const insert = db.prepare("INSERT INTO plan_baseline_items (plan_id, case_id, case_key, case_version) VALUES (?, ?, ?, ?)");
    for (const item of items) insert.run(planId, item.id, item.key, item.version);
    // IDs and the count only: no name or free text.
    audit(db, "plan.freeze", planId, { projectId, planId, cases: items.length });
    return planBaseline(db, planId, options);
  });
}

/**
 * A new plan from a frozen one: same scope, environment (saved id and name) and exit criteria, not frozen, named
 * `<name> (revision n)` with the smallest free n. The original is not changed.
 */
export function revisePlan(db: Db, planId: string, options: PlanReadOptions = {}): Plan {
  const id = randomUUID();
  transaction(db, () => {
    const source = planRow(db, planId);
    if (!planFrozen(db, planId)) throw new ConflictError("not-frozen");
    const projectId = source.project_id as string;
    const names = new Set((db.prepare("SELECT name FROM plans WHERE project_id = ?").all(projectId) as Row[]).map((row) => row.name));
    if (names.size >= MAX_PLANS) throw new InputError("plans", "too-many");
    const base = (source.name as string).replace(/ \(revision \d+\)$/, "");
    // Bounded: fewer than MAX_PLANS names exist, so one of the first MAX_PLANS numbers is free.
    let name = "";
    for (let n = 1; !name || names.has(name); n++) {
      const suffix = ` (revision ${n})`;
      // Whole code points only (no broken surrogate pair), within the 80 UTF-16 units `text` checks, then no trailing space.
      let head = "";
      for (const char of base) {
        if (head.length + char.length > 80 - suffix.length) break;
        head += char;
      }
      name = head.trimEnd() + suffix;
    }
    try {
      db.prepare(
        `INSERT INTO plans (id, project_id, name, description, created_at, scope, environment_id, environment_name, exit_rule_version, revision_of)
         SELECT ?, project_id, ?, '', ?, scope, environment_id, environment_name, exit_rule_version, id FROM plans WHERE id = ?`,
      ).run(id, name, new Date().toISOString(), planId);
    } catch (error) {
      uniqueName(error);
    }
    audit(db, "plan.revise", id, { projectId, planId: id, revisionOf: planId });
  });
  return getPlan(db, id, options);
}

/** What a new cycle of the plan takes: its environment while it exists and, once frozen, the baseline's case versions. */
export function planForCycle(db: Db, planId: string): { environmentId: string | null; baseline: Map<string, number> | null } {
  const row = db
    .prepare("SELECT e.id AS environment_id, b.plan_id AS frozen FROM plans p LEFT JOIN environments e ON e.id = p.environment_id LEFT JOIN plan_baselines b ON b.plan_id = p.id WHERE p.id = ?")
    .get(planId) as Row | undefined;
  const baseline = row?.frozen
    ? new Map((db.prepare("SELECT case_id, case_version FROM plan_baseline_items WHERE plan_id = ?").all(planId) as Row[]).map((item) => [item.case_id as string, item.case_version as number]))
    : null;
  return { environmentId: (row?.environment_id as string | null) ?? null, baseline };
}

/** True when the plan has a go/no-go record (ADR 0060). */
export const planDecided = (db: Db, planId: string) => db.prepare("SELECT 1 FROM plan_decisions WHERE plan_id = ?").get(planId) !== undefined;

/** A decided plan stays: its record is the release's evidence (409 plan-decided). Project deletion still removes it. */
export function deletePlan(db: Db, id: string) {
  transaction(db, () => {
    const row = db.prepare("SELECT project_id, name FROM plans WHERE id = ?").get(id) as Row | undefined;
    if (!row) throw new NotFoundError("plan");
    if (planDecided(db, id)) throw new ConflictError("plan-decided");
    db.prepare("DELETE FROM plans WHERE id = ?").run(id);
    audit(db, "plan.delete", id, { projectId: row.project_id as string, name: row.name as string });
  });
}
