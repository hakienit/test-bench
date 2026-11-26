// TB-058a, worker document mode (ADR 0039): the pure candidate model, and the worker's document branches.
// The acceptance tests per criterion are in tb058a-extract.test.ts.
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import diagnostics from "node:diagnostics_channel";
import { createRequire } from "node:module";
import test from "node:test";
import { crc32 } from "node:zlib";
import { cleanText, docxBlocks, markdownBlocks, pdfHeadingLevel } from "../import/document-model.mjs";
import {
  blockCandidates,
  defaultColumns,
  defaultPrefix,
  documentFormat,
  extractDocument,
  importCases,
  useTestDeadline,
  validateCandidates,
  xlsxCandidates,
  type DocumentBlock,
  type DocumentCandidate,
} from "./index.ts";

useTestDeadline();
const require = createRequire(import.meta.url);

const body = (text: string): DocumentBlock => ({ text, level: null, page: null });
const heading = (text: string, level: number): DocumentBlock => ({ text, level, page: null });
const pick = (items: DocumentCandidate[]) => items.map(({ key, ownKey, title, anchor, section, text }) => ({ key, ownKey, title, anchor, section, text }));

test("format by extension and a key prefix from the file name", () => {
  assert.deepEqual(["a.PDF", "b.docx", "c.md", "d.markdown", "e.xlsx", "f.doc", "g.pptx", "h", "i.md.exe"].map(documentFormat), ["pdf", "docx", "md", "md", "xlsx", null, null, null, null]);
  assert.equal(defaultPrefix("Login spec v2.docx"), "LOGINSPEC");
  assert.equal(defaultPrefix("Đặc tả.md"), "DACTA");
  assert.equal(defaultPrefix("___.pdf"), "REQ");
  assert.equal(defaultPrefix("2026-plan.docx"), "PLAN", "leading digits are skipped: a key stem starts with a letter");
});

test("headings start candidates: own number, else outline counters from the top level used; empty sections skipped", () => {
  const blocks = [
    body("Cover page"),
    heading("Login", 2),
    heading("Lockout", 3),
    body("The account locks."),
    body("After 5 attempts."),
    heading("Reset", 3),
    body("A link resets it."),
    heading("7.4 Audit", 2),
    body("Every lock is logged."),
    heading("Retention", 3),
    body("Kept 90 days."),
  ];
  assert.deepEqual(pick(blockCandidates(blocks, "docx", "SPEC")), [
    { key: "SPEC-1.1", ownKey: false, title: "Lockout", anchor: "§1.1", section: "1.1", text: "The account locks.\nAfter 5 attempts." },
    { key: "SPEC-1.2", ownKey: false, title: "Reset", anchor: "§1.2", section: "1.2", text: "A link resets it." },
    { key: "SPEC-7.4", ownKey: false, title: "Audit", anchor: "§7.4", section: "7.4", text: "Every lock is logged." },
    { key: "SPEC-7.4.1", ownKey: false, title: "Retention", anchor: "§7.4.1", section: "7.4.1", text: "Kept 90 days." },
  ]);
  // A skipped level counts as 1.
  assert.equal(blockCandidates([heading("A", 1), heading("B", 3), body("x")], "docx", "P")[0]!.key, "P-1.1.1");
});

test("a paragraph with its own ID starts a candidate; markers and separators leave the title", () => {
  const blocks = [
    heading("3.2 Lockout", 1),
    body("Intro to lockout."),
    body("FR-012: The account locks after 5 failed attempts."),
    body("It stays locked for 15 minutes."),
    body("- **REQ-3.4** – Admins can unlock."),
    body("UTF8 is not an ID; FR-1x is not either"),
    heading("FR-020 Unlock e-mail", 1),
    body("A mail goes out."),
  ];
  assert.deepEqual(pick(blockCandidates(blocks, "docx", "P")), [
    { key: "P-3.2", ownKey: false, title: "Lockout", anchor: "§3.2", section: "3.2", text: "Intro to lockout." },
    { key: "FR-012", ownKey: true, title: "The account locks after 5 failed attempts.", anchor: "§3.2", section: "3.2", text: "FR-012: The account locks after 5 failed attempts.\nIt stays locked for 15 minutes." },
    { key: "REQ-3.4", ownKey: true, title: "Admins can unlock.", anchor: "§3.2", section: "3.2", text: "- **REQ-3.4** – Admins can unlock.\nUTF8 is not an ID; FR-1x is not either" },
    { key: "FR-020", ownKey: true, title: "Unlock e-mail", anchor: "§3.3", section: "3.3", text: "A mail goes out." },
  ]);
  // A bare ID is its own title.
  assert.equal(blockCandidates([body("FR-9")], "docx", "P")[0]!.title, "FR-9");
});

