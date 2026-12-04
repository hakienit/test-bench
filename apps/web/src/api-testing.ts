import { ApiError, type Artifact, type Input, MESSAGES, params, type Project, request } from "./api";

export interface Step {
  /** 1-based position in the case version; the server adds it. */
  number: number;
  action: string;
  expected: string;
  /** Test data for this step; "" when none. */
  data: string;
}

export type ExecutionType = "manual" | "automation_candidate" | "automated";

export const EXECUTION_TYPES: Array<{ id: ExecutionType; label: string }> = [
  { id: "manual", label: "Manual" },
  { id: "automation_candidate", label: "Automation candidate" },
  { id: "automated", label: "Automated" },
];

export interface CaseAutomation {
  specFile: string;
  testTitle: string;
  commit: string | null;
  /** The case version the automated test was written for. */
  forVersion: number;
}

export interface TestCase {
  id: string;
  projectId: string;
  key: string;
  title: string;
  folder: string;
  category: string;
  priority: string;
  owner: string;
  preconditions: string[];
  steps: Step[];
  tags: string[];
  status: string;
  source: "manual" | "import" | "ai";
  version: number;
  requirementKeys: string[];
  objective: string;
  testData: string[];
  postconditions: string[];
  riskKeys: string[];
  executionType: ExecutionType;
  estimateMinutes: number | null;
  /** Absent for external accounts (hosted): the link names repositories and commits. */
  automation?: CaseAutomation | null;
  updatedAt: string;
  /** Tester name of the last change; "" when unknown. */
  updatedBy: string;
}

export interface SyncResult {
  at: string;
  ok: boolean;
  error?: "share-folder-unavailable" | "share-folder-invalid" | "tester-name-required";
  written: number;
  applied: number;
  conflicts: number;
  skipped: Array<{ file: string; field: string; error: string }>;
  attention: Array<{ file: string; reason: "invalid-json" | "conflict-markers" | "conflicted-copy" | "unknown-file" | "too-large" }>;
}

export interface ShareItem {
  shareId: string;
  caseId: string | null;
  key: string;
  state: "pending" | "conflict" | "key-clash" | "kept";
  reason: "changed-both" | "deleted-remote" | "has-results" | "in-baseline" | null;
  by: string | null;
  at: string | null;
}

export interface ShareStatus {
  folder: string | null;
  lastSync: SyncResult | null;
  running: boolean;
  items: ShareItem[];
}

export interface Requirement {
  id: string;
  key: string;
  title: string;
  url: string | null;
  /** The document it was loaded from (TB-058); null, "" and 0 for a requirement typed by hand and for external accounts. */
  documentId: string | null;
  source: string;
  anchor: string;
  textLength: number;
  /** The version of its document that last wrote this requirement (TB-058d); null without a document and for external accounts. */
  documentVersion: number | null;
  /** When a newer version of its document dropped it; the requirement and its links stay. Null for external accounts. */
  removedAt: string | null;
}

/** The text of an earlier version of a requirement, replaced by a newer version of its document. */
export interface RequirementRevision {
  version: number;
  title: string;
  anchor: string;
  text: string;
  replacedAt: string;
}

export type ItemStatus = "untested" | "passed" | "failed" | "blocked" | "skipped";

export interface PlanScope {
  caseKeys: string[];
  folders: string[];
}

/** TB-075. `baseline` and `decision` are null until slices 075b and 075c fill them. */
export interface Plan {
  id: string;
  projectId: string;
  name: string;
  description: string;
  createdAt: string;
  scope: PlanScope;
  environmentId: string | null;
  /** The environment's current name; the saved name once it is deleted. */
  environmentName: string | null;
  environmentDeleted: boolean;
  startDate: string | null;
  endDate: string | null;
  /** The pinned gate rule version; null follows the project's current one. */
  exitRuleVersion: number | null;
  exitCriteria: { version: number; rules: GateRules };
  currentRuleVersion: number;
  /** Sent back with every save; a changed count means someone else saved first (409 plan-changed). */
  editCount: number;
  revisionOf: { id: string; name: string } | null;
  baseline: null | { frozenAt: string; frozenByName: string | null; caseCount: number; skipped: number };
  decision: null | Decision;
}

