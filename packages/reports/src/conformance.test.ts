import assert from "node:assert/strict";
import { test } from "node:test";
import { conformanceDocx, conformanceHtml, REPORT_HEAD, type ConformanceData } from "./index.ts";

const STATEMENT = "This report lists the results the team recorded. It is not a legal statement of conformance or compliance.";
const rows: ConformanceData["rows"] = Array.from({ length: 14 }, (_, i) => ({ criterion: `1.1.${i + 1}`, level: "A" as const, title: `Title ${i}`, value: "not evaluated", note: "", at: null, by: null, evidence: [] }));
rows[0] = { ...rows[0]!, value: "partially supports", note: "Alt text <b>missing</b>", at: "2026-12-04T10:30:00.000Z", by: "Ann", evidence: ["a.png", "b.pdf"] };
rows[1] = { ...rows[1]!, value: "supports", at: "2026-12-04T10:31:00.000Z", by: "", evidence: [] };
const data: ConformanceData = {
  project: "Shop",
  generatedAt: "2026-12-04T11:00:00.000Z",
  statement: STATEMENT,
  target: { id: "wcag-2.2-aa", name: "WCAG 2.2 level AA", version: "2.2", attribution: "Criterion numbers: W3C, https://www.w3.org/TR/WCAG22/." },
  counts: { supports: 1, "partially supports": 1, "does not support": 0, "not applicable": 0, "not evaluated": 12 },
  rows,
};

test("conformance html holds the target, the callout, the statement once and escaped notes", () => {
  const html = conformanceHtml(data);
  assert.ok(html.startsWith(REPORT_HEAD));
  assert.match(html, /12 criteria not evaluated/);
  assert.match(html, /WCAG 2\.2 level AA · version 2\.2/);
  assert.match(html, /TB-CONFORMANCE-202612041100/);
  assert.equal(html.split(STATEMENT).length, 2);
  assert.match(html, /Alt text &lt;b&gt;missing&lt;\/b&gt;/);
  assert.match(html, /a\.png, b\.pdf/);
  assert.match(html, /<td>Not evaluated<\/td>/);
  assert.doesNotMatch(html.replace(STATEMENT, ""), /compliant|compliance|certified|certification|legal|verdict/i);
});

test("a single open criterion reads in the singular", () => {
  assert.match(conformanceHtml({ ...data, counts: { ...data.counts, "not evaluated": 1 } }), /1 criterion not evaluated/);
});

test("conformance docx is a zip", async () => {
  const buffer = await conformanceDocx(data);
  assert.equal(buffer.subarray(0, 2).toString(), "PK");
});
