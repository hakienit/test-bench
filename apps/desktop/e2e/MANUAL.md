# Desktop app: manual platform checklist (TB-030)

What the automated tests cannot prove: the packaged build on a computer that has no Node, no pnpm and no development
tools, the real OS keystore, the Dock/Start-menu environment and the look of the window. The automated part is
`pnpm --filter @test-bench/desktop e2e` (criteria 1-11, 13, 14, 17-28, 31-35; 22 proves the runtime and the windows but not the
Dock or taskbar; 23 is only in `apps/desktop/src/logic.test.ts` (the PATH rules) and here, because the shell asks the login shell for
its PATH only when packaged; criterion 10 and 36 also in
`packages/cli/src/start-lock.test.ts`; the text of criterion 30 in `apps/web/src/export-dialog.test.tsx`).
Manual only: 12 (real OS keystore), 15 and 16 (which keystore the computer has; the prompt itself is automated with `--passphrase`),
29 (a browser installed); 23 on the packaged build; 22 also by hand (Dock and taskbar).

Run every section on each platform, on the packaged, unsigned build of the release candidate:

| Platform | Computer |
| -------- | -------- |
| macOS arm64 | Apple Silicon, current macOS |
| Windows 11 x64 | a user without Node, pnpm or Git for Windows unless a step says otherwise |
| Ubuntu LTS x64 | desktop session (X11 or Wayland), a user without Node |

Record the result of each step with the platform, the build (file name and SHA-256) and the date in the table at the end.
A step passes only when the stated result is seen. Stop and report a failure with what was on screen; do not retry until it passes.

## Before you start

- Check that `node`, `pnpm` and `npm` are not found: a terminal answers "command not found" / "not recognized" to `node -v`.
  The same terminal must not be used to open the app (steps 1 and 23 start it from the desktop).
- Install the build the way TB-031 describes; accept the "unknown publisher" / "unidentified developer" warning:
  - macOS: open the app once from Finder with right-click, Open. Gatekeeper warns because the build is not notarized.
  - Windows: SmartScreen "More info", then "Run anyway".
  - Linux: make the AppImage executable, or install the package.
- Start from a state with no Test Bench data: move the data directory away (`defaultDataDir()`):
  macOS `~/Library/Application Support/TestBench`, Windows `%LOCALAPPDATA%\TestBench`, Linux `~/.local/share/test-bench`
  (or `$XDG_DATA_HOME/test-bench`). Step 11 needs it back.

## Steps

### 1. Start without Node (criterion 1)
1. Open the app from the Dock, Start menu or launcher.
2. A window shows the dashboard of an empty instance with no sign-in page and no `session-required` text.
3. Quit with the menu. Open it again: the dashboard shows at once.

### 2. First start creates the data directory owner-only (criterion 2)
1. After step 1, the data directory exists at the default path above.
2. macOS and Linux: `ls -ld <dir>` shows `drwx------` and your user as owner.
3. Windows: `icacls "%LOCALAPPDATA%\TestBench"` lists only your account, SYSTEM and Administrators.

### 11. Same data as `pnpm start` (criterion 11)
Needs a computer that also has the repository install (Node 24.15+, pnpm). Quit the app first.
1. Run `pnpm start` from the repository, create a project "Shared", one case and one run (an ingested JUnit file is enough). Stop it with Ctrl+C.
2. Open the app: the project, the case and the run are listed.

### 12. Secrets stored by `pnpm start` reach a run in the app (criterion 12)
Continues step 11 on the same computer with the OS keystore working.
1. With `pnpm start`, store a secret `SAMPLE_TOKEN` in the project (Secrets page) and add a Vitest suite that lists it and uses the sample project.
2. Stop `pnpm start`. Open the app and run that suite: the `ENV01` test passes (the run received the secret).
3. macOS: the keychain may ask once whether the bundled program may use the stored key. Choose "Always Allow" and note that it asked. A refusal must show a plain message in the window, never a blank window.

### 13. An older database is migrated with a backup (criterion 13)
1. Put a data directory made by an older Test Bench build (from the previous release, or a copy kept from before a migration) at the default path.
2. Open the app: the dashboard shows the old projects.
3. `backups/` inside the data directory holds a new `bench.db.v<N>-<date>.bak` file written before the migration.

### 15. Working OS keystore: no passphrase (criterion 15)
1. On a platform with a keystore (macOS Keychain, Windows Credential Manager, Linux with GNOME Keyring or KWallet unlocked), open the app on an empty data directory.
2. No passphrase screen appears; the dashboard shows.
3. The key is in the keystore: macOS Keychain Access, "Test Bench"; Windows Credential Manager, Windows Credentials; Linux `secret-tool search service test-bench` (or the keyring viewer).

### 16. No keystore: the window asks for a passphrase first (criterion 16)
Linux only (a session with no Secret Service: log in with no keyring daemon, or `unset DBUS_SESSION_BUS_ADDRESS` in a launcher script that starts the app).
1. Open the app on an empty data directory.
2. A "Enter your passphrase" screen shows before any dashboard; no dashboard window exists behind it.
3. Fewer than 12 characters: refused with "at least 12 characters", the prompt stays (also automated with `--passphrase`).
4. 12 or more: the dashboard shows. Quit, open again, enter a different passphrase: "does not match this data directory", asked again; the right one opens it.

