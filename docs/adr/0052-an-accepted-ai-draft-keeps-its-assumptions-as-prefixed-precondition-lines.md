# 0052: An accepted AI draft keeps its assumptions as prefixed precondition lines

Status: accepted
Ticket: TB-067

## Context
A document generation (ADR 0040) gives each draft a `basis` quote and a list of `assumptions`: rules the case relies on
that the requirement does not state. ADR 0050 nulls the draft's content once it is decided, so an accepted case keeps
neither. With a real model every draft lists assumptions (TB-058 real run: 28 of 28), and a case such as "Coupon is
valid on 31 Dec 2026" then states an invented rule ("expiry day is inclusive") as fact. A later reader cannot tell it
from a documented rule. The case has no notes field; `objective` is capped at 1000 characters, `testData` is scanned
for credentials (S4) and `tags` are short keys. Preconditions hold 100 lines of 2000 characters; a draft has at most
20 preconditions and 10 assumptions of 500 characters. The basis quote is requirement text, which is internal (ADR
0039), while a case is readable by external Viewers and written to shared-folder files and exports.

## Decision
- On accept, when the person sent no `edits.preconditions`, the case's preconditions are the draft's preconditions
  followed by one line per assumption: `Assumption: ` plus the assumption with whitespace collapsed to single spaces;
  empty ones are skipped. With `edits.preconditions` the lines are taken as sent and nothing is added (the "Edit and
  accept" dialog shows the same lines, built by the same helper, so the person can keep, change or delete them).
- The prefix and the helper live in `packages/core/src/case-rules.ts` (browser-safe, already used by the web client),
  so the server and the dialog cannot drift: `ASSUMPTION_PREFIX`, `withAssumptions(preconditions, assumptions)` and
  `statedPreconditions(lines)` (the lines that are not assumptions).
- Rule 5 of the case checklist and check S5 count only stated preconditions: a case whose only preconditions are
  assumption lines reads "preconditions empty".
- The basis quote is never copied into a case, its versions, a shared-folder file or an export; it stays in the review
  queue until the draft is decided. The case keeps its link to the requirement.
- Proposal flags: `assumption` stays on the draft as information and no longer blocks "clean" (EM decision, TB-067).

## Consequences
- Easier: the case says which rules were assumed, in a field every screen, export, import and shared folder already
  carries; no new column, no format change for CSV, JSON, XLSX or share files.
- Harder: the meaning sits in a text prefix. A person who types "Assumption: " by hand gets the same treatment, and a
  later structured field would need a migration that parses the prefix out of existing preconditions. Other tools
  reading exported preconditions see the lines as ordinary preconditions.
- Assumptions are model text. They reach the case only on accept, through `caseFields` validation, and are rendered as
  plain text everywhere; the generation's secret scan now covers them too.
- Migration: none. Rollback: revert the code; cases accepted meanwhile keep their assumption lines as ordinary
  preconditions, which the previous build shows and checks as stated preconditions.
- Local mode and hosted mode behave the same. Hosted: external Viewers see the assumption lines like the rest of the
  case; they never see the basis quote (requirement text stays internal).

## Alternatives
- A new `assumptions` column on cases (migration, API field, every format and the share file): the clean model, but a
  schema and file-format change for one producer; it stays possible later by moving prefixed lines into the column.
- Append to `objective`: no migration, but the 1000-character cap can make accept fail, and the objective is meant to
  state one purpose.
- Copy the basis quote as well: tells the reader where the rule came from, but puts internal requirement text into
  cases that external accounts and shared folders read (TB-067 Q1).
- Do nothing (show assumptions only in the queue): no case change, but the accepted case still states invented rules
  as fact, which is the defect.
