# 0031: A cycle item keeps its executor, a revision and an append-only history of saves

Status: accepted
Ticket: TB-051

## Context
TB-051 asks for a name and a time on every manual result, the earlier results of a re-tested item, a refusal when two
testers save the same item from different states, and reports that list the real executors instead of the cycle's
free-text `tester`. Today `cycle_items` holds one status, note, defect key, `executed_at` and `step_results`; every save
overwrites them, nothing says who saved, and two saves of one item silently replace each other. `POST cycles/:id/results`
answers the cycle header, and the web reloads the whole cycle (up to 2,000 items) after each save.

Hosted instances have accounts ([architecture, section 6](../architecture.md#6-accounts-roles-and-permissions-hosted-mode));
local mode has only the per-install tester name of TB-032 (`getTesterName`). External accounts must not see who works on
a project (section 6, "Hidden even when a member").

## Decision
- **Two columns name the executor** on `cycle_items`, set by the server on every save, never from the request:
  `executed_by` (hosted: the account's username; local: the tester name; null when unknown) and `executed_by_name` (the
  label shown: hosted the account's name, else its username; local the tester name). Both are a snapshot at save time;
  no foreign key, so a renamed or disabled account keeps its old results readable.
- **`revision INTEGER NOT NULL DEFAULT 0`** on `cycle_items`, plus one on every save. A result that carries `revision`
  is stored only when it equals the stored one (`UPDATE ... WHERE revision = ?`); otherwise the whole request answers
  409 `conflict` and stores nothing. A result without `revision` is not checked (older clients, bulk calls that choose so).
- **`cycle_item_history`**: one row per saved item (id, cycle id, case id, status, executed by, executed by name, at),
  appended in the same transaction, cascading with its item. A reset to untested clears the item's executor and time
  and still appends a row. Items saved before this change have no rows; nothing is backfilled.
- **The save answers what it saved**: the cycle header with counts plus `saved` (each saved item's state and its newest
  50 history rows), never the item list. `GET cycles/:id/items/:caseId` returns one item with its history.
- **External accounts get no identity**: every response and report built for an external account carries null (shown
  "—") for executor and history names, the same way ADR 0029 removes the automation link.
- Next numbered migration in `packages/core/src/db.ts` (step 16, after TB-050's 15).

## Consequences
- `revision` stays optional for API callers (scripts, older clients); the web runner always sends it, and a request naming the same case twice is refused.
- Easier: reports count executors from data; a conflict is detected without locks; the runner patches one item instead of
  reloading 2,000.
- Harder: every save writes one more row (bounded: at most 2,000 per request); a history table to keep in mind when items
  are removed (TB-051d refuses removal of an item with history).
- Migration: three additive columns with constant defaults and one new table; no existing row is rewritten. Rollback:
  the previous build refuses the newer database (`database-newer-than-app`); restore the automatic backup taken before the
  migration; results saved after the upgrade are lost by that restore.
- Local mode: the tester name is self-declared (single user, no accounts), stored as typed; with no name the executor is
  empty and shown "—". Hosted mode: the signed-in account, whatever the request says.
- Security: identity comes from the session only; external accounts see no names; the 409 body is the error code only.
- Watch: the snapshot name does not follow a later rename of the account (by design: who it was at that time).

## Alternatives
- History as a JSON array on `cycle_items`: no new table, but a read-modify-write on every save, unbounded growth inside
  one row, and no cascade per entry.
- `executed_at` as the version token: no new column, but a reset clears it and two saves in one millisecond look equal.
- A foreign key to `users(id)` for the executor: follows renames, but local mode has no users and a deleted account would
  null the record.
- Last write wins (today): no conflict check; the second tester silently overwrites the first.