/** One suite's gate at the moment of a decision or reading (TB-075c). `override.byName` is null for an external account. */
export interface Evaluation {
  suiteId: string;
  suite: string;
  runId: string | null;
  /** Of the evaluated run: how it was made ("ingest" is a CI upload, "legacy" an imported run), what it targeted and how many results it held. */
  source?: "native" | "legacy" | "ingest";
  target?: string;
  total?: number;
  ruleVersion: number;
  checks: GateCheck[];
  quarantined: string[];
  decision: "passed" | "failed" | "overridden" | "no-run";
  override: null | { reason: string; byName: string | null; at: string; evaluation: { ruleVersion: number; checks: GateCheck[]; quarantined: string[] } };
}

/** A cycle of the plan with its result counts at that moment. */
export interface CycleSnapshot {
  cycleId: string;
  name: string;
  status: "open" | "closed";
  counts: Record<ItemStatus, number>;
}

/** The recorded go/no-go; never changes. `ruleVersion` is the exit criteria it was judged by, `currentRuleVersion` the project's version at decision time. */
export interface Decision {
  decision: "go" | "no-go";
  reason: string;
  at: string;
  byName: string | null;
  gatePassed: boolean;
  ruleVersion: number;
  currentRuleVersion: number;
  environmentName: string;
  evaluations: Evaluation[];
  cycles: CycleSnapshot[];
}

/** The live gate per suite and the cycle counts a decision would freeze; `fingerprint` names what the person saw. */
export interface Readiness {
  ruleVersion: number;
  currentRuleVersion: number;
  environmentName: string | null;
  startDate: string | null;
  evaluations: Evaluation[];
  cycles: CycleSnapshot[];
  gatePassed: boolean;
  fingerprint: string;
}

/** One case of a plan's baseline (TB-075b). `state` is "changed" once the case's current version is above the frozen one. */
export interface BaselineItem {
  caseId: string;
  /** The key at the freeze. */
  key: string;
  /** The title of the frozen version. */
  title: string;
  frozenVersion: number;
  currentVersion: number;
  state: "unchanged" | "changed";
}

/** Frozen: the stored rows. Not frozen: a preview of what a freeze would store now (`items` holds at most the first 2000). */
export interface Baseline {
  frozen: boolean;
  frozenAt: string | null;
  frozenByName: string | null;
  count: number;
  skipped: number;
  items: BaselineItem[];
}

/** The fields of a plan the server accepts; a field left out keeps its value on a save. */
export interface PlanFields {
  name: string;
  description: string;
  scope: PlanScope;
  environmentId: string | null;
  startDate: string | null;
  endDate: string | null;
  exitRuleVersion: number | null;
}

export interface Cycle {
  id: string;
  projectId: string;
  planId: string | null;
  name: string;
  environmentId: string | null;
  tester: string;
  status: "open" | "closed";
  createdAt: string;
  counts: Record<ItemStatus, number>;
}

export interface CycleItem {
  caseId: string;
  seq: number;
  caseVersion: number;
  status: ItemStatus;
  note: string;
  defectKey: string | null;
  executedAt: string | null;
  /** Who saved the result; the names are null for external accounts and when no tester name is set. */
  executedBy: string | null;
  executedByName: string | null;
  /** Sent back with the next save; the server answers 409 conflict when someone else saved meanwhile. */
  revision: number;
  /** Hosted only: who the case is assigned to; null locally, when unassigned and for external accounts. */
  assignee: { username: string; name: string } | null;
  stepResults: StepResult[];
  /** TB-075b: the version the plan's baseline holds for this case; null without a frozen plan or when the case is not in it. */
  baselineVersion?: number | null;
  /** True when the plan is frozen and this item is not at the baseline version (also for a case outside it). */
  differsFromBaseline?: boolean;
  case: {
    key: string;
    title: string;
    folder: string;
    priority: string;
    preconditions: string[];
    objective: string;
    testData: string[];
    postconditions: string[];
    steps: Step[];
  };
}

