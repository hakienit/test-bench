import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyWorkbookPreview,
  checkWorkbookMapping,
  createCase,
  createProject,
  createRequirement,
  type Db,
  deleteCase,
  deleteWorkbookSource,
  deleteProject,
  getCase,
  getWorkbookSource,
  InputError,
  listCases,
  type MappingField,
  openDb,
  prepareDataDir,
  previewWorkbook,
  setMeta,
  setWorkbookMapping,
  setWorkbookPath,
  updateCase,
  type WorkbookRead,
  WorkbookError,
  type WorkbookSource,
} from "./index.ts";

// TB-055a (ADR 0072): the source row, the mapping body checks and the pure mapping and classification of a read.

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-workbook-core-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  const project = createProject(db, { name: "Shop" });
  return { db, project, close: () => (db.close(), rm(base, { recursive: true, force: true })) };
}

const MAPPING: Partial<Record<MappingField, string>> = {
  key: "ID",
  title: "Title",
  priority: "Prio",
  status: "State",
  stepAction: "Steps",
  stepExpected: "Expected",
  tags: "Tags",
  preconditions: "Pre",
  estimateMinutes: "Minutes",
};

const source = (over: Partial<WorkbookSource> = {}): WorkbookSource => ({
  path: "/x/team.xlsx",
  fileName: "team.xlsx",
  sheet: "Cases",
  headerRow: 1,
  layout: "one-cell",
  mapping: MAPPING,
  values: {},
  updatedAt: "",
  ...over,
});

/** A read whose columns are the mapped headers in `header` order: a row is an object by column name. */
function read(rows: Array<Record<string, string>>, header = Object.values(MAPPING) as string[], extra: Partial<WorkbookRead> = {}): WorkbookRead {
  return {
    sheets: ["Cases"],
    header,
    columns: header.map((_, index) => index),
    rows: rows.map((row, index) => ({ row: index + 2, cells: header.map((name) => row[name] ?? "") })),
    warnings: [],
    ...extra,
  };
}

const row = (over: Record<string, string> = {}) => ({ ID: "A01", Title: "Login", ...over });

