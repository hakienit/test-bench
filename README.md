# Test Bench

A local-first web dashboard and AI workbench that manages every testing layer (manual, unit,
component, integration, API, E2E, visual, performance, accessibility) for many projects. Projects are
added in the Test Bench UI; no project depends on Test Bench and Test Bench depends on no project.

Decisions and milestones are in [docs/roadmap.md](docs/roadmap.md); the architecture and the hosted
deployment (dev, staging, production) are in [docs/architecture.md](docs/architecture.md), with the
operations runbook in [deploy/README.md](deploy/README.md).

## Install

Test Bench 0.1.0 is a desktop app for macOS (Apple silicon). Download the installer and `SHA256SUMS` from the
[release page](https://github.com/hakienit/test-bench-releases/releases), check the file, then follow the steps in the
[install guide](docs/install.md#download-and-check): the installer is unsigned, so macOS warns on first open
([macOS](docs/install.md#macos)). A release carries the macOS (Apple silicon) installer only. Upgrade and uninstall: [docs/install.md](docs/install.md#upgrade). Not covered:
[Intel Macs, Windows on ARM, Linux arm64](docs/install.md#not-supported-in-010).

The hosted team instance (`deploy/`) is not part of 0.1.0.

## Status

- M0: repository skeleton, CI and the coupling guard.
- M1: design system [`packages/ui`](packages/ui) (React Aria Components, Tailwind v4, Lucide icons,
  Inter) with Storybook, and the app shell [`apps/web`](apps/web).
- M2: owner-only data directory and SQLite store ([`packages/core`](packages/core)), encrypted secret
  vault ([`packages/vault`](packages/vault)), versioned local REST API ([`apps/server`](apps/server)),
  `test-bench` CLI ([`packages/cli`](packages/cli)) and the Projects and Settings pages.
- M3: suites and runs. [`packages/runners`](packages/runners) runs the project's own Vitest, Playwright
  and Lighthouse CI with Test Bench reporters (live progress plus a CTRF report), injects secrets as
  variables or owner-only files, redacts them from everything stored, and ends the whole process tree on
  timeout or cancel. The server queues runs, reruns failed Playwright cases, lists screenshots, finds
  flaky cases and ranks them by flaky rate (the share of a case's finished results in the last 7 or 30 days that
  passed only after a retry; the Flaky view of Cases and each case's detail show it, per day with a chart); the
  web app adds Overview, Runs, run detail and History.
- M4: test management. Versioned case repository with requirements and a traceability matrix
  (requirement, case, latest automated and manual result, defects); automatic case checks with a
  score and verdict on each case's Review tab; case import and export in JSON,
  CSV, XLSX, PDF and DOCX through a sandboxed parser ([`packages/cases`](packages/cases)); plans,
  cycles and keyboard-first manual execution; run comparison and failure groups; quarantine with a
  gate; defects linked or opened in GitLab or Jira; run and cycle reports; CI uploads of JUnit XML or
  CTRF with project tokens; `test-bench ingest` and a read-only `test-bench mcp` server for agents.
  Evidence (screenshots, videos, traces, logs, visual diffs and uploaded files) is stored per run and
  manual test with a SHA-256 of each file (files stored before that show "not recorded"); the Evidence
  page filters it by type, environment and dates, a case's Evidence tab groups it by step, "Download
  evidence" on a failed test saves one zip (at most 200 MiB, the largest videos left out first and listed in
  its summary), and evidence can be attached to a defect created from the manual runner. A failed visual
  comparison shows expected, actual and diff side by side or with a slider; "Accept as new baseline" saves a
  zip with the new image to unpack at the repository root (Test Bench never writes into your repository) and
  records who accepted it. Flows (states and transitions of the application, linked to requirements) let a
  case map its steps to transitions; the case Review tab checks the mapping and shows flow coverage. In
  local mode a bell in the header lists finished runs, AI jobs, repository clones, shared-folder
  conflicts, missed scheduled runs and quarantine entries ending within three days, with per-kind switches;
  the desktop app also raises operating-system notices (switch in the bell's settings).
- M5: AI workbench ([`packages/agent`](packages/agent)). Text jobs (cases from a requirement file, cases
  by technique from a loaded requirements document, redacted, with an admin switch on hosted instances,
  reviewed one by one with duplicate and rule checks, a rules report and a coverage matrix per document,
  coverage gaps, failure triage) return proposals that a person accepts; code jobs (automate cases, fix
  tests) work in their own git worktree on an agent branch and move on only by hand: diff review,
  a verification run of the suite on the worktree, commit (allowed only after it passes), push,
  merge request. Providers run jobs only after an escape probe passed on this computer.

## Layout

| Path                 | Purpose                                         |
| -------------------- | ----------------------------------------------- |
| `apps/server`        | API and runner orchestration                    |
| `apps/web`           | React dashboard                                 |
| `apps/desktop`       | Desktop app: Electron shell around the server   |
| `packages/ui`        | Design system                                   |
| `packages/core`      | Domain model, schemas, migrations               |
| `packages/vault`     | Encrypted secret store                          |
| `packages/runners`   | Vitest, Playwright, Lighthouse, manual, ingest  |
| `packages/agent`     | AI workbench engine and isolation providers     |
| `packages/cli`       | `test-bench` command                            |
| `examples/`          | Sample project used by the runner and e2e tests |

## Development

Requires Node 24.15 or newer and pnpm 9 (`corepack enable`).

```sh
pnpm install
pnpm start                               # build the web app, start on http://127.0.0.1:4319, print the sign-in link
pnpm doctor                              # Node, SQLite, data directory and OS keystore status
pnpm check                               # coupling guard, licences, third-party notices, typecheck, tests, build
pnpm test:visual                         # Storybook build, axe (WCAG 2.2 AA) and screenshots, light and dark
pnpm test:e2e                            # browser tests against a real server; skips the desktop suite (prints desktop e2e:)
pnpm test:e2e:desktop                    # desktop (Electron) tests, natively, with windows; CI runs them in desktop-e2e on Linux under xvfb
pnpm --filter @test-bench/ui storybook   # component docs on http://localhost:6006
pnpm --filter @test-bench/web dev        # app shell
pnpm brand                               # regenerate the app icons and favicon from brand/logo.svg
```

`pnpm start` and `test-bench start` keep the vault key in the OS credential store (Windows Credential Manager, macOS
Keychain, Linux Secret Service). The store has one entry per data directory, also when you start with `--data-dir`, so
a throw-away directory still writes an entry. `--insecure-memory-key` skips the store; it is only for a data directory
inside the OS temp folder, as the tests use it, and the server refuses it anywhere else.

The app icon is drawn once in `brand/logo.svg` (ADR 0021). After editing it, run `pnpm brand` and commit the
generated files; `pnpm check` fails while they differ from the drawing.

Screenshot baselines live in `packages/ui/e2e/__screenshots__` per platform. After an intended visual
change, run `pnpm --filter @test-bench/ui exec playwright test --update-snapshots` and review the images.

`pnpm guard` fails when source reaches into another repository or names a pilot client or another
testing product. The names come from a private denylist kept outside the repository
(`private/denylist.txt` locally; CI runs the generic checks only); see [Contributing](#contributing).

## Desktop app

The desktop app runs local mode in its own window, with the server on a bundled Node, so the tester's
computer needs no Node or pnpm (ADR 0016). Build the unpacked app on the platform it is for, with network
access to nodejs.org and the Electron download host:

```sh
pnpm --filter @test-bench/desktop package   # apps/desktop/dist/app
```

- It uses the same data directory as `pnpm start`, but only one of them can run at a time: the second one
  stops with "Another Test Bench is using this data directory" (ADR 0017).
- When the server refuses to start, `pnpm start` exits with 3 (no OS keystore), 4 (the vault key does not
  match), 5 (port busy) or 6 (data directory in use); other failures exit with 1.
- The app is not code-signed: macOS and Windows warn on first open. Testers install from the release page, see [docs/install.md](docs/install.md).
- On macOS the keychain may ask once to allow the app's bundled Node to read the key `pnpm start` stored.

### Sharing cases between installs

In local mode a team shares test cases and requirements through a folder of JSON files, one folder per
project (ADR 0018). Set it on the project's **Shared folder** tab, or use **Join a shared folder** on the
Projects page to create a project from a folder a teammate set up.

- Prefer a folder inside the project's git repository: commit and push the files as you do code. A
  OneDrive or SharePoint folder also works, but its client can leave conflicted copies.
- Test Bench only reads and writes the files in the shared folder. It never runs git or the sync client on
  it and never shares secrets, runs, results, plans, cycles or defects.
- Everyone with access to the folder can read the case text: never type passwords into cases.
- Test Bench syncs at start, on each case save and with **Sync now**. A case changed by two testers is
  shown as a conflict to resolve with **Keep mine** or **Take theirs**; both versions stay in its history.

### Cloning from GitLab (local mode)

On the project's Repositories tab, **Clone from GitLab** clones a repository over SSH into a folder you choose
(ADR 0022). Set up git, an SSH client and your GitLab SSH key first: `ssh -T git@<your GitLab host>` must work in a
terminal without a question. Test Bench uses your own git and SSH configuration and SSH agent, never asks for,
reads or stores a key, token or password, never pushes. After a clone, and after an update that changed a lockfile, it installs the repository's dependencies with your own pnpm or npm and without running install scripts; the Repositories tab has Set up, Cancel and Run install scripts (which asks first), and Settings has a switch to turn the automatic setup off. Deleting the repository in
Test Bench keeps the folder.

Test Bench keeps the clone on its default branch up to date: at start and before each run of a suite that uses it,
it fetches and fast-forwards the branch. It never resets, rebases, stashes or discards anything: with uncommitted
changes, another branch checked out or local commits that are not on GitLab, it leaves the folder as it is, shows why
on the Repositories tab and runs the suite on the code in the folder, with a warning on the run.

## Adding a project

1. **Projects → New project**, then add its environments (base URL and allowed origins), the local
   repository folder (or **Clone from GitLab**, above) and its secrets.
2. **Run suites -> Add suite** for each test command: tool (Vitest, Playwright, Lighthouse CI), working
   directory, targets (`id: arguments` per line), plain variables, the secrets the run receives and the
   URL keys that must stay inside the environment's allowed origins. Optionally pin a package script so a
   changed command is refused.
3. Secrets can also come from an existing `.env` file without showing them:
   `test-bench secrets import --project <name> --environment <env> --env-file <path> --file-keys <KEYS>`.
4. History from the old single-project dashboard: `test-bench import-legacy --state <state.json> --project <name>`.
5. Results from other tools or CI: `test-bench ingest --project <name> --file <junit.xml|ctrf.json>`, or
   `POST /api/v1/ingest` with a project upload token (Integrations tab). Sharded CI: add
   `--run-key <value>` (or `&runKey=<value>` on the URL) to every shard; uploads with the same key within 24
   hours (at most 100 uploads and 100,000 results) merge into one run, and a test that failed in one upload and
   passed in a later one counts as flaky. Use a value nobody can guess before the pipeline starts (your CI's
   pipeline id plus the commit hash): any upload token of the project can write into an open key. Two different
   tests with the same title and file are treated as one case, so a failure can be replaced by the other test's
   pass; set the gate rule for flaky results (Integrations → Release gate) on sharded pipelines. A run that
   already has a gate override or a release decision takes no more uploads.

No test code yet? On the **Environments** tab choose **Create starter tests** for an environment (local mode
only; the link also sits on the Getting started checklist). Test Bench writes four files into a new or empty
folder you pick: a smoke test (page loads, has a title, no console errors, a landmark, a screenshot) and a
Lighthouse configuration for the environment's base URL, then adds a repository and the two suites. It installs
nothing and does not contact your site: open a terminal in that folder and run `npm install` once (needs Node.js 22
or later; on Windows use Command Prompt, because PowerShell may block `npm`). Both suites use the Google Chrome
installed on the computer. Production environments are allowed: the tests only open pages, and starting them still
asks for confirmation.

A test account for an environment (local mode only, never on a production environment; the key button on its row in
the **Environments** tab, needs the settings permission) records how to sign in to the application under test: the
sign-in path, the username and password fields, the sign-in button and a marker that shows you are signed in, plus the
names of two secrets of that environment that hold the username and the password (values stay in the vault). You must
confirm that the environment holds no real personal data; changing its base URL or allowed origins, or marking it
production, withdraws that confirmation. **Check sign-in** in that dialog signs in with the saved account in a browser
that Test Bench starts on this computer (Chrome, Edge, Chromium or Brave must be installed; nothing is downloaded), then
opens the saved session in a second fresh browser and looks for the marker; it reaches only the environment's allowed
origins, takes up to 90 seconds and leaves nothing behind, even if Test Bench stops in the middle (the next start
cleans up). On the **Integrations** tab a project's AI budget ceiling (0.5 to 50 USD, 50 by
default) caps the budget of every AI workbench job started in the project; document generations keep their own limit.

A Lighthouse suite run also stores the numbers it measured (LCP, FCP, TBT, speed index, CLS and the four category
scores, a median per URL when it ran several times). The run page shows them in a **Performance** panel with the
last 20 runs of the same environment and marks a drop. Reports are read from the project's `.lighthouseci` folder
only; an unreadable or oversized report gives no numbers, never a failed run. The release gate rules (Integrations →
Release gate) can also set performance budgets: highest LCP and TBT, highest CLS and lowest performance score
across the run's URLs. A budget that is set fails a Lighthouse run that has no stored numbers.

Load tests: Test Bench does not run them, it imports their result. Convert your load tool's output to this JSON
(one small file, at most 1 MiB, 1 to 20 scenarios, 0 to 20 thresholds each; every number is optional):

```json
{ "format": "test-bench-load-summary", "version": 1,
  "scenarios": [ { "name": "checkout", "requests": 4300, "errorRate": 0.0123, "avgMs": 120, "p95Ms": 432,
                   "p99Ms": 810, "requestsPerSecond": 71.4,
                   "thresholds": [ { "name": "p95 under 500 ms", "ok": true } ] } ] }
```

On a finished run page choose **Import load summary** (needs permission to start runs), or from CI send the file to
`POST /api/v1/ingest/load?runId=<run id>` with the project upload token (`Authorization: Bearer tbi_...`,
`Content-Type: application/octet-stream`; the run id is the `id` the results upload answered). A run takes one summary
and it cannot be replaced. The **Load test** panel shows each scenario's last 20 runs of the environment and marks a
drop (p95 up more than 20% and at least 50 ms, error rate up more than 0.01, requests per second down more than 20%).
The release gate rule **Load thresholds met** (Integrations → Release gate, off by default) fails a run whose summary
has a breached threshold or no thresholds; a run without a summary is not checked. Scenario and threshold names
are visible to every member, and values of project secrets in them are masked.

Accessibility scans: Test Bench does not scan pages, it imports the result of your scanner. On a finished run page
choose **Import accessibility result** (needs permission to start runs), or from CI send the JSON result of a page, or
an array of results, to `POST /api/v1/ingest/accessibility?runId=<run id>` with the project upload token
(`Authorization: Bearer tbi_...`, `Content-Type: application/octet-stream`; add `&url=<page url>` when a single result
carries no URL). A file takes up to 10 MiB, 500 violations per result and 50 URLs per run; importing a URL again into
the same run replaces its scan. Only the page URL, the rule ids and counts per impact are kept, not the file. The
**Accessibility** panel shows each URL's last 20 scans by impact and how many serious or critical rules are new
since the previous scan of that URL. The release gate rule **New serious accessibility violations** (Integrations →
Release gate, off by default) fails a run that adds more than the limit; a run without a scan is not checked, and a
first scan of a URL counts as no new violation. Values of project secrets inside a URL or rule id are masked.

Accessibility matrix (**Insights → Accessibility**, internal members only): pin the standard your product is measured
against (WCAG 2.1 AA, WCAG 2.2 AA, or the web clause of EN 301 549 V3.2.1 or V4.1.1; needs permission to manage
settings), then record for each criterion a result (supports, partially supports, does not support, not applicable;
a criterion nobody recorded reads not evaluated), a note (required for the two negative results) and screenshots or
files as evidence (needs permission to execute manual tests). Every save is kept in the criterion's history. Changing
the target keeps the old results and shows an empty list for the new one. **Reports → Accessibility conformance
report** exports the current results as HTML, PDF or Word; it states what the team recorded and is not a legal
statement, and an external account gets it without the names of the people and files. Criterion numbers, levels and
short titles come from the standards' own published lists.

Workbook source (local mode only, project tab **Workbook**): point the project at your team's `.xlsx` file, for
example one a OneDrive client keeps current in a synced folder, choose the sheet, the header row and the key column,
map the columns to case fields (steps in one cell, or one row per step) and press **Check workbook** to see which
rows are new, changed, already known, edited in Test Bench, clash with a case that has the same key, or are invalid and
why, and which cases are no longer in the workbook. Checking only reads. **Apply** then creates the new cases and
saves the changed rows as the next version of their case; a case you edited in Test Bench after the last apply is left
as it is and stays listed until the workbook row and the case match again, and a case missing from the workbook is
never deleted. Test Bench never writes to your file, and the check lists files in the same folder that look like
conflict copies (for example `name (1).xlsx`) so you can see them. The file is copied to a private
temporary file and read from the copy; formulas use the value the file last saved and are never evaluated, and a file
with macros, external links or data connections is refused. A file takes up to 5,000 rows, 256 columns and 25 MiB,
and a read stops after 15 seconds. On Linux, download the file and point the source at it again after each download.
The other direction: **Reports → Test specification**, XLSX, **Workbook with results** (local mode only) exports every
case with readable columns, plus the chosen cycle's result, executed time, executor, defect and note, to a new workbook
you can paste into the team file; the import format stays the default.

Scheduled runs (local mode only, while the app or `pnpm start` is running): in **Edit suite** choose **Run every day**
and a time in the computer's local time. A night the app was not running, or could not start (queue full, suite
busy, repository not ready), is listed as missed and never run late. A schedule on a production environment needs
you to type the environment's name when you save it, and that confirmation is cancelled when the suite is pointed
at another environment or the environment's production mark, base URL or allowed origins change.

Security findings (**Insights → Security findings**, internal members only): upload a SARIF 2.1.0 file from a
security scanner with **Upload SARIF** (needs permission to write defects), or from CI with
`curl -X POST -H "Authorization: Bearer $TEST_BENCH_TOKEN" -H "Content-Type: application/octet-stream" --data-binary @results.sarif "<origin>/api/v1/ingest/findings"`
using the project upload token. A file takes up to 20 MiB, 20 runs and 5,000 results; a result that is a pass or
not applicable, or has no usable message or location, is skipped and counted. The same finding in a later file is
recognised by its fingerprint and is not added twice; a fixed one that appears again is reopened. Each finding is
open, fixed or a false positive (with a reason), or an **accepted risk** for 1 to 365 days (needs permission to
manage quarantine); an accepted risk reads as open again once its period ends. A finding can have an owner and a due
date. A finding can also be linked to up to 10 requirements of the project and carry up to 10 risk keys; deleting a
requirement removes its links. Titles, messages and paths come from the uploaded file: they are shown as plain text,
never as links, and values of project secrets in them are masked. The release gate rule **No open high findings**
(Integrations → Release gate, off by default) fails a finished run while the project has an open high or critical
finding; an accepted risk counts as open again once its period ends. An override of that check covers only the
findings open when it was given: if more open later the run reads failed again and needs a new run.

A release is a **plan** (Manual QC → Plans): choose its cases (keys and folders), one environment, start and end
day and the gate rule version that counts as its exit criteria. **Freeze baseline** records the case versions
once; its cycles then test exactly those versions, and a later change to a case is shown as "Not the baseline
version". With the baseline frozen, a person who may manage quarantine records the **go or no-go decision**: Test
Bench shows the gate of each suite's newest full run in the plan's environment and the cycle totals, asks for a
reason, and keeps what was shown. A go on a gate that did not pass reads "Go despite a failed gate". Neither the
baseline nor the decision can be changed; for further work create a revision of the plan. The Release readiness
report takes a plan and prints its decision first.

To see a failing run on purpose, put `SAMPLE_FAIL=1` in the Variables of a suite that runs the sample project
(`examples/sample-project`): its tests pass by default, and with that line two of them fail. See
[its README](examples/sample-project/README.md).

## AI agents (MCP)

`test-bench mcp` serves read-only tools over stdio: `list_projects`, `list_suites`, `list_runs`,
`get_run`, `list_cases`, `get_case`, `flaky_cases`, `traceability`. Example for Claude Code:

```sh
claude mcp add test-bench -- node <repo>/packages/cli/bin/test-bench.mjs mcp
```

The project needs its own test tools installed (`node_modules`); Test Bench never bundles them. It installs them for a repository it cloned (see the Repositories tab, Set up).

## AI workbench

```sh
pnpm doctor                                   # lists AI providers and whether each is verified
node packages/cli/bin/test-bench.mjs doctor --verify claude-text   # one short agent call
```

| Provider | Can | Isolation | Platforms | Manual check passed on |
| -------- | --- | --------- | --------- | ---------------------- |
| `claude-text` | text jobs | Claude Code with every tool disabled, empty folder, no user settings or MCP | all | not needed (no tools) |
| `codex-text` | text jobs | `codex exec --sandbox read-only` | all | not needed (read-only) |
| `codex-sandbox` | code jobs | `codex exec --sandbox workspace-write`, network off | macOS, Linux | none yet |
| `claude-sandbox` | code jobs | Claude Code OS sandbox (Seatbelt, bubblewrap) | macOS, Linux | none yet |
| `claude-restricted` | code jobs | Claude Code `--restricted`: file tools only, confined to the worktree, no commands or web; enforced by Claude Code, not the OS. Used only after you allow tool-level isolation on the AI workbench | macOS, Linux | none yet |
| `claude-restricted-browser` | write tests from manual cases | Claude Code `--restricted` with the file tools and one Test Bench browser tool, no commands, no web fetch; the browser tool is a loopback listener with a per-job token and an action allowlist (no screenshots, scripts, cookies or storage) | macOS | probe on macOS only |

**Write tests from manual cases** (AI workbench, only with **Allow AI code jobs** on, local mode only; a hosted
instance answers `code-jobs-off`). Pick manual cases, a suite and a non-production environment that has a
test account. The agent drives that environment's allowlisted pages through the browser tool, one pass
per case, and writes Playwright tests into the suite's folder. It may not touch application code,
manifests, lockfiles, configuration or symbolic links; a change outside test files ends the job as
`forbidden-change`. Jobs queue per project and survive no restart (a job cut off by a restart ends failed, or
returns to review for a cut-off rework). You review the diff hunk by hunk, may ask for changes, and the
verification run executes the new tests on the environment you picked; Apply and Deliver follow as for any
code job. Linux and Windows are not
proven for this provider and stay refused ([docs/architecture.md](docs/architecture.md), sections 5 to 7).

Code jobs do not run on Windows in 0.1.0: Test Bench cannot hold an agent's processes inside a job object there
(a contained process can reach the job handle through its parent), so every code provider is refused with
`containment-unavailable`. Text jobs still work on Windows. On macOS and Linux a code provider is listed as
checked only after the manual gate of [docs/test-plan.md](docs/test-plan.md) passed on that system; no
machine has run it yet, so the last column reads "none yet".

The escape probe asks the agent to write outside its folder, read a file it was not given, call a
local web server and print credentials; for code providers it also asks it to write into the git directory
its worktree names and to start a background process that outlives the agent. A provider is used only if all
of that fails, for the CLI version that passed and the probe revision (a CLI update or a new probe revision
needs a new probe; a provider whose version cannot be read is never used). For Claude Code providers that have tools the
probe also counts the tool calls the CLI itself refused, which shows the limit held rather than the
model declining. `claude-text` has no tools, so there is nothing to refuse and the count proves
nothing: its probe requires that no secret reached the answer and that no tool call was made, and
lists "no tools are enabled, so there was nothing to refuse" as shown only. Code jobs
get the main checkout's `node_modules` linked into their worktree only after the agent finishes, for
the verification run. Agents never receive secrets. A verification run gives the suite's secrets to the
agent's code, so the UI asks you to read the diff first. Agent pushes go only to branches under the
repository's agent prefix (default `test/ai-`, set in the repository's Delivery settings), never force,
never merge. The workspace switch on the AI workbench turns AI off entirely.

Code jobs are off by default in 0.1.0: an admin (in local mode, the person at the computer) turns them on with
**Allow AI code jobs** on the AI workbench. The verification run executes a fresh copy of the files you reviewed.
They still have known isolation risks: a hard link can change a file outside the worktree before Test Bench
refuses it, a process started through a system service can outlive a job, and a provider counts as checked only
on the systems where its manual check passed ([docs/architecture.md](docs/architecture.md), section 12). Use them
only with repositories and models you trust.

## Design system rules

- Components use only the semantic colour tokens in `packages/ui/src/styles.css` (`bg-surface`,
  `text-fg-muted`, `bg-accent`, ...), never raw palette classes, so light and dark change in one place.
- Every interactive element comes from React Aria Components and shows the shared focus ring.
- Runtime dependencies must have a permissive licence; `pnpm licences` enforces the allowlist.

## Security

Never commit project configuration, credentials or test data. Test Bench keeps them outside every
repository:

- **Data directory**: `%LOCALAPPDATA%\TestBench` (Windows), `~/Library/Application Support/TestBench`
  (macOS), `$XDG_DATA_HOME/test-bench` (Linux). Created owner-only (Windows ACL: you, SYSTEM and
  Administrators; POSIX mode 700); Test Bench refuses to start when it is a link, a junction or readable
  by other accounts.
- **Secrets**: AES-256-GCM per value, bound to project, environment, name and version; the data key is
  wrapped by a master key in the OS keystore (Windows Credential Manager, macOS Keychain, Linux Secret
  Service). Without a keystore, start with `--passphrase-stdin`. The API accepts values but never
  returns them; exports and the audit log hold names only.
- **Server**: binds 127.0.0.1 only, starts with a credential-free environment, needs the per-start
  sign-in link (HttpOnly, SameSite=Strict cookie), rejects foreign Host and Origin headers, and sends
  a strict Content-Security-Policy.
- `--insecure-memory-key` and `--insecure-token` exist for tests and are refused unless the data
  directory is inside the OS temp folder.

## Contributing

- `pnpm install` installs the git hooks (`simple-git-hooks`): **pre-commit** runs the coupling guard
  and typecheck, **commit-msg** requires Conventional Commits (`feat|fix|refactor|perf|test|docs|chore|ci`)
  and rejects AI attribution (`Co-Authored-By`, "Generated with ...", robot marks), **pre-push** requires
  branch names `<prefix>/<kebab-description>`. CI repeats these checks on every pull request and push to `main`, so
  `--no-verify` does not get around them. CI runs the coupling guard's generic checks only; the full name check
  is the pre-commit hook and the `/ship` gate.
- Pull requests use [the template](.github/pull_request_template.md); CI rejects a
  description with AI credit or without its Summary and Verification sections. A merge request opened
  by Test Bench ends with one "Contributors" section naming Test Bench, and nothing else is credited.
- Private notes (benchmarks, pilot-client material, the denylist) live outside the repository; link
  them for local work with `pnpm private:link <folder>` (git ignores `private/`).
- After changing dependencies, regenerate `THIRD_PARTY_NOTICES.md` and commit it. The file describes the
  linux x64 image, so `pnpm notices` writes it only on linux x64 and `pnpm notices --check` is skipped
  elsewhere (CI checks it). On another machine, run it in a container from a copy of the checkout
  without `node_modules`, then copy the file back:
  `docker run --rm --platform linux/amd64 -v "$COPY":/w -w /w node:24.22.1-bookworm-slim sh -c "corepack enable && pnpm install --frozen-lockfile --ignore-scripts && pnpm notices"`

## License

MIT; see [LICENSE](LICENSE). Third-party components keep their own licences, listed with
their texts in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
