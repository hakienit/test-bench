// TB-055 slice a, mapping half (criteria 11-19 and 44-48, plus the cached-value warnings of 22): `previewWorkbook` over hand-built
// `WorkbookRead` objects, so no file or worker is involved. The reader half is in packages/cases/src/tb055a-workbook-read.test.ts.
// `warnings[].column` is the 0-based sheet column, the same numbering as `columns` (contract section 4).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkWorkbookMapping, createCase, createProject, createRequirement, openDb, prepareDataDir, previewWorkbook, type Db } from "./index.ts";

interface Read {
  sheets: string[];
  header: string[] | null;
  columns: number[];
  rows: Array<{ row: number; cells: string[] }>;
  warnings: Array<{ row: number; column: number; code: "no-cached-value" | "cached-error" }>;
}
type Mapping = Record<string, string>;

const STEPS = { stepAction: "Steps", stepExpected: "Expected" };
const BASE: Mapping = { key: "Key", title: "Title", ...STEPS };

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb055a-map-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  const project = createProject(db, { name: "P" });
  return { base, db, project, done: () => rm(base, { recursive: true, force: true }) };
}

/** A read of every header column: row N of `rows` is sheet row N + first. */
function read(header: string[], rows: Array<Record<string, string> | string[]>, options: { first?: number; warnings?: Read["warnings"] } = {}): Read {
  const first = options.first ?? 2;
  return {
    sheets: ["Cases"],
    header,
    columns: header.map((_, index) => index).filter((index) => header[index]!.trim() !== ""),
    rows: rows.map((value, index) => ({ row: first + index, cells: Array.isArray(value) ? value : header.map((name) => value[name] ?? "") })),
    warnings: options.warnings ?? [],
  };
}

const source = (mapping: Mapping, over: Record<string, unknown> = {}) => ({
  path: "/tmp/a.xlsx",
  fileName: "a.xlsx",
  sheet: "Cases",
  headerRow: 1,
  layout: "one-cell" as "one-cell" | "row-per-step",
  mapping,
  values: {} as Record<string, Record<string, string>>,
  updatedAt: "2026-12-05T00:00:00.000Z",
  ...over,
});

type Row = { row: number | null; key: string; title: string; class: string; differs: string[]; errors: Array<{ row: number; key: string; field: string; code: string; value?: string }>; warnings: Array<{ row: number; key: string; field: string; code: string }> };
type Result = { sheet: string; counts: Record<string, number>; rows: Row[]; record: { mapped: string[]; rows: Array<{ key: string; row: number; class: string; hash: string | null; caseId: string | null; input: Record<string, any> | null }> } };

function run(db: Db, projectId: string, mapping: Mapping, data: Read, over: Record<string, unknown> = {}): Result {
  return previewWorkbook(db, projectId, source(mapping, over) as never, data as never) as unknown as Result;
}
const issues = (row: Row) => row.errors.map((error) => `${error.field}/${error.code}`);
const classes = (result: Result) => result.rows.map((row) => `${row.key}:${row.class}`);
const rejects = (action: () => unknown, field: string, code: string, detail?: string) =>
  assert.throws(action, (error: any) => {
    assert.equal(error.field, field);
    assert.equal(error.code, code);
    if (detail !== undefined) assert.equal(String(error.detail).trim().toLowerCase(), detail.toLowerCase(), "the error names the header");
    return true;
  });

const HEADER = ["Key", "Title", "Steps", "Expected"];

test("AC30: counts carry all seven classes; 055a fills new, unchanged, key-exists and invalid and leaves the rest at 0", async () => {
  const { db, project, done } = await setup();
  try {
    createCase(db, project.id, { key: "EXIST-1", title: "Same", steps: [{ action: "a", expected: "b" }] });
    createCase(db, project.id, { key: "EXIST-2", title: "Old title", steps: [{ action: "a", expected: "b" }] });
    const result = run(db, project.id, BASE, read(HEADER, [
      { Key: "NEW-1", Title: "T", Steps: "a", Expected: "b" },
      { Key: "EXIST-1", Title: "Same", Steps: "a", Expected: "b" },
      { Key: "EXIST-2", Title: "New title", Steps: "a", Expected: "b" },
      { Key: "bad key", Title: "T", Steps: "a", Expected: "b" },
    ]));
    assert.deepEqual(result.counts, { new: 1, changed: 0, unchanged: 1, invalid: 1, "edited-here": 0, "key-exists": 1, missing: 0 });
    assert.deepEqual(result.rows.map((row) => row.class), ["new", "unchanged", "key-exists", "invalid"]);
    assert.equal(result.sheet, "Cases");
  } finally {
    await done();
  }
});

test("AC31: a preview writes no case, version, requirement link or requirement", async () => {
  const { db, project, done } = await setup();
  try {
    createRequirement(db, project.id, { key: "REQ-1", title: "R" });
    createCase(db, project.id, { key: "EXIST-1", title: "Old", steps: [] });
    const counts = () =>
      JSON.stringify(["cases", "case_versions", "case_requirements", "requirements", "audit_log"].map((table) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n));
    const before = counts();
    const result = run(db, project.id, { ...BASE, requirementKeys: "Reqs" }, read([...HEADER, "Reqs"], [
      { Key: "NEW-1", Title: "T", Reqs: "REQ-1" },
      { Key: "EXIST-1", Title: "New", Reqs: "" },
      { Key: "NEW-2", Title: "T", Reqs: "NOPE-1" },
    ]));
    assert.deepEqual(classes(result), ["NEW-1:new", "EXIST-1:key-exists", "NEW-2:invalid"]);
    assert.equal(counts(), before);
  } finally {
    await done();
  }
});