export interface HistoryEntry {
  status: ItemStatus;
  executedBy: string | null;
  executedByName: string | null;
  at: string;
  /** Since TB-072; absent or null on saves made before it. */
  note?: string | null;
  defectKey?: string | null;
  revision?: number | null;
  stepResults?: StepResult[] | null;
}

/** What a save answers per case: the item's result fields and its history. */
export interface ItemResult extends Pick<CycleItem, "status" | "note" | "defectKey" | "executedAt" | "executedBy" | "executedByName" | "revision" | "stepResults"> {
  caseId: string;
  history: Array<Omit<HistoryEntry, "note" | "stepResults">>;
}

export interface StepResult {
  status: ItemStatus;
  actual: string;
}

export interface CaseRef {
  caseId: string;
  title: string;
}

export interface Comparison {
  previousRunId: string | null;
  newFailures: CaseRef[];
  stillFailing: CaseRef[];
  recovered: CaseRef[];
  firstTimeFailures: CaseRef[];
  groups: Array<{ signature: string; cases: CaseRef[] }>;
}

export interface GateRules {
  maxFailed: number;
  minPassRate: number | null;
  maxFlaky: number | null;
  requireEnvironment: boolean;
  /** Lighthouse budgets (TB-077b): a key is present only when the budget is on. */
  maxLcpMs?: number;
  maxTbtMs?: number;
  maxCls?: number;
  minPerformanceScore?: number;
  /** TB-082: present only when on. */
  loadThresholds?: true;
  /** TB-081b: present only when on. */
  noOpenHighFindings?: true;
  /** TB-080: 0 to 100000, present only when on; 0 means "no new serious violation". */
  maxNewSerious?: number;
}

export interface GateCheck {
  rule: "completed" | "maxFailed" | "minPassRate" | "maxFlaky" | "requireEnvironment" | "maxLcpMs" | "maxTbtMs" | "maxCls" | "minPerformanceScore" | "loadThresholds" | "noOpenHighFindings" | "maxNewSerious";
  limit: number | boolean | null;
  actual: number | string | null;
  met: boolean;
}

export interface Gate {
  passed: boolean;
  blockingFailures: number;
  quarantinedFailures: number;
  quarantined: string[];
  ruleVersion: number;
  evaluatedAt: string;
  checks: GateCheck[];
  decision: "passed" | "failed" | "overridden";
  /** Names the evaluation a person saw; the override sends it back so a changed gate is refused (409 gate-changed). */
  fingerprint: string;
  /** Plain text; `byName` is null for an external account. `evaluation` is what the override overrode. */
  override: null | { reason: string; byName: string | null; at: string; evaluation: { ruleVersion: number; checks: GateCheck[]; quarantined: string[] } };
}

/** Lighthouse values of one URL in one run (TB-077): times in ms, CLS with 3 decimals, scores 0-100; null is "not measured", never 0. */
export interface Metrics {
  lcpMs: number | null;
  fcpMs: number | null;
  tbtMs: number | null;
  speedIndexMs: number | null;
  cls: number | null;
  performance: number | null;
  accessibility: number | null;
  bestPractices: number | null;
  seo: number | null;
}

/** Scores: points lower. lcpMs and tbtMs: percent worse (null when the previous was 0). cls: the increase. */
export interface Drop {
  metric: "performance" | "accessibility" | "bestPractices" | "seo" | "lcpMs" | "tbtMs" | "cls";
  previous: number;
  current: number;
  change: number | null;
}

export interface PerformanceRow {
  runId: string;
  createdAt: string;
  environmentName: string | null;
  runs: number;
  values: Metrics;
  /** The newest older row of the same suite, environment, URL and occurrence; null when none. */
  previous: Metrics | null;
  drops: Drop[];
}

