# 0010: Hosted git data is pruned in the fetch step when it passes 1 GB

Status: accepted
Ticket: TB-018

## Context
[ADR 0008](0008-hosted-repository-update-syncs-from-the-last-good-commit-inside-the-run-turn.md) never prunes
`/data/git/<folder>`: each update adds the new tip's objects, and at 2 GB (the whole directory, `treeSize` in
`repo-job.mjs`) updates fail `too-large` until an operator removes both folders. TB-018 makes updates clean up
themselves, only above 1 GB, with no new route, state, reason or launcher operation, and a repository already stuck
at `too-large` must recover with "Update now". The next update reads the last good commit (`base`) for its sync and
lockfile check, so its objects must survive even when the branch ref has moved past it. A stuck repository cannot
fetch before it is cleaned. Git work stays out of `app` and the `runner` service (ADR 0005, 0007). `git prune` runs
`gc.recentObjectsHook` commands from the repository config (git 2.42+), and a `GIT_CONFIG_COUNT` entry cannot remove
a value already in the file.

## Decision
- **Where.** A phase of `repo-job.mjs fetch` in the existing fetch container (git directory read-write, the job's
  scratch folder, no checkout), before `ls-remote`. Launcher, `update` body and containers are unchanged; the
  prune's git children get the ADR 0007 environment without the credential header.
- **When.** Every fetch first removes stale lock files a killed git left (`shallow.lock`, `HEAD.lock`,
  `config.lock`, `packed-refs.lock`, `*.lock` under `refs/`, `objects/pack/*.keep`) and the temporary packs
  (`objects/pack/.tmp-*`, `tmp_*`; regular files only): one
  launcher slot and `repository-busy` mean no other git process uses the directory. Then it measures with
  `treeSize`; above 1 GiB it prunes.
- **How.** The git config may hold only the keys `git init --bare` and `repo-job.mjs` write, else no prune. The
  base, when it resolves, is pinned as `refs/test-bench/base`. Then it deletes the refs of earlier branches (all
  `refs/heads` and `refs/remotes` except the current branch and its `origin` twin), so only the current branch tip,
  the new tip and the base survive. Then `git repack -a -d -q` (`repack.writeBitmaps=false`, `pack.threads=1`,
  `pack.windowMemory=256m`, `core.bigFileThreshold=64m`) and `git prune --expire=now`. No `git gc`, `gc --auto` or
  maintenance.
- **Limits.** 5 minutes for the prune inside the update's 10; at the deadline the prune's whole process group (git
  and its children) is killed and the update goes on.
  Still above 2 GiB afterwards: exit 14 (`too-large`) before any network call.
- **Report.** `Cleaned up git data: <before> to <after>` or `Cleanup failed: <reason>` (fixed reasons, among them "git was stopped") on stdout,
  kept as the repository's output for members also on success; a `TEST_BENCH_PRUNE` marker gives the server the
  byte sizes for the `repository.update` audit entry (`pruned`, `sizeBefore`, `sizeAfter`).

## Consequences
- Updates no longer fail `too-large` through growth alone. Tip plus base above 2 GB still fails, with a text that
  says so. A checkout above 1 GB prunes before every update (minutes before a run); accepted by the PM.
- A stop mid-prune leaves a valid directory: the base is pinned first, repack writes the new pack before removing
  old ones, prune removes only unreachable objects, the next fetch clears locks. The stored commit changes only on
  success.
- Risk: the repack is bounded by its git settings, not by the container. A memory limit on the fetch container is a
  follow-up, not built.
- Security: no new container, mount, request key or token path; the allowlist keeps config-named commands out of
  the prune. The fetch itself still reads the config as before (ADR 0007).
- Data: no migration. `refs/test-bench/base` stays in the git directory and older images ignore it. Rollback:
  deploy the previous image; pruned directories are valid for it.
- Local mode: unchanged. Hosted: a checkout's own `.git` (hand clones) is never pruned; the fetch container never
  mounts a checkout.

## Alternatives
- `git gc --prune=now`: one call, but adds reflog, pack-refs, rerere, worktree and commit-graph work and reads more
  config; the two plumbing calls are the part needed.
- A token-free `prune` container in the `update` operation: no credential in the process, but one more container
  per update, or the launcher measuring folders, for work the fetch container can do without giving git the token.
- A new launcher operation called by `app`: grows the closed operation set and adds a round trip.
- Prune after the fetch: a repository stuck above 2 GB could never fetch.
- Fresh re-clone when too large: loses `node_modules` and untracked files and reinstalls every time.
