# Changelog

## 0.1.0 (2026-11-06)

First release. Test Bench runs on each tester's computer (local mode); a team instance runs the hosted
stack (`deploy/`) with accounts and roles.

### Features

- Projects with environments, repositories and an encrypted secret vault; versioned local REST API and
  the `test-bench` CLI (`start`, `doctor`, `secrets import`, `ingest`, `mcp`).
- Suites and runs: Vitest, Playwright and Lighthouse CI with live progress, CTRF reports, reruns of
  failed Playwright cases, screenshots, flaky-case detection, history and run comparison.
- Test management: versioned cases, requirements and traceability, import and export (JSON, CSV, XLSX,
  PDF, DOCX), plans, cycles, manual execution, quarantine, defects linked to GitLab or Jira, reports.
- AI workbench: text jobs that return proposals a person accepts, and code jobs on an agent branch that
  move on only by hand (diff review, verification run, commit, push, merge request).
- Hosted mode: accounts and roles, connected GitLab repositories, runs in a confined container per
  run with a memory limit (`TB_RUN_MEMORY`, default 3 GiB), PDF printing in its own service.

### Notes for this release

- PDF export prints up to 1000 rows (run results, cycle items or cases) and stops a print after 60 s;
  larger reports export as HTML, DOCX or XLSX.
- Hosted pages and the export dialog describe the instance, not "this computer".
- Push in the AI workbench is disabled while a push runs.

### Known issues and unverified

- Hosted mode was tested on Windows with Docker Desktop and in containers on this repository's CI image;
  the team instance for this release runs on an arm64 Mac, where the image and run containers are new.
- The run memory limit (3 GiB) and the 1000-row PDF limit were not measured on the hosted stack.
- The host firewall for the run network is not part of this release; run only trusted projects on a
  hosted instance.
