import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inflateRawSync } from "node:zlib";
import { facts, findBrowser, htmlToPdf, REPORT_FORMATS, REPORT_KINDS, REPORT_STYLES, type ReportData, renderDocx, renderHtml, REPORT_HEAD, ReportError, reportSheets, workbook } from "./index.ts";
import { SAMPLE_REPORT } from "./sample.ts";

const EMPTY: ReportData = {
  project: "Empty",
  release: null,
  scope: null,
  environment: null,
  from: "2026-10-01",
  to: "2026-10-21",
  author: "",
  approvers: [],
  generatedAt: "2026-10-21 10:50",
  runs: [],
  suites: [],
  failures: [],
  flaky: [],
  slowest: [],
  modules: [],
  requirements: [],
  manual: null,
  defects: [],
  deviations: [],
  risks: [],
  run: null,
  cycle: null,
  cases: [],
};

/** One file out of a zip (DOCX, XLSX), through the central directory. */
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

const HOSTILE = '"</style><script>alert(1)</script><img src=x onerror=alert(2)>';
/** Every free-text value gets the hostile string; values the layouts switch on stay as they are. */
const KEEP = new Set(["category", "status", "createdAt", "executedAt", "history", "from", "to", "generatedAt", "last", "kind", "type", "likelihood", "impact"]);
function poison<T>(value: T, key = ""): T {
  if (typeof value === "string") return (KEEP.has(key) ? value : value + HOSTILE) as T;
  if (Array.isArray(value)) return value.map((item) => poison(item, key)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, poison(v, k)])) as T;
  return value;
}

test("every kind renders in every style, with and without data, as a script-free standalone page", () => {
  for (const kind of REPORT_KINDS)
    for (const style of REPORT_STYLES) {
      const html = renderHtml(kind, style, SAMPLE_REPORT);
      assert.match(html, /^<!doctype html>/);
      assert.match(html, /SAMPLE DATA/);
      assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">/);
      assert.match(html, /<main[ >]/, `${kind}/${style} has a main landmark`);
      assert.doesNotMatch(html, /<script|src="http|href="http/i, `${kind}/${style}`);
      assert.match(renderHtml(kind, style, EMPTY), /No data for this report in this project yet\.|<\/html>$/, `${kind}/${style} empty`);
    }
  assert.match(renderHtml("run", "analysis", SAMPLE_REPORT), />Error groups </);
  assert.match(renderHtml("gate", "formal", SAMPLE_REPORT), /<span class="num">Table 2 –<\/span> Exit criteria/);
  assert.match(renderHtml("gate", "formal", SAMPLE_REPORT), /Recommendation: NO-GO/);
  // The summary is a status report: no verdict, no sign-off.
  const summary = renderHtml("summary", "formal", SAMPLE_REPORT);
  assert.match(summary, /<h2><span class="n">\d<\/span>Next steps<\/h2>/);
  assert.doesNotMatch(summary, /Recommendation|Sign-off/);
});

test("values from the database cannot break out of the HTML, the page CSS or the Word file", async () => {
  const data = poison(SAMPLE_REPORT);
  for (const kind of REPORT_KINDS) {
    for (const style of REPORT_STYLES) {
      const html = renderHtml(kind, style, data);
      assert.doesNotMatch(html, /<script|<img|<\/style><(?!\/head)/i, `${kind}/${style}`);
      assert.match(html, /&lt;script&gt;/, `${kind}/${style} shows the text escaped`);
    }
    if (REPORT_FORMATS[kind].includes("docx")) assert.doesNotMatch(unzip(await renderDocx(kind, data), "word/document.xml"), /<script|<img/);
  }
});

test("the verdict follows the exit criteria", () => {
  const sample = facts(SAMPLE_REPORT);
  assert.equal(sample.verdict, "no-go");
  assert.ok(sample.failedCriteria.some((c) => c.name.startsWith("Every failing case has a defect")));
  const run = { ...SAMPLE_REPORT.runs[0]!, failed: 0, passed: 10, total: 10, flaky: 0, skipped: 0 };
  const green: ReportData = {
    ...EMPTY,
    runs: [run],
    suites: [{ name: "Unit", kind: "vitest", last: run, history: ["P"] }],
    manual: { counts: { passed: 20, failed: 0, blocked: 0, skipped: 0, untested: 0 }, byModule: [], testers: [] },
    requirements: [{ key: "R1", title: "One", cases: 2, passed: 2, failed: 0, notRun: 0 }],
  };
  assert.equal(facts(green).verdict, "go");
  assert.equal(facts({ ...green, manual: null }).verdict, "conditional", "no manual cycle: not enough data for GO");
  assert.equal(facts({ ...green, flaky: [{ caseId: "A", title: "a", suite: "Unit", history: "PF", flips: 1 }] }).verdict, "no-go");
  // 97.95% and 94.95% round to 98% and 95% in the text but miss the targets.
  const close = { ...run, passed: 1959, total: 2000 };
  const met = (data: ReportData, name: string) => facts(data).criteria.find((c) => c.name.startsWith(name))?.met;
  assert.equal(met({ ...green, suites: [{ ...green.suites[0]!, last: close }] }, "Pass rate"), false);
  assert.equal(met({ ...green, suites: [{ ...green.suites[0]!, last: { ...close, passed: 1960 } }] }, "Pass rate"), true);
  const manual = (untested: number) => ({ ...green, manual: { ...green.manual!, counts: { ...green.manual!.counts, passed: 10_000 - untested, untested } } });
  assert.equal(met(manual(505), "Manual QC"), false);
  assert.equal(met(manual(500), "Manual QC"), true);
});

