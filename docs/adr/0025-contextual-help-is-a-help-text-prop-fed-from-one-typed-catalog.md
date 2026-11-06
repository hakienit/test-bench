# 0025: Contextual help is a `help` text prop on the UI components, fed from one typed catalog in the web app

Status: accepted
Ticket: TB-056

## Context
TB-056 adds a (?) button next to fields, panel titles and page titles, with a short explanation in a popover,
and one per-browser switch that hides every (?) at once. The mechanism is built once and then rolled out
page by page in four more tickets, so the call-site shape is copied into every page of `apps/web`.

Constraints: `packages/ui` must not import `apps/web`; texts must live in one reviewable catalog with keys
that fail the type check when unknown; the switch is a display preference kept in the browser, like the
theme and single-key shortcuts; with help off, pages must look and behave exactly as before.

## Decision
- `packages/ui` exports `HelpTip` and `HelpContext` (a React context holding one boolean, default `true`).
  `HelpTip` renders nothing when the context is `false`.
- `TextField`, `Select`, `Checkbox`, `Switch`, `Panel` and `PageHeader` take `help?: string | false`: the
  text itself. `false` means "deliberately no help" and renders nothing. Without a shown tip the DOM is
  exactly as before the change.
- The web app owns the texts in `apps/web/src/help-texts.ts`, a const object keyed `<page>.<element>`, and
  passes them through `helpText(key)`, whose parameter is the union of catalog keys. Call sites read
  `help={helpText("settings.tester.name")}`.
- The switch lives in `apps/web/src/help.ts` (`useHelpOn`, `setHelpOn`, stored as `test-bench-help=off`,
  absent means on) and is fed to `HelpContext` at the top of `App`.
- A source-scan test in `apps/web` fails on any `TextField`, `Select`, `Checkbox` or `Switch` without a
  `help` prop, except in files on an allow-list that only shrinks, one rollout ticket at a time.

## Consequences
- The UI kit stays free of app knowledge; stories and tests use plain strings.
- Unknown keys fail `pnpm check`; unused keys fail the catalog test; texts review as one diff.
- Adding a language later means a second catalog behind `helpText`, with no call-site change.
- No data, schema or server change: nothing to migrate. Rollback is removing the props and the provider;
  a stored `test-bench-help` value left in a browser is ignored.
- Local mode and hosted mode behave the same: help needs no account or permission, and the preference is
  per browser, not per account (two accounts in one browser share it). A per-account setting would need a
  route, a migration and an access rule; it is not built.
- Watch: a `help` key reachable by an external Viewer must not describe what that account cannot see.

## Alternatives
- The prop takes the key and `packages/ui` resolves it through a catalog registered by module augmentation
  and a context: shorter call sites, but couples the kit's types to the app and fails silently in stories
  and tests that do not register it.
- Pages place `<HelpTip>` themselves, no prop on the components: no kit change, but the (?) placement
  (after the label, outside it) is repeated and drifts on every page, and the source-scan test cannot tell
  a helped field from an unhelped one.
