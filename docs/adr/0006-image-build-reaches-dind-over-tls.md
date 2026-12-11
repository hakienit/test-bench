# 0006: The image build job reaches its Docker daemon over mutual TLS

Status: accepted
Ticket: TB-009
The hosted pipeline is not defined in this repository; the last commit that held it is `03060ff`.

## Context
`build-image` builds, checks (TB-004, `scripts/check-image-pdf.mjs`) and pushes the release image through a
`docker:27.3.1-dind` service on plain `tcp://docker:2375` with `DOCKER_TLS_CERTDIR: ""`. The daemon accepts
any client that can reach it. On a runner host that runs other jobs on a shared network, another job could
tag or retag the image between the PDF check and the push, and the push then runs with the registry
credentials of ADR 0003. Which runner executes the job, and how it is configured, is not in this repository;
the runner owner is not named yet (TB-009 open question 1).

## Decision
- `build-image` sets `DOCKER_HOST: tcp://docker:2376`, `DOCKER_TLS_CERTDIR: "/certs"`,
  `DOCKER_TLS_VERIFY: "1"` and `DOCKER_CERT_PATH: "/certs/client"`. The dind service generates a fresh CA,
  server and client certificate per job and only accepts clients that present that client certificate.
  The plain port is no longer used anywhere in `.gitlab-ci.yml`.
- Every docker call of the job, the TB-004 PDF check included, goes through these variables; the check
  script inherits the environment and its containers run with `--network none`, so TLS does not reach them.
- The runner must make `/certs/client` visible to the job container (self-managed Docker executor:
  `volumes = ["/certs/client"]` in `config.toml`). That is a runner requirement, documented in
  `deploy/README.md` section 1 step 6, not something the repository can enforce.
- `scripts/ci-config.test.mjs` pins the four values and the absence of `2375`.

## Consequences
- Another job on the same host can still reach the daemon's port but cannot drive it without the job's
  client certificate. The certificates live only as long as the job's service.
- Harder: the pipeline now depends on a runner setting. If `/certs/client` is not shared, `build-image`
  fails on a missing `ca.pem` or `cert.pem`; no image is pushed, so nothing wrong is deployed, but the dev
  deploy is blocked until the runner is fixed or the change is reverted. The first run is therefore an
  `-rc` tag pipeline on the branch head, run by the human DevOps, before the merge.
- A project CI/CD variable named `DOCKER_HOST`, `DOCKER_TLS_VERIFY`, `DOCKER_CERT_PATH` or `DOCKER_TLS_CERTDIR` would override the job's value; only Maintainers can set
  one (same trust as editing `.gitlab-ci.yml`), and none may use that name.
- Rollback: revert the variables commit (back to plain 2375); no data, schema or app change.
- Local mode and hosted mode of the app: untouched; this is CI configuration only.

## Alternatives
- `FF_NETWORK_PER_BUILD: "true"` with plain 2375: hides the daemon on a per-job network but leaves it open
  to anything on that network, and depends on runner support the repository cannot test. It stays the
  fallback if the runner cannot share `/certs/client` (TB-009 open question 1; the spec is then revised).
- Bind the host's `/var/run/docker.sock`: every job controls the host daemon; worse isolation.
- Rootless dind or a per-project or ephemeral runner: stronger, but needs runner ownership we do not have
  yet; a later ticket.
- Keep plain 2375: the low finding of the TB-005 review stays open.
