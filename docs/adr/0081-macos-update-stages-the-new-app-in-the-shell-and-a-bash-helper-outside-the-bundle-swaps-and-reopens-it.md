# 0081: A macOS update stages the new app in the shell, and a bash helper outside the bundle swaps and reopens it

Status: accepted
Ticket: TB-093 (part 093b)

## Context
[ADR 0020](0020-desktop-update-check-is-a-hand-built-check-of-the-gitlab-release-in-the-shell.md) ended an update by
marking the installer with `com.apple.quarantine` and opening the dmg; the user dragged the app and chose Replace.
[ADR 0080](0080-desktop-updates-come-from-the-public-github-releases-repository-without-a-token-and-macos-installs-with-a-checked-script.md)
moved the feed to GitHub and left that install part to this ticket. The PM decided (TB-093): no Apple signing or
notarization, a banner with one Update click, no drag, no Gatekeeper warning, and a failed update leaves the old
version working. Constraints in the code: the packaged app sets the Electron fuse `runAsNode: false` and packs its
files in `app.asar`, so it has no general Node outside its own bundle; the bundled Node of the server sits inside the
bundle being replaced. The dashboard is the server's page and has no preload on purpose
([ADR 0016](0016-desktop-app-is-an-electron-shell-around-the-unchanged-server-on-a-bundled-node.md)); TB-093 adds no
server route. A running app must not have its bundle changed under it: Electron starts helper processes and reads
resources from the bundle while it runs.

## Decision
- **Who self-installs.** A packaged app on macOS. An unpackaged shell does only when the dev arguments
  `--update-target <fake .app>` and `--update-tools <stub folder>` are both given (tests; `devArgs` ignores them when
  packaged), so it never touches Electron's own app in `node_modules`. Windows and Linux keep the 0020 flow (Updates
  window, installer opened by the system), unverified.
- **Where it may.** The bundle is the `.app` three levels above `process.execPath`. Update is offered only when this
  user can write both the bundle and its parent folder (`access W_OK`); a disk image, App Translocation, a read-only
  folder or `/Applications` of a standard user fails that, and the banner then shows the install command instead.
  Nothing is downloaded in that case.
- **Staging in the shell, before anything closes.** After the download matched `SHA256SUMS` (0080), the shell hashes
  it again and then, still running and with the dashboard live:
  1. makes the stage folder `<parent>/.test-bench-update-XXXXXX` (same volume, so the swap is a rename);
  2. runs `/usr/bin/hdiutil attach -nobrowse -readonly -noautoopen -mountpoint <updates>/mnt-XXXXXX <dmg>`;
  3. runs `/usr/bin/ditto <mount>/Test Bench.app <stage>/new.app`, then detaches the image;
  4. checks the copy: `/usr/bin/codesign --verify --deep --strict`, `Contents/Info.plist` (XML) has
     `CFBundleIdentifier` `dev.testbench.desktop` and `CFBundleShortVersionString` equal to the offered `X.Y.Z`, and
     the main executable's Mach-O header is arm64 (thin, or fat with an arm64 slice).
  Any failure deletes the stage and the mount point and shows `Update failed: <reason>`; the app never closed. Only
  then does the shell ask before stopping active work (as Quit does), so a run started during staging is asked about
  too; Keep running deletes the stage. A quit request during staging is ignored; a quit after it deletes the stage.
  At start, a leftover stage beside the app that holds no `old.app` is deleted.
  Tools are called by absolute path through `execFile` with no shell and a fixed `PATH`; no argument comes from the
  feed except the version label, which passed the tag rule of 0080 and only appears inside file names the app built.
- **The helper.** `apps/desktop/update-helper.sh`, packed in the asar, is copied to `<userData>/updates/` (mode 700)
  and started as `/bin/bash <copy> <pid> <bundle> <stage> <result file>`, detached, with the environment
  `{ PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME }` only, after the server stopped and the windows closed; then the
  app quits. It follows the rules of the install script of 0080 (bash 3.2, one function called on the last line, no
  `sudo`), validates its arguments, and runs only `sleep`, `mv`, `rm` and `open`:
  1. waits up to 60 s for `<pid>` to end (else `stuck`: stage removed, nothing swapped);
  2. `mv <bundle> <stage>/old.app`, then `mv <stage>/new.app <bundle>`; a failure moves the old bundle back (`swap`);
  3. `open <bundle>`; a failure moves the new bundle aside and the old one back (`launch`);
  4. on success removes the stage with the old bundle; on any failure writes the reason to
     `<userData>/updates/update-result`, removes the stage, and opens the old app.
  It never deletes the stage while it holds the only complete bundle.
