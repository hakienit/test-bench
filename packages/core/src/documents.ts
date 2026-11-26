import { randomUUID } from "node:crypto";
import { audit } from "./audit.ts";
import { normaliseText } from "./case-checks.ts";
import { getCase, listRequirements, REQUIREMENT_KEY, REQUIREMENT_SELECT, type Requirement, requirementRow } from "./cases.ts";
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
  /** Live requirements only: a version's removed rows stay but are not counted (TB-058d). */
  requirementCount: number;
  /** TB-058d: the confirmed version (1 for the first file) and the distinct cases flagged through its requirements. */
  version: number;
  toReview: number;
  createdAt: string;
  updatedAt: string;
}

/** One confirmed preview row; `section` is the candidate's section number (TB-058d matches versions by it). */
export interface DocumentRow {
  key: string;
  title: string;
  anchor: string;
  text: string;
  section?: string | null;
}

export const DOCUMENT_FORMATS = ["pdf", "docx", "md", "xlsx"];
/** The text bound of a requirement. */
export const REQUIREMENT_TEXT_MAX = 100_000;
/** The requirements one file may load (the DOCX paragraph bound); more is 400 `too-many-requirements` on `requirements`. */
export const DOCUMENT_ROWS_MAX = 20_000;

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
  version: row.version as number,
  toReview: row.to_review as number,
  createdAt: row.created_at as string,
  updatedAt: row.updated_at as string,
});

const DOCUMENT_SELECT = `SELECT d.*, (SELECT COUNT(*) FROM requirements r WHERE r.document_id = d.id AND r.removed_at IS NULL) AS requirement_count,
  (SELECT COUNT(DISTINCT f.case_id) FROM requirements r JOIN case_review_flags f ON f.requirement_id = r.id WHERE r.document_id = d.id) AS to_review FROM documents d`;

export function listDocuments(db: Db, projectId: string): RequirementDocument[] {
  getProject(db, projectId);
  return (db.prepare(DOCUMENT_SELECT + " WHERE d.project_id = ? ORDER BY d.name").all(projectId) as Row[]).map(document);
}

export function documentExists(db: Db, projectId: string, name: string): boolean {
  return db.prepare("SELECT 1 FROM documents WHERE project_id = ? AND name = ?").get(projectId, name) !== undefined;
}

/** A text a version replaced (TB-058d), newest first in `getRequirement`. */
export interface RequirementRevision {
  version: number;
  title: string;
  anchor: string;
  text: string;
  replacedAt: string;
}

/** The earlier texts a requirement read returns, newest first; `revisionsTotal` counts them all. */
export const REVISIONS_MAX = 20;

/** A requirement with its text and earlier texts, for internal readers only (`view-internal`). */
export function getRequirement(db: Db, id: string): Requirement & { text: string; revisions: RequirementRevision[]; revisionsTotal: number } {
  const row = db.prepare(`${REQUIREMENT_SELECT.replace("SELECT ", "SELECT r.body, ")} WHERE r.id = ?`).get(id) as Row | undefined;
  if (!row) throw new NotFoundError("requirement");
  const rows = db
    .prepare("SELECT version, title, anchor, body, replaced_at, COUNT(*) OVER () AS total FROM requirement_revisions WHERE requirement_id = ? ORDER BY version DESC LIMIT ?")
    .all(id, REVISIONS_MAX) as Row[];
  const revisions = rows.map((item) => ({ version: item.version as number, title: item.title as string, anchor: item.anchor as string, text: item.body as string, replacedAt: item.replaced_at as string }));
  return { ...requirementRow(row), text: row.body as string, revisions, revisionsTotal: (rows[0]?.total as number | undefined) ?? 0 };
}

