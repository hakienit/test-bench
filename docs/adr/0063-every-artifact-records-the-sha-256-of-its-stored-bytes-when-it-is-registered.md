# 0063: Every artifact records the SHA-256 of its stored bytes when it is registered

Status: accepted
Ticket: TB-059

## Context
The evidence store ([ADR 0026](0026-evidence-is-one-artifact-record-per-file-run-files-stay-where-the-run-wrote-them.md))
keeps name, type and size per file, but no hash. TB-059 slice b hands evidence to people outside Test Bench (the bundle
of [ADR 0041](0041-evidence-bundles-and-baseline-downloads-are-stored-zips-streamed-by-the-server.md), files attached
to a defect), and they need a way to check that the file they hold is the one Test Bench registered. Documents already
keep a SHA-256 (migration 20, ADR 0039).

Files reach the store in four ways: a run's files (`registerRun`, after the caps and after a trace is redacted in place
by TB-069, which rewrites the file and its size), the run's own texts (logs and errors written by the server), a
tester's upload (`storeUpload`, held in memory, at most 10 MB) and a manual-browser capture (TB-053, in memory, at most
2 MB). A fifth path, `legacyScan`, lists the PNG files of runs made before TB-059 inside a `GET` request.

## Decision
- Migration 29 adds `artifacts.sha256 TEXT` (lower-case hex, 64 characters), nullable, with no default and no
  backfill. Core checks the shape on insert; `NewArtifact.sha256` is optional and stored as null when absent.
- The server computes the hash from the bytes it stores, at the moment it registers the row:
  uploads and captures from the buffer it writes; run texts from the text it writes; run files in one streamed pass
  through the contained open (ADR 0005) after the caps and the redaction, so the hash is of the file as served. A run
  file whose hash cannot be read keeps the row with a null hash and logs `artifacts: hash-failed <runId>`; it never
  changes a run's status.
- Rows made before migration 29 and rows made by `legacyScan` keep null. The API and the screens read null as
  "not recorded"; nothing computes a hash later for an older file, because a hash taken today would claim a
  provenance nobody recorded.
- Every artifact JSON carries `sha256: string | null`; the bundle's `summary.json` lists it per artifact. The server
  does not re-check the hash when it serves a file.

## Consequences
- Easier: a developer who gets a bundle or a single file checks it with any standard tool against `summary.json` or
  the preview; later slices (retention, legal hold, TB-097) have a stored digest to build on.
- Harder: registration reads every kept run file once more (bounded by the run cap of 500 MiB; about a second on a
  laptop disk) before the run's final status is written.
- Security: the hash shows that a file still matches what was registered. It is not tamper evidence against someone
  who can write the data directory, who can change the file and the row together; a hash chain is TB-097. Hashes are
  not secret and go to every internal reader.
- Local and hosted mode behave the same; only who may read differs (internal members on hosted).
- Migration and rollback: one `ALTER TABLE ... ADD COLUMN`, no row rewritten. Code before this ADR ignores the
  column; a later migration may drop it without losing any other data.

## Alternatives
- Backfill every existing file during the migration: reads the whole store at start-up of the upgrade (gigabytes on a
  hosted volume) and records a hash of a file that may have changed since it was written.
- Compute the hash when a file is served or bundled: no stored record, so nothing to compare against; it proves only
  what was sent.
- A separate `artifact_hashes` table: one more join on every list for a value that belongs to the row.
