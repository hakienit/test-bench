import { MESSAGES, params, request } from "./api";
import type { Technique } from "./api-agent";
import { upload } from "./api-testing";

export type DocumentFormat = "pdf" | "docx" | "md" | "xlsx";

export interface LoadedDocument {
  id: string;
  projectId: string;
  name: string;
  format: string;
  size: number;
  sha256: string;
  prefix: string;
  /** Live requirements only: ones a later version removed are not counted. */
  requirementCount: number;
  version: number;
  /** Distinct cases flagged "To review" through this document's requirements. */
  toReview: number;
  createdAt: string;
  updatedAt: string;
}

export type CandidateError = "invalid-key" | "duplicate" | "taken" | "text-too-long";

export interface Candidate {
  index: number;
  key: string;
  /** The key is the document's own ID, not made from the prefix. */
  ownKey: boolean;
  title: string;
  anchor: string;
  section: string | null;
  page: number | null;
  textLength: number;
  error: CandidateError | null;
}

/** XLSX only; columns are 0-based indexes into `header`. */
export interface SheetPreview {
  name: string;
  header: string[];
  rows: number;
  idColumn: number | null;
  textColumns: number[];
}

export interface Preview {
  previewId: string;
  document: {
    name: string;
    format: DocumentFormat;
    size: number;
    pages: number | null;
    hiddenRuns: number;
    images: number;
    instructionLike: boolean;
    /** A document with this name is already in the project: confirm answers 409. */
    exists: boolean;
  };
  prefix: string;
  sheets: SheetPreview[] | null;
  candidates: Candidate[];
  expiresAt: string;
  /** Set when the file is a new version of a loaded document (TB-058d); null for a new document. */
  version: VersionPreview | null;
}

export type VersionStatus = "new" | "changed" | "removed" | "unchanged";

export interface VersionCounts {
  new: number;
  changed: number;
  removed: number;
  unchanged: number;
}

export interface VersionPreview {
  documentId: string;
  documentName: string;
  baseVersion: number;
  nextVersion: number;
  identical: boolean;
  counts: VersionCounts;
  toReview: number;
  items: Array<{
    status: VersionStatus;
    /** Candidate index; null for a removed row and for every row of an identical file. */
    index: number | null;
    requirementId: string | null;
    key: string;
    title: string;
    anchor: string;
    previousAnchor: string | null;
    textLength: number;
    previousTextLength: number | null;
    match: "own-id" | "section-title" | "title" | null;
    restored: boolean;
    /** Linked cases that are not deprecated. */
    cases: number;
  }>;
}

/** What a confirm answers: a new document (`version` null) or a version of one. */
export interface Confirmed {
  document: LoadedDocument;
  created: number;
  version: null | { number: number; identical: boolean; counts: VersionCounts; toReview: Array<{ caseId: string; key: string; title: string; requirementKeys: string[] }>; toReviewTotal: number };
}

/** A case flagged because a requirement it covers changed in a new version of its document. */
export interface ReviewFlag {
  caseId: string;
  caseKey: string;
  caseTitle: string;
  caseVersion: number;
  caseStatus: string;
  requirementId: string;
  requirementKey: string;
  documentId: string;
  documentName: string;
  documentVersion: number;
  createdAt: string;
}

/** The requirement matrix of one document (TB-058c). Pending drafts are counted apart; they are not coverage. */
export interface Coverage {
  schemaVersion: 1;
  document: { id: string; name: string };
  covered: number;
  total: number;
  summary: string;
  requirements: Array<{
    id: string;
    key: string;
    title: string;
    anchor: string;
    cases: number;
    caseKeys: string[];
    techniques: Technique[];
    latest: null | { status: string; at: string; caseKey: string; source: "automated" | "manual" };
    pending: number;
    flag: null | "No cases" | "Removed from document";
  }>;
}

export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
export const DOCUMENT_ACCEPT = ".pdf,.docx,.md,.markdown,.xlsx";

const base = (projectId: string) => `/projects/${projectId}/documents`;

