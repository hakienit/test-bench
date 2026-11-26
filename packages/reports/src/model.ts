import type { GateCheck } from "@test-bench/core/gate-check";

/** Report kinds, their file formats and the three layouts a person chooses from when exporting. */
export const REPORT_KINDS = ["run", "cycle", "cases", "summary", "gate"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

export const REPORT_STYLES = ["executive", "formal", "analysis"] as const;
export type ReportStyle = (typeof REPORT_STYLES)[number];

export type ReportFormat = "html" | "pdf" | "docx" | "xlsx" | "csv" | "json";

/** HTML is the main format of every report; the others only where someone uses them. */
export const REPORT_FORMATS: Record<ReportKind, ReportFormat[]> = {
  run: ["html", "pdf", "xlsx", "csv", "json"],
  cycle: ["html", "pdf", "xlsx", "docx"],
  cases: ["html", "pdf", "docx", "xlsx", "csv", "json"],
  summary: ["html", "pdf"],
  gate: ["html", "pdf", "docx"],
};

/** The layout each kind opens with when nobody picked one. */
export const DEFAULT_STYLE: Record<ReportKind, ReportStyle> = {
  run: "analysis",
  cycle: "executive",
  cases: "formal",
  summary: "executive",
  gate: "formal",
};

export const KIND_TITLES: Record<ReportKind, string> = {
  run: "Test run report",
  cycle: "Manual QC report",
  cases: "Test specification",
  summary: "Test summary report",
  gate: "Release readiness report",
};

/** P passed, F failed, K flaky, B blocked, N no result. */
export type HistoryMark = "P" | "F" | "K" | "B" | "N";

/** Product defect, test (automation) issue, environment issue, or not classified yet. */
export type FailureCategory = "product" | "test" | "environment" | "investigate";

export interface ReportRun {
  id: string;
  label: string;
  suite: string;
  kind: string;
  status: string;
  createdAt: string;
  durationMs: number;
  total: number;
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
  environment: string | null;
  target: string | null;
}

/** A numbered step of an automated test, as the run recorded it (errors of failed steps are redacted already). */
export interface ResultStep {
  number: number;
  title: string;
  status: string;
  durationMs: number;
  error?: string;
}

export interface RunDetail extends ReportRun {
  /** The run record as the account exporting may read it (TB-052): null where it is withheld or the run has none. */
  baseUrl: string | null;
  production: boolean | null;
  /** Display text: the version, "unknown", "not exposed" or "not recorded"; null when withheld from the account. */
  appVersion: string | null;
  /** Display text: the commit, plus " (uncommitted changes)", "unknown" or "not recorded"; null when withheld from the account. */
  testCommit: string | null;
  /** Requested case keys that matched no test. */
  notFound: string[];
  results: Array<{
    caseId: string;
    title: string;
    status: string;
    flaky: boolean;
    retries: number;
    durationMs: number;
    message: string | null;
    caseKey?: string | null;
    caseVersion?: number | null;
    steps?: ResultStep[] | null;
  }>;
  previous: { passed: number; total: number } | null;
  newFailures: string[];
  recovered: string[];
  /** `decision`, `checks` and `override` (TB-073) are the live gate view; data without them reads from `passed`. */
  gate: {
    passed: boolean;
    blocking: number;
    quarantined: number;
    decision?: "passed" | "failed" | "overridden";
    checks?: GateCheck[];
    /** `byName` is null when withheld from an external account or not recorded. */
    override?: { reason: string; byName: string | null; at: string } | null;
  } | null;
}

/** A run's gate in a few words: "passes", "overridden" or "failed: " and the checks not met. */
export function gateText(gate: RunDetail["gate"]): string {
  if (!gate) return "—";
  const decision = gate.decision ?? (gate.passed ? "passed" : "failed");
  if (decision !== "failed") return decision === "passed" ? "passes" : "overridden";
  const unmet = (gate.checks ?? []).filter((c) => !c.met).map((c) => {
    const [name, limit, actual] = gateCheckText(c);
    return `${name.toLowerCase()} ${limit} (${actual})`;
  });
  return "failed: " + (unmet.length ? unmet.join(", ") : `${gate.blocking} blocking`);
}

/** The gate of a suite's latest finished run: live, plus the override with the checks it overrode. */
export interface ReportGate {
  suite: string;
  runId: string;
  ruleVersion: number;
  decision: "passed" | "failed" | "overridden";
  checks: GateCheck[];
  /** `byName` is null when withheld from an external account or not recorded. */
  override: { reason: string; byName: string | null; at: string; ruleVersion: number; checks: GateCheck[] } | null;
}

export interface CycleDetail {
  name: string;
  tester: string;
  environment: string | null;
  createdAt: string;
  status: string;
  counts: Record<"passed" | "failed" | "blocked" | "skipped" | "untested", number>;
  items: Array<{
    key: string;
    title: string;
    module: string;
    priority: string;
    status: string;
    executedAt: string | null;
    /** Display name of who saved the result (TB-051); null when not recorded or withheld from an external account. */
    executedBy: string | null;
    defectKey: string | null;
    /** File names of the item's evidence, never content; empty for an external account. */
    evidence: string[];
    note: string;
    steps: Array<{ action: string; expected: string; status: string; actual: string }>;
  }>;
}

/** Who ran a case row: "—" for a case not run, "not recorded" for a result saved before executors were kept. */
export const executorText = (item: Pick<CycleDetail["items"][number], "executedBy" | "status">) => item.executedBy ?? (item.status === "untested" ? "—" : "not recorded");

/** "3 cases not executed" for an open cycle with untested items, else null (a closed cycle lists them as deviations). */
export const notExecuted = (c: Pick<CycleDetail, "status" | "counts">) => (c.status === "open" && c.counts.untested ? `${c.counts.untested} case${c.counts.untested === 1 ? "" : "s"} not executed` : null);

/** Cases that did not pass: failed, blocked, skipped or not run. */
export const cycleDeviations = (c: CycleDetail) => c.items.filter((i) => i.status !== "passed");

export interface ReportData {
  project: string;
  /** Free text from the person exporting, e.g. "2.4.0-rc.3". */
  release: string | null;
  scope: string | null;
  environment: string | null;
  from: string;
  to: string;
  author: string;
  approvers: string[];
  generatedAt: string;
  /** Marks fictional data (previews and tests). */
  sample?: boolean;
  runs: ReportRun[];
  suites: Array<{ name: string; kind: string; last: ReportRun | null; history: HistoryMark[] }>;
  failures: Array<{ caseId: string; title: string; suite: string; message: string | null; signature: string; category: FailureCategory; retries: number; tracked: boolean }>;
  flaky: Array<{ caseId: string; title: string; suite: string; history: string; flips: number }>;
  slowest: Array<{ caseId: string; title: string; suite: string; durationMs: number; previousMs: number | null }>;
  modules: Array<{ name: string; total: number; passed: number; failed: number; flaky: number; notRun: number }>;
  requirements: Array<{ key: string; title: string; cases: number; passed: number; failed: number; notRun: number }>;
  manual: {
    counts: Record<"passed" | "failed" | "blocked" | "skipped" | "untested", number>;
    byModule: Array<{ name: string; passed: number; failed: number; blocked: number; skipped: number; untested: number }>;
    testers: Array<{ name: string; executed: number; failed: number }>;
  } | null;
  defects: Array<{ key: string; title: string; severity: string | null; status: string | null; cases: string[] }>;
  deviations: string[];
  risks: Array<{ risk: string; likelihood: string; impact: string; mitigation: string }>;
  run: RunDetail | null;
  cycle: CycleDetail | null;
  cases: Array<{ key: string; title: string; module: string; priority: string; owner: string; type: string; last: string | null; steps: Array<{ action: string; expected: string }>; requirements: string[] }>;
  /** Release readiness report only (TB-073): the gate of each suite's latest finished run. */
  gates?: ReportGate[];
}

const GATE_RULE: Record<string, string> = {
  completed: "Run finished",
  maxFailed: "Blocking failures at most",
  minPassRate: "Pass rate at least",
  maxFlaky: "Flaky cases at most",
  requireEnvironment: "Environment recorded",
};
const percent = (rule: string, value: number) => (rule === "minPassRate" ? value + "%" : String(value));

/** A gate check as text cells: rule, limit, actual, result. */
export function gateCheckText(check: GateCheck): [string, string, string, string] {
  const limit = check.limit === null ? "off" : typeof check.limit === "boolean" ? (check.limit ? "yes" : "no") : percent(check.rule, check.limit);
  const actual = check.actual === null ? "—" : typeof check.actual === "number" ? percent(check.rule, check.actual) : check.actual;
  return [GATE_RULE[check.rule] ?? check.rule, limit, actual, check.met ? "Met" : "Not met"];
}

export const GATE_DECISION: Record<ReportGate["decision"], string> = { passed: "Passed", failed: "Failed", overridden: "Overridden" };

/** Rows of the gate section every layout prints: the live checks, then each override with the checks it overrode. */
export function gateTables(gates: ReportGate[]) {
  return {
    checks: gates.flatMap((g) => g.checks.map((c) => [g.suite, g.runId, `v${g.ruleVersion}`, GATE_DECISION[g.decision], ...gateCheckText(c)])),
    overrides: gates.flatMap((g) =>
      g.override
        ? [[g.suite, g.runId, g.override.reason, g.override.byName ?? "—", g.override.at, `v${g.override.ruleVersion}: ` + g.override.checks.map((c) => gateCheckText(c).join(" ")).join("; ")]]
        : [],
    ),
    checksHead: ["Suite", "Run", "Rules", "Decision", "Check", "Limit", "Actual", "Result"],
    overridesHead: ["Suite", "Run", "Reason", "By", "At", "Checks overridden"],
  };
}

/** PDF refuses reports with more rows than this (ADR 0014); HTML, DOCX and XLSX have no limit. */
export const PDF_ROW_LIMIT = 1000;
/** A print is stopped after this many seconds, locally and in the hosted `pdf` service. */
export const PDF_SECONDS = 60;

/** Rows a PDF of this kind prints; summary and gate are not counted, so only the print time limit stops a very long one. */
export function pdfRows(kind: ReportKind, data: ReportData): number {
  if (kind === "run") return data.run?.results.length ?? 0;
  if (kind === "cycle") return data.cycle?.items.length ?? 0;
  if (kind === "cases") return data.cases.length;
  return 0;
}
