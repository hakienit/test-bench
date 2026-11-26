# Sample project

A small Vitest and Playwright project. Test Bench uses it for its runner tests and for a first look at a run.

Install its dependencies in this folder first. Then add a suite (**Run suites -> Add suite**) with the tool Vitest,
or Playwright, and set its working directory to `examples/sample-project` inside the repository.

The tests pass by default. To make them fail on purpose, add the Variable `SAMPLE_FAIL=1` to the suite: on the
Add suite dialog, Variables takes one `KEY=value` per line. Test Bench gives it to the test run as an environment
variable. With `SAMPLE_FAIL=1`, `SUM02` (Vitest, `tests/math.test.mjs`) and `UI02` (Playwright, `e2e/page.spec.mjs`)
fail. Remove the line and run again to see them pass.