/** The document fields of a confirm, checked the same way for a first file and a version. */
function documentFields(input: { name: string; format: string; sha256: string; size: number; prefix: string }) {
  const name = text(input.name, "name", 200);
  if (!DOCUMENT_FORMATS.includes(input.format)) throw new InputError("format", "invalid");
  if (!/^[0-9a-f]{64}$/.test(input.sha256)) throw new InputError("sha256", "invalid");
  if (!Number.isSafeInteger(input.size) || input.size < 0) throw new InputError("size", "invalid");
  const prefix = input.prefix === "" ? "" : text(input.prefix, "prefix", 40);
  if (prefix && !REQUIREMENT_KEY.test(prefix)) throw new InputError("prefix", "invalid");
  return { name, prefix };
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
  const { name, prefix } = documentFields(input);
  if (!Array.isArray(input.rows) || input.rows.length === 0) throw new InputError("rows", "required");
  if (input.rows.length > DOCUMENT_ROWS_MAX) throw new InputError("requirements", "too-many-requirements");
  const keys = new Set<string>();
  const rows = input.rows.map((row) => {
    const key = typeof row.key === "string" ? row.key.trim() : "";
    if (!key || key.length > 60 || !REQUIREMENT_KEY.test(key)) throw new InputError("rows", "invalid-key");
    if (keys.has(key)) throw new InputError("rows", "duplicate");
    keys.add(key);
    if (typeof row.text !== "string" || row.text.length > REQUIREMENT_TEXT_MAX) throw new InputError("rows", "text-too-long");
    return {
      key,
      title: text(row.title, "titles", 300),
      anchor: typeof row.anchor === "string" ? row.anchor.slice(0, 300) : "",
      section: typeof row.section === "string" ? row.section.slice(0, 60) : "",
      text: row.text,
    };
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
      "INSERT INTO requirements (id, project_id, key, title, url, created_at, document_id, anchor, body, section) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)",
    );
    for (const row of rows) {
      try {
        insert.run(randomUUID(), projectId, row.key, row.title, now, id, row.anchor, row.text, row.section);
      } catch (error) {
        if (error instanceof Error && /UNIQUE constraint/.test(error.message)) throw new InputError("rows", "taken");
        throw error;
      }
    }
    audit(db, "requirement.import", id, { projectId, documentId: id, created: rows.length });
  });
  return document(db.prepare(DOCUMENT_SELECT + " WHERE d.id = ?").get(id) as Row);
}

// ---- Document versions (TB-058d, ADR 0051) ----

/** A stored requirement of a document as the version diff reads it, removed rows included. */
export interface StoredRequirement {
  id: string;
  key: string;
  title: string;
  anchor: string;
  section: string;
  body: string;
  documentVersion: number;
  removedAt: string | null;
}

/** The fields of an extracted candidate (`DocumentCandidate` of `@test-bench/cases`) the diff reads. */
export interface VersionCandidate {
  index: number;
  key: string;
  ownKey: boolean;
  title: string;
  anchor: string;
  section: string | null;
  text: string;
}

export type VersionStatus = "new" | "changed" | "removed" | "unchanged";

export interface VersionItem {
  status: VersionStatus;
  /** The candidate's index; null for a removed row. */
  index: number | null;
  /** Null for a new row. */
  requirementId: string | null;
  key: string;
  title: string;
  anchor: string;
  /** The stored anchor when the new one differs. */
  previousAnchor: string | null;
  textLength: number;
  previousTextLength: number | null;
  match: "own-id" | "section-title" | "title" | null;
  /** A removed row the version brings back. */
  restored: boolean;
}

const collapse = (value: string) => value.replace(/\s+/g, " ").trim();
/** The stored section, else the number of a `§` anchor (058a rows carry no section), else none. */
const sectionOf = (row: StoredRequirement) => row.section || /^§(\d+(?:\.\d+)*)/.exec(row.anchor)?.[1] || "";
const byKey = (a: { key: string }, b: { key: string }) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/**
 * Decisions 2-4: matches candidates to the document's stored rows one-to-one, in order: own ID equal to the stored key,
 * else the same section and title, else a title unique among the unmatched on both sides. Matched rows keep their key and
 * are `changed` when the text differs after collapsing whitespace; unmatched candidates are `new` (a generated key taken in
 * the project gets `-v<nextVersion>`); unmatched live rows are `removed`, unmatched removed rows are left out. Pure.
 */
