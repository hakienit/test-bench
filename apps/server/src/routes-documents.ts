import { csvTable, documentQueueFull, extractDocument } from "@test-bench/cases";
import { clearReviewFlags, ConflictError, coverageCsvRows, documentCoverage, documentExists, getProject, InputError, listDocuments, reviewFlags, versionDocument } from "@test-bench/core";
import type { IncomingMessage } from "node:http";
import { type ApiContext, Download, query, type Route } from "./api.ts";
import { addPreview, checkPreviewRoom, confirmPreview, updatePreview, uploadName } from "./documents.ts";
import { HttpError, readBuffer, readJson } from "./http.ts";

const ID = "([0-9a-f-]{36})";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** An upload to an in-memory preview; with `documentId` a version of that document (TB-058d, decision 1). */
async function extract(c: ApiContext, projectId: string, r: IncomingMessage, documentId?: string) {
  getProject(c.db, projectId);
  const document = documentId ? versionDocument(c.db, projectId, documentId) : null;
  const name = uploadName(query(r).get("name"));
  // A version may come under another file name, but not under the name of another document of the project.
  if (document && name !== document.name && documentExists(c.db, projectId, name)) throw new ConflictError("document-exists");
  // A full store or a full worker queue answers 429 before the upload is read.
  checkPreviewRoom(c.user?.id);
  if (documentQueueFull()) throw new HttpError(429, "extraction-busy");
  let buffer: Buffer;
  try {
    buffer = await readBuffer(r, 10 * 1024 * 1024);
  } catch (failure) {
    if (failure instanceof HttpError && failure.status === 413) throw new HttpError(400, "UPLOAD_TOO_LARGE");
    throw failure;
  }
  // Only the sandboxed worker reads the bytes; its codes answer 400 verbatim.
  const outcome = await extractDocument(name, buffer);
  // The queue filled while the body was read.
  if (!outcome.ok && outcome.code === "EXTRACTION_BUSY") throw new HttpError(429, "extraction-busy");
  if (!outcome.ok) throw new HttpError(400, outcome.code);
  return addPreview(c.db, projectId, c.user?.id, name, buffer, outcome.result, document?.id);
}

/** An optional uuid filter of the query string; anything else is 400 invalid on the field. */
function uuidFilter(r: IncomingMessage, field: string): string | undefined {
  const value = query(r).get(field);
  if (value === null || value === "") return undefined;
  if (!UUID.test(value)) throw new InputError(field, "invalid");
  return value;
}

// Requirement documents (TB-058, ADR 0039): extract to an in-memory preview, adjust it, confirm it into requirements.
export const documentRoutes: Route[] = [
  ["POST", new RegExp(`^/api/v1/projects/${ID}/documents/extract$`), (c, [id], r) => extract(c, id!, r)],
  // TB-058d (ADR 0051): a new version of a loaded document, under any file name.
  ["POST", new RegExp(`^/api/v1/projects/${ID}/documents/${ID}/versions/extract$`), (c, [id, document], r) => extract(c, id!, r, document!)],
  ["PUT", new RegExp(`^/api/v1/projects/${ID}/documents/previews/${ID}$`), async (c, [id, preview], r) => updatePreview(c.db, id!, c.user?.id, preview!, await readJson(r))],
  [
    "POST",
    new RegExp(`^/api/v1/projects/${ID}/documents/previews/${ID}/confirm$`),
    // Synchronous once the body is read, so two confirms never interleave; a later one of the same document is 409
    // document-busy by the base-version check (TB-058d decision 7). No lock spans the body read.
    async (c, [id, preview], r) => confirmPreview(c.db, id!, c.user?.id, preview!, await readJson(r, 1024 * 1024)), // key and title overrides of up to 500 rows
  ],
  ["GET", new RegExp(`^/api/v1/projects/${ID}/documents$`), (c, [id]) => listDocuments(c.db, id!)],
  // TB-058c: the coverage matrix of one document; downloads named from the id only.
  [
    "GET",
    new RegExp(`^/api/v1/projects/${ID}/documents/${ID}/coverage$`),
    async (c, [id, document], r) => {
      const format = query(r).get("format");
      if (format !== null && format !== "json" && format !== "csv") throw new InputError("format", "invalid");
      const coverage = documentCoverage(c.db, id!, document!);
      if (format === "json") return new Download(Buffer.from(JSON.stringify(coverage, null, 2), "utf8"), "application/json; charset=utf-8", `coverage-${document!.slice(0, 8)}.json`);
      if (format === "csv") return new Download(await csvTable(coverageCsvRows(coverage)), "text/csv; charset=utf-8", `coverage-${document!.slice(0, 8)}.csv`);
      return coverage;
    },
  ],
  // TB-058d: the cases to review after a version, and "still valid".
  [
    "GET",
    new RegExp(`^/api/v1/projects/${ID}/review-flags$`),
    (c, [id], r) => {
      const documentId = uuidFilter(r, "documentId");
      const caseId = uuidFilter(r, "caseId");
      return reviewFlags(c.db, id!, { documentId, caseId });
    },
  ],
  ["POST", new RegExp(`^/api/v1/cases/${ID}/review-flags/clear$`), (c, [id]) => clearReviewFlags(c.db, id!)],
];
