import { CASE_HEADERS, CASE_HEADERS_V1, type CanonicalCase, rowsFromCases } from "../import/case-model.mjs";
import { runImportWorker } from "../import/worker-process.mjs";

export { sandboxDeadlineMs, useTestDeadline } from "../import/worker-process.mjs";

export type { CanonicalCase };
export const IMPORT_FORMATS = ["json", "csv", "xlsx", "pdf", "docx"] as const;
export type ImportFormat = (typeof IMPORT_FORMATS)[number];
export const EXPORT_FORMATS = ["json", "csv", "xlsx", "pdf", "docx"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export interface FileOutput {
  type: string;
  extension: string;
  buffer: Buffer;
}

const TYPES: Record<ExportFormat, string> = {
  json: "application/json; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

/** Parses an uploaded case file in the sandboxed worker. Errors carry a code and a message for people. */
export async function importCases(format: string, buffer: Buffer) {
  if (!(IMPORT_FORMATS as readonly string[]).includes(format)) return { ok: false as const, code: "FORMAT_INVALID" };
  return runImportWorker(format, buffer);
}

/** Plain text of a PDF or DOCX requirement file, read in the same sandbox as case imports. */
export async function extractText(format: string, buffer: Buffer): Promise<{ ok: true; text: string } | { ok: false; code: string }> {
  if (format !== "pdf" && format !== "docx") return { ok: false, code: "FORMAT_INVALID" };
  const result = (await runImportWorker(format + "-text", buffer)) as { ok: boolean; code?: string; result?: { text?: string } };
  return result.ok && typeof result.result?.text === "string" ? { ok: true, text: result.result.text } : { ok: false, code: result.code ?? "PARSE_FAILED" };
}

// Spreadsheet apps run cells that start with = + - @ as formulas.
function csvSafe(value: unknown) {
  const text = String(value ?? "");
  return /^[\t\r\n ﻿]*[=+\-@]/u.test(text) ? "'" + text : text;
}

async function table(format: "csv" | "xlsx", sheet: string, rows: unknown[][]): Promise<Buffer> {
  if (format === "csv") {
    const { stringify } = await import("csv/sync");
    // Every cell quoted: with a `;` list separator an unquoted `x;=HYPERLINK(...)` splits into a formula cell.
    return Buffer.from(stringify(rows.map((row) => row.map(csvSafe)), { quoted: true }), "utf8");
  }
  const writeExcelFile = (await import("write-excel-file/node")).default;
  return writeExcelFile([{ sheet, data: rows.map((row) => row.map((value) => String(value ?? ""))) }] as never).toBuffer();
}

interface PdfDoc {
  on(event: string, listener: (value: Buffer) => void): void;
  font(name: string): PdfDoc;
  fontSize(size: number): PdfDoc;
  text(value: string, options: object): PdfDoc;
  end(): void;
}

async function pdf(lines: string[]): Promise<Buffer> {
  // pdfkit ships no type definitions; a computed specifier keeps the compiler from looking for them.
  const pdfkit = "pdfkit";
  const PDFDocument = ((await import(pdfkit)) as { default: new (options: object) => PdfDoc }).default;
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 40, size: "A4" });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("error", reject as never);
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.font("Courier").fontSize(9).text(lines.join("\n"), { width: 510 });
    doc.end();
  });
}

async function docx(lines: string[]): Promise<Buffer> {
  const { Document, Packer, Paragraph } = await import("docx");
  return Packer.toBuffer(new Document({ sections: [{ children: lines.map((line) => new Paragraph({ text: line || " " })) }] }));
}

async function output(format: ExportFormat, sheet: string, json: unknown, rows: unknown[][], lines: string[]): Promise<FileOutput> {
  const buffer =
    format === "json"
      ? Buffer.from(JSON.stringify(json, null, 2), "utf8")
      : format === "csv" || format === "xlsx"
        ? await table(format, sheet, rows)
        : format === "pdf"
          ? await pdf(lines)
          : await docx(lines);
  return { type: TYPES[format], extension: format, buffer };
}

