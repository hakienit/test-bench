import { createHash } from "node:crypto";
import { basename } from "node:path";
import { audit } from "./audit.ts";
import { CASE_STATUSES, caseFields, CATEGORIES, createCase, getCase, listCases, listRequirements, PRIORITIES, type TestCase, updateCase } from "./cases.ts";
import type { Db } from "./db.ts";
import { transaction } from "./db.ts";
import { getProject } from "./projects.ts";
import { CONTROL, InputError } from "./validate.ts";

// Workbook source (TB-055a, ADR 0072), local mode only: the project's pointer to a team .xlsx, the mapping of its columns
// to case fields, and the preview of what a read of the file would change. Only applyWorkbookPreview writes cases (TB-055b,
// ADR 0073), from a stored preview and never from the file; nothing here writes a requirement or the file. The worker read
// (packages/cases) hands this module plain text cells.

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

/**
 * Stores the real path; the sheet, mapping and value map of an earlier source stay (ADR 0072), and so do its workbook links
 * (ADR 0073). Keep the upsert: INSERT OR REPLACE deletes the old row first, and the cascade would drop every link. The audit
 * entry names the file, never its folder (criterion 61).
 */
export function setWorkbookPath(db: Db, projectId: string, realPath: string): WorkbookSource {
  getProject(db, projectId);
  transaction(db, () => {
    db.prepare(
      "INSERT INTO workbook_sources (project_id, path, updated_at) VALUES (?, ?, ?) ON CONFLICT (project_id) DO UPDATE SET path = excluded.path, updated_at = excluded.updated_at",
    ).run(projectId, realPath, new Date().toISOString());
    audit(db, "workbook.connect", projectId, { projectId, fileName: basename(realPath) });
  });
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

/** Cases stay as they are and their workbook links go by cascade; a missing source is not an error and writes no audit entry. */
export function deleteWorkbookSource(db: Db, projectId: string): void {
  getProject(db, projectId);
  transaction(db, () => {
    const row = db.prepare("DELETE FROM workbook_sources WHERE project_id = ? RETURNING path").get(projectId) as { path: string } | undefined;
    if (row) audit(db, "workbook.disconnect", projectId, { projectId, fileName: basename(row.path) });
  });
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
  /** The case fields that differ: on `key-exists`, `changed`, `edited-here`, and an `unchanged` row kept for an edit here (criterion 37). */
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
    /** An `unchanged` row whose link apply writes or refreshes (ADR 0073, class rule 1). */
    relink: boolean;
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
 * A row with a case is classed three-way against the case's workbook link (ADR 0073): `unchanged`, `key-exists`, `changed`
 * or `edited-here`. A linked case whose key is in no group of the sheet is added as `missing`, after the sheet rows.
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
  const links = new Map(
    (db.prepare("SELECT case_id, hash, version FROM workbook_links WHERE project_id = ?").all(projectId) as Array<{ case_id: string; hash: string; version: number }>).map(
      (link) => [link.case_id, link],
    ),
  );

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
    let relink = false;
    if (valid) {
      const content: Record<string, unknown> = { key: valid.key };
      for (const field of mapped) content[field] = field === "steps" ? valid.steps.map(({ action, expected }) => ({ action, expected })) : comparable(field, valid);
      hash = createHash("sha256").update(JSON.stringify(content)).digest("hex");
      found = cases.get(group.key);
      differs = found ? mapped.filter((field) => !same(comparable(field, valid!), comparable(field, found!))) : [];
      const link = found && links.get(found.id);
      // ADR 0073, first match wins. Equal content (re)links; an equal row hash after an edit here keeps the old link, so the
      // next workbook change still sees the edit (criterion 37).
      if (!found) rowClass = "new";
      else if (!differs.length) {
        rowClass = "unchanged";
        relink = !link || link.hash !== hash || link.version !== found.version;
      } else if (!link) rowClass = "key-exists";
      else if (found.version === link.version) rowClass = "changed";
      else if (hash === link.hash) rowClass = "unchanged";
      else rowClass = "edited-here";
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
      relink,
    });
  }

  // Missing (criteria 39, 40): only a linked case, and only when no group holds its key, invalid groups included. Apply never
  // touches these rows, so they stay out of the record.
  const sheetKeys = new Set(groups.map((group) => group.key));
  const missing = [...cases.values()].filter((found) => links.has(found.id) && !sheetKeys.has(found.key)).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const found of missing) {
    counts.missing++;
    rows.push({ row: null, key: found.key, title: found.title.slice(0, 300), class: "missing", differs: [], errors: [], warnings: [] });
  }
  return { sheet: source.sheet, counts, rows, record };
}

