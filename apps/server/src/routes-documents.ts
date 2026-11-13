import { csvTable, documentQueueFull, extractDocument } from "@test-bench/cases";
import { coverageCsvRows, documentCoverage, getProject, InputError, listDocuments } from "@test-bench/core";
import { Download, query, type Route } from "./api.ts";
import { addPreview, checkPreviewRoom, confirmPreview, updatePreview, uploadName } from "./documents.ts";
import { HttpError, readBuffer, readJson } from "./http.ts";

const ID = "([0-9a-f-]{36})";

// Requirement documents (TB-058, ADR 0039): extract to an in-memory preview, adjust it, confirm it into requirements.
export const documentRoutes: Route[] = [
  [
    "POST",
    new RegExp(`^/api/v1/projects/${ID}/documents/extract$`),
    async (c, [id], r) => {
      getProject(c.db, id!);
      const name = uploadName(query(r).get("name"));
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
      return addPreview(c.db, id!, c.user?.id, name, buffer, outcome.result);
    },
  ],
  ["PUT", new RegExp(`^/api/v1/projects/${ID}/documents/previews/${ID}$`), async (c, [id, preview], r) => updatePreview(c.db, id!, c.user?.id, preview!, await readJson(r))],
  [
    "POST",
    new RegExp(`^/api/v1/projects/${ID}/documents/previews/${ID}/confirm$`),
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
];