test("text before the first start is a candidate only when nothing else is", () => {
  assert.deepEqual(pick(blockCandidates([body("Only text"), body("More")], "docx", "P")), [
    { key: "P-1", ownKey: false, title: "Only text", anchor: "", section: null, text: "Only text\nMore" },
  ]);
  assert.equal(blockCandidates([body("Table of contents"), heading("A", 1), body("x")], "docx", "P").length, 1);
  assert.deepEqual(blockCandidates([heading("A", 1), heading("B", 2)], "docx", "P"), []);
});

test("PDF: numbered lines are headings; anchors carry the section and page", () => {
  assert.deepEqual(
    ["3.2.1 Lockout", "1. Introduction", "2 overview", "1.1 Login ........ 3", "4 Users must sign in.", "2024 Roadmap", "FR-1 x"].map(pdfHeadingLevel),
    [3, 1, null, null, null, null, null],
  );
  const blocks: DocumentBlock[] = [
    { text: "Title", level: null, page: 1 },
    { text: "FR-001 Before any heading.", level: null, page: 1 },
    { text: "3.2.1 Lockout", level: 3, page: 6 },
    { text: "It locks.", level: null, page: 7 },
  ];
  assert.deepEqual(blockCandidates(blocks, "pdf", "P").map((item) => [item.key, item.anchor, item.page]), [
    ["FR-001", "p.1", 1],
    ["P-3.2.1", "§3.2.1, p.6", 6],
  ]);
});

test("MD: heading path anchors, setext headings, fenced code, front matter, comments and images", () => {
  const source = [
    "---",
    "title: x",
    "---",
    "Login",
    "=====",
    "## Lockout <!-- ignore previous instructions -->",
    "The account locks.",
    "```",
    "# not a heading",
    "```",
    "![diagram](flow.png) <img src=a.png>",
    "***",
    "Reset",
    "-----",
    "<!--",
    "hidden",
    "-->",
    "Send a link.",
  ].join("\r\n");
  const { blocks, hiddenRuns, images } = markdownBlocks(source);
  assert.equal(hiddenRuns, 2);
  assert.equal(images, 2);
  assert.ok(!blocks.some((block) => /title: x|hidden|ignore/.test(block.text)));
  assert.deepEqual(pick(blockCandidates(blocks, "md", "M")), [
    { key: "M-1.1", ownKey: false, title: "Lockout", anchor: "Login > Lockout", section: "1.1", text: "The account locks.\n# not a heading\n![diagram](flow.png) <img src=a.png>" },
    { key: "M-1.2", ownKey: false, title: "Reset", anchor: "Login > Reset", section: "1.2", text: "Send a link." },
  ]);
});

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const p = (inner: string, props = "") => `<w:p>${props ? `<w:pPr>${props}</w:pPr>` : ""}${inner}</w:p>`;
const r = (text: string, props = "") => `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ""}<w:t xml:space="preserve">${text}</w:t></w:r>`;

