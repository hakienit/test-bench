# Handoff

Where work stands, so it can continue on another computer. Update it when work changes hands; ticket details,
specs and plans live in the private folder (specs, `*-tasks.md`, `*-plan.md`; tickets are in the issue tracker), not here.

## Ticket numbers

Two sessions numbered tickets independently. TB-037..TB-043 in the commit history of the clone, icon and desktop-e2e
work (merged 2026-11-06) are not the tracker's TB-037..TB-043. In the tracker, TB-037 is the AI code-job
isolation rework (open) and the manual-QC program is TB-044 onward. Use the tracker's numbers from here on.

## State on main (2026-11-09)

Shipped, each with its tests and a security review where the area needed one:

- TB-044 local clone and update fixes; TB-045 desktop launcher and Updates redesign, page UX fixes; TB-049 a case in a
  cycle cannot be deleted; TB-060 AI prompt data markers; TB-056 help (?) icons with a per-user switch.
- TB-050 case template v2 (ADR 0028-0030): objective, test data, postconditions, automation link, schema 2 files,
  authoring checklist and AI drafting rules.
- TB-051 fast manual runner: keys and drafts (a), executor, history and conflict check (b), pasted evidence (c),
  cycle scope and hosted assignee (d) (ADR 0031-0033).
- TB-052 environments: production guard, wrapper Playwright config, traceability record (a, ADR 0034-0036); live run
  view with steps and frames, headed runs, replay trace (b, ADR 0045).
- TB-053a manual browser in the desktop app with automatic evidence (ADR 0037-0038).
- TB-059a evidence store (ADR 0026-0027); TB-062 and TB-064 test and gate reliability.

## In progress or next, in this order

Each has a plan in the private folder; the architect's plan names the tasks, owners and files.

1. TB-058a reading FRD/spec documents into requirements (ADR 0039-0040). Then 058b (AI case generation; needs
   058a), 058c, 058d.
2. TB-061a automatic case checks (ADR 0046-0049). 061a builds after 058a; then 061b, 061c, 061e; 061d after 061b and
   058b.
3. TB-059b-d evidence gallery and bundles, visual diff accept, retention and quota (ADR 0041-0044). Never build in
   parallel with another slice that edits `packages/core/src/db.ts`.
4. TB-053b record a manual case as Playwright code (needs its own ADR first, see the TB-053 plan).
5. TB-055 xlsx workbook source: waits for one or two sample workbooks from the PM (put them in the private
   `samples/` folder).
6. TB-054 AI writes Playwright tests on dev/staging: waits for TB-037 (isolation rework).
7. TB-046/047 notifications (ADR 0023-0024); TB-057 onboarding tour (no spec yet);
   TB-063 small leftovers (`.dockerignore` for e2e folders, "Token saved" timing, `vault.resolve` skipping
   `TEST_BENCH_` names).

The ADRs of these planned tickets are committed with this handoff (status accepted, nothing built yet).

## Known limits and failures that are not regressions

- Installers are unsigned (TB-065: signing dropped, free options only). Windows Smart App Control blocks unsigned
  programs, including `electron.exe` in `node_modules`: turn Smart App Control off on a development computer or the
  desktop e2e cannot start. `docs/install.md` tells testers what to do.
- Migrations: main has 19 steps. Take the next free number when a slice is built and say which in the report.
- `pnpm check` runs package tests one package at a time (TB-064); about 20 minutes on a laptop.
- Before `pnpm test:e2e`, make sure nothing listens on ports 4395-4405: a leftover test server makes many specs
  fail with `taken` or a stale admin password.
- `packages/runners` `src/sweep.test.ts` fails on macOS with `listen EINVAL` (socket path too long); CI on Linux
  passes.
- The coupling guard runs generic checks only unless `private/denylist.txt` or `TEST_BENCH_DENYLIST` is present.
- Not proven here: the hosted Docker probe for live frames, Playwright 1.59-1.62, Firefox/WebKit frames, a real
  headed browser window.

## Setting up the other computer

1. Clone the repository and run `pnpm install`.
2. Copy the private folder (specs, plans, samples, denylist, ci, archive) next to the checkout and link it: it is never
   committed. `ln -s ../test-bench-private private` from the checkout root (on Windows: `mklink /J private
   ..\test-bench-private`).
3. On Windows 11, turn Smart App Control off if the desktop e2e must run.
4. `pnpm check`, `pnpm test:e2e`, `pnpm test:e2e:desktop`.
5. Resume with `/status`, then the next ticket above.
