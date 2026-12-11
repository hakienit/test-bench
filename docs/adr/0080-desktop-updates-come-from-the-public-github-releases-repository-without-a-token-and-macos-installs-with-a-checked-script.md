# 0080: Desktop updates come from the public GitHub releases repository without a token, and macOS installs with a checked script

Status: accepted
Ticket: TB-093 (part 093a)

## Context
[ADR 0020](0020-desktop-update-check-is-a-hand-built-check-of-the-gitlab-release-in-the-shell.md) built the update
check in the shell against a GitLab release and generic package. It took an optional token, kept in `safeStorage`,
and followed redirects only to the same origin. [ADR 0079](0079-test-bench-is-hosted-on-github-checked-by-actions-and-released-to-a-separate-releases-repository.md)
moved releases to the public repository `hakienit/test-bench-releases`. GitLab is stopped, so the GitLab release, its
package and its token path no longer exist. On GitHub, the release list comes from `api.github.com`. An asset address
on `github.com` answers with a redirect to a separate asset host, which carries a short-lived signed query.
Unauthenticated API calls are limited to 60 per hour per address, so an office network can reach the limit. The PM
decided (TB-093): no Apple signing or notarization; no token for users; a one-line install command; testers on a
release candidate learn about the final; and a notice after repeated check failures. An rc build reports only its
`X.Y.Z` ([ADR 0019](0019-desktop-installers-are-built-from-release-tags-and-published-by-the-releaser.md)).

## Decision
- **Source.** A packaged app accepts only `https://api.github.com/repos/<owner>/<repo>`. The owner matches
  `[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})` and the repo `[A-Za-z0-9._-]{1,100}` (not `.` or `..`). There is no port,
  query, fragment, credentials or trailing slash. `scripts/desktop-package.mjs` applies the same rule. An unpackaged
  shell also takes `http://127.0.0.1:<port>/repos/<owner>/<repo>` (the test host). The GitLab form is refused.
- **Requests.** All are plain `GET`s through Node's `fetch`. The app adds no header and sends no cookie.
  1. `<source>/releases?per_page=30` (the 30 newest, which keeps the answer far under the 1 MB cap).
  2. `<base>/<owner>/<repo>/releases/download/v<label>/SHA256SUMS`.
  3. `<base>/<owner>/<repo>/releases/download/v<label>/<name>`.
  `<base>` is `https://github.com` for `api.github.com`, and the source origin for the test host. The app builds every
  address and file name itself. It never requests `browser_download_url`, `url` or any other address from an answer.
- **Reading a release.** The app reads `tag_name` (`vX.Y.Z` or `vX.Y.Z-rc.N`, anything else is ignored), `draft`
  (`true` is ignored), `prerelease`, `body` (plain text, cut at 4000 characters) and `assets[].name`. A release is
  installable only when both the installer name and `SHA256SUMS` are listed, and the sums file has the installer's
  line. `html_url` is shown only when it is https on exactly `github.com`, with no port and no credentials.
- **Redirects.** The app follows at most 3 hops. Each target must be https on the default port, with a host in
  `api.github.com`, `github.com`, `objects.githubusercontent.com` or `release-assets.githubusercontent.com`. Anything
  else fails before a byte is sent. The two asset hosts are provisional until the first real download records the
  redirect host (TB-094 H8, TB-093 c11). A change of host is a code change and a new release, never a wider rule. The
  test host allows only `http://127.0.0.1:<any port>`. A packaged app can never reach that branch, because its source
  rule refuses http. The signed query of a redirect is followed as GitHub gives it. The app builds no query except
  `per_page`.
- **Failure reasons.** A failure is `offline`, `timeout`, `rate-limited` or `unexpected`. `rate-limited` means HTTP
  429, or 403 with `x-ratelimit-remaining: 0`. Every other status (401, other 403s, 404, 5xx), any bad or oversized
  answer and any refused redirect is `unexpected`. There is no sign-in reason. Automatic checks keep the 24-hour
  attempt rule of 0020, so a limited check is not repeated before it is due.
- **No token.** The shell has no token field, sends no `PRIVATE-TOKEN` and does not use `safeStorage`. When
  `settings.json` still holds `updates.token`, the app never reads it, saves the file once at start, and the field is
  gone.
- **Installed version.** `dist/main/release.json` is `{ "source", "label" }`, written by `desktop-package.mjs` from
  `--label`. The installed version is the label when it parses as `X.Y.Z[-rc.N]` and its `X.Y.Z` equals
  `app.getVersion()`. Otherwise it is `app.getVersion()` as a final. Settings still shows `Test Bench X.Y.Z`.
  `extraMetadata.homepage` is `https://github.com/<owner>/<repo>`.
- **Pre-releases.** A release whose tag is an rc, or whose `prerelease` is `true`, is eligible only with "Include
  pre-release versions" on. A final is always eligible. The highest eligible version is offered when it is above the
  installed one. Versions compare per number; a final is above its own rcs, and rcs compare by N. So `0.1.0-rc.7`
  sees `0.1.0`, and with the switch on it also sees `0.1.0-rc.8`, while a final `0.1.0` never sees `0.1.0-rc.9`.