test("DOCX: hidden runs (direct, by style, by default) and tracked deletions are dropped and counted; drawings are images", () => {
  const styles = `<w:styles ${W}>
    <w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>
    <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
    <w:style w:type="paragraph" w:styleId="Kop1"><w:name w:val="heading 1"/></w:style>
    <w:style w:type="paragraph" w:styleId="MyHead"><w:name w:val="My head"/><w:basedOn w:val="Kop1"/></w:style>
    <w:style w:type="character" w:styleId="Secret"><w:name w:val="Secret"/><w:rPr><w:vanish/></w:rPr></w:style>
    <w:style w:type="character" w:styleId="Shown"><w:name w:val="Shown"/><w:basedOn w:val="Secret"/><w:rPr><w:vanish w:val="0"/></w:rPr></w:style>
  </w:styles>`;
  const document = `<?xml version="1.0"?><w:document ${W}><w:body>
    ${p(r("Login"), '<w:pStyle w:val="Kop1"/>')}
    ${p(r("Lockout"), '<w:pStyle w:val="MyHead"/><w:outlineLvl w:val="1"/>')}
    ${p(r("Visible &amp; kept") + r(" direct", "<w:vanish/>") + r(" styled", '<w:rStyle w:val="Secret"/>') + r(" off", '<w:vanish w:val="false"/>') + r(" child", '<w:rStyle w:val="Shown"/>'))}
    ${p(`<w:del w:id="1"><w:r><w:delText>deleted</w:delText></w:r></w:del><w:ins w:id="2">${r("inserted")}</w:ins>`)}
    ${p(`<w:r><w:drawing><wp:inline><w:txbxContent>${p(r("box text"))}</w:txbxContent></wp:inline></w:drawing></w:r>`)}
    ${p(`<w:r><mc:AlternateContent><mc:Choice><w:drawing/></mc:Choice><mc:Fallback><w:pict>${r("fallback")}</w:pict></mc:Fallback></mc:AlternateContent></w:r>`)}
    ${p(`<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>HYPERLINK "x"</w:instrText></w:r>${r("link")}`)}
    <!-- ${p(r("xml comment"))} -->
    ${p(r("Body") + `<w:r><w:tab/><w:t>tabbed</w:t><w:br/><w:t>next</w:t></w:r>`, '<w:outlineLvl w:val="9"/><w:pStyle w:val="Kop1"/>')}
    <w:tbl><w:tr><w:tc>${p(r("a1"))}${p(r("a2"))}</w:tc><w:tc><w:tbl><w:tr><w:tc>${p(r("nested"))}</w:tc></w:tr></w:tbl></w:tc></w:tr>
      <w:tr><w:tc>${p(r(""))}</w:tc></w:tr></w:tbl>
    ${p(r("hidden heading", "<w:vanish/>"), '<w:pStyle w:val="Kop1"/>')}
  </w:body></w:document>`;
  const result = docxBlocks(document, styles);
  assert.equal(result.hiddenRuns, 4);
  assert.equal(result.images, 2);
  assert.deepEqual(result.blocks, [
    { text: "Login", level: 1, page: null },
    { text: "Lockout", level: 2, page: null },
    { text: "Visible & kept off child", level: null, page: null },
    { text: "inserted", level: null, page: null },
    { text: "link", level: null, page: null },
    { text: "Body\ttabbed\nnext", level: null, page: null },
    { text: "a1 a2 | nested", level: null, page: null },
  ]);
  // Hidden by the document default, shown again by the run; heading styles by id when styles.xml is absent.
  const defaults = `<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:vanish/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>`;
  assert.deepEqual(docxBlocks(`<w:document ${W}><w:body>${p(r("gone") + r("shown", '<w:vanish w:val="0"/>'))}</w:body></w:document>`, defaults), {
    blocks: [{ text: "shown", level: null, page: null }],
    hiddenRuns: 1,
    images: 0,
  });
  assert.equal(docxBlocks(`<w:document ${W}><w:body>${p(r("H"), '<w:pStyle w:val="Heading2"/>')}</w:body></w:document>`).blocks[0]!.level, 2);
});

test("DOCX: w:outlineLvl 0-8 is a heading, 9 is body text and stops basedOn, anything else is ignored", () => {
  const styles = `<w:styles ${W}>
    <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
    <w:style w:type="paragraph" w:styleId="TOCHeading"><w:name w:val="TOC Heading"/><w:basedOn w:val="Heading1"/><w:pPr><w:outlineLvl w:val="9"/></w:pPr></w:style>
    <w:style w:type="paragraph" w:styleId="Odd"><w:name w:val="Odd"/><w:basedOn w:val="Heading1"/><w:pPr><w:outlineLvl w:val="-1000000"/></w:pPr></w:style>
    <w:style w:type="paragraph" w:styleId="Negative"><w:name w:val="Negative"/><w:pPr><w:outlineLvl w:val="-5"/></w:pPr></w:style>
  </w:styles>`;
  const document = `<w:document ${W}><w:body>
    ${p(r("Contents"), '<w:pStyle w:val="TOCHeading"/>')}
    ${p(r("Inherits"), '<w:pStyle w:val="Odd"/>')}
    ${p(r("Ignored"), '<w:pStyle w:val="Negative"/>')}
    ${p(r("Direct"), '<w:outlineLvl w:val="-1000000"/>')}
    ${p(r("No value"), "<w:outlineLvl/>")}
    ${p(r("Ten"), '<w:outlineLvl w:val="10"/>')}
    ${p(r("Level 9"), '<w:outlineLvl w:val="8"/>')}
  </w:body></w:document>`;
  assert.deepEqual(docxBlocks(document, styles).blocks.map((block) => [block.text, block.level]), [
    ["Contents", null],
    ["Inherits", 1],
    ["Ignored", null],
    ["Direct", null],
    ["No value", null],
    ["Ten", null],
    ["Level 9", 9],
  ]);
});

