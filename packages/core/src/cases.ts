import { randomUUID } from "node:crypto";
import { audit } from "./audit.ts";
import type { Db } from "./db.ts";
import { getMeta, transaction } from "./db.ts";
import { getProject, NotFoundError } from "./projects.ts";
import { deleteRequirementRow } from "./proposals.ts";
import { ConflictError, httpUrl, InputError, multilineText, text } from "./validate.ts";

export const CATEGORIES = ["functional", "authentication", "authorization", "security", "accessibility", "performance", "visual", "regression"];
export const PRIORITIES = ["blocker", "critical", "high", "medium", "low"];
export const CASE_STATUSES = ["draft", "ready", "deprecated"];
export const EXECUTION_TYPES = ["manual", "automation_candidate", "automated"] as const;
export type ExecutionType = (typeof EXECUTION_TYPES)[number];
// Same IDs the reporters derive from test titles, so a manual case and its automation share a key.
export const CASE_KEY = /^(?:[A-Z]{1,8}\d{2}[a-z]?|[A-Z][A-Z0-9]{0,9}(?:-[A-Z0-9]{1,12}){1,2})$/;

/** A step as stored: `data` only when not empty, so old rows and snapshots keep their JSON (ADR 0028). */
export interface Step {
  action: string;
  expected: string;
  data?: string;
}

/** A step as read: `number` is its position in the version, from 1; never stored. */
export interface NumberedStep {
  number: number;
  action: string;
  expected: string;
  data: string;
}

/** Case metadata outside versioned content (ADR 0029); external accounts never receive it. */
export interface AutomationLink {
  specFile: string;
  testTitle: string;
  commit: string | null;
  forVersion: number;
}

export interface TestCase {
  id: string;
  projectId: string;
  key: string;
  title: string;
  folder: string;
  category: string;
  priority: string;
  /** Who looks after the case; free text, empty when nobody was named. */
  owner: string;
  preconditions: string[];
  steps: NumberedStep[];
  tags: string[];
  status: string;
  source: "manual" | "import" | "ai";
  version: number;
  requirementKeys: string[];
  createdAt: string;
  updatedAt: string;
  /** Tester name of the last change (TB-032); "" when unknown and on hosted instances. */
  updatedBy: string;
  objective: string;
  testData: string[];
  postconditions: string[];
  riskKeys: string[];
  executionType: ExecutionType;
  estimateMinutes: number | null;
  automation: AutomationLink | null;
}

/** A version snapshot as read: the case's content then, with defaults and numbered steps; never the automation link. */
export type CaseVersion = Omit<TestCase, "id" | "projectId" | "automation"> & { author: string };

export interface Requirement {
  id: string;
  projectId: string;
  key: string;
  title: string;
  url: string | null;
  /** TB-058: the document it was loaded from (null when typed in), that document's name ("" when none), its section anchor and the length of its text. */
  documentId: string | null;
  source: string;
  anchor: string;
  textLength: number;
  /** TB-058d: the document version that last changed its text (null without a document) and when a version removed it. */
  documentVersion: number | null;
  removedAt: string | null;
}

type Row = Record<string, string | number | null>;

const REQUIREMENT_KEYS = "SELECT cr.case_id, r.key FROM case_requirements cr JOIN requirements r ON r.id = cr.requirement_id";

/** Template v2 fields with their defaults and numbered steps, for a case row, a version snapshot or a cycle item (older ones lack them). */
export function caseDefaults(data: Record<string, unknown>) {
  return {
    objective: (data.objective as string | undefined) ?? "",
    testData: (data.testData as string[] | undefined) ?? [],
    postconditions: (data.postconditions as string[] | undefined) ?? [],
    riskKeys: (data.riskKeys as string[] | undefined) ?? [],
    executionType: (data.executionType as ExecutionType | undefined) ?? "manual",
    estimateMinutes: (data.estimateMinutes as number | null | undefined) ?? null,
    steps: ((data.steps ?? []) as Step[]).map((step, index): NumberedStep => ({ number: index + 1, action: step.action, expected: step.expected, data: step.data ?? "" })),
  };
}

