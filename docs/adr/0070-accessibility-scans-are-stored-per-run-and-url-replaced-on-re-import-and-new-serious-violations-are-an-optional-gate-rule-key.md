# 0070: Accessibility scans are stored per run and URL, replaced on re-import, and new serious violations are an optional gate rule key

Status: accepted
Ticket: TB-080

## Context
TB-080a attaches accessibility scanner results to a finished run, shows a trend per URL and adds the gate rule "no new
serious violation" (ADR 0057). Test Bench never scans. The file comes from a person on the run page or from CI with the
project's ingest token, so it is untrusted. The accepted shape is the result object that common accessibility scanning
libraries return, or an array of them: a page `url` and `violations[]`, each with a rule `id`, an `impact` (minor,
moderate, serious, critical, or null) and `nodes[]`.

Earlier imports set the pattern. ADR 0061 keeps numbers per run and URL and stores a URL by the run-output rule.
ADR 0066 parses a bounded body in core, redacts in the server and stores in one transaction. ADR 0069 reads a gate input
that can change after the run finished, and an override covers it only up to the count it froze. This ticket differs in
three ways:
- A second import of a URL replaces the first, where a load summary is write-once.
- A deleted suite keeps its runs' scans, where load summaries go with the suite.
- "New" compares each scan with the previous scan of the same URL in the run's group: same project, suite and
  environment key (ADR 0055).

ADR 0068 called `/api/v1/ingest/findings` the third and last token path. CI needs one more.

## Decision
- Migration 38 adds `accessibility_scans`, with one row per run and stored URL (primary key `(run_id, url)`). Each row
  holds:
  - the five counts (critical, serious, moderate, minor, not rated), counted as violated rules;
  - the element count, the sum of `nodes` lengths;
  - the violations as a JSON list of `{id, impact, nodes}`;
  - the import time.

  The only foreign key is the run, `ON DELETE CASCADE`. Deleting a run or a project removes the scans. Deleting a suite
  keeps them, because `runs.suite_id` becomes null and the run joins the no-suite group. Nothing else of the file is
  kept.
- Core parses the file: at most 10 MiB, nesting at most 64 levels (checked on the bytes before `JSON.parse`), own
  properties only, at most 50 results and 500 violations per result. A rule id has 1 to 100 characters of
  `a-z 0-9 . _ : -`. Core reads only `url`, `violations[].id`, `.impact` and the length of `.nodes`. The server stores
  the URL by the ADR 0061 rule:
  - http(s) only, at most 2,000 characters;
  - no userinfo or fragment;
  - sensitive query values and secret values `[redacted]`, using the project-scope secrets and those of the run's
    environment.

  Rule ids are redacted with the same values, so no stored text can hold a secret.
- Import works on a `passed` or `failed` run of any source, through the run page (`runs.start`) or CI. A URL already
  stored for the run is replaced; the run's other URLs stay. A run holds at most 50 URLs. One `BEGIN IMMEDIATE`
  transaction, with no `await` inside, checks the run, replaces the rows and writes one `a11y.import` audit row. That row
  holds the project, the run and the URL count, never a URL. Two concurrent imports of one URL leave the one written
  last.
- CI posts to `POST /api/v1/ingest/accessibility?runId=...` with the `tbi_` token. This is a fourth exact token path in
  `server.ts`, with the same handler shape as `/api/v1/ingest/load`. It never reaches `handleApi` or the access policy.
  A malformed, unknown or other project's run id answers `404 not-found`, so no other project's run is confirmed. The
  sentence of ADR 0068 that calls the findings path the last one no longer holds.
- The panel and the gate are computed on read and nothing is derived at import. Two reads share one window: the
  project's newest 5,000 runs up to this run, then the newest 500 of those in the run's group.
  - The previous scan of a URL is the newest earlier scan of that URL in the window.
  - New serious is the number of rule ids of impact serious or critical in the scan whose id is absent, at any impact,
    from the previous scan.
  - A URL with no previous scan is the baseline: new serious is null on the panel and counts 0 in the gate.
  - The panel shows the newest 20 scans per URL of the run.
- The gate rules gain `maxNewSerious`, an integer from 0 to 100,000. It is stored last when given, and null or absent
  stores nothing, so 0 means on. With the key present, a finished run that has at least one scan gets one check after
  the findings check: `{ rule: "maxNewSerious", limit, actual: the sum over the run's URLs, met: actual <= limit }`.
  A run without a scan gets no check. With the key absent, no query runs, and nothing else joins the evaluation or its
  fingerprint.
