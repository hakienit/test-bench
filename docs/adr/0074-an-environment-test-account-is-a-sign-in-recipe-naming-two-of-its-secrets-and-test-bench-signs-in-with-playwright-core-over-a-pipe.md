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

- Chromium is launched over `--remote-debugging-pipe`, so no debugging port is opened.
- `launchPersistentContext` takes the profile and artifacts folders.
- `setStorageState` loads a saved state.
- No public API gives the browser's process id.
- `route` sees only the first URL of a redirect, and never a worker's request.

## Decision

1. **The recipe is a row.** Migration 42 adds `environment_test_accounts`, one row per environment. It holds the
   sign-in path, four Playwright selectors (username field, password field, submit button, signed-in marker), the names
   of two `env` secrets scoped to that environment, and `confirmed_at`. It holds no value.
   - A save needs `noPersonalData: true` and is refused on production with `production-blocked-for-ai`.
   - A trigger clears `confirmed_at` when the base URL or the allowed origins change, or when the environment is
     marked production. A check with no `confirmed_at` answers `409 confirmation-required`.
2. **Test Bench drives the browser through playwright-core.** `playwright-core` 1.63.0, pinned exactly, becomes a
   production dependency of the server. It drives the browser `findBrowser` returns, with these settings:
   - headless, with the Chromium sandbox on;
   - service workers blocked and downloads off;
   - over the pipe.

   Nothing is downloaded.
3. **The check runs in an owner-only run folder.** `<data dir>/sign-in/<16 hex token>/` is created before the launch.
   - Phase one signs in and writes `state.json` (mode 0600).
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
6. **Every hop is gated.** The page's CDP session enables `Fetch` for every URL (`Fetch.requestPaused`), so each hop of
   a redirect is seen before it is sent. A request to an origin off the list fails with `BlockedByClient`; a blocked
   main-frame document ends the check `origin-blocked`. `route` still covers the first request, and the page's origin is
   checked before each typed value and before the state is saved.
7. **A frame must have the page's own origin.** A document inside a frame passes only when its origin equals the
   page's current origin. A frame of another process is out of reach of the page's `Fetch` session, so it is not
   allowed to load. A frame from another listed origin, such as a sign-in provider's form, is blocked too; that
   environment answers `field-not-found`. A top-level navigation to another listed origin is allowed.
8. **An allowlist proxy covers what `Fetch` cannot see.** An in-process proxy, listening on loopback only, forwards
   a connection only to the host and port of an allowed origin. It carries the traffic of WebSockets, workers and
   shared workers, which neither `route` nor the page's `Fetch` reaches. A Chromium flag keeps WebRTC from sending
   outside the proxy. (The flag first shipped did not; the fix names the flag that does. See both amendments.)
9. **The profile carries a Preferences file.** It is written into each profile before the launch and turns off
   Chrome's password leak check (which sends a hash of the typed credentials to the browser vendor) and autofill.
   A saved password and an autofill entry never exist for the check's browser.

## Consequences

- **Local mode.** Nothing changes until a test account or a ceiling is saved. The desktop staging installs production
  dependencies, so `playwright-core` ships with no packaging change. Without Chrome, Edge, Chromium or Brave, the check
  answers `browser-missing`; Windows always has Edge. A sign-in form that sits in a frame of another origin, such
  as a provider's, cannot be checked (`field-not-found`).
- **Hosted mode.** No browser starts. TB-054 is off on hosted instances (question 1). Otherwise the server would
  browse an admin's address outside the per-run containers of
  [ADR 0005](0005-hosted-runs-in-a-container-per-run.md). The dependency ships in the image unused.