export const documentsApi = {
  list: (projectId: string) => request<LoadedDocument[]>("GET", base(projectId)),
  extract: (projectId: string, file: File) => upload<Preview>(`${base(projectId)}/extract?name=${encodeURIComponent(file.name)}`, file),
  /** A new version of a loaded document, under any file name: the preview holds the diff. */
  extractVersion: (projectId: string, documentId: string, file: File) =>
    upload<Preview>(`${base(projectId)}/${documentId}/versions/extract?name=${encodeURIComponent(file.name)}`, file),
  /** Recomputes the preview: `prefix` for keys without their own ID, `sheets` for XLSX candidates. */
  update: (projectId: string, previewId: string, input: { prefix?: string; sheets?: Array<{ name: string; idColumn: number | null; textColumns: number[] }> }) =>
    request<Preview>("PUT", `${base(projectId)}/previews/${previewId}`, input),
  coverage: (projectId: string, documentId: string) => request<Coverage>("GET", `${base(projectId)}/${documentId}/coverage`),
  /** A plain link: the server answers with an attachment. */
  coverageUrl: (projectId: string, documentId: string) => `/api/v1${base(projectId)}/${documentId}/coverage?format=csv`,
  confirm: (projectId: string, previewId: string, input: { keys?: Record<string, string>; titles?: Record<string, string> }) =>
    request<Confirmed>("POST", `${base(projectId)}/previews/${previewId}/confirm`, input),
  /** Internal accounts only (view-internal). */
  reviewFlags: (projectId: string, filter: { documentId?: string; caseId?: string } = {}) => request<{ items: ReviewFlag[]; total: number }>("GET", `/projects/${projectId}/review-flags` + params(filter)),
  /** "Still valid": the case needs no change for the new version; deletes all of its flags. */
  clearReviewFlags: (caseId: string) => request<{ cleared: number }>("POST", `/cases/${caseId}/review-flags/clear`),
};

// Worker codes come through verbatim (upper case); the sentences say what to do next.
Object.assign(MESSAGES, {
  FORMAT_INVALID: "This is not a PDF, DOCX, Markdown or XLSX document. Choose one of those.",
  UPLOAD_TOO_LARGE: "The file is larger than 10 MB. Split the document and load the parts one by one.",
  PDF_PAGES: "The PDF has too many pages. Split it and load the parts one by one.",
  PDF_SCAN: "This PDF holds scanned pictures, not text. Run text recognition on it or export a text version, then load it again.",
  PDF_ENCRYPTED: "This PDF is password protected. Save an unprotected copy and load that.",
  PDF_ACTIVE_CONTENT: "This PDF contains scripts or embedded files, so it was refused. Print it to a new PDF and load that.",
  PDF_INVALID: "This PDF is damaged. Export it again from its source and load the new file.",
  PDF_SIZE: "The text of this PDF is too large. Split the document and load the parts one by one.",
  DOCX_EXTERNAL_CONTENT: "This Word file links to content outside it. Remove the links and linked objects, save it, and load it again.",
  DOCX_SIZE: "This Word file holds too much content. Split it and load the parts one by one.",
  DOCX_STRUCTURE: "This Word file is damaged or built in a way Test Bench cannot read. Open it in Word, save a copy and load that.",
  XLSX_ACTIVE_CONTENT: "This workbook has macros or links to other files. Save a copy as a plain .xlsx without them.",
  ROW_COUNT: "A sheet has too many rows. Split the workbook and load the parts one by one.",
  COLUMN_COUNT: "A sheet has too many columns. Remove the columns you do not need and load it again.",
  SHEET_COUNT: "The workbook has too many sheets. Remove the ones you do not need and load it again.",
  ZIP_RATIO: "This Office file is not safe to open: it expands far more than a normal document. Save a fresh copy and load that.",
  ZIP_EXPANDED_SIZE: "This Office file expands to too much data. Split the document and load the parts one by one.",
  ZIP_ENTRY_COUNT: "This Office file holds too many parts. Save a fresh copy and load that.",
  ZIP_INVALID: "This Office file is damaged. Save a fresh copy and load that.",
  TEXT_INVALID: "This text is not valid UTF-8. Save the file as UTF-8 and load it again.",
  TEXT_SIZE: "This text file is too large. Split it and load the parts one by one.",
  DOCUMENT_EMPTY: "No readable text was found in this document. Check that it has text, then load it again.",
  TIMEOUT: "Reading this document took too long. Split it and load the parts one by one.",
  PARSE_FAILED: "Test Bench could not read this document. Check that it opens in its own application, then load it again.",
  "binary-required": "The file was not sent as a file. Reload the page and try again.",
  "document-exists": "Another document of this project already has this file name. Rename your file and load it again.",
  "document-busy": "Another version of this document was confirmed at the same time. Load your file again to see the changes against it.",
  removed: "A selected requirement was removed from its document. Clear it from the selection.",
  "invalid-key": "A key is not valid. Start with a letter or digit, then use up to 60 letters, digits, dots, dashes, underscores or slashes.",
  duplicate: "Two rows have the same key. Give each row its own key.",
  "text-too-long": "The text of a requirement is too long to import. Split that section in the document and load it again.",
  "too-many-requirements": "This document has more than 20,000 requirements. Split it and load the parts one by one.",
  "extraction-busy": "Test Bench is reading many documents right now. Try again in a minute.",
  "too-many-previews": "Too many documents are being previewed on this server right now. Try again in a few minutes.",
  // Client-made.
  "document-name-invalid": "The file name is empty or longer than 200 characters. Rename the file and load it again.",
  "preview-expired": "This preview expired. Load the document again.",
});
