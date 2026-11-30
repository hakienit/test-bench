# 0065: Scheduled runs are a timer in the local server, and a production schedule keeps a confirmation that database triggers void

Status: accepted
Ticket: TB-078

## Context
TB-078 starts a suite at a set local time each day, but only while Test Bench runs. It must show each night that did
not start, with its reason, and must not start the same night twice across a restart or a clock change. It may reach
a production environment only through ADR 0034's guard. Nobody is present at the start time, so the person's typed
confirmation is given when the schedule is saved. It must stop counting once the target changes.

Today runs are queued only by `RunManager.enqueue` (`apps/server/src/runs.ts`). The queue is in memory, and a restart
cancels queued runs. One local server holds a data directory at a time (ADR 0017). Local-only features answer 404 on a
hosted instance (`localOnly`, as for TB-046). Suites and environments are changed by `updateSuite` and
`updateEnvironment` in core. Neither runs in a transaction.

## Decision
- **Timer in the local server process.** A `Scheduler` (`apps/server/src/scheduler.ts`) checks every 30 seconds and
  once at start. It is created and stopped by `main.ts` only when the server is local (`publicOrigin` unset). A hosted
  instance has no timer, and every schedule route answers 404. The clock and the time zone are injected (default: the
  system clock and `Intl` time zone). Local wall time comes from `Intl.DateTimeFormat` with an explicit `timeZone`,
  never from the `TZ` variable.
- **One `schedules` row per suite**: `enabled`, `time` (`HH:MM`), `target`, `saved_at`, and
  `confirmed_environment_id` (the stored confirmation). Every save sets `saved_at`. Nothing due before it counts.
- **One `schedule_occurrences` row per suite and local date** (primary key). A queued start records its `run_id`. A
  night that did not start records its reason in `missed`. The row is what stops a second start on that date, so it
  holds across restarts, repeated checks, a clock set back and a repeated hour. The due instant of a date is the
  first instant whose local wall time on that date is at or after `HH:MM`. A start is on time when a check sees it
  within 2 minutes. Later ones are recorded missed `app-not-running`, never run late. Only the 7 latest occurrences
  after `saved_at` are considered. Rows older than 30 days are deleted when a row is written.
- **The scheduler is one more caller of `enqueue`**, with no options, no worktree and a label ending ` · scheduled`.
  It passes `confirmProduction` only when the stored confirmation is valid now, that is when it equals the suite's
  environment id and that environment is production. `enqueue` keeps every ADR 0034 check unchanged. The queue entry
  carries `scheduled` in memory. `run.start` then records `scheduled: true`, and the run's turn checks the stored
  confirmation again for a scheduled run on production. The actor is `system`.
- **Voiding is a write made by two triggers in the same migration step.** The stored confirmation is cleared when a
  suite's `environment_id` changes. It is also cleared when its environment's `production` goes from 1 to 0, or when
  that environment's `base_url` changes. The foreign key clears it when the environment is deleted. Setting the mark
  again does not revive it. Only a new save with the id stores it again.

## Consequences
- Easier: a scheduled start goes through the same guard, audit and queue as a person's run. Missed nights and
  duplicate protection need no runs-table query. Voiding holds for every writer of `suites` and `environments`, raw SQL
  and future code included, in the same statement as the change.
- Harder: a later migration that rebuilds `suites` or `environments` must recreate both triggers. The migration test
  checks that they exist. The schedule stops when the app closes or the computer sleeps. That is the intended trade:
  no background service.
- Migration: one new step with two tables, two triggers and their indexes. No existing row changes, so existing
  suites have no schedule. Rollback: the previous build refuses the newer database (`database-newer-than-app`), so
  restore the automatic backup, or a later step drops the tables and triggers. Schedules saved since then are lost,
  and nothing else is.
- Local mode: as described above. Closing the app means no runs. Hosted mode: the tables exist and stay empty, no
  timer runs, and the routes answer 404 for every account (access rule `user`, as for TB-046).
- Security: a stored confirmation is a standing consent to unattended production runs until it is voided. It is
  audited at save (`schedule.update` with `confirmed`) and at each start (`run.start` with `production`, `scheduled`,
  actor `system`). A schedule carries no command, argument or variable: the suite runs as configured, and the script
  pin still applies. AI runs are never scheduled (no worktree), so `production-blocked-for-ai` is untouched.
- Watch: a check delayed past 2 minutes by a blocked event loop records `app-not-running` for a night the app was
  open. Time zone changes while the app runs take effect at the next check.

## Alternatives
- OS task scheduler or a background service: it runs while the app is closed, but it needs install-time privileges
  and a second process that holds the data directory against ADR 0017. The ticket leaves it out.
- Derive missed nights from the runs table, with no occurrence rows: it records no reason, a cancelled queued run
  (restart) looks like a start, and it gives no durable key against a second start on one date.
- Validate the confirmation by comparing ids at each start, with nothing cleared: re-pointing a suite A to B to A, or
  toggling the production mark off and on, would revive the consent.
- Clear the confirmation in `updateSuite` and `updateEnvironment`: no schema logic, but it misses any other writer
  and adds a second write outside a transaction. The triggers are the same size, live in the migration, and can be
  removed by a later step.
- Refuse schedules on production outright: simpler, but the PM chose a stored confirmation.

## Amendment (2026-11-30)
As built, without changing the decisions above:
- The step is migration 34 (`packages/core/src/db.ts`), after TB-082's 33.
- The environment trigger also voids the confirmation when `allowed_origins` changes, besides `production` going from
  1 to 0 and `base_url`: the origins decide where the run may send secrets, so a change there is a change of target too.
- A save that switches a production schedule on with no `confirmProduction` keeps the stored confirmation, but only
  while it is still valid (same environment, still production). A void or missing one answers 409
  `production-confirmation-required`, and a wrong id answers 409 even when a valid one is stored. A save that switches
  the schedule off with no id stores none. So re-saving the time of a confirmed schedule needs no typing, and nothing
  revives a voided confirmation but a save with the id.
- The scheduler claims a date before it starts it: it inserts the occurrence row with no run and no reason, then calls
  `enqueue`, then writes the outcome onto that row. A crash or a failed write between the two leaves the claim, so the
  date never starts again, at the cost that it shows neither a run nor a missed reason. Writing the row only after the
  start would let a failed write start the same date twice.
- A night that could not be queued for an unexpected reason is missed `start-failed`, one of seven reasons, so no night
  is silent. Writing a row also deletes missed rows due more than a day ahead, left by a clock that jumped forward.
