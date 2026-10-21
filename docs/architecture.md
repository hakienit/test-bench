# Test Bench architecture and system design

This document describes how Test Bench is built and how it runs as a hosted MVP in three environments
(dev, staging, production). It is written for the developers who change it and the DevOps engineers
who deploy and operate it. The step-by-step runbook is [deploy/README.md](../deploy/README.md);
decisions and milestones are in [roadmap.md](roadmap.md).

## 1. Scope

Test Bench is a web dashboard and AI workbench for every testing layer of many projects: test case
management, manual QC cycles, automated runs (Vitest, Playwright, Lighthouse CI), results ingested from
CI, defects, traceability, reports and AI-assisted test work.

It runs in two modes from the same code:

| Mode | Who uses it | How it starts | Sign-in |
| ---- | ----------- | ------------- | ------- |
| Local (v1 default) | One developer on their own computer | `pnpm start` / `test-bench start` | Per-start link printed by the server |
| Hosted (this MVP) | A team, per environment | Container image on one VM per environment | Test Bench accounts (username and password) created by admins; roles per project (section 6) |

Both modes keep the same invariants: the server listens on loopback only, its process holds no
credentials in its environment, secrets are encrypted at rest and never returned by the API, and every
browser request must come from the instance's own origin. Accounts, roles and permissions exist only in
hosted mode; a local instance never reads them and behaves as before.

Out of scope for the MVP (section 12): single sign-on, recording which account made each change in the
audit log, more than one replica, AI code jobs on the hosted instance.

## 2. System context

```mermaid
flowchart LR
  internal([Internal users: QA, developers, leads]) -->|HTTPS, account| tb[Test Bench]
  external([External users: clients, partners]) -->|HTTPS, account, view only| tb
  ci([CI pipelines of tested projects]) -->|POST /api/v1/ingest, project token| tb
  tb -->|runs suites against| aut([Applications under test: dev / staging URLs])
  tb -->|issues| trk([GitLab issues / Jira])
  tb -->|push agent branch, open MR| git([GitLab repositories])
  tb -.->|local mode only| ai([Claude Code / Codex CLI])
```

| Actor or system | Interaction |
| --------------- | ----------- |
| Internal users | Company staff. Work in the projects they are members of, with the role given to them there; admins manage accounts, roles and projects |
| External users | Clients and partners. View the projects they are added to, until their account's end date |
| CI of tested projects | Uploads JUnit XML or CTRF results with a per-project upload token |
| Applications under test | Suites run against environment base URLs; credentials go only to allowed origins |
| GitLab / Jira | Defects are opened or linked; tokens are vault secrets |
| GitLab repositories | Local repositories for suites; agent branches are pushed and merge requests opened |
| AI CLIs | Text and code jobs; enabled per workspace, used only after the escape probe passes |

## 3. Building blocks

```mermaid
flowchart TB
  subgraph browser[Browser]
    web[apps/web: React SPA]
  end
  subgraph server[Server process: apps/server, Node 24]
    http[HTTP layer: guard, sign-in, static files]
    access[Access policy: roles and permissions]
    api[REST API /api/v1]
    ingest[Ingest endpoint]
    runmgr[RunManager: queue, one active run]
    agentmgr[AgentManager: up to 2 jobs]
  end
  subgraph pkgs[Packages]
    core[packages/core: domain, accounts, SQLite, migrations]
    vault[packages/vault: AES-256-GCM secrets]
    runners[packages/runners: Vitest, Playwright, Lighthouse]
    cases[packages/cases: import/export, sandboxed parser]
    reports[packages/reports: HTML, PDF, DOCX, XLSX, CSV, JSON]
    agent[packages/agent: providers, worktrees, escape probe]
  end
  db[(bench.db SQLite, WAL)]
  files[(Data directory: artifacts, worktrees, backups)]
  web -->|fetch, same origin| http --> access --> api
  http --> ingest
  api --> core & vault & cases & reports
  api --> runmgr --> runners
  api --> agentmgr --> agent
  core --> db
  runners --> files
  agent --> files
  runners -.->|child process tree| tools[Project's own test tools]
  cases -.->|child process, --permission| worker[Import worker]
  agent -.->|child process| cli[Agent CLI]
```

