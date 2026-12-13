# 0083: Desktop releases are built and published from the maintainer's Mac with the gh login, and the workflow only builds

Status: accepted; superseded in part by 0084 (publish retries a transient failure and deletes only its own partial asset)
Ticket: TB-094c

## Context
[ADR 0082](0082-desktop-releases-are-built-by-a-tag-workflow-on-a-github-macos-runner-and-published-by-one-job-that-holds-the-releases-token.md)
built the dmg on a GitHub macOS runner and published it from a `publish` job that held a fine-grained token,
`RELEASES_REPO_TOKEN`, in a `release` environment, with a `release-tags` ruleset as hardening. It rejected publishing from
the maintainer's Mac because the token would live on a laptop and the build would depend on that machine. The maintainer
(sole owner of `hakienit`) decided on 2026-12-12 not to create or rotate that token, and to publish "from the machine",
as the maintainer's other project does: the Mac already holds a `gh` login with more reach than the token, so a second,
narrower credential stored on GitHub adds upkeep without removing the larger one. The dmg needs no Apple secret, so any
Apple silicon Mac can build it. `release-publish.mjs` (draft, upload, download-and-verify, publish, redaction,
header-less redirects) is tested and does not care where its token comes from.

## Decision
- `pnpm release <version>` does the whole release on the maintainer's Apple silicon Mac, in one run:
  1. Checks before anything changes, using `gh` subcommands only (no token in the script yet): platform, tools
     (`gh`, `pnpm`, `hdiutil`, `codesign`, `plutil`, `lipo`), `gh` logged in as `hakienit` with push right on both
     repositories, the newest `ci` run of the `origin/main` head green, no release or tag for the version in the
     releases repository, no final below the newest published final, and `scripts/` of the checkout equal to
     `origin/main`'s (the release code is the reviewed code).
  2. Bump, coupling guard with the private list, commit and tag on a detached worktree of `origin/main` (as in 0082).
  3. In that same worktree: `pnpm install --frozen-lockfile --ignore-scripts`, `desktop-package.mjs` with the GitHub
     release source, a read-only mount of the dmg to check version, label, `arm64` and `adhoc`, and a check that the
     tree is still the release commit. Build children get no `TOKEN`, `SECRET`, `PASSWORD`, `PASSPHRASE`, `GH_*` or
     `GITHUB_*` variable.
  4. One question with the commit, tag, file, size and SHA-256. `n` is the rehearsal: everything ran, nothing left the Mac.
  5. The atomic, non-forced push of `main` and the tag, then `git ls-remote` proof that origin holds the commit as the tag.
  6. Only then `gh auth token`, read once into memory, and `release-publish.mjs` publishes from the build worktree,
     unchanged in order. The notes say the build was made on the maintainer's Mac and name the commit.
- `.github/workflows/release.yml` (`release build`) keeps `preflight` and `mac` only: it builds the same dmg on a tag push
  or by hand, keeps it as a 14-day artifact and publishes nothing. No workflow names a secret or an environment.
- The `release` environment, its secret and the `release-tags` ruleset are deleted. `pnpm check` is proven by `ci` on the
  parent of the version commit, which differs only in version strings and the changelog.

## Consequences
- Easier: no token to create, store or rotate; no GitHub settings to keep in step; a rehearsal is answering `n`.
- Harder: a release needs the maintainer's Mac and its `gh` login. After a failure past the push, the draft and the tag
  are deleted by hand and the command runs again (no resume). The clean-runner build is a comparison, not the
  published file, because a dmg is not byte-reproducible; a red `release build` after a release is a warning to look into.
- Security: the `gh` login reaches every `hakienit` repository, not only the releases one. The build runs dependency
  code as the maintainer's user, where `gh` can read its own login; `--ignore-scripts`, a fresh worktree, a cleaned
  child environment and reading the token only after the build narrow it. A dependency that runs `gh auth token`
  itself is the accepted residual risk. Trust in an installer now also rests on the maintainer's Mac; the notes and
  `docs/install.md` say so. `gh auth logout` revokes the access.
- Local mode: unchanged; the app and server are not touched, `pnpm release --local` behaves as before.
- Hosted mode: unchanged; nothing here builds or deploys it.
- No migration. Rollback: restore `release.yml`, `release-mac.mjs` and the publish script's token source from the commit
  before this ADR, make a token and recreate the environment; `pnpm release --local` builds meanwhile.

## Alternatives
- Keep 0082 (token in a `release` environment, publish job on GitHub): a clean-runner build is what gets published and
  the credential reaches one repository, but it needs a token the maintainer will not keep, yearly rotation and the
  ruleset; and the wider `gh` login stays on the Mac either way.
- Build on GitHub, publish from the Mac (download the workflow artifact, then publish with `gh`): the published file
  stays a clean-runner build, but it adds an artifact download and a wait on the runner to every release, and the
  artifact would have to be proven to come from the pushed commit.
- `gh release create` instead of the tested publish script: fewer lines, but it loses the draft-then-verify order and
  the refusal rules the script already proves.