export interface ApplyResult {
  created: number;
  updated: number;
  linked: number;
  skipped: number;
  /** The rows the preview offered to write (`new`, `changed`) that this apply left, with why. */
  rows: Array<{ row: number; key: string; class: "edited-here" | "key-exists" | "invalid"; code?: "unknown-requirement" }>;
}

/**
 * Writes a stored preview (TB-055b, ADR 0073) in one BEGIN IMMEDIATE transaction, so neither an HTTP save nor the CLI lands
 * between a row's check and its write. Every expected skip is checked before the row's write, so no InputError is caught
 * halfway; an unexpected error rolls the whole apply back. Never reads the file. The caller consumes the preview id first.
 */
export function applyWorkbookPreview(db: Db, projectId: string, record: PreviewRecord, fileName: string): ApplyResult {
  getProject(db, projectId);
  // ponytail: synchronous, so 5,000 new rows block the event loop for a second or two on the single-user local server;
  // split into batches if that is ever measured as too slow.
  return transaction(
    db,
    () => {
      const result: ApplyResult = { created: 0, updated: 0, linked: 0, skipped: 0, rows: [] };
      // Once, inside the lock. Exact keys, like the cases table's UNIQUE (project_id, key).
      const cases = new Map(
        (db.prepare("SELECT id, key, version FROM cases WHERE project_id = ?").all(projectId) as Array<{ id: string; key: string; version: number }>).map((found) => [
          found.key,
          found,
        ]),
      );
      const versions = new Map([...cases.values()].map((found) => [found.id, found.version]));
      const requirements = new Set((db.prepare("SELECT key FROM requirements WHERE project_id = ?").all(projectId) as Array<{ key: string }>).map((item) => item.key));
      const now = new Date().toISOString();
      const link = db.prepare(
        "INSERT INTO workbook_links (case_id, project_id, hash, version, applied_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (case_id) DO UPDATE SET hash = excluded.hash, version = excluded.version, applied_at = excluded.applied_at",
      );
      const skip = (row: PreviewRecord["rows"][number], rowClass: ApplyResult["rows"][number]["class"], code?: "unknown-requirement") =>
        result.rows.push({ row: row.row, key: row.key, class: rowClass, ...(code ? { code } : {}) });

      for (const row of record.rows) {
        if (!row.input || !row.hash) continue;
        const unknown = row.input.requirementKeys.some((key) => !requirements.has(key));
        if (row.class === "new") {
          if (cases.has(row.key)) skip(row, "key-exists");
          else if (unknown) skip(row, "invalid", "unknown-requirement");
          else {
            const made = createCase(db, projectId, row.input, "import");
            link.run(made.id, projectId, row.hash, made.version, now);
            result.created++;
          }
        } else if (row.class === "changed" && row.caseId) {
          // Criterion 41: saved (a new version) or deleted since the preview.
          if (versions.get(row.caseId) !== row.caseVersion) skip(row, "edited-here");
          else if (unknown) skip(row, "invalid", "unknown-requirement");
          else {
            const current = getCase(db, row.caseId);
            // Only the mapped fields: the whole input holds defaults for the unmapped ones, and updateCase merges it over the case.
            const patch: Record<string, unknown> = { key: row.input.key };
            for (const field of record.mapped) patch[field] = row.input[field as keyof typeof row.input];
            // Keep each stored step's test data where the step at that index is the same, as importCanonicalCases does.
            if (record.mapped.includes("steps"))
              patch.steps = row.input.steps.map((step, index) => {
                const was = current.steps[index];
                return was?.data && was.action === step.action && was.expected === step.expected ? { ...step, data: was.data } : step;
              });
            const after = updateCase(db, row.caseId, patch);
            link.run(row.caseId, projectId, row.hash, after.version, now);
            if (after.version !== current.version) result.updated++;
          }
        } else if (row.class === "unchanged" && row.relink && row.caseId && versions.get(row.caseId) === row.caseVersion) {
          link.run(row.caseId, projectId, row.hash, row.caseVersion, now);
          result.linked++;
        }
      }
      result.skipped = result.rows.length;
      // Criterion 60: the file name and counts, never a key, a folder path or cell text.
      audit(db, "workbook.apply", projectId, { projectId, fileName, created: result.created, updated: result.updated, linked: result.linked, skipped: result.skipped });
      return result;
    },
    true,
  );
}
