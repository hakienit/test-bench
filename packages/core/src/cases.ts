import { randomUUID } from "node:crypto";
import { audit } from "./audit.ts";
import type { Db } from "./db.ts";
import { getMeta, transaction } from "./db.ts";
import { getProject, NotFoundError } from "./projects.ts";
import { ConflictError, httpUrl, InputError, text } from "./validate.ts";

export const CATEGORIES = ["functional", "authentication", "authorization", "security", "accessibility", "performance", "visual", "regression"];
export const PRIORITIES = ["blocker", "critical", "high", "medium", "low"];
export const CASE_STATUSES = ["draft", "ready", "deprecated"];
// Same IDs the reporters derive from test titles, so a manual case and its automation share a key.
export const CASE_KEY = /^(?:[A-Z]{1,8}\d{2}[a-z]?|[A-Z][A-Z0-9]{0,9}(?:-[A-Z0-9]{1,12}){1,2})$/;

export interface Step {
  action: string;
  expected: string;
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
  steps: Step[];
  tags: string[];
  status: string;
  source: "manual" | "import" | "ai";
  version: number;
  requirementKeys: string[];
  createdAt: string;
  updatedAt: string;
  /** Tester name of the last change (TB-032); "" when unknown and on hosted instances. */
  updatedBy: string;
}

export interface Requirement {
  id: string;
  projectId: string;
  key: string;
  title: string;
  url: string | null;
}

type Row = Record<string, string | number | null>;

const REQUIREMENT_KEYS = "SELECT cr.case_id, r.key FROM case_requirements cr JOIN requirements r ON r.id = cr.requirement_id";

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
    steps: JSON.parse(row.steps as string),
    tags: JSON.parse(row.tags as string),
    status: row.status as string,
    source: row.source as TestCase["source"],
    version: row.version as number,
    requirementKeys: keys,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    updatedBy: (row.updated_by as string | null) ?? "",
  };
}

function list(value: unknown, field: string, max: number, itemMax: number): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) throw new InputError(field, "invalid");
  return value.map((item) => text(item, field, itemMax)).filter(Boolean);
}

