import { ApiError, AUTH_EVENT, errorMessage, MESSAGES, params, request } from "./api";
import { upload } from "./api-testing";

// Accessibility criterion matrix (TB-080b, ADR 0071): one target per project, results recorded per criterion, evidence files, and the
// report built on request. The contract is the server's; the web reads every list (targets, criteria, titles) from the matrix answer.

export type A11yTargetId = "wcag-2.1-aa" | "wcag-2.2-aa" | "en-301-549-3.2.1" | "en-301-549-4.1.1";
/** The wire strings; only the labels are capitalised. */
export const A11Y_VALUES = ["supports", "partially supports", "does not support", "not applicable", "not evaluated"] as const;
export type A11yValue = (typeof A11Y_VALUES)[number];
export const A11Y_LABELS: Record<A11yValue, string> = {
  supports: "Supports",
  "partially supports": "Partially supports",
  "does not support": "Does not support",
  "not applicable": "Not applicable",
  "not evaluated": "Not evaluated",
};
/** A value that needs a note, as the server's `note-required` does. */
export const NOTE_REQUIRED: readonly A11yValue[] = ["partially supports", "does not support"];

export interface A11yRow {
  criterion: string;
  level: "A" | "AA";
  title: string;
  value: A11yValue;
  note: string;
  /** "" for an unnamed local tester; null when never recorded. */
  by: string | null;
  at: string | null;
  evidence: number;
}
export interface A11yTarget {
  id: A11yTargetId;
  name: string;
  version: string;
}
export interface A11yMatrix {
  targets: Array<A11yTarget & { criteria: number }>;
  target: null | (A11yTarget & { attribution: string });
  statement: string;
  counts: Record<A11yValue, number>;
  rows: A11yRow[];
}
export interface A11yEvidence {
  id: string;
  name: string;
  type: string;
  size: number;
  createdAt: string;
  createdBy: string | null;
}
export interface A11yDetail {
  criterion: string;
  level: "A" | "AA";
  title: string;
  history: Array<{ value: A11yValue; note: string; by: string; at: string }>;
  evidence: A11yEvidence[];
}
export type A11yReportFormat = "html" | "pdf" | "docx";

// `forbidden`, `body-too-large`, `empty-file`, `unsupported-type` and `too-many-files` keep their shared texts (api-accounts.ts, api.ts).
Object.assign(MESSAGES, {
  "note-required": "Add a note for this result.",
  "target-not-set": "No accessibility target is set for this project.",
  "target-changed": "The target changed since this page loaded. Reload to see the current target.",
  "format-invalid": "Choose HTML, PDF or DOCX.",
});

const PDF_MESSAGES: Record<string, string> = {
  "pdf-browser-missing": "PDF needs Chrome, Edge, Chromium or Brave on this computer. Export HTML instead and print it from your browser.",
  "pdf-timeout": "Printing took too long. Export HTML or DOCX instead.",
  "pdf-failed": "The browser could not print the PDF. Export HTML and print it from the browser.",
};
const HOSTED_PDF_MESSAGE = "The PDF service could not print this report. Try again, or export HTML or DOCX. If it keeps failing, tell an administrator.";

/** The server's `invalid` names its field; each field reads as a sentence that says what to change. */
const INVALID: Record<string, string> = {
  target: "This target is not in the list. Reload the page and choose one of the listed targets.",
  criterion: "This criterion is not in the pinned target. Reload the page to see the current criteria.",
  value: "Choose one of the five results.",
  note: "The note is longer than 2,000 characters or holds a character that is not allowed. Shorten or edit it.",
};

/** The message of a refused matrix, save, upload or export request. */
export function a11yError(error: unknown, hosted = false): string {
  if (!(error instanceof ApiError)) return errorMessage(error, hosted);
  if (error.message === "invalid" && error.field && INVALID[error.field]) return INVALID[error.field]!;
  if (error.message === "too-many-files") return "This criterion already holds 20 files. Delete one first.";
  if (error.message.startsWith("pdf-")) return hosted && error.message !== "pdf-timeout" ? HOSTED_PDF_MESSAGE : (PDF_MESSAGES[error.message] ?? errorMessage(error, hosted));
  return errorMessage(error, hosted);
}

const base = (projectId: string) => `/projects/${projectId}/accessibility`;

/** Downloads the report: the file is read first, so a refusal (no target, no PDF browser) shows its message and saves nothing. */
async function downloadReport(projectId: string, format: A11yReportFormat): Promise<void> {
  const response = await fetch(`/api/v1${base(projectId)}/report${params({ format })}`, { credentials: "same-origin" });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    // request() does: an ended session or temporary password sends the app to its sign-in screens.
    if (data.error === "login-required" || data.error === "password-change-required") dispatchEvent(new Event(AUTH_EVENT));
    throw new ApiError(response.status, data.error ?? "request-failed", data.field);
  }
  const name = /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? `accessibility-report.${format}`;
  const url = URL.createObjectURL(await response.blob());
  Object.assign(document.createElement("a"), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export const a11yApi = {
  matrix: (projectId: string) => request<A11yMatrix>("GET", base(projectId)),
  pin: (projectId: string, target: A11yTargetId) => request<A11yMatrix>("PUT", `${base(projectId)}/target`, { target }),
  detail: (projectId: string, criterion: string) => request<A11yDetail>("GET", `${base(projectId)}/detail${params({ criterion })}`),
  save: (projectId: string, body: { target: A11yTargetId; criterion: string; value: A11yValue; note: string }) =>
    request<{ criterion: string; value: A11yValue; note: string; by: string; at: string }>("POST", `${base(projectId)}/results`, body),
  attach: (projectId: string, target: A11yTargetId, criterion: string, file: File) =>
    upload<A11yEvidence>(`${base(projectId)}/evidence${params({ target, criterion, name: file.name })}`, file),
  deleteEvidence: (projectId: string, id: string) => request<void>("DELETE", `${base(projectId)}/evidence/${id}`),
  evidenceUrl: (projectId: string, id: string) => `/api/v1${base(projectId)}/evidence/${id}`,
  report: downloadReport,
};