const storedSteps = (steps: Step[]): Step[] => steps.map(({ action, expected, data }) => (data ? { action, expected, data } : { action, expected }));
/** Values for objective, test_data, postconditions, risk_keys, execution_type, estimate_minutes, automation, in that order. */
const templateValues = (value: Omit<ReturnType<typeof caseFields>, "automation">, automation: AutomationLink | null) => [
  value.objective,
  JSON.stringify(value.testData),
  JSON.stringify(value.postconditions),
  JSON.stringify(value.riskKeys),
  value.executionType,
  value.estimateMinutes,
  automation && JSON.stringify(automation),
];
// Read-only handles (MCP) may open a database without the template v2 columns.
const json = (value: string | number | null | undefined) => (typeof value === "string" ? JSON.parse(value) : undefined);

function toCase(row: Row, keys: string[]): TestCase {
  return {
    id: row.id as string,
    projectId: row.project_id as string,
    key: row.key as string,
    title: row.title as string,
    folder: row.folder as string,
    category: row.category as string,
    priority: row.priority as string,
    owner: (row.owner as string | null) ?? "",
    preconditions: JSON.parse(row.preconditions as string),
    tags: JSON.parse(row.tags as string),
    status: row.status as string,
    source: row.source as TestCase["source"],
    version: row.version as number,
    requirementKeys: keys,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    updatedBy: (row.updated_by as string | null) ?? "",
    ...caseDefaults({
      objective: row.objective ?? undefined,
      testData: json(row.test_data),
      postconditions: json(row.postconditions),
      riskKeys: json(row.risk_keys),
      executionType: row.execution_type ?? undefined,
      estimateMinutes: row.estimate_minutes,
      steps: JSON.parse(row.steps as string),
    }),
    automation: json(row.automation) ?? null,
  };
}

/** `required` false drops empty items instead of refusing them (the template v2 lists). */
function list(value: unknown, field: string, max: number, itemMax: number, required = true): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) throw new InputError(field, "invalid");
  return value.map((item) => text(item, field, itemMax, required)).filter(Boolean);
}

/** The link as sent; `forVersion` stays undefined when omitted, createCase/updateCase set it to the saved version. */
function automationLink(value: unknown) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new InputError("automation", "invalid");
  const link = value as Record<string, unknown>;
  const specFile = text(link.specFile ?? "", "automation", 300, false);
  const testTitle = text(link.testTitle ?? "", "automation", 300, false);
  if (!specFile || !testTitle) throw new InputError("automation", "automation-link-required");
  const commit = link.commit === undefined || link.commit === null || link.commit === "" ? null : link.commit;
  if (commit !== null && (typeof commit !== "string" || !/^[0-9a-fA-F]{7,40}$/.test(commit))) throw new InputError("automation", "invalid");
  const forVersion = link.forVersion ?? undefined;
  if (forVersion !== undefined && !(Number.isInteger(forVersion) && (forVersion as number) >= 1)) throw new InputError("automation", "invalid");
  return { specFile, testTitle, commit: commit as string | null, forVersion: forVersion as number | undefined };
}

/**
 * Fills an omitted `forVersion` with the version being saved; a link written for a later version is refused, unless it is the
 * one already stored (`kept`: a synced link may be ahead of this install, ADR 0029) or `clamp` lowers it (import).
 */
function pinLink(link: ReturnType<typeof automationLink>, version: number, kept?: number, clamp = false): AutomationLink | null {
  if (!link) return null;
  let forVersion = link.forVersion ?? version;
  if (forVersion > version && forVersion !== kept) {
    if (!clamp) throw new InputError("automation", "invalid");
    forVersion = version;
  }
  return { ...link, forVersion };
}

/**
 * The cases API's validation, shared with the shared-folder sync (same field and code per error). `snapshot`: a version's
 * content, which never holds the link (ADR 0029): any link is dropped and "automated" needs none.
 */
