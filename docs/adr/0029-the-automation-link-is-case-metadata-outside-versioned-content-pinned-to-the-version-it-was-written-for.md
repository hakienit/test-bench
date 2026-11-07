# 0029: The automation link is case metadata outside versioned content, pinned to the version it was written for

Status: accepted
Ticket: TB-050

## Context
TB-050 stores which spec file, test title and commit implement a case (`automation`), so traceability is data, not a
naming habit. Q5 (approved) says a link change must not create a case version and must be audited. The link names
repositories and commits, which external accounts must not see. TB-053/054 will fill the link on commit; TB-061 needs
the same kind of record for its case-to-flow mapping ("valid for the version it was written for", TB-061 Q3).

## Decision
- `cases.automation` holds JSON `{specFile, testTitle, commit, forVersion}` or null (ADR 0028 migration). `specFile`
  and `testTitle` 1-300 characters, `commit` null or 7-40 hex characters, `forVersion` an integer from 1 to the case's
  version after the save; omitted, it is set to that version.
- It is **not versioned content**: changing only the link leaves `version`, `updatedAt` and `updatedBy` unchanged, writes
  no snapshot, and adds an audit entry `case.automation` (project, key, version, linked or cleared; no file or commit
  text). Snapshots never hold the link, so versions and cycle items cannot leak or freeze it.
- `executionType` `automated` requires a link (`400 automation automation-link-required`); the other types may hold one.
- **Drift** is shown, not prevented: a case at version 5 with `forVersion` 3 reads "Automation written for v3, case is v5".
- **External accounts never receive the property**: the server drops `automation` from every case it returns to an
  external account (case, list, case export). There is no other read path: snapshots and cycle items do not hold it.
- The same pattern is the rule for later per-version metadata (TB-061 flow mapping): stored outside the snapshot, keyed
  to the version it was written for, audited, no version bump.

## Consequences
- Easier: TB-053/054 can set the link on commit without bumping the case or invalidating a cycle; readers see staleness
  as a number comparison.
- Harder: two change paths in `updateCase` (content and metadata) that must both be audited; one PATCH can do both.
- Migration: one nullable column, no backfill (Q6: existing cases stay `manual`, the derived Auto/Manual badge stays).
  Rollback as ADR 0028 (restore the pre-migration backup).
- Local mode: no accounts, the link is always returned. Hosted mode: write with `cases.write` as any case field; internal
  members read it; external accounts get no `automation` property.
- Security: a new field that hides from one account kind is easy to leak through a new read path later; each new
  route or export that returns a case must reuse the same strip helper and get a test with an external account.
- Shared folder: the link travels in the case file and syncs without a version change (ADR 0030).
- `forVersion` is install-local: a synced or imported link ahead of the local version is lowered to it, and a save keeps a stored link that is ahead.

## Alternatives
- Link as versioned content (Q5 alternative): one change path, but every commit of a test would bump the case and a
  cycle pinned to the old version would show a stale link.
- A separate `case_automation` table with link history: keeps every past link, but the audit log already records changes
  and nothing reads the history.
- Hide the link with a new permission instead of the account kind: finer control, but a role migration for a field
  that only external accounts must not see.