export function diffRequirements(stored: StoredRequirement[], candidates: VersionCandidate[], options: { nextVersion: number; taken: Iterable<string> }): VersionItem[] {
  const rows = [...stored].sort(byKey);
  const title = new Map(rows.map((row) => [row.id, normaliseText(row.title)]));
  const paired = new Map<number, { row: StoredRequirement; match: NonNullable<VersionItem["match"]> }>();
  const used = new Set<string>();
  const pair = (position: number, row: StoredRequirement, match: NonNullable<VersionItem["match"]>) => {
    paired.set(position, { row, match });
    used.add(row.id);
  };
  const keyed = new Map(rows.map((row) => [row.key, row]));
  candidates.forEach((item, position) => {
    const row = item.ownKey ? keyed.get(item.key) : undefined;
    if (row && !used.has(row.id)) pair(position, row, "own-id");
  });
  // Rows in key order per section and title, so the first unmatched one wins; a cursor per bucket skips the used ones, so
  // the pass stays linear however many rows share a section and title.
  const bySection = new Map<string, { rows: StoredRequirement[]; next: number }>();
  for (const row of rows) {
    const section = sectionOf(row);
    if (!section) continue;
    const at = section + "\n" + title.get(row.id);
    const bucket = bySection.get(at);
    if (bucket) bucket.rows.push(row);
    else bySection.set(at, { rows: [row], next: 0 });
  }
  candidates.forEach((item, position) => {
    if (paired.has(position) || !item.section) return;
    const bucket = bySection.get(item.section + "\n" + normaliseText(item.title));
    if (!bucket) return;
    while (bucket.next < bucket.rows.length && used.has(bucket.rows[bucket.next]!.id)) bucket.next++;
    if (bucket.next < bucket.rows.length) pair(position, bucket.rows[bucket.next]!, "section-title");
  });
  const open = candidates.flatMap((item, position) => (paired.has(position) ? [] : [[position, normaliseText(item.title)] as const]));
  const left = rows.filter((row) => !used.has(row.id));
  const openTitles = new Map<string, number>();
  for (const [, one] of open) openTitles.set(one, (openTitles.get(one) ?? 0) + 1);
  // A title two left rows share maps to null: it never matches.
  const leftByTitle = new Map<string, StoredRequirement | null>();
  for (const row of left) leftByTitle.set(title.get(row.id)!, leftByTitle.has(title.get(row.id)!) ? null : row);
  for (const [position, one] of open) {
    const row = leftByTitle.get(one);
    if (row && openTitles.get(one) === 1) pair(position, row, "title");
  }

  const taken = new Set(options.taken);
  const items = candidates.map((item, position): VersionItem => {
    const found = paired.get(position);
    if (!found) {
      const suffixed = `${item.key}-v${options.nextVersion}`;
      const key = !item.ownKey && taken.has(item.key) && !taken.has(suffixed) ? suffixed : item.key;
      return { status: "new", index: item.index, requirementId: null, key, title: item.title, anchor: item.anchor, previousAnchor: null, textLength: item.text.length, previousTextLength: null, match: null, restored: false };
    }
    const { row, match } = found;
    const changed = collapse(item.text) !== collapse(row.body);
    return {
      status: changed ? "changed" : "unchanged",
      index: item.index,
      requirementId: row.id,
      key: row.key,
      title: changed ? item.title : row.title,
      anchor: item.anchor,
      previousAnchor: item.anchor === row.anchor ? null : row.anchor,
      textLength: item.text.length,
      previousTextLength: row.body.length,
      match,
      restored: row.removedAt !== null,
    };
  });
  for (const row of left)
    if (!used.has(row.id) && row.removedAt === null)
      items.push({ status: "removed", index: null, requirementId: row.id, key: row.key, title: row.title, anchor: row.anchor, previousAnchor: null, textLength: row.body.length, previousTextLength: null, match: null, restored: false });
  return items;
}

