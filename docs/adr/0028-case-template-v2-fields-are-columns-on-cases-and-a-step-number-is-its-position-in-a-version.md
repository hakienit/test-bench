# 0028: Case template v2 fields are columns on `cases`; a step number is its position in a version

Status: accepted
Ticket: TB-050

## Context
TB-050 adds objective, test data, per-step data, postconditions, risk keys, execution type and an estimate to a manual
case, and asks that steps be numbered so an automated test can name `test.step("N. ...")` and a tester can name a step
in a defect. TB-051 keeps step results by position (`cycle_items.step_results[N-1]`), TB-059 stores evidence per
`artifacts.step` (1-based), TB-061 checks cases by these fields and maps steps to flow transitions by number, TB-058
creates cases with them. Today a case is one row in `cases` (lists as JSON text columns: `preconditions`, `steps`,
`tags`), every content change writes a new `case_versions` row holding a JSON snapshot, and cycles pin `case_version`.
Existing data must read unchanged: same versions, same `updatedAt`, same cycle results per step.

## Decision
- **Seven columns on `cases`** in the next numbered migration of `packages/core/src/db.ts` (step 15): `objective TEXT NOT
  NULL DEFAULT ''`, `test_data`, `postconditions`, `risk_keys` (`TEXT NOT NULL DEFAULT '[]'`, JSON lists like
  `preconditions`), `execution_type TEXT NOT NULL DEFAULT 'manual'`, `estimate_minutes INTEGER` (null), `automation TEXT`
  (null; [ADR 0029](0029-the-automation-link-is-case-metadata-outside-versioned-content-pinned-to-the-version-it-was-written-for.md)).
  No CHECK (values checked in code, as elsewhere), no backfill, no row rewritten.
- **Risk keys are free text** next to `requirementKeys`; no risk table.
- **Step data lives inside the `steps` JSON**: a step is stored as `{action, expected}` plus `data` only when it is not
  empty. Old rows, old snapshots and default cases keep byte-identical JSON.
- **A step number is its position in a version**, starting at 1. It is never stored: readers add `number` when they
  return steps. A version never changes, so its numbers never change; a new version that inserts, moves or removes a
  step renumbers that version only. No stable step ID across versions (TB-050 Q11).
- **Versioned content** = today's fields plus objective, test data, step data, postconditions, risk keys, execution type,
  estimate. A change to any of them is a new version and snapshot. "Changed" is decided by comparing both sides after
  the same normalisation (the case rules applied to the stored and the merged input), so a form that resends defaults
  creates no version.
- **Old snapshots read with defaults**: one reader helper fills missing fields (`objective ""`, lists `[]`,
  `executionType "manual"`, `estimateMinutes null`, step `data ""`) for the case, its versions and cycle items.

## Consequences
- Easier: filters and checks are plain columns (`executionType=` filter, TB-061 checks); runner, evidence, defects and
  automated tests share one step number (N = index N-1 of the pinned version).
- Harder: a moved step has a different number in the next version; drift between a test and its case is shown through
  the automation link's `forVersion`, not prevented.
- Migration: additive columns with constant defaults; SQLite does not rewrite rows, `version` and `updated_at` stay.
  Rollback: the previous build refuses the newer database (`database-newer-than-app`); restore the automatic backup taken
  before the migration. Data typed into the new fields after the upgrade is lost by that restore.
- Local mode: same behaviour for existing cases; new fields optional. Hosted mode: same permissions (`cases.write` to
  write, `view` to read); no new route, no new rule in `apps/server/src/access.ts`.
- Security: test data is free text and must never hold secrets; the form says so and TB-061 flags secret-like values.
  Nothing new is executed or fetched.
- Watch: the shared folder (ADR 0018) carries only the v1 fields until the file format changes
  ([ADR 0030](0030-case-files-carry-template-v2-import-export-schema-2-and-shared-case-v2-only-when-a-new-field-is-set.md));
  the data model and the format must ship in the same release.

## Alternatives
- One JSON column `template` for all new fields: one migration line, but no column to filter on and two ways to store a
  case's content.
- A `case_steps` table with stable step IDs: survives reordering, but every reader of `steps`, snapshots, cycles and the
  shared folder changes, and TB-050 puts stable IDs out of scope.
- A `risks` table like `requirements`: real traceability, but a risk register is out of scope (Q3); free-text keys can be
  turned into links later by a migration that reads them.
