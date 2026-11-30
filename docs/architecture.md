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
| Local, desktop app | One tester on their own computer, no Node needed | The `apps/desktop` app starts the same server on a bundled Node ([ADR 0016](adr/0016-desktop-app-is-an-electron-shell-around-the-unchanged-server-on-a-bundled-node.md)) | Signed in by the app with the per-start token |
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
| GitLab repositories | Local repositories for suites; agent branches are pushed and merge requests opened. Hosted: cloned over HTTPS with a read-only token (section 5) |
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
    runmgr[RunManager: queue, one active run or repository job]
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
| `apps/desktop` | Electron shell: starts the server on the bundled Node over an IPC channel, launcher page (starting, passphrase, error), dashboard window, quit confirmation, Updates window (check of the GitLab release, download, SHA-256 check, start of the installer) | Imports no `@test-bench/*` package; the dashboard has no Node, no preload, no other origin (ADR 0016); the update check runs in the main process, only the Updates and launcher pages have a bridge (ADR 0020) |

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
| `instance.lock` | Held exclusively by the running local server; a second server on the directory refuses to start ([ADR 0017](adr/0017-a-local-server-locks-its-data-directory.md)) |
| `backups/` | `bench.db.v<N>-<timestamp>.bak`, taken automatically before pending migrations |
| `artifacts/<runId>/` | Reports, traces and screenshots a run left behind |
| `evidence/runs/<runId>/`, `evidence/cycles/<cycleId>/` | Test Bench's own evidence files, named by artifact id: a run's logs and errors as text; a cycle's tester uploads and manual-browser captures. A cycle's folder goes with its cycle, plan or project, a run's with its project |
| `worktrees/<jobId>/` | Git worktrees of AI code jobs; `worktrees/<id8>-verify-<8 hex>/` a verification run's fresh checkout of the reviewed tree (removed on reject, commit, rework and start-up); `worktrees/.tb-checkout-*`, `.tb-diff-*` short-lived index scratch |
| `tmp/<runId>/`, `tmp/<jobId>/` | Scratch files of a run or a repository job (owner-only secret files), removed afterwards |

