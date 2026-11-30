// TB-082 (ADR 0066) AC29: the release readiness report prints the load check with its own label, in every layout, in the
// Word file and in the print HTML (a PDF is that HTML printed; TB-077b already proves the page prints); the raw rule key never reaches a reader. gateCheckText is covered in load-label.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { inflateRawSync } from "node:zlib";
import { REPORT_STYLES, type ReportData, renderDocx, renderHtml } from "./index.ts";
import { SAMPLE_REPORT } from "./sample.ts";

type Checks = NonNullable<ReportData["gates"]>[number]["checks"];
const FOUR: Checks = [
  { rule: "maxFailed", limit: 0, actual: 0, met: true },
  { rule: "minPassRate", limit: null, actual: 100, met: true },
  { rule: "maxFlaky", limit: null, actual: 0, met: true },
  { rule: "requireEnvironment", limit: false, actual: null, met: true },
];
const data = (load: Checks[number]): ReportData => ({
  ...SAMPLE_REPORT,
  plan: undefined,
  gates: [{ suite: "Load suite", runId: "RUN-20261120T100000Z-AB12CD34", ruleVersion: 3, decision: load.met ? "passed" : "failed", checks: [...FOUR, load], override: null }],
});
const BREACHED = data({ rule: "loadThresholds", limit: 0, actual: 3, met: false });
const NONE = data({ rule: "loadThresholds", limit: 0, actual: null, met: false });
const OK = data({ rule: "loadThresholds", limit: 0, actual: 0, met: true });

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

test("AC29: every layout, printed or not, labels the load check and prints its limit and actual; never the raw key", () => {
  for (const style of REPORT_STYLES)
    for (const print of [false, true]) {
      const where = `${style}/${print}`;
      for (const [d, actual] of [[BREACHED, "3 breached"], [NONE, "No thresholds"], [OK, "0 breached"]] as const) {
        const html = renderHtml("gate", style, d, { print });
        const text = plain(html);
        assert.ok(text.includes("Load thresholds breached at most"), where + ": label");
        assert.ok(text.includes("0 breached"), where + ": limit");
        assert.ok(text.includes(actual), `${where}: actual ${actual}`);
        assert.ok(!html.includes("loadThresholds"), where + ": no raw key");
      }
      assert.ok(plain(renderHtml("gate", style, NONE, { print })).includes("Not met"), where);
      // The older checks print as before.
      assert.ok(plain(renderHtml("gate", style, BREACHED, { print })).includes("Blocking failures at most"), where);
    }
});

test("AC29: a readiness report without a load check does not mention load", () => {
  const without: ReportData = { ...BREACHED, gates: [{ ...BREACHED.gates![0]!, checks: FOUR, decision: "passed" }] };
  for (const style of REPORT_STYLES) assert.ok(!/load threshold/i.test(plain(renderHtml("gate", style, without))), style);
});

test("AC29: the Word report carries the label, the limit and the actual", async () => {
  for (const [d, actual] of [[BREACHED, "3 breached"], [NONE, "No thresholds"]] as const) {
    const xml = unzip(await renderDocx("gate", d), "word/document.xml");
    assert.ok(xml.includes("Load thresholds breached at most"));
    assert.ok(xml.includes("0 breached") && xml.includes(actual), actual);
    assert.ok(!xml.includes("loadThresholds"), "no raw key");
  }
});
