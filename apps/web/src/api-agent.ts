import { ApiError, type Input, MESSAGES, request } from "./api";
import type { Check } from "./api-review";
import type { Step, TestCase } from "./api-testing";

export type Scenario = "cases-from-requirements" | "cases-from-documents" | "automate-cases" | "triage-failures" | "fix-tests" | "coverage-gaps";
export type JobStatus = "running" | "review" | "accepted" | "rejected" | "committed" | "pushed" | "merge-request" | "failed" | "cancelled";

export const CODE_JOBS_OFF = "Code jobs are off. An admin can turn them on in AI settings.";

export const SCENARIOS: Array<{ id: Scenario; label: string; capability: "text" | "write"; description: string }> = [
  { id: "cases-from-requirements", label: "Write cases from a requirement", capability: "text", description: "Paste or load an FRD section; review the proposed cases before any is created." },
  // Started from the Generate screen, not from the AI workbench.
  { id: "cases-from-documents", label: "Generate cases from a document", capability: "text", description: "Draft cases by technique from the requirements of a loaded document." },
  { id: "coverage-gaps", label: "Find coverage gaps", capability: "text", description: "Compare requirements with their cases and propose the missing ones." },
  { id: "triage-failures", label: "Triage a failed run", capability: "text", description: "Classify each failure as defect, flaky, environment or intended change." },
  { id: "automate-cases", label: "Automate approved cases", capability: "write", description: "The agent writes tests in its own worktree; you review, verify and deliver." },
  { id: "fix-tests", label: "Fix failing or flaky tests", capability: "write", description: "The agent repairs tests in its own worktree; you review, verify and deliver." },
];

export interface Provider {
  id: string;
  label: string;
  agent: string;
  capability: "text" | "write";
  isolation: "os" | "tool";
  available: boolean;
  version: string | null;
  verified: boolean;
  detail: string;
}

/** Same rule as the server's `chooseProvider`: a code job can start only with an available, verified write provider. */
export function writeProviderReady(providers: Provider[], allowToolIsolation: boolean): boolean {
  return providers.some((p) => p.capability === "write" && p.available && p.verified && (p.isolation === "os" || allowToolIsolation));
}

/** Same rule as the server's `chooseProvider` for text jobs: an available, verified text provider. */
export function textProviderReady(providers: Provider[]): boolean {
  return providers.some((p) => p.capability === "text" && p.available && p.verified);
}

export interface ProposedCase {
  key: string;
  title: string;
  folder: string;
  priority: string;
  category: string;
  /** The three fields below are absent in jobs drafted before TB-050. */
  objective?: string;
  preconditions: string[];
  testData?: string[];
  steps: Array<Pick<Step, "action" | "expected"> & { data?: string }>;
  postconditions?: string[];
  tags: string[];
  /** The model's own; accepting uses the keys of the job instead. */
  requirementKeys: string[];
}

export interface Job {
  id: string;
  projectId: string;
  scenario: Scenario;
  title: string;
  status: JobStatus;
  provider: string;
  agent: string;
  model: string;
  input: Record<string, unknown>;
  output: {
    cases?: ProposedCase[];
    gaps?: Array<{ requirementKey: string; finding: string; cases: ProposedCase[] }>;
    items?: Array<{ caseId: string; category: string; rationale: string; nextStep: string }>;
    summary?: string;
    files?: Array<{ path: string; added: number; removed: number }>;
    truncated?: boolean;
    /** Generation from documents (TB-058): one entry per model call. */
    calls?: GenerationCall[];
    kept?: number;
    dropped?: { notSelected: number; cut: number; invalid: number; rejected?: number };
    stopReason?: null | "budget" | "cancelled";
  } | null;
  errorCode: string | null;
  branch: string | null;
  baseBranch: string | null;
  verifyRunId: string | null;
  commitSha: string | null;
  mergeRequestUrl: string | null;
  costUsd: number;
  createdAt: string;
  events?: Array<{ seq: number; at: string; code: string; detail: Record<string, unknown> }>;
}

