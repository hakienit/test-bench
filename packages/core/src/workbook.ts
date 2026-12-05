import { createHash } from "node:crypto";
import { basename } from "node:path";
import { CASE_STATUSES, caseFields, CATEGORIES, listCases, listRequirements, PRIORITIES, type TestCase } from "./cases.ts";
import type { Db } from "./db.ts";
import { getProject } from "./projects.ts";
import { CONTROL, InputError } from "./validate.ts";

// Workbook source (TB-055a, ADR 0072), local mode only: the project's pointer to a team .xlsx, the mapping of its columns
// to case fields, and the read-only preview of what a read of the file would change. Nothing here writes a case, a
// requirement or the file; the worker read (packages/cases) hands this module plain text cells.

export const MAPPING_FIELDS = [
  "key",
  "title",
  "folder",
  "category",
  "priority",
  "status",
  "owner",
  "preconditions",
  "stepAction",
  "stepExpected",
  "objective",
  "testData",
  "postconditions",
  "tags",
  "requirementKeys",
  "riskKeys",
  "executionType",
  "estimateMinutes",
] as const;
export type MappingField = (typeof MAPPING_FIELDS)[number];
export type Layout = "one-cell" | "row-per-step";
export const LAYOUTS: readonly Layout[] = ["one-cell", "row-per-step"];
export const ROW_CLASSES = ["new", "changed", "unchanged", "invalid", "edited-here", "key-exists", "missing"] as const;
export type RowClass = (typeof ROW_CLASSES)[number];

type ValueField = "category" | "priority" | "status";
const VALUE_LISTS: Record<ValueField, string[]> = { category: CATEGORIES, priority: PRIORITIES, status: CASE_STATUSES };

export interface WorkbookSource {
  path: string;
  fileName: string;
  sheet: string | null;
  headerRow: number;
  layout: Layout;
  mapping: Partial<Record<MappingField, string>>;
  values: Partial<Record<ValueField, Record<string, string>>>;
  updatedAt: string;
}

/** What the worker read hands over; declared here so that core does not depend on the cases package. */
export interface WorkbookRead {
  sheets: string[];
  header: string[] | null;
  /** Sheet column indexes (0-based) of the kept columns; `cells` of a row follow this order. */
  columns: number[];
  rows: Array<{ row: number; cells: string[] }>;
  /** `column` is a sheet column index, like `columns`. */
  warnings: Array<{ row: number; column: number; code: "no-cached-value" | "cached-error" }>;
}

/** A refusal that names more than a field and a code; `detail` is a header text, a mapping field or a limit. */
export class WorkbookError extends Error {
  readonly field: "path" | "sheet" | "mapping";
  readonly code: string;
  readonly detail?: string;
  constructor(field: "path" | "sheet" | "mapping", code: string, detail?: string) {
    super(field + ": " + code);
    this.field = field;
    this.code = code;
    this.detail = detail;
  }
}

interface SourceRow {
  path: string;
  sheet: string | null;
  header_row: number;
  layout: Layout;
  mapping: string;
  value_map: string;
  updated_at: string;
}

export function getWorkbookSource(db: Db, projectId: string): WorkbookSource | null {
  getProject(db, projectId);
  const row = db.prepare("SELECT path, sheet, header_row, layout, mapping, value_map, updated_at FROM workbook_sources WHERE project_id = ?").get(projectId) as SourceRow | undefined;
  if (!row) return null;
  return {
    path: row.path,
    fileName: basename(row.path),
    sheet: row.sheet,
    headerRow: row.header_row,
    layout: row.layout,
    mapping: JSON.parse(row.mapping),
    values: JSON.parse(row.value_map),
    updatedAt: row.updated_at,
  };
}

