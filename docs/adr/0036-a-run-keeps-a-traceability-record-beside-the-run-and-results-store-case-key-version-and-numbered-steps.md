# 0036: A run keeps a traceability record beside the run; results store case key, version and numbered steps

Status: accepted
Ticket: TB-052

## Context
TB-052 section C asks each run to keep, unchanged by later edits, the environment it ran on (name, base URL, production
flag), the app version, the test code commit (full SHA, uncommitted changes), the keys that matched no test, and per
result the case key, the case version current at run start and the `N.` steps with status, duration and a redacted
error. Old runs must read "not recorded". Today `runs` holds `environment_id` (`ON DELETE SET NULL`, so a deleted
environment loses its name) and `code` (ADR 0008; commit cut to 12 characters for display); TB-059's `artifacts` rows
already carry `environment`, `app_version`, `test_commit`, `case_key`, `case_version` and `caseAtRunStart`
(`packages/core/src/artifacts.ts`) computes key and version. A step number is its position in a case version (ADR 0028).

## Decision
- **One JSON column `runs.record`** (null for runs before the migration):
  `{ environment: {id, name, baseUrl, production} | null, appVersion: {version, commit} | "unknown" | "not-exposed" | null,
  testCommit: {sha, dirty} | "unknown" | null, notFound: string[] }`. Written at enqueue (environment, for the guard of
  ADR 0034), rewritten at the run's turn with the values actually used, completed during and after the run. The API
  returns it as `Run.record`. `runs.code` stays as it is.
- **Test code commit**: local mode runs the user's git in the run's folder with the `HARDENING` flags of
  `apps/server/src/local-git.ts` (`rev-parse HEAD`, `status --porcelain=v1 --untracked-files=no`, 10 s each); no git or
  no checkout gives `"unknown"`. Hosted mode never runs git on a checkout a run can write (ADR 0007): a GitLab-connected
  repository gives the full commit of `repository_git` after the run's own update, `dirty` false when that update
  succeeded in this turn (the tree was reset to the commit, ADR 0008), else null; other folders give `"unknown"`.
- **Three result columns** `case_key`, `case_version`, `steps` (JSON list, null when not recorded, `[]` for a Playwright
  test without `N.` steps) and an index on `case_key`. Key and version come from `caseAtRunStart` when results are
  saved. Steps come from the reporter: the outermost `test.step` whose title starts with `N.` (N 1-500), last attempt,
  at most 100, title 240 and error 2,000 characters after redaction.
- Reports, the run page and the case page read these; artifact rows registered by the run take environment name, app
  version and full commit from the record.

## Consequences
- Easier: a failure maps to a case step and a build from stored facts; renaming or deleting an environment changes
  nothing already run; later fields of the same record need no migration.
- Harder: the record is JSON, so filtering runs by app version or commit needs a column later (add one by migration,
  filled from the JSON). Results grow by the steps text (bounded per result).
- Migration: additive columns with no default rewrite, one new index, in the same step as ADR 0034; no backfill (old
  runs read "not recorded"). Rollback: the previous build refuses the newer database; restore the automatic backup;
  records of runs made after the upgrade are lost by that restore.
- Local mode: git runs once more per run in the user's own checkout, same trust as ADR 0022. Hosted mode: no new git
  call in the server container; the record is read with the run (`view`), so external accounts see environment name,
  base URL, version and commit as they see the run today.
- Security: step errors and titles pass the run's redaction before they are cut; the base URL and the version are not
  secrets. The local git call must use `HARDENING` and the safe environment, never a shell.

## Alternatives
- Columns per field on `runs` (`environment_name`, `app_version`, `test_commit`, ...): filterable at once, but six
  columns for values nobody filters on yet and a migration per later field.
- Read everything at display time (environment by id, version from the artifact rows): no migration, but a deleted
  environment loses its name (criterion 20) and runs without artifacts have no version.
- A `result_steps` table: queryable per step, but nothing queries steps across results and every result read would join.
