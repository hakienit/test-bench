// The automatic case review on read (TB-061a, ADR 0046): loads what the checks need in a few queries per request and
// calls `checkCase`. Reads only: no version, no `updatedAt`, no audit entry.
import type { Db } from "./db.ts";
import { getCase, listCases, type TestCase } from "./cases.ts";
import {
  caseScore,
  indexRequirement,
  nearest,
  type RequirementIndex,
  caseVerdict,
  type Check,
  type CheckContext,
  type CheckGroup,
  checkCase,
  GROUPS,
  groupScores,
  normaliseText,
} from "./case-checks.ts";
import { storedCaseBigrams } from "./case-similarity.ts";
import { flowContexts, requirementFlows, type RequirementFlows } from "./flows.ts";
import { InputError } from "./validate.ts";

export interface CaseChecks {
  caseId: string;
  key: string;
  title: string;
  folder: string;
  status: string;
  version: number;
  executionType: string;
  skipped: null | "deprecated";
  score: number | null;
  verdict: "Blocked" | "Clear" | null;
  groupScores: Record<CheckGroup, number | null>;
  counts: { met: number; notMet: number; flag: number; notApplicable: number };
  /** Empty when skipped; only the group asked for when `group` is given (score and verdict still cover every check). */
  checks: Check[];
  /** The linked flow (TB-061b); null when the case has no link or is skipped. */
  flow: null | { flowId: string; name: string; forVersion: number };
}

type Row = Record<string, string | number | null>;

function groupOf(value: string | undefined): CheckGroup | undefined {
  if (value === undefined || value === "") return undefined;
  if (!(GROUPS as readonly string[]).includes(value)) throw new InputError("group", "invalid");
  return value as CheckGroup;
}

const NO_SCORES: CaseChecks["groupScores"] = { structure: null, business: null, flow: null, coverage: null, automation: null };

interface Candidate {
  key: string;
  bigrams: Set<string>;
}