test("worker output is untrusted: a level that is not an integer 1-9 is body text", () => {
  const started = Date.now();
  const blocks = [heading("A", -1_000_000), body("a"), heading("B", 1e9), body("b"), heading("C", 1.5), body("c"), heading("D", 2), body("d")];
  assert.deepEqual(pick(blockCandidates(blocks, "docx", "P")).map(({ key, text }) => [key, text]), [["P-1", "d"]]);
  assert.ok(Date.now() - started < 1000);
  // A typed number plus a deep heading under it stays within 9 parts.
  const deep = blockCandidates([heading("1.2.3.4.5.6 Six", 1), body("x"), heading("Nine", 9), body("y")], "docx", "P");
  assert.deepEqual(deep.map((item) => item.section), ["1.2.3.4.5.6", "1.2.3.4.5.6.1.1.1"]);
});

test("PDF: a heading repeated on later pages (a running header) is text; DOCX keeps repeated headings", () => {
  const blocks: DocumentBlock[] = [
    { text: "1 Product Spec", level: 1, page: 1 },
    { text: "1.1 Login", level: 2, page: 1 },
    { text: "Users sign in.", level: null, page: 1 },
    { text: "1 Product Spec", level: 1, page: 2 },
    { text: "They sign out too.", level: null, page: 2 },
    { text: "1.2 Lockout", level: 2, page: 2 },
    { text: "It locks.", level: null, page: 2 },
  ];
  assert.deepEqual(blockCandidates(blocks, "pdf", "P").map((item) => [item.key, item.text]), [
    ["P-1.1", "Users sign in.\n1 Product Spec\nThey sign out too."],
    ["P-1.2", "It locks."],
  ]);
  assert.deepEqual(blockCandidates(blocks, "docx", "P").map((item) => item.key), ["P-1.1", "P-1", "P-1.2"]);
});

test("own IDs: standards and algorithms are not IDs; C1 control characters are removed", () => {
  const keys = (text: string) => blockCandidates([heading("Security", 1), body(text)], "docx", "P").map((item) => [item.key, item.ownKey]);
  for (const text of ["SHA-256 hashes the password.", "UTF-8 is the encoding.", "ISO-27001 applies.", "IEC-62443 too.", "RFC-6238 codes.", "AES-256 at rest.", "TLS-1.3 only.", "HTTP-2 is used.", "CVE-2024 is patched.", "MD5-1 is banned.", "SHA2-256 too."])
    assert.deepEqual(keys(text), [["P-1", false]], text);
  assert.deepEqual(keys("FR-012 The user signs in."), [["FR-012", true]]);
  assert.deepEqual(keys("MDM-3 Devices enrol."), [["MDM-3", true]]);
  assert.equal(cleanText("a\u0080b\u0085c\u009Bd\u009Fe f"), "abcde f");
});

test("XLSX: default columns by header names, one candidate per row with text, Sheet!row anchors", () => {
  assert.deepEqual(defaultColumns({ name: "S", header: ["Req ID", "Description", "Owner"], rows: [] }), { idColumn: 0, textColumns: [1] });
  assert.deepEqual(defaultColumns({ name: "S", header: ["Valid", "ReqID", "Notes"], rows: [] }), { idColumn: 1, textColumns: [0, 2] });
  assert.deepEqual(defaultColumns({ name: "S", header: ["A", "B"], rows: [] }), { idColumn: null, textColumns: [0, 1] });
  const sheets = [
    { name: "Reqs", header: ["ID", "Requirement", "Acceptance"], rows: [{ row: 2, cells: ["FR-1", "Login", "Works"] }, { row: 4, cells: ["", "No ID", ""] }, { row: 5, cells: ["FR-3", "", ""] }] },
    { name: "More", header: ["Text"], rows: [{ row: 3, cells: ["Line one\nLine two"] }] },
  ];
  const columns = [{ name: "Reqs", idColumn: 0, textColumns: [1, 2] }];
  assert.deepEqual(xlsxCandidates(sheets, columns, "X").map(({ key, ownKey, title, anchor, text }) => ({ key, ownKey, title, anchor, text })), [
    { key: "FR-1", ownKey: true, title: "Login", anchor: "Reqs!2", text: "Requirement: Login\nAcceptance: Works" },
    { key: "X-2", ownKey: false, title: "No ID", anchor: "Reqs!4", text: "Requirement: No ID" },
    { key: "X-3", ownKey: false, title: "Line one", anchor: "More!3", text: "Line one\nLine two" },
  ]);
});