| Path | Responsibility | Notes |
| ---- | -------------- | ----- |
| `apps/web` | React SPA (React Aria Components, Tailwind v4). Hash routing, polling for live data. Sign-in, Users, Roles and Members screens in hosted mode | Served as static files by the server; strict CSP, no remote assets |
| `apps/server` | `node:http` server: guard, sign-in, access policy (`access.ts`), REST API, ingest, run queue, agent jobs. Runs TypeScript directly (Node type stripping) | Single process; entry `apps/server/src/main.ts` |
| `packages/core` | Domain model and validation, accounts and roles (`accounts.ts`), SQLite schema and migrations, owner-only data directory, safe environment for children | `node:sqlite`, no ORM |
| `packages/vault` | Secret store: AES-256-GCM per value, data key wrapped by a master key from the OS keystore or a passphrase | Values are write-only through the API |
| `packages/runners` | Spawns the project's own Vitest / Playwright / Lighthouse CI with Test Bench reporters; live progress; CTRF results; secret redaction; process-tree kill | One active run at a time, queue of 20 |
| `packages/cases` | Case import (JSON, CSV, XLSX, PDF, DOCX) in a sandboxed worker (`--permission`, 5 s, size limits); exports | Formula injection guard on CSV |
| `packages/reports` | Run, cycle, case, summary and release-gate reports in executive, formal and analysis layouts | PDF is printed by a local Chromium |
| `packages/agent` | AI providers (Claude Code, Codex), escape probe, git worktrees, commit and branch policy, merge requests | Agents get a credential-free environment |
| `packages/cli` | `test-bench start, doctor, ingest, secrets import, import-legacy, mcp` | MCP is read-only over stdio (local mode) |
| `packages/ui` | Design system with Storybook and visual tests | |

### Server request pipeline

1. `guard` (`apps/server/src/http.ts`): the `Host` header must be the loopback address or the configured
   public host; the `Origin` header must be the instance's own origin for every write;
   `Sec-Fetch-Site` must be same-origin. This blocks DNS rebinding and cross-site requests.
2. `GET /healthz`: answers `{"status":"ok"}` after one database query. No sign-in.
3. `POST /api/v1/ingest` with `Authorization: Bearer tbi_…`: CI upload, checked against hashed
   project tokens.
4. Sign-in. Local mode: the per-start session cookie. Hosted mode: `POST /api/v1/auth/login` opens a
   session; every other `/api` call needs it (`401 login-required` otherwise), and an account with a
   temporary password may only change it (`403 password-change-required`).
5. Access policy (hosted mode, section 6): the route's rule decides; `403 forbidden`, or `404` for a
   project the account is no member of.
6. `/api/*` handlers; anything else is a static file of the web build, only from inside the build folder.

Every response carries security headers (CSP `default-src 'self'`, `X-Frame-Options: DENY`,
`no-store`, and others). Errors return codes only, never input or stack traces.

## 4. Data

### Data directory

All state lives in one owner-only directory (mode 700; Windows: ACL for the owner, SYSTEM and
Administrators). The server refuses to start if it is a link or readable by other accounts.

| Path | Content |
| ---- | ------- |
| `bench.db`, `bench.db-wal`, `bench.db-shm` | SQLite database in WAL mode |
| `backups/` | `bench.db.v<N>-<timestamp>.bak`, taken automatically before pending migrations |
| `artifacts/<runId>/` | Reports, traces and screenshots a run left behind |
| `worktrees/<jobId>/` | Git worktrees of AI code jobs |
| `tmp/<runId>/` | Scratch files of a run (owner-only secret files), removed afterwards |