test("AC11: two fields on one header give mapping-invalid naming it, before any column check", async () => {
  const { db, project, done } = await setup();
  try {
    const data = read(HEADER, [{ Key: "A-1", Title: "T" }]);
    rejects(() => run(db, project.id, { ...BASE, title: "Key" }, data), "mapping", "mapping-invalid", "Key");
    // The header key ignores case and surrounding spaces.
    rejects(() => run(db, project.id, { ...BASE, title: "  KEY " }, data), "mapping", "mapping-invalid", "key");
    // mapping-invalid wins over column-missing.
    rejects(() => run(db, project.id, { key: "Gone", title: "gone ", stepAction: "Steps", stepExpected: "Expected" }, data), "mapping", "mapping-invalid", "gone");
  } finally {
    await done();
  }
});

test("AC11: a mapped header that is not in the header row gives column-missing naming it (first field in field order)", async () => {
  const { db, project, done } = await setup();
  try {
    const data = read(["Key", "Name", "Steps", "Expected"], [{ Key: "A-1", Name: "T" }]);
    rejects(() => run(db, project.id, BASE, data), "mapping", "column-missing", "Title");
    rejects(() => run(db, project.id, { ...BASE, key: "Id" }, data), "mapping", "column-missing", "Id");
    // A blank-only header row (the sheet has no such row) misses every header.
    rejects(() => run(db, project.id, BASE, { ...data, header: [], columns: [] }), "mapping", "column-missing", "Key");
  } finally {
    await done();
  }
});

test("AC48: a mapped header that appears twice gives column-ambiguous naming it, in any case or spacing", async () => {
  const { db, project, done } = await setup();
  try {
    rejects(() => run(db, project.id, BASE, read(["Key", "Title", "Steps", "Expected", "Title"], [["A-1", "T", "s", "e", "T2"]])), "mapping", "column-ambiguous", "Title");
    rejects(() => run(db, project.id, BASE, read(["Key", "title", "Steps", "Expected", " TITLE "], [["A-1", "T", "s", "e", "T2"]])), "mapping", "column-ambiguous", "Title");
    // A duplicate header that nothing maps is harmless.
    const ok = run(db, project.id, BASE, read(["Key", "Title", "Steps", "Expected", "Notes", "Notes"], [["A-1", "T", "s", "e", "x", "y"]]));
    assert.equal(ok.rows[0]!.class, "new");
  } finally {
    await done();
  }
});

test("AC12: headers match ignoring case and surrounding spaces; a column inserted before the mapped ones changes nothing", async () => {
  const { db, project, done } = await setup();
  try {
    const plain = run(db, project.id, BASE, read(HEADER, [{ Key: "A-1", Title: "Login", Steps: "open", Expected: "page" }]));
    const spaced = run(db, project.id, { key: " key ", title: "TITLE", stepAction: "steps  ", stepExpected: "EXPECTED" }, read(["  KEY", "title ", " Steps", "expected"], [["A-1", "Login", "open", "page"]]));
    assert.equal(spaced.rows[0]!.class, "new");
    assert.deepEqual(spaced.record.rows[0]!.input, plain.record.rows[0]!.input);
    const inserted = run(db, project.id, BASE, read(["Extra", "Other", ...HEADER], [["x", "y", "A-1", "Login", "open", "page"]]));
    assert.equal(inserted.rows[0]!.class, "new");
    assert.deepEqual(inserted.record.rows[0]!.input, plain.record.rows[0]!.input);
    assert.equal(inserted.record.rows[0]!.hash, plain.record.rows[0]!.hash, "the hash does not depend on column positions");
  } finally {
    await done();
  }
});

test("AC13: a value map word, matched by lower case without spaces, gives the Test Bench value; a Test Bench value passes as it is", async () => {
  const { db, project, done } = await setup();
  try {
    const header = [...HEADER, "Priority", "Category", "Status"];
    const mapping = { ...BASE, priority: "Priority", category: "Category", status: "Status" };
    const values = { priority: { P1: "high", "P 2": "low" }, category: { Auth: "authentication" }, status: { "Pass-ready": "ready" } };
    const result = run(db, project.id, mapping, read(header, [
      { Key: "A-1", Title: "t", Priority: "p1", Category: " AUTH ", Status: "pass-ready" },
      { Key: "A-2", Title: "t", Priority: " P2 ", Category: "Security", Status: "Draft" },
      { Key: "A-3", Title: "t", Priority: " HIGH ", Category: "Visual", Status: "READY" },
    ]), { values });
    assert.deepEqual(classes(result), ["A-1:new", "A-2:new", "A-3:new"]);
    const input = result.record.rows.map((row) => row.input!);
    assert.deepEqual(input.map((value) => [value.priority, value.category, value.status]), [
      ["high", "authentication", "ready"],
      ["low", "security", "draft"],
      ["high", "visual", "ready"],
    ]);
  } finally {
    await done();
  }
});

