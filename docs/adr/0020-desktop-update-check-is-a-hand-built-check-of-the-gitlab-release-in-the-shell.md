# 0020: The desktop update check is a hand-built check of the GitLab release in the shell

Status: superseded by 0080 (release source, requests, redirects, token and settings) and 0081 (the macOS install: no quarantine mark, the app replaces itself, the banner); the Windows and Linux install part stands
Ticket: TB-033

## Context
Testers of the desktop app ([ADR 0016](0016-desktop-app-is-an-electron-shell-around-the-unchanged-server-on-a-bundled-node.md))
must learn that a newer version is on the release page, download the installer for their OS with visible progress, check
it against the tag's `SHA256SUMS` and start the install themselves. Installers are unsigned and live in the generic
package `test-bench-desktop/<label>` of the project, linked from the GitLab release of the tag
([ADR 0019](0019-desktop-installers-are-built-from-release-tags-and-published-by-the-releaser.md)). The project may be
private, so an optional read-only token is needed; the release address must come from the build, not tracked source.
TB-030 and TB-031 chose "no update check"; the PM superseded that choice for this ticket, not the "no silent install".

## Decision
- The check and the download run in the shell's main process (`apps/desktop/src`), not in the server or a page. They use
  Node's `fetch` (no cookies, no Chromium user agent with the app version), `redirect: "manual"`, and follow a redirect
  only to the same origin as the release source; anything else fails. Every answer but the installer is capped at 1 MB.
- Requests, all `GET` under the release source `https://<host>/api/v4/projects/<id>`: `/releases?per_page=100`,
  `/packages/generic/test-bench-desktop/<label>/SHA256SUMS`, `/packages/generic/test-bench-desktop/<label>/<name>`.
  The file name is built by the app from the label and the OS (`test-bench-<label>-<os>-<arch>…`); names and addresses
  sent by the host are never used for a request or a file. The only header added is `PRIVATE-TOKEN` when a token is stored.
- The release source is written into the app at build time (`dist/main/release.json`) by `scripts/desktop-package.mjs`
  from CI's project variables or the Mac step's `origin` remote. A packaged app reads only that file; an unpackaged
  shell takes a test address from its dev arguments only. No file means no check.
- Shell settings (switches, skipped version, last attempt) live in `<userData>/settings.json`; the token is stored there
  encrypted with Electron `safeStorage` (key in the OS keystore). Where `safeStorage` has no OS keystore (Linux
  `basic_text`) the token cannot be stored. The token is write-only across the window bridge.
- Downloads go to `<userData>/updates` as `<name>.part`, renamed after the last byte, hashed before `Ready to install` and
  again before Install. Before it is opened the installer gets the OS download mark (Windows `Zone.Identifier` with
  the release origin, macOS `com.apple.quarantine` through `/usr/bin/xattr`), so SmartScreen and Gatekeeper check it
  like any download; a file that cannot be marked is not opened. The installer is started with `shell.openPath` (the
  OS default handler); the app runs no other command and asks before stopping active work (an unreadable status
  counts as active).
- The Updates window is a sandboxed page with its own preload and a fixed set of message names; the dashboard keeps no
  preload.

## Consequences
- Easier: no new dependency, no signing, no server route or access rule; the same code serves all three OSes. The
  release procedure is unchanged apart from passing the release source to the build.
- Harder: the shell now holds a secret and a network client; Node's `fetch` ignores the system proxy, so a tester behind
  a proxy-only network sees the check fail quietly. A GitLab that redirects package downloads to object storage on
  another host makes downloads fail by design; it then needs a new decision, not a wider redirect rule.
- Security: the token never reaches the server, a page, a log or another host; `shell.openPath` runs only a file whose
  SHA-256 matched the published line moments before. A checksum proves the file is the published one, not who built it
  (ADR 0019).
- Local mode: `pnpm start`, the browser and the server are unchanged; the shell's quit confirmation now also asks when
  the server's status cannot be read. Hosted mode: unchanged. No migration: `settings.json` and `updates/` are new files
  outside the data directory. Rollback: a build without `release.json` checks nothing; removing the code leaves two
  harmless files in the Electron profile.

## Alternatives
- `electron-updater` with a generic feed: progress and install for free, but it needs a signed macOS app and its own
  feed files from the release step; out of scope by the spec.
- Electron `net.fetch` (Chromium network stack): honours the system proxy and certificates, but sends the session's
  cookies and a user agent carrying the app version unless every request strips them.
- The token in the server's vault: one secret store, but the server would gain a route or IPC message only the shell
  uses, and the token would sit next to project secrets the tester can export.
