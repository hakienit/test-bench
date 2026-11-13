import { createHash, randomUUID } from "node:crypto";
import type { Db } from "./db.ts";
import { transaction } from "./db.ts";
import { getProject } from "./projects.ts";
import { InputError } from "./validate.ts";

/**
 * Case proposals (TB-058, ADR 0040): what a document generation kept, one row each, waiting for a person. Every string in
 * the content is model-written plain text; nothing here becomes a case (058c decides).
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

export interface Proposal extends Partial<ProposalContent> {
  id: string;
  jobId: string | null;
  requirementId: string;
  requirementKey: string;
  anchor: string;
  technique: string;
  status: string;
  flags: string[];
  createdAt: string;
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

/** The queue of a project, optionally of one job or one status; decided rows carry no content. */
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
      `SELECT p.*, r.key AS requirement_key, r.anchor FROM case_proposals p JOIN requirements r ON r.id = p.requirement_id
        WHERE ${where.join(" AND ")} ORDER BY r.key, p.created_at, p.rowid LIMIT ? OFFSET ?`,
    )
    .all(...values, limit, offset) as Row[];
  return rows.map((row) => ({
    id: row.id as string,
    jobId: row.job_id as string | null,
    requirementId: row.requirement_id as string,
    requirementKey: row.requirement_key as string,
    anchor: row.anchor as string,
    technique: row.technique as string,
    status: row.status as string,
    flags: JSON.parse(row.flags as string),
    ...(row.data ? (JSON.parse(row.data as string) as ProposalContent) : {}),
    createdAt: row.created_at as string,
  }));
}