- An override covers this check as ADR 0069 covers findings, by count. The live gate reads `failed` when its failing
  `maxNewSerious` check has an actual above the one the override froze failing, which counts 0 when none was frozen
  failing.

## Consequences
- Easier:
  - One table serves the panel and the gate, and the trend needs no stored derived value.
  - A wrong upload is fixed by importing again.
  - CI needs no new credential.
- Harder:
  - A finished run's live gate can change after the run. An import into the run or into an earlier run of the group
    changes the count and the fingerprint, so an override sent with an older fingerprint answers `409 gate-changed`.
  - When the window's 5,000 project runs hold fewer than 20 or 500 group runs, the panel shows fewer rows, and an older
    scan reads as none (a baseline).
  - A CI job that forgets the scan passes the rule.
- Old gates: a rule version without the key has the same checks, `passed` and fingerprint, with or without scans.
  Overrides and release decisions keep the evaluations they froze.
- Local mode: no accounts and no checks. Import, panel and rule work as on hosted, and the token path takes the token
  as actor. Hosted mode:
  - `view` reads the panel and gate, and external accounts read the values, which hold no person name;
  - `runs.start` imports;
  - `settings.manage` saves the rule.

  No new permission.
- Security:
  - A third untrusted JSON parser runs in the server process.
  - A fourth path skips the Origin check.
  - Each import that has rows resolves up to two secret scopes.
  - Accepted residuals: any ingest token or `runs.start` member can replace the scans of any finished run of the
    project, a judged run included, and so lower its live count or a later run's count. The audit row names who did
    it. The same token can already upload all-passing results.
  - The comparison keys depend on the secrets. "Previous scan" and "new serious" compare the stored, redacted URL and
    rule ids, so a secret added or rotated later changes them:
    - a value inside a page URL makes that page a first scan, which counts 0, so the gate passes;
    - a value inside a rule id makes that rule read as new, a false fail at limit 0.

    ADR 0068 hashes before redaction instead. Here the redaction is kept, because no stored text may hold a secret.
    Accepted residual: after a secret that appears in page URLs is added, the next scan of each such page reads as a
    first scan and counts 0 in the gate. The later fix is a comparison key taken before redaction as an HMAC under a
    server-held key, so no stored text holds the value.
  - Stored URLs show masked secrets back to readers, and imports are not limited in number. Someone who can import and
    read can therefore test guesses of a weak secret value, as in ADR 0068. Values under 4 characters are never masked
    (ADR 0044).
  - A holder of only an upload token and one finished run id, with no read access, learns from the answer whether a
    guessed value of 4 or more characters is a project or environment secret. A file with one result whose URL holds
    the guess and one whose URL holds `[redacted]` at the same place answers `400 duplicate-url` exactly when the guess
    is masked. The 50-URL cap leaks the same way, since it counts stored, redacted URLs, and a URL equal to a stored one
    replaces it instead of adding one. The duplicate check must run after redaction and the cap counts stored keys, so
    the code cannot close this. Accepted residual: each attempt writes `secret.resolve` audit rows, so a run of guesses
    shows. The later fix is a per-token import rate limit.
- Migration and rollback: the step adds one table and changes no existing row. Older code refuses a newer database,
  so a rollback restores the backup taken before the step (`docs/architecture.md`, section 9.7). Dropping the table
  loses imported scans, which are primary data.

## Alternatives
- Write-once per run, as load summaries (ADR 0066): a recorded release could not move through a re-import, but a
  wrong upload would need a new run, and the spec chose replace. Frozen evaluations already protect recorded decisions.
- One row per violation in a child table: the new-serious comparison could be a SQL join. But a run could hold 25,000
  rows, and every panel read would group them. The JSON list is read whole per scan anyway.
- Store new serious at import: reads get cheaper. But a later re-import into an earlier run would leave every newer
  run's value stale, and the live gate would read stale numbers.
- Reuse `/api/v1/ingest/load` with a kind parameter, or match `/api/v1/ingest/*` as a prefix: no new entry in the
  table. But one path would carry two parsers, and a prefix match would weaken the exact-path guarantee that keeps every
  other path behind the Origin check.
- Copy the suite and environment key onto each scan and index them: the window would be exact with no walk cap. But
  the copied suite would need its own null-on-delete key, and the index would duplicate run data. The 5,000-run cap
  can be lifted later by adding that index.
