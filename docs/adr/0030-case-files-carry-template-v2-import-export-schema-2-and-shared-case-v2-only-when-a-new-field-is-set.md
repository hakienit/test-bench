# 0030: Case files carry template v2: import/export schema 2, shared case v2 only when a new field is set

Status: accepted
Ticket: TB-050

## Context
ADR 0028 and 0029 add fields to a case. Two file formats carry cases today: the import/export format of
`packages/cases` (JSON `schemaVersion 1`, CSV/XLSX with the 8 `CASE_HEADERS`, strict: unknown keys refused) and the
shared-folder case file of ADR 0018 (`test-bench.case.v1`, whitelisted fields, three-way merge on a content hash stored
in `share_state.base_hash`). TB-050 (Q7, Q8 approved) asks that both carry the new fields plus owner and status, that old
files keep importing, and that installs on one shared folder keep working on cases nobody gave a new field.

## Decision
- **Import/export**: JSON `schemaVersion 2`, CSV/XLSX `CASE_HEADERS` v2 = the 8 columns, then `owner`, `status`,
  `requirement_keys_json`, `risk_keys_json`, `objective`, `test_data_json`, `postconditions_json`, `execution_type`,
  `estimate_minutes`, `automation_json`. Step data is `data` inside `steps_json`, written only when not empty.
- The importer reads version 1 (JSON 1, or exactly the 8 old columns) and version 2; any other header list is
  `TEMPLATE_INVALID`, an unknown JSON key `CASE_INVALID`. A **v1 case leaves the new fields of an existing case as they
  are**; a v2 case is the whole truth: an empty cell or absent key clears the field (status: empty keeps the current one).
- The sandboxed worker checks shape and limits only; the case rules of core decide values, so the API and the importer
  give the same codes. Errors of one case name its key (`field: "<KEY>.<field>"`); the whole file is refused.
- **Shared folder**: each new field is written only when it differs from its default, so a case whose new fields are all
  default keeps the `test-bench.case.v1` format, is byte-identical to today's file and hashes as before. Any non-default
  field (current content or a history entry) makes the file `test-bench.case.v2`. A reader accepts v1 and v2; a newer
  format stays in "attention" as `unknown-file`.
- The sync hash covers the automation link; the version comparison does not. A link-only change syncs, updates the
  link and writes `case.automation`, with no new version.
- Conflicts stay whole-case: two installs changing different fields since the last sync is a conflict ("keep mine" /
  "take theirs"), never a field merge or last-writer-wins.

## Consequences
- Easier: export, edit, import round-trips without loss; old spreadsheets and old shared folders keep working.
- Harder: an old install lists a v2 case file as `unknown-file` and must upgrade before it can edit that case (Q7
  accepted). Two hash notions (sync with link, version without) must not be mixed up.
- Migration: none in the database; no file is rewritten until its case changes. Rollback: an older build reads v1 files
  and lists v2 files as unknown; it never overwrites them.
- Local mode: shared folder only exists here. Hosted mode: import needs `cases.write`, export `view` as today; an export
  by an external account has no automation link.
- Security: files are untrusted (worker sandbox, size and count limits unchanged: 500 cases, 100 steps, 64 columns);
  the shared file still holds whitelisted fields only (no run, result, secret or token).

## Alternatives
- Always write `case.v2` (Q7 alternative): one format, but the whole team must upgrade on the same day.
- Stay on `case.v1` and drop the new fields from the file: old installs keep working, but they silently lose the new
  fields when they save.
- Field-level merge in the shared folder: fewer conflicts, but a new merge model for a rare case, against ADR 0018.