/** Stores the real path; the sheet, mapping and value map of an earlier source stay (ADR 0072). One statement: atomic. */
export function setWorkbookPath(db: Db, projectId: string, realPath: string): WorkbookSource {
  getProject(db, projectId);
  db.prepare(
    "INSERT INTO workbook_sources (project_id, path, updated_at) VALUES (?, ?, ?) ON CONFLICT (project_id) DO UPDATE SET path = excluded.path, updated_at = excluded.updated_at",
  ).run(projectId, realPath, new Date().toISOString());
  return getWorkbookSource(db, projectId)!;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

// Header texts and value-map words may hold a line break or a tab (Alt+Enter in a header cell); other controls are refused.
const TEXT_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/** A header text or a word of the value map: trimmed, 1 to `max` characters, no control character but tab, LF and CR. */
function label(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max && !TEXT_CONTROL.test(trimmed) ? trimmed : null;
}

/** A header as matched: case, surrounding spaces and runs of whitespace (a line break inside it) do not matter. Same rule as the worker's, widened to inner runs. */
export const headerKey = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");

export function checkWorkbookMapping(body: Record<string, unknown>): {
  sheet: string;
  headerRow: number;
  layout: Layout;
  mapping: Partial<Record<MappingField, string>>;
  values: WorkbookSource["values"];
} {
  // The name is kept as sent ("Cases " is a sheet name): only its length, its controls and a name of spaces only are refused.
  const sheet = body.sheet;
  if (typeof sheet !== "string" || !sheet.trim() || sheet.length > 255 || CONTROL.test(sheet)) throw new InputError("sheet", "invalid");
  const headerRow = body.headerRow === undefined ? 1 : body.headerRow;
  if (!(Number.isInteger(headerRow) && (headerRow as number) >= 1 && (headerRow as number) <= 50)) throw new InputError("headerRow", "invalid");
  const layout = body.layout === undefined ? "one-cell" : body.layout;
  if (!LAYOUTS.includes(layout as Layout)) throw new InputError("layout", "invalid");

  if (!isObject(body.mapping)) throw new InputError("mapping", "invalid");
  const mapping: Partial<Record<MappingField, string>> = {};
  for (const [field, header] of Object.entries(body.mapping)) {
    const named = label(header, 200);
    if (!(MAPPING_FIELDS as readonly string[]).includes(field) || named === null) throw new InputError("mapping", "invalid");
    mapping[field as MappingField] = named;
  }
  for (const field of ["key", "title"] as const) if (!mapping[field]) throw new WorkbookError("mapping", "mapping-incomplete", field);
  // The steps come as a pair; with only one mapped, every row holding a step would be invalid.
  if (!mapping.stepAction !== !mapping.stepExpected) throw new WorkbookError("mapping", "mapping-incomplete", mapping.stepAction ? "stepExpected" : "stepAction");

  const values: WorkbookSource["values"] = {};
  if (body.values !== undefined) {
    if (!isObject(body.values)) throw new InputError("values", "invalid");
    for (const [field, words] of Object.entries(body.values)) {
      if (!Object.hasOwn(VALUE_LISTS, field) || !isObject(words) || Object.keys(words).length > 100) throw new InputError("values", "invalid");
      values[field as ValueField] = Object.fromEntries(
        Object.entries(words).map(([word, target]) => {
          const named = label(word, 100);
          if (named === null || typeof target !== "string" || !VALUE_LISTS[field as ValueField].includes(target)) throw new InputError("values", "invalid");
          return [named, target];
        }),
      );
    }
  }
  return { sheet, headerRow: headerRow as number, layout: layout as Layout, mapping, values };
}

export function setWorkbookMapping(db: Db, projectId: string, value: ReturnType<typeof checkWorkbookMapping>): WorkbookSource {
  getProject(db, projectId);
  const changed = db
    .prepare("UPDATE workbook_sources SET sheet = ?, header_row = ?, layout = ?, mapping = ?, value_map = ?, updated_at = ? WHERE project_id = ?")
    .run(value.sheet, value.headerRow, value.layout, JSON.stringify(value.mapping), JSON.stringify(value.values), new Date().toISOString(), projectId).changes;
  if (!changed) throw new WorkbookError("path", "workbook-not-set");
  return getWorkbookSource(db, projectId)!;
}

/** Cases stay as they are; a missing source is not an error. */
export function deleteWorkbookSource(db: Db, projectId: string): void {
  getProject(db, projectId);
  db.prepare("DELETE FROM workbook_sources WHERE project_id = ?").run(projectId);
}

/** The header texts the worker keeps, each once (a header is matched ignoring case and surrounding spaces). */
export function workbookColumns(source: WorkbookSource): string[] {
  return [...new Set(MAPPING_FIELDS.flatMap((field) => source.mapping[field] ?? []))];
}

export interface RowIssue {
  row: number;
  key: string;
  field: string;
  code: string;
  /** Only with `value-unmapped`: the cell text, cut to 200 characters. */
  value?: string;
}

export interface PreviewRow {
  /** The sheet row (the first of a group); null for a `missing` row. */
  row: number | null;
  key: string;
  title: string;
  class: RowClass;
  /** Of a `key-exists` row: the case fields that differ. */
  differs: string[];
  errors: RowIssue[];
  warnings: RowIssue[];
}

/** Server side only: what an apply needs, so that it never reads the file again (ADR 0072). */
export interface PreviewRecord {
  /** Case fields compared; both step fields count as "steps". */
  mapped: string[];
  rows: Array<{
    key: string;
    row: number;
    class: RowClass;
    hash: string | null;
    caseId: string | null;
    caseVersion: number | null;
    input: Omit<ReturnType<typeof caseFields>, "automation"> | null;
  }>;
}

type Compared = Omit<ReturnType<typeof caseFields>, "automation">;
const COMPARED = ["title", "folder", "category", "priority", "status", "owner", "preconditions", "steps", "objective", "testData", "postconditions", "tags", "requirementKeys", "riskKeys", "executionType", "estimateMinutes"] as const;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The value of one compared field, in the shape both a case and a caseFields output can be reduced to. */
function comparable(field: (typeof COMPARED)[number], value: Compared | TestCase): unknown {
  if (field === "steps") return value.steps.map((step) => [step.action, step.expected]);
  // Requirement links are stored without their order.
  if (field === "requirementKeys") return [...value.requirementKeys].sort();
  return value[field];
}

const norm = (value: string) => value.toLowerCase().replace(/\s+/g, "");
const LINES = /\r\n?|\n/;
const stepLines = (cell: string) =>
  cell
    .split(LINES)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.replace(/^(?:\d+[.)](?!\d)|-(?!\d))\s*/, ""));
