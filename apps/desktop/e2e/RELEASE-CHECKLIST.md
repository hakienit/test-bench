# Release checklist: desktop installers (TB-031)

Run before a release is created, on each OS, with the file that is to be published. It is the proof for what no
automated test can show: the install, the first open, the upgrade and the uninstall of the packaged, unsigned build.
Platform checks of the app itself (keystore, sandbox, Dock and taskbar) are in [MANUAL.md](MANUAL.md); the guide the
tester follows is [docs/install.md](../../../docs/install.md).

## Rules

- This file is a template. Results are filled in the ticket log, not in the repository: copy a block there and fill it.
- Each step has a result (`pass`, `fail` or `not run`), the date, the OS version used, the installer file name and its SHA-256.
- A block with a step not run or failed goes to the release notes as "not verified", or the release is not created.
- No block is marked passed without a result for every step.
- Use a clean user that has no Node, no pnpm and no Test Bench data. Install the way docs/install.md says, nothing else.
- Stop on a failure and write down what was on screen. Do not retry until it passes.
- Upgrade (step 7) is skipped for 0.1.0 because there is no previous release; say so in the ticket log. When a
  release candidate exists, rehearse upgrade from rc.N to rc.N+1 and record it.

Steps (the same for each OS; the proof path of acceptance criteria 6, 8, 10 to 12, 19, 21 and 22 of TB-031):

1. Checksum matched: download the installer and `SHA256SUMS` from the generic package `test-bench-desktop/<label>` (the
   files the release page will link; deploy/README.md section 9 step 4) and run the check from docs/install.md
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
