import assert from "node:assert/strict";
import test from "node:test";
import { PDF_ROW_LIMIT, PDF_SECONDS, pdfRows, type ReportData } from "./model.ts";
import { SAMPLE_REPORT } from "./sample.ts";

const many = <T>(list: T[], n: number): T[] => Array.from({ length: n }, (_, i) => list[i % list.length]!);

test("the PDF limits are 1000 rows and 60 seconds", () => {
  assert.equal(PDF_ROW_LIMIT, 1000);
  assert.equal(PDF_SECONDS, 60);
});

test("pdfRows counts run results, cycle items and cases", () => {
  assert.equal(pdfRows("run", SAMPLE_REPORT), SAMPLE_REPORT.run!.results.length);
  assert.equal(pdfRows("cycle", SAMPLE_REPORT), SAMPLE_REPORT.cycle!.items.length);
  assert.equal(pdfRows("cases", SAMPLE_REPORT), SAMPLE_REPORT.cases.length);
  assert.ok(pdfRows("run", SAMPLE_REPORT) > 0);

  const big: ReportData = {
    ...SAMPLE_REPORT,
    run: { ...SAMPLE_REPORT.run!, results: many(SAMPLE_REPORT.run!.results, 1001) },
    cycle: { ...SAMPLE_REPORT.cycle!, items: many(SAMPLE_REPORT.cycle!.items, 1000) },
    cases: many(SAMPLE_REPORT.cases, 1500),
  };
  assert.equal(pdfRows("run", big), 1001);
  assert.equal(pdfRows("cycle", big), 1000);
  assert.equal(pdfRows("cases", big), 1500);
});

test("pdfRows is 0 without a run or cycle, and always 0 for summary and gate", () => {
  const empty: ReportData = { ...SAMPLE_REPORT, run: null, cycle: null, cases: [] };
  for (const kind of ["run", "cycle", "cases"] as const) assert.equal(pdfRows(kind, empty), 0);
  const long: ReportData = { ...SAMPLE_REPORT, cases: many(SAMPLE_REPORT.cases, 5000), failures: many(SAMPLE_REPORT.failures, 5000) };
  assert.equal(pdfRows("summary", long), 0);
  assert.equal(pdfRows("gate", long), 0);
});
