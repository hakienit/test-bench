// The rules report of a document generation (TB-058c, ADR 0050): per proposal and accepted case, each of the 11 authoring
// rules as computed by the case checks (ADR 0046), with the ISO/IEC/IEEE 29119-3 mapping. Computed on read, never stored.
// Holds keys, titles and fixed hints only: never test data, step data, preconditions or requirement text.
import { getJob } from "./agent-jobs.ts";
import { CHECKS, type Check, checkCase, secretLike } from "./case-checks.ts";
import { CASE_RULES } from "./case-rules.ts";
import { listCases } from "./cases.ts";
import type { Db } from "./db.ts";
import type { DocumentCoverage } from "./documents.ts";
import { linkedCases, listProposals, PROPOSAL_CHECKS, projectCaseKeys, proposalContext } from "./proposals.ts";
import { InputError } from "./validate.ts";

export type RuleKind = "computed" | "computed-and-heuristic" | "heuristic" | "person";
export type RuleOutcome = "met" | "not-met" | "flag" | "not-checked";

export interface RuleResult {
  rule: number;
  checks: string[];
  outcome: RuleOutcome;
  heuristic: boolean;
  label: null | "secret-like";
  hint: string;
}

export interface ReportRow {
  proposalId: string;
  status: "pending" | "accepted";
  caseKey: string | null;
  requirementKey: string;
  anchor: string;
  technique: string;
  title: string;
  results: RuleResult[];
}

export interface GenerationReport {
  schemaVersion: 1;
  jobId: string;
  documentId: string | null;
  document: string;
  generatedAt: string;
  summary: { meetEveryComputedRule: number; cases: number; pending: number; accepted: number; rejected: number; text: string };
  rules: Array<{ rule: number; text: string; kind: RuleKind }>;
  rows: ReportRow[];
  mapping: Array<{ item: string; field: string }>;
  mappingNote: string;
}

const KINDS: Record<number, RuleKind> = {
  1: "computed-and-heuristic",
  2: "computed",
  3: "heuristic",
  4: "computed-and-heuristic",
  5: "computed",
  6: "heuristic",
  7: "computed",
  8: "person",
  9: "computed",
  10: "heuristic",
  11: "person",
};

/** Criterion 76, in its order: a Test Bench field per test case specification information item, or "not recorded". */
export const MAPPING_29119: ReadonlyArray<{ item: string; field: string }> = [
  { item: "identifier", field: "Key" },
  { item: "objective", field: "Title and Objective" },
  { item: "priority", field: "Priority" },
  { item: "traceability", field: "Requirements with section anchor, and Risks" },
  { item: "preconditions", field: "Preconditions" },
  { item: "inputs", field: "Test data and step data" },
  { item: "expected results", field: "Expected result per step" },
  { item: "actual results", field: "not recorded" },
  { item: "environmental needs", field: "not recorded" },
  { item: "special procedural requirements", field: "not recorded" },
  { item: "intercase dependencies", field: "not recorded" },
  { item: "postconditions", field: "Postconditions" },
];

export const MAPPING_NOTE =
  "Test Bench fields mapped to the test case specification information items of ISO/IEC/IEEE 29119-3. The mapping is an aid, not an audit result.";

const DUPLICATE_TITLE = CHECKS.find((check) => check.id === "C3")!.title;
const PERSON = "left to a person";

/** The 11 rules of one row: rules 1-7 and 10 from their check, 9 from the duplicate check, 8 and 11 not checked. */
function ruleResults(checks: Check[], duplicate: Omit<RuleResult, "rule" | "checks" | "heuristic" | "label">): RuleResult[] {
  return CASE_RULES.map(({ id }): RuleResult => {
    if (id === 9) return { rule: 9, checks: ["duplicate"], heuristic: false, label: null, ...duplicate };
    const check = checks.find((item) => item.rule === id);
    if (!check) return { rule: id, checks: [], outcome: "not-checked", heuristic: false, label: null, hint: PERSON };
    const outcome = check.outcome === "not-applicable" ? "not-checked" : check.outcome;
    return { rule: id, checks: [check.id], outcome, heuristic: check.heuristic, label: check.label, hint: check.hint };
  });
}

/** Decision 8: rule 1 not "not met", rules 2, 4, 5, 7 and 9 met. */
const meetsEveryComputedRule = (results: RuleResult[]) =>
  results.every((result) => (result.rule === 1 ? result.outcome !== "not-met" : [2, 4, 5, 7, 9].includes(result.rule) ? result.outcome === "met" : true));

