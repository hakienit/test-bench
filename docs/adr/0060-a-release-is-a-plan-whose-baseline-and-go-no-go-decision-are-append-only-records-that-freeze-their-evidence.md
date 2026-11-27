# 0060: A release is a plan whose baseline and go/no-go decision are append-only records that freeze their evidence

Status: accepted
Ticket: TB-075

## Context
A plan is a name and a description today (`packages/core/src/cycles.ts`); cycles may point at one. Leads need one
record per release of a project: the cases in it, the environment it is tested on, its dates, the gate rule version
that decides it, the exact case versions tested, and who decided go or no-go, when and why, with the evidence of that
moment kept. ADR 0057 keeps the gate live (computed on read with the current rules and quarantine) and leaves the
frozen release decision to this ticket. ADR 0055 defines a run's environment key as
`COALESCE(runs.environment_id, record.environment.id)` (`environmentKeySql`). Cycle items already pin a case version.

## Decision
- A release is a plan of one project. Plans gain scope (case keys and exact folder names, stored as JSON), an
  environment, optional start and end days, an optional pinned gate rule version ("exit criteria"; none means the
  project's current version when the decision is recorded) and an edit counter that a save must match.
- The plan keeps the environment's id and name as plain columns without a foreign key: deleting the environment
  neither blocks the plan nor loses the key its runs are found by.
- Freezing writes one header row per plan (`plan_baselines`, primary key `plan_id`) and one row per case
  (`plan_baseline_items`: case id, key and version at that moment). Only `ready` cases enter. A baseline is never
  changed: an UPDATE trigger refuses it, and a second freeze fails on the primary key. "Frozen" is the existence of the
  header row, not a flag on the plan. After the freeze, scope, environment and exit criteria are locked.
- A case held by a baseline cannot be deleted (API and shared-folder sync), as a case held by a cycle cannot (TB-049).
- A cycle created for, or extended in, a frozen plan takes only baseline cases, pinned to their frozen versions. A cycle
  made before the freeze keeps its items; each item shows whether it differs from the baseline.
- A new baseline needs a revision: a new plan linked to the one it revises, copying its scope, environment and exit
  criteria, not frozen.
- The plan's runs are, per suite, the newest finished full run (passed or failed, no case filter) whose environment
  key is the plan's, created on or after the start day (from the server's local midnight, as reports count days). A
  partial "rerun failed" run never stands in for its suite. They are evaluated with the existing gate function at the
  pinned rule version and the quarantine active at that moment.
- The go/no-go decision is one append-only row per plan (`plan_decisions`, primary key `plan_id`). It stores the
  per-suite evaluations (run, rule version, checks, decision, any override with the evaluation it overrode) and the
  name, status and counts of each cycle of the plan, all as JSON, plus reason, account id and name, and time. It needs
  a baseline and an environment. Go is allowed with a failed gate and is marked so. "Gate passed" is not stored: it is
  derived on read from the frozen evaluations and holds only when every suite's evaluation is `passed`; an overridden
  gate or a suite without a run is not a pass (ADR 0057: an override never reads as passed). A request may carry the
  fingerprint of the evaluation the person saw; a different one refuses the decision.
- A decided plan cannot be deleted and gets no new cycle. Project deletion still removes everything.
- Permissions are the existing ones: `manual.execute` edits, freezes and revises a plan; `quarantine.manage` records
  the decision, as it overrides a gate (ADR 0057).
- The release readiness report accepts a plan and prints its baseline and decision; it prints the frozen evaluations
  once a decision exists.

## Consequences
- Migrations 25 (plan fields), 26 (baseline, revision link) and 27 (decision) add columns with constant defaults and
  new tables; no existing row is rewritten. A plan made before reads with an empty scope and no environment, dates,
  exit criteria, baseline or decision, and its cycles are unchanged.
- Local mode: the same tables and routes, no permission checks; the person on a baseline or decision is the tester
  name. A project whose plans use none of the new fields behaves as before.
- Hosted mode: the person is the account's user name (the actor of ADR 0056). External accounts read plans, baselines,
  decisions and the report but never a person's name: names are stored and withheld on read, so frozen JSON holds only
  names that the read path nulls.
- The live gate is unchanged; a decision is the place where evaluations stop changing.
- Rollback: older code ignores the new columns and tables. Dropping them loses release records, so fix forward.
- Watch: a decision reads every suite's run once; cost grows with the number of suites, not results (ADR 0057's
  aggregate read). Tamper evidence beyond the refused UPDATE comes with TB-097.

## Alternatives
- Freeze the baseline as a JSON list on the plan row: one table less, but the plan row stays mutable, so the record
  would rely on code alone, and two freezes could race.
- Several decisions per plan, the newest counting: lets a no-go turn into a go in place, but the record of what was
  decided becomes "the latest of many" and two concurrent decisions both succeed; a revision keeps each decision whole.
- Link runs to a plan by hand: precise, but needs a run-to-plan link and a picker; finding runs by environment and
  start day uses what runs already carry, and a link can be added later without changing the stored decisions.
- A foreign key from the plan to its environment: `SET NULL` loses the key the runs are found by; a restricting key
  blocks environment deletion.
