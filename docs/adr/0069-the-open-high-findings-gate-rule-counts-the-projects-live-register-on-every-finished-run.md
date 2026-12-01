# 0069: The open-high-findings gate rule counts the project's live register on every finished run

Status: accepted
Ticket: TB-081

## Context
TB-081b lets "no open high finding" block a release through the gate rules (ADR 0057). Findings belong to the project,
not to a run (ADR 0068), so this is the first gate check whose actual value is not a fact of the run: it changes when
anyone triages a finding, when CI uploads a file, or when an accepted risk ends, long after the run finished. The
ticket asks for the live register, read on every finished run, with the rule off by default and a fixed threshold. Gate
rule versions saved before this change must keep the same evaluation, `passed` and fingerprint. Overrides and release
decisions keep the evaluation they froze. The pattern for an optional key is `loadThresholds` (ADR 0066): stored only
when true, last.

The same slice links findings to requirements and risks. Cases and flows already link to requirements through a join
table with foreign keys that cascade from both sides, and cases keep risk keys as a JSON list of free text.

## Decision
- The gate rules gain the optional key `noOpenHighFindings`. `true` is stored, last, after `loadThresholds`. `false`,
  `null` or absent store nothing, so a save without the key stores the same JSON as before. Any other value is
  `400 invalid {rules.noOpenHighFindings}`.
- With the key on, a finished run gets one check after the load check:
  `{ rule: "noOpenHighFindings", limit: 0, actual: n, met: n === 0 }`. `n` counts the project's findings with severity
  `high` or `critical` whose effective status (ADR 0068) is `open`, at the time of the read. The check is always present
  while the key is on, so it reads met with actual 0 for an empty register. With the key off, `gate.ts` runs no
  findings query and appends nothing. An unfinished run keeps its single `completed` check.
- `findings.ts` exports the count. `gate.ts` imports it, which is safe because `findings.ts` never imports `gate.ts` or
  `releases.ts`.
- An override covers the findings check only as far as it saw it. The live gate reads `failed`, not `overridden`, when
  its findings check fails with an actual greater than the one the override froze. The frozen actual counts as 0 when
  the override froze no failing findings check. The load check keeps its rule (ADR 0066 amendment), now applied per rule:
  a failing check of one rule is never covered by a failing check of another rule.
- Release readiness evaluates with the plan's pinned rule version (TB-075). A pinned version without the key gives no
  findings check. Recorded decisions keep the evaluations they froze.
- Migration 37 adds `findings.risk_keys` (a JSON list, default `[]`) and the join table `finding_requirements`. The
  join table has foreign keys that cascade from the finding and from the requirement, plus an index on
  `requirement_id`, as `flow_requirements` has. Deleting a requirement removes the link and keeps the finding. An upload
  never changes either kind of link. Risk keys are free text as on cases (at most 10, 1 to 60 printable characters)
  and refuse a comma, because the web form splits its field on commas.

## Consequences
- Easier: one indexed count per gate read; no snapshot table; the rule reuses the register's effective status, so an
  expired accepted risk blocks without any job writing it back.
- Harder: a finished run's gate can change from passed to failed, or back, without the run changing. That happens when
  the register changes, and when an accepted risk ends at a time nobody acted. The gate `fingerprint` and the readiness
  `fingerprint` change with the count, so an override or a decision sent with a fingerprint read before the change
  answers 409 (`gate-changed`, `evaluation-changed`). The newest run of every suite fails while one high finding is
  open, so one finding blocks every suite's gate at once. That is the intent of the rule.
- An override is one per run (ADR 0057). When one more high finding opens, every overridden run of the project reads
  `failed` again, and none of them can be overridden a second time (409 `already-overridden`); a new run is the way,
  as for the load check. The comparison is by count, not by finding: if one finding is fixed and a different one
  opens, the run still reads `overridden`.
- Trust: the count is only as honest as its inputs. Any ingest token of the project can re-upload an identity with a
  lower severity, because the latest upload's severity wins (ADR 0068), and so take a finding out of the count. The
  `finding.import` audit row counts the critical or high findings an upload lowered in `downgraded` (the upload's
  answer does not), but no history row says which finding changed. The same token can already upload all-passing results, so it is no new power over the gate. A
  `defects.write` member can mark a finding fixed or false positive, and a `quarantine.manage` member can accept the
  risk. Each of those writes a history row with a reason and an audit row.
- Because an override covers findings by count, an insider who holds both `defects.write` and `quarantine.manage` can
  inflate the cover: reopen findings before the override so it freezes a higher count, then mark them fixed again, and
  the same number of new high findings later reads `overridden`. Accepted: each step writes history and audit rows
  under the insider's name, and that person could already accept the risk of each new finding directly.
- Local mode: no accounts and no checks. The rule, the count and the links work as on hosted. Hosted mode:
  `settings.manage` turns the rule on (no new permission). Internal members read links through the finding routes.
  External accounts read the gate check, which holds the count only, and never a finding.
- Migration and rollback: the step adds a column with a default and a new table, and changes no existing row. Older
  code refuses a newer database, so a rollback restores the backup taken before the step (`docs/architecture.md`,
  section 9.7).

## Alternatives
- Snapshot the count when a run finishes: a run's gate would never move, but a finding opened after the night's run
  would not block the release until the next run, and an accepted risk that expires would not count. The spec chose
  the live register.
- Count only findings uploaded after the run started: it ties the register to runs, which ADR 0068 avoids, and a
  finding seen once and never fixed would stop blocking.
- A configurable severity or count (`maxOpenFindings: { severity, count }`): it adds a rule shape and form for a need
  nobody stated. A new key can add it later without touching stored versions.
- Let an override cover the findings check whatever the count (the TB-073 reading): an override given for a flaky
  test would then hide a critical finding opened the next day. It would also differ from the load check, which an
  override does not cover unseen.
- Keep requirement keys as a JSON list on the finding: no join table, but a deleted requirement would leave a dangling
  key that every read would have to filter out.