Hosted default: `/data/test-bench` in the container, bind-mounted from `/srv/test-bench/data` on the VM.

### Schema

The schema is versioned with `PRAGMA user_version` (`packages/core/src/db.ts`, 8 steps). Each step runs
under `BEGIN IMMEDIATE` and is skipped if another process already applied it. `projects`, `users` and
`roles` carry a `workspace_id` (default `local`); every other table hangs off a project, so a later
multi-workspace mode can partition data from there.

| Area | Tables |
| ---- | ------ |
| Projects | `projects`, `environments`, `repositories`, `repo_remotes`, `trackers`, `ingest_tokens`, `secrets` |
| Automation | `suites`, `runs`, `results`, `run_events` (newest 1,000 per run), `quarantine` |
| Test management | `cases`, `case_versions`, `requirements`, `case_requirements`, `plans`, `cycles`, `cycle_items`, `defects` |
| AI | `agent_jobs`, `agent_events` |
| Accounts (hosted, v8) | `users`, `sessions`, `roles`, `project_members` |
| System | `meta` (vault salt, wrapped data key, settings), `audit_log` |

### Secrets

```mermaid
flowchart LR
  pass[Master key: OS keystore, or passphrase via stdin] --> kek[Key-encryption key]
  kek -->|unwraps| dek[Data key in meta]
  dek -->|AES-256-GCM, AAD = project, environment, name, version| val[Secret values in secrets]
```

- Values are bound to their row (AAD), so a value moved to another row does not decrypt.
- The API accepts values and never returns them. Exports and the audit log hold names only.
- A run receives only the secrets its suite names, as environment variables or owner-only files, and
  only for URLs inside the environment's allowed origins. Everything stored is redacted.
- Hosted mode uses the passphrase: losing it makes every stored secret unrecoverable. Keep it in Key
  Vault (section 9.5).

## 5. Key flows

### Automated run

```mermaid
sequenceDiagram
  participant U as User
  participant API as Server API
  participant RM as RunManager
  participant R as Runner child
  participant DB as SQLite
  U->>API: POST /suites/:id/runs (needs runs.start)
  API->>DB: insert run (queued)
  API->>RM: enqueue (max 20)
  RM->>DB: status running
  RM->>R: spawn project tool with reporter, secrets, timeout
  loop progress
    R-->>RM: test-started / test-finished
    RM->>DB: append run_events
    U->>API: GET /runs/:id/events?since=seq (polling)
  end
  R-->>RM: CTRF results, exit
  RM->>DB: save results, status passed / failed / error
```

Cancel, timeout and shutdown end the whole process tree (`taskkill /T` on Windows, process group on
Linux, SIGKILL 5 s after SIGTERM). On restart, runs still marked running become `error /
server-restarted` and queued runs are cancelled.

### CI ingest

A project member with `integrations.manage` creates an upload token on the Integrations tab (stored as a
hash). CI posts the report:

```sh
curl -X POST "https://<test-bench-host>/api/v1/ingest?label=Nightly&suiteId=<optional suite id>" \
  -H "Authorization: Bearer $TEST_BENCH_TOKEN" -H "Content-Type: application/octet-stream" \
  --data-binary @junit.xml
```

The body is CTRF JSON or JUnit XML (the format is detected). The token alone decides the project; no
account is involved.

### Case import

The upload goes to a sandboxed Node worker (`--permission`, read access only to its own code, 5 s,
upload, row, column and field limits, no formulas). The whole file is imported in one transaction: one
invalid case leaves nothing imported.

### AI jobs

Text jobs (cases from a requirement, coverage gaps, failure triage) return proposals that a person
accepts. Code jobs work in a git worktree on an agent branch and move on only by hand: diff review,
verification run, commit, push, merge request. Agents run with a credential-free environment and only
after the escape probe passed for the installed CLI version. Ignored files are removed before a
verification run, and commit and push run without repository hooks. Details: README, "AI workbench".

