# 0064: Accepting a visual baseline records the decision on the artifact and downloads a zip; Test Bench writes into no repository

Status: accepted
Ticket: TB-059
Supersedes: [ADR 0042](0042-accepting-a-baseline-writes-the-actual-image-into-the-local-working-folder-and-downloads-a-zip-on-hosted.md)

## Context
TB-059 slice c lets a person with `suites.manage` accept the actual image of a failed visual test as the new baseline
(criteria 54-62). ADR 0042 decided to write the image into the suite's repository folder on local instances and to
download a zip on hosted ones. Re-checked against the code before the build:

- Playwright (1.63 in the tree) attaches `<name>-expected.png` with the snapshot file's own absolute path when a
  screenshot differs, and when a missing snapshot is written; it copies the expected bytes into the output folder.
  Recording the repository path at run end (0042) still works.
- A written baseline is a change to a tracked file. A clone made by Test Bench (TB-043) then skips every update with
  `local-changes` until someone commits, so the next runs test old code without saying why the update stopped.
- A run with `worktree` set (an AI verification run) runs in a folder that is not the repository; a path taken from it
  and written into the repository would carry AI-run output into the working copy outside the code-job gates.
- Nothing in Test Bench overwrites a tracked file with bytes a run produced: starter tests refuse a folder inside a
  repository (ADR 0059), the shared folder writes only its own JSON files (ADR 0018), clones and updates are git's work.
- The audit log is admin-only, append-only and indexed by project, so it cannot tell a member whether an image was
  already accepted; a review queue and two people accepting at once need state on the record.

## Decision
- **No repository write, in either mode.** `POST runs/:runId/baselines` answers a stored zip (ADR 0041) whose entry names
  are the checked repository paths. The person unpacks it at the repository root and commits. Local and hosted answer
  the same.
- **Path at run end, as 0042.** The reporter sends per attempt `baselines: [{ name, path }]` for `*-expected.png`
  attachments outside `$TEST_BENCH_ARTIFACTS`, `path` relative to its working folder. Registration joins it to the
  suite's working folder, keeps it only when it stays inside the repository, has a folder segment ending `-snapshots`,
  has no `.git` segment, no character or segment Windows cannot unpack, and ends `.png`, and stores it (`/` separators) in `artifacts.baseline_path` on every row of
  the matching visual-diff group. Runs with `worktree` set record none.
- **The decision is on the actual image's row.** The next migration step adds `baseline_path`, `accepted_at` and `accepted_by`
  (the actor's name). The first accept of an image sets them (`WHERE accepted_at IS NULL`) and writes one audit row
  `artifact.baseline` in the same transaction, attributed by `withActor`, with project, run, result, case key, test,
  path and the image's SHA-256 (ADR 0063), so the row stands alone if the artifact is deleted later. A repeat
  accept of the same image changes nothing and answers the zip again (no second audit row).
- **Checks at accept, all before anything is recorded:** the result is failed (not flaky); the stored bytes still hash
  to the recorded `sha256` (null or different: `image-changed`; a hash is compared, never stored later); no image of
  the project for the same path from the same run or a later run was accepted with another hash (`baseline-changed`;
  runs order images, since the rows of one run share a registration time). The SQLite transaction makes two
  concurrent accepts deterministic: the same image is accepted once, a losing image is refused.
- The result, the run's status and the gate stay as they are (the gate is computed on read, ADR 0057). Excusing the
  failure before a new run stays quarantine or the gate override (`quarantine.manage`).

## Consequences
- Easier: one code path for both modes; Test Bench never writes outside its data directory for this feature, never
  touches a working copy, never freezes a clone's updates, and AI-run output cannot become a written baseline.
- Harder: on a local instance the person unpacks a zip instead of finding the file already in place (criterion 58 of
  the spec changes; the PM decides). Test Bench cannot see the team's working copy: "accepted" means "decided and
  downloaded", not "committed". A project with a custom `snapshotPathTemplate` outside `-snapshots` folders gets no
  accept (path not recorded), as criterion 60 asks.
- Local and hosted behave the same; hosted checks `suites.manage` (external accounts hold Viewer only and never pass).
- Migration and rollback: three nullable columns, no row rewritten; older code ignores them; dropping them loses the
  "accepted" display only, the audit rows stay.
- Reversible: writing into a local working folder can be added later behind the same route without a data change.
- Security: no path traversal or link following into a working copy is possible because nothing is written there; the
  zip's entry names pass `zipName` and come from a path checked at registration and again at accept.

## Alternatives
- Write into the local working folder (ADR 0042): what the spec asked, one step less for the person; but it overwrites a
  tracked file with run-produced bytes, freezes TB-043 updates and needs containment, link, lock and write-failure
  handling of its own.
- Record the acceptance only in the audit log: no migration, but members cannot read it and two accepts cannot be
  ordered.
- Hosted writes a branch to the connected GitLab repository: a push path that needs the review `ai.deliver` has; not
  approved (spec Q3).

## Amendment (2026-11-30)
As built, without changing the decisions above:
- The step is migration 32 (`packages/core/src/db.ts`); TB-061b and TB-046 took 30 and 31. Besides the three columns
  it creates the partial index `artifacts_baseline` on `(project_id, baseline_path)` for rows with `accepted_at` set,
  which serves the `baseline-changed` check and the gallery's review filter. A later step that drops the columns drops the index first. Older
  code does not ignore the columns, as said above: it refuses a database newer than itself, so rolling the code back
  means restoring the backup taken before the step (`docs/architecture.md`, section 9.7).
- `baseline-changed` and the review queue compare images of the same project and the same repository (the runs'
  suites; a deleted suite or repository matches only another such run), not of the whole project.
- `checkBaselinePath` is stricter than listed above: the path must also be NFC with no invisible character, and no
  segment may be a Windows device name or an 8.3 `git~N` name. See `docs/architecture.md`, section 5, "Visual review
  and new baselines".