test("AC13: a word in the value map beats a Test Bench value of the same spelling", async () => {
  const { db, project, done } = await setup();
  try {
    const result = run(db, project.id, { ...BASE, priority: "Priority" }, read([...HEADER, "Priority"], [{ Key: "A-1", Title: "t", Priority: "High" }]), { values: { priority: { high: "low" } } });
    assert.equal(result.record.rows[0]!.input!.priority, "low");
  } finally {
    await done();
  }
});

test("AC13: an unmapped value that is no Test Bench value makes only that row invalid with value-unmapped, the field and the value", async () => {
  const { db, project, done } = await setup();
  try {
    const header = [...HEADER, "Priority", "Status", "Category"];
    const mapping = { ...BASE, priority: "Priority", status: "Status", category: "Category" };
    const long = "x".repeat(250);
    const result = run(db, project.id, mapping, read(header, [
      { Key: "A-1", Title: "t", Priority: "P1" },
      { Key: "A-2", Title: "t", Priority: "high" },
      { Key: "A-3", Title: "t", Status: "Pass-ready" },
      { Key: "A-4", Title: "t", Category: long },
    ]));
    assert.deepEqual(classes(result), ["A-1:invalid", "A-2:new", "A-3:invalid", "A-4:invalid"]);
    assert.deepEqual(result.rows[0]!.errors, [{ row: 2, key: "A-1", field: "priority", code: "value-unmapped", value: "P1" }]);
    assert.deepEqual(result.rows[2]!.errors, [{ row: 4, key: "A-3", field: "status", code: "value-unmapped", value: "Pass-ready" }]);
    assert.equal(result.rows[3]!.errors[0]!.value, "x".repeat(200), "the value is cut to 200 characters");
    assert.deepEqual(result.counts.invalid, 3);
    assert.deepEqual(result.record.rows[0]!.hash, null, "an invalid row has no hash");
  } finally {
    await done();
  }
});

test("AC14: a blank category, priority and status cell leaves the cases API defaults", async () => {
  const { db, project, done } = await setup();
  try {
    const header = [...HEADER, "Priority", "Status", "Category"];
    const result = run(db, project.id, { ...BASE, priority: "Priority", status: "Status", category: "Category" }, read(header, [
      { Key: "A-1", Title: "t" },
      { Key: "A-2", Title: "t", Priority: "   ", Status: " ", Category: "  " },
    ]));
    for (const row of result.record.rows) {
      assert.equal(row.class, "new");
      assert.deepEqual([row.input!.priority, row.input!.status, row.input!.category], ["medium", "ready", "functional"]);
    }
  } finally {
    await done();
  }
});

test("AC15: steps in one cell, several lines: line N of each cell is step N, numbering and dashes removed, blank lines dropped", async () => {
  const { db, project, done } = await setup();
  try {
    const result = run(db, project.id, BASE, read(HEADER, [
      { Key: "A-1", Title: "t", Steps: "1. Open the page\n2) Enter the name\n- Press Save", Expected: "The page opens\n\n  Name accepted \n\nSaved" },
      { Key: "A-2", Title: "t", Steps: "10. Ten\r\n11.  Eleven", Expected: "x\r\ny" },
    ]));
    assert.deepEqual(classes(result), ["A-1:new", "A-2:new"]);
    const steps = (index: number) => (result.record.rows[index]!.input!.steps as Array<{ action: string; expected: string }>).map(({ action, expected }) => [action, expected]);
    assert.deepEqual(steps(0), [["Open the page", "The page opens"], ["Enter the name", "Name accepted"], ["Press Save", "Saved"]]);
    assert.deepEqual(steps(1), [["Ten", "x"], ["Eleven", "y"]]);
  } finally {
    await done();
  }
});

test("AC15: only the mapped step cells make steps; with neither mapped the input holds no steps", async () => {
  const { db, project, done } = await setup();
  try {
    const result = run(db, project.id, { key: "Key", title: "Title" }, read(HEADER, [{ Key: "A-1", Title: "t", Steps: "a", Expected: "b" }]));
    assert.equal(result.rows[0]!.class, "new");
    assert.deepEqual(result.record.rows[0]!.input!.steps, []);
  } finally {
    await done();
  }
});

test("AC16: different line counts give steps-mismatch on that row only; empty lines are dropped before counting", async () => {
  const { db, project, done } = await setup();
  try {
    const result = run(db, project.id, BASE, read(HEADER, [
      { Key: "A-1", Title: "t", Steps: "a\nb\nc", Expected: "x\ny" },
      { Key: "A-2", Title: "t", Steps: "a\n\nb", Expected: "x\ny" },
      { Key: "A-3", Title: "t", Steps: "a", Expected: "" },
      { Key: "A-4", Title: "t", Steps: "", Expected: "" },
    ]));
    assert.deepEqual(classes(result), ["A-1:invalid", "A-2:new", "A-3:invalid", "A-4:new"]);
    assert.deepEqual(issues(result.rows[0]!), ["steps/steps-mismatch"]);
    assert.deepEqual(issues(result.rows[2]!), ["steps/steps-mismatch"]);
  } finally {
    await done();
  }
});

const PER_STEP = { layout: "row-per-step" as const };

