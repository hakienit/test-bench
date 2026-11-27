# 0061: Lighthouse metrics are stored per run and URL, and performance budgets are optional gate rule keys

Status: accepted
Ticket: TB-077

## Context
A Lighthouse suite run keeps four category cases, made by `parseLighthouseManifest` (`packages/runners/src/results.ts`)
from the `.lighthouseci/manifest.json` that the run wrote. That function averages the scores across URLs. The lead
needs more: LCP, CLS, TBT, FCP, speed index and the four scores per URL, a trend with a drop marked, and limits that
fail the release gate (ADR 0057). Each manifest entry names a full report JSON in the same folder (`jsonPath`). Its
form, absolute or relative, is not pinned by a fixture in this repository. The report is written by project code, so
it is untrusted. A hosted run writes it inside a container that sees the same paths as the server (ADR 0005). Suite runs have no delete route. Deleting a suite keeps its runs, because
`runs.suite_id` is `ON DELETE SET NULL`. A gate answer and its fingerprint must not change for rule versions saved
before this change, and ADR 0057 says a new rule kind comes with code and a default, not with a migration.

## Decision
- Migration 28 adds `run_metrics`: one row per run and URL (keyed by its place in the manifest), holding the median
  of that URL's reports in the run and the number of reports that counted. It has foreign keys to the run and to the suite, both `ON DELETE CASCADE`, so a
  suite's or project's deletion removes the rows (a suite's runs stay). Nothing else prunes them. The rows carry no
  report text: only numbers and the URL.
- The runner reads the reports after the manifest, only when the manifest is fresh (as today). It reads only entries
  whose `jsonPath` (absolute, or relative to the working directory or to the folder) resolves inside the run's
  `.lighthouseci` folder and ends in `.json`. In both modes it reads them
  with the contained reader (a regular file, no link, real path inside the repository root, at most 20 MB). It reads at
  most 200 reports and 100 MB per run, and keeps the first 50 URLs in manifest order. It parses only the five audit
  `numericValue`s and the four category `score`s that it names, as own properties. A value out of range becomes null. A
  file that does not parse is skipped. The four category cases and the run's status do not change. Reports are grouped
  by the URL before redaction, so two pages never share a median.
- A stored URL is http(s), at most 2,000 characters on input, with no userinfo and no fragment. Its sensitive query
  values are replaced by `[redacted]`, as is any value equal to a secret of the project or of the run's environment
  (the manual browser's rule, ADR 0044). After the run, and only when there are rows to store, the server decrypts the
  project-wide secrets and the environment's secrets, one scope at a time, so a project value that the environment
  overrides is found too. Two pages whose URLs are equal after redaction keep a row each, so each page still meets the
  budgets.
- Rows are saved in the transaction that saves the results, inside a savepoint. A failure rolls back only the metrics
  and is logged by run id. Reading the reports and preparing the rows each fail to "no metrics", never to a failed
  run. Rows are stored only for a passed or failed run.
- The Performance panel is computed on read. It covers the URLs of the run and the newest 20 runs of the same suite
  up to that run. A URL that appears twice in a run after redaction is told apart by its order among those rows. The previous value comes from the same suite and environment key (ADR 0055) over all stored rows. The
  drop thresholds are fixed constants in code.
- Budgets are four optional gate rule keys: `maxLcpMs`, `maxTbtMs`, `maxCls` and `minPerformanceScore`. A saved
  version stores only the keys that are on, so a save with only the four original keys writes the same JSON as before.
  For a finished native run of a Lighthouse suite, each key that is on adds one check after the existing four. The
  worst URL decides. A missing row or a null value fails the check, and a breaching value is shown instead of null.
  Other runs get no budget check. Overrides and release decisions already freeze `checks`, so they keep budget checks
  as evaluated. TB-077b needs no migration.

## Consequences
- Easier: the trend, the drop rule and the budgets all read one indexed table; later tools (accessibility scanners,
  load tests) can follow the same shape in their own tables.
- Harder: a run of a suite that has been deleted loses its metrics, its panel and its budget checks, because "is a
  Lighthouse run" is read from the suite. A Lighthouse run made before this change has no rows and, with a budget set,
  fails that budget. The panel says so.
- Old gates are unchanged: with no budget set the checks, `passed` and `fingerprint` are byte-identical. A rule
  version without budgets reads with the same JSON as before.
- Local and hosted mode behave the same. Reading needs `view`, and saving budgets needs `settings.manage` (existing
  rules). External accounts read the values, which hold no person name.
- Security: the report parser is the new untrusted-input surface. Up to 100 MB of project-written JSON is parsed in
  the server process, bounded by count, bytes and the fields read. Each Lighthouse run with rows adds up to two
  `secret.resolve` audit entries (project scope, environment scope).
- Rollback: older code ignores `run_metrics`. It reads a rule version that has budgets with the budgets ignored (its
  gate has no budget checks), and its save refuses budget keys. Dropping the table loses only derived numbers. No
  recorded decision depends on them, because decisions freeze their checks.

## Alternatives
- Metrics as more cases in `results` (one per URL and metric): no migration, but values would be text in titles. The
  pass rate and the gate counts would change for every Lighthouse run, and the medians and trend would need parsing.
- Keep the whole report as an artifact and parse it on read: the full report becomes stored untrusted text, which
  the spec rules out, and every panel read would parse megabytes.
- Budgets in a new table or a new rule-set kind: per-URL budgets would come cheaper later. But it is a second
  versioning scheme beside `gate_rules`, and overrides and plan pins name one rule version.
- Store budget keys as null when off: a uniform shape, but every new save would differ from today's JSON, and older
  readers that compare rules would change.
