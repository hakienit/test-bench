# 0033: An open cycle's scope can change, an assignee is a hosted-only hint, and new cycles leave out draft cases

Status: accepted
Ticket: TB-051

## Context
A cycle pins its cases at creation ("A cycle fixes the case versions it runs"); nothing can be added or removed later,
and `createCycle` takes every non-deprecated case, drafts included. TB-051d asks to add cases (at their current version,
skipping those present, the 2,000 cap kept), to remove untested items with no result or evidence, to assign items to a
member as a hint (hosted only), and to exclude drafts unless "Include drafts" is ticked, also for API callers (Q13).

## Decision
- **Add**: `POST cycles/:id/items` appends the picked cases in request order after the last `seq`, at each case's current
  version, untested; cases already present are skipped; deprecated cases refuse the request (400 `case-deprecated`);
  passing 2,000 items refuses it (400 `too-many`, as creation). Nothing is pinned differently from creation.
- **Remove**: `DELETE cycles/:id/items/:caseId` only for an item that is untested, has no history row (ADR 0031) and no
  artifact; else 409 `has-result`. Removing never deletes a result or a file.
- **Assignee**: nullable `cycle_items.assignee_id REFERENCES users(id) ON DELETE SET NULL` in the next migration
  (migration step 19). `PUT cycles/:id/assignee` sets or clears it for up to 2,000 items; the assignee must be an active internal
  account whose project access grants `manual.execute` (admins included), else 400 `invalid-assignee`. Local mode answers
  404 and returns `assignee: null`. Saving a result ignores the assignee (a hint, not a lock).
- **Drafts**: `createCycle` excludes `draft` cases unless `includeDrafts: true`; `deprecated` stays excluded.
- All three changes need `manual.execute`, refuse a closed cycle (400 `cycle-closed`) and are audited with the cycle and
  the counts.

## Consequences
- Easier: scope follows the sprint without a new cycle; leads can split work.
- Harder: a cycle's item list is no longer fixed at creation; reports read the items as they are at export time.
- API change: a caller that created cycles without a filter and relied on drafts being included now gets fewer cases;
  noted in the release notes.
- Migration: one nullable column, no row rewritten. Rollback: restore the pre-migration backup; assignments made after
  the upgrade are lost. Without the column the rest of 051d still works, so the column can also be dropped by a later
  migration.
- Local mode: add, remove and "Include drafts" work as in hosted mode; no assignee. Hosted mode: assignee shown to
  internal accounts only (null for external accounts, as ADR 0031).
- Security: new routes need rules in `apps/server/src/access.ts`; the assignee is validated against membership and
  permission; removal cannot destroy results or evidence.

## Alternatives
- Assignee as a username string: no foreign key, survives local mode, but a deleted or renamed account leaves a stale
  hint that validation can no longer explain.
- Allow removing executed items with a confirmation (Q7 alternative): more flexible, but deletes results and evidence.
- Keep drafts included by default and add "Exclude drafts": no API change, but contradicts the PM default (Q13).
- Assignee as a lock (Q8 alternative): stronger ownership, but blocks a colleague from finishing work and needs a lock
  override for leads.
