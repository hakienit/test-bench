# 0050: Document proposals are decided one at a time, and their job closes when its queue is empty

Status: accepted
Ticket: TB-058

## Context
TB-058c turns the `case_proposals` rows of a document generation (ADR 0040) into cases: accept (with edits), reject,
"Accept all clean", a duplicate flag, the rule results of TB-061's checks (ADR 0046), a rules report with the
ISO/IEC/IEEE 29119-3 mapping, and a coverage matrix per document. Since TB-058b a document job with proposals ends in
`review` and the generic job `accept`, `reject` and `acknowledge` refuse it, so nothing yet moves it out of `review`.
Accepted cases need a key the model never chooses. Duplicates must compare with cases that exist at review time,
including ones accepted minutes earlier from the same job.

## Decision
- A proposal is decided by `POST proposals/:id/accept` or `.../reject`; deciding is the conditional update of ADR 0040
  (`status = 'pending'` in the `WHERE`), in one transaction with the case insert, so a failed validation or a second
  decision leaves no case and no change.
- A job of scenario `cases-from-documents` leaves `review` when it has no pending proposal: `accepted` when at least one
  of its proposals was accepted, else `rejected`. The check runs after every decision and when the job ends, inside
  the same transaction. A job that ended `cancelled` or `failed` keeps its status; its pending proposals stay decidable.
- An accepted case gets the key `<P>-TC-<nn>`: `P` is the document prefix upper-cased, letters and digits only, starting
  with a letter, at most 10 characters (`TC-<nn>` without a usable prefix); `nn` is one above the highest number in use
  with that stem, at least two digits, chosen inside the transaction. Status `draft`, source `ai`, execution `manual`,
  no automation link, the proposal's requirement as its only link, tag `technique:<id>`, folder the document name.
- Duplicate flags, rule results ("clean") and the rules report are computed on read from current rows, as ADR 0046
  does for cases: nothing is stored besides the decision. A proposal is compared with the non-deprecated cases linked
  to its requirement and with the earlier pending proposals of its job.
- Rules report and coverage matrix are JSON (`schemaVersion: 1`) and CSV downloads; the report never holds test data,
  step data, preconditions or requirement text.

## Consequences
- Easier: the Drafts inbox shows a document job exactly while something waits for a person; results are never stale
  (a case accepted a minute ago already counts as a duplicate candidate and as coverage).
- Harder: every queue, report and matrix read recomputes checks and duplicates (bounded: at most 1,000 proposals per
  read, size-pruned comparisons). Keys of AI cases differ from a project's own scheme until a person renames them.
- Migration: none; the 058b table already has `status`, `case_id`, `title_hash` and `decided_at`. Rollback: revert the
  code; jobs closed by this rule stay `accepted`/`rejected`, which the previous build shows correctly.
- Local mode: the same routes and shapes without account checks. Hosted mode: accept needs `ai.use` and `cases.write`
  (the new all-of rule in `access.ts`), reject `ai.use`, the matrix `view-internal`; external accounts get 403.
- Security: model text reaches a case only through the explicit field list and the case validation; key, status,
  source, execution type, links and tags are set by the server.

## Alternatives
- Close the job when generation ends and keep the queue apart from jobs: simpler states, but the inbox would no longer
  show what waits for review, and a second place would be needed to find a generation's queue.
- Store the duplicate flag when a proposal is received: cheaper reads, but it misses cases accepted later and turns
  stale when a case is edited, deprecated or deleted.
- Let the generic job `accept` take proposal ids: one route fewer, but it accepts by job, not per proposal, and cannot
  carry edits or the per-proposal 409.
