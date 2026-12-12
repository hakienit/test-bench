# Release checklist: desktop installers (TB-031)

Run on each OS, with the file that is to be published: on the rc's published pre-release, or on a `pnpm release --local` build of the same commit, before the final tag is pushed. The final is built from the same commit only if `origin/main` has not moved: push the final only while it is still the commit of the rc you tested, and run a new rc first if `main` moved. It is the proof for what no
automated test can show: the install, the first open, the upgrade and the uninstall of the packaged, unsigned build.
Platform checks of the app itself (keystore, sandbox, Dock and taskbar) are in [MANUAL.md](MANUAL.md); the guide the
tester follows is [docs/install.md](../../../docs/install.md).

## Rules

- This file is a template. Results are filled in the ticket log, not in the repository: copy a block there and fill it.
- Each step has a result (`pass`, `fail` or `not run`), the date, the OS version used, the installer file name and its SHA-256.
- A block with a step not run or failed goes to the release notes as "not verified" (edit the release notes on GitHub,
  under `### Not verified`), or the release is not created.
- No block is marked passed without a result for every step.
- Use a clean user that has no Node, no pnpm and no Test Bench data. Install the way docs/install.md says, nothing else.
- Stop on a failure and write down what was on screen. Do not retry until it passes.
- Upgrade (step 7) is skipped for 0.1.0 because there is no previous release; say so in the ticket log. When a
  release candidate exists, rehearse upgrade from rc.N to rc.N+1 and record it.

Steps (the same for each OS; the proof path of acceptance criteria 6, 8, 10 to 12, 19, 21 and 22 of TB-031):

1. Checksum matched: download the installer and `SHA256SUMS` from the release page of the public releases repository
   (`https://github.com/hakienit/test-bench-releases/releases`, the rc pre-release, or a `pnpm release --local` build) and run the check from docs/install.md
   (`shasum -a 256 -c` on macOS, `Get-FileHash` on Windows, `sha256sum -c` on Linux). Result: OK for this file.
2. Checksum mismatch shown: on a copy of the installer with one byte changed, the same check reports `FAILED`
   (macOS, Linux) or `MISMATCH` (Windows), as the guide shows.
3. Clean install on a user without Node or pnpm, with the steps of the guide (warning screens included).
4. First open shows the signed-in dashboard: no sign-in page and no sign-in link to copy.
5. One sample suite run finishes: add `examples/sample-project` as a repository and a suite, run it; the run ends passed or failed.
6. Settings shows `Test Bench <X.Y.Z>`, the version of the tag (without `-rc.N`).
7. Upgrade from the previous release keeps the project, the case, the run and the secret (skipped for 0.1.0, see Rules).
8. Running app plus newer installer: with the app open, start the newer installer; the guide's Quit Test Bench step
   prevents a half-replaced install. Then the upgraded app shows the same data.
9. Uninstall the normal way for the OS: the data folder stays, the OS keystore entry stays, and a reinstall shows the same projects.

## Update path (TB-033, ADR 0020; the feed since TB-093, ADR 0080)

Run after steps 1 to 9, on each OS, with the packaged build that is to be published. The in-app check and download are
automated (`e2e/updates.spec.ts`); this block proves the part that needs the real installer, the real release host and the
OS. The steps are written out in [MANUAL.md](MANUAL.md) (U1 to U10).

