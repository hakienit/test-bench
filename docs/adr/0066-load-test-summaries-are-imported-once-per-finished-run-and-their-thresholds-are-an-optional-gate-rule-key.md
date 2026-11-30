# 0066: Load-test summaries are imported once per finished run, and their thresholds are an optional gate rule key

Status: accepted
Ticket: TB-082

## Context
Teams run load tests with their own tools and keep the result in a JSON file. TB-082 attaches that result to a Test
Bench run, counts its thresholds in the release gate (ADR 0057), and shows a trend per scenario. Test Bench never
starts a load run. Each tool writes its own export, so a native reader would tie Test Bench to one vendor. The file comes
from a person or from CI, so it is untrusted. Ingested runs often have no suite. TB-077 (ADR 0061) set the pattern:
numbers in their own table, the trend computed on read, and a gate key that is present only when it is on, so a rule
version saved before the change still reads, evaluates and fingerprints exactly as before.

## Decision
- Test Bench documents one small JSON shape: a format marker and version, then 1 to 20 scenarios. Each scenario has a
  name, optional numbers (requests, error rate, avg, p95, p99, requests per second) and 0 to 20 thresholds
  `{name, ok}`. The `ok` flag is stored as the file gives it; Test Bench holds no threshold logic. A converter from a tool's
  own export is the team's job; the docs show the shape. The marker names Test Bench, not a tool.
- A new numbered migration in `packages/core/src/db.ts` adds `load_scenarios`. It holds one row per run and scenario
  (keyed by the scenario's place in the file) with the bounded numbers, the threshold names and results as JSON, and
  two counts (thresholds, breached). Foreign keys cascade from the run, the project and the suite (the suite key is
  nullable; ingested runs have none). Nothing else prunes the rows. No other text of the file is kept.
- Import is write-once per run and only for a run that is `passed` or `failed`. A second import answers 409. Two
  paths write it: the run page (`runs.start`) and CI with the project's upload token. Both read at most 1 MiB, parse
  in core with only the listed own fields, then redact scenario and threshold names with every project and
  environment secret (`[redacted]`, ADR 0044) before one transaction stores them. That transaction writes one audit
  row: actor, run, scenario count.
- The gate gains `loadThresholds`: a boolean key, stored only when true. For a finished run of any source that has a
  summary, and only with the key on, one check follows the other checks. Its limit is 0, and its actual is the number
  of breached thresholds across all scenarios. A summary without thresholds is not met, with a null actual. A run
  without a summary gets no load check.
- The panel is computed on read. It shows the newest 20 rows per scenario name in the project, up to the run. The
  previous row comes from the same environment key (ADR 0055) within a bounded window. The drop thresholds are fixed
  constants in code.

## Consequences
- Easier: CI can post a summary with the token it already has. The gate, trend and drop rule all read one indexed
  table. A tool-specific adapter can later convert into this shape without a schema change.
- Harder: the first summary wins. Replacing a wrong upload means a new run. The rule on and no summary means no check,
  so a gate passes when nobody uploads. Deleting a suite deletes its runs' summaries and their load checks.
- Old gates are unchanged. A version without the key has the same checks, `passed` and `fingerprint` as before, with or
  without a summary. Overrides and release decisions already freeze `checks`.
- Local mode: one user, no checks; import, panel and rule work the same. Hosted mode: `view` reads, `runs.start`
  imports, `settings.manage` saves the rule, the token imports for its project only. External accounts read the
  values, which hold no person name. No new permission.
- Security: a new untrusted-input parser in the server process, bounded at 1 MiB and fixed fields. An import resolves
  the project's and environment's secrets, so it adds up to two `secret.resolve` audit rows. The token path accepts a
  run id, which is checked against the token's project.
- Rollback: older code ignores `load_scenarios`. It reads a rule version holding `loadThresholds` with the key ignored,
  so its gate has no load check, and its save refuses the key. Dropping the table loses the imported summaries, which
  are primary data, not derived. Recorded overrides and decisions keep their frozen checks.

## Alternatives
- Thresholds as cases in `results`: no migration, but it changes pass rate, totals and every existing gate count for
  the run, and the trend would parse titles.
- Store the uploaded file as an artifact and parse it on read: it keeps untrusted text the spec rules out, and every
  panel read parses it again.
- Read one tool's native export: no converter for that tool's users, but it couples Test Bench to a vendor's format.
  It can come later as an adapter onto this shape.
- Replace on a second import, with an audit row: fixes wrong uploads, but the gate behind a recorded release could
  change silently. A new run is the reversible way.

## Amendment (2026-11-30)
As built, without changing the decisions above:
- The step is migration 33 (`packages/core/src/db.ts`). Besides `load_scenarios` it creates the partial index
  `audit_log_load_import` on `audit_log (target)` for rows with action `load.import`. Older code does not ignore the
  table, as said above: it refuses a database newer than itself, so rolling the code back means restoring the backup
  taken before the step (`docs/architecture.md`, section 9.7).
- Write-once rests on two facts, both checked before the body is read and again in the write transaction: the run has
  no `load_scenarios` row, and the append-only audit log has no `load.import` row for it. The primary key turns a
  concurrent second import into 409. The audit row closes the gap the suite cascade opens: a suite's deletion removes
  its runs' summaries but keeps the runs, and without the audit check such a run could take a new, different summary.
  Such a run now shows an empty panel, gets no load check and answers 409 `already-imported`.
- An override that froze no failing load check does not cover one: when the live gate has a failing `loadThresholds`
  check and the override's frozen evaluation has none failing (a summary imported after the override, or the key
  switched on after it), the decision
  reads `failed`, not `overridden`. Every other check keeps ADR 0057's reading. The override stays one per run, so
  such a run cannot be overridden again; a new run is the way. The release readiness verdict then counts the suite as
  blocking.
- Residual risks, accepted:
  - The first uploader decides. A `runs.start` member or the token holder who imports first fixes the run's load
    result, a fake all-ok summary included, and nobody can replace it. The audit row names who did it.
  - Names as a guessing oracle. The uploader chooses scenario and threshold names, and the panel shows them back with
    any secret value masked. Someone who can import and read can therefore test guesses of a weak secret value. It is
    bounded by 20 scenario and 400 threshold names per import and one import per finished run; the token answer holds
    counts only. Secret values under 4 characters are never masked, as everywhere (ADR 0044).
  - No replace: a wrong upload is fixed only by a new run.
