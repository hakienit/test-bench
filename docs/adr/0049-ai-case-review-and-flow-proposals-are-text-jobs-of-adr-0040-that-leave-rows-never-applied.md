# 0049: AI case review and flow proposals are text jobs of ADR 0040 that leave rows, never applied

Status: accepted
Ticket: TB-061

## Context
TB-061d sends case, requirement and flow text to the user's own Claude to find contradictions, invented behaviour,
wrong order, unreachable preconditions, end-state mismatches and missing branches, each with an evidence quote; it can
also propose a flow from a requirement's text. The spec asks for the controls of TB-058b: Claude only, notice per
start, redaction on by default, neutral data markers, strict output, budget, cancel, the hosted documents switch (Q9),
records with counts and hashes only. Findings are suggestions: they can be dismissed with a reason or added as a
comment; findings of an older case version stop counting (Q10). A proposed flow is saved only after a person edits and
accepts it through the flow rules. ADR 0040 built the shared pieces (`packages/agent/src/text-guard.ts`,
`apps/server/src/text-batches.ts`) for this.

## Decision
- Two scenarios on the ADR 0040 path, `review-cases` and `propose-flow`, each with its own estimate and start routes;
  the generic job start refuses them, `accept`/`reject`/`acknowledge` on the job answer `wrong-state`, cancel is the
  existing `jobs/:id/cancel`. Same gate order and the same `ai.documents` switch on hosted instances.
- A call carries at most 5 cases with their linked requirement texts and flow, within the 30,000-character call limit
  (`splitBatches`); at most 50 cases per job; budget 2 USD by default, at most 50. One job runs per project and scope
  (folder or requirement); a second start gets 409 `review-running`.
- `review_findings`: one row per kept finding (case, case version, job, group, kind, step, message up to 500, evidence
  up to 300, flags, status `open` | `dismissed` | `commented`, reason). Evidence of a business or flow finding not found
  in the given text marks it `unsupported`. A finding is "older version" when its case version is below the case's;
  rows go with the case (cascade). The prompt and raw output are never stored.
- `flow_proposals`: one row per proposed flow (requirement, job, proposed model with evidence, status `proposed` |
  `accepted` | `rejected`); accept validates the edited body with the flow rules (ADR 0047) and creates the flow in the
  same transaction, then nulls the proposed content; reject nulls it.
- The only writes a job makes are these rows, counts on the job, job events with counts and audit entries. "Add as
  comment" is a person's action and writes a plain-text `case_comments` row (ADR 0048).

## Consequences
- Easier: one security path for every job that sends requirement or case text; per-finding dismiss and comment without
  rewriting job JSON.
- Harder: case text is now also sent (not only requirement text), so redaction covers case fields too; the
  instruction-like warning covers cases and flows.
- Migration: two new tables and indexes; nothing rewritten. Rollback: restore the automatic backup (findings and
  proposals since are lost).
- Local mode: notice only, the user's own Claude login. Hosted mode: the server's Claude login behind the admin switch;
  `ai.use` starts and reads; comment, propose and accept also need `cases.write`.
- Security: the boundaries of ADR 0040 (tools off, empty working folder under the data directory, `safeEnvironment`)
  apply unchanged; model text is plain text everywhere and is never a status, a decision or a case field.

## Alternatives
- Findings in `agent_jobs.output`: no migration, but dismiss and comment would rewrite one JSON value under concurrency
  and the older-version rule would need the case version per item anyway (ADR 0040's reasons).
- A deterministic review only (no AI): no new risk, but the spec asks for checks against the meaning of the text, which
  rules cannot do.
- Save an AI flow directly and let people edit it: fewer steps, but a model would write project data, which TB-061
  forbids (criteria 98-100).
