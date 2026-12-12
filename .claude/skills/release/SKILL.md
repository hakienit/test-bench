---
name: release
description: >
  Promotes one Test Bench image through dev, staging and production, checks it after deploy, rolls back
  and ships hotfixes, as deploy/README.md and deploy/deploy.sh describe it. Use when releasing,
  rolling back or hot-fixing a hosted environment.
---

Used by the EM and devops-engineer. Anything touching production needs the PM's go-ahead first.

**Interim note.** The hosted pipeline is not defined in this repository; the last commit that held it is `03060ff`.
The steps below describe that pipeline and apply only where one is restored from that commit (ADR 0079). The desktop
release is `pnpm release` on the maintainer's Mac, which builds the dmg and publishes it with the `gh` login; its runbook is `deploy/README.md` section 9 (ADR 0083).

1. **Pre-flight.** Work is accepted (Gate 2), merged to the default branch, and the `check` and
   `build-image` jobs are green for the commit. `build-image` pushes `$ACR_LOGIN_SERVER/test-bench:<short-sha>`
   once, only after `scripts/check-image-pdf.mjs` printed a PDF in the image; tags reuse that image
   (`docker manifest inspect`), nothing is rebuilt. After upgrading Docker Engine on a VM, refresh
   `deploy/pdf-seccomp.json` from the matching moby tag (ADR 0002).
2. **Dev.** Automatic: `deploy-dev` runs on every default-branch commit.
3. **Staging.** Tag `vX.Y.Z-rc.N` on the commit; in the tag pipeline run `deploy-staging` (manual).
   PM accepts on staging.
4. **Production (PM go-ahead).** Tag `vX.Y.Z` on the same commit; run `deploy-staging` then
   `deploy-production` (both manual; `production` environment needs approval in the CI system). CI starts
   production only after `deploy-staging` succeeded in this tag pipeline; staging from the `-rc` pipeline
   does not count, and there is no bypass in CI, not even for hotfixes (needs pipeline variables
   restricted, `docs/architecture.md` 9.6). Before playing `deploy-production`, compare the
   `DEPLOY OK <reference>` line of this pipeline's `deploy-staging` with the one from the accepted `-rc`
   staging job: CI pins the digest only inside one pipeline, so if they differ, stop and ask the PM.
5. **What a deploy does.** The job runs `az login --service-principal` with that environment's
   `<ENV>_AZURE_*`, then `az vm run-command invoke --command-id RunShellScript --scripts
   "/opt/test-bench/deploy.sh <acr>/test-bench@sha256:…"`, the digest `build-image` handed over in
   `build.env` (`DEPLOY_IMAGE`). On the VM `deploy.sh` refuses any other reference, pulls, copies
   `/app/deploy` to `release/` (old one kept in `release.previous`), runs `docker compose up -d`, waits up
   to 200 s each for `app`, `runner` and `pdf` health, prints `DEPLOY OK <reference>`. The job passes only on that exact last stdout line.
   Production refuses a digest that `deploy-staging` of the same pipeline did not deploy.
6. **Smoke checks.** `smoke-<env>` runs automatically after each deploy (`scripts/smoke.mjs`: `/healthz`,
   the page, one asset, 401 without a session); it must end with `SMOKE OK`. A red smoke job does not
   roll back: decide on step 7. Then the signed-in checks by hand: sign in; open a project; check
   Settings page loads; on the VM
   `docker compose --project-directory /opt/test-bench --env-file .env --env-file release/image.env -f release/compose.yaml ps`
   and `logs --tail 50 app`. Record the `DEPLOY OK <reference>` digest and results in the ticket log.
7. **Rollback.** Rerun the `deploy-*` job of an earlier pipeline (artifacts kept 90 days), or on the VM
   `sudo /opt/test-bench/deploy.sh <acr>/test-bench@sha256:<old digest>`, the digest from the old job's
   `DEPLOY OK` line or `release.previous/image.env` (the `:<old-sha>` tag works but is unprotected). If the release ran a schema migration the
   old image refuses the newer database: follow `deploy/README.md` section 5 (Restore) with the
   `backups/bench.db.v<old>-<time>.bak` file, and prefer fixing forward.
8. **Hotfix.** `bugfix` workflow (failing test, fix, verify), merge to the default branch, then steps 3 to 6
   with the next `rc` or patch tag. No direct VM edits.

## Checklist

- [ ] PM approved production; ticket log says who and when
- [ ] Same digest in the accepted `-rc` staging, the `vX.Y.Z` staging and production (`DEPLOY OK <reference>`
  in all three logs)
- [ ] `DEPLOY OK` seen; `/healthz` ok from outside
- [ ] Rollback target (previous digest) written down before deploying
- [ ] Release notes or ticket updated; `/ship` rules followed for commits

## Pitfalls

- Not automated: signed-in smoke checks, rollback of a database migration, notifications. Say so; do
  not invent a command.
- `az vm run-command` exits 0 on script failure; trust only the exact last stdout line
  `DEPLOY OK <reference>`.
- Tag pattern is `^v\d+\.\d+\.\d+(-rc\.\d+)?$`; production only matches the form without `-rc`.
- `resource_group` serialises deploys per environment; a stuck job blocks the next one.
- Never copy data between environments; each has its own vault passphrase.
- Data restores need the same environment's `vault-passphrase`; never rotate it.
