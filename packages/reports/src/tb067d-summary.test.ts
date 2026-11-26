import assert from "node:assert/strict";
import test from "node:test";
import { REPORT_STYLES, renderHtml, type ReportData } from "./index.ts";
import { SAMPLE_REPORT } from "./sample.ts";

// TB-067 slice d: criterion 62 (the "Manual QC executed" tile of the executive summary) and 64 (the requirements sentence in
// every summary layout). The fixture keeps the sample's runs, so no layout falls back to its "no data" page.

const counts = (failed: number) => ({ passed: 2 - failed, failed, blocked: 0, skipped: 0, untested: 0 });
const req = (key: string, cases: number) => ({ key, title: "Requirement " + key, cases, passed: cases, failed: 0, notRun: 0 });
const report = (extra: Partial<ReportData>): ReportData => ({ ...SAMPLE_REPORT, ...extra });
const withManual = (failed: number) => report({ manual: { counts: counts(failed), byModule: [], testers: [] } });
const tile = (html: string) => /<span>Manual QC executed<\/span><b>([^<]*)<\/b><small>([^<]*)<\/small>/.exec(html)?.slice(1);
/** Text of the page without tags, so a sentence split by markup still reads as one. */
const text = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/&middot;/g, "·").replace(/\s+/g, " ");

test("AC62: the executive summary tile reads Manual QC executed, 100%, 2 of 2 cases · 1 failed", () => {
  assert.deepEqual(tile(renderHtml("summary", "executive", withManual(1))), ["100%", "2 of 2 cases · 1 failed"]);
});

test("AC62: with no failed case the tile note ends 'none failed'", () => {
  assert.deepEqual(tile(renderHtml("summary", "executive", withManual(0))), ["100%", "2 of 2 cases · none failed"]);
});

test("AC62: the old 'Manual QC' tile label is gone, and a project without a cycle keeps '—' and 'no cycle'", () => {
  const html = renderHtml("summary", "executive", withManual(1));
  assert.doesNotMatch(html, /<span>Manual QC<\/span>/);
  assert.deepEqual(tile(renderHtml("summary", "executive", report({ manual: null }))), ["—", "no cycle"]);
});

test("AC62: a partly executed cycle counts executed cases, not the planned ones", () => {
  const data = report({ manual: { counts: { passed: 1, failed: 1, blocked: 0, skipped: 0, untested: 2 }, byModule: [], testers: [] } });
  assert.deepEqual(tile(renderHtml("summary", "executive", data)), ["50%", "2 of 4 cases · 1 failed"]);
});

test("AC64: each summary layout states 'Requirements covered: 2 of 3' for 3 requirements with 2 covered", () => {
  const data = report({ requirements: [req("R-1", 2), req("R-2", 1), req("R-3", 0)] });
  for (const style of REPORT_STYLES) {
    const html = text(renderHtml("summary", style, data));
    assert.match(html, /Requirements covered: 2 of 3/, style);
    assert.doesNotMatch(html, /none loaded/, style);
  }
});

test("AC64: a project with no requirements states 'Requirements covered: none loaded' in each layout", () => {
  for (const style of REPORT_STYLES) assert.match(text(renderHtml("summary", style, report({ requirements: [] }))), /Requirements covered: none loaded/, style);
});

test("AC64: 0 of 3 covered still states the count, not 'none loaded'", () => {
  const data = report({ requirements: [req("R-1", 0), req("R-2", 0), req("R-3", 0)] });
  for (const style of REPORT_STYLES) assert.match(text(renderHtml("summary", style, data)), /Requirements covered: 0 of 3/, style);
});

test("AC64: the sentence is part of the summary only, not of the run report", () => {
  for (const style of REPORT_STYLES) assert.doesNotMatch(text(renderHtml("run", style, report({ requirements: [req("R-1", 1)] }))), /Requirements covered: 1 of 1/, style);
});
