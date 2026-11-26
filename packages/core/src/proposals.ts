import { createHash, randomUUID } from "node:crypto";
import { addJobEvent, updateJob } from "./agent-jobs.ts";
import { audit } from "./audit.ts";
import { type Check, type CheckCase, type CheckContext, checkCase, closest, credentialLike, nearest } from "./case-checks.ts";
import { withAssumptions } from "./case-rules.ts";
import { caseBigrams, storedCaseBigrams } from "./case-similarity.ts";
import { createCase, type TestCase } from "./cases.ts";
import type { Db } from "./db.ts";
import { transaction } from "./db.ts";
import { getProject, NotFoundError } from "./projects.ts";
import { ConflictError, InputError } from "./validate.ts";

/**
 * Case proposals (TB-058, ADR 0040, ADR 0050): what a document generation kept, one row each, waiting for a person. Every
 * string in the content is model-written plain text; it becomes a case only through `acceptProposal` and the case rules.
 */
export const PROPOSAL_STATUSES = ["pending", "accepted", "rejected"];

/** The model-written part of a proposal, as the parser kept it. */
export interface ProposalContent {
  title: string;
  objective: string;
  priority: string;
  category: string;
  preconditions: string[];
  testData: string[];
  steps: Array<{ action: string; data: string; expected: string }>;
  postconditions: string[];
  basis: string;
  assumptions: string[];
}

/** The closest earlier twin: an existing case of the requirement or an earlier pending proposal of the job. */
export interface DuplicateOf {
  caseKey: string | null;
  proposalId: string | null;
  /** Whole percent. */
  similarity: number;
}

export interface Proposal extends Partial<ProposalContent> {
  id: string;
  jobId: string | null;
  requirementId: string;
  requirementKey: string;
  anchor: string;
  technique: string;
  status: string;
  /** Stored flags plus "duplicate" when `duplicateOf` is set (computed on read, never stored). */
  flags: string[];
  createdAt: string;
  duplicateOf: DuplicateOf | null;
  /** S1-S7 and B1 on the proposal as a case (criterion 73); empty for decided rows. */
  checks: Check[];
  /** No flag, no check not met, no check labelled secret-like; false for decided rows. */
  clean: boolean;
  /** Accepted: the key of the case it became, null once that case is deleted. */
  caseKey: string | null;
  /** Pending rows: the folder the case gets on accept (`proposalFolder`). */
  folder?: string;
}

/** The title as dedupe compares it: lower case, whitespace collapsed, hashed. */
export const titleHash = (title: string) => createHash("sha256").update(title.toLowerCase().replace(/\s+/g, " ").trim()).digest("hex");

/** Writes kept proposals of one call; the caller has checked the content (`parseProposals`) and the requirements' project. */
export function insertProposals(
  db: Db,
  projectId: string,
  jobId: string | null,
  items: Array<{ requirementId: string; technique: string; flags: string[]; content: ProposalContent }>,
): number {
  const insert = db.prepare(
    "INSERT INTO case_proposals (id, project_id, job_id, requirement_id, technique, title_hash, status, data, flags, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)",
  );
  const now = new Date().toISOString();
  transaction(db, () => {
    for (const item of items)
      insert.run(randomUUID(), projectId, jobId, item.requirementId, item.technique, titleHash(item.content.title), JSON.stringify(item.content), JSON.stringify(item.flags), now);
  });
  return items.length;
}

type Row = Record<string, string | number | null>;

const UUID = /^[0-9a-f-]{36}$/;
/** A job keeps at most 50 requirements x 15 proposals; the bound also caps a project-wide queue read. */
const MAX_LIST = 1000;

/** The checks a proposal gets (criterion 73), in catalogue order; C3 is replaced by the duplicate check (decision 6). */
export const PROPOSAL_CHECKS = ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "B1"];

/** A proposal as the checks see it: a draft manual case linked to its requirement only. */
export const proposalAsCase = (content: ProposalContent, requirementKey: string): CheckCase => ({
  key: "",
  status: "draft",
  version: 1,
  executionType: "manual",
  title: content.title,
  objective: content.objective,
  preconditions: content.preconditions,
  postconditions: content.postconditions,
  testData: content.testData,
  steps: content.steps,
  requirementKeys: [requirementKey],
  riskKeys: [],
});

