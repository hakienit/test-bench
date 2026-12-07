// Report exports: one handler for every kind. The format must be one the kind offers (HTML always),
// the layout is a person's choice (executive, formal, analysis); PDF prints the HTML in a local browser,
// or in the hosted `pdf` container (ADR 0002). The cases export also has a local-only workbook layout (TB-055c).
import { join } from "node:path";
import { exportCases, runReport } from "@test-bench/cases";
import { a11yReportData, allResults, audit, canonicalCases, type CycleItem, cycleItems, getCycle, getProject, getRun, InputError, listCases, NotFoundError, text } from "@test-bench/core";
import {
  casesWorkbookSheet,
  type ConformanceData,
  conformanceDocx,
  conformanceHtml,
  DEFAULT_STYLE,
  htmlToPdf,
  PDF_ROW_LIMIT,
  pdfRows,
  REPORT_FORMATS,
  REPORT_STYLES,
  type ReportFormat,
  type ReportKind,
  type ReportStyle,
  renderDocx,
  renderHtml,
  ReportError,
  reportSheets,
  workbook,
} from "@test-bench/reports";
import { type ApiContext, Download, isoDate, query, type Route, shownRun, shownSteps } from "./api.ts";
import { HttpError } from "./http.ts";
import { buildReportData } from "./report-data.ts";
import { withoutLink } from "./routes-management.ts";

const ID = "([0-9a-f-]{36})";
const RUN = "(RUN-[0-9TZ]+-[A-F0-9]{8})";
const TYPES: Record<ReportFormat, string> = {
  html: "text/html; charset=utf-8",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  csv: "text/csv; charset=utf-8",
  json: "application/json",
};

interface Target {
  kind: ReportKind;
  projectId: string;
  name: string;
  runId?: string;
  cycleId?: string;
}

/**
 * `layout=workbook` on the cases export (TB-055c): local mode only, XLSX only, optional `cycleId` for the result columns.
 * Hosted instances refuse it for every account before any cycle is read; an unknown cycle and another project's cycle
 * answer the same 400, so the reply does not tell which ids exist.
 */
async function casesWorkbook(c: ApiContext, projectId: string, format: ReportFormat, params: URLSearchParams): Promise<Buffer> {
  if (c.user || params.get("layout") !== "workbook" || format !== "xlsx") throw new InputError("layout", "invalid");
  const cycleId = params.get("cycleId");
  let items: CycleItem[] = [];
  if (cycleId) {
    try {
      if (getCycle(c.db, cycleId).projectId !== projectId) throw new InputError("cycleId", "invalid");
    } catch (error) {
      throw error instanceof NotFoundError ? new InputError("cycleId", "invalid") : error;
    }
    items = cycleItems(c.db, cycleId);
  }
  return workbook([casesWorkbookSheet(listCases(c.db, projectId), items)]);
}

async function exportReport(c: ApiContext, target: Target, params: URLSearchParams): Promise<Download> {
  const format = params.get("format") as ReportFormat;
  if (!REPORT_FORMATS[target.kind].includes(format)) throw new InputError("format", "invalid");
  const style = (params.get("style") ?? DEFAULT_STYLE[target.kind]) as ReportStyle;
  if (!REPORT_STYLES.includes(style)) throw new InputError("style", "invalid");
  const release = text(params.get("release") ?? undefined, "release", 80, false);
  const author = text(params.get("author") ?? undefined, "author", 80, false);
  const filename = `${target.name}.${format}`;

  if (target.kind === "cases" && params.has("layout")) return new Download(await casesWorkbook(c, target.projectId, format, params), TYPES.xlsx, filename);

  // Data-only formats keep their existing shapes: run results as rows, cases in the import format.
  if (target.kind === "cases" && (format === "xlsx" || format === "csv" || format === "json")) {
    // External accounts get no automation link (ADR 0029): null in JSON, an empty automation_json cell.
    const file = await exportCases(format, canonicalCases(listCases(c.db, target.projectId).map((item) => withoutLink(c, item))));
    return new Download(file.buffer, file.type, filename);
  }
  if (target.kind === "run" && (format === "csv" || format === "json")) {
    const run = getRun(c.db, target.runId!);
    const file = await runReport(format, getProject(c.db, run.projectId).name, [{ ...shownRun(c, run), results: shownSteps(c, allResults(c.db, run.id)) }]);
    return new Download(file.buffer, file.type, filename);
  }

  const data = buildReportData(c.db, {
    projectId: target.projectId,
    kind: target.kind,
    runId: target.runId,
    cycleId: target.cycleId,
    // Release readiness only; checked against the route's project in buildReportData (400 invalid otherwise).
    planId: target.kind === "gate" ? (params.get("planId") ?? undefined) : undefined,
    from: isoDate(params.get("from"), "from"),
    to: isoDate(params.get("to"), "to"),
    release,
    author,
    shownRecord: (run) => shownRun(c, run).record,
    shownResults: (results) => shownSteps(c, results),
    external: c.user?.kind === "external",
  });
  let buffer: Buffer;
  if (format === "html") buffer = Buffer.from(renderHtml(target.kind, style, data), "utf8");
  else if (format === "docx") buffer = await renderDocx(target.kind, data);
  else if (format === "xlsx") buffer = await workbook(reportSheets(target.kind, data));
  else {
    // Before any browser or socket call (ADR 0014): a long list prints for minutes.
    if (pdfRows(target.kind, data) > PDF_ROW_LIMIT) throw new HttpError(503, "pdf-too-large");
    try {
      buffer = await htmlToPdf(renderHtml(target.kind, style, data, { print: true }), join(c.dataDir, "tmp"), process.env, { socket: c.pdfSocket });
    } catch (error) {
      // Not the request's fault: this computer cannot print right now.
      if (error instanceof ReportError) throw new HttpError(503, error.message);
      throw error;
    }
  }
  return new Download(buffer, TYPES[format], filename);
}

