# 0045: Live run frames are the trace's own screencast files, read by the reporter, sent as progress lines and kept in memory

Status: accepted
Ticket: TB-052

## Context
TB-052 section D asks for live steps and a low-rate JPEG picture of a running Playwright test (at most 2 per second,
960 px, 200 KB, only the latest served, never stored, Playwright 1.59 or newer), from hosted run containers too, with no
new port; section E asks for headed runs in local mode only. The project's tests must not change. Test Bench reaches a
Playwright run only through its fixed wrapper config and reporter ([ADR 0035](0035-a-playwright-run-loads-a-fixed-wrapper-config-that-extends-the-projects-config-and-reads-the-app-version-itself.md))
and its progress lines on stderr, which `executeRun` redacts and caps at 64 MB together with all other output.

The reporter runs in Playwright's main process; pages live in the workers. Playwright has no public hook to reach a
worker's pages from config or a reporter, and a worker's stdout and stderr reach the main process as test output (kept
per result and echoed by the line reporter Playwright adds), so they are no channel for 270 KB lines. The wrapper forces
trace `retain-on-failure` (ADR 0035), so every test is traced; in Playwright 1.63 the trace's screencast (a client of the
page's shared screencast, at most 800 px, about 5 frames per second) writes each frame as a JPEG file to
`<outputDir>/.playwright-artifacts-<workerIndex>/traces/screencast/<page>-<epoch ms>.jpeg` while the test runs.

## Decision
- **Frame source**: the reporter follows one running test (the earliest begun) and, every 600 ms, reads the newest
  JPEG of that test's worker folder above (project `outputDir`, `result.workerIndex`); a file over 200 KB or without its
  end marker is skipped. It prints one line `TEST_BENCH_PROGRESS:{"code":"frame","caseId":...,"data":<base64>}`. Only
  when `TEST_BENCH_LIVE=1` (set by `executeRun` for headless Playwright runs) and `config.version` is 1.59 or newer;
  older versions print `{"code":"live-picture","available":false}` once. No code runs in the workers.
- **Steps**: the reporter prints `step` begin and end lines for `pw:api`, `expect` and `test.step` steps of the
  followed test: the title only, never params; titles of fill, type, press-sequentially, insert-text and set-input-files
  calls become `<verb> "…"`. `sanitizeEvent` bounds them and applies the same rule again; the run's redactor masks
  secrets as in ADR 0044.
- **Channel**: the existing progress stream (local stderr, hosted container output through the launcher). `lineReader`
  does not count toward the 64 MB limit a frame line of at most 300 KB arriving 500 ms or more after the last accepted
  one, nor step lines of at most 2 KB up to 1000 per second; anything past those rates counts. A frame line is not
  passed through the text redactor (image bytes); it is accepted only as `caseId` (case ID pattern) and base64 that
  decodes to a JPEG (start and end markers) of at most 200 KB and at most 960 px wide.
- **Storage**: the server keeps the latest frame and the latest 200 steps of the followed test attempt on the active
  run, in memory only; neither goes to `run_events`, the database or artifacts. `GET runs/:id/frame` (view-internal)
  serves the frame; `GET runs/:id` carries the steps and the picture state.
- **Headed**: `headed: true` adds `--headed` and `--workers=1` and leaves `TEST_BENCH_LIVE` unset (no frames). The API
  refuses it on hosted instances (400 `headed-not-available`), and the run manager refuses it on a confined runner.

## Consequences
- Easier: no code inside the project's workers, no private Playwright API in the test process, no second capture in
  the browser; frames come from the container like every other progress line, so hosted needs no new port or mount.
- Harder: the folder layout is Playwright's, not a public API. A version that moves it shows steps and "waiting for the
  picture" without failing the run; the 1.59 gate follows the spec, and only 1.63 is verified at build time. A suite
  target that turns tracing off (`--trace off`) has no picture.
- The trace files Playwright writes are the same as before this change (ADR 0035); Test Bench writes none.
- Migration: none (`headed` lives in the run's `options` JSON). Rollback: unset `TEST_BENCH_LIVE` and drop the route;
  runs behave as after 052a.
- Local mode: frames and steps for every headless Playwright run; headed opens a window on this computer (Windows and
  macOS; Linux desktops pass no display variable to the server, so headed fails there until that is added). Hosted
  mode: frames and steps from the container; headed refused.
- Security: frames show whatever the page shows, typed secrets included, so the frame is internal-only and never
  stored; the redaction bypass is limited to bytes that must parse as a bounded JPEG. Test code can print fake frame or
  step lines, as it can fake results today; the rate rules keep a flood inside the 64 MB limit.

## Alternatives
- Worker-side `page.screencast.start({ onFrame })` (the public 1.59 API the research named), hooked to every context
  through `playwright._instrumentation` from the wrapper loaded in each worker, handing the latest frame to the
  reporter through a file in the run's scratch folder: the documented frame API, but a private hook inside the
  project's test process, our own files written twice a second, and a second `screencast.start` that can collide with a
  project that records its own screencast. Kept as the fallback if the build's spike finds the trace files unusable.
- Frames on worker stderr: kept by Playwright per test result in memory and echoed by its line reporter (doubled,
  prefixed lines); a 5-minute test would hold about 160 MB of frames.
- A local socket or named pipe from the workers to the reporter: a new listening endpoint in local mode and in the
  container, more code than reading a file Playwright already writes.
- Steps and frames into `run_events`: the 1000-event cap would drop test results of long runs (criterion 31) and frames
  would be stored (criterion 33).