- **The old app after a failure** reads `update-result` before it empties `updates/` at start (as 0020) and shows
  `Update failed: <reason>. You are still on <version>.` with Update again, which checks and downloads anew.
- **No download mark.** The update writes no `com.apple.quarantine` and runs no `xattr`; the macOS branch of
  `markDownloaded` goes. The dmg is written by Node, which adds no mark, so the copied app carries none.
- **The banner** is a `WebContentsView` owned by the shell in the dashboard window, loading `static/banner.html`
  with its own sandboxed preload (`window.testBenchBanner`, fixed message names). It is a card at the bottom right,
  kept above the manual-browser view. The dashboard page still has no preload and no bridge. In self-install mode an
  automatic find shows the banner instead of opening the Updates window, also while a run is active.

## Consequences
- Easier: one click from banner to the new version; no drag, no warning; a bad image or a failed copy never closes the
  app; the helper is small enough to test with stub tools on Linux, as the install script is.
- Not atomic: bash has no `renamex_np(RENAME_SWAP)`. Between the two renames (microseconds) the bundle path is
  empty; the complete old bundle is then at `<stage>/old.app` in the same folder. A power loss or a kill of the helper
  in that instant leaves no app at the path; the install command repairs it. A true swap needs native code or a
  signed tool and is not built.
- The helper treats a successful `open` as success. A new version that starts and then crashes is not rolled back;
  the install command with `TB_VERSION` is the way back, and data migrated by the new version needs the `.bak`
  ([install guide](../install.md)).
- Keychain: each ad-hoc build has a new code signature, so macOS may ask again for the app's keychain items after an
  update (TB-093 G5, checked by hand). A stable self-signed certificate would avoid that; it is not built.
- Security: the shell now starts a process that outlives it and renames folders next to the app. Inputs are paths the
  app computed and a pid; the environment carries no credential; no administrator right is asked. Trust is still that
  of 0080: a compromised releases repository installs code with one click, now with no Apple check at all.
- Local mode: only the desktop shell changes; the server, the database, the routes and `access.ts` are unchanged.
  Hosted mode: unchanged. No migration: `updates/` gains two short-lived files (the helper copy and the result).
- Rollback: a build without `release.json` checks nothing; reverting this change restores the 0020 install part
  (mark and open the dmg). The install command stays the manual way.
- Watch: macOS App Management (Privacy & Security) may stop a process from moving or deleting an app bundle; then
  the swap fails safely (`swap`, the old app reopens) but no update ever lands until the user allows Test Bench
  there. Not known for an ad-hoc app; the first packaged run must show it. Also Electron's Info.plist format (XML
  today; a binary plist makes the check fail closed), the helper's 60 s wait against a slow quit, and the asset hosts
  of 0080.

## Alternatives
- **Swap in the main process, then `app.relaunch()`:** no helper, but the running app's bundle changes under it, and
  a launch failure cannot be seen or rolled back once the app has exited.
- **A helper that also mounts, copies and checks after the app quits:** one script, but the app closes for many
  seconds with nothing on screen, a user who reopens it meanwhile runs the bundle being replaced, and a bad image costs
  a restart.
- **A Node helper:** fs calls instead of `mv` and `rm`, but there is no Node outside the bundle (`runAsNode` is off,
  the server's Node is inside it); copying a Node binary out adds 100 MB and a second signed executable to trust.
- **`electron-updater` / Squirrel.Mac:** an atomic install for free, but it requires a Developer ID signed app, which
  the PM decided against.
- **The banner in the dashboard page through a server route:** native look, but TB-093 adds no route, the same page
  serves browsers and hosted instances, and a page script could then start an install.
- **DOM injected into the dashboard from an isolated world:** no new view, but the page's own script and styles can
  hide or restyle it, and every reload must re-inject it.
