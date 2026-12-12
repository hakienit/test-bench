# 0079: Test Bench is hosted on GitHub, checked by GitHub Actions and released to a separate releases repository

Status: accepted; superseded in part by 0083 (the `RELEASES_REPO_TOKEN` credential and its `release` environment: releases are published from the maintainer's Mac with the `gh` login); the rest stands
Ticket: TB-094

## Context
The repository moved from the company's GitLab to a public GitHub repository, `hakienit/test-bench`; nothing is pushed to
the old host again. Its CI (`.gitlab-ci.yml`) ran the commit policy, `pnpm check`, the Electron suite under xvfb, the
`PERF:` tier and the visual tests, plus a hosted build-and-deploy path that never ran and tag jobs that built Linux and
Windows installers into a GitLab package ([ADR 0019](0019-desktop-installers-are-built-from-release-tags-and-published-by-the-releaser.md)).
The release scripts spoke the GitLab API. Installed apps (TB-093) will read their updates from public GitHub releases,
and a public repository gets standard runners, macOS included, at no cost. Anyone can open a pull request from a fork.

## Decision
- CI is GitHub Actions. `ci.yml` runs on every branch push and pull request: `policy` (commit messages, branch name,
  description from the event file), `check` and `desktop-e2e`, on `ubuntu-24.04` in the same `node:x.y.z` container as
  the `Dockerfile`, with `pnpm install --ignore-scripts`. `nightly.yml` runs `perf` daily or by hand, and `visual` by
  hand only. Both files grant `contents: read` and use no secret. They have no `pull_request_target`, every action is
  from `actions/` pinned by commit, and checkouts do not keep the token.
- CI runs the coupling guard's generic checks only. The full name check stays on the pre-commit hook and the ship gate,
  so the private list never goes to a third party.
- The hosted build, deploy and smoke jobs are not carried over. `deploy/`, the `Dockerfile` and their scripts stay.
  The hosted pipeline is not defined in this repository; the last commit that held it is `03060ff`.
- Releases are GitHub Releases in a second public repository, `hakienit/test-bench-releases`, which holds only
  releases. A release carries the macOS arm64 dmg, ad-hoc signed and not notarized (no Apple identity, no Apple
  secret), and `SHA256SUMS`. The workflow that builds and publishes it comes in a later part of the ticket.
- The only credential is a fine-grained personal token, `RELEASES_REPO_TOKEN`. Its scope is Contents read and write on
  the releases repository alone. It is stored as a secret of a `release` environment limited to `main` and `v*` tags,
  and only the publish job may name it.
- `pnpm release` keeps its local build (`--local`). Its GitLab publishing is removed; it refuses to publish until
  the release workflow exists.

## Consequences
- Easier: a red commit shows on GitHub without a local run, at no cost. There is one fewer token on the PM's Mac.
  Fork pull requests run with nothing to steal.
- Harder: Linux and Windows installers are no longer built by CI (the targets stay in `desktop-package.mjs`). The
  CI-side check of the deploy image reference and its tests now exist only in history; a restored hosted pipeline must
  bring them back. Push protection needs test tokens to be built from parts (`scripts/secret-fixtures.test.mjs`).
  Container jobs run as root on a runner-owned checkout, so git needs a `safe.directory` step.
- Security: the account's two-factor sign-in now guards both source and updates. A leaked release token can publish
  to the releases repository only; it cannot change source. Pinned action commits must be re-checked on every bump.
- Known limits: a pull request runs its own copy of `ci.yml` and of the `policy` scripts, so a pull request can edit
  `scripts/check-*` to pass itself; reviewers must read any change to those scripts. The job containers are pinned by
  tag, not by digest. Both stay until a release job needs them tightened.
- Local mode: unchanged. The app and server are not touched; `pnpm release --local` builds as before, with no release
  source. Hosted mode: unchanged in code; nothing deploys it from this repository. No migration.
- Rollback: delete `.github/workflows/` and restore `.gitlab-ci.yml` and the old scripts from `03060ff` on any CI
  system. The releases repository can be emptied or archived; builds name their release source at build time.

## Alternatives
- Releases in `hakienit/test-bench` itself, published with the job token (`contents: write` on one job): no
  long-lived personal token. Not taken: the maintainer chose a separate releases repository when the move was
  planned, and the update feed (TB-093) is built against it. The cost is one scoped token with a yearly rotation.
  The choice can be reversed, because each build names its release source at build time.
- Keep CI on the old GitLab and mirror to GitHub: no work now, but that host is stopped for this project.
- A self-hosted runner on the PM's Mac for the dmg: no runner limits, but a public repository would run fork code on
  the PM's machine. `macos-14` is a standard runner at no cost.