### 20. A run in a project with its own `node_modules` (criterion 20)
1. Install the project `examples/sample-project` somewhere on the computer (copy the folder, run its package manager once; this step may use Node, then check that the app does not need it: it uses its own).
2. Add it as a repository and a Vitest suite. Run it in the app.
3. The results equal the same run from `pnpm start`: same cases, same pass/fail (compare the run page counts).

### 21. A project without the test tool (criterion 21)
1. Add a repository folder that has no `node_modules` and a Vitest suite.
2. Run it: the run ends with the error code `tool-not-installed` and a plain message.

### 22. No extra window, Dock or taskbar icon during a run (criterion 22)
1. Start a run (step 20) and watch while it runs.
2. macOS: the Dock shows only Test Bench; no second bouncing or extra icon. Windows: the taskbar shows one Test Bench button and no console window flashes. Linux: the launcher/panel shows one entry and no extra window opens.
3. In the system process list, the suite runs under the bundled `node` (not under the Test Bench application binary).

### 23. Launched from the Dock, Start menu or launcher, `git` and agent CLIs are found (criterion 23)
On a computer that has `git` and one agent CLI (Codex CLI or Claude Code) installed through a user-level path (Homebrew, nvm, `~/.local/bin`, npm global).
1. Quit the app. Open it from the Dock, Start menu or launcher, never from a terminal.
2. Repositories: add a git repository and use a git action (fetch, branch list): it works.
3. AI workbench: the provider list shows the installed agent CLI as available, and its check succeeds.
4. Repeat from a terminal (`open -a`, `start`, or the binary): the result is the same.

### 29. PDF with a browser installed (criterion 29)
1. On a computer with Chrome, Edge, Chromium or Brave, open a run, Export report, choose PDF, Download.
2. A PDF file is saved (downloads folder or the save dialog) under the name the dashboard offered, and it opens.

### 30. PDF without a browser (criterion 30)
1. On a computer with none of them (rename the browser's application temporarily, or use a clean virtual machine), try the same PDF export.
2. The dialog says "PDF needs Chrome, Edge, Chromium or Brave on this computer. Export HTML instead and print it from your browser."
3. It does not mention an environment variable. Exporting HTML then works.
4. PDF with a browser (step 29) and every other format (HTML, CSV, XLSX, DOCX, JSON) saved in the automated test; check one of them here on the packaged build.

### 36. The repository commands still work (criterion 36)
On the computer with the repository install and Node 24.15+. The app must be closed unless the step says otherwise.
1. `pnpm start`, then Ctrl+C: starts and stops as before. `node packages/cli/bin/test-bench.mjs doctor` prints the Node, SQLite, data directory and keystore lines.
2. `test-bench ingest` with a JUnit file, `test-bench mcp` (an MCP client lists runs) and `test-bench secrets import` work while the app is open on the same data directory.
3. With the app open, `pnpm start` refuses with "Another Test Bench is using this data directory"; with `pnpm start` running, the app shows the same message in its window and offers Quit.

## Platform notes

### Linux: Electron sandbox
- The app's window needs the Chromium sandbox. On Ubuntu 24.04 and later, unprivileged user namespaces are limited by AppArmor
  (`kernel.apparmor_restrict_unprivileged_userns=1`): an unpackaged or AppImage build may stop with "The SUID sandbox helper binary was found, but is not configured correctly" or
  "No usable sandbox". Write down exactly what the build does on a clean Ubuntu LTS install: starts, or shows that message.
- A build that needs `--no-sandbox` to start is a finding for the release, not a pass. Report it with the Ubuntu version and
  `sysctl kernel.apparmor_restrict_unprivileged_userns`. (The automated tests use `TB_E2E_NO_SANDBOX=1` only in containers.)
- Also try a Fedora-family desktop (Q7): same steps 1, 16, 22, 23.

### macOS: keychain prompt
- The first start after `pnpm start` stored the key (step 12) may show a keychain dialog naming the bundled `node`. Record the wording and
  whether "Always Allow" stops it from coming back at the next start.
- A computer that has never run `pnpm start` shows no prompt in step 15.
- Apple Silicon only is required for 0.1.0 unless Q7 adds Intel; if an Intel Mac is available, run steps 1, 12, 20 and 22 on it.

### Windows
- SmartScreen shows the unknown-publisher page once per downloaded file. Taskbar and process checks in step 22 use Task Manager, Details tab.
- Run step 23 from the Start menu; Windows gives the app the system PATH, so also check a tool installed only for your user.

## Results

One line per platform and step. Copy this table for each build.

| Build (file, SHA-256) | Platform | Step | Result (pass / fail / not run) | Date | Tester | Notes |
| --------------------- | -------- | ---- | ------------------------------ | ---- | ------ | ----- |
|                       |          |      |                                |      |        |       |
