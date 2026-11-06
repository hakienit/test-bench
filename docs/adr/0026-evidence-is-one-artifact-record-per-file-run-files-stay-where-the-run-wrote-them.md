# 0026: Evidence is one artifact record per file; run files stay where the run wrote them

Status: accepted
Ticket: TB-059

## Context
TB-059 asks for one store of every proof a test or a tester leaves (screenshot, video, trace, visual diff, logs, error,
manual file), tied to project, case key and version, step, attempt, environment, build and commit, with limits per file,
per owner, per run and per project, and readable only by internal members. TB-051c (manual evidence), TB-052 (run
evidence) and TB-053 (per-step capture) write to it; slices b-d add case and gallery views, defect links, visual baselines,
retention, pin and quota on the same records.

Today a run's files sit in `artifacts/<runId>/` (Playwright `--output`; hosted: `artifacts/<runId>/playwright`, the
folder a run container mounts, [ADR 0005](0005-hosted-runs-in-a-container-per-run.md)). `RunManager.images()` lists the
first 500 PNG files of that folder on every request, by position, with no metadata, and nothing deletes them
([architecture, Data directory](../architecture.md#data-directory)). Files of runs made before this change must stay
readable without being moved (TB-059 criterion 7).

## Decision
- **One row per file** in a new table `artifacts` (next numbered migration in `packages/core/src/db.ts`): id (uuid),
  project, source (`run`, `auto`, `manual`), kind (the nine kinds of TB-059), owner (a run with result seq and attempt,
  or a cycle item as cycle id and case id), case key, case version, step, test title, environment name, app version,
  test commit, group and variant (the three images of a `visual-diff` share a group), name, type, size, path relative to
  the data directory, created at, created by. Unknown values are null. Kind and source are checked in code, not by a
  CHECK, so a later kind needs no migration. Rows cascade with their project, run and cycle.
- **`runs.evidence`** (new nullable column): null means the run's files were never registered; after registration it
  holds `{"notStored": [...]}` (reasons such as `size`). A finished run with null is registered on its first list by the
  same scan the images route used (PNG files, `-expected/-actual/-diff` grouped, metadata null), once, guarded by
  `UPDATE ... WHERE evidence IS NULL`. No file moves.
- **Two folders.** Files a run wrote stay in `artifacts/<runId>/` and are only ever opened, checked and deleted through
  the contained read of ADR 0005 (regular file, real path inside the run's folder, after the run container is confirmed
  removed). Files Test Bench writes itself (error and log texts, uploads, TB-053 captures) go to `evidence/runs/<runId>/`
  and `evidence/cycles/<cycleId>/` under a name made from the artifact id, never a user's file name. No run container
  ever mounts `evidence/`.
- **Registration at run end**, inside the run's turn, before the run's final status is written: the reporter lists each
  attempt's attachments (relative paths) and error; the server classifies, checks and caps them (per file, then 500 MB
  per run: videos first, then traces) and deletes what it does not keep. PNG files left in the folder without an
  attachment are registered too, inheriting the result of an attachment in the same folder.
- **Serving** streams the file with its stored type (from content, never the run's claim), `nosniff`, inline only for
  images and videos, `attachment` for everything else. Every read is `view-internal`.
- **Deletion** of a project, plan or cycle removes the owner folders after the rows are gone.

## Consequences
- Easier: views by run, case, step and gallery are queries; limits, quota, retention and pin (slices b-d) work on rows;
  defect links (slice b) are a join table; the per-request folder scan goes.
- Harder: two folders to back up and clean (both under the data directory, so backups already include them); the
  registration code sits on the run's critical path and must never fail the run.
- Migration: one new table and one nullable column; existing rows untouched; old runs register lazily. Rollback: the
  previous build refuses a newer database (`database-newer-than-app`), so roll back by restoring the automatic backup
  taken before the migration; files are never moved, so an older build still lists PNG files from `artifacts/<runId>/`.
  The `evidence/` folder is then unused and may be deleted by hand.
- Local mode: no accounts, no checks; files in the install's data folder; no project quota (slice d). Hosted mode: reads
  need internal membership, writes the permissions of TB-059; the hosted read rules of ADR 0005 apply to every run file.
- Security: run-written paths and metadata are untrusted input (hosted); the stored type comes from content; text
  artifacts are redacted before they are cut; names are cleaned; external accounts read nothing.
- Watch: disk use (until slice d's sweep, only the per-run and per-file caps bound it); list size of big runs (paged).
- Limits found in the security review: a run keeps at most 2,000 artifact rows (the rest is reported as `count` in
  `notStored`), and PNG files beyond the first 20,000 entries of a run folder are not listed. A run whose container was
  not confirmed gone is marked `kept`; its `artifacts/<runId>` folder stays on disk after a project delete until the
  operator's sweep. Known redaction gap (slice d): a secret embedded inside a larger base64 string (for example a
  Basic-auth header) is not found, because its encoding depends on the bytes before it.

## Alternatives
- Keep listing files from disk per request (today): no metadata, no caps, no link to case, step or defect; every
  reader scans the folder again.
- Copy every run file into one store folder at run end: one root to clean, but doubles the writes of 100 MB traces, and
  old runs would need a move or a second code path anyway.
- Keep Test Bench's own texts inside `artifacts/<runId>/`: one folder per run, but the server would write into a folder
  a hosted run could fill with links; a separate folder no run mounts needs no such check.
- Store text artifacts as rows (BLOB): no second folder, but 2 MB values bloat the database, its WAL and the backup
  taken before every migration.
