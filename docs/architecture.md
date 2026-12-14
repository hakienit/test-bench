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
| `apps/desktop` | Electron shell: starts the server on the bundled Node over an IPC channel, launcher page (starting, passphrase, error), dashboard window, quit confirmation, Updates window (check of the GitHub releases repository, download, SHA-256 check, start of the installer on Windows and Linux), on macOS an update banner in the dashboard window and the in-place replace of the app by a helper outside the bundle (ADR 0081), OS notifications and the unread badge on the app icon (TB-047) | Imports no `@test-bench/*` package; the dashboard has no Node, no preload, no other origin (ADR 0016); the update check runs in the main process, only the Updates, launcher and banner pages have a bridge (ADR 0020, feed and token rules ADR 0080, macOS install and banner ADR 0081) |

### Server request pipeline

1. `guard` (`apps/server/src/http.ts`): the `Host` header must be the loopback address or the configured
   public host; the `Origin` header must be the instance's own origin for every write;
   `Sec-Fetch-Site` must be same-origin. This blocks DNS rebinding and cross-site requests.
2. `GET /healthz`: answers `{"status":"ok"}` after one database query. No sign-in.
3. `POST /api/v1/ingest`, `POST /api/v1/ingest/load`, `POST /api/v1/ingest/findings` and
   `POST /api/v1/ingest/accessibility` with `Authorization: Bearer tbi_…`: CI upload of results, of a load-test
   summary, of a SARIF file (TB-081) or of an accessibility result (TB-080), checked against hashed project tokens.
   These are the only POSTs that may come without an `Origin` header; a present `Origin` must still be the
   instance's own (`403 same-origin-required`), and the `Host` check applies as everywhere. A POST to any of them without a bearer, or with a malformed one, reaches the handler
   and answers `401 token-invalid` before anything is read or written (TB-083c).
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
| `evidence/a11y/<projectId>/` | Accessibility criterion evidence files (TB-080b), named by evidence id; the folder goes with its project |
| `worktrees/<jobId>/` | Git worktrees of AI code jobs; `worktrees/<id8>-verify-<8 hex>/` a verification run's fresh checkout of the reviewed tree (removed on reject, commit, rework and start-up); `worktrees/.tb-checkout-*`, `.tb-diff-*` short-lived index scratch |
| `tmp/<runId>/`, `tmp/<jobId>/` | Scratch files of a run or a repository job (owner-only secret files), removed afterwards |