export const TECHNIQUES = [
  { id: "equivalence-partitioning", label: "Equivalence partitioning" },
  { id: "boundary-values", label: "Boundary values" },
  { id: "decision-table", label: "Decision table" },
  { id: "state-transition", label: "State transition" },
  { id: "negative", label: "Negative testing" },
  { id: "security", label: "Security" },
] as const;
export type Technique = (typeof TECHNIQUES)[number]["id"];
export type RedactionKind = "email" | "phone" | "card" | "private-key" | "password" | "token" | "api-key";

export interface GenerationCall {
  index: number;
  requirements: number;
  status: "done" | "output-invalid" | "failed";
  kept: number;
  costUsd: number;
}

export interface GenerationSelection {
  requirementIds: string[];
  techniques: Technique[];
  redaction?: boolean;
  agent?: "claude";
}

export interface GenerationEstimate {
  documentId: string;
  requirementCount: number;
  characters: number;
  estimatedTokens: number;
  /** Always true: the token count is a guess, not a measurement. */
  estimate: true;
  calls: number;
  redaction: boolean;
  /** Counts per kind; never the values. */
  redactions: Partial<Record<RedactionKind, number>>;
  instructionLike: boolean;
  /** Measured history of this project's finished generations: both numbers are null below 3 of them. */
  cost: { generations: number; perRequirementUsd: number | null; estimateUsd: number | null };
}

/** Model-written plain text in every string field (TB-058 criterion 49); a decided row has no content fields. */
export interface Proposal {
  id: string;
  jobId: string | null;
  requirementId: string;
  requirementKey: string;
  anchor: string;
  technique: Technique;
  status: "pending" | "accepted" | "rejected";
  flags: Array<"unsupported" | "secret-like" | "assumption" | "duplicate">;
  /** Whole percent; `caseKey` or `proposalId` names what it resembles. Null on decided rows. */
  duplicateOf: null | { caseKey: string | null; proposalId: string | null; similarity: number };
  /** S1-S7 and B1 (criterion 73); empty on decided rows. */
  checks: Check[];
  /** The server's word: no flag and no unmet or secret-like check. */
  clean: boolean;
  /** Accepted rows: the key of the created case, null once it was deleted. */
  caseKey: string | null;
  title?: string;
  objective?: string;
  priority?: string;
  category?: string;
  /** The Module the case gets on accept (the document's name); pending rows only. */
  folder?: string;
  preconditions?: string[];
  testData?: string[];
  steps?: Array<{ action: string; data: string; expected: string }>;
  postconditions?: string[];
  basis?: string;
  assumptions?: string[];
  createdAt: string;
}

/** What a person may change when accepting; every other key is ignored by the server. */
export interface ProposalEdits {
  title?: string;
  objective?: string;
  priority?: string;
  category?: string;
  folder?: string;
  preconditions?: string[];
  testData?: string[];
  steps?: Array<{ action: string; data?: string; expected: string }>;
  postconditions?: string[];
}

export interface RuleResult {
  rule: number;
  checks: string[];
  outcome: "met" | "not-met" | "flag" | "not-checked";
  heuristic: boolean;
  label: null | "secret-like";
  hint: string;
}

/** The rules report of a document job (TB-058c); titles are model-written plain text. */
export interface GenerationReport {
  schemaVersion: 1;
  jobId: string;
  documentId: string | null;
  document: string;
  generatedAt: string;
  summary: { meetEveryComputedRule: number; cases: number; pending: number; accepted: number; rejected: number; text: string };
  rules: Array<{ rule: number; text: string; kind: "computed" | "computed-and-heuristic" | "heuristic" | "person" }>;
  rows: Array<{
    proposalId: string;
    status: "pending" | "accepted";
    caseKey: string | null;
    requirementKey: string;
    anchor: string;
    technique: Technique;
    title: string;
    results: RuleResult[];
  }>;
  mapping: Array<{ item: string; field: string }>;
  mappingNote: string;
}

export interface AgentSettings {
  enabled: boolean;
  /** Hosted only: an admin allows sending documents to the server's Claude. */
  documents: boolean;
  allowToolIsolation: boolean;
  codeJobs: boolean;
}

export interface Remote {
  provider: "gitlab" | "github";
  baseUrl: string;
  projectPath: string;
  remoteName: string;
  tokenSecret: string;
  commitAuthor: string;
  branchPrefix: string;
}