### Reports

Reports render to HTML (single offline file), PDF (printed by a Chromium-family browser found on the
host), DOCX, XLSX, CSV and JSON. The container image includes Debian's `chromium` for PDF.

## 6. Accounts, roles and permissions (hosted mode)

### Accounts

| | Internal account | External account |
| - | ---------------- | ---------------- |
| Who | Company staff | Clients, partners, contractors |
| Created by | An admin | An admin |
| Admin role | Possible | Never |
| Project roles | Any role | Viewer only |
| End date | None | Required; after it the account cannot sign in and its sessions stop working |
| Hidden even when a member | — | Project members, repositories, secrets, CI tokens, tracker settings, AI jobs, users, roles |

- Usernames: 3-40 characters, lower case letters, digits, `.`, `_`, `-`. Names are optional.
- Passwords: at least 12 characters, hashed with scrypt (N = 2^15, r = 8, p = 1, random salt).
- Admins create accounts with a temporary password. The user must change it at first sign-in; until then
  every call except "who am I", "change password" and "sign out" is refused. An admin's password reset
  works the same way and ends the account's sessions.
- Five wrong passwords in a row lock the account for 15 minutes. Unknown usernames take as long as known
  ones, and every failure answers `invalid-credentials`.
- Sessions: a random 256-bit token in an `HttpOnly; Secure; SameSite=Strict` cookie, stored as its
  SHA-256 hash, valid for 12 hours. Signing out, disabling the account or changing the password ends it.
- Disabling an account keeps its history; there is no delete.

### The first admin

On its first start a hosted instance has no accounts. It creates one admin from configuration:
`TB_ADMIN_USERNAME` and the password in the `admin_password` secret file (deploy section 9.5). That
password is temporary: the admin changes it at first sign-in. The file is read only while the instance
has no accounts. From then on admins manage everything in the UI:

- **Admin** is a role of the account, not one person: any admin can give it to other internal accounts
  or take it away. The last active admin cannot lose it or be disabled.
- Only admins create and delete projects. A new project gets a **Lead** (the account named when it is
  created, or the admin who created it); every project keeps at least one lead.
- Admins see and may do everything in every project, without being members.

### Roles

Project access comes from membership: an account is added to a project with one role. Roles are defined
once for the instance by admins and used in every project.

| Role | Kind | Permissions |
| ---- | ---- | ----------- |
| Lead | Built in, locked | All permissions, including managing members |
| Member | Built in, editable | By default: cases.write, manual.execute, runs.start, defects.write, ai.use |
| Viewer | Built in, locked | None: sees the project, its cases, runs, results and reports |
| Custom (for example "QA tester") | Created by admins | Any set of the permissions below |

| Permission | Allows |
| ---------- | ------ |
| `cases.write` | Create, edit, delete and import cases and requirements |
| `manual.execute` | Plans and cycles: create, record results, close, delete |
| `runs.start` | Start, cancel and rerun suite runs |
| `defects.write` | Link and open defects |
| `quarantine.manage` | Quarantine cases (affects the release gate) |
| `suites.manage` | Add, change and delete suites (their commands run with project secrets) |
| `ai.use` | AI jobs: start, review, accept or reject proposals |
| `ai.deliver` | Verify, commit, push and open merge requests for AI code jobs |
| `settings.manage` | Project details, environments, repositories and remotes, tracker, project export |
| `secrets.manage` | List secret names, set and delete secrets |
| `integrations.manage` | CI upload tokens |
| `members.manage` | Add, change and remove project members |

Viewing a project needs only membership. Instance-wide actions belong to admins: accounts, roles,
creating and deleting projects, the audit log, AI provider verification and the workspace AI switch.

### Enforcement

