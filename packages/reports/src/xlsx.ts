// Spreadsheets with a Summary sheet first and the data after it.
import { facts } from "./facts.ts";
import { pctText } from "./html.ts";
import { executorText, notExecuted, type ReportData, type ReportKind } from "./model.ts";

type Row = Array<string | number>;

/**
 * Numbers stay numbers so a reader can sort and sum. Text cells are written as text, never as formulas
 * (a formula needs an explicit formula type), so values that start with = + - @ are safe as they are.
 * The first row of each sheet is the header, in bold.
 */
export async function workbook(sheets: Array<{ name: string; rows: Row[] }>): Promise<Buffer> {
  const writeExcelFile = (await import("write-excel-file/node")).default;
  return writeExcelFile(
    sheets.map((sheet) => ({
      sheet: sheet.name,
      data: sheet.rows.map((row, index) => row.map((value) => (typeof value === "number" ? { value, type: Number } : { value, type: String, ...(index === 0 ? { fontWeight: "bold" } : {}) }))),
    })) as never,
  ).toBuffer();
}

/** Run and cycle spreadsheets; cases keep their import format (packages/cases). */
export function reportSheets(kind: ReportKind, d: ReportData): Array<{ name: string; rows: Row[] }> {
  const summary: Row[] = [
    ["Report", kind === "run" ? "Test run report" : "Manual QC report"],
    ["Project", d.project],
    ["Release", d.release ?? ""],
    ["Prepared by", d.author],
    ["Generated", d.generatedAt],
  ];
  if (kind === "run" && d.run) {
    const r = d.run;
    summary.push(["Suite", r.label], ["Run", r.id], ["Started", r.createdAt], ["Environment", r.environment ?? ""], ["Cases", r.total], ["Passed", r.passed], ["Failed", r.failed], ["Flaky", r.flaky], ["Skipped", r.skipped], ["Pass rate", pctText(r.passed, r.total)], ["Duration (s)", Math.round(r.durationMs / 1000)]);
    return [
      { name: "Summary", rows: summary },
      { name: "Results", rows: [["Case", "Title", "Status", "Flaky", "Retries", "Duration (ms)", "Message"], ...r.results.map((x) => [x.caseId, x.title, x.status, x.flaky ? "yes" : "", x.retries, x.durationMs, x.message ?? ""])] },
    ];
  }
  if (kind === "cycle" && d.cycle) {
    const c = d.cycle;
    const f = facts(d);
    summary.push(["Cycle", c.name], ["Status", c.status], ...(d.manual?.testers ?? []).map((x): Row => ["Tester", `${x.name}: ${x.executed} executed, ${x.failed} failed`]), ...Object.entries(c.counts).map(([key, value]): Row => [key === "untested" ? "Not run" : key[0]!.toUpperCase() + key.slice(1), value]), ["Executed", pctText(f.manualDone, f.manualTotal)]);
    if (notExecuted(c)) summary.push(["Not executed", notExecuted(c)!]);
    return [
      { name: "Summary", rows: summary },
      { name: "Cases", rows: [["Case", "Title", "Module", "Priority", "Result", "Executed", "Defect", "Note", "Executed by", "Evidence"], ...c.items.map((i) => [i.key, i.title, i.module, i.priority, i.status, i.executedAt ?? "", i.defectKey ?? "", i.note, executorText(i), i.evidence.join(", ")])] },
      { name: "Steps", rows: [["Case", "Step", "Action", "Expected", "Actual", "Result"], ...c.items.flatMap((i) => i.steps.map((s, x): Row => [i.key, x + 1, s.action, s.expected, s.actual, s.status]))] },
    ];
  }
  return [{ name: "Summary", rows: summary }];
}
