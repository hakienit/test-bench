# 0018: Shared cases are one JSON file each in a folder, merged three-way against the last sync

Status: accepted
Ticket: TB-032

## Context
Each desktop install (ADR 0016) has its own `bench.db`; testers need the team's cases and requirements to stay in step
without a server, through a folder they already share (a folder in the project's git repository, or a synced
OneDrive/SharePoint folder). `bench.db` (WAL) cannot live in a synced folder and the data directory must stay
owner-only (section 4 of [architecture.md](../architecture.md)). Case and project IDs are random per install, a case key
can be renamed, nothing records who changed a case, and the existing export format drops status, owner, links and
history. The app may not run git or hold GitLab or SharePoint credentials (TB-032, Q2).

## Decision
- One folder per project per install (`share_folders`). The folder holds plain, deterministic JSON (sorted history,
  2-space indent, LF, trailing newline) so git diffs and synced copies stay readable:
  `test-bench.json` (`format: "test-bench.share.v1"`, shared `projectId`, `name`), `cases/<case share id>.json`,
  `requirements/<first 32 hex of sha256(key)>.json`. Deletes are tombstone files (`deleted: true`, who, when); a
  missing file is never read as a delete, it is written again.
- A case's identity is a stable `cases.share_id` (migration 11 backfills it with the existing `cases.id`); a
  requirement's is its key (requirements cannot be renamed). The key stays unique per project; an incoming case whose
  key is taken waits as `key-clash` until the tester renames it.
- Merge is three-way per item: local content hash, folder content hash, and the hash at the last sync
  (`share_state.base_hash`). One side changed: it wins. Both changed to the same content: no conflict, no version.
  Both changed differently, or a delete against a change: a conflict the tester resolves ("keep mine" / "take
  theirs"); the losing side stays in the version history with its author. Never last-writer-wins.
- Authorship comes from a per-install tester name (`meta.tester_name`); `case_versions.author` and `cases.updated_by`
  record it. Version numbers stay per install: incoming history entries are appended after the local highest number
  in time order, history is listed by time, and numbers already used by results never change.
- Test Bench reads and writes these files only: atomic writes (temporary dot-file, then rename), regular files only,
  size limits, every field through the same validation as the cases API. Sync runs at server start, after each
  case save (that case only) and on "Sync now"; one sync per project at a time. Local mode only.
- Limits: 20,000 entries per subfolder and 256 MiB read per sync. Above either the sync is refused whole
  (`share-folder-invalid`, note `folder-too-large`) and the sync at start skips that project until "Sync now". Files
  are read through one checked handle, every write first checks that the folder's real path is unchanged, and dates
  more than a day ahead are refused.

## Consequences
- Easier: testers share cases through git or a synced folder at no cost; history and authorship travel with the case;
  a key rename keeps the case's place and history.
- Harder: every case write path must keep `share_id`, `updated_by` and the author; tombstones are never purged (a
  later ticket may prune them); plans, cycles and results still are per install (follow-up ticket).
- Migration 11 adds columns and two tables and backfills `share_id = id`; no row is rewritten otherwise. Rollback:
  restore the automatic `backups/bench.db.v10-*.bak`, or ignore the new columns; the folder files are plain JSON that
  a newer version reads again.
- Security: the folder is untrusted input from teammates and readable by everyone who can open it. Only whitelisted
  case and requirement fields are written, never secrets, tokens, runs, results or the audit log; the folder may not be,
  contain or lie inside the data directory. Case text typed with passwords would be shared: the UI warns once.
  Author names and times in a case file come from teammates and are not verified: they are bounded (length, at most a
  day ahead, history entries identified by content so rewriting them adds no versions) but can be forged.
- Local mode: new sync behaviour only for projects with a folder set; without one nothing is read or written. Hosted
  mode: unchanged; every sync route answers 404 and no sync runs (it already has one database).

## Alternatives
- Extend the existing JSON/XLSX export and import: matches by key (a rename becomes delete plus create), never deletes,
  overwrites without asking, drops history and authorship.
- One file per project (or the export bundle) in the folder: every save rewrites the whole file, so any two testers
  conflict in git and in synced folders, and a conflicted copy hides every case at once.
- Last writer wins by timestamp: simpler, but silently loses a teammate's edit; the PM chose manual resolution (Q4).
- Put `bench.db` or a SQLite copy in the shared folder: WAL and sync clients corrupt it and the data directory would
  stop being owner-only.