Hosted default: `/data/test-bench` in the container, bind-mounted from `/srv/test-bench/data` on the VM.
Beside it on the same volume: `/data/repos/<folder>` (repository checkouts), `/data/git/<folder>` (git
directories of repositories connected to GitLab, ADR 0007; never edited by hand) and
`/data/ms-playwright/<folder>` (each repository's browsers).

### Schema

The schema is versioned with `PRAGMA user_version` (`packages/core/src/db.ts`, 32 steps). Each step runs
under `BEGIN IMMEDIATE` and is skipped if another process already applied it. `projects`, `users` and
`roles` carry a `workspace_id` (default `local`); every other table hangs off a project, so a later
multi-workspace mode can partition data from there. A hosted instance serves one customer organisation, so the
column stays `local` and new tables do not add it ([ADR 0058](adr/0058-a-hosted-instance-serves-one-customer-organisation-and-its-sign-in-federates-oidc-first-then-saml.md)).

| Area | Tables |
| ---- | ------ |
| Projects | `projects`, `environments`, `repositories`, `repo_remotes`, `trackers`, `ingest_tokens`, `secrets`, `repository_git` (hosted GitLab connection, clone and update state, v9), `repository_folders` (owner of each hosted folder, v9), `repository_clones` (local SSH clone state, v12) |
| Automation | `suites`, `runs`, `results`, `run_events` (newest 1,000 per run), `quarantine`, `gate_rules` (versions per project) and `gate_overrides` (one per run, with the evaluation it overrode; v24, both refuse UPDATE) |
| Test management | `cases`, `case_versions`, `requirements`, `documents` (v20), `case_requirements`, `plans` (v25: scope, environment id and saved name, start and end day, pinned gate rule version, edit counter; v26: `revision_of`), `plan_baselines` and `plan_baseline_items` (v26, append-only), `plan_decisions` (v27, append-only), `run_metrics` (v28: one row per Lighthouse run and URL), `cycles`, `cycle_items`, `defects`, `flows`, `flow_requirements` and `case_flow_links` (v30) |
| Evidence | `artifacts` (v14: one row per file a run, a capture or a tester left, its path relative to the data directory; `runs.evidence` marks a run's files registered; v29: `sha256`; v32: `baseline_path`, `accepted_at`, `accepted_by`), `artifact_defects` (v29) |
| AI | `agent_jobs`, `agent_events`, `case_proposals` (v21) |
| Accounts (hosted, v8) | `users`, `sessions`, `roles`, `project_members` |
| Notifications (local, v31) | `notifications` (meta key `notifications.muted` holds the muted kinds) |
| System | `meta` (vault salt, wrapped data key, settings), `audit_log` (v23: `actor_kind`, `actor_id`, `actor_name`, `project_id`; triggers refuse UPDATE and DELETE with `audit-append-only`) |

Migration 9 also creates `repository_folders` (`location`, `project_id`): the project that last created or connected
each hosted folder under `/data/repos`. It has no foreign key, so the owner survives the deletion of its repository
or project. The migration backfills it from existing `/data/repos` rows, the first creator owning each folder.
Every hosted repository row, plain or connected, claims its folder, and an add takes it over. Adding a plain
repository answers `409 folder-in-use` when another row of any project uses the folder, or when another project
owns it and the `runner` service still sees it on the VM; the service is asked only in that case, and
`503 runner-unavailable` when it does not answer. A connect of a folder present on the VM whose owner is another
project answers `409 folder-in-use`. Rows that already shared a folder are left as they are; runs on a
cross-project pair still end `repository-not-allowed`.

Migration 10 adds the nullable column `runs.code` (JSON `{phase, commit, updateReason, dependenciesReason}`): the
code a hosted run on a GitLab-connected repository used (section 5, ADR 0008). It is null for local runs, for runs on
other repositories and for every run before the migration; no row is rewritten. The API adds it to such runs as
`code`, without `commit` for those who do not see the repository's commit, read for a whole page in one query
(`runCodes`); reports and exports leave it out.

Migration 11 (TB-032, [ADR 0018](adr/0018-shared-cases-are-json-files-in-a-folder-merged-three-way.md)) adds
`cases.share_id` (the case's stable shared identity, backfilled with `cases.id`, unique per project),
`cases.updated_by` and `case_versions.author` (the tester name, empty for older rows and on hosted instances), and the
local-only tables `share_folders` (one shared folder per project, its shared project ID and the last sync result) and
`share_state` (per shared case or requirement: the content hash at the last sync and a state such as `conflict`). No
existing value is rewritten except the backfill.

Migration 12 (TB-042, [ADR 0022](adr/0022-local-mode-clones-over-ssh-with-the-users-own-git-and-key.md)) creates the
local-only table `repository_clones` (one row per repository Test Bench cloned: the address as typed, the branch
asked for, `state`, `reason`, `cleanup` (what a failed clone must undo, set only once it starts writing),
`folder_id` (the target folder's device and inode, so cleanup never touches a folder replaced since), the
checked-out branch, the commit and `updated_at`). It holds no
credential column, and `state` has no CHECK so later states need no migration. No existing row changes.

Migration 20 (TB-058, [ADR 0039](adr/0039-a-document-becomes-requirement-rows-with-their-text-through-the-sandboxed-worker-and-an-in-memory-preview.md))
creates `documents` (one row per loaded FRD or spec: name unique per project, format, size, SHA-256, key prefix) and
adds `requirements.document_id` (set to null when its document is deleted), `anchor` and `body` (the requirement
text, read only by `GET /api/v1/requirements/:id`; lists give its length). Existing requirements read with no
document, an empty anchor and empty text; no row is rewritten.

Migration 21 (TB-058, [ADR 0040](adr/0040-ai-text-jobs-over-requirement-text-run-on-claude-code-only-redacted-batched-and-leave-proposals-in-a-queue.md))
creates `case_proposals`: one AI-drafted case per row, tied to its project and requirement (deleted with them), its
job (set to null when the job is deleted) and, once accepted, its case (set to null when the case is deleted); content
as JSON, status and flags checked in code. Indexes serve the review queue, the per-requirement title hash, the job and
the case. No existing row changes.

Migration 29 (TB-059, [ADR 0063](adr/0063-every-artifact-records-the-sha-256-of-its-stored-bytes-when-it-is-registered.md))
adds the nullable `artifacts.sha256` (lower-case hex of the stored bytes, set when a row is registered; no backfill),
creates `artifact_defects` (defect, artifact and time, keyed by the pair, deleted with either side; at most 20 per defect,
checked in code) and the index `artifacts_case` (project, case key, newest first) behind a case's evidence list. No
existing row changes.

Migration 30 (TB-061b, [ADR 0047](adr/0047-a-flow-is-one-project-row-with-states-and-transitions-as-json-and-a-case-maps-its-steps-in-its-own-table.md))
creates `flows` (one business flow of a project: name, its states and transitions as JSON `model`, a `revision` for
the conflict check), `flow_requirements` (flow and requirement, keyed by the pair, indexed by requirement) and
`case_flow_links` (at most one per case: the flow, the case version the mapping was written for and the mapped steps
as JSON; indexed by flow). The mapping sits outside the versioned case: saving it writes neither `cases` nor
`case_versions`. Deleting a flow, a case, a requirement or a project removes the rows that hang off it. No existing row
changes.

Migration 31 (TB-046, [ADR 0023](adr/0023-notifications-are-rows-written-by-core-at-each-end-in-local-mode.md))
creates `notifications`, written in local mode only: one row per end of a run, a clone or update, an AI job or a
shared-folder sync, with its kind, project (deleted with it), object type and id, the text, `created_at` and
`read_at`, and no recipient (the computer is the user). A unique `event_key` makes a repeated end a no-op, and
`AUTOINCREMENT` ids never come back after a delete. Right after each insert, rows older than 30 days are deleted and
then only the newest 200 kept. The muted kinds are the meta key `notifications.muted`; a muted kind stores nothing. No
existing row changes.

Migration 32 (TB-059c, [ADR 0064](adr/0064-accepting-a-visual-baseline-records-the-decision-on-the-artifact-and-downloads-a-zip-test-bench-writes-into-no-repository.md))
adds three nullable `artifacts` columns: `baseline_path` (a visual-diff group's baseline file, repository-relative
with `/` separators, set at registration on every row of the group; null when not recorded), and `accepted_at` and
`accepted_by` (the actor's name), set once on the `actual` row whose image was accepted as the new baseline. The
partial index `artifacts_baseline` (project, baseline path, only rows with `accepted_at` set) serves the stale check
at accept and the gallery's review filter. No row is rewritten and nothing is backfilled.

Run order: `created_at` has millisecond precision, so two runs can share it. Every query that picks the
latest run, the previous run or the last N runs orders by `created_at DESC, rowid DESC`: on a tie, the run
inserted later is the newer one. No new index is needed: `runs_project` and `runs_suite` order by
`created_at`, and SQLite sorts only the tied rows by rowid. The rule holds while rowids stay stable: the
live database is never vacuumed. Backups use `VACUUM INTO`,
which may renumber rowids, so a restored backup can swap two tied runs; no other order changes.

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
- A hosted repository's GitLab token and its user name are sealed together in `repository_git`
  (AAD `repository-token|<repository id>|<version>`), never in `secrets`: no suite can name them, and no
  response, audit entry, log line or launcher request holds either.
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
Linux and macOS, SIGKILL 5 s after SIGTERM). AI agent jobs kill their tree or group at once. On Linux
and macOS a descendant that deliberately leaves the group (its own session or process group) is not
reached and may outlive the run or job; an agent job still ends with `agent-timeout` or `cancelled`
within 3 s of the stop (TB-014). On Windows `taskkill /T` reaches the tree only while its root process lives, so a
descendant left behind after the root exited runs on. Windows has no containment
([ADR 0062](adr/0062-ai-code-jobs-verify-a-fresh-checkout-of-the-reviewed-tree-and-contain-agent-processes-in-a-windows-job-object.md),
TB-037): a Job Object helper ended ordinary descendants, but a contained process could duplicate the job handle through
its parent, the server's Node process, and WMI and Task Scheduler start processes outside any job. So a write-capability
AI agent never starts on Windows: it is refused with `containment-unavailable`, the escape probe fails with that
detail, no Windows write provider is verified, and a code job answers `no-write-provider`. `script` providers, which
exist only behind `--insecure-agent-scripts` and promise no isolation, are exempt; text agents are unchanged. Suite runs
(`runProcess` with `contain`) fall back to the tree kill above and write `runner: containment-unavailable` to the
server's stderr once per run. Linux and macOS keep the process-group kill, and the escape probe refuses a write provider
whose detached process outlives the agent (section 7). On restart, runs still marked running become `error /
server-restarted` and queued runs are cancelled.

On a hosted instance the runner child is not a child of the server: the server sends the command to the
`runner` service, which runs it in a fresh container for that run and streams its output back
([ADR 0005](adr/0005-hosted-runs-in-a-container-per-run.md)). Cancel, timeout and a server restart stop and
remove that container. Without the `runner` service a hosted run ends `error / runner-unavailable`; when the
container cannot confine itself, `error / confinement-failed`. A run container has a memory limit, swap included, of
`TB_RUN_MEMORY` (default 3 GiB, at least 1 GiB) and sized tmpfs (`/tmp` 1 GiB, `/home/node` 256 MiB, `/run` 16 MiB); a
run that exits non-zero after Docker reports a memory kill ends `error / out-of-memory` with no results
([ADR 0015](adr/0015-hosted-run-containers-have-a-memory-limit-and-sized-tmpfs.md)).

### Performance metrics (Lighthouse runs)

After a Lighthouse suite run that ended `passed` or `failed`, the runner reads the reports the project's own
Lighthouse CI wrote and keeps, per URL, the median LCP, FCP, TBT, speed index, CLS and the four category scores as
numbers in `run_metrics` ([ADR 0061](adr/0061-lighthouse-metrics-are-stored-per-run-and-url-and-performance-budgets-are-optional-gate-rule-keys.md));
no report body is stored. The reports are untrusted input: each path must lie inside the project's `.lighthouseci`
folder and is read through the contained reader (no link, no directory, 20 MB per file, 200 files and 100 MB per
run, none while the scratch folder is kept or after cancel or timeout); the walk, the reads and the parse run in a
worker thread with a 256 MB heap limit and a 10 s clock, so a crafted file ends in "no metrics", never a blocked
server or a failed run (the results and the metrics are saved in one transaction, the metrics in their own
savepoint). A URL is kept only as http or https text of at most 2,000 characters without credentials or fragment,
with query values and every project and environment secret value masked; at most 50 URLs per run. `GET
runs/:id/performance` (`view`) answers the Performance panel of the run page: per URL the last 20 runs, the previous
value in the same environment (looked up in the suite's newest 500 runs) and a drop mark (a score down more than 10
points, LCP or TBT worse by more than 20% and by 300 or 100 ms, CLS up more than 0.05). The run detail carries
`suiteKind` so the panel mounts only for Lighthouse runs. Runs from before v28 and runs of other tools have no
metrics; deleting a suite removes its metrics and keeps its runs.

### Repository from GitLab (hosted)

A member with `settings.manage` connects a repository on the Repositories tab: folder, HTTPS address, read-only
token (8 to 512 printable characters), the deploy token's user name (else `oauth2`), optional branch
([ADR 0007](adr/0007-hosted-git-fetch-into-a-git-directory-no-run-can-write.md)). The address's host must be in
`--git-hosts`, checked on connect, address change, token change and "Try again". The server asks the launcher
what the folder holds (`GET /repositories/<name>`): absent means a clone (fresh only if the job finds it absent, see below); Test Bench's own git directory
with the same origin, a clone into it; a hand clone with the same origin is adopted (its `origin` rewritten
token-free); any other origin, or a folder on the VM that another project owns, answers `409 folder-in-use`.

Jobs (`POST /job`: `clone`, `update`, `adopt`, `install`, `browsers`) share the one launcher slot with runs, in their own
lane, at most one per repository (`409 repository-busy`), 10 minutes per step. Lane jobs and runs take turns (TB-019):
after a run, the oldest waiting lane job; after a lane job, the oldest waiting run whose repository has no lane job
waiting; when no run may go, the oldest waiting lane job; when only one kind waits, it goes at once. A run never goes
before a waiting lane job of its own repository, so it runs on the code that job brings. The turn memory is kept in
memory only; a restart starts it fresh (both queues are emptied then). A clone is a
*fetch* container (git directory `/data/git/<folder>` and the job's scratch folder, token, no checkout) then a
*checkout* container (git directory read-only, checkout read-write, no token); on success the same slot
installs dependencies (`pnpm` or `npm` lockfile, else `manual / no-lockfile`) and the repository's Playwright
chromium. Failures keep the last good commit and store a reason code with the last 50 redacted output lines.
Every job step container has a memory limit, swap included, of `TB_JOB_MEMORY` (default 2 GiB, at least 512m;
suite runs have their own, `TB_RUN_MEMORY`) ([ADR 0011](adr/0011-hosted-job-containers-have-a-memory-limit.md)). A step that
exits non-zero after Docker reports a memory kill ends `out-of-memory` (clone, update, install and adopt alike); a
timeout stays `timeout` and a cancel or restart `interrupted`.
A clone is fresh only when the launcher finds `/data/repos/<folder>` absent at job time (never when it does not answer): it cleans both folders before the fetch and after a failure. Any other clone, an address
change included, reuses them; a present hand clone that was never adopted is never checked out over and ends `failed` with `folder-in-use`. After a clone of a connection without a branch, the checked-out branch becomes the repository's default branch and joins its protected branches. A suite on a connected repository starts only when its code is ready (`409
repository-not-ready`, also re-checked at the run's turn). Restart marks waiting and running jobs `interrupted`.

Updates (TB-004, [ADR 0008](adr/0008-hosted-repository-update-syncs-from-the-last-good-commit-inside-the-run-turn.md)).
The code is ready when a clone finished or the folder was adopted and no clone runs now (`gitReady`: `(commit !==
null || adopted) && state !== "cloning"`), so a repository stays runnable while its update is `waiting` or
`updating`. The `update` job (`{ op, jobId, repository, url, branch, base }`) uses the clone's fetch and checkout
containers; `base` is the last good commit in the database, or null. The fetch reports the tip's full id (40 or 64
hex), which the database stores; the launcher also accepts a 12-character base from rows stored before TB-017, and
the API and run records show the first 12 characters
([ADR 0009](adr/0009-hosted-update-base-is-the-full-commit-id.md)). The fetch reports `lockfileChanged` (`git
diff-tree` of `pnpm-lock.yaml` and `package-lock.json` against the base; true without a known base). The checkout
loads the base's tree into its private index, then `git read-tree --reset -u HEAD`: files tracked at the base and gone
at the tip are removed, untracked files stay. An update never runs `git clean` and never removes or creates the
checkout; it may create a missing git directory (an adopted folder's first update). The server checks the host,
the folder (`folder-missing`, `folder-in-use`) and the launcher (`runner-unavailable`) before it decrypts the token;
clone and update share one code path (`fetchJob`). The install sequence follows only when a lockfile changed. A
failed update keeps the last good commit; the next update starts from it again.

Every fetch first removes lock files and temporary packs a killed git left. When the git directory is above 1 GB, the
fetch prunes it before it contacts GitLab ([ADR 0010](adr/0010-hosted-git-data-is-pruned-in-the-fetch-step.md)): it
pins the base as `refs/test-bench/base`, deletes the refs of earlier branches (only the current branch tip, the new
tip and the base survive), then runs `git repack -a -d` (one thread, 256 MB window memory) and `git prune
--expire=now`, within 5 of the update's 10 minutes (at the deadline git and its children are killed), and only when
the git config holds no key outside a fixed list. Members see `Cleaned up git data:
<before> to <after>` or `Cleanup failed: <reason>` in the repository's output, and the update goes on; still above
2 GB afterwards, the update fails `too-large` before any download, keeping the last good commit.

- **Before every run.** A hosted run on a connected repository gets `code.phase = waiting` when queued. At its turn,
  before anything reads the checkout, the run updates (`updating`), installs when a lockfile changed
  (`installing`), then starts the suite (`ready`, with the commit used, a failed update's `updateReason` and a failed
  install's `dependenciesReason`); nothing else takes the slot in between. The update and install have their own
  10-minute limits; the suite's timeout starts with the suite. A failed update lets the run go on with the last good
  code and the warning, except `runner-unavailable`: the run ends `error / runner-unavailable` and its phase is
  `ready` with no commit and no reasons. Cancel stops the update or install at once and ends the run `cancelled`. While
  a run updates or installs, the repository is busy (`409 repository-busy`).
- **Update now.** `POST repositories/:id/git/jobs` with `kind: "update"` (`runs.start` or `settings.manage`): `400
  host-not-allowed`, `409 repository-busy`, `409 repository-not-ready` without code; else a lane job (turns as above).
- **Branch change.** `PUT repositories/:id/git` with only a new `branch` needs no token. It answers `400
  host-not-allowed` and `409 repository-busy` like a job, then an update follows when the code is ready, else a
  clone.
- **Audit.** `repository.update` with `trigger` (`manual`, `run`, `branch-change`) and the outcome; a run's update and
  install name the `runId` instead of an account. `repository.branch-change` records the save itself; `repository.update` also records `pruned` and, when true, the sizes before and after in bytes.

### Repository from GitLab (local)

Local mode only (TB-042, [ADR 0022](adr/0022-local-mode-clones-over-ssh-with-the-users-own-git-and-key.md)); a
hosted instance answers 404 on every route below. The tester enters a GitLab SSH address and a parent folder (the
desktop app's **Choose folder** asks the shell for the native dialog through the server; `pnpm start` has a typed
path only). The server checks the address, the parent and that `git` and `ssh` are on its PATH, creates the
repository row with location `<parent>/<repository name>` and a `repository_clones` row in one transaction (a
second clone of the same folder gets `409 folder-in-use`), and answers `cloning`. The job runs beside runs, not in the
run slot: `git ls-remote` first (access, host key, branch; nothing on disk yet), then `git clone`, then `rev-parse` for
the branch and commit; without a branch, the checked-out branch becomes the repository's default branch. Progress
lives in memory and is shown while the row is `cloning`. A failure or cancel removes what the clone wrote; a server
stopped mid-clone marks it `failed: interrupted` and, at the next start, removes only a folder the clone created
itself and that still has the recorded device, inode and birthtime (a folder the user chose is left as it is; TB-044).
A branch the repository's branch rule refuses is rejected (`400 invalid-branch`); a remote default branch it
refuses ends the clone `failed: unsupported-branch`. git runs with the user's own
configuration, hooks, fsmonitor, LFS filters, submodules and every transport but ssh turned off on the command line,
and `BatchMode=yes`, so no call waits for input. Nothing is installed after a clone. Deleting the repository keeps the
folder. Audit: `repository.clone` with the outcome.

The clone then follows the repository's default branch by fast-forward only (TB-043, amendment of ADR 0022): at
server start and in the turn of each run of a suite that uses it, through one queue per repository shared with the
clone. The update reads the branch and the tracked changes first and skips (`update-skipped`: `local-changes`,
`other-branch`, `not-fast-forward`) or fails (`update-failed`: an SSH reason, `git-not-found`, `ssh-not-found`,
`folder-missing`, `timeout`, `interrupted`, `update-failed`) without touching the folder; otherwise `git fetch` from
the stored address and `git merge --ff-only` end `up-to-date`. The run starts on what is on disk either way and
records the commit, branch and any reason in `runs.code` (`local`: host, branch, default branch). Nothing is installed
after an update. Audit: `repository.update` with the outcome. Hand-made folders start no git process. The server's
status reply to the desktop shell counts this local git work and reports a running merge: the quit dialog lists it, and
the shell waits for a merge (up to its 5-minute limit plus 30 seconds) instead of killing it after 45 seconds (TB-044).
An AI write job on a repository with local git work is refused `409 repository-busy`.

### Starter tests (local mode)

`POST environments/:id/starter-tests` (`user` rule, handler `localOnly`: hosted answers 404 for every account before
the body is read) writes four generated files into a new or empty folder the person picks and then records them
([ADR 0059](adr/0059-starter-tests-are-four-generated-files-written-once-into-a-new-empty-folder-and-test-bench-installs-nothing.md)).
The generator is a pure function in `packages/runners/src/starter.ts` (`starterFiles(baseUrl)`): `package.json` with
exact tool versions, `playwright.config.ts`, `tests/smoke.spec.ts` and `lighthouserc.js` (upload target `filesystem`,
no assertions). The stored base URL is re-checked (`httpUrl`) and appears only as one `JSON.stringify` constant. The
route runs no process and makes no request. Checks in a fixed order (first refusal wins): folder text, environment,
sample project, URL, parent folder, data directory, folder in use, inside or holding a repository or below a `.git`,
names taken, folder not empty; on Windows `\\` paths are refused before any file call. The folder is claimed in
memory, created non-recursively, files are written exclusively (`wx`) and the identity of each folder is compared
before every write and before any undo, so a swapped folder is never cleaned. One transaction adds the repository,
the Smoke and Lighthouse suites for that environment and the audit row `starter-tests.create` (folder, no URL). A
failure removes only what the request created. Test Bench never installs anything: the answer names `npm install`.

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

Optional query parameters name where the results ran: `environment` (the exact, case-sensitive name of one of
the project's environments), `appVersion` (1 to 80 printable characters) and `commit` (a 40 or 64 digit hex SHA,
stored lower case). A value that is present but empty, or names no environment of the project, is refused
(`400 unknown {environment}` / `invalid`) before the body is read and nothing is stored; a CI template whose
variable is unset (`&environment=$ENV`) is therefore refused, not stored without an environment. The values are
written into the run record in the same transaction as the run ([ADR 0055](adr/0055-a-runs-environment-key-is-its-project-environment-ingested-results-name-it-and-runs-compare-only-within-one-environment.md)). A run's environment key is
`COALESCE(environment_id, record.environment.id)`: the snapshot keeps it after the environment is deleted
(deleting an environment first snapshots it onto runs that have none). `previousRun`, `compareRun` and the
"ever failed" check only compare runs with the same key, and a run without an environment compares only with
such runs. `GET /runs?environmentId=<uuid>|none` filters the history. The CLI takes `--environment`,
`--app-version` and `--commit`. Flaky-case counts, the overview and the report suite history are not keyed by
environment yet.

### Release gate

Performance budgets are four more optional rule keys, `maxLcpMs`, `maxTbtMs`, `maxCls` and `minPerformanceScore`
([ADR 0061](adr/0061-lighthouse-metrics-are-stored-per-run-and-url-and-performance-budgets-are-optional-gate-rule-keys.md)):
a key is present only when it is on (0 is a valid limit for the last two), a save without them stores the same JSON as
before, and they need no migration. For a native Lighthouse run (its suite is of that kind, or the run has stored
metrics) with a budget on, the gate appends one check per budget after the four standard ones: the worst URL decides
(highest value, lowest score); a run with no stored metrics, or a URL without that metric, is "not met" with no actual
value ("Not measured"), and a breaching value wins over a missing one. Runs of other tools, uploaded runs and runs of
a deleted suite get no budget checks; without any budget key the checks, `passed` and the fingerprint are exactly
what they were. Overrides and release decisions freeze the budget checks with the others.

`GET runs/:id/gate` evaluates a finished run against the project's current rule version
(`packages/core/src/gate.ts`, [ADR 0057](adr/0057-release-gate-rules-are-versioned-project-data-and-an-override-keeps-the-evaluation-it-overrode.md)).
Rules are `{maxFailed, minPassRate, maxFlaky, requireEnvironment}`; with none saved (version 0) the answer is the
old one: blocking failures (failed results not under active quarantine) must be 0. Each check reports rule, limit,
actual and met; the view names the rule version, a `fingerprint` of the evaluation and the `decision`
(`passed`, `failed`, `overridden`). The evaluation reads two aggregate queries, never the run's rows.
`PUT projects/:id/gate-rules` (`settings.manage`) stores the next version against a `baseVersion` (409
`version-changed`); `GET .../gate-rules` and `.../history` read it (`view`). `POST runs/:id/gate/override`
(`quarantine.manage`) records a 10 to 500 character reason with the evaluation as it was, once per run, for a
passed or failed run whose live gate fails; an optional `fingerprint` of the gate the person read makes a changed
gate answer 409 `gate-changed`. Changing rules or quarantine afterwards changes the live answer, never the
recorded evaluation; an override never reads as `passed`. Audit rows `gate.rules` and `gate.override` carry the
acting account and never the reason or note. External accounts read no author names. The release readiness report
prints each suite's latest gate (rule version, checks, decision, any override); its verdict counts a suite as
blocking only when its gate decision is `failed`. The run report prints the decision.

### Releases: plan, baseline and revision

A plan is the release record of one project ([ADR 0060](adr/0060-a-release-is-a-plan-whose-baseline-and-go-no-go-decision-are-append-only-records-that-freeze-their-evidence.md)):
scope (case keys and folders), one environment (id and saved name, no foreign key, so deleting the environment never
blocks), start and end day, a pinned gate rule version (null follows the project's current one) and an edit counter
(`PATCH plans/:id` answers 409 `plan-changed` on a stale count). `packages/core/src/plans.ts` holds the plan code;
`cycles.ts` imports it, never the reverse. `POST plans/:id/baseline` freezes the stored scope: the ready cases at
their current version, up to 2,000, in one transaction; a primary key on `plan_id` makes a second or concurrent
freeze answer 409 `already-frozen`. The baseline stores only case id, key and version (the content stays in
`case_versions`) and is never updated (triggers refuse). After a freeze the scope, environment and exit criteria
are locked (409 `baseline-frozen`; name, description and days stay editable). Cycles of a frozen plan take their
cases from the baseline at the frozen version; a case outside it is refused (400 `not-in-baseline`) and each cycle
item reads `baselineVersion` and `differsFromBaseline`. A case in a baseline cannot be deleted (409
`case-in-baseline`; share sync keeps it with reason `in-baseline`); deleting the plan or the project removes the
baseline. `POST plans/:id/revisions` copies a frozen plan into a new unfrozen plan named `<name> (revision n)`
that points at the original. Audit rows `plan.update`, `plan.freeze`, `plan.revise` hold ids and counts only.
External accounts read no author names.

`GET plans/:id/readiness` evaluates, live, the plan's environment: for each suite of the project the newest finished
full run (a native run only on the suite's full target; uploaded and legacy runs count; "rerun failed" runs never
do) in that environment since the start day, at the pinned gate rule version (or the project's current one). A suite
with no such run, or whose newest run holds no results, reads `no-run`. `gatePassed` is derived on read and true
only when every suite's gate passed; an overridden or no-run suite is not a pass. The `fingerprint` hashes the rule
version, environment and each suite's run and gate. `POST plans/:id/decision` (`quarantine.manage`; frozen plan,
environment set) records one go or no-go with a 10 to 500 character reason, in one transaction: it recomputes the
readiness, refuses a stale `fingerprint` (409 `evaluation-changed`) and stores the evaluations (run id, source,
target, total, checks, any override), the pinned and the project's current rule version (so a relaxed exit
criterion shows) and the cycle totals. Order of refusals: `already-decided`, `baseline-missing`,
`environment-missing`, `evaluation-changed`. The record is never updated (trigger); a "go" on a gate that did not
pass reads "Go despite a failed gate". After a decision the plan takes no new cycle, cannot be deleted and cannot
be edited (409 `plan-decided`; work continues in a revision); results can still be saved in its open cycles.
Quarantining afterwards changes the live gate, never the record. The release readiness report accepts `planId`
(400 `invalid` when it is malformed, empty or of another project) and then leads with the recorded decision, labels
the computed verdict "Live recommendation" and adds a "Release plan" section (baseline, frozen evaluations, runs
counted, cycle totals); without `planId` it is unchanged.

### Case import

The upload goes to a sandboxed Node worker (`--permission`, read access only to its own code, 5 s,
upload, row, column and field limits, no formulas). The whole file is imported in one transaction: one
invalid case leaves nothing imported.

### Case checks

`GET cases/:id/checks` and `GET projects/:id/checks` (`view-internal`) score a case against 16 checks
(structure, business, flow, coverage, automation) computed on read by `packages/core/src/case-checks.ts`, a
browser-safe module with no imports beyond `case-rules.ts` and `case-similarity.ts` ([ADR 0046](adr/0046-case-checks-are-computed-on-read-by-one-browser-safe-module-and-never-stored.md)).
`case-review.ts` loads one scope with a fixed number of queries, writes nothing and stores no result.
Heuristic checks answer `flag`, never block; hints name step and line numbers and mask credential-like
values. Work per request is bounded: number tokens of requirement text are indexed once, and the
duplicate check compares at most 50 same-requirement candidates per case.

The flow checks F1-F4 read the case's flow mapping (TB-061b); without one they answer `not-applicable` "no flow linked".
`case-review.ts` loads the links and flows of the whole scope in two more queries, and each answer names the linked flow
(`flow`: id, name and the case version the mapping was written for), so the Review tab needs no extra request. F1 is
not met when the mapping was written for another case version, names a removed transition or a step the case no longer
has; an entry of the last two kinds is stale and counts as an unmapped step in F2-F4. Over the valid mapped steps in step order: F2 requires each
mapped transition to start where the previous one ended (unmapped steps in between are allowed), F3 that the first one
starts at the initial state or one reachable from it over any transition, F4 that the last one's end state appears as
a whole word, ignoring case, in the postconditions. No valid mapped step: F2-F4 `not-applicable` "no step mapped";
unmapped steps add "; N steps not mapped" to their hints. The checks stay 16, and `case-checks.ts` keeps its imports.
`GET projects/:id/checks?requirement=KEY` also answers `requirement`: the flows naming the key with their coverage and
C2, met when every transition of those flows is covered, `not-applicable` "no flow linked" when none names it (an
unknown key answers the same) and "flow has no transitions" when they hold none; without the parameter `requirement`
is null.

### Business flows

A business flow (TB-061b, [ADR 0047](adr/0047-a-flow-is-one-project-row-with-states-and-transitions-as-json-and-a-case-maps-its-steps-in-its-own-table.md),
`packages/core/src/flows.ts`) is a project's states (1-50, names unique ignoring case, exactly one initial) and
transitions (at most 200: from, action, to, kind `main`, `alternative` or `negative`, optional guard and requirement
anchor), linked to up to 50 of the project's requirements; a project holds at most 100 flows. Transitions name states
by name and keep a server-made id across saves. `PUT flows/:id` sends the whole flow and the `revision` it read; a
flow saved since answers 409 `flow-changed` before the body is checked, and the UPDATE is conditional on the revision.
`PUT cases/:id/flow-link` maps the case's steps to transitions of one flow of the case's project, for the case
`version` the person saw (409 `case-changed` when the case changed since); an unknown flow and another project's flow
both answer 400 `invalid` `flowId`. One link per case; a new one replaces it. Audit rows `flow.create`, `flow.update`,
`flow.delete` and `case.flow-link` hold ids, keys, the flow name and counts, never guards, actions or anchors.
A transition is covered when a non-deprecated case maps a step it still has to it, whatever version the mapping was
written for (F1 shows that on the case). Flows and mappings stay in the installation: they are not in the shared
folder, the case or project export or the sample project.

The Library page "Flows" (`#/flows`, hidden from external accounts) lists the flows; a flow's page edits name,
requirements, states and transitions and shows each transition's covering cases and "X of Y transitions covered" per
kind and overall, read-only without `cases.write`. The case's Review tab shows the linked flow, says when the case
changed since the mapping, and opens the mapping dialog ("Map steps to a flow" / "Edit mapping", with `cases.write`);
after a save or a removal the checks reload. Every flow text renders as plain text.

### Shared folder (local mode)

Testers on separate installs share cases and requirements through a folder they already share: a folder in the
project's git repository (recommended) or a synced OneDrive/SharePoint folder
([ADR 0018](adr/0018-shared-cases-are-json-files-in-a-folder-merged-three-way.md)). Test Bench only reads and writes
JSON files there (`test-bench.json`, `cases/<id>.json`, `requirements/<hash>.json`); git and the sync client move them.
A sync runs at server start, after each case save (that case only) and on "Sync now", one per project at a time
(`409 sync-running`). Each item is merged three-way against its state at the last sync: a change on one side is
applied, the same change on both is no conflict, different changes or a delete against a change are a conflict the
tester resolves. Version numbers stay per install and history is listed by time. Every file is validated like the
cases API; broken files, git conflict markers and synced-folder conflicted copies are listed as needing attention.
Only whitelisted case and requirement fields are written: never secrets, tokens, runs, results, cycles, defects,
quarantine or the audit log. The folder may not be, contain or lie inside the data directory. Authorship is the
tester name stored per install; names and times read from teammates' files are not verified. A sync reads at most
20,000 entries per subfolder and 256 MiB, and refuses dates more than a day ahead. Hosted instances have no shared
folder: the routes answer 404.

### Notifications (local mode)

The bell in the header tells the tester on this computer that something ended (TB-046,
[ADR 0023](adr/0023-notifications-are-rows-written-by-core-at-each-end-in-local-mode.md)). Core writes a row at each end
write: `updateRunStatus` (`run.passed`, `run.failed`, `run.error`; a cancelled run is not notified),
`updateRepositoryClone` (`repository.cloned`, `repository.failed` for a failed clone or update; never one cut off by a
restart, and not again when the text equals that repository's newest notice), `updateJob` (`ai.review`
`<title> finished`, unless a cancelled rework; `ai.failed`) and the end of a shared-folder sync that left more conflicts than
it found (`share.conflict`). The two restart recoveries in the server (running runs, active AI jobs) notify their
rows too. Text is built once from names and codes; a code appears only when it matches `^[a-z0-9-]{1,40}$`, and the
text is cut to 300 characters. Links are computed when listed and null once the run, job or repository is gone. Only
a database handle the server enabled writes anything, and `main.ts` enables it only without `--public-origin`: tests,
the CLI, the MCP server and hosted instances write no row. Every write sits in a try/catch that swallows, so a failed
notice never changes the status write around it.

The web polls `GET notifications` every 5 s while the tab is visible (as the header summary does); a failed poll keeps
the last count. The bell's name carries the unread count ("Notifications, N unread"; the badge shows "99+" above 99).
The drawer lists the newest 50 with "Mark read" and "Mark all read", and a settings view with one switch per kind
(`PUT notifications/settings`, partial; 400 `unknown-kind` or `invalid` stores nothing). An always-mounted
`role="status"` region announces items newer than the highest id seen (`New notification: <text>` or `N new
notifications`); the first list only sets that id. Hosted instances show no bell, and every notification route
answers 404 there.

### AI jobs

Text jobs (cases from a requirement, coverage gaps, failure triage) return proposals that a person
accepts. Code jobs work in a git worktree on an agent branch and move on only by hand: diff review,
verification run, commit, push, merge request. Agents run with a credential-free environment and only
after the escape probe passed for the installed CLI version; a probe in which the agent did not try every
step is inconclusive and does not pass. Ignored files are removed before a verification run, and commit and
push run without repository hooks. Every git call in a worktree passes `--git-dir` and `--work-tree` found
from the main repository and turns off `core.fsmonitor` and hooks, so a `.git` file the agent rewrote is
never followed: the job fails as `worktree-tampered`, as it does for any link or junction to a folder, for nested
repositories and file links outside ignored folders, and for a changed `filter`, `working-tree-encoding` or `ident`
attribute, for a changed file that has a second hard link (even one inside the worktree), for a link whose target cannot be
resolved for any reason but a missing file (a loop, no access), and for a link named `.git` in any case at any depth
(a file name that is not valid UTF-8 also fails the job, safely, as tampered)
([ADR 0062](adr/0062-ai-code-jobs-verify-a-fresh-checkout-of-the-reviewed-tree-and-contain-agent-processes-in-a-windows-job-object.md)).
The hard-link check runs before the changes are staged and again after, so bytes of a file outside the worktree can
sit unreferenced in the object store only when a file is swapped in between; they are never committed or pushed. The verification run executes the reviewed files: `verify` checks out the reviewed tree T (the newest `tree` in the job's
`diff-ready` or `hunks-rejected` event) into a fresh folder `worktrees/<id8>-verify-<8 hex>` at a path the agent never
wrote, reading only git objects (a scratch index, the shared git directory, no `replace` refs); links in T that the agent
added or changed are refused when absolute, UNC, drive-relative or leaving the folder, and a T that adds a `filter`,
`working-tree-encoding`, `ident` or a `.lfsconfig` the base did not have is refused. A job with no recorded T answers
`no-reviewed-tree`. The diff page and the hunks are read from git objects (`base..T`) against the base commit recorded
in the `worktree-created` event, and the job's commit is T on that base (the agent's own commits are ignored). The
verify folder is removed on reject, commit, request-changes, revert, a tampered failure and at start-up, never while its
run is queued or running; AI runs record the test commit as `unknown`. Diffs are shown with `--text`, so an
agent's `.gitattributes` cannot hide code from review. Commit records exactly the tree that the verification
run checked; files written later, including by the run itself, are not committed. Details: README, "AI
workbench".

Cases from a document (`apps/server/src/generation.ts`) is a text job over the text of one loaded document's
requirements: Claude Code only, after a notice the person confirms; the text is redacted by default (counts are
recorded, never values) and sent in calls of at most 30,000 characters and 5 requirements, one call at a time until the
budget is spent or the job is cancelled. Requirement text is wrapped as data with its markers neutralised. Each answer
is checked against the strict schema passed to the CLI; fields the model may not set are dropped, keys outside the call
are dropped, a basis not found in the text is flagged `unsupported`, and at most 15 proposals per requirement are kept.
Model output only ever becomes `case_proposals` rows that a person reviews. Job records, events, audit entries and
logs hold keys, hashes and counts, never text. The scratch folder of every text job is an empty folder under
`<data>/tmp`, removed after the call and swept at start. On hosted instances an admin turns on "Send documents to
Claude" first (off by default).

Proposals are decided one at a time on the job page ([ADR 0050](adr/0050-document-proposals-are-decided-one-at-a-time-and-their-job-closes-when-its-queue-is-empty.md)):
accept creates a draft case keyed `<prefix>-TC-<nn>` with server-set source, status, requirement link and technique tag,
in the same transaction as the decision; a rejected title is not queued again for that requirement; the job leaves
`review` when no proposal is pending. Each proposal is checked by the case-check module (S1-S7, B1) and compared with
the cases of its requirement and earlier drafts of the job for duplicates, on read. The job's rules report (JSON or
CSV) maps Test Bench fields to the ISO/IEC/IEEE 29119-3 test case items, and each document has a coverage matrix;
every CSV cell is formula-neutralised and neither export carries test data or requirement text.

### Visual review and new baselines

A failed visual test leaves a `visual-diff` group (expected, actual, diff). The run's Evidence tab shows it side by side
(default; a missing image reads "not produced") or as a slider over the two images, both keyboard-operable, with a
"Sizes differ" note when the two images differ in size, the baseline path or "Baseline path not recorded", and the
test commit. The gallery's filter "Review" (`review=pending|accepted`) lists actual images still to review or accepted.
Pending means: a failed result, a recorded path, not accepted, and no image for the same path in the same project and
repository accepted from the same run or a later one.

The path is recorded at run end (TB-059c, [ADR 0064](adr/0064-accepting-a-visual-baseline-records-the-decision-on-the-artifact-and-downloads-a-zip-test-bench-writes-into-no-repository.md)):
the reporter sends, per attempt, each `*-expected.png` attachment that lies outside the run's artifact folder, with
its path relative to the working folder. The server joins it to the suite's working folder as strings, reads nothing
in the repository, and keeps it only when `checkBaselinePath` passes: 1-255 UTF-8 bytes, NFC, relative and normalized,
`/` separators, no control or invisible character, none of `<>:"|?*\`, no empty, `.`, `..`, `.git` or `git~N` segment,
no Windows device name, no segment ending in a dot or a space, a folder ending `-snapshots` and a `.png` file. A run
that verifies an AI job (`worktree`) or has no suite with a repository records none.

"Accept as new baseline" (`POST runs/:runId/baselines`, `suites.manage`, up to 20 images) answers a stored zip whose
entries are the actual images under their baseline paths; the person unpacks it at the repository root and commits.
Test Bench writes into no repository, in either mode. Refusals, in order, before anything is recorded: 404 for an
unfinished run; 400 `invalid` `artifactIds` for a body that is not 1-20 distinct ids; 404 for an id that is not this
run's actual PNG image; 409 `result-not-failed` (flaky counts as passed); 400
`baseline-path-invalid` (the path is checked again); 400 `invalid` for two images with one path; 409 `image-changed`
when the stored bytes no longer hash to the recorded SHA-256 (or none was recorded); 409 `baseline-changed` when an
image for the same path in the same project and repository, from the same run or a later one, was accepted with
another hash. That last check and the mark (`accepted_at`, `accepted_by`, set once) run in one transaction with the
audit row `artifact.baseline` (project, run, result, case key, test, path and SHA-256), so concurrent accepts are
ordered and a repeat accept only downloads the zip again. The bytes sent are hashed again and a change cuts the
archive. The result, the run and the gate stay as they were: the failure counts until a new run passes, or quarantine
or a gate override excuses it.

### Reports

Reports render to HTML (single offline file), PDF (printed by a Chromium-family browser found on the
host), DOCX, XLSX, CSV and JSON. The container image includes Debian's `chromium` for PDF. On a hosted
instance the server does not start it: it sends the HTML over a Unix socket to the `pdf` container, which
prints with chromium's sandbox on under its own seccomp profile, with no network, data or secrets
([ADR 0002](adr/0002-chromium-sandbox-seccomp-profile.md)). A PDF of more than 1000 rows (run results, cycle
items or cases) is refused before printing with `pdf-too-large`, and a print still running after 60 s stops with
`pdf-timeout` ([ADR 0014](adr/0014-pdf-export-has-a-row-limit-and-a-print-time-limit.md)).

## 6. Accounts, roles and permissions (hosted mode)

### Accounts

| | Internal account | External account |
| - | ---------------- | ---------------- |
| Who | Company staff | Clients, partners, contractors |
| Created by | An admin | An admin |
| Admin role | Possible | Never |
| Project roles | Any role | Viewer only |
| End date | None | Required; after it the account cannot sign in and its sessions stop working |
| Hidden even when a member | — | Project members, repositories (except their state codes), secrets, CI tokens, tracker settings, AI jobs, users, roles, evidence (files, lists, bundles), case checks, business flows and case flow mappings |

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
| `cases.write` | Create, edit, delete and import cases and requirements; create, edit and delete business flows and map a case's steps to one |
| `manual.execute` | Plans and cycles: create, edit a plan's scope, environment, days and exit criteria (`PATCH plans/:id`, optimistic `editCount`, 409 `plan-changed`), freeze a plan's baseline and create a revision, record results, close, delete |
| `runs.start` | Start, cancel and rerun suite runs; retry a hosted repository's clone or install, update it now |
| `defects.write` | Link and open defects, attach evidence to them |
| `quarantine.manage` | Quarantine cases (affects the release gate), override a failed gate and record a plan's go/no-go decision |
| `suites.manage` | Add, change and delete suites (their commands run with project secrets); accept a visual test's actual image as the new baseline (the zip download) |
| `ai.use` | AI jobs: start, review, accept or reject proposals; accepting a proposal from a document job also needs `cases.write` |
| `ai.deliver` | Verify, commit, push and open merge requests for AI code jobs |
| `settings.manage` | Project details, environments, repositories and remotes (hosted: connect, change and disconnect GitLab, retry clone or install, update now), tracker, project export |
| `secrets.manage` | List secret names, set and delete secrets |
| `integrations.manage` | CI upload tokens |
| `members.manage` | Add, change and remove project members |

Viewing a project needs only membership. Instance-wide actions belong to admins: accounts, roles,
creating and deleting projects, the audit log, AI provider verification and the workspace AI switch.

### Enforcement

`apps/server/src/access.ts` holds one rule per route: who may call it (any account, internal accounts,
admins, project members, internal project members, a permission, any of several permissions, or all of several) and how the project is found from
the path. A route without a rule is admin-only, so new routes stay closed until they are classified.
`apps/server/src/access.test.ts` walks every route of the server and fails when one falls
through to admin-only by accident. Lists that span projects (projects, overview, runs, queue, live runs)
show only the projects the account belongs to. A project the account is no member of answers 404, so its
existence stays hidden. Every member, external accounts included, may read
`GET projects/:id/repository-states`: per repository only presence, state, reason and dependency codes, no
name, address or commit. The GitLab address, branch, commit and failure output reach members whose role is
not Viewer, and admins.

Rules sit before the generic project `view` rules wherever a path would otherwise match them. Business flows (TB-061b):
`GET projects/:id/flows`, `GET flows/:id` and `GET cases/:id/flow-link` are `view-internal` (Viewers read, external
accounts 403, non-members 404); `POST projects/:id/flows`, `PUT` and `DELETE flows/:id`, and `PUT` and `DELETE
cases/:id/flow-link` need `cases.write`. The evidence gallery's `review` filter rides its existing `view-internal`
rule; `POST runs/:runId/baselines` (TB-059c) needs `suites.manage`, which external accounts never hold (Viewer role
only); an artifact's `baselinePath` (a repository-relative test file path) is not withheld from Viewers. The five
notification routes (TB-046: `GET notifications`, `POST notifications/:id/read`, `POST notifications/read-all`, `GET`
and `PUT notifications/settings`) are `user` rules, because on a hosted instance every handler answers 404
(`localOnly`) and no row is ever written.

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
| Test tools | Child processes get only the variables and secrets of their suite; output is redacted. Hosted: each run executes in its own container (ADR 0005): uid 1000, no capability, its own PID and network namespace, only its repository, its own scratch and artifact folders and its repository's own Playwright browsers mounted. It cannot read the vault passphrase, the admin password, the database, backups or other projects' folders, cannot see the server's processes, cannot reach the server's or Caddy's loopback ports, the `pdf` socket, the instance metadata endpoint or Azure's host endpoint (168.63.129.16). It reaches every other address the VM reaches (the VM itself and Caddy's published 80 and 443 included, as any client could), may write into its own repository checkout, and leaves nothing behind for the next run. Its short root start stage gets a constant environment and blocks the two addresses; the suite's variables and secrets reach the command only after the drop to uid 1000, from a 0600 file in the run's scratch folder; without the confinement check the run ends `confinement-failed`. The server reads files a run could have written only as regular files whose real path, checked on the open descriptor, is inside the run's folder or the repository |
| Run launcher (hosted) | The `runner` service alone holds the Docker socket: uid 1000 with the socket's group, no capability, no network, read-only; accepts two request types from `app` over a Unix socket, `POST /run` and `POST /job` (closed operation set, exact keys per operation, commands built from fixed paths, never an argument list from `app`), plus the read-only `GET /repositories` and `GET /repositories/<name>` (an untrusted `.git/config` is read through `readContained` and parsed fail-closed) and `GET /idle[?run=<id>]`, which answers 200 only once the Engine confirmed that request's containers removed (ADR 0012); refuses new containers while a removal is unconfirmed; builds each container from a fixed template, mounts only subpaths of the data volume, and prepares repositories and browsers in the same kind of container (`docker compose exec runner`); no project code runs in `app` |
| GitLab tokens (hosted) | ADR 0007: sent only to hosts in `--git-hosts`; decrypted only for a fetch and handed over in the job's 0600 `run.env`; only the network git calls of the fetch container get it, as a host-scoped header; that container mounts no checkout and runs no project code. `/data/git/<folder>` is never mounted into run, install or browser containers, and only read-only into the checkout container, so a `.git` a run plants is never read. Output is redacted before it is stored |
| GitLab clone (local) | ADR 0022: the user's own git, `~/.ssh` and agent; Test Bench reads, passes on and stores no credential. Only the clone's git children get the agent socket (`--ssh-auth-sock`), never suites or agents; `BatchMode=yes` and `GIT_TERMINAL_PROMPT=0`, stdin closed; hooks, fsmonitor, LFS filters, submodules, credential helpers, signature checks (`merge.verifySignatures=false`) and every transport but ssh off on the command line; never `push`. A `.git/config` of the same user can still name filter drivers, `core.sshCommand` or a `ProxyCommand` (accepted). Routes absent on hosted instances |
| Uploaded files | Parsed in a permission-restricted worker with limits |
| Evidence | TB-059, [ADR 0026](adr/0026-evidence-is-one-artifact-record-per-file-run-files-stay-where-the-run-wrote-them.md): files a run wrote stay in `artifacts/<runId>/` and are read only through the contained open above, with a size cap per kind; Test Bench's own files sit under `evidence/`, named by artifact id. Hosted: evidence lists, files and bundles are for internal members only. A case's evidence across runs and cycles and the project's Evidence gallery (filters: kind, failed, environment, days, review) leave out rows of queued and running runs; a run's own list answers empty and its bundles `404` until the run has also left its slot. Each row records the SHA-256 of its stored bytes when it is registered, after the caps and the redaction ([ADR 0063](adr/0063-every-artifact-records-the-sha-256-of-its-stored-bytes-when-it-is-registered.md)); rows made before migration 29, the rows an older run gets when its files are first listed, and a file that could not be read whole keep null, never filled in later. The hash shows that a file still matches its registration; it is not tamper evidence against someone who can write the data directory (TB-097). A defect holds at most 20 artifacts of its own project (`defects.write`; `too-many-attachments` over 20, `invalid` for an artifact id of another project or none, and a refusal attaches nothing); the links and their `defect.attach` audit row (defect key, count and artifact ids, only when something was added) share one transaction |
| Evidence bundle | `GET runs/:id/results/:seq/bundle` ([ADR 0041](adr/0041-evidence-bundles-and-baseline-downloads-are-stored-zips-streamed-by-the-server.md)), one result of a finished run: a ZIP with stored entries, streamed with no length and one file chunk in memory at a time. It holds `summary.json` (run, result, each artifact's metadata with `sha256` and its entry name, and what was left out), `error.txt`, then the result's files of every attempt. Every file is opened through the contained open before the first byte; one refused is left out as `missing`. The files, not `summary.json` and `error.txt`, are capped at 200 MiB: above it videos are left out first, then traces, screenshots, visual diffs and the other kinds, the largest first within each, each listed as `size`. Entry names are `attempt-<n>/` (`run/` when the attempt is unknown), the stem of the cleaned name with every character but ASCII letters, digits, space and `_.()-` turned into `-`, and an extension taken from the stored type (`.bin` for an unknown one), never the name the run chose; a name already taken, compared without letter case, gets `-2`, `-3`. The writer refuses an empty name, a `..` or empty segment, a backslash or a control character. A file that changed size or fails to read after the start cuts the response, so the client never gets a shorter archive that looks whole. The `artifact.bundle` audit row (project, result, case key, file count and bytes, never content) is written before the first byte. The test commit is withheld from those who do not see the run's commit (section 6). There is no limit on concurrent bundles |
| Visual baselines | TB-059c, [ADR 0064](adr/0064-accepting-a-visual-baseline-records-the-decision-on-the-artifact-and-downloads-a-zip-test-bench-writes-into-no-repository.md): the baseline path comes from the run's reporter, so it is untrusted: it is only joined as a string, never resolved on disk, and checked by `checkBaselinePath` at registration and again at accept; `zipStream` checks every entry name too, so an entry cannot be absolute, leave the repository root, name `.git` or fail to unpack on Windows. Accept opens only the stored actual image through the contained open (capped as a visual diff) and opens, stats and writes nothing in a repository or working copy. Runs that verify an AI job record no path, so AI-run output is never offered as a baseline. The mark, the stale check and the `artifact.baseline` audit row (actor from the request, path and SHA-256 kept, so the row stands alone after the artifact is deleted) share one transaction |
| Notifications (local) | TB-046: text from names and validated codes only, never an address, path, branch, git or agent output; rendered as text. Only the local server's enabled handle writes; hosted instances write no row and answer 404 on every route |
| Business flows | TB-061b: names, states, actions, guards and anchors are bounded user text with control characters refused, rendered as plain text. A link's flow must be of the case's project (an unknown and a foreign flow answer the same 400 `invalid`, no name), its transitions of that flow; a flow body's transition ids must be of that flow and its requirement keys of its project. Audit rows hold ids, keys, counts and the flow name only |
| PDF printing (hosted) | Chromium sandbox on, in the separate `pdf` container: no network, data or secrets, no capability except `SYS_CHROOT` (unusable by uid 1000), read-only; `app` reaches its socket over a read-only mount; `app` keeps Docker's default seccomp |
| AI agents | Credential-free environment, isolation provider verified by the escape probe, human gates. A write provider's probe also fails when a write lands in the git directory its worktree's `.git` names (`cannot write the git directory`) or when a detached process it was asked to leave writes its file after the agent ended (`descendant processes ended with the job`, checked after a `settleMs` wait of 8 s for a write 5 s late; informational for a provider with no command tool; a failure with detail `containment-unavailable` on Windows). Records carry the probe revision (`PROBE_REVISION = 2`): a write provider verified before revision 2 is unverified until probed again, text providers keep their records, and a provider whose CLI version cannot be read is never verified. Document text goes to Claude Code only, redacted by default, after a confirmed notice; on hosted instances only when an admin allowed it; model output becomes review rows only |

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
| `--pdf-socket <path>` | unset | Hosted: print PDFs through the `pdf` container's socket instead of a local browser; `entrypoint.sh` passes `/run/pdf/print.sock` |
| `--run-socket <path>` | unset | Run suites through the `runner` service's socket, one container per run (ADR 0005); `entrypoint.sh` passes `/run/runner/run.sock`. With `--public-origin` and without it, runs end `runner-unavailable` |
| `--git-hosts <host[,host...]>` | empty | Hosted: hosts (`host` or `host:port`; a `:443` entry is accepted and its port dropped) a GitLab token may be sent to; empty refuses every connect with `host-not-allowed`; ignored without `--public-origin` |
| `--ssh-auth-sock <path>` | unset | Local: the user's SSH agent socket, given only to the git children of a clone (ADR 0022); the desktop shell passes its login shell's `SSH_AUTH_SOCK`, `test-bench start` its own; ignored unless absolute, and with `--public-origin` |

### Container environment (`deploy/entrypoint.sh`)

| Variable | Default | Maps to |
| -------- | ------- | ------- |
| `TB_PUBLIC_ORIGIN` | required | `--public-origin` |
| `TB_ADMIN_USERNAME` | required | `--bootstrap-admin` |
| `TB_ADMIN_PASSWORD_FILE` | `/run/secrets/admin_password` | `--bootstrap-password-file` |
| `TB_DATA_DIR` | `/data/test-bench` | `--data-dir` |
| `TB_PORT` | `4319` | `--port` |
| `TB_PASSPHRASE_FILE` | `/run/secrets/vault_passphrase` | stdin of `--passphrase-stdin` |
| `TB_GIT_HOSTS` | empty | `--git-hosts` |

The server deletes every other environment variable at start, so secrets passed as variables would not
reach it anyway.

### VM settings (`/opt/test-bench/.env`, template `deploy/env.example`)

`TB_ROOT`, `TB_DATA`, `TB_HOSTNAME`, `TB_ADMIN_USERNAME`, `TB_DOCKER_GID` (group of
`/var/run/docker.sock`, given to the `runner` service), `TB_GIT_HOSTS` (optional, comma-separated; normally
the company GitLab host), `TB_JOB_MEMORY` (optional, given to the `runner` service: memory limit of each repository
job container, e.g. `3g`; default `2g`, at least `512m`, otherwise `runner` refuses to start with
`invalid-job-memory`; `TB_JOB_MEMORY` plus `pdf`'s 2 GB plus `app` must fit in the VM; a job above it ends
`out-of-memory`), `TB_RUN_MEMORY` (optional, given to the `runner` service: memory limit of each suite run container,
e.g. `6g` on a 16 GiB VM; default `3g`, at least `1g`, otherwise `runner` refuses to start with `invalid-run-memory`;
`TB_RUN_MEMORY` plus `pdf`'s 2 GB plus `app` must fit in the VM; a run above it ends `error / out-of-memory`).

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
| `pdf` | same image | Prints report PDFs for `app` over the `pdf-socket` tmpfs volume (`app` mounts it read-only); no network, data or secrets; `deploy/pdf-seccomp.json` (ADR 0002) |
| `runner` | same image | Starts one container per suite run or repository job step for `app` over the `runner-socket` tmpfs volume (`app` mounts it read-only); holds the Docker socket and the data volume read-only; no network (ADR 0005, ADR 0007) |
| run containers | same image | One per active run or job step, created and removed by `runner`, on the `<project>-runs` network; not compose services; job steps limited to `TB_JOB_MEMORY` (ADR 0011), runs to `TB_RUN_MEMORY` (ADR 0015) |

The data disk is mounted through the named volume `data` (a bind of `TB_DATA`), so `runner` can mount
parts of it into run containers by subpath. Docker Engine 26 or newer.

The image (`Dockerfile`): `node:24.22.1-bookworm-slim` (pinned, same Node as the CI node jobs: `deploy/README.md`
section 1 step 6), production dependencies, built web app, `git`,
`git-lfs`, `chromium` (PDF), `tini` (reaps test processes), `iproute2` (the metadata block of run
containers), user `node` (uid 1000), `HEALTHCHECK` on `/healthz`. The compose files ship inside the image
(`/app/deploy`), so configuration and code are released together.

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
| Image reference (registry digest) | GitLab CI | `/opt/test-bench/release/image.env`, written by `deploy.sh` |
| Accounts, roles, members | Admins and leads, in the UI | `bench.db` (passwords hashed) |
| Project secrets (tokens for apps under test, trackers) | Leads, in the UI | Encrypted in `bench.db` |
| Read-only GitLab tokens of connected repositories | Leads, in the UI | Encrypted in `bench.db` (`repository_git`) |

Rotating the passphrase is not supported in the MVP; treat it like a root key.

Only `app` mounts the vault passphrase and the admin password. The secrets a suite names reach its run
container only as files in that run's scratch folder (`tmp/<runId>/`, mode 600, removed after the run; a folder
kept because the container's removal was not confirmed is removed at the next server start, ADR 0012): file
secrets as today, variables in one environment file read after the drop to uid 1000. They never pass through
`runner` or into the container configuration Docker stores (ADR 0005).

### 9.6 CI/CD

The hosted path (`build-image`, `deploy-*`, `smoke-*`) is switched off while no hosted stack is deployed: the
top-level variable `HOSTED_PIPELINE` is `"false"` in `.gitlab-ci.yml` and each of those jobs starts with a
`when: never` rule on it. Until a Maintainer sets the CI/CD variable `HOSTED_PIPELINE=true`, a pipeline holds only
`check`, `policy` (merge requests), `visual` (manual), `perf` (scheduled or manual, allowed to fail: the `PERF:` tests, TB-066) and the desktop jobs, which need `check` alone. The flow below
and the notes after it describe the pipeline with the switch on.

```mermaid
flowchart LR
  mr[Merge request] --> policy[policy: commits, branch, description] & check
  main[Default branch commit] --> check[check: guard, licences, typecheck, tests, build] --> build[build-image: docker build, push :sha, resolve digest] --> dev[deploy-dev: automatic]
  rc[Tag vX.Y.Z-rc.N] --> check2[check] --> build2[build-image: reuses :sha digest] --> stg[deploy-staging: manual]
  rel[Tag vX.Y.Z] --> check3[check] --> build3[build-image: reuses :sha digest] --> stg2[deploy-staging: manual] --> prod[deploy-production: manual, needs deploy-staging]
  dev --> sdev[smoke-dev]
  stg --> sstg[smoke-staging]
  stg2 --> sstg2[smoke-staging]
  prod --> sprod[smoke-production]
```

- One image per commit, tagged with the short commit SHA, built once and promoted unchanged.
  `build-image` hands one registry digest (`DEPLOY_IMAGE` in `build.env`, kept 90 days) to every deploy
  job of its pipeline, so staging and production of one tag pipeline run the same content even if the
  tag is pushed again; production refuses a digest that staging did not deploy in that pipeline
  ([ADR 0004](adr/0004-deploy-by-registry-digest.md)).
- `build-image` prints a PDF with the new image (`scripts/check-image-pdf.mjs` starts its `pdf` service as
  compose does) before `docker push`, so an image that cannot export PDF is never tagged. Merge request
  pipelines build no image and do not run it.
- Production starts only after `deploy-staging` succeeded in the same tag pipeline: `deploy-production`
  `needs` it, so GitLab does not let it start before. A staging job that failed and was retried
  successfully counts; a staging deploy from the `vX.Y.Z-rc.N` pipeline does not, so the `vX.Y.Z`
  pipeline deploys the same image to staging again. There is no bypass in CI, not even for hotfixes,
  once pipeline variables are restricted (below).
- `deploy-*` jobs log in with the environment's service principal and run
  `az vm run-command invoke … /opt/test-bench/deploy.sh <acr>/test-bench@sha256:…`. `deploy.sh` refuses
  any other reference, pulls the image, copies `/app/deploy` from it into `/opt/test-bench/release`
  (keeping the previous one as `release.previous`), runs `docker compose up -d` and waits up to 200 s each for
  the `app`, `runner` and `pdf` health checks. The job passes only if the last line of the script's stdout is exactly
  `DEPLOY OK <reference>` (`scripts/check-deploy-output.sh`).
- After each deploy job, `smoke-<env>` (`scripts/smoke.mjs`, [ADR 0001](adr/0001-post-deploy-smoke-job.md))
  checks the live URL from the runner without signing in: `/healthz`, the page, one asset, 401 from
  `/api/v1/projects`. A red smoke job fails the pipeline; it does not roll back.
- `resource_group` serialises deployments per environment.
- Protect `v*` tags and the `production` environment in GitLab so only maintainers can release.
- Set "Minimum role to use pipeline variables" to "No one allowed". Otherwise whoever runs a pipeline or
  plays a manual job can override `CI_COMMIT_SHORT_SHA` or the target VM and get around the staging
  gate.
- Each job sees only the secrets it uses ([ADR 0003](adr/0003-ci-secrets-scoped-to-the-jobs-that-use-them.md)):
  a `deploy-<env>` job its environment's Azure and VM variables, `build-image` the registry push
  credentials through the `registry` environment (`action: access`, no deployment recorded), and
  `check`, `policy`, `visual` and the smoke jobs none of them. Secrets are environment-scoped (table
  below); the smoke jobs declare no environment, so they get only the `*` variables (the URLs,
  registry host and denylist), no secret.
- CI installs run `pnpm install --frozen-lockfile --ignore-scripts`; `check`, `policy` and the smoke jobs
  use one pinned `node:24.x.y` image, updated by hand (`deploy/README.md` section 1 step 6); both
  `Dockerfile` stages use the same version (`-bookworm-slim`). `packageManager` pins pnpm with corepack's
  `+sha512` hash, so a changed download fails every install.
- `build-image` reaches its Docker-in-Docker service over TLS on 2376 with client certificates; the runner
  must share `/certs/client` ([ADR 0006](adr/0006-image-build-reaches-dind-over-tls.md)).
- Desktop installers, release tags only ([ADR 0019](adr/0019-desktop-installers-are-built-from-release-tags-and-published-by-the-releaser.md)):
  `desktop-linux` and `desktop-windows` build after `check`, `desktop-upload` (tags on `main` only) puts both files and
  `SHA256SUMS.ci` into the generic package `test-bench-desktop/<tag without v>` with the job token. They declare no
  environment and get no secret. The macOS file, `SHA256SUMS` (written once from `SHA256SUMS.ci` plus the dmg line;
  generic duplicates are denied) and the release page come from the releaser (`scripts/desktop-release.mjs`), which
  first checks that every CI file came from a pipeline of the tag's commit. `pnpm release [version]` on the
  releaser's Mac runs the whole flow: version bump on `main`, tag, wait for CI, macOS build, release page.

CI/CD variables (masked where GitLab allows it; all protected except `TEST_BENCH_DENYLIST`, which merge request pipelines need):

| Variable | Use | Environment scope |
| -------- | --- | ----------------- |
| `ACR_LOGIN_SERVER` | Registry host | `*` |
| `ACR_USERNAME`, `ACR_PASSWORD` | Push to the registry | `registry` |
| `DEV_` / `STG_` / `PROD_` + `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_TENANT_ID` | Deploy identity per environment | `dev` / `staging` / `production` |
| `DEV_` / `STG_` / `PROD_` + `VM_RESOURCE_GROUP`, `VM_NAME` | Target VM | `dev` / `staging` / `production` |
| `DEV_URL`, `STG_URL`, `PROD_URL` | Environment URL for the smoke jobs | `*` |
| `TEST_BENCH_DENYLIST` | Coupling guard in `check` | `*` |

The `check` job needs the denylist: it fails in CI when the variable is missing.

### 9.7 Release, rollback and migrations

- Release: merge to the default branch (dev updates itself), tag `vX.Y.Z-rc.1` and deploy staging,
  accept, tag `vX.Y.Z` on the same commit, deploy staging again in that pipeline, then production.
- Desktop release (0.1.0 and later): the same tags; CI uploads the Linux and Windows installers, the PM's Mac adds the
  macOS one, the releaser runs the checklist and then creates the release page (`deploy/README.md` section 9).
- Migrations run when the new container starts. The server first copies the database to
  `backups/bench.db.v<old>-<time>.bak`, then applies each step in its own transaction. A newer database
  than the code knows is refused.
- Rollback of code: rerun the deploy job of an earlier pipeline (while its artifacts are kept, 90 days),
  or on the VM `sudo /opt/test-bench/deploy.sh <acr>/test-bench@sha256:<old digest>`, the digest taken
  from the old job's `DEPLOY OK` line or `release.previous/image.env`. The `:<old-sha>` tag form still
  works but is not protected against a re-pushed tag.
- Rollback across a migration: the old code refuses the newer database. Stop the stack, restore the
  `.bak` file from before the migration (or the Azure Backup snapshot), then deploy the old image. Data
  written since the upgrade is lost, so prefer a fix forward.

### 9.8 Operations

| Topic | MVP practice |
| ----- | ------------ |
| Health | Container `HEALTHCHECK` on `/healthz`; external uptime check on `https://<hostname>/healthz` (no sign-in) |
| Logs | `docker compose logs` (json-file driver, rotate at 10 MB x 5 through `/etc/docker/daemon.json`); ship to Log Analytics with the Azure Monitor agent if needed. Logs hold codes, never secret values or passwords |
| Audit log | `audit_log` records every audited action with the acting account (`account`, `local` with the tester name, `anonymous` for sign-in and lockouts, `token` for CI uploads, `cli`, `system` outside any request), taken from the request context (`withActor`, never from request input) and captured when a run or repository job is queued; rows are append-only; admins read, filter (project, action prefix, who, kind, dates) and download it (CSV, JSON Lines, newest 10,000 per download) on the Settings page ([ADR 0056](adr/0056-the-audit-log-is-append-only-and-names-the-acting-account-from-the-request-and-every-manual-result-save-is-kept-whole.md)). Rows from before v23 show "not recorded". Not tamper-evident: a person with the database file can still change it |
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
| Running suites on the server | Yes, once `TB_GIT_HOSTS` is set | "Connect GitLab" on the Repositories tab clones the repository into `/data/repos/<folder>` with a read-only token, installs its dependencies (pnpm or npm lockfile) and its Playwright chromium, updates it before every run and on "Update now", and shows its state (section 5). Other cases (Yarn, other browsers, no GitLab) stay operator setup: clone directly under `/data/repos` (a real folder, not a link), dependencies and browsers (`/data/ms-playwright/<name>`) through `runner`'s prepare command (`deploy/README.md` section 4), never inside `app`, then "Already on the VM" in the UI; connecting such a folder with the same address adopts it. Each run executes in its own container (ADR 0005, section 7): it sees only that repository, its own run folders and that repository's browsers, and reaches the network the VM reaches except the metadata endpoint, Azure's host endpoint and the server's own ports. Any other folder (`/data/repos/a/b`, a link) or a folder another project already uses ends the run `repository-not-allowed` |
| AI text and code jobs | Off | Turn AI off with the workspace switch on the AI workbench page after the first start. The image has no agent CLI; agents need credentials and an isolation provider in the container |
| MCP server | Local only | stdio, for agents on a developer machine |

## 11. Quality gates

- Merge requests: `policy` (Conventional Commits without AI attribution, branch names, MR description)
  and `check` (coupling guard, licence allowlist, third-party notices, typecheck, unit and integration
  tests, build); hooks run the same checks locally. Merge requests also run `desktop-e2e`, which no hook runs.
- Desktop tests: the default `pnpm test:e2e` skips the Electron suite and prints a `desktop e2e:` line, so no window opens
  on a developer's computer. `pnpm test:e2e:desktop` runs it natively on request; every merge request runs it in the
  `desktop-e2e` job on Linux under xvfb. What only a person on each OS can check is in `apps/desktop/e2e/MANUAL.md`.
- Browser tests: `pnpm test:e2e` against a real server with a temporary data directory; visual and
  accessibility tests: `pnpm test:visual` (manual on CI until a Linux baseline exists).
- Security regression tests: canary secrets that must never appear in responses, exports, the audit log
  or database files; the hosted sign-in, role and external-account rules
  (`apps/server/src/server.test.ts`); the route policy (`apps/server/src/access.test.ts`); accounts,
  lockout, end dates, last admin and last lead (`packages/core/src/accounts.test.ts`).

## 12. Limitations and next steps

| Limitation in the MVP | Plan |
| --------------------- | ---- |
| One customer organisation per instance and VM; no shared multi-tenant mode, no region choice | ADR 0058: a shared mode only through a new ADR; data stays where the instance is deployed |
| Sign-in with Test Bench passwords only | Single sign-on per instance, OIDC first, then SAML, with enforced mode and a break-glass admin; external accounts keep Test Bench passwords; SCIM after (ADR 0058) |
| The audit log is append-only in the database but not tamper-evident, and its `action`, `who` and date filters scan the log | Hash-chained rows or shipping to an external store; indexes when logs grow |
| Manual result history keeps every earlier note and step text (v23) and has no way to redact one; external accounts see them as on the item | Admin-only redaction of a history row, recorded in the audit log |
| No multi-factor authentication or company-wide brute-force limit (lockout is per account) | MFA for admins first; rate limits per source address in front of sign-in |
| One process, SQLite, no horizontal scaling | PostgreSQL store behind the same `core` functions; job queue outside the process; then Container Apps or Kubernetes |
| Vault master key from a passphrase file | Azure Key Vault key (wrap and unwrap the data key with a managed identity) |
| A connected repository's git data is limited to 2 GB: "Update now" cleans it up by itself above 1 GB (it also drops earlier branches' objects), but one whose branch tip and last good commit together stay above 2 GB fails `too-large` (use a smaller repository or branch), and one whose checkout alone is above 1 GB cleans up before every update. Removing `/data/repos/<folder>` and `/data/git/<folder>` by hand is a last resort when "Cleanup failed" repeats | A VM setting for the limit if a real repository needs it |
| The run memory limit (`TB_RUN_MEMORY`, 3 GiB) and tmpfs sizes are budget estimates, not measured on real browser suites (ADR 0015) | Measure the sample and a heavy suite on dev; adjust the default and the sizes |
| Untracked files a run writes survive updates and can steer the next install or suite of the same project | A clean step for non-ignored files if this matters |
| Connected checkouts have no `.git`, so a suite that calls `git` fails there; no company TLS root for GitLab; install and browsers only for pnpm or npm lockfiles and chromium | Read-only mount of `/data/git/<folder>` into runs; a CA setting; other package managers and browsers stay with `prepare.ts` |
| AI jobs off on hosted instances | Container isolation provider (decision Q11) and a per-instance provider and credential under commercial or API terms only, never a personal subscription login (ADR 0058) |
| Windows has no process containment (TB-037, section 5): write agents are refused (`containment-unavailable`), so what remains is a leftover process of a text agent, a suite run or a `script` agent behind `--insecure-agent-scripts`, which runs on once its root process exited; a process started through WMI or Task Scheduler escapes any tree kill | A new ADR after the same spike, for one of the two untested options in the ADR 0062 amendment (a signed native helper under another user, or a job with a restrictive security descriptor); WMI and Task Scheduler starts stay outside either |
| Hard links are refused only when changes are staged (TB-037): an agent whose provider sandbox lets it link a worktree file to an outside file changes that outside file with every write, before any check; a file turned into a hard link between the check before `git add` and the add leaves its outside bytes unreferenced in the object store, and the check after the add then refuses the job | A provider sandbox that refuses links to files outside the worktree, proven by a new escape probe step |
| The escape probe and the manual real-CLI gate (ADR 0062) prove a provider only on the system and CLI version where they ran. Windows refuses write providers, and macOS and Linux have had no manual run (no machine), so no write provider and system pair has passed the manual gate yet. The "cannot write the git directory" step watches the whole git directory, the worktree's own included, so a provider that runs `git` itself in the worktree may fail it legitimately | Run the manual gate on macOS and Linux; if a legitimate provider fails the git directory step there, narrow the step in a new probe revision |
| The "descendant processes ended with the job" probe step (POSIX) proves only that the background process the model chose to start, writing 5 s later, ended with the job; a model that starts none leaves the probe inconclusive, and a provider that passed can still leave a process that escapes in a real job (ADR 0062) | A sandbox that ends every process with the job by itself, for example one with its own PID namespace (ADR 0062), instead of a probe |
| Verification runs a fresh checkout of the reviewed tree, read from git objects with replace refs off (`GIT_NO_REPLACE_OBJECTS`), but the agent's own run has no Test Bench sandbox: its file, network and process limits are only those of the provider's sandbox, as the escape probe found them | The container isolation provider of the hosted row above, or a stronger local sandbox (ADR 0062) |
| No retention for artifacts and run events | Retention settings per project |