test("AC17: one row per step: a repeated key or a blank key continues the case; one step per row in sheet order", async () => {
  const { db, project, done } = await setup();
  try {
    const result = run(db, project.id, BASE, read(HEADER, [
      { Key: "A-1", Title: "First", Steps: "s1", Expected: "e1" },
      { Key: "", Title: "", Steps: "s2", Expected: "e2" },
      { Key: "A-1", Title: "", Steps: "s3", Expected: "e3" },
      { Key: "B-1", Title: "Second", Steps: "t1", Expected: "f1" },
      { Key: " ", Title: "", Steps: "", Expected: "" },
      { Key: "", Title: "", Steps: "t2", Expected: "f2" },
    ]), PER_STEP);
    assert.deepEqual(classes(result), ["A-1:new", "B-1:new"]);
    assert.equal(result.rows[0]!.row, 2, "a group's row is its first row");
    assert.equal(result.rows[1]!.row, 5);
    const steps = (index: number) => (result.record.rows[index]!.input!.steps as Array<{ action: string; expected: string }>).map(({ action, expected }) => `${action}/${expected}`);
    assert.deepEqual(steps(0), ["s1/e1", "s2/e2", "s3/e3"]);
    assert.deepEqual(steps(1), ["t1/f1", "t2/f2"], "a row with both step cells blank adds no step");
  } finally {
    await done();
  }
});

test("AC45: one row per step: a blank key before any group is key-missing on that row", async () => {
  const { db, project, done } = await setup();
  try {
    const result = run(db, project.id, BASE, read(HEADER, [
      { Key: "", Title: "Orphan", Steps: "s", Expected: "e" },
      { Key: "A-1", Title: "t", Steps: "s", Expected: "e" },
    ]), PER_STEP);
    assert.deepEqual(classes(result), [":invalid", "A-1:new"]);
    assert.deepEqual(issues(result.rows[0]!), ["key/key-missing"]);
    assert.equal(result.rows[0]!.row, 2);
  } finally {
    await done();
  }
});

test("AC18: one row per step: a differing case-level cell on a later row is group-conflict naming the field; blank or equal is ignored", async () => {
  const { db, project, done } = await setup();
  try {
    const header = [...HEADER, "Priority"];
    const mapping = { ...BASE, priority: "Priority" };
    const result = run(db, project.id, mapping, read(header, [
      { Key: "A-1", Title: "Same", Steps: "s1", Expected: "e1", Priority: "high" },
      { Key: "", Title: "Same", Steps: "s2", Expected: "e2", Priority: "" },
      { Key: "B-1", Title: "First", Steps: "s1", Expected: "e1", Priority: "high" },
      { Key: "", Title: "Other title", Steps: "s2", Expected: "e2", Priority: "" },
      { Key: "C-1", Title: "t", Steps: "s1", Expected: "e1", Priority: "high" },
      { Key: "C-1", Title: "", Steps: "s2", Expected: "e2", Priority: "low" },
      { Key: "D-1", Title: "t", Steps: "s1", Expected: "e1", Priority: "high" },
    ]), PER_STEP);
    assert.deepEqual(classes(result), ["A-1:new", "B-1:invalid", "C-1:invalid", "D-1:new"]);
    assert.deepEqual(issues(result.rows[1]!), ["title/group-conflict"]);
    assert.deepEqual(issues(result.rows[2]!), ["priority/group-conflict"]);
    assert.equal(result.rows[1]!.title, "First", "the title is the first row's");
  } finally {
    await done();
  }
});

test("AC19: 101 steps give steps/invalid and a step text of 2,001 characters gives steps/too-long, in both layouts", async () => {
  const { db, project, done } = await setup();
  try {
    const lines = (count: number) => Array.from({ length: count }, (_, index) => "step " + index).join("\n");
    const one = run(db, project.id, BASE, read(HEADER, [
      { Key: "A-1", Title: "t", Steps: lines(100), Expected: lines(100) },
      { Key: "A-2", Title: "t", Steps: lines(101), Expected: lines(101) },
      { Key: "A-3", Title: "t", Steps: "x".repeat(2001), Expected: "e" },
      { Key: "A-4", Title: "t", Steps: "x".repeat(2000), Expected: "e" },
      { Key: "A-5", Title: "t", Steps: "a", Expected: "x".repeat(2001) },
    ]));
    assert.deepEqual(classes(one), ["A-1:new", "A-2:invalid", "A-3:invalid", "A-4:new", "A-5:invalid"]);
    assert.deepEqual(issues(one.rows[1]!), ["steps/invalid"]);
    assert.deepEqual(issues(one.rows[2]!), ["steps/too-long"]);
    assert.deepEqual(issues(one.rows[4]!), ["steps/too-long"]);

    const many = (count: number) => Array.from({ length: count }, (_, index) => ({ Key: index === 0 ? "B-1" : "", Title: index === 0 ? "t" : "", Steps: "s" + index, Expected: "e" + index }));
    const per = run(db, project.id, BASE, read(HEADER, many(101)), PER_STEP);
    assert.deepEqual(issues(per.rows[0]!), ["steps/invalid"]);
    assert.equal(run(db, project.id, BASE, read(HEADER, many(100)), PER_STEP).rows[0]!.class, "new");
    const longStep = run(db, project.id, BASE, read(HEADER, [{ Key: "C-1", Title: "t", Steps: "x".repeat(2001), Expected: "e" }]), PER_STEP);
    assert.deepEqual(issues(longStep.rows[0]!), ["steps/too-long"]);
  } finally {
    await done();
  }
});

