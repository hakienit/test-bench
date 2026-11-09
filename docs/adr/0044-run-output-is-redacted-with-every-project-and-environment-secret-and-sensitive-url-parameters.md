# 0044: Run output is redacted with every project and environment secret and sensitive URL parameters

Status: accepted
Ticket: TB-059

## Context
TB-059 criteria 75-78: a text artifact holding the value of a project or environment secret reads `[redacted]` (URL
encoded too); a URL parameter named like token, key, secret, password, auth, session or code reads `[redacted]`; a
`network-log` holds method, URL, status and resource type only; a `.har` file a project's tests leave is cleaned into a
`network-log`, or not stored when it cannot be parsed. Today `executeRun` redacts logs, events and the CTRF report with
the values of the secrets the suite names only, masked `[secret]`. TB-053's manual browser already redacts its captures
with every project and environment secret, `redactQuery` and `[redacted]`. HAR files hold headers, cookies and bodies.

## Decision
- The server passes `executeRun` the values of every secret of the run's project and environment (project-wide ones
  plus the environment's), in a field used only to redact; they never reach the run's environment or files. The
  suite's own secrets still go to the run as before.
- Run output is masked `[redacted]` (was `[secret]`); old rows keep their text. Logs and every string of the report and
  events pass the secret redactor and `redactQuery`; the raw JSON pass stays secret-only so JSON stays valid.
- HAR: registration reads a `.har` attachment or file in the run folder (contained open, at most 50 MiB), keeps
  `<method> <status or failed> <resource type> <url>` per entry, redacts it, stores it as a `network-log` text artifact
  and deletes the `.har`; one that cannot be read or parsed is deleted and noted `har` in `notStored`.

## Consequences
- Easier: one rule for every text Test Bench stores (runs and manual browser alike); a secret a run was not given but
  the app echoes is caught.
- Harder: the server decrypts more secrets per run (held in memory until registration ends, then dropped); a log line
  quoting a short ordinary word equal to a secret value is masked (values under 4 characters are skipped, as today).
- Local and hosted mode behave the same. No schema change. Rollback: a code revert; stored texts stay redacted.
- Tests that expect `[secret]` in run output change to `[redacted]`; `repo-job` output keeps `[secret]` (out of scope).
- Watch: the known gap of ADR 0026 (a secret inside a larger base64 value) remains.

## Alternatives
- Keep the suite's secrets only: no new decryption, but criterion 75 names project and environment secrets.
- Keep `[secret]` and map it at display time: two tokens in stored texts and exports; the spec fixes one token.
- Store HAR files after stripping fields in place: keeps a JSON format nobody reads in Test Bench and a parser on the
  read path; the text form is what the log viewer shows.