/** Decision 5: no requirement text, no flow, every case key of the project; duplicates come from `duplicateOf`. */
export const proposalContext = (otherCaseKeys: Set<string>, ownBigrams?: Set<string>): CheckContext => ({
  requirementTexts: null,
  otherCaseKeys,
  similar: [],
  ownBigrams,
  requirementChanged: null,
  flow: null,
});

/** The checks of decision 5 on a proposal or a case. */
export const proposalChecks = (c: CheckCase, ctx: CheckContext) => checkCase(c, ctx).filter((check) => PROPOSAL_CHECKS.includes(check.id));

/**
 * Decision 7: what "Accept all clean" takes. Heuristic flags of the checks never block; the proposal's own flags do, except
 * `assumption` (TB-067: the assumptions become precondition lines of the case).
 */
export const isClean = (flags: string[], checks: Check[]) =>
  !flags.some((flag) => flag !== "assumption") && !checks.some((check) => check.outcome === "not-met" || check.label === "secret-like");

export interface Twin {
  caseKey: string | null;
  proposalId: string | null;
  bigrams: Set<string>;
}

/** A pending proposal of a job with its place in creation order. */
interface Draft extends Twin {
  proposalId: string;
  order: number;
}

const bySize = (a: Twin, b: Twin) => a.bigrams.size - b.bigrams.size;

/**
 * Decision 6: the closest twin among the requirement's cases and the job's drafts created before this one, each list sorted
 * by size so only a size window is compared.
 */
function duplicateOf(own: Set<string>, cases: Twin[], drafts: Draft[], order: number): DuplicateOf | null {
  const best = closest(own, [...nearest(cases, own.size, () => true), ...nearest(drafts, own.size, (draft) => draft.order < order)]);
  return best && { caseKey: best.item.caseKey, proposalId: best.item.proposalId, similarity: Math.round(best.score * 100) };
}

/** Duplicate candidates loaded per requirement. */
const MAX_LINKED = 300;

/** Non-deprecated cases linked to the given requirements, by requirement id and sorted by size; bigrams computed once per case. */
export function linkedCases(db: Db, projectId: string, requirementIds: string[]): Map<string, Twin[]> {
  const byRequirement = new Map<string, Twin[]>();
  if (!requirementIds.length) return byRequirement;
  const once = new Map<string, Twin>();
  // shortcut: the MAX_LINKED most recently changed cases of a requirement are candidates; beyond that a stored index is needed.
  for (const row of db
    .prepare(
      `SELECT c.key, c.title, c.steps, c.test_data, w.requirement_id FROM (
         SELECT cr.case_id, cr.requirement_id, ROW_NUMBER() OVER (PARTITION BY cr.requirement_id ORDER BY c.updated_at DESC, c.key) AS n
           FROM cases c JOIN case_requirements cr ON cr.case_id = c.id
          WHERE c.project_id = ? AND c.status <> 'deprecated' AND cr.requirement_id IN (SELECT value FROM json_each(?))
       ) w JOIN cases c ON c.id = w.case_id WHERE w.n <= ? ORDER BY c.key`,
    )
    .all(projectId, JSON.stringify(requirementIds), MAX_LINKED) as Row[]) {
    let twin = once.get(row.key as string);
    if (!twin) {
      twin = { caseKey: row.key as string, proposalId: null, bigrams: storedCaseBigrams(row.title as string, row.steps as string, row.test_data as string | null) };
      once.set(twin.caseKey!, twin);
    }
    const list = byRequirement.get(row.requirement_id as string) ?? [];
    list.push(twin);
    byRequirement.set(row.requirement_id as string, list);
  }
  for (const list of byRequirement.values()) list.sort(bySize);
  return byRequirement;
}

/** Every case key of the project, for S6. */
export const projectCaseKeys = (db: Db, projectId: string) =>
  new Set((db.prepare("SELECT key FROM cases WHERE project_id = ?").all(projectId) as Row[]).map((row) => row.key as string));

/** Creation order of two rows: `created_at`, then rowid. */
const later = (a: Row, b: Row) => a.created_at! > b.created_at! || (a.created_at === b.created_at && a.row_order! > b.row_order!);

/**
 * The queue of a project, optionally of one job or one status; decided rows carry no content. Duplicates and checks are
 * computed on read (ADR 0050) from three loads: the project's case keys, the cases linked to the listed requirements and
 * the pending proposals of the listed jobs up to the last one listed (the earlier ones a listed proposal is compared with).
 */
