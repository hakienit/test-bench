import { request } from "./api";

export type CheckGroup = "structure" | "business" | "flow" | "coverage" | "automation";
export type CheckOutcome = "met" | "not-met" | "flag" | "not-applicable";
export type CheckSeverity = "blocker" | "major" | "minor";

/** One automatic check of a case (TB-061, ADR 0046). A `flag` is always heuristic. */
export interface Check {
  id: string;
  group: CheckGroup;
  severity: CheckSeverity;
  /** The TB-050 authoring rule the check belongs to. */
  rule: number | null;
  title: string;
  outcome: CheckOutcome;
  heuristic: boolean;
  label: null | "secret-like";
  /** Plain text, never empty; a met check's hint is its title. */
  hint: string;
  /** Step numbers the hint names. */
  steps: number[];
}

export interface CaseChecks {
  caseId: string;
  key: string;
  title: string;
  folder: string;
  status: "draft" | "ready" | "deprecated";
  version: number;
  executionType: string;
  skipped: null | "deprecated";
  /** Whole percent 0-100; null when nothing applies or the case is skipped. */
  score: number | null;
  verdict: "Blocked" | "Clear" | null;
  groupScores: Record<CheckGroup, number | null>;
  counts: { met: number; notMet: number; flag: number; notApplicable: number };
  /** Empty when skipped; filtered by the `group` of the request. */
  checks: Check[];
  /** The flow the case's steps are mapped to (TB-061b); null without a mapping. Optional so older answers still type-check. */
  flow?: null | { flowId: string; name: string; forVersion: number };
}

/** Requirement-level C2 (TB-061b), read with `projectChecks(projectId, { requirement })`; the screen for it is TB-061e. */
export interface RequirementFlows {
  key: string;
  c2: { outcome: CheckOutcome; hint: string };
  flows: Array<{ flowId: string; name: string; covered: number; total: number }>;
}

export interface ProjectChecksFilter {
  folder?: string;
  requirement?: string;
  group?: CheckGroup;
}

const query = (params: Record<string, string | undefined>) => {
  const search = new URLSearchParams(Object.entries(params).filter((entry): entry is [string, string] => Boolean(entry[1])));
  return search.size ? "?" + search : "";
};

export const reviewApi = {
  caseChecks: (caseId: string, group?: CheckGroup) => request<CaseChecks>("GET", `/cases/${caseId}/checks${query({ group })}`),
  projectChecks: (projectId: string, filter: ProjectChecksFilter = {}) => request<{ cases: CaseChecks[]; requirement?: RequirementFlows | null }>("GET", `/projects/${projectId}/checks${query({ ...filter })}`),
};
