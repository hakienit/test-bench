import { randomUUID } from "node:crypto";
import { audit } from "./audit.ts";
import { listRequirements, REQUIREMENT_KEY, REQUIREMENT_SELECT, type Requirement, requirementRow } from "./cases.ts";
import type { Db } from "./db.ts";
import { transaction } from "./db.ts";
import { getProject, NotFoundError } from "./projects.ts";
import { traceability } from "./quality.ts";
import { ConflictError, InputError, text } from "./validate.ts";

/** A loaded requirements document (TB-058, ADR 0039): its name, hash and size; the file itself is never kept. */
export interface RequirementDocument {
  id: string;
  projectId: string;
  name: string;
  format: string;
  size: number;
  sha256: string;
  prefix: string;
  requirementCount: number;
  createdAt: string;
  updatedAt: string;
}

/** One confirmed preview row. */
export interface DocumentRow {
  key: string;
  title: string;
  anchor: string;
  text: string;
}

export const DOCUMENT_FORMATS = ["pdf", "docx", "md", "xlsx"];
/** The text bound of a requirement. */
export const REQUIREMENT_TEXT_MAX = 100_000;

type Row = Record<string, string | number | null>;

const document = (row: Row): RequirementDocument => ({
  id: row.id as string,
  projectId: row.project_id as string,
  name: row.name as string,
  format: row.format as string,
  size: row.size as number,
  sha256: row.sha256 as string,
  prefix: row.prefix as string,
  requirementCount: row.requirement_count as number,
  createdAt: row.created_at as string,
  updatedAt: row.updated_at as string,
});

const DOCUMENT_SELECT = `SELECT d.*, (SELECT COUNT(*) FROM requirements r WHERE r.document_id = d.id) AS requirement_count FROM documents d`;

export function listDocuments(db: Db, projectId: string): RequirementDocument[] {
  getProject(db, projectId);
  return (db.prepare(DOCUMENT_SELECT + " WHERE d.project_id = ? ORDER BY d.name").all(projectId) as Row[]).map(document);
}

export function documentExists(db: Db, projectId: string, name: string): boolean {
  return db.prepare("SELECT 1 FROM documents WHERE project_id = ? AND name = ?").get(projectId, name) !== undefined;
}

/** A requirement with its text, for internal readers only (`view-internal`). */
export function getRequirement(db: Db, id: string): Requirement & { text: string } {
  const row = db.prepare(`${REQUIREMENT_SELECT.replace("SELECT ", "SELECT r.body, ")} WHERE r.id = ?`).get(id) as Row | undefined;
  if (!row) throw new NotFoundError("requirement");
  return { ...requirementRow(row), text: row.body as string };
}

/**
 * Writes a confirmed preview: the document row and one requirement per row, all or nothing. Rows are checked again here
 * (the preview may be stale): `invalid-key`, `duplicate`, `text-too-long` and `taken` answer 400 on `rows`.
 */
export function createDocument(
  db: Db,
  projectId: string,
  input: { name: string; format: string; sha256: string; size: number; prefix: string; rows: DocumentRow[] },
): RequirementDocument {
  getProject(db, projectId);
  const name = text(input.name, "name", 200);
  if (!DOCUMENT_FORMATS.includes(input.format)) throw new InputError("format", "invalid");
  if (!/^[0-9a-f]{64}$/.test(input.sha256)) throw new InputError("sha256", "invalid");
  if (!Number.isSafeInteger(input.size) || input.size < 0) throw new InputError("size", "invalid");
  const prefix = input.prefix === "" ? "" : text(input.prefix, "prefix", 40);
  if (prefix && !REQUIREMENT_KEY.test(prefix)) throw new InputError("prefix", "invalid");
  if (!Array.isArray(input.rows) || input.rows.length === 0) throw new InputError("rows", "required");
  const keys = new Set<string>();
  const rows = input.rows.map((row) => {
    const key = typeof row.key === "string" ? row.key.trim() : "";
    if (!key || key.length > 60 || !REQUIREMENT_KEY.test(key)) throw new InputError("rows", "invalid-key");
    if (keys.has(key)) throw new InputError("rows", "duplicate");
    keys.add(key);
    if (typeof row.text !== "string" || row.text.length > REQUIREMENT_TEXT_MAX) throw new InputError("rows", "text-too-long");
    return { key, title: text(row.title, "titles", 300), anchor: typeof row.anchor === "string" ? row.anchor.slice(0, 300) : "", text: row.text };
  });
  const id = randomUUID();
  const now = new Date().toISOString();
  transaction(db, () => {
    try {
      db.prepare("INSERT INTO documents (id, project_id, name, format, sha256, size, prefix, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        id,
        projectId,
        name,
        input.format,
        input.sha256,
        input.size,
        prefix,
        now,
        now,
      );
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint/.test(error.message)) throw new ConflictError("document-exists");
      throw error;
    }
    const insert = db.prepare(
      "INSERT INTO requirements (id, project_id, key, title, url, created_at, document_id, anchor, body) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)",
    );
    for (const row of rows) {
      try {
        insert.run(randomUUID(), projectId, row.key, row.title, now, id, row.anchor, row.text);
      } catch (error) {
        if (error instanceof Error && /UNIQUE constraint/.test(error.message)) throw new InputError("rows", "taken");
        throw error;
      }
    }
    audit(db, "requirement.import", id, { projectId, documentId: id, created: rows.length });
  });
  return document(db.prepare(DOCUMENT_SELECT + " WHERE d.id = ?").get(id) as Row);
}

