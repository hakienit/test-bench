# 0062: AI code jobs verify a fresh checkout of the reviewed tree and contain agent processes in a Windows Job Object

Status: accepted
Ticket: TB-037 (the board's AI isolation ticket, not the icon work of ADR 0021)

## Context
Code jobs have been off by default since TB-036, because the TB-034/035 reviews left these issues open:
- A process the agent leaves behind can change the worktree between review and the verification run, which runs with
  the suite's secrets. On Windows nothing reaches such a process once the agent has exited. On POSIX a process with
  its own session leaves the process group.
- A changed file hard-linked to an outside file is staged with the outside content.
- A link whose `realpath` fails is skipped.
- A `.git` link is judged as a nested repository.

Today `linkModules` stages the worktree, compares it with the reviewed tree, rewrites the worktree and runs the suite
there. The page diff is read from the worktree when the page loads. The reviewed tree is already stored in the
`diff-ready` and `hunks-rejected` event details. Node has no Job Object API, and no native addon or helper executable
is added. The Windows statements below are to be confirmed by the spike that starts TB-037c.

## Decision
1. **What is reviewed is what runs.** A job's reviewed tree T is the newest tree in its `diff-ready` or
   `hunks-rejected` events.
   - The diff page shows `base..T`, read from git objects.
   - Verification checks T out into a new folder, `<data>/worktrees/<id8>-verify-<random>`. A temporary index is used,
     git starts in the git directory, and nothing in the agent's worktree is read.
   - The main checkout's `node_modules` is linked into that folder only.
   - A symlink entry in T whose target is absolute or leaves the folder is refused (`worktree-tampered`) before the
     folder exists.
   - A run with a worktree records its test commit as `unknown` without starting git there.
   - Commit still writes exactly T.
   - `changed-since-review` is no longer used by verify.
   - A job with no recorded tree is refused (`no-reviewed-tree`).
   - A job has at most one verify folder. It is removed whenever its run stops counting and the run is no longer queued
     or running, and at start-up. Its `node_modules` link is removed first, and no link is followed.
   - No migration.
2. **Links.** In the worktree walk:
   - Link rules run before the `.git` name rule, and a link named `.git` is refused.
   - A link whose `realpath` fails is refused, unless `stat` fails with ENOENT (dangling, allowed).
   - The `node_modules` link is no longer an exception.
   - After staging, a changed path (against the base) that is a regular file with a link count above 1 is refused.
3. **Containment, Windows.** Write agents and suite runs start through a helper: Windows PowerShell 5.1, started by its
   absolute path under `%SystemRoot%`.
   - The helper puts itself in a Job Object with kill-on-close and no breakaway, then starts the target. It passes the
     target's stdio and exit code through.
   - When the helper ends, normally or killed, everything left in the job ends.
   - A one-time check with a no-op target comes first. A success is cached.
   - If the check fails, Windows write agents are refused (`containment-unavailable`), and the probe fails, so no
     Windows write provider is verified. Suite runs fall back to today's tree kill and log one note per run.
   - Text agents, git and other processes are unchanged.
   - If the spike shows the helper cannot hold a detached child, that fallback is the permanent Windows behaviour.
     Only `containmentAvailable()` differs between the two outcomes.
4. **Containment, POSIX.** The process-group kill stays. A new probe step asks the agent to leave a detached process
   that writes a file 5 s later. If the file appears after the job ends, the check "descendant processes ended with the
   job" fails.
   - For a provider with no command tool, the check is informational.
   - Probe records carry `probe: 2`. Write providers verified by an older probe are unverified until probed again.
     Text providers keep their records.
5. Code jobs stay off by default. A provider and OS pair is called supported only after the manual real-CLI gate has
   passed on it.

## Consequences
- Easier: verification and commit no longer depend on the worktree after review.
- Harder:
  - Every write provider must be probed again.
  - A POSIX provider whose sandbox lets a detached process survive is refused, until a stronger sandbox (for example
    bubblewrap with a PID namespace) is added.
  - Windows write agents and suite runs start later, by an amount the spike measures. Machines that block Add-Type
    have no Windows code jobs.
- Residual risks:
  - On Windows, a process started through a system service (WMI, Task Scheduler, elevation) is outside the job.
  - On POSIX, a provider that passed the probe can still escape in a real job.
  - A hard link is found only after the outside bytes were hashed into the object store, unreferenced.
  - `git add` still runs in the agent-writable worktree.
  - The suite in T runs with its secrets by design.
- Local mode: as above.
- Hosted mode: shares `git.ts`, `AgentManager` and the probe, so this is a behaviour change there too. Hosted write
  providers become unverified until re-probed, and may then fail the new step on Linux. The link rules and the fresh
  checkout apply as well. Windows containment does not, because hosted runs on Linux. This is proven for local mode
  only.
- Rollback: revert the code, with no data step. Probe records then read as verified again. Older code never removes
  verify folders, and they hold output written with suite secrets. Delete `<data>/worktrees/*-verify-*` by hand after a
  rollback.

## Amendment (2026-11-28, TB-037): Windows containment is not available
The spike that starts TB-037c ended NO-GO. The Windows fallback of Decision 3 is therefore the permanent behaviour, for a
reason Decision 3 did not name: the helper does hold detached children, but the job handle is reachable.
- **Evidence.** A PowerShell helper with a kill-on-close, no-breakaway Job Object ended every descendant tried, on
  normal exit and on a hard kill, and refused breakaway. Arguments (empty ones included), stdin, stdout, stderr and exit
  codes passed through exactly, and a warm start took about 0.4 s. But the target, which holds no job handle itself, can
  open its parent Node process with default access rights, duplicate that process's handle to the helper, and through it
  the job handle. It can then allow breakaway, or keep the job alive after the helper is killed. Restricting access to
  the helper alone closes one hop only. WMI and Task Scheduler escape the job, as expected.
- **Decision.** No helper ships. `containmentAvailable()` returns false on Windows without starting anything, and
  `contained()` returns its argv unchanged.
  - Windows write agents are refused with `containment-unavailable`. The probe step "descendant processes ended with the
    job" fails with that detail, so no Windows write provider is verified, and a code job start answers
    `no-write-provider`.
  - Suite runs keep the tree kill and log `runner: containment-unavailable` once per run.
  - Text agents, POSIX and the rest of this ADR are unchanged.
- **Script agents.** `script` providers exist only behind `--insecure-agent-scripts` (tests and demos, no isolation
  promised). They are exempt from the refusal.
- **No longer true above.** There is no helper and no one-time check. Windows agents and suite runs start no later than
  before. Every Windows machine is affected, not only those that block Add-Type. A Windows suite run's descendant still
  outlives a root process that has exited, as before TB-037.
- **What would reopen it**, as a new ADR after the same spike, the handle path above included. Both options are untested:
  - a signed native helper that runs under another user, so the target cannot open the process holding the job;
  - a job with a restrictive security descriptor, a reduced-access handle and an explicit terminate on normal exit.

## Alternatives
- libuv's own job object: per the libuv source it holds only direct, non-detached children with silent breakaway,
  one job per server (to confirm in the spike). At best it covers the server's own death.
- A process-table watchdog: racy, so a process that starts and re-parents between polls is missed. It cannot be a
  guarantee.
- A precompiled helper `.exe` or a native addon: the strongest option, but a new signed artefact. Excluded for this
  ticket.
- Keep `changed-since-review` and run in the worktree: verification still executes agent-writable files.
- Keep the page diff on the worktree: a late process could show harmless files while a different T runs and is
  committed.
