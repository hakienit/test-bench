# 0047: A flow is one project row with states and transitions as JSON, and a case maps its steps in its own table

Status: accepted
Ticket: TB-061

## Context
TB-061b models a business flow as named states (one initial) and transitions (from, action label, to, kind main,
alternative or negative, optional guard and source anchor), at most 50 states and 200 transitions, 100 flows per
project, linked to requirements. A save of an outdated flow answers 409 `flow-changed`. A case maps some of its steps to
transitions; the mapping is not versioned case content, is audited, and is valid for the version it was written for
(TB-061 Q3, the rule ADR 0029 set for per-version metadata). Deleting a flow removes its mappings and changes no case.
The flow view counts which transitions non-deprecated cases walk (C2). TB-061d accepts an AI-proposed flow through the
same validation.

## Decision
- `flows` (id, project, name, `model` JSON, `revision`, times). `model` is `{ states: [{ name, initial }],
  transitions: [{ id, from, action, to, kind, guard, anchor }] }`; `from` and `to` are state names, unique ignoring
  case. A transition keeps a server-made UUID across saves: a sent `id` must already belong to the flow, an omitted one
  is new. A save sends the whole flow with the `revision` it read; the update is conditional on that revision
  (`WHERE id = ? AND revision = ?`), 0 rows answer 409 `flow-changed`.
- `flow_requirements` (flow, requirement), cascading from both sides, like `case_requirements`.
- `case_flow_links` (case primary key, flow, `for_version`, `steps` JSON `[{ step, transitionId }]`): one flow per case,
  cascading from the case and from the flow. Saving it writes no case version and adds `case.flow-link` to the audit
  log. F1 compares `for_version` with the case version; a mapped transition later removed from the flow, or a step
  number above the step count, reads as F1 "not met", never an error.
- One validation function, `flowFields`, for create, update and the TB-061d accept.
- Flows and mappings stay in this installation: not in the shared folder, case export or cycle snapshots.

## Consequences
- Easier: a flow is read and validated whole; the 409 check is one statement; mappings survive state renames because
  they point at transition ids.
- Harder: no SQL over single transitions; coverage is computed in code (at most 200 transitions and the mappings of
  one flow). A stale mapping stays until someone saves it again; it is shown, not repaired.
- Migration: three new tables and indexes; no existing row changes. Rollback: the previous build refuses the newer
  database; restore the automatic backup (flows and mappings made since are lost).
- Local mode: the same tables, no account. Hosted mode: write with `cases.write`; read by internal members; external
  accounts get 403 on read and write.
- Security: names, action labels, guards and anchors are user text (or model text through TB-061d): bounded lengths,
  stored as given, rendered as plain text.

## Alternatives
- `flow_states` and `flow_transitions` tables: foreign keys for mappings, but a whole-flow save becomes a row diff, the
  409 check spans several tables, and removing a transition would cascade its mappings away instead of showing them stale.
- The mapping as a `cases.flow_link` column like the automation link: no new table, but a flow delete must rewrite case
  rows by JSON and coverage must scan every case of the project.
- The mapping inside versioned case content (Q3 alternative): every mapping change would be a case version; not chosen
  by the PM.
