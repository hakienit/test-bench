# 0041: Evidence bundles and baseline downloads are stored ZIP files streamed by the server

Status: accepted
Ticket: TB-059

## Context
TB-059 slice b asks for "Download evidence" on a failed result: one file with the result's artifacts of every attempt,
a `summary.json` with the metadata of each artifact and an `error.txt`, at most 200 MB (largest videos left out first).
Slice c asks the same shape for a hosted "Accept as new baseline": a zip of actual images under their repository paths.
The artifacts are already compressed (PNG, JPEG, WebM, Playwright trace zips); a bundle can hold several 100 MB traces.
The server has no zip writer: `docx` and `write-excel-file` build their own archives in memory, `yauzl` only reads.
A hosted container has a memory limit ([ADR 0015](0015-hosted-run-containers-have-a-memory-limit-and-sized-tmpfs.md)
for runs; the server shares the VM), and the store already streams single files from an open handle (`FileStream`,
[ADR 0026](0026-evidence-is-one-artifact-record-per-file-run-files-stay-where-the-run-wrote-them.md)).

## Decision
- A bundle is a ZIP with every entry **stored** (method 0, no compression), written by a small writer in
  `apps/server/src/zip.ts` on `node:zlib` `crc32`: local header with the data-descriptor flag and UTF-8 names, the bytes
  streamed from the contained file handle, the descriptor, then the central directory. No new dependency; no ZIP64
  (a bundle is capped at 200 MiB of files, far under 4 GiB).
- The reply streams with chunked transfer (`Content-Type: application/zip`, `attachment`); nothing is buffered whole.
  Every file is opened through the contained open of ADR 0005 before the first byte goes out; a file that fails then is
  listed in `summary.json` as left out (`missing`). A read error after the start cuts the response, so the client gets an
  invalid archive, never a silently short one.
- Entry names come from validated parts only: `summary.json`, `error.txt`, `attempt-<n>/<cleaned name>` (`run/` when the
  attempt is unknown), a `-2`, `-3` suffix on a repeated name; baseline zips use the validated repository path. No entry
  starts with `/`, holds `..`, a backslash or a control character.
- `summary.json` is part of the public shape: `{ run, result, artifacts, leftOut }`, each artifact with the metadata of
  TB-059 criterion 2 and the entry name it is stored under (`file`), never the stored `path`.

## Consequences
- Easier: one writer for bundles and baseline downloads; memory stays flat whatever the bundle size; the same contained
  open guards every byte served.
- Harder: stored entries make a bundle as large as its files (the cap bounds it); the writer is ours to keep correct
  (unit tests read it back with `yauzl`, already in the tree).
- Local and hosted mode answer the same; only access differs (hosted: internal members of the project, audit entry).
- No schema change; rollback is removing the route.
- Security: zip-slip is prevented at write time (names from validated parts); a bundle can only hold rows of the result
  asked for; the audit entry records project, result and size, never content.

## Alternatives
- `yazl` (streaming writer, same author as `yauzl`): fine, but a new dependency for about 80 lines we can test fully.
- Build the archive in memory (as `docx` does): simplest code, but 200 MB per request on a server with a memory limit.
- One download per artifact and no archive: no new code, but a developer gets a dozen files and no `summary.json`.
