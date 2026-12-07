import { ApiError, errorMessage, MESSAGES, request } from "./api";

// Workbook source (TB-055a, ADR 0072; apply TB-055b, ADR 0073): a project reads its cases from a local .xlsx, read-only, and applies a checked preview. Local mode only: a hosted server answers 404.

export type Layout = "one-cell" | "row-per-step";

export const MAPPING_FIELDS = [
  "key", "title", "folder", "category", "priority", "status", "owner", "preconditions", "stepAction", "stepExpected",
  "objective", "testData", "postconditions", "tags", "requirementKeys", "riskKeys", "executionType", "estimateMinutes",
] as const;
export type MappingField = (typeof MAPPING_FIELDS)[number];

export const FIELD_LABELS: Record<MappingField, string> = {
  key: "Key",
  title: "Title",
  folder: "Folder",
  category: "Category",
  priority: "Priority",
  status: "Status",
  owner: "Owner",
  preconditions: "Preconditions",
  stepAction: "Steps",
  stepExpected: "Expected results",
  objective: "Objective",
  testData: "Test data",
  postconditions: "Postconditions",
  tags: "Tags",
  requirementKeys: "Requirement keys",
  riskKeys: "Risk keys",
  executionType: "Execution type",
  estimateMinutes: "Estimate (minutes)",
};

/** The fields whose workbook words can be mapped to a Test Bench value, with those values (as `packages/core/src/cases.ts` lists them). */
export const VALUE_FIELDS = ["category", "priority", "status"] as const;
export type ValueField = (typeof VALUE_FIELDS)[number];
export const VALUE_CHOICES: Record<ValueField, string[]> = {
  category: ["functional", "authentication", "authorization", "security", "accessibility", "performance", "visual", "regression"],
  priority: ["blocker", "critical", "high", "medium", "low"],
  status: ["draft", "ready", "deprecated"],
};

export type ValueMap = Partial<Record<ValueField, Record<string, string>>>;

export interface WorkbookSource {
  path: string;
  fileName: string;
  sheet: string | null;
  headerRow: number;
  layout: Layout;
  mapping: Partial<Record<MappingField, string>>;
  values: ValueMap;
  updatedAt: string;
}

/** `filePicker`: the desktop shell can open the file dialog. */
export interface WorkbookState {
  source: WorkbookSource | null;
  filePicker: boolean;
}

export type RowClass = "new" | "changed" | "unchanged" | "invalid" | "edited-here" | "key-exists" | "missing";

/** `value` comes only with `value-unmapped`. */
export interface RowIssue {
  row: number;
  key: string;
  field: string;
  code: string;
  value?: string;
}

export interface PreviewRow {
  row: number | null;
  key: string;
  title: string;
  class: RowClass;
  differs: string[];
  errors: RowIssue[];
  warnings: RowIssue[];
}

export interface Preview {
  previewId: string;
  sheet: string;
  counts: Record<RowClass, number>;
  rows: PreviewRow[];
  /** The chosen file's modified time (ISO 8601). */
  modifiedAt: string;
  /** Possible sync-client copies next to the file: by name, at most 20. Their content is never read. */
  conflictCopies: Array<{ name: string; modifiedAt: string }>;
}

/** A row of the preview that apply did not write; `code` only with `invalid`. */
export interface ApplyRow {
  row: number;
  key: string;
  class: "edited-here" | "key-exists" | "invalid";
  code?: "unknown-requirement";
}

export interface ApplyResult {
  created: number;
  updated: number;
  linked: number;
  skipped: number;
  rows: ApplyRow[];
}

export interface MappingBody {
  sheet: string;
  headerRow: number;
  layout: Layout;
  mapping: Partial<Record<MappingField, string>>;
  values: ValueMap;
}

const base = (projectId: string) => `/projects/${projectId}/workbook`;

export const workbookApi = {
  get: (projectId: string) => request<WorkbookState>("GET", base(projectId)),
  /** Reads the file (the server copies it first): the visible sheet names. */
  setPath: (projectId: string, path: string) => request<WorkbookState & { sheets: string[] }>("PUT", base(projectId), { path }),
  remove: (projectId: string) => request<void>("DELETE", base(projectId)),
  /** Without `sheet`: only the sheet names (`headers` is null). */
  headers: (projectId: string, sheet?: string, headerRow?: number) => {
    const query = new URLSearchParams();
    if (sheet) query.set("sheet", sheet);
    if (sheet && headerRow !== undefined) query.set("headerRow", String(headerRow));
    const text = query.toString();
    return request<{ sheets: string[]; headers: string[] | null }>("GET", base(projectId) + "/headers" + (text ? "?" + text : ""));
  },
  setMapping: (projectId: string, body: MappingBody) => request<WorkbookState>("PUT", base(projectId) + "/mapping", body),
  preview: (projectId: string) => request<Preview>("POST", base(projectId) + "/preview"),
  /** Writes the new and changed rows of the shown check; the id is used up by the call, whatever the answer. */
  apply: (projectId: string, previewId: string) => request<ApplyResult>("POST", base(projectId) + "/apply", { previewId }),
  /** The desktop shell's file dialog; `path` is null when the person cancels. */
  pick: (projectId: string) => request<{ path: string | null }>("POST", base(projectId) + "/picker"),
};

