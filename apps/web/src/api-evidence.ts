import { type Artifact, type ArtifactKind, params, request } from "./api";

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
};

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

/** A zip of one failed test's files, summary and error text; a plain link, so the browser saves it. */
export const bundleUrl = (runId: string, seq: number) => `/api/v1/runs/${runId}/results/${seq}/bundle`;