- **Security.**
  - Secret values go only into form fields.
  - The live session stays in the run folder, owner-only; `state.json` is 0600.
  - No debugging port is opened. The proxy does listen on a loopback port; it forwards only to allowed hosts and
    ports, so another local process gains no reach it did not have.
  - The password cannot follow a redirect to an off-list origin: every hop is failed before it is sent
    (criterion 18, which was deferred and is now met for the page's own requests).
  - A frame, worker or WebSocket cannot reach an off-list host: frames are held by the frame rule, the rest by the
    proxy.
  - Loopback goes through the proxy too. The launch passes `bypass: "<-loopback>"`, which removes Chrome's built-in
    loopback bypass, so nothing skips the proxy, a service on this computer included. A local test application
    still works because its own host and port are on the list. The proxy decides by host and port only, not by scheme
    or path, so a listed origin can also be reached by a tunnel to the same host and port.
  - Not proven here: criterion 15 (read confinement of the AI agent) and Windows containment stay with TB-054b and
    TB-054w. This ADR makes no claim about either.
- **Watch.**
  - Browsers far older than playwright-core 1.63 can fail (`browser-failed`); raise the pin with `@playwright/test`.
  - The Windows sweep needs PowerShell and CIM. If a machine blocks them, the folder stays, a line goes to stderr, and
    the next start retries (a leftover folder also delays the start by PowerShell's start-up).
  - By hand on Windows: Chrome's child processes exit with the browser; the run folder's ACL; Edge honours the
    Preferences file (Edge has its own Password Monitor); the hop gate under Edge.
- **Migration and rollback.** Additive: one table and one trigger. The same migration adds the project AI budget
  ceiling table for TB-054a. No row changes. A rollback is a later migration that drops them. The gates, proxy and
  Preferences file are code only: they leave nothing to migrate.

## Alternatives

- **CDP over the pipe by hand.** It needs no dependency, but some hundreds of lines for navigation, typing, waiting
  and state. TB-054b then needs interception and snapshots on top.
- **The desktop manual browser.** It exists in the desktop app only and exports no state.
- **`launch` with `newContext({ storageState })`.** The profile goes to the OS temporary folder, where a sweep cannot
  tell Test Bench's leftovers from the user's own Playwright profiles.
- **Playwright's Chromium download.** It installs software, which ADR 0059 avoids.
- **`launchServer` or `connectOverCDP`.** Either opens a loopback port that any local process can drive.
- **A recorded sign-in.** It needs TB-053b, and the PM chose the recipe.
- **`route` and a `request` listener only.** The listener reports a redirect hop after the request, with its body, was
  sent; `route` never sees a hop. It cannot meet criterion 18.
- **A proxy only.** It sees a host and port for HTTPS, never a redirect's target or whether it is a form post.
  Alone it cannot gate a hop; with `Fetch` it covers what `Fetch` does not.
- **Allow a frame from any listed origin.** It would let a provider's form work, but a cross-site frame runs in
  another process where its redirects are not gated. A narrower rule can follow when a real environment needs it.
- **Leave the browser's password and autofill features on.** The leak check sends a hash of the test account's
  credentials to the browser vendor, and a saved password would outlive the check.

## Amendment (2026-12-08, TB-054w): the WebRTC flag of decision 8 does not hold
- **Measured.** The TB-054w spike launched a verbatim copy of this ADR's browser on macOS with Chrome 158. Under the
  shipped `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` (`sign-in.ts` line 338), a page's
  `RTCPeerConnection` sent STUN packets over UDP straight to off-list hosts, around the proxy. That was 10 packets in
  each of 3 fresh browsers. With `--webrtc-ip-handling-policy=disable_non_proxied_udp`, the unprefixed form, it sent 0
  in 3 of 3.
- **Not measured.** The product sign-in itself, Edge, Linux and Windows, and the packet contents.
- **Effect.** The last sentence of decision 8 is not true for the shipped flag. The sign-in browser can be reached
  by page script over WebRTC while it holds the typed secrets. The fix, the unprefixed flag with a test, is its own
  bugfix ticket. It is not tied to TB-054b.

## Amendment (2026-12-08, TB-054a-3): decision 8 names the flag that holds
- **Decision 8 now reads.** The sign-in browser launches with `--webrtc-ip-handling-policy=disable_non_proxied_udp`.
  The profile's Preferences file (decision 9) also sets `webrtc.ip_handling_policy` to `disable_non_proxied_udp`, a
  second control next to the switch. The `--force-webrtc-ip-handling-policy` form is not honoured by Chrome 158 on
  macOS and is no longer passed.
- **Measured.** On macOS with Chrome 158 only. An allowed page's `RTCPeerConnection`, with a STUN server at an off-list
  UDP port, sends 0 packets to a collector on loopback and to one on the machine's LAN address. The test fails with the
  old switch.
- **Not measured.** Windows, Edge, Linux, Chrome versions other than 158, WebTransport (QUIC over UDP), DNS prefetch
  and other name lookups, HTTP/3 (QUIC), and the packet contents. TURN over TCP goes through the proxy, which refuses
  an off-list host; that rests on reading the code, with no test.
- **Effect.** The last sentence of decision 8 holds for the measured case only. A Chrome release that stops honouring
  the switch is caught by the test on the OS where it runs.
