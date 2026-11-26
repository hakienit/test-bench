# 0051: A document version updates its requirement rows in place, keeps replaced text as revisions and flags linked cases

Status: accepted
Ticket: TB-058

## Context
TB-058d lets a member upload a new version of a loaded document, see a diff (new, changed, removed, unchanged), confirm
it, and re-review the cases linked to changed requirements. A document is one `documents` row; its requirements are
rows of `requirements` with `document_id`, `anchor` and `body` (ADR 0039). Cases, proposals, coverage, generation and
the case checks (ADR 0046, check B2) all point at requirement rows by id or by key, and keys are unique per project.
The original file is never stored, so a diff can only compare the new extraction with the stored rows. Nothing may be
deleted: a removed requirement keeps its record and its cases. Previews live in server memory (ADR 0039).

## Decision
- A version changes the same rows. A matched requirement keeps its id and its key; its anchor and section follow the
  new file. Matching, in order, one-to-one, over all of the document's rows including removed ones: the candidate's
  own ID equals the stored key; else the same section number and the same title (lower-case, whitespace collapsed);
  else the same title when it is unique among the unmatched rows on both sides. Unmatched candidates are new;
  unmatched live rows are removed. A new row whose generated key (`<prefix>-<section or ordinal>`) is already taken in
  the project gets `-v<version>` appended; an own ID that is taken stays a row error as in 058a.
- "Changed" means the requirement text differs after collapsing whitespace. A title, anchor or section difference
  alone updates the anchor and section, writes no revision and flags nothing.
- Migration 22: `documents.version` (1 for every existing row), `requirements.section` (`''`),
  `requirements.document_version` (1) and `requirements.removed_at` (null); new tables `requirement_revisions`
  (the title, anchor and text a change replaced, keyed by requirement and the document version they belonged to) and
  `case_review_flags` (case, requirement, document version; one row per pair). Constant defaults: no row is rewritten.
- Confirm runs in one transaction: a conditional `UPDATE documents ... WHERE id = ? AND version = <base>` (no change
  means another confirm won: 409 `document-busy`), then revisions, row updates, new rows, `removed_at`, and a flag for
  every non-deprecated case linked to a changed requirement. The server also refuses a second confirm of the same
  document while one is in flight (same 409). An identical file (same SHA-256 as the current version) writes nothing.
- A flag clears when the case gets a new version through `updateCase` (form, import) or when a member marks it
  "still valid" (audit `case.still-valid`, no version). B2 reads the flags and `removed_at` on read.

## Consequences
- Easier: case links, coverage, proposals, keys and URLs stay valid across versions; "previous text" is one table;
  "To review" and B2 are one indexed lookup.
- Harder: a section retitled without an own ID reads as removed plus new (its cases keep their link to the removed row
  and show B2 not met). Keys are identifiers, not locations: `SRS-3.2` may later sit at §3.3. A shared-folder sync that
  brings a teammate's case version does not clear a local flag (flags are local, like the text).
- Migration and rollback: additive only; requirements loaded by 058a read version 1, no section (matched by own ID,
  by the `§` number in their anchor, or by title). The previous build refuses the newer database; restore the
  automatic backup taken before migration 22 (versions confirmed after the upgrade are lost by that restore).
- Local mode: same calls, no account. Hosted: upload and confirm need `cases.write`, the flag list and requirement
  detail `view-internal`, "still valid" `cases.write`; external accounts get 403 and blank version fields in lists.
- Security: no new parser or process; text of earlier versions is as internal as the current text and never synced;
  audit entries hold counts only. Watch: `GET requirements/:id` returns every revision's text (bounded by 100,000
  characters per version).

## Alternatives
- New requirement rows per version and relink the cases: keeps rows immutable, but every case link, coverage row,
  proposal and key would move on each upload, and keys clash with the rows they replace.
- Compare timestamps on read (requirement changed after the case's last version) instead of flag rows: no table, but
  "still valid" must not change the case version (criterion 89), so an acknowledgement still has to be stored.
- Only an in-memory per-document lock: enough inside one process, but a preview diffed against version N could still
  be applied over version N+1; the base-version check catches that and is what makes the lock safe.
