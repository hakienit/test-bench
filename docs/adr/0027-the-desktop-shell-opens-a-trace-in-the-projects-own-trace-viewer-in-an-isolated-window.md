# 0027: The desktop shell opens a trace in the project's own trace viewer, in an isolated window

Status: accepted
Ticket: TB-059

## Context
TB-059 criterion 32 (TB-052 criterion 37): on the desktop app, "Open trace" opens a run's `trace` artifact in the
Playwright trace viewer in an app window with no network access beyond the trace file; in hosted mode and in a plain
browser the zip downloads. The server ships no Playwright; each project has its own, and the trace format follows that
version. The dashboard window has no preload and talks to the shell only through the server, which speaks to the shell
over its IPC channel ([ADR 0016](0016-desktop-app-is-an-electron-shell-around-the-unchanged-server-on-a-bundled-node.md),
[ADR 0024](0024-the-server-pushes-notification-events-to-the-desktop-shell-over-its-ipc-channel.md)). The static trace
viewer (`playwright-core/lib/vite/traceViewer`, the build behind the public online viewer) loads a trace from a URL
given as `?trace=` and needs an http origin for its service worker.

## Decision
- `POST /api/v1/artifacts/:id/open` exists only on a local server started by the shell (otherwise 404). It checks the
  artifact is a `trace` file inside its run folder, finds the viewer folder from the run's suite (the project's
  `@playwright/test`, then its `playwright-core`), and sends `{ type: "open-trace", viewer, trace }` (two absolute paths)
  over the IPC channel; 409 `trace-viewer-unavailable` when no viewer folder is found.
- The shell checks both paths, then serves exactly two things on `127.0.0.1`, a random port and a random path prefix:
  the viewer folder's files (real path inside it, regular files, GET only) and the one trace file. It opens a window on
  `<prefix>/index.html?trace=<prefix>/trace.zip` in its own in-memory session: no preload, sandboxed, every request
  outside the prefix cancelled, every permission and download refused, navigation locked. Closing the window stops that
  listener.
- The web asks the run's evidence list whether the viewer is available and otherwise links the download.

## Consequences
- Easier: the viewer always matches the project's Playwright version; no Playwright in Test Bench; no process is
  started from a click.
- Harder: one more IPC message and a short-lived loopback listener in the shell; the viewer's folder inside
  `playwright-core` is not a public API, so a future Playwright may move it (the answer is then 409 and the web
  downloads instead).
- No migration. Rollback: remove the route and the shell handler; the web falls back to the download.
- Local mode with the shell: as above. Local mode without the shell (`pnpm start`) and hosted mode: download only.
- Security: the viewer's JavaScript comes from the user's own project folder and runs only on its own port and session,
  never on Test Bench's origin, with no cookie of it and no network beyond the prefix. The listener answers only under
  the random prefix and only while the window is open.

## Alternatives
- `playwright show-trace` from the project: starts project code from a click, opens Playwright's own browser (which
  must be installed) or, with `--port`, the system browser; no control over its network.
- Serve the viewer from the Test Bench origin: the project's JavaScript would run beside the session cookie and could
  call the API.
- Bundle one trace viewer with the app: a version that drifts from each project's trace format, and a dependency to
  update with every Playwright release.
- Download only, as in hosted mode: no work, but the criterion asks for the in-app viewer on the desktop.