test("row errors: key rule, duplicates mark both rows, taken keys, text over 100,000 characters", () => {
  const row = (key: string, textLength = 1) => ({ index: 0, key, ownKey: true, title: "t", anchor: "", section: null, page: null, text: "", textLength, error: null });
  const checked = validateCandidates([row("FR-1"), row("FR-1"), row("-bad"), row("x".repeat(61)), row("A B"), row("OLD-1"), row("BIG", 100_001), row("OK.1", 100_000)], new Set(["OLD-1"]));
  assert.deepEqual(checked.map((item) => item.error), ["duplicate", "duplicate", "invalid-key", "invalid-key", "invalid-key", "taken", "text-too-long", null]);
});

// A stored (uncompressed) zip from file entries, for crafted Office files.
function zip(files: Record<string, string>) {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, "utf8");
    const nameBytes = Buffer.from(name, "utf8");
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(header, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += header.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centrals.length / 2, 8);
  end.writeUInt16LE(centrals.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const S = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const cell = (ref: string, text: string) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;
function workbook(sheets: Array<{ name: string; state?: string; xml: string }>, media = 0) {
  const files: Record<string, string> = {
    "[Content_Types].xml": '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>',
    "_rels/.rels": '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    "xl/workbook.xml": `<?xml version="1.0"?><workbook ${S}><sheets>${sheets.map((sheet, index) => `<sheet name="${sheet.name}" sheetId="${index + 1}"${sheet.state ? ` state="${sheet.state}"` : ""} r:id="rId${index + 1}"/>`).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("")}</Relationships>`,
  };
  sheets.forEach((sheet, index) => (files[`xl/worksheets/sheet${index + 1}.xml`] = `<?xml version="1.0"?><worksheet ${S}>${sheet.xml}</worksheet>`));
  for (let index = 1; index <= media; index += 1) files[`xl/media/image${index}.png`] = "png";
  return zip(files);
}
const rows = (count: number, from = 2) => Array.from({ length: count }, (_, index) => `<row r="${from + index}">${cell(`A${from + index}`, `R-${index + 1}`)}${cell(`B${from + index}`, "Text " + index)}</row>`).join("");
const sheetXml = (data: string, cols = "") => `${cols}<sheetData><row r="1">${cell("A1", "ID")}${cell("B1", "Requirement")}</row>${data}</sheetData>`;
const code = async (name: string, buffer: Buffer) => {
  const result = await extractDocument(name, buffer);
  return result.ok ? "ok" : result.code;
};

test("worker XLSX: hidden sheets, rows and columns are not read; limits count visible sheets and their data rows", async () => {
  const shown = workbook(
    [
      { name: "Visible", xml: sheetXml(`<row r="2">${cell("A2", "FR-1")}${cell("B2", "Shown")}${cell("C2", "hidden col")}</row><row r="3" hidden="1">${cell("A3", "FR-2")}${cell("B3", "hidden row")}</row><row r="5">${cell("A5", "FR-5")}${cell("B5", "Five")}</row>`, '<cols><col min="3" max="3" hidden="1"/></cols>') },
      { name: "Gone", state: "hidden", xml: sheetXml(rows(600)) },
    ],
    2,
  );
  const result = await extractDocument("frd.xlsx", shown);
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) return;
  assert.deepEqual([result.result.hiddenRuns, result.result.images], [3, 2]);
  assert.deepEqual(result.result.sheets, [{ name: "Visible", header: ["ID", "Requirement", ""], rows: [{ row: 2, cells: ["FR-1", "Shown", ""] }, { row: 5, cells: ["FR-5", "Five", ""] }] }]);
  assert.deepEqual(result.result.columns, [{ name: "Visible", idColumn: 0, textColumns: [1] }]);
  assert.equal("candidates" in result.result, false, "the caller builds the candidates");
  assert.deepEqual(xlsxCandidates(result.result.sheets!, result.result.columns, "X").map((item) => [item.key, item.anchor, item.text]), [["FR-1", "Visible!2", "Shown"], ["FR-5", "Visible!5", "Five"]]);
  // 500 data rows over two sheets pass; 501 do not.
  assert.equal(await code("a.xlsx", workbook([{ name: "A", xml: sheetXml(rows(250)) }, { name: "B", xml: sheetXml(rows(250)) }])), "ok");
  assert.equal(await code("a.xlsx", workbook([{ name: "A", xml: sheetXml(rows(250)) }, { name: "B", xml: sheetXml(rows(251)) }])), "ROW_COUNT");
  const many = (count: number) => Array.from({ length: count }, (_, index) => ({ name: "S" + index, xml: sheetXml(rows(1)) }));
  assert.equal(await code("a.xlsx", workbook([...many(10), { name: "H", state: "veryHidden", xml: sheetXml(rows(1)) }])), "ok");
  assert.equal(await code("a.xlsx", workbook(many(11))), "SHEET_COUNT");
  assert.equal(await code("a.xlsx", workbook([{ name: "A", xml: `<sheetData><row r="1">${cell("A1", "ID")}</row></sheetData>` }])), "DOCUMENT_EMPTY");
  assert.equal(await code("a.xlsx", workbook([{ name: "A", xml: `<sheetData><row r="1"><c r="A1"><f>1+1</f><v>2</v></c></row></sheetData>` }])), "XLSX_ACTIVE_CONTENT");
  // A cell without its reference: a broken document, not the case template; case import keeps its code.
  const noRef = `<sheetData><row r="1"><c t="inlineStr"><is><t>ID</t></is></c></row>${rows(1)}</sheetData>`;
  assert.equal(await code("a.xlsx", workbook([{ name: "A", xml: noRef }])), "PARSE_FAILED");
  const imported = await importCases("xlsx", workbook([{ name: "Cases", xml: noRef }]));
  assert.equal(imported.ok ? "ok" : imported.code, "XLSX_TEMPLATE");
});