Setup: the older build (the previous release, or a build of this release's code under an earlier `--label`) installed
for a clean user, carrying the release source (`desktop-package --release-source https://api.github.com/repos/hakienit/test-bench-releases`; every build of `pnpm release` carries it; a `pnpm release --local` build does not), and a newer release published with its installers and `SHA256SUMS` as assets (a throwaway public repository on GitHub, with the same source form,
does for a rehearsal). An installed rc build is offered the next rc of the same `X.Y.Z` (with Include pre-release versions on) and its final
(TB-093 criteria 31-32); a final build is offered only a higher `X.Y.Z`. While no second release exists, say "not run: no
previous release" in the ticket log.

10. The old build announces the newer one once, with notes, and Download shows percent, size, speed, time left; the file
    lands in the app's `updates` folder, `Checking the file` and `Ready to install` follow (U1). On macOS the banner announces it
    and Update does the download, the check and the install in one click.
11. The `Ready to install` text names this OS's steps and says the app is unsigned; Install starts the installer (Windows:
    setup starts, app closes, no prompt from the app; Ubuntu: the package opens, app stays, `sudo apt install '<path>'`
    works after Quit) (U3, U5). macOS: the banner's Update closes the app, replaces it in its folder and opens the new
    version with no dialog from macOS (U4).
12. The marks and the processes. Windows: the app added the download mark, `Get-Content -Stream Zone.Identifier <file>` shows
    `ZoneId=3` and only the release origin as `HostUrl`; Linux has none. macOS: there is no mark on the disk image or on the
    updated app (`xattr -p com.apple.quarantine` reports `No such xattr`) and the app started only `hdiutil`, `ditto`,
    `codesign`, and through its helper script `sleep`, `mv`, `rm` and `open`. On every OS no mark was removed, and no
    `xattr`, no script of another kind and no `sudo` ran. Record what SmartScreen showed for the marked Windows installer
    (finding F6) (U3, U4, U6).
13. After the install: About and Settings show the new version, and the project, the case, the run and the secret from
    before are present (criterion 48, U7).
14. Release host: the checks and downloads reach only `api.github.com`, `github.com` and the download host GitHub redirects to; record that
    host name, which must be in the app's allowed list (otherwise the update fails by design; record it). The window offers no token field
    and `settings.json` holds no `token` key (U8). Proxy-only networks are listed in the ticket log as unsupported for the check (U10).
14a. Full disk or unwritable `updates` folder (TB-093 criterion 22): the download ends in `Download interrupted` naming the disk, nothing
    is left in `updates/`, and Try again works after space is freed (U9.1).

Steps 15 and later, and the rehearsal rows (the install command on a clean user, the update from one release to the next), are added by TB-093c.
The macOS hand checks c3 (the update in place, no mark, ad-hoc signature), c5 (every keychain prompt and what Deny does) and c12 (a disk image, a
folder the user cannot write, `~/Applications`) of the TB-093 ticket log are the placeholders for U4. Their result rows are step 15 of TB-093c; none is written here.

Result per OS, in the ticket log: steps 10 to 14a, each `pass`, `fail` or `not run`, with the date, OS version, the old
and the new file name and SHA-256.

## macOS arm64 14+

File: `test-bench-<label>-macos-arm64.dmg`

| Step | Result (pass / fail / not run) | Date | OS version | File | SHA-256 |
| ---- | ------------------------------ | ---- | ---------- | ---- | ------- |
| 1. Checksum matched |  |  |  |  |  |
| 2. Checksum mismatch shown on a changed copy |  |  |  |  |  |
| 3. Clean install on a user without Node or pnpm |  |  |  |  |  |
| 4. First open shows the signed-in dashboard |  |  |  |  |  |
| 5. One sample suite run finishes |  |  |  |  |  |
| 6. Settings shows `Test Bench <X.Y.Z>` |  |  |  |  |  |
| 7. Upgrade from the previous release keeps data |  |  |  |  |  |
| 8. Running app plus newer installer (Quit step) |  |  |  |  |  |
| 9. Uninstall keeps data, reinstall shows the same projects |  |  |  |  |  |

## Windows 11 x64

File: `test-bench-<label>-windows-x64-setup.exe`

