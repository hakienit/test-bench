# Deploying Test Bench (runbook)

How to stand up and operate one hosted environment (dev, staging or production). The design and the
reasons behind it are in [docs/architecture.md](../docs/architecture.md): accounts and roles in
section 6, deployment in section 9.

| File | Purpose |
| ---- | ------- |
| `../Dockerfile` | The image: server, web app, git, git-lfs, chromium, tini, iproute2 |
| `entrypoint.sh` | Container start: environment to server arguments, passphrase file to stdin |
| `compose.yaml` | caddy, app, pdf (the PDF printer) and runner (starts one container per suite run, ADR 0005) for one VM |
| `run-entry.sh` | First step of every run container, as root: blocks the cloud metadata routes, drops to uid 1000, starts the run (ADR 0005) |
| `pdf-seccomp.json` | Seccomp profile of the `pdf` service only: Docker's default plus the namespace calls chromium's sandbox needs (ADR 0002) |
| `Caddyfile` | TLS and the reverse proxy to the app on loopback |
| `deploy.sh` | Runs on the VM: pull, take the release files from the image, restart, wait until `app`, `runner` and `pdf` are healthy |
| `env.example` | Template of `/opt/test-bench/.env` |
| `local.example.yaml` | Compose override for the laptop trial (section 7); not used on a VM |
| `mac-tunnel.example.yaml`, `mac-tunnel.Caddyfile` | Compose override and plain-HTTP Caddyfile for the team instance on a Mac behind a tunnel (section 8); not used on a VM |

## 1. One-time setup per environment

Replace `<env>` with `dev`, `staging` or `production`.

1. **Azure** (architecture section 9.4):
   - resource group `rg-test-bench-<env>`;
   - Ubuntu 24.04 VM with a system-assigned managed identity and a Premium SSD data disk;
   - NSG: 443 and 80 from users (internal and, if they are invited, external) and CI runners, no public SSH;
   - DNS record for the hostname;
   - `AcrPull` on the registry and `get` on the Key Vault secrets for the VM identity;
   - a service principal for GitLab CI with `Virtual Machine Contributor` on the resource group.
2. **Key Vault**: create `vault-passphrase` (`openssl rand -base64 32`) and `admin-password` (12+
   characters, temporary). **Losing the vault passphrase makes every secret stored in Test Bench
   unrecoverable; never change it.**
3. **VM** (as root):

   ```sh
   # Docker Engine with the compose plugin, and the Azure CLI
   curl -fsSL https://get.docker.com | sh
   curl -sL https://aka.ms/InstallAzureCLIDeb | bash
   # Log rotation for containers
   printf '{ "log-driver": "json-file", "log-opts": { "max-size": "10m", "max-file": "5" } }\n' >/etc/docker/daemon.json
   systemctl restart docker
   # Docker Engine 26 or newer (volume subpath mounts for run containers); the runner refuses older ones
   docker version --format '{{.Server.Version}}'

   # Data disk at /srv/test-bench/data (example for the first data disk)
   mkfs.ext4 /dev/disk/azure/scsi1/lun0
   mkdir -p /srv/test-bench/data
   echo '/dev/disk/azure/scsi1/lun0 /srv/test-bench/data ext4 defaults,nofail 0 2' >>/etc/fstab
   mount -a
   # The container runs as uid 1000 and needs an owner-only data directory
   chown 1000:1000 /srv/test-bench/data && chmod 700 /srv/test-bench/data

   mkdir -p /opt/test-bench/secrets /opt/test-bench/certs
   ```

4. **Settings and secrets** on the VM:

   ```sh
   cd /opt/test-bench
   cp <repo>/deploy/env.example .env && vi .env && chmod 600 .env    # TB_HOSTNAME, TB_ADMIN_USERNAME, TB_DOCKER_GID, TB_GIT_HOSTS
   stat -c %g /var/run/docker.sock    # the value of TB_DOCKER_GID
   az login --identity
   for name in vault-passphrase admin-password; do
     az keyvault secret show --vault-name <kv> --name "$name" --query value -o tsv >"secrets/$(echo $name | tr - _)"
   done
   chown 1000:1000 secrets/* && chmod 400 secrets/*
   ```

   `secrets/admin_password` is read only on the first start, while the instance has no accounts. Keep the
   file in place (compose mounts it); its value no longer matters once the admin has changed the password.

   `TB_GIT_HOSTS` lists the hosts Test Bench may send a GitLab token to, comma-separated host names with an
   optional port (normally the company GitLab host, for example `gitlab.example.com`). It is optional: empty
   or missing, every "Connect GitLab" is refused with `host-not-allowed` and the instance behaves as before.
   Set it before the first connect (section 4); a change takes effect when `app` is recreated (next deploy, or
   the compose prefix of section 2 with `up -d app`).

   `TB_DOCKER_GID` is the group of the Docker socket, which the `runner` service gets as an extra group: it
   is the only service that can start containers (ADR 0005). Compose refuses to start the stack without it.
   Set it again if a Docker reinstall changes the socket's group (`runner` then logs `engine-unreachable`).

5. **Bootstrap `deploy.sh`** (later deployments update it from the image):

   ```sh
   az acr login --name <acr>
   id=$(docker create <acr>.azurecr.io/test-bench:<sha>)
   docker cp "$id:/app/deploy/deploy.sh" /opt/test-bench/deploy.sh && docker rm "$id"
   chmod 700 /opt/test-bench/deploy.sh
   ```

6. **GitLab**: add the CI/CD variables from architecture section 9.6 (masked where GitLab allows it), each
   with the environment scope of the only job type that uses it (ADR 0003).

   **The hosted jobs are off by default.** No hosted stack is deployed yet (PM decision 2026-11-06), so
   `.gitlab-ci.yml` sets `HOSTED_PIPELINE: "false"` and `build-image`, `deploy-dev`, `deploy-staging`,
   `deploy-production`, `smoke-dev`, `smoke-staging` and `smoke-production` start with a
   `- if: $HOSTED_PIPELINE != "true"` / `when: never` rule: they are not in any pipeline. `check`, `policy`
   (merge requests), `visual` (manual), `perf` (scheduled, or manual on a branch; allowed to fail, nothing needs it) and the desktop jobs (section 9) run as before. To switch the hosted
   path back on, a Maintainer sets the project CI/CD variable `HOSTED_PIPELINE=true` (Settings, CI/CD,
   Variables; a project variable beats the file's default; no commit needed). Before that, finish this
   section (variables, runner `/certs/client`, protected tags and environments). Rollback of the switch:
   delete the variable or set it to `false`. The rest of this section and sections 2 to 6 apply only once
   the switch is on.

   The variables:

   - `DEV_`, `STG_`, `PROD_` + `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_TENANT_ID`,
     `VM_RESOURCE_GROUP`, `VM_NAME`: protected, scope `dev`, `staging` or `production` (the prefix's
     environment; `DEV_` too);
   - `ACR_USERNAME`, `ACR_PASSWORD`: protected, scope `registry`;
   - `DEV_URL`, `STG_URL`, `PROD_URL` and `ACR_LOGIN_SERVER`: protected, scope `*`;
   - `TEST_BENCH_DENYLIST` (optional): NOT protected, scope `*`. Without it `check` runs the generic coupling
     checks only and client names are checked only by the pre-commit hook.

   A URL or a registry host is not a secret, and `check` and the smoke jobs declare no `environment:`, so
   a scoped value would never reach them.

   `build-image` reaches its dind service over TLS (ADR 0006). The runner must make `/certs/client`
   visible to the job (self-managed Docker executor: `volumes = ["/certs/client"]` in `config.toml`).
   Without it the job fails at its first `docker` call on a missing `ca.pem` or `cert.pem`; nothing is
   pushed. No project variable may be named `DOCKER_HOST`, `DOCKER_TLS_VERIFY`, `DOCKER_CERT_PATH` or
   `DOCKER_TLS_CERTDIR`: it would override the job's value. Root
   `package.json` pins `packageManager` with a sha512 hash, which corepack checks in every CI job and
   locally. To get it, run `corepack use pnpm@<version>` in an empty scratch directory (never in the
   repository) and copy the `+sha512.<hex>` it writes. Cross-check it against the registry:
   ``node -e "console.log(Buffer.from(process.argv[1].replace(/^sha512-/, ''), 'base64').toString('hex'))" "$(npm view pnpm@<version> dist.integrity)"``
   must print the same hex. A new pnpm
   version needs its new hash in the same commit.

   Each job then sees only the secrets it uses: a `deploy-<env>` job its own environment's
   `<ENV>_AZURE_*` and `<ENV>_VM_*`; `build-image` `ACR_USERNAME` and `ACR_PASSWORD`, through
   `environment: { name: registry, action: access }` (GitLab records no deployment; if the instance
   rejects `access`, use `prepare`); `check`, `policy`, `visual` and the smoke jobs none of them. Do not make
   `registry` a protected environment and give it no deployment approvals: otherwise `build-image` needs
   the "allowed to deploy" role or turns manual. As a second layer, every CI install runs
   `pnpm install --frozen-lockfile --ignore-scripts`, so no dependency lifecycle script runs in CI.

   Protect `v*` tags. Make `dev`, `staging` and `production` protected environments with "Allowed to
   deploy: Maintainers"; `dev` and `staging` have no approval rules, `production` requires approval. The
   default branch and every protected branch pattern allow push and merge for Maintainers only: otherwise
   anyone who can push a protected ref can add a job with `environment: { name: staging, action: access }`
   and read that environment's secrets. Also set Settings > CI/CD >
   Variables "Minimum role to use pipeline variables" to "No one allowed" (GitLab 17.1+); otherwise whoever
   runs a pipeline or plays a manual job can override `CI_COMMIT_SHORT_SHA`, `DEPLOY_IMAGE`, `DEPLOYED_IMAGE`
   or the target VM and get around the staging gate. `DEPLOY_IMAGE` and `DEPLOYED_IMAGE` come from dotenv
   artifacts (ADR 0004), which rank below project and pipeline variables: no project variable may use
   either name. A smoke job shares the `resource_group` of its deploy job, but GitLab's default process
   mode (`unordered`) can start another pipeline's deploy between a deploy and its smoke job. Set the
   process mode once per group (needs a token with `api` scope; `<id>` is the project ID):

   ```sh
   for key in test-bench-dev test-bench-staging test-bench-production; do
     curl --request PUT --header "PRIVATE-TOKEN: $GITLAB_TOKEN" \
       "https://<gitlab-host>/api/v4/projects/<id>/resource_groups/$key" --data "process_mode=oldest_first"
   done
   ```

   **Node image pin.** One Node version, `24.22.1`, is used in five lines: `check`, `policy` and `.smoke` in
   `.gitlab-ci.yml` (`image: node:24.22.1`), and both `FROM` lines of the `Dockerfile` (build and final stage,
   `node:24.22.1-bookworm-slim`, the same version in the `-bookworm-slim` variant); the `probe-none` example below follows
   it too. The tag fixes the Node version, not the image bytes (Docker Hub rebuilds patch tags for Debian
   updates); what runs is fixed per release by the deploy digest (ADR 0004). Update the five lines
   together, in one commit, on each Node.js 24 security release and at least once a quarter: take the newest
   `24.x.y` from the Node.js release list, confirm the tags with `docker manifest inspect node:24.x.y` and
   `docker manifest inspect node:24.x.y-bookworm-slim`, and keep it at or above `engines.node` in
   `package.json`. Then run `pnpm check`, rebuild the image (`docker build -t test-bench .`) and run
   `node scripts/check-image-pdf.mjs <image>`. `scripts/ci-config.test.mjs` (the TB-007 tests) fails when
   one of the five lines is missed or a tag has no full version.

   **Moving existing variables to these scopes** (once; until then they were `*`). Keep this order:

   1. Merge the CI change first; it works while the variables are still `*`.
   2. Set the scopes above.
   3. Probe: on a temporary protected branch, replace `.gitlab-ci.yml` with the four jobs below and push.
      They print variable names only, never values. `probe-none` must print nothing; `probe-registry` only
      `ACR_PASSWORD` and `ACR_USERNAME`; `probe-dev` only `DEV_` names; `probe-staging` only `STG_AZURE_*`
      and `STG_VM_*` names, no `DEV_` or `PROD_` name. Record the names and the result in the
      ticket log, then delete the branch.

      ```yaml
      probe-none:
        image: node:24.22.1
        script:
          - node -e 'console.log(Object.keys(process.env).filter((k) => /AZURE|_VM_|ACR_USERNAME|ACR_PASSWORD/.test(k)).sort().join("\n"))'
      probe-registry:
        extends: probe-none
        environment: { name: registry, action: access }
      probe-dev:
        extends: probe-none
        environment: { name: dev, action: access }
      probe-staging:
        extends: probe-none
        environment: { name: staging, action: access }
      ```

   4. Rotate `ACR_PASSWORD` and each environment's service principal secret (`<ENV>_AZURE_CLIENT_SECRET`)
      once, so the new values were never visible to `check`. The next `vX.Y.Z` tag pipeline must pass every
      job (`check`, `build-image`, `deploy-*`, `smoke-*`).

   Rollback: set the scopes back to `*`; the CI change needs no revert.
7. **First deploy**: run the pipeline's deploy job (or `sudo /opt/test-bench/deploy.sh <image>` on the VM).
8. **First sign-in**: open `https://<hostname>`, sign in as `TB_ADMIN_USERNAME` with the temporary
   password, and set a new one. Then:
   - **Settings → Users**: create the accounts. Internal for staff, External (with an end date) for
     clients and partners. Give the Admin role to at least one more internal account, so the instance
     never depends on one person.
   - **Settings → Roles**: adjust Member or add custom roles if the defaults do not fit.
   - **Projects → New project**: name the project's lead; the lead adds the other members.
   - **Workbench**: switch AI off (hosted instances do not run agents yet).

## 2. Routine operations

The CI rows below need the hosted jobs on (`HOSTED_PIPELINE=true`, section 1 step 6); by default they are skipped.

| Task | How |
| ---- | --- |
| Deploy dev | Merge to the default branch; `deploy-dev` runs automatically |
| Deploy staging | Tag `vX.Y.Z-rc.N`, run `deploy-staging` in the tag pipeline |
| Deploy production | Tag `vX.Y.Z` on the accepted commit, run `deploy-staging` in that tag pipeline; `deploy-production` can start only after it succeeded (staging from the `-rc` pipeline does not count; no bypass in CI, not even for hotfixes) |
| Roll back code | Rerun the deploy job of an earlier pipeline: it deploys that pipeline's digest, while its artifacts are kept (90 days; production also needs that pipeline's `deploy-staging` artifact). A retry runs the job definition stored with its pipeline, so a pipeline from before ADR 0004 still deploys by its `:<sha>` tag with the old loose `DEPLOY OK` check (unprotected) until it ages out. Or on the VM `sudo /opt/test-bench/deploy.sh <acr>.azurecr.io/test-bench@sha256:<digest>`, the reference taken from the old deploy job's `DEPLOY OK <ref>` line or from `/opt/test-bench/release.previous/image.env` (`TB_IMAGE`). A rollback to an image from before ADR 0009 makes updates of every repository that holds a full commit id fail (the old launcher refuses it). Fix: `cd /opt/test-bench && docker compose --project-directory . --env-file .env --env-file release/image.env -f release/compose.yaml stop app`, then `docker compose --project-directory . --env-file .env --env-file release/image.env -f release/compose.yaml run --rm -T --no-deps --entrypoint node app -e "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('/data/test-bench/bench.db');console.log(db.prepare('UPDATE repository_git SET commit_id = substr(commit_id, 1, 12) WHERE length(commit_id) > 12').run().changes)"`, then the same prefix with `start app`; or disconnect and connect each repository again. The tag form `<acr>.azurecr.io/test-bench:<old-sha>` still works but is unprotected: anyone with registry push rights can have pushed another image to the tag |
| Status | `cd /opt/test-bench && docker compose --project-directory . --env-file .env --env-file release/image.env -f release/compose.yaml ps` |
| Logs | Same prefix, `logs -f app` (or `caddy`) |
| Smoke test | Runs automatically after each deploy (`smoke-dev`, `smoke-staging`, `smoke-production`): `node scripts/smoke.mjs <VAR>` checks health, the page, one asset and the sign-in gate (`<VAR>` is the name of the variable holding the URL: `DEV_URL`, `STG_URL` or `PROD_URL`; run it by hand for the same check). Tunable with `SMOKE_RETRY_SECONDS` / `SMOKE_TIMEOUT_SECONDS` / `SMOKE_INTERVAL_SECONDS` (defaults 120 / 10 / 5). A red job does not roll back; read its last line (section 6) |
| Health from outside | `curl https://<hostname>/healthz` returns `{"status":"ok"}`; the full check is the smoke test above |
| Restart | Same prefix, `restart app` |