export function listProposals(
  db: Db,
  projectId: string,
  filter: { jobId?: string | null; status?: string | null; limit?: number; offset?: number } = {},
): Proposal[] {
  getProject(db, projectId);
  const where = ["p.project_id = ?"];
  const values: Array<string | number> = [projectId];
  if (filter.jobId != null) {
    if (!UUID.test(filter.jobId)) throw new InputError("jobId", "invalid");
    where.push("p.job_id = ?");
    values.push(filter.jobId);
  }
  if (filter.status != null) {
    if (!PROPOSAL_STATUSES.includes(filter.status)) throw new InputError("status", "invalid");
    where.push("p.status = ?");
    values.push(filter.status);
  }
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? MAX_LIST), 1), MAX_LIST);
  const offset = Math.max(Math.trunc(filter.offset ?? 0), 0);
  const rows = db
    .prepare(
      `SELECT p.*, p.rowid AS row_order, r.key AS requirement_key, r.anchor, c.key AS case_key, d.name AS document FROM case_proposals p
        JOIN requirements r ON r.id = p.requirement_id LEFT JOIN documents d ON d.id = r.document_id LEFT JOIN cases c ON c.id = p.case_id
        WHERE ${where.join(" AND ")} ORDER BY r.key, p.created_at, p.rowid LIMIT ? OFFSET ?`,
    )
    .all(...values, limit, offset) as Row[];

  const pending = rows.filter((row) => row.status === "pending" && row.data);
  const otherCaseKeys = pending.length ? projectCaseKeys(db, projectId) : new Set<string>();
  const cases = linkedCases(db, projectId, [...new Set(pending.map((row) => row.requirement_id as string))]);
  // The pending proposals of the listed jobs in creation order up to the last listed one; each job's list sorted by size.
  const drafts = new Map<string, Draft>();
  const jobDrafts = new Map<string, Draft[]>();
  const jobIds = [...new Set(pending.map((row) => row.job_id).filter((id): id is string => typeof id === "string"))];
  const last = pending.reduce<Row | null>((top, row) => (!top || later(row, top) ? row : top), null);
  if (jobIds.length && last)
    for (const row of db
      .prepare(
        `SELECT id, job_id, data FROM case_proposals WHERE job_id IN (SELECT value FROM json_each(?)) AND status = 'pending'
          AND (created_at < ? OR (created_at = ? AND rowid <= ?)) ORDER BY created_at, rowid`,
      )
      .all(JSON.stringify(jobIds), last.created_at as string, last.created_at as string, last.row_order as number) as Row[]) {
      if (!row.data) continue;
      const draft: Draft = { caseKey: null, proposalId: row.id as string, bigrams: caseBigrams(JSON.parse(row.data as string)), order: drafts.size };
      drafts.set(draft.proposalId, draft);
      const list = jobDrafts.get(row.job_id as string) ?? [];
      list.push(draft);
      jobDrafts.set(row.job_id as string, list);
    }
  for (const list of jobDrafts.values()) list.sort(bySize);

  return rows.map((row): Proposal => {
    const head = {
      id: row.id as string,
      jobId: row.job_id as string | null,
      requirementId: row.requirement_id as string,
      requirementKey: row.requirement_key as string,
      anchor: row.anchor as string,
      technique: row.technique as string,
      status: row.status as string,
    };
    const flags: string[] = JSON.parse(row.flags as string);
    if (row.status !== "pending" || !row.data)
      return { ...head, flags, createdAt: row.created_at as string, duplicateOf: null, checks: [], clean: false, caseKey: (row.case_key as string | null) ?? null };
    const content = JSON.parse(row.data as string) as ProposalContent;
    const draft = drafts.get(head.id);
    const own = draft?.bigrams ?? caseBigrams(content);
    // A proposal without a job has no earlier drafts.
    const twin = duplicateOf(own, cases.get(head.requirementId) ?? [], draft ? (jobDrafts.get(row.job_id as string) ?? []) : [], draft?.order ?? 0);
    // Drafts parsed before TB-067 never had their assumptions scanned, which now become case text.
    if (!flags.includes("secret-like") && content.assumptions?.some(credentialLike)) flags.push("secret-like");
    const shown = twin ? [...flags, "duplicate"] : flags;
    const checks = proposalChecks(proposalAsCase(content, head.requirementKey), proposalContext(otherCaseKeys, own));
    return {
      ...head,
      flags: shown,
      ...content,
      folder: proposalFolder(row.document),
      createdAt: row.created_at as string,
      duplicateOf: twin,
      checks,
      clean: isClean(shown, checks),
      caseKey: null,
    };
  });
}

