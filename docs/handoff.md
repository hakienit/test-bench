# Handoff

Where work stands, so it can continue on another computer. Update it when work changes hands; ticket details live
on the private board, not here.

## State on main

- Shipped: TB-037 (app icon from `brand/logo.svg`), TB-038 (desktop e2e uses a mock keychain), TB-039 (desktop
  e2e skipped locally, job `desktop-e2e` on every merge request), TB-041 (desktop e2e passes on Linux under xvfb),
  TB-042 (local mode clones a GitLab repository over SSH, ADR 0022).
- Next: TB-043, fast-forward update of a cloned repository's default branch at app start and before each run.
  Approved; not started. It builds on TB-042 (same `repository_clones` table, `apps/server/src/local-git.ts` and
  `RunManager` queue).
- Open: TB-040, flaky axe colour-contrast check in `apps/web/e2e/share.spec.ts` during a dialog fade. Also flaky
  on macOS: `apps/web/e2e/management.spec.ts:6` (a run result read before it updates; passes on rerun).
- Not done: release `0.1.0-rc.8` with the new icon (`pnpm release 0.1.0-rc.8`, needs the releaser's GitLab
  token); the installer icon checks in `apps/desktop/e2e/RELEASE-CHECKLIST.md` run with it.

## Known failures that are not regressions

- `packages/runners` `src/sweep.test.ts` fails on macOS with `listen EINVAL`: the temporary socket path is too
  long there. CI on Linux passes.
- The coupling guard runs generic checks only unless `private/denylist.txt` or `TEST_BENCH_DENYLIST` is present.

## Setting up the other computer

1. Clone the repository and run `pnpm install`.
2. Copy the private folder (board, specs, plans, denylist) next to the checkout and link it: it is never
   committed. `ln -s ../test-bench-private private` from the checkout root.
3. `pnpm check` and `pnpm test:e2e` (browser suites; `pnpm test:e2e:desktop` opens Electron windows).
4. Resume with `/status`, then build TB-043 with the `feature` workflow or by hand from its approved spec.
