import assert from "node:assert/strict";
import test from "node:test";
import { inflateRawSync } from "node:zlib";
import { type ReportData, renderDocx, renderHtml, type RunDetail } from "./index.ts";
import { SAMPLE_REPORT } from "./sample.ts";

// TB-052 slice a, criterion 28 at the report layer: the run report prints the traceability facts and, per failed result, its
// case key, version and numbered steps. The JSON export and the external-account rule are tested over HTTP in apps/server.

/** The text of one file of a zip (DOCX), through the central directory. */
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

const STEPS = [
  { number: 1, title: "Open the cart", status: "passed", durationMs: 4 },
  { number: 2, title: "Pay by card", status: "failed", durationMs: 9, error: "card declined by the bank" },
  { number: 7, title: "Skipped confirm", status: "skipped", durationMs: 0 },
];
const failed = (extra: Partial<RunDetail["results"][number]> = {}): RunDetail["results"][number] => ({
  caseId: "PAY01-AB12CD", title: "PAY01 pays by card", status: "failed", flaky: false, retries: 0, durationMs: 5, message: "declined", caseKey: "PAY01", caseVersion: 3, steps: STEPS, ...extra,
});
const report = (run: Partial<RunDetail>): ReportData => ({ ...SAMPLE_REPORT, run: { ...SAMPLE_REPORT.run!, results: [failed()], ...run } });
const row = (html: string, label: string) => new RegExp(`<td>${label}</td><td>([^<]*)</td>`).exec(html)?.[1];

test("AC28: the formal run report has a Traceability block with environment, base URL, production, app version and test commit", () => {
  const html = renderHtml("run", "formal", report({ environment: "staging", baseUrl: "https://staging.example.test/", production: true, appVersion: "2.4.0 (abc1234)", testCommit: "d".repeat(40) + " (uncommitted changes)", notFound: ["ZZ9", "ZZ1"] }));
  assert.match(html, /Traceability/);
  assert.equal(row(html, "Environment"), "staging");
  assert.equal(row(html, "Base URL"), "https://staging.example.test/");
  assert.equal(row(html, "Production"), "yes");
  assert.equal(row(html, "App version"), "2.4.0 (abc1234)");
  assert.equal(row(html, "Test commit"), "d".repeat(40) + " (uncommitted changes)");
  assert.equal(row(html, "Requested cases not found"), "ZZ9, ZZ1");
  assert.equal(row(renderHtml("run", "formal", report({ production: false })), "Production"), "no");
});

test("AC28, AC44: a run with no record says not recorded; a value withheld from the account has no row, and the environment name stays", () => {
  const old = renderHtml("run", "formal", report({ appVersion: "not recorded", testCommit: "not recorded", baseUrl: null, production: null, steps: undefined } as Partial<RunDetail>));
  assert.equal(row(old, "App version"), "not recorded");
  assert.equal(row(old, "Test commit"), "not recorded");
  const external = renderHtml("run", "formal", report({ environment: "staging", baseUrl: null, production: null, appVersion: null, testCommit: null }));
  assert.equal(row(external, "Environment"), "staging");
  for (const label of ["Base URL", "Production", "App version", "Test commit"]) assert.equal(row(external, label), undefined, label + " has no row");
  assert.equal(row(renderHtml("run", "formal", report({ appVersion: "not exposed" })), "App version"), "not exposed");
  assert.equal(row(renderHtml("run", "formal", report({ appVersion: "unknown" })), "App version"), "unknown");
});

test("AC28: each failed result lists its case key, version and numbered steps with status and error", () => {
  const html = renderHtml("run", "formal", report({}));
  assert.match(html, /Case PAY01, version 3\./);
  for (const expected of ["Open the cart", "Pay by card", "card declined by the bank", "Skipped confirm"]) assert.ok(html.includes(expected), expected);
  assert.ok(html.indexOf("Open the cart") < html.indexOf("Pay by card") && html.indexOf("Pay by card") < html.indexOf("Skipped confirm"), "in order");
  const none = renderHtml("run", "formal", report({ results: [failed({ steps: [], caseKey: null, caseVersion: null })] }));
  assert.match(none, /No case key in the test title\./);
  assert.match(none, /The test has no numbered steps\./);
  assert.match(renderHtml("run", "formal", report({ results: [failed({ steps: null })] })), /Steps were not recorded\./);
  assert.match(renderHtml("run", "formal", report({ results: [failed({ caseVersion: null })] })), /Case PAY01\./, "a key that is no case has no version");
  // Passed results are not detailed: they are in the results table already.
  assert.doesNotMatch(renderHtml("run", "formal", report({ results: [failed({ status: "passed", steps: STEPS })] })), /Open the cart/);
});

test("AC28: step titles, errors and the environment cannot break out of the page or the Word file", async () => {
  const hostile = '"</style><script>alert(1)</script><img src=x onerror=alert(2)>';
  const data = report({ environment: "staging" + hostile, baseUrl: "https://x.example.test/" + hostile, results: [failed({ steps: [{ number: 1, title: "Open" + hostile, status: "failed", durationMs: 1, error: "bad" + hostile }] })] });
  const html = renderHtml("run", "formal", data);
  assert.doesNotMatch(html, /<script|<img|<\/style><(?!\/head)/i);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(unzip(await renderDocx("run", data), "word/document.xml"), /<script|<img/);
});

test("AC28: the Word report carries the same facts", async () => {
  const xml = unzip(await renderDocx("run", report({ environment: "staging", appVersion: "2.4.0 (abc1234)", testCommit: "d".repeat(40) })), "word/document.xml");
  for (const expected of ["Traceability", "staging", "2.4.0 (abc1234)", "d".repeat(40), "Pay by card", "card declined by the bank"]) assert.ok(xml.includes(expected), expected);
});

test("AC28: the other styles and the other report kinds do not change", () => {
  const data = report({ environment: "staging" });
  for (const style of ["analysis", "executive"] as const) assert.doesNotMatch(renderHtml("run", style, data), /Traceability/, style);
  for (const kind of ["summary", "gate"] as const) assert.doesNotMatch(renderHtml(kind, "formal", data), /Traceability|Failed case details/, kind);
});
