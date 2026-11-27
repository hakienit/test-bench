---
name: bug-repro
description: >
  Reproduces a Test Bench bug with the smallest automated test that fails because of it, and names the owner of the faulty code.
  Use when the QA engineer runs the Reproduce phase of the bugfix workflow.
---

Purpose: a failing test that proves the bug, plus the owner who must fix it. Product code stays untouched.

1. Read the bug as the EM gave it (the ticket text in the tracker, plus any dossier in `private/specs/<ID>*.md`);
   restate the bug as given, when, expected, actual.
2. Choose the lowest level that shows it: `node --test` next to the code (`packages/*/src`, `apps/server/src`); `apps/server/src/server.test.ts` or `access.test.ts` for routes and rules; vitest in `apps/web/src` for UI (stub `fetch` like `app.test.tsx`); Playwright in `apps/web/e2e/` (`hosted.spec.ts` for hosted) only when nothing lower can show it.
3. Assert the correct behaviour so the test fails on the bug, not on setup. Own data, no sleeps, wait on observable conditions. Name it after the bug: `TB-013: rerun keeps the failed-case filter`.
4. Run only that test and read the failure: `node --test <file>`, `pnpm --filter @test-bench/web test`, `cd apps/web && pnpm exec playwright test e2e/<file>`. The failure must be the bug's symptom. If timing is involved, run it twice.
5. Trace the cause to file:line. Name the owner from the CLAUDE.md table: `apps/server/` and `packages/{core,vault,runners,agent,cases,reports,cli}/` is `backend-engineer`; `apps/web/` and `packages/ui/` is `frontend-engineer`; `Dockerfile`, `deploy/`, `.gitlab-ci.yml`, `scripts/` is `devops-engineer`.
6. Report the REPRO fields of `.claude/workflows/bugfix.js`:
   - `reproduced`: true only if the test fails now because of the bug
   - `test`: file and test name that fails
   - `owner`: `backend-engineer`, `frontend-engineer` or `devops-engineer`
   - `analysis`: root cause with file:line, and other callers affected, as far as known

Checklist
- [ ] Test fails now, for the stated reason, and would pass with the fix.
- [ ] Smallest test; no unrelated assertions.
- [ ] Failure output seen and quoted (first assertion line).
- [ ] No product file edited; owner named.

Pitfalls
- Cannot reproduce: return `reproduced: false` with what you tried; never leave a passing test as proof.
- A failure from a typo, missing fixture or port clash is not a repro; read the message.
- The fix must keep the test unchanged, so test public behaviour, not current internals.
- Hosted bugs need the hosted server (port 4396 in `hosted.spec.ts`); the local e2e server has no accounts.
