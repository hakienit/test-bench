# 0055: A run's environment key is its project environment, ingested results name it, and runs compare only within one environment

Status: accepted
Ticket: TB-071

## Context
Every later quality feature (gate rules, performance and accessibility trends, flaky rates, release baselines) must
compare like with like: results from staging are not evidence about production. A native run already stores its
environment twice: `runs.environment_id` and the snapshot in `runs.record.environment` (ADR 0036), kept when the
environment is renamed or deleted. A run start may choose another environment than the suite's. Results uploaded by CI
(`POST /api/v1/ingest`, `test-bench ingest`) and legacy imports carry neither. `previousRun` in
`packages/core/src/quality.ts` matches suite and target only, so a staging run can be compared with a production run
of the same suite, and "new failures" and "fixed" mix environments.

## Decision
- The environment key of a run is the id of the project environment it ran against:
  `COALESCE(runs.environment_id, record.environment.id)`, because `environment_id` is cleared when the environment is
  deleted and the snapshot keeps it. `record.environment` is also what is displayed. No new column.
- Ingest accepts `environment=<name>` (exact name of an environment of the token's project), `appVersion=<text>` and
  `commit=<full sha>`; the CLI accepts the same as `--environment`, `--app-version`, `--commit`. A name that matches no
  environment of that project is refused before anything is stored. When one of them is given, the run gets a record
  as native runs do; without them the run is stored exactly as before.
- `previousRun` also matches the key (`IS`, so runs without one compare among themselves). Comparison,
  "new failures", "fixed" and the reports that use it follow.
- Run lists filter by the key (`environmentId=<id>`, a deleted environment's id included, or `none`).

## Consequences
- Later tickets key trends, gates and baselines on the same expression without a migration; if it becomes a hot
  filter, a generated column with an index is a later, additive migration.
- Local mode: CI uploads without the new parameters behave as before; a project that starts runs on several
  environments sees comparisons within one environment only, which is the intended fix.
- Hosted mode: the name resolves only inside the token's project, so a token cannot reach another project's
  environment; the snapshot stays visible under the existing external-account rules (name only).
- Ingested runs without an environment stay unkeyed; a gate rule may later require a key (TB-073).
- Rollback: revert the code; stored records are valid under the old code, which ignores nothing it cannot read.

## Alternatives
- A free-text environment label on ingest: no setup in Test Bench needed, but every typo becomes a new environment
  and nothing joins to environment settings; refused.
- A new `runs.environment_key` column backfilled from records: duplicates what `environment_id` and the snapshot hold.
- Leave comparison keyed on suite and target: keeps mixed comparisons that every later trend would inherit.
