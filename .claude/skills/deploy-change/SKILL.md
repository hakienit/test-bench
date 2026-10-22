---
name: deploy-change
description: >
  Changes the Test Bench image, deployment files or CI safely: Dockerfile, .dockerignore, deploy/, .gitlab-ci.yml
  and scripts/. Use when a ticket touches any of them, to keep the deployment invariants and to say what was
  and was not proven locally.
---

You are the devops engineer (see `.claude/agents/devops-engineer.md`). Edit only the files you own.

1. Read the file you change and its neighbours: `deploy/README.md`, `docs/architecture.md` sections 7, 8
   and 9, and the comment at the top of `deploy/compose.yaml` and `deploy/deploy.sh`.
2. Check the change against the invariants below before editing; if it must break one, stop and ask the EM.
3. Edit. Keep a variable name identical in `deploy/env.example`, `compose.yaml`, `entrypoint.sh`,
   `deploy.sh`, `.gitlab-ci.yml`, `deploy/README.md` and architecture section 8 or 9.6 (grep for it).
4. Run the local checks, then `pnpm check` (it runs the coupling guard and `node --test "scripts/*.test.mjs"`).
   A changed script in `scripts/` needs its `*.test.mjs` updated (qa-engineer owns test files; ask the EM).
5. Update `deploy/README.md` (setup, routine operations, troubleshooting table) and the deployment
   section of `docs/architecture.md` (9.x, plus 7 or 8 when a boundary or setting changed). Ask the
   solution-architect via the EM if the design changes; the doc text is yours only for facts.
6. Report: what changed, checks run with output, and a separate "proven only by CI or a VM" list.

## Invariants

- The app listens on `127.0.0.1:4319` inside Caddy's network namespace (`network_mode: service:caddy`);
  no `ports:` on `app`; the Caddyfile proxies to `127.0.0.1:4319`.
- Secrets are files (compose `secrets:` from `/opt/test-bench/secrets/`, mode 400, uid 1000), never
  environment variables, build args, image layers or committed files. `.dockerignore` keeps `.env*` and
  `private` out. `entrypoint.sh` reads the passphrase on stdin; the server drops other variables.
- One image per commit (`:$CI_COMMIT_SHORT_SHA`), built once by `build-image`, promoted unchanged;
  `deploy/` ships inside the image (`/app/deploy`). No per-environment build.
- `/srv/test-bench/data` is owned by uid 1000 with mode 700; the image runs as `USER node` (uid 1000).
- A trial or test stack runs under its own compose project (`-p <name>`), because `compose.yaml` fixes
  `name: test-bench`: otherwise it takes over an existing stack's containers and volumes, and `down -v`
  deletes that stack's data. Every volume, container and `down -v` named in its docs uses that project.
- Base images and tools are pinned to a version: `node:24.22.1-bookworm-slim` (both Dockerfile stages, same Node as the CI node jobs), `caddy:2.10`, `docker:27.3.1`,
  `azure-cli:2.90.0`, `playwright:v1.63.0-noble`. Never `latest`. pnpm installs use `--frozen-lockfile`.
- `deploy.sh` accepts only a `test-bench` image reference and prints `DEPLOY OK <reference>` as its last
  stdout line on success; the CI job passes only on that exact line (`scripts/check-deploy-output.sh`)
  because `az vm run-command` reports success even when the script fails. Deploy jobs pass the registry
  digest from `build-image` (`DEPLOY_IMAGE`), never a tag (ADR 0004).

## Local checks

- `sh -n deploy/deploy.sh deploy/entrypoint.sh`; `shellcheck` if installed.
- Parse YAML: `node -e` with a YAML library from `node_modules` is not guaranteed; use
  `python -c "import yaml,sys; yaml.safe_load(open(sys.argv[1]))" .gitlab-ci.yml deploy/compose.yaml` if
  Python exists, else say it was not parsed. `docker compose config` and `caddy validate` only if installed.
- No Docker: copy the repo to a clean temp directory (no `node_modules`), run the Dockerfile's build
  steps by hand: `pnpm install --frozen-lockfile --ignore-scripts`, `pnpm --filter @test-bench/web build`,
  `pnpm install --frozen-lockfile --ignore-scripts --prod`, then
  `node apps/server/src/main.ts --data-dir <temp>` (no `--help`: unknown flags make `parseArgs` throw).
- Proven only by CI or a VM: the image build, `apt-get` layer, `HEALTHCHECK`, tini, `az` login and
  `run-command`, `docker compose up`, Caddy TLS, uid 1000 ownership on the real disk, `:cache` reuse.

## Checklist

- [ ] No secret value, hostname of a real client or vendor name in any tracked file
- [ ] `.dockerignore` still excludes `.env*`, `private`, `.git`
- [ ] Every new variable documented in `env.example` and the README
- [ ] New CI job has `rules:` and, for deploys, `resource_group`

## Pitfalls

- `.gitlab-ci.yml` deploy variables are `<ENV>_AZURE_*`, `<ENV>_VM_*`, `<ENV>_URL` with ENV = DEV, STG, PROD;
  renaming one breaks a job that no merge request pipeline exercises.
- `deploy.sh` copies itself from the image to `/opt/test-bench/deploy.sh`, so a change to it only takes
  effect on the next deploy after the one that carries it; a breaking change needs the manual bootstrap.
- On Windows write with Edit/Write (LF endings); a CRLF in a `.sh` file breaks the VM.
- Dockerfile uses `ENV CI=true` so the `--prod` reinstall does not ask for a TTY; keep it.