export const LIMIT_TEXTS: Record<string, string> = {
  rows: "The sheet has more than 5,000 data rows, or data far below the header. Remove the extra rows or split the workbook.",
  columns: "The sheet has data beyond column 256. Remove the extra columns or split the workbook.",
  bytes: "The file is larger than 25 MiB. Remove images or unused sheets, or split the workbook.",
  archive: "The workbook holds too much content to read safely. Remove images, unused sheets or very long cell text, or split it.",
};

// Static sentences: errorMessage() shows these anywhere; `workbookMessage` adds the header, field or limit from `detail`.
Object.assign(MESSAGES, {
  "workbook-unavailable": "The workbook could not be read. It may be open in Excel or still syncing. Try again in a moment.",
  "workbook-invalid": "This file cannot be used. Choose a regular .xlsx file outside Test Bench's data folder, not a link to one.",
  "workbook-format": "Choose an .xlsx workbook. A password-protected or damaged file cannot be read.",
  "workbook-active-content": "This workbook has macros, links to other files or data connections. Save a copy as a plain .xlsx without them.",
  "workbook-timeout": "Reading the workbook took too long. If it is stored online only, let it finish downloading, then try again.",
  "workbook-too-large": "The workbook is larger than Test Bench reads. Remove unused rows, columns or sheets, or split it.",
  "workbook-not-set": "Choose a workbook first.",
  "workbook-busy": "The workbook is being read or applied. Wait a moment, then try again.",
  "preview-missing": "This check is no longer current. It expired, the mapping changed or it was already applied. Press Check workbook again.",
  "sheet-invalid": "This sheet is hidden or not in the workbook. Choose another sheet.",
  "sheet-missing": "The saved sheet is no longer in the workbook. Choose another sheet, then save the mapping again.",
  "mapping-incomplete": "Choose a column for Key and for Title. Map Steps and Expected results together or not at all.",
  "mapping-invalid": "Two fields use the same column. Give each field its own column.",
  "column-missing": "A mapped column is not in the header row. It may have been renamed. Read the headers again and update the mapping.",
  "column-ambiguous": "A mapped header appears more than once in the header row. Rename one of them in the workbook.",
  "key-missing": "The key cell is empty.",
  "key-duplicate": "The same key is used by more than one case in the sheet.",
  "steps-mismatch": "Steps and expected results have different numbers of lines.",
  "group-conflict": "A later row of this case holds a different value. Clear it or make it match the first row.",
  "value-unmapped": "This value has no mapping. Add it under Value mapping.",
  "no-cached-value": "The cell holds a formula with no saved value. It is read as empty.",
  "workbook-unknown-requirement": "A requirement this row links was removed after the check.",
  "cached-error": "The cell holds an error value. It is read as empty.",
});

// Display only: a header with line breaks or tabs reads on one line.
const quoted = (text: string | undefined) => (text ? `"${text.replace(/\s+/g, " ").trim()}"` : "");

/** The sentence for a failed workbook request: the plain message, with the header, field or limit that `detail` names. */
export function workbookMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return errorMessage(error);
  const { detail } = error;
  switch (error.message) {
    case "workbook-too-large":
      return (detail && LIMIT_TEXTS[detail]) || MESSAGES["workbook-too-large"]!;
    case "mapping-incomplete": {
      const field = FIELD_LABELS[detail as MappingField];
      if (detail === "key" || detail === "title") return `Choose a column for ${field}.`;
      if (detail === "stepAction" || detail === "stepExpected") return "Map Steps and Expected results together, or leave both as Not mapped.";
      return MESSAGES["mapping-incomplete"]!;
    }
    case "mapping-invalid":
      return detail ? `Two fields use the column ${quoted(detail)}. Give each field its own column.` : MESSAGES["mapping-invalid"]!;
    case "column-missing":
      return detail ? `The column ${quoted(detail)} is not in the header row. It may have been renamed. Read the headers again and update the mapping.` : MESSAGES["column-missing"]!;
    case "column-ambiguous":
      return detail ? `The header ${quoted(detail)} appears more than once in the header row. Rename one of them in the workbook.` : MESSAGES["column-ambiguous"]!;
    default:
      return errorMessage(error);
  }
}

const ISSUE_LABELS: Record<string, string> = { ...FIELD_LABELS, steps: "Steps", automation: "Automation link" };

/** "<field label>: <message>" for one row error or warning; `value-unmapped` names the workbook column and the value. */
export function issueText(issue: RowIssue, mapping: WorkbookSource["mapping"] = {}): string {
  const label = ISSUE_LABELS[issue.field] ?? issue.field;
  if (issue.code === "value-unmapped") {
    const column = mapping[issue.field as MappingField];
    return `${label}: ${quoted(issue.value)}${column ? ` in column ${quoted(column)}` : ""} has no mapping. Add it under Value mapping.`;
  }
  return `${label}: ${MESSAGES[issue.code] ?? MESSAGES.invalid!}`;
}

export const CLASS_LABELS: Record<RowClass, string> = {
  new: "New",
  changed: "Changed",
  unchanged: "Unchanged",
  invalid: "Invalid",
  "edited-here": "Edited here",
  "key-exists": "Key exists",
  missing: "Not in workbook",
};
export const CLASS_ORDER: RowClass[] = ["new", "changed", "unchanged", "invalid", "edited-here", "key-exists", "missing"];
