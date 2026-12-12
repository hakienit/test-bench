# 0082: Desktop releases are built by a tag workflow on a GitHub macOS runner and published by one job that holds the releases token

Status: accepted; superseded in part by 0083 (the `check` and `publish` jobs, the `dry_run` input, the releases token, the `release` environment and the prompt-then-push-only `pnpm release`: the maintainer's Mac now builds and publishes with the `gh` login); the tag build of `preflight` and `mac`, the publish script's order and the version label stand
Ticket: TB-094

## Context
[ADR 0079](0079-test-bench-is-hosted-on-github-checked-by-actions-and-released-to-a-separate-releases-repository.md)
moved the repository to GitHub and chose a second public repository, `hakienit/test-bench-releases`, for releases,
reached with one fine-grained token. [ADR 0080](0080-desktop-updates-come-from-the-public-github-releases-repository-without-a-token-and-macos-installs-with-a-checked-script.md)
made the app and `install.sh` read that repository: a published release per tag, the dmg and `SHA256SUMS` as assets,
`install.sh` on the default branch and at the release tag. Until now nothing published: `pnpm release` only built a dmg
on the maintainer's Mac. The dmg is macOS arm64, ad-hoc signed, with no Apple secret, so any Apple silicon machine can
build it. A public repository gets `macos-26` (arm64) runners at no cost. GitHub retired the macOS 14 image on 2026-11-02;
`macos-26` is the standard arm64 label for public repositories with no announced end date, `macos-15` is the fallback
until its 2027-08-02 deprecation, and `-latest` is not used because it moves; recheck actions/runner-images in Q2 2027.
Anyone can fork the repository and push tags to the fork.

## Decision
- `.github/workflows/release.yml` runs on a tag push `v*.*.*` (always a real publish) and by hand
  (`workflow_dispatch`, inputs `tag` and `dry_run`, dry run by default). Every job requires
  `github.repository == 'hakienit/test-bench'`, and runs of one tag never overlap.
- Jobs, in order. A red job stops the ones after it.
  1. `preflight`: tag form, tag on `main`, versions. It decides the commit and the mode. A dry run of a tag that does
     not exist yet builds `origin/main` under that label, so a release can be rehearsed before its tag is pushed.
  2. `check`: `pnpm check` on that commit, in the `check` container of `ci.yml`.
  3. `mac`: a pinned macOS arm64 runner label (`macos-26` at the time of writing), Node pinned,
     `pnpm install --ignore-scripts`, `desktop-package.mjs` with the GitHub release
     source. It writes the dmg, `SHA256SUMS` and the notes, and keeps them as a 14-day artifact. A dry run ends here
     with one line that says what would be published.
  4. `publish`: real runs only. It runs in a container, under environment `release` (deployment rules: `main`, tags
     `v*`), with no `pnpm install` and no dependency code. `RELEASES_REPO_TOKEN` is set on its last step alone.
- `scripts/release-publish.mjs` uses Node built-ins only. In order, it:
  1. refuses a tag that already has a release (a draft included) or a tag ref in the releases repository;
  2. commits `install.sh` to its `main` when the bytes differ;
  3. creates a draft at that commit, so the release tag holds that `install.sh`;
  4. uploads the dmg and `SHA256SUMS`;
  5. downloads both back through the API, following the redirect with no header, and checks them;
  6. publishes. An rc is a pre-release; a final is the latest.
  A failure after step 3 leaves a draft and changes nothing public except the `install.sh` commit of step 2. The token value never reaches a message.
- `pnpm release` bumps the version on a temporary worktree of `origin/main`, commits and tags it. After a prompt, it
  pushes that commit to `main` and the tag in one atomic, non-forced push. It makes no API call, and the workflow does
  the rest.
- The macOS build writes its label (`X.Y.Z` or `X.Y.Z-rc.N`) into `Info.plist` as `TestBenchVersionLabel`, so that
  `install.sh` can upgrade an installed rc to its final. This replaces the "same version" watch item of 0080.

## Consequences
- Easier: a release is one command and one tag, built on a clean machine, rehearsable, with no token on the Mac. A
  half-finished publish is an invisible draft.
- Harder: a release needs GitHub's macOS runner. The pinned label must be moved before GitHub retires it. The
  token expires yearly. A rerun after a failure stops at the existing draft or tag until someone deletes it by hand. A
  tag runs its own commit's `release.yml`, and the environment admits any `v*` tag, so the check that the tag is on
  `main` guards against mistakes, not against someone who can push. Write access to the source repository is the
  control.
- Security: the dmg and `SHA256SUMS` come from the same job, which ran dependency install code. The checksum proves the
  transfer, not the build. A leaked token can rewrite releases and `install.sh`, which every new install runs. Fork
  tags and pull requests never reach the token.
- Local mode: unchanged. The app gains one `Info.plist` key that nothing in the app reads.
- Hosted mode: unchanged. Nothing here builds or deploys it.
- No migration. Only the repository's scripts, the workflow and the macOS build's `Info.plist` change.
- Rollback: delete `release.yml`, revoke the token and use `pnpm release --local`. A bad release is withdrawn by
  deleting the release and its tag in the releases repository.

## Alternatives
- Publish from the maintainer's Mac (`pnpm release` with `gh` or the API): no CI work, but the token lives on a laptop
  and the build depends on that machine's state.
- A GitHub App token minted per run: short-lived and no yearly rotation, but it needs an App to set up and an action
  outside the `actions` owner, which ADR 0079 rules out.
- A workflow in the releases repository that pulls the build: the token would point the other way, and Actions would
  have to run in a repository that is meant to hold only files.
- Publish straight from the `mac` job: one job fewer, but the token would sit next to the code that `pnpm install`
  brought in.
