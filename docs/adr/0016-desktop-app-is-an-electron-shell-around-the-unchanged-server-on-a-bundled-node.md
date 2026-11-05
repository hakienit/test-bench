# 0016: The desktop app is an Electron shell that runs the unchanged server on a bundled Node

Status: accepted
Ticket: TB-030

## Context
Testers must run local mode on macOS, Windows and Linux without installing Node or pnpm, in an app window, signed in,
for free (no paid signing). The server is plain Node 24.15+ running its TypeScript sources (type stripping), needs
`node:sqlite`, and spawns suites, agent CLIs and the import worker with `process.execPath`, expecting plain Node
(`packages/runners/src/execute.ts`, `packages/agent/src/command.ts`, `packages/cases/import/worker-process.mjs`).
`main.ts` drops every variable but the safe ones ([architecture, Security model](../architecture.md#7-security-model)),
so a runtime that needs a switch variable to behave as Node (Electron's `ELECTRON_RUN_AS_NODE`) loses it in every
child. The spec also asks for window control: single instance, links to the system browser, no Node in the page,
a passphrase prompt, a confirmation on quit.

## Decision
- `apps/desktop` is an Electron app. Its main process is a thin shell: it starts the server, shows a launcher page
  (starting, passphrase, error), then the dashboard in a sandboxed window with no preload, and stops the server on quit.
  The shell imports no `@test-bench/*` package; the server runs in its own process.
- The server runs on an official Node binary shipped inside the app (same version as the Dockerfile), from a copy of
  the repository tree with production dependencies and no links (`resources/node`, `resources/server`). Workspace
  packages are found by a resolve hook passed with `--import`, because Node refuses to strip types under
  `node_modules`. `process.execPath` is plain Node, so runners, agents, the import worker and the version check behave
  as with `pnpm start`.
- Shell and server talk over Node's IPC channel (`stdio` `ipc`): `ready` (origin, token, version), `status`
  (active runs and AI jobs), `shutdown`; a lost channel shuts the server down. Start failures are exit codes plus one
  plain stderr line. The contract is in the TB-030 plan; nothing goes over HTTP that the dashboard does not use.
- The app starts the server with the safe variables only, `PATH` taken from the user's login shell on macOS and
  Linux, never `--public-origin`, `--bootstrap-admin` or `--data-dir`. Electron's own profile lives in its own
  folder, never in the data directory.

## Consequences
- Easier: one server for both ways of starting; no change to runs, vault, reports or the API. The window is Chromium,
  the engine the web e2e suite already tests.
- Harder: two runtimes per build (Electron about 100 MB, Node about 40 MB); Electron and Node security updates are now
  release work (TB-031). Builds are per platform, on that platform (native `@napi-rs/keyring`).
- Local mode: `pnpm start` and the CLI are unchanged except for the exit codes and the data-directory lock
  ([ADR 0017](0017-a-local-server-locks-its-data-directory.md)); the app and `pnpm start` share the default data
  directory and its keystore entry. Hosted mode: unchanged; the app never offers it.
- Security: the dashboard page gets no Node, no preload, no permissions, no other origin; the token travels over the
  IPC pipe, never a URL bar, a log or stdout capture. The passphrase goes over stdin only. Unsigned builds show OS
  warnings (TB-031); on macOS the keychain may ask once to let the bundled Node read the key `pnpm start` stored.
- No migration. Rollback: stop shipping the app and delete `apps/desktop`; the server keeps working from `pnpm start`.

## Alternatives
- Electron's own Node (`ELECTRON_RUN_AS_NODE`): ties the server's Node and `node:sqlite` to Electron's release, and the
  stripped environment makes every child start as a GUI app (windows, dock icons).
- Tauri with a Node sidecar: smaller download, but a Rust toolchain and a second language in the repository, and the
  system web view (WebKitGTK on Linux) is not the engine the dashboard is tested on; downloads and links need more
  native code.
- A Node single executable that opens the system browser: no window to control (single instance, link policy, quit
  confirmation), and the sign-in link lands in the browser history.
