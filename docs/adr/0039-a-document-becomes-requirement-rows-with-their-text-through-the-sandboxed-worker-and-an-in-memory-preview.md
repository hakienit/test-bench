# 0039: A document becomes requirement rows with their text, through the sandboxed worker and an in-memory preview

Status: accepted
Ticket: TB-058

## Context
TB-058a loads a PDF, DOCX, MD or XLSX requirements document and turns its sections or table rows into requirement
records with a stable key, a section anchor and the requirement text, after a person checks a preview. Later slices
generate cases from that text (058b), measure coverage per document (058c) and diff a new version of the document
(058d); TB-061 reviews cases against the same text. Today a requirement is key, title and url only
(`packages/core/src/cases.ts`); case files and the AI workbench's "requirement file" are parsed in the sandboxed
import worker (`packages/cases/import`, [architecture section 5, Case import](../architecture.md#case-import)) with a
5 s deadline, 20 PDF pages and one `Cases` sheet. The spec keeps no original file (out of scope) and forbids temp files
with document content in the data directory (criterion 25). External accounts must never see document names or text.

## Decision
- Extraction runs only in the import worker, in a new document mode per format (`document-pdf`, `document-docx`,
  `document-md`, `document-xlsx`) with its own limits: 100 PDF pages, 15 s, 10 visible sheets and 500 data rows in
  total; every other limit stays as for case import. The worker checks the format by its bytes, drops hidden runs,
  tracked deletions, comments, headers and footers, counts what it dropped and the images it did not read, and returns
  sections (or sheet rows) as JSON. The server never parses document bytes.
- The upload is read into memory as today; the preview (candidates with their text) is kept in a server-side map with
  a random id, bound to the project and, on hosted instances, to the account; it expires after 30 minutes and nothing is
  written to disk. Each account keeps at most 5 (its own oldest is dropped); the server keeps at most 100 and then
  answers 429 `too-many-previews`, never dropping another account's preview. At most 2 extractions run at once and 8 wait;
  beyond that the upload answers 429 `extraction-busy`. Accepted bound: 100 previews of up to 4 MiB worker output
  each can hold about 1 GB of server memory for 30 minutes. A restart loses open previews: the person uploads again.
- Confirm writes, in one transaction, one `documents` row (name, format, sha256 and size of the upload, key prefix;
  never the file) and one requirement per candidate. A new numbered migration adds the `documents` table and three
  columns on `requirements`: `document_id` (null, `ON DELETE SET NULL`), `anchor` and `body` (both `NOT NULL DEFAULT ''`).
- Requirement text is internal: lists answer `textLength`, the text comes only from `GET requirements/:id`
  (`view-internal`), and handlers blank document fields for external accounts. The shared folder keeps writing key,
  title and url only.

## Consequences
- Easier: 058b-d and TB-061 read one requirement row with its text and anchor; a document's hash makes "identical
  file" (058d) a comparison.
- Harder: XLSX column choice and key prefix need a second call on the preview; previews are lost on restart.
- Migration: additive table and columns with constant defaults; no row is rewritten, so existing requirements read with
  empty source, anchor and text (criterion 24). Rollback: the previous build refuses the newer database; restore the
  automatic backup taken before the migration (documents loaded after the upgrade are lost by that restore).
- Local mode: same calls without an account. Hosted mode: `cases.write` loads and confirms, `view-internal` reads
  documents and text; external accounts get 403 on those routes and blank fields on the requirement list.
- Security: untrusted bytes stay in the permission-restricted worker without network; preview memory is bounded; the
  text never leaves the data folder by sync (criterion 94). Watch: the worker's 1,000 DOCX paragraph limit may refuse
  long FRDs.

## Alternatives
- Stateless preview (send all candidate text to the browser and back on confirm): no server memory, but the server
  would trust client-sent text and document hash, and the preview would carry the whole document to the browser.
- Store the preview in a database table until confirm: survives restart, but writes unconfirmed document text to disk,
  against criterion 25.
- Requirement text in a separate `requirement_texts` table: keeps `requirements` narrow, but every reader joins it
  for no gain; one row per requirement is what 058c/d and TB-061 read.