`apps/server/src/access.ts` holds one rule per route: who may call it (any account, internal accounts,
admins, project members, internal project members, or a permission) and how the project is found from
the path. A route without a rule is admin-only, so new routes stay closed until they are classified.
`apps/server/src/access.test.ts` walks every route of the server (114 today) and fails when one falls
through to admin-only by accident. Lists that span projects (projects, overview, runs, queue, live runs)
show only the projects the account belongs to. A project the account is no member of answers 404, so its
existence stays hidden.

The web app reads `GET /api/v1/me` (account, and each project with its permissions) to show only what
the account may do; the server checks every call regardless.

## 7. Security model

| Boundary | Control |
| -------- | ------- |
| Internet to VM | Only 443 (and 80 for certificate issuance and redirect) open; Caddy terminates TLS |
| Caddy to app | App listens on 127.0.0.1 in Caddy's network namespace; nothing else can reach it |
| Browser to app | Accounts with scrypt passwords, lockout, server-side sessions in `Secure`, `HttpOnly`, `SameSite=Strict` cookies; Host, Origin and Sec-Fetch-Site guard; strict CSP |
| Account to data | Access policy per route and project; external accounts view only and never see configuration, secrets or AI |
| Server process | Starts with a safe environment (PATH, HOME, TMPDIR and system directories only); configuration arrives as arguments; the passphrase through stdin, the first admin's password from a file |
| Data at rest | Owner-only data directory on an encrypted managed disk; secrets additionally AES-256-GCM; passwords and session tokens only as hashes |
| Test tools | Child processes get only the variables and secrets of their suite; output is redacted |
| Uploaded files | Parsed in a permission-restricted worker with limits |
| AI agents | Credential-free environment, isolation provider verified by the escape probe, human gates |

## 8. Configuration reference

### Server arguments (`apps/server/src/main.ts`)

| Argument | Default | Purpose |
| -------- | ------- | ------- |
| `--data-dir <dir>` | OS data directory | State location |
| `--port <n>` | `4319` | Loopback port |
| `--web-dist <dir>` | `apps/web/dist` | Built web app |
| `--passphrase-stdin` | off | Read the vault passphrase (12+ characters) from the first stdin line instead of the OS keystore |
| `--public-origin <https://host>` | unset | Hosted mode: the HTTPS origin users open; turns on accounts and the access policy |
| `--bootstrap-admin <username>` | unset | Hosted mode: the admin created when there are no accounts; required on the first start |
| `--bootstrap-password-file <file>` | unset | That admin's temporary password |

### Container environment (`deploy/entrypoint.sh`)

| Variable | Default | Maps to |
| -------- | ------- | ------- |
| `TB_PUBLIC_ORIGIN` | required | `--public-origin` |
| `TB_ADMIN_USERNAME` | required | `--bootstrap-admin` |
| `TB_ADMIN_PASSWORD_FILE` | `/run/secrets/admin_password` | `--bootstrap-password-file` |
| `TB_DATA_DIR` | `/data/test-bench` | `--data-dir` |
| `TB_PORT` | `4319` | `--port` |
| `TB_PASSPHRASE_FILE` | `/run/secrets/vault_passphrase` | stdin of `--passphrase-stdin` |

The server deletes every other environment variable at start, so secrets passed as variables would not
reach it anyway.

### VM settings (`/opt/test-bench/.env`, template `deploy/env.example`)

`TB_ROOT`, `TB_DATA`, `TB_HOSTNAME`, `TB_ADMIN_USERNAME`.

## 9. Deployment

### 9.1 Topology of one environment

```mermaid
flowchart LR
  user([Browser]) -->|443| caddy
  ci([CI ingest]) -->|443| caddy
  subgraph vm[Azure VM: Docker Compose, project test-bench]
    subgraph ns[shared network namespace]
      caddy[caddy: TLS] -->|127.0.0.1:4319| app[app: Test Bench image]
    end
    app --> data[(/srv/test-bench/data on managed data disk)]
  end
  vm -->|pull, managed identity| acr([Azure Container Registry])
```

