# 0023: Notifications are rows that core writes when work ends, in local mode only

Status: accepted
Ticket: TB-046

## Context
TB-046 asks for a bell that lists what finished in the background (runs, local clones and updates, AI jobs, shared-folder
syncs), with a read state that lasts across restarts, mute per kind, a 200-entry and 30-day limit, and no duplicate when
the same end is processed twice. TB-047 reuses the same list for OS notices and the unread badge. The ends happen in a
few write functions that already exist: `updateRunStatus` (`packages/core/src/runs.ts`, used by the run manager and CI
ingest), `updateJob` (`agent-jobs.ts`), `updateRepositoryClone` (`repository-clone.ts`) and `syncProject` (`share.ts`),
plus the start-up recovery in `apps/server/src/runs.ts` and `agent.ts`. Hosted recipients need a "started by" that runs
and jobs do not record yet, so this ticket covers local mode only ([architecture, section 6](../architecture.md#6-accounts-roles-and-permissions-hosted-mode)).

## Decision
- A new migration adds `notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, kind, project_id REFERENCES projects ON
  DELETE CASCADE, object_type, object_id, event_key UNIQUE, text, created_at, read_at)`. No recipient column: every row
  belongs to "this computer". `AUTOINCREMENT` keeps ids rising, so "newer than id N" and the shell's de-duplication hold.
- `packages/core/src/notifications.ts` owns kinds, text, links, mute, retention and the read state. The four write
  functions above call its `notify` when they record an end; `INSERT OR IGNORE` on `event_key` makes a second call a no-op.
  `notify` never throws into its caller: a failed notice must not turn a passed run into an error.
- Writing is switched on per database handle: `enableNotifications(db, { changed })`. Only the server's `main.ts` calls it,
  and only without `--public-origin`. Tests, the CLI and hosted instances write nothing unless they enable it. `changed`
  is the one hook the server uses to tell the desktop shell (ADR 0024).
- Text is built once, at the end, from names and codes only (run label, counts, error or reason code, repository name,
  job title, project name); never an address, a path, git or agent output. Links are computed when listed and are null
  when the object is gone.
- Mute and the desktop switch are `meta` keys (`notifications.muted` as a JSON list, `notifications.desktop`), like the
  existing `ai.*` settings. A muted kind stores nothing, so it silences the OS notice too.
- The HTTP routes answer 404 on a hosted instance (`localOnly`, as for shared folders and local clones).

## Consequences
- Easier: one place decides what a notice is; CI ingest, refusals and restarts are covered by the same calls; TB-047
  reads the same rows. Retention bounds the table to 200 rows.
- Harder: core write functions now have a side effect; a new end state must be checked against `notify`. A run notice
  costs one extra SELECT and INSERT at the end of the run.
- Local mode: the bell is new; nothing else changes. Hosted mode: unchanged; no row is written, the routes answer 404 and
  the web shows no bell. The hosted follow-up adds a recipient column and per-account settings in its own migration;
  existing rows, all local, can be kept for a null recipient or deleted then.
- Migration: one new numbered step, new table only; old runs, jobs and clones produce no rows (TB-046 criterion 35).
  Rollback: an older build refuses a newer database (`database-newer-than-app`), so rollback is restore the backup taken
  before the step, or a later step that drops the table; no other data depends on it.
- Security: the text is shown as plain text in the page; it holds names the local user already sees. No secret, address
  or output enters it.

## Alternatives
- Derive the list at read time from `runs`, `agent_jobs` and `repository_clones` with a "seen up to" marker: no new
  table, but no per-item read state, no record of a share conflict increase or of an update that later succeeded, and a
  mute would hide past items instead of not creating them.
- An in-memory event list in the server: no migration, but the list and read states are lost on every restart
  (criterion 33) and the desktop app restarts the server with every launch.
- Calls at each end site in `apps/server` instead of in the core write functions: explicit, but misses CI ingest and
  refusals unless every path is found by hand, and puts the hosted gate in five places instead of one.
