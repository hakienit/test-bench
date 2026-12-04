// TB-080b (ADR 0071) B20-B23 at render level: the conformance report built from fixture data, in HTML and in Word. The server
// side (routes, access, audit) is proved over HTTP in apps/server; here the layout, the wording and the fixed statement.
// Fixture text is generic and holds none of the words the report must not say.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { inflateRawSync } from "node:zlib";
import { type ConformanceData, conformanceDocx, conformanceHtml, REPORT_FORMATS, REPORT_HEAD, REPORT_KINDS, renderDocx } from "./index.ts";
import { SAMPLE_REPORT } from "./sample.ts";

const STATEMENT =
  "This report lists the results the team recorded against each criterion of the target. 'Supports' describes the team's own evaluation of the product. It is not a legal statement of conformance or compliance.";
const ATTRIBUTION = "Criterion numbers, levels and titles: Copyright © 2024 World Wide Web Consortium. See https://www.w3.org/TR/WCAG22/.";
const FORBIDDEN = /\b(compliant|compliance|certified|certification|legal)\b/i;
const VALUES = ["supports", "partially supports", "does not support", "not applicable", "not evaluated"] as const;
const LABELS = ["Supports", "Partially supports", "Does not support", "Not applicable", "Not evaluated"];

// The report prints times in the machine's zone (`when()`); the pinned hashes and the time checks below are for UTC, whatever zone the machine is in.
process.env.TZ = "UTC";

