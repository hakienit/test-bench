# 0008: A hosted repository update syncs tracked files from the last good commit, inside the run's own turn

Status: accepted (the form of `base` is amended by [ADR 0009](0009-hosted-update-base-is-the-full-commit-id.md)); its size consequence ("never pruned") is superseded by [0010](0010-hosted-git-data-is-pruned-in-the-fetch-step.md)
Ticket: TB-004

## Context
TB-004 updates a GitLab-connected checkout before every run, on "Update now" and after a branch change. GitLab
wins on tracked files, untracked files stay (both ignored ones such as `node_modules` and files a run wrote), and a
file removed at the new tip must disappear. A failed update must not block the run: the run uses the last good
code and says so. [ADR 0007](0007-hosted-git-fetch-into-a-git-directory-no-run-can-write.md) planned `update` as
the clone body; as built, the clone's checkout step starts from an empty index in `/tmp`, so it cannot tell which
files the previous commit tracked: it removes leftovers with `git clean`, which would also remove the untracked
files TB-004 keeps. The launcher has one container slot; repository jobs are served before runs
(`apps/server/src/runs.ts`). TB-003's `gitReady` treats `waiting` as not ready, which would refuse runs while an
update waits.

## Decision
- **Operation.** The launcher gets `POST /job` `update`: `{ op, jobId, repository, url, branch, base }`, where
  `base` is the 12-character commit the checkout last received (the database's last good commit) or `null`. The
  checkout folder must exist; the git directory may be absent (an adopted hand clone's first update) and is then
  created. Same fetch and checkout containers, mounts and token path as a clone (ADR 0007). An update never runs
  the pre-clean, post-clean or `git clean` steps and never removes a folder. On the server, clone and update share
  one job (`fetchJob` in `apps/server/src/repositories.ts`); before the token is decrypted, an update checks the
  host, that the folder is present (`folder-missing`) and still this repository's (`folder-in-use`), and that the
  launcher answers (`runner-unavailable`).
- **Sync from the base.** The checkout step loads `base`'s tree into its private index (`git read-tree <base>`,
  no work-tree change), then `git read-tree --reset -u HEAD`. This is `git reset --hard` from the base: files
  tracked at the base and gone at the tip are removed, tracked files are rewritten, an untracked file at a newly
  tracked path takes GitLab's content, every other untracked file stays. Without a usable base (adopted folder,
  git directory recreated) it writes the tip without removing anything.
- **Dependencies.** The fetch step reports `lockfileChanged` (`git diff-tree --quiet <base> HEAD --
  pnpm-lock.yaml package-lock.json`; true without a base). Only then does the install and browsers sequence of
  TB-003 follow, in the same slot.
- **Place in the queue.** The update before a run is part of that run's turn, not a lane job: update, install
  when needed, then the suite, with nothing in between. Its 10-minute limit is its own; the suite's timeout
  starts when the suite starts. "Update now" and the update after a branch change are repository-lane jobs as
  TB-003 built them (served before runs, one per repository). While a run's update or install runs, the
  repository counts as busy. The run's `code.phase` goes `waiting`, `updating`, `installing` (only when a lockfile
  changed), `ready`. An update that fails `runner-unavailable` refuses the run (`error / runner-unavailable`, as
  without a launcher); its phase is `ready` with commit and reasons null, so the run shows no warning.
- **Ready.** `ready` becomes `(commit !== null || adopted) && state !== "cloning"`: a repository with code stays
  runnable while an update waits or runs; a first clone still blocks runs.
- **Stops.** Cancel, restart and timeout stop the update at once. A stop during the checkout step can leave a mix
  of the two commits; the next update repairs it because it starts from the database's last good commit.
- **Size.** The 2 GB limit keeps counting the whole git directory.
- **Host check.** The host is checked before every token-sending path: "Update now" and a branch save answer 400
  `host-not-allowed`; the automatic update fails with reason `host-not-allowed` and sends nothing. A branch save
  alone needs no token and answers `409 repository-busy` while a job or a run's update holds the repository.
- **Audit.** `repository.update` with `trigger` (`manual`, `run`, `branch-change`) and the outcome;
  `repository.branch-change` for the save. A run's update and its install (`repository.install`) name the `runId`
  instead of an account.

## Consequences
- Criteria 15 to 20 of TB-004 hold with one extra git call; the token path, mounts and git environment of ADR 0007
  are unchanged, so criteria 52 to 56 rest on the same argument: the fetch container never sees a checkout, and
  the checkout container has no token and mounts the git directory read-only.
- Untracked files a run writes now survive updates. They stay inside one project's checkout (TB-008 refuses
  shared folders), but they can steer the next install (`.npmrc`, `.pnpmfile.cjs`) or be picked up by a later
  suite. Same trust domain as the run that wrote them.
- The git directory grows by each update's new objects and is never pruned; at 2 GB updates fail `too-large`.
  Recovery: an operator removes `/data/repos/<folder>` and `/data/git/<folder>`, then "Try again" makes a fresh
  clone. A prune step is the follow-up if this happens in practice.
- Data: migration 10 adds the nullable column `runs.code` (JSON). No existing row is rewritten; old runs read as
  "no update". Run lists read the codes of a page in one query (`runCodes`). Rollback: restore the migration backup and deploy the previous image; the run warnings recorded
  since are lost.
- Local mode: unchanged; no update, no `code` key in any run response. Hosted mode: every run on a connected
  repository spends one fetch and one checkout (seconds when nothing changed) before its suite.

## Alternatives
- Reuse `clone` with `fresh: false` and drop `git clean`: smallest diff, but a file removed on GitLab would stay in
  the checkout forever and a deleted test would keep running.
- Keep the index in a persistent per-repository folder writable by the checkout container: also correct, but one
  more folder tree and mount per repository, and an index that a stopped checkout can leave inconsistent.
- The run's update as a repository-lane job: another job could slip in between the update and the suite, and the
  run page would need a second waiting phase. Rejected.
- Count only this update's download against 2 GB: avoids `too-large` from growth, but lets the git directory grow
  without limit on the data disk.