export function caseFields(input: Record<string, unknown>, options: { snapshot?: boolean } = {}) {
  const key = text(input.key, "key", 40);
  if (!CASE_KEY.test(key)) throw new InputError("key", "invalid-case-key");
  const category = text(input.category ?? "functional", "category", 30).toLowerCase();
  if (!CATEGORIES.includes(category)) throw new InputError("category", "invalid");
  const priority = text(input.priority ?? "medium", "priority", 20).toLowerCase();
  if (!PRIORITIES.includes(priority)) throw new InputError("priority", "invalid");
  const status = text(input.status ?? "ready", "status", 20);
  if (!CASE_STATUSES.includes(status)) throw new InputError("status", "invalid");
  const steps = input.steps ?? [];
  if (!Array.isArray(steps) || steps.length > 100) throw new InputError("steps", "invalid");
  const executionType = (input.executionType ?? "manual") as ExecutionType;
  if (!EXECUTION_TYPES.includes(executionType)) throw new InputError("executionType", "invalid");
  const estimateMinutes = input.estimateMinutes ?? null;
  if (estimateMinutes !== null && !(Number.isInteger(estimateMinutes) && (estimateMinutes as number) >= 1 && (estimateMinutes as number) <= 1440))
    throw new InputError("estimateMinutes", "invalid");
  const automation = options.snapshot ? null : automationLink(input.automation);
  if (executionType === "automated" && !automation && !options.snapshot) throw new InputError("automation", "automation-link-required");
  return {
    key,
    title: text(input.title, "title", 300),
    folder: text(input.folder ?? "", "folder", 120, false),
    category,
    priority,
    owner: text(input.owner ?? "", "owner", 80, false),
    preconditions: list(input.preconditions, "preconditions", 100, 2000),
    steps: storedSteps(
      steps.map((step: Record<string, unknown>) => ({
        action: text(step?.action, "steps", 2000),
        expected: text(step?.expected, "steps", 2000),
        data: text(step?.data ?? "", "steps", 2000, false),
      })),
    ),
    tags: list(input.tags, "tags", 50, 60),
    status,
    requirementKeys: list(input.requirementKeys, "requirementKeys", 50, 60),
    objective: multilineText(input.objective ?? "", "objective", 1000, false),
    testData: list(input.testData, "testData", 100, 2000, false),
    postconditions: list(input.postconditions, "postconditions", 100, 2000, false),
    riskKeys: list(input.riskKeys, "riskKeys", 50, 60, false),
    executionType,
    estimateMinutes: estimateMinutes as number | null,
    automation,
  };
}

export function linkRequirements(db: Db, projectId: string, caseId: string, keys: string[]) {
  db.prepare("DELETE FROM case_requirements WHERE case_id = ?").run(caseId);
  for (const key of keys) {
    const requirement = db.prepare("SELECT id FROM requirements WHERE project_id = ? AND key = ?").get(projectId, key) as
      | { id: string }
      | undefined;
    if (!requirement) throw new InputError("requirementKeys", "unknown-requirement");
    db.prepare("INSERT INTO case_requirements (case_id, requirement_id) VALUES (?, ?)").run(caseId, requirement.id);
  }
}

function snapshot(db: Db, id: string) {
  const current = getCase(db, id);
  // The link is metadata (ADR 0029) and step numbers are positions: neither is stored in a version.
  const { id: _id, projectId: _p, createdAt: _c, automation: _a, ...data } = current;
  db.prepare("INSERT OR REPLACE INTO case_versions (case_id, version, data, created_at, author) VALUES (?, ?, ?, ?, ?)").run(
    id,
    current.version,
    JSON.stringify({ ...data, steps: storedSteps(data.steps) }),
    current.updatedAt,
    current.updatedBy,
  );
}

/** The per-install tester name (TB-032); "" when none is stored. */
const testerName = (db: Db) => getMeta(db, "tester_name") ?? "";

