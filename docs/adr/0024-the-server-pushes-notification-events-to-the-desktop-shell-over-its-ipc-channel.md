# 0024: The server pushes notification events to the desktop shell over its IPC channel

Status: accepted
Ticket: TB-047

## Context
TB-047 shows an OS notification within 2 seconds of a TB-046 notification, keeps an unread badge on the app icon, and
marks the entry read when its notification is clicked. The dashboard window has no preload and is refused the web
`Notification` permission ([ADR 0016](0016-desktop-app-is-an-electron-shell-around-the-unchanged-server-on-a-bundled-node.md)),
so the OS notice must come from the shell's main process. Shell and server already talk over Node's IPC channel
(`ready`, `status`, `shutdown`, `pick-folder`), and ADR 0016 keeps the shell off HTTP routes the dashboard does not use.
TB-047 forbids names in the OS text and any navigation outside the server's own origin.

## Decision
- The server sends `{ type: "notifications", unread, desktop, created? }` over the IPC channel, from the `changed` hook of
  [ADR 0023](0023-notifications-are-rows-written-by-core-at-each-end-in-local-mode.md): after each new row
  (`created: { id, kind, link }`), each read change, each settings change and a project delete, and once right after
  `ready` (no `created`). Nothing is sent before `ready`, so entries from an earlier session never raise an OS notice.
- The shell sends `{ type: "notification-read", id }` when a notification is clicked; the server marks that entry read.
- The shell keeps the policy in a pure module (`apps/desktop/src/notices.ts`, tested with a fake clock): kinds eligible
  for an OS notice, the fixed title and body per kind (any text in the message is ignored), a whitelist of link shapes
  (`runs/<run id>`, `ai/jobs/<uuid>`, `projects/<uuid>` with an optional known tab), the highest id seen, the focus and
  stopping suppression, the burst rule and the badge value. It calls Electron's `Notification`, `app.setBadgeCount` and
  `setOverlayIcon` through the module objects, so tests can record them.
- The update-available notice is raised by the shell itself from the automatic update check (ADR 0020); the server is
  not involved.

## Consequences
- Easier: no polling, no token use outside the cookie, delivery in milliseconds; the shell stays without a
  `@test-bench/*` import. Unknown messages are ignored on both sides, so an older shell with a newer server, or the
  reverse, simply shows no OS notice.
- Harder: the IPC contract grows by two messages; both sides validate every field. A lost channel already ends the
  server, so there is no reconnect to handle; a restarted server continues the ids and the shell skips any id it saw.
- Local mode: `pnpm start` has no channel and sends nothing. Hosted mode: unchanged; the gate of ADR 0023 means no
  `changed` hook exists there.
- No migration. Rollback: remove the hook in `apps/server/src/main.ts` and the handler in the shell; the in-app bell
  keeps working.
- Security: the link is the only server value the shell acts on; anything outside the whitelist shows nothing and
  navigates nowhere (TB-047 criterion 22). The OS text never holds a name, path, error or AI text.

## Alternatives
- The shell polls `GET /api/v1/notifications?after=<id>` with the session token every second: reuses the TB-046 route,
  but puts the token in a second HTTP client, polls all day while minimised, and goes against ADR 0016's rule that the
  shell uses IPC.
- Let the dashboard page raise notifications with the web `Notification` API: no shell change, but it grants the page a
  permission ADR 0016 refuses, takes text from the page, and cannot set a badge or focus a window.