function storedRequirements(db: Db, documentId: string): StoredRequirement[] {
  return (db.prepare("SELECT id, key, title, anchor, section, body, document_version, removed_at FROM requirements WHERE document_id = ?").all(documentId) as Row[]).map((row) => ({
    id: row.id as string,
    key: row.key as string,
    title: row.title as string,
    anchor: row.anchor as string,
    section: row.section as string,
    body: row.body as string,
    documentVersion: row.document_version as number,
    removedAt: row.removed_at as string | null,
  }));
}

const projectKeySet = (db: Db, projectId: string) => new Set((db.prepare("SELECT key FROM requirements WHERE project_id = ?").all(projectId) as Row[]).map((row) => row.key as string));

/** The non-deprecated cases linked to each requirement of the document, in one query. */
function linkedCases(db: Db, projectId: string, documentId: string): Map<string, Array<{ id: string; key: string; title: string }>> {
  const linked = new Map<string, Array<{ id: string; key: string; title: string }>>();
  for (const row of db
    .prepare(
      `SELECT cr.requirement_id, c.id, c.key, c.title FROM cases c JOIN case_requirements cr ON cr.case_id = c.id JOIN requirements r ON r.id = cr.requirement_id
        WHERE c.project_id = ? AND r.document_id = ? AND c.status <> 'deprecated' ORDER BY c.key`,
    )
    .all(projectId, documentId) as Row[]) {
    const list = linked.get(row.requirement_id as string) ?? [];
    list.push({ id: row.id as string, key: row.key as string, title: row.title as string });
    linked.set(row.requirement_id as string, list);
  }
  return linked;
}

const tally = (items: VersionItem[]) => ({
  new: items.filter((item) => item.status === "new").length,
  changed: items.filter((item) => item.status === "changed").length,
  removed: items.filter((item) => item.status === "removed").length,
  unchanged: items.filter((item) => item.status === "unchanged").length,
});

/** The cases linked to the changed items, each once, with the changed requirement keys it links. */
function casesToReview(items: VersionItem[], linked: ReturnType<typeof linkedCases>) {
  const cases = new Map<string, { caseId: string; key: string; title: string; requirementKeys: string[] }>();
  for (const item of items)
    if (item.status === "changed")
      for (const one of linked.get(item.requirementId!) ?? []) {
        const entry = cases.get(one.id) ?? { caseId: one.id, key: one.key, title: one.title, requirementKeys: [] };
        entry.requirementKeys.push(item.key);
        cases.set(one.id, entry);
      }
  return [...cases.values()].sort(byKey).map((entry) => ({ ...entry, requirementKeys: entry.requirementKeys.sort() }));
}

/** The document a version belongs to, in the project, or NotFoundError. */
export function versionDocument(db: Db, projectId: string, documentId: string): { id: string; name: string; version: number; sha256: string; prefix: string } {
  const row = db.prepare("SELECT id, name, version, sha256, prefix FROM documents WHERE id = ? AND project_id = ?").get(documentId, projectId) as Row | undefined;
  if (!row) throw new NotFoundError("document");
  return { id: row.id as string, name: row.name as string, version: row.version as number, sha256: row.sha256 as string, prefix: row.prefix as string };
}

/**
 * The version part of a preview, recomputed from the stored rows on every read. `candidates` null is an identical file:
 * every live row unchanged, nothing else. `keys` holds each candidate's key as the diff gives it and `taken` the project's
 * keys minus the matched rows' keys, for the candidates' row errors.
 */
