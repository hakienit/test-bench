# 0005: Hosted runs execute in a fresh container per run, started by a `runner` launcher service

Status: accepted
Ticket: TB-008

## Context
On a hosted instance `executeRun` spawns the project's own test tool as uid 1000 inside `app`. That code can
read `/run/secrets/*`, the whole data directory (database, every project's repository, artifacts and run
scratch), signal and read the server process, connect to the server's loopback port and Caddy's admin port
in the shared network namespace, connect to the `pdf` print socket, and probably reach the cloud metadata
endpoint. The spec (TB-008, 25 criteria) asks that run code reach none of this while runs keep working, and
that local mode stay unchanged. ADR 0002 already showed that `app` must keep Docker's default seccomp
profile, so nothing in `app` can create namespaces. Repositories are prepared by hand (`deploy/README.md`
section 4); the commands that prepare them run project code too.

## Decision
- **Run container.** On a hosted instance each run executes in a new container of the image the `runner`
  service runs (its own immutable image ID), removed with every process in it before the result is read; after a cancel, timeout or output limit `app`
  waits for the launcher's `GET /idle` (container removed) before it reads or removes the run's scratch folder,
  and keeps the folder if removal is not confirmed.
  Read-only root, tmpfs `/tmp`, `/home/node` and `/run` (so `/run/pdf` does not exist), pids limit, Docker's
  default seccomp, `no-new-privileges`, own PID and network namespace, IPC private, log driver `none`. It
  mounts, by subpath of the data volume and at the paths the server uses, only: `/data/repos/<name>`
  (read-write; a real folder directly under `/data/repos`), its own `test-bench/tmp/<runId>` and
  `test-bench/artifacts/<runId>`, and that repository's own browsers `ms-playwright/<name>` read-only at `/data/ms-playwright` when present
  (one project's Playwright never writes browsers another project runs). A repository location used by
  another project is refused (`repository-not-allowed`).
- **Start sequence.** The container starts as root with only `NET_ADMIN`, `SETUID`, `SETGID`, a constant
  environment (`PATH`, `HOME`, `TMPDIR`), working directory `/` and nothing from the request but arguments it
  never interprets. `deploy/run-entry.sh` adds `prohibit` routes for `169.254.0.0/16` and `168.63.129.16/32`
  with absolute binary paths, then `setpriv` drops to 1000:1000 without groups and runs `tini -g` with
  `packages/runners/src/run-exec.mjs`. That step, as uid 1000, checks that it holds no capability, that
  `NoNewPrivs` is set and that both blocked addresses fail at once, prints a sentinel line, reads the run's
  environment (suite variables and secrets) from a 0600 file `app` wrote in the run's scratch folder,
  changes to the working directory and replaces itself with the command (`process.execve`). Without the
  sentinel the launcher ends the run `confinement-failed`; the command never starts unconfined. Secrets
  never enter the container configuration Docker stores.
- **Network.** Run containers join a bridge network `<compose project>-runs` that the launcher creates
  (IPv6 off, inter-container traffic off) and refuses to use if one with that name differs. Not Caddy's
  namespace, so the server's `127.0.0.1:4319` and Caddy's admin port are out of reach. Everything else the
  VM reaches stays reachable, including the VM itself and Caddy's published ports (PM decision on spec
  question 2; a host firewall and an egress allowlist are a follow-up).
- **Launcher.** Compose service `runner` (`packages/runners/src/launcher.ts`) is the only holder of the
  Docker socket: uid 1000 with the socket's group (`TB_DOCKER_GID`), no capability, no network, read-only
  root, data volume read-only. It answers `app` on a Unix socket in the `runner-socket` tmpfs volume (`app`
  mounts it read-only) with one request type, builds containers only from its fixed template, refuses any
  repository that is not a real directory directly under `/data/repos`, runs one container at a time, stops
  and removes it when `app` hangs up, removes leftovers at start and refuses to serve below Docker Engine 26
  (API 1.45, volume subpath). The same template prepares repositories and browsers from an operator command
  (`prepare.ts`, run with `docker compose exec runner`), so no project code runs in `app` at any step. The
  data mount on the VM becomes a named volume bound to `${TB_DATA}`; every launcher mount is a subpath of it.
- **Server.** `--run-socket <path>` sends runs to the launcher. A hosted server (`--public-origin`) without
  it, or with an unreachable launcher, ends every run `runner-unavailable` before any secret is decrypted.
  The server reads files a run could have written (report, manifest, `package.json`, images) only through
  one helper: no symlink at the last step, a regular file, its real path inside the run's folder or the
  repository, checked on the open file descriptor; images only of finished runs. Local mode: unchanged.

## Consequences
- Criteria 1 to 5, 10, 11, 13, 14 and 25 hold by construction; 7 and 8 by routing and namespaces.
- Hosted mode: one more always-on container, one more image package (`iproute2`), one more VM setting
  (`TB_DOCKER_GID`). Whoever controls `runner` controls the VM; its input is only `app`'s socket and
  operator commands, and its fixed template never binds a host path (the VM's uid 1000 can be its admin user).
- Runs may write into their own checkout; that affects only that project. A run can reach the VM's own
  services (sshd) through the network gateway until the follow-up host firewall.
- Not provable on the laptop: the real metadata and Azure host endpoints, the bind-backed data volume,
  AppArmor on Ubuntu 24.04, GitLab's Docker-in-Docker.
- No schema or data change; old runs open. Rollback: deploy the previous image; `--remove-orphans` drops
  `runner`; the `data` volume points at the same host folder and can stay (never `down -v` on a VM).

## Alternatives
- Same container, another uid (spec option 1a): would meet 3 to 5 and 11 through file modes and ptrace
  rules, but needs root or `SETUID` in the internet-facing `app`, a uid per project, per-run cleanup and
  `NET_ADMIN` in Caddy's namespace; one missed path exposes everything again.
- One long-lived runner container for all runs: every repository mounted and `/tmp` shared (5, 14 fail).
- Docker socket in `app`: no extra service, but any server bug becomes root on the VM.
- No root stage; host firewall rules from `deploy.sh` or systemd instead: no root ever in a run container,
  and it also closes the VM's own ports. Not chosen now: the rules live outside the image and the deploy,
  are lost on reboot without a unit, cannot be proven on the laptop, and the launcher could not tell
  "blocked" from "nothing listens" on a host without a metadata service. Kept as the follow-up.
- A separate VM or gVisor per run: strongest, but a new host install and cost per environment.
