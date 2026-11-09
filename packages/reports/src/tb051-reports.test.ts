import assert from "node:assert/strict";
import test from "node:test";
import { inflateRawSync } from "node:zlib";
import { type CycleDetail, REPORT_STYLES, type ReportData, type ReportStyle, renderDocx, renderHtml, reportSheets, workbook } from "./index.ts";
import { SAMPLE_REPORT } from "./sample.ts";

// TB-051 slice b, criteria 43-45 and 77-81 at the report layer: no blank sign-off, a deviations list, real executors,
// executor/time/defect/evidence per case, and the count of cases not executed. The testers list, the evidence names read from
// the database and the external-account rule are tested over the database and HTTP in apps/server (tb051b-reports.test.ts).

/** One file of a zip (DOCX, XLSX), through the central directory. */
function unzip(zip: Buffer, name: string): string {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let at = zip.readUInt32LE(end + 16);
  for (let i = zip.readUInt16LE(end + 10); i > 0; i--) {
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const skip = nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    if (zip.toString("utf8", at + 46, at + 46 + nameLength) === name) {
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const data = zip.subarray(start, start + size);
      return (method === 8 ? inflateRawSync(data) : data).toString("utf8");
    }
    at += 46 + skip;
  }
  throw new Error("not in zip: " + name);
}

const pad = (n: number) => String(n).padStart(2, "0");
/** The local day and time the reports print (same rule as the reports' own `when`). */
const stamp = (iso: string) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const AT = { alice: "2026-10-20T08:15:00.000Z", bob: "2026-10-20T09:40:00.000Z", blocked: "2026-10-20T11:05:00.000Z", skipped: "2026-10-20T13:25:00.000Z" };
type Item = CycleDetail["items"][number];
const item = (extra: Partial<Item> & Pick<Item, "key" | "status">): Item => ({
  title: extra.key + " title",
  module: "Checkout",
  priority: "high",
  executedAt: null,
  executedBy: null,
  defectKey: null,
  evidence: [],
  note: "",
  steps: [{ action: "Do it", expected: "It works", status: extra.status, actual: "" }],
  ...extra,
});
const PASSED = item({ key: "OK01", status: "passed", executedAt: AT.alice, executedBy: "Alice B", evidence: ["login-ok.png"] });
const FAILED = item({ key: "BAD01", status: "failed", executedAt: AT.bob, executedBy: "Bob K", defectKey: "BUG-12", note: "total is wrong", evidence: ["total.png", "server.log"] });
const BLOCKED = item({ key: "BLK01", status: "blocked", executedAt: AT.blocked, executedBy: "Alice B", note: "sandbox down" });
const SKIPPED = item({ key: "SKP01", status: "skipped", executedAt: AT.skipped, executedBy: "Bob K", note: "not in this release" });
const UNTESTED = (n: number) => item({ key: `UNT0${n}`, status: "untested" });
// Saved before executors were kept: a status and a time, no executor.
const OLD = item({ key: "OLD01", status: "passed", executedAt: AT.alice, executedBy: null });

function cycleReport(items: Item[], status = "open"): ReportData {
  const counts = { passed: 0, failed: 0, blocked: 0, skipped: 0, untested: 0 };
  for (const x of items) counts[x.status as keyof typeof counts] += 1;
  const cycle: CycleDetail = { name: "Sprint 9", tester: "Free text tester", environment: "staging", createdAt: "2026-10-19T08:00:00.000Z", status, counts, items };
  return { ...SAMPLE_REPORT, cycle, manual: { counts, byModule: [{ name: "Checkout", ...counts }], testers: [] } };
}

/** Everything a person can read in every layout, plus the Word and Excel files of the layouts that have them. */
async function everyFormat(data: ReportData): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const style of REPORT_STYLES) out["html/" + style] = renderHtml("cycle", style as ReportStyle, data);
  out.docx = unzip(await renderDocx("cycle", data), "word/document.xml");
  const xlsx = await workbook(reportSheets("cycle", data));
  out.xlsx = unzip(xlsx, "xl/sharedStrings.xml") + unzip(xlsx, "xl/worksheets/sheet2.xml");
  return out;
}

const section = (html: string, title: string) => new RegExp(`<h2>(?:<span class="n">\\d+</span>)?${title}</h2>([\\s\\S]*?)(?=<h2>|</main>|$)`).exec(html)?.[1];
const NONE = "No failed, blocked, skipped or unexecuted cases.";

test("AC43: a formal cycle report has no blank sign-off table, in HTML or Word", async () => {
  for (const data of [cycleReport([PASSED, FAILED, UNTESTED(1)]), cycleReport([PASSED]), SAMPLE_REPORT]) {
    const html = renderHtml("cycle", "formal", data);
    assert.doesNotMatch(html, /Sign-off|Approvals|Signature/);
    assert.doesNotMatch(unzip(await renderDocx("cycle", data), "word/document.xml"), /Sign-off|Approvals|Signature/);
  }
  // The release gate keeps its own sign-off (out of this change).
  assert.match(renderHtml("gate", "formal", SAMPLE_REPORT), /Sign-off/);
});