export function previewVersion(db: Db, projectId: string, documentId: string, candidates: VersionCandidate[] | null, baseVersion: number) {
  const document = versionDocument(db, projectId, documentId);
  const stored = storedRequirements(db, documentId);
  const keys = projectKeySet(db, projectId);
  const items: VersionItem[] = candidates
    ? diffRequirements(stored, candidates, { nextVersion: baseVersion + 1, taken: keys })
    : stored
        .filter((row) => row.removedAt === null)
        .sort(byKey)
        .map((row) => ({ status: "unchanged", index: null, requirementId: row.id, key: row.key, title: row.title, anchor: row.anchor, previousAnchor: null, textLength: row.body.length, previousTextLength: row.body.length, match: null, restored: false }));
  const linked = linkedCases(db, projectId, documentId);
  const matched = new Set(items.filter((item) => item.requirementId && item.status !== "removed").map((item) => item.key));
  return {
    version: {
      documentId,
      documentName: document.name,
      baseVersion,
      nextVersion: baseVersion + 1,
      identical: candidates === null,
      counts: tally(items),
      toReview: casesToReview(items, linked).length,
      items: items.map((item) => ({ ...item, cases: item.requirementId ? (linked.get(item.requirementId)?.length ?? 0) : 0 })),
    },
    keys: new Map(items.filter((item) => item.index !== null).map((item) => [item.index!, item.key])),
    taken: [...keys].filter((key) => !matched.has(key)),
  };
}

export interface VersionResult {
  document: RequirementDocument;
  /** New rows. */
  created: number;
  version: {
    number: number;
    identical: boolean;
    counts: ReturnType<typeof tally>;
    /** The first LIST_MAX by case key; `toReviewTotal` counts them all. */
    toReview: Array<{ caseId: string; key: string; title: string; requirementKeys: string[] }>;
    toReviewTotal: number;
  };
}

/** The bound of the review lists a response carries (flags, cases to review); a `total` says how many there are. */
export const LIST_MAX = 500;

/**
 * Decisions 6, 8: confirms a version of a document in one transaction. The conditional version update comes first (a moved
 * base is 409 `document-busy`; an identical file is answered by the caller before this, decision 5); then the diff is recomputed from the stored rows, key and title overrides may name `new` rows only (`invalid`), rows are checked
 * like `createDocument`, and the changes, revisions, removals and review flags are written.
 */