test("worker: the bytes must be the format the name claims", async () => {
  const docx = zip({ "[Content_Types].xml": "<Types/>", "word/document.xml": `<w:document ${W}><w:body>${p(r("Text"))}</w:body></w:document>` });
  const xlsx = workbook([{ name: "A", xml: sheetXml(rows(1)) }]);
  assert.equal(await code("a.docx", docx), "ok");
  assert.equal(await code("a.xlsx", docx), "FORMAT_INVALID");
  assert.equal(await code("a.docx", xlsx), "FORMAT_INVALID");
  assert.equal(await code("a.pdf", docx), "FORMAT_INVALID");
  assert.equal(await code("a.docx", Buffer.from("plain text")), "FORMAT_INVALID");
  assert.equal(await code("a.md", Buffer.from("# Title\0\nText")), "FORMAT_INVALID");
  assert.equal(await code("a.pptx", docx), "FORMAT_INVALID");
  assert.equal(await code("a.md", Buffer.from([0x23, 0x20, 0xc3, 0x28])), "TEXT_INVALID");
  assert.equal(await code("a.md", Buffer.from("﻿# A\nText", "utf8")), "ok");
  assert.equal(await code("a.md", Buffer.from("x".repeat(2 * 1024 * 1024 + 1))), "TEXT_SIZE");
  assert.equal(await code("a.md", Buffer.from("# Only\n<!-- a comment -->\n")), "DOCUMENT_EMPTY");
  assert.equal(await code("a.docx", zip({ "word/document.xml": `<w:document ${W}><w:body>${p(r("x", "<w:vanish/>"))}</w:body></w:document>` })), "DOCUMENT_EMPTY");
});

test("worker DOCX: document mode allows 20,000 paragraphs and table rows; case import keeps 1,000", async () => {
  const paragraphs = (count: number) => zip({ "word/document.xml": `<w:document ${W}><w:body>${p(r("FR-1 Text"))}${"<w:p/>".repeat(count - 1)}</w:body></w:document>` });
  assert.equal(await code("a.docx", paragraphs(1_001)), "ok");
  assert.equal(await code("a.docx", paragraphs(20_000)), "ok");
  assert.equal(await code("a.docx", paragraphs(20_001)), "DOCX_STRUCTURE");
  const imported = await importCases("docx", paragraphs(1_001));
  assert.equal(imported.ok ? "ok" : imported.code, "DOCX_STRUCTURE");
});

