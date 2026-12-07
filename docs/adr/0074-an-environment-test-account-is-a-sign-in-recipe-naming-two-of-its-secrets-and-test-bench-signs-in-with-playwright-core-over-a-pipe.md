# 0074: An environment's test account is a sign-in recipe naming two of its secrets, and Test Bench signs in with its own playwright-core browser over a pipe

Status: accepted
Ticket: TB-054a

## Context

TB-054 needs Test Bench to sign in to a non-production environment with a test account and keep the session as a
storage state. The state must never reach the agent, a worktree or a repository, and the browser and the state must be
removed afterwards (criteria 19, 20, 71). The PM chose a recipe on the environment over a recorded sign-in (question
13) and requires Windows (question 10).

What exists today:

- The runtime has no browser library.
- The server's only own browser launch prints PDFs: `findBrowser` and one `execFile` in `packages/reports/src/pdf.ts`.
- The manual browser ([ADR 0037](0037-the-manual-browser-is-a-locked-in-memory-view-in-the-dashboard-window-driven-through-the-local-server.md))
  exists only in the desktop shell and cannot export a storage state.
- Windows has no process-group kill ([architecture, "Automated run"](../architecture.md#automated-run)).

From playwright-core 1.63.0, already in the lockfile through `@playwright/test`:

- Chromium is launched over `--remote-debugging-pipe`, so no port is opened.
- `launchPersistentContext` takes the profile and artifacts folders.
- `setStorageState` loads a saved state.
- No public API gives the browser's process id.
- `route` sees only the first URL of a redirect.

## Decision

1. **The recipe is a row.** Migration 42 adds `environment_test_accounts`, one row per environment. It holds the
   sign-in path, four Playwright selectors (username field, password field, submit button, signed-in marker), the names
   of two `env` secrets scoped to that environment, and `confirmed_at`. It holds no value.
   - A save needs `noPersonalData: true` and is refused on production with `production-blocked-for-ai`.
   - A trigger clears `confirmed_at` when the base URL or the allowed origins change, or when the environment is
     marked production.
2. **Test Bench drives the browser through playwright-core.** `playwright-core` 1.63.0, pinned exactly, becomes a
   production dependency of the server. It drives the browser `findBrowser` returns, with these settings:
   - headless, with the Chromium sandbox on;
   - service workers blocked and downloads off;
   - over the pipe.

   Nothing is downloaded.
3. **The check runs in an owner-only run folder.** `<data dir>/sign-in/<16 hex token>/` is created before the launch.
   - Phase one signs in and writes `state.json`.
   - Phase two opens a fresh persistent context from that state, and the marker must show.

   The folder is removed only after both browsers are gone.
4. **A leftover run folder at start is the crash witness.** Before listening, the server does three things:
   1. It finds processes whose command line holds the token: `ps` on macOS and Linux, `Get-CimInstance Win32_Process`
      on Windows.
   2. It kills each one: the process group on macOS and Linux, `taskkill /PID /T /F` on Windows.
   3. It removes the folder.

   Without a leftover folder, nothing is searched.
5. **Local mode only.** The test-account routes and the check answer 404 on hosted instances, after their access
   rule.

## Consequences

- **Local mode.** Nothing changes until a test account or a ceiling is saved. The desktop staging installs production
  dependencies, so `playwright-core` ships with no packaging change. Without Chrome, Edge, Chromium or Brave, the check
  answers `browser-missing`; Windows always has Edge.
- **Hosted mode.** No browser starts. TB-054 is off on hosted instances (question 1). Otherwise the server would
  browse an admin's address outside the per-run containers of
  [ADR 0005](0005-hosted-runs-in-a-container-per-run.md). The dependency ships in the image unused.
- **Security.**
  - Secret values go only into form fields.
  - The live session stays in the run folder.
  - No port is opened.
  - `route` aborts every first request to an off-list origin. A redirect hop is not routed, so the page origin is
    checked before each typed value and before the state is saved.
  - Blocking a hop before it is followed (criterion 18) remains for TB-054w and TB-054b.
- **Watch.**
  - Browsers far older than playwright-core 1.63 can fail (`browser-failed`); raise the pin with `@playwright/test`.
  - The Windows sweep needs PowerShell and CIM. If a machine blocks them, the folder stays, a line goes to stderr, and
    the next start retries.
  - Chrome's child processes exiting with the browser is checked by hand on Windows.
- **Migration and rollback.** Additive: one table and one trigger. The same migration adds the project AI budget
  ceiling table for TB-054a. No row changes. A rollback is a later migration that drops them.

## Alternatives

- **CDP over the pipe by hand.** It needs no dependency, but some hundreds of lines for navigation, typing, waiting
  and state. TB-054b then needs interception and snapshots on top.
- **The desktop manual browser.** It exists in the desktop app only and exports no state.
- **`launch` with `newContext({ storageState })`.** The profile goes to the OS temporary folder, where a sweep cannot
  tell Test Bench's leftovers from the user's own Playwright profiles.
- **Playwright's Chromium download.** It installs software, which ADR 0059 avoids.
- **`launchServer` or `connectOverCDP`.** Either opens a loopback port that any local process can drive.
- **A recorded sign-in.** It needs TB-053b, and the PM chose the recipe.
