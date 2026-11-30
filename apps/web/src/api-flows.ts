import { ApiError, errorMessage, MESSAGES, request } from "./api";

// Business flows (TB-061b, ADR 0047): states and transitions, and a case's mapping of its steps to one flow's transitions.

export type FlowKind = "main" | "alternative" | "negative";

export interface FlowState {
  name: string;
  initial: boolean;
}

export interface FlowTransition {
  id: string;
  from: string;
  action: string;
  to: string;
  kind: FlowKind;
  guard: string;
  anchor: string;
}

export interface Flow {
  id: string;
  projectId: string;
  name: string;
  /** Sorted. */
  requirementKeys: string[];
  states: FlowState[];
  transitions: FlowTransition[];
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface FlowCoverage {
  /** `cases` holds the keys of the non-deprecated cases that map the transition; empty is "not covered". */
  transitions: Array<{ id: string; cases: string[] }>;
  summary: Record<FlowKind | "all", { covered: number; total: number }>;
}

export interface FlowListItem {
  id: string;
  name: string;
  requirementKeys: string[];
  states: number;
  transitions: number;
  revision: number;
  updatedAt: string;
}

export interface FlowLink {
  flowId: string;
  flowName: string;
  /** The case version the mapping was written for. */
  forVersion: number;
  steps: Array<{ step: number; transitionId: string }>;
  updatedAt: string;
}

/** What a save sends: the whole flow. A new transition has no `id`; PUT adds the `revision` it was loaded at. */
export interface FlowBody {
  name: string;
  requirementKeys: string[];
  states: FlowState[];
  transitions: Array<Omit<FlowTransition, "id"> & { id?: string }>;
}

export const flowsApi = {
  list: (projectId: string) => request<FlowListItem[]>("GET", `/projects/${projectId}/flows`),
  get: (id: string) => request<Flow & { coverage: FlowCoverage }>("GET", `/flows/${id}`),
  create: (projectId: string, body: FlowBody) => request<Flow>("POST", `/projects/${projectId}/flows`, body),
  update: (id: string, body: FlowBody, revision: number) => request<Flow>("PUT", `/flows/${id}`, { ...body, revision }),
  remove: (id: string) => request<void>("DELETE", `/flows/${id}`),
  link: (caseId: string) => request<{ link: FlowLink | null }>("GET", `/cases/${caseId}/flow-link`),
  /** `version` is the case version the person saw; a newer case answers 409 `case-changed`. */
  setLink: (caseId: string, flowId: string, steps: FlowLink["steps"], version: number) => request<{ link: FlowLink }>("PUT", `/cases/${caseId}/flow-link`, { flowId, steps, version }),
  clearLink: (caseId: string) => request<void>("DELETE", `/cases/${caseId}/flow-link`),
};

/** The codes of a flow request whose plain MESSAGES entry reads wrongly here (`too-many` is the cycle's, `duplicate` the import's) or is new. */
export const FLOW_MESSAGES: Record<string, string> = {
  "flow-changed": "Someone else saved this flow. Reload to see their version.",
  "case-changed": "The case changed since you opened this. Close this and open it again.",
  "initial-state": "Mark exactly one state as Initial.",
  "unknown-state": "A transition names a state that is not in the list. Choose its From and To states again.",
  duplicate: "Two states have the same name, ignoring capitals. Rename one.",
  "too-many": "A project holds at most 100 flows, a flow at most 50 states and 200 transitions.",
  "unknown-requirement": "A requirement key no longer exists in this project. Untick it, then save again.",
};

const TOO_MANY: Record<string, string> = {
  flows: "A project holds at most 100 flows. Delete one you no longer use.",
  states: "A flow holds at most 50 states.",
  transitions: "A flow holds at most 200 transitions.",
};

// The new codes also read right anywhere else a flow error is shown through errorMessage.
Object.assign(MESSAGES, {
  "flow-changed": FLOW_MESSAGES["flow-changed"],
  "case-changed": FLOW_MESSAGES["case-changed"],
  "initial-state": FLOW_MESSAGES["initial-state"],
  "unknown-state": FLOW_MESSAGES["unknown-state"],
});

/** The message of a refused flow or mapping request: a flow-specific sentence, else the shared one. */
export function flowError(error: unknown, hosted = false): string {
  if (!(error instanceof ApiError)) return errorMessage(error, hosted);
  if (error.message === "too-many") return (error.field && TOO_MANY[error.field]) || FLOW_MESSAGES["too-many"]!;
  if (error.message === "invalid" && error.field === "steps") return "A step or transition of this mapping no longer exists. Close this and open it again.";
  if (error.message === "invalid" && error.field === "flowId") return "This flow is not available for this case. Choose another flow.";
  return FLOW_MESSAGES[error.message] ?? errorMessage(error, hosted);
}
