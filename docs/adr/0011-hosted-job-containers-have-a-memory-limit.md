# 0011: Hosted repository job containers have a memory limit; a job killed for it ends `out-of-memory`

Status: accepted
Ticket: TB-020

## Context
Every container the launcher starts ([ADR 0005](0005-hosted-runs-in-a-container-per-run.md)) has a pids limit but no
memory limit. A repository job step (fetch with its prune, checkout, install, browsers, adopt;
[ADR 0007](0007-hosted-git-fetch-into-a-git-directory-no-run-can-write.md)) runs git or the project's install
scripts and can use all of the VM's memory, so the kernel may kill `app`, `pdf` or `caddy` instead
([ADR 0010](0010-hosted-git-data-is-pruned-in-the-fetch-step.md), risk). The launcher has one slot, so at most one job
or run uses memory at a time. Suite runs are out of scope (PM): a cap there needs measured browser suites first. A
memory kill is a SIGKILL, like a timeout's or a cancel's stop, and the step's own exit code does not say which: when
only a child (npm, git) is killed, the step usually exits with its own non-zero code, not 137.

## Decision
- **Limit.** `runTemplate` takes an optional `memory` (bytes). When set, `HostConfig.Memory` and
  `HostConfig.MemorySwap` both get it (no swap on top). Only job steps and the operator's `prepare.ts` set it;
  run containers never do, so they are created exactly as before.
- **Setting.** The `runner` service reads `TB_JOB_MEMORY` (compose passes `${TB_JOB_MEMORY-2g}`: unset gives `2g`,
  a line set to empty stays empty): a whole number with an optional `k`, `m` or `g` (1024 based, case-insensitive),
  at least `512m`, spaces around it ignored. Anything else, empty included, makes the launcher and `prepare.ts`
  refuse to start with `invalid-job-memory`; no silent fallback.
- **Detection.** After a capped step ends with a non-zero exit code, the launcher inspects the container before it
  removes it; `State.OOMKilled` true turns the step's result into `out-of-memory`. A step that exits 0 is a success
  even if the kernel killed a child (the prune's `git repack` then reports `Cleanup failed: git was stopped`, as in
  ADR 0010). A step ended by the launcher's own abort (timeout, cancel, restart) returns `aborted` before any
  inspect, and the server has already decided `timeout` or `interrupted` when it hung up.
- **Channel.** The job's last NDJSON line is `{"error":"out-of-memory"}`, like `confinement-failed`; the server keeps
  it as the step's reason (`CLONE_REASONS`, `STEP_REASONS`), so clone, update, install and adopt end `out-of-memory`
  through their existing failure paths.

## Consequences
- One job can no longer take the VM's memory; it fails alone with a reason that names the setting. Sizing rule:
  `TB_JOB_MEMORY` plus `pdf` (2 GB) plus `app` must fit in the VM.
- Writes to the job container's tmpfs (`/tmp`, `/home/node`: npm's cache, downloads) count against the limit. A
  large install may need a higher value; the operator raises it in `.env`.
- `OOMKilled` is set from the container's memory cgroup events; if a VM's Docker does not report it, a killed job
  ends with its old reason (`clone-failed`, `install-failed`), as today. No wrong `out-of-memory` is possible
  without a kill.
- Security: no new mount, capability, route or request key; `Memory` is a limit, and `OomKillDisable` stays in
  `NEVER_SET`. The reason and the audit entry hold no output.
- Data: no migration; reasons are free text. Rollback: deploy the previous image (the variable is then ignored;
  rows with `out-of-memory` show the generic failure text of that image).
- Local mode: unchanged (no launcher; the variable is not read). Hosted: job steps capped, suite runs unchanged.

## Alternatives
- Exit code 137 as the signal: a timeout or cancel stop gives 137 too, and a killed child usually does not.
- One limit for jobs and runs: a too-low value turns passing browser suites into errors; not measured yet.
- Limits per step (fetch vs install): more settings with no measured need; one value covers all job steps.
- Leave swap to the VM (`MemorySwap` unset gives twice the limit when the VM has swap): the job would slow the VM
  instead of failing, which is the harm the cap prevents.