test("AC19: another field above its limit gives its own field and too-long (title 301, folder 121)", async () => {
  const { db, project, done } = await setup();
  try {
    const result = run(db, project.id, { ...BASE, folder: "Folder" }, read([...HEADER, "Folder"], [
      { Key: "A-1", Title: "t".repeat(301) },
      { Key: "A-2", Title: "t", Folder: "f".repeat(121) },
      { Key: "A-3", Title: "t".repeat(300), Folder: "f".repeat(120) },
    ]));
    assert.deepEqual(classes(result), ["A-1:invalid", "A-2:invalid", "A-3:new"]);
    assert.deepEqual(issues(result.rows[0]!), ["title/too-long"]);
    assert.deepEqual(issues(result.rows[1]!), ["folder/too-long"]);
    assert.ok(result.rows[0]!.title.length <= 300, "the listed title is cut to 300 characters");
  } finally {
    await done();
  }
});

test("AC44: every row of a duplicated key is invalid with key-duplicate; other rows apply (one-cell)", async () => {
  const { db, project, done } = await setup();
  try {
    const result = run(db, project.id, BASE, read(HEADER, [
      { Key: "A-1", Title: "t1" },
      { Key: "B-1", Title: "t2" },
      { Key: "A-1", Title: "t3" },
      { Key: "A-1", Title: "t4" },
    ]));
    assert.deepEqual(classes(result), ["A-1:invalid", "B-1:new", "A-1:invalid", "A-1:invalid"]);
    for (const index of [0, 2, 3]) assert.deepEqual(issues(result.rows[index]!), ["key/key-duplicate"]);
    assert.deepEqual(result.rows.map((row) => row.row), [2, 3, 4, 5]);
  } finally {
    await done();
  }
});

test("AC44: one row per step: the same key in separate groups is key-duplicate for each group; consecutive rows are one group", async () => {
  const { db, project, done } = await setup();
  try {
    const result = run(db, project.id, BASE, read(HEADER, [
      { Key: "A-1", Title: "t", Steps: "s", Expected: "e" },
      { Key: "A-1", Title: "t", Steps: "s2", Expected: "e2" },
      { Key: "B-1", Title: "t", Steps: "s", Expected: "e" },
      { Key: "A-1", Title: "t", Steps: "s", Expected: "e" },
    ]), PER_STEP);
    assert.deepEqual(classes(result), ["A-1:invalid", "B-1:new", "A-1:invalid"]);
    assert.deepEqual(issues(result.rows[0]!), ["key/key-duplicate"]);
    assert.deepEqual(issues(result.rows[2]!), ["key/key-duplicate"]);
    assert.deepEqual(result.rows.map((row) => row.row), [2, 4, 5]);
  } finally {
    await done();
  }
});

test("AC45: one-cell: a blank key with other cells filled is key-missing; an invalid key is invalid-case-key; the key is trimmed", async () => {
  const { db, project, done } = await setup();
  try {
    const result = run(db, project.id, BASE, read(HEADER, [
      { Key: "", Title: "No key" },
      { Key: "  ", Title: "Spaces only" },
      { Key: "  A-1  ", Title: "Padded" },
      { Key: "lower-1", Title: "Bad" },
      // Only an unmapped cell is filled (plan section 12 point 5): still key-missing, never skipped.
      ["", "", "", ""],
    ]));
    assert.deepEqual(issues(result.rows[0]!), ["key/key-missing"]);
    assert.deepEqual(issues(result.rows[1]!), ["key/key-missing"]);
    assert.equal(result.rows[2]!.key, "A-1");
    assert.equal(result.rows[2]!.class, "new");
    assert.deepEqual(issues(result.rows[3]!), ["key/invalid-case-key"]);
    assert.equal(result.rows[4]!.class, "invalid");
    assert.deepEqual(issues(result.rows[4]!), ["key/key-missing"]);
  } finally {
    await done();
  }
});

test("AC46: tags, requirement keys and risk keys split on lines, commas and semicolons; the other lists on lines only", async () => {
  const { db, project, done } = await setup();
  try {
    for (const key of ["REQ-1", "REQ-2", "REQ-3"]) createRequirement(db, project.id, { key, title: key });
    const header = [...HEADER, "Tags", "Reqs", "Risks", "Pre", "Data", "Post"];
    const mapping = { ...BASE, tags: "Tags", requirementKeys: "Reqs", riskKeys: "Risks", preconditions: "Pre", testData: "Data", postconditions: "Post" };
    const result = run(db, project.id, mapping, read(header, [
      {
        Key: "A-1",
        Title: "t",
        Tags: " smoke, login;api\n\n  ui ,",
        Reqs: "REQ-1;REQ-2\nREQ-3, ",
        Risks: "R-1, R-2\n;R-3",
        Pre: "Logged out, cookies cleared\n\n  Second line ",
        Data: "user=a, pass=b\nnext",
        Post: "Session; closed\n \nDone",
      },
    ]));
    assert.equal(result.rows[0]!.class, "new", JSON.stringify(result.rows[0]!.errors));
    const input = result.record.rows[0]!.input!;
    assert.deepEqual(input.tags, ["smoke", "login", "api", "ui"]);
    assert.deepEqual([...input.requirementKeys].sort(), ["REQ-1", "REQ-2", "REQ-3"]);
    assert.deepEqual(input.riskKeys, ["R-1", "R-2", "R-3"]);
    assert.deepEqual(input.preconditions, ["Logged out, cookies cleared", "Second line"]);
    assert.deepEqual(input.testData, ["user=a, pass=b", "next"]);
    assert.deepEqual(input.postconditions, ["Session; closed", "Done"]);
  } finally {
    await done();
  }
});