export interface PerformanceUrl {
  /** Stored (redacted) URL: text only, never a link. */
  url: string;
  /** 1; 2, 3… only when an earlier row of the same run has the same stored URL. */
  occurrence: number;
  /** Newest first, at most 20; rows[0] is this run. */
  rows: PerformanceRow[];
}

/** `applicable` is false for a run that is not a Lighthouse run: show no panel. */
export interface Performance {
  applicable: boolean;
  truncated: boolean;
  urls: PerformanceUrl[];
}

/** Load-test values of one scenario in one run (TB-082): null is "not reported", never 0. */
export interface LoadValues {
  requests: number | null;
  /** 0-1. */
  errorRate: number | null;
  avgMs: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  requestsPerSecond: number | null;
}

export interface LoadThreshold {
  name: string;
  ok: boolean;
}

/** p95Ms and requestsPerSecond: percent worse (p95Ms: null when the previous was 0); errorRate: the increase. */
export interface LoadDrop {
  metric: "p95Ms" | "errorRate" | "requestsPerSecond";
  previous: number;
  current: number;
  change: number | null;
}

export interface LoadRow {
  runId: string;
  createdAt: string;
  environmentName: string | null;
  values: LoadValues;
  breached: number;
  thresholdCount: number;
  previous: LoadValues | null;
  drops: LoadDrop[];
}

/** `scenarios` is empty for a run without a summary. Rows are newest first, at most 20; rows[0] is this run. */
export interface LoadPanel {
  scenarios: Array<{ name: string; occurrence: number; thresholds: LoadThreshold[]; rows: LoadRow[] }>;
}

/** Accessibility scan of one URL in one run (TB-080); `newSerious` is null for the first scan of the URL in its group. */
export interface AccessibilityCounts {
  critical: number;
  serious: number;
  moderate: number;
  minor: number;
  notRated: number;
  elements: number;
}

export interface AccessibilityRow {
  runId: string;
  createdAt: string;
  environmentName: string | null;
  counts: AccessibilityCounts;
  newSerious: number | null;
}

/** `urls` is empty for a run without a scan. Rows are newest first, at most 20; rows[0] is this run. */
export interface AccessibilityPanel {
  urls: Array<{ url: string; rows: AccessibilityRow[] }>;
}

/** Version 0 is the default (nothing saved): `createdAt` and `createdByName` are null; `createdByName` is null for external accounts too. */
export interface GateRulesVersion {
  version: number;
  rules: GateRules;
  note: string;
  createdAt: string | null;
  createdByName: string | null;
}

export interface Quarantine {
  caseKey: string;
  reason: string;
  owner: string;
  expiresAt: string;
}

export interface Defect {
  id: string;
  key: string;
  url: string | null;
  title: string;
  caseKey: string | null;
  runId: string | null;
}

export interface Tracker {
  kind: "gitlab" | "jira";
  baseUrl: string;
  projectKey: string;
  tokenSecret: string;
  userSecret: string | null;
}

export interface TraceCase {
  key: string;
  title: string;
  status: string;
  automated: { status: string; runId: string; at: string } | null;
  manual: { status: string; cycleId: string; at: string } | null;
  defects: Array<{ key: string; url: string | null }>;
}

export interface Traceability {
  requirements: Array<{ id: string; key: string; title: string; url: string | null; covered: boolean; cases: TraceCase[] }>;
  unlinkedCases: TraceCase[];
  /** Cases that exist only as automatic results (no saved case): not part of the matrix. */
  resultOnlyCases: number;
}

export async function upload<T>(path: string, file: File): Promise<T> {
  const response = await fetch("/api/v1" + path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/octet-stream" },
    body: file,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, data.error ?? "request-failed", data.field);
  return data as T;
}

