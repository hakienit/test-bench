# Test Bench test plan

How Test Bench is tested, what is proven by machines and what only a person can prove, and what to do before a
release. Written for TB-068 from the state of `main` on 2026-11-26. It is also a guide for a person who is new to the
product: the section [What the product does](#what-the-product-does-and-how-a-tester-checks-it) says in plain words
what each area is for and how to check it.

The detailed scenarios are in [test-scenarios.md](test-scenarios.md). The same scenarios exist as a Test Bench
project you can import and run by hand: [`examples/test-plan/`](../examples/test-plan/README.md).

## Scope

In scope, in the order a user meets them:

1. Setup and first use: install, start, sign-in, the data directory, the first screens, help and search.
2. Projects, environments, repositories, secrets and integrations (issue tracker, CI upload token).
3. Automated runs of a project's own Vitest, Playwright and Lighthouse CI suites, with live view, evidence, rerun of
   failures, flaky and quarantine handling, and result ingest from CI.
4. Test cases: the versioned catalogue, template v2, the authoring checklist, the Review tab and import and export.
5. Requirements and documents: loading a PDF, DOCX, Markdown or XLSX document, traceability and coverage.
6. AI drafting: cases drafted by Claude from the requirements of a loaded document and reviewed one by one; the older
   text jobs and the code jobs of the Workbench.
7. Manual testing: plans, cycles, the keyboard runner, evidence, defects and the manual browser of the desktop app.
8. Results and reports: the Overview, the release readiness verdict, and reports in six formats.
9. Team sharing in local mode through a shared folder.
10. The desktop app: install, launch, quit, update and its safety rules.
11. Hosted mode: accounts, roles, external viewers, hosted repositories and runs.
12. Cross-cutting: data safety, security sweeps, accessibility, responsive layout and plain words.

Out of scope of this plan:

- The hosted deployment itself (images, certificates, backups, the operations runbook in `deploy/README.md`). Its
  own checks live in the deploy scripts and their tests.
- Release 0.1.0 does not include the hosted instance. Hosted mode exists in the code and is tested, but it is not
  part of what a tester installs.
- Features not built on `main` yet: document versions and their diff (TB-058d), review requests, flows and the
  approval gate (TB-061b to e), the evidence gallery, bundles, visual-diff accept and retention (TB-059b to d), and
  recording a manual case as code (TB-053b). Each gets scenarios with its ticket.
- Testing the tools of the projects under test. Test Bench runs a project's own tests; it does not judge them.
- Single sign-on, Intel Macs, Windows on ARM, Linux arm64 and other Linux distributions (see
  [install.md](install.md#not-supported-in-010)).

## What the product does and how a tester checks it

Test Bench is a dashboard and an AI workbench for testing. It manages every layer of testing (manual, unit,
component, integration, API, end to end, visual, performance, accessibility) for many projects. It runs on one
computer: a developer starts it with a command, or a tester opens the desktop app. Nothing is sent anywhere unless
the person asks for it. The words below are the words on the screen.

**Setup and first use.** `test-bench start` prints a sign-in link; opening it signs you in and shows an empty
Overview. The data (database, evidence files, the encrypted secrets) lives in a data directory that only your
account can read. A tester checks: the link works once and a visit without it is refused; a second copy cannot use
the same data; restarting keeps everything; and a new user can find the next step at every screen. Scenarios:
`TS-SETUP-*`.

**Projects, environments, repositories and secrets.** A project is the unit everything hangs on. An environment is
a name and a base URL (for example a staging site) with the origins tests may talk to. A repository is the folder of
code that suites run on (or a GitLab clone). A secret is a value the tests need, such as a token: it can be written
and replaced but never read back, and it is hidden from every log, report and export. A tester checks the secret
promise harder than anything else. Scenarios: `TS-PROJ-*`.

**Automated runs.** A suite is one test command: the tool (Vitest, Playwright or Lighthouse CI), a working folder,
what to run, variables and the secrets it receives. Running a suite follows it live (a run bar that stays on
every page), stores results and evidence (screenshots, video, trace, logs), lets you rerun only the failed cases, flags
tests that pass only on retry as flaky, and lets a lead quarantine a failing case so the release gate does not
count it. A run on a production environment needs the environment's name typed. A tester checks the green and the
red path, cancel, redaction of a leaked secret, the production guard and that the numbers shown are the numbers
that happened. The sample project in `examples/sample-project` is the test subject: it passes by default, fails
with `SAMPLE_FAIL=1`, waits a minute with `SAMPLE_SLOW=1` and prints its secret with `SAMPLE_LEAK=1`. Scenarios:
`TS-RUN-*`.

**Test cases.** A case is a written test: a key (for example `LOGIN-01`), a title, a folder, an objective,
preconditions, test data, numbered steps each with an expected result, postconditions, a priority, an execution
type (manual, automation candidate, automated) and, for automated cases, a link to the spec file and test title.
Every real change makes a new version. While you write, an advice-only checklist of 11 rules updates live; after
saving, the Review tab scores the case against 16 automatic checks and gives a verdict (Clear or Blocked). Cases are
imported and exported as JSON, CSV, XLSX, PDF and DOCX through a sandboxed reader that refuses formulas, macros and
oversized files. A tester checks the template, the limits, the versions and that a bad file imports nothing.
Scenarios: `TS-CASE-*`.

**Requirements and documents.** A requirement is a statement the product must meet. The Documents page turns the
sections of a PDF, DOCX, Markdown or XLSX document into requirements: it reads the file in a sandbox, shows a
preview you can edit, and saves nothing until you confirm. Cases link to requirements; the Traceability tab and
each document's Coverage page show which requirements still have no case. A tester checks that hostile files are
refused, that limits hold, that hidden text is dropped and that the coverage sentence is true. Scenarios:
`TS-REQ-*`.

**AI drafting.** From a loaded document, Claude (through your own Claude Code login) drafts cases by technique:
equivalence partitions, boundary values, decision tables, state transitions, negative and security cases. Drafts are
only proposals: you accept, edit or reject each one; nothing becomes a case before. The text of the requirements
leaves the computer, so the product asks you to confirm each time, replaces emails, phone numbers, card numbers and
secrets by default, runs Claude with every tool turned off in an empty folder, and keeps only counts and keys in its
records. A "provider" must be verified once (an escape probe, one short paid call). The Workbench also has code
jobs (write an automated test in a git worktree, verify, commit, push) that are off until an admin allows them. A
tester checks the consent, the redaction, the isolation, the limits and the review queue; only a person with a real
Claude login can judge draft quality. Scenarios: `TS-AI-*`.

**Manual testing.** A cycle (a round of testing) runs a fixed set of case versions; a plan groups cycles. The
runner is made for the keyboard: `P` pass, `F` fail, `B` blocked, `S` skip, `A` pass the rest, `D` fail and open a
defect, `Esc` leave a text box, `Enter` save. Each result stores who did it and when; screenshots are pasted onto a
step as evidence; a defect key ties a failure to the traceability matrix. In the desktop app a manual browser shows
the page under test beside the steps and takes evidence for you. A tester checks the keys, that no mark is ever
lost, conflicts between two testers, the evidence limits and the manual browser's locks. Scenarios: `TS-MAN-*`.

**Results and reports.** The Overview shows the state of each suite and what needs attention. Reports (Test
summary, Release readiness, Test run, Manual QC, Test specification) come as HTML (one offline file), PDF, Word,
Excel, CSV and JSON in three layouts (executive brief, formal document, engineering analysis). The Release readiness
report gives GO or NO-GO from stated exit criteria. The worst bug here is a report that shows a wrong result as
right, so a tester compares every number with the data. Scenarios: `TS-RES-*`.

**Team sharing.** In local mode a team shares cases and requirements through a folder (best inside the project's git
repository). Test Bench only reads and writes JSON files there and never runs git. A case changed by two testers is
a conflict a person resolves with Keep mine or Take theirs. Secrets, runs, results, cycles and defects are never
shared. Scenarios: `TS-TEAM-*`.

**Desktop app.** The same server in its own window on a bundled Node, for macOS (Apple silicon), Windows 11 (x64) and
Ubuntu LTS (x64). The installers are unsigned, so the system warns on first open. It checks for updates, downloads
and verifies them, and asks before it stops work that is running. Much of this needs the real installer and the real
operating system. Scenarios: `TS-DESK-*`.

**Hosted mode.** A team instance with accounts and roles. Internal accounts hold a role per project (Lead, Member,
Viewer or a custom role); external accounts (clients) are Viewer only, have an end date and never see members,
repositories, secrets, CI tokens, tracker settings, AI jobs or document text. A project you are not a member of
answers 404, so its existence stays hidden. Every API route has an access rule and a test fails when one is missing.
Not part of 0.1.0. Scenarios: `TS-HOST-*`.

### Words you will meet

| Word | Meaning |
| ---- | ------- |
| Suite | One test command of a project (tool, folder, targets, variables, secrets). |
| Run | One execution of a suite, with results and evidence. |
| Case | A written test (manual or automated) with versions. |
| Requirement | A statement the product must meet; has a key such as `FR-1` and, from a document, a source and an anchor. |
| Cycle, plan | A cycle is one round of manual testing over fixed case versions; a plan groups cycles. |
| Evidence | Screenshots, video, trace, logs and files kept beside a result or a manual step. |
| Draft (proposal) | A case suggested by the AI that waits for a person to accept, edit or reject it. |
| Provider, escape probe | An AI tool Test Bench may call; the probe is a short test that it cannot break out of its folder. |
| Gate | The release check made of exit criteria such as pass rate, failing cases without a defect or quarantine, and requirement coverage. |
| Quarantine | A lead's decision that a failing case does not block the gate, with a reason. |
| Local mode, hosted mode | One person on one computer, with no accounts, or a team instance with accounts and roles. |

## Test levels and who owns them

| Level | What it proves | Where it lives | Written by | Run with |
| ----- | -------------- | -------------- | ---------- | -------- |
| Unit and package | Domain rules, parsers, runners, vault, reports, AI guards | `packages/*/src/*.test.ts`, `scripts/*.test.mjs` | QA, from the specs and contracts | `pnpm --filter @test-bench/<pkg> test` |
| Server API | Routes, validation errors with their codes, permissions per role, 401, 403, 404 | `apps/server/src/*.test.ts` (`access.test.ts` checks that every route has a rule) | QA | `pnpm --filter @test-bench/server test` |
| Web component | Pages and dialogs with a stubbed `fetch`, found by role and label | `apps/web/src/**/*.test.tsx`, `packages/ui/src` | QA | `pnpm --filter @test-bench/web test` |
| Web end to end | A real browser against a real server and data directory | `apps/web/e2e/*.spec.ts` (local on port 4395, hosted specs on 4396 to 4405, see Ports) | QA | `pnpm test:e2e` |
| Desktop end to end | The unpackaged Electron shell: windows, quit, update, manual browser | `apps/desktop/e2e/*.spec.ts` | QA | `pnpm test:e2e:desktop` |
| Visual and accessibility | Screenshots and WCAG 2.2 AA of the design system | `packages/ui/e2e` | QA with the frontend engineer | `pnpm test:visual` |
| Performance tier (`PERF:`) | Row, case and byte limits stay fast | tests titled `PERF: ...` in `packages/core`, `packages/cases`, `packages/reports`, `apps/server` | QA | `pnpm test:perf` |
| Manual release checklist | Install, first open, upgrade, uninstall, keystore, signing warnings, Dock and taskbar on each OS | `apps/desktop/e2e/RELEASE-CHECKLIST.md`, `apps/desktop/e2e/MANUAL.md` | QA runs it, the EM keeps the results in the ticket log | by hand |
| Manual scenarios | Everything in [test-scenarios.md](test-scenarios.md) marked Manual only or GAP | the importable project in `examples/test-plan/` | QA, PM when learning the product | the Manual QC runner of Test Bench itself |
| Real-AI run | Real Claude behaviour: cost, time, output shape, draft quality | by hand, one run | QA, with the EM's approval of the spend | see [Real Claude](#real-claude) |
| Gates | The checks that must be green to merge | `pnpm check`, CI | EM | `pnpm check` |

Rules that apply to every level (from the QA skills in `.claude/skills/`):

- The lowest level that proves a criterion is the one that carries it. A test is named with its criterion
  (`AC3: external account cannot read roles`) so the catalogue can cite it.
- A new test fails without the change it covers; check that when you can.
- No fixed sleeps. Wait on something you can see. A test never asserts elapsed time to show that something
  happened. A bound on rows, cases or bytes lives in its own `PERF:` test; the gate keeps a small twin with no time
  assertion.
- Each test creates its own data and does not rely on another test's leftovers.
- Never edit product code to make a test pass: report the bug and its owner.

## Environments and data

**Always a throwaway data directory.** Create a new folder under the operating system's temp folder and start with:

```sh
node packages/cli/bin/test-bench.mjs start --data-dir <temp>/data --port 4430 --insecure-memory-key
```

- `--insecure-memory-key` keeps the master key in memory instead of the operating-system keystore, so a test run
  leaves nothing in Windows Credential Manager, macOS Keychain or the Linux keyring. Test Bench refuses it (and
  `--insecure-token`) unless the data directory is inside the OS temp folder. Its cost: secrets cannot be read after
  the process stops, so a restart scenario needs `--passphrase-stdin` or a real keystore instead. (Without the flag, a
  start with a throwaway `--data-dir` still writes one entry per data directory into the keystore: first-use finding
  F-03.)
- Never test on the real data directory (`%LOCALAPPDATA%\TestBench`, `~/Library/Application Support/TestBench`,
  `$XDG_DATA_HOME/test-bench`).
- `--insecure-token <value>` fixes the sign-in token for scripted tests; the web e2e config uses it.
- `pnpm doctor` shows Node, SQLite, the data directory, the keystore and the AI providers, but it has no
  `--data-dir` option and always opens the default data directory (open finding F-02). To keep a check isolated, point
  `LOCALAPPDATA` (Windows), `XDG_DATA_HOME` (Linux) or `HOME` (macOS) at a temp folder first, and do not use
  `doctor --verify` for a throwaway test: it records the result in the default data directory. `ingest` and
  `secrets import` accept `--data-dir` even though the help does not list it; `secrets import` also needs the app to
  have been started with `--passphrase-stdin`, because it would otherwise use the real keystore.

**Ports.** 4319 is the default. The web e2e starts its main local server on 4395; the specs that need a second or a
hosted server start their own: 4396 (`hosted.spec`), 4397 and 4398 (`baseline.spec`), 4400 (`polish-hosted.spec`), 4401
(`onboarding-hosted.spec`), 4402 (`repositories-hosted.spec`), 4403 (`run-update-hosted.spec`), 4404 (the hosted part of
`share.spec`) and 4405 (the hosted parts of `manual-assign-hosted`, `manual-evidence` and `manual-history`). Keep 4395
to 4405 free before `pnpm test:e2e`, because a leftover server makes many specs fail with `taken` or a stale admin
password. The desktop e2e uses 4319 to 4338. Pick anything else for a hand-run throwaway (the examples here use 4430) and stop it
afterwards.

**Test subject.** `examples/sample-project` (install its dependencies once) is the project under test. Switches:
`SAMPLE_FAIL=1` (a unit test and the browser test fail), `SAMPLE_SLOW=1` (one test waits 60 seconds),
`SAMPLE_LEAK=1` (a test prints `SAMPLE_TOKEN`).

**Fake and real Claude.** The automated tests never call a real Claude. The web e2e server starts with
`--insecure-agent-scripts apps/web/e2e/agents`, a set of scripted stand-ins that can obey hostile text, run slowly,
fail or return invalid JSON; server and package tests use the same idea. A real Claude needs Claude Code installed and
logged in and costs a few cents per call. The first real run (TB-058) cost about 0.11 USD in total: a probe, an estimate
and a single generation. Scripted agents
cannot show cost, duration, draft quality or whether a real model obeys hostile text.

**What cannot run on a laptop with Device Guard or Windows Smart App Control.** Those policies block every
unsigned program, including `electron.exe` in `node_modules` and the unsigned installer. On such a laptop the desktop
e2e (`pnpm test:e2e:desktop`), the packaged app and the manual desktop checklists cannot run; turn Smart App Control
off (a decision for the owner of the computer, see [install.md](install.md#smart-app-control-blocks-the-installer-or-the-app))
or use a different computer. The hosted stack needs a Docker host and is not proven on such a laptop either. Every other tier
runs. Linux is covered by the CI job `desktop-e2e` under xvfb; macOS needs an opt-in run on a Mac.

**Second computers.** Install, update, keystore prompts, Gatekeeper and SmartScreen wording, the Linux sandbox and
two installs sharing one folder need a second operating system or computer. They are marked in the scenarios.

## Risk-based priorities

What hurts most if it breaks decides what is tested first and how hard.

| Rank | Risk | Why it matters | Where the scenarios are strongest |
| ---- | ---- | -------------- | --------------------------------- |
| 1 | Data loss or silent change (`R-DATA`) | A tester's cases, results and evidence are the product's only asset. | migrations with backup, import all-or-nothing, case-in-cycle delete refusal, conflicts, drafts kept while moving |
| 2 | Secrets and credentials exposed (`R-SECRET`) | A leaked token can reach a client's system. | write-only secrets, redaction of runs and logs, export and audit contents, import sandbox, evidence and file names |
| 3 | A permission or boundary wrong (`R-PERM`) | A Viewer who writes, or an external client who reads, breaks trust. | every route has a rule, Viewer, external and non-member checks, hosted accounts |
| 4 | Text sent to an AI that should not be (`R-AIOUT`) | Requirements may be confidential and leave the computer. | consent, redaction, empty folder and no tools for Claude, job records without text |
| 5 | A wrong result shown as right (`R-WRONG`) | A green report on a failing product ends a release decision. | release verdict, manual tile, coverage sentences, rerun, flaky, gate |
| 6 | A new user is stuck or misled (`R-FIRSTUSE`) | The PM and testers learn the product from the screen. | first-use journey, dead-end messages, help and wording |
| 7 | Install or update fails on an operating system (`R-PLATFORM`) | Unsigned installers, keystores and updates differ per OS. | manual release checklists |

Priorities used in the catalogue: P0 means the release cannot ship if it fails; P1 a main feature fails; P2 a rare
case; P3 polish. A scenario about a P0 risk is P0 even when the failure is unlikely. A P0 scenario that describes an
open finding (today the first-use journey TS-SETUP-15 and the report that shows a wrong manual result as right,
TS-RES-02) holds the release until the finding is fixed or the PM accepts the gap in the release notes. A first-use
dead end that loses no data, such as the AI message with no provider (TS-AI-02), is P1.

## Entry and exit criteria for a release candidate

Entry (testing of a candidate starts when all of these are true):

- Every ticket of the candidate is `verifying` or `done` in the tracker, and each has its spec criteria covered by tests
  (the coverage table of the QA report).
- `pnpm check` is green on the candidate commit (coupling guard, licences, third-party notices, typecheck, tests,
  build).
- The candidate builds the installers for every platform of the release (CI job and the release scripts).
- The docs that describe behaviour are updated: `README.md`, `docs/install.md`, `docs/`, `deploy/README.md`.
- A throwaway environment and the sample project are ready; ports 4395 to 4405 are free.

Exit (the candidate may be released when all of these are true; anything else goes into the release notes as "not
verified" or the release waits):

- `pnpm check` and `pnpm test:e2e` are green; `pnpm test:e2e:desktop` is green on Linux in CI and natively on at least
  one other operating system; `pnpm test:perf` was run and its result recorded (it does not block).
- Every P0 scenario of [test-scenarios.md](test-scenarios.md) has a recorded result, automated or manual. Every P1
  scenario has a recorded result or a stated reason.
- No open `critical` or `high` defect (see [Defect rating](#defect-rating)). Open `medium` and `low` defects are listed
  in the release notes with the PM's agreement.
- The manual release checklist ([RELEASE-CHECKLIST.md](../apps/desktop/e2e/RELEASE-CHECKLIST.md)) and the platform
  checklist ([MANUAL.md](../apps/desktop/e2e/MANUAL.md)) are filled for each operating system in the ticket log:
  every step `pass`, `fail` or `not run`, with the date, OS version, installer file name and SHA-256. A step not run
  is named in the release notes.
- When anything in AI drafting, redaction or the Claude arguments changed since the last real run, one real-Claude run
  was done and its findings rated.
- Changes touching sign-in, permissions, secrets, uploads, process spawning or AI isolation had a security review with
  no open high or critical finding.
- The scenarios that are GAP for P0 and P1 are either automated or listed as known gaps in the release notes.

## Defect rating

Every finding is ranked with the repository's severity rubric,
[`.claude/skills/severity-rubric/SKILL.md`](../.claude/skills/severity-rubric/SKILL.md): `critical` (data or secrets
exposed or destroyed, or a boundary broken, with no special setup), `high` (a feature fails or a permission is wrong
in a common case; a failing gate or e2e test counts), `medium` (wrong in a rare case or costly to maintain),
`low` (no behaviour impact). `critical` and `high` block a ticket; `medium` and `low` are reported. When unsure
between two levels, take the higher one if data, secrets or access are involved. A finding names the file and line,
the scenario, the fix and the owner. Test-only fixes belong to QA; everything else goes to the EM with the failing
test (the `bug-repro` skill and the `bugfix` workflow).

The two findings lists that exist today are the first-use pass (TB-057, F-01 to F-43) and the first run with a real
Claude (TB-058, D1 to D10). The fixes are TB-067. A scenario that describes the correct behaviour of an open finding
says so and is expected to fail until the fix.

## Known gaps and what is not verified

- **Coverage numbers come from titles.** The Covered by column was written by reading test titles and the specs,
  not by running a coverage tool, and the tests were not re-run for this plan. A named test proves what its title
  says; the plan does not say that it passed today.
- **The first-use journey has no test.** No single test walks the main path from an empty data directory to a
  report. It is the first item of the e2e backlog (TB-068 step 2). The sweeps that follow one kind of data across
  every page are single tests: a canary secret after leaking runs (`tb068-secrets.test`), untrusted text in every typed
  field (`tb068-untrusted-text.spec`) and every audited action (`tb068-audit.test`).
- **Open findings fail today by design**: F-01 to F-43 and D1 to D10 as listed under each scenario.
- **Real services.** Real GitLab or Jira, a real Claude beyond one run, redaction reaching a real model (it cannot be
  observed; only counts and a length change are evidence), the real OS sandbox of code jobs and the hosted Docker
  stack including live frames are not proven by any automated test.
- **Manual gate for AI code providers (TB-037, criteria 42 to 44).** For each installed write provider
  (`codex-sandbox`, `claude-sandbox`, `claude-restricted`) on each system: run `doctor --verify <provider>`
  (criterion 42: the probe passes, including the git directory and descendant steps), start a code job on a
  scratch repository and confirm the descendant ends with the job and the diff and verify run work (43), and run
  the gated real-provider test with `TEST_BENCH_REAL_AGENT=1` (44). Record OS and version, CLI version, provider,
  date, who, and each check's result in the ticket log; the README column "Manual check passed on" is filled from
  that log. Windows: every write provider must be refused with `containment-unavailable` (recorded as such).
  macOS and Linux: not verified, there is no machine yet.
  - `claude-sandbox`, git directory step (TB-091, ADR 0077 amendment): **unproven** on macOS 27.2.1 with CLI 2.1.337,
    one run on 2026-12-11, 0.3765 USD. The step still fails with the `.git` name, no marker landed, and the changed
    paths are not all git-owned names. The provider stays refused. Windows and Linux: unproven, unchanged.
- **Other operating systems and browsers.** Packaged installs, keystores, signing warnings, the Linux sandbox and
  two installs sharing a git folder are manual. Automated browser tests use Chromium only; Firefox and WebKit are not
  proven.
- **Known failing or flaky tests that are not regressions.** `packages/runners` `sweep.test.ts` fails on macOS with
  `listen EINVAL` (the socket path is too long); Linux CI passes. `pnpm check` runs the package tests one package at a
  time and takes about 20 minutes on a laptop.
- **One gate test contains a timing comparison** (`share-sync.test.ts`, "AC28: 1,000 unchanged cases ...") that the
  load rules say belongs in the `PERF:` tier.
- **The coupling guard runs generic checks only** unless the private denylist is present (`private/denylist.txt` or
  `TEST_BENCH_DENYLIST`).
- **Planned features** listed under Scope are not testable yet.

## How to run each tier

Setup once: Node 24.15 or newer, `corepack enable`, then `pnpm install` from the repository root.

| Tier | Command | Notes |
| ---- | ------- | ----- |
| All gates | `pnpm check` | In order: `pnpm guard`, `pnpm licences`, `pnpm notices --check`, `pnpm typecheck`, `pnpm test`, `pnpm build`. The first red step is the cause. About 20 minutes. |
| Coupling guard alone | `pnpm guard` | Fast; run it on any new tracked text. |
| Unit and package | `pnpm --filter @test-bench/core test` (also `cases`, `vault`, `runners`, `agent`, `reports`, `cli`) | Skips tests titled `PERF:`. |
| One file | `cd packages/core && node --import ../../scripts/realpath-tmpdir.mjs --test src/<name>.test.ts` | Same for the other packages and `apps/server`. |
| Server API | `pnpm --filter @test-bench/server test` | `node --test apps/server/src/access.test.ts` for the route-rule policy test alone. |
| Scripts | `node --test "scripts/*.test.mjs"` | Brand, licences, notices, coupling guard, deploy and release scripts. |
| Web component | `pnpm --filter @test-bench/web test` | Vitest. `pnpm --filter @test-bench/ui test` for the design system. |
| Web end to end | `pnpm test:e2e` | Builds the web app, starts a server on 4395 with a temp data directory, runs the 33 specs with one worker. Free ports 4395 to 4405 first. Prints a line that the desktop suite is skipped. |
| One web spec | `cd apps/web && pnpm exec playwright test e2e/<name>.spec.ts` | `hosted.spec.ts` and the other hosted specs start their own server on their own port (see Ports). |
| Desktop unit | `pnpm --filter @test-bench/desktop test` | Node test runner. |
| Desktop end to end | `pnpm test:e2e:desktop` | Opens real windows; needs a computer that allows unsigned Electron. CI runs it on Linux under xvfb (job `desktop-e2e`). |
| Visual and accessibility | `pnpm test:visual` | Builds Storybook and compares light and dark screenshots. |
| Performance tier | `pnpm test:perf` | Runs only tests titled `PERF:`. Not blocking; run before a release. |
| Manual release checklist | open `apps/desktop/e2e/RELEASE-CHECKLIST.md` and `MANUAL.md` | Copy the tables into the ticket log and fill them per OS. |
| Manual scenarios | import `examples/test-plan/test-bench-test-plan.json` and run a cycle | See [`examples/test-plan/README.md`](../examples/test-plan/README.md). |
| Provider check | the Verify button on AI workbench, in the throwaway app | A real, paid probe call. `doctor --verify claude-text` does the same but records the result in the default data directory, so it is not for throwaway tests. |

### Real Claude

A real run is a deliberate, small, approved spend (about 0.1 USD): the probe, an estimate and one generation.

1. Throwaway data directory and port as above. Claude Code installed and logged in. Do not read its history files.
2. On AI workbench, press Verify on the card Claude Code, no tools. Note the time and the cost.
3. Load a short document of three requirements that contain a fake email and phone number (made up), press Estimate
   and read the counts, then tick the consent and start with a budget of 1 USD and all six techniques.
4. Read the queue, accept, edit and reject some drafts, open the rules report and the coverage page.
5. Search the job record, the audit log and the server log for the document text and the fake values.
6. Rate each finding with the severity rubric and report it with the evidence; stop the server and delete the folder.

### Importable manual plan

Import `examples/test-plan/test-bench-test-plan.json` into a project (Test cases, Import), then plan a cycle in
Manual QC and execute it with the keyboard runner. Running the plan on Test Bench itself is the fastest way to
learn the product. The file's README explains the folders, keys and tags.

## Reporting

A QA report to the EM holds: a coverage table (criterion, test name, pass or fail), the gate results with the exact
failing output, the defects found (steps, expected, actual, failing test, severity, owner) and what could not be
tested. The PM-facing summary is the EM's job.
