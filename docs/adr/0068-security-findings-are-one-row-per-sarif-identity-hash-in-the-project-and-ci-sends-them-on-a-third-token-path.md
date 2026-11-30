# 0068: Security findings are one row per SARIF identity hash in the project, and CI sends them on a third token path

Status: accepted
Ticket: TB-081

## Context
TB-081 asks for a security findings register for each project. Findings come from SARIF 2.1.0 files that scanners
write in CI. Test Bench never scans. The same finding shows up in every scan, so the register must keep one row per
finding and record its own triage state: status, accepted-risk end, owner and due date. That state must survive later
scans. The file comes from a browser upload or from CI with the project's ingest token. It is untrusted: up to 20 MiB,
from tools nobody here controls. It can carry code snippets, links and secret values.

ADR 0066 (load summaries) set the pattern for untrusted imports. The server reads a bounded body, core parses only
the fields it lists, the server redacts with the project's secrets (ADR 0044), and one transaction stores the rows and
writes the audit row. Each load summary belongs to a run. A finding has no run, so it belongs to the project.
`server.ts` let exactly two token paths skip the Origin check (`/api/v1/ingest` and `/api/v1/ingest/load`, ADR 0067).

## Decision
- Migration 36 adds `findings` and `finding_history` (`docs/architecture.md`, section 4). `findings` holds one row per
  project and identity, with `UNIQUE (project_id, identity)`: cleaned, redacted and cut display fields (tool, rule id,
  title, message, path, line), severity, the stored status, the accepted-risk end, owner, due date, first and last seen,
  and a `version` for optimistic writes. `finding_history` gets one row per status change. No other part of the file is
  kept.
- Identity is the lower-case hex SHA-256 of one JSON array of cleaned values, taken before redaction and cutting:
  `["fp", tool, ruleId, key, value]` for the first `partialFingerprints` entry (keys sorted by code point) whose value
  is 1 to 256 characters, then the same over `fingerprints`, else `["loc", tool, ruleId, path, message]`. The fallback
  has no line number, which reverses the spec's default for open question 6: an edit above a finding keeps it. The raw
  fingerprint is never stored. The identity does not depend on the project's secrets, so a new secret does not split a
  finding. Results of one file with the same identity collapse; the last one wins.
- SARIF mapping, in one function of `packages/core/src/findings.ts`:
  - Severity: a `security-severity` property (a code-scanning convention, not SARIF text) on the result, then on the
    rule. It is a number or a numeric string of at most 32 characters, above 0 and at most 10. 9.0 and up is critical
    (the CVSS convention), 7.0 high, 4.0 medium, else low. Zero, out of range or unreadable is no score. With no score,
    a `kind` other than `fail` gives info. Otherwise the result's `level`, then the rule's `defaultConfiguration.level`,
    then medium: error high, warning medium, note low, none info. That mapping is ours.
  - Skipped and counted in `skipped`: a result that is not an object; `kind` `pass` or `notApplicable` (`open`,
    `review` and `informational` are kept as info); `baselineState` `absent`; `ruleId` and `rule.id`, or `ruleIndex`
    and `rule.index`, both given and different; no rule id or no `message.text`; every result of a run with no tool
    name.
  - Rule metadata: the descriptor at the index when its id agrees, else the first with that id, else none.
  - A value many results share (tool name, a descriptor's id, `shortDescription.text` and `name`, an artifact's uri
    read by index) counts as absent above 4,096 characters, so one huge string cannot be read 5,000 times. A result's
    own rule id, message and uri are bounded by the body, then cut.
  - Not read: invocation rule overrides, `suppressions`, `message.id` with `messageStrings`, tool extensions, snippets
    and code flows. A URI is display text, never decoded, normalised or resolved. `runs: null` is refused as
    `report-invalid`; a run's `results` absent or null counts as no results, with no flag.
- Import is an upsert in one `BEGIN IMMEDIATE` transaction, with no `await` inside. It checks the 20,000-finding cap,
  inserts new identities, and updates the seen ones (severity, display fields, location, last seen). It reopens a
  `fixed` finding with a `reopened` history row. It writes one `finding.import` audit row that holds counts only. An
  upload never closes or deletes a finding, and leaves status, owner, due date and an accepted risk alone except that
  reopen. It bumps `version` only when it reopens.