| Step | Result (pass / fail / not run) | Date | OS version | File | SHA-256 |
| ---- | ------------------------------ | ---- | ---------- | ---- | ------- |
| 1. Checksum matched |  |  |  |  |  |
| 2. Checksum mismatch shown on a changed copy |  |  |  |  |  |
| 3. Clean install on a user without Node or pnpm |  |  |  |  |  |
| 4. First open shows the signed-in dashboard |  |  |  |  |  |
| 5. One sample suite run finishes |  |  |  |  |  |
| 6. Settings shows `Test Bench <X.Y.Z>` |  |  |  |  |  |
| 7. Upgrade from the previous release keeps data |  |  |  |  |  |
| 8. Running app plus newer installer (Quit step) |  |  |  |  |  |
| 9. Uninstall keeps data, reinstall shows the same projects |  |  |  |  |  |

## Ubuntu LTS x64

File: `test-bench-<label>-linux-x64.deb`

| Step | Result (pass / fail / not run) | Date | OS version | File | SHA-256 |
| ---- | ------------------------------ | ---- | ---------- | ---- | ------- |
| 1. Checksum matched |  |  |  |  |  |
| 2. Checksum mismatch shown on a changed copy |  |  |  |  |  |
| 3. Clean install on a user without Node or pnpm |  |  |  |  |  |
| 4. First open shows the signed-in dashboard |  |  |  |  |  |
| 5. One sample suite run finishes |  |  |  |  |  |
| 6. Settings shows `Test Bench <X.Y.Z>` |  |  |  |  |  |
| 7. Upgrade from the previous release keeps data |  |  |  |  |  |
| 8. Running app plus newer installer (Quit step) |  |  |  |  |  |
| 9. Uninstall keeps data, reinstall shows the same projects |  |  |  |  |  |

## App icon (TB-037)

Run once per logo change and before a release that ships a changed icon. The automated tests (`scripts/brand.test.mjs`,
`apps/desktop/src/window-icon.test.ts`, `apps/web/e2e/favicon.spec.ts`) prove the files match `brand/logo.svg`; this block
proves what only a person or an installed OS can see. Fill a copy in the ticket log. Each row has the result (`pass`,
`fail` or `not run`), who ran it, the build (installer file name and SHA-256, or the commit for the render checks), the
date, and the screenshot file name. A row without a screenshot is `not run`.

| Criterion | Check | Result | Who ran it | Build | Date | Screenshot |
| --------- | ----- | ------ | ---------- | ----- | ---- | ---------- |
| 3 | PM looks at the 1024 px render of `brand/logo.svg` beside draft 2: same teal rounded square, white T with rounded top bar, mint B sharing the T's stem area; a clear teal gap between the B and the T's top bar, no overlap. Record "same look, no overlap". |  |  |  |  |  |
| 6 | The 16 px and 32 px renders on a Dock-size and a taskbar-size display: T and B are told apart. |  |  |  |  |  |
| 10 macOS | Unpacked app: `plutil -p "Test Bench.app/Contents/Info.plist"` shows `CFBundleIconFile` and `Contents/Resources/` holds that `.icns`, the same file as `apps/desktop/build/icon.icns`. |  |  |  |  |  |
| 10 Windows | Installer or unpacked `Test Bench.exe`: Explorer (Properties, details) shows the mark; the exe holds the icon resource (for example the icon list in Resource Hacker, or `rcedit` run on a copy). |  |  |  |  |  |
| 10 Linux | `dpkg-deb -c <deb>` lists the PNG icon and a `.desktop` file; `dpkg-deb -x` it and `grep Icon=` in the `.desktop` file names that icon. |  |  |  |  |  |
| 11 | macOS 14+, Apple silicon, installed app: Finder, the Dock and the dmg window show the mark, not the default Electron icon. |  |  |  |  |  |
| 12 | Windows 11 x64, installed app: the taskbar, the Start menu and the installer file show the mark. |  |  |  |  |  |
| 13 | Ubuntu LTS, installed app: the launcher and the window switcher show the mark. |  |  |  |  |  |

Also look once at each of the three windows (launcher, dashboard, updates) on Windows and Linux: the title bar and the
taskbar or switcher show the mark, not the default icon (criterion 14 is automated; this is the sight check).
