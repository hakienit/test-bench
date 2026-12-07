# 0073: A workbook apply links each case by id to the row hash and case version it wrote, and a later version means edited here

Status: accepted
Ticket: TB-055

## Context
TB-055b applies the preview of ADR 0072. The preview must sort rows that already have a case into three groups:
- `changed`: the workbook row moved and the case did not;
- `edited-here`: both moved, and the Test Bench case is kept (PM decision on open question 10);
- `unchanged`: the row is the same as at the last apply, so an edit made here stays.

It must also list as `missing` the cases from this workbook whose key left the sheet, and never a case made by hand,
by file import or by AI. So Test Bench must remember which cases came from the workbook and their state at the last
apply. Today nothing records that: `cases.source` is `import` for file imports too.

What the code gives:
- The 055a preview record already holds, per row, a SHA-256 of the mapped content, the matched case id and its version.
- `updateCase` raises the version only when the content changes. A link-only save makes no version (ADR 0029).
- A shared-folder take also sets a new version (ADR 0018).
- A per-field merge inside one case is out of scope in the spec.

## Decision
- **Link table.** A new numbered migration adds `workbook_links`, with one row per case that an apply wrote or matched:
  - `case_id`, the primary key, references `cases(id)` with `ON DELETE CASCADE`;
  - `project_id` references `workbook_sources(project_id)` with `ON DELETE CASCADE`;
  - `hash` is the preview hash of the row's mapped content at that apply;
  - `version` is the case version after that apply;
  - `applied_at`.

  No cell text is stored beyond the cases themselves.
- **Lifetime.** Changing the path upserts the source row, so links stay: the same team file was moved or downloaded
  again. Removing the source deletes its links by cascade, and the cases stay as they are.
- **Edited here** means the case's version is no longer the linked version, whatever field changed and however it
  changed: a form save, a file import or a shared-folder take. A save that changes nothing makes no
  version, so it is not an edit.
- **Classes**, for a valid row whose key matches a case (a key no case has is `new`):
  1. If the mapped content equals the case, the row is `unchanged`. Apply writes or refreshes the link with the row
     hash and the case's current version. This covers the first match by key (criterion 38) and a case that came back
     to the workbook's content (criterion 36).
  2. Else, if there is no link, the row is `key-exists`.
  3. Else, if the case version equals the linked version, the row is `changed`.
  4. Else, if the row hash equals the linked hash, the row is `unchanged`, and apply does not touch the link
     (criterion 37). Refreshing the link here would make the next workbook change overwrite the edit.
  5. Else the row is `edited-here`.

  A linked case whose key is in no group of the sheet is `missing`.
- **Apply** never reads the file again (ADR 0072). One `BEGIN IMMEDIATE` transaction writes the cases and their links.
  - It checks the expected skips per row before any write: the case was saved or deleted since the preview, a new
    row's key is now taken, or a requirement was removed. So a row is never half written.
  - A `changed` row sends only the mapped fields to `updateCase`, and keeps each step's test data where the action and
    expected result are the same.
  - The preview is consumed before the transaction, so a second submit answers `preview-missing`.

## Consequences
- **Easier.** The three-way rule is one integer comparison and one string comparison per row, with one query for the
  project's links. `missing` is exact. A case deleted here loses its link with it.
- **Harder.**
  - An edit here to a field the workbook does not map still counts as an edit. If the row changes before the next
    apply, it shows `edited-here` until the two match again. The spec asks for this, and a per-field merge is out of
    scope. If an apply runs first, rule 1 refreshes the link, because the mapped content still matches. A later row
    change is then `changed`, and the unmapped edit survives because apply writes only mapped fields.
  - Changing the mapping changes every row hash. An edited case then shows `edited-here` even if its row did not
    change. That is the safe direction: the Test Bench version is kept.
  - A key renamed in Test Bench is not tracked. The old key's row reads as `new`, and the renamed case as `missing`.
    The preview shows both before anything is written.
- **Migration and rollback.** One additive table. No existing row is rewritten, and every case starts unlinked. To
  undo, a later migration drops the table. Lost link state only turns `changed` rows into `key-exists`, which never
  overwrites a case. The previous build refuses the newer database, so restore the automatic pre-migration backup.
- **Local mode.** Apply, the new classes and audit entries. Nothing changes for a project without a source.
- **Hosted mode.** No change: the routes answer 404, and no link row is ever written.
- **Security.** The audit entries `workbook.connect`, `workbook.disconnect` and `workbook.apply` carry the project id,
  the file name and counts, never a folder path or cell text. The per-case `case.create` and `case.update` entries
  carry the key, as a file import does.

## Alternatives
- **Columns on `cases`** (last-applied hash and version): no join, but it widens a table that the shared folder,
  exports and the MCP server read. Undoing it is a table rebuild. A separate table is dropped in one statement.
- **Compare content to a stored base**, as the shared folder does with `base_hash`: edits to unmapped fields would not
  count. But the stored hash covers the mapped fields of the last apply, so any mapping change would mark every linked
  case as edited. Keeping a full base copy per case to compare field by field leads to the per-field merge that the
  spec leaves out.
- **Compare `updated_at`** with the apply time: the clock and the shared-folder takes, which keep the teammate's time,
  make it unreliable. The version is already the counter of content changes.
- **Treat `source = 'import'` as "from this workbook"**: file imports use the same value, which breaks criterion 40.