test("AC47: execution type automated is automation-link-required; a requirement key that does not exist is unknown-requirement", async () => {
  const { db, project, done } = await setup();
  try {
    createRequirement(db, project.id, { key: "REQ-1", title: "R" });
    const header = [...HEADER, "Type", "Reqs"];
    const result = run(db, project.id, { ...BASE, executionType: "Type", requirementKeys: "Reqs" }, read(header, [
      { Key: "A-1", Title: "t", Type: "Automated" },
      { Key: "A-2", Title: "t", Reqs: "REQ-1, NOPE-9" },
      { Key: "A-3", Title: "t", Type: "Automation candidate", Reqs: "REQ-1" },
      { Key: "A-4", Title: "t", Type: "automation-candidate" },
      { Key: "A-5", Title: "t", Type: "" },
      { Key: "A-6", Title: "t", Type: "Sometimes" },
    ]));
    assert.deepEqual(classes(result), ["A-1:invalid", "A-2:invalid", "A-3:new", "A-4:new", "A-5:new", "A-6:invalid"]);
    assert.deepEqual(issues(result.rows[0]!), ["automation/automation-link-required"]);
    assert.deepEqual(issues(result.rows[1]!), ["requirementKeys/unknown-requirement"]);
    assert.deepEqual(issues(result.rows[5]!), ["executionType/invalid"]);
    assert.deepEqual(result.record.rows.slice(2, 5).map((row) => row.input!.executionType), ["automation_candidate", "automation_candidate", "manual"]);
  } finally {
    await done();
  }
});

test("AC54: an estimate cell of 30 or \"30\" is the number 30; blank is null; anything else is estimateMinutes/invalid", async () => {
  const { db, project, done } = await setup();
  try {
    const result = run(db, project.id, { ...BASE, estimateMinutes: "Est" }, read([...HEADER, "Est"], [
      { Key: "A-1", Title: "t", Est: "30" },
      { Key: "A-2", Title: "t", Est: "" },
      { Key: "A-3", Title: "t", Est: "abc" },
      { Key: "A-4", Title: "t", Est: "0" },
      { Key: "A-5", Title: "t", Est: "1441" },
      { Key: "A-6", Title: "t", Est: "1440" },
      { Key: "A-7", Title: "t", Est: "2.5" },
    ]));
    assert.deepEqual(classes(result), ["A-1:new", "A-2:new", "A-3:invalid", "A-4:invalid", "A-5:invalid", "A-6:new", "A-7:invalid"]);
    assert.equal(result.record.rows[0]!.input!.estimateMinutes, 30);
    assert.equal(result.record.rows[1]!.input!.estimateMinutes, null);
    for (const index of [2, 3, 4, 6]) assert.deepEqual(issues(result.rows[index]!), ["estimateMinutes/invalid"]);
  } finally {
    await done();
  }
});

test("AC22: a worker warning on a mapped column is listed with the field and the row stays valid; one on an unmapped column is dropped", async () => {
  const { db, project, done } = await setup();
  try {
    const header = ["Key", "Title", "Steps", "Expected", "Notes"];
    const result = run(db, project.id, BASE, read(header, [
      { Key: "A-1", Title: "", Steps: "s", Expected: "e" },
      { Key: "A-2", Title: "t", Steps: "s", Expected: "e", Notes: "" },
    ], { warnings: [{ row: 2, column: 1, code: "no-cached-value" }, { row: 3, column: 4, code: "cached-error" }, { row: 3, column: 1, code: "cached-error" }] }));
    // A-1 has no title (the formula had no value): the warning is listed beside the error the empty title causes.
    assert.deepEqual(result.rows[0]!.warnings, [{ row: 2, key: "A-1", field: "title", code: "no-cached-value" }]);
    assert.deepEqual(result.rows[1]!.warnings, [{ row: 3, key: "A-2", field: "title", code: "cached-error" }]);
    assert.equal(result.rows[1]!.class, "new", "a row with only a warning applies (the empty value)");
  } finally {
    await done();
  }
});

test("AC22: a warning on an optional mapped cell leaves the row valid with the empty value", async () => {
  const { db, project, done } = await setup();
  try {
    const header = [...HEADER, "Owner"];
    const result = run(db, project.id, { ...BASE, owner: "Owner" }, read(header, [{ Key: "A-1", Title: "t", Owner: "" }], { warnings: [{ row: 2, column: 4, code: "no-cached-value" }] }));
    assert.equal(result.rows[0]!.class, "new");
    assert.deepEqual(result.rows[0]!.errors, []);
    assert.deepEqual(result.rows[0]!.warnings, [{ row: 2, key: "A-1", field: "owner", code: "no-cached-value" }]);
    assert.equal(result.record.rows[0]!.input!.owner, "");
  } finally {
    await done();
  }
});

