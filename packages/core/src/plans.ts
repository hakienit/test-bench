// Plans (TB-075, ADR 0060): a release is a plan with scope, environment, days and a pinned gate rule version. Imports run
// one way: cycles.ts imports this module, never the reverse.
import { randomUUID } from "node:crypto";
import { audit } from "./audit.ts";
import type { Db } from "./db.ts";
import { transaction } from "./db.ts";
import { DEFAULT_GATE_RULES, type GateRules, gateRuleVersion, gateRules } from "./gate.ts";
import { getProject, NotFoundError } from "./projects.ts";
import { CONTROL, ConflictError, InputError, multilineText, text } from "./validate.ts";

export const MAX_PLANS = 200;
const MAX_KEYS = 200;
const MAX_FOLDERS = 50;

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
  decision: null;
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

function toPlans(db: Db, projectId: string, rows: Row[]): Plan[] {
  // One read of the environments and of the rules for the whole list, not one per plan.
  const environments = new Map((db.prepare("SELECT id, name FROM environments WHERE project_id = ?").all(projectId) as Array<{ id: string; name: string }>).map((row) => [row.id, row.name]));
  const current = gateRules(db, projectId);
  const pinned = new Map<number, GateRules>();
  return rows.map((row) => {
    const version = row.exit_rule_version as number | null;
    if (version !== null && !pinned.has(version)) pinned.set(version, gateRuleVersion(db, projectId, version)?.rules ?? { ...DEFAULT_GATE_RULES });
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
      revisionOf: null,
      baseline: null,
      decision: null,
    };
  });
}

export function listPlans(db: Db, projectId: string): Plan[] {
  getProject(db, projectId);
  return toPlans(db, projectId, db.prepare("SELECT * FROM plans WHERE project_id = ? ORDER BY created_at DESC").all(projectId) as Row[]);
}

export function getPlan(db: Db, id: string): Plan {
  const row = db.prepare("SELECT * FROM plans WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new NotFoundError("plan");
  return toPlans(db, row.project_id as string, [row])[0]!;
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

export function deletePlan(db: Db, id: string) {
  const row = db.prepare("SELECT project_id, name FROM plans WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new NotFoundError("plan");
  db.prepare("DELETE FROM plans WHERE id = ?").run(id);
  audit(db, "plan.delete", id, { projectId: row.project_id as string, name: row.name as string });
}
