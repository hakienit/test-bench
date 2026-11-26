# 0057: Release gate rules are versioned project data, and an override is an append-only record that keeps the evaluation it overrode

Status: accepted
Ticket: TB-073

## Context
`runGate` in `packages/core/src/quality.ts` computes the gate on read with one fixed rule: a finished run passes when
no failure is outside active quarantine. Teams rely on that being live: quarantining a known failure after a run turns
that run's gate green ("Gate passes with quarantine"), and the gate turns red again when the entry expires. What is
missing is a way to set other thresholds, to require an environment key (ADR 0055), to know which rule a gate answer
used, and to record that a person released despite a failed gate, with the evidence of that moment. Later tickets add
performance, accessibility and security rules to the same gate, and a release go/no-go record (TB-075).

## Decision
- Rules are a JSON object per project, stored as numbered versions in `gate_rules` (migration 24). Version 0 is the
  built-in default and equals today's behaviour; it has no row. Saving writes version n+1 with author and note and
  needs the version it was based on (409 otherwise). Rows are never updated.
- The gate stays computed on read, with the project's current rule version and the quarantine active at that moment;
  every answer names the rule version and the time it was computed.
- An override is a row in `gate_overrides`: the evaluation it overrode (rule version and checks, frozen), reason,
  account id and name, time. One per run, never updated. It turns a failed answer into "overridden", never into
  "passed". It needs `quarantine.manage`, the permission that already lets a person excuse failures from the gate.
  Editing rules needs `settings.manage`.
- Frozen decisions for a whole release are TB-075's go/no-go record, built on the same evaluation function.
- Unknown rule keys are refused, so a later rule kind is added by code with a default, not by migration.

## Consequences
- Today's quarantine flow is unchanged; a gate answer for an old run may change when rules or quarantine change, and
  says which rule version it used. The decisions that matter (overrides, later release go/no-go) keep their evidence.
- Local mode: the same tables and routes, no permission checks; with no saved rules nothing changes for the user.
- Hosted: rule edits and overrides carry the account (ADR 0056); external accounts read the gate, never override, and
  never see who changed rules or overrode.
- Rollback: older code ignores the two tables; dropping them loses the decision record, so prefer a fix forward.

## Alternatives
- Store an evaluation for every run when it finishes: reproducible per run, but it freezes the gate and breaks
  quarantine after the fact, which teams use today.
- Rules as a file in the project repository: versioned by git, but hosted instances do not run git on checkouts
  (ADR 0007) and local projects may have no repository.
- A new `gate.override` permission: cleaner separation, but it changes every custom role; it can come with approvals
  (TB-094) without a data change.
