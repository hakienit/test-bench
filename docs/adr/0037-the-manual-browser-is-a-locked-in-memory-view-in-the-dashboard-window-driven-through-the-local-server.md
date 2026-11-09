# 0037: The manual browser is a locked, in-memory view in the dashboard window, driven through the local server

Status: accepted
Ticket: TB-053

## Context
TB-053 (criteria 4-34) shows the app under test beside the steps of a manual case in the desktop app, limited to the
environment's allowed origins, never production, with nothing left on disk, and saves a screenshot, console errors and
failed requests with each marked step as `auto` evidence ([ADR 0026](0026-evidence-is-one-artifact-record-per-file-run-files-stay-where-the-run-wrote-them.md),
TB-059: shared redaction, 50 MB per cycle item). The dashboard window has no preload; it talks to the shell only through
the server, which talks to the shell over Node's IPC channel
([ADR 0016](0016-desktop-app-is-an-electron-shell-around-the-unchanged-server-on-a-bundled-node.md),
[ADR 0024](0024-the-server-pushes-notification-events-to-the-desktop-shell-over-its-ipc-channel.md),
[ADR 0027](0027-the-desktop-shell-opens-a-trace-in-the-projects-own-trace-viewer-in-an-isolated-window.md)). Secret
values for redaction live only in the server's vault. Marks are drafts in the page until the case is saved (TB-051a).

## Decision
- **Where it shows.** The shell adds one Electron `WebContentsView` to the dashboard window, at the rectangle the
  manual page reserves for it (CSS pixels times the dashboard's zoom factor, clamped to the window). The page sends the
  rectangle on resize and `null` (hidden) while one of its dialogs is open. F6 moves the keyboard focus between the
  dashboard and the view (handled by the shell in `before-input-event`).
- **How it is driven.** Every page-to-shell call is an HTTP route of the local server (`GET`/`POST /api/v1/browser`,
  `POST cycles/:id/items/:caseId/capture`), which the server forwards as an IPC message. The shell sends its state
  (address, loading, crashed, unresponsive, load error, blocked attempts) back over IPC; the server keeps the latest in
  memory and the page polls it once a second while the panel is open. The routes exist on every instance and answer
  404 unless the server was started by the shell; `GET me` tells the page with `manualBrowser`.
- **Isolation of the view.** No preload, `sandbox`, `contextIsolation`, no Node, no `webview`, no developer tools. Its
  own in-memory session (`session.fromPartition` without `persist:`) per pick of a cycle and environment; a new pick,
  "Reset", closing the cycle and quitting end it (`clearStorageData`, `clearCache`). The top frame may only be on an
  allowed origin of the environment (http or https): checked on `will-frame-navigate`, `will-redirect` and in the
  session's `onBeforeRequest` for `mainFrame` requests, so a server redirect hop is cancelled too; every other scheme is
  refused. New windows, downloads, every permission and device request are refused and reported; certificate errors are
  never overridden. Every request from the view to the Test Bench origin is cancelled, and that session never gets the
  `test_bench_session` cookie. Sub-resources are not filtered (TB-053 out of scope).
- **Captures.** On a passed, failed or blocked mark the page calls the capture route. The server asks the shell over IPC
  (request id, 10 s timeout). The shell hides password-field text with inserted CSS, captures the visible part, scales it
  to at most 1600 px wide and encodes JPEG with falling quality until it is at most 1 MB, and returns it with the console
  errors and failed requests (method, URL, status, resource type only) it buffered since the last capture. The server
  redacts the texts (the environment's secret values, resolved per capture and dropped after, in plain and URL-encoded
  form; query parameters named like token, key, secret, password, auth, session or code), cuts them, and stores up to
  three `auto` artifacts on the cycle item and step, replacing that step's earlier `auto` artifact of the same kind. The
  shell never sees a secret; the server never stores a header, cookie or body.

## Consequences
- Easier: one channel and one place for redaction, caps and audit (the server, next to the evidence store); the shell
  keeps no `@test-bench` import and no token; the page stays without a preload.
- Harder: a layout change crosses two hops; the page must hide the view while its own dialogs are open, because a native
  view always draws above the page; the shell keeps a small IPC contract (six messages to it, three back) that both
  sides validate field by field. Each new in-memory partition stays allocated until quit (Electron frees none).
- No migration for this mechanism (the switch is [ADR 0038](0038-an-environment-opts-in-to-the-manual-browser-by-its-own-boolean-never-on-production.md)).
  Rollback: remove the routes and the shell handlers; manual execution works as in TB-051.
- Local mode with the shell: as above. Local mode without the shell (`pnpm start`) and hosted mode: the routes answer
  404, `manualBrowser` is false, the page shows "The manual browser needs the desktop app" and the environment's link.
- Security: the app under test is untrusted content inside Test Bench's own window. It cannot reach Node, the shell, the
  dashboard's cookie or the API; it can draw only inside its rectangle (a page could imitate Test Bench there; local mode
  has no password to phish). Screenshots may show typed data other than passwords; they are internal-only evidence
  (TB-059). A secret inside a larger base64 string is not found (ADR 0026, known gap). Password hiding covers every frame
  (type password and `autocomplete` current or new password), but not shadow DOM, a field revealed as plain text without that attribute, or a frame's script that removes the style we add there (only the main frame gets a user-origin sheet), and no client certificate is ever offered to a site.
- Watch: Electron API changes to `WebContentsView`, `console-message` (event object since Electron 35) and
  `will-frame-navigate`; capture of a hidden view returns an empty image (answered "not-captured").

## Alternatives
- A preload on the dashboard with a small bridge to the shell: lower latency for layout, but it gives the page that
  renders server content a direct line to the shell, and captures would still have to reach the server for secrets and
  storage, through a second HTTP client holding the token (rejected in ADR 0024).
- A separate window tiled beside the dashboard, like the trace window: no layout sync, but the tester switches windows
  (story 1), tiling is unreliable across systems, and focus moves between windows.
- Playwright's own browser from the project for the view as well as the recorder: needs Playwright installed and starts
  project code from a click; an Electron view needs neither.
