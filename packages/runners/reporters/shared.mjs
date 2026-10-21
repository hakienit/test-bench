// Shared by the Vitest and Playwright reporters. Plain JavaScript: the project's own test runner
// loads these files by absolute path, outside Test Bench's toolchain.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative } from "node:path";

export const PROGRESS_PREFIX = "TEST_BENCH_PROGRESS:";
const CTRF_SPEC_VERSION = "0.0.0";

/** Removes ANSI codes, control characters and likely credentials, URLs and accounts from a title. */
export function sanitizeTitle(value) {
  if (typeof value !== "string") return null;
  return (
    value
      .replace(/\x1b\[[0-9;]*m/g, "")
      .replace(/[\x00-\x1f\x7f]/g, " ")
      .replace(/https?:\/\/\S+/gi, "[url]")
      .replace(/[^\s<>]+@[^\s<>]+/g, "[account]")
      .replace(/\b(password|secret|token|otp|seed|authorization)\s*[:=]\s*\S+/gi, "$1=[redacted]")
      .replace(/\b[A-Za-z0-9_+/=-]{32,}\b/g, "[redacted]")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 240) || null
  );
}

/** A short error message for the report; the runner redacts known secrets again before storing it. */
export function sanitizeMessage(value) {
  const text = sanitizeTitle(typeof value === "string" ? value.split("\n").slice(0, 6).join(" ") : null);
  return text ? text.slice(0, 500) : null;
}

/**
 * Stable case ID: a leading ID in the title (L01, AC02, SB06b, LOGIN-OK) or a hash of
 * file::title::occurrence, so one test keeps its ID across runs and checkouts.
 */
export function caseId(title, file = "", occurrence = 0, hashTitle = title) {
  const value = typeof title === "string" ? title : "unknown";
  const prefix = /^([A-Z]{1,8}\d{2}[a-z]?)\b/.exec(value) ?? /^([A-Z][A-Z0-9]{0,9}(?:-[A-Z0-9]{1,12}){1,2})\b/.exec(value);
  if (prefix) return prefix[1];
  const path = (isAbsolute(file) ? relative(process.cwd(), file) : file).replaceAll("\\", "/");
  return "CASE-" + createHash("sha256").update(path + "::" + (hashTitle ?? value) + "::" + occurrence).digest("hex").slice(0, 12).toUpperCase();
}

/** When several tests share a title ID (one per account, say), the scope path keeps them apart. */
export function scopedCaseId(id, scope) {
  return id + "-" + createHash("sha256").update(scope.join("\0")).digest("hex").slice(0, 6).toUpperCase();
}

export function emit(event) {
  process.stderr.write(PROGRESS_PREFIX + JSON.stringify(event) + "\n");
}

/** Writes the CTRF report to $TEST_BENCH_CTRF. */
export function writeCtrf(toolName, tests, start, stop) {
  const target = process.env.TEST_BENCH_CTRF;
  if (!target) return;
  const count = (status) => tests.filter((test) => test.status === status).length;
  const report = {
    reportFormat: "CTRF",
    specVersion: CTRF_SPEC_VERSION,
    results: {
      tool: { name: toolName },
      summary: {
        tests: tests.length,
        passed: count("passed"),
        failed: count("failed"),
        skipped: count("skipped"),
        pending: count("pending"),
        other: count("other"),
        start,
        stop,
      },
      tests,
    },
  };
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(report));
}
