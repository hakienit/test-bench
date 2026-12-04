// TB-080a (ADR 0070) A37: the release readiness report prints the new-serious accessibility check with its own label, in
// every layout, in the Word file and in the print HTML (a PDF is that HTML printed; TB-077b already proves the page
// prints); the raw rule key never reaches a reader. The check holds a rule, a limit, an actual and a result: no URL or rule
// id exists to leak.
import assert from "node:assert/strict";
import test from "node:test";
import { inflateRawSync } from "node:zlib";
import { gateCheckText, REPORT_STYLES, type ReportData, renderDocx, renderHtml } from "./index.ts";
import { SAMPLE_REPORT } from "./sample.ts";

type Checks = NonNullable<ReportData["gates"]>[number]["checks"];
const FOUR: Checks = [
  { rule: "maxFailed", limit: 0, actual: 0, met: true },
  { rule: "minPassRate", limit: null, actual: 100, met: true },
  { rule: "maxFlaky", limit: null, actual: 0, met: true },
  { rule: "requireEnvironment", limit: false, actual: null, met: true },
];
const LABEL = "New serious accessibility violations";
const RULE = "maxNewSerious";
const data = (check: Checks[number]): ReportData => ({
  ...SAMPLE_REPORT,
  plan: undefined,
  gates: [{ suite: "Accessibility suite", runId: "RUN-20261204T100000Z-AB12CD34", ruleVersion: 3, decision: check.met ? "passed" : "failed", checks: [...FOUR, check], override: null }],
});
const OVER = data({ rule: RULE, limit: 2, actual: 3, met: false });
const AT_ZERO = data({ rule: RULE, limit: 0, actual: 1, met: false });
const CLEAR = data({ rule: RULE, limit: 0, actual: 0, met: true });

const plain = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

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
      const part = zip.subarray(start, start + size);
      return (method === 8 ? inflateRawSync(part) : part).toString("utf8");
    }
    at += 46 + skip;
  }
  throw new Error("no " + name);
}

test("A37: gateCheckText gives the label, the limit, the number and Met or Not met; limit 0 and actual 0 are printed, not dropped", () => {
  assert.deepEqual(gateCheckText({ rule: RULE, limit: 2, actual: 3, met: false }), [LABEL, "2", "3", "Not met"]);
  assert.deepEqual(gateCheckText({ rule: RULE, limit: 0, actual: 1, met: false }), [LABEL, "0", "1", "Not met"]);
  assert.deepEqual(gateCheckText({ rule: RULE, limit: 0, actual: 0, met: true }), [LABEL, "0", "0", "Met"]);
  assert.deepEqual(gateCheckText({ rule: RULE, limit: 100_000, actual: 99_999, met: true }), [LABEL, "100000", "99999", "Met"]);
  // The older rules keep their text.
  assert.deepEqual(gateCheckText({ rule: "maxFailed", limit: 0, actual: null, met: true }), ["Blocking failures at most", "0", "—", "Met"]);
  assert.deepEqual(gateCheckText({ rule: "loadThresholds", limit: 0, actual: 3, met: false }), ["Load thresholds breached at most", "0 breached", "3 breached", "Not met"]);
  assert.deepEqual(gateCheckText({ rule: "noOpenHighFindings", limit: 0, actual: 1, met: false }), ["No open high findings", "0", "1", "Not met"]);
});

test("A37: every layout, printed or not, labels the check and prints its limit, actual and result in that order; never the raw key", () => {
  for (const style of REPORT_STYLES)
    for (const print of [false, true]) {
      const where = `${style}/${print}`;
      for (const [d, limit, actual, result] of [[OVER, "2", "3", "Not met"], [AT_ZERO, "0", "1", "Not met"], [CLEAR, "0", "0", "Met"]] as const) {
        const html = renderHtml("gate", style, d, { print });
        const text = plain(html);
        const at = text.indexOf(LABEL);
        assert.ok(at >= 0, where + ": label");
        assert.match(text.slice(at, at + LABEL.length + 40), new RegExp(`^${LABEL} ${limit} ${actual} ${result}`), `${where}: row of ${actual}`);
        assert.ok(!html.includes(RULE), where + ": no raw key");
      }
      // The older checks print as before.
      assert.ok(plain(renderHtml("gate", style, OVER, { print })).includes("Blocking failures at most"), where);
    }
});

test("A37: a readiness report without the check does not mention new serious violations", () => {
  const without: ReportData = { ...OVER, gates: [{ ...OVER.gates![0]!, checks: FOUR, decision: "passed" }] };
  for (const style of REPORT_STYLES) assert.ok(!/new serious/i.test(plain(renderHtml("gate", style, without))), style);
});

test("A37, A38: a check an override saw carries the same label, limit and actual", () => {
  const frozen = { reason: "Accepted by the release owner", byName: "Dana", at: "2026-12-04T10:00:00Z", ruleVersion: 3, checks: [...FOUR, { rule: RULE as "maxNewSerious", limit: 0, actual: 1, met: false }] };
  const overridden: ReportData = { ...AT_ZERO, gates: [{ ...AT_ZERO.gates![0]!, decision: "overridden", override: frozen }] };
  for (const style of REPORT_STYLES) {
    const html = renderHtml("gate", style, overridden);
    assert.ok(plain(html).includes(`${LABEL} 0 1 Not met`), style + ": the override line");
    assert.ok(!html.includes(RULE), style + ": no raw key");
  }
});

test("A37: the Word report carries the label, the limit and the actual, and never the raw key", async () => {
  for (const [d, limit, actual] of [[OVER, "2", "3"], [AT_ZERO, "0", "1"]] as const) {
    const xml = unzip(await renderDocx("gate", d), "word/document.xml");
    assert.ok(xml.includes(LABEL), "label");
    assert.ok(xml.includes(`>${limit}<`) && xml.includes(`>${actual}<`), `limit ${limit} actual ${actual}`);
    assert.ok(!xml.includes(RULE), "no raw key");
  }
});
