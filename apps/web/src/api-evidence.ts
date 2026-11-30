import { ApiError, type Artifact, AUTH_EVENT, type ArtifactKind, params, request } from "./api";

/** The nine kinds, in the order the gallery filter lists them. */
export const KINDS: ArtifactKind[] = ["screenshot", "visual-diff", "video", "trace", "console-log", "network-log", "log", "error", "file"];

/** An artifact as the evidence lists send it (TB-059b); `testCommit` is null for accounts that are not members. */
export interface ListedArtifact extends Artifact {
  resultStatus: "passed" | "flaky" | "failed" | "skipped" | null;
  /** A failed run result or a failed manual step. */
  failed: boolean;
  cycleName: string | null;
  /** Attach order. */
  defects: Array<{ id: string; key: string; url: string | null }>;
}

export interface EvidencePage {
  total: number;
  items: ListedArtifact[];
}

export type GalleryFilters = {
  kind?: string;
  /** "1" keeps failed results and failed manual steps. */
  failed?: string;
  environment?: string;
  /** YYYY-MM-DD, both days included. */
  from?: string;
  to?: string;
  /** `pending`: visual-diff images waiting for a decision; `accepted`: images accepted as the new baseline (TB-059c). */
  review?: string;
};

/** The gallery's Review filter values, as the server names them. */
export const REVIEW_STATES = ["pending", "accepted"];

export const evidenceApi = {
  /** `step`: 1-500, `none` (whole test) or `extra` (a step the case does not have). */
  caseArtifacts: (caseId: string, query: { step?: string; limit?: number; offset?: number } = {}) =>
    request<EvidencePage>("GET", `/cases/${caseId}/artifacts` + params(query)),
  projectArtifacts: (projectId: string, query: GalleryFilters & { limit?: number; offset?: number } = {}) =>
    request<EvidencePage & { environments: string[] }>("GET", `/projects/${projectId}/artifacts` + params(query)),
  defectArtifacts: (defectId: string) => request<{ items: ListedArtifact[] }>("GET", `/defects/${defectId}/artifacts`),
  /** At most 20 per defect; an id already attached is a no-op. */
  attach: (defectId: string, artifactIds: string[]) => request<{ items: ListedArtifact[] }>("POST", `/defects/${defectId}/artifacts`, { artifactIds }),
};

/**
 * Accepts the actual images as the new baselines and saves the zip that holds them under their repository paths.
 * Nothing is written into any repository: the person unpacks the zip at the repository root and commits (ADR 0064).
 */
export async function acceptBaselines(runId: string, artifactIds: string[]): Promise<void> {
  const response = await fetch(`/api/v1/runs/${runId}/baselines`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ artifactIds }),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    // As request() does: an ended session or a temporary password sends the app to its sign-in screens.
    if (data.error === "login-required" || data.error === "password-change-required") dispatchEvent(new Event(AUTH_EVENT));
    throw new ApiError(response.status, data.error ?? "request-failed", data.field);
  }
  const name = /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? `baselines-${runId}.zip`;
  const url = URL.createObjectURL(await response.blob());
  Object.assign(document.createElement("a"), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** A zip of one failed test's files, summary and error text; a plain link, so the browser saves it. */
export const bundleUrl = (runId: string, seq: number) => `/api/v1/runs/${runId}/results/${seq}/bundle`;