const stamp = () => new Date().toISOString().slice(0, 10);

/**
 * The accessibility conformance report (TB-080b, ADR 0071), built on request and never stored. The format is checked
 * first (`format-invalid`, not the `invalid` of the other reports); an external account gets it without the recorder
 * and evidence names, blanked here before rendering. The audit entry is written once the file is built.
 */
async function conformanceReport(c: ApiContext, projectId: string, params: URLSearchParams): Promise<Download> {
  const format = params.get("format");
  if (format !== "html" && format !== "pdf" && format !== "docx") throw new InputError("format", "format-invalid");
  const report = a11yReportData(c.db, projectId);
  // Every account that is not internal; local mode (no user) keeps the names.
  const external = Boolean(c.user) && c.user!.kind !== "internal";
  const data: ConformanceData = {
    ...report,
    generatedAt: new Date().toISOString(),
    rows: external ? report.rows.map((row) => ({ ...row, by: null, evidence: [] })) : report.rows,
  };
  let buffer: Buffer;
  if (format === "html") buffer = Buffer.from(conformanceHtml(data), "utf8");
  else if (format === "docx") buffer = await conformanceDocx(data);
  else
    try {
      buffer = await htmlToPdf(conformanceHtml(data, { print: true }), join(c.dataDir, "tmp"), process.env, { socket: c.pdfSocket });
    } catch (error) {
      if (error instanceof ReportError) throw new HttpError(503, error.message);
      throw error;
    }
  audit(c.db, "a11y.report", projectId, { projectId, target: data.target.id, format });
  return new Download(buffer, TYPES[format], `${data.project}-accessibility-${data.target.id}-${stamp()}.${format}`);
}

export const reportRoutes: Route[] = [
  [
    "GET",
    new RegExp(`^/api/v1/runs/${RUN}/report$`),
    async (c, [id], r) => {
      const run = getRun(c.db, id!);
      return exportReport(c, { kind: "run", projectId: run.projectId, runId: run.id, name: `${run.id}-report` }, query(r));
    },
  ],
  [
    "GET",
    new RegExp(`^/api/v1/cycles/${ID}/report$`),
    async (c, [id], r) => {
      const cycle = getCycle(c.db, id!);
      return exportReport(c, { kind: "cycle", projectId: cycle.projectId, cycleId: cycle.id, name: `cycle-${cycle.name}` }, query(r));
    },
  ],
  [
    "GET",
    new RegExp(`^/api/v1/projects/${ID}/cases/export$`),
    async (c, [id], r) => exportReport(c, { kind: "cases", projectId: id!, name: `${getProject(c.db, id!).name}-cases-${stamp()}` }, query(r)),
  ],
  [
    "GET",
    new RegExp(`^/api/v1/projects/${ID}/reports/(summary|gate)$`),
    async (c, [id, kind], r) =>
      exportReport(c, { kind: kind as ReportKind, projectId: id!, name: `${getProject(c.db, id!).name}-${kind === "gate" ? "release-gate" : "test-summary"}-${stamp()}` }, query(r)),
  ],
  ["GET", new RegExp(`^/api/v1/projects/${ID}/accessibility/report$`), (c, [id], r) => conformanceReport(c, id!, query(r))],
];
