# 0046: Case checks are computed on read by one browser-safe module and never stored

Status: accepted
Ticket: TB-061

## Context
TB-061a reviews every case against a fixed catalogue (structure S1-S7, business B1-B3, flow F1-F4, coverage C3,
automation A1; C1 and C2 at requirement and flow level) and gives a score and a verdict. The same case version and the
same requirement text must give the same result, with no model call and nothing written: no version, no `updatedAt`, no
audit entry (criteria 16, 17). A folder of 500 cases must come back within 2 seconds. TB-058c runs the same structure
checks on AI proposals before they are cases (its rules report, TB-058 Q-B). `packages/core/src/case-rules.ts` (TB-050)
holds the 11 authoring rules and computes rules 1, 2, 4, 5 and 7 for the case form. Several checks depend on data that
later slices add: requirement text (TB-058a), requirement changes (TB-058d), flows and mappings (TB-061b).

## Decision
- One pure module, `packages/core/src/case-checks.ts`, browser-safe like `case-rules.ts` (it imports only that file and
  `case-similarity.ts`): the catalogue `CHECKS` (id, group, severity, rule number, title), `checkCase(c, context)`,
  `caseScore` and `caseVerdict`, and `secretLike(text)`. `case-similarity.ts` holds the duplicate measure (word-bigram
  Dice on normalised title and step text, 0.8), shared with TB-058c.
- The context carries what the checks need beyond the case: linked requirement texts, the project's other case keys,
  candidate cases for duplicates, requirement change marks, the flow and the mapping. A part that is absent (`null`)
  makes its checks "not applicable" with a fixed hint, never an error; later slices fill the context, the API stays.
- `packages/core/src/case-review.ts` loads the context from current rows in a few queries per request (all cases of the
  scope, the linked requirement texts once each) and calls `checkCase`. No table, cache or audit entry; no migration.
- Each result names its authoring rule (S1 1, S2 2, S3 3, S4 4, S5 5, S6 6, S7 10, B1 7, C3 9); computed rules reuse
  the checks in `case-rules.ts`. TB-058c calls `checkCase` on a proposal with no requirement or flow context, so the
  rules report and the case review cannot disagree.
- Score: `Math.round(100 * met / (met + not met + flag))`, "not applicable" left out, null when nothing applies.
  Verdict "Blocked" when a blocker check is not met, else "Clear". A deprecated case is skipped.
- Hints are fixed templates that name check ids, step numbers, case keys and, for B3, the values of expected results
  missing from the requirement; never test data, and a B3 value that is secret-like is not quoted.

## Consequences
- Easier: results are never stale (a requirement, flow or other case change shows at the next read); no backfill; the
  form can later run the same checks offline; one place to tune a heuristic.
- Harder: every review and report request recomputes; C3 compares cases pairwise within each requirement. If a large
  project outgrows the 2-second target, a cache table can be added by a new migration behind the same API.
- A changed heuristic changes scores of the past silently; there is no score history (TB-061 Q12).
- Migration: none. Rollback: revert the code; nothing to restore.
- Local mode: the same results, no account. Hosted mode: read by internal members (`view-internal`); external accounts
  get 403 (TB-061 Q14).
- Security: requirement text is read on the server only; the response carries values from the case's own expected
  results (B3), which the reader already sees in the case.

## Alternatives
- Store results in a `case_checks` table refreshed on each case save: cheaper reports, but every requirement, flow,
  mapping and neighbour-case change (C3, S6) would have to refresh other rows, and a review that writes rows contradicts
  criterion 17.
- Compute in the browser from `case-rules.ts`: no server code, but the requirement text and other cases' text would
  travel to the client for every folder view.
- A second check list for TB-058c proposals: smaller first step, but the two lists already diverged once (TB-058 Q-B).
