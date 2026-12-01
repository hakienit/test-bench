import { ApiError, params, request } from "./api";
import { upload } from "./api-testing";

// TB-081a: the security findings register (ADR 0068). The server never sends the identity hash.

export type FindingSeverity = "critical" | "high" | "medium" | "low" | "info";
export type FindingStatus = "open" | "accepted-risk" | "fixed" | "false-positive";

export const SEVERITIES: FindingSeverity[] = ["critical", "high", "medium", "low", "info"];
export const STATUSES: FindingStatus[] = ["open", "accepted-risk", "fixed", "false-positive"];

export interface Finding {
  id: string;
  projectId: string;
  tool: string;
  ruleId: string;
  title: string;
  /** Plain text from the uploader; may hold line breaks. Never markup, never a link. */
  message: string;
  path: string | null;
  line: number | null;
  severity: FindingSeverity;
  /** The effective status: an expired accepted risk reads "open". */
  status: FindingStatus;
  /** True when the stored status is accepted-risk and its end has passed. */
  expired: boolean;
  acceptedUntil: string | null;
  owner: string | null;
  /** YYYY-MM-DD */
  due: string | null;
  /** TB-081b: keys of requirements of the same project, sorted. */
  requirementKeys: string[];
  /** TB-081b: free-text risk keys, in the order saved. */
  riskKeys: string[];
  firstSeen: string;
  lastSeen: string;
  /** Sent back on every write. */
  version: number;
}

export interface FindingEvent {
  at: string;
  event: "status" | "reopened";
  from: FindingStatus | null;
  to: FindingStatus;
  reason: string | null;
  acceptedUntil: string | null;
  actor: { kind: "account" | "local" | "token" | "cli" | "system"; name: string };
}

export interface FindingDetail extends Finding {
  history: FindingEvent[];
  historyTotal: number;
}

export interface FindingsPage {
  total: number;
  items: Finding[];
  owners: string[];
  /** Distinct requirement and risk keys of the project (at most 100 each), whatever the filters. */
  requirements: string[];
  risks: string[];
}

export interface FindingImport {
  added: number;
  seen: number;
  reopened: number;
  skipped: number;
}

export const SEVERITY_LABEL: Record<FindingSeverity, string> = { critical: "Critical", high: "High", medium: "Medium", low: "Low", info: "Info" };
export const STATUS_LABEL: Record<FindingStatus, string> = { open: "Open", "accepted-risk": "Accepted risk", fixed: "Fixed", "false-positive": "False positive" };

const DATE = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

/** An ISO timestamp as a date, in the reader's time zone. */
export const formatDate = (iso: string) => DATE.format(new Date(iso));

/** A YYYY-MM-DD due date as a date (parsed as a local day, so the zone never moves it). */
export const formatDay = (day: string) => DATE.format(new Date(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))));

/** The status in words; an expired accepted risk reads Open and says so. */
export const statusText = (finding: Pick<Finding, "status" | "acceptedUntil">) =>
  finding.status === "accepted-risk" && finding.acceptedUntil ? `Accepted risk until ${formatDate(finding.acceptedUntil)}` : STATUS_LABEL[finding.status];

/** Open and due before today's local date. The server sends no flag; the gate never reads this. */
export function overdue(finding: Pick<Finding, "status" | "due">, now = new Date()) {
  const today = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("-");
  return finding.status === "open" && finding.due !== null && finding.due < today;
}

/** `path:line` as plain text; a URI stays text. */
export const locationText = (finding: Pick<Finding, "path" | "line">) => (finding.path === null ? "" : finding.line === null ? finding.path : `${finding.path}:${finding.line}`);

export type FindingFilters = { status?: string; severity?: string; owner?: string; requirement?: string; risk?: string };

/** The server answers `invalid` with a field; each field reads in its own words (keys in MESSAGES). */
const FIELD_CODES: Record<string, string> = {
  status: "finding-status",
  reason: "finding-reason",
  days: "finding-days",
  owner: "finding-owner",
  due: "finding-due",
  requirementKeys: "finding-requirement-keys",
  riskKeys: "finding-risk-keys",
};

function named<T>(call: Promise<T>): Promise<T> {
  return call.catch((error) => {
    // `unknown-requirement` is the server's own code for a key that is not a requirement of the project.
    if (error instanceof ApiError && error.message === "unknown-requirement" && error.field === "requirementKeys") throw new ApiError(error.status, "finding-unknown-requirement", error.field);
    const code = error instanceof ApiError && error.message === "invalid" && error.field ? FIELD_CODES[error.field] : undefined;
    throw code ? new ApiError(error.status, code, error.field) : error;
  });
}

export const findingsApi = {
  list: (projectId: string, filters: FindingFilters & { limit?: number; offset?: number } = {}) =>
    request<FindingsPage>("GET", `/projects/${projectId}/findings` + params(filters)),
  get: (id: string) => request<FindingDetail>("GET", `/findings/${id}`),
  importFile: (projectId: string, file: File) => upload<FindingImport>(`/projects/${projectId}/findings/import`, file),
  setStatus: (id: string, input: { status: string; reason: string; version: number }) => named(request<Finding>("POST", `/findings/${id}/status`, input)),
  acceptRisk: (id: string, input: { reason: string; days: number | undefined; version: number }) => named(request<Finding>("POST", `/findings/${id}/accept-risk`, input)),
  /** An empty string clears the owner or the due date; a present key list replaces the whole list, `[]` clears it. */
  update: (id: string, input: { version: number; owner?: string; due?: string; requirementKeys?: string[]; riskKeys?: string[] }) => named(request<Finding>("PATCH", `/findings/${id}`, input)),
};
