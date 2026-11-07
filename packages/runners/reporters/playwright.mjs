import { isAbsolute, relative } from "node:path";
import { caseId, emit, sanitizeMessage, sanitizeTitle, scopedCaseId, writeCtrf } from "./shared.mjs";

const FAILED = new Set(["failed", "timedOut", "interrupted"]);
const MAX_ERROR = 16 * 1024;
// The runner reads the report up to 20 MB: error texts stop at 8 MB so the results always fit.
const MAX_ERRORS = 8 * 1024 * 1024;
// A test.step titled "N. ..." is the case's step N (ADR 0036); the runner bounds and checks them again.
const NUMBERED = /^(\d{1,3})\.\s+(.+)$/;
const MAX_STEPS = 100;

const outcome = (status) => (FAILED.has(status) ? "failed" : status === "skipped" ? "skipped" : "passed");

/** Message and stack without ANSI codes, newlines kept; Test Bench redacts and checks it again. */
function errorText(error) {
  const message = typeof error?.message === "string" ? error.message : "";
  const stack = typeof error?.stack === "string" ? error.stack : "";
  // A stack usually starts with the message already.
  const text = stack.includes(message) ? stack : [message, stack].filter(Boolean).join("\n\n");
  return text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").slice(0, MAX_ERROR) || undefined;
}

/** Attachments written to a file inside $TEST_BENCH_ARTIFACTS, as paths relative to it with "/"; at most 20. */
function attachments(list) {
  const root = process.env.TEST_BENCH_ARTIFACTS;
  if (!root || !Array.isArray(list)) return [];
  return list
    .flatMap(({ name, contentType, path }) => {
      if (typeof path !== "string" || typeof name !== "string" || typeof contentType !== "string") return [];
      const rel = relative(root, path);
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) return [];
      return [{ name: name.slice(0, 200), contentType, path: rel.replaceAll("\\", "/") }];
    })
    .slice(0, 20);
}

/** A numbered test.step with no test.step around it; pw:api and expect calls inside it fail it through their error. */
function numbered(step) {
  if (step.category !== "test.step") return null;
  for (let parent = step.parent; parent; parent = parent.parent) if (parent.category === "test.step") return null;
  const match = NUMBERED.exec(step.title ?? "");
  const number = match ? Number(match[1]) : 0;
  return number >= 1 && number <= 500 ? { number, title: sanitizeTitle(match[2]) ?? "untitled" } : null;
}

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
  attempts = new Map();
  /** Per attempt (Playwright's result object): its numbered steps in the order they began. */
  steps = new WeakMap();
  errorBytes = 0;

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

  onStepBegin(_test, result, step) {
    const found = numbered(step);
    if (!found) return;
    const list = this.steps.get(result) ?? [];
    this.steps.set(result, list);
    // A step still open when the test ends was reached and did not finish: failed.
    if (list.length < MAX_STEPS) list.push({ step, number: found.number, title: found.title, status: "failed", durationMs: 0 });
  }

  onStepEnd(_test, result, step) {
    const entry = this.steps.get(result)?.find((item) => item.step === step);
    if (!entry) return;
    entry.durationMs = Math.max(0, Math.round(step.duration ?? 0));
    if (step.error) {
      const error = typeof step.error.message === "string" ? step.error.message.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").slice(0, MAX_ERROR) : "";
      if (error && this.errorBytes + error.length <= MAX_ERRORS) {
        this.errorBytes += error.length;
        entry.error = error;
      }
    } else entry.status = step.annotations?.some((item) => item.type === "skip") ? "skipped" : "passed";
  }

  onTestEnd(test, result) {
    const retrying = FAILED.has(result.status) && (result.retry ?? 0) < (test.retries ?? 0);
    if (!retrying) this.completed += 1;
    this.last.set(test.id, { test, result });
    const attempt = { attempt: (result.retry ?? 0) + 1, status: outcome(result.status), attachments: attachments(result.attachments) };
    const error = attempt.status === "failed" ? errorText(result.error) : undefined;
    if (error && this.errorBytes + error.length <= MAX_ERRORS) {
      this.errorBytes += error.length;
      attempt.error = error;
    }
    this.attempts.set(test.id, [...(this.attempts.get(test.id) ?? []), attempt]);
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
        extra: {
          caseId: this.ids.get(test.id),
          errorCode: errorCode(result.status),
          attempts: this.attempts.get(test.id) ?? [],
          // The last attempt's steps: the one the result's status comes from.
          steps: (this.steps.get(result) ?? []).map(({ step: _step, ...item }) => item),
        },
      };
    });
    writeCtrf("playwright", tests, this.start, Date.now());
  }

  printsToStdio() {
    return false;
  }
}