/** One pass for every case of the scope: the project's keys, the linked requirement texts and the duplicate candidates are each one query. */
function review(db: Db, projectId: string, scope: TestCase[], group: CheckGroup | undefined): CaseChecks[] {
  const live = scope.filter((item) => item.status !== "deprecated");
  const requirementKeys = JSON.stringify([...new Set(live.flatMap((item) => item.requirementKeys))]);

  const otherCaseKeys = new Set((db.prepare("SELECT key FROM cases WHERE project_id = ?").all(projectId) as Row[]).map((row) => row.key as string));

  // Each linked requirement's text is normalised and indexed once per request, whatever mix of requirements the cases link.
  const indexes = new Map<string, RequirementIndex>();
  for (const row of db
    .prepare("SELECT key, body FROM requirements WHERE project_id = ? AND key IN (SELECT value FROM json_each(?)) AND body <> ''")
    .all(projectId, requirementKeys) as Row[])
    indexes.set(row.key as string, indexRequirement(normaliseText(row.body as string)));

  // Duplicate candidates: other non-deprecated cases sharing a requirement of the scope; their bigrams are computed once.
  const candidates = new Map<string, Candidate>();
  const byRequirement = new Map<string, Candidate[]>();
  for (const row of db
    .prepare(
      `SELECT c.key, c.title, c.steps, c.test_data, r.key AS requirement FROM cases c
       JOIN case_requirements cr ON cr.case_id = c.id JOIN requirements r ON r.id = cr.requirement_id
       WHERE c.project_id = ? AND c.status <> 'deprecated' AND r.key IN (SELECT value FROM json_each(?))`,
    )
    .all(projectId, requirementKeys) as Row[]) {
    let candidate = candidates.get(row.key as string);
    if (!candidate) {
      candidate = { key: row.key as string, bigrams: storedCaseBigrams(row.title as string, row.steps as string, row.test_data as string | null) };
      candidates.set(candidate.key, candidate);
    }
    const list = byRequirement.get(row.requirement as string) ?? [];
    list.push(candidate);
    byRequirement.set(row.requirement as string, list);
  }
  // Sorted by size once per requirement, so a case finds the candidates of a size that can match by binary search.
  for (const list of byRequirement.values()) list.sort((a, b) => a.bigrams.size - b.bigrams.size);

  // B2 (TB-058d): which linked requirements come from a document and which a version removed; which cases hold a review flag.
  const fromDocument = new Map<string, boolean>();
  for (const row of db
    .prepare("SELECT key, removed_at FROM requirements WHERE project_id = ? AND key IN (SELECT value FROM json_each(?)) AND document_id IS NOT NULL")
    .all(projectId, requirementKeys) as Row[])
    fromDocument.set(row.key as string, row.removed_at !== null);
  const liveIds = live.map((item) => item.id);
  const flagged = new Set(
    (db.prepare("SELECT DISTINCT case_id FROM case_review_flags WHERE case_id IN (SELECT value FROM json_each(?))").all(JSON.stringify(liveIds)) as Row[]).map(
      (row) => row.case_id as string,
    ),
  );
  // F1-F4 (TB-061b): the links of the scope and their flows, two queries.
  const flows = flowContexts(db, liveIds);
  const changed = (item: TestCase): CheckContext["requirementChanged"] => {
    const linked = item.requirementKeys.filter((key) => fromDocument.has(key));
    if (!linked.length) return null;
    if (linked.some((key) => fromDocument.get(key))) return "removed";
    return flagged.has(item.id);
  };

  return scope.map((item): CaseChecks => {
    const head = {
      caseId: item.id,
      key: item.key,
      title: item.title,
      folder: item.folder,
      status: item.status,
      version: item.version,
      executionType: item.executionType,
    };
    if (item.status === "deprecated")
      return { ...head, skipped: "deprecated", score: null, verdict: null, groupScores: NO_SCORES, counts: { met: 0, notMet: 0, flag: 0, notApplicable: 0 }, checks: [], flow: null };
    const link = flows.get(item.id);

    const linked = item.requirementKeys.flatMap((key) => indexes.get(key) ?? []);
    const own = candidates.get(item.key)?.bigrams;
    const similar = own ? [...new Set(item.requirementKeys.flatMap((key) => nearest(byRequirement.get(key) ?? [], own.size, (other) => other.key !== item.key)))] : [];
    const context: CheckContext = {
      requirementTexts: item.requirementKeys.length ? linked.map((index) => index.text) : null,
      requirementIndexes: linked,
      otherCaseKeys,
      similar,
      ownBigrams: own,
      requirementChanged: changed(item),
      flow: link?.context ?? null,
    };
    const results = checkCase(item, context);
    const count = (outcome: Check["outcome"]) => results.filter((result) => result.outcome === outcome).length;
    return {
      ...head,
      skipped: null,
      score: caseScore(results),
      verdict: caseVerdict(results),
      groupScores: groupScores(results),
      counts: { met: count("met"), notMet: count("not-met"), flag: count("flag"), notApplicable: count("not-applicable") },
      checks: group ? results.filter((result) => result.group === group) : results,
      flow: link ? { flowId: link.flowId, name: link.name, forVersion: link.context.forVersion } : null,
    };
  });
}

export function caseChecks(db: Db, caseId: string, options: { group?: string } = {}): CaseChecks {
  const group = groupOf(options.group);
  const item = getCase(db, caseId);
  return review(db, item.projectId, [item], group)[0]!;
}

/**
 * Every case of the folder and requirement (deprecated ones answer `skipped`), ordered by folder and key; with a requirement,
 * also its flows' coverage (C2, TB-061b), else `requirement` is null.
 */
export function projectChecks(
  db: Db,
  projectId: string,
  options: { folder?: string; requirement?: string; group?: string } = {},
): { cases: CaseChecks[]; requirement: RequirementFlows | null } {
  const group = groupOf(options.group);
  let scope = listCases(db, projectId, { folder: options.folder });
  if (options.requirement) scope = scope.filter((item) => item.requirementKeys.includes(options.requirement!));
  return { cases: review(db, projectId, scope, group), requirement: options.requirement ? requirementFlows(db, projectId, options.requirement) : null };
}