test("AC44: the formal report has a Deviations list naming each failed, blocked, skipped or unexecuted case with status, note and defect", () => {
  const html = renderHtml("cycle", "formal", cycleReport([PASSED, FAILED, BLOCKED, SKIPPED, UNTESTED(1)]));
  const deviations = section(html, "Deviations");
  assert.ok(deviations, "a Deviations section exists");
  for (const key of ["BAD01", "BLK01", "SKP01", "UNT01"]) assert.ok(deviations.includes(key), key + " is listed");
  assert.ok(!deviations.includes("OK01"), "a passed case is not a deviation");
  assert.match(deviations, /BAD01[\s\S]*failed/i);
  assert.match(deviations, /BLK01[\s\S]*blocked/i);
  assert.match(deviations, /SKP01[\s\S]*skipped/i);
  assert.match(deviations, /UNT01[\s\S]*(untested|not run|not executed)/i);
  for (const text of ["BUG-12", "total is wrong", "sandbox down", "not in this release"]) assert.ok(deviations.includes(text), text + " is shown");
  assert.ok(!deviations.includes(NONE));
});

test("AC45: a cycle where every item passed says there are no deviations; the line is absent when any such item exists", async () => {
  const clean = cycleReport([PASSED, OLD], "closed");
  assert.ok(section(renderHtml("cycle", "formal", clean), "Deviations")?.includes(NONE), "the empty line sits in the Deviations section");
  assert.ok(unzip(await renderDocx("cycle", clean), "word/document.xml").includes(NONE));
  for (const extra of [FAILED, BLOCKED, SKIPPED, UNTESTED(1)]) {
    const data = cycleReport([PASSED, extra]);
    assert.ok(!renderHtml("cycle", "formal", data).includes(NONE), extra.key);
  }
});

test("AC78: every layout and the spreadsheet show executor, time, defect key and evidence names of a failed case", async () => {
  for (const [format, text] of Object.entries(await everyFormat(cycleReport([PASSED, FAILED, UNTESTED(1)])))) {
    for (const needle of ["Bob K", "BUG-12", "total.png", "server.log"]) assert.ok(text.includes(needle), `${format} shows ${needle}`);
    if (format !== "xlsx") assert.ok(text.includes(stamp(AT.bob)), `${format} shows the time`);
  }
});

test("AC78: the case table of the formal and analysis layouts and the Cases sheet show the executor, time and evidence of a passed case", async () => {
  const data = cycleReport([PASSED, FAILED, UNTESTED(1)]);
  for (const style of ["formal", "analysis"] as const) {
    const html = renderHtml("cycle", style, data);
    for (const needle of ["Alice B", "login-ok.png", stamp(AT.alice)]) assert.ok(html.includes(needle), `${style} shows ${needle}`);
  }
  const rows = reportSheets("cycle", data).find((sheet) => sheet.name === "Cases")!.rows.map((row) => row.map(String));
  const row = rows.find((cells) => cells.includes("OK01"))!;
  for (const needle of ["Alice B", "login-ok.png"]) assert.ok(row.some((cell) => cell.includes(needle)), `Cases sheet shows ${needle}`);
  const head = rows[0]!.map((cell) => cell.toLowerCase());
  assert.ok(head.some((cell) => /executed by|executor/.test(cell)) && head.some((cell) => /evidence/.test(cell)), "the sheet has executor and evidence columns: " + head.join("|"));
});

test("AC78: a case without evidence has no evidence line", () => {
  const html = renderHtml("cycle", "formal", cycleReport([item({ key: "NOEV01", status: "passed", executedAt: AT.alice, executedBy: "Alice B" })]));
  assert.doesNotMatch(html, /Evidence/i);
  assert.match(renderHtml("cycle", "formal", cycleReport([PASSED])), /Evidence/i);
});

test("AC79: a result saved before executors were kept reads not recorded, and no executor cell is blank", async () => {
  const data = cycleReport([OLD, FAILED]);
  for (const style of ["formal", "analysis"] as const) assert.match(renderHtml("cycle", style, data), /not recorded/, style);
  const rows = reportSheets("cycle", data).find((sheet) => sheet.name === "Cases")!.rows.map((row) => row.map(String));
  assert.ok(rows.find((cells) => cells.includes("OLD01"))!.includes("not recorded"));
  // A case not run has no executor and says so with a dash, not "not recorded" and not an empty cell.
  const untested = reportSheets("cycle", cycleReport([UNTESTED(1)])).find((sheet) => sheet.name === "Cases")!.rows.map((row) => row.map(String));
  assert.ok(!untested[1]!.includes("not recorded"));
});

test("AC80: evidence is named, never embedded: no image or file part in the Word and Excel files", async () => {
  const data = cycleReport([PASSED, FAILED]);
  assert.doesNotMatch((await renderDocx("cycle", data)).toString("latin1"), /word\/media\//);
  assert.doesNotMatch((await workbook(reportSheets("cycle", data))).toString("latin1"), /xl\/media\//);
  assert.doesNotMatch(renderHtml("cycle", "formal", data), /<img[^>]+(login-ok|total)/);
});

test("AC81: an open cycle with 3 untested items says 3 cases not executed in every layout and the spreadsheet; one item reads singular", async () => {
  for (const [format, text] of Object.entries(await everyFormat(cycleReport([PASSED, UNTESTED(1), UNTESTED(2), UNTESTED(3)])))) assert.ok(text.includes("3 cases not executed"), format);
  assert.ok(renderHtml("cycle", "formal", cycleReport([PASSED, UNTESTED(1)])).includes("1 case not executed"));
  for (const [format, text] of Object.entries(await everyFormat(cycleReport([PASSED, FAILED])))) assert.doesNotMatch(text, /cases? not executed/, format);
});
