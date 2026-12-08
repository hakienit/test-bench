# Roadmap and decisions

Test Bench is a local-first web dashboard and AI workbench that manages every testing layer for many
projects. A project is added in Test Bench itself; no project depends on Test Bench and Test Bench
depends on no project.

## Vision

One workspace for the whole testing lifecycle, from one person to a regulated portfolio:

- **One person with one live site**: adds the site, gets starter tests, sees cases, runs, visual and performance
  results, coverage and AI drafts in one place, and hears about a broken site without looking.
- **A team**: shares one hosted instance with accounts and roles, runs and reviews together, and every change says who
  made it.
- **An enterprise portfolio**: many products, teams and regions under single sign-on, with versioned release
  baselines, gate decisions that can be reproduced, an append-only audit trail and documents an auditor accepts.

## Principles

- Local first stays unchanged: a local instance has no accounts and behaves as before; new data is added beside it.
- Enterprise controls (accounts, single sign-on, approvals, audit export) exist only on hosted instances.
- Wrap specialist tools and own the record: test tools, scanners and load generators run where they belong; Test Bench
  keeps the plan, the evidence, the trend, the gate and the report, in open formats (CTRF, JUnit XML, SARIF).
- Every result is keyed by its environment, executed results are never silently replaced, and gate decisions keep the
  rule version and evidence they used.
- AI output is a proposal a named person accepts; every AI call is attributable and budgeted.

## Decisions

| Topic | Decision |
| ----- | -------- |
| Deployment | Local-first: one instance per developer on 127.0.0.1. Workspace and user IDs are in the schema so a hosted team mode needs no data migration. |
| Release 0.1.0 | The desktop app (ADR 0016) is how testers use 0.1.0: unsigned installers for macOS arm64, Windows x64 and Ubuntu LTS x64 from a release tag (ADR 0019). The hosted team instance is not part of 0.1.0; its code, `deploy/` and CI jobs stay. |
| Hosted MVP | One instance per environment (dev, staging, production): container on an Azure VM behind Caddy; the server stays on loopback. VM rather than Container Apps while the store is SQLite. See [architecture.md](architecture.md). |
| Accounts | Hosted only: username and password accounts created by admins (Admin is a role several accounts can hold); internal and external accounts, external ones view only and expire; custom roles with permissions, assigned per project; every project keeps a lead. Single sign-on per instance, OIDC first, then SAML, then SCIM ([ADR 0058](adr/0058-a-hosted-instance-serves-one-customer-organisation-and-its-sign-in-federates-oidc-first-then-saml.md)). Local instances have no accounts. |
| Tenancy | A customer organisation gets its own hosted instance on its own VM; "workspace" means that instance and `workspace_id` stays `local`. No region choice: data stays where the instance is deployed. Hosted AI only under commercial or API terms (ADR 0058). |
| Configuration | Projects, environments, repositories, suites and secrets are configured in the Test Bench UI and stored in the per-user data directory, never in project repositories. |
| Secrets | AES-256-GCM per value, data key wrapped by an OS keystore master key; write-only API; decrypted only for the run that needs them; redacted from everything stored. |
| Results | Native Vitest, Playwright and Lighthouse CI runners with Test Bench reporters; CTRF as the primary exchange format, JUnit XML as the compatibility floor. |
| AI providers | Claude Code CLI and Codex CLI. A provider runs jobs only after its escape probe passed for the installed CLI version. |
| AI isolation | Code-changing jobs prefer an OS sandbox or container. Tool-level isolation (Claude Code restricted mode) is used only after a person allows it. |
| AI delivery | Proposals and diffs wait for a person. Agent branches use the repository's prefix, never the default or a protected branch; no force-push, no merge. |
| Design system | Own package on React Aria Components, Tailwind CSS, Lucide icons and the Inter font; permissive licences only. |
| Attribution | Commits carry no AI attribution. A merge request opened by Test Bench names Test Bench as its contributor in one section; no vendor or model is credited. |

## Milestones

| Milestone | Scope | Status |
| --------- | ----- | ------ |
| M0 | Repository skeleton, CI, coupling guard | Done |
| M1 | Design system and app shell | Done |
| M2 | Data directory, SQLite store, vault, local API, CLI | Done |
| M3 | Runners, queue, reruns, visual compare, history, legacy history import | Done |
| M4 | Case repository, requirements, traceability, cycles, manual execution, run comparison, quarantine, defects, CI ingest, reports, MCP server | Done |
| M5 | AI workbench: text jobs with proposals, code jobs in worktrees with verify, commit, push and merge request | Done |
| M6 | Push to the company GitLab repository; hosted MVP: image, compose stack, CI deploy to dev, staging and production, architecture and runbook | Ready; waiting for the repository and the Azure environments; not part of 0.1.0 |
| M7 | Desktop app and its installers, checksums, install guide and release checklist (0.1.0) | In progress |
| Next | Container and WSL2 isolation providers; CI matrix running escape probes on Windows, macOS and Linux; hosted team mode | Planned |

