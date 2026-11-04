# 0015: Hosted run containers have a memory limit and sized tmpfs; a run killed for it ends `out-of-memory`

Status: accepted
Ticket: TB-023

## Context
[ADR 0011](0011-hosted-job-containers-have-a-memory-limit.md) capped repository job containers and left suite run
containers ([ADR 0005](0005-hosted-runs-in-a-container-per-run.md)) without a limit until browser suites were
measured. A browser suite can still take the VM's memory, so the kernel may kill `app`, `pdf` or `caddy`; a run whose
test tool is killed ends `error / runner-failed`, whose text says the tool stopped before running tests. The run's
tmpfs mounts (`/tmp`, `/home/node`, `/run`) have no `size=`, so writes there grow until the VM runs out of RAM. The
launcher has one slot, so at most one capped container exists at a time. The detection (`step()` inspects a capped
container that exits non-zero) and the channel (`{"error":"out-of-memory"}`, read by `post()` for `/run` too) exist.
The PM chose to build with the proposed values and check them on dev instead of measuring first (2026-11-04).

## Decision
- **Limit.** Every run container gets `HostConfig.Memory` and `HostConfig.MemorySwap` equal to `TB_RUN_MEMORY` (no
  swap on top, as for jobs). `runTemplate` takes `run: true` for a suite run: it then requires a memory of at least
  `MIN_RUN_MEMORY` (1 GiB), else `template-not-allowed`.
- **Tmpfs sizes.** With `run: true` the template appends fixed sizes to the run's tmpfs options: `/tmp` `size=1g`,
  `/home/node` `size=256m`, `/run` `size=16m`. They are constants in the template, not settings and not caller input.
  Job containers keep the unsized map.
- **Setting.** The `runner` service reads `TB_RUN_MEMORY` (compose passes `${TB_RUN_MEMORY-3g}`), with the grammar of
  `TB_JOB_MEMORY` and a floor of 1 GiB. Anything else, empty included, stops the launcher (and `prepare.ts`, which
  reads the same options) with `invalid-run-memory` before it listens.
- **Detection and channel.** Unchanged code: a run that exits non-zero is inspected before its removal; `OOMKilled`
  true makes the last line `{"error":"out-of-memory"}`, and the server ends the run `error / out-of-memory` with no
  results. Exit 0 is never inspected; an abort is never inspected.
- **Text.** The hosted run page reads `HOSTED_RUN_ERRORS["out-of-memory"]`, which names fewer workers and
  `TB_RUN_MEMORY`.

## Consequences
- One run can no longer take the VM's memory or fill its RAM through tmpfs. Sizing rule: `TB_RUN_MEMORY` plus `pdf`
  (2 GB) plus `app` fits the VM; 3 GiB leaves about 1 GiB on an 8 GiB VM, production raises it in `.env`.
- tmpfs and `/dev/shm` pages count against the limit: the sized tmpfs (about 1.3 GiB) plus the 512 MiB shm can take
  about 1.8 GiB of 3 GiB if a suite fills them. A full `/tmp` fails the suite's own write (ENOSPC) first.
- The values are not measured. A suite that passed before may now end `out-of-memory`; the operator raises
  `TB_RUN_MEMORY` and runs `deploy.sh`, or the suite uses fewer workers. Check the sample and a heavy suite on dev.
- A run killed for memory shows no cases, even if some finished; a partial report could show a pass the kill voided.
- Security: no new mount, capability, route or request key; `OomKillDisable` stays in `NEVER_SET`; the tmpfs options
  are constants, so no caller can add a mount option. The reason holds no output.
- Data: no migration; run `errorCode` is free text. Rollback: deploy the previous image (the variable is then
  ignored; a stored `out-of-memory` run shows the raw code there).
- Local mode: unchanged (no launcher; the variable is not read). Hosted: runs and jobs capped by separate settings.

## Alternatives
- One setting for jobs and runs (`TB_JOB_MEMORY`): browsers need more than git and npm; raising it for runs raises
  every job step too, and a value fit for jobs fails browser suites.
- A limit per project or per suite: needs a permission, a UI and a schema change, with no need while one slot runs
  one container at a time. Possible later on top of the instance value.
- Tmpfs sizes as settings: more knobs with no measured need; the memory limit already bounds them.
- Do nothing until measured: leaves the outage risk open; the setting can be raised without a new image.