test("print opens the collapsed lists", () => {
  assert.match(renderHtml("run", "analysis", SAMPLE_REPORT), /<details class="rest">/);
  assert.match(renderHtml("run", "analysis", SAMPLE_REPORT, { print: true }), /<details class="rest" open>/);
});

test("Word and Excel files hold the report's text and numbers", async () => {
  for (const kind of REPORT_KINDS.filter((k) => REPORT_FORMATS[k].includes("docx"))) {
    const xml = unzip(await renderDocx(kind, SAMPLE_REPORT), "word/document.xml");
    assert.match(xml, new RegExp(kind === "gate" ? "Release readiness report" : kind === "cycle" ? "Manual QC report" : "Test specification"), kind);
  }
  assert.match(unzip(await renderDocx("gate", SAMPLE_REPORT), "word/document.xml"), /Table 2 – Exit criteria/);
  const sheets = reportSheets("run", SAMPLE_REPORT);
  assert.deepEqual(sheets.map((s) => s.name), ["Summary", "Results"]);
  const file = await workbook([...sheets, { name: "Formula", rows: [["Text"], ["=HYPERLINK(\"http://x\")"]] }]);
  const results = unzip(file, "xl/worksheets/sheet2.xml");
  assert.match(results, /<c r="F2"[^>]*><v>\d+<\/v><\/c>/, "durations stay numbers");
  const strings = unzip(file, "xl/sharedStrings.xml");
  assert.match(strings, /=HYPERLINK/);
  assert.doesNotMatch(unzip(file, "xl/worksheets/sheet3.xml"), /<f>/, "text that looks like a formula stays text");
  assert.deepEqual(reportSheets("cycle", SAMPLE_REPORT).map((s) => s.name), ["Summary", "Cases", "Steps"]);
  assert.ok(REPORT_KINDS.every((kind) => REPORT_FORMATS[kind][0] === "html"), "HTML is the main format of every report");
});

test("PDF: a clear error without a browser", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "tb-reports-"));
  try {
    const missing = { ...process.env, TEST_BENCH_BROWSER: join(scratch, "no-browser.exe") };
    assert.equal(await findBrowser(missing), null);
    await assert.rejects(htmlToPdf("<p>x</p>", scratch, missing), (e: unknown) => e instanceof ReportError && e.message === "pdf-browser-missing");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("AC10: a browser that cannot print gives pdf-failed", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "tb-reports-"));
  try {
    const notABrowser = join(scratch, "not-a-browser");
    await writeFile(notABrowser, "this file is not an executable\n");
    const env = { ...process.env, TEST_BENCH_BROWSER: notABrowser };
    assert.equal(await findBrowser(env), notABrowser, "the file counts as a browser, so the failure comes from running it");
    await assert.rejects(htmlToPdf("<p>x</p>", scratch, env), (e: unknown) => e instanceof ReportError && e.message === "pdf-failed");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("AC6: a browser that outlives the print limit gives pdf-timeout, not pdf-failed", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "tb-reports-"));
  try {
    let env = process.env;
    let timeout = 1000;
    if (process.platform === "win32") {
      // No stand-in program sleeps through the browser's arguments here (cmd.exe reads the file URL as a command and
      // exits), so the real browser gets a limit it cannot meet.
      if (!(await findBrowser())) return t.skip("no Chromium-family browser on this computer");
      timeout = 1;
    } else {
      const sleeper = join(scratch, "sleeping-browser");
      await writeFile(sleeper, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
      env = { ...process.env, TEST_BENCH_BROWSER: sleeper };
      assert.equal(await findBrowser(env), sleeper);
    }
    const started = Date.now();
    await assert.rejects(htmlToPdf("<p>x</p>", scratch, env, { timeout }), (e: unknown) => e instanceof ReportError && e.message === "pdf-timeout");
    assert.ok(Date.now() - started < 10_000, "stopped by the limit, not by the sleep running out");
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined);
  }
});

test("PDF: a real A4 PDF from the formal layout", async (t) => {
  if (!(await findBrowser())) return t.skip("no Chromium-family browser on this computer");
  const scratch = await mkdtemp(join(tmpdir(), "tb-reports-"));
  try {
    const pdf = await htmlToPdf(renderHtml("gate", "formal", SAMPLE_REPORT, { print: true }), scratch);
    assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
    assert.match(pdf.toString("latin1"), /\/MediaBox \[0 0 594\.9\d* 841\.9\d*\]/, "A4 page size from the report's @page rule");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("TB-004: every rendered report starts with REPORT_HEAD, which ends with the CSP tag (the print service checks it)", () => {
  assert.match(REPORT_HEAD, /^<!doctype html>.*<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">$/);
  for (const kind of REPORT_KINDS)
    for (const style of REPORT_STYLES) for (const print of [false, true]) assert.ok(renderHtml(kind, style, SAMPLE_REPORT, { print }).startsWith(REPORT_HEAD), `${kind}/${style}/${print}`);
});
