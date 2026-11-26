---
name: acceptance-tests
description: >
  Turns the acceptance criteria of private/specs/<ID>.md into automated tests, one per criterion, with a coverage table,
  and runs the gates. Use when the QA engineer verifies a ticket or writes tests while engineers build.
---

Purpose: show, criterion by criterion, which test proves it and whether it passes.

1. Read `private/specs/<ID>.md` and the architect's API contracts. Number the criteria (AC1, AC2, ...). A criterion no test can prove goes back to the EM as a spec defect.
2. Pick the lowest level that proves it:
   - Hosted browser flow: `apps/web/e2e/hosted.spec.ts` (own server on port 4396, bootstrap admin). Local flows: the other `apps/web/e2e/*.spec.ts` (helpers in `e2e/helpers.ts`).
   - Server rule or route: `apps/server/src/server.test.ts`, `access.test.ts` (every route needs a rule), `management.test.ts`, `runs.test.ts`.
   - Package or domain logic: `node --test` file `*.test.ts` next to the code in `packages/*/src`.
   - Page or component: vitest in `apps/web/src` (stub `fetch` like `app.test.tsx`, query by role and label) or `packages/ui`.
3. Design cases: boundary values (limit, limit plus one, empty), equivalence classes (one case per class), state transitions (each allowed one and one forbidden), refused paths (401 `login-required`, 403 `forbidden`, other project, external account, validation errors with the exact code).
4. Write tests from the API contracts while engineers build; run them when the code lands. A test must fail without the change; check that.
5. Name tests with the criterion: `AC3: external account cannot read roles`.
6. No sleeps. Wait on observable conditions (`expect(locator).toBeVisible()`, `expect.poll`, `findByRole`). Each test creates its own data with unique names and does not rely on another test's leftovers (e2e runs one worker and one data directory).
7. Run single files first: `node --test apps/server/src/access.test.ts`, `pnpm --filter @test-bench/web test`, `cd apps/web && pnpm exec playwright test e2e/hosted.spec.ts`. Then the gates: `pnpm check` from the root, and `cd apps/web && pnpm test:e2e` (it builds and starts a server; slow).
8. Report the table, then each failure with the first failing assertion and file:line.

| Criterion | Test (file: name) | Result |
| --------- | ----------------- | ------ |

Reading failures
- `pnpm check` runs guard, licences, notices, typecheck, test, build in order; the first red step is the cause, later steps did not run.
- Playwright (`list` reporter) prints the failing step and locator; a locator timeout usually means a wrong role or label. If it passes alone and fails only in the full gate, it is load: fix the wait (below), do not rerun until green.
- Policy test in `access.test.ts` fails: a route has no rule in `access.ts`; owner is the backend engineer.
- Coupling guard fails: a client, vendor or other product name is in a tracked file, test names and fixtures included.

Checklist
- [ ] Every criterion has a test and a table row; skipped ones are marked skipped with the reason.
- [ ] Refused paths covered, not only the happy path.
- [ ] No sleeps, no shared data, no product code changed.
- [ ] Gates run and their real output reported.

Pitfalls
- Never edit product code to make a test pass; report the bug and its owner.
- Do not weaken an assertion to go green; a flaky test is a defect to fix or report.
- Local mode has no accounts: hosted tests must not use the local e2e server on port 4395.

Tests that hold under load (`pnpm check` runs every package's tests at once; gate failures in TB-024..028 and TB-030..033 came from these)
- A step that spawns processes (git push, clone, a browser print) gets an explicit wait like its neighbours (`{ timeout: 30_000 }`); the 5 s default is the idle-machine time.
- Raw `http.request` helpers in server tests pass `agent: false`: the server closes idle keep-alive sockets after 5 s, and a slow seed between calls reuses a dead one (`ECONNRESET`).
- Child process output arrives after its side effects: poll the log for the line (`until(...)`), never read it once after a file disappears.
- Pages using `useMe()` render the local text until `/me` answers: wait for `/me` in local tests too, or a local assertion proves nothing; wrap renders in `MeProvider`.
- Every `waitForFunction`, `expect.poll` or hand-written wait loop gets its own timeout, well under the test's, and a message naming what it waited for: a wait bounded only by the test timeout hangs for minutes under load and then reports the timeout, not the cause.
- Vitest: a click on a pending React Aria button uses `fireEvent.click` (a pointer click leaves an 80 ms timer that fires after the button is enabled); `evaluateAll` reads only `isConnected` nodes.
- A test never asserts elapsed time to prove that something happened or did not happen ("it did not wait", "at once"). Assert the state (the child is gone, the answer is 503, the timer is cleared) or use `t.mock.timers`. If a bound is unavoidable, the thing it is compared with is at least 10x longer than the bound, so load cannot flip it. A test that sums the times of other tests is not allowed (TB-066).
- A performance requirement (a bound on rows, cases or bytes) lives in its own test titled `PERF: ...`, excluded from `pnpm check` by `--test-skip-pattern=PERF:` and run by `pnpm test:perf` (not blocking, runs before a release). The gate keeps a small-fixture twin that proves the behaviour with no time assertion; a bound inside a correctness test is not allowed. Measure CPU time (`process.cpuUsage`) when the work is in-process; wall time only for child processes (browser, worker), and only in `PERF:`.
- Linear-time guards against backtracking stay in the gate with at least 10x room over the quiet time; write the quiet time next to the bound.
- Before a test gets a timeout, run it alone and write the alone-time in a comment. A timeout above 10x that is a sign the fixture is too big: shrink the fixture first, raise the timeout second. On a timing failure never double a bound: move the test to `PERF:`, shrink it, or replace the assertion. This does not conflict with "do not weaken an assertion": the assertion is kept, moved to the tier that can measure it, and the gate keeps a behavioural twin.
- A fixed sleep (`setTimeout`, `waitForTimeout`) is forbidden except as the thing under test; poll with the shared `until` (60 s, with a message).
- A red gate step that passes alone is reported as "load-only" with the alone-time. The same test failing a third time is a defect and gets a ticket, not another retry.