export function confirmVersion(
  db: Db,
  projectId: string,
  documentId: string,
  input: {
    baseVersion: number;
    name: string;
    format: string;
    sha256: string;
    size: number;
    prefix: string;
    candidates: VersionCandidate[];
    keys?: Map<number, string>;
    titles?: Map<number, string>;
  },
): VersionResult {
  getProject(db, projectId);
  const { name, prefix } = documentFields(input);
  if (!Number.isSafeInteger(input.baseVersion) || input.baseVersion < 1) throw new InputError("baseVersion", "invalid");
  if (input.candidates.length > DOCUMENT_ROWS_MAX) throw new InputError("requirements", "too-many-requirements");
  const next = input.baseVersion + 1;
  const now = new Date().toISOString();
  return transaction(db, () => {
    // The write comes first, so a deferred transaction never reads a snapshot another connection moves on.
    let moved: number;
    try {
      moved = Number(
        db
          .prepare("UPDATE documents SET version = version + 1, name = ?, format = ?, sha256 = ?, size = ?, prefix = ?, updated_at = ? WHERE id = ? AND project_id = ? AND version = ?")
          .run(name, input.format, input.sha256, input.size, prefix, now, documentId, projectId, input.baseVersion).changes,
      );
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint/.test(error.message)) throw new ConflictError("document-exists");
      throw error;
    }
    if (!moved) {
      versionDocument(db, projectId, documentId); // NotFoundError when the document is gone
      throw new ConflictError("document-busy");
    }

    const stored = storedRequirements(db, documentId);
    const keys = projectKeySet(db, projectId);
    const items = diffRequirements(stored, input.candidates, { nextVersion: next, taken: keys });
    const byIndex = new Map(items.filter((item) => item.index !== null).map((item) => [item.index!, item]));
    for (const [field, overrides] of [["keys", input.keys], ["titles", input.titles]] as const)
      for (const index of overrides?.keys() ?? []) if (byIndex.get(index)?.status !== "new") throw new InputError(field, "invalid");
    const candidates = new Map(input.candidates.map((item) => [item.index, item]));
    const rows = items
      .filter((item) => item.index !== null)
      .map((item) => {
        const fresh = item.status === "new";
        return {
          item,
          key: fresh ? (input.keys?.get(item.index!) ?? item.key) : item.key,
          title: fresh ? (input.titles?.get(item.index!) ?? item.title) : item.title,
          candidate: candidates.get(item.index!)!,
        };
      });
    // The checks of 058a over the final keys: matched rows keep their own key, so only another row can take it.
    const counts = new Map<string, number>();
    for (const row of rows) counts.set(row.key, (counts.get(row.key) ?? 0) + 1);
    for (const row of rows) {
      const fresh = row.item.status === "new";
      if (fresh && (row.key.length > 60 || !REQUIREMENT_KEY.test(row.key))) throw new InputError("rows", "invalid-key");
      if (counts.get(row.key)! > 1) throw new InputError("rows", "duplicate");
      if (fresh && keys.has(row.key)) throw new InputError("rows", "taken");
      if (typeof row.candidate.text !== "string" || row.candidate.text.length > REQUIREMENT_TEXT_MAX) throw new InputError("rows", "text-too-long");
      if (row.item.status !== "unchanged") row.title = text(row.title, "titles", 300);
    }

    const previous = new Map(stored.map((row) => [row.id, row]));
    const revise = db.prepare("INSERT INTO requirement_revisions (requirement_id, version, title, anchor, body, replaced_at) VALUES (?, ?, ?, ?, ?, ?)");
    const change = db.prepare("UPDATE requirements SET title = ?, anchor = ?, section = ?, body = ?, document_version = ?, removed_at = NULL WHERE id = ?");
    const keep = db.prepare("UPDATE requirements SET anchor = ?, section = ?, removed_at = NULL WHERE id = ?");
    const insert = db.prepare(
      "INSERT INTO requirements (id, project_id, key, title, url, created_at, document_id, anchor, body, section, document_version) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)",
    );
    const remove = db.prepare("UPDATE requirements SET removed_at = ? WHERE id = ?");
    for (const { item, key, title, candidate } of rows) {
      const anchor = candidate.anchor.slice(0, 300);
      const section = (candidate.section ?? "").slice(0, 60);
      if (item.status === "changed") {
        const old = previous.get(item.requirementId!)!;
        revise.run(old.id, old.documentVersion, old.title, old.anchor, old.body, now);
        change.run(title, anchor, section, candidate.text, next, old.id);
      } else if (item.status === "unchanged") keep.run(anchor, section, item.requirementId!);
      else
        try {
          insert.run(randomUUID(), projectId, key, title, now, documentId, anchor, candidate.text, section, next);
        } catch (error) {
          if (error instanceof Error && /UNIQUE constraint/.test(error.message)) throw new InputError("rows", "taken");
          throw error;
        }
    }
    for (const item of items) if (item.status === "removed") remove.run(now, item.requirementId!);
    const changed = items.filter((item) => item.status === "changed").map((item) => item.requirementId!);
    db.prepare(
      `INSERT OR REPLACE INTO case_review_flags (case_id, requirement_id, document_version, created_at)
        SELECT cr.case_id, cr.requirement_id, ?, ? FROM cases c JOIN case_requirements cr ON cr.case_id = c.id
        WHERE c.project_id = ? AND cr.requirement_id IN (SELECT value FROM json_each(?)) AND c.status <> 'deprecated'`,
    ).run(next, now, projectId, JSON.stringify(changed));
    const toReview = casesToReview(items, linkedCases(db, projectId, documentId));
    const counted = tally(items);
    audit(db, "document.version", documentId, { projectId, documentId, version: next, ...counted, flagged: toReview.length });
    return {
      document: document(db.prepare(DOCUMENT_SELECT + " WHERE d.id = ?").get(documentId) as Row),
      created: counted.new,
      version: { number: next, identical: false, counts: counted, toReview: toReview.slice(0, LIST_MAX), toReviewTotal: toReview.length },
    };
  });
}