const SAMPLE: CanonicalCase = {
  id: "LOGIN-01",
  module: "Authentication",
  title: "User reaches the signed-in workspace",
  category: "authentication",
  priority: "high",
  preconditions: ["A test account is available"],
  steps: [{ action: "Sign in with the test account", expected: "The workspace opens", data: "Account: test user" }],
  tags: ["smoke"],
  owner: "QA team",
  status: "ready",
  // Empty: a requirement key must already exist in the project the template is imported into.
  requirementKeys: [],
  riskKeys: ["RISK-1"],
  objective: "A registered user reaches the workspace",
  testData: ["A test account from the team vault"],
  postconditions: ["The user is signed in"],
  executionType: "automated",
  estimateMinutes: 5,
  automation: { specFile: "e2e/login.spec.ts", testTitle: "LOGIN-01 signs in", commit: null, forVersion: 1 },
};

/** An importable example in each format; PDF and DOCX hold the JSON text. */
export function caseTemplate(format: ExportFormat): Promise<FileOutput> {
  const canonical = { schemaVersion: 2, cases: [SAMPLE] };
  return output(format, "Cases", canonical, rowsFromCases([SAMPLE]), JSON.stringify(canonical, null, 2).split("\n"));
}

/** Cases in the import format, so an export can be edited and imported again. */
export function exportCases(format: ExportFormat, cases: CanonicalCase[]): Promise<FileOutput> {
  // Cases come from the database, already valid; the import limits (case count, size) do not apply to an export.
  const canonical = { schemaVersion: 2, cases };
  const lines = cases.flatMap((item) => [
    `${item.id} · ${item.title} [${item.priority}, ${item.category}]`,
    ...item.steps.map((step, index) => `  ${index + 1}. ${step.action} → ${step.expected}`),
    "",
  ]);
  return output(format, "Cases", canonical, rowsFromCases(cases), lines);
}

export interface ReportRun {
  id: string;
  label: string;
  status: string;
  createdAt: string;
  durationMs: number;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  results: Array<{ caseId: string; title: string; status: string; durationMs: number; errorCode: string | null; message: string | null; note?: string | null }>;
}

const REPORT_HEADERS = ["runId", "run", "runStatus", "startedAt", "durationMs", "caseId", "caseTitle", "caseStatus", "caseDurationMs", "errorCode", "message", "note"];

/** Run or cycle report: one row per case, or per run when it has no cases. */
export function runReport(format: ExportFormat, project: string, runs: ReportRun[]): Promise<FileOutput> {
  const generatedAt = new Date().toISOString();
  const rows: unknown[][] = [REPORT_HEADERS];
  const lines = [project + " test report", "Generated: " + generatedAt, "Runs: " + runs.length, ""];
  for (const run of runs) {
    for (const item of run.results.length ? run.results : [null])
      rows.push([run.id, run.label, run.status, run.createdAt, run.durationMs, item?.caseId ?? "", item?.title ?? "", item?.status ?? "", item?.durationMs ?? "", item?.errorCode ?? "", item?.message ?? "", item?.note ?? ""]);
    lines.push(`${run.label} | ${run.id} | ${run.status} | ${run.passed}/${run.total} passed, ${run.failed} failed, ${run.skipped} skipped | ${Math.round(run.durationMs / 1000)} s`);
    // One line per case; notes and messages stay on their own line so they cannot pose as a case.
    for (const item of run.results) {
      lines.push(`  ${item.caseId} ${item.status}: ${item.title}`);
      if (item.message) lines.push("    Error: " + item.message.replace(/\s*\n\s*/g, " / "));
      if (item.note) lines.push("    Note: " + item.note.replace(/\s*\n\s*/g, " / "));
    }
    lines.push("");
  }
  return output(format, "Report", { schemaVersion: 1, project, generatedAt, runs }, rows, lines);
}

export { CASE_HEADERS, CASE_HEADERS_V1 };
