export const LIMITS = Object.freeze({
  uploadBytes: 10 * 1024 * 1024,
  canonicalBytes: 2 * 1024 * 1024,
  cases: 500,
  stepsPerCase: 100,
  fieldCharacters: 10_000,
  jsonDepth: 16,
  rows: 500,
  columns: 64,
  zipEntries: 2_000,
  expandedBytes: 40 * 1024 * 1024,
  zipRatio: 100,
  pdfPages: 20,
  documentTextBytes: 2 * 1024 * 1024,
  docxParagraphsAndRows: 1_000,
  // Document mode (TB-058, ADR 0039): requirements documents run longer than a case file.
  documentPdfPages: 100,
  documentSheets: 10,
  documentParagraphsAndRows: 20_000,
  documentDeadlineMs: 15_000,
  documentOutputBytes: 4 * 1024 * 1024,
  // Workbook mode (TB-055, ADR 0072): a team workbook read through a private copy. Rows, reach and columns count on
  // the chosen sheet only; text is the cell text that leaves the worker, counted before JSON.
  workbookBytes: 25 * 1024 * 1024,
  workbookRows: 5_000,
  workbookRowReach: 20_000,
  workbookColumns: 256,
  workbookTextBytes: 16 * 1024 * 1024,
  workbookOutputBytes: 24 * 1024 * 1024,
  workbookDeadlineMs: 15_000,
});

// Template v1 columns: a table with exactly these still imports (ADR 0030).
export const CASE_HEADERS_V1 = Object.freeze([
  "id",
  "module",
  "title",
  "category",
  "priority",
  "preconditions_json",
  "steps_json",
  "tags_json",
]);

// Template v2 (TB-050, ADR 0030): the v1 columns, then the case's other fields.
export const CASE_HEADERS = Object.freeze([
  ...CASE_HEADERS_V1,
  "owner",
  "status",
  "requirement_keys_json",
  "risk_keys_json",
  "objective",
  "test_data_json",
  "postconditions_json",
  "execution_type",
  "estimate_minutes",
  "automation_json",
]);

const CATEGORIES = new Set([
  "functional",
  "authentication",
  "authorization",
  "security",
  "accessibility",
  "performance",
  "visual",
  "regression",
]);
const PRIORITIES = new Set(["blocker", "critical", "high", "medium", "low"]);
const CASE_ID =
  /^(?:[A-Z]{1,8}\d{2}|[A-Z][A-Z0-9]{0,9}(?:-[A-Z0-9]{1,12}){1,2})$/;

export class ImportError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function fail(code) {
  throw new ImportError(code);
}

export function assertJsonDepth(text) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const char of text) {
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{" || char === "[") {
      depth += 1;
      if (depth > LIMITS.jsonDepth) fail("JSON_DEPTH");
    } else if (char === "}" || char === "]") depth -= 1;
  }
  if (inString || depth !== 0) fail("JSON_INVALID");
}

export function parseLimitedJson(text, maxBytes = LIMITS.canonicalBytes) {
  if (Buffer.byteLength(text, "utf8") > maxBytes) fail("JSON_SIZE");
  assertJsonDepth(text);
  try {
    return JSON.parse(text);
  } catch {
    fail("JSON_INVALID");
  }
}

function text(value, field) {
  if (typeof value !== "string") fail("CASE_INVALID");
  const normalized = value.replace(/\r\n?/g, "\n");
  if ([...normalized].length > LIMITS.fieldCharacters) fail("FIELD_TOO_LONG");
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(normalized))
    fail("CASE_INVALID");
  if (field === "id" && !CASE_ID.test(normalized)) fail("CASE_ID_INVALID");
  return normalized.trim();
}

function stringArray(value, max, required = false) {
  if (value === undefined && !required) return [];
  if (!Array.isArray(value) || value.length > max) fail("CASE_INVALID");
  return value.map((item) => text(item));
}