export const testApi = {
  cases: (projectId: string, filters: Record<string, string | undefined> = {}) =>
    request<TestCase[]>("GET", `/projects/${projectId}/cases` + params(filters)),
  createCase: (projectId: string, input: Input) => request<TestCase>("POST", `/projects/${projectId}/cases`, input),
  getCase: (id: string) => request<TestCase>("GET", `/cases/${id}`),
  updateCase: (id: string, input: Input) => request<TestCase>("PATCH", `/cases/${id}`, input),
  deleteCase: (id: string) => request<void>("DELETE", `/cases/${id}`),
  versions: (id: string) => request<Array<TestCase & { createdAt: string; author: string }>>("GET", `/cases/${id}/versions`),
  tester: () => request<{ name: string | null; suggested: string }>("GET", "/tester"),
  setTester: (name: string) => request<{ name: string }>("PUT", "/tester", { name }),
  share: (projectId: string) => request<ShareStatus>("GET", `/projects/${projectId}/share`),
  setShare: (projectId: string, path: string) => request<ShareStatus>("PUT", `/projects/${projectId}/share`, { path }),
  removeShare: (projectId: string) => request<void>("DELETE", `/projects/${projectId}/share`),
  syncShare: (projectId: string) => request<SyncResult>("POST", `/projects/${projectId}/share/sync`, {}),
  resolveShare: (projectId: string, input: { shareId: string; choice: "mine" | "theirs" | "rename"; key?: string }) =>
    request<ShareStatus>("POST", `/projects/${projectId}/share/resolve`, input),
  joinShare: (path: string) =>
    request<{ project: Project; imported: { cases: number; requirements: number }; status: ShareStatus }>("POST", "/share/join", { path }),
  importCases: (projectId: string, format: string, file: File) =>
    upload<{ created: number; updated: number; unchanged: number }>(`/projects/${projectId}/cases/import?format=${format}`, file),
  templateUrl: (format: string) => `/api/v1/case-template?format=${format}`,
  requirements: (projectId: string) => request<Requirement[]>("GET", `/projects/${projectId}/requirements`),
  /** Internal accounts only (view-internal): carries the requirement's text. */
  requirement: (id: string) => request<Requirement & { text: string; instructionLike: boolean; revisions: RequirementRevision[]; revisionsTotal: number }>("GET", `/requirements/${id}`),
  createRequirement: (projectId: string, input: Input) => request<Requirement>("POST", `/projects/${projectId}/requirements`, input),
  deleteRequirement: (id: string) => request<void>("DELETE", `/requirements/${id}`),
  traceability: (projectId: string) => request<Traceability>("GET", `/projects/${projectId}/traceability`),
  plans: (projectId: string) => request<Plan[]>("GET", `/projects/${projectId}/plans`),
  createPlan: (projectId: string, input: Pick<PlanFields, "name"> & Partial<PlanFields>) => request<Plan>("POST", `/projects/${projectId}/plans`, input),
  plan: (id: string) => request<Plan>("GET", `/plans/${id}`),
  updatePlan: (id: string, input: { editCount: number } & Partial<PlanFields>) => request<Plan>("PATCH", `/plans/${id}`, input),
  baseline: (planId: string) => request<Baseline>("GET", `/plans/${planId}/baseline`),
  /** 201; refused with 400 no-cases or too-many (field scope), 409 already-frozen. */
  freeze: (planId: string) => request<Baseline>("POST", `/plans/${planId}/baseline`, {}),
  /** 201 with the new plan; refused with 400 too-many (field plans), 409 not-frozen. */
  revise: (planId: string) => request<Plan>("POST", `/plans/${planId}/revisions`, {}),
  readiness: (planId: string) => request<Readiness>("GET", `/plans/${planId}/readiness`),
  /** 201 with the plan; refused with 400 invalid (field decision, reason or fingerprint), 409 already-decided, baseline-missing, environment-missing or evaluation-changed. */
  recordDecision: (planId: string, input: { decision: "go" | "no-go"; reason: string; fingerprint: string }) => request<Plan>("POST", `/plans/${planId}/decision`, input),
  cycles: (projectId: string) => request<Cycle[]>("GET", `/projects/${projectId}/cycles`),
  createCycle: (projectId: string, input: Input) => request<Cycle>("POST", `/projects/${projectId}/cycles`, input),
  cycle: (id: string) => request<Cycle & { items: CycleItem[]; trackerConfigured: boolean }>("GET", `/cycles/${id}`),
  cycleItem: (id: string, caseId: string) => request<CycleItem & { history: HistoryEntry[] }>("GET", `/cycles/${id}/items/${caseId}`),
  record: (id: string, results: Array<{ caseId: string; status: ItemStatus; note?: string; defectKey?: string | null; steps?: StepResult[]; revision?: number }>) =>
    request<Cycle & { saved: ItemResult[] }>("POST", `/cycles/${id}/results`, { results }),
  /** Manual and automatic evidence of one item (TB-051c); the server refuses external accounts. */
  itemArtifacts: (id: string, caseId: string) => request<{ items: Artifact[] }>("GET", `/cycles/${id}/items/${caseId}/artifacts`),
  /** `kind` is screenshot for a paste, file for a chosen or dropped file; no `step` attaches to the whole case. */
  attach: (id: string, caseId: string, file: File, options: { kind: "screenshot" | "file"; name: string; step: number | null }) =>
    upload<Artifact>(`/cycles/${id}/items/${caseId}/artifacts` + params({ kind: options.kind, name: options.name, step: options.step ?? undefined }), file),
  deleteArtifact: (id: string, artifactId: string) => request<void>("DELETE", `/cycles/${id}/artifacts/${artifactId}`),
  /** Add cases to an open cycle; ones already in it are skipped. */
  addItems: (id: string, caseIds: string[]) => request<{ added: number; skipped: number; cycle: Cycle }>("POST", `/cycles/${id}/items`, { caseIds }),
  /** Refused with 409 has-result once the case has a result, history or evidence. */
  removeItem: (id: string, caseId: string) => request<void>("DELETE", `/cycles/${id}/items/${caseId}`),
  /** Hosted only (a local server answers 404); `assignee` is a username, or null to clear. */
  assign: (id: string, caseIds: string[], assignee: string | null) =>
    request<{ assigned: number; cycle: Cycle }>("PUT", `/cycles/${id}/assignee`, { caseIds, assignee }),
  closeCycle: (id: string) => request<Cycle>("POST", `/cycles/${id}/close`, {}),
  deleteCycle: (id: string) => request<void>("DELETE", `/cycles/${id}`),
  compare: (runId: string) => request<Comparison>("GET", `/runs/${runId}/compare`),
  gate: (runId: string) => request<Gate>("GET", `/runs/${runId}/gate`),
  /** 201; refused with 409 run-not-finished, gate-passed, already-overridden or gate-changed. */
  overrideGate: (runId: string, reason: string, fingerprint: string) => request<Gate>("POST", `/runs/${runId}/gate/override`, { reason, fingerprint }),
  performance: (runId: string) => request<Performance>("GET", `/runs/${runId}/performance`),
  load: (runId: string) => request<LoadPanel>("GET", `/runs/${runId}/load`),
  importLoad: (runId: string, file: File) => upload<LoadPanel>(`/runs/${runId}/load`, file),
  accessibility: (runId: string) => request<AccessibilityPanel>("GET", `/runs/${runId}/accessibility`),
  importAccessibility: (runId: string, file: File) => upload<AccessibilityPanel>(`/runs/${runId}/accessibility`, file),
  gateRules: (projectId: string) => request<GateRulesVersion>("GET", `/projects/${projectId}/gate-rules`),
  gateRuleHistory: (projectId: string) => request<GateRulesVersion[]>("GET", `/projects/${projectId}/gate-rules/history`),
  /** `baseVersion` is the version the form was read from; a newer one answers 409 version-changed. */
  saveGateRules: (projectId: string, input: { baseVersion: number; rules: GateRules; note?: string }) =>
    request<GateRulesVersion>("PUT", `/projects/${projectId}/gate-rules`, input),
  quarantine: (projectId: string) => request<Quarantine[]>("GET", `/projects/${projectId}/quarantine`),
  setQuarantine: (projectId: string, input: Input) => request<Quarantine>("PUT", `/projects/${projectId}/quarantine`, input),
  removeQuarantine: (projectId: string, key: string) =>
    request<void>("DELETE", `/projects/${projectId}/quarantine/${encodeURIComponent(key)}`),
  defects: (projectId: string, filters: Record<string, string | undefined> = {}) =>
    request<Defect[]>("GET", `/projects/${projectId}/defects` + params(filters)),
  linkDefect: (projectId: string, input: Input) => request<Defect>("POST", `/projects/${projectId}/defects`, input),
  createDefect: (projectId: string, input: Input) => request<Defect>("POST", `/projects/${projectId}/defects/create`, input),
  tracker: (projectId: string) => request<Tracker | null>("GET", `/projects/${projectId}/tracker`),
  setTracker: (projectId: string, input: Input) => request<Tracker>("PUT", `/projects/${projectId}/tracker`, input),
  removeTracker: (projectId: string) => request<void>("DELETE", `/projects/${projectId}/tracker`),
  ingestTokens: (projectId: string) =>
    request<Array<{ id: string; name: string; createdAt: string; lastUsedAt: string | null }>>("GET", `/projects/${projectId}/ingest-tokens`),
  createIngestToken: (projectId: string, name: string) =>
    request<{ id: string; token: string }>("POST", `/projects/${projectId}/ingest-tokens`, { name }),
  deleteIngestToken: (id: string) => request<void>("DELETE", `/ingest-tokens/${id}`),
};