| Container | Image | Role |
| --------- | ----- | ---- |
| `caddy` | `caddy:2.10` | TLS (ACME or company certificate), compression, reverse proxy to loopback |
| `app` | `<acr>/test-bench:<commit>` | Test Bench server and web app; `network_mode: service:caddy` |

The image (`Dockerfile`): `node:24-bookworm-slim`, production dependencies, built web app, `git`,
`git-lfs`, `chromium` (PDF), `tini` (reaps test processes), user `node` (uid 1000), `HEALTHCHECK` on
`/healthz`. The compose files ship inside the image (`/app/deploy`), so configuration and code are
released together.

### 9.2 Why one VM per environment, not Container Apps

The company's other services run on Azure Container Apps. Test Bench does not fit it yet:

| Need | Container Apps | VM + Compose |
| ---- | -------------- | ------------ |
| SQLite in WAL mode needs a local disk (shared memory, POSIX locks) | Persistent storage is Azure Files (SMB/NFS): WAL is unsupported on network file systems | Managed disk, ext4 |
| Exactly one writer process | A revision update runs old and new replicas side by side | `docker compose up` stops the old container first |
| Symlinks, git worktrees and process groups for runners and agents | Not on SMB volumes; limited | Native |
| Long test runs with browsers (CPU, memory, `/dev/shm`) | Capped per replica | Sized per environment |

Moving to Container Apps or Kubernetes needs a PostgreSQL store (section 12).

### 9.3 Environments

| | dev | staging | production |
| - | --- | ------- | ---------- |
| Purpose | Latest default branch, internal testing | Release candidate, acceptance | Team use |
| Deploys | Automatically on every default-branch commit | By hand from a tag `vX.Y.Z-rc.N` or `vX.Y.Z` | By hand from a tag `vX.Y.Z` |
| Hostname (example) | `test-bench.dev.<company-domain>` | `test-bench.staging.<company-domain>` | `test-bench.<company-domain>` |
| VM size (starting point) | `Standard_B2ms` (2 vCPU, 8 GiB) | `Standard_D2s_v5` (2 vCPU, 8 GiB) | `Standard_D4s_v5` (4 vCPU, 16 GiB) |
| Data disk | 64 GiB Premium SSD | 64 GiB Premium SSD | 128 GiB Premium SSD |
| Backup | Azure Backup, daily, 7 days | daily, 14 days | daily, 30 days, plus weekly 12 weeks |
| Accounts, vault passphrase, first admin | own | own | own |

Each environment is fully separate: its own VM, disk, passphrase, accounts and data. Data is never
copied from production to lower environments (it holds client test data and secrets).

### 9.4 Azure resources per environment

| Resource | Settings |
| -------- | -------- |
| Resource group | `rg-test-bench-<env>` |
| Linux VM | Ubuntu 24.04 LTS, Docker Engine with the compose plugin, Azure CLI; system-assigned managed identity |
| Data disk | Premium SSD, mounted at `/srv/test-bench/data` (ext4), encryption at rest |
| Network | VNet and subnet; NSG allows 443 (and 80) from the users' networks and the CI runners, SSH only through Bastion or a jump host |
| Public IP and DNS | A record `<hostname>` to the VM (or private DNS if the instance is internal only) |
| Container registry | One shared ACR (`<acr>.azurecr.io/test-bench`); the VM identity has `AcrPull` |
| Key Vault | `vault-passphrase`, `admin-password`; the VM identity can read them |
| Deploy identity | Service principal for GitLab CI with `Virtual Machine Contributor` on the resource group (for `az vm run-command`) |
| Recovery Services vault | Azure Backup policy for the VM (section 9.3) |

External users need to reach the hostname: open 443 to them (or publish the instance), which the
account rules in section 6 are built for.

