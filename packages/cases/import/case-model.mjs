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
});

export const CASE_HEADERS = Object.freeze([
  "id",
  "module",
  "title",
  "category",
  "priority",
  "preconditions_json",
  "steps_json",
  "tags_json",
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

export function normalizeCases(payload) {
  objectKeys(payload, ["schemaVersion", "cases"]);
  if (payload.schemaVersion !== 1 || !Array.isArray(payload.cases))
    fail("CASE_INVALID");
  if (payload.cases.length < 1 || payload.cases.length > LIMITS.cases)
    fail("CASE_COUNT");
  const ids = new Set();
  const cases = payload.cases.map((source) => {
    objectKeys(source, [
      "id",
      "module",
      "title",
      "category",
      "priority",
      "preconditions",
      "steps",
      "tags",
    ]);
    const item = {
      id: text(source.id, "id"),
      module: text(source.module, "module"),
      title: text(source.title, "title"),
      category: text(source.category, "category").toLowerCase(),
      priority: text(source.priority, "priority").toLowerCase(),
      preconditions: stringArray(source.preconditions, 100),
      steps: [],
      tags: stringArray(source.tags, 50),
    };
    if (!item.module || !item.title || !CATEGORIES.has(item.category))
      fail("CASE_INVALID");
    if (!PRIORITIES.has(item.priority)) fail("CASE_INVALID");
    if (
      !Array.isArray(source.steps) ||
      source.steps.length < 1 ||
      source.steps.length > LIMITS.stepsPerCase
    )
      fail("CASE_INVALID");
    item.steps = source.steps.map((step) => {
      objectKeys(step, ["action", "expected"]);
      const action = text(step.action, "action");
      const expected = text(step.expected, "expected");
      if (!action || !expected) fail("CASE_INVALID");
      return { action, expected };
    });
    if (!item.id || ids.has(item.id)) fail("CASE_ID_INVALID");
    ids.add(item.id);
    return item;
  });
  const canonical = JSON.stringify({ schemaVersion: 1, cases });
  if (Buffer.byteLength(canonical, "utf8") > LIMITS.canonicalBytes)
    fail("CANONICAL_SIZE");
  return { schemaVersion: 1, cases };
}

export function normalizeTabularRows(rows) {
  if (!Array.isArray(rows) || rows.length < 2 || rows.length - 1 > LIMITS.rows)
    fail("ROW_COUNT");
  if (rows.some((row) => !Array.isArray(row) || row.length > LIMITS.columns))
    fail("COLUMN_COUNT");
  const headers = rows[0].map((value) =>
    typeof value === "string" ? value.trim() : "",
  );
  if (
    headers.length !== CASE_HEADERS.length ||
    headers.some((header, index) => header !== CASE_HEADERS[index])
  )
    fail("TEMPLATE_INVALID");
  const cases = rows.slice(1).map((row) => {
    if (row.length !== CASE_HEADERS.length) fail("TEMPLATE_INVALID");
    const values = row.map((value) => {
      if (value === null || value === undefined) return "";
      if (typeof value !== "string") fail("TEMPLATE_INVALID");
      return value;
    });
    if (values.some((value) => [...value].length > LIMITS.fieldCharacters))
      fail("FIELD_TOO_LONG");
    const record = Object.fromEntries(
      CASE_HEADERS.map((key, index) => [key, values[index]]),
    );
    return {
      id: record.id,
      module: record.module,
      title: record.title,
      category: record.category,
      priority: record.priority,
      preconditions: parseLimitedJson(record.preconditions_json || "[]"),
      steps: parseLimitedJson(record.steps_json || "[]"),
      tags: parseLimitedJson(record.tags_json || "[]"),
    };
  });
  return normalizeCases({ schemaVersion: 1, cases });
}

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
    ]),
  ];
}
