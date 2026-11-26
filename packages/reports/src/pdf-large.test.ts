import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findBrowser, htmlToPdf, PDF_ROW_LIMIT, PDF_SECONDS, renderHtml, REPORT_STYLES, type ReportData } from "./index.ts";
import { SAMPLE_REPORT } from "./sample.ts";

// TB-024 AC1, AC2: a report at the row limit prints with the local browser inside the time limit, in every layout.
// The full table (500, 1000, 2500 rows, also through the hosted service) is packages/reports/e2e/pdf-size.mjs.
const STATUSES = ["passed", "passed", "passed", "passed", "failed", "skipped"];

function report(rows: number): ReportData {
  const cases = Array.from({ length: rows }, (_, i) => ({
    key: "PERF-" + String(i + 1).padStart(5, "0"),
    title: `Generated case ${i + 1}: the user completes a longer flow and sees the result`,
    module: "Module " + (1 + (i % 12)),
    priority: ["high", "medium", "low"][i % 3]!,
    owner: "Tester " + "ABC"[i % 3],
    type: i % 4 ? "Manual" : "Automated",
    last: STATUSES[i % STATUSES.length]!,
    steps: [1, 2, 3].map((n) => ({ action: `Step ${n} of case ${i + 1}: do something with the page`, expected: `Step ${n} of case ${i + 1}: the page shows the expected result` })),
    requirements: ["REQ-" + (1 + (i % 40))],
  }));
  const results = cases.map((c, i) => ({
    caseId: c.key,
    title: `Generated result ${i + 1}: the user completes a longer flow`,
    status: c.last!,
    flaky: false,
    retries: c.last === "failed" ? 2 : 0,
    durationMs: 1000 + ((i * 7919) % 9000),
    message: c.last === "failed" ? `expect(received).toBe(expected) at case ${i + 1}` : null,
  }));
  return { ...SAMPLE_REPORT, cases, run: { ...SAMPLE_REPORT.run!, total: rows, results } };
}

// Wall time is the only clock for the print: the work is in a Chromium child, which process.cpuUsage cannot see.
async function printsInEveryLayout(t: { skip: (reason: string) => void }, kind: "cases" | "run", rows: number, bound?: number) {
  if (!(await findBrowser())) return t.skip("no Chromium-family browser on this computer");
  const scratch = await mkdtemp(join(tmpdir(), "tb-reports-"));
  try {
    const data = report(rows);
    for (const style of REPORT_STYLES) {
      // The limit is on the print, so rendering the HTML is outside the clock.
      const html = renderHtml(kind, style, data, { print: true });
      const started = Date.now();
      const pdf = await htmlToPdf(html, scratch);
      assert.equal(pdf.subarray(0, 5).toString("latin1"), "%PDF-", `${kind} ${style}`);
      if (bound !== undefined) assert.ok(Date.now() - started < bound, `${kind} ${style} took ${Date.now() - started} ms`);
    }
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined);
  }
}

for (const kind of ["cases", "run"] as const) {
  const ac = kind === "cases" ? 1 : 2;
  test(`AC${ac}: a ${kind} report of 100 rows prints to a PDF in every layout`, { timeout: 2 * 60_000 }, (t) => printsInEveryLayout(t, kind, 100));
  test(`PERF: AC${ac}: a ${kind} report of ${PDF_ROW_LIMIT} rows prints to a PDF in under ${PDF_SECONDS} s in every layout`, { timeout: 5 * 60_000 }, (t) => printsInEveryLayout(t, kind, PDF_ROW_LIMIT, PDF_SECONDS * 1000));
}