export const agentApi = {
  providers: () => request<Provider[]>("GET", "/agent/providers"),
  verify: (id: string, model?: string) =>
    request<{ passed: boolean; inconclusive?: boolean; checks: Array<{ name: string; passed: boolean; informational?: boolean; detail?: string }>; costUsd: number }>("POST", `/agent/providers/${id}/verify`, { model }),
  settings: () => request<AgentSettings>("GET", "/agent/settings"),
  setSettings: (input: Partial<AgentSettings>) => request<AgentSettings>("PUT", "/agent/settings", input),
  jobs: (projectId: string) => request<Job[]>("GET", `/projects/${projectId}/jobs`),
  start: (projectId: string, input: Input) => request<Job>("POST", `/projects/${projectId}/jobs`, input),
  estimate: (projectId: string, input: GenerationSelection) => request<GenerationEstimate>("POST", `/projects/${projectId}/generations/estimate`, input),
  generate: (projectId: string, input: GenerationSelection & { noticeConfirmed: true; budgetUsd: number }) => request<Job>("POST", `/projects/${projectId}/generations`, input),
  proposals: (projectId: string, query: { jobId?: string; status?: Proposal["status"] }) =>
    request<Proposal[]>("GET", `/projects/${projectId}/proposals?` + new URLSearchParams(Object.entries(query).filter((entry): entry is [string, string] => Boolean(entry[1])))),
  acceptProposal: (id: string, edits?: ProposalEdits) => request<TestCase>("POST", `/proposals/${id}/accept`, edits ? { edits } : {}),
  rejectProposal: (id: string) => request<void>("POST", `/proposals/${id}/reject`),
  acceptClean: (projectId: string, jobId: string) =>
    request<{ created: string[]; failed: Array<{ id: string; error: string; field?: string }>; skipped: number }>("POST", `/projects/${projectId}/proposals/accept-clean`, { jobId }),
  report: (jobId: string) => request<GenerationReport>("GET", `/jobs/${jobId}/report`),
  /** A plain link: the server answers with an attachment. */
  reportUrl: (jobId: string, format: "csv" | "json") => `/api/v1/jobs/${jobId}/report?format=${format}`,
  job: (id: string) => request<Job>("GET", `/jobs/${id}`),
  cancel: (id: string) => request<void>("POST", `/jobs/${id}/cancel`, {}),
  accept: (id: string, indexes: number[]) => request<{ created: string[]; failed: Array<{ key: string; code: string }> }>("POST", `/jobs/${id}/accept`, { indexes }),
  acknowledge: (id: string) => request<Job>("POST", `/jobs/${id}/acknowledge`, {}),
  reject: (id: string) => request<void>("POST", `/jobs/${id}/reject`, {}),
  diff: (id: string) => request<{ files: Array<{ path: string; added: number; removed: number }>; patch: string; truncated: boolean }>("GET", `/jobs/${id}/diff`),
  revertHunks: (id: string, hunks: Array<{ file: string; hunk: number }>) =>
    request<{ files: Array<{ path: string; added: number; removed: number }>; patch: string; truncated: boolean }>("POST", `/jobs/${id}/revert-hunks`, { hunks }),
  /** Takes the rejected hunks out and sends the job back to its agent, in one call. */
  requestChanges: (id: string, note: string, hunks: Array<{ file: string; hunk: number }> = []) => request<Job>("POST", `/jobs/${id}/request-changes`, { note, hunks }),
  verifyJob: (id: string) => request<{ id: string }>("POST", `/jobs/${id}/verify`, {}),
  commit: (id: string, message: string) => request<Job>("POST", `/jobs/${id}/commit`, { message }),
  push: (id: string) => request<Job>("POST", `/jobs/${id}/push`, {}),
  mergeRequest: (id: string, input: Input) => request<Job>("POST", `/jobs/${id}/merge-request`, input),
  remote: (repositoryId: string) => request<Remote | null>("GET", `/repositories/${repositoryId}/remote`),
  setRemote: (repositoryId: string, input: Input) => request<Remote>("PUT", `/repositories/${repositoryId}/remote`, input),
  async extractText(file: File): Promise<string> {
    const format = file.name.split(".").pop()?.toLowerCase() ?? "";
    if (format === "txt" || format === "md") return file.text();
    const response = await fetch("/api/v1/extract-text?format=" + format, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/octet-stream" },
      body: file,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new ApiError(response.status, data.error ?? "request-failed");
    return data.text as string;
  },
};

Object.assign(MESSAGES, {
  "ai-disabled": "AI is switched off for this workspace.",
  "agent-busy": "Two agent jobs are already running. Wait for one to finish.",
  "code-jobs-off": CODE_JOBS_OFF,
  "no-text-provider": "No text provider is verified. Verify one in the AI providers panel of the AI workbench.",
  "no-write-provider":
    "No code-changing provider is ready: verify Claude Code restricted mode and allow tool-level isolation, or install Codex CLI or use Claude Code on macOS, Linux or WSL2.",
  // Generation from documents (TB-058). `invalid` with a field is worded by the Generate screen.
  "notice-not-confirmed": "Tick the box that says the text goes to Claude, then start again.",
  "too-large": "The selected text is too long: up to 30,000 characters per requirement and 300,000 in all. Choose fewer requirements.",
  "documents-off": "Sending documents to Claude is switched off on this instance. An admin can turn it on.",
  "generation-running": "A generation for this document is already running. Wait for it to finish, or cancel it from its job page.",
  "no-proposals": "The model answered, but no draft passed the checks. Choose other techniques or requirements and generate again.",
  "claude-only": "Documents go only to Claude Code, through your own Claude subscription.",
  "one-document": "Choose requirements of one document at a time.",
  "already-decided": "This draft was already decided, here or by someone else. The list is reloaded.",
  "not-a-document-job": "Only a job that generated cases from a document has this report.",
  "no-text": "A chosen requirement has no text to work from. Choose requirements that have text.",
  "provider-unavailable": "That provider is not installed here.",
  "suite-needs-repository": "Choose a suite that has a repository.",
  "not-running": "The job is not running.",
  "wrong-state": "The job is not at that step.",
  "not-a-write-job": "Only code-changing jobs have a worktree.",
  "verify-first": "Run the verification first; commit is allowed only after it passes.",
  "worktree-tampered": "This job's files contain git settings, links or repositories Test Bench will not use. Discard the job.",
  "no-reviewed-tree": "This job was reviewed before Test Bench kept a record of the reviewed files, so it cannot be verified. Discard it and start a new job.",
  "invalid-project-path": "Set the repository's project path as owner/name.",
  "remote-not-configured": "Set the repository's delivery settings on the project page first.",
  "invalid-author": "Use the form Name <email@example.com>.",
  "branch-not-allowed": "Agents only push their own branches under the repository's agent prefix.",
  "invalid-branch-prefix": "Use a prefix like test/ai- (lowercase, ending in / or -).",
  "commit-message-policy": "Use a Conventional Commits subject and no AI co-author or generated-by line.",
  "mr-description-policy": "Remove AI credit from the title and description; Test Bench adds its own Contributors section.",
  "nothing-to-commit": "There is nothing to commit.",
  "remote-unreachable": "The Git host could not be reached.",
  "remote-denied": "The Git host refused the token.",
  "merge-request-failed": "The Git host did not open the merge request.",
  "agent-timeout": "The agent took too long.",
  "agent-cancelled": "Cancelled.",
  "agent-failed": "The agent stopped with an error.",
  "agent-output-invalid": "The agent's answer did not match the expected format.",
  "agent-budget-exceeded": "The job reached its budget.",
  "agent-not-installed": "The agent CLI is not installed.",
  "no-changes": "The agent made no changes.",
  "base-branch-missing": "The base branch does not exist in the local repository.",
  "not-a-git-repository": "The repository folder is not a Git checkout.",
  "no-such-hunk": "That hunk is no longer in the change; reload the diff.",
  "revert-failed": "The hunk could not be taken out cleanly; reload the diff and try again.",
  "verify-running": "The verification run is still using the worktree. Wait until it finishes.",
  "containment-unavailable":
    "Test Bench cannot yet hold an agent's processes inside a job object on Windows, so code jobs are refused on this computer. Text jobs still work.",
});