export function listCases(
  db: Db,
  projectId: string,
  filters: { search?: string; folder?: string; status?: string; priority?: string; tag?: string; executionType?: string } = {},
): TestCase[] {
  getProject(db, projectId);
  const where = ["project_id = ?"];
  const values: string[] = [projectId];
  if (filters.folder) (where.push("folder = ?"), values.push(filters.folder));
  if (filters.status) (where.push("status = ?"), values.push(filters.status));
  if (filters.priority) (where.push("priority = ?"), values.push(filters.priority));
  if (filters.executionType) (where.push("execution_type = ?"), values.push(filters.executionType));
  if (filters.tag) (where.push("EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)"), values.push(filters.tag));
  if (filters.search) {
    const like = "%" + filters.search.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
    where.push("(key LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\')");
    values.push(like, like);
  }
  const rows = db.prepare("SELECT * FROM cases WHERE " + where.join(" AND ") + " ORDER BY folder, key").all(...values) as Row[];
  // One query for every listed case's requirement keys, not one per row.
  const keys = new Map<string, string[]>();
  for (const { case_id, key } of db
    .prepare(REQUIREMENT_KEYS + " WHERE cr.case_id IN (SELECT id FROM cases WHERE " + where.join(" AND ") + ") ORDER BY r.key")
    .all(...values) as Array<{ case_id: string; key: string }>)
    keys.set(case_id, [...(keys.get(case_id) ?? []), key]);
  return rows.map((row) => toCase(row, keys.get(row.id as string) ?? []));
}

export function getCase(db: Db, id: string): TestCase {
  const row = db.prepare("SELECT * FROM cases WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new NotFoundError("case");
  const keys = db.prepare(REQUIREMENT_KEYS + " WHERE cr.case_id = ? ORDER BY r.key").all(id) as Array<{ key: string }>;
  return toCase(row, keys.map((item) => item.key));
}

export function createCase(db: Db, projectId: string, input: Record<string, unknown>, source: TestCase["source"] = "manual"): TestCase {
  getProject(db, projectId);
  const value = caseFields(input);
  const automation = pinLink(value.automation, 1);
  const id = randomUUID();
  const now = new Date().toISOString();
  transaction(db, () => {
    try {
      db.prepare(
        "INSERT INTO cases (id, share_id, updated_by, project_id, key, title, folder, category, priority, owner, preconditions, steps, tags, status, source, version, created_at, updated_at, objective, test_data, postconditions, risk_keys, execution_type, estimate_minutes, automation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        id,
        id,
        testerName(db),
        projectId,
        value.key,
        value.title,
        value.folder,
        value.category,
        value.priority,
        value.owner,
        JSON.stringify(value.preconditions),
        JSON.stringify(value.steps),
        JSON.stringify(value.tags),
        value.status,
        source,
        now,
        now,
        ...templateValues(value, automation),
      );
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint/.test(error.message)) throw new InputError("key", "taken");
      throw error;
    }
    linkRequirements(db, projectId, id, value.requirementKeys);
    snapshot(db, id);
  });
  audit(db, "case.create", id, { projectId, key: value.key, source });
  return getCase(db, id);
}