/** One review flag (TB-058d): a case to review because a linked requirement changed in a document version. No text. */
export interface ReviewFlag {
  caseId: string;
  caseKey: string;
  caseTitle: string;
  caseVersion: number;
  caseStatus: string;
  requirementId: string;
  requirementKey: string;
  documentId: string | null;
  documentName: string;
  documentVersion: number;
  createdAt: string;
}

/**
 * The project's review flags, optionally of one document or one case, by case key and requirement key: the first LIST_MAX
 * and the total, in one query.
 */
export function reviewFlags(db: Db, projectId: string, filter: { documentId?: string; caseId?: string } = {}): { items: ReviewFlag[]; total: number } {
  getProject(db, projectId);
  const rows = db
    .prepare(
      `SELECT f.case_id, c.key AS case_key, c.title AS case_title, c.version AS case_version, c.status AS case_status, f.requirement_id, r.key AS requirement_key,
        r.document_id, COALESCE(d.name, '') AS document_name, f.document_version, f.created_at, COUNT(*) OVER () AS total
        FROM case_review_flags f JOIN cases c ON c.id = f.case_id JOIN requirements r ON r.id = f.requirement_id LEFT JOIN documents d ON d.id = r.document_id
        WHERE c.project_id = ?1 AND (?2 IS NULL OR r.document_id = ?2) AND (?3 IS NULL OR f.case_id = ?3) ORDER BY c.key, r.key LIMIT ?4`,
    )
    .all(projectId, filter.documentId ?? null, filter.caseId ?? null, LIST_MAX) as Row[];
  const items = rows.map((row) => ({
    caseId: row.case_id as string,
    caseKey: row.case_key as string,
    caseTitle: row.case_title as string,
    caseVersion: row.case_version as number,
    caseStatus: row.case_status as string,
    requirementId: row.requirement_id as string,
    requirementKey: row.requirement_key as string,
    documentId: row.document_id as string | null,
    documentName: row.document_name as string,
    documentVersion: row.document_version as number,
    createdAt: row.created_at as string,
  }));
  return { items, total: (rows[0]?.total as number | undefined) ?? 0 };
}

/** "Still valid" (criterion 89): clears the case's flags without a version; audited only when one was cleared. */
export function clearReviewFlags(db: Db, caseId: string): { cleared: number } {
  const item = getCase(db, caseId);
  return transaction(db, () => {
    const keys = (
      db.prepare("SELECT r.key FROM case_review_flags f JOIN requirements r ON r.id = f.requirement_id WHERE f.case_id = ? ORDER BY r.key").all(caseId) as Row[]
    ).map((row) => row.key as string);
    const cleared = Number(db.prepare("DELETE FROM case_review_flags WHERE case_id = ?").run(caseId).changes);
    if (cleared) audit(db, "case.still-valid", caseId, { projectId: item.projectId, key: item.key, version: item.version, requirements: keys.join(",") });
    return { cleared };
  });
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
  flag: null | "No cases" | "Removed from document";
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
  const traced = new Map(traceability(db, projectId, { removed: true }).requirements.map((item) => [item.key, item.cases]));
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
  // Removed rows (TB-058d) come after the live ones and stay out of "X of Y".
  const listed = listRequirements(db, projectId).filter((item) => item.documentId === documentId);
  const rows = [...listed.filter((item) => !item.removedAt), ...listed.filter((item) => item.removedAt)]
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
        flag: item.removedAt ? "Removed from document" : cases.length ? null : "No cases",
      };
    });
  const live = rows.filter((item) => item.flag !== "Removed from document");
  const covered = live.filter((item) => item.cases > 0).length;
  return {
    schemaVersion: 1,
    document: { id: found.id, name: found.name },
    covered,
    total: live.length,
    summary: `${covered} of ${live.length} requirements covered`,
    requirements: rows,
  };
}