const items = (cell: string, commas: boolean) =>
  cell
    .split(commas ? /\r\n?|\n|,|;/ : LINES)
    .map((item) => item.trim())
    .filter(Boolean);

interface Group {
  row: number;
  key: string;
  members: WorkbookRead["rows"];
}

/**
 * Reads nothing and writes nothing: maps the file's rows to cases and classes each against the project's cases. A mapping
 * that does not fit the file's header row throws WorkbookError (criteria 11, 48); a row's own faults are issues on the row.
 * `changed`, `edited-here` and `missing` need the link state that the apply of TB-055b writes: they stay 0 here.
 */
export function previewWorkbook(db: Db, projectId: string, source: WorkbookSource, read: WorkbookRead) {
  if (!source.sheet) throw new WorkbookError("mapping", "mapping-incomplete", "key");
  const fields = MAPPING_FIELDS.filter((field) => source.mapping[field] !== undefined);

  // The header row against the mapping, in this order: shared header, absent header, repeated header.
  const seen = new Set<string>();
  for (const field of fields) {
    const header = source.mapping[field]!;
    if (seen.has(headerKey(header))) throw new WorkbookError("mapping", "mapping-invalid", header);
    seen.add(headerKey(header));
  }
  const sheetColumn = new Map<MappingField, number>();
  for (const field of fields) {
    const header = source.mapping[field]!;
    const matches = (read.header ?? []).flatMap((text, index) => (headerKey(text) === headerKey(header) ? index : []));
    if (!matches.length) throw new WorkbookError("mapping", "column-missing", header);
    if (matches.length > 1) throw new WorkbookError("mapping", "column-ambiguous", header);
    sheetColumn.set(field, matches[0]!);
  }
  // `cells` follow `columns`: the position of a field's column in it, never its sheet index.
  const position = new Map<MappingField, number>();
  for (const field of fields) {
    const found = read.columns.indexOf(sheetColumn.get(field)!);
    if (found < 0) throw new WorkbookError("mapping", "column-missing", source.mapping[field]!);
    position.set(field, found);
  }
  const cell = (member: WorkbookRead["rows"][number], field: MappingField) => (position.has(field) ? (member.cells[position.get(field)!] ?? "").trim() : "");

  // Rows to cases: one row each, or a run of rows under one key.
  const groups: Group[] = [];
  const groupOf = new Map<number, Group>();
  let current: Group | null = null;
  for (const member of read.rows) {
    const key = cell(member, "key");
    let group: Group;
    if (source.layout === "one-cell") group = { row: member.row, key, members: [member] };
    else if (current && (key === "" || key === current.key)) {
      current.members.push(member);
      group = current;
    } else {
      group = { row: member.row, key, members: [member] };
      // A blank key before any group stays a group of its own row, which never absorbs the rows after it.
      current = key === "" ? null : group;
    }
    if (group.members.length === 1) groups.push(group);
    groupOf.set(member.row, group);
  }
  const keyCount = new Map<string, number>();
  for (const { key } of groups) if (key) keyCount.set(key, (keyCount.get(key) ?? 0) + 1);

  const wordMaps = Object.fromEntries(
    (Object.keys(VALUE_LISTS) as ValueField[]).map((field) => [field, new Map(Object.entries(source.values[field] ?? {}).map(([word, target]) => [norm(word), target]))]),
  ) as Record<ValueField, Map<string, string>>;

  // Once for the whole sheet, never per row.
  const cases = new Map(listCases(db, projectId).map((found) => [found.key, found]));
  const requirementKeys = source.mapping.requirementKeys ? new Set(listRequirements(db, projectId).map((requirement) => requirement.key)) : new Set<string>();

  const warningsOf = new Map<Group, RowIssue[]>();
  for (const warning of read.warnings) {
    const group = groupOf.get(warning.row);
    if (!group) continue;
    for (const field of fields) {
      if (sheetColumn.get(field) !== warning.column) continue;
      const name = field === "stepAction" || field === "stepExpected" ? "steps" : field;
      const list = warningsOf.get(group) ?? [];
      if (!list.some((found) => found.field === name && found.code === warning.code)) list.push({ row: group.row, key: group.key, field: name, code: warning.code });
      warningsOf.set(group, list);
    }
  }

  const mapped = COMPARED.filter((field) => (field === "steps" ? source.mapping.stepAction : source.mapping[field]));
  const counts = Object.fromEntries(ROW_CLASSES.map((name) => [name, 0])) as Record<RowClass, number>;
  const rows: PreviewRow[] = [];
  const record: PreviewRecord = { mapped, rows: [] };

  for (const group of groups) {
    const errors: RowIssue[] = [];
    const add = (field: string, code: string, value?: string) => errors.push({ row: group.row, key: group.key, field, code, ...(value === undefined ? {} : { value }) });
    const first = group.members[0]!;
    if (!group.key) add("key", "key-missing");
    else if (keyCount.get(group.key)! > 1) add("key", "key-duplicate");

    if (source.layout === "row-per-step") {
      for (const field of fields) {
        if (field === "key" || field === "stepAction" || field === "stepExpected") continue;
        const firstValue = cell(first, field);
        if (group.members.slice(1).some((member) => cell(member, field) !== "" && cell(member, field) !== firstValue)) add(field, "group-conflict");
      }
    }

    const input: Record<string, unknown> = {};
    for (const field of fields) {
      const value = cell(first, field);
      if (field === "stepAction" || field === "stepExpected") continue;
      if (field === "category" || field === "priority" || field === "status") {
        // A blank cell is left out, so that the cases API's default applies.
        if (value === "") continue;
        const target = wordMaps[field].get(norm(value)) ?? VALUE_LISTS[field].find((word) => norm(word) === norm(value));
        if (target === undefined) add(field, "value-unmapped", value.slice(0, 200));
        else input[field] = target;
      } else if (field === "preconditions" || field === "testData" || field === "postconditions") input[field] = items(value, false);
      else if (field === "tags" || field === "requirementKeys" || field === "riskKeys") input[field] = items(value, true);
      else if (field === "executionType") {
        if (value !== "") input[field] = value.toLowerCase().replace(/[\s-]+/g, "_");
      } else if (field === "estimateMinutes") {
        if (value !== "") input[field] = /^\d+$/.test(value) ? Number(value) : value;
      } else input[field] = value;
    }
    if (source.mapping.stepAction) {
      if (source.layout === "one-cell") {
        const actions = stepLines(cell(first, "stepAction"));
        const expected = stepLines(cell(first, "stepExpected"));
        if (actions.length !== expected.length) add("steps", "steps-mismatch");
        else input.steps = actions.map((action, index) => ({ action, expected: expected[index]! }));
      } else {
        input.steps = group.members
          .map((member) => ({ action: cell(member, "stepAction"), expected: cell(member, "stepExpected") }))
          .filter((step) => step.action !== "" || step.expected !== "");
      }
    }

    let valid: Compared | null = null;
    if (group.key) {
      try {
        const { automation: _automation, ...fieldsOut } = caseFields(input);
        const unknown = fieldsOut.requirementKeys.some((key) => !requirementKeys.has(key));
        if (unknown) add("requirementKeys", "unknown-requirement");
        else valid = fieldsOut;
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        add(error.field, error.code);
      }
    }
    if (errors.length) valid = null;

    let rowClass: RowClass = "invalid";
    let differs: string[] = [];
    let found: TestCase | undefined;
    let hash: string | null = null;
    if (valid) {
      found = cases.get(group.key);
      differs = found ? mapped.filter((field) => !same(comparable(field, valid!), comparable(field, found!))) : [];
      rowClass = !found ? "new" : differs.length ? "key-exists" : "unchanged";
      const content: Record<string, unknown> = { key: valid.key };
      for (const field of mapped) content[field] = field === "steps" ? valid.steps.map(({ action, expected }) => ({ action, expected })) : comparable(field, valid);
      hash = createHash("sha256").update(JSON.stringify(content)).digest("hex");
    }
    counts[rowClass]++;
    rows.push({ row: group.row, key: group.key, title: cell(first, "title").slice(0, 300), class: rowClass, differs, errors, warnings: warningsOf.get(group) ?? [] });
    record.rows.push({
      key: group.key,
      row: group.row,
      class: rowClass,
      hash,
      caseId: found?.id ?? null,
      caseVersion: found?.version ?? null,
      input: valid,
    });
  }
  return { sheet: source.sheet, counts, rows, record };
}
