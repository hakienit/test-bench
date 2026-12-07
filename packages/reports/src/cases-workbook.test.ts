import assert from "node:assert/strict";
import test from "node:test";
import type { CycleItem, TestCase } from "@test-bench/core";
import { CASES_WORKBOOK_HEADERS, casesWorkbookSheet } from "./index.ts";

// TB-055c: the rows of the cases workbook, checked without writing a file.

const kase = (key: string, extra: Partial<TestCase> = {}): TestCase =>
  ({
    id: `id-${key}`, projectId: "p", key, title: `Title ${key}`, folder: "F", category: "functional", priority: "high", owner: "", preconditions: [], steps: [], tags: [],
    status: "ready", source: "manual", version: 1, requirementKeys: [], createdAt: "", updatedAt: "", updatedBy: "", objective: "", testData: [], postconditions: [], riskKeys: [],
    executionType: "manual", estimateMinutes: null, automation: null, ...extra,
  }) as TestCase;

const item = (key: string, extra: Partial<CycleItem> = {}): CycleItem =>
  ({ caseId: `id-${key}`, status: "failed", note: "", defectKey: null, executedAt: null, executedBy: null, executedByName: null, ...extra }) as CycleItem;

const col = (name: string) => CASES_WORKBOOK_HEADERS.indexOf(name);

test("the header row holds the 23 names in order, on sheet Cases", () => {
  const sheet = casesWorkbookSheet([], []);
  assert.equal(sheet.name, "Cases");
  assert.equal(CASES_WORKBOOK_HEADERS.length, 23);
  assert.deepEqual(sheet.rows, [CASES_WORKBOOK_HEADERS]);
  assert.deepEqual(CASES_WORKBOOK_HEADERS.slice(0, 3), ["Key", "Title", "Folder"]);
  assert.deepEqual(CASES_WORKBOOK_HEADERS.slice(17), ["Estimate (min)", "Result", "Executed on", "Executed by", "Defect", "Note"]);
});

test("rows are sorted by key in code-unit order, from input in folder, key order", () => {
  const sheet = casesWorkbookSheet([kase("B-02", { folder: "A" }), kase("A-10", { folder: "B" }), kase("A-01", { folder: "C" }), kase("a-00", { folder: "D" })], []);
  assert.deepEqual(sheet.rows.slice(1).map((row) => row[0]), ["A-01", "A-10", "B-02", "a-00"]);
});

test("steps are numbered lines, list fields one item per line, no steps give empty cells", () => {
  const rich = kase("A-01", {
    steps: [
      { number: 1, action: "Open", expected: "Page", data: "x" },
      { number: 2, action: "Save", expected: "Saved", data: "" },
    ],
    preconditions: ["p1", "p2"], testData: ["d1", "d2"], postconditions: ["q1", "q2"], tags: ["t1", "t2"], requirementKeys: ["R-1", "R-2"], riskKeys: ["K-1", "K-2"],
  });
  const [row, bare] = casesWorkbookSheet([rich, kase("A-02")], []).rows.slice(1);
  assert.equal(row![col("Steps")], "1. Open\n2. Save");
  assert.equal(row![col("Expected results")], "1. Page\n2. Saved");
  for (const [name, text] of [["Preconditions", "p1\np2"], ["Test data", "d1\nd2"], ["Postconditions", "q1\nq2"], ["Tags", "t1\nt2"], ["Requirements", "R-1\nR-2"], ["Risks", "K-1\nK-2"]] as const) {
    assert.equal(row![col(name)], text, name);
  }
  assert.equal(bare![col("Steps")], "");
  assert.equal(bare![col("Expected results")], "");
});

test("the estimate is a number, or empty when none", () => {
  const [a, b] = casesWorkbookSheet([kase("A-01", { estimateMinutes: 30 }), kase("A-02")], []).rows.slice(1);
  assert.equal(a![col("Estimate (min)")], 30);
  assert.equal(b![col("Estimate (min)")], "");
});

test("a cycle item fills the five result cells; a case outside the cycle gets five empty cells", () => {
  const items = [item("A-01", { status: "failed", executedAt: "2026-12-01T10:00:00.000Z", executedByName: "Ana", defectKey: "BUG-1", note: "broke" })];
  const [inside, outside] = casesWorkbookSheet([kase("A-01"), kase("A-10")], items).rows.slice(1);
  assert.deepEqual(inside!.slice(18), ["failed", "2026-12-01T10:00:00.000Z", "Ana", "BUG-1", "broke"]);
  assert.deepEqual(outside!.slice(18), ["", "", "", "", ""]);
  const [untested] = casesWorkbookSheet([kase("B-02")], [item("B-02", { status: "untested" })]).rows.slice(1);
  assert.deepEqual(untested!.slice(18), ["untested", "", "", "", ""]);
});

test("the executor name wins over the stored user; both null give empty", () => {
  const rows = casesWorkbookSheet([kase("A-01"), kase("A-02"), kase("A-03")], [
    item("A-01", { executedBy: "ana.l", executedByName: "Ana" }),
    item("A-02", { executedBy: "ben.k", executedByName: null }),
    item("A-03"),
  ]).rows.slice(1);
  assert.deepEqual(rows.map((row) => row[col("Executed by")]), ["Ana", "ben.k", ""]);
});

test("values that start with = + - @ come back unchanged", () => {
  const trigger = ["=1+1", "+cmd", "-2+3", "@SUM(A1)"];
  const rows = casesWorkbookSheet(trigger.map((value, i) => kase(`A-0${i}`, { title: value, owner: value })), trigger.map((value, i) => item(`A-0${i}`, { note: value }))).rows.slice(1);
  assert.deepEqual(rows.map((row) => row[col("Title")]), trigger);
  assert.deepEqual(rows.map((row) => row[col("Owner")]), trigger);
  assert.deepEqual(rows.map((row) => row[col("Note")]), trigger);
});