test("AC30: unchanged against key-exists: a differing mapped field is named in differs; unmapped fields and step data are not compared", async () => {
  const { db, project, done } = await setup();
  try {
    createRequirement(db, project.id, { key: "REQ-1", title: "R" });
    createRequirement(db, project.id, { key: "REQ-2", title: "R" });
    const full = { title: "Login", steps: [{ action: "open", expected: "page", data: "user=a" }], tags: ["a", "b"], owner: "Bob", requirementKeys: ["REQ-2", "REQ-1"], priority: "high" };
    createCase(db, project.id, { key: "SAME-1", ...full });
    createCase(db, project.id, { key: "TITLE-1", ...full });
    createCase(db, project.id, { key: "STEP-1", ...full });
    createCase(db, project.id, { key: "TAGS-1", ...full });
    createCase(db, project.id, { key: "PRIO-1", ...full });
    createCase(db, project.id, { key: "REQS-1", ...full });
    const header = [...HEADER, "Tags", "Reqs", "Priority"];
    const mapping = { ...BASE, tags: "Tags", requirementKeys: "Reqs", priority: "Priority" };
    const same = { Title: "Login", Steps: "open", Expected: "page", Tags: "a, b", Reqs: "REQ-1; REQ-2", Priority: "High" };
    const result = run(db, project.id, mapping, read(header, [
      { ...same, Key: "SAME-1" },
      { ...same, Key: "TITLE-1", Title: "Login 2" },
      { ...same, Key: "STEP-1", Expected: "other page" },
      { ...same, Key: "TAGS-1", Tags: "b, a" },
      { ...same, Key: "PRIO-1", Priority: "" },
      { ...same, Key: "REQS-1", Reqs: "REQ-1" },
    ]), { values: {} });
    assert.deepEqual(classes(result), ["SAME-1:unchanged", "TITLE-1:key-exists", "STEP-1:key-exists", "TAGS-1:key-exists", "PRIO-1:key-exists", "REQS-1:key-exists"]);
    assert.deepEqual(result.rows.map((row) => row.differs), [[], ["title"], ["steps"], ["tags"], ["priority"], ["requirementKeys"]]);
    assert.ok(result.record.rows[1]!.caseId, "a key-exists row names its case in the record");
    assert.equal(result.record.rows[0]!.caseId !== null, true);
    // Owner is not mapped, so the case's owner "Bob" is not compared.
    assert.equal(result.rows[0]!.class, "unchanged");
  } finally {
    await done();
  }
});

test("AC30: blank category compares as the default; a case with another category is key-exists differing in category", async () => {
  const { db, project, done } = await setup();
  try {
    createCase(db, project.id, { key: "A-1", title: "t", category: "security" });
    createCase(db, project.id, { key: "A-2", title: "t" });
    const result = run(db, project.id, { key: "Key", title: "Title", category: "Category" }, read(["Key", "Title", "Category"], [
      { Key: "A-1", Title: "t", Category: "" },
      { Key: "A-2", Title: "t", Category: "" },
    ]));
    assert.deepEqual(classes(result), ["A-1:key-exists", "A-2:unchanged"]);
    assert.deepEqual(result.rows[0]!.differs, ["category"]);
  } finally {
    await done();
  }
});

test("AC30: the hash is SHA-256 hex, null for an invalid row, and follows the mapped content only", async () => {
  const { db, project, done } = await setup();
  try {
    const result = run(db, project.id, BASE, read(HEADER, [
      { Key: "A-1", Title: "t", Steps: "a", Expected: "b" },
      { Key: "A-2", Title: "t", Steps: "a", Expected: "b" },
      { Key: "A-3", Title: "t", Steps: "a", Expected: "c" },
      { Key: "bad", Title: "t" },
    ]));
    const hashes = result.record.rows.map((row) => row.hash);
    assert.match(hashes[0]!, /^[0-9a-f]{64}$/);
    assert.notEqual(hashes[0], hashes[1], "the key is part of the hash");
    assert.notEqual(hashes[1], hashes[2]);
    assert.equal(hashes[3], null);
    const again = run(db, project.id, BASE, read(HEADER, [{ Key: "A-1", Title: "t", Steps: "a", Expected: "b" }], { first: 9 }));
    assert.equal(again.record.rows[0]!.hash, hashes[0], "the sheet row number is not part of the hash");
  } finally {
    await done();
  }
});

test("AC30: rows keep sheet order and the record lists the mapped fields", async () => {
  const { db, project, done } = await setup();
  try {
    const result = run(db, project.id, BASE, read(HEADER, [
      { Key: "Z-1", Title: "t" },
      { Key: "A-1", Title: "t" },
      { Key: "M-1", Title: "t" },
    ]));
    assert.deepEqual(result.rows.map((row) => row.key), ["Z-1", "A-1", "M-1"]);
    assert.deepEqual(result.record.rows.map((row) => row.row), [2, 3, 4]);
    assert.ok(result.record.mapped.includes("title"));
    assert.ok(!result.record.mapped.includes("key"), "the key identifies the case and is not compared");
    assert.ok(result.record.mapped.includes("steps"), "stepAction and stepExpected count as steps");
  } finally {
    await done();
  }
});

