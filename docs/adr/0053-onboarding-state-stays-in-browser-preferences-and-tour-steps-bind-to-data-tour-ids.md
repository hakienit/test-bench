# 0053: Onboarding state stays in browser preferences, and tour steps bind to data-tour ids

Status: accepted
Ticket: TB-057

## Context
TB-057 adds a Getting started checklist, a Help page and a guided tour. Each needs a little state: whether the
person hid the checklist, and where a paused tour stands. Theme, project choice, single-key shortcuts and the help
icons already live in the browser through `readPref`/`writePref` (`apps/web/src/storage.ts`), which falls back to
memory when storage is blocked. A hosted browser can be shared by two accounts. The tour must point at real
controls on pages that change often (TB-067 renames labels), so a step bound to a label or a position would break
silently.

## Decision
- Nothing about onboarding is stored on the server. The checklist ticks are computed on every visit from routes the
  account may already read; only two preferences are stored, through `readPref`/`writePref`:
  - `test-bench-start`: the value `hidden`, or absent. Any other value counts as absent.
  - `test-bench-tour`: JSON `{ "v": 1, "flow": <flow id>, "step": <step id> | null, "done": <flow id>[] }`.
    A value that does not parse to that shape counts as absent. A `step` id the current catalog lacks restarts
    that flow at its first step.
  - Hosted mode appends `:<account id>` to both keys; local mode uses them bare. "Reset guidance" removes exactly
    these two keys for the current account.
- Each tour step names one target id. The control carries the literal attribute `data-tour="<id>"`; the tour finds
  it with `document.querySelector('[data-tour="<id>"]')` and never by text, role or position. Ids are kebab-case
  string literals in the source, never computed. A test pairs them both ways: every id in `apps/web/src` is used by
  a step, and every step id exists in the source.

## Consequences
- Easier: no migration, no route, no access rule; local mode keeps working offline; a rename of a button does not
  move the tour, and removing a control fails the pairing test instead of leaving a dead step.
- Harder: the state does not follow a person to another browser, and an admin cannot see who finished onboarding
  (both out of scope in TB-057). Every new page control that a step points at must carry a `data-tour` id, and a
  removed id must be removed from the catalog in the same change.
- Migration and rollback: none. Rolling back leaves two unused localStorage keys; rolling forward to server-stored
  progress later (TB-057 Q5 option b) can read these keys once and post them.
- Local mode: one value per install and browser. Hosted mode: one value per account and browser; signing in as
  someone else on the same browser never inherits "hidden".
- Security: the keys hold no project data, only an account id that the browser already knows; `data-tour`
  attributes expose nothing that the page does not already render.

## Alternatives
- Server-stored progress per account (route, migration, access rule): follows the person across browsers, but adds
  a table and a permission rule for two flags; kept as the upgrade path.
- Bind steps to accessible names or CSS selectors: no source change on the pages, but every TB-067 rename and every
  layout change breaks the tour without a failing test.
