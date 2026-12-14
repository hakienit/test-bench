# Desktop app: manual platform checklist (TB-030)

What the automated tests cannot prove: the packaged build on a computer that has no Node, no pnpm and no development
tools, the real OS keystore, the Dock/Start-menu environment and the look of the window. The automated part is
`pnpm test:e2e:desktop` natively and the `desktop-e2e` job on Linux (criteria 1-11, 13, 14, 17-28, 31-35; 22 proves the runtime and the windows but not the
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
- Install the build the way [docs/install.md](../../../docs/install.md) describes (download from the release page, check
  the checksum, pass the unsigned-app warning of the OS; Linux installs the `.deb`). The per-OS install, upgrade and
  uninstall proof for a release is in [RELEASE-CHECKLIST.md](RELEASE-CHECKLIST.md).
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

## Updates (TB-033, ADR 0020; the feed since TB-093, ADR 0080)

The check, the download, the checksum, the confirmations and the window are automated in `e2e/updates.spec.ts` (criteria 1-3, 5-10,
12-34, 35-42, 47, 49-56; pure rules, including 4, 11, 15, 17, 45, 51 and 52, in `src/acceptance.test.ts`). They run on the unpackaged shell against a
loopback release host, with `shell.openPath` stubbed. The macOS banner and in-app install (TB-093b, criteria 50-63) are automated the same way: the flow in
`e2e/tb093b-banner.spec.ts` on the unpackaged shell with stub tools in place of `hdiutil`, `ditto`, `codesign` and `open`, the helper script in
`src/tb093b-helper.test.ts`, the staging checks in `src/tb093b-stage.test.ts`, the source rules in `src/tb093b-source.test.ts`. What no automated test can show, because it needs a packaged build, a real
installer, a real release host over https, or the OS itself, is below. Run it on each platform with a packaged, unsigned build that carries a
release source (`desktop-package --release-source https://api.github.com/repos/hakienit/test-bench-releases`; every build of `pnpm release` carries it; a `pnpm release --local` build does not), a published newer release
for this OS in the public releases repository (installer and `SHA256SUMS` as assets of the release; a throwaway public repository with the
same source form does for a rehearsal; `docs/install.md` says how a tester installs), and a clean user.

Build and file under test: record the installed build and the offered file (name and SHA-256) in the results table with each step.

### U1. Packaged build checks by itself (criteria 1, 7, 52)
1. Install the older packaged build. Open it: the dashboard shows at once. Windows and Linux: within a few seconds the Updates window opens with `Update available`, the installed and the new version, notes, Download, Later, Skip this version. macOS: no window opens; a banner at the bottom right of the dashboard reads `Test Bench <version> is available` with Update, Later and Skip this version.
2. Quit and open again within 24 hours: no window, no request (watch the release host's access log, or the Updates menu item: it still reads `Update available: <version>` only after Later).
3. Open the app with `TEST_BENCH_RELEASE_SOURCE=http://127.0.0.1:1/repos/hakienit/test-bench-releases` and the argument `--release-source http://127.0.0.1:1/repos/hakienit/test-bench-releases` set: the packaged app ignores both (the release host's log still shows only the address built into the app).

### U2. The release page and its link over https (criteria 17, 18)
1. In the window, `Open release page` is shown only when the release page is https on `github.com`; the click opens the system browser at that page, not a window of the app.
2. Release notes that contain markup, a script tag or a link show as text; nothing runs, no link in the notes is clickable.
3. On an Intel Mac, Windows on ARM or Linux arm64 (any one that is at hand) the window offers no Download, only the release page.

### U3. Windows: Install starts the setup, no administrator prompt from the app (criterion 43)
1. Windows 11 x64, a standard user. `Ready to install` says the setup starts and Test Bench closes, that the app is unsigned and that Windows may warn.
2. Before Install, run `Get-Content -Stream Zone.Identifier "<userData>\updates\<name>.exe"` (the folder is `%APPDATA%\Test Bench\updates`). It must show `ZoneId=3` and `HostUrl=` with only the download origin (`https://github.com`: scheme and host, no path or query). Record the output.
3. Click Install. Test Bench closes and the NSIS setup of the new version starts. SmartScreen must show its unknown-publisher warning on the update installer: record its wording and whether it differs from the first install (finding F6).
4. The elevation prompt, if any, comes from the setup (a per-machine install); Test Bench itself asked for no administrator rights before that.
5. Finish the setup, open Test Bench: About shows the new version.

### U4. macOS: the banner updates the app in place (criteria 50-63, 65)
Hand checks c3, c5 and c12 of the ticket log run this step; their result rows are in step 15 of the release checklist (rehearsal of 2026-12-14). Two ways to see an update: the banner with Update appears in the main window when the app finds the update itself; a manual **Check for Updates…** opens the Updates window instead, with Download and then Install and restart. Apple Silicon, a packaged ad-hoc build in `/Applications`, an older version installed, a newer release published.
1. The banner shows `Test Bench <version> is available` (a manual check shows the Updates window: Download, then Install and restart, with the same steps after it). Click Update: the banner shows the percent and Cancel, then `Checking the download…`, then `Installing Test Bench <version>. Test Bench will close and open again.` Test Bench closes and opens again on its own with no further click and no dialog from macOS. Settings shows the new version, and the project, case, run and secret made before are present.
2. There is no download mark and no Gatekeeper warning. Run `xattr -p com.apple.quarantine "/Applications/Test Bench.app"`: it must report `No such xattr`. If the downloaded `.dmg` is still in `<userData>/updates` (the folder is `~/Library/Application Support/Test Bench/updates`), run the same command on it: the same answer. Run `codesign --verify --deep --strict "/Applications/Test Bench.app"` (no output) and `codesign -dv "/Applications/Test Bench.app"` (`Signature=adhoc`). `spctl -a` saying `rejected` is expected for an ad-hoc app. Record each output.
3. `/Applications` holds only `Test Bench.app` (no `.test-bench-update-*` folder, no old copy).
4. A run is active: Update ends with the box `Update Test Bench?` after the download and the copy, with `Stop and update` and `Keep running`. Keep running changes nothing; Stop and update ends the run as `cancelled`, then the app closes and opens again.
5. Not replaceable (c12): run the app from the mounted dmg, then from `/Applications` as a standard user, then from `~/Applications`. The first two show the install command in the banner and no Update button; `~/Applications` updates.
6. Keychain (c5): after the update macOS may ask for access to `Test Bench Safe Storage` and the vault key. Record each prompt and its wording. Allow and Always Allow leave secrets usable. Deny must open the app with a plain message and no data loss: record what it shows.
7. A failed swap (c8, with the other hand check): `chflags -R uchg "/Applications/Test Bench.app/Contents/Resources"`, click Update. The old app stays or opens again and the banner reads `Update failed: the app could not be replaced. You are still on <version>.` Then `chflags -R nouchg` the same folder. Record any "prevented from modifying apps" notice from macOS App Management.

### U5. Ubuntu: Install opens the package, the command works (criterion 45)
1. Ubuntu LTS x64, desktop session. `Ready to install` says the package opens in the system's installer and Test Bench stays open.
2. Click Install. The default handler (Software / App Center) opens the `.deb`; Test Bench stays open and shows `Finish the install in a terminal`, `sudo apt install '<path>'`, Copy and "Quit Test Bench first".
3. Click Copy. Quit Test Bench. Paste the command in a terminal and run it: the install finishes and asks for your own password (the app never ran `sudo`). If the default handler opens a different program or none, record it.
4. Open Test Bench: About shows the new version.

### U6. No marks removed, no other program run (criterion 46)
1. On each OS, watch process creation during Install with the OS tool (Windows: Process Monitor or `Get-WinEvent` process creation; macOS: `sudo eslogger exec` or Activity Monitor; Linux: `ps` or `auditd`).
2. Windows and Linux: the app starts no process other than what `shell.openPath` hands to the OS (the installer file or its default handler). Windows marks the file with a `Zone.Identifier` stream as a file write, so no process; Linux marks nothing. macOS: there is no mark on the disk image or on the updated app, and the only processes are `hdiutil`, `ditto` and `codesign` from the app (before it closes), and `sleep`, `mv`, `rm` and `open` from the helper script `update-helper.sh` (a `/bin/bash` child that outlives the app). No `xattr`, no `sudo`, no `osascript`, no PowerShell, no `Unblock-File`. Each tool names only paths the app built.
3. Record what each OS warns for the unsigned file the app marked (Windows only now), and whether the install guide's steps are still the right ones (F6).

### U7. Data kept across the update (criterion 48)
1. With the older packaged build (0.1.0 or the earlier release) create a project, one case, one run (the sample suite) and one secret.
2. Update with the steps of U3, U4 or U5 for the OS.
3. Open the new build: the project, the case, the run and the secret are all present (the secret value is usable: run a suite that lists it, as step 12), and Settings and About show the new version.
4. `backups/` in the data directory holds a file written before a migration if the new version migrated the database.

### U8. Real release host and the keychain after an update (criteria 15, 16)
1. With the packaged build, check and download from the real releases repository. Record the hosts the app contacts (`nettop -m tcp -p <pid>` or `lsof -i -a -p <pid>`): only `api.github.com`, `github.com` and the download host GitHub redirects to.
2. Record the host name the download is redirected to. It must be in the app's allowed host list; if it is not, the download fails by design and this is a finding for the ticket log (a one-line change to the list), not a pass.
3. macOS: after the in-app update the keychain may ask once about the stored key (record its wording and whether "Always Allow" sticks; step 6 of U4 records the same prompts). A refusal must leave the app working with the same data, and no second `test-bench` keychain item exists.
4. The window shows no field for a token and `settings.json` in the Electron profile (`%APPDATA%\Test Bench`, `~/Library/Application Support/Test Bench`, `~/.config/Test Bench`) holds no `token` key.

### U9. Failures that need the real machine (criteria 29, 42)
1. A full disk: with a small test volume as the Electron profile (or a quota) the download ends in `Download interrupted` naming the disk, nothing is left in `updates/`, and Try again works after space is freed.
2. Windows only (the e2e test needs SIGSTOP): suspend the server process in Process Explorer (Suspend), pick Install on `Ready to install`: after 5 s the confirmation `Test Bench could not check for active work.` shows with "Stop and install" and "Keep running".

### U10. Proxy-only network (ADR 0020)
The check and the download use Node's `fetch`, which ignores the system proxy and its certificates. On a network where the release host is reachable only through a proxy, the automatic check fails quietly (criterion 23) and a manual check says it cannot reach the release page. Record this once per site; the tester then installs the new version by hand from the release page (`docs/install.md`).

## Manual browser (TB-053 slice a, ADR 0037)

The view's lock, blocked windows, downloads, permissions and certificates, the evidence per step, the clearing of the session and
the password rule of the screenshot are automated in `e2e/manual-browser.spec.ts` (criteria 8-22, 25, 27, 28, 32) against a fixture
site on this computer. What needs a real desktop, a real page or the OS is below. Run it on each platform with the packaged build, a
cycle in a project whose environment has "Allow manual browser and recording" on and points at a real dev or staging app.

### B1. The view fills its rectangle, at every zoom and window size (criterion 8)
1. Open a manual cycle, press Browser. The page sits right of the steps, with no gap and no overlap, and the steps stay readable.
2. Press Ctrl+= (Cmd+= on macOS) twice and Ctrl+- (Cmd+-) four times; resize the window, maximise it, restore it, move it to a second
   screen with another scale if there is one. After each change the page still fills exactly the reserved rectangle.
3. Open any dialog of the dashboard (Save, the defect dialog): the page disappears while it is open and comes back when it closes.

### B2. F6 and Tab between the steps and the page (criterion 8)
1. With the focus in the steps, press F6: the focus is in the page (type into a field of the page). Press F6 again: the focus is back in the steps.
2. Tab through the toolbar (address field, Reload view, Reset, Close): every control shows a focus ring; none is skipped.
3. macOS and Linux: repeat step 1 with the page showing a full-screen video or an iframe; F6 still leaves the page.

### B3. The real app (criteria 9-17)
1. In the real app, sign in, then use a link that opens a new tab, one that downloads a file, one that asks for the camera, the
   microphone, your location or notifications: nothing opens, nothing is saved, the page sees "denied", and the panel names each block.
2. A sign-in through an identity provider on another origin shows "Blocked: <origin>" and stays on the page.
3. An environment on https with a certificate your computer does not trust (a self-signed staging server) shows an error page with no
   "Proceed" link. One behind a corporate proxy with its own root certificate: record what the page shows.

### B4. Nothing of the session stays (criterion 18)
1. Sign in to the app in the view, then quit Test Bench with the view open. Open the Electron profile folder (`%APPDATA%\Test Bench`,
   `~/Library/Application Support/Test Bench`, `~/.config/Test Bench`) and the data directory: no `Partitions` folder named `browser-*`,
   no cookie or storage file that holds the sign-in, and no screenshot outside `evidence/`.
2. Start the app again, press Browser: the app asks for a sign-in again.

### B5. A page that hangs, a screenshot you can look at (criteria 21, 22, 32)
1. Open a page with an endless loop (a `for(;;){}` button). After the system's delay the panel says "The page stopped responding"; Reload view
   restarts the page and every mark in the steps is still there.
2. Type a password into a field of the page and mark the step: open the "auto" screenshot in the evidence. The field is empty; other text
   fields keep their text (known limit: only password fields are hidden).

## Notifications and the badge (TB-047, ADR 0024)

The decisions (when a notice is shown, when not, the burst of 3 + 1, the fixed text, the link whitelist, the badge text), the server's
messages and the switch are automated: `src/tb047-notices.test.ts`, `apps/server/src/tb047-ipc.test.ts` and `e2e/notifications.spec.ts`
(criteria 1-11, 14, 15, 17-24, 26-33; 15 for an AI job only; 12 only as the pure rule "stopping gives none", no e2e: a quit ends work as `cancelled`, which is never notified). That e2e replaces `Notification`, `BrowserWindow.getFocusedWindow` and the
badge calls, so it proves what the shell asks the system for, not what the system does with it. What needs the real operating system is
below: run it on each platform with the packaged, unsigned build, the switch On (the first start default) and the OS notifications of the
app allowed. A step that needs a project with runs: open the sample project (Try the sample) and start its suite, or upload a result file
with a failure through an ingest token.

### N1. The real notice, its text and its click (criteria 1, 5, 14, 19, 20)
1. Start a run that takes a few seconds. Switch to another program (or minimise Test Bench) before it ends.
2. Within about 2 seconds of the end the system shows one notice titled `Run finished` or `Run failed`, body `A run has finished.` / `A run has failed.`
   Neither holds a project, suite, case, branch, path or error word.
3. Click it. The window comes back (restored if it was minimised, on this virtual desktop or Space), has the focus, and shows that run's page. The bell no longer lists the entry as new.
4. Repeat with the Test Bench window in front: no notice shows (the bell shows the entry).

### N1b. A notice whose toast has timed out still works (criteria 14, 19)
1. Repeat N1 steps 1 and 2, but do not click the toast. Wait about 10 seconds until it disappears from the screen.
2. Windows: open the notification centre (Action Center). macOS: Notification Center. Linux: the notification panel. The notice is listed there.
3. Click it. The window comes back, has the focus and shows that run's page; the entry is read (the badge or overlay drops by one). If the list entry does nothing, report it: the shell lost the click handler of a notice whose toast closed.

### N2. Focus, Do Not Disturb and quiet hours (criterion 13)
1. Windows: turn on Do not disturb (Focus). macOS: turn on a Focus. Ubuntu/GNOME: turn on Do Not Disturb in the notification panel.
2. End a run while another program is in front. The system holds the notice back: no banner and no sound; it appears in the notification centre when the mode ends (or never, as the OS decides).
3. Turn the mode off and end another run: the banner shows. In both cases the badge or overlay shows the unread count.
4. Linux: with `dbus-monitor "interface='org.freedesktop.Notifications'"` open, the Notify call carries no `urgency` hint, or urgency 1 (normal), never 2 (critical).

### N3. The Windows toast carries the app name and icon (criterion 34)
1. The notice of N1 names `Test Bench` in its header and shows the app icon, not `electron.exe`, `dev.testbench.desktop` or a generic icon.
2. Settings, System, Notifications lists `Test Bench` with its icon; turning it off there stops the notices and the app shows no error (the bell still lists the entries).

### N4. macOS first notice and the Dock badge (criteria 24, 35)
1. First notice of a new, unsigned app: the system asks once whether `Test Bench` may send notifications. Choose Don't Allow: the app shows no error, no later notice asks again, the bell still lists the entries.
2. In System Settings, Notifications, allow it. The next notice shows.
3. The Dock icon shows the unread count as a red badge; opening the entries in the bell and reading them lowers it, and at 0 the badge is gone, also while the window has the focus.

### N5. The Windows taskbar overlay (criteria 25, 26)
1. With 5 unread entries the taskbar button carries a small overlay with `5`. Hover the button or use a screen reader: the overlay's description is `5 unread`.
2. With 100 or more unread entries (upload 100 result files with a failure, or run a loop of `test-bench ingest`), the overlay reads `99+` and stays readable at 100% and at 200% display scale; its description gives the real count.
3. Read all in the bell while the window has the focus: the overlay disappears at once.
4. Switch Desktop notifications Off in the bell's settings: the overlay is gone; On again: it returns.

### N6. Linux badge and a session with no notification service (criteria 24, 28, 33)
1. A launcher that supports counts (Ubuntu's dock, KDE's task manager) shows the unread count on the Test Bench icon. One that does not (a plain panel) shows nothing, and the app shows no error.
2. Run the app in a session with no notification daemon (for example `dbus-run-session -- <app>` on a minimal desktop, or stop the daemon). End a run with another window in front: no dialog, no crash, no error screen; the bell lists the entry.

### N7. The update notice (criterion 16)
1. Install an older packaged build that carries a release source, with a newer release published for this OS (the setup of step U1). Minimise the app, then open it again through a start that makes an automatic check due.
2. With no Test Bench window focused: a notice `Update available`, body `A new version of Test Bench is available.` shows once, with no count on the badge for it. Click it: the Updates window opens, shows and has the focus, with the version on offer.
3. With a Test Bench window focused when the check ends: no notice; the Updates window opens as in step U1.
4. With the switch Off: no notice; the Updates window opens as before.

### N8. The lock screen and a shared screen (criterion 20, the spec's story 5)
1. Lock the screen, end a run from another computer (an ingest upload) or from a scheduled run, and look at the lock screen (only on systems that show notices there): the text is `Run finished` or `Run failed` and the generic body, with no name.
2. Share the screen in a meeting and end a run: the same, no names.

## Not proven by the Linux CI run

The `desktop-e2e` job runs both spec files on Linux under xvfb. It does not prove these; each is a manual step of this file or the
opt-in run on a Mac.

- Real OS keystore: manual step 12, 15, 16
- Dock icon and taskbar: manual step 22
- Gatekeeper: no warning and no download mark after an in-app update: manual step U4
- The in-app install from the dmg with the real `hdiutil`, `ditto`, `codesign` and `open`, and the App Management check on the swap: manual step U4
- Keychain prompt: manual step U8
- `launch.ts` macOS-only branches (`realpath-tmpdir.mjs`, `environmentOf` and `executableOf` through `ps`): `pnpm test:e2e:desktop` on a Mac
- `release-host.ts` macOS installer name and `HAS_INSTALLER` on darwin-arm64: `pnpm test:e2e:desktop` on a Mac
- Packaged build on a computer without Node: manual step 1, U1
- Manual browser bounds, zoom, second screen, F6 and focus rings: manual step B1, B2
- Manual browser on a real page, an identity provider, a corporate proxy, the profile folder after quit and a hung page: manual step B3, B4, B5
- Real toast, its name and icon, Do Not Disturb, the lock screen, the macOS prompt, the Windows overlay look, the Linux badge and daemon, the update notice: manual step N1 to N8

## Platform notes

### Linux: Electron sandbox
- The app's window needs the Chromium sandbox. On Ubuntu 24.04 and later, unprivileged user namespaces are limited by AppArmor
  (`kernel.apparmor_restrict_unprivileged_userns=1`): an unpackaged or AppImage build may stop with "The SUID sandbox helper binary was found, but is not configured correctly" or
  "No usable sandbox". Write down exactly what the build does on a clean Ubuntu LTS install: starts, or shows that message.
- A build that needs `--no-sandbox` to start is a finding for the release, not a pass. Report it with the Ubuntu version and
  `sysctl kernel.apparmor_restrict_unprivileged_userns`. (The automated tests use `TB_E2E_NO_SANDBOX=1` only in the `desktop-e2e` CI job.)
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