test("AC10: only key and title are required, and the two step fields come as a pair (mapping-incomplete with the field in detail); other fields may stay unmapped", () => {
  const check = (mapping: Record<string, string>) => checkWorkbookMapping({ sheet: "Cases", mapping });
  rejects(() => check({ title: "Title" }), "mapping", "mapping-incomplete", "key");
  rejects(() => check({ key: "Key" }), "mapping", "mapping-incomplete", "title");
  rejects(() => check({ key: "Key", title: "Title", stepAction: "Steps" }), "mapping", "mapping-incomplete", "stepExpected");
  rejects(() => check({ key: "Key", title: "Title", stepExpected: "Expected" }), "mapping", "mapping-incomplete", "stepAction");
  // A blank header is not a header (contract: invalid {mapping}), so it is not "unmapped" either.
  rejects(() => check({ key: " ", title: "Title" }), "mapping", "invalid");
  assert.deepEqual(check({ key: "Key", title: "Title" }).mapping, { key: "Key", title: "Title" });
  const full = check({ key: "Key", title: "Title", stepAction: "Steps", stepExpected: "Expected" });
  assert.equal(full.headerRow, 1);
  assert.equal(full.layout, "one-cell");
});

// ---- code review round: header line breaks, sheet names with spaces, step markers, null settings ----

test("review: a header with a line break and non-ASCII text is accepted as a mapping, and matches the file's header ignoring case and surrounding whitespace", async () => {
  const header = "Test case\n(Tiêu đề)";
  const saved = checkWorkbookMapping({ sheet: "Cases", mapping: { key: "Key", title: header } });
  assert.equal(saved.mapping.title, header, "stored as given");
  const { db, project, done } = await setup();
  try {
    createCase(db, project.id, { key: "R-2", title: "Pay" });
    const data = read(["Key", "  TEST CASE\n(TIÊU ĐỀ)  "], [{ Key: "R-1", "  TEST CASE\n(TIÊU ĐỀ)  ": "Sign in" }, { Key: "R-2", "  TEST CASE\n(TIÊU ĐỀ)  ": "Pay" }]);
    assert.deepEqual(classes(run(db, project.id, { key: "Key", title: header }, data)), ["R-1:new", "R-2:unchanged"]);
    // The same header in two cases is still one header: two fields on it are mapping-invalid.
    rejects(() => run(db, project.id, { key: "Key", title: header, owner: header.toUpperCase() }, data), "mapping", "mapping-invalid");
  } finally {
    await done();
  }
});

test("review: a header with a C0 control character (other than tab, line feed and carriage return) is still refused with mapping/invalid", () => {
  for (const control of ["\u0001", "\u0000", "\u0008", "\u001f", "\u007f"]) rejects(() => checkWorkbookMapping({ sheet: "Cases", mapping: { key: "Key", title: `Test${control}case` } }), "mapping", "invalid");
  assert.equal(checkWorkbookMapping({ sheet: "Cases", mapping: { key: "Key", title: "Test\tcase" } }).mapping.title, "Test\tcase", "a tab is allowed");
});

test("review: a sheet name keeps its trailing space; a sheet name of only spaces and an empty one are refused", () => {
  assert.equal(checkWorkbookMapping({ sheet: "Cases ", mapping: { key: "Key", title: "Title" } }).sheet, "Cases ");
  assert.equal(checkWorkbookMapping({ sheet: " Cases", mapping: { key: "Key", title: "Title" } }).sheet, " Cases");
  for (const sheet of ["   ", "", "\t"]) rejects(() => checkWorkbookMapping({ sheet, mapping: { key: "Key", title: "Title" } }), "sheet", "invalid");
});

test("review: step lines keep a leading decimal or negative number (1.5 kg of flour, -5 °C) and lose the markers 1., 2) and -", async () => {
  const { db, project, done } = await setup();
  try {
    const result = run(db, project.id, BASE, read(HEADER, [
      {
        Key: "S-1",
        Title: "t",
        Steps: "1. Open app\n2) Click\n- Tap\n1.5 kg of flour\n-5 °C\n3.14 is pi\n-  Wait",
        Expected: "e1\ne2\ne3\ne4\ne5\ne6\ne7",
      },
    ]));
    assert.deepEqual(classes(result), ["S-1:new"]);
    const steps = (result.record.rows[0]!.input!.steps as Array<{ action: string }>).map((step) => step.action);
    assert.deepEqual(steps, ["Open app", "Click", "Tap", "1.5 kg of flour", "-5 °C", "3.14 is pi", "Wait"]);
    // The expected-result cell follows the same rule.
    const expected = run(db, project.id, BASE, read(HEADER, [{ Key: "S-2", Title: "t", Steps: "a\nb", Expected: "1.5 litres\n-5 °C" }]));
    assert.deepEqual((expected.record.rows[0]!.input!.steps as Array<{ expected: string }>).map((step) => step.expected), ["1.5 litres", "-5 °C"]);
  } finally {
    await done();
  }
});

test("review: headerRow null and layout null are refused with invalid (an absent value takes the default)", () => {
  const mapping = { key: "Key", title: "Title" };
  rejects(() => checkWorkbookMapping({ sheet: "Cases", headerRow: null, mapping }), "headerRow", "invalid");
  rejects(() => checkWorkbookMapping({ sheet: "Cases", layout: null, mapping }), "layout", "invalid");
  const defaults = checkWorkbookMapping({ sheet: "Cases", mapping });
  assert.deepEqual([defaults.headerRow, defaults.layout], [1, "one-cell"]);
});