/** The report of one document job; 400 `not-a-document-job` on `job` for any other job. */
export function generationReport(db: Db, jobId: string): GenerationReport {
  const job = getJob(db, jobId);
  if (job.scenario !== "cases-from-documents") throw new InputError("job", "not-a-document-job");
  const documentId = typeof job.input.documentId === "string" ? job.input.documentId : null;
  const document = documentId ? (db.prepare("SELECT name FROM documents WHERE id = ?").get(documentId) as { name: string } | undefined) : undefined;
  const proposals = listProposals(db, job.projectId, { jobId });
  const count = (status: string) => proposals.filter((item) => item.status === status).length;

  // Accepted rows are checked on the case as it is now, with the same context; rule 9 is the case's C3 against the other
  // non-deprecated cases of the proposal's requirement.
  const accepted = proposals.filter((item) => item.status === "accepted" && item.caseKey);
  const otherCaseKeys = accepted.length ? projectCaseKeys(db, job.projectId) : new Set<string>();
  const current = accepted.length ? new Map(listCases(db, job.projectId).map((item) => [item.key, item])) : new Map();
  const twins = linkedCases(db, job.projectId, [...new Set(accepted.map((item) => item.requirementId))]);

  const rows = proposals.flatMap((item): ReportRow[] => {
    const head = { proposalId: item.id, requirementKey: item.requirementKey, anchor: item.anchor, technique: item.technique };
    const masked = (title: string) => (secretLike(title) ? "[secret-like title]" : title);
    if (item.status === "pending") {
      const twin = item.duplicateOf;
      const duplicate = twin
        ? { outcome: "not-met" as const, hint: `similar to ${twin.caseKey ?? "another draft"} (${twin.similarity}%)` }
        : { outcome: "met" as const, hint: DUPLICATE_TITLE };
      return [{ ...head, status: "pending", caseKey: null, title: masked(item.title ?? ""), results: ruleResults(item.checks, duplicate) }];
    }
    const found = item.status === "accepted" && item.caseKey ? current.get(item.caseKey) : undefined;
    if (!found) return [];
    const similar = (twins.get(item.requirementId) ?? []).map((twin) => ({ key: twin.caseKey!, bigrams: twin.bigrams }));
    const all = checkCase(found, { ...proposalContext(otherCaseKeys), similar });
    const c3 = all.find((check) => check.id === "C3")!;
    const duplicate = { outcome: c3.outcome === "not-applicable" ? ("not-checked" as const) : (c3.outcome as "met" | "not-met"), hint: c3.hint };
    return [
      {
        ...head,
        status: "accepted",
        caseKey: found.key,
        title: masked(found.title),
        results: ruleResults(
          all.filter((check) => PROPOSAL_CHECKS.includes(check.id)),
          duplicate,
        ),
      },
    ];
  });
  const meeting = rows.filter((row) => meetsEveryComputedRule(row.results)).length;
  return {
    schemaVersion: 1,
    jobId: job.id,
    documentId: document ? documentId : null,
    document: document?.name ?? "",
    generatedAt: new Date().toISOString(),
    summary: {
      meetEveryComputedRule: meeting,
      cases: rows.length,
      pending: count("pending"),
      // Accepted drafts whose case still exists, so pending + accepted = M.
      accepted: rows.filter((row) => row.status === "accepted").length,
      rejected: count("rejected"),
      text: `${meeting} of ${rows.length} cases meet every computed rule`,
    },
    rules: CASE_RULES.map(({ id, text }) => ({ rule: id, text, kind: KINDS[id]! })),
    rows,
    mapping: MAPPING_29119.map((entry) => ({ ...entry })),
    mappingNote: MAPPING_NOTE,
  };
}

const CELL: Record<RuleOutcome, string> = { met: "met", "not-met": "not met", flag: "flag (heuristic)", "not-checked": "not checked" };

/** The report as CSV rows (criterion 74, 76); the caller writes them with `csvTable`, which neutralises formulas and quotes. */
export function reportCsvRows(report: GenerationReport): string[][] {
  return [
    ["proposal_id", "status", "case_key", "requirement", "anchor", "technique", "title", ...CASE_RULES.map(({ id }) => `rule_${id}`)],
    ...report.rows.map((row) => [
      row.proposalId,
      row.status,
      row.caseKey ?? "",
      row.requirementKey,
      row.anchor,
      row.technique,
      row.title,
      ...row.results.map((result) => CELL[result.outcome] + (result.label ? " " + result.label : "")),
    ]),
    [],
    ["Summary", report.summary.text],
    [],
    ["ISO/IEC/IEEE 29119-3 information item", "Test Bench field (mapped to)"],
    ...report.mapping.map((entry) => [entry.item, entry.field]),
    [report.mappingNote],
  ];
}

/** The coverage matrix as CSV rows (criterion 80): lists space-joined, the same rows as the JSON. */
export function coverageCsvRows(coverage: DocumentCoverage): string[][] {
  return [
    ["requirement", "title", "anchor", "cases", "case_keys", "techniques", "latest_result", "latest_at", "pending_proposals", "flag"],
    ...coverage.requirements.map((row) => [
      row.key,
      row.title,
      row.anchor,
      String(row.cases),
      row.caseKeys.join(" "),
      row.techniques.join(" "),
      row.latest?.status ?? "",
      row.latest?.at ?? "",
      String(row.pending),
      row.flag ?? "",
    ]),
  ];
}