/** The folder a proposal's case gets on accept: the document name without its extension, cut to 120; "" without a document. */
export const proposalFolder = (document: unknown) => (typeof document === "string" ? document.replace(/\.[^.]*$/, "").slice(0, 120) : "");

/** The fields a person may change before accepting (decision 4); anything else in `edits` is ignored. */
export const PROPOSAL_EDITS = ["title", "objective", "priority", "category", "folder", "preconditions", "testData", "steps", "postconditions"] as const;

/** Decision 3: `<P>-TC` from a document prefix of letters and digits that starts with a letter, at most 10; else `TC`. */
export function caseStem(prefix: string | null | undefined): string {
  const usable = (prefix ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return /^[A-Z][A-Z0-9]{0,9}$/.test(usable) ? usable + "-TC" : "TC";
}

/**
 * One above the highest number in use with the stem, at least two digits; the lowest free number when that would pass the 12
 * digits of `CASE_KEY`. The caller holds the write transaction.
 */
export function nextCaseKey(db: Db, projectId: string, stem: string): string {
  const own = new RegExp(`^${stem}-(\\d+)$`);
  const used = new Set<number>();
  for (const row of db.prepare("SELECT key FROM cases WHERE project_id = ? AND key LIKE ?").all(projectId, stem + "-%") as Row[]) {
    const match = own.exec(row.key as string);
    if (match) used.add(Number(match[1]));
  }
  let next = 1;
  for (const number of used) next = Math.max(next, number + 1);
  if (next >= 1e12) for (next = 1; used.has(next); ) next++;
  return `${stem}-${String(next).padStart(2, "0")}`;
}

/** Deletes a requirement (its proposals go with it) and settles the document jobs that had a pending proposal of it. */
export function deleteRequirementRow(db: Db, id: string): void {
  transaction(db, () => {
    const jobs = db.prepare("SELECT DISTINCT job_id FROM case_proposals WHERE requirement_id = ? AND status = 'pending' AND job_id IS NOT NULL").all(id) as Row[];
    db.prepare("DELETE FROM requirements WHERE id = ?").run(id);
    for (const row of jobs) settleJob(db, row.job_id as string);
  });
}

/** The proposal with its requirement and document, or NotFoundError. */
function proposalRow(db: Db, id: string): Row {
  const row = db
    .prepare(
      `SELECT p.*, r.key AS requirement_key, d.prefix, d.name AS document FROM case_proposals p JOIN requirements r ON r.id = p.requirement_id
        LEFT JOIN documents d ON d.id = r.document_id WHERE p.id = ?`,
    )
    .get(id) as Row | undefined;
  if (!row) throw new NotFoundError("proposal");
  return row;
}

/**
 * A document job leaves `review` once nothing is pending (ADR 0050): `accepted` when one of its proposals was accepted, else
 * `rejected`. Other jobs and states are left alone. Runs inside the caller's transaction.
 */
export function settleJob(db: Db, jobId: string): void {
  transaction(db, () => {
    const job = db.prepare("SELECT status, scenario FROM agent_jobs WHERE id = ?").get(jobId) as Row | undefined;
    if (!job || job.scenario !== "cases-from-documents" || job.status !== "review") return;
    const counts: Record<string, number> = { pending: 0, accepted: 0, rejected: 0 };
    for (const row of db.prepare("SELECT status, COUNT(*) AS n FROM case_proposals WHERE job_id = ? GROUP BY status").all(jobId) as Row[])
      counts[row.status as string] = row.n as number;
    if (counts.pending) return;
    updateJob(db, jobId, { status: counts.accepted ? "accepted" : "rejected" });
    addJobEvent(db, jobId, "queue-done", { accepted: counts.accepted!, rejected: counts.rejected! });
  });
}

/**
 * Turns a pending proposal into a draft case (decisions 3 and 4), in one transaction with the decision: a failed case rule
 * (400 on its field) or a second decision (409 `already-decided`) leaves no case and the proposal as it was.
 */
export function acceptProposal(db: Db, id: string, edits?: unknown): TestCase {
  return transaction(db, () => {
    const row = proposalRow(db, id);
    if (row.status !== "pending" || !row.data) throw new ConflictError("already-decided");
    if (edits !== undefined && (typeof edits !== "object" || edits === null || Array.isArray(edits))) throw new InputError("edits", "invalid");
    const stored = JSON.parse(row.data as string) as ProposalContent;
    const input: Record<string, unknown> = {
      title: stored.title,
      objective: stored.objective,
      priority: stored.priority,
      category: stored.category,
      folder: proposalFolder(row.document),
      // ADR 0052: the assumptions become prefixed precondition lines; edited preconditions are taken as sent.
      preconditions: withAssumptions(stored.preconditions, stored.assumptions),
      testData: stored.testData,
      steps: stored.steps,
      postconditions: stored.postconditions,
    };
    for (const field of PROPOSAL_EDITS) if (edits && Object.hasOwn(edits, field)) input[field] = (edits as Record<string, unknown>)[field];
    const projectId = row.project_id as string;
    const created = createCase(
      db,
      projectId,
      {
        ...input,
        // Set by the server, never by the model or the edits.
        key: nextCaseKey(db, projectId, caseStem(row.prefix as string | null)),
        status: "draft",
        executionType: "manual",
        automation: null,
        owner: "",
        riskKeys: [],
        requirementKeys: [row.requirement_key],
        tags: [`technique:${row.technique}`],
      },
      "ai",
    );
    const decided = db
      .prepare("UPDATE case_proposals SET status = 'accepted', data = NULL, case_id = ?, decided_at = ? WHERE id = ? AND status = 'pending'")
      .run(created.id, new Date().toISOString(), id);
    if (!decided.changes) throw new ConflictError("already-decided");
    if (row.job_id) settleJob(db, row.job_id as string);
    return created;
  });
}

/** Rejects a pending proposal; its title hash stays as the tombstone a later generation checks (criterion 67). */
export function rejectProposal(db: Db, id: string): void {
  transaction(db, () => {
    const row = proposalRow(db, id);
    if (row.status !== "pending") throw new ConflictError("already-decided");
    const decided = db.prepare("UPDATE case_proposals SET status = 'rejected', data = NULL, decided_at = ? WHERE id = ? AND status = 'pending'").run(new Date().toISOString(), id);
    if (!decided.changes) throw new ConflictError("already-decided");
    audit(db, "proposal.reject", id, {
      projectId: row.project_id as string,
      jobId: row.job_id as string | null,
      requirementKey: row.requirement_key as string,
      technique: row.technique as string,
    });
    if (row.job_id) settleJob(db, row.job_id as string);
  });
}

/** Accepts every clean pending proposal of a job (decision 7) from one queue read, each in its own transaction. */
export function acceptClean(
  db: Db,
  projectId: string,
  jobId: unknown,
): { created: string[]; failed: Array<{ id: string; error: string; field?: string }>; skipped: number } {
  if (typeof jobId !== "string" || !UUID.test(jobId)) throw new InputError("jobId", "invalid");
  getProject(db, projectId);
  if (!db.prepare("SELECT 1 FROM agent_jobs WHERE id = ? AND project_id = ?").get(jobId, projectId)) throw new NotFoundError("job");
  const queue = listProposals(db, projectId, { jobId, status: "pending" });
  const created: string[] = [];
  const failed: Array<{ id: string; error: string; field?: string }> = [];
  for (const proposal of queue.filter((item) => item.clean))
    try {
      created.push(acceptProposal(db, proposal.id).key);
    } catch (error) {
      if (error instanceof InputError) failed.push({ id: proposal.id, error: error.code, field: error.field });
      else if (error instanceof ConflictError) failed.push({ id: proposal.id, error: error.message });
      else if (error instanceof NotFoundError) failed.push({ id: proposal.id, error: "not-found" });
      else throw error;
    }
  return { created, failed, skipped: queue.length - created.length - failed.length };
}

/** `<requirement id>:<title hash>` of every rejected proposal of the requirements: what a later generation drops (criterion 67). */
export function rejectedTitles(db: Db, requirementIds: string[]): Set<string> {
  return new Set(
    (
      db
        .prepare("SELECT requirement_id, title_hash FROM case_proposals WHERE requirement_id IN (SELECT value FROM json_each(?)) AND status = 'rejected'")
        .all(JSON.stringify(requirementIds)) as Row[]
    ).map((row) => `${row.requirement_id}:${row.title_hash}`),
  );
}