function objectKeys(value, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail("CASE_INVALID");
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    fail("CASE_INVALID");
}

const V1_KEYS = ["id", "module", "title", "category", "priority", "preconditions", "steps", "tags"];
const V2_KEYS = [
  ...V1_KEYS,
  "owner",
  "status",
  "requirementKeys",
  "riskKeys",
  "objective",
  "testData",
  "postconditions",
  "executionType",
  "estimateMinutes",
  "automation",
];

// Shape and limits only: the case rules of core decide values (ADR 0030), so an
// estimate that is not a number stays text and core refuses it with the case key.
function estimate(value) {
  if (value === undefined || value === null || value === "") return null;
  return typeof value === "number" ? value : text(value);
}

function automation(value) {
  if (value === undefined || value === null) return null;
  objectKeys(value, ["specFile", "testTitle", "commit", "forVersion"]);
  const link = {
    specFile: text(value.specFile ?? ""),
    testTitle: text(value.testTitle ?? ""),
    commit: value.commit === undefined || value.commit === null ? null : text(value.commit) || null,
  };
  if (value.forVersion !== undefined && value.forVersion !== null) {
    if (typeof value.forVersion !== "number") fail("CASE_INVALID");
    link.forVersion = value.forVersion;
  }
  return link;
}

/**
 * Schema 1 or 2 (ADR 0030), keys strict per version. A v1 case carries no v2 keys (an existing
 * case keeps its own); a v2 case carries all of them, an absent key as its empty value.
 */
export function normalizeCases(payload) {
  objectKeys(payload, ["schemaVersion", "cases"]);
  const v2 = payload.schemaVersion === 2;
  if ((payload.schemaVersion !== 1 && !v2) || !Array.isArray(payload.cases))
    fail("CASE_INVALID");
  if (payload.cases.length < 1 || payload.cases.length > LIMITS.cases)
    fail("CASE_COUNT");
  const ids = new Set();
  const cases = payload.cases.map((source) => {
    objectKeys(source, v2 ? V2_KEYS : V1_KEYS);
    const item = {
      id: text(source.id, "id"),
      // v2 keeps an empty folder and a case without steps, so an export imports again unchanged.
      module: text(v2 ? (source.module ?? "") : source.module, "module"),
      title: text(source.title, "title"),
      category: text(source.category, "category").toLowerCase(),
      priority: text(source.priority, "priority").toLowerCase(),
      preconditions: stringArray(source.preconditions, 100),
      steps: [],
      tags: stringArray(source.tags, 50),
    };
    if ((!v2 && !item.module) || !item.title || !CATEGORIES.has(item.category))
      fail("CASE_INVALID");
    if (!PRIORITIES.has(item.priority)) fail("CASE_INVALID");
    const steps = v2 ? (source.steps ?? []) : source.steps;
    if (
      !Array.isArray(steps) ||
      steps.length < (v2 ? 0 : 1) ||
      steps.length > LIMITS.stepsPerCase
    )
      fail("CASE_INVALID");
    item.steps = steps.map((step) => {
      objectKeys(step, v2 ? ["action", "expected", "data"] : ["action", "expected"]);
      const action = text(step.action, "action");
      const expected = text(step.expected, "expected");
      if (!action || !expected) fail("CASE_INVALID");
      const data = v2 ? text(step.data ?? "", "data") : "";
      return data ? { action, expected, data } : { action, expected };
    });
    if (v2)
      Object.assign(item, {
        owner: text(source.owner ?? ""),
        status: text(source.status ?? ""),
        requirementKeys: stringArray(source.requirementKeys, 50),
        riskKeys: stringArray(source.riskKeys, 50),
        objective: text(source.objective ?? ""),
        testData: stringArray(source.testData, 100),
        postconditions: stringArray(source.postconditions, 100),
        executionType: text(source.executionType ?? "") || "manual",
        estimateMinutes: estimate(source.estimateMinutes),
        automation: automation(source.automation),
      });
    if (!item.id || ids.has(item.id)) fail("CASE_ID_INVALID");
    ids.add(item.id);
    return item;
  });
  const result = { schemaVersion: v2 ? 2 : 1, cases };
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > LIMITS.canonicalBytes)
    fail("CANONICAL_SIZE");
  return result;
}

