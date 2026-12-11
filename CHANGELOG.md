# Changelog

## 0.1.0 (unreleased)

First release. Test Bench is a desktop app that runs on each tester's computer (local mode): an unsigned installer for macOS arm64 (Apple silicon) only, with a `SHA256SUMS` file, on the [release page](https://github.com/hakienit/test-bench-releases/releases). A release carries no Windows or Linux installer. Install, upgrade and uninstall steps are in [docs/install.md](docs/install.md).

### Features

- Desktop app: Test Bench in its own window, with no Node or pnpm to install, one installer per system, and the same data directory and OS keystore as `pnpm start`.
- Update notice: the app checks the release page about once a day, shows a new version with its notes, and
  downloads and checks its installer with visible progress; the tester starts the install. The check reads the
  public GitHub releases and needs no account or token.
- Install command (macOS): one line in Terminal downloads the latest release, checks it against `SHA256SUMS` and
  installs it without a first-open warning; the guide explains what that trades away.
- Shared cases: a project can keep its test cases and requirements in a folder of JSON files (in the
  project's git repository or a synced folder) that every tester's install syncs with; a case changed by
  two testers shows as a conflict to keep or take. Secrets, runs and results stay on each computer.
- Projects with environments, repositories and an encrypted secret vault; versioned local REST API and
  the `test-bench` CLI (`start`, `doctor`, `secrets import`, `ingest`, `mcp`).
- Suites and runs: Vitest, Playwright and Lighthouse CI with live progress, CTRF reports, reruns of
  failed Playwright cases, screenshots, flaky-case detection, history and run comparison.
- Test management: versioned cases, requirements and traceability, import and export (JSON, CSV, XLSX,
  PDF, DOCX), plans, cycles, manual execution, quarantine, defects linked to GitLab or Jira, reports.
- AI workbench: text jobs that return proposals a person accepts, and code jobs on an agent branch that
  move on only by hand (diff review, verification run, commit, push, merge request). Code jobs are off by
  default; an admin turns them on.

### Notes for this release

- PDF export prints up to 1000 rows (run results, cycle items or cases) and stops a print after 60 s;
  larger reports export as HTML, DOCX or XLSX.
- Push in the AI workbench is disabled while a push runs.
- The hosted team instance (accounts and roles, connected GitLab repositories, a confined container per run, PDF printing in its own service) is not part of 0.1.0; its code and `deploy/` stay in the repository. The hosted pipeline is not defined in this repository; the last commit that held it is `03060ff`.

### Known issues

- AI code jobs do not run on Windows (the processes of an agent cannot be held in a job object there); text jobs do.
  On macOS and Linux no code provider has passed the manual check yet, so none is listed as checked. Code jobs
  have known isolation risks (hard links, processes started through a system service); they are off by default
  and should be turned on only for trusted repositories and models. The verification run uses a fresh checkout
  of the reviewed files.

- The installer is unsigned (ad-hoc signed, not notarized). macOS (Gatekeeper) warns on first open; docs/install.md shows the steps past the warning. Windows, Linux, Intel Macs and Linux arm64 have no installer.
- The installers were checked by hand with apps/desktop/e2e/RELEASE-CHECKLIST.md on macOS 14, Windows 11 and Ubuntu 24; the OS versions used and each step not verified are listed in that release's checklist record.
- Upgrade from an earlier release is not verified: there is no earlier release to upgrade from.
- The run memory limit (3 GiB) and the 1000-row PDF limit were not measured; the hosted stack is not part of 0.1.0 and was not tested for this release.
