# 0032: Defect keys saved on cycle items are project defect rows, once per key and case

Status: accepted
Ticket: TB-051

## Context
A tester types a defect key in the runner's Defect box; it is stored only as `cycle_items.defect_key`. The traceability
matrix, the defects list and the reports read the `defects` table (`linkDefect`, `listDefects`), so typed keys never
reach them (TB-048 F12). TB-051 asks that a saved key becomes a defect linked to the case (once per key and case), that
clearing the box keeps the defect, that linking needs `defects.write` as well as `manual.execute` (Q5), and that keys
typed before this change are backfilled (Q6). `defects` has no unique key: `linkDefect` already allows duplicates, so
existing databases may hold them.

## Decision
- **Insert if absent, in the save's transaction**: for each saved result with a non-empty defect key, insert a `defects`
  row (key as title, no URL, no run) unless one exists with the same project, key and case key. The case key is the key of
  the item's pinned case version, as `artifacts.case_key` and the runner's defect dialog use. A new row is audited
  `defect.link` like `linkDefect`.
- **Clearing or changing the box never deletes** a defect row; the item just stops naming it.
- **Permission**: on a hosted instance, a result whose key differs from the item's stored key needs `defects.write`;
  without it the request answers 403 `forbidden` and stores nothing. Re-saving an item with its unchanged key, or
  clearing it, needs only `manual.execute`. Local mode has no checks.
- **Backfill** in the same migration as ADR 0031 (step 16): one `INSERT ... SELECT` over `cycle_items` grouped by
  project, trimmed key and pinned case key, skipping groups that already have a row. Ids are UUID-shaped
  (`randomblob`), so `DELETE defects/:id` and the access rule's id pattern accept them; `created_at` is the earliest
  `executed_at` of the group, else the migration time.
- No unique index: existing duplicates would make the migration fail.

## Consequences
- Easier: traceability, defects list and reports show runner defects without a second source.
- Harder: duplicates from `linkDefect` stay possible; only the runner path is idempotent.
- Migration and rollback: rows are added, none changed. Rollback restores the pre-migration backup (ADR 0031); the
  added rows can also be removed by hand, since the cycle items keep their keys.
- Local mode: typed keys now appear as defects of the project (spec'd by TB-051 36-42). Hosted mode: the extra
  `defects.write` check above.
- Security: keys are already validated (60 characters, no control characters); no tracker call is made by this path.
- Watch: a case whose key changed after the cycle started is linked under its old key (same as its evidence).

## Alternatives
- Traceability reads `cycle_items.defect_key` directly, no rows: nothing written, fully reversible, but the defects list,
  reports and `defects/:id` delete would need a second source, and TB-051 asks for defect rows (36, 42).
- A unique index on (project, key, case key) with `INSERT OR IGNORE`: simpler insert, but the migration must first merge
  existing duplicates, which deletes user data.
- `manual.execute` alone links defects (Q5 alternative): fewer refusals, but lets a tester role change traceability the
  role was not given.