### 9.5 Secrets and configuration

| Item | Source | On the VM |
| ---- | ------ | --------- |
| Vault passphrase (32+ random characters) | Key Vault `vault-passphrase` | `/opt/test-bench/secrets/vault_passphrase`, owner uid 1000, mode 400 |
| First admin's temporary password (12+ characters) | Key Vault `admin-password` | `/opt/test-bench/secrets/admin_password`, owner uid 1000, mode 400; read only while there are no accounts |
| Hostname, first admin's username | Infrastructure settings | `/opt/test-bench/.env` |
| Image tag | GitLab CI | `/opt/test-bench/release/image.env`, written by `deploy.sh` |
| Accounts, roles, members | Admins and leads, in the UI | `bench.db` (passwords hashed) |
| Project secrets (tokens for apps under test, trackers) | Leads, in the UI | Encrypted in `bench.db` |

Rotating the passphrase is not supported in the MVP; treat it like a root key.

### 9.6 CI/CD

```mermaid
flowchart LR
  mr[Merge request] --> policy[policy: commits, branch, description] & check
  main[Default branch commit] --> check[check: guard, licences, typecheck, tests, build] --> build[build-image: docker build, push :sha] --> dev[deploy-dev: automatic]
  rc[Tag vX.Y.Z-rc.N] --> check2[check] --> build2[build-image: reuses :sha] --> stg[deploy-staging: manual]
  rel[Tag vX.Y.Z] --> check3[check] --> build3[build-image: reuses :sha] --> stg2[deploy-staging: manual] & prod[deploy-production: manual]
```

- One image per commit, tagged with the short commit SHA, built once and promoted unchanged.
- `deploy-*` jobs log in with the environment's service principal and run
  `az vm run-command invoke … /opt/test-bench/deploy.sh <image>`. `deploy.sh` pulls the image, copies
  `/app/deploy` from it into `/opt/test-bench/release` (keeping the previous one as `release.previous`),
  runs `docker compose up -d` and waits up to 200 s for the app's health check. The job passes only if
  the script printed `DEPLOY OK`.
- `resource_group` serialises deployments per environment.
- Protect `v*` tags and the `production` environment in GitLab so only maintainers can release.

CI/CD variables (masked; protected for staging and production):

| Variable | Scope |
| -------- | ----- |
| `ACR_LOGIN_SERVER`, `ACR_USERNAME`, `ACR_PASSWORD` | Push to the registry |
| `DEV_` / `STG_` / `PROD_` + `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_TENANT_ID` | Deploy identity per environment |
| `DEV_` / `STG_` / `PROD_` + `VM_RESOURCE_GROUP`, `VM_NAME`, `URL` | Target VM and environment URL |
| `TEST_BENCH_DENYLIST` | Coupling guard in `check` |

The `check` job needs the denylist: it fails in CI when the variable is missing.

### 9.7 Release, rollback and migrations

- Release: merge to the default branch (dev updates itself), tag `vX.Y.Z-rc.1` and deploy staging,
  accept, tag `vX.Y.Z` on the same commit and deploy production.
- Migrations run when the new container starts. The server first copies the database to
  `backups/bench.db.v<old>-<time>.bak`, then applies each step in its own transaction. A newer database
  than the code knows is refused.
- Rollback of code: rerun the deploy job of an earlier pipeline, or on the VM
  `sudo /opt/test-bench/deploy.sh <acr>/test-bench:<old-sha>`.
- Rollback across a migration: the old code refuses the newer database. Stop the stack, restore the
  `.bak` file from before the migration (or the Azure Backup snapshot), then deploy the old image. Data
  written since the upgrade is lost, so prefer a fix forward.

### 9.8 Operations

