# 0001: A read-only smoke job checks the live URL from CI after each deploy

Status: accepted
Ticket: TB-002
The hosted pipeline is not defined in this repository; the last commit that held it is `03060ff`.

## Context
`deploy/deploy.sh` waits only for the container's own health check on the VM, so a broken proxy,
certificate, web build or sign-in gate goes unnoticed until someone runs the manual checks of the
`release` skill. TB-002 asks for an automatic check after every deploy that needs no secret and changes
no data. The PM chose: report only, no rollback (Q1 A); `/healthz`, the page, one linked asset and the
401 of a protected route (Q2 A); no version proof (Q3 A); run it from the CI runner (Q4 A); a red
production smoke blocks nothing (Q5).

## Decision
- `scripts/smoke.mjs` is a dependency-free Node script (global `fetch`, no install step). It takes the
  name of the URL variable (`DEV_URL`, `STG_URL`, `PROD_URL`), sends only `GET` requests with no cookie,
  no `Authorization` and no body, follows no redirect, and retries each check inside one window. Its last
  line is `SMOKE OK <url>` or `SMOKE FAILED: <check>`; it prints check names and status codes only.
- `.gitlab-ci.yml` gets a `smoke` stage and one job per environment (`smoke-dev`, `smoke-staging`,
  `smoke-production`) on `node:24`. Each `needs` its deploy job, runs on success without a click, uses
  the deploy job's `resource_group` and the same `rules` condition.
- A failed smoke job fails the pipeline and nothing else: the deploy job stays green, the environment
  keeps the new image, a person decides (rollback per `deploy/README.md` section 5).

## Consequences
- Easier: the proxy, TLS, DNS, NSG, web build and sign-in gate are checked on the path users take, and
  the PM sees one named failing check in the pipeline.
- Harder: the runner must reach each environment on 443 (the NSG already admits CI runners). A first
  Caddy certificate can take a while; the retry window covers it, at the cost of a slow red job when the
  URL is really down.
- No schema, data or app change; nothing to migrate. Rollback: delete the smoke jobs and the script.
- Local mode: untouched (it never runs CI deploys). Hosted mode: no server change; the smoke job signs
  in as nobody.
- Security: the job runs repository code with the pipeline's variables in its environment, like `check`;
  the script must never print the environment, headers or bodies. A 200 from the protected route fails
  the check, so exposed data turns the pipeline red.
- Watch: the smoke job holds the environment's `resource_group`, so a deploy from a newer pipeline waits
  for it (bounded by the retry window). Production still starts when `smoke-staging` is red; making
  `deploy-production` need it is a one-line follow-up if the PM wants it.

## Alternatives
- Check at the end of `deploy.sh` on the VM, before `DEPLOY OK` (Q4 B): simpler wiring, but it tests
  loopback, not Caddy, TLS or the NSG, and a failure would turn the deploy job red although the new image
  is running.
- A shell script with `curl` in the `azure-cli` image: no Node needed in the job, but the retry,
  timeout and output rules are hard to unit-test on the Windows workstations; Node's `node:test` already
  runs the other script tests.
- Automatic rollback on failure (Q1 B): unsafe after a schema migration, since the old image refuses
  the newer database and the environment would stay down.
