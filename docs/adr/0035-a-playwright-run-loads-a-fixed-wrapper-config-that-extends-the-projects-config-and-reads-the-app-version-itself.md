# 0035: A Playwright run loads a fixed wrapper config that extends the project's config and reads the app version itself

Status: accepted
Ticket: TB-052

## Context
TB-052 needs every Playwright run to see the chosen environment as `baseURL`, to keep evidence on failure (trace
`retain-on-failure`, screenshot `only-on-failure`, video `retain-on-failure`, Q2: these win over the project's values)
and to record the app version from an optional "version URL" (Q3), read once before the tests, allowed origins only,
5 s, 64 KB, a failure stored as "unknown". The project's config must never be edited or written to the repository.
Today `executeRun` (`packages/runners/src/execute.ts`) starts `playwright test --reporter=<reporters>/playwright.mjs
--output <artifacts> <target args> [--grep]` and sets `TEST_BENCH_BASE_URL`; Playwright reads `playwright.config.*`
from the working folder or `--config`. Playwright has no `extends` and no CLI flag for `baseURL`, screenshot or video.
Hosted runs execute in a container per run (ADR 0005); the server process must not read run-written files while the
run is alive, and an outbound request from the server container would reach a network position no test has.

## Decision
- **A fixed wrapper file** `packages/runners/reporters/config.mjs`, shipped beside the reporters, is passed as
  `--config`. Nothing is generated: the run's parameters reach it only as environment variables Test Bench already
  writes for the run (`TEST_BENCH_BASE_CONFIG` = the project's config path, `TEST_BENCH_BASE_URL`,
  `TEST_BENCH_ENVIRONMENT` = environment name, `TEST_BENCH_VERSION_URL`). No value is ever written into code.
- **The project's config** is the `-c`/`--config` value of the suite target (removed from the arguments and passed as
  `TEST_BENCH_BASE_CONFIG`), else the first `playwright.config.{ts,js,mts,mjs,cts,cjs}` in the working folder, else none.
  The wrapper imports it; on failure it prints the progress line `{"code":"config-invalid"}` and rethrows, and the run
  ends `error / config-invalid` (the stack goes only to the redacted log artifact).
- **What the wrapper returns**: the project's config with config-relative paths made absolute against the project
  config's folder (`testDir`, defaulting to that folder, `snapshotDir`, `globalSetup`, `globalTeardown`, `tsconfig`,
  `webServer[].cwd`, and the same per project), `use` extended with the three evidence values, and `baseURL` set when an
  environment is chosen. Without projects in the project's config: one project named after the environment. With
  projects: each keeps its name (suite targets select them with `--project`) and gets `baseURL` and the evidence values
  in its own `use`, so a project-level value cannot win over them.
- **The app version is read by the run**, in the wrapper, in Playwright's main process only (`TEST_WORKER_INDEX`
  unset): one `fetch` of `TEST_BENCH_VERSION_URL` with `redirect: "error"`, a 5 s abort and a 64 KB read cap; JSON
  `version`/`commit` strings or the first text line, each at most 100 characters; the outcome is a progress line
  `{"code":"app-version",...}` that `sanitizeEvent` bounds. The server passes the URL only when its origin is in the
  environment's allowed origins (also checked when the environment is saved). Vitest and Lighthouse runs get no wrapper.

## Consequences
- Easier: one file for every project, reviewable once; local and hosted behave the same; the version request leaves
  from the same network position as the tests, so the hosted server container makes no new outbound request.
- Harder: Playwright resolves config-relative paths against the config file's folder, which is now the reporters folder;
  every such field must be listed in the wrapper. A field it misses makes tests not found or files land elsewhere, a
  visible failure rather than a wrong target. Loading a TypeScript or ESM project config from an `.mjs` wrapper depends
  on Playwright's loader: the build starts with a spike over TS/CJS, TS with `"type": "module"`, JS ESM and no config,
  on the oldest Playwright the fixtures use and on the current one; the wrapper's file type follows that spike.
- The project's test code can print a fake `app-version` line; it could already fake its results, so the version is
  shown as reported by the run, not as verified.
- Migration: none for this decision. Rollback: drop `--config`, the runs go back to the project's own config.
- Local mode: every Playwright run now keeps trace, screenshot and video on failure (more disk on failures only; TB-059
  caps per file and 500 MB per run apply). Hosted mode: same, in the run container; the wrapper is read from the image.
- Security: no generated code, so environment names and URLs cannot inject; the version URL is not a secret field and
  is shown to project members, the form says so.

## Alternatives
- A generated wrapper in the run's scratch folder (the spec's first wording): same behaviour, but values would be
  written into code (escaping is the injection risk) and the scratch folder sits in the same place for path resolution.
- Only `TEST_BENCH_BASE_URL` and CLI flags (`--trace`): no wrapper, but there is no CLI flag for `baseURL`, screenshot or
  video, so criterion 1 needs every project to read the variable.
- The server makes the version request before the run: simpler code, but on hosted it is a new outbound request from
  the server container (internal addresses reachable from there), so it would need its own address filtering.