**Playwright traces from before TB-069.** Traces stored before TB-069 were not redacted. Until they are deleted, anyone with `view-internal` on the project can download them, and they are in backups. Count the affected traces per instance with `SELECT COUNT(*) AS traces, COUNT(DISTINCT a.run_id) AS runs FROM artifacts a JOIN runs r ON r.id = a.run_id JOIN suites s ON s.id = r.suite_id WHERE a.kind = 'trace' AND s.secret_names <> '[]'`, and count the `error-context.md` files under `<data>/artifacts/`. Remedy: delete those runs or their artifacts. Even now, the text and zip files of a run whose container was not confirmed gone (`left-in-place` in the log) and of a run that ended in a server error before its files were registered are not redacted on disk: they are not served, but backups include them.

## 3. Accounts (admins, in the UI)

| Task | How |
| ---- | --- |
| New colleague | Settings → Users → New user, Internal, temporary password; send it through a separate channel |
| Client or partner | New user, External, end date (for example the contract end); add them to projects as Viewer |
| Forgotten password or locked account | Settings → Users → Reset password: a new temporary password, all sessions end; a lock also ends after 15 minutes |
| Someone leaves | Disable the account (its sessions end at once; history stays) |
| Extend an external account | Edit its end date |
| Lost every admin password | On the VM, stop the stack and restore from backup, or ask a developer to reset an account in `bench.db`; there is no back door by design |

On a new instance each admin's Overview shows a setup checklist in this order: accounts and roles, project, repository on the VM (section 4), environment, suite, CI upload token.

Leads manage the members of their project on the project's **Members** tab.

## 4. Running suites on a hosted instance

Suites run the project's own test tools from a checkout on the data disk, directly under `/data/repos`
(`/data/repos/<folder>`, a real folder, not a link; `<folder>` is letters, digits, `.`, `_`, `-`). The first
path is **Connect GitLab** in the app: nothing to run on the VM. `prepare.ts` (below) stays for what Connect
does not cover.