/** Saves a new version when anything changed; earlier versions stay readable. */
export function updateCase(db: Db, id: string, input: Record<string, unknown>, options: { clampLink?: boolean } = {}): TestCase {
  const current = getCase(db, id);
  // Both sides through the same rules, so a form resending defaults or numbered steps makes no version (ADR 0028).
  const { automation: _before, ...before } = caseFields(current as unknown as Record<string, unknown>);
  const { automation: sent, ...value } = caseFields({ ...current, ...input });
  const changed = JSON.stringify(value) !== JSON.stringify(before);
  const version = current.version + (changed ? 1 : 0);
  const automation = pinLink(sent, version, current.automation?.forVersion, options.clampLink);
  const linkChanged = JSON.stringify(automation) !== JSON.stringify(current.automation);
  if (!changed && !linkChanged) return current;
  if (!changed) {
    // Metadata only (ADR 0029): no version, no snapshot, updatedAt and updatedBy unchanged.
    db.prepare("UPDATE cases SET automation = ? WHERE id = ?").run(automation && JSON.stringify(automation), id);
    audit(db, "case.automation", id, { projectId: current.projectId, key: current.key, version, linked: !!automation });
    return getCase(db, id);
  }
  transaction(db, () => {
    try {
      db.prepare(
        "UPDATE cases SET key = ?, title = ?, folder = ?, category = ?, priority = ?, owner = ?, preconditions = ?, steps = ?, tags = ?, status = ?, version = version + 1, updated_at = ?, updated_by = ?, objective = ?, test_data = ?, postconditions = ?, risk_keys = ?, execution_type = ?, estimate_minutes = ?, automation = ? WHERE id = ?",
      ).run(
        value.key,
        value.title,
        value.folder,
        value.category,
        value.priority,
        value.owner,
        JSON.stringify(value.preconditions),
        JSON.stringify(value.steps),
        JSON.stringify(value.tags),
        value.status,
        new Date().toISOString(),
        testerName(db),
        ...templateValues(value, automation),
        id,
      );
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint/.test(error.message)) throw new InputError("key", "taken");
      throw error;
    }
    linkRequirements(db, current.projectId, id, value.requirementKeys);
    snapshot(db, id);
    // TB-058d: a new version is the review of a changed requirement (ADR 0051).
    db.prepare("DELETE FROM case_review_flags WHERE case_id = ?").run(id);
  });
  audit(db, "case.update", id, { projectId: current.projectId, key: value.key, version });
  if (linkChanged) audit(db, "case.automation", id, { projectId: current.projectId, key: value.key, version, linked: !!automation });
  return getCase(db, id);
}

/**
 * Shared folders (TB-032): an item deleted after a sync is marked 'deleted' so the next sync writes its tombstone; one
 * never synced only loses its state row. Projects without a folder have no state rows and are left alone.
 */
function markShareDeleted(db: Db, projectId: string, kind: "case" | "requirement", shareId: string, key: string) {
  if (!db.prepare("SELECT 1 FROM share_folders WHERE project_id = ?").get(projectId)) return;
  const state = db.prepare("SELECT base_hash FROM share_state WHERE project_id = ? AND kind = ? AND share_id = ?").get(projectId, kind, shareId) as
    | { base_hash: string | null }
    | undefined;
  if (!state?.base_hash) db.prepare("DELETE FROM share_state WHERE project_id = ? AND kind = ? AND share_id = ?").run(projectId, kind, shareId);
  else
    db.prepare("UPDATE share_state SET state = 'deleted', detail = ? WHERE project_id = ? AND kind = ? AND share_id = ?").run(
      JSON.stringify({ by: testerName(db), at: new Date().toISOString(), key }),
      projectId,
      kind,
      shareId,
    );
}

/** True when any cycle holds the case, run or not: deleting it would cascade away that cycle's results. */
export function caseInCycle(db: Db, id: string): boolean {
  return !!db.prepare("SELECT 1 FROM cycle_items WHERE case_id = ? LIMIT 1").get(id);
}

/** True when a release baseline holds the case: it records that version as the one tested (TB-075). */
export function caseInBaseline(db: Db, id: string): boolean {
  return !!db.prepare("SELECT 1 FROM plan_baseline_items WHERE case_id = ? LIMIT 1").get(id);
}

/**
 * Removes a case no baseline and no cycle holds; ConflictError case-in-baseline or case-in-cycle otherwise. The checks sit
 * inside the write transaction.
 */
export function deleteCaseRow(db: Db, id: string) {
  if (caseInBaseline(db, id)) throw new ConflictError("case-in-baseline");
  if (caseInCycle(db, id)) throw new ConflictError("case-in-cycle");
  db.prepare("DELETE FROM cases WHERE id = ?").run(id);
}