Object.assign(MESSAGES, {
  "invalid-case-key": "Use an ID like L01, AC02 or LOGIN-01, matching the test title's prefix.",
  "unknown-requirement": "Add the requirement first on the Requirements tab.",
  "automation-link-required": "An automated case needs a spec file and a test title. Fill both, or choose another execution type.",
  // Client-made: the case form found fields to fix before sending anything.
  "case-form-invalid": "Fix the fields marked below, then save again.",
  "no-cases": "No case matches; add cases or change the filter.",
  "cycle-closed": "The cycle is closed.",
  // Client-made: the server's plain `forbidden` on a result whose Defect box changed.
  "defect-forbidden": "Linking a new defect needs the link-defects permission.",
  // Client-made: a 409 on "Mark remaining cases" (the whole batch rolled back).
  "batch-conflict": "Another tester saved one of these cases. Reload and try again; nothing was saved.",
  conflict: "Someone saved this case meanwhile. Reload it to see their result; your marks are kept.",
  "not-in-cycle": "The case is not part of this cycle.",
  // Client-made: the server answered 400 invalid on caseIds.
  "invalid-case-ids": "Some of these cases are not in this project any more. Close the dialog, reload the page and choose again.",
  "too-many": "A cycle holds at most 2,000 cases.",
  "case-deprecated": "Deprecated cases cannot be added.",
  "invalid-assignee": "Choose an active team member who may run manual tests in this project.",
  "has-result": "This case already has a result, history or evidence in this cycle, so it cannot be removed.",
  "version-changed": "Someone saved the rules meanwhile. Cancel, then choose Edit rules again to see them.",
  "already-overridden": "This run's gate was already overridden. Cancel to see who did it.",
  "gate-passed": "The gate passes now, so there is nothing to override. Cancel to see the result.",
  "run-not-finished": "The run has not finished. Override the gate after it ends.",
  "gate-changed": "The gate changed while you were reading it. Check the new result, then override again.",
  // Client-made: the form found the field to fix before sending anything.
  "gate-reason-length": "Write 10 to 500 characters.",
  "gate-max-failed": "Enter a whole number from 0 to 100,000.",
  "gate-pass-rate": "Leave empty, or enter a number from 0 to 100 with at most one decimal.",
  "gate-max-flaky": "Leave empty, or enter a whole number from 0 to 100,000.",
  "gate-max-lcp": "Leave empty, or enter a whole number of milliseconds from 1 to 600,000.",
  "gate-max-tbt": "Leave empty, or enter a whole number of milliseconds from 1 to 600,000.",
  "gate-max-cls": "Leave empty, or enter a number from 0 to 10 with at most three decimals.",
  "gate-min-score": "Leave empty, or enter a whole number from 0 to 100.",
  "gate-max-new-serious": "Leave empty, or enter a whole number from 0 to 100,000.",
  "gate-note-length": "Use at most 500 characters.",
  "tracker-not-configured": "Set up the issue tracker on the project's Integrations tab.",
  "tracker-unreachable": "The issue tracker could not be reached.",
  "tracker-denied": "The issue tracker refused the token.",
  "tracker-failed": "The issue tracker did not create the issue.",
  "https-required": "Use an https URL.",
  "import-case-invalid": "The file does not match the case format. Start from a template.",
  "import-template-invalid": "The table does not match the template's columns.",
  "import-case-id-invalid": "Case IDs must look like A01 or AUTH-01, each used once.",
  "import-case-count": "A file must hold between 1 and 500 cases.",
  "import-upload-too-large": "The file is larger than 10 MiB.",
  "import-xlsx-active-content": "Spreadsheets with formulas, macros or external links are refused.",
  "import-xlsx-template": "The spreadsheet needs one visible sheet named Cases.",
  "import-docx-external-content": "Documents with links, embedded files or entities are refused.",
  "import-pdf-scan": "Scanned PDFs without selectable text are not supported.",
  "import-zip-invalid": "The file is damaged, encrypted or not an Office file.",
  "import-timeout": "The file took too long to read.",
  "import-format-invalid": "Choose a JSON, CSV, XLSX, PDF or DOCX file.",
  "import-env-blocked": "The import worker could not start safely. Ask an admin to check the server.",
  "import-parse-failed": "The file could not be safely read.",
  "import-json-invalid": "The file is not valid UTF-8 JSON.",
  "import-json-depth": "The JSON is nested too deeply.",
  "import-json-size": "The cases are too large once read (2 MiB at most).",
  "import-canonical-size": "The cases are too large once read (2 MiB at most).",
  "import-field-too-long": "A field is longer than 10,000 characters.",
  "import-row-count": "A table needs a header row and at most 500 cases.",
  "import-column-count": "A table may have at most 64 columns.",
  "import-zip-entry-count": "The Office file has too many parts to read.",
  "import-zip-expanded-size": "The Office file expands to more than 40 MiB.",
  "import-zip-ratio": "The Office file is compressed too far to be safe.",
  "import-docx-size": "The Word text is larger than 2 MiB.",
  "import-docx-structure": "The Word file has more than 1,000 paragraphs and table rows.",
  "import-pdf-size": "The PDF text is larger than 2 MiB.",
  "import-pdf-pages": "The PDF has more than 20 pages.",
  "import-pdf-encrypted": "Encrypted PDFs are not supported.",
  "import-pdf-active-content": "PDFs with JavaScript or embedded files are refused.",
  "import-pdf-invalid": "The PDF could not be read. Encrypted files and password prompts are not supported.",
  "share-folder-unavailable": "The folder does not exist or cannot be written.",
  "share-folder-invalid": "Choose a folder outside Test Bench's data folder that no other project here uses.",
  "share-folder-not-set": "Set a shared folder first.",
  "tester-name-required": "Enter your name first; teammates see it on your changes.",
  "sync-running": "A sync is already running for this project.",
  // Client-made: a join answered `taken` (a project of that name exists; the folder is connected from it instead).
  "share-name-taken": "A project with this name already exists here. Open it and connect the folder on its Shared folder tab.",
});