type Row = ConformanceData["rows"][number];
const TITLES = ["Non-text Content", "Captions", "Info and Relationships", "Meaningful Sequence", "Use of Color", "Contrast", "Resize Text", "Images of Text", "Keyboard", "No Keyboard Trap", "Timing Adjustable", "Pause, Stop, Hide"];
/** 20 criteria: eight recorded (one value each, the fifth value among them), twelve never recorded. */
const RECORDED: Row[] = [
  { criterion: "1.1.1", level: "A", title: "Non-text Content", value: "supports", note: "All images carry text alternatives", at: "2026-12-01T10:00:00.000Z", by: "Ann Tester", evidence: ["alt-text.png", "report.pdf"] },
  { criterion: "1.2.2", level: "A", title: "Captions", value: "partially supports", note: "Captions missing on the second clip", at: "2026-12-02T11:30:00.000Z", by: "Bao Tester", evidence: [] },
  { criterion: "1.3.1", level: "A", title: "Info and Relationships", value: "does not support", note: "Form fields have no labels", at: "2026-12-03T09:15:00.000Z", by: "Ann Tester", evidence: ["form.png"] },
  { criterion: "1.3.2", level: "A", title: "Meaningful Sequence", value: "not applicable", note: "No linear content", at: "2026-12-03T09:20:00.000Z", by: "Ann Tester", evidence: [] },
  { criterion: "1.4.1", level: "A", title: "Use of Color", value: "supports", note: "", at: "2026-12-03T09:25:00.000Z", by: null, evidence: [] },
  { criterion: "1.4.3", level: "AA", title: "Contrast", value: "supports", note: "", at: "2026-12-03T09:30:00.000Z", by: "Bao Tester", evidence: [] },
  { criterion: "1.4.4", level: "AA", title: "Resize Text", value: "partially supports", note: "Overlap at 200 percent", at: "2026-12-03T09:35:00.000Z", by: "Bao Tester", evidence: ["zoom.png"] },
  // A criterion that was recorded and then reset to the fifth value reads the same as a never-recorded one.
  { criterion: "1.4.5", level: "AA", title: "Images of Text", value: "not evaluated", note: "Reset after a redesign", at: "2026-12-03T09:40:00.000Z", by: "Ann Tester", evidence: [] },
];
const NEVER: Row[] = TITLES.map((title, index) => ({ criterion: `2.${index + 1}.1`, level: index % 2 ? "AA" : "A", title, value: "not evaluated", note: "", at: null, by: null, evidence: [] }));
const countsOf = (rows: Row[]) => Object.fromEntries(VALUES.map((value) => [value, rows.filter((row) => row.value === value).length]));
const build = (rows: Row[], over: Partial<ConformanceData> = {}): ConformanceData => ({
  project: "Storefront",
  generatedAt: "2026-12-04T10:20:30.000Z",
  statement: STATEMENT,
  target: { id: "wcag-2.2-aa", name: "WCAG 2.2 level AA", version: "2.2", attribution: ATTRIBUTION },
  counts: countsOf(rows),
  rows,
  ...over,
});
const ALL = build([...RECORDED, ...NEVER]);
// 7 recorded values + the reset one + twelve never recorded = 13 not evaluated; the contract case is 12, so drop the reset row.
const TWELVE = build([...RECORDED.filter((row) => row.criterion !== "1.4.5"), ...NEVER]);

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
const decode = (text: string) => text.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16))).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
/** The text a reader sees: styles and tags gone, entities decoded, white space collapsed. */
const visible = (html: string) => decode(html.replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
/** Word text, one line per paragraph (runs of a paragraph joined), entities decoded. */
const wordLines = (xml: string) => xml.split("</w:p>").map((paragraph) => decode([...paragraph.matchAll(/<w:t(?: [^>]*)?>([\s\S]*?)<\/w:t>/g)].map((match) => match[1]).join(""))).filter(Boolean);
const wordText = (xml: string) => wordLines(xml).join("\n");
/** The cell texts of every row of the table whose caption holds `caption`. */
function table(html: string, caption: string): string[][] {
  const found = [...html.matchAll(/<table[^>]*>([\s\S]*?)<\/table>/g)].find((match) => match[1]!.includes(`</span> ${caption}</caption>`));
  assert.ok(found, "table " + caption);
  return [...found[1]!.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((row) => [...row[1]!.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)].map((cell) => decode(cell[1]!.replace(/<[^>]+>/g, "").trim())));
}
const occurrences = (text: string, part: string) => text.split(part).length - 1;
const count = (text: string, part: string) => occurrences(text.replace(/\s+/g, " "), part);
/** The statement removed once, as B22 reads it. */
const withoutStatement = (text: string) => text.replace(STATEMENT, " ");

test("B20: the HTML holds the project, target name and version, generation time, the statement, a count per value and one row per criterion with every field", () => {
  const html = conformanceHtml(ALL);
  const text = visible(html);
  assert.match(text, /Storefront/);
  assert.match(text, /Accessibility conformance report/);
  assert.match(text, /WCAG 2\.2 level AA · version 2\.2/);
  assert.deepEqual(table(html, "Results by value").slice(1), LABELS.map((label, index) => [label, String(countsOf(ALL.rows)[VALUES[index]!])]), "a count per value, in the contract's order");
  // The control block: id from the time, target, version, generated time, preparer, status.
  const control = [...html.matchAll(/<th scope="row">([^<]*)<\/th><td>([^<]*)<\/td>/g)].map((match) => [match[1], match[2]]);
  assert.deepEqual(control.map((pair) => pair[0]), ["Document ID", "Target", "Version", "Generated", "Prepared by", "Status"]);
  assert.deepEqual(Object.fromEntries(control), { "Document ID": "TB-CONFORMANCE-202612041020", Target: "WCAG 2.2 level AA", Version: "2.2", Generated: control[3]![1], "Prepared by": "Test Bench", Status: "Draft for review" });
  assert.equal(control[3]![1], "2026-12-04 10:20", "generation time as a date and a minute");
  assert.equal(count(text, STATEMENT), 1);
  assert.ok(text.includes(ATTRIBUTION), "the attribution line is printed");
  const rows = table(html, "Results by criterion");
  assert.deepEqual(rows[0], ["Criterion", "Level", "Title", "Result", "Note", "Last recorded", "Recorded by", "Evidence"]);
  assert.equal(rows.length - 1, ALL.rows.length, "one row per criterion");
  ALL.rows.forEach((row, index) => {
    const cells = rows[index + 1]!;
    assert.deepEqual([cells[0], cells[1], cells[2], cells[3]], [row.criterion, row.level, row.title, LABELS[VALUES.indexOf(row.value as (typeof VALUES)[number])]], "row " + row.criterion);
    assert.equal(cells[4], row.note || "—", row.criterion + " note");
    assert.equal(cells[6], row.by || "—", row.criterion + " by");
    assert.equal(cells[7], row.evidence.length ? row.evidence.join(", ") : "—", row.criterion + " evidence");
    if (row.at) assert.equal(cells[5], row.at.slice(0, 16).replace("T", " "), row.criterion + " time");
    else assert.equal(cells[5], "—", row.criterion + " time");
  });
});

test("B23: with 12 criteria never recorded the top says `12 criteria not evaluated`; those rows read `Not evaluated`, never `Supports`; one criterion reads the singular", () => {
  const html = conformanceHtml(TWELVE);
  assert.equal(TWELVE.rows.filter((row) => row.value === "not evaluated").length, 12);
  assert.equal(TWELVE.counts["not evaluated"], 12);
  const text = visible(html);
  assert.match(text, /12 criteria not evaluated/);
  // The callout leads the summary: it comes before the statement and the count table.
  assert.ok(text.indexOf("12 criteria not evaluated") < text.indexOf(STATEMENT) && text.indexOf(STATEMENT) < text.indexOf("Results by value"));
  const rows = table(html, "Results by criterion").slice(1);
  const never = rows.filter((cells) => NEVER.some((row) => row.criterion === cells[0]));
  assert.equal(never.length, 12);
  for (const cells of never) assert.deepEqual([cells[3], cells[5], cells[6]], ["Not evaluated", "—", "—"], "row " + cells[0]);
  assert.ok(never.every((cells) => cells[3] !== "Supports"), "a never recorded criterion is never printed as Supports");
  assert.equal(rows.filter((cells) => cells[3] === "Supports").length, 3, "Supports only where it was recorded");
  const one = visible(conformanceHtml(build([RECORDED[0]!, { ...NEVER[0]! }])));
  assert.match(one, /1 criterion not evaluated/);
  assert.doesNotMatch(one, /1 criteria not evaluated/);
  assert.match(visible(conformanceHtml(build([RECORDED[0]!]))), /0 criteria not evaluated/, "nothing open reads zero, not a missing line");
});

// The two things the scan exempts (EM decision, TB-080b): the fixed statement and the official criterion titles, which quote the standard.
const OFFICIAL = "Error Prevention (Legal, Financial, Data)";
const ELSE = (text: string, exempt: string[] = [OFFICIAL]) => exempt.reduce((rest, part) => rest.replaceAll(part, " "), text.replace(STATEMENT, " "));
const OFFICIAL_ROW: Row = { criterion: "3.3.4", level: "AA", title: OFFICIAL, value: "supports", note: "Checked on the order form", at: "2026-12-03T09:50:00Z", by: "Ann Tester", evidence: [] };
const WITH_OFFICIAL = build([...ALL.rows, OFFICIAL_ROW]);

test("B22: the statement is printed once and, with it and the official criterion titles removed, no listed word occurs in the HTML or the Word file; no verdict, recommendation, score or sign-off line exists", async () => {
  const docx = await conformanceDocx(WITH_OFFICIAL);
  const xml = unzip(docx, "word/document.xml");
  const html = conformanceHtml(WITH_OFFICIAL);
  for (const [name, text] of [["html", visible(html)], ["html print", visible(conformanceHtml(WITH_OFFICIAL, { print: true }))], ["docx", wordText(xml)]] as const) {
    assert.equal(count(text, STATEMENT), 1, name + ": the statement appears exactly once");
    assert.ok(text.includes(OFFICIAL), name + ": the official title is printed as the standard words it (control: the exemption is used)");
    assert.doesNotMatch(ELSE(text), FORBIDDEN, name + ": listed word");
    for (const line of text.split("\n")) assert.doesNotMatch(line, /^\s*(verdict|recommendation|overall|score|sign-off|result:)/i, name + ": " + line);
    assert.doesNotMatch(ELSE(text), /\b(verdict|recommendation|overall|score|sign-off|conformant|go\/no-go|pass(ed)?|fail(ed)?)\b|\d\s?%/i, name + ": a verdict, a score or a percentage");
  }
  // The scan is not vacuous: the statement does hold two of the words, and the official title one.
  assert.match(visible(html), /\blegal\b/);
  assert.match(visible(html), /\bcompliance\b/);
  assert.equal(wordLines(xml).filter((line) => line.includes(STATEMENT)).length, 1, "the Word statement is one paragraph");
  // The empty-data case prints no more words either.
  const empty = build([], { counts: countsOf([]) });
  assert.doesNotMatch(ELSE(visible(conformanceHtml(empty))), FORBIDDEN, "empty target");
  assert.doesNotMatch(ELSE(wordText(unzip(await conformanceDocx(empty), "word/document.xml"))), FORBIDDEN, "empty target docx");
});

test("B22: a listed word anywhere but the statement and an official title still fails the scan: a note, a title the catalogue does not hold, the target name, the attribution, the project name", async () => {
  const dirty: Array<[string, ConformanceData]> = [
    ["a note", build([{ ...RECORDED[0]!, note: "Certified by the vendor" }])],
    ["a title outside the catalogue", build([{ ...RECORDED[0]!, title: "Compliance check" }])],
    ["a title that only starts like an official one", build([{ ...RECORDED[0]!, title: OFFICIAL + " and a legal review" }])],
    ["the target name", build([RECORDED[0]!], { target: { id: "x", name: "Compliant level AA", version: "2.2", attribution: ATTRIBUTION } })],
    ["the attribution", build([RECORDED[0]!], { target: { id: "x", name: "WCAG 2.2 level AA", version: "2.2", attribution: ATTRIBUTION + " Certification mark." } })],
    ["the project name", build([RECORDED[0]!], { project: "Legal Storefront" })],
  ];
  for (const [name, data] of dirty) {
    assert.match(ELSE(visible(conformanceHtml(data))), FORBIDDEN, name + " (html)");
    assert.match(ELSE(wordText(unzip(await conformanceDocx(data), "word/document.xml"))), FORBIDDEN, name + " (docx)");
  }
  // A second statement (the text pasted into a note) is not exempt: only the one the report prints is.
  assert.match(ELSE(visible(conformanceHtml(build([{ ...RECORDED[0]!, note: STATEMENT }])))), FORBIDDEN, "a statement repeated in a note");
});

test("B20: a null recorder and an empty evidence list print an em dash; the names given are the only names printed", () => {
  const html = conformanceHtml(ALL);
  const rows = table(html, "Results by criterion").slice(1);
  const cells = (criterion: string) => rows.find((row) => row[0] === criterion)!;
  // 1.4.1 was recorded (it has a time) but the recorder is withheld: the value stays, the recorder reads an em dash.
  assert.deepEqual([cells("1.4.1")[3], cells("1.4.1")[6], cells("1.4.1")[7]], ["Supports", "—", "—"]);
  assert.equal(cells("1.1.1")[7], "alt-text.png, report.pdf");
  // The same data for an external account: every recorder null, every evidence list empty.
  const withheld = build(ALL.rows.map((row) => ({ ...row, by: null, evidence: [] })));
  const text = visible(conformanceHtml(withheld));
  for (const name of ["Ann Tester", "Bao Tester", "alt-text.png", "report.pdf", "form.png", "zoom.png"]) assert.ok(!text.includes(name), name + " is not printed");
  assert.ok(table(conformanceHtml(withheld), "Results by criterion").slice(1).every((row) => row[6] === "—" && row[7] === "—"));
  for (const name of ["Ann Tester", "alt-text.png"]) assert.ok(visible(html).includes(name), "control: " + name + " is printed when given");
});

test("B20: HTML starts with REPORT_HEAD (the print service takes only such bodies), has no script and no external address, and values from the matrix cannot break out of it", () => {
  for (const options of [undefined, { print: true }]) {
    const html = conformanceHtml(ALL, options);
    assert.ok(html.startsWith(REPORT_HEAD), "REPORT_HEAD first");
    assert.doesNotMatch(html, /<script|src="http|href="http/i);
    assert.match(html, /<main[ >]/, "a main landmark");
  }
  const hostile = '"</style><script>alert(1)</script><img src=x onerror=alert(2)>';
  const bad = build(ALL.rows.map((row) => ({ ...row, note: row.note + hostile, by: row.by && row.by + hostile, evidence: row.evidence.map((name) => name + hostile), title: row.title + hostile })), { project: "Storefront" + hostile });
  const html = conformanceHtml(bad);
  assert.doesNotMatch(html, /<script|<img|<\/style><(?!\/head)/i);
  assert.match(html, /&lt;script&gt;/, "shown escaped");
});

test("B21, B20: the Word file is a valid zip with the document part, the title and every row; it holds the same rows as the HTML", async () => {
  const docx = await conformanceDocx(ALL);
  assert.equal(docx.subarray(0, 2).toString(), "PK", "a zip");
  assert.ok(docx.includes(Buffer.from("[Content_Types].xml")) && docx.includes(Buffer.from("word/document.xml")), "the parts a Word file needs");
  const text = wordText(unzip(docx, "word/document.xml"));
  assert.match(text, /Accessibility conformance report/);
  assert.match(text, /WCAG 2\.2 level AA/);
  assert.match(text, /TB-CONFORMANCE-202612041020/);
  assert.match(text, /13 criteria not evaluated/, "12 never recorded and one reset");
  for (const row of ALL.rows) for (const part of [row.criterion, row.title, row.note].filter(Boolean)) assert.ok(text.includes(part), `${row.criterion}: ${part}`);
  for (const name of ["Ann Tester", "alt-text.png", "report.pdf"]) assert.ok(text.includes(name), name);
  assert.ok(wordLines(unzip(docx, "word/document.xml")).includes(ATTRIBUTION), "the attribution line");
  const table1 = unzip(await conformanceDocx(build([RECORDED[0]!, NEVER[0]!])), "word/document.xml");
  assert.ok(wordLines(table1).includes("—"), "an em dash for a never recorded time and recorder");
});

test("B21: the existing Word reports are unchanged by the split of renderDocx: document.xml of every kind equals the one the code produced before TB-080b", async () => {
  // SHA-256 of word/document.xml for SAMPLE_REPORT in UTC, computed from the renderDocx of the commit before TB-080b.
  const BEFORE: Record<string, string> = {
    cycle: "c0598bb76f67d1e962191161e004a432af213a2c69af67a650fb247ff22355c7",
    cases: "f9057fd17e1390e0dcc103539ac2f39f4f25323b972a422e7285b5a1542bb84b",
    gate: "b81c0163a5bd04554b72265439dd1797de62796d27fb3583516bfc4a8a7cf978",
  };
  const kinds = REPORT_KINDS.filter((kind) => REPORT_FORMATS[kind].includes("docx"));
  assert.deepEqual([...kinds].sort(), Object.keys(BEFORE).sort(), "the kinds with a Word version are the ones pinned here");
  for (const kind of kinds) assert.equal(createHash("sha256").update(unzip(await renderDocx(kind, SAMPLE_REPORT), "word/document.xml")).digest("hex"), BEFORE[kind], kind);
});
