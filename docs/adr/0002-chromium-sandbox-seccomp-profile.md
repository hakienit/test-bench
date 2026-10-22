# 0002: Hosted PDF printing runs in a separate `pdf` container whose seccomp profile lets chromium keep its sandbox

Status: accepted
Ticket: TB-004

## Context
PDF export in the image answers 503 `pdf-failed`: chromium, run by `packages/reports/src/pdf.ts` as uid 1000,
stops with "No usable sandbox". QA proved the cause on Docker Desktop: Docker's default seccomp profile
allows `clone` and `unshare` with namespace flags only to containers holding `CAP_SYS_ADMIN`, so chromium's
user-namespace sandbox cannot start. With `seccomp=unconfined` the same image prints; the kernel allows user
namespaces. Debian's setuid helper (`chromium-sandbox`) also fails under the default profile, and running as
root needs `--no-sandbox`. The PM decided that the sandbox may be turned off only as a fallback, once the
sandbox-keeping options fail (spec TB-004, open question 1).

A first version of this decision put the profile on the `app` container. `security-reviewer` rated it high:
`app` also runs project code started by `runs.start` (Member role), and with the profile that code ran
`unshare -Urn` and held every capability over a new network namespace, which reaches nf_tables, net-sched
and AF_PACKET kernel bugs: a path from the container to root on the VM. The PM chose a separate print
container over the `--no-sandbox` fallback.

## Decision
- `deploy/compose.yaml` gets a `pdf` service: the same image, entrypoint `tini -- node
  /app/packages/reports/src/print-server.ts /run/pdf/print.sock`, `network_mode: none`, `read_only: true`,
  tmpfs `/tmp`, `HOME=/tmp`, `cap_drop: [ALL]`, `no-new-privileges`, pids and memory limits, no `/data`
  volume, no secrets, its own socket health check. Only this service runs with
  `security_opt: seccomp=.../release/pdf-seccomp.json`.
- `deploy/pdf-seccomp.json` is Docker's default profile (moby tag `docker-v29.9.2`,
  `vendor/github.com/moby/profiles/seccomp/default.json`, identical to `github.com/moby/profiles/seccomp`
  v0.2.4) with two rules, both excluding s390 and s390x where `clone`'s first argument is not the flags:
  `clone` and `unshare` with `CLONE_NEWUSER`; `clone` with `CLONE_NEWPID` as its only namespace flag, which
  chromium's zygote needs inside its own user namespace (without a user namespace the kernel still asks for
  `CAP_SYS_ADMIN`, so the rule adds nothing to the first).
- `app` goes back to Docker's default profile. It hands the print HTML to `pdf` as HTTP over a Unix socket on
  a shared tmpfs volume `pdf-socket` mounted at `/run/pdf` (64 KiB, uid 1000, mode 700 set by the volume options; socket
  mode 600). `app` mounts it read-only, so a process in `app` can connect but cannot replace the socket. The server gets `--pdf-socket` from `entrypoint.sh`;
  without it (local mode) `htmlToPdf` prints with the computer's browser exactly as before.
- `pdf.ts` keeps its chromium command line: no `--no-sandbox`, no `--disable-setuid-sandbox`.
- `scripts/check-image-pdf.mjs` starts the `pdf` service the way compose does and prints from a second
  container under the default profile; CI's `build-image` runs it before `docker push`.

## Consequences
- Chromium keeps both sandbox layers. Project code in `app` never gets user namespaces; to reach them it
  must send HTML to the socket and break chromium's renderer and then its sandbox, inside a container with
  no network, no data, no secrets and no capability except `SYS_CHROOT`, which uid 1000 cannot use under
  no-new-privileges (it only keeps the profile's `chroot` rule for the new user namespace).
- The socket accepts any HTML from any uid 1000 process in `app`, including script-bearing pages that the
  report CSP would have blocked. That is the residual path above; watch chromium security releases.
- One more container per environment (memory for chromium moves there) and one more health check. The
  profile is a copy: refresh it from the new moby tag whenever the VMs' Docker Engine is upgraded.
- Not verified: AppArmor on the Ubuntu 24.04 VMs (`kernel.apparmor_restrict_unprivileged_userns`; the PM
  accepted checking it at the dev deploy) and the check under GitLab's Docker-in-Docker. If AppArmor blocks
  user namespaces in `pdf`, do not use `apparmor=unconfined`, `SYS_ADMIN` or a host sysctl; a new ADR
  decides between a host AppArmor profile for `pdf` and the `--no-sandbox` fallback, with the PM.
- Hosted mode: existing environments get the service with the next normal deploy; `deploy.sh` is unchanged
  (`--remove-orphans` also drops `pdf` on a rollback). The laptop trial copies `pdf-seccomp.json` instead
  of `app-seccomp.json`. Local mode: unchanged.
- No data or schema change. Rollback: deploy the previous image; PDF export breaks again, nothing else.

## Alternatives
- Profile on the `app` container (the first version): rated high by `security-reviewer`, above.
- `--no-sandbox` in `pdf.ts`: rated medium-low; no new container, but chromium parses user text unsandboxed.
  Not chosen: the PM keeps the sandbox while a way works.
- `chromium-sandbox` setuid helper: fails under the default profile and adds a setuid-root binary.
- `cap_add: [SYS_ADMIN]`, `seccomp=unconfined` or a host sysctl: grant far more than namespace creation.
