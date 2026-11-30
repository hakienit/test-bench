# 0067: Uploads with one run key merge into one ingested run of the token's project, and a judged run takes no more

Status: accepted
Ticket: TB-083

## Context
A CI matrix that uploads one report per shard (`POST /api/v1/ingest`, `test-bench ingest`) gets one run per shard, so
history, comparison (ADR 0055) and the gate (ADR 0057) see fragments. TB-083 slice C asks that every upload naming the
same `runKey` writes to one run. The upload is untrusted and token-authenticated: the token decides the project, and no
account is involved. Shards arrive concurrently, the server reads each body before it writes, and the CLI writes the
same database file from another process. A run that a gate override or a release go/no-go decision (ADR 0060) relies on
is frozen evidence. TB-046 notifies once per run (`run:<id>`), and TB-083a counts a result as flaky from `results.flaky`.

## Decision
- A new numbered migration adds `run_keys`: `(project_id, run_key)` primary key, `run_id` unique with a cascade from the
  run and the project, `created_at` of the first upload, `uploads`. Only rows written from now on exist, so a run made
  before the change, a native run, or a run uploaded without a key never takes a merge.
- `runKey` is 1-80 printable characters (trimmed, case-sensitive, no control or format character), checked before the
  body is read. The key is looked up inside the token's project only. No route reads or lists runs by key.
- The lookup, every refusal and the merge run in one `BEGIN IMMEDIATE` transaction in core (`ingestResults`), which the
  server and the CLI both call; the same refusals also run before the body is read. Refusals, in order: the run has a
  gate override or is named in a recorded go/no-go decision (`run-key-judged`); the first upload is more than 24 hours
  old (`run-key-closed`); 100 uploads (`run-key-full`); a suite, environment, app version or commit that differs from the
  run's, including one the run does not have (`run-key-conflict` naming the field); inside the transaction only, stored
  plus incoming results over 100,000 (`run-key-full`).
- Merge: a result is the same case when case id, title and file are all equal; the positional CTRF fallback id
  (`CASE-` and 12 digits) is left out of that comparison, since it changes with the shard's order. The k-th result of a
  case in the later upload replaces the k-th stored one in place, keeping its `seq`; extra ones are appended and
  nothing is deleted, so a re-sent report leaves the same rows. The later
  result is flaky when it says so, or when it passed and the earlier one failed or was flaky. Run counts are recounted
  from the stored rows, the status is `failed` when any stored result failed, else `passed`. The first upload's label,
  creation time and duration stay.
- Notifications for a keyed run use the event key `run:<id>:<status>`: at most one `run.passed` and one `run.failed` per
  merged run, and an unchanged status adds nothing. Other runs keep `run:<id>`.
- Every upload writes one audit row with the token as actor: `run.ingest` for the first, `run.merge` for later ones.

## Consequences
- Easier: one run per pipeline in history, comparison, gate and flaky rate; a retry shard turns fail-then-pass into
  flaky without a retry flag in JUnit.
- Harder: a merged run can show `passed` before its last shard arrives, and can notify `run.passed` then `run.failed`.
  A key is never reusable in its project after 24 hours. A run once judged needs a new key. Every token of a project
  can write into any open key of that project; tokens are equal within a project, and the audit names each upload.
- Local mode: same behaviour through the CLI (`--run-key`) and the local server; notifications as above. Hosted mode:
  same, with no account, permission or access rule involved; notifications stay off.
- Rollback: older code refuses a newer database, so rolling back means restoring the backup taken before the step
  (`docs/architecture.md`, section 9.7). Merged runs are ordinary runs; dropping `run_keys` only stops further merges.

## Alternatives
- `runs.run_key` with a partial unique index on `(project_id, run_key)`: one join fewer, but it alters the widest table
  and every `SELECT *` mapper, and the counters still need columns; the mapping table drops cleanly.
- Keep one run per shard and group them in reads by a key: no merge race, but history, comparison, gate, flaky rate,
  overrides and decisions would each need grouping logic.
- Merge reports in CI before one upload: no server change, but every team scripts it and shards on separate runners
  must share files.
- Bind the key to the token that opened it: limits a second token, but shards often use one token and the CLI has none.

## Amendment (2026-12-01, TB-083c)
As built. The key table, the key rules, the transaction, the refusals and their order, the recount, the status rule
and the audit stand as decided above. The step is migration 35 (`packages/core/src/db.ts`). These points change or
add to the Decision:
- Case ids. A replaced row keeps the case id it was stored with; the later result does not overwrite it. An appended
  row whose positional CTRF id is already taken in the run gets `CASE-<seq>`. Case ids therefore stay unique within a
  merged run.
- Kept evidence. When a later pass replaces a stored failure (the row turns flaky), the row keeps the failure's error
  code and message.
- Notifications replace the `run:<id>:<status>` bullet. A keyed run's event key is `run:<id>:<uploads>`, the upload
  count after the upload that ended it. The first upload always notifies; a later one notifies only when it changes
  the run's status. Fail, pass, fail therefore gives three notices, an unchanged status none, a refused upload none.
  The cap of one `run.passed` and one `run.failed` per run is gone: each status change is one notice. Unkeyed runs keep
  `run:<id>`.
- Cost. The merge reads only the stored rows that can pair with the upload's results, and appends after the run's
  highest `seq`, instead of reading every row of the run to pair results.
- Missing token. A POST to `/api/v1/ingest` or `/api/v1/ingest/load` without a bearer, or with a malformed one, now
  reaches the handler and answers `401 token-invalid`, not `403 same-origin-required`. A present foreign `Origin` is
  still refused with 403. Neither path reaches a session route or the access policy.
- Residual risks, accepted (`docs/architecture.md`, section 7, "CI uploads and run keys"):
  - Any token of the project can write into an open key of that project. The key must be one nobody can predict, such
    as the CI pipeline id plus the commit hash.
  - Two different tests with the same title and file in a report without test ids pair as one case, so a failure can
    be replaced by another test's pass. The run's flaky count and the kept failure message show it; sharded CI should
    set the gate's `maxFlaky`.
  - A later skipped result replaces a stored failure, so the run can turn `passed`.
  - A gate override or a go/no-go decision taken while shards are still arriving freezes a partial run; later shards
    get `409 run-key-judged` and need a new key.