## Ordered themes (TB-070)

Planned build order; it may change as tickets are specified. Each line is the scope in one sentence.

1. Foundations (with a first step for the one-person site)
   - TB-071: every result carries its environment, uploads from CI included; runs compare only within one environment.
   - TB-072: the audit log names the acting account and is append-only; every manual result save is kept whole.
   - TB-073: release gate rules are versioned project data; an override is recorded with the evaluation it overrode.
   - TB-074: starter tests (a browser smoke test and a Lighthouse configuration) for a site that has none.
   - TB-075: a plan becomes a release with scope, environment, dates, exit criteria, a frozen baseline of case
     versions and a recorded go/no-go decision.
2. Hosted tenancy and identity decision
   - TB-076 (decided, ADR 0058): one hosted instance per customer organisation; single sign-on OIDC first, then SAML.
3. Test types, evidence and alerts
   - TB-077: performance metric values per run, trends and budgets as gate rules.
   - TB-037: isolation rework so AI code jobs can return (needed by triage actions and code generation).
   - TB-059b, TB-059c: evidence gallery and bundles, evidence on defects; visual review with an attributed "accept as
     new baseline".
   - TB-046, TB-047, TB-078: in-app and desktop notifications; scheduled runs while the desktop app is open.
   - TB-079: AI triage rows lead straight to a defect, a quarantine or a fix.
   - TB-080: accessibility scanner results and trend; a criterion matrix against a chosen target and a conformance report.
   - TB-081: a security findings register fed by SARIF, with accepted-risk expiry and a gate rule.
   - TB-082: load-test results with their thresholds as gate input.
4. Test operations
   - TB-083: flaky-rate trend, quarantine expiry notice, several CI uploads merged into one run.
   - TB-059d: evidence retention, pinning and quota.
5. Integrations
   - TB-084: two-way defect status and a second issue tracker type.
   - TB-085: full project export and import in an open format; import from other tools.
   - TB-055: a spreadsheet workbook as a live case source. 055a reads and previews a local `.xlsx` (ADR 0072); 055b
     applies a preview, links each case to the row it was written from and keeps Test Bench edits (ADR 0073, done);
     055c exports cases and results to a new workbook (done).
   - TB-086: public API with scoped tokens, an OpenAPI description, signed webhooks and rate limits.
6. Code generation
   - TB-054: a manual case becomes a reviewed browser test. 054a (done): an environment's test account, a sign-in check
     in Test Bench's own browser and a project AI budget ceiling (ADR 0074); TB-054w proved read confinement on macOS
     only (ADR 0075). 054b-1 (done): the macOS-only browser write provider, Test Bench's browser tool, the agent browser,
     the start check and probe revision 3, verified in the app (ADR 0076). 054b-2 (done): the authoring job on macOS, local
     mode only: one agent pass per case on a browser signed in as the chosen environment's test account, a per-project
     queue, the forbidden-change rule, verify on that environment, the start dialog and the job page. 054c: the
     self-check repeats and the checks for secrets and hard-coded addresses in written tests. Linux and Windows wait for
     their own runs.
   - TB-053b: a recorded manual session becomes a browser test.
7. AI governance
   - TB-087: provider data terms on the hosted switch, model and prompt version on every AI output, one audit row per AI call.
   - TB-088: AI budgets per project and workspace with hard stops.
   - TB-089: an evaluation suite for Test Bench's own prompts and AI quality measures.
   - TB-061b-e: flow checks, peer review, AI review and reports by folder.
8. Enterprise
   - TB-090, TB-091: single sign-on with enforced mode and break-glass, multi-factor sign-in, SCIM provisioning.
   - TB-092: portfolio hierarchy with inherited roles and cross-project reports.
   - TB-093: shared case library used by reference.
   - TB-094: approvals and electronic signatures bound to a record version.
   - TB-095: formal test plan, status and completion documents and a signed release summary.
   - TB-096: validation pack for regulated customers.
   - TB-097: tamper-evident audit, records retention and legal hold.
   - TB-098: PostgreSQL store, queue outside the process, published limits, tested backup and restore.
   - TB-099: software bill of materials per release and a disclosure policy.

Not built by Test Bench: its own security scanners, device farms, data-masking engines, pixel-compare or load
generators; it imports their results.

## Private notes

Material that names pilot clients or other testing products (benchmarks, parity runs) stays outside
the repository. Link it into a local checkout as `private/` with `pnpm private:link <folder>`; the
coupling guard then also blocks the names listed in `private/denylist.txt`.
