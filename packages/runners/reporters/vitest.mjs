import { caseId, emit, sanitizeMessage, sanitizeTitle, scopedCaseId, writeCtrf } from "./shared.mjs";

function occurrence(test) {
  let count = 0;
  for (const sibling of test.module?.children.allTests() ?? []) {
    if (sibling.id === test.id) break;
    if (sibling.fullName === test.fullName) count += 1;
  }
  return count;
}

/** Live progress on stderr and a CTRF report at the end. Configure with `--reporter=<this file>`. */
export default class TestBenchVitestReporter {
  start = Date.now();
  completed = 0;
  tests = [];
  ids = new Map();
  taken = new Set();

  // The test's own title carries the ID (SUM01); describe names only scope repeats.
  id(test) {
    if (!this.ids.has(test.id)) {
      const base = caseId(test.name, test.module?.moduleId, occurrence(test), test.fullName);
      const id = this.taken.has(base) ? scopedCaseId(base, [test.module?.moduleId ?? "", test.fullName]) : base;
      this.taken.add(id);
      this.ids.set(test.id, id);
    }
    return this.ids.get(test.id);
  }

  onTestRunStart() {
    emit({ code: "runner-started", completed: 0 });
  }

  onTestCaseReady(test) {
    emit({
      code: "test-started",
      caseId: this.id(test),
      title: sanitizeTitle(test.fullName),
    });
  }

  onTestCaseResult(test) {
    const result = test.result();
    const diagnostic = test.diagnostic();
    const status = result.state === "passed" ? "passed" : result.state === "skipped" ? "skipped" : "failed";
    const id = this.id(test);
    this.completed += 1;
    emit({
      code: "test-finished",
      caseId: id,
      title: sanitizeTitle(test.fullName),
      status,
      errorCode: status === "failed" ? "assertion-failed" : null,
      durationMs: Math.round(diagnostic?.duration ?? 0),
      completed: this.completed,
    });
    this.tests.push({
      name: sanitizeTitle(test.fullName) ?? "unknown",
      status,
      duration: Math.round(diagnostic?.duration ?? 0),
      filePath: test.module?.moduleId?.replaceAll("\\", "/"),
      retries: diagnostic?.retryCount ?? 0,
      flaky: Boolean(diagnostic?.flaky),
      message: status === "failed" ? sanitizeMessage(result.errors?.[0]?.message) : undefined,
      extra: { caseId: id, errorCode: status === "failed" ? "assertion-failed" : null },
    });
  }

  onTestRunEnd() {
    writeCtrf("vitest", this.tests, this.start, Date.now());
  }
}