| Topic | MVP practice |
| ----- | ------------ |
| Health | Container `HEALTHCHECK` on `/healthz`; external uptime check on `https://<hostname>/healthz` (no sign-in) |
| Logs | `docker compose logs` (json-file driver, rotate at 10 MB x 5 through `/etc/docker/daemon.json`); ship to Log Analytics with the Azure Monitor agent if needed. Logs hold codes, never secret values or passwords |
| Sign-in audit | `audit_log` records account creation and changes, role and membership changes, sign-ins and lockouts; admins read it on the Settings page |
| Metrics and alerts | Azure Monitor VM metrics and alerts: CPU, memory, data disk above 80 %, VM availability; uptime alert on `/healthz` |
| Backup | Azure Backup daily snapshot of the VM (WAL makes a crash-consistent copy safe); migration backups in `backups/` |
| Restore test | Restore staging from a production-like snapshot each quarter and open it with that environment's passphrase |
| Disk growth | `artifacts/` grows with screenshots and traces; delete old run folders when the disk alert fires (no automatic retention yet) |
| Patching | Monthly OS updates; rebuild the image for a new Node base image; the Caddy version is pinned in `deploy/compose.yaml` |
| Scaling | Vertical only (VM size). One active run and two agent jobs per instance |

## 10. MVP feature matrix in hosted mode

| Feature | Hosted MVP | Notes |
| ------- | ---------- | ----- |
| Accounts, admins, custom roles, project members, external viewers | Yes | Section 6 |
| Projects, environments, secrets, trackers | Yes | Leads and admins |
| Cases, requirements, traceability, import and export | Yes | |
| Manual QC cycles and reports | Yes | |
| CI ingest of JUnit or CTRF | Yes | Needs the instance reachable from CI runners |
| Run history, comparison, flaky cases, quarantine, release gate | Yes | |
| Reports in every format | Yes | PDF through the bundled Chromium |
| Running suites on the server | Operator setup | The repository must be cloned on the data disk (`/data/repos/<name>`) with its dependencies installed and its browsers available; then add it in the UI with that path. Runs reach only the network the VM reaches |
| AI text and code jobs | Off | Turn AI off with the workspace switch on the Workbench page after the first start. The image has no agent CLI; agents need credentials and an isolation provider in the container |
| MCP server | Local only | stdio, for agents on a developer machine |

## 11. Quality gates

- Merge requests: `policy` (Conventional Commits without AI attribution, branch names, MR description)
  and `check` (coupling guard, licence allowlist, third-party notices, typecheck, unit and integration
  tests, build). Hooks run the same checks locally.
- Browser tests: `pnpm test:e2e` against a real server with a temporary data directory; visual and
  accessibility tests: `pnpm test:visual` (manual on CI until a Linux baseline exists).
- Security regression tests: canary secrets that must never appear in responses, exports, the audit log
  or database files; the hosted sign-in, role and external-account rules
  (`apps/server/src/server.test.ts`); the route policy (`apps/server/src/access.test.ts`); accounts,
  lockout, end dates, last admin and last lead (`packages/core/src/accounts.test.ts`).

## 12. Limitations and next steps

| Limitation in the MVP | Plan |
| --------------------- | ---- |
| Sign-in with Test Bench passwords only | Single sign-on with the company identity provider (OIDC), keeping accounts for external users |
| The audit log records account, role and membership changes but not which account changed a case or started a run | Record the acting account on every audit entry |
| No multi-factor authentication or company-wide brute-force limit (lockout is per account) | MFA for admins first; rate limits per source address in front of sign-in |
| One process, SQLite, no horizontal scaling | PostgreSQL store behind the same `core` functions; job queue outside the process; then Container Apps or Kubernetes |
| Vault master key from a passphrase file | Azure Key Vault key (wrap and unwrap the data key with a managed identity) |
| Suites need repositories prepared by hand on the VM | Clone and dependency install from the UI, per suite |
| AI jobs off on hosted instances | Container isolation provider (decision Q11) and per-workspace agent credentials |
| No retention for artifacts and run events | Retention settings per project |
