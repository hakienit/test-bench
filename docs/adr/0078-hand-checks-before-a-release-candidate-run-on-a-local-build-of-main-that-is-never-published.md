# 0078: Hand checks before a release candidate run on a local build of main that is never published

Status: accepted
Ticket: TB-092

## Context
TB-092 needs hand checks on the packaged macOS app (install, first run, data safety) before any release tag exists.
[ADR 0019](0019-desktop-installers-are-built-from-release-tags-and-published-by-the-releaser.md) builds installers from
`vX.Y.Z` or `vX.Y.Z-rc.N` tags only, and `pnpm release X.Y.Z --local` builds the dmg of an existing tag. No tag exists
yet. Cutting an rc now would publish files and use up an rc number before the app has been checked by hand. The PM chose
an unpublished dmg built from main on the Mac that runs the checks.

## Decision
- `pnpm release --local` with no version builds the dmg from the `origin/main` commit. It uses the steps of the tag
  build (fresh detached worktree, `pnpm install --frozen-lockfile --ignore-scripts`, `desktop-package.mjs --installer
  --target darwin-arm64` with the origin project as release source) at the version in that commit's
  `apps/desktop/package.json`. It skips the version check (there is no tag) and uses no token.
- The dmg and a one-line `SHA256SUMS` go into a folder named after the version and the short commit. The command prints
  the folder, the full commit and the SHA-256, and uploads nothing. The build stays ad-hoc signed and not notarized,
  as ADR 0019 says.
- Hand-check results on such a build name the file, its SHA-256 and the commit. They prove the app at that commit. They
  do not replace `apps/desktop/e2e/RELEASE-CHECKLIST.md` on the published rc files: the checklist runs again on the rc,
  and any step not run there is "not verified" in the release notes.

## Consequences
- Easier: the packaged app can be checked as often as needed before a tag, with the same build steps as a release.
- Harder: a local build has the same file name as the release it comes before, so the folder name and the SHA-256 are
  how to tell them apart. A local build at the version of a future release does not see that release as an update.
- Local mode and hosted mode: no change to the app or the server. No migration. Rollback: remove the no-version branch
  of `--local`; nothing published depends on it.
- Security: no token is read on this path. The release source comes from the `origin` remote, as on the tag path.
  The command adds no download mark and removes none.

## Alternatives
- Tag `v0.1.0-rc.1` now and use the ADR 0019 pipeline: the files are the ones testers would get, but they are
  published before the hand checks, it needs a GitLab token on the Mac, and a failed check costs an rc number.
- Check the unpacked app (`desktop-package.mjs --dir`): no dmg, no checksum and no Gatekeeper path, so the install
  checks cannot run.
- A documented chain of shell commands in place of a script flag: no cleanup on failure, a release source to type by
  hand, and nothing tests it.