/** Returns the project and share id for the shared-folder delete hook. */
export function deleteCase(db: Db, id: string): { projectId: string; shareId: string } {
  const current = getCase(db, id);
  const { share_id: shareId } = db.prepare("SELECT share_id FROM cases WHERE id = ?").get(id) as { share_id: string };
  transaction(db, () => {
    deleteCaseRow(db, id);
    markShareDeleted(db, current.projectId, "case", shareId, current.key);
  });
  audit(db, "case.delete", id, { projectId: current.projectId, key: current.key });
  return { projectId: current.projectId, shareId };
}

/** Newest first by time: versions taken from a shared folder are numbered after the local ones (TB-032, Q7). */
export function caseVersions(db: Db, id: string) {
  getCase(db, id);
  return (
    db.prepare("SELECT version, data, created_at, author FROM case_versions WHERE case_id = ? ORDER BY created_at DESC, version DESC").all(id) as Array<{
      version: number;
      data: string;
      created_at: string;
      author: string;
    }>
  ).map((row) => {
    const data = JSON.parse(row.data) as Record<string, unknown>;
    return { ...data, ...caseDefaults(data), version: row.version, createdAt: row.created_at, author: row.author } as CaseVersion;
  });
}

/** A case of the import worker's output (ADR 0030): the schema 2 keys are absent in a v1 file. */
export interface ImportedCase {
  id: string;
  module: string;
  title: string;
  category: string;
  priority: string;
  preconditions: string[];
  steps: Step[];
  tags: string[];
  owner?: string;
  status?: string;
  requirementKeys?: string[];
  riskKeys?: string[];
  objective?: string;
  testData?: string[];
  postconditions?: string[];
  executionType?: string;
  estimateMinutes?: unknown;
  automation?: unknown;
}

const SCHEMA_2_KEYS = ["owner", "requirementKeys", "riskKeys", "objective", "testData", "postconditions", "executionType", "estimateMinutes", "automation"] as const;

/**
 * Imports canonical cases (the import worker's output): new keys are created, existing keys get a new version when their
 * content differs. A key present sets its field (empty clears it); a key absent (v1 file) keeps the existing case's value or
 * takes the default. An empty or absent status keeps the current one ("ready" for a new case). Returns counts; `updated`
 * counts a new version or a link change.
 */
export function importCanonicalCases(db: Db, projectId: string, cases: ImportedCase[], source: TestCase["source"] = "import") {
  let created = 0;
  let updated = 0;
  // All or nothing: a case that fails validation leaves none of the file imported.
  transaction(db, () => {
    for (const item of cases) {
      const input: Record<string, unknown> = {
        key: item.id,
        title: item.title,
        folder: item.module,
        category: item.category,
        priority: item.priority,
        preconditions: item.preconditions,
        steps: item.steps,
        tags: item.tags,
        ...(item.status ? { status: item.status } : {}),
      };
      for (const key of SCHEMA_2_KEYS) if (key in item) input[key] = item[key];
      const existing = db.prepare("SELECT id, version, automation FROM cases WHERE project_id = ? AND key = ?").get(projectId, item.id) as
        | { id: string; version: number; automation: string | null }
        | undefined;
      try {
        if (!existing) {
          // A file's forVersion belongs to the install that wrote it: a new case starts at version 1.
          const link = input.automation as Record<string, unknown> | null | undefined;
          if (link && typeof link === "object" && typeof link.forVersion === "number" && link.forVersion > 1) input.automation = { ...link, forVersion: 1 };
          createCase(db, projectId, { status: source === "ai" ? "draft" : "ready", ...input }, source);
          created += 1;
        } else {
          // A v1 file has no step data: keep the case's own where the step is the same, so it neither erases data nor adds a version.
          if (!SCHEMA_2_KEYS.some((key) => key in item)) {
            const kept = getCase(db, existing.id).steps;
            input.steps = item.steps.map((step, index) => {
              const was = kept[index];
              return was && !step.data && was.action === step.action && was.expected === step.expected ? { ...step, data: was.data } : step;
            });
          }
          const after = updateCase(db, existing.id, input, { clampLink: true });
          if (after.version !== existing.version || (after.automation && JSON.stringify(after.automation)) !== existing.automation) updated += 1;
        }
      } catch (error) {
        // The case key and the field, never the value (ADR 0030).
        if (error instanceof InputError) throw new InputError(item.id + "." + error.field, error.code);
        throw error;
      }
    }
  });
  return { created, updated, unchanged: cases.length - created - updated };
}