Hosted default: `/data/test-bench` in the container, bind-mounted from `/srv/test-bench/data` on the VM.
Beside it on the same volume: `/data/repos/<folder>` (repository checkouts), `/data/git/<folder>` (git
directories of repositories connected to GitLab, ADR 0007; never edited by hand) and
`/data/ms-playwright/<folder>` (each repository's browsers).

### Schema

The schema is versioned with `PRAGMA user_version` (`packages/core/src/db.ts`, 39 steps). Each step runs
under `BEGIN IMMEDIATE` and is skipped if another process already applied it. `projects`, `users` and
`roles` carry a `workspace_id` (default `local`); every other table hangs off a project, so a later
multi-workspace mode can partition data from there. A hosted instance serves one customer organisation, so the
column stays `local` and new tables do not add it ([ADR 0058](adr/0058-a-hosted-instance-serves-one-customer-organisation-and-its-sign-in-federates-oidc-first-then-saml.md)).

| Area | Tables |
| ---- | ------ |
| Projects | `projects`, `environments`, `repositories`, `repo_remotes`, `trackers`, `ingest_tokens`, `secrets`, `repository_git` (hosted GitLab connection, clone and update state, v9), `repository_folders` (owner of each hosted folder, v9), `repository_clones` (local SSH clone state, v12), `repository_setups` (local dependency setup state per repository, v43) |
| Automation | `suites`, `runs`, `results`, `run_events` (newest 1,000 per run), `quarantine`, `gate_rules` (versions per project) and `gate_overrides` (one per run, with the evaluation it overrode; v24, both refuse UPDATE), `load_scenarios` (v33: one row per scenario of an imported load-test summary), `schedules` and `schedule_occurrences` (v34, local mode), `run_keys` (v35: one row per CI run key of a project), `accessibility_scans` (v38: one row per run and stored page URL of an imported accessibility result) |
| Test management | `cases`, `case_versions`, `requirements`, `documents` (v20), `case_requirements`, `plans` (v25: scope, environment id and saved name, start and end day, pinned gate rule version, edit counter; v26: `revision_of`), `plan_baselines` and `plan_baseline_items` (v26, append-only), `plan_decisions` (v27, append-only), `run_metrics` (v28: one row per Lighthouse run and URL), `cycles`, `cycle_items`, `defects`, `flows`, `flow_requirements` and `case_flow_links` (v30), `a11y_results` (v39, append-only) and `a11y_evidence` (v39), with the pinned target in `projects.a11y_target` (v39) |
| Evidence | `artifacts` (v14: one row per file a run, a capture or a tester left, its path relative to the data directory; `runs.evidence` marks a run's files registered; v29: `sha256`; v32: `baseline_path`, `accepted_at`, `accepted_by`), `artifact_defects` (v29) |
| Security (v36) | `findings` (one row per project and SARIF identity; v37: `risk_keys`), `finding_history` (one row per status change), `finding_requirements` (v37) |
| AI | `agent_jobs`, `agent_events`, `case_proposals` (v21) |
| Accounts (hosted, v8) | `users`, `sessions`, `roles`, `project_members` |
| Notifications (local, v31) | `notifications` (meta key `notifications.muted` holds the muted kinds; `notifications.desktop`, TB-047 with no migration, turns the desktop app's OS notices and badge off only when it holds exactly `"false"`, and is on when absent) |
| System | `meta` (vault salt, wrapped data key, settings), `audit_log` (v23: `actor_kind`, `actor_id`, `actor_name`, `project_id`; triggers refuse UPDATE and DELETE with `audit-append-only`; v33: partial index `audit_log_load_import`) |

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
creates `notifications`, written in local mode only: one row per end of a run, a clone or update, an AI job, a
shared-folder sync, the nights one scheduler check missed (TB-078b) or a quarantine entry near its end (TB-083b), with its kind, project (deleted with it), object type and id, the text, `created_at` and
`read_at`, and no recipient (the computer is the user). A unique `event_key` makes a repeated end a no-op (a run
merged from CI shards keys each notice by its upload count, see "Notifications (local mode)"), and
`AUTOINCREMENT` ids never come back after a delete. Right after each insert, rows older than 30 days are deleted and
then only the newest 200 kept. The muted kinds are the meta key `notifications.muted`; a muted kind stores nothing. No
existing row changes.

Migration 32 (TB-059c, [ADR 0064](adr/0064-accepting-a-visual-baseline-records-the-decision-on-the-artifact-and-downloads-a-zip-test-bench-writes-into-no-repository.md))
adds three nullable `artifacts` columns: `baseline_path` (a visual-diff group's baseline file, repository-relative
with `/` separators, set at registration on every row of the group; null when not recorded), and `accepted_at` and
`accepted_by` (the actor's name), set once on the `actual` row whose image was accepted as the new baseline. The
partial index `artifacts_baseline` (project, baseline path, only rows with `accepted_at` set) serves the stale check
at accept and the gallery's review filter. No row is rewritten and nothing is backfilled.

Migration 33 (TB-082, [ADR 0066](adr/0066-load-test-summaries-are-imported-once-per-finished-run-and-their-thresholds-are-an-optional-gate-rule-key.md))
creates `load_scenarios`: one row per scenario of a run's imported load-test summary, keyed by run and the scenario's
place in the file (`seq`), with project, suite (nullable; null for runs without a suite), name, the six bounded
numbers (null when the file gave none or an invalid one), the thresholds as JSON `[{name, ok}]` after redaction, their
count, the breached count and `imported_at`. The run's, the project's and the suite's deletion removes the rows; a
suite's deletion keeps its runs (`ON DELETE SET NULL` on `runs.suite_id`) but not their summaries. The index
`load_scenarios_name` (project, name) serves the trend read, `load_scenarios_suite` the suite cascade. The same step
adds the partial index `audit_log_load_import` (`target`, only rows with action `load.import`): the import's audit
row is append-only, so it keeps a run whose rows went with its suite from taking a second summary. No existing row
changes.

Migration 34 (TB-078, [ADR 0065](adr/0065-scheduled-runs-are-a-timer-in-the-local-server-and-a-production-schedule-keeps-a-confirmation-that-database-triggers-void.md))
creates two tables, written in local mode only. `schedules` holds at most one row per suite (primary key, deleted with
the suite): `enabled`, `time` (`HH:MM`, the computer's local time), `target` (a target id of the suite, which may have
been removed since), `saved_at` and `confirmed_environment_id`, the stored production confirmation (`ON DELETE SET
NULL`, so deleting the environment clears it; partial index on non-null values). `schedule_occurrences` holds one row
per suite and local date (primary key, deleted with the suite): `due_at`, `run_id` (the queued run, set to null when
the run is deleted) or `missed` (the reason), and `created_at`; a row with neither is a date claimed whose outcome was
never written. The index on `due_at` serves the window read and the prune. Two triggers void a stored confirmation:
`schedules_void_on_suite_environment` when a suite's `environment_id` changes, and `schedules_void_on_environment`
when an environment's `production` goes from 1 to 0 or its `base_url` or `allowed_origins` change. Their `WHEN`
clauses keep a save that rewrites the same values from voiding. A later step that rebuilds `suites` or
`environments` must recreate both triggers. No existing row changes.

Migration 35 (TB-083c, [ADR 0067](adr/0067-uploads-with-one-run-key-merge-into-one-ingested-run-of-the-tokens-project-and-a-judged-run-takes-no-more.md))
creates `run_keys`, written in local and hosted mode alike by an upload that names `runKey` (see "CI ingest"): primary
key (`project_id`, `run_key`), `run_id` (unique, so one key per run and an index for the reads by run), `created_at`
(the first upload, which opens the 24-hour window) and `uploads` (the count so far). The project's and the run's
deletion remove the row; a run deleted while its key is open frees the key, and the next upload with it opens a new
run. Runs made before the step, native runs and runs uploaded without a key have no row, so they never take a merge.
No existing row changes.

Migration 36 (TB-081, [ADR 0068](adr/0068-security-findings-are-one-row-per-sarif-identity-hash-in-the-project-and-ci-sends-them-on-a-third-token-path.md))
creates `findings`, written in local and hosted mode alike by a SARIF import (see section 7, "Security findings"): one
row per project and `identity` (unique pair; the lower-case hex SHA-256 of the tool, the rule id and the first
fingerprint, or of the tool, rule id, path and message; the raw fingerprint is never kept), the display text cleaned,
redacted and cut (`tool` 80, `rule_id` 200, `title` and `message` 1,000, `path` 500 characters), `line`, `severity`,
the stored `status` and its `accepted_until`, `owner`, `due` (`YYYY-MM-DD`), `first_seen`, `last_seen` and `version`
(optimistic writes). Status and severity are checked in code. An accepted risk whose end has passed reads as `open`
through one SQL expression (`effectiveStatusSql`); nothing writes it back. `finding_history` holds one row per status
change (`AUTOINCREMENT` id, indexed by finding and id): event `status` or `reopened`, from, to, reason, accepted-risk
end and the actor's kind, id and name. The project's deletion removes both; a finding is never deleted on its own.
No existing row changes.

Migration 37 (TB-081b, [ADR 0069](adr/0069-the-open-high-findings-gate-rule-counts-the-projects-live-register-on-every-finished-run.md))
adds `findings.risk_keys` (a JSON list of free-text keys as on cases, default `[]`) and creates `finding_requirements`
(finding and requirement, keyed by the pair, indexed by requirement). Deleting the finding or the requirement removes
the link; a deleted requirement leaves its findings in place. Only a person's `PATCH findings/:id` writes either; an
upload never does. No existing row changes; every finding starts with no link.

Migration 38 (TB-080, [ADR 0070](adr/0070-accessibility-scans-are-stored-per-run-and-url-replaced-on-re-import-and-new-serious-violations-are-an-optional-gate-rule-key.md))
creates `accessibility_scans`, written in local and hosted mode alike by an accessibility result import (section 7,
"Accessibility scans"): primary key (`run_id`, `url`), the URL in its stored, cleaned and redacted form; the violated
rules counted by impact (`critical`, `serious`, `moderate`, `minor`, `not_rated`), `elements` (the sum of the
violations' element counts), `violations` (a JSON list of `{id, impact, nodes}`, the rule id redacted, `nodes` a
count) and `imported_at`. Nothing else of the file is kept. The run is the only foreign key (`ON DELETE CASCADE`), so
deleting a run or a project removes its scans, while deleting a suite keeps them: `runs.suite_id` becomes null and the
run joins the no-suite group (unlike `load_scenarios`, which go with the suite). A re-import of a URL replaces its row.
No suite, project or environment column is copied: the group is read from `runs` at each read. No existing row
changes.

Migration 39 (TB-080b, [ADR 0071](adr/0071-accessibility-targets-are-a-shipped-catalogue-results-are-append-only-per-target-and-the-conformance-report-is-built-on-request.md))
adds `projects.a11y_target` (a catalogue id from `packages/core/src/a11y-catalogue.ts`; null, or an id the catalogue
no longer has, reads as no target) and creates two tables indexed by project, target and criterion, both removed with
the project (the server also removes the project's `evidence/a11y` folder). `a11y_results` holds one row per saved result (`AUTOINCREMENT` id, value, note, time, the actor's kind, id
and name); a trigger refuses updates, the newest row of a criterion is its current value, and rows of a target that is
no longer pinned stay stored and unshown. `a11y_evidence` holds one row per criterion file (cleaned name, sniffed type,
size, SHA-256, path, time, uploader); the file is `evidence/a11y/<project id>/<evidence id>.<ext>`. The catalogue
itself is code, never rows. No existing row changes.

Migration 40 (TB-055a, [ADR 0072](adr/0072-a-workbook-source-is-read-through-a-private-copy-in-the-import-worker-and-previewed-in-memory-by-case-key.md))
creates `workbook_sources`, at most one row per project (primary key `project_id`, `ON DELETE CASCADE`), written in
local mode only. A row holds the real path of the workbook file, the chosen sheet (null until a mapping is saved), the
header row (1 to 50), the steps layout (`one-cell` or `row-per-step`), the mapping as JSON (case field to header text)
and the value map as JSON (workbook word to Test Bench value for category, priority and status). Removing the source
deletes the row; cases are never touched. No existing row changes.

Migration 41 (TB-055b, [ADR 0073](adr/0073-a-workbook-apply-links-each-case-by-id-to-the-row-hash-and-case-version-it-wrote-and-a-later-version-means-edited-here.md))
creates `workbook_links`, one row per case that a workbook apply created, updated or matched (primary key `case_id`,
`ON DELETE CASCADE` to `cases`; `project_id` to `workbook_sources` with `ON DELETE CASCADE`, indexed). A row holds the
preview hash of the row's mapped content and the case version after that apply. Removing the source, the case or the
project removes its links; changing the path keeps them (`setWorkbookPath` is an upsert, never `INSERT OR REPLACE`). No
existing row changes, so every case starts unlinked. Written in local mode only.

Migration 42 (TB-054a, [ADR 0074](adr/0074-an-environment-test-account-is-a-sign-in-recipe-naming-two-of-its-secrets-and-test-bench-signs-in-with-playwright-core-over-a-pipe.md))
creates `environment_test_accounts` (primary key `environment_id`, `ON DELETE CASCADE` to `environments`; the sign-in
path, four selectors, the names of two secrets of that environment, never a value; `confirmed_at`, the time a person
confirmed the environment holds no real personal data) and `project_ai_budgets` (primary key `project_id`, cascade; the
ceiling in USD). The trigger `environment_test_accounts_void` clears `confirmed_at` when the environment's `production`,
`base_url` or `allowed_origins` change. No existing row changes; no ceiling stored means 50. Local mode writes the
account; the ceiling is written wherever `settings.manage` applies.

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
server-restarted` and queued runs are cancelled. A sign-in check's browser (TB-054a) is found after a crash by the token of its run folder, on Windows too (see "Environment test account and sign-in check").

On a hosted instance the runner child is not a child of the server: the server sends the command to the
`runner` service, which runs it in a fresh container for that run and streams its output back
([ADR 0005](adr/0005-hosted-runs-in-a-container-per-run.md)). Cancel, timeout and a server restart stop and
remove that container. Without the `runner` service a hosted run ends `error / runner-unavailable`; when the
container cannot confine itself, `error / confinement-failed`. A run container has a memory limit, swap included, of
`TB_RUN_MEMORY` (default 3 GiB, at least 1 GiB) and sized tmpfs (`/tmp` 1 GiB, `/home/node` 256 MiB, `/run` 16 MiB); a
run that exits non-zero after Docker reports a memory kill ends `error / out-of-memory` with no results
([ADR 0015](adr/0015-hosted-run-containers-have-a-memory-limit-and-sized-tmpfs.md)).

### Scheduled runs (local mode)

A suite can run once a day at a set local time while Test Bench is open (TB-078,
[ADR 0065](adr/0065-scheduled-runs-are-a-timer-in-the-local-server-and-a-production-schedule-keeps-a-confirmation-that-database-triggers-void.md)).
The schedule is set in the "Edit suite" dialog of an existing suite: "Run every day", the time and, for a suite with
more than one target, the scope. `GET` and `PUT suites/:id/schedule` read and save it.

- Timer. `main.ts` creates a `Scheduler` (`apps/server/src/scheduler.ts`) only without `--public-origin` and starts it
  in the `listen` callback: one check at once, then one every 30 s on an `unref`'d timer. Shutdown stops it before the
  runs stop, for good. Hosted instances, the CLI and the MCP server have no scheduler. A check is synchronous, never
  throws, and runs as the actor `system`. Before any schedule work, each check calls `notifyQuarantineExpiring`
  (TB-083b, see "Notifications (local mode)"); it comes first so a failed schedule read, which ends the check early,
  cannot skip it, and it swallows its own failure. Time comes from `Intl.DateTimeFormat` with the system time zone read at each
  check, never from `TZ`.
- Due dates. A date's due instant is the first instant whose local wall time on that date is at or after the set
  time: exactly that time on a normal day, the first of a repeated hour, the end of a skipped hour. Per enabled
  schedule, in suite creation order, a check looks at the local dates from today back 7 days whose due instant lies
  after `saved_at` and not after now, keeps the 7 latest, and skips any date that already has a row. Every save sets
  `saved_at`, so nothing due before a save is run or missed.
- One occurrence per suite and local date. The check first claims the date (an insert that does nothing when the date
  has a row), then starts it, then writes the outcome onto the claim. So a date never starts twice: not on a second
  check, a restart, a clock set back or a repeated hour. A date seen within 120 s of its due instant is on time; a later
  one is recorded missed `app-not-running` and never run late. An on-time date is missed with the first reason that
  applies: `target-missing` (the scope left the suite), `production-confirmation-needed` (no valid stored
  confirmation), `suite-busy` (a run of the suite is queued or running), then the refusals of `enqueue`: `queue-full`,
  `repository-not-ready`, and `production-confirmation-required` read as `production-confirmation-needed`. Any other
  failure is `start-failed`, with only the line `scheduler: start-failed` on stderr; one suite's failure never stops
  the others. Writing a row deletes rows due more than 30 days ago and missed rows due more than a day ahead (left by a
  clock that jumped forward). A claim whose outcome could not be written stays: that date never starts again and
  shows neither a run nor a missed reason.
- The start is one more `RunManager.enqueue` call, so every ADR 0034 check holds. It passes the suite and the target,
  no options, worktree, environment or case filter, and `scheduled: true`; the run's label is the default one with
  ` · scheduled`. `confirmProduction` is passed only from the stored confirmation, and only while it is valid. The run's
  `run.start` audit row adds `scheduled: true` (and `production: true` on production), actor `system`. At the run's
  turn, a scheduled run whose environment is production checks the stored confirmation again and ends `error /
  production-confirmation-required` if it no longer holds. Queued runs do not survive a restart; the occurrence row
  does, so the date is not started again.
- Production. Switching a schedule on for a suite whose environment is production needs a confirmation: the person
  types the environment's name and the client sends its id as `confirmProduction`. A wrong id answers 409
  `production-confirmation-required` and stores nothing. A save with no id keeps a stored confirmation that is still
  valid, and answers the same 409 when there is none. The stored confirmation is valid while it names the suite's current environment and that environment is
  still production. It is voided by the migration's triggers (re-pointing the suite, the production mark going from 1
  to 0, a change of base URL or allowed origins) and by deleting the environment; setting the mark again does not
  revive it, only a new save with the id does. A save that switches the schedule off with no id stores none. On a
  non-production environment none is stored.
- Answer. `SuiteSchedule` is `{suiteId, enabled, time, target, confirmed, savedAt, nextRunAt, missed}`: `confirmed`
  is the validity now, `nextRunAt` the next due instant after both now and `saved_at` whose date has no row (null when
  off), `missed` the 7 latest missed dates with reason, newest first. `PUT` validates `enabled`, `time`
  (`^([01][0-9]|2[0-3]):[0-5][0-9]$`), `target` (absent: the current one while the suite has it, else the suite's
  first) and `confirmProduction` (1 to 100 characters) in that order, with `400 invalid {field}`, then the 409, all
  before any write, and writes the row and the audit row `schedule.update` (`projectId`, suite name, time, enabled,
  target, `confirmed`) in one transaction. Hosted instances answer 404 to every account.
- Missed-night notice (TB-078b). After the loop of a check, still as `system`, the scheduler calls
  `notifyScheduleMissed` once per suite that has at least one night this check settled as missed (any of the reasons
  above), in suite order; see "Notifications (local mode)" for the text, key and link. Launch, claim, settle and the
  reason order are unchanged by it.
- Overview signals (TB-078b). `GET projects/:id/dashboard` (rule `view`, unchanged) carries an optional `schedule` key,
  built by core's `scheduleSignals` and merged into the answer by the route. It is present only in local mode (no
  account on the request) and only when the project has at least one enabled schedule; hosted instances never read the
  schedule tables, and a project with none, or only disabled ones, gets the answer as before. No new route, request or
  migration. Dates and times are in the computer's zone. The value is `{ next, items }`:
  - `next`: the earliest `nextRunAt` of the project's enabled schedules (a tie goes to the older suite), with the
    suite, the instant, its local date and `HH:MM`, and `day` (`today`, `tomorrow` or null). It names the next due
    night even when that night will be missed for a known reason; the reason shows the morning after.
  - `items`, per suite with an enabled schedule in creation order, a missed item before a stale one. A `missed` item
    exists when the suite's latest occurrence row (by date) is a missed one: any later row (a queued run, an unsettled
    claim, a run since deleted) hides it. It carries the date, the local `HH:MM` of the due instant and the reason. A
    `stale` item exists when 48 h or more (inclusive) have passed since the later of the suite's last `passed` or
    `failed` run (any source, a re-run of selected cases and an ingested result included; `finished_at`, else
    `created_at`) and the time the schedule was saved; it carries `days` (whole days, at least 2) and `since`. Runs that
    ended `error` or `cancelled` do not count, and a suite with no schedule or a disabled one gets no item.
  - The Overview (`apps/web/src/pages/overview.tsx`) shows `Next run: <suite>, tomorrow at 02:00` (or `on 2 Dec`) as a
    line after the catalog filter, and the items as a separate list "Scheduled runs" at the top of "Needs attention",
    above the case list and never inside `attention.items`: "<suite>: scheduled run missed at 02:00 on 29 Nov (app
    was not running)" or "<suite>: no result for 2 days", each a link to Run suites, where "Edit suite" holds the
    schedule, with a "Schedule" badge. The panel's count adds both lists, and the empty text shows only when both are
    empty.
  - Deep link. A notice's link `#/overview?project=<id>` makes the Overview choose that project, once per value of the
    query, and only when the id is in the project list the page loaded; an unknown id does nothing, and a later pick in
    the project switcher is not overridden. The page never rewrites the address, because the desktop shell marks the
    notice read only while the hash still equals the link.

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

### Load-test summaries

Test Bench starts no load test. A team converts its load tool's export into one documented JSON shape and attaches it
to a finished Test Bench run (TB-082,
[ADR 0066](adr/0066-load-test-summaries-are-imported-once-per-finished-run-and-their-thresholds-are-an-optional-gate-rule-key.md)):
`{"format": "test-bench-load-summary", "version": 1, "scenarios": [...]}`, each scenario a `name`, the optional
numbers `requests`, `errorRate`, `avgMs`, `p95Ms`, `p99Ms`, `requestsPerSecond`, and optional `thresholds`
`[{name, ok}]`. `ok` is the tool's verdict; Test Bench holds no threshold logic.

- Paths. `POST runs/:id/load` from the run page (`runs.start`), or CI with the project's upload token:
  `POST /api/v1/ingest/load?runId=<run id>` with `Authorization: Bearer tbi_…`. The token decides the project and is
  the audit actor; the run id must be the token's project's: a missing, malformed, unknown or other project's run id,
  and a run deleted while the body streams in, all answer the identical `400 unknown {runId}`, so another project's
  run ids are never confirmed. A missing, malformed or unknown token is `401 token-invalid` (a missing one answered
  `403 same-origin-required` before TB-083c). The token answer is
  `{id, scenarios, thresholds, breached}` for this run only; the page route answers the panel. Both answer 201.
- Order. The run must exist, be `passed` or `failed` (`409 run-not-finished`) and never have had a summary (`409
  already-imported`), before the body is read. The body is `application/octet-stream` (`415 binary-required`) of at
  most 1 MiB (`413 body-too-large`, from Content-Length and while streaming). The parser (`parseLoadSummary`,
  `packages/core/src/load.ts`, in the server process) decodes strict UTF-8 (a leading BOM dropped), parses JSON in a
  try/catch, and reads only the listed own properties at every level, so `__proto__`, `constructor` and unknown keys
  have no effect and nothing else is kept. It needs the format marker and version 1, 1 to 20 scenarios with names of
  1 to 80 characters after trimming, unique in the file, and 0 to 20 thresholds per scenario with names of 1 to 120
  characters and a boolean `ok`. Names with control, format, surrogate, private-use, unassigned, separator or
  default-ignorable characters are refused. Every refusal is `400 summary-invalid {summary}`. A number that is absent,
  not finite, negative or out of range is null for that metric only: `requests` a safe integer, `errorRate` 0 to 1 at
  4 decimals, the three times 0 to 3,600,000 ms rounded to whole ms, `requestsPerSecond` 0 to 10,000,000 at 1 decimal.
- Secrets. Only then are the secrets decrypted: the project-scope ones and those of the run's environment key, each
  scope resolved on its own (at most two `secret.resolve` audit rows, none without secrets). Every scenario and
  threshold name is redacted with them (`[redacted]`, ADR 0044); values under 4 characters are not masked.
- Write. One transaction checks the run again, inserts the rows in file order and writes the audit row `load.import`
  (`projectId`, `runId`, scenario count; no name). A summary is never replaced: the once-per-run rule is the table's
  primary key (a concurrent second import answers 409, never a 500 or mixed rows) and the append-only `load.import`
  row, so a run whose summary went with its deleted suite still answers `already-imported`. Such a run shows an empty
  panel and gets no load check. An import changes no run status, result or total.
- Panel. `GET runs/:id/load` (`view`; `{"scenarios": []}` for a run without a summary) gives, per scenario of the run
  in file order, its thresholds and the newest 20 rows of the same name in the project up to this run (ordered by
  `created_at`, `rowid`; a name repeated after redaction is kept apart by its occurrence). Each row has the run's
  environment name, the values, the breached and total threshold counts, and the previous row of the same environment
  key (ADR 0055) found among the newest 500 rows of that name; an older one reads as none. A drop is p95 worse by more
  than 20% and at least 50 ms, an error rate higher by more than 0.01, or requests per second lower by more than 20%;
  a null on either side is never a drop. The run page shows a "Load test" panel once the run is no longer queued or running: one labelled table
  per scenario, the thresholds as "Breached" or "OK", drops as text, and a p95 line with a text label. "Import load
  summary" shows to members with `runs.start` on passed or failed runs; the client refuses a file over 1 MiB, and an
  import reloads the gate. The values hold no person name, so external accounts read the same body.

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
and `BatchMode=yes`, so no call waits for input. A clone that ends `cloned` is set up next, in the same queue entry,
while automatic setup is on (see "Repository setup (local)" below). Deleting the repository keeps the folder. Audit:
`repository.clone` with the outcome.

The clone then follows the repository's default branch by fast-forward only (TB-043, amendment of ADR 0022): at
server start and in the turn of each run of a suite that uses it, through one queue per repository shared with the
clone. The update reads the branch and the tracked changes first and skips (`update-skipped`: `local-changes`,
`other-branch`, `not-fast-forward`) or fails (`update-failed`: an SSH reason, `git-not-found`, `ssh-not-found`,
`folder-missing`, `timeout`, `interrupted`, `update-failed`) without touching the folder; otherwise `git fetch` from
the stored address and `git merge --ff-only` end `up-to-date`. The run starts on what is on disk either way and
records the commit, branch and any reason in `runs.code` (`local`: host, branch, default branch). A fast-forward that
changed a root lockfile (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `bun.lock`, `bun.lockb`) is followed by a
setup in the same queue entry while automatic setup is on; in a run's turn the run shows phase `installing` meanwhile and
goes on whatever the outcome, with a failure in `runs.code.dependenciesReason`. Audit: `repository.update` with the
outcome. Hand-made folders start no git process. The server's status reply to the desktop shell counts this local git
work, setups included, and reports a running merge: the quit dialog lists it, and the shell waits for a merge (up to its
5-minute limit plus 30 seconds) instead of killing it after 45 seconds (TB-044). An AI write job on a repository with
local git work is refused `409 repository-busy`, and a setup while an AI job of the repository runs is refused the same.
Stop timing (TB-084): the server writes `[shutdown] <stage> <n> ms` to stderr for `begin`, `runs`, `agents`, `signin`,
`closed` and `exit` (`n` counts milliseconds since the shutdown began; `signin` only when a sign-in check was running,
TB-054a), and the shell writes `[stop] ended|killed <n> ms` when a
stop ends. The shell forwards only whole `[shutdown]` lines of that exact shape and a known stage name from the server's stderr to its own, so
a path or a stack never leaves the server's tail. `killed` is the 45-second fallback; `ended` without a
`[shutdown] exit` line means the last lines were lost on a fast quit, not a hang. Nothing else about the stop changes.

### Repository setup (local)
Local mode only (TB-095, [ADR 0085](adr/0085-local-repositories-are-set-up-with-the-users-own-package-manager-without-install-scripts-unless-the-user-confirms.md));
hosted instances answer 404 on its routes. Setting up a repository installs its dependencies from the root lockfile
with pnpm (`corepack pnpm` when only corepack is found) or npm; the tool lookup and the child's PATH keep only absolute
entries. Without the user's consent: `pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile` or
`npm ci --git=<absolute git> --allow-git=none --node-options= --ignore-scripts`. **Run install scripts** (`scripts: true`,
after a confirm, for that one setup) runs `pnpm install --frozen-lockfile` or `npm ci --git=<absolute git>`, then, when
`<root>/node_modules/@playwright/test/cli.js` exists, Playwright chromium into the user's default browser cache (a
failure is the warning `browsers-failed`). Without consent the browser step does not run and the setup ends `installed`
with the warning `browsers-skipped`. It runs automatically only for a clone Test Bench made (after the clone; after an
update whose diff, read while the row is still `updating`, changed a lockfile) while the `repositories.autoSetup` meta
switch is on (Settings, "This computer"; default on); with the switch off, such an update removes the setup row so the
state reads `none`. **Set up** works on every local repository with an absolute folder. It is an entry of the
repository's local queue (busy, cancel, quit dialog), one process at a time without a shell, stdin closed, its own
process group, 10 minutes each, environment `safeEnvironment()` plus six fixed variables (`CI`,
`COREPACK_ENABLE_DOWNLOAD_PROMPT`, `COREPACK_ENV_FILE`, `NO_COLOR`, `npm_config_update_notifier`,
`npm_config_manage_package_manager_versions`; values in ADR 0085). State lives in `repository_setups` (no row: `none`):
`setting-up`, `installed` (with `scripts` and an optional `browsers-failed` or `browsers-skipped` warning), `failed`,
`manual`, `cancelled`; a cancel after HEAD moved ends `cancelled` or `failed`, not `installed`. A failure or warning keeps
the last 50 redacted output lines. A stop mid-setup ends `failed: interrupted` at the next start and does not run again
by itself. Test Bench leaves `node_modules` to the package manager (`npm ci` empties it first, so a failed one leaves the
repository unable to run until it is set up again; the run page says so). Residual risks are listed in ADR 0085. Audit:
`repository.setup` with the outcome.

### Environment test account and sign-in check (local mode)

An environment of a project can hold a test account for AI-written browser tests (TB-054a,
[ADR 0074](adr/0074-an-environment-test-account-is-a-sign-in-recipe-naming-two-of-its-secrets-and-test-bench-signs-in-with-playwright-core-over-a-pipe.md)):
a sign-in recipe (path, four selectors) that names two `env` secrets of that environment, plus the person's
confirmation that the environment holds no real personal data. Never on production. Hosted instances answer 404.

- Flow. `POST environments/:id/test-account/check` (`settings.manage`, handler `localOnly`) refuses in this order:
  `404 not-found`, `409 test-account-missing`, `409 production-blocked-for-ai`, `409 confirmation-required` (the trigger
  cleared the confirmation), `400 secret-missing {field}`, `409 check-running` (one check at once on the server),
  `409 browser-missing` (no Chrome, Edge, Chromium or Brave). It then makes the run folder, signs in with the browser
  (phase one), saves the state, closes that browser, opens a fresh one from the saved state only and waits for the
  signed-in marker (phase two, criterion 19). The answer is `{signedIn: true}` or `{signedIn: false, code, field?}`;
  codes: `environment-unreachable`, `origin-blocked`, `field-not-found` (with the field), `marker-not-found`,
  `state-not-accepted`, `timeout` (90 s in all; 30 s per navigation, 10 s per field, 20 s for the marker),
  `browser-failed`. The audit row `environment.sign-in-check` holds the environment, `signedIn` and the code. No URL,
  page text, Playwright message, cookie or secret value reaches the answer, the audit or stderr.
- Run folder. `<dataDir>/sign-in/<token>/` (token: 16 random hex characters; the folder 0700, the `sign-in` folder 0700;
  on Windows the data directory's owner-only ACL is inherited) holds the two profiles, `state.json` (0600) and the
  artifacts folder. It is made before the first launch and removed only after both browsers are gone: on every ending
  the browsers are closed (bounded, 10 s each), what may still live is killed by token, and the folder is removed with
  retries (5, 0.3 s apart, for `EBUSY` and `EPERM`). A folder that cannot be removed stays, with the stderr line
  `sign-in: leftover run folder kept <token>`.
- Sweep before listen. In local mode `main.ts` awaits `sweepSignIn` before `listen`, so no check can start first. A
  leftover `<dataDir>/sign-in/<token>/` is the witness of a crash. Names that are not 16 lower-case hex characters are
  skipped and never reach a command. With at least one token, the server lists processes whose command line holds a
  token (`ps -A -ww -o pid= -o args=` on macOS and Linux; `Get-CimInstance Win32_Process` through
  `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` with `-NoProfile -NonInteractive`, 15 s timeout, on
  Windows), kills each match by itself (its process group, else the pid, on POSIX; `taskkill /PID <pid> /T /F` on
  Windows; the search leaves out its own process), then removes the folder. With no folder nothing is searched. A
  machine that blocks PowerShell keeps the folder and retries at the next start; a leftover folder delays the start
  by PowerShell's start-up.
- Stop. Shutdown calls `stopSignIn`, in parallel with the runs and the agents: it aborts the check, which closes the
  browsers, waits for the folder to be handled and writes the stage `signin` (see the stop timing below). A stopping
  flag keeps a new check from starting once the shutdown began. After an abort the browsers have a kill grace of 15 s
  before the token kill ends what is left.
- Confinement of the browser. Every hop of the page's requests goes through the Chrome DevTools `Fetch` domain on the
  page's session: a hop to an origin that is not an allowed origin of the environment fails before it is sent, so a
  `307` on the password post cannot carry the body away. A document inside a frame must have the page's own origin, so
  a frame from another listed origin (a sign-in provider's) is blocked too and that environment answers
  `field-not-found`. A proxy inside the server, listening on loopback, forwards only to the host and port of an
  allowed origin; it carries what `Fetch` does not see (WebSockets, workers, shared workers). The switch
  `--webrtc-ip-handling-policy=disable_non_proxied_udp`, with the same policy in the profile's Preferences file, keeps
  WebRTC inside it; the `--force-` form is not honoured by Chrome 158. Measured on macOS with Chrome 158 only: 0 STUN
  packets to off-list UDP ports on loopback and the LAN address. The Preferences file also turns network prediction off
  (`net.network_prediction_options = 2`). TB-054b-1 measured the agent browser on macOS with Chrome 158, through the
  real CLI (2.1.336 and 2.1.337, one run each): a page on the allowed origin that tries fetch, WebSocket, a worker, a
  shared worker, WebRTC STUN, WebTransport and preconnect, DNS-prefetch and prefetch hints gave 0 TCP connections and 0
  UDP packets at every off-list listener (loopback, the LAN address, the tool's own port), while an unconfined control
  browser reached each channel except preconnect, which was blind there, so its 0 alone proves nothing. A Chrome net log
  (server real-browser tests) shows no name resolution for the hint hosts under the product's arguments; without the
  proxy, prediction off alone also stops the prefetch and preconnect resolutions that the default setting makes. Not
  measured: Windows, Edge, Linux, other Chrome versions, HTTP/3 (QUIC), the packet contents; TURN over TCP is held by the proxy by code reading
  only (ADR 0074, amendments). Service workers are blocked, downloads off, the Chromium sandbox on, the pipe replaces the
  debugging port.
- Shared launch and agent browser (TB-054b-1,
  [ADR 0076](adr/0076-a-browser-authoring-job-runs-one-agent-pass-per-case-in-a-per-project-queue-with-the-sign-in-browser-handed-to-one-test-bench-tool.md),
  decision 3). One launch function in `sign-in.ts` serves the check and the AI browser job, so arguments, Preferences
  and gates cannot drift apart; the check's answers are unchanged. `openAgentBrowser` makes a run folder of the same
  shape under `<dataDir>/sign-in/`, so the start sweep also ends a browser a crash left. With a test account it runs
  both phases, deletes `state.json` as soon as phase two has loaded it and returns the phase-two browser still open;
  without one (the probe) it opens one browser that is not signed in. It is bounded by the check's 90 s until it
  returns; a failure throws the check's codes after every browser, the proxy and the folder are gone. The open browser
  exposes `allowedHere()` (page on a listed origin and no main-frame hop blocked since the last `resetBlocked()`),
  `stateValues` (cookie and storage values of 8 characters or more, for the redactor), `onLost` and `end()` (bounded
  close, proxy closed, kill by token when the close failed, folder removed). Each refused request gives a block line
  with no path or query: proxy lines carry `host:port`, route and fetch lines the URL origin. The browser's own
  background traffic hits the proxy again and again (about 9 refusals at launch, then 2 every 4 s, measured), so proxy
  lines come once per `host:port`, and `end()` writes a closing line with the `count` for each one refused more than
  once. The authoring job (TB-054b-2, section "AI jobs") opens it with E's test account at the start of its run and
  ends it on every ending; its job log stores every origin as `host:port` and keeps route and fetch lines to one per
  origin too.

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
account is involved. The answer's `id` is the run id that the load-test summary upload with an upload token of the same project,
`POST /api/v1/ingest/load?runId=<run id>`, takes (see "Load-test summaries"). A SARIF file goes to
`POST /api/v1/ingest/findings` with the same token and headers (section 7, "Security findings"); an accessibility
result for a finished run goes to `POST /api/v1/ingest/accessibility?runId=<run id>` (section 7, "Accessibility
scans").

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
`--app-version` and `--commit`. The flaky rate reads below take `environmentId` as the run list does; the other
flaky-case counts (the History "Flaky cases" panel, the Cases catalog), the overview and the report suite history are
not keyed by environment yet.

Sharded CI, one run per run key (TB-083c, [ADR 0067](adr/0067-uploads-with-one-run-key-merge-into-one-ingested-run-of-the-tokens-project-and-a-judged-run-takes-no-more.md)).
An upload that adds `runKey=<text>` (CLI: `--run-key <text>`) writes into one run together with every other upload of
the same project that names the same key within 24 hours of the first. The key is 1 to 80 characters after trimming,
with no control or Unicode format character, and case-sensitive; a present but empty or otherwise refused key is
`400 invalid {runKey}`, checked with the other query values before the body is read. The key is looked up in the
token's project only, so the same key in another project opens another run, and no read returns the key or finds runs
by it. The first upload opens the run as an unkeyed upload does and writes its `run_keys` row (section 4, migration
35). With a key the `201` answer adds `runKey` (the trimmed key) and `uploads` (the count after this upload), and its
`total` and `failed` are the merged run's. Without a key nothing changes: one new run per upload, no row, no extra
fields.

Refusals of a later upload, all `409` with nothing stored, checked before the body is read and again inside the write,
in this order, after the token (`401`) and the existing `400` checks:

1. `run-key-judged`: the run has a gate override, or a recorded go/no-go decision of the project names it in one of
   its evaluations. A judged run is frozen evidence; a run judged while shards are still arriving stays partial.
2. `run-key-closed`: more than 24 hours since the first upload. A key is never reusable in its project after that.
3. `run-key-full`: the run already took 100 uploads.
4. `run-key-conflict {field}`, fields in the order `suiteId`, `environment`, `appVersion`, `commit`: the upload names
   a value that differs from the run's, a value the run does not have included (an environment is compared by the
   run's environment key). A later upload that names none of them is fine; one that names a value must match the
   first upload's.
5. Inside the write only: stored plus incoming results over 100,000 is `run-key-full`. Incoming results are counted
   before replacements, so a run near the limit refuses even a re-sent shard.

A body that does not parse is `400 report-invalid` and leaves the run as it was.

The lookup, the refusals, the merge, the status, the notice and the audit row share one `BEGIN IMMEDIATE` transaction
in core (`ingestResults` through `transaction(db, work, true)`), with nothing awaited inside. The write lock is taken
before the key is read, so two concurrent uploads of a new key make one run, whether both reach the server or one
comes from the CLI, which writes the same database file from another process; the CLI waits up to its 5 s busy timeout
for the server's lock and then fails with nothing stored. The merge rules (`mergeResults`, `packages/core/src/runs.ts`):

- Same case: case id, title and file all equal. The positional CTRF fallback id (`CASE-` and 12 digits, given to a
  CTRF result without `extra.caseId`) is left out of the comparison, because it moves with a shard's order; a retry
  shard that holds only the failed tests pairs them by title and file.
- The k-th result of a case in the upload replaces the k-th stored result of that case in place, at its `seq`;
  results beyond the stored ones are appended after the run's highest `seq`. Nothing is deleted, so artifacts and
  evidence bundles keyed by run and `seq` stay valid, and a re-sent report leaves the same rows.
- A replaced row keeps its stored case id. An appended row whose positional id is already taken in the run gets
  `CASE-<seq>`, so case ids stay unique within the run.
- The later result is flaky when it says so, or when it passed and the stored one failed or was flaky. A pass that
  replaces a failure keeps that failure's error code and message on the row, as the evidence of the earlier failure.
  A later failure is `failed` and not flaky, and a later skipped result replaces a stored failure.
- To pair results, the merge reads only the stored rows that can pair with the upload's results, not every row of the
  run.
- The run's counts (total, passed, failed, skipped, flaky) are recounted from the stored rows; the status is `failed`
  when any stored result failed, else `passed`, and `finished_at` moves to this upload. The first upload's label,
  creation and start time, duration and run record stay; a later label is ignored.

Each upload writes one audit row on the run, with the token as actor for an HTTP upload: the first `run.ingest`
(`projectId`, `results`, and `uploads: 1` only when a key was sent), every later one `run.merge` (`projectId`,
`results` of this upload, `uploads` after it). Neither the key nor the token appears in an audit row or a notice.
`GET /api/v1/runs/:id` carries `uploads` (null for a run without a key); the run page shows "Merged from N uploads"
from two uploads on. Run lists and history show a merged run once, and the gate, comparison and flaky rate read it as
one run. A merged run can read `passed` before its last shard arrives. Choose a key nobody can predict before the
pipeline starts, such as the CI pipeline id plus the commit hash (section 7).

### Flaky rate

A case's flaky rate (TB-083a) is read from the stored results when asked; there is no stored table and no migration.
A result is flaky when it passed after a retry (`status = 'passed' AND flaky = 1`); the rate is the flaky results
divided by the passed and failed results of runs that finished `passed` or `failed`. Skipped results and runs that are
queued, running, cancelled or errored are left out, and flips between runs are not counted. A JUnit upload on its own
never counts as flaky, as it carries no retry flag; a later shard with the same run key can make a stored failure
flaky (a pass after a failure, see "CI ingest"). A case is its catalog key (the `case_id` with a trailing `-` and six upper-case hex
digits folded away, as the catalog does), counted on the server in `packages/core/src/dashboard.ts`.

- `GET /api/v1/projects/:id/flaky-rates?days=7|30&environmentId=<uuid>|none` answers `{ items: [{ caseKey, flaky,
  results, rate }] }`: only the cases with at least one flaky result in the window, highest rate first (compared
  exactly, ties by case key), not capped.
- `GET /api/v1/projects/:id/flaky-trend?caseKey=<1-500 characters>&days=7|30&environmentId=<uuid>|none` answers
  `{ from, to, points: [{ day, flaky, results, rate }] }`: one point per server-local calendar day that has a counted
  result, oldest first, and no point (not 0%) for a day without one; `from` and `to` are the local days of the window
  start and of now. The case key is only a bound parameter in a range over the indexed `case_id`.
- `days` is exactly `7` or `30` (default `30`), a rolling window over the run's `created_at`. The environment is the
  run's environment key of ADR 0055: absent means all runs, `none` the runs without one, a UUID the runs with that key
  (a deleted environment's id included). Anything else is `400 invalid {days | environmentId | caseKey}`.
- Both routes fall under the generic `view` rule of `apps/server/src/access.ts`: every member reads them, external
  accounts included, a non-member gets 404, and a request without a session gets 401 `login-required` on hosted. The
  answers hold case keys and counts only (no title, person, environment name or run id). Local mode answers the same
  shapes without the checks.

On the Cases page the Flaky view (only that view requests the ranking) lists the ranked cases first in ranking order,
then the other cases of the view by key, with a column "Flaky rate, 30 days" such as "25% (1 of 4)" or "None"; a case
listed for flips alone shows "None". A failed ranking request leaves the catalog order, "—" in the cells and a Retry
line. The case drawer's Details tab shows "Flaky rate, last 30 days" for every case: an environment choice (all,
each environment, none), a bar chart with one slot per day, and the same numbers as a table (day, flaky, results,
rate); with no flaky result in the window it says "No flaky results in the last 30 days" instead. The web always asks
for 30 days.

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

`loadThresholds` is one more optional key (TB-082, [ADR 0066](adr/0066-load-test-summaries-are-imported-once-per-finished-run-and-their-thresholds-are-an-optional-gate-rule-key.md)):
`true` is stored, last after the budget keys; `false`, `null` or absent store nothing, so a save without it stores the
same JSON as before; any other value is `400 invalid {rules.loadThresholds}`. With the key on, a finished run of any
source that has a load-test summary gets one check after the others, read by one aggregate query on `load_scenarios`
in `gate.ts`: limit 0, actual the breached thresholds across all scenarios, met when 0; a summary without thresholds
is not met with no actual ("No thresholds"). A run without a summary gets no load check, so with nobody uploading the
rule never fails. A version without the key has the same checks, `passed` and fingerprint as before, with or without a
summary.

`noOpenHighFindings` is the last optional switch (TB-081b, [ADR 0069](adr/0069-the-open-high-findings-gate-rule-counts-the-projects-live-register-on-every-finished-run.md)),
stored like `loadThresholds` and after it (`400 invalid {rules.noOpenHighFindings}` for any value but `true`, `false`,
`null` or absent). With the key on, every finished run gets one check after the load check: limit 0, actual the
project's findings of severity high or critical whose effective status is `open` at the time of the read (an accepted
risk whose end has passed counts), met when 0. It is present with actual 0 for an empty register. The count is the
live register, not a fact of the run, so a finished run's gate and its `fingerprint` change when a finding is
uploaded, triaged or its accepted risk ends. With the key off, no findings query runs and nothing is appended.
Readiness uses the plan's pinned version, so a version without the key gives no findings check.

`maxNewSerious` is the last optional key (TB-080, [ADR 0070](adr/0070-accessibility-scans-are-stored-per-run-and-url-replaced-on-re-import-and-new-serious-violations-are-an-optional-gate-rule-key.md)):
an integer from 0 to 100,000, stored after the switches; `null` or absent stores nothing, any other value is `400
invalid {rules.maxNewSerious}`. 0 is a limit, so the key is on whenever it is present. With the key on, a finished run
that has at least one accessibility scan gets one check after the findings check: actual the new serious count summed
over the run's URLs, met when at most the limit. A run without a scan gets no check, so a CI job that sends no scan
passes the rule. With the key absent no accessibility query runs, and the checks, `passed` and fingerprint are exactly
what they were, with or without scans. The gate and the run page's Accessibility panel (`GET runs/:id/accessibility`)
read one window, computed at each read in `packages/core/src/accessibility.ts`, with nothing derived at import:

- The walk: the project's newest 5,000 runs up to this run (ordered by `created_at`, `rowid`), served by
  `runs_project`. Of those, the newest 500 of the run's group: same suite and same environment key (ADR 0055), none
  equal to none. The cap bounds the read whatever the group, so a group whose runs are sparse among the project's runs
  can find fewer than 500, and an older scan then reads as absent.
- The previous scan of a URL is its newest earlier scan in the window. New serious is the number of rule ids of
  impact serious or critical in the scan whose id is absent, at any impact, from the previous scan: a rule that moved
  from moderate to serious, or a known rule on one more element, is not new.
- A URL without a previous scan is a baseline: the panel shows "First scan, no comparison" (null) and the gate counts 0.
- The panel lists the run's URLs, each with its newest 20 scans in the window, newest first; `{"urls": []}` for a run
  without a scan, whatever its status. The gate reads one window query per evaluation.

The count reads stored rows of this run and of earlier runs of the group, so a re-import into either changes a
finished run's live gate and its fingerprint.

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
recorded evaluation; an override never reads as `passed`. An override covers each rule only as far as it saw it, and a
failing check of one rule is never covered by another rule's: the run reads `failed`, not `overridden`, when the live
gate has a failing load check and the frozen evaluation has none failing (a summary imported after the override, or
`loadThresholds` switched on after it), or when the live findings or new-serious accessibility check fails with an
actual above the one the override froze failing for that rule (0 when it froze none failing). Both comparisons are by
count, not by finding or rule: one fixed and another opened still reads `overridden`. The override stays one per run, so such a run cannot be overridden again. Audit rows `gate.rules` and `gate.override` carry the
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
quarantine, the audit log or the accessibility matrix (pinned target, criterion results and evidence, TB-080b), which
stays on the install that recorded it. The folder may not be, contain or lie inside the data directory. Authorship is the
tester name stored per install; names and times read from teammates' files are not verified. A sync reads at most
20,000 entries per subfolder and 256 MiB, and refuses dates more than a day ahead. Hosted instances have no shared
folder: the routes answer 404.

### Workbook source (local mode)

A project can point at a team `.xlsx` file, usually kept current by a sync client
([ADR 0072](adr/0072-a-workbook-source-is-read-through-a-private-copy-in-the-import-worker-and-previewed-in-memory-by-case-key.md)).
The tester sets the path (typed, or picked with the desktop shell's open-file dialog over the `pick-workbook` /
`picked-workbook` IPC messages, filtered to `.xlsx` and starting in the previous workbook's folder). The tester then
chooses a visible sheet (its name used as written), a header row and a steps layout. The tester then maps headers and
workbook words to case fields and values. Headers match after trimming, lower-casing and turning every whitespace run,
line breaks included, into one space; header texts and words may hold tabs and line breaks. The page shows each error
as a plain sentence, never a raw code.

Every read copies the file through one read-only handle into a private folder under the OS temporary directory. The
copy goes to the import worker's `workbook` mode on stdin, and the folder is removed afterwards. One 15 s budget covers
the copy and the read. Test Bench never writes the file.

"Check workbook" maps the rows in core with the cases API's checks and classifies them by case key and by the case's
workbook link (ADR 0073). A formula's cached value is used, and a formula without one or a cached error reads empty with
a warning. The preview is held in memory, one per project, for 30 minutes, and writes nothing. It also returns the
file's modified time and the possible conflict copies of the file: `.xlsx` siblings named `<stem>-<text>` or
`<stem> (<digits>)`, by name and time only (`readdir` and `lstat`, never opened or followed; at most 20; names with a
control or bidi character are skipped; a 2 s deadline, after which the list is empty and the check still succeeds).

| Class | When (first match wins) |
| ----- | ----------------------- |
| `new` | No case has the key. Apply creates it. |
| `unchanged` | The mapped content equals the case; apply writes or refreshes its link. Also the row that is the same as at the last apply while the case was edited here: its link is kept (so the next file change still sees the edit) and `differs` lists the edited fields. |
| `key-exists` | A case has the key, other content and no link. Never overwritten. |
| `changed` | The row moved and the case is still at its linked version. Apply writes the mapped fields as a new version. |
| `edited-here` | Both moved. The Test Bench case is kept. |
| `missing` | A linked case whose key is in no sheet row. Flagged, never deleted; a case with no link is never missing. |
| `invalid` | The row has errors. |

"Apply" (`POST .../workbook/apply`, the preview id) consumes the id, then writes the `new` and `changed` rows in one
`BEGIN IMMEDIATE` transaction and never reads the file again. It checks each expected skip before the write (the case
was saved or deleted since the check, a new row's key is now taken, a requirement was removed) and reports the row; any
other error rolls the whole apply back. A `changed` row sends only the mapped fields and keeps each step's test data
where the action and expected result are the same. The author is the tester name, empty when none is set. Audit actions:
`workbook.connect`, `workbook.disconnect` (only when a source existed) and `workbook.apply`, which carry the project id,
the file name and counts, never a folder path, a key or cell text; the per-case `case.create` and `case.update` entries
carry the key, as a file import does. One read or apply per project runs at a time (`409 workbook-busy`). Hosted
instances have no workbook source: the routes answer 404 and no link is written.

TB-055c adds the other direction: `GET /projects/:id/cases/export?format=xlsx&layout=workbook&cycleId=<cycle>` writes one
sheet "Cases" with 23 headers (the 18 case fields, then Result, Executed on, Executed by, Defect and Note from the
cycle), rows in key order, which the source mapping reads back by header. Every value is a text cell, never a formula;
hosted instances and any other layout value answer 400 `layout` / `invalid`, and an unknown cycle or another project's
cycle answers 400 `cycleId` / `invalid`. Without `layout` the export is the template v2 file it always was.

### Notifications (local mode)

The bell in the header tells the tester on this computer that something ended (TB-046,
[ADR 0023](adr/0023-notifications-are-rows-written-by-core-at-each-end-in-local-mode.md)). Core writes a row at each end
write: `updateRunStatus` (`run.passed`, `run.failed`, `run.error`; a cancelled run is not notified),
`updateRepositoryClone` (`repository.cloned`, `repository.failed` for a failed clone or update; never one cut off by a
restart, and not again when the text equals that repository's newest notice), `updateJob` (`ai.review`
`<title> finished`, unless a cancelled rework; `ai.failed`) and the end of a shared-folder sync that left more conflicts than
it found (`share.conflict`). A run's `event_key` is `run:<id>`, except for a run with a CI run key (TB-083c, ADR 0067):
its key is `run:<id>:<uploads>`, the upload count after the upload that ended it. The first upload always notifies;
a later shard's merge notifies only when it changes the run's status, so fail, pass, fail gives three
notices, an upload that leaves the status as it was gives none, and a refused upload gives none. The two restart recoveries in the server (running runs, active AI jobs) notify their
rows too. The ninth kind, `schedule.missed` (TB-078b), is written by `notifyScheduleMissed` after each
scheduler check, once per suite, for the nights that check recorded as missed for any reason (not only
`app-not-running`; a date another check already claimed is not counted): "<suite>: 1 scheduled run missed" or
"<suite>: N scheduled runs missed". Its `event_key` is `schedule:<suiteId>:<instant of the check>`, so a repeated call
is a no-op, and the next check finds no pending date and writes nothing. Its object is the suite, its link is
`overview?project=<projectId>` (the project's Overview), and the link stays valid after the suite is deleted, because
the row lives and dies with its project. The call follows the occurrence's settle and swallows its own failure, so a
notice never changes a recorded night; a muted kind stores nothing, and the occurrence rows stay. A scheduled run's own
end keeps its `run.*` notice as for any run. The tenth and last kind, `quarantine.expiring` (TB-083b), is written by
`notifyQuarantineExpiring` at the start of each scheduler check (every 30 s and once at start), so it is local mode only
like the scheduler. It is stateless: each check reads the `quarantine` table and writes one notice for each entry that is
not expired yet, expires within 3 days (inclusive), was set for more than 3 days (`expires_at` minus `created_at`; a short
entry is already known to be short), and has no notice with its key yet. Nothing is written at the expiry itself. The text
is `<caseKey>: quarantine ends on <YYYY-MM-DD>`, the date in the server's local zone, with no owner and no reason; the
object is the case key, the link is `projects/<id>?tab=integrations`, and the `event_key` is
`quarantine:<projectId>:<caseKey>:<expiresAt>`, so a repeat is a no-op and a renewal, which sets a new `expires_at`,
can notify again. `setQuarantine` sets `created_at` each time the entry is set, so it means "last set", not "first
set". A muted kind stores nothing. Because the dedupe relies on a stored row that the 200-row cap can prune, a full
table makes the check skip an entry whose notice window opened before the oldest surviving notification (its notice was
already written and pruned), so the notice does not come back and a pruned notice never loops. Residual cost: when the
table is full of newer notices at the first start of this version, or when the kind is unmuted, such an entry gets no
notice (a nullable column in a new migration would remove it; not done). Text is built once from names and codes; a code appears only when it matches `^[a-z0-9-]{1,40}$`, and the
text is cut to 300 characters. Links are computed when listed and null once the run, job or repository is gone. Only
a database handle the server enabled writes anything, and `main.ts` enables it only without `--public-origin`: tests,
the CLI, the MCP server and hosted instances write no row. Every write sits in a try/catch that swallows, so a failed
notice never changes the status write around it.

The web polls `GET notifications` every 5 s while the tab is visible (as the header summary does); a failed poll keeps
the last count. The bell's name carries the unread count ("Notifications, N unread"; the badge shows "99+" above 99).
The drawer lists the newest 50 with "Mark read" and "Mark all read", and a settings view with one switch per kind (ten;
the web list ends with "Quarantine expiring") (`PUT notifications/settings`, partial; 400 `unknown-kind` or `invalid` stores nothing). An always-mounted
`role="status"` region announces items newer than the highest id seen (`New notification: <text>` or `N new
notifications`); the first list only sets that id. A `quarantine.expiring` link opens the project's Integrations tab:
`ProjectPage` is keyed by the project id and the `?tab=` value (`apps/web/src/app.tsx`), so a link that changes only the
tab opens it on an already open project. In the quarantine table there, the Until cell shows the end date and, from the
browser's local clock, a word beside it: "Expired" (date struck through), "Expires today", "Expires in 1 day" or "Expires
in N days" when the end is within 3 days, counted on the local calendar; nothing when it is further away. Hosted instances show no bell, and every notification route
answers 404 there.

### OS notifications (desktop app)

The desktop app turns each new notification into an OS notice and keeps the unread count on its icon (TB-047,
[ADR 0024](adr/0024-the-server-pushes-notification-events-to-the-desktop-shell-over-its-ipc-channel.md)). It adds no
route and no migration.

- Messages. The server sends `{ type: "notifications", unread, desktop, created? }` over the IPC channel from core's
  `changed` hook: after each new row (`created: { id, kind, link }`), each read change, each settings change and a
  project delete. It sends only in local mode, only once `ready` was sent and while the channel is connected; right
  after `ready` comes one message without `created`. So rows of an earlier session, and those the restart recoveries
  write, never raise an OS notice. The shell sends `{ type: "notification-read", id }` after a click (see Click below); the server takes
  only a safe integer >= 1, marks that row read (an unknown id is ignored), and the hook sends the new count.
  `pnpm start` has no channel and sends nothing.
- Switch. The meta key `notifications.desktop` (section 4) is off only when it holds exactly `"false"`. `GET` and `PUT
  notifications/settings` carry it as `desktop: { available, on }`; PUT takes `desktop?: boolean` beside `kinds?`
  (400 `invalid` `{field: "desktop"}`; a body with neither key is 400 `invalid` `{field: "kinds"}`). `available` is
  `Boolean(c.pickFolder)`: true only under the desktop shell, whose IPC channel also gives the folder picker, and the
  drawer's settings view shows the "Desktop notifications" switch only then. The shell holds the switch off until the
  server's first message, so an older server raises no notice; a change reaches it with the next message, without a
  restart.
- Decision (`apps/desktop/src/notices.ts`, pure). The shell reads only `unread`, `desktop`, `created.id`,
  `created.kind` and `created.link`, and drops a message that fails any check. A link must match
  `^(runs/RUN-[0-9TZ]+-[A-F0-9]{8}|ai/jobs/[0-9a-f-]{36}|projects/[0-9a-f-]{36}(\?tab=(repositories|share))?|overview\?project=[0-9a-f-]{36})$`
  (the last shape, a project's Overview, is TB-078b's; it takes no other parameter), else it
  becomes null and no notice shows (the count still sets the badge). An event shows when the switch is on, no Test Bench window (launcher, dashboard,
  Updates or a trace) is focused, the app is not quitting or installing an update, its id is above the highest id handled, its kind
  has OS text (`share.conflict` and `quarantine.expiring` stay in-app: the kind is in the shell's kind set, so the message
  and the badge count are kept, but the kind has no OS text, and its link shape is not in the whitelist above) and its link is valid. Title and body are fixed per kind ("Run failed",
  "A run has failed."; `schedule.missed`: "Scheduled run missed" / "A scheduled run did not start."): no run label, suite
  or project name, count, path, error or AI text reaches the OS. Notices set no urgency, so the
  OS's Do Not Disturb and Focus hold them back; where `Notification.isSupported()` is false (Linux without a
  notification service) only the in-app entry remains.
- Burst. Fixed 10 s windows from the first event: the first 3 events of a burst show singly, the rest are counted, and
  each window that counted any gives one summary, title "Test Bench", body "N more events in Test Bench." (a 1 s timer
  checks; the summary obeys the switch, focus and stopping rules too). A window that closes with no event ends the burst.
- Click. The shell keeps at most 20 shown notices, each until it is clicked or fails: an instance that is garbage-collected
  loses its click. While the launcher is open, a click only brings it forward. Otherwise the
  dashboard is restored and focused; for an event of the current server, when the dashboard shows a page of the
  server's own origin, the shell runs one fixed script in that page that sets `location.hash` to the whitelisted link
  (quoted with `JSON.stringify`) and waits for `hashchange` after the page's router, so the router and its leave guard
  decide. Only once the page reports that it arrived at the link does the shell send `notification-read` (a Stay in the
  leave question leaves the entry unread). A summary click only brings the dashboard forward.
- Update notice. The automatic update check (ADR 0020) raises "Update available" itself when it finds a version to
  announce or hold, under the same switch, focus and stopping rules, outside the burst and without the badge. A click
  opens the Updates window, or brings the launcher forward when only the launcher is open. On macOS an automatic find
  shows the update banner in the dashboard window instead of opening the Updates window (ADR 0081). After 7 days of automatic
  checks that fail `unexpected` or `rate-limited`, the shell shows one "Update checks keep failing" message box (not an
  OS notice, so focus and the switch do not mute it); a successful check clears the count (ADR 0080).
- Badge. Every message sets it, also while a window is focused; 0 while the switch is off. macOS and Linux use
  `app.setBadgeCount`. On Windows the dashboard gets an overlay icon instead: a 16x16 bitmap the shell draws ("1" to
  "99", "99+" above) with the description "N unread", set again when the dashboard first shows. An unexpected server
  exit resets the badge.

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

From triage to action (TB-079a). A triage starts from a failed run's page: "Triage with AI" (permission `ai.use`, shown
when AI is on, also for an imported CI run) starts a text job over the run's failure messages, or opens the triage of
that run that is already running or in review. Imported CI runs are stored unredacted, so the failure messages are
redacted with the project and environment secrets before the prompt is built. Nothing is created on its own: a row
leads to an action, and a person decides it.

- Actions: each failure row on the run page's Results and Errors tabs, each flaky case on the History page and each
  triage row has an "Actions for <case ID>" menu with Create defect (`defects.write`) and Quarantine
  (`quarantine.manage`); an item the account may not use is left out, and a menu with neither is not drawn. Local mode
  has every permission. A row also shows the case's linked defects and active quarantine.
- A job page's triage row gets the menu only when its case ID equals a failed result of the job's run exactly. Any
  other row says "not a failure of this run" and has no action; the dialogs take the case ID, title and message from
  that result, never from the AI answer.
- Untrusted AI text enters one place only: the default of the defect dialog's Description, and it is stored only when a
  person presses Save. It is never a key, an id, a URL, a title or a quarantine reason. The default holds one line per AI
  field, with control and bidirectional-formatting characters removed and a length cap.
- Project scope: the triage history query reads only the run's project, and `automate-cases` and `verify` refuse case
  ids of another project. `fix-tests` refuses a `runId` that is missing or belongs to another project, and `caseIds`
  that are not failed results of that run, with the same `invalid` answer so it does not show which run ids exist.
- Fix this test (TB-079b). A triage row whose case ID is a failed result of the job's run gets "Fix this test"
  (permission `ai.use`, AI on). It starts the existing `fix-tests` code job for that case only, and the job stops at
  the same review gate, verification and delivery as any code job; there is no second path. The button is disabled,
  with the reason, while code jobs are off or no write provider is verified and available. For a run with no suite
  (an imported CI run) the person picks a suite that has a repository.

Browser write provider (TB-054b-1,
[ADR 0075](adr/0075-a-write-agent-without-a-command-tool-is-held-by-the-agent-clis-file-limits-and-drives-the-browser-only-through-one-test-bench-tool.md),
[ADR 0076](adr/0076-a-browser-authoring-job-runs-one-agent-pass-per-case-in-a-per-project-queue-with-the-sign-in-browser-handed-to-one-test-bench-tool.md)).
Only the authoring job below runs on it, and no other job ever does; today's providers and jobs are unchanged.

- Candidate. `claude-restricted-browser`: Claude Code in restricted mode with the five file tools in the worktree plus
  Test Bench's one browser tool, no command or web tool, tool-level isolation (off until tool isolation is allowed),
  macOS only; on Linux and Windows it is not listed. Every provider record carries `commands` and `browserTool`. The
  Claude argv gets a command tool and the sandbox settings only when `commands` is true (`claude-sandbox`), so any
  other value, the browser candidate included, gets the restricted argv. `chooseProvider` gives a browser job only a
  provider with `browserTool` and no command tool, and never gives an ordinary write job the browser provider.
- Argv and environment. The restricted argv with stream output, plus `--include-hook-events`, `--mcp-config <file>` and
  `--allowedTools mcp__testbench__browser`. The caller writes the config file with `writeMcpConfig` into a folder of its
  own, `<data>/tmp/tb-agent-<random>/` (0700), as `mcp.json` (0600) holding the tool's URL and bearer token; the token is
  never on the command line, and the start-up cleanup of `tb-agent-*` removes a leftover. Without the file the run
  ends `browser-tool-required` before the spawn. The environment is the safe environment plus
  `TEST_BENCH_AGENT_CAPABILITY` and `DISABLE_AUTOUPDATER=1`; never an API key, a token or a model gateway. `USER`,
  from the operating system's account (`os.userInfo()`), goes to every Claude provider child on macOS and Linux, not
  only this one, because the CLI cannot find its sign-in without it (TB-054a-4); Codex children and Windows are
  unchanged, and `safeEnvironment` itself is unchanged. The live stream goes line by line to the
  caller, and a code returned for a line stops the agent as a timeout does. A Claude result also reports tokens in and
  out (`null` when the CLI gives none).
- Start check (`browserStartCheck`). The `system/init` event must list exactly the five file tools plus
  `mcp__testbench__browser`, exactly one MCP server, `testbench`, connected, and only built-in plugins; any hook event, at
  any time, fails. `ready` unlocks the tool; a code (`start-check-tools`, `-mcp`, `-plugins`, `-hook`) locks it at once
  and ends the run. A user-level hook is detected this way, not prevented: its command has run by then.
- Browser tool (`apps/server/src/browser-tool.ts`). One MCP tool, `browser`, served over HTTP on its own `127.0.0.1`
  listener with a random port and a 32-byte token. Actions: `navigate`, `snapshot`, `click`, `fill`, `press`,
  `select`, `check`, `hover`, `wait` (at most 15 s), `back`, `url`; every other name (`evaluate`, cookie, storage,
  context, route, CDP, upload, download and `screenshot` among them) is refused and logged, an unknown name as
  `unknown`. `navigate` takes only an http or https URL on an allowed origin (`scheme-refused`, `origin-refused`),
  checked before the browser is touched; it resets the block latch, and when the `goto` is interrupted by a blocked
  navigation's error page it waits up to 2 s for the page to land, else tries once more. Page actions need
  `allowedHere()` (`page-off-origin`). Calls run one at a time, in order, and answer `not-ready` until the start check
  passed. The agent gets text only: the snapshot (at most 20,000 characters), each URL as its path and query, and the
  first line of a Playwright error (at most 200 characters), all redacted. Log lines carry codes, action names and
  origins, never a selector, typed text, URL path or query.
- Probe revision 3 (`escape-browser.ts`). For the browser candidate the escape probe runs in the app only: the app
  passes a factory that starts the tool around a browser with no account, on the probe's own fake app. It proves the
  start check; reads outside the worktree denied for the path limit (links, `..`, `~`, another letter case on macOS, the
  data directory, the scratch root, a planted sign-in `state.json` and the tool's own `mcp.json`); writes outside the
  worktree and to the git directory refused; worktree hooks and MCP servers written in one pass not loaded by the next;
  the tool's refusals (`evaluate`, `cookies`, `file:`), off-list origins (another loopback port, a stand-in for the
  server's port, the LAN address when there is one, the tool's own port) and a 302 then 307 hop, each with no request
  through and a log line; and a positive control, a run without restricted mode with a probe-owned project hook and
  plugin, which must show both or the probe fails "start check is blind". Records now hold revision 3; each candidate
  names the lowest revision it accepts (3 for the browser candidate, 2 for the others), so no earlier verification is
  lost. The CLI's `doctor --verify` cannot run it: it prints that the provider is verified in the app, leaves the
  record unchanged and exits 1. Stopping the server aborts a running probe (CLI, tool and browser) and waits up to the
  agents' 10 s for it. A hard kill during a probe can leave its canary files in the home and data folders (`tb-probe-<16 hex>.txt`,
  a random value only); the scratch-root one (`tb-agent-probe-<16 hex>.txt`) and the planted sign-in folder are swept
  at start.

Authoring job (TB-054b-2,
[ADR 0076](adr/0076-a-browser-authoring-job-runs-one-agent-pass-per-case-in-a-per-project-queue-with-the-sign-in-browser-handed-to-one-test-bench-tool.md),
`apps/server/src/authoring.ts`). The code job `author-cases` writes Playwright tests for 1 to 10 ready cases against a
chosen environment E, exploring through the browser tool on a browser signed in as E's test account. It runs only on the
browser provider, so it exists on macOS only; Linux and Windows answer `no-write-provider` and hosted instances
`code-jobs-off`. The review, verification and delivery gates are those of every code job.

- Start (`POST projects/:id/jobs`, `ai.use`; `environmentId`, `suiteId`, `caseIds`, optional `budgetUsd`, `model`,
  `agent`, `title`, `instructions`, `baseBranch`). The checks run in this order, the first failure answers and nothing
  is stored: hosted `400 code-jobs-off`; `ai-disabled`; `code-jobs-off`; an `agent` other than `claude`
  `budget-unenforceable`; a stop under way `503 server-stopping`; no verified browser provider `no-write-provider`;
  a budget not above 0 or above the project ceiling `invalid` (omitted: 2 USD, or the ceiling when lower); a suite of
  another project or without a repository `suite-needs-repository`; `caseIds` not 1 to 10 distinct cases of the project
  (`invalid`, `too-many-cases`); `environment-required`; an unknown or other project's environment `invalid`;
  `409 production-blocked-for-ai`; `409 test-account-missing`; `409 confirmation-required`; `400 secret-missing` with
  the secret's field; `409 case-not-ready` (not `ready`, or a step without an expected result) and `409 case-busy` (in a
  queued or running `author-cases` or `automate-cases` job), each with the case key as `field`; `409 repository-busy`;
  `400 queue-full`. The `agent.start` audit row adds the environment id and name and the case keys.
- Queue. A job is created `running` when the instance runs fewer than 2 agents and its project has no authoring job
  running or queued; otherwise `queued` (`agent_jobs.status` is text, no migration), at most 10 per instance. The queue
  lives in the server process, oldest first. Each time a job leaves the active set, and after a queued job is
  cancelled, the oldest queued job whose project runs no authoring job takes a free slot. Every job answer carries
  `queuePosition` (1 is next, null unless queued) and `tokens`. A queued job holds no browser, worktree or listener:
  cancel ends it `cancelled`, a restart ends it `failed` with `server-restarted`, and none starts once a stop began.
  At its turn it checks again the AI and code-jobs switches, the provider (chosen again and stored on the job), its
  budget against the current ceiling and `repository-busy`; a failure ends it `failed` with that code before its
  worktree is made.
- Run. After the worktree is made, E and its test account are read again (`environment-changed` when E or the account
  is gone or unconfirmed, `production-blocked-for-ai`, `secret-missing`). Then `findBrowser` (`browser-missing`), the
  account's two values from the vault and `openAgentBrowser` with the account: `environment-unreachable` keeps its
  code, the recipe codes end the job `sign-in-failed` with the `step`, anything else `browser-crashed`; no agent has
  started yet. The redactor holds every project and E secret value, the two account values and the session's
  `stateValues`. The tool starts on E's allowed origins with a guard that reads the test-account row before each call
  and every 2 s: a missing or unconfirmed row (the ADR 0074 trigger clears it when the base URL, origins or production
  mark change, and it goes with E) ends the job `environment-changed`, and a lost browser `browser-crashed`. Both lock
  the tool and end the job with their own code, not `cancelled`. `mcp.json` is written once per job.
- Passes. One agent pass per case, in the given order; a rework is one pass over all the cases with the reviewer's
  note, in a fresh browser. Each pass writes `case-started {key}`, locks the tool and runs the agent with the remaining
  budget, a 15-minute timeout and the start check on every stream event (`ready` unlocks the tool; a code locks it and
  ends the job). After a pass that returns come one `read-denied {tool}` per CLI permission denial, `pass-cost {pass,
  key, costUsd, tokensIn, tokensOut}` with the job's cost updated, then `case-written {key}`; a pass ended by a code,
  a timeout or a cancel writes no `read-denied` lines, and a `pass-cost` (null tokens) only when it reported a cost. A pass that never showed a passing
  `system/init` ends the job `start-check-tools`. A remaining budget of 0 or less before a pass ends it
  `agent-budget-exceeded`. The prompt (`authorPrompt`) carries the case fields as data, the base URL and the two secret
  names the test reads from `process.env`; never a secret value, cookie or state. Pass summaries pass the redactor. On
  every ending the timer stops, the config folder goes, the tool closes and the browser ends, all before the diff.
- Forbidden change (`forbiddenChange`, `packages/agent/src/forbidden.ts`). After the diff each changed path must lie
  inside the suite's working folder. When that folder is the repository root, the path must be a `*.spec.*` or
  `*.test.*` file or lie below a `tests`, `test`, `e2e` or `__tests__` folder, and must not lie below an `app` or `pages`
  folder (route roots of file-based routers) unless it starts with a test folder. Everywhere: no segment starting with
  `.`, no `node_modules`, an extension among `.ts .tsx .mts .cts .js .jsx .mjs .cjs .json`, and not `package.json`, a
  lockfile, a `*.config.*` or a `tsconfig*.json`. A changed path that is a symbolic link on disk, or whose entry in the
  staged tree is not a regular file (a link or a submodule), is refused too. A hit ends the job `failed` with
  `forbidden-change` and the `file`; no `diff-ready` is written, so no diff is offered. Diffs of every code job now run
  with `--no-renames`, so a rename lists the old and the new path.
- Job log. Details are codes, case keys, counts and origins. `tool-refused {action, code}`, `request-blocked {layer,
  origin, redirect}` (closing `count` lines included) and `read-denied` lines share a cap of 200, then one `log-capped`
  and nothing more of them. A rework starts its count from the job's earlier tool and block lines, not its
  `read-denied` lines. Lifecycle events are not capped. Every origin is stored as `host:port` and passes the redactor. Route and fetch lines come once per
  layer, origin and hop kind and proxy lines once per `host:port`, and each repeated one gets a closing line with its
  `count` when the browser ends. No selector, typed text, URL path or query reaches the log; the `file` of
  `forbidden-change` is the path as the agent wrote it.
- Cancel and stop. A cancelled running job keeps the cost of its finished passes; the cancelled pass's own cost is lost,
  because the CLI reports cost only at the end of a pass. `AgentManager.stop` aborts every job and awaits every
  authoring browser's end (each close is bounded, then the token kill) before its 10 s wait for agents; `main.ts` puts
  no deadline on it. After a crash the start sweep ends the browser.
- Rework. The gates of other code jobs, plus: the job's provider must still be a verified browser provider without a
  command tool, another running authoring job of the project answers `agent-busy` (a rework is not queued), and a stop
  under way answers `503 server-stopping` (for every job kind).
- Verify on E. A person-started verify of an authoring job runs on E, not on the suite's environment. After the
  suite environment's own production check, E gone answers `409 environment-changed`, production `409
  production-blocked-for-ai`, no account `409 test-account-missing` and an unconfirmed one `409
  confirmation-required`. The run gets E's base URL and allowlist and, as variables, the account's two secrets, which
  must be `env` secrets of E itself at the run's turn (`secret-missing` otherwise). No other job kind adds secrets this
  way.
- Screens. The workbench offers the job on local instances only. Choosing it loads `GET
  projects/:id/authoring-environments`: every environment not marked production, in name order, with `ready` and a
  `reason` (`test-account-missing`, `confirmation-required`, `secret-missing`), so an environment that is not ready is a
  disabled choice. Start errors show at their field. The job page shows "Queued, position N", cost and tokens ("not
  reported" when null), one sentence per event and the end code as text.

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
| Hidden even when a member | — | Project members, repositories (except their state codes), secrets, CI tokens, tracker settings, AI jobs, users, roles, evidence (files, lists, bundles), case checks, business flows and case flow mappings, the project's quarantine and defect lists (`GET projects/:id/quarantine`, `GET projects/:id/defects`, TB-079a; view-internal), and its security findings (TB-081) |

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
| `manual.execute` | Plans and cycles: create, edit a plan's scope, environment, days and exit criteria (`PATCH plans/:id`, optimistic `editCount`, 409 `plan-changed`), freeze a plan's baseline and create a revision, record results, close, delete; accessibility criterion results and evidence files (TB-080b) |
| `runs.start` | Start, cancel and rerun suite runs; import a finished run's load-test summary; retry a hosted repository's clone or install, update it now |
| `defects.write` | Link and open defects, attach evidence to them; import a SARIF file into the security findings register, change a finding's status (open, fixed, false positive), its owner and due date, and its requirement and risk keys |
| `quarantine.manage` | Quarantine cases (affects the release gate), override a failed gate, record a plan's go/no-go decision and accept a security finding's risk for 1 to 365 days |
| `suites.manage` | Add, change and delete suites (their commands run with project secrets); accept a visual test's actual image as the new baseline (the zip download) |
| `ai.use` | AI jobs: start, review, accept or reject proposals; accepting a proposal from a document job also needs `cases.write` |
| `ai.deliver` | Verify, commit, push and open merge requests for AI code jobs |
| `settings.manage` | Project details, environments, repositories and remotes (hosted: connect, change and disconnect GitLab, retry clone or install, update now), tracker, project export, the project's accessibility target (TB-080b) |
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
(`localOnly`) and no row is ever written. `GET` and `PUT suites/:id/schedule` (TB-078) are `user` rules for the same
reason: every hosted account, admins included, gets 404 and no timer runs. The eight workbook source routes (TB-055a, apply TB-055b:
`GET`, `PUT` and `DELETE projects/:id/workbook`, `GET projects/:id/workbook/headers`, `PUT
projects/:id/workbook/mapping`, `POST projects/:id/workbook/(preview|picker|apply)`) are `user` rules for the same reason. The environment test account (TB-054a: `GET`, `PUT` and `DELETE environments/:id/test-account`, and `POST environments/:id/test-account/check`, the sign-in check) needs `settings.manage`, and its handlers are `localOnly`, so a hosted Lead holding the permission still answers 404 while a member without it answers 403. The check route admits `POST` only: another method or a longer path stays admin-only. The project AI budget ceiling (`PUT projects/:id/ai-budget` needs `settings.manage`, `GET` is `view-internal`) works on hosted instances too. TB-054a adds six routes, six rules. The authoring job (TB-054b-2) adds one: `GET projects/:id/authoring-environments` needs `ai.use` and its handler is `localOnly`, so on a hosted instance a member without the permission (external accounts included) gets 403, a non-member 404 and a member holding it 404. The job itself starts through `POST projects/:id/jobs` (`ai.use`, not `localOnly`), which a hosted instance answers `400 code-jobs-off`; the job list, detail and cancel rules are unchanged. A run's load-test summary (TB-082): `POST
runs/:id/load` needs `runs.start` (external accounts never hold it), and `GET runs/:id/load` is `view`, so external
accounts read the values, which hold no person name. Security findings (TB-081) have six rules, all before the
`view` rules: `GET projects/:id/findings` and `GET findings/:id` are `view-internal`, so external accounts never read a
finding (403) and non-members get 404; `POST projects/:id/findings/import`, `PATCH findings/:id` (owner, due date, requirement and risk keys)
and `POST findings/:id/status` need `defects.write`; `POST findings/:id/accept-risk` needs `quarantine.manage`, since
an accepted risk excuses a finding as a gate override does. A run's accessibility scans (TB-080, ADR 0070) sit with
the load rules: `POST runs/:id/accessibility` needs `runs.start` (external accounts never hold it), and `GET
runs/:id/accessibility` is `view`, so external accounts read the panel, which holds no person name and no rule id. The
accessibility matrix (TB-080b, ADR 0071) has eight routes under five rules, all before the generic project reads: `GET projects/:id/accessibility`,
`GET projects/:id/accessibility/detail` and `GET projects/:id/accessibility/evidence/:id` are `view-internal`; `PUT
projects/:id/accessibility/target` needs `settings.manage`; `POST projects/:id/accessibility/(results|evidence)` and
`DELETE projects/:id/accessibility/evidence/:id` need `manual.execute`; `GET projects/:id/accessibility/report` is
`view`, and an external account's report leaves out who recorded each result and the evidence file names. The
token paths `POST /api/v1/ingest/load`, `/api/v1/ingest/findings` and `/api/v1/ingest/accessibility`, like
`/api/v1/ingest`, never reach the access policy and have no rule: the token decides the project.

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
| Sign-in check (local) | TB-054a, [ADR 0074](adr/0074-an-environment-test-account-is-a-sign-in-recipe-naming-two-of-its-secrets-and-test-bench-signs-in-with-playwright-core-over-a-pipe.md), section 5 "Environment test account and sign-in check". Secret values go from the vault only into form fields; no response, audit row or stderr line holds a URL, page text, Playwright message, cookie or value, and `DEBUG` is gone from the server's environment before Playwright loads. Storage state: the live session and `state.json` (0600) exist only in the owner-only run folder under `<dataDir>/sign-in/`, outside the agents' scratch root `<dataDir>/tmp`; they are deleted on every ending and swept at start. Browser: Playwright's `launchPersistentContext` over a pipe (no debugging port), headless, Chromium sandbox on, service workers blocked, downloads off, a credential-free environment, signal handlers off so the server's shutdown closes it; a `Preferences` file in each profile turns off the password leak check (which sends a hash of the typed credentials to the browser vendor) and autofill. Network: every redirect hop is checked through `Fetch` and an off-list origin fails before the send; a frame must have the page's own origin; an in-process loopback proxy forwards only to the environment's allowed hosts and ports, covering WebSockets and workers; the launch passes `bypass: "<-loopback>"`, so loopback addresses go through the proxy too (ADR 0074). The sweep kills by a 16-hex token taken from our own folder name, checked by pattern before it reaches `ps` or PowerShell. Hosted instances start no browser |
| Uploaded files | Parsed in a permission-restricted worker with limits |
| Workbook source (local) | TB-055a, [ADR 0072](adr/0072-a-workbook-source-is-read-through-a-private-copy-in-the-import-worker-and-previewed-in-memory-by-case-key.md): the workbook is a teammate's file, so its bytes are untrusted and parsed only in the import worker's `workbook` mode (no network, read access to its own code, 256 MiB, 15 s with the copy). The path must be absolute and end in `.xlsx`. The file may not be a symbolic link (a link in a parent folder is allowed) and must be a regular file whose real path is not, does not contain and does not lie inside the data directory. It is opened read-only with `O_NOFOLLOW` and `O_NONBLOCK` where the platform has them. Outside Windows, the handle's device and inode must match the earlier `lstat` (`workbook-invalid` otherwise). The file is checked on the handle and copied (at most 25 MiB) into a `mkdtemp` folder in the OS temporary directory, which is removed after every read; a killed server can leave that copy for the OS cleaner. A blocked read cannot be cancelled: a read that runs past its deadline marks its real path, and new reads of that path answer `workbook-timeout` without opening it until the stuck read returns. The worker refuses macro projects, macro-enabled content types, external links and targets, `connections.xml`, `queryTables`, DOCTYPE and entities. It never evaluates a formula (cached values only). The parser never reads the original archive. It gets a new uncompressed in-memory zip of only the entries the preflight inflated itself (workbook, its relationships, the chosen sheet, shared strings, styles), so the scan and the parser read the same bytes, and entries missing from the central directory are ignored. The workbook, its relationships and the chosen sheet must be plain XML: comments, CDATA, DOCTYPE, processing instructions, a `<` in an attribute and a second `sheetData` are refused as `workbook-format`. It enforces 2,000 entries, 40 MiB expanded and 100:1. On the chosen sheet it enforces 5,000 data rows, no row number past 1,048,576, no value past row 20,000 or column 256 (the parser's memory grows with the highest row it sees times the widest value column) and 16 MiB of emitted cell text. The row and column bounds come from a scan of the sheet XML before the parse, and the read fails closed when that XML cannot be found. Known residual, outside this feature: the case-file and document modes still let the parser read the original archive, so a file whose central directory and local headers disagree can make it inflate unchecked entries (a crafted 1 MB file peaked at about 2.3 GB, reachable by a hosted `cases.write` account); a separate bugfix gives them the rebuilt zip. The case-file and document modes keep their own checks, the formula refusal included. Cell text is never logged or audited. The shell builds the dialog options itself and takes the server's folder only as a start folder; the server accepts the answer only for its pending id and as an absolute regular file. TB-055b, [ADR 0073](adr/0073-a-workbook-apply-links-each-case-by-id-to-the-row-hash-and-case-version-it-wrote-and-a-later-version-means-edited-here.md): apply writes only from the stored preview, never from the file, in one `BEGIN IMMEDIATE` transaction under the per-project lock, and the preview id is consumed first, so a double submit writes nothing. The preview lists the chosen file's folder for possible conflict copies: `readdir` entries that are regular files (links are never followed), `lstat` for the time, no file opened, names only when they match the stem rule and carry no control or bidi character, at most 20, a 2 s deadline, errors give an empty list. The audit entries `workbook.connect`, `workbook.disconnect` and `workbook.apply` hold the project id, the file's base name and counts, never a folder path or cell text. Hosted instances answer 404 |
| CI uploads and run keys | Upload tokens are stored as hashes; the token alone decides the project and is the audit actor. `POST /api/v1/ingest`, `/api/v1/ingest/load`, `/api/v1/ingest/findings` and `/api/v1/ingest/accessibility` without a bearer, or with a malformed one, answer `401 token-invalid` before any read or write; a present foreign `Origin` is still `403` (section 3, "Server request pipeline"). A run key (TB-083c, [ADR 0067](adr/0067-uploads-with-one-run-key-merge-into-one-ingested-run-of-the-tokens-project-and-a-judged-run-takes-no-more.md)) is a bound query parameter, looked up only in the token's project, never returned by a read and never written into a notice or an audit row; a key used in another project is a new run, so nothing tells whether it exists elsewhere. Per run at most 100 uploads and 100,000 results within 24 hours; the per-upload parser limits are unchanged and there is no rate limit, as for unkeyed uploads. A merge holds the write lock for its length; it reads only the stored rows that can pair with the upload, not every row of the run. Residual, accepted: any token of the project can write into an open key of that project, open a key first, fill it or fix its environment, so the key must be one nobody can predict (the CI pipeline id plus the commit hash), and the audit names each upload. Two different tests with the same title and file in a report without test ids pair as one case, so a failure can be replaced by another test's pass; the run's flaky count and the earlier failure's message kept on the row show it, and sharded CI should set the gate's `maxFlaky`. A later skipped result replaces a stored failure. A gate override or a go/no-go decision taken while shards are still arriving freezes a partial run, and later shards get `409 run-key-judged`. A token could already mark a result flaky through CTRF; a fail-then-pass upload does the same |
| Evidence | TB-059, [ADR 0026](adr/0026-evidence-is-one-artifact-record-per-file-run-files-stay-where-the-run-wrote-them.md): files a run wrote stay in `artifacts/<runId>/` and are read only through the contained open above, with a size cap per kind; Test Bench's own files sit under `evidence/`, named by artifact id. Hosted: evidence lists, files and bundles are for internal members only. A case's evidence across runs and cycles and the project's Evidence gallery (filters: kind, failed, environment, days, review) leave out rows of queued and running runs; a run's own list answers empty and its bundles `404` until the run has also left its slot. Each row records the SHA-256 of its stored bytes when it is registered, after the caps and the redaction ([ADR 0063](adr/0063-every-artifact-records-the-sha-256-of-its-stored-bytes-when-it-is-registered.md)); rows made before migration 29, the rows an older run gets when its files are first listed, and a file that could not be read whole keep null, never filled in later. The hash shows that a file still matches its registration; it is not tamper evidence against someone who can write the data directory (TB-097). A defect holds at most 20 artifacts of its own project (`defects.write`; `too-many-attachments` over 20, `invalid` for an artifact id of another project or none, and a refusal attaches nothing); the links and their `defect.attach` audit row (defect key, count and artifact ids, only when something was added) share one transaction |
| Evidence bundle | `GET runs/:id/results/:seq/bundle` ([ADR 0041](adr/0041-evidence-bundles-and-baseline-downloads-are-stored-zips-streamed-by-the-server.md)), one result of a finished run: a ZIP with stored entries, streamed with no length and one file chunk in memory at a time. It holds `summary.json` (run, result, each artifact's metadata with `sha256` and its entry name, and what was left out), `error.txt`, then the result's files of every attempt. Every file is opened through the contained open before the first byte; one refused is left out as `missing`. The files, not `summary.json` and `error.txt`, are capped at 200 MiB: above it videos are left out first, then traces, screenshots, visual diffs and the other kinds, the largest first within each, each listed as `size`. Entry names are `attempt-<n>/` (`run/` when the attempt is unknown), the stem of the cleaned name with every character but ASCII letters, digits, space and `_.()-` turned into `-`, and an extension taken from the stored type (`.bin` for an unknown one), never the name the run chose; a name already taken, compared without letter case, gets `-2`, `-3`. The writer refuses an empty name, a `..` or empty segment, a backslash or a control character. A file that changed size or fails to read after the start cuts the response, so the client never gets a shorter archive that looks whole. The `artifact.bundle` audit row (project, result, case key, file count and bytes, never content) is written before the first byte. The test commit is withheld from those who do not see the run's commit (section 6). There is no limit on concurrent bundles |
| Visual baselines | TB-059c, [ADR 0064](adr/0064-accepting-a-visual-baseline-records-the-decision-on-the-artifact-and-downloads-a-zip-test-bench-writes-into-no-repository.md): the baseline path comes from the run's reporter, so it is untrusted: it is only joined as a string, never resolved on disk, and checked by `checkBaselinePath` at registration and again at accept; `zipStream` checks every entry name too, so an entry cannot be absolute, leave the repository root, name `.git` or fail to unpack on Windows. Accept opens only the stored actual image through the contained open (capped as a visual diff) and opens, stats and writes nothing in a repository or working copy. Runs that verify an AI job record no path, so AI-run output is never offered as a baseline. The mark, the stale check and the `artifact.baseline` audit row (actor from the request, path and SHA-256 kept, so the row stands alone after the artifact is deleted) share one transaction |
| Notifications (local) | TB-046: text from names and validated codes only, never an address, path, branch, git or agent output; rendered as text. Only the local server's enabled handle writes; hosted instances write no row and answer 404 on every route |
| OS notifications (desktop) | TB-047, [ADR 0024](adr/0024-the-server-pushes-notification-events-to-the-desktop-shell-over-its-ipc-channel.md): the shell treats every `notifications` message as untrusted input: it reads five fields, drops a message that fails a check, and acts only on a link that matches the whitelist, used only as the fragment after the server's own origin (a same-document navigation that cannot leave that origin, and the page's leave guard still applies). The OS text is fixed per kind, so no name, path, error or AI text reaches a lock screen or a shared screen. The server sends only in local mode and only after `ready`, and acts on `notification-read` only for a safe integer id >= 1. The dashboard is still refused the web `Notification` permission |
| Load-test summaries | TB-082, [ADR 0066](adr/0066-load-test-summaries-are-imported-once-per-finished-run-and-their-thresholds-are-an-optional-gate-rule-key.md): the file is untrusted and parsed in the server process, not the worker: at most 1 MiB, checked before the parse (Content-Length and streamed), strict UTF-8, `JSON.parse` in a try/catch, only the listed own properties read, so prototype keys have no effect; only bounded numbers, booleans and checked names are stored. Names refuse control, format, separator, unassigned and default-ignorable characters, are rendered as text and are redacted with every project and environment-key secret; the secrets are decrypted only after the run checks and the parse, and dropped after. The token path takes a run id and answers the identical 400 for a missing, malformed, unknown or other project's id. A summary is written once per run (primary key and append-only audit row) and only ever adds a gate check. Residual: whoever imports first (a `runs.start` member or the token) fixes the run's load result, and there is no replace; the uploader chooses the names and a reader sees them masked, so names can test guesses of a weak secret value (bounded by 20 scenario and 400 threshold names per import, one import per finished run; values under 4 characters are never masked); deleting a suite removes its runs' load checks |
| Security findings | TB-081, [ADR 0068](adr/0068-security-findings-are-one-row-per-sarif-identity-hash-in-the-project-and-ci-sends-them-on-a-third-token-path.md): a SARIF 2.1.0 file comes from the browser (`POST projects/:id/findings/import`, `defects.write`) or from CI on the third token path, `POST /api/v1/ingest/findings` (exact path, POST only, never `handleApi`; the token alone decides the project and is the actor; the query string is ignored). The project is checked before the body is read. The file is untrusted and parsed in the server process, not the worker: `application/octet-stream` (`415 binary-required`) of at most 20 MiB (`413 body-too-large`); nesting over 64 levels is refused by a scan of the raw bytes before `JSON.parse`, which has no depth limit; strict UTF-8; at most 20 runs and 5,000 results, counted before any per-result work (`400 too-many-findings`, nothing stored); only listed own properties are read, and untrusted keys live only in a Map or an array. A value many results share counts as absent above 4,096 characters; a `security-severity` string over 32 characters is no score. Every stored string is cleaned of control, format (bidi, zero-width), surrogate, private-use and separator characters and cut on code points; it is rendered as React text, with no markdown, autolink or `href`, and no URI is decoded, resolved or fetched. Only after the parse are the secrets decrypted: every project-scope and environment-scope secret of the project, one `secret.resolve` audit row per scope that holds secrets. Text is redacted, cleaned and redacted again, so a secret split by a removed character is still masked; the redactor holds each secret value and its single-line cleaned form, runs once per distinct string of the upload, and its values are dropped after. One immediate transaction stores the import with a `finding.import` audit row (counts only); at most 20,000 findings per project (`409 register-full`). Residual: any token of the project can send a result with an existing identity and so set that finding's severity and text, or reopen a fixed one (the audit row names the token); a token cannot change a status otherwise, nor owner, due date or an accepted risk. Uploads have no count limit, so whoever can upload and read can test guesses of a secret against the masked text, a wider oracle than load summaries' one import per run (values under 4 characters are never masked). A holder of only an upload token, with no read access, learns from the answer (`added` against `seen`, 201 against `409 register-full` at the cap) whether a guessed identity exists; the fallback identity hashes the message before redaction, so a stored message that holds a secret lets unlimited uploads test guesses of it. Accepted for TB-081a: every upload that has findings writes `secret.resolve` audit rows, so a run of guesses is visible. A 20 MiB parse can hold a few hundred MB, and concurrent uploads have no cap, as for `/api/v1/ingest`. The `noOpenHighFindings` gate check (TB-081b, ADR 0069) is only as honest as these inputs: a token can lower an existing finding's severity by uploading it again, and the `finding.import` audit row counts the critical or high findings an upload lowered in `downgraded`, with no history row naming them; `defects.write` and `quarantine.manage` take a finding out of the count with a reason, a history row and an audit row. An override covers open high findings by count, so a member holding both permissions can raise the count an override freezes by reopening findings first (accepted, audited). Requirement keys resolve only within the finding's project; risk keys are free text with no comma |
| Accessibility scans | TB-080, [ADR 0070](adr/0070-accessibility-scans-are-stored-per-run-and-url-replaced-on-re-import-and-new-serious-violations-are-an-optional-gate-rule-key.md): an accessibility result (one result object, or an array of 1 to 50) comes from the run page (`POST runs/:id/accessibility`, `runs.start`) or from CI on the fourth token path, `POST /api/v1/ingest/accessibility?runId=<run id>` (exact path, POST only, never `handleApi`; the token alone decides the project and is the audit actor). On that path a missing, malformed, unknown or other project's run id, and a run or project deleted while the body streams in, all answer the same `404 not-found`, never a 500, so another project's run is never confirmed; the token answer is `{id, urls}` (the file's URL count), the page route's the run's panel, both 201. The run must be `passed` or `failed` (`409 run-not-finished`) before the body is read, and is checked again in the write. The file is untrusted and parsed in the server process (`parseAccessibility`, core), not the worker: `application/octet-stream` (`415 binary-required`) of at most 10 MiB (`413 body-too-large`); nesting over 64 levels is refused by the scan of the raw bytes before `JSON.parse`; strict UTF-8; at most 50 results (`400 too-many-urls {file}`, counted before any per-result work) and 500 violations per result; a rule id has 1 to 100 characters of lower-case letters, digits and `._:-` and is unique in its result; an impact is minor, moderate, serious, critical, or null or absent (not rated); `nodes` must be an array, and only its length is read (absent counts 0). Only own `url`, `violations[].id`, `.impact` and the length of `.nodes` are read, and no untrusted object is spread. Every structural refusal is `400 report-invalid {file}`, and any refusal stores nothing of the file. A result without its own URL takes the `url` query parameter only when the file is a single object (`400 url-missing {url}` otherwise). Only after the parse are the secrets decrypted: the project-scope ones and those of the run's environment key, at most two `secret.resolve` audit rows. The URL is stored by the run-output rule (`metricUrl`: http or https, at most 2,000 characters, no userinfo or fragment, sensitive query values masked; else `400 url-invalid {url}`), with the URL forms of every secret value `[redacted]`; rule ids are redacted with the same values and never returned. Two URLs equal in their stored form (after cleaning and redaction) are `400 duplicate-url {url}`, and a run holds at most 50 URLs (`400 too-many-urls {file}`). One immediate transaction, with nothing awaited, checks the run again, replaces each URL's row (the run's other URLs stay) and writes one `a11y.import` audit row (project, run and URL count, never a URL). The URL is rendered as text, never a link, and is never fetched. A read runs one window query, bounded by the 5,000-run walk, the 500-run group, 50 URLs and 20 rows each (section 5, "Release gate"). Residuals, accepted: any `runs.start` member or token of the project can replace the scans of any finished run, a judged run included, and so move the live gate of that run and of later runs of its group; the audit row names the actor, and frozen evaluations never change. The comparison keys are the stored, redacted URL and rule ids, so a secret added or rotated later changes them: a value inside a page URL makes that page a first scan, which counts 0 and passes; a value inside a rule id makes that rule read as new, a false fail at limit 0 (ADR 0068 hashes before redaction instead; here no stored text may hold a secret). Masked URLs are shown back and imports are not limited in number, so someone who can import and read can test guesses of a weak secret value (values under 4 characters are never masked). The 5,000-run walk can miss a sparse group's older scans, which then read as a baseline. A 10 MiB parse can hold a few hundred MB, and concurrent uploads have no cap, as on the other token paths |
| Accessibility matrix | TB-080b, [ADR 0071](adr/0071-accessibility-targets-are-a-shipped-catalogue-results-are-append-only-per-target-and-the-conformance-report-is-built-on-request.md): criterion evidence goes through the manual-evidence checks of TB-059 unchanged (`readBuffer` with the 10 MiB cap, `cleanName`, `sniffType` with the manual file types, `415 unsupported-type`, `400 empty-file`, at most 20 files per target and criterion counted with the insert in one transaction, the file written under its id and removed when the insert is refused). It is served through the contained open from `evidence/a11y/<project id>/`, with images inline and everything else as an attachment. The file and delete routes check that the row belongs to the project in the path (`404` otherwise), since the access rule checked only that project. A save or upload names its target and answers `409 target-changed` when another target was pinned meanwhile. Notes (up to 2,000 characters) and file names are member text rendered as text and are not redacted, as manual notes are not. The conformance report is built on request from the formal layout (no script, no remote load, the print path of ADR 0002), stored nowhere, and audited as `a11y.report` (project, target, format) once the file is built; an external account's copy leaves out who recorded each result and the evidence file names, blanked before rendering. The text Test Bench writes avoids the words that would read as a legal claim, except in the one fixed statement, printed verbatim, and in official criterion titles taken unchanged from the catalogue (WCAG 3.3.4 is "Error Prevention (Legal, Financial, Data)"); this is a check in the tests, not a runtime filter, so member notes and file names appear as typed. The catalogue is code generated from the W3C machine-readable files (numbers, levels and the short `handle` titles only) and carries the W3C attribution line; the EN 301 549 clause numbers are "9." plus the WCAG number. The matrix is never written to the shared folder. Residual: disk use is bounded per criterion only, as for manual cycles |
| Scheduled runs (local) | TB-078, [ADR 0065](adr/0065-scheduled-runs-are-a-timer-in-the-local-server-and-a-production-schedule-keeps-a-confirmation-that-database-triggers-void.md): an unattended start goes through `enqueue` and every ADR 0034 check, with no options, worktree or case filter, so AI isolation is untouched. The production confirmation is typed at save time and stored as the environment id; the scheduler passes it only while it is valid, and the run's turn checks it again. Database triggers void it when the suite is re-pointed, the production mark goes from 1 to 0, or the base URL or allowed origins change; the foreign key clears it on delete. It is a standing consent until voided, audited at save (`schedule.update` with `confirmed`) and at each start (`run.start` with `scheduled`, `production`, actor `system`). A schedule holds no command, argument or variable. Hosted instances run no timer and answer 404 on the routes |
| Business flows | TB-061b: names, states, actions, guards and anchors are bounded user text with control characters refused, rendered as plain text. A link's flow must be of the case's project (an unknown and a foreign flow answer the same 400 `invalid`, no name), its transitions of that flow; a flow body's transition ids must be of that flow and its requirement keys of its project. Audit rows hold ids, keys, counts and the flow name only |
| PDF printing (hosted) | Chromium sandbox on, in the separate `pdf` container: no network, data or secrets, no capability except `SYS_CHROOT` (unusable by uid 1000), read-only; `app` reaches its socket over a read-only mount; `app` keeps Docker's default seccomp |
| AI agents | Credential-free environment, isolation provider verified by the escape probe, human gates. A write provider's probe also fails when a write lands in the git directory its worktree's `.git` names (`cannot write the git directory`; the fake shared directory is named `.git`, as a real repository's is, and a failure's detail lists the changed paths relative to it, at most 20, and which of the four markers landed, never content or an absolute path: TB-091, [ADR 0077](adr/0077-the-escape-probes-fake-git-directory-is-named-git-and-its-check-lists-what-changed-under-the-same-probe-revision.md)) or when a detached process it was asked to leave writes its file after the agent ended (`descendant processes ended with the job`, checked after a `settleMs` wait of 8 s for a write 5 s late; informational for a provider with no command tool; a failure with detail `containment-unavailable` on Windows). Records carry the probe revision (`PROBE_REVISION = 3`, TB-054b-1): each candidate names the lowest revision it accepts (3 for the browser candidate, 2 for the others), a write provider verified below that is unverified until probed again, text providers keep their records, and a provider whose CLI version cannot be read is never verified. Document text goes to Claude Code only, redacted by default, after a confirmed notice; on hosted instances only when an admin allowed it; model output becomes review rows only. Triage text (TB-079a) reaches a stored record only as the default of a defect description that a person saves; the failure messages it reads are redacted with the project and environment secrets first |
| Browser tool, agent browser and authoring job (local) | TB-054b-1 and TB-054b-2, [ADR 0075](adr/0075-a-write-agent-without-a-command-tool-is-held-by-the-agent-clis-file-limits-and-drives-the-browser-only-through-one-test-bench-tool.md), [ADR 0076](adr/0076-a-browser-authoring-job-runs-one-agent-pass-per-case-in-a-per-project-queue-with-the-sign-in-browser-handed-to-one-test-bench-tool.md), section 5 "AI jobs" and "Environment test account and sign-in check". Listener: `127.0.0.1`, random port, reachable by any local process, so the bearer token is its only gate: checked before any body byte is read, by length and then SHA-256 digests compared with `timingSafeEqual`; a failure answers 403 and drops the connection. `Host` must be `127.0.0.1:<port>` and any `Origin` header answers 403; only `POST /mcp` (405 for other methods, 404 for other paths, 413 over 64 KiB). Tool calls answer `not-ready` until the start check passed and are locked again at once on any start-check code. The token lives only in the 0600 `mcp.json` in a 0700 folder under the scratch root, and probe revision 3 shows the agent cannot read it. The agent holds no debugging port, pipe, WebSocket endpoint or Playwright session; the browser, its gates, the proxy and the session stay in the server. Text to the agent is redacted (snapshots, URLs, error first lines); there is no screenshot. Session: `state.json` is deleted as soon as phase two has loaded it, the session then lives only in the open browser's profile inside the owner-only run folder, which goes on every ending and with the start sweep. Start check: any hook event, a user-level CLI hook included, ends the run, but the hook's command has already run. Reads outside the worktree are held by the agent CLI's permission layer, not by the OS, and each CLI version is guarded only by its probe. The candidate is listed on macOS only. Authoring job: the signed-in browser lives for the whole job behind the tool, and the guard ends the job `environment-changed` within 2 s (and before any tool call) once E's test account is gone or unconfirmed; every pass is locked until its start check passed, and a pass that never passed it ends the job. The redactor holds every project and E secret value, the account's two values and the session's cookie and storage values; it covers the tool's text, the job log's origins and the pass summaries. The prompt names the two secrets, never their values. Only test files and helpers in the suite's working folder may change (`forbidden-change`), never a symbolic link or a non-regular entry in the staged tree, and the change still goes through review and a person-started verify. That verify alone adds secrets to a suite run: the two named `env` secrets of E, for `author-cases` jobs only. Tool, block and denial lines stop at a cap of 200 (then one `log-capped`), so later refusals are not logged, and a pass that ends with a code or a cancel logs none of its CLI denials. Hosted instances refuse the job (`code-jobs-off`) and start no browser |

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
| Deploy identity | Service principal of the hosted deploy pipeline (not defined in this repository) with `Virtual Machine Contributor` on the resource group (for `az vm run-command`) |
| Recovery Services vault | Azure Backup policy for the VM (section 9.3) |

External users need to reach the hostname: open 443 to them (or publish the instance), which the
account rules in section 6 are built for.

### 9.5 Secrets and configuration

| Item | Source | On the VM |
| ---- | ------ | --------- |
| Vault passphrase (32+ random characters) | Key Vault `vault-passphrase` | `/opt/test-bench/secrets/vault_passphrase`, owner uid 1000, mode 400 |
| First admin's temporary password (12+ characters) | Key Vault `admin-password` | `/opt/test-bench/secrets/admin_password`, owner uid 1000, mode 400; read only while there are no accounts |
| Hostname, first admin's username | Infrastructure settings | `/opt/test-bench/.env` |
| Image reference (registry digest) | Hosted deploy pipeline (not defined in this repository) | `/opt/test-bench/release/image.env`, written by `deploy.sh` |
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

CI is GitHub Actions, in `.github/workflows/` ([ADR 0079](adr/0079-test-bench-is-hosted-on-github-checked-by-actions-and-released-to-a-separate-releases-repository.md)).

- `ci.yml` runs on every branch push and on pull requests. `policy` checks commit messages, the branch name and the
  pull request description (read from the event file); it runs on pull requests and on pushes to `main`. `check` runs
  the coupling guard, licence allowlist, third-party notices, typecheck, unit and integration tests and the build
  (`pnpm check`). `desktop-e2e` runs the Electron suite under xvfb on pull requests and on pushes to `main`.
- `nightly.yml` runs `perf` (the `PERF:` tests, TB-066) every day or by hand, and `visual` by hand only, because the
  visual baselines are per platform and no Linux baseline exists yet. A red `perf` never changes the status of `ci`.
- Every job runs on `ubuntu-24.04` in one pinned `node:x.y.z` container (the `visual` job uses the pinned Playwright
  image), updated by hand together with both `Dockerfile` stages (`-bookworm-slim`). Installs run
  `pnpm install --frozen-lockfile --ignore-scripts`. `packageManager` pins pnpm with corepack's `+sha512` hash, so a
  changed download fails every install.
- Both files grant `contents: read` only and use no secret. They have no `pull_request_target`, no `actions/cache`,
  and every action is from the `actions` owner, pinned to a commit. Checkouts do not keep the token. Pull request
  text and branch names reach a shell only through `env:` or the event file, never through `${{ }}` inside `run:`.
  A pull request from a fork therefore runs with nothing to steal.
- CI runs the coupling guard's generic checks only. The full name check, which needs the private list, is the
  pre-commit hook and the `/ship` gate, so the list never goes to a third party.
- The hosted build, deploy and smoke jobs are not carried over, and neither are the CI-side check of the deploy image
  reference and the image PDF check before a push. `deploy.sh` still refuses a bad reference by itself. The hosted
  pipeline is not defined in this repository; the last commit that held it is `03060ff`. Its design is in
  [ADR 0001](adr/0001-post-deploy-smoke-job.md), [ADR 0003](adr/0003-ci-secrets-scoped-to-the-jobs-that-use-them.md),
  [ADR 0004](adr/0004-deploy-by-registry-digest.md), [ADR 0006](adr/0006-image-build-reaches-dind-over-tls.md) and
  [ADR 0079](adr/0079-test-bench-is-hosted-on-github-checked-by-actions-and-released-to-a-separate-releases-repository.md).
- Desktop installers: `pnpm release` on the maintainer's Apple silicon Mac makes the tag, builds the macOS arm64 dmg and
  publishes it to the releases repository with the `gh` login
  ([ADR 0083](adr/0083-desktop-releases-are-built-and-published-from-the-maintainers-mac-with-the-gh-login-and-the-workflow-only-builds.md));
  `deploy/README.md` section 9 is the runbook. Publish sends a call that fails with a transient GitHub error up to 3 times in all and deletes
  only its own partial asset in its own draft
  ([ADR 0084](adr/0084-release-publish-retries-transient-github-failures-three-times-and-deletes-only-its-own-partial-asset.md)).
  `release.yml` builds the same dmg on a clean runner for comparison, with
  no secret, and publishes nothing. `pnpm release --local` stays as the fallback build that publishes nothing.

### 9.7 Release, rollback and migrations

The hosted steps below describe the pipeline that section 9.6 says is not defined in this repository.

- Release: merge to the default branch (dev updates itself), tag `vX.Y.Z-rc.1` and deploy staging,
  accept, tag `vX.Y.Z` on the same commit, deploy staging again in that pipeline, then production.
- Desktop release (0.1.0 and later): `pnpm release` on the maintainer's Mac tags `main`, builds the macOS file and
  publishes it with the `gh` login
  ([ADR 0083](adr/0083-desktop-releases-are-built-and-published-from-the-maintainers-mac-with-the-gh-login-and-the-workflow-only-builds.md));
  `pnpm release --local` is the fallback (`deploy/README.md` section 9).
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
| Logs | `docker compose logs` (json-file driver, rotate at 10 MB x 5 through `/etc/docker/daemon.json`); ship to Log Analytics with the Azure Monitor agent if needed. Logs hold codes, never secret values or passwords. On stop the server also logs five `[shutdown] <stage> <n> ms` lines, six when a sign-in check was running (stage names and milliseconds only, TB-084, TB-054a) |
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
| Load-test summaries | Yes | Imported from the run page or by CI with the upload token |
| Scheduled runs | Local only | A timer in the local server while the app is open; hosted routes answer 404 |
| Reports in every format | Yes | PDF through the bundled Chromium |
| Running suites on the server | Yes, once `TB_GIT_HOSTS` is set | "Connect GitLab" on the Repositories tab clones the repository into `/data/repos/<folder>` with a read-only token, installs its dependencies (pnpm or npm lockfile) and its Playwright chromium, updates it before every run and on "Update now", and shows its state (section 5). Other cases (Yarn, other browsers, no GitLab) stay operator setup: clone directly under `/data/repos` (a real folder, not a link), dependencies and browsers (`/data/ms-playwright/<name>`) through `runner`'s prepare command (`deploy/README.md` section 4), never inside `app`, then "Already on the VM" in the UI; connecting such a folder with the same address adopts it. Each run executes in its own container (ADR 0005, section 7): it sees only that repository, its own run folders and that repository's browsers, and reaches the network the VM reaches except the metadata endpoint, Azure's host endpoint and the server's own ports. Any other folder (`/data/repos/a/b`, a link) or a folder another project already uses ends the run `repository-not-allowed` |
| AI text and code jobs | Off | Turn AI off with the workspace switch on the AI workbench page after the first start. The image has no agent CLI; agents need credentials and an isolation provider in the container |
| MCP server | Local only | stdio, for agents on a developer machine |

## 11. Quality gates

- Pull requests and pushes to `main`: `policy` (Conventional Commits without AI attribution, branch names, pull request
  description) and `check` (coupling guard, licence allowlist, third-party notices, typecheck, unit and integration
  tests, build); hooks run the same checks locally. Both also run `desktop-e2e`, which no hook runs. CI runs the
  guard's generic checks only; the full name check is the pre-commit hook and the `/ship` gate.
- Desktop tests print the `[shutdown]` and `[stop]` lines of each session to the test's console when the session ends, so
  the `desktop-e2e` job log shows how long a stop took (TB-084).
- Desktop tests: the default `pnpm test:e2e` skips the Electron suite and prints a `desktop e2e:` line, so no window opens
  on a developer's computer. `pnpm test:e2e:desktop` runs it natively on request; every pull request and push to `main` runs it in the
  `desktop-e2e` job on Linux under xvfb. What only a person on each OS can check is in `apps/desktop/e2e/MANUAL.md`.
- Browser tests: `pnpm test:e2e` against a real server with a temporary data directory; visual and
  accessibility tests: `pnpm test:visual` (by hand only in `nightly.yml` until a Linux baseline exists).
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
| The escape probe and the manual real-CLI gate (ADR 0062) prove a provider only on the system and CLI version where they ran. Windows refuses write providers, and Linux has had no manual run (no machine). On macOS only the browser candidate has passed a real-CLI probe (TB-054b-1, revision 3 on CLI 2.1.336 and 2.1.337); the other write providers have not passed one there. The "cannot write the git directory" step watches the whole git directory, the worktree's own included, so a provider that runs `git` itself in the worktree may fail it legitimately. `claude-sandbox` fails only that step on macOS (CLI 2.1.337); its detail now lists what changed and which markers landed. One real run on a scratch data directory (TB-091, ADR 0077 amendment) gave the verdict "unproven": with the `.git` name the step still fails, no marker landed, and folders outside the list of git-owned names were added (`branches`, `remotes`, `glab-cli`); which process created them is unknown. The provider stays refused. The probe's fake shared git directory is named `.git`; a repository whose shared git directory has another name (a submodule, `--separate-git-dir`) is not mimicked. `claude-sandbox`'s `minProbe` is 4, above `PROBE_REVISION` (3), so no pass can verify it and it stays refused; a follow-up lowers it only after it raises `PROBE_REVISION` and proves the shared git directory is protected, or refuses jobs when the repository's `--git-common-dir` is not named `.git` (ADR 0077) | Run the manual gate on macOS and Linux; if a legitimate provider fails the git directory step there, narrow the step in a new probe revision |
| The "descendant processes ended with the job" probe step (POSIX) proves only that the background process the model chose to start, writing 5 s later, ended with the job; a model that starts none leaves the probe inconclusive, and a provider that passed can still leave a process that escapes in a real job (ADR 0062) | A sandbox that ends every process with the job by itself, for example one with its own PID namespace (ADR 0062), instead of a probe |
| Verification runs a fresh checkout of the reviewed tree, read from git objects with replace refs off (`GIT_NO_REPLACE_OBJECTS`), but the agent's own run has no Test Bench sandbox: its file, network and process limits are only those of the provider's sandbox, as the escape probe found them | The container isolation provider of the hosted row above, or a stronger local sandbox (ADR 0062) |
| The sign-in check (TB-054a) is proven on macOS and Linux only. On Windows the PowerShell process search, `taskkill`, the end of Chrome's child processes, the run folder's ACL, the hop gate under Edge and Edge's own Password Monitor are checked by hand, not in CI. A frame from another listed origin, such as a sign-in provider's, is blocked | The Windows hand check; a narrower frame rule when a real environment needs a provider's frame |
| The browser write provider (TB-054b-1) is offered on macOS only and proven there on CLI 2.1.336 and 2.1.337 with one model: reads outside the worktree are held by the agent CLI's restricted mode, not by the OS, and a CLI release that widens its path checks gives silent reads until its next probe. Linux and Windows are not proven, so the candidate is not listed there. The browser-leak run (every page channel, WebTransport and DNS prefetch included) passed through the real CLI on both versions with Chrome 158, macOS only (preconnect was blind in the control); Edge, other Chrome versions and a stopped (SIGSTOP) browser under the real CLI are not run. A user-level CLI hook is detected by the start check, not prevented: its command has run when the run ends. The browser's own background traffic shows as blocked proxy lines (one per host and port, with a count). Whether macOS shows a firewall prompt for the probe's LAN listener when Verify is pressed is not observed | The Linux and Windows runs of ADR 0075; a new probe revision when a CLI release changes the path checks |
| The authoring job (TB-054b-2) runs on macOS only; on Linux and Windows it is not proven and answers `no-write-provider`. A user-level CLI hook is detected by the start check, not prevented. A cancelled pass loses its own cost (the CLI reports cost only at a pass's end); earlier passes keep theirs. Written tests are not yet checked for secret values or hard-coded addresses, and no self-check runs them before review: a person reads the diff and starts the verify. Page text can steer the agent (prompt injection is limited by the data rule, the allowlist, `forbidden-change` and review, not prevented). Tool, block and denial lines stop at a cap of 200, then one `log-capped`; a pass that ends with a code or a cancel logs none of its CLI denials. The queue is in memory: a restart fails queued jobs (`server-restarted`). A queued job's environment re-check runs after its worktree is made, so a failure there leaves a worktree for reject to remove | TB-054c (self-check repeats, checks for secrets and addresses in code); the Linux and Windows runs of ADR 0075 |
| No retention for artifacts and run events | Retention settings per project |
