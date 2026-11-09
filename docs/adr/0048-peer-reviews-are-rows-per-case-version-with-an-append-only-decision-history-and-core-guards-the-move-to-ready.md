# 0048: Peer reviews are rows per case version with an append-only decision history, and core guards the move to ready

Status: accepted
Ticket: TB-061

## Context
TB-061c lets a member ask one named reviewer to review a case version; the reviewer comments on the case or a step and
approves or asks for changes. A case counts as approved when its current version has at least one approval and no
reviewer's latest decision on it is "changes requested" (Q6). The approver must not be the author of the version on a
hosted instance, with no new permission (Q4); in local mode the one user may approve and it is recorded as
self-approved. A project setting, off by default and changed with `settings.manage` (Q5), refuses moving a case to
`ready` without an approval (409 `review-required`); imports save such cases as `draft` (Q7); an approval never sets the
status (Q11); a new version makes an approval stale. Today `status` is versioned content (`updateCase` makes a version
when only the status changes), and versions do not record a hosted account (`updated_by` is the local tester name).
Cases are created or updated by the case routes, the case import, the AI accept path and, without `updateCase`, the
local shared-folder sync.

## Decision
- Tables: `case_reviews` (case, version, requester, reviewer, note), `case_review_decisions` (append-only: review,
  decision `approved` | `changes-requested` | `self-approved`, by, at; repeating the reviewer's latest decision adds no
  row), `case_comments` (case, version, review or null, step or null, author, plain text up to 2000). Account ids are
  kept with a name snapshot and `ON DELETE SET NULL`, as cycle items do (ADR 0031).
- `case_versions.author_id` (nullable) records the hosted account that saved each version from now on; the routes pass
  it to `createCase` and `updateCase`. Hosted: a decider equal to the author of the reviewed version gets 403
  `self-review`; only the named reviewer may decide (403 `not-reviewer`). A version without an author id (made before
  this step, or locally) does not block.
- The review state is computed on read. An approval of version V counts for the current version when V's content equals
  the current content apart from `status`, `version` and who and when, so moving an approved case to `ready` does not
  stale its own approval. Otherwise it is "stale" ("Changed since review (vV to vN)"); TB-058d's requirement-change
  mark also makes it stale.
- The gate is `projects.review_gate` (0 or 1, default 0), set through `PATCH projects/:id` (audit
  `project.review-gate`). `createCase` and `updateCase` refuse a status that moves into `ready` from another status
  without a counting approval (`ConflictError("review-required")`). The case import turns those into `draft` (or keeps
  the current status of an existing case) and counts them; the AI accept path creates `draft` while the gate is on.
  Cases already `ready` stay `ready`. The shared-folder sync (local, writes rows directly) is not gated.
- Rights: request, comment and decide need `cases.write`; reading needs an internal member; external accounts get 403.

## Consequences
- Easier: no role migration; history cannot be lost because rows are never updated or deleted while the case exists;
  double submits and two reviewers at once need no lock (each decision is one synchronous transaction).
- Harder: the approval check compares version snapshots, so reports compute review states in one pass per project. The
  gate guards only the move into `ready`: editing a `ready` case keeps it `ready` and shows "Changed since review".
- Migration: two added columns (constant default, nullable) and three tables; no row rewritten. Rollback: the previous
  build refuses the newer database; restore the automatic backup (reviews since are lost).
- Local mode: one user, approvals recorded as `self-approved`; the gate works the same. Hosted mode: version authors are
  known only from this step on.
- Security: the self-review rule depends on `author_id`; older versions fail open (named for the security review).
  Comments are plain text everywhere. External accounts reach none of it.

## Alternatives
- A new permission `cases.review` (Q4 alternative): finer control, but a role migration and a new editor entry for a
  rule the PM chose not to need.
- Gate only in the server's case routes: smaller, but the import and the AI accept path would each need their own check
  and a new create path would bypass it.
- An approval valid for its exact version only: simplest, but the status change to `ready` is itself a version, so every
  approval would be stale the moment it is used (criterion 58 could not pass).