/** Cases in the import worker's schema 2 shape, for export; `automation` is null when the caller dropped it (external accounts). */
export function canonicalCases(cases: Array<Omit<TestCase, "automation"> & { automation?: AutomationLink | null }>) {
  return cases.map((item) => ({
    id: item.key,
    module: item.folder,
    title: item.title,
    category: item.category,
    priority: item.priority,
    preconditions: item.preconditions,
    steps: storedSteps(item.steps),
    tags: item.tags,
    owner: item.owner,
    status: item.status,
    requirementKeys: item.requirementKeys,
    riskKeys: item.riskKeys,
    objective: item.objective,
    testData: item.testData,
    postconditions: item.postconditions,
    executionType: item.executionType,
    estimateMinutes: item.estimateMinutes,
    automation: item.automation ?? null,
  }));
}

export function listRequirements(db: Db, projectId: string): Requirement[] {
  getProject(db, projectId);
  return (db.prepare(REQUIREMENT_SELECT + " WHERE r.project_id = ? ORDER BY r.key").all(projectId) as Row[]).map(requirementRow);
}

/** A requirement with its document's name; the text stays out, its length only (ADR 0039). */
export const REQUIREMENT_SELECT = `SELECT r.id, r.project_id, r.key, r.title, r.url, r.document_id, COALESCE(d.name, '') AS source, r.anchor,
  length(r.body) AS text_length, CASE WHEN r.document_id IS NULL THEN NULL ELSE r.document_version END AS document_version, r.removed_at
  FROM requirements r LEFT JOIN documents d ON d.id = r.document_id`;

export function requirementRow(row: Record<string, string | number | null>): Requirement {
  return {
    id: row.id as string,
    projectId: row.project_id as string,
    key: row.key as string,
    title: row.title as string,
    url: row.url as string | null,
    documentId: row.document_id as string | null,
    source: row.source as string,
    anchor: row.anchor as string,
    textLength: row.text_length as number,
    documentVersion: row.document_version as number | null,
    removedAt: row.removed_at as string | null,
  };
}

/** The requirement key rule, shared with the requirement documents (`documents.ts`). */
export const REQUIREMENT_KEY = /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/;

/** The requirements API's rules, shared with the shared-folder sync. */
export function requirementFields(input: Record<string, unknown>) {
  const key = text(input.key, "key", 60);
  if (!REQUIREMENT_KEY.test(key)) throw new InputError("key", "invalid");
  const url = input.url ? httpUrl(input.url, "url") : null;
  return { key, title: text(input.title, "title", 300), url };
}

export function createRequirement(db: Db, projectId: string, input: Record<string, unknown>): Requirement {
  getProject(db, projectId);
  const id = randomUUID();
  const { key, title, url } = requirementFields(input);
  try {
    db.prepare("INSERT INTO requirements (id, project_id, key, title, url, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      id,
      projectId,
      key,
      title,
      url,
      new Date().toISOString(),
    );
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint/.test(error.message)) throw new InputError("key", "taken");
    throw error;
  }
  audit(db, "requirement.create", id, { projectId, key });
  return listRequirements(db, projectId).find((item) => item.id === id)!;
}

export function deleteRequirement(db: Db, id: string) {
  const row = db.prepare("SELECT project_id, key FROM requirements WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new NotFoundError("requirement");
  transaction(db, () => {
    deleteRequirementRow(db, id);
    markShareDeleted(db, row.project_id as string, "requirement", row.key as string, row.key as string);
  });
  audit(db, "requirement.delete", id, { projectId: row.project_id as string, key: row.key as string });
}
