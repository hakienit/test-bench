# 0004: Deploy jobs deploy one registry digest and pass only on the exact success line

Status: accepted
Ticket: TB-006
The hosted pipeline is not defined in this repository; the last commit that held it is `03060ff`.

## Context
Each deploy job pulls `$ACR_LOGIN_SERVER/test-bench:$CI_COMMIT_SHORT_SHA` at its own time, so anyone with
registry push rights can change what production runs after staging was accepted. The job's
`grep -q "DEPLOY OK"` also matches that text anywhere in the `az vm run-command` output, which carries the
app log of a failed deploy. A `build-image` retried after staging ran would hand production a newer value.

## Decision
- `build-image` resolves the registry digest of `:<short-sha>` on both paths (reuse and fresh push) and
  writes `DEPLOY_IMAGE=<acr>/test-bench@sha256:<64 hex>` to a dotenv report `build.env`, kept 90 days.
- `.deploy` first refuses a `DEPLOY_IMAGE` that is not a digest of `$ACR_LOGIN_SERVER/test-bench` (before
  `az login`): the value ends up in a shell command run as root on the VM. It passes `DEPLOY_IMAGE` to
  `deploy.sh`, then `scripts/check-deploy-output.sh` passes only if the last non-empty line of the
  `[stdout]` section (up to the first `[stderr]` line) is exactly `DEPLOY OK <DEPLOY_IMAGE>`. On success it
  writes `DEPLOYED_IMAGE=<ref>` to a dotenv report `deployed.env`.
- `deploy-production` refuses to start when `DEPLOYED_IMAGE` from `deploy-staging` of the same pipeline
  differs from `DEPLOY_IMAGE`: a retried `build-image` forces a new staging deploy first.
- `deploy.sh` accepts `<host>/test-bench:<tag>` or `<host>/test-bench@sha256:<64 hex>` only, and prints
  `DEPLOY OK <ref as received>` as its last stdout line; logs and errors stay on stderr.
- Rollback names an image by digest (old deploy log or `release.previous/image.env`); the tag form stays
  accepted by hand but is documented as unprotected.

## Consequences
- Staging and production of one tag pipeline run the same content whatever happens to the tag; no new
  registry or Azure permission. The success check fails closed: an unknown output format turns a deploy red,
  never green.
- Harder: deploy jobs depend on artifacts. A rerun after the artifact expired fails with a clear message;
  rollback is then by hand on the VM. A rerun of a pipeline older than this change still runs its stored
  job definition: it deploys by tag with the old loose `DEPLOY OK` check, unprotected, until those
  pipelines age out.
- Pipeline and project variables take precedence over dotenv values, so "Minimum role to use pipeline
  variables: No one allowed" stays required, and no project variable may be named `DEPLOY_IMAGE` or
  `DEPLOYED_IMAGE`.
- The first deploy after the change runs the previous `deploy.sh` on the VM (it already prints
  `DEPLOY OK <ref>`); the new validation applies from the next deploy.
- Rollback of the change: revert the commit; no data, schema or app change. Local mode and hosted mode of
  the app: untouched.

## Alternatives
- Lock the tag after push (`az acr repository update --write-enabled false`): smaller change, but a window
  between push and lock, an Azure login with update rights in `build-image`, and locked tags block cleanup.
- Production deploys `DEPLOYED_IMAGE` from staging instead of comparing: also closes the retry gap, but the
  two jobs would pass different variables to `deploy.sh` and a mismatch would go unnoticed.
- `grep -x "DEPLOY OK <ref>"` on the whole output: still matches a line the app logs on stderr.
