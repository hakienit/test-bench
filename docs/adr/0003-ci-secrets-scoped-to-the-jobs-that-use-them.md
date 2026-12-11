# 0003: CI secrets reach only the jobs that use them, through GitLab environment scopes

Status: accepted
Ticket: TB-005
The hosted pipeline is not defined in this repository; the last commit that held it is `03060ff`.

## Context
GitLab gives every job of a protected pipeline each protected variable with scope `*`; a job with no
`environment:` gets no environment-scoped variable. Today the Azure, VM and registry secrets are `*`, so
`check` and `policy`, which run `pnpm install` (dependency lifecycle scripts) on the floating `node:24`
image, can read `PROD_AZURE_CLIENT_SECRET` and `ACR_PASSWORD`. `build-image` declares no environment, so
scoping `ACR_USERNAME` and `ACR_PASSWORD` would cut it off from the registry. Architecture section 9.6
already asked to scope the `STG_` and `PROD_` variables; this ADR extends that to every secret.

## Decision
- Every secret has the environment scope of the only job type that uses it: `DEV_`, `STG_`, `PROD_` +
  `AZURE_*` / `VM_*` to `dev`, `staging`, `production`; `ACR_USERNAME` and `ACR_PASSWORD` to a new
  environment `registry`. `ACR_LOGIN_SERVER`, `*_URL` and `TEST_BENCH_DENYLIST` stay `*` (not secrets, needed
  by jobs without an environment).
- `build-image` declares `environment: { name: registry, action: access }`. `access` (like `prepare`) marks
  a job that uses an environment without deploying to it, so GitLab records no deployment; scoped variables
  still reach it. If the instance rejects `access` (older GitLab), `prepare` is the drop-in fallback.
- CI installs run with `--ignore-scripts` (same rule as the `Dockerfile`), and `check`, `policy` and
  `.smoke` use one exact `node:24.x.y` tag, kept equal by `scripts/ci-config.test.mjs`.
- Rollout: merge the CI change while the variables are still `*` (it works either way), then change the
  scopes, then probe (spec TB-005 criteria 15 to 17), then rotate the secrets once.

## Consequences
- A compromised dependency in `check` or `policy` sees no deploy or registry secret; a staging job cannot
  use the production identity. `--ignore-scripts` is the second layer if a scope is set wrong.
- Harder: a new secret needs a scope decision; a job that newly needs one must declare the environment.
  The Node pin is updated by hand (`deploy/README.md`, section 1 step 6).
- GitLab shows a `registry` environment with no deployments; it is not a target and needs no URL.
- Rollback: set the scopes back to `*` and drop the `environment:` line; no data, schema or app change.
- Local mode and hosted mode of the app: untouched; this is CI configuration only.
- Watch: anyone who can push a job naming `environment: registry`, `dev` or `staging` to a protected ref
  gets that environment's secrets (`production` is held back by its approval rule). That is the same
  group that can already change `build-image` only while the default branch and every protected branch
  pattern allow push and merge for Maintainers only, and `dev` and `staging` are protected environments
  (deploy: Maintainers). `registry` stays unprotected so `build-image` does not turn manual.

## Alternatives
- Keep `*` and rely on `--ignore-scripts` only: one layer; repository code (tests, build tools) still runs
  next to every secret in `check`.
- Move to GitLab's container registry with `CI_JOB_TOKEN`: no stored registry secret, but a registry
  migration and new pull rights on every VM; a later ticket.
- OIDC federated identity for Azure instead of client secrets: removes the stored secret; out of scope
  (TB-005), worth a follow-up.