/** One requirement of a document's coverage matrix (TB-058c). */
export interface CoverageRow {
  id: string;
  key: string;
  title: string;
  anchor: string;
  /** Non-deprecated linked cases; pending proposals never count. */
  cases: number;
  caseKeys: string[];
  /** The ids of the cases' `technique:<id>` tags, sorted. */
  techniques: string[];
  latest: null | { status: string; at: string; caseKey: string; source: "automated" | "manual" };
  pending: number;
  flag: null | "No cases";
}

export interface DocumentCoverage {
  schemaVersion: 1;
  document: { id: string; name: string };
  covered: number;
  total: number;
  summary: string;
  requirements: CoverageRow[];
}

/**
 * The coverage matrix of one document (criteria 78, 79, 83): its requirements in key order with their non-deprecated linked
 * cases, technique tags, newest automated or manual result and pending proposals apart. A fixed number of queries.
 */
export function documentCoverage(db: Db, projectId: string, documentId: string): DocumentCoverage {
  getProject(db, projectId);
  const found = db.prepare("SELECT id, name FROM documents WHERE id = ? AND project_id = ?").get(documentId, projectId) as { id: string; name: string } | undefined;
  if (!found) throw new NotFoundError("document");
  // shortcut: traceability() reads every case, link and result of the project, so the matrix scales with the project, not the
  // document; a document-scoped variant is the upgrade when big projects make the matrix slow.
  const traced = new Map(traceability(db, projectId).requirements.map((item) => [item.key, item.cases]));
  const techniques = new Map<string, string[]>();
  for (const row of db
    .prepare(
      `SELECT DISTINCT c.key, t.value AS tag FROM cases c JOIN case_requirements cr ON cr.case_id = c.id JOIN requirements r ON r.id = cr.requirement_id, json_each(c.tags) t
        WHERE c.project_id = ? AND r.document_id = ? AND t.value LIKE 'technique:%'`,
    )
    .all(projectId, documentId) as Row[])
    techniques.set(row.key as string, [...(techniques.get(row.key as string) ?? []), (row.tag as string).slice("technique:".length)]);
  const pending = new Map(
    (
      db
        .prepare(
          "SELECT requirement_id, COUNT(*) AS n FROM case_proposals WHERE status = 'pending' AND requirement_id IN (SELECT id FROM requirements WHERE document_id = ?) GROUP BY requirement_id",
        )
        .all(documentId) as Row[]
    ).map((row) => [row.requirement_id as string, row.n as number]),
  );
  const requirements = listRequirements(db, projectId)
    .filter((item) => item.documentId === documentId)
    .map((item): CoverageRow => {
      const cases = (traced.get(item.key) ?? []).filter((one) => one.status !== "deprecated");
      let latest: CoverageRow["latest"] = null;
      for (const one of cases)
        for (const [source, result] of [["automated", one.automated], ["manual", one.manual]] as const)
          if (result && (!latest || result.at > latest.at)) latest = { status: result.status, at: result.at, caseKey: one.key, source };
      return {
        id: item.id,
        key: item.key,
        title: item.title,
        anchor: item.anchor,
        cases: cases.length,
        caseKeys: cases.map((one) => one.key),
        techniques: [...new Set(cases.flatMap((one) => techniques.get(one.key) ?? []))].sort(),
        latest,
        pending: pending.get(item.id) ?? 0,
        flag: cases.length ? null : "No cases",
      };
    });
  const covered = requirements.filter((item) => item.cases > 0).length;
  return {
    schemaVersion: 1,
    document: { id: found.id, name: found.name },
    covered,
    total: requirements.length,
    summary: `${covered} of ${requirements.length} requirements covered`,
    requirements,
  };
}
