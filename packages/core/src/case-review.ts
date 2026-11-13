// The automatic case review on read (TB-061a, ADR 0046): loads what the checks need in a few queries per request and
// calls `checkCase`. Reads only: no version, no `updatedAt`, no audit entry.
import type { Db } from "./db.ts";
import { getCase, listCases, type TestCase } from "./cases.ts";
import {
  caseScore,
  indexRequirement,
  MAX_COMPARED,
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
import { bigrams, similarityText } from "./case-similarity.ts";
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

/** Up to MAX_COMPARED candidates of a size that can reach the duplicate level, the closest in size first, from a list sorted by size. */
function nearest(sorted: Candidate[], size: number, selfKey: string): Candidate[] {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle]!.bigrams.size < size) low = middle + 1;
    else high = middle;
  }
  const smallest = Math.ceil((size * 2) / 3);
  const largest = Math.floor((size * 3) / 2);
  let left = low - 1;
  let right = low;
  const picked: Candidate[] = [];
  while (picked.length < MAX_COMPARED) {
    const before = left >= 0 && sorted[left]!.bigrams.size >= smallest ? sorted[left]! : null;
    const after = right < sorted.length && sorted[right]!.bigrams.size <= largest ? sorted[right]! : null;
    if (!before && !after) break;
    const next = before && (!after || size - before.bigrams.size <= after.bigrams.size - size) ? sorted[left--]! : sorted[right++]!;
    if (next.key !== selfKey) picked.push(next);
  }
  return picked;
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
      `SELECT c.key, c.title, c.steps, r.key AS requirement FROM cases c
       JOIN case_requirements cr ON cr.case_id = c.id JOIN requirements r ON r.id = cr.requirement_id
       WHERE c.project_id = ? AND c.status <> 'deprecated' AND r.key IN (SELECT value FROM json_each(?))`,
    )
    .all(projectId, requirementKeys) as Row[]) {
    let candidate = candidates.get(row.key as string);
    if (!candidate) {
      candidate = { key: row.key as string, bigrams: bigrams(similarityText({ title: row.title as string, steps: JSON.parse(row.steps as string) })) };
      candidates.set(candidate.key, candidate);
    }
    const list = byRequirement.get(row.requirement as string) ?? [];
    list.push(candidate);
    byRequirement.set(row.requirement as string, list);
  }
  // Sorted by size once per requirement, so a case finds the candidates of a size that can match by binary search.
  for (const list of byRequirement.values()) list.sort((a, b) => a.bigrams.size - b.bigrams.size);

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
      return { ...head, skipped: "deprecated", score: null, verdict: null, groupScores: NO_SCORES, counts: { met: 0, notMet: 0, flag: 0, notApplicable: 0 }, checks: [] };

    const linked = item.requirementKeys.flatMap((key) => indexes.get(key) ?? []);
    const own = candidates.get(item.key)?.bigrams;
    const similar = own ? [...new Set(item.requirementKeys.flatMap((key) => nearest(byRequirement.get(key) ?? [], own.size, item.key)))] : [];
    const context: CheckContext = {
      requirementTexts: item.requirementKeys.length ? linked.map((index) => index.text) : null,
      requirementIndexes: linked,
      otherCaseKeys,
      similar,
      ownBigrams: own,
      requirementChanged: null, // TB-058d records requirement changes
      flow: null, // TB-061b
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
    };
  });
}

export function caseChecks(db: Db, caseId: string, options: { group?: string } = {}): CaseChecks {
  const group = groupOf(options.group);
  const item = getCase(db, caseId);
  return review(db, item.projectId, [item], group)[0]!;
}

/** Every case of the folder and requirement (deprecated ones answer `skipped`), ordered by folder and key. */
export function projectChecks(db: Db, projectId: string, options: { folder?: string; requirement?: string; group?: string } = {}): { cases: CaseChecks[] } {
  const group = groupOf(options.group);
  let scope = listCases(db, projectId, { folder: options.folder });
  if (options.requirement) scope = scope.filter((item) => item.requirementKeys.includes(options.requirement!));
  return { cases: review(db, projectId, scope, group) };
}