- **Failure notice.** `settings.json` keeps `failingSince` (epoch ms) and `failureNotified`:

  | Event | `failingSince` | `failureNotified` | Notice |
  | ----- | -------------- | ----------------- | ------ |
  | Any check (automatic or manual) succeeds | removed | removed | no |
  | Automatic check fails `unexpected` or `rate-limited` | set to now if absent or in the future, else kept | kept | when now minus `failingSince` is at least 7 days and the flag is not set |
  | Automatic check fails `offline` or `timeout` | kept | kept | no |
  | Manual check fails | kept | kept | no |

  The notice is a native message box with no parent window, with the buttons `Check for Updates…` and `Later`. It is
  not an OS notification: those are muted while any app window has focus and while desktop notices are off, and the
  first check of a day runs just after the dashboard shows, so a muted notice would hardly ever appear. It is skipped
  only while the app is stopping or installing. The flag is set when the box is shown; a skipped notice is tried again
  at the next failing automatic check.
- **Install command.** `scripts/install-mac.sh` is published as `install.sh` in the releases repository (TB-094). Its
  trust is that of the feed: the account, GitHub's HTTPS and `SHA256SUMS` on the same host. The whole body is one
  function, called on the last line, and it runs on macOS's bash 3.2. It runs nothing from the disk image, never runs
  `sudo` and never touches the data folder. In order, it:
  1. Refuses before any download: anything but macOS 14 or newer on Apple silicon, a Rosetta shell, a target folder
     it cannot write, or a running app.
  2. Downloads over https only, from the `github.com` release of `hakienit/test-bench-releases`. The latest final comes
     from the `releases/latest` redirect, or the version from `TB_VERSION`.
  3. Checks the dmg's SHA-256 against its `SHA256SUMS` line before it mounts the image (read-only, not browsable).
  4. Copies the app with `ditto` into a staging folder beside the target, then checks the copy: `codesign --verify
     --deep --strict`, the bundle id and the version.
  5. Swaps by rename, so a failure puts the old app back.
  6. Removes `com.apple.quarantine` from the installed app only.

  It never installs an `X.Y.Z` below the installed one, with or without `TB_VERSION`, because that version cannot
  open data the newer one migrated. If the installed app's version cannot be read (a damaged app), the script installs
  over it on purpose, so a reinstall repairs it; the app itself refuses a newer data folder. The script reads no
  `~/.curlrc` (`curl -q`) and needs an absolute `TB_INSTALL_DIR`.
- **Supersedes.** 0020's feed, redirect, token and settings parts, and 0019's GitLab release and package parts. 0020's
  in-app install part (the quarantine mark and `shell.openPath` of the dmg) stands until TB-093b replaces it with its
  own ADR.

## Consequences
- Easier: no secret in the shell, no keystore use for updates, one public feed with no account, and an install with
  no Gatekeeper steps.
- Harder: nothing Apple checks. A compromised `hakienit` account or releases repository puts code on every Mac that
  updates, and the checksum cannot catch it, because it comes from the same host. A detached signature on
  `SHA256SUMS`, with a key kept off GitHub, would close that gap; it is not built. A shared network can be
  rate-limited for an hour; the check then fails quietly and is told only after 7 days of failures.
- Watch: the asset host list (GitHub has changed it before); the answer size against the 1 MB cap; the rc label rule
  when a build is made with no `--label`; and that `releases/latest` ignores pre-releases, so the script installs an rc
  only through `TB_VERSION`. An rc and its final share one `Info.plist` version, so the script treats them as the same
  version.
- Local mode: the server, the database and the browser are unchanged. Only the shell's update check and the new
  script change. Hosted mode: unchanged. No migration: `settings.json` gains two optional fields and loses one, all
  outside the data directory.
- Rollback: a build with no `--release-source` checks nothing. Restoring the 0020 code needs a GitLab host, which is
  stopped. The script can be withdrawn by deleting `install.sh` from the releases repository.

## Alternatives
- Request the `browser_download_url` of each asset: no address to build, but the app would request addresses taken
  from an answer, which 0020 ruled out, and a changed field would point downloads anywhere.
- Authenticated API calls with a GitHub token: 5,000 calls per hour, but a token on every user's computer for a
  public feed, and a field where users paste a token with more scope than reading.
- A `latest.json` file on `raw.githubusercontent.com`: no API limit, but one more file for the release to publish and
  keep consistent. TB-094 does not build it. It can still be added later without changing the trust model.
- Follow a redirect to any https host: one rule fewer, but a redirect could then pull the installer from anywhere.
  The fixed list is a one-line change when GitHub moves.
- `electron-updater` with its GitHub provider: install for free, but on macOS it needs a Developer ID signed app, and
  the PM decided against signing.
- A Homebrew cask in place of the script: a known tool, but it needs a tap to maintain, and it adds the quarantine
  mark unless the user passes `--no-quarantine`.