- People change a finding through three routes: status (`defects.write`), accept risk (`quarantine.manage`), and owner
  and due date (`defects.write`). Each write carries the `version` it read. Order: 404, then 400 for the version and
  the fields, then 409 `changed` for a stale version. One exception keeps a double submit from reading as a bad input:
  a status equal to the effective one is 400 `invalid` only when the sent version is current, and 409 `changed` when it
  is stale. The effective status (an expired accepted risk reads as `open`) is computed on read by one exported SQL
  expression, which TB-081b's gate rule reuses. Nothing writes the expiry back.
- CI posts the file to `POST /api/v1/ingest/findings` with the project's `tbi_` token. It is the third and last path
  that `server.ts` lets skip the Origin check, and it does not reach `handleApi` or the access policy. Any ingest token
  of the project may upload. The browser upload (`POST /api/v1/projects/:id/findings/import`) and the token path share
  one parser and one store function.
- The import redacts with every project-scope secret and every environment-scope secret of the project, since a finding
  has no single environment.

## Consequences
- Easier: one row per finding makes the register, its filters and TB-081b's gate count simple queries on one table.
  A finding with no fingerprint still deduplicates, and survives an edit above it. Triage state can never be lost to a
  later scan.
- Harder: a finding is never closed because a later scan no longer lists it. People close it. With no fingerprint,
  two results of one rule at one path with the same message are one finding (the last line wins), so one can hide the
  other; a moved file or a changed message makes a new finding. If a tool starts emitting a fingerprint key that sorts
  earlier, every finding it reports gets a new identity, and the old rows stay until people close them. Findings are
  not tied to a run, environment or release.
- SARIF semantics come from research notes on the 2.1.0 errata, whose quotes passed through a summarising fetcher and
  were not re-checked word for word. Unverified at source: rule lookup through a rule reference and rule id
  uniqueness, extension rules, `message.text` against `message.id` precedence, and the default of a suppression's
  status. The `security-severity` bands follow the convention, not the standard.
- Local mode: no accounts and no checks. Both uploads work as on hosted; the actor is the local tester (browser) or the
  token (CI). Hosted mode: internal members read (`view-internal`) and external accounts get 403. Writes need
  `defects.write`, and accepting a risk needs `quarantine.manage`. No new permission.
- Security (`docs/architecture.md`, section 7): a second untrusted parser runs in the server process, bounded at
  20 MiB, 64 levels of nesting, 20 runs and 5,000 results, reading own fields only. One upload decrypts every secret of
  the project: one `secret.resolve` audit row per scope that holds secrets. Uploader text reaches members as plain text,
  never markup or a link. Any token holder of the project can send a result with an existing identity and set that
  finding's severity and text, or reopen a fixed one; the audit row names the token. Uploads have no count limit, so
  someone who can upload and read can test guesses at a secret against the masked text, a wider oracle than ADR 0066's
  one import per run. A holder of only an upload token, with no read access, learns from the answer whether a guessed
  identity exists: the `added` and `seen` counts, and 201 against 409 `register-full` at the cap. The fallback identity
  hashes the message before redaction, so if a stored message holds a secret, unlimited uploads can test guesses of
  it. Accepted residual: each upload that has findings writes `secret.resolve` audit rows, so a run of guesses shows.
  The redactor is built from each secret value and its single-line cleaned form, and it runs once per distinct string
  in an upload.
- Migration and rollback: the step adds tables and changes no existing row. Older code refuses a newer database, so
  rolling back means restoring the backup taken before the step (`docs/architecture.md`, section 9.7). Dropping the
  tables loses triage decisions, which are primary data.

## Alternatives
- One row per finding and upload, with the register derived on read: it keeps per-scan history, but every read groups
  thousands of rows, and triage state would need its own table keyed by identity anyway.
- Keep the line in the fallback identity (the spec's default): two results of one rule and message on different lines
  stay apart, but every edit above a finding opens a new one and leaves the old one open, so a register without
  fingerprints fills with duplicates people must close by hand.
- Store the SARIF file as an artifact and parse it on read: it keeps untrusted text that the spec rules out (snippets,
  code flows), and every read parses again.
- Use the raw fingerprint and rule id as a composite unique key: no hashing, but it stores uploader-chosen text that
  could hold a secret, and the index carries strings of up to 256 characters.
- Give findings a new token scope or a new permission: it narrows who can upload or triage, but it adds a token model
  and a role column for one feature. The spec keeps the existing ones, and a scope can be added later without a schema
  change to `findings`.
