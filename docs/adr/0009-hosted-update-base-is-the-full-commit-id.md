# 0009: The hosted update base is the full commit id, shown as 12 characters

Status: accepted
Ticket: TB-017

## Context
[ADR 0008](0008-hosted-repository-update-syncs-from-the-last-good-commit-inside-the-run-turn.md) starts every
update from `base`, the last good commit the database holds. As built in TB-004 the fetch step prints only the first
12 characters, the server stores them in `repository_git.commit_id`, and the launcher accepts only 12 characters. An
abbreviation can be ambiguous: someone with push access could craft a commit with the same prefix. Today an ambiguous
or unknown base already fails safe (`resolveBase` returns null: the tip is written, nothing is removed, the install
runs). TB-017 removes the ambiguity; screens keep showing 12 characters. `commit_id` is a SQLite `TEXT` column, so it
holds any length today. `app`, `runner` and the job containers run one image (`docs/architecture.md`, section 9.1);
during `docker compose up` an old and a new container can talk for a few seconds.

## Decision
- **Stored.** The fetch step prints the full id (`git rev-parse HEAD`: 40 hex, or 64 for a SHA-256 repository) in its
  result line. The server accepts only 40 or 64 lowercase hex there and stores it in `commit_id` as it is. No
  migration: the column is unchanged.
- **Sent.** `base` is the stored value. The launcher accepts `null` or 12, 40 or 64 lowercase hex, and refuses
  everything else as before (`400 invalid`, no container). The 12-character form stays for rows stored before this
  change; it is not removed by a date, because a row that never updates again would then fail every update.
- **Rows stored before.** Nothing is rewritten. A 12-character row is sent as it is (fail-safe as today) and becomes
  the full id on its next successful clone or update. No backfill: the server cannot read the git directory, and a
  run updates before every suite, so active repositories upgrade on their next run.
- **Shown.** The repository view (`gitView`) returns the first 12 characters. A run's `code.commit` is stored as the
  first 12 characters, so old and new run records have one shape. Response shapes do not change.

## Consequences
- The prefix collision of TB-004 security review low 1 is gone for every row after its next successful update.
- Mixed versions while `app` and `runner` restart: a new server sending a 40-character base to an old launcher is
  refused, and an old launcher's 12-character result is refused by a new server. Either way that one job ends
  `update-failed` or `clone-failed`, the last good commit stays, and the next run, "Update now" or "Try again" works.
  No deploy order and no manual step.
- Data and rollback: no migration, so the previous image starts on the same database. Its launcher refuses the full
  ids, so its updates fail safe (runs go on with the last good code and the warning) and screens show the full id.
  Recovery after a rollback: stop `app`, then run `UPDATE repository_git SET commit_id = substr(commit_id, 1, 12)
  WHERE length(commit_id) > 12` on `bench.db`, or disconnect and connect each repository again (a clone stores
  12 characters).
- Local mode: unchanged; no connection, no update. Hosted mode: no visible change.
- Security: `base` stays lowercase hex only, so it can never be read as a git option or revision expression.

## Alternatives
- A second column for the full id next to the 12-character one: rollback without a "Try again", but it needs
  migration 11, and an older image refuses a newer database (`database-newer-than-app`), so a rollback would need
  the backup restored. Less reversible, more code.
- Send `null` for 12-character rows (no removal of deleted files on their next update): closes the collision for old
  rows one update earlier, but drops ADR 0008's sync from the base for them. Their next update stores the full id
  anyway.
- Backfill old rows from the git directory: a launcher operation for a one-time job the next run does anyway.