test("a source keeps its settings when the path changes, and goes with its project", async () => {
  const { db, project, close } = await setup();
  assert.equal(getWorkbookSource(db, project.id), null);
  const first = setWorkbookPath(db, project.id, "/x/team.xlsx");
  assert.equal(first.fileName, "team.xlsx");
  assert.equal(first.sheet, null);
  const checked = checkWorkbookMapping({ sheet: "Cases", headerRow: 2, layout: "row-per-step", mapping: MAPPING, values: { priority: { P1: "high" } } });
  setWorkbookMapping(db, project.id, checked);
  const moved = setWorkbookPath(db, project.id, "/y/other.xlsx");
  assert.equal(moved.path, "/y/other.xlsx");
  assert.deepEqual([moved.sheet, moved.headerRow, moved.layout, moved.values], ["Cases", 2, "row-per-step", { priority: { P1: "high" } }]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM workbook_sources").get()!.n, 1);
  deleteProject(db, project.id);
  assert.equal(db.prepare("SELECT count(*) AS n FROM workbook_sources").get()!.n, 0);
  await close();
});

test("a mapping without a source is workbook-not-set, and delete without one is fine", async () => {
  const { db, project, close } = await setup();
  assert.throws(() => setWorkbookMapping(db, project.id, checkWorkbookMapping({ sheet: "S", mapping: MAPPING })), (e) => e instanceof WorkbookError && e.code === "workbook-not-set" && e.field === "path");
  deleteWorkbookSource(db, project.id);
  assert.throws(() => getWorkbookSource(db, "00000000-0000-0000-0000-000000000000"), /project/);
  await close();
});

test("the mapping body is checked in the contract's order", () => {
  const bad = (body: Record<string, unknown>) => {
    try {
      checkWorkbookMapping(body);
    } catch (error) {
      return error instanceof WorkbookError ? [error.field, error.code, error.detail] : error instanceof InputError ? [error.field, error.code] : error;
    }
    return null;
  };
  const ok = { sheet: "S", mapping: MAPPING };
  assert.deepEqual(bad({ ...ok, sheet: "" }), ["sheet", "invalid"]);
  assert.deepEqual(bad({ ...ok, sheet: "x".repeat(256) }), ["sheet", "invalid"]);
  for (const headerRow of [0, 51, 1.5, "1"]) assert.deepEqual(bad({ ...ok, headerRow }), ["headerRow", "invalid"]);
  assert.deepEqual(bad({ ...ok, layout: "rows" }), ["layout", "invalid"]);
  assert.deepEqual(bad({ ...ok, mapping: [] }), ["mapping", "invalid"]);
  assert.deepEqual(bad({ ...ok, mapping: { ...MAPPING, nope: "X" } }), ["mapping", "invalid"]);
  assert.deepEqual(bad({ ...ok, mapping: { ...MAPPING, folder: " " } }), ["mapping", "invalid"]);
  assert.deepEqual(bad({ ...ok, mapping: { ...MAPPING, folder: "x".repeat(201) } }), ["mapping", "invalid"]);
  assert.deepEqual(bad({ ...ok, mapping: { title: "Title" } }), ["mapping", "mapping-incomplete", "key"]);
  assert.deepEqual(bad({ ...ok, mapping: { key: "ID" } }), ["mapping", "mapping-incomplete", "title"]);
  assert.deepEqual(bad({ ...ok, mapping: { key: "ID", title: "T", stepAction: "S" } }), ["mapping", "mapping-incomplete", "stepExpected"]);
  assert.deepEqual(bad({ ...ok, mapping: { key: "ID", title: "T", stepExpected: "S" } }), ["mapping", "mapping-incomplete", "stepAction"]);
  // incomplete comes before a bad value map
  assert.deepEqual(bad({ sheet: "S", mapping: { key: "ID" }, values: 1 }), ["mapping", "mapping-incomplete", "title"]);
  assert.deepEqual(bad({ ...ok, values: 1 }), ["values", "invalid"]);
  assert.deepEqual(bad({ ...ok, values: { colour: {} } }), ["values", "invalid"]);
  assert.deepEqual(bad({ ...ok, values: { priority: { P1: "urgent" } } }), ["values", "invalid"]);
  assert.deepEqual(bad({ ...ok, values: { priority: { "": "high" } } }), ["values", "invalid"]);
  assert.deepEqual(bad({ ...ok, values: { priority: Object.fromEntries(Array.from({ length: 101 }, (_, i) => ["w" + i, "high"])) } }), ["values", "invalid"]);
  assert.equal(bad({ ...ok, headerRow: 50, layout: "row-per-step", values: { priority: { P1: "high" } } }), null);
  // the sheet name is kept as sent; spaces only, controls and null values are refused
  assert.equal(checkWorkbookMapping({ sheet: "Cases ", mapping: { key: " ID ", title: "T" } }).sheet, "Cases ");
  assert.deepEqual(bad({ ...ok, sheet: "   " }), ["sheet", "invalid"]);
  assert.deepEqual(bad({ ...ok, sheet: "a\u0001b" }), ["sheet", "invalid"]);
  assert.deepEqual(bad({ ...ok, headerRow: null }), ["headerRow", "invalid"]);
  assert.deepEqual(bad({ ...ok, layout: null }), ["layout", "invalid"]);
  // a header or value word may hold a line break or a tab, not another control
  assert.equal(checkWorkbookMapping({ sheet: "S", mapping: { key: "ID", title: "Test\r\ncase\ttitle" } }).mapping.title, "Test\r\ncase\ttitle");
  assert.deepEqual(bad({ ...ok, mapping: { ...MAPPING, folder: "a\u0001b" } }), ["mapping", "invalid"]);
  assert.equal(bad({ ...ok, values: { priority: { "Very\nhigh": "high" } } }), null);
  assert.deepEqual(bad({ ...ok, values: { priority: { "a\u0000": "high" } } }), ["values", "invalid"]);
  assert.equal(checkWorkbookMapping({ sheet: "S", mapping: { key: " ID ", title: "T" } }).mapping.key, "ID");
});

test("the header row against the mapping: shared, absent and repeated headers", async () => {
  const { db, project, close } = await setup();
  const failure = (map: Partial<Record<MappingField, string>>, header: string[]) => {
    try {
      previewWorkbook(db, project.id, source({ mapping: map }), read([], header));
    } catch (error) {
      return error instanceof WorkbookError ? [error.code, error.detail] : error;
    }
    return null;
  };
  assert.deepEqual(failure({ key: "ID", title: " id " }, ["ID", "Title"]), ["mapping-invalid", " id "]);
  assert.deepEqual(failure({ key: "ID", title: "Name" }, ["ID", "Title"]), ["column-missing", "Name"]);
  assert.deepEqual(failure({ key: "ID", title: "Title" }, ["ID", "Title", " title"]), ["column-ambiguous", "Title"]);
  // checked in this order: shared before absent before repeated
  assert.deepEqual(failure({ key: "ID", title: "id", folder: "Nope" }, ["ID", "ID"]), ["mapping-invalid", "id"]);
  // then field by field in mapping order: key is repeated before title is found missing
  assert.deepEqual(failure({ key: "ID", title: "Nope" }, ["ID", "ID"]), ["column-ambiguous", "ID"]);
  assert.deepEqual(failure({ key: "ID", title: "Nope" }, ["ID", "X"]), ["column-missing", "Nope"]);
  assert.equal(failure({ key: "ID", title: "Title" }, ["id ", "TITLE"]), null);
  assert.deepEqual(failure({ key: "ID", title: "Title" }, []), ["column-missing", "ID"]);
  await close();
});

test("a column inserted before the mapped ones changes neither the classes nor the hash", async () => {
  const { db, project, close } = await setup();
  const plain = previewWorkbook(db, project.id, source(), read([row({ Prio: "high", Tags: "a, b" })]));
  const header = ["Notes", ...Object.values(MAPPING)] as string[];
  // the mapped columns now sit at sheet columns 1..n; the worker keeps them, `columns` says where
  const shifted = previewWorkbook(db, project.id, source(), {
    sheets: ["Cases"],
    header,
    columns: header.slice(1).map((_, index) => index + 1),
    rows: [{ row: 2, cells: (Object.values(MAPPING) as string[]).map((name) => ({ ID: "A01", Title: "Login", Prio: "high", Tags: "a, b" })[name as "ID"] ?? "") }],
    warnings: [],
  });
  assert.equal(plain.rows[0]!.class, "new");
  assert.equal(shifted.rows[0]!.class, "new");
  assert.equal(plain.record.rows[0]!.hash, shifted.record.rows[0]!.hash);
  assert.match(plain.record.rows[0]!.hash!, /^[0-9a-f]{64}$/);
  await close();
});

test("one-cell steps: numbering removed, line N of each is step N, a different count is steps-mismatch", async () => {
  const { db, project, close } = await setup();
  const result = previewWorkbook(
    db,
    project.id,
    source(),
    read([
      row({ Steps: "1. Open\n2) Type\n- Send\n\n", Expected: "Page\r\nField\r\nSent" }),
      row({ ID: "A02", Steps: "Open\nType", Expected: "Page" }),
      row({ ID: "A03" }),
    ]),
  );
  assert.deepEqual(result.record.rows[0]!.input!.steps, [
    { action: "Open", expected: "Page" },
    { action: "Type", expected: "Field" },
    { action: "Send", expected: "Sent" },
  ]);
  assert.deepEqual(result.rows[1]!.errors, [{ row: 3, key: "A02", field: "steps", code: "steps-mismatch" }]);
  assert.equal(result.rows[1]!.class, "invalid");
  assert.equal(result.rows[2]!.class, "new");
  assert.deepEqual(result.counts, { new: 2, changed: 0, unchanged: 0, invalid: 1, "edited-here": 0, "key-exists": 0, missing: 0 });
  await close();
});

test("row-per-step: groups by key, blank key continues, later conflicting case cells are group-conflict", async () => {
  const { db, project, close } = await setup();
  const result = previewWorkbook(
    db,
    project.id,
    source({ layout: "row-per-step" }),
    read([
      row({ Steps: "Open", Expected: "Page" }),
      { ID: "", Title: "", Steps: "Type", Expected: "Field" },
      { ID: "A01", Title: "Login", Steps: "Send", Expected: "Sent" },
      { ID: "B01", Title: "Logout", Prio: "high", Steps: "Click", Expected: "Out" },
      { ID: "", Title: "Other title", Prio: "", Steps: "Confirm", Expected: "Done" },
      { ID: "", Title: "", Prio: "", Steps: "", Expected: "" },
      { ID: "C01", Title: "Profile", Prio: "low", Steps: "x", Expected: "y" },
      { ID: "", Prio: "high", Steps: "z", Expected: "w" },
    ]),
  );
  assert.deepEqual(result.rows.map((r) => [r.row, r.key, r.class]), [[2, "A01", "new"], [5, "B01", "invalid"], [8, "C01", "invalid"]]);
  assert.deepEqual(result.record.rows[0]!.input!.steps, [
    { action: "Open", expected: "Page" },
    { action: "Type", expected: "Field" },
    { action: "Send", expected: "Sent" },
  ]);
  assert.deepEqual(result.rows[1]!.errors, [{ row: 5, key: "B01", field: "title", code: "group-conflict" }]);
  assert.deepEqual(result.rows[2]!.errors, [{ row: 8, key: "C01", field: "priority", code: "group-conflict" }]);
  await close();
});

test("row-per-step: a blank key before any group is key-missing on its own row; the same key in two groups is key-duplicate", async () => {
  const { db, project, close } = await setup();
  const result = previewWorkbook(
    db,
    project.id,
    source({ layout: "row-per-step" }),
    read([
      { ID: "", Title: "Orphan", Steps: "a", Expected: "b" },
      { ID: "", Title: "Orphan 2", Steps: "a", Expected: "b" },
      { ID: "A01", Title: "One", Steps: "a", Expected: "b" },
      { ID: "B01", Title: "Two", Steps: "a", Expected: "b" },
      { ID: "A01", Title: "One again", Steps: "a", Expected: "b" },
    ]),
  );
  assert.deepEqual(result.rows.map((r) => [r.row, r.key, r.class]), [[2, "", "invalid"], [3, "", "invalid"], [4, "A01", "invalid"], [5, "B01", "new"], [6, "A01", "invalid"]]);
  assert.deepEqual(result.rows[0]!.errors.map((e) => e.code), ["key-missing"]);
  assert.deepEqual(result.rows[2]!.errors.map((e) => e.code), ["key-duplicate"]);
  assert.deepEqual(result.rows[4]!.errors.map((e) => e.code), ["key-duplicate"]);
  await close();
});

test("one-cell: the same key twice is key-duplicate on both, a blank key is key-missing", async () => {
  const { db, project, close } = await setup();
  const result = previewWorkbook(db, project.id, source(), read([row(), row({ Title: "Again" }), { ID: "", Title: "No key" }, row({ ID: "A02" })]));
  assert.deepEqual(result.rows.map((r) => r.class), ["invalid", "invalid", "invalid", "new"]);
  assert.deepEqual(result.rows.map((r) => r.errors.map((e) => e.code)), [["key-duplicate"], ["key-duplicate"], ["key-missing"], []]);
  await close();
});

test("lists: tags and keys split on lines, commas and semicolons; preconditions on lines only", async () => {
  const { db, project, close } = await setup();
  createRequirement(db, project.id, { key: "REQ-1", title: "R" });
  const map = { ...MAPPING, requirementKeys: "Req", testData: "Data" };
  const result = previewWorkbook(
    db,
    project.id,
    source({ mapping: map }),
    read([row({ Tags: "a, b;c\n d ,, ", Pre: "Logged in, as admin\n\n  Fresh db ", Req: "REQ-1;REQ-1", Data: "x,y" })], Object.values(map) as string[]),
  );
  const input = result.record.rows[0]!.input!;
  assert.deepEqual(input.tags, ["a", "b", "c", "d"]);
  assert.deepEqual(input.preconditions, ["Logged in, as admin", "Fresh db"]);
  assert.deepEqual(input.testData, ["x,y"]);
  assert.deepEqual(input.requirementKeys, ["REQ-1", "REQ-1"]);
  assert.equal(result.rows[0]!.class, "new");
  const unknown = previewWorkbook(db, project.id, source({ mapping: map }), read([row({ Req: "REQ-9" })], Object.values(map) as string[]));
  assert.deepEqual(unknown.rows[0]!.errors, [{ row: 2, key: "A01", field: "requirementKeys", code: "unknown-requirement" }]);
  await close();
});

test("category, priority and status: value map and Test Bench words ignore case and spaces, others are value-unmapped", async () => {
  const { db, project, close } = await setup();
  const map = source({ values: { priority: { P1: "high", "Very High": "critical" }, status: { "Pass-ready": "ready" } } });
  const result = previewWorkbook(
    db,
    project.id,
    map,
    read([
      row({ Prio: " p1 ", State: "pass-ready" }),
      row({ ID: "A02", Prio: "VERY  high" }),
      row({ ID: "A03", Prio: "Low", State: " DRAFT " }),
      row({ ID: "A04", Prio: "P9", State: "" }),
      row({ ID: "A05", Prio: "", State: "" }),
    ]),
  );
  const input = (i: number) => result.record.rows[i]!.input!;
  assert.equal(input(0).priority, "high");
  assert.equal(input(0).status, "ready");
  assert.equal(input(1).priority, "critical");
  assert.deepEqual([input(2).priority, input(2).status], ["low", "draft"]);
  assert.deepEqual(result.rows[3]!.errors, [{ row: 5, key: "A04", field: "priority", code: "value-unmapped", value: "P9" }]);
  // blank cells fall back to the cases API's defaults
  assert.deepEqual([input(4).priority, input(4).status, input(4).category], ["medium", "ready", "functional"]);
  const long = previewWorkbook(db, project.id, map, read([row({ Prio: "q".repeat(500) })]));
  assert.equal(long.rows[0]!.errors[0]!.value!.length, 200);
  await close();
});

test("the cases API's codes: automated, estimate, long step, 101 steps, invalid key", async () => {
  const { db, project, close } = await setup();
  const map = { ...MAPPING, executionType: "Type" };
  const header = Object.values(map) as string[];
  const codes = (cells: Record<string, string>) => previewWorkbook(db, project.id, source({ mapping: map }), read([row(cells)], header)).rows[0]!.errors.map((e) => [e.field, e.code]);
  assert.deepEqual(codes({ Type: "Automated" }), [["automation", "automation-link-required"]]);
  assert.deepEqual(codes({ Type: "automation candidate" }), []);
  assert.deepEqual(codes({ Minutes: "30" }), []);
  assert.deepEqual(codes({ Minutes: "0" }), [["estimateMinutes", "invalid"]]);
  assert.deepEqual(codes({ Minutes: "30 min" }), [["estimateMinutes", "invalid"]]);
  assert.deepEqual(codes({ Minutes: "1441" }), [["estimateMinutes", "invalid"]]);
  assert.deepEqual(codes({ Steps: "a".repeat(2001), Expected: "b" }), [["steps", "too-long"]]);
  const many = Array.from({ length: 101 }, (_, i) => "s" + i).join("\n");
  assert.deepEqual(codes({ Steps: many, Expected: many }), [["steps", "invalid"]]);
  assert.deepEqual(codes({ ID: "auth-01" }), [["key", "invalid-case-key"]]);
  assert.deepEqual(codes({ Title: "" }), [["title", "required"]]);
  assert.equal(previewWorkbook(db, project.id, source({ mapping: map }), read([row({ Minutes: "5" })], header)).record.rows[0]!.input!.estimateMinutes, 5);
  await close();
});

test("a row can carry several faults; none of them hides the others", async () => {
  const { db, project, close } = await setup();
  const result = previewWorkbook(db, project.id, source(), read([row({ Prio: "P9", Steps: "a\nb", Expected: "c", Title: "" })]));
  assert.deepEqual(result.rows[0]!.errors.map((e) => [e.field, e.code]), [["priority", "value-unmapped"], ["steps", "steps-mismatch"], ["title", "required"]]);
  await close();
});

test("unchanged against key-exists with differs, and nothing is written", async () => {
  const { db, project, close } = await setup();
  createRequirement(db, project.id, { key: "REQ-1", title: "R" });
  const base = { key: "A01", title: "Login", priority: "high", tags: ["a", "b"], preconditions: ["Fresh"], steps: [{ action: "Open", expected: "Page", data: "ignored" }] };
  createCase(db, project.id, base);
  createCase(db, project.id, { ...base, key: "A02" });
  createCase(db, project.id, { ...base, key: "A03" });
  const before = JSON.stringify([listCases(db, project.id), db.prepare("SELECT count(*) AS n FROM case_versions").get()]);
  const cells = { Prio: "high", Tags: "a;b", Pre: "Fresh", Steps: "Open", Expected: "Page", State: "ready" };
  const result = previewWorkbook(
    db,
    project.id,
    source(),
    read([
      row(cells),
      row({ ...cells, ID: "A02", Title: "Login changed", Steps: "Open\nClose", Expected: "Page\nBye" }),
      row({ ...cells, ID: "A03", Tags: "b;a" }),
      row({ ...cells, ID: "A04" }),
    ]),
  );
  assert.deepEqual(result.rows.map((r) => r.class), ["unchanged", "key-exists", "key-exists", "new"]);
  assert.deepEqual(result.rows[1]!.differs, ["title", "steps"]);
  assert.deepEqual(result.rows[2]!.differs, ["tags"]);
  assert.deepEqual(result.rows[0]!.differs, []);
  const unchanged = result.record.rows[0]!;
  assert.equal(unchanged.caseId, listCases(db, project.id).find((c) => c.key === "A01")!.id);
  assert.equal(unchanged.caseVersion, 1);
  assert.equal(result.record.rows[3]!.caseId, null);
  assert.deepEqual(result.record.mapped, ["title", "priority", "status", "preconditions", "steps", "tags", "estimateMinutes"]);
  assert.equal(JSON.stringify([listCases(db, project.id), db.prepare("SELECT count(*) AS n FROM case_versions").get()]), before);
  await close();
});

test("requirement keys compare without their order", async () => {
  const { db, project, close } = await setup();
  createRequirement(db, project.id, { key: "REQ-1", title: "R" });
  createRequirement(db, project.id, { key: "REQ-2", title: "R" });
  createCase(db, project.id, { key: "A01", title: "Login", requirementKeys: ["REQ-1", "REQ-2"] });
  const map = { ...MAPPING, requirementKeys: "Req" };
  const header = Object.values(map) as string[];
  const result = previewWorkbook(db, project.id, source({ mapping: map }), read([row({ Req: "REQ-2, REQ-1", Prio: "medium", State: "ready" })], header));
  assert.equal(result.rows[0]!.class, "unchanged");
  await close();
});

test("warnings attach to the group's first row and the field of their column; a warning row stays valid", async () => {
  const { db, project, close } = await setup();
  const base = read([{ ID: "A01", Title: "Login", Steps: "a", Expected: "b" }, { ID: "", Title: "", Steps: "c", Expected: "d" }]);
  const result = previewWorkbook(db, project.id, source({ layout: "row-per-step" }), {
    ...base,
    warnings: [
      { row: 3, column: 4, code: "no-cached-value" },
      { row: 3, column: 4, code: "no-cached-value" },
      { row: 2, column: 1, code: "cached-error" },
    ],
  });
  assert.equal(result.rows[0]!.class, "new");
  assert.deepEqual(result.rows[0]!.warnings, [
    { row: 2, key: "A01", field: "steps", code: "no-cached-value" },
    { row: 2, key: "A01", field: "title", code: "cached-error" },
  ]);
  await close();
});

test("a stored source with no sheet cannot be previewed", async () => {
  const { db, project, close } = await setup();
  assert.throws(() => previewWorkbook(db, project.id, source({ sheet: null }), read([])), (e) => e instanceof WorkbookError && e.code === "mapping-incomplete" && e.detail === "key");
  await close();
});

test("a two-line header matches its mapping whatever the line break, case or spacing", async () => {
  const { db, project, close } = await setup();
  const header = ["ID", "Test\ncase  title"];
  const result = previewWorkbook(db, project.id, source({ mapping: { key: "id ", title: "test case\r\ntitle" } }), {
    sheets: ["Cases"],
    header,
    columns: [0, 1],
    rows: [{ row: 2, cells: ["A01", "Login"] }],
    warnings: [],
  });
  assert.equal(result.rows[0]!.title, "Login");
  assert.throws(() => previewWorkbook(db, project.id, source({ mapping: { key: "ID", title: "test casetitle" } }), { sheets: [], header, columns: [0, 1], rows: [], warnings: [] }), (e) => e instanceof WorkbookError && e.code === "column-missing");
  await close();
});

test("step numbers are removed but decimals and negative numbers stay", async () => {
  const { db, project, close } = await setup();
  const result = previewWorkbook(db, project.id, source(), read([row({ Steps: "1.Open app\n2) Weigh 1.5 kg\n-5 °C inside\n- dash\n10. Done", Expected: "a\nb\nc\nd\ne" })]));
  assert.deepEqual(result.record.rows[0]!.input!.steps.map((step) => step.action), ["Open app", "Weigh 1.5 kg", "-5 °C inside", "dash", "Done"]);
  await close();
});

// TB-055b (ADR 0073): link-aware classes, missing rows, the apply and the workbook audit entries.

const LINKED: Partial<Record<MappingField, string>> = { key: "ID", title: "Title", stepAction: "Steps", stepExpected: "Expected", requirementKeys: "Req" };
const linkedSource = () => source({ mapping: LINKED });
const linkedRead = (rows: Array<Record<string, string>>) => read(rows, Object.values(LINKED) as string[]);
const sheetRow = (key: string, title: string, over: Record<string, string> = {}) => ({ ID: key, Title: title, Steps: "Open", Expected: "Page", ...over });
const linkOf = (db: Db, caseId: string) => db.prepare("SELECT hash, version, applied_at FROM workbook_links WHERE case_id = ?").get(caseId) as { hash: string; version: number; applied_at: string } | undefined;
const caseByKey = (db: Db, projectId: string, key: string) => listCases(db, projectId).find((found) => found.key === key)!;
const auditOf = (db: Db, action: string) => (db.prepare("SELECT detail FROM audit_log WHERE action = ? ORDER BY rowid").all(action) as Array<{ detail: string }>).map((entry) => JSON.parse(entry.detail));

async function linkedSetup() {
  const context = await setup();
  setWorkbookPath(context.db, context.project.id, "/x/team.xlsx");
  return context;
}

function check(db: Db, projectId: string, rows: Array<Record<string, string>>) {
  const result = previewWorkbook(db, projectId, linkedSource(), linkedRead(rows));
  return { ...result, classes: Object.fromEntries(result.rows.map((r) => [r.key, r.class])), relink: Object.fromEntries(result.record.rows.map((r) => [r.key, r.relink])) };
}
const apply = (db: Db, projectId: string, rows: Array<Record<string, string>>) => applyWorkbookPreview(db, projectId, check(db, projectId, rows).record, "team.xlsx");

test("first apply: new creates and links, an equal hand-made case links, a different one is key-exists and left", async () => {
  const { db, project, close } = await linkedSetup();
  createCase(db, project.id, { key: "A02", title: "Same", steps: [{ action: "Open", expected: "Page" }] });
  createCase(db, project.id, { key: "A03", title: "Mine", steps: [{ action: "Open", expected: "Page" }] });
  const rows = [sheetRow("A01", "New"), sheetRow("A02", "Same"), sheetRow("A03", "Theirs")];
  const first = check(db, project.id, rows);
  assert.deepEqual(first.classes, { A01: "new", A02: "unchanged", A03: "key-exists" });
  assert.deepEqual(first.relink, { A01: false, A02: true, A03: false });
  assert.deepEqual(first.rows[2]!.differs, ["title"]);

  const result = applyWorkbookPreview(db, project.id, first.record, "team.xlsx");
  assert.deepEqual(result, { created: 1, updated: 0, linked: 1, skipped: 0, rows: [] });
  const created = caseByKey(db, project.id, "A01");
  assert.deepEqual([created.source, created.version, linkOf(db, created.id)?.version], ["import", 1, 1]);
  assert.equal(linkOf(db, caseByKey(db, project.id, "A02").id)?.version, 1);
  assert.deepEqual([caseByKey(db, project.id, "A03").title, linkOf(db, caseByKey(db, project.id, "A03").id)], ["Mine", undefined]);

  // Criterion 35: a check right after has nothing to write and nothing to relink.
  const again = check(db, project.id, rows);
  assert.deepEqual(again.classes, { A01: "unchanged", A02: "unchanged", A03: "key-exists" });
  assert.deepEqual(again.relink, { A01: false, A02: false, A03: false });
  assert.deepEqual(applyWorkbookPreview(db, project.id, again.record, "team.xlsx"), { created: 0, updated: 0, linked: 0, skipped: 0, rows: [] });
  await close();
});

test("linked rows: changed, unchanged after an edit here (link kept), edited-here, and a relink after an unmapped edit", async () => {
  const { db, project, close } = await linkedSetup();
  apply(db, project.id, [sheetRow("A01", "One"), sheetRow("A02", "Two"), sheetRow("A03", "Three")]);
  const [one, two, three] = ["A01", "A02", "A03"].map((key) => caseByKey(db, project.id, key));

  // Only the row moved: changed, with its differs.
  updateCase(db, two!.id, { title: "Two here" });
  updateCase(db, three!.id, { folder: "Moved" });
  const before = linkOf(db, two!.id);
  const mid = check(db, project.id, [sheetRow("A01", "One v2"), sheetRow("A02", "Two"), sheetRow("A03", "Three")]);
  assert.deepEqual(mid.classes, { A01: "changed", A02: "unchanged", A03: "unchanged" });
  assert.deepEqual(mid.rows[0]!.differs, ["title"]);
  // Criterion 37: the row is as at the last apply, so the edit here stays and the link keeps the old version.
  // An unmapped edit with equal mapped content relinks (ADR 0073 rule 1).
  assert.deepEqual(mid.relink, { A01: false, A02: false, A03: true });
  assert.deepEqual(mid.rows[1]!.differs, ["title"]);

  // The criterion 37 apply must not refresh A02's link, or the next row change would overwrite the edit.
  const before3 = linkOf(db, three!.id)!;
  assert.deepEqual(applyWorkbookPreview(db, project.id, mid.record, "team.xlsx"), { created: 0, updated: 1, linked: 1, skipped: 0, rows: [] });
  assert.deepEqual(linkOf(db, two!.id), before);
  assert.equal(linkOf(db, three!.id)!.version, 2);
  assert.notEqual(before3.version, 2);

  // Both moved: edited-here, and apply leaves it. The unmapped edit no longer blocks: A03 is changed and keeps its folder.
  const late = check(db, project.id, [sheetRow("A01", "One v2"), sheetRow("A02", "Two v2"), sheetRow("A03", "Three v2")]);
  assert.deepEqual(late.classes, { A01: "unchanged", A02: "edited-here", A03: "changed" });
  assert.deepEqual(late.rows[1]!.differs, ["title"]);
  applyWorkbookPreview(db, project.id, late.record, "team.xlsx");
  assert.deepEqual([getCase(db, two!.id).title, getCase(db, two!.id).version], ["Two here", 2]);
  assert.deepEqual([getCase(db, three!.id).title, getCase(db, three!.id).folder], ["Three v2", "Moved"]);
  // Criterion 36: still edited-here on the next check, until the case matches the row.
  assert.equal(check(db, project.id, [sheetRow("A02", "Two v2")]).classes.A02, "edited-here");
  updateCase(db, two!.id, { title: "Two v2" });
  assert.equal(check(db, project.id, [sheetRow("A02", "Two v2")]).classes.A02, "unchanged");
  assert.equal(getCase(db, one!.id).version, 2);
  await close();
});

test("missing lists only linked cases whose key is in no group; invalid groups count; preview writes nothing", async () => {
  const { db, project, close } = await linkedSetup();
  apply(db, project.id, [sheetRow("B02", "Bee"), sheetRow("A01", "Ay"), sheetRow("C03", "Sea")]);
  createCase(db, project.id, { key: "M01", title: "Manual" });
  createCase(db, project.id, { key: "I01", title: "Imported" }, "import");
  createCase(db, project.id, { key: "G01", title: "Generated" }, "ai");
  const snapshot = () =>
    JSON.stringify(["cases", "case_versions", "workbook_links", "audit_log"].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
  const before = snapshot();
  // C03's row is invalid (steps mismatch): it still holds the key, so the case is not missing.
  const result = check(db, project.id, [sheetRow("C03", "Sea", { Steps: "a\nb" }), sheetRow("", "No key")]);
  assert.equal(snapshot(), before);
  assert.deepEqual(
    result.rows.map((r) => [r.row, r.key, r.class]),
    [
      [2, "C03", "invalid"],
      [3, "", "invalid"],
      [null, "A01", "missing"],
      [null, "B02", "missing"],
    ],
  );
  assert.deepEqual(result.rows[2], { row: null, key: "A01", title: "Ay", class: "missing", differs: [], errors: [], warnings: [] });
  assert.equal(result.counts.missing, 2);
  assert.equal(result.record.rows.length, 2);
  // Apply neither deletes nor changes a missing case.
  applyWorkbookPreview(db, project.id, result.record, "team.xlsx");
  assert.deepEqual(["A01", "B02"].map((key) => caseByKey(db, project.id, key).version), [1, 1]);
  await close();
});

test("apply: patch of mapped fields keeps unmapped ones and step data; skips moved, taken and unlinked-requirement rows; one audit", async () => {
  const { db, project, close } = await linkedSetup();
  setMeta(db, "tester_name", "Ana");
  createRequirement(db, project.id, { key: "REQ-1", title: "R" });
  createRequirement(db, project.id, { key: "REQ-2", title: "R" });
  const base = createCase(db, project.id, { key: "A01", title: "Login", folder: "Auth", owner: "Bo", requirementKeys: ["REQ-1"], steps: [{ action: "Open", expected: "Page", data: "user=x" }, { action: "Go", expected: "Done", data: "y" }] });
  apply(db, project.id, [sheetRow("A01", "Login", { Steps: "Open\nGo", Expected: "Page\nDone", Req: "REQ-1" })]);
  assert.equal(linkOf(db, base.id)?.version, 1);

  // Changed: title and the second step move; folder, owner and the first step's data stay.
  const changed = apply(db, project.id, [sheetRow("A01", "Login v2", { Steps: "Open\nGo now", Expected: "Page\nDone", Req: "REQ-1, REQ-2" })]);
  assert.deepEqual(changed, { created: 0, updated: 1, linked: 0, skipped: 0, rows: [] });
  const after = getCase(db, base.id);
  assert.deepEqual([after.title, after.folder, after.owner, after.version, after.updatedBy, after.requirementKeys], ["Login v2", "Auth", "Bo", 2, "Ana", ["REQ-1", "REQ-2"]]);
  assert.deepEqual(after.steps.map((step) => [step.action, step.expected, step.data]), [["Open", "Page", "user=x"], ["Go now", "Done", ""]]);
  assert.equal(linkOf(db, base.id)?.version, 2);

  // A changed row that writes nothing is not counted as updated, and its link is still written.
  const same = check(db, project.id, [sheetRow("A01", "Login v2", { Steps: "Open\nGo now", Expected: "Page\nDone", Req: "REQ-1, REQ-2" })]).record;
  same.rows[0] = { ...same.rows[0]!, class: "changed", hash: "h-noop" };
  assert.deepEqual(applyWorkbookPreview(db, project.id, same, "team.xlsx"), { created: 0, updated: 0, linked: 0, skipped: 0, rows: [] });
  assert.deepEqual([getCase(db, base.id).version, linkOf(db, base.id)?.hash], [2, "h-noop"]);
  // A link with another hash and the same version is refreshed on the next apply.
  const rehash = check(db, project.id, [sheetRow("A01", "Login v2", { Steps: "Open\nGo now", Expected: "Page\nDone", Req: "REQ-1, REQ-2" })]);
  assert.deepEqual([rehash.classes.A01, rehash.relink.A01], ["unchanged", true]);

  // Criterion 41 and its neighbours: checked, then changed here before the apply.
  const preview = check(db, project.id, [
    sheetRow("A01", "Login v3", { Req: "" }),
    sheetRow("N01", "Taken"),
    sheetRow("N02", "Needs req", { Req: "REQ-2" }),
    sheetRow("N03", "Fine"),
  ]);
  assert.deepEqual(preview.classes, { A01: "changed", N01: "new", N02: "new", N03: "new" });
  updateCase(db, base.id, { owner: "Cy" });
  createCase(db, project.id, { key: "N01", title: "Mine" });
  db.prepare("DELETE FROM requirements WHERE project_id = ? AND key = 'REQ-2'").run(project.id);
  const result = applyWorkbookPreview(db, project.id, preview.record, "team.xlsx");
  assert.deepEqual(result, {
    created: 1,
    updated: 0,
    linked: 0,
    skipped: 3,
    rows: [
      { row: 2, key: "A01", class: "edited-here" },
      { row: 3, key: "N01", class: "key-exists" },
      { row: 4, key: "N02", class: "invalid", code: "unknown-requirement" },
    ],
  });
  assert.deepEqual([getCase(db, base.id).title, caseByKey(db, project.id, "N01").title, caseByKey(db, project.id, "N03").source], ["Login v2", "Mine", "import"]);
  assert.equal(caseByKey(db, project.id, "N02"), undefined);

  // Criterion 60: one entry per apply, with the file name and counts only.
  const entries = auditOf(db, "workbook.apply");
  assert.equal(entries.length, 4);
  assert.deepEqual(entries.at(-1), { projectId: project.id, fileName: "team.xlsx", created: 1, updated: 0, linked: 0, skipped: 3 });
  await close();
});

test("connect and disconnect write one audit entry each with the file name only; links follow the source", async () => {
  const { db, project, close } = await setup();
  setWorkbookPath(db, project.id, "/secret/folder/team.xlsx");
  apply(db, project.id, [sheetRow("A01", "One"), sheetRow("A02", "Two")]);
  setWorkbookPath(db, project.id, "/other/team.xlsx");
  assert.equal(db.prepare("SELECT count(*) AS n FROM workbook_links").get()!.n, 2);
  deleteCase(db, caseByKey(db, project.id, "A02").id);
  assert.equal(db.prepare("SELECT count(*) AS n FROM workbook_links").get()!.n, 1);
  deleteWorkbookSource(db, project.id);
  deleteWorkbookSource(db, project.id);
  assert.equal(db.prepare("SELECT count(*) AS n FROM workbook_links").get()!.n, 0);
  assert.equal(caseByKey(db, project.id, "A01").version, 1);
  assert.deepEqual(auditOf(db, "workbook.connect"), [
    { projectId: project.id, fileName: "team.xlsx" },
    { projectId: project.id, fileName: "team.xlsx" },
  ]);
  assert.deepEqual(auditOf(db, "workbook.disconnect"), [{ projectId: project.id, fileName: "team.xlsx" }]);
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT detail FROM audit_log WHERE action LIKE 'workbook.%'").all()), /folder|secret|other/);
  await close();
});

test("apply between check and write: a deleted changed case is edited-here, a moved relink row is left silently", async () => {
  const { db, project, close } = await linkedSetup();
  createCase(db, project.id, { key: "A02", title: "Two", steps: [{ action: "Open", expected: "Page" }] });
  apply(db, project.id, [sheetRow("A01", "One")]);
  const gone = caseByKey(db, project.id, "A01");
  const preview = check(db, project.id, [sheetRow("A01", "One v2"), sheetRow("A02", "Two")]);
  assert.deepEqual([preview.classes, preview.relink.A02], [{ A01: "changed", A02: "unchanged" }, true]);
  deleteCase(db, gone.id);
  const two = caseByKey(db, project.id, "A02");
  updateCase(db, two.id, { folder: "Moved" });
  assert.deepEqual(applyWorkbookPreview(db, project.id, preview.record, "team.xlsx"), { created: 0, updated: 0, linked: 0, skipped: 1, rows: [{ row: 2, key: "A01", class: "edited-here" }] });
  assert.deepEqual([linkOf(db, two.id), caseByKey(db, project.id, "A01")], [undefined, undefined]);
  await close();
});
