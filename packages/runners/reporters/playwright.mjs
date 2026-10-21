import { caseId, emit, sanitizeMessage, sanitizeTitle, scopedCaseId, writeCtrf } from "./shared.mjs";

const FAILED = new Set(["failed", "timedOut", "interrupted"]);

function errorCode(status) {
  if (status === "timedOut") return "test-timeout";
  if (status === "interrupted") return "test-interrupted";
  if (status === "failed") return "assertion-failed";
  return null;
}

/** Live progress on stderr and a CTRF report at the end. Configure with `--reporter=<this file>`. */
export default class TestBenchPlaywrightReporter {
  start = Date.now();
  total = 0;
  completed = 0;
  ids = new Map();
  last = new Map();

  onBegin(_config, suite) {
    const tests = suite.allTests();
    this.total = tests.length;
    const seen = new Map();
    for (const test of tests) {
      const id = caseId(test.title, test.location?.file);
      seen.set(id, (seen.get(id) ?? 0) + 1);
    }
    for (const test of tests) {
      const id = caseId(test.title, test.location?.file);
      // titlePath: root, project, file, describe blocks, test.
      const path = test.titlePath();
      this.ids.set(test.id, seen.get(id) > 1 ? scopedCaseId(id, [path[1] ?? "", ...path.slice(3)]) : id);
    }
    emit({ code: "tests-collected", total: this.total, completed: 0 });
  }

  details(test) {
    const path = test.titlePath();
    return { caseId: this.ids.get(test.id), title: sanitizeTitle(path.slice(3).join(" › ")) };
  }

  onTestBegin(test, result) {
    emit({ code: "test-started", ...this.details(test), attempt: (result.retry ?? 0) + 1 });
  }

  onTestEnd(test, result) {
    const retrying = FAILED.has(result.status) && (result.retry ?? 0) < (test.retries ?? 0);
    if (!retrying) this.completed += 1;
    this.last.set(test.id, { test, result });
    emit({
      code: "test-finished",
      ...this.details(test),
      status: FAILED.has(result.status) ? "failed" : result.status === "skipped" ? "skipped" : "passed",
      errorCode: errorCode(result.status),
      durationMs: result.duration,
      attempt: (result.retry ?? 0) + 1,
      retrying,
      completed: this.completed,
      total: this.total,
    });
  }

  onEnd() {
    const tests = [...this.last.values()].map(({ test, result }) => {
      const status = FAILED.has(result.status) ? "failed" : result.status === "skipped" ? "skipped" : "passed";
      return {
        name: this.details(test).title ?? "unknown",
        status,
        duration: result.duration,
        filePath: test.location?.file?.replaceAll("\\", "/"),
        retries: result.retry ?? 0,
        flaky: status === "passed" && (result.retry ?? 0) > 0,
        message: status === "failed" ? sanitizeMessage(result.error?.message) : undefined,
        extra: { caseId: this.ids.get(test.id), errorCode: errorCode(result.status) },
      };
    });
    writeCtrf("playwright", tests, this.start, Date.now());
  }

  printsToStdio() {
    return false;
  }
}