**Connect GitLab (first path).** Needs `TB_GIT_HOSTS` to name the GitLab host (section 1 step 4). On the
project's Repositories tab, "Add repository" with source "Connect GitLab": name, folder, the repository's
https address, a read-only token and, for a deploy token, its user name; optionally a branch (default: the
repository's default branch). Only an admin or the project's lead can connect. The token is sealed in the
vault with its user name and shown nowhere afterwards; to change it, enter a new token (with its user name).

Create the token in GitLab; a project Maintainer is needed to create either kind:

- A **deploy token** (project Settings > Repository > Deploy tokens, scope `read_repository`). Not tied to a
  person, so preferred. Enter the user name GitLab shows with it (such as `gitlab+deploy-token-<n>`) in
  "Token user name".
- A **project access token** (Settings > Access tokens, role Reporter, scope `read_repository`). Leave
  "Token user name" empty: Test Bench sends `oauth2`.

What Test Bench does, one job at a time on the `runner` service (so no project code, token or download runs
in `app`):

1. Copies the repository into `/data/repos/<folder>` (shallow, no tags, no submodules, no git LFS files:
   pointer files stay as they are; at most 10 minutes and 2 GB). The git data lives apart, in
   `/data/git/<folder>`, which no run, install or browser container can write: never delete or edit either
   folder by hand (use "Update now" or "Try again" in the app, or disconnect and connect again; section 6 has
   a last-resort exception for the 2 GB limit). Disconnecting forgets the token but leaves both folders on the disk.
2. Installs dependencies in a container without the token: `pnpm install --frozen-lockfile` when the
   repository has a `pnpm-lock.yaml`, else `npm ci` with a `package-lock.json`; with neither, the Repositories
   tab says to install by hand (Yarn and other managers: the `prepare.ts` commands below).
3. Installs the browsers for Playwright suites: chromium only (other browsers: `p browsers`, below).

**Memory.** Each job container may use `TB_JOB_MEMORY` (default `2g`, at least `512m`; set it in `.env`, then run `deploy.sh` again). Size it so `TB_JOB_MEMORY` plus `pdf`'s 2 GB plus `app` fit in the VM. A job above it fails with reason `out-of-memory`.

Each suite run container is limited to `TB_RUN_MEMORY` (default `3g`, at least `1g`; same place, same `deploy.sh` step). The run's tmpfs mounts (`/tmp` 1g, `/home/node` 256m, `/run` 16m) count against it. Size it so `TB_RUN_MEMORY` plus `pdf`'s 2 GB plus `app` fit in the VM; on a 16 GiB VM raise it (for example `6g`). A run above it ends `error / out-of-memory`. The defaults are estimates.

The `app` process also starts a worker of at most 768 MB heap while it redacts a finished run's traces and text files (TB-069); count it with `app` in the VM memory budget.

**Updates from GitLab.** A connected checkout is updated before each run starts, and by "Update now" on the
Repositories tab (needs the right to start runs or manage settings). Saving another branch in the Change dialog
updates the checkout to it. The checkout takes the branch tip: GitLab wins on tracked files, so a local edit to
one is overwritten; untracked files stay (`node_modules`, files a run wrote). Every update first removes leftover temporary packs and lock files. When its git data passes 1 GB, it also cleans up: refs of earlier branches are deleted, and only the current branch tip, the new tip and the last good commit are kept (up to 5 minutes; the repository's Output then shows `Cleaned up git data: <before> to <after>`). Never edit `/data/repos/<folder>`
by hand. If an update fails, the run still starts, on the last good commit, and its run page and run list say
"Ran on older code because the update failed" (section 6). A hand clone not connected in the app and a
disconnected repository are never updated.

A folder you cloned by hand earlier is **adopted** when you connect it with the same https address as its
`origin`: nothing is copied again, and the token is removed from its `.git/config` (`origin` keeps the plain
address). After adoption it is updated like any connected checkout (see Updates above), so its tracked files
take the branch tip. A folder with another `origin`, or one that is not a git checkout, is refused
(`folder-in-use`).

Do not put a token in a clone URL any more: git keeps it in `.git/config`, which that project's runs can
read.

**`prepare.ts` (Yarn, other browsers, hand clones).** It runs each step in a run container (the same
confinement as a suite run, working directory `/data/repos/<name>`, created when missing), so no project code,
install script or download ever runs in `app`. Never prepare through `exec app`.
Each step is limited to `TB_JOB_MEMORY` (section 4); `prepare: out-of-memory` on stderr means it went over. Raise it for one command: `c exec -e TB_JOB_MEMORY=4g runner node /app/packages/runners/src/prepare.ts repo <name> -- <command>` (a value below `512m` is refused with `invalid-job-memory`).

```sh
cd /opt/test-bench
c() { docker compose --project-directory . --env-file .env --env-file release/image.env -f release/compose.yaml "$@"; }
p() { c exec runner node /app/packages/runners/src/prepare.ts "$@"; }
p repo <name> -- <install command>                        # for a manager Connect GitLab does not install for, such as Yarn
p repo <name> -- git pull                                  # update a hand clone not connected in the app (connected checkouts update themselves)
# Playwright suites: this repository's browsers on the data disk (/data/ms-playwright/<name>), so they survive a redeploy
p browsers <name>                                          # chromium; or name the browsers: p browsers <name> chromium firefox
```

A hand clone is still possible: `p repo <name> -- git clone <https-url> .` with a plain address for a public
repository, then connect the folder in the app to adopt it. Do not clone a private repository by hand with a
token in the address.

The container's root is read-only: use `corepack pnpm ...` (or `npx pnpm ...`), not `corepack enable`,
which writes to `/usr/local/bin`. `HOME` and `/tmp` are emptied after each step, so tool caches are not
kept. `browsers` needs the repository's own Playwright installed first (`tool-not-installed` otherwise).
Browsers are per repository: `p browsers <name>` runs that repository's own Playwright, so the binaries it
writes to `/data/ms-playwright/<name>` are that project's code; a shared folder would let one project's
install replace the browsers another project's runs execute. Run it again for each repository, and after a
Playwright upgrade in it.
A step ends with the command's exit code; `prepare: <code>` on stderr is the launcher refusing it (section 6).

Then (for a folder not connected through the app) add the repository in the project with the path
`/data/repos/<name>`. Each folder belongs to one repository: the add is refused (`folder-in-use`) when another
repository uses the folder, or when another project used it before and it is still on the VM. To give such a
folder to another project, move `/data/repos/<name>` aside on the VM first, only if you know it is unused. Give
Playwright suites the plain variable `PLAYWRIGHT_BROWSERS_PATH=/data/ms-playwright`
(a run sees its own repository's folder, read-only, at that path).

Each run executes in its own container (ADR 0005): it sees only its repository, its own run folders and its
repository's browsers (read-only), runs as uid 1000 with no capability, and reaches the network the VM reaches except the
cloud metadata endpoint (`169.254.0.0/16`), Azure's host endpoint (`168.63.129.16`) and the server's own
ports. A hosted run never runs in `app`: when `runner` is down, it ends `runner-unavailable`.

## 5. Restore

1. Stop the stack: the compose prefix above with `down`.
2. Pick the source:
   - the migration backup in `/srv/test-bench/data/test-bench/backups/` (taken before every schema
     upgrade);
   - or files restored from Azure Backup (File Recovery or a disk restore).
3. Replace `bench.db` with the chosen copy. Remove `bench.db-wal` and `bench.db-shm` if you restore a
   `.bak` file. Keep owner uid 1000 and mode 600.
4. Deploy the image that matches that database version (an older image refuses a newer database).
5. Check `/healthz` and sign in. Accounts come back with the data; secrets open only with the passphrase
   of the environment the data came from.

## 6. Troubleshooting

Retry buttons: "Update now" for a checkout that has a commit; "Try again" for a first copy with no commit or a
missing folder. A failed update keeps the last good commit: runs start on it and show a warning.

| Symptom | Cause and fix |
| ------- | ------------- |
| `deploy.sh` ends with `DEPLOY FAILED` | It waits up to 200 s each for `app`, then `runner`, then `pdf`, to be healthy. `DEPLOY FAILED: runner is <status>`: read the runner log lines it printed and the `runner-unavailable` row below (usually `TB_DOCKER_GID` or Docker Engine below 26); the app is already up but hosted runs fail until `runner` is healthy. `DEPLOY FAILED: pdf is <status>`: read the pdf log lines it printed and the `PDF export fails` row below; app and runner are already up but PDF exports fail until `pdf` is healthy. Otherwise read the app log lines it printed. `Cannot read the vault passphrase file`: owner or mode of `secrets/vault_passphrase`. `Data directory ...`: `/srv/test-bench/data` must be owned by uid 1000 with mode 700. `This hosted instance has no accounts yet`: `TB_ADMIN_USERNAME` or `secrets/admin_password` is missing. `The first admin's password is not valid (too-short)`: use 12+ characters. `DEPLOY FAILED: invalid image reference` (exit 2, nothing pulled): the argument is not `<host>/test-bench:<tag>` or `<host>/test-bench@sha256:<64 hex>` |
| `The vault key does not match this data directory` | The passphrase file does not belong to this data. Put back the environment's own passphrase from Key Vault |
| Browser shows `{"error":"local-origin-required"}` or `same-origin-required` | `TB_HOSTNAME` differs from the hostname users open, or a proxy in between rewrites `Host` or `Origin` |
| Sign-in says the name or password is wrong for a valid account | The account may be disabled or past its end date (external), which look the same on purpose; check Settings → Users |
| `Account locked` | Five wrong passwords; wait 15 minutes or reset the password |
| A user sees `forbidden` or does not see a project | Their role in that project lacks the permission, or they are no member; external accounts only view |
| CI ingest (`/api/v1/ingest`, `/api/v1/ingest/load`, `/api/v1/ingest/findings` or `/api/v1/ingest/accessibility`) gets `401` | The upload token is missing, wrong or was deleted; ingest needs no account. A request with no `Authorization` header, or with a token that is not `tbi_` + 32 characters (`[A-Za-z0-9_-]`), gets the same `401` from the app: fix the token in the CI job, do not touch any proxy rule. A `403` `{"error":"same-origin-required"}` is different: the app refused a foreign `Origin` header (CI clients send none), not a token problem. Behind Cloudflare Access an Access login page, a redirect or an Access `403` HTML page (not that JSON) means the path has no bypass rule; test with no token or a well-formed dummy token, expect `401` `token-invalid` (section 8 step 5 of the Mac setup) |
| Smoke job ends with `SMOKE FAILED: <check>` | `healthz`: the app or Caddy is down; read `deploy.sh` output and `logs app`. `page` or `asset`: the web build is missing from the image or the proxy does not serve it. `auth`: the sign-in gate is open (`/api/v1/projects` answered without a login), treat as an incident. Lines above it show `<check> <status or error code>` per attempt |
| Deploy job ends with `DEPLOY_IMAGE is missing or invalid` | The job has no digest from `build-image` of its pipeline: an expired artifact (90 days), a failed `build-image` or a wrong `ACR_LOGIN_SERVER`. A pipeline from before ADR 0004 never shows this: a retry runs its stored job, which deploys by tag. Nothing was deployed. Retry `build-image`, run a newer pipeline, or roll back on the VM by digest (section 2) |
| Deploy job ends with `DEPLOY CHECK FAILED: <reason>` | The last line of the script's stdout section was not exactly `DEPLOY OK <DEPLOY_IMAGE>`. Read the job log above it: a `DEPLOY FAILED` line (row above), an empty output (`az` failed: login, VM name, VM stopped) or a changed `az vm run-command` output format (no `[stdout]` section). The deploy may have half run; check `ps` on the VM |
| `deploy-production` ends with `DEPLOYED_IMAGE from deploy-staging differs from DEPLOY_IMAGE (build-image ran again); rerun deploy-staging in this pipeline first` | `build-image` was retried after staging and resolved another digest. Nothing was deployed. Rerun `deploy-staging`, check staging again, then `deploy-production` |
| PDF export fails (`pdf-failed`) | `app` prints through the `pdf` service (ADR 0002). First the status prefix of section 2 with `ps pdf`: it must be `healthy`; then `logs --tail 50 pdf` (chromium's "No usable sandbox" means the service lost `release/pdf-seccomp.json` or the VM blocks user namespaces, next row; `Check failed: sys_chroot` means it lost `cap_add: [SYS_CHROOT]`, which keeps the profile's `chroot` rule). `restart pdf` if it is stopped. `app` mounts `/run/pdf` read-only; `pdf` must keep it read-write. Then check the image from a checkout: `node scripts/check-image-pdf.mjs <image>` starts `pdf` as compose does, prints from a second container and ends with `PDF bytes <n> %PDF-` (exit 0); `chromium --version` succeeding proves nothing. Passes there but fails on the VM: the VM's Docker or AppArmor differs. `pdf-seccomp.json` is a copy of Docker's default profile at the moby tag named in `compose.yaml`: refresh it from the new tag when the VMs' Docker Engine is upgraded |
| PDF export answers `pdf-too-large` | The report has more than 1000 rows (run results, cycle items or cases; exactly 1000 still prints), so it is refused before any print starts (ADR 0014). Nothing to fix on the VM: the user exports another format, which the dialog names (HTML, DOCX or XLSX) |
| PDF export answers `pdf-timeout` | The print took longer than 60 s and the `pdf` service stopped it (ADR 0014). Check memory: `docker stats --no-stream` (the `pdf` line near its 2g limit) and the status prefix of section 2 with `logs --tail 50 pdf`; a memory kill is reported as `pdf-failed` (row `PDF export fails`). Raising `mem_limit` is a deploy decision, not a routine step, and must still fit the VM memory budget of section 4 |
| `deploy.sh` fails with `required variable TB_DOCKER_GID is missing a value` | `.env` has no `TB_DOCKER_GID` (new with ADR 0005). Nothing was restarted. Add it (section 1 step 4: `stat -c %g /var/run/docker.sock`) and deploy again |
| A suite run ends `error` with `runner-unavailable` | `app` could not hand the run to the `runner` service; nothing ran and no secret was decrypted. Status prefix of section 2 with `ps runner` (must be `healthy`) and `logs --tail 50 runner`: `launcher: engine-unreachable` is a wrong `TB_DOCKER_GID` or a missing `/var/run/docker.sock`; `engine-too-old` is Docker Engine below 26 (upgrade, then refresh `pdf-seccomp.json`); `launcher-not-in-compose` is `runner` started outside this compose file or without the `data` volume; `network-mismatch` is a Docker network `test-bench-runs` with other settings than the launcher's (remove it with `docker network rm test-bench-runs` while no run is active; `runner` creates it again). `restart runner` if it is stopped. Never point the repository elsewhere or run the suite in `app` instead |
| `runner` logs `launcher: removal-failed` and turns unhealthy; hosted runs and jobs end `runner-unavailable` | The Engine did not confirm that a container was removed (its delete answered an error or never answered), so the launcher refuses new containers until it does: no run starts beside a container that may still run. The launcher retries on every request, so the next request after the Engine recovers clears it; `restart runner` clears it too. If it stays, list the containers with `docker ps -a --filter label=test-bench.run-of=test-bench` and check the Engine (`docker info`, the Docker service) |
| A suite run ends `error` with `repository-not-allowed` | The project's repository path is not a real folder directly under `/data/repos` (a subfolder such as `/data/repos/a/b`, a link, or another place), or another project's repository points at the same folder. Prepare it as `/data/repos/<name>` (section 4) and change the path in the project |
| `app` logs `runner: scratch-kept <runId>` | The launcher did not confirm that the run's container was removed (it answered `removal-failed`, or not within 30 s), so the run's scratch folder (with its secret files) was kept on disk rather than removed while still mounted. Check that no container of that run is left (`docker ps -a --filter label=test-bench.run-id=<runId>`; remove it with `docker rm -f` if so). The folder is removed at the next start of `app` (a deploy or `restart app`) once `runner` is healthy, logged as `runner: scratch-swept <runId>`; delete `/srv/test-bench/data/test-bench/tmp/<runId>` on the host by hand only before that |
| Connect, a branch save or "Update now" answers `host-not-allowed` ("This instance may not send a token to that host"); a repository shows reason `host-not-allowed` | The address's host is not in `TB_GIT_HOSTS` (empty means every connect is refused). An update sends nothing to that host: the run starts on the last good code with the warning. Add the host (and `:port` when it is not 443) to `/opt/test-bench/.env`, then recreate `app` (compose prefix of section 2 with `up -d app`), then "Update now"; no secret changes |
| Repository state `failed`, reason `authentication-failed` | GitLab refused the token: wrong, expired or revoked, no `read_repository` scope, or a deploy token sent with the wrong user name. The user name is not shown anywhere, so enter the token again together with its user name (deploy token: the name GitLab showed with it; access token: leave it empty). Then the retry button (intro above) |
| Reason `repository-not-found` | The address is wrong, or the token has no access to that project (GitLab answers 404 for both). Check the address and the token's project, then the retry button (intro above) |
| Reason `branch-not-found` | The branch does not exist in that repository. Save a branch that exists in the Change dialog (the update starts at once), or leave it empty for the default branch |
| Reason `network-failed` | The VM cannot reach the GitLab host (DNS, firewall, TLS certificate). Test from the VM with `curl -I https://<host>` |
| Reason `timeout` | A copy or an update took over 10 minutes and was stopped. A copy removes its partial files; an update keeps the last good commit. Retry with the button in the intro; if it repeats, use a smaller repository or branch. There is no setting to raise the limit |
| Reason `too-large` | The git data in `/data/git/<folder>` is above 2 GB. Updates clean it up by themselves once it passes 1 GB, so press "Update now": it cleans up, then updates (the repository's "Output" shows `Cleaned up git data: <before> to <after>`). If it fails again with "even after cleaning up", the branch tip and the last good commit together are over 2 GB: use a smaller repository or branch; there is no setting to raise the limit. Only as a last resort, when the Output shows `Cleanup failed: <reason>` on every try: while no run or job is active on that repository, remove `/data/repos/<folder>` and `/data/git/<folder>` on the VM, then "Try again" (a fresh copy; dependencies install again) |
| Reason `out-of-memory` | The job used more than `TB_JOB_MEMORY`. Raise it in `.env` and run `deploy.sh` again, only for a repository known to be large (a project's own install script can use up any limit), or use a smaller repository or branch; an update keeps the last good commit. `prepare: out-of-memory` on stderr is the same limit for a `prepare.ts` step: see section 4. If an update was stopped, the checkout can hold files of two commits; the next update sets it to the branch tip (row `interrupted` below) |
| Runner log `launcher: invalid-job-memory`, `runner` restarts, `DEPLOY FAILED: runner is ...` | `TB_JOB_MEMORY` is not a size of at least `512m` (a whole number with optional `k`, `m` or `g`). An empty `TB_JOB_MEMORY=` line counts as invalid: remove it or set a size |
| A run ends `out-of-memory` | The suite used more than `TB_RUN_MEMORY`. Use fewer workers in the suite's test configuration, or raise `TB_RUN_MEMORY` in `.env` and run `deploy.sh` again. The `out-of-memory` row above is for repository jobs |
| Runner log `launcher: invalid-run-memory`, `runner` restarts, `DEPLOY FAILED: runner is ...` | `TB_RUN_MEMORY` is not a size of at least `1g` (a whole number with optional `k`, `m` or `g`). An empty `TB_RUN_MEMORY=` line counts as invalid: remove it or set a size. `prepare.ts` refuses the same way |
| Reasons `interrupted`, `runner-unavailable`, `confinement-failed` | `app` or `runner` restarted during the job, a run was cancelled during its update, or the launcher refused or could not isolate it. A copy: retry with the button in the intro. An update: the checkout can hold files of two commits; the next update (Update now, or the next run) sets it to the branch tip. If it repeats, see the `runner-unavailable` and `confinement-failed` rows above |
| Reason `folder-in-use` | The folder under `/data/repos` already holds a checkout with another `origin` (or another repository uses it, or another project used it and it is still on the VM). A folder name stays with the project that first added it, even after its repository is deleted or if the folder never existed; another project can take it only while the folder is absent from the VM (move it aside, add it in the new project, move it back). Pick another folder; on the VM, move the old one aside only if you know it is unused |
| Reason `folder-missing` | "The folder is missing on the VM. Use Try again to copy it again." The folder `/data/repos/<folder>` was removed by hand or the data disk changed. An update copies nothing; "Try again" makes a fresh copy, then dependencies install again |
| Reasons `clone-failed` and `adopt-failed` | `clone-failed`: anything else, including the checkout step; the failed step's last lines are in the repository's "Output". `adopt-failed`: the folder's `.git/config` could not be rewritten; look at `logs --tail 50 runner`, or clone it again |
| Reason `update-failed` | "Updating from GitLab failed." An update failed for another reason, the checkout step included. The repository's "Output" holds the last lines of git's output. The commit stays the last good one; after a failed checkout the files can mix two commits until the next update sets them right. A deploy restarts `app` and `runner`: an update or copy in those few seconds can end `update-failed` (`clone-failed` for a copy) once, because the old and new launcher refuse each other's commit id (ADR 0009); the next run, "Update now" or "Try again" works, with no manual step. Fix the cause, then "Update now" |
| A run shows "Ran on older code because the update failed" | The update before that run failed; the warning gives its reason, and the rows above say what to do. The run used the last good commit, not the branch tip. Fix the cause, press "Update now", then start a new run. Old runs keep their warning |
| Dependencies `failed` (`install-failed`, `timeout`) or `manual` (`no-lockfile`) | The install step failed or took over 10 minutes (read its output on the Repositories tab; "Install again" after fixing), or the repository has neither `pnpm-lock.yaml` nor `package-lock.json`: install by hand with `p repo <name> -- ...` (section 4) |
| `app` logs `runner: scratch-kept JOB-...` | Like `scratch-kept <runId>` above, for a repository job: the job's scratch folder `/srv/test-bench/data/test-bench/tmp/JOB-...` was kept because the container may still be running. Check for a leftover container (`docker ps -a --filter label=test-bench.job-id=JOB-...`; `docker rm -f` it). The folder is removed at the next start of `app` (a deploy or `restart app`) once `runner` is healthy, logged as `runner: scratch-swept JOB-...`; delete it by hand only before that. The folder can hold the job's token file (`run.env`): when this line was logged and `run.env` is still in it, treat the token as exposed and revoke it in GitLab. A later sweep does not undo that exposure |
| `app` logs `runner: sweep-skipped` | The sweep of kept folders at `app` start stopped early: `runner` was not ready within 60 s, or it did not confirm one folder's container removal. The folders from that point on stay in `/srv/test-bench/data/test-bench/tmp/`. Check `runner` with the status prefix of section 2 (`ps runner`) and `logs --tail 50 runner` (`launcher: removal-failed` is the row above), then `restart app` once it is healthy: the next start sweeps again |
| A Playwright suite fails with `Executable doesn't exist at /data/ms-playwright/...` | That repository has no browsers of its own, or not for its Playwright version: `p browsers <name>` (section 4). Browsers installed for one repository are never seen by another, and the shared folder from before ADR 0005 (browser folders directly in `/srv/test-bench/data/ms-playwright`, such as `chromium-<n>`) is no longer used: delete those folders on the VM once, keeping the per-repository `<name>` folders |
| `p browsers <name>` prints `prepare: repository-not-allowed`; a connected repository's dependencies show `install-failed` | `ms-playwright` or `ms-playwright/<name>` in `/srv/test-bench/data/` is a link or a file, not a real folder, so the browsers install refuses it before any container starts. The app shows that refusal as `install-failed` too. Remove that link or file (not its target), then run `p browsers <name>` again: the install creates the real folder |
| A suite run ends `error` with `confinement-failed`, or `prepare: confinement-failed` | The run container could not confine itself, so the command never started. `logs --tail 50 runner` shows `launcher: <container> confinement-failed "<stderr>"`: `test-bench: confinement-failed` means `run-entry.sh` could not add the metadata routes (`NET_ADMIN` missing); `run-exec: not-confined <checks>` names what was not dropped (`uid`, `groups`, `capprm`, `no-new-privs`, `seccomp`, `route-169.254.169.254`, ...). Usually a changed Docker setup (userns-remap, a seccomp or AppArmor policy). Do not loosen the template or run suites elsewhere; escalate to the EM |
| `pdf` logs "No usable sandbox" on the VM while the image check passes | AppArmor blocks unprivileged user namespaces (Ubuntu 24.04 `kernel.apparmor_restrict_unprivileged_userns`; not checked on a VM yet). Do not use `apparmor=unconfined` or `seccomp=unconfined`, add `SYS_ADMIN`, or change the host sysctl: each opens far more than chromium needs. PDF export stays down; escalate to the EM, who decides with the architect and the PM (a new ADR: a host AppArmor profile for `pdf` or the `--no-sandbox` fallback, ADR 0002) |

## 7. Local trial on one laptop

For a developer or PM who wants to try hosted mode (accounts, Admin, roles) on their own machine. It runs
the same image, `compose.yaml` and `Caddyfile` as a real environment, with one override file. It is for
trying the product, not for real data or production: the certificate is self-made, the data lives in one
Docker volume and nothing is backed up. Only Windows 11 with Docker Desktop (no Linux distribution) was
tested. The same steps should work on Linux and macOS (not verified). Commands are PowerShell.

**What the trial does not use.** `deploy.sh` (it needs `az login` and the registry; you build the image
yourself) and a bind mount from a Windows folder for the data: the app refuses a data directory that is
not owned by uid 1000 with mode 700, and a Windows folder cannot be. The data lives in a Docker volume.

**Separate project name.** `compose.yaml` is named `test-bench`, so a second stack in the same Docker would
share its containers and volumes. The trial therefore runs under its own project name, `test-bench-trial`
(the `-p` option of the `tb` function in step 4). If another Test Bench stack runs on this Docker, stop it
first: ports 80 and 443 clash.

**Prerequisites**

- Docker Desktop, with Compose 2.24.4 or newer (the override uses the `!override` tag; the minimum is from
  the Compose release notes, not verified; the trial ran on Compose 5.6).
- `openssl` on `PATH`.
- Free ports 80 and 443 on the laptop.
- A checkout of this repository.

**1. Build the image**, from the repository root:

```powershell
docker build -t test-bench:local .
```

The first build is slow (several minutes: dependencies, web app, chromium). A transient buildkit `EOF`
error is fixed by running the same command again.

**2. Create the trial folder.** It must be outside the repository (it is `TB_ROOT`, and holds secrets).
Run from the repository root. Keep the folder inside your user profile, as below: its default permissions
keep the secrets private to your account.

```powershell
$trial = "$env:LOCALAPPDATA\TestBenchTrial"
New-Item -ItemType Directory -Force "$trial\release", "$trial\secrets" | Out-Null
Copy-Item deploy\compose.yaml, deploy\Caddyfile, deploy\pdf-seccomp.json "$trial\release\"
Copy-Item deploy\local.example.yaml "$trial\local.yaml"
```

Add the two settings files. `TB_ROOT` uses forward slashes; the helper writes UTF-8 without a byte-order
mark and with LF, because Windows PowerShell 5 `>` and `Out-File` write UTF-16 or a BOM, which breaks
`.env` files and secrets:

```powershell
function Out-Utf8($path, $text) { [IO.File]::WriteAllText($path, $text, (New-Object Text.UTF8Encoding $false)) }
$gid = docker run --rm -v /var/run/docker.sock:/var/run/docker.sock --entrypoint stat test-bench:local -c %g /var/run/docker.sock
Out-Utf8 "$trial\.env" ("TB_ROOT=" + ($trial -replace '\\', '/') + "`nTB_DATA=tb-data`nTB_HOSTNAME=localhost`nTB_ADMIN_USERNAME=admin`nTB_DOCKER_GID=$gid`n")
Out-Utf8 "$trial\release\image.env" "TB_IMAGE=test-bench:local`n"
```

`$gid` is the group of Docker's socket inside Docker Desktop's VM (`0` on the tested laptop), which the
`runner` service needs to start run containers. That service controls the laptop's Docker, as it controls
the VM's on a real environment.

The folder now holds:

```text
.env                        TB_ROOT=<folder with forward slashes>, TB_DATA=tb-data,
                            TB_HOSTNAME=localhost, TB_ADMIN_USERNAME=admin, TB_DOCKER_GID=<gid>
local.yaml                  copy of deploy/local.example.yaml
release/image.env           TB_IMAGE=test-bench:local
release/Caddyfile           copy of deploy/Caddyfile
release/compose.yaml        copy of deploy/compose.yaml
release/pdf-seccomp.json    copy of deploy/pdf-seccomp.json
secrets/vault_passphrase    generated in step 3
secrets/admin_password      generated in step 3
```

To try Connect GitLab in the trial, add `TB_GIT_HOSTS=<gitlab host>` to the trial's `.env` (the line is not in
the helper above; the trial's containers must reach that host). Without it every connect is refused.
The trial gets the `pdf` service (PDF export) and the `runner` service (suite runs, one container each)
from `compose.yaml` like a VM; they need no step of their own.
`TB_DATA` is ignored in the trial: `local.yaml` replaces the `data` volume with the `tb-data` volume in `app`
and `runner` (read-only there) and keeps the `pdf-socket` volume (`test-bench-trial_pdf-socket`), which
`app` shares with `pdf` (read-only in `app`), and the `runner-socket` volume, which `app` shares with
`runner` in the same way.
The volume is a 64 KiB tmpfs owned by uid 1000 with mode 700. A trial that ran an older build keeps an old
disk-backed `pdf-socket` volume (compose reuses it without a warning): remove it once, after `tb down`, with
`docker volume rm test-bench-trial_pdf-socket`; it holds only the socket. A trial folder from a build
without `runner` needs the `TB_DOCKER_GID` line in `.env` and fresh copies of `compose.yaml` and
`local.yaml` (the `Copy-Item` lines above); `tb config` fails until then. Docker
creates an empty `certs` folder next to the files on the first start (compose mounts it; the trial does
not use it).

**3. Create the secrets.** Run this only once for a new trial; running it again while the data volume exists
gives a passphrase that does not match the data:

```powershell
Out-Utf8 "$trial\secrets\vault_passphrase" (openssl rand -base64 32)
Out-Utf8 "$trial\secrets\admin_password" (openssl rand -base64 18)
```

`admin_password` must be 12 or more characters (this gives 24); it is the temporary password of the first
admin, and the app asks for a new one at first sign-in. **Back up `secrets\vault_passphrase` (a password
manager is fine): losing it makes every secret stored in the trial unrecoverable.** Read the temporary
password with `Get-Content "$trial\secrets\admin_password"`.

**4. Prepare the data volume.** Work from the trial folder and define a short name for the compose command:

```powershell
Set-Location $trial
function tb { docker compose -p test-bench-trial --project-directory . --env-file .env --env-file release/image.env -f release/compose.yaml -f local.yaml @args }
tb config
tb up --no-start
docker run --rm --user root --entrypoint sh -v test-bench-trial_tb-data:/data test-bench:local -c "chown 1000:1000 /data && chmod 700 /data"
```

`tb config` is required: it must exit 0 and show `host_ip: 127.0.0.1` on every published port (both) and the
`tb-data` volume mounted at `/data` in `app` and `runner`, with no `data` volume left. If a port shows no
`host_ip`, stop: `local.yaml` is not applied and the trial would be open to your network.

A new Docker volume belongs to root. The app (uid 1000) creates `/data/test-bench` with mode 700 itself,
so `/data` must be writable by uid 1000; this one-off command sets that (the `chmod 700` is stricter than
needed and harmless). `up --no-start` creates the volume first. Run the command again after every
`down -v`. The volume name is the project name `test-bench-trial` plus `_tb-data`.

**5. Start and check:**

```powershell
tb up -d
curl.exe -sk https://localhost/healthz
netstat -ano | findstr LISTENING | findstr /c:":80 " /c:":443 "
```

The check prints `{"status":"ok"}` (give it up to 30 seconds on the first start; `tb logs app` shows
progress). `tb ps` must then show `app`, `pdf` and `runner` as `healthy`. To run suites, prepare a
repository as in section 4, with `tb` in place of `c`:
`tb exec runner node /app/packages/runners/src/prepare.ts repo <name> -- git clone <url> .`. `-k` skips the certificate check. The `netstat` local address column must show `127.0.0.1:80`
and `127.0.0.1:443` only, never `0.0.0.0` or `[::]` (verified against a running instance of this setup on the PM's laptop).

**6. Sign in.** Open `https://localhost`. `localhost` gets a certificate from Caddy's own internal CA, so
the browser shows a warning: accept it for the trial. Prefer that to trusting the CA. Trusting it is
optional, only removes the warning, and is not verified here: the local root can issue a certificate for
any site, and its key lives in a Docker volume.

```powershell
docker cp test-bench-trial-caddy-1:/data/caddy/pki/authorities/local/root.crt .
certutil -addstore -user Root root.crt
```

Remove it before `tb down -v` or when you finish the trial: read its name with `certutil -dump root.crt`
(the `CN`), then `certutil -delstore -user Root "<CN>"` (not verified).

Sign in as `admin` with the temporary password; the app asks for a new password, then sign in again with
it. This was proven through the API only; the browser screens were not run. Continue as in section 1,
step 8 (Settings → Users, Roles, Projects). Open the page only as `https://localhost`; `http://localhost`
redirects to it.

**Stop, start, reset**

| Task | Command (from the trial folder, with `tb` defined) | What happens to the data |
| ---- | -------------------------------------------------- | ------------------------ |
| Start | `tb up -d` | Nothing changes |
| Stop | `tb stop` | Kept |
| Start again | `tb start` | Accounts and projects are still there |
| Remove the containers | `tb down` | Kept: the volume stays; the next `tb up -d` brings it back |
| Delete everything | `tb down -v`, then `docker network rm test-bench-trial-runs` | Deleted: the trial's data volume and Caddy's certificate are gone (only the `test-bench-trial` project). The runs network is created by `runner`, not by compose, so `down` leaves it. If you trusted the CA, remove it first (step 6). Repeat step 4 (`up --no-start`, then `chown`), then `tb up -d`; the first admin is created again with `secrets\admin_password` |

Open a new PowerShell window later: define `$trial`, `Set-Location $trial` and the `tb` function again
(step 4). The folder with the secrets is not touched by any of these commands.

**Troubleshooting**

| Symptom | Cause and fix |
| ------- | ------------- |
| `docker build` stops with `EOF` | A transient buildkit error. Run the same build command again |
| `tb up -d` fails because port 80 or 443 is in use | Another program holds the port (IIS, another web server, another Test Bench stack, another container). Stop it, or find it with `netstat -ano \| findstr LISTENING \| findstr ":443 "` |
| The app log (`tb logs app`) says `Cannot prepare the data directory.`, the container restarts and `https://localhost/healthz` answers 502 | The `chown` step of step 4 is missing, or was skipped after `down -v`. Run it, then `tb up -d`. (`Data directory must be owned by you with mode 700` is a different case: an existing directory with the wrong owner; not run) |
| Browser or `curl` fails with a certificate or connection error on `https://127.0.0.1` or the machine name | Caddy serves only `localhost` here, so other names never reach the app. Open `https://localhost` exactly (this row is not verified) |
| Browser shows `{"error":"local-origin-required"}` or `same-origin-required` | The `Host` or `Origin` differs from `https://localhost`, for example `TB_HOSTNAME` was changed in `.env`. Set it back to `localhost` |
| `The vault key does not match this data directory.` | A secret file was written again or has a BOM (verified with a BOM in `vault_passphrase` on existing data). Put back the saved `vault_passphrase` written without a BOM (step 3) |
| `Cannot read the vault passphrase file` | `secrets\vault_passphrase` is missing; see step 3 |

## 8. Team instance on a Mac through a tunnel

The team instance is not part of 0.1.0: testers of 0.1.0 use the desktop app (section 9), and this text and its
files stay for a later release.

For a small team that uses one always-on Mac in the office as the hosted instance, reached from the internet
without opening a port on the office router. It runs the same image and `compose.yaml` as section 7, with an
override file and a plain-HTTP Caddyfile; a tunnel program on the Mac carries the traffic. It is an interim
setup for the first release, not the Azure environment of section 1: one machine, one disk, no off-Mac backup
unless you add one (step 8). Commands are bash or zsh on macOS (Apple silicon, Docker Desktop).

**Not verified.** The Mac steps were written from the product documentation without access to the machine.
Nothing in this section ran on macOS, on arm64, through Cloudflare or through a dev tunnel. Only
`docker compose config` of the override was run (on Windows, Compose 5.6, the daemon stopped). Each step
below marks what is unproven; record the first run's result in the ticket log.

**How it is wired.**

```text
browser --https--> Cloudflare (TLS, name) --tunnel--> cloudflared on the Mac --http--> 127.0.0.1:8080
   Caddy (container, plain HTTP, no certificate) --> Test Bench (127.0.0.1:4319 in Caddy's network namespace)
```

The tunnel ends TLS at the edge, so the origin side is plain HTTP and Caddy must not ask for a certificate or
redirect every request to HTTPS (the tunnel would loop). `mac-tunnel.Caddyfile` turns `auto_https` off, serves
`:80`, logs requests (so the client address in `Cf-Connecting-Ip` is recorded), and redirects only a request
that carries `X-Forwarded-Proto: http`, as a fallback for the edge's own redirect (step 5). `mac-tunnel.example.yaml`
publishes that port as `127.0.0.1:8080` only (nothing on the office network) and replaces the data volume with a
Docker volume, as `local.example.yaml` does. The app stays on loopback in Caddy's namespace with no `ports:` of
its own. The security headers (CSP, `X-Frame-Options`, `nosniff`, `Referrer-Policy`) come from the app, not from
Caddy, so they pass through unchanged. The other choice, pointing the tunnel at the app directly, is not
possible: the app listens on loopback inside Caddy's namespace, so nothing outside can reach it without Caddy.
The tunnel should not call Caddy over HTTPS: Caddy would need a certificate it cannot get for a name it does
not serve itself. The app checks `Host` and `Origin` against `TB_PUBLIC_ORIGIN`, which compose builds as
`https://${TB_HOSTNAME}`, so `TB_HOSTNAME` must be exactly the public host name.

**Separate project name.** The stack runs under `-p test-bench-mac` (same reason as section 7). Its volume is
`test-bench-mac_tb-data`, its run network `test-bench-mac-runs`.

### Prerequisites

- **Docker Desktop** with Compose 2.24.4 or newer. Settings, Resources: memory 8 GB or more (a suite run may
  use `TB_RUN_MEMORY` 3 GB, a repository job `TB_JOB_MEMORY` 2 GB, `pdf` 2 GB, plus `app`; section 4 has the
  budget). Settings, General: start Docker Desktop when you sign in; turn off automatic updates and update it
  by hand, outside working hours. `restart: unless-stopped` brings the containers back when it starts. Docker
  keeps container logs without a size limit on Docker Desktop unless you set one (not verified): look at the
  disk use of Docker Desktop (Settings, Resources, Disk) when you check the instance.
- **The Mac never sleeps.** System Settings, Battery (or Energy): on the power adapter, prevent automatic
  sleeping when the display is off. Keep the power adapter connected. A closed lid sleeps the Mac whatever you
  set, unless an external display is connected: leave the lid open (the display can be dark), or run
  `sudo pmset -a disablesleep 1` (not verified on this Mac; undo with `0`). Also:

  ```sh
  sudo pmset -c sleep 0 displaysleep 10       # on the adapter: no system sleep
  sudo pmset -a autorestart 1                 # start again after a power cut
  pmset -g | grep -E "sleep|autorestart"
  mkdir -p "$HOME/Library/LaunchAgents"
  cat >"$HOME/Library/LaunchAgents/com.test-bench.caffeinate.plist" <<EOF
  <?xml version="1.0" encoding="UTF-8"?>
  <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
  <plist version="1.0"><dict>
    <key>Label</key><string>com.test-bench.caffeinate</string>
    <key>ProgramArguments</key><array><string>/usr/bin/caffeinate</string><string>-is</string></array>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><true/>
  </dict></plist>
  EOF
  launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.test-bench.caffeinate.plist"
  ```

  (Indent the heredoc lines to column 0 when you paste; `EOF` must start the line.) `caffeinate -is` keeps the
  Mac awake while it runs on the adapter. Check with `pmset -g assertions`.
- **macOS updates postponed.** System Settings, General, Software Update: turn off automatic installs. A
  restart takes the instance down (below). Apply updates by hand, in a planned window, after a backup.
- **FileVault on** (the data disk holds accounts, sealed secrets and customers' test results). Consequence: after
  a restart or a power cut the Mac waits at the FileVault login screen, and nothing (Docker Desktop, the tunnel,
  the backup job) starts until someone signs in at the keyboard. Auto-login is not available with FileVault.
  Someone in the office must know the password and be told when the instance is down (step 9).
- Homebrew, Git, Node 24 (`brew install node@24`, same major as the image; the repository needs 24.15 or
  newer) and `openssl` (macOS has it). Access to the repository's GitLab to clone the tag.
- A Cloudflare account (free), a registered free name (step 1) and a browser on the Mac for the one-time logins.

### 1. Name and Cloudflare (once, by hand, not verified)

1. Register a free name at DigitalPlat FreeDomain (`https://domain.digitalplat.org/`), for example
   `<name>.dpdns.org` or `<name>.us.kg`. The registrar login controls the name, and the nameservers decide who
   answers for it: turn on two-factor sign-in on the DigitalPlat account and on the Cloudflare account, and
   keep both logins in the password manager (a hijacked account redirects the name and collects every
   password and token typed into the instance).
2. In Cloudflare: Add a site, enter the name, pick the Free plan. Cloudflare shows two nameservers. At
   DigitalPlat set them as the name's nameservers. Wait until Cloudflare shows the site as Active (minutes to
   hours). Some suffixes may be refused by Cloudflare; `.dpdns.org` and `.us.kg` were reported to work (not
   tested here). A free name can be withdrawn by its provider: keep the hostname in one place (`.env`) so a
   move to another name is a single change, and take the backup of step 8 seriously.
3. The instance host name is `test-bench.<domain>` (any label works). Use it everywhere below.

### 2. Build the image on the Mac

Docker Desktop on Apple silicon builds a `linux/arm64` image natively; `node:24.22.1-bookworm-slim` and
`caddy:2.10` are multi-architecture. Build from the release tag, so the image is the tagged source:

```sh
git clone <repository-url> "$HOME/test-bench-src" && cd "$HOME/test-bench-src"
git checkout v0.1.0
docker build -t test-bench:0.1.0 .
docker image inspect test-bench:0.1.0 --format '{{.Architecture}} {{.Id}}'    # arm64 sha256:...
node scripts/check-image-pdf.mjs test-bench:0.1.0                             # ends with: PDF bytes <n> %PDF-
```

Write the image ID in the release notes: this image was built on the Mac, not by CI, so it is not the digest
that CI would push (the CI-built image is the one promoted through staging and production; this instance
has no registry). Expect the first build to take several minutes. A transient buildkit `EOF` is fixed by
running the command again.

If a step fails because it is x86-only (not verified, none known): `exec format error` means an `amd64` image
was pulled (find which line: `docker build --progress=plain`); never set `--platform linux/amd64` as a
workaround, because emulation makes chromium and the seccomp profile an untested case. Check in order: the
`apt-get` layer (chromium, git-lfs and iproute2 packages exist for arm64 in Debian bookworm; not verified),
`pnpm install --frozen-lockfile --ignore-scripts` (a native dependency without an arm64 build), and
`check-image-pdf.mjs` (the PDF printer and `pdf-seccomp.json`, which is Docker's default profile plus namespace
calls; arm64 rules not verified). Stop and report the failing step; do not work around it.

**Run the test suites on the Mac (release evidence).** The repository's POSIX scripts and tests have run on
Windows and in Linux CI; the Mac result is the new evidence. Do it now, before step 3 creates any secret on
this machine: installing the dependencies can run their scripts, and a script that runs as your user could read
the instance folder and the tunnel credentials (or run it from a separate macOS account). `--ignore-scripts`
is what CI and the `Dockerfile` use, so no dependency script runs here either:

```sh
corepack enable        # if it is missing: npm install -g corepack
pnpm install --frozen-lockfile --ignore-scripts
pnpm check
```

Put the exit code and the last lines in the ticket log. `pnpm check` runs the coupling guard, licences, notices,
typecheck, tests and the web build; without `private/denylist.txt` or `TEST_BENCH_DENYLIST` the guard prints
`generic checks only`, which is expected on the Mac. `pnpm test:e2e` is optional (it runs the browser suites, which
need Playwright browsers for arm64; not verified). It skips the desktop suite and prints a `desktop e2e:` line.
`pnpm test:e2e:desktop` runs that suite natively on the Mac and opens Electron windows; CI job `desktop-e2e` runs it
on every merge request on Linux under xvfb. A failure on the Mac that passes in CI is a finding about the platform:
report it, do not edit the test.

### 3. Create the instance folder and secrets

The folder is `TB_ROOT` and holds secrets: keep it inside your profile, outside the repository, with no spaces
in the path. From the repository checkout at the tag. The admin name is generated: `admin` is the first name an
attacker tries, and five wrong passwords lock an account (section 3), so a known name can be locked on purpose.

```sh
host=test-bench.<domain>                       # the host name of step 1, no https://
admin="admin-$(openssl rand -hex 4)"           # for example admin-3f9a1c2e; written to .env
inst="$HOME/TestBenchMac"
mkdir -p "$inst/release" "$inst/secrets" "$HOME/TestBenchBackups" "$HOME/.cloudflared"
chmod 700 "$inst" "$inst/secrets" "$HOME/TestBenchBackups" "$HOME/.cloudflared"
# Time Machine must not copy the secrets or the tunnel credentials
tmutil addexclusion "$inst/secrets" "$HOME/.cloudflared"
cp deploy/compose.yaml deploy/pdf-seccomp.json "$inst/release/"
cp deploy/mac-tunnel.example.yaml "$inst/mac-tunnel.yaml"
cp deploy/mac-tunnel.Caddyfile "$inst/"
gid=$(docker run --rm -v /var/run/docker.sock:/var/run/docker.sock --entrypoint stat test-bench:0.1.0 -c %g /var/run/docker.sock)
printf 'TB_ROOT=%s\nTB_DATA=tb-data\nTB_HOSTNAME=%s\nTB_ADMIN_USERNAME=%s\nTB_DOCKER_GID=%s\n' "$inst" "$host" "$admin" "$gid" >"$inst/.env"
echo "first admin: $admin"                     # write it in the password manager
printf 'TB_IMAGE=test-bench:0.1.0\n' >"$inst/release/image.env"
```

`release/Caddyfile` is not copied: the override mounts `mac-tunnel.Caddyfile` in its place. `TB_DATA` is ignored,
as in section 7. To use Connect GitLab (section 4) add `TB_GIT_HOSTS=<gitlab host>` to `.env`. Create the
secrets once; running this again while the data volume exists gives a passphrase that does not match the data:

```sh
openssl rand -base64 32 >"$inst/secrets/vault_passphrase"
openssl rand -base64 18 >"$inst/secrets/admin_password"
chmod 644 "$inst/secrets/"*
```

**Docker Desktop file sharing.** Settings, Resources, File sharing: remove the default shared folders and keep
only `$HOME/TestBenchMac` and `$HOME/TestBenchBackups` (the full paths). Then anything that
reaches the Docker socket (the `runner` service holds it) cannot bind-mount the rest of your home folder.
Not verified that nothing else breaks (an image build sends its context through the CLI and needs no entry);
if `tb up` says a path is not shared, add exactly that path. **Time Machine** (if it backs up this Mac): the
exclusions above are set; turn on "Encrypt backups" for the Time Machine disk, because the nightly backup of
step 8 and the instance folder's other files go there.

The files are `644` inside a `700` folder on purpose: Docker Desktop shows bind-mounted files to the container
under another owner, so a `600` file may be unreadable for uid 1000 (not verified; if `tb logs app` says
`Cannot read the vault passphrase file`, this is the first thing to check). The folder keeps other accounts out.
`admin_password` is the temporary password of the first admin (24 characters). **Copy
`secrets/vault_passphrase` into a password manager now: losing it makes every secret stored in the instance
unrecoverable. It is not in the backup of step 8 and not in Time Machine (the exclusion above), so the
password manager is its only copy; keep it away from the backups.** Never change it.

Define the compose shortcut for every new terminal (zsh: add it to `~/.zshrc`):

```sh
tb() { docker compose -p test-bench-mac --project-directory "$HOME/TestBenchMac" --env-file "$HOME/TestBenchMac/.env" --env-file "$HOME/TestBenchMac/release/image.env" -f "$HOME/TestBenchMac/release/compose.yaml" -f "$HOME/TestBenchMac/mac-tunnel.yaml" "$@"; }
```

### 4. Start the stack

```sh
tb config | grep -E "host_ip|published|mac-tunnel.Caddyfile|TB_PUBLIC_ORIGIN"
tb up --no-start
docker run --rm --user root --entrypoint sh -v test-bench-mac_tb-data:/data test-bench:0.1.0 -c "chown 1000:1000 /data && chmod 700 /data"
tb up -d
curl -s http://127.0.0.1:8080/healthz
tb ps
```

`tb config` must exit 0 and show `host_ip: 127.0.0.1` with `published: "8080"` and no other published port, the
`mac-tunnel.Caddyfile` mount, and `TB_PUBLIC_ORIGIN: https://test-bench.<domain>`. (The first three were seen in a
test of `docker compose config` with this override; the Caddyfile itself was not run through `caddy validate`.) If
a port shows no `host_ip`, stop: the override is not applied. The `chown` is the same one-off as section 7 step 4
and must be repeated after every volume delete. The health check prints `{"status":"ok"}` within about 30
seconds; `tb ps` then shows `app`, `pdf` and `runner` as `healthy`. If `runner` shows `engine-unreachable`, the
group in `TB_DOCKER_GID` or the Docker socket mount does not fit Docker Desktop on macOS (not verified); report it.

### 5. Connect the tunnel (Cloudflare)

```sh
brew install cloudflared
cloudflared tunnel login                               # browser: choose the site of step 1
cloudflared tunnel create tb                           # prints the tunnel ID, writes ~/.cloudflared/<ID>.json
cloudflared tunnel route dns tb "$host"                # CNAME in the Cloudflare zone
chmod 600 "$HOME/.cloudflared/"*.json
```

`login` needs the site to be Active. It also writes `~/.cloudflared/cert.pem`, a certificate that lets whoever
holds it create and delete tunnels and DNS routes on the whole Cloudflare zone; running a tunnel needs only the
`<ID>.json` credentials. Once `route dns` has worked, move `cert.pem` off the Mac (into the password manager as
an attachment, or an encrypted disk) and delete it here; put it back only to create or remove a tunnel. Not
verified that `tunnel run` and the service work without it, which is why `config.yml` below names the tunnel
by its ID: a name needs `cert.pem` to be looked up (also not verified). Write `~/.cloudflared/config.yml`
(absolute paths: the service may not run with your `~`; replace `<you>`, `<ID>` and the host name):

```yaml
tunnel: <ID>
credentials-file: /Users/<you>/.cloudflared/<ID>.json
ingress:
  - hostname: test-bench.<domain>
    service: http://127.0.0.1:8080
    originRequest:
      httpHostHeader: test-bench.<domain>
  - service: http_status:404
```

Cloudflare passes the browser's `Host` and `Origin` through by default (not verified); `httpHostHeader` pins the
`Host` to the public name in case it does not. `cloudflared tunnel ingress validate` checks the file. Run it once
in the foreground to see it connect (`cloudflared tunnel run <ID>`), then stop it with `Ctrl-C` and install the
service as your own user first, without `sudo` (a user LaunchAgent that starts when you sign in; not verified):

```sh
cloudflared service install
launchctl list | grep -i cloudflared
curl -s "https://$host/healthz"                        # {"status":"ok"}
```

If the service does not install or does not start as your user (the error or `launchctl list` shows it), use
`sudo cloudflared service install` instead (a system service; not verified either). Then it may not find
`~/.cloudflared/config.yml`: copy `config.yml` and the credentials file to `/etc/cloudflared/` and correct the
`credentials-file` path. Either way it starts again after a restart of the Mac only once someone has signed in
(FileVault, above). Its log is `~/Library/Logs/com.cloudflare.cloudflared.err.log` (`/Library/Logs/...` for the
system service); not verified. Restart it with `launchctl kickstart -k "gui/$(id -u)/com.cloudflare.cloudflared"`
(system service: `sudo launchctl kickstart -k system/com.cloudflare.cloudflared`).

**Browsers must use HTTPS only.** In Cloudflare, SSL/TLS, Edge Certificates: turn on "Always Use HTTPS" (HSTS is
optional; leave it off until the setup has run for a while). Check from the Mac:

```sh
curl -sI "http://$host/healthz" | head -1              # HTTP/1.1 301 or 308, not 200
```

Without it a person who types the name without `https://` sends the password in clear text to the edge. Tell
whoever sets up CI uploads (`/api/v1/ingest`, `/api/v1/ingest/load`, `/api/v1/ingest/findings` and `/api/v1/ingest/accessibility`) to use the `https://` URL: a bearer token sent over `http://` is
exposed on that first request even if the answer is a redirect. The `Caddyfile` has a second, weaker check (it
redirects when the tunnel sends `X-Forwarded-Proto: http`; whether `cloudflared` sends it is not verified).
Check that it does not break the tunnel: `curl -s "https://$host/healthz"` must still print `{"status":"ok"}`, and
`curl -sI -H 'X-Forwarded-Proto: http' http://127.0.0.1:8080/healthz | head -1` shows the redirect.

**Rate-limit sign-in.** One Free-plan rule in Cloudflare (Security, WAF, Rate limiting rules): when the request
matches `http.request.method eq "POST" and http.request.uri.path eq "/api/v1/auth/login"`, count by IP address and
block above 10 requests, for the longest period and duration the Free plan allows (the form shows its limits; not
verified). It slows guessing and lock-out attempts from one address; it does not stop a distributed one.

Optional second gate, not needed for the release: Cloudflare Access (Zero Trust Free plan) in front of the
host asks for an email code before the app's own login, so strangers cannot even reach the sign-in page or lock
accounts. It blocks the four CI upload endpoints, `POST /api/v1/ingest`, `POST /api/v1/ingest/load?runId=`,
`POST /api/v1/ingest/findings` and `POST /api/v1/ingest/accessibility?runId=`, unless each gets a bypass rule (all four carry their own `tbi_` bearer project token).
Write four explicit bypass rules, one per path: a rule for `/api/v1/ingest` alone may not cover `/api/v1/ingest/load`,
`/api/v1/ingest/findings` or `/api/v1/ingest/accessibility` (whether Access matches sub-paths is not verified), and a wildcard such as `/api/v1/*`
would open every API path. No other API path gets a
bypass; all of them need a session. After setting the rules, check from outside Access (no cookie). Send a
well-formed dummy token, `tbi_` plus 32 characters from `[A-Za-z0-9_-]`, to each path:

```sh
dummy="tbi_$(printf 'x%.0s' $(seq 32))"
for p in /api/v1/ingest "/api/v1/ingest/load?runId=RUN-0-00000000" /api/v1/ingest/findings "/api/v1/ingest/accessibility?runId=RUN-0-00000000"; do
  curl -s -X POST -H "Authorization: Bearer $dummy" -H 'Content-Type: application/octet-stream' \
    --data-binary x -w '  HTTP %{http_code}\n' "https://$host$p"
done
```

Each must answer the app's `401` with `{"error":"token-invalid"}`: the bypass works and the token is unknown.
With no `Authorization` header the app answers the same `401` `token-invalid`, so a probe without a token checks
the same thing. A `403` `{"error":"same-origin-required"}` JSON body means the app refused a foreign `Origin` (curl
sends none); it is the app, not Access, and is no reason to widen a bypass. An Access login page, a redirect or an Access
`403` page (HTML, not that JSON) means the path has no bypass rule yet. Also
`curl -s -o /dev/null -w '%{http_code}\n' "https://$host/api/v1/projects"` must still not answer `200`. Not verified.

### 6. First admin

Open `https://test-bench.<domain>` (no certificate warning: Cloudflare holds a valid one). Sign in as the admin
name of step 3 (`grep TB_ADMIN_USERNAME "$HOME/TestBenchMac/.env"`) with the temporary password
(`cat "$HOME/TestBenchMac/secrets/admin_password"`); the app asks for a new one. Right away, before anyone else
is invited, create a second account with the Admin role (Settings, Users), so a locked or forgotten first
admin does not lock everyone out (section 3: the only other way back is a restore). Then continue as section 1,
step 8: Roles, Projects, and switch AI off. A message
`{"error":"same-origin-required"}` or `local-origin-required` means `Host` or `Origin` does not equal
`https://$host` (see Troubleshooting).

### 7. Smoke test

1. From the checkout: `MAC_URL="https://$host" node scripts/smoke.mjs MAC_URL` must end with `SMOKE OK`. It may
   fail on a page Cloudflare serves in front of the app (a challenge, an error page); then the browser checks
   below decide (not verified).
2. In the browser, through the tunnel: sign in (done in step 6), open the Settings page, create a project.
3. **Sample suite.** Put the repository's sample project under the data volume and install it (the first
   command copies it from the tag; the folder must be real, directly under `/data/repos`, section 4):

   ```sh
   git -C "$HOME/test-bench-src" archive v0.1.0 examples/sample-project | docker run --rm -i -v test-bench-mac_tb-data:/data --entrypoint sh test-bench:0.1.0 -c "mkdir -p /data/repos/sample && tar -x --strip-components=2 -C /data/repos/sample"
   tb exec runner node /app/packages/runners/src/prepare.ts repo sample -- npm install
   ```

   Add the repository in the project with the path `/data/repos/sample`, add an environment and a suite
   (`npm test`, the `vitest` unit tests), and run it. The run must end `passed` and be shown in the app. The
   `playwright` suite of the sample also needs `tb exec runner node /app/packages/runners/src/prepare.ts browsers sample`
   (chromium for arm64; not verified). Or run a small real project instead, through Connect GitLab (section 4).
4. **PDF export**: open the run's report and export PDF. It must download a file that opens.
5. **Upload**: upload a small file (a case import or an attachment) through the tunnel and see it in the app.
6. `tb ps` shows `app`, `pdf`, `runner` healthy; `tb logs --tail 50 app` has no errors.

Write each result (passed, failed, not run) in the ticket log.

### 8. Daily backup and restore rehearsal

The data lives in one Docker volume on the Mac's disk. The backup copies it to `~/TestBenchBackups`: the
database, vault data and run results, but not `repos`, `git` and `ms-playwright` (a checkout and its browsers can
be fetched again: after a restore each repository shows `folder-missing`, use "Try again", section 6). It stops
`app` for the copy so the database is consistent (a few seconds to a minute; a suite run in progress at that
time is ended), and keeps the last 14 files. A backup on the same disk does not survive a lost Mac: let Time
Machine copy `~/TestBenchBackups` to another disk (with "Encrypt backups" on, step 3), or copy it to company
storage by hand each week. The backup holds the sealed data and the accounts, but not the vault passphrase
(the secrets folder is excluded from Time Machine and is never copied here): the passphrase in the password
manager is what opens a restored copy.

```sh
cat >"$HOME/TestBenchMac/backup.sh" <<'EOF'
#!/bin/sh
set -eu
inst="$HOME/TestBenchMac"; dest="$HOME/TestBenchBackups"
stamp=$(date +%Y%m%d-%H%M%S)
image=$(sed -n 's/^TB_IMAGE=//p' "$inst/release/image.env")
tb() { docker compose -p test-bench-mac --project-directory "$inst" --env-file "$inst/.env" --env-file "$inst/release/image.env" -f "$inst/release/compose.yaml" -f "$inst/mac-tunnel.yaml" "$@"; }
mkdir -p "$dest" && chmod 700 "$dest"
tb stop app
trap 'tb start app' EXIT
docker run --rm --user root --entrypoint tar -v test-bench-mac_tb-data:/data:ro -v "$dest:/backup" "$image" \
  -C /data --exclude=./repos --exclude=./git --exclude=./ms-playwright --exclude=./test-bench/tmp -czf "/backup/data-$stamp.tar.gz" .
ls -t "$dest"/data-*.tar.gz | tail -n +15 | xargs rm -f
echo "BACKUP OK data-$stamp.tar.gz"
EOF
chmod 700 "$HOME/TestBenchMac/backup.sh"
"$HOME/TestBenchMac/backup.sh"
```

It must end with `BACKUP OK` and `tb ps` must show `app` healthy again. To run it every night at 03:00:

```sh
cat >"$HOME/Library/LaunchAgents/com.test-bench.backup.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.test-bench.backup</string>
  <key>ProgramArguments</key><array><string>/bin/sh</string><string>$HOME/TestBenchMac/backup.sh</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string></dict>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>3</integer><key>Minute</key><integer>0</integer></dict>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/tb-backup.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/tb-backup.log</string>
</dict></plist>
EOF
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.test-bench.backup.plist"
```

`launchd` has a short `PATH`; the `docker` command of Docker Desktop is in `/usr/local/bin` (not verified on this
Mac; if the log says `docker: command not found`, add the folder `which docker` shows). Read
`~/Library/Logs/tb-backup.log` the next morning for `BACKUP OK`.

**Restore rehearsal** (do it once before real data goes in, and then monthly). It restores the newest backup
into a scratch volume and checks the database; it touches nothing of the running stack:

```sh
f=$(ls -t "$HOME"/TestBenchBackups/data-*.tar.gz | head -1)
docker volume create tb-restore-test
docker run --rm --user root --entrypoint sh -v tb-restore-test:/data -v "$HOME/TestBenchBackups:/backup:ro" test-bench:0.1.0 -c "tar -xzf /backup/$(basename "$f") -C /data"
docker run --rm --entrypoint node -v tb-restore-test:/data test-bench:0.1.0 -e "const {DatabaseSync}=require('node:sqlite');console.log(new DatabaseSync('/data/test-bench/bench.db').prepare('PRAGMA integrity_check').get())"
docker volume rm tb-restore-test
```

It must print `integrity_check: 'ok'`. That proves the file is a readable database, not that the passphrase
opens the secrets in it; a full rehearsal on a second stack was not defined.

**Restore for real** (a damaged or lost volume; the backup holds the same environment's data, so the same
vault passphrase must still be in `secrets/`):

```sh
tb stop app runner
docker run --rm --user root --entrypoint sh -v test-bench-mac_tb-data:/data -v "$HOME/TestBenchBackups:/backup:ro" test-bench:0.1.0 -c "find /data -mindepth 1 -maxdepth 1 ! -name repos ! -name git ! -name ms-playwright -exec rm -rf {} + && tar -xzf /backup/<file>.tar.gz -C /data"
tb start app runner
```

If the volume itself is gone, recreate it first (`tb up --no-start`, then the `chown` of step 4). Then check
`/healthz`, sign in, and press "Try again" on each repository. Section 5 applies for a schema upgrade: a backup
taken before the upgrade, and the image of the version it came from.

### 9. Health checks and routine operations

| Task | How |
| ---- | --- |
| Status | `tb ps` (`app`, `pdf`, `runner` healthy, `caddy` up) |
| Local health | `curl -s http://127.0.0.1:8080/healthz` returns `{"status":"ok"}` |
| Health from outside | `curl -s https://test-bench.<domain>/healthz`; or `cloudflared tunnel info <ID>` (connections listed) and the Cloudflare dashboard (Zero Trust, Networks, Tunnels: Healthy) |
| Service state | `launchctl list \| grep -iE "cloudflared\|test-bench"` |
| Logs | `tb logs --tail 50 app` (also `caddy`, `runner`, `pdf`) |
| Memory | `docker stats --no-stream` |
| Restart the app | `tb restart app` |
| Restart the tunnel | `launchctl kickstart -k "gui/$(id -u)/com.cloudflare.cloudflared"` (system service: `sudo launchctl kickstart -k system/com.cloudflare.cloudflared`) |
| Who connects | `tb logs caddy` (access log; the client address is in `Cf-Connecting-Ip`). Look for bursts of `POST /api/v1/auth/login` |
| After a restart of the Mac | Sign in at the keyboard (FileVault); Docker Desktop and the tunnel start; check `tb ps` and the outside health. The instance is down until then |
| Upgrade | Backup first (step 8). Check out the new tag, build `test-bench:<new>`, copy `deploy/compose.yaml`, `deploy/pdf-seccomp.json` to `release/` (and the override files if they changed), set `TB_IMAGE` in `release/image.env`, `tb up -d`, wait for healthy |
| Rollback to the previous image | Keep the previous image (`docker image ls test-bench`). Put its tag back in `release/image.env` (`TB_IMAGE=test-bench:<old>`), restore the previous `compose.yaml` and `pdf-seccomp.json` if they changed, then `tb up -d`. If the new version ran a schema migration, the old image refuses the newer database: restore the backup taken before the upgrade (step 8, "Restore for real") with the old image, as section 5 |
| Stop everything | `tb stop` (data kept); the tunnel service keeps answering 502 until the stack runs again |
| Delete everything | `tb down -v`, then `docker network rm test-bench-mac-runs`. Deletes the data volume: the backup and the passphrase are the only way back |

The instance has no alert. Someone should open the outside health URL each morning, or use a free uptime
monitor on `https://test-bench.<domain>/healthz` that mails the team (not set up here).

### 10. Limits of this setup and what they mean for users

| Limit | What users see | Status |
| ----- | -------------- | ------ |
| Cloudflare Free: a proxied request that gets no answer for about 100 s ends with error 524 | A request that takes longer fails at the edge while the app may go on. The `pdf` service already stops a print at 60 s (`pdf-timeout`), so a PDF fails first in the app. Long actions that wait for one reply (a very large import) can show 524 | about 100 s, not verified here |
| Cloudflare Free: request body up to 100 MB | An upload above it is refused before it reaches the app. The app's own upload limits are lower for most files; keep files small | 100 MB, not verified here |
| One Mac, one disk, one internet line | No failover; an update, restart, power cut or Docker Desktop update stops it until someone signs in (FileVault) | by design |
| FileVault login after a restart | Nothing starts without a person at the keyboard | by design |
| Cloudflare sees the traffic (it ends TLS) | Passwords and reports pass through its edge in clear text | accepted for this setup |
| The free name can be withdrawn or refused by Cloudflare | The URL stops working; move the name (a change of `TB_HOSTNAME`, `config.yml` and the DNS route) | not under our control |
| Whoever controls the name's nameservers (the DigitalPlat and Cloudflare accounts) controls where it points | They can send the name to their own server and collect every password and token typed in. Two-factor sign-in on both accounts is required (step 1). A company-owned domain is preferred as soon as one is available | accepted for the first release |
| Public Suffix List status of the free suffix | If the suffix is not on the list, sibling names under it can set cookies for each other's sites; the session cookie is `SameSite=Strict` and `HttpOnly` but this was not assessed | not verified |

### 11. Security

- **The app login is the only gate.** The tunnel is public: anyone on the internet can open the sign-in page.
  Use long passwords, keep the admin accounts few, review Settings, Users each week, and do not create accounts
  for people who do not need them. The first admin has a generated name (step 3) and there is a second admin
  (step 6).
- **Lock-out abuse.** Five wrong passwords lock an account for 15 minutes (section 3), whoever types them. A
  stranger who learns a colleague's user name (usually the email or first name) can keep that account locked,
  and the app has no per-address limit. The Cloudflare rate-limit rule (step 5) only slows one address. The
  remedy is Cloudflare Access in front of the host, with bypass rules for `/api/v1/ingest`, `/api/v1/ingest/load`, `/api/v1/ingest/findings` and `/api/v1/ingest/accessibility` (step 5); it is
  not set up, so this risk is open. Look at `tb logs caddy` for bursts of sign-in attempts.
- **Trusted projects only.** Suite runs execute a project's own code. On this Mac the run containers run inside
  Docker Desktop's VM and can reach whatever the Mac reaches on the office network and the internet. The run
  template blocks only the cloud metadata addresses (`169.254.0.0/16`, `168.63.129.16`), which means nothing
  here. The network firewall for run containers (TB-012) is for Linux only and is not on main, so there is no
  egress control. Only add repositories of projects the team owns and trusts; never a customer's or a
  stranger's code. Keep the Mac off any network segment with sensitive systems if the office can arrange it.
  A run container can also reach the Mac's own loopback services through `host.docker.internal` (Docker
  Desktop maps it to the Mac): the instance itself on `127.0.0.1:8080` (it answers as an unauthenticated
  client, and signs in need a password), the `cloudflared` metrics port, and any development server or
  database running on the Mac. Do not run anything sensitive on the Mac that listens on loopback without its
  own login (not verified that Docker Desktop's network setting changes this).
- **The runner holds the Docker socket** (as on a VM, ADR 0005): whoever controls it controls the Docker VM,
  and through shared folders possibly files of the Mac user that Docker Desktop shares. Do not add file sharing
  of your home folder beyond what Docker Desktop needs; the instance folder is mounted for the compose files only.
- **Secrets**: the vault passphrase is a file in a `700` folder and a password-manager entry, never in `.env`,
  a chat or the repository. `.env` holds no secret. Only `127.0.0.1:8080` is published, never `0.0.0.0`
  (check: `netstat -an | grep LISTEN | grep 8080` shows `127.0.0.1.8080`; not verified).
- Anyone who can sign in to the Mac, or who has the Docker Desktop user, can read the data volume. Use a
  dedicated macOS account for the instance if the Mac is shared, with FileVault and a screen lock on.

### 12. Troubleshooting

| Symptom | Cause and fix |
| ------- | ------------- |
| `{"error":"same-origin-required"}` or `local-origin-required` in the browser | `Host` or `Origin` is not `https://<TB_HOSTNAME>`: `TB_HOSTNAME` in `.env` differs from the name users open (then `tb up -d app`), or the tunnel rewrites `Host` (keep `httpHostHeader` in `config.yml`, restart cloudflared). Open the page only through the public name, not `http://127.0.0.1:8080`: the `Host` there is not the public one and every write is refused |
| Cloudflare error 1033 or 530 on the name | The tunnel is not connected: `launchctl list \| grep -i cloudflared`, the service log, `cloudflared tunnel info <ID>`; sign in on the Mac (FileVault) |
| Browser says too many redirects, `tb logs caddy` shows `308` for every request | The tunnel sends `X-Forwarded-Proto: http` on HTTPS requests, so the fallback redirect in `mac-tunnel.Caddyfile` loops. Delete its two lines (`@plain` and `redir`) from `~/TestBenchMac/mac-tunnel.Caddyfile` and `tb restart caddy`; rely on "Always Use HTTPS" (step 5) |
| Cloudflare 502 | `cloudflared` runs, nothing answers on `127.0.0.1:8080`: `tb ps`, `tb up -d`, `curl http://127.0.0.1:8080/healthz` |
| Cloudflare 524 | The request took about 100 s or more; shorter action, or a smaller report |
| `tb config` shows no `host_ip` or ports 80 and 443 | `mac-tunnel.yaml` is not in the `tb` command, or an old copy of the example is used: copy it again from the tag |
| `tb logs app`: `Cannot prepare the data directory.`, the container restarts | The `chown` of step 4 was skipped (new or deleted volume). Run it, then `tb up -d` |
| `Cannot read the vault passphrase file` | The file is missing, or unreadable for uid 1000 (see step 3: `chmod 644`, folder `700`) |
| `The vault key does not match this data directory` | `secrets/vault_passphrase` is not the one that sealed this data. Put back the saved passphrase; never generate a new one over existing data |
| Caddy redirects to HTTPS or asks for a certificate (`tb logs caddy`) | The standard `Caddyfile` is mounted instead of `mac-tunnel.Caddyfile`: `tb config \| grep Caddyfile` |
| `runner` unhealthy, `engine-unreachable` | `TB_DOCKER_GID` or the Docker socket mount does not fit Docker Desktop on macOS; section 6 row `runner-unavailable`. Report it, with `tb logs --tail 50 runner` |
| `pdf` unhealthy or `pdf-failed`, "No usable sandbox" | The arm64 image and `pdf-seccomp.json` were not proven together: `node scripts/check-image-pdf.mjs test-bench:0.1.0` and section 6. Stop and report |
| Everything is down after the night | Sleep, a restart or an update: `pmset -g log \| grep -E "Sleep\|Wake" \| tail`; check the Energy settings, `pmset -g assertions`, and the FileVault screen |
| The instance stopped being reachable after some days | The tunnel service lost its connection or the Mac slept: `launchctl kickstart -k "gui/$(id -u)/com.cloudflare.cloudflared"` (or the `sudo ... system/` form), then the outside health check. A cloudflared tunnel needs no re-login |
| Backup log has no `BACKUP OK` | Read `~/Library/Logs/tb-backup.log`. Docker Desktop not running, `docker` not in the agent's `PATH`, or the disk is full. `tb ps`: if `app` is stopped, `tb start app` |

### Fallback: Microsoft Dev Tunnels (no domain)

Use it only if the name or Cloudflare is not ready. The stack, the override, `.env` (apart from the host name)
and steps 2 to 4 and 6 to 8 are the same; only the tunnel changes. Dev Tunnels is a preview service, "not for
production workloads", and its limits are tighter: a fixed request timeout of 60 s, a request body of 16 MB,
5 GB of bandwidth per user per month, 1500 requests per minute per port, and an anti-phishing page the first
time a browser opens the URL (each user clicks Continue once per device; it can block scripts and CI uploads,
not verified). The sign-in token in the user keychain lasts "several days", so the tunnel stops until
someone signs in again: this is a daily-operations risk, not only a setup step.

```sh
brew install --cask devtunnel
devtunnel user login -g                                # GitHub; or: devtunnel user login
devtunnel create tb-hosted
devtunnel port create tb-hosted -p 8080 --protocol http
devtunnel access create tb-hosted --anonymous
devtunnel port update tb-hosted -p 8080 --host-header unchanged --origin-header unchanged
devtunnel show tb-hosted                               # the URL: https://<id>-8080.<cluster>.devtunnels.ms
```

By default web forwarding rewrites `Host` and `Origin` to `localhost`, which the app refuses
(`same-origin-required`): the last `port update` keeps them (the flags come from a GitHub issue, not from the
Microsoft Learn pages; check `devtunnel port update --help`). `TB_HOSTNAME` is the URL's host part
(`<id>-8080.<cluster>.devtunnels.ms`), so `TB_PUBLIC_ORIGIN` is exactly the tunnel's origin; set it in `.env`
before step 4 and run `tb up -d app` if you change it later. There is no official background service: run
`devtunnel host tb-hosted` from a user LaunchAgent:

```sh
cat >"$HOME/Library/LaunchAgents/com.test-bench.devtunnel.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.test-bench.devtunnel</string>
  <key>ProgramArguments</key><array><string>$(command -v devtunnel)</string><string>host</string><string>tb-hosted</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/tb-devtunnel.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/tb-devtunnel.log</string>
</dict></plist>
EOF
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.test-bench.devtunnel.plist"
```

A host can stop answering after a sleep (the log shows `401` "Refreshed tunnel access token is not valid"):
`launchctl kickstart -k "gui/$(id -u)/com.test-bench.devtunnel"`. Re-login every few days
(`devtunnel user login -g`, then the same `kickstart`). Whether a tunnel created without an expiry stays
for good was not checked: read `devtunnel show tb-hosted`. Limits that differ from step 10: a PDF or any
request that takes more than 60 s fails at the tunnel, uploads must stay under 16 MB, and a month of use can
pass 5 GB of bandwidth.

## 9. Desktop release

How the releaser (the PM or the EM) publishes the desktop installers of a tag (ADR 0019). Linux and Windows are
built by CI, the macOS dmg on the PM's Mac; files go to the project's generic package `test-bench-desktop/<label>`
(`<label>` is the tag without `v`), and the releaser creates the GitLab release page only after the checklist. The
tester's side is [docs/install.md](../docs/install.md).

The build bakes the release address of this project into the app (`--release-source`, from `CI_API_V4_URL` and
`CI_PROJECT_ID` in CI, from the `origin` remote on the Mac; never from tracked source). A build made without it, such
as a local `pnpm --filter @test-bench/desktop package`, never checks for updates (ADR 0020).

**Not verified.** No tag pipeline, upload or release has run yet: the CI jobs, the Wine image, the GitLab API calls
and the Mac step are proven only by unit tests with a fake GitLab, including the `pipelines` that the package files
API is expected to list for a file uploaded with a job token. Record the first run in the ticket log.

### Once per project

- **Release tags publish only what is on `main`**: `desktop-upload` refuses a tag whose commit is not on the default
  branch (`git merge-base --is-ancestor`), so unmerged code never becomes an installer. Protected `v*` tags are not
  required (they need a Maintainer); protect them later for a stronger guard. Whoever can push to `main` or upload a
  package can still change what is built; a checksum proves the file is the one published, not who built it.
- **Packages and registries** stay enabled, with duplicates **not** allowed for generic packages (Settings, Packages
  and registries, Duplicate packages, Generic: allow duplicates off, no exception). Every file of a label is written
  once (CI writes the installers and `SHA256SUMS.ci`, the Mac step the dmg and `SHA256SUMS`), so nobody, a branch
  job or a Developer included, can replace an installer or `SHA256SUMS` after it is published. A Developer can
  still upload a file first (with a personal token or from a branch job); the Mac and release steps refuse unless
  GitLab lists each CI file as uploaded only by a pipeline of the tag's commit in this project.
- **Protected packages**, if this GitLab offers package protection rules for generic packages (Settings, Packages
  and registries, Protected packages): add the pattern `test-bench-desktop`, minimum access to push: Maintainer.
  `desktop-upload` still works only if the tag was pushed by a Maintainer (the job acts for its pusher), and the
  token of the Mac step must be a Maintainer's. Without such rules the provenance check above is the only guard.
- **Testers** need at least Reporter access to the project to download from the release page.

### Versions

The tag `vX.Y.Z` or `vX.Y.Z-rc.N` must match `version` in `apps/desktop/package.json`, `VERSION` in
`apps/server/src/main.ts` and a `## X.Y.Z` heading in `CHANGELOG.md` (an optional ` (date)` after it). An rc and its
final release share `X.Y.Z`: bump nothing for an rc; only the file names carry `-rc.N`. Check before tagging:

```sh
node scripts/desktop-release.mjs check --tag vX.Y.Z-rc.N
```

### One command

On the PM's Mac (Apple silicon), from any checkout of this repository (it may be dirty or on another branch; it is
never changed):

```sh
corepack enable                 # once, if pnpm is missing
pnpm release                    # next version from the tags, shows it and asks
pnpm release --rc               # the next release candidate instead
pnpm release --minor            # or --major (add --rc for a first candidate); an explicit version works too:
pnpm release 0.2.0-rc.1
```

`scripts/release-mac.mjs` (`pnpm release:mac` is the same command) does everything up to a GitLab release page that
lists the macOS, Windows and Linux installers and `SHA256SUMS`, so installed apps show the update notice:

1. **Version.** Without an argument it reads the `v*` tags reachable from `origin/main` (after `git fetch --tags origin`):
   when the newest line `X.Y.Z` has rc tags but no `vX.Y.Z`, the plain command finalizes it (`X.Y.Z`) and `--rc` gives
   the next candidate (`X.Y.Z-rc.N+1`); otherwise it gives `X.Y.(Z+1)` (`--rc`: `-rc.1`). `--minor` gives `X.(Y+1).0`,
   `--major` `(X+1).0.0`. With no tag at all it uses the version in `apps/desktop/package.json` on `origin/main`. An explicit
   version must be higher than every final tag (an rc may sit on its own, not yet released, line). It prints the newest
   tag, the version and the steps, then asks `Release <version>? [y/N, or type a version]`: `y` goes on, an empty answer or
   `n` stops, a typed version is checked by the same rules and asked about again (three wrong answers stop it).
   `--yes` skips the question for scripts. Nothing outward happens before the answer.
2. **Bump** (only when `v<version>` does not exist and `origin/main` does not carry it yet; the rc and the final share
   `X.Y.Z`, so a later rc needs none). In a temporary worktree of `origin/main`: `version` in `apps/desktop/package.json`,
   `VERSION` in `apps/server/src/main.ts`, and the CHANGELOG heading (`## Unreleased` or `## X.Y.Z (unreleased)` becomes
   `## X.Y.Z (date)`; with neither, a new section on top lists the Conventional Commit subjects since the previous `v*`
   tag on main). `desktop-release.mjs check` must pass, then one commit `chore(release): X.Y.Z` is pushed to `main`. The
   commit runs the `commit-msg` check but not the `pre-commit` hook (a fresh worktree has no `node_modules`); CI runs
   `check` on it. If `main` moved meanwhile, it stops with one line: run the command again.
3. **Tag.** The tag goes on that commit and only that tag is pushed. An existing tag must point to a commit on
   `origin/main`, else it stops.
4. **CI.** It polls the GitLab API for the tag pipeline and prints one line per change of `check`, `desktop-linux`,
   `desktop-windows` and `desktop-upload`. A failed job stops it with the job name and URL; after 60 minutes it stops with
   the pipeline URL.
5. **macOS build.** In a fresh detached worktree of the tag it runs the tag's own `node scripts/desktop-release.mjs mac
   --tag vX.Y.Z` (the dmg, then `SHA256SUMS`), unless `SHA256SUMS` is already in the package.
6. **Release page.** In another fresh worktree of the tag, `desktop-release.mjs release --tag vX.Y.Z --notes <file>`.
   The notes are `--notes <file>` when given, else a temporary file saying `Checked with
   apps/desktop/e2e/RELEASE-CHECKLIST.md: not yet run for this version.` An rc is marked pre-release. It then prints
   the release page and the four download links (Mac, Windows, Linux, `SHA256SUMS`).

The token needs the `api` scope (Maintainer if the project requires it). It is `GITLAB_TOKEN` from the shell, else the
token glab stores for the GitLab host (after `glab auth login --hostname <host>` once), else asked, with no echo, after
the question is answered; it is sent as `Authorization: Bearer`, which takes personal and OAuth tokens. A personal
access token made for one release should expire in 7 days or less. It goes only into the
request headers of this process and the environment of the mac and release children: never a command line, a file,
the output or the shell history; git and every other child get none. Do not run `pnpm install` first: the mac step
runs `pnpm install --frozen-lockfile --ignore-scripts`, so no dependency script runs on the machine that holds the token.
Worktrees and temporary files are removed at the end, also on failure.

**Resume.** Every step is skipped when its result exists, so after a failure fix the cause and run the same command
with the explicit version it printed (`pnpm release X.Y.Z-rc.N`; without a version it would pick the next one): the
tag exists, so it is not created again; `SHA256SUMS` in the package skips the mac build; an existing release only
prints the links. A mac build that failed after its dmg upload cannot be repeated (GitLab refuses a second file of the
same name): tag the next rc.

**Without publishing** (a quick local test of an existing tag), `pnpm release X.Y.Z-rc.N --local` needs no token,
asks nothing and uploads nothing: it builds the dmg in a worktree of the tag (`pnpm install --frozen-lockfile
--ignore-scripts`, then `desktop-package.mjs --installer --target darwin-arm64` with the origin project as release
source), copies it to `~/Downloads` and prints its path and SHA-256.

**Hand checks before a tag exists** (ADR 0078): `pnpm release --local` with no version builds the `origin/main` commit at
the version in its `apps/desktop/package.json`, with the same steps (fresh worktree, `pnpm install --frozen-lockfile
--ignore-scripts`, `desktop-package.mjs --installer --target darwin-arm64`, origin project as release source). It needs
no token, asks nothing, uploads nothing and pushes nothing. It writes the dmg and a one-line `SHA256SUMS` to
`~/Downloads/test-bench-<version>-<commit 7 hex>/` (an existing folder of that name is replaced) and prints the dmg
path, the full commit, the release source and the SHA-256. `--rc`, `--minor` and `--major` are refused with it. The
build is ad-hoc signed and not notarized, as for a release, and the command neither adds nor removes the macOS
quarantine mark. It has the file name of the future release, so tell the two apart by the folder name and the SHA-256.
It does not replace the checklist: `apps/desktop/e2e/RELEASE-CHECKLIST.md` still runs on the published rc files, and a
step not run there is "not verified" in the release notes.

The checklist is not run by the command. Run `apps/desktop/e2e/RELEASE-CHECKLIST.md` on each OS from fresh downloads;
the default release notes say it was not run. To state otherwise, write the notes file first and pass `--notes`, or
delete the release page in GitLab and run the command again with `--notes`.

### Steps by hand (fallback)

The same result without `pnpm release`:

1. **Tag** the commit on the default branch (versions and CHANGELOG already bumped) and push only the tag
   (`git tag vX.Y.Z-rc.N <commit>`, `git push origin refs/tags/vX.Y.Z-rc.N`). A tag that does not match `vX.Y.Z` or
   `vX.Y.Z-rc.N` runs no desktop job.
2. **Watch CI**: `desktop-linux` and `desktop-windows` (stage `image`, after `check`) run the version check and build
   `test-bench-<label>-linux-x64.deb` and `test-bench-<label>-windows-x64-setup.exe`; `desktop-upload` (stage `deploy`)
   uploads both and a two-line `SHA256SUMS.ci` (the CI half; testers never need it). It refuses a tag whose commit is
   not on `main`. A failed job publishes nothing past what it uploaded; read its log. These three jobs need only
   `check` and do not depend on `HOSTED_PIPELINE`, so a tag pipeline builds the installers with the hosted path off.
3. **On the Mac**: `git fetch --tags origin`, `git checkout vX.Y.Z-rc.N`, a clean `git status`, `GITLAB_TOKEN` in
   the shell only (`read -rs GITLAB_TOKEN && export GITLAB_TOKEN`), then
   `node scripts/desktop-release.mjs mac --tag vX.Y.Z-rc.N`. It refuses a dirty tree (untracked files count), a HEAD that is
   not the tag, a missing tag, a package without `SHA256SUMS.ci` yet, a package that already has `SHA256SUMS`, a package
   that holds any file besides the two installers and `SHA256SUMS.ci`, and a CI file that GitLab does not list as
   uploaded only by a pipeline of the tag's commit in this project (package files API); then it installs without
   dependency scripts, builds `test-bench-<label>-macos-arm64.dmg` (ad-hoc signed, not notarized), uploads it, and writes
   `SHA256SUMS` once: the two lines of `SHA256SUMS.ci` byte for byte, then the macOS line.
4. **Checklist**: download the three files and `SHA256SUMS` fresh from the package `test-bench-desktop/<label>`
   (Deploy, Package registry; not from the build folders), into a folder outside the checkout, and run
   `apps/desktop/e2e/RELEASE-CHECKLIST.md` on each OS. Record every result in the ticket log.
5. **Notes**: write the not-verified list to a file outside the repository, for example `~/tb-notes.md`. A step that
   failed or did not run goes into the notes, or the release is not created. When every step passed, the file says
   so; `--notes` is always required.
6. **Release** (same clean checkout of the tag and `GITLAB_TOKEN` as for the Mac step; it refuses otherwise):

   ```sh
   node scripts/desktop-release.mjs release --tag vX.Y.Z-rc.N --notes ~/tb-notes.md
   ```

   It downloads `SHA256SUMS`, `SHA256SUMS.ci` and the three installers; refuses unless the package holds exactly
   those five files, each CI file was uploaded only by a pipeline of the tag's commit in this project, `SHA256SUMS`
   starts with the lines of `SHA256SUMS.ci` byte for byte, lists exactly the three installers and each file
   matches; refuses when a release for the tag exists; then creates the release: name `Test Bench <label>`
   (` (pre-release)` for an rc), the CHANGELOG section, a `Not verified` part with the notes, and four links (the
   three installers and `SHA256SUMS`).
7. **Revoke the token** (User settings, Access tokens), then `unset GITLAB_TOKEN` or close the shell.

The final release is `pnpm release` again (it finalizes the rc line), or steps 1 to 7 by hand with `vX.Y.Z` on the commit
the accepted rc was tagged on.

### Reruns and rollback

- `desktop-upload` refuses when the package already has `SHA256SUMS.ci`, and GitLab refuses a second file of any
  name in the package. A rebuild for the same version, or a Mac step that failed after its dmg upload, needs a new rc
  tag (`-rc.N+1`) on the fixed commit; the old package stays.
- A wrong release page: delete the release in GitLab (Deploy, Releases); the package files stay and `release` can run
  again. A wrong file in a package: delete the package version (Deploy, Package registry) and tag a new rc.
- The CI artifacts of the build jobs are kept 30 days; the package is the published copy.

### Troubleshooting

| Message | Meaning and action |
| ------- | ------------------ |
| `Release check failed for vX.Y.Z: ...` | A version or the CHANGELOG heading differs from the tag. Fix them on the default branch and tag again (a new rc) |
| `SHA256SUMS.ci already published for <label>; tag a new rc instead.` | `desktop-upload` ran before for this label. Tag `-rc.N+1` |
| `SHA256SUMS already published for <label>; tag a new rc instead.` | The Mac step ran before for this label, or someone else wrote `SHA256SUMS`. Find out which; tag `-rc.N+1` |
| `Tag <tag> points to a commit that is not on main; ...` (CI) or `Tag vX points to <sha>, which is not on origin/main; ...` (`pnpm release`) | The tag is on a commit outside `main`. Merge to `main`, then use the next version (`pnpm release`) |
| `origin/main moved or refused the push of the version bump ...` | `main` changed while the command ran, or you may not push to it. Run the command again; nothing was tagged |
| `CI job <name> failed: <url>` | Read that job's log, fix on `main`, then `pnpm release --rc` (or the next version); the failed tag stays |
| `Timed out after 60 minutes ...`, `No pipeline for <tag> after 5 minutes ...` | The pipeline is stuck, or CI did not start for the tag. Open the URL; when it finishes, run `pnpm release X.Y.Z-rc.N` again to continue |
| `PUT .../packages/generic/... failed with HTTP 4xx` naming a duplicate | That file name is already in the package (duplicates are denied). Do not delete it to retry; tag `-rc.N+1` |
| `The CI upload for <label> is not finished; wait for desktop-upload.` | Run the Mac step after `desktop-upload` has passed |
| `Uncommitted changes in the working tree; ...`, `HEAD is ..., not the commit of ...`, `Tag ... does not exist here; ...` | The Mac or release checkout is not a clean checkout of the tag (downloads and notes belong outside it). Fix it as the message says; nothing was built, uploaded or released |
| `<file>: SHA-256 does not match SHA256SUMS; not released.` | A package file changed after its checksum was written. Do not release; find out why, then tag a new rc |
| `<file> in test-bench-desktop/<label> was not uploaded by a pipeline of <tag> (<commit>) in this project; not trusted.` | Someone uploaded that file with a personal token or from another pipeline, or the local tag is not the tag GitLab built (`git fetch --tags origin`). Do not delete it to retry; find out who, then tag `-rc.N+1`. A GitLab that does not list `pipelines` on package files refuses every release this way |
| `The package test-bench-desktop/<label> holds <file>, which no release step writes; not trusted.`, `<file> is not in the package ...`, `... is in the package ... 2 times` | The package does not hold exactly the files the release steps write (a file uploaded early, duplicates allowed, or `desktop-upload` not finished). Find out why; tag `-rc.N+1` |
| `SHA256SUMS for <label> does not start with the lines of SHA256SUMS.ci; not released.` | `SHA256SUMS` was not written by the Mac step. Do not release; find out who wrote it, then tag `-rc.N+1` |
| `... failed with HTTP 401` or `403` | Token expired, revoked, without the `api` scope, or without the role needed (Maintainer for a release on a protected tag) |