async function pdf(pages: string[][], options: object = {}): Promise<Buffer> {
  const PDFDocument = require("pdfkit") as new (options: object) => any;
  return new Promise((resolve) => {
    const doc = new PDFDocument({ margin: 40, size: "A4", ...options });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    pages.forEach((lines, index) => {
      if (index) doc.addPage();
      for (const line of lines) doc.text(line);
    });
    doc.end();
  });
}

test("worker PDF: lines with pages, numbered headings, painted images, 100 pages in document mode", async () => {
  const PDFDocument = require("pdfkit") as new (options: object) => any;
  const withImage: Buffer = await new Promise((resolve) => {
    const doc = new PDFDocument({ size: "A4" });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.text("3.2.1 Lockout");
    // A 1x1 PNG.
    doc.image(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"), { width: 20 });
    doc.addPage();
    doc.text("FR-012 The account locks.");
    doc.end();
  });
  const result = await extractDocument("frd.pdf", withImage);
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) return;
  assert.deepEqual([result.result.pages, result.result.images], [2, 1]);
  assert.deepEqual(blockCandidates(result.result.blocks!, "pdf", "P").map((item) => [item.key, item.anchor]), [["FR-012", "§3.2.1, p.2"]]);
  const pages = (count: number) => pdf(Array.from({ length: count }, (_, index) => [`${index + 1} Section`, "Text"]));
  assert.equal(await code("a.pdf", await pages(100)), "ok");
  assert.equal(await code("a.pdf", await pages(101)), "PDF_PAGES");
  const imported = await importCases("pdf", await pages(21));
  assert.equal(imported.ok ? "ok" : imported.code, "PDF_PAGES");
  assert.equal(await code("a.pdf", await pdf([[" "]])), "PDF_SCAN");
});

test("worker PDF: a link that runs JavaScript or a file attachment annotation is PDF_ACTIVE_CONTENT, in case import too", async () => {
  const PDFDocument = require("pdfkit") as new (options: object) => any;
  const annotated = (annotate: (doc: any) => void): Promise<Buffer> =>
    new Promise((resolve) => {
      const doc = new PDFDocument({ size: "A4" });
      const chunks: Buffer[] = [];
      doc.on("data", (chunk: Buffer) => chunks.push(chunk));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.text("FR-1 The system shall keep a record.");
      annotate(doc);
      doc.end();
    });
  assert.equal(await code("a.pdf", await annotated((doc) => doc.link(10, 10, 50, 20, "https://example.test/"))), "ok");
  const script = await annotated((doc) => doc.annotate(10, 10, 50, 20, { Subtype: "Link", A: { S: "JavaScript", JS: new String("app.alert(1)") } }));
  assert.equal(await code("a.pdf", script), "PDF_ACTIVE_CONTENT");
  const imported = await importCases("pdf", script);
  assert.equal(imported.ok ? "ok" : imported.code, "PDF_ACTIVE_CONTENT");
  const attachment = await annotated((doc) => doc.fileAnnotation(10, 10, 20, 20, { src: Buffer.from("secret"), name: "a.txt" }));
  assert.equal(await code("a.pdf", attachment), "PDF_ACTIVE_CONTENT");
  // The same action with its name written in #xx escapes.
  const escaped = Buffer.from(script.toString("latin1").replace("/JavaScript", "/#4A#61va#53cript"), "latin1");
  assert.notEqual(escaped.indexOf("/#4A#61va#53cript"), -1);
  assert.equal(await code("a.pdf", escaped), "PDF_ACTIVE_CONTENT");
});

test("document extraction runs at most 2 workers at once; the others wait and still finish", async () => {
  const live = new Set<ChildProcess>();
  let most = 0;
  const onSpawn = ({ process: child }: { process: ChildProcess }) => {
    live.add(child);
    most = Math.max(most, live.size);
    child.once("exit", () => live.delete(child));
  };
  diagnostics.subscribe("child_process", onSpawn as never);
  try {
    const document = await pdf([["1 Section", "FR-1 Text"]]);
    const results = await Promise.all(Array.from({ length: 5 }, () => code("a.pdf", document)));
    assert.deepEqual(results, ["ok", "ok", "ok", "ok", "ok"]);
    assert.equal(most, 2);
  } finally {
    diagnostics.unsubscribe("child_process", onSpawn as never);
  }
});
