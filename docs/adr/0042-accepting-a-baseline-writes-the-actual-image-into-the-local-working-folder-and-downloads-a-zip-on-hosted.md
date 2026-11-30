# 0042: Accepting a baseline writes the actual image into the local working folder and downloads a zip on hosted

Status: superseded by 0064
Ticket: TB-059

## Context
TB-059 slice c lets a lead accept the actual image of a failed visual test as the new baseline (criteria 57-62). The
baselines live in the tested project's repository (Playwright `*-snapshots` folders). The spec rules: local mode writes
into the repository's working folder and commits nothing; hosted mode changes no repository file and downloads a zip of
the actual images under their repository paths (Q3 default, approved); a path that leaves the repository or is not a
`-snapshots` file is refused; the permission is `suites.manage` (Q2 default, approved; no new permission).

Test Bench does not know the baseline path today. Playwright's screenshot assertion attaches the expected image with the
snapshot file's own path (inside the repository, outside the run's output folder), so the reporter drops it, and the
output folder holds only a copy named `<name>-expected.png`. On hosted the repository is Test Bench's own checkout
([ADR 0007](0007-hosted-git-fetch-into-a-git-directory-no-run-can-write.md)), not the team's working copy.

## Decision
- **Record the path at run end.** The reporter adds, per attempt, `baselines: [{ name, path }]` for each attachment named
  `*-expected.png` whose file lies outside `$TEST_BENCH_ARTIFACTS`, with `path` relative to the run's working folder.
  The server resolves it against the suite's repository and working folder, keeps it only when it stays inside the
  repository, has a folder segment ending `-snapshots` and ends `.png`, and stores the repository-relative path (`/`
  separators) in a new nullable column `artifacts.baseline_path` on the rows of that visual-diff group. Unknown: null,
  and the viewer says the baseline path was not recorded.
- **Accept** is `POST runs/:runId/baselines` with the `actual` artifact ids. Every path is checked again (lexically, then
  on disk locally), so a row changed by hand is refused with `baseline-path-invalid`.
- **Local:** the image is read through the contained open and written into the suite's repository folder: the real path
  of the deepest existing folder must lie inside the repository's real path, an existing target must be a regular file
  (never a link), and the bytes go to a temporary file beside it that is renamed over the target. Nothing is staged or
  committed. The page says "Written; commit it in your repository".
- **Hosted:** no repository file is touched; the answer is a stored zip (ADR 0041) whose entry names are the checked
  repository paths.
- Each accepted image gets an audit entry (project, run, test, path, written or zip); the result keeps its status.

## Consequences
- Easier: a lead updates baselines without finding the right file by hand; the zip unpacks at the repository root.
- Harder: the path depends on Playwright attaching the snapshot's own path; a version that stops doing so gives "not
  recorded" (QA proves it with the tree's Playwright). Writes into a user's working folder are a new kind of write.
- Local mode: writes only inside the suite's repository folder, as the same desktop user. Hosted mode: read-only towards
  repositories; the download is an internal, audited read.
- Migration: one nullable column; old rows read null (no accept for them). Rollback: restore the pre-migration backup;
  files already written stay in the working folder, uncommitted, for the user to keep or discard.
- Security: path traversal and link-following are the risks; both checks run at accept time, not only at run end.

## Alternatives
- Hosted writes a branch to the connected GitLab repository (Q3 alternative): more work and a push path that needs the
  review `ai.deliver` has; not approved.
- Compute the path from the project's `snapshotPathTemplate`: duplicates Playwright's template logic and breaks with any
  custom template.
- Zip in both modes: one code path, but local users then copy files by hand, which the spec rules out (criterion 58).