export function normalizeTabularRows(rows) {
  if (!Array.isArray(rows) || rows.length < 2 || rows.length - 1 > LIMITS.rows)
    fail("ROW_COUNT");
  if (rows.some((row) => !Array.isArray(row) || row.length > LIMITS.columns))
    fail("COLUMN_COUNT");
  const headers = rows[0].map((value) =>
    typeof value === "string" ? value.trim() : "",
  );
  // Exactly the v1 or the v2 columns (ADR 0030).
  const same = (expected) =>
    headers.length === expected.length &&
    headers.every((header, index) => header === expected[index]);
  const v2 = same(CASE_HEADERS);
  if (!v2 && !same(CASE_HEADERS_V1)) fail("TEMPLATE_INVALID");
  const columns = v2 ? CASE_HEADERS : CASE_HEADERS_V1;
  const cases = rows.slice(1).map((row) => {
    if (row.length !== columns.length) fail("TEMPLATE_INVALID");
    const values = row.map((value) => {
      if (value === null || value === undefined) return "";
      // A spreadsheet keeps a typed number (an estimate) as a number cell.
      if (typeof value === "number" && Number.isFinite(value)) return String(value);
      if (typeof value !== "string") fail("TEMPLATE_INVALID");
      return value;
    });
    if (values.some((value) => [...value].length > LIMITS.fieldCharacters))
      fail("FIELD_TOO_LONG");
    const record = Object.fromEntries(
      columns.map((key, index) => [key, values[index]]),
    );
    const item = {
      id: record.id,
      module: record.module,
      title: record.title,
      category: record.category,
      priority: record.priority,
      preconditions: parseLimitedJson(record.preconditions_json || "[]"),
      steps: parseLimitedJson(record.steps_json || "[]"),
      tags: parseLimitedJson(record.tags_json || "[]"),
    };
    if (v2) {
      const minutes = record.estimate_minutes.trim();
      Object.assign(item, {
        owner: record.owner,
        status: record.status,
        requirementKeys: parseLimitedJson(record.requirement_keys_json || "[]"),
        riskKeys: parseLimitedJson(record.risk_keys_json || "[]"),
        objective: record.objective,
        testData: parseLimitedJson(record.test_data_json || "[]"),
        postconditions: parseLimitedJson(record.postconditions_json || "[]"),
        executionType: record.execution_type,
        // "" none, digits a number; anything else stays text for core to refuse.
        estimateMinutes: /^\d+$/.test(minutes) ? Number(minutes) : minutes,
        automation: record.automation_json.trim()
          ? parseLimitedJson(record.automation_json)
          : null,
      });
    }
    return item;
  });
  return normalizeCases({ schemaVersion: v2 ? 2 : 1, cases });
}

/** Template v2 rows; a case without the v2 keys gets their empty values. */
export function rowsFromCases(cases) {
  return [
    [...CASE_HEADERS],
    ...cases.map((item) => [
      item.id,
      item.module,
      item.title,
      item.category,
      item.priority,
      JSON.stringify(item.preconditions),
      JSON.stringify(item.steps),
      JSON.stringify(item.tags),
      item.owner ?? "",
      item.status ?? "",
      JSON.stringify(item.requirementKeys ?? []),
      JSON.stringify(item.riskKeys ?? []),
      item.objective ?? "",
      JSON.stringify(item.testData ?? []),
      JSON.stringify(item.postconditions ?? []),
      item.executionType ?? "manual",
      String(item.estimateMinutes ?? ""),
      item.automation ? JSON.stringify(item.automation) : "",
    ]),
  ];
}
