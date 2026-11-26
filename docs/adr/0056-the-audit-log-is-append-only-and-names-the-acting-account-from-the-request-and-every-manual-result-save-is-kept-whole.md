# 0056: The audit log is append-only and names the acting account from the request, and every manual result save is kept whole

Status: accepted
Ticket: TB-072

## Context
`audit_log` (migration 1) holds time, action, target and a detail object; it does not say who acted
(docs/architecture.md section 12). About 70 calls to `audit()` in `packages/core` and `apps/server` write it; a few
pass a user name in the detail by hand (`auditGit`), and manual results keep their executor as a snapshot
(`cycle_items.executed_by`, ADR 0031). Nothing stops an UPDATE or DELETE on the log. `cycle_item_history` keeps only
status, executor and time per save, so an earlier note, defect key or step result is lost when a tester saves again.
Runs are audited (`run.start`) when the queue starts them, not in the request that queued them. Ingest acts by an
upload token, not an account. Regulated buyers ask for an append-only log with the actor and for executed results that
are never silently replaced.

## Decision
- `packages/core/src/audit.ts` keeps an actor in an `AsyncLocalStorage`: `withActor(actor, work)` and
  `currentActor()`. `audit()` writes `actor_kind`, `actor_id`, `actor_name` and `project_id` (from `detail.projectId`)
  on every row. Kinds: `account` (hosted request), `local` (local request; name = the tester name, may be empty),
  `anonymous` (hosted sign-in and sign-out, before a session exists; the account is the entry's target), `token`
  (ingest; id and name of the upload token), `cli` (CLI process), `system` (no context: start-up, sweeps).
- The server runs every API handler and the ingest handler inside `withActor`. Work that outlives the request and is
  queued (runs, repository jobs) captures `currentActor()` when queued and runs under that actor when started, so a
  queued item never inherits the context of whatever finished before it.
- Migration 23 adds the columns (older rows read "not recorded"; `project_id` backfilled from the detail), triggers
  that abort any UPDATE or DELETE on `audit_log` and any UPDATE on `cycle_item_history`, and the columns `note`,
  `defect_key`, `step_results`, `revision` on `cycle_item_history`, written by every save.
- `GET /api/v1/audit` (admins, as today) gains filters and a CSV or JSON Lines download.

## Consequences
- Every existing `audit()` call gets an actor without a signature change; new background work must capture the
  actor at its queue boundary (review point).
- Local mode: entries name the tester name or "local"; no account appears. Hosted: entries name the account.
- The log can no longer be pruned or corrected in place; a retention policy later needs its own migration that
  replaces the trigger, recorded in an ADR. Deleting a project or a cycle still removes their rows elsewhere; the
  audit entries stay.
- Manual result history grows by one full row per save (step results only when the save sent them).
- Rollback: a migration that drops the triggers; the added columns are harmless to older code paths.
- Not tamper-evident: a person with the database file can still change it. A hash chain and an external export
  stream are a later ticket.

## Alternatives
- An `actor` parameter on every core write function: explicit and easy to review, but about 70 call sites and most
  core signatures change, and a missed one silently writes no actor. The explicit pattern stays where it exists
  (`executed_by`).
- Actor columns without triggers: cheaper, but "append-only" would be a convention, not a property.
- A separate immutable event store for results: more than the gap needs; the history table already exists.