/** The cases API's validation, shared with the shared-folder sync (same field and code per error). */
export function caseFields(input: Record<string, unknown>) {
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
  return {
    key,
    title: text(input.title, "title", 300),
    folder: text(input.folder ?? "", "folder", 120, false),
    category,
    priority,
    owner: text(input.owner ?? "", "owner", 80, false),
    preconditions: list(input.preconditions, "preconditions", 100, 2000),
    steps: steps.map((step: Record<string, unknown>) => ({
      action: text(step?.action, "steps", 2000),
      expected: text(step?.expected, "steps", 2000),
    })),
    tags: list(input.tags, "tags", 50, 60),
    status,
    requirementKeys: list(input.requirementKeys, "requirementKeys", 50, 60),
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
  const { id: _id, projectId: _p, createdAt: _c, ...data } = current;
  db.prepare("INSERT OR REPLACE INTO case_versions (case_id, version, data, created_at, author) VALUES (?, ?, ?, ?, ?)").run(
    id,
    current.version,
    JSON.stringify(data),
    current.updatedAt,
    current.updatedBy,
  );
}

/** The per-install tester name (TB-032); "" when none is stored. */
const testerName = (db: Db) => getMeta(db, "tester_name") ?? "";

export function listCases(
  db: Db,
  projectId: string,
  filters: { search?: string; folder?: string; status?: string; priority?: string; tag?: string } = {},
): TestCase[] {
  getProject(db, projectId);
  const where = ["project_id = ?"];
  const values: string[] = [projectId];
  if (filters.folder) (where.push("folder = ?"), values.push(filters.folder));
  if (filters.status) (where.push("status = ?"), values.push(filters.status));
  if (filters.priority) (where.push("priority = ?"), values.push(filters.priority));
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
  const id = randomUUID();
  const now = new Date().toISOString();
  transaction(db, () => {
    try {
      db.prepare(
        "INSERT INTO cases (id, share_id, updated_by, project_id, key, title, folder, category, priority, owner, preconditions, steps, tags, status, source, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)",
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
export function updateCase(db: Db, id: string, input: Record<string, unknown>): TestCase {
  const current = getCase(db, id);
  const value = caseFields({ ...current, ...input });
  const changed =
    JSON.stringify({ ...value }) !==
    JSON.stringify({
      key: current.key,
      title: current.title,
      folder: current.folder,
      category: current.category,
      priority: current.priority,
      owner: current.owner,
      preconditions: current.preconditions,
      steps: current.steps,
      tags: current.tags,
      status: current.status,
      requirementKeys: current.requirementKeys,
    });
  if (!changed) return current;
  transaction(db, () => {
    try {
      db.prepare(
        "UPDATE cases SET key = ?, title = ?, folder = ?, category = ?, priority = ?, owner = ?, preconditions = ?, steps = ?, tags = ?, status = ?, version = version + 1, updated_at = ?, updated_by = ? WHERE id = ?",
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
        id,
      );
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint/.test(error.message)) throw new InputError("key", "taken");
      throw error;
    }
    linkRequirements(db, current.projectId, id, value.requirementKeys);
    snapshot(db, id);
  });
  audit(db, "case.update", id, { projectId: current.projectId, key: value.key, version: current.version + 1 });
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

/** Removes a case no cycle holds; ConflictError case-in-cycle otherwise. The check sits inside the write transaction. */
export function deleteCaseRow(db: Db, id: string) {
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
  ).map((row) => ({ ...JSON.parse(row.data), version: row.version, createdAt: row.created_at, author: row.author }));
}

/**
 * Imports canonical cases (the import worker's output): new keys are created, existing keys get a
 * new version when their content differs. Returns counts.
 */
export function importCanonicalCases(
  db: Db,
  projectId: string,
  cases: Array<{ id: string; module: string; title: string; category: string; priority: string; preconditions: string[]; steps: Step[]; tags: string[] }>,
  source: TestCase["source"] = "import",
) {
  let created = 0;
  let updated = 0;
  // All or nothing: a case that fails validation leaves none of the file imported.
  transaction(db, () => {
    for (const item of cases) {
      const input = {
        key: item.id,
        title: item.title,
        folder: item.module,
        category: item.category,
        priority: item.priority,
        preconditions: item.preconditions,
        steps: item.steps,
        tags: item.tags,
        status: source === "ai" ? "draft" : "ready",
      };
      const existing = db.prepare("SELECT id, version FROM cases WHERE project_id = ? AND key = ?").get(projectId, item.id) as
        | { id: string; version: number }
        | undefined;
      if (!existing) {
        createCase(db, projectId, input, source);
        created += 1;
      } else {
        // Omit status (not undefined) so re-imports keep the case's current status instead of resetting it to "ready".
        const { status: _status, ...changes } = input;
        if (updateCase(db, existing.id, changes).version !== existing.version) updated += 1;
      }
    }
  });
  return { created, updated, unchanged: cases.length - created - updated };
}

/** Cases in the import worker's canonical shape, for export. */
export function canonicalCases(cases: TestCase[]) {
  return cases.map((item) => ({
    id: item.key,
    module: item.folder || "General",
    title: item.title,
    category: item.category,
    priority: item.priority,
    preconditions: item.preconditions,
    steps: item.steps.length ? item.steps : [{ action: item.title, expected: "Works as described" }],
    tags: item.tags,
  }));
}

export function listRequirements(db: Db, projectId: string): Requirement[] {
  getProject(db, projectId);
  return (db.prepare("SELECT * FROM requirements WHERE project_id = ? ORDER BY key").all(projectId) as Row[]).map((row) => ({
    id: row.id as string,
    projectId: row.project_id as string,
    key: row.key as string,
    title: row.title as string,
    url: row.url as string | null,
  }));
}

/** The requirements API's rules, shared with the shared-folder sync. */
export function requirementFields(input: Record<string, unknown>) {
  const key = text(input.key, "key", 60);
  if (!/^[A-Za-z0-9][A-Za-z0-9._\/-]*$/.test(key)) throw new InputError("key", "invalid");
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
    db.prepare("DELETE FROM requirements WHERE id = ?").run(id);
    markShareDeleted(db, row.project_id as string, "requirement", row.key as string, row.key as string);
  });
  audit(db, "requirement.delete", id, { projectId: row.project_id as string, key: row.key as string });
}
