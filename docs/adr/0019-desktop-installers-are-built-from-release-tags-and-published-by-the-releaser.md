# 0019: Desktop installers are built from release tags and published by the releaser after the checklist

Status: superseded by 0079 (CI and publishing) and 0080 (the GitLab release, package and token); the formats, the version rule and the checklist stand
Ticket: TB-031

## Context
The TB-030 app ([ADR 0016](0016-desktop-app-is-an-electron-shell-around-the-unchanged-server-on-a-bundled-node.md))
has only an unpacked build for the computer it runs on. Testers need one installer each for macOS arm64, Windows x64 and
Linux x64 (Ubuntu LTS), built from a `vX.Y.Z` or `vX.Y.Z-rc.N` tag, with a `SHA256SUMS` file, on the GitLab release page
of the tag. Nothing is paid: no Apple or Microsoft certificate. GitLab CI has Linux runners only; the macOS build can
only be made on the PM's Mac. A checklist must prove each file before testers see it. The only native module of the
server tree is `@napi-rs/keyring`, shipped as prebuilt optional packages per platform. Hosted releases tag `vX.Y.Z` on
the commit that `vX.Y.Z-rc.N` rehearsed ([architecture 9.7](../architecture.md#97-release-rollback-and-migrations)).

## Decision
- Formats: macOS `dmg` (arm64, ad-hoc signed, not notarized), Windows NSIS per-user installer (x64), Linux `deb` (x64;
  electron-builder's package installs the Chromium sandbox helper and an AppArmor profile that Ubuntu 24.04 needs).
  Names are `test-bench-<label>-<os>-<arch>` with `<label>` the tag without `v` (`test-bench-0.1.0-macos-arm64.dmg`,
  `test-bench-0.1.0-windows-x64-setup.exe`, `test-bench-0.1.0-linux-x64.deb`). Uninstallers never remove the data
  directory or the keystore entry.
- One version: `apps/desktop/package.json` `version`, the server's `VERSION` and a CHANGELOG heading `## X.Y.Z` must equal
  the tag's `X.Y.Z`; an rc tag uses the same `X.Y.Z` and differs only in the file names. `scripts/desktop-release.mjs check`
  enforces it before any build.
- CI, tag pipelines only: `desktop-linux` (node image) and `desktop-windows` (a pinned image with Wine, cross-building
  with the Windows Node, Electron and keyring binaries) build after `check`; `desktop-upload` puts both files and a
  two-line `SHA256SUMS.ci` into the project's generic package `test-bench-desktop/<label>` with the job token, only for
  a tag whose commit is on the default branch. Each file name is written once: the package refuses duplicates, so no file can be replaced after
  upload.
- The PM's Mac (`desktop-release.mjs mac`): refuses a dirty tree or a HEAD that is not the tag, refuses unless every
  CI file in the package was uploaded by a pipeline of the tag's commit in this project and no other file is there,
  installs dependencies with `--ignore-scripts`, builds the dmg, uploads it, then writes `SHA256SUMS` once: the
  `SHA256SUMS.ci` lines byte for byte plus the macOS line. `release` repeats the provenance check. The dmg and
  `SHA256SUMS` are uploaded with the releaser's token, so GitLab records no pipeline for them.
- The releaser runs the checklist on clean downloads of the three files, then `desktop-release.mjs release --notes
  <file>` checks every file against `SHA256SUMS` and creates the GitLab release (rc: marked pre-release) with the four
  links, the CHANGELOG section and the notes (the "not verified" list). The Mac commands use a short-lived personal
  token from `GITLAB_TOKEN`, sent only to the HTTPS host of the `origin` remote.

## Consequences
- Easier: testers have one page, one checksum file, and no file reaches the release page before someone started it.
  The rc build is the final commit's content, as for hosted releases.
- Harder: three build environments (Linux runner, Wine image, the Mac); the macOS step depends on one person and one
  machine. Electron, Node and the Wine image are now release dependencies to update. A checksum proves the file is the
  one published, not who built it; a GitLab account that can push to `main` or upload packages can change a build. Only
  tags on `main` publish (PM 2026-11-06, in place of protected tags, which need a Maintainer).
- Unsigned: Gatekeeper and SmartScreen warn on first open; the install guide walks past them without turning them off.
- An rc and its final release show the same version in Settings; on Linux, apt treats them as the same version
  (reinstall needed for a later rc).
- Local mode: the app is unchanged; Settings shows `Test Bench X.Y.Z`. Hosted mode: unchanged; hosted CI jobs keep
  their rules. No migration. Rollback: delete the desktop CI jobs and the script; published packages and releases stay
  until deleted in GitLab.

## Alternatives
- CI creates the release page itself: no personal token on the Mac, but the page would exist before the macOS file
  and before any checklist, and the "not verified" list could not be added without pipeline variables (disabled).
- Windows build on the PM's Windows laptop: no Wine image, but a second manual build and a second machine to trust,
  against criterion 1.
- AppImage for Linux: one file for any distribution, but Ubuntu 24.04 blocks its sandbox without extra steps
  (`libfuse2`, AppArmor), and there is no normal uninstall.
- A strict per-tag version (`0.1.0-rc.1` in the app): Settings would show the rc, but the final tag would need a new
  commit, so the final files would be a build nobody rehearsed.
