// TB-058 slice a, worker side of document intake (criteria 2-13, 18, 21 and 22 as far as the worker answers them).
// What the preview holds (anchors, keys, hidden-run counts) is checked through the server route in
// apps/server/src/tb058a-documents.test.ts; here only the codes, the limits and the sandbox. Each test names its criterion.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import test from "node:test";
import { crc32, deflateRawSync, deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { blockCandidates, type DocumentBlock, type DocumentCandidate, extractDocument, importCases, useTestDeadline, xlsxCandidates } from "./index.ts";

useTestDeadline();

const require = createRequire(import.meta.url);
const yauzl = require("yauzl") as { fromBuffer(buffer: Buffer, options: object, done: (error: Error | null, zip: any) => void): void };
const worker = fileURLToPath(new URL("../import/import-worker.mjs", import.meta.url));

const MiB = 1024 * 1024;
const outcome = async (name: string, body: Buffer | string) => {
  const result = (await extractDocument(name, Buffer.isBuffer(body) ? body : Buffer.from(body))) as { ok: boolean; code?: string };
  return result.ok ? "ok" : (result.code as string);
};

/** A zip written by hand, so a test can plant any entry (a bomb, a link, a macro). */
function zip(files: Array<[string, Buffer | string]>): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of files) {
    const raw = Buffer.from(data);
    const packed = deflateRawSync(raw);
    const label = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(label.length, 26);
    parts.push(local, label, packed);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(crc32(raw), 16);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(raw.length, 24);
    entry.writeUInt16LE(label.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, label);
    offset += 30 + label.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

/** Every file of a zip as text, in order, so a real xlsx can be patched and written again. */
function entries(buffer: Buffer): Promise<Array<[string, string]>> {
  return new Promise((done, fail) =>
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (error, archive) => {
      if (error) return fail(error);
      const out: Array<[string, string]> = [];
      archive.on("entry", (entry: { fileName: string }) =>
        archive.openReadStream(entry, (streamError: Error | null, stream: NodeJS.ReadableStream) => {
          if (streamError) return fail(streamError);
          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk));
          stream.on("end", () => (out.push([entry.fileName, Buffer.concat(chunks).toString("utf8")]), archive.readEntry()));
        }),
      );
      archive.on("end", () => done(out));
      archive.readEntry();
    }),
  );
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const para = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
/** A small valid DOCX; `extra` adds parts, `rels` the document's relationships, `prolog` goes before the root element. */
function docx(body = para("Heading") + para("The system shall keep a record."), options: { extra?: Array<[string, Buffer | string]>; rels?: string; prolog?: string } = {}): Buffer {
  const rels = options.rels ? [["word/_rels/document.xml.rels", `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${options.rels}</Relationships>`] as [string, string]] : [];
  return zip([
    ["[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
    ["_rels/.rels", '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
    ["word/document.xml", `${options.prolog ?? ""}<w:document ${W}><w:body>${body}</w:body></w:document>`],
    ...rels,
    ...(options.extra ?? []),
  ]);
}

async function xlsx(sheets: Array<{ name: string; rows: string[][] }>): Promise<Buffer> {
  const writeExcelFile = (await import("write-excel-file/node")).default;
  return writeExcelFile(sheets.map((sheet) => ({ sheet: sheet.name, data: sheet.rows })) as never).toBuffer();
}
const table = (rows: number, columns = 2) => [Array.from({ length: columns }, (_, c) => (c === 0 ? "ID" : "Requirement " + c)), ...Array.from({ length: rows }, (_, r) => Array.from({ length: columns }, (_, c) => (c === 0 ? "FR-" + (r + 1) : "text " + r + "." + c)))];

async function pdf(build: (doc: any) => void, options: object = {}): Promise<Buffer> {
  const loaded = require("pdfkit");
  const PDFDocument = loaded.default ?? loaded;
  return new Promise((done, fail) => {
    const doc = new PDFDocument(options);
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("error", fail);
    doc.on("end", () => done(Buffer.concat(chunks)));
    build(doc);
    doc.end();
  });
}
/** A one-page PDF written by hand, so the catalog can carry an action that pdfkit cannot write. */
function rawPdf(catalogExtra: string, options: { pageExtra?: string; resources?: string; content?: string; objects?: string[] } = {}): Buffer {
  const content = "BT /F1 12 Tf 72 700 Td (The system shall keep a record.) Tj ET" + (options.content ?? "");
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R ${catalogExtra} >>`,
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> ${options.resources ?? ""} >> ${options.pageExtra ?? ""} >>`,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...(options.objects ?? []),
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => (offsets.push(out.length), (out += `${index + 1} 0 obj\n${body}\nendobj\n`)));
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => String(at).padStart(10, "0") + " 00000 n \n").join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
const pages = (count: number) => pdf((doc) => Array.from({ length: count }, (_, n) => (n > 0 && doc.addPage(), doc.text("Page " + (n + 1) + " the system shall keep a record."))));

test("AC1: each of the four formats within limits is extracted", async () => {
  assert.equal(await outcome("frd.md", "# Login\n\nThe system shall lock the account after five failed attempts.\n"), "ok");
  assert.equal(await outcome("frd.markdown", "# Login\n\nThe system shall lock the account.\n"), "ok");
  assert.equal(await outcome("frd.docx", docx()), "ok");
  assert.equal(await outcome("frd.pdf", await pages(2)), "ok");
  assert.equal(await outcome("frd.xlsx", await xlsx([{ name: "FRD", rows: table(3) }])), "ok");
});

test("AC2: a file of another type is FORMAT_INVALID: doc, pptx, png, exe, zip, no extension", async () => {
  const ole = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(512)]);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
  const exe = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(128)]);
  const pptx = zip([["ppt/presentation.xml", "<p/>"], ["[Content_Types].xml", "<Types/>"]]);
  for (const [name, body] of [["a.doc", ole], ["a.pptx", pptx], ["a.png", png], ["a.exe", exe], ["a.zip", zip([["a.txt", "x"]])], ["README", Buffer.from("text")], ["a.txt", Buffer.from("text")]] as const)
    assert.equal(await outcome(name, body), "FORMAT_INVALID", name);
});

test("AC2 (decision 8): the bytes must fit the extension: text named .pdf or .docx, an xlsx named .docx and the other way round", async () => {
  const sheet = await xlsx([{ name: "FRD", rows: table(1) }]);
  assert.equal(await outcome("a.pdf", "not a pdf"), "FORMAT_INVALID");
  assert.equal(await outcome("a.docx", "not a zip"), "FORMAT_INVALID");
  assert.equal(await outcome("a.xlsx", "not a zip"), "FORMAT_INVALID");
  assert.equal(await outcome("a.docx", sheet), "FORMAT_INVALID");
  assert.equal(await outcome("a.xlsx", docx()), "FORMAT_INVALID");
  assert.equal(await outcome("a.pdf", docx()), "FORMAT_INVALID");
});

test("AC3: over 10 MiB is UPLOAD_TOO_LARGE; exactly 10 MiB is not (it is over the text limit instead)", async () => {
  assert.equal(await outcome("big.md", Buffer.alloc(10 * MiB + 1, 97)), "UPLOAD_TOO_LARGE");
  assert.equal(await outcome("big.md", Buffer.alloc(10 * MiB, 97)), "TEXT_SIZE");
});

test("AC4: a PDF over 100 pages is PDF_PAGES; 100 pages are accepted", async () => {
  assert.equal(await outcome("a.pdf", await pages(101)), "PDF_PAGES");
  assert.equal(await outcome("a.pdf", await pages(100)), "ok");
});

test("AC5: a PDF without selectable text is PDF_SCAN", async () => {
  assert.equal(await outcome("scan.pdf", await pdf((doc) => doc.rect(50, 50, 200, 200).fill("red"))), "PDF_SCAN");
});

test("AC6: an encrypted PDF is PDF_ENCRYPTED", async () => {
  assert.equal(await outcome("a.pdf", await pdf((doc) => doc.text("The system shall keep a record."), { userPassword: "user", ownerPassword: "owner" })), "PDF_ENCRYPTED");
});

test("AC7: a PDF with an embedded file is PDF_ACTIVE_CONTENT", async () => {
  assert.equal(await outcome("a.pdf", rawPdf("")), "ok", "control");
  assert.equal(await outcome("a.pdf", await pdf((doc) => (doc.text("The system shall keep a record."), doc.file(Buffer.from("secret"), { name: "note.txt" })))), "PDF_ACTIVE_CONTENT");
});

// pdfjs-dist 5.4 has no getJavaScript(); its API is getJSActions(). The case-import check calls the missing method with `?.`, so it never fires.
test("AC7: a PDF with JavaScript in its open action is PDF_ACTIVE_CONTENT", async () => {
  assert.equal(await outcome("a.pdf", rawPdf("/OpenAction << /S /JavaScript /JS (app.alert\(1\)) >>")), "PDF_ACTIVE_CONTENT");
});

test("AC7: a PDF with JavaScript in its name tree is PDF_ACTIVE_CONTENT", async () => {
  assert.equal(await outcome("a.pdf", rawPdf("/Names << /JavaScript << /Names [(start) << /S /JavaScript /JS (app.alert\(1\)) >>] >> >>")), "PDF_ACTIVE_CONTENT");
});

test("AC8: a DOCX with an external link or an embedded object is DOCX_EXTERNAL_CONTENT", async () => {
  assert.equal(await outcome("a.docx", docx()), "ok", "control");
  const link = '<Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.test/" TargetMode="External"/>';
  assert.equal(await outcome("a.docx", docx(undefined, { rels: link })), "DOCX_EXTERNAL_CONTENT", "external link");
  assert.equal(await outcome("a.docx", docx(undefined, { extra: [["word/embeddings/oleObject1.bin", "object"]] })), "DOCX_EXTERNAL_CONTENT", "embedded object");
});

// The case-import preflight answers ZIP_INVALID for a DOCTYPE or ENTITY; the criterion names DOCX_EXTERNAL_CONTENT.
test("AC8: a DOCX with an entity is DOCX_EXTERNAL_CONTENT", async () => {
  assert.equal(await outcome("a.docx", docx(undefined, { prolog: '<!DOCTYPE x [<!ENTITY a "b">]>' })), "DOCX_EXTERNAL_CONTENT");
});

test("TB-058 risk 1: an entity in styles.xml is refused as well (the worker reads that part in document mode)", async () => {
  const code = await outcome("a.docx", docx(undefined, { extra: [["word/styles.xml", '<!DOCTYPE s [<!ENTITY a "b">]><w:styles ' + W + "/>"]] }));
  assert.ok(code === "DOCX_EXTERNAL_CONTENT" || code === "ZIP_INVALID", code);
});

test("AC9: an XLSX with a formula, a macro or an external link is XLSX_ACTIVE_CONTENT", async () => {
  const base = await xlsx([{ name: "FRD", rows: table(2) }]);
  assert.equal(await outcome("a.xlsx", base), "ok", "control");
  const parts = await entries(base);
  const formula = parts.map(([name, text]): [string, string] => [name, /^xl\/worksheets\//.test(name) ? text.replace("</sheetData>", '<row r="99"><c r="A99"><f>1+1</f><v>2</v></c></row></sheetData>') : text]);
  assert.equal(await outcome("a.xlsx", zip(formula)), "XLSX_ACTIVE_CONTENT", "formula");
  assert.equal(await outcome("a.xlsx", zip([...parts, ["xl/vbaProject.bin", "macro"]])), "XLSX_ACTIVE_CONTENT", "macro");
  assert.equal(await outcome("a.xlsx", zip([...parts, ["xl/externalLinks/externalLink1.xml", "<externalLink/>"]])), "XLSX_ACTIVE_CONTENT", "external link");
});

test("AC10: an Office file that expands over 100:1 is ZIP_RATIO, one over 40 MiB is ZIP_EXPANDED_SIZE (DOCX and XLSX)", async () => {
  const sheet = await entries(await xlsx([{ name: "FRD", rows: table(1) }]));
  for (const [kind, build] of [
    ["docx", (extra: Buffer) => docx(undefined, { extra: [["word/media/zeros.bin", extra]] })],
    ["xlsx", (extra: Buffer) => zip([...sheet, ["xl/media/zeros.bin", extra]])],
  ] as const) {
    assert.equal(await outcome("a." + kind, build(Buffer.alloc(3 * MiB))), "ZIP_RATIO", kind + " ratio");
    assert.equal(await outcome("a." + kind, build(Buffer.alloc(41 * MiB))), "ZIP_EXPANDED_SIZE", kind + " expanded");
  }
});

test("AC11: an MD file that is not valid UTF-8 is TEXT_INVALID", async () => {
  assert.equal(await outcome("a.md", Buffer.from([0x23, 0x20, 0x41, 0x0a, 0xff, 0xfe, 0x41])), "TEXT_INVALID");
  assert.equal(await outcome("a.md", "# Ünïcode ✓\n\nThe system shall accept it.\n"), "ok", "control");
});

test("TB-058 decision 7: MD text over 2 MiB is TEXT_SIZE", async () => {
  assert.equal(await outcome("a.md", Buffer.alloc(2 * MiB + 1, 97)), "TEXT_SIZE");
});

test("AC12: a file with no text after extraction is DOCUMENT_EMPTY (MD, DOCX)", async () => {
  assert.equal(await outcome("a.md", "  \n\n \t \n"), "DOCUMENT_EMPTY");
  assert.equal(await outcome("a.docx", docx(para(" ") + "<w:p/>")), "DOCUMENT_EMPTY");
});

test("AC13: in all four modes the worker refuses extra environment variables with ENV_BLOCKED", () => {
  const run = (format: string, extra: Record<string, string>) => {
    const out = spawnSync(process.execPath, [worker, format], {
      input: "# Login\n\nThe system shall lock the account.\n",
      env: { PATH: process.env.PATH ?? "", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), ...extra },
      encoding: "utf8",
    });
    const parsed = JSON.parse(out.stdout);
    return parsed.ok ? "ok" : (parsed.code as string);
  };
  assert.equal(run("document-md", {}), "ok", "control");
  for (const format of ["document-pdf", "document-docx", "document-md", "document-xlsx"]) assert.equal(run(format, { TEST_BENCH_PROBE_SECRET: "synthetic" }), "ENV_BLOCKED", format);
});

test("AC13: a secret in the server's own environment never reaches the worker (it runs with an allowlist)", async () => {
  process.env.TEST_BENCH_PROBE_SECRET = "synthetic";
  try {
    assert.equal(await outcome("a.md", "# Login\n\nThe system shall lock the account.\n"), "ok");
  } finally {
    delete process.env.TEST_BENCH_PROBE_SECRET;
  }
});

test("AC18: an XLSX over 500 data rows is ROW_COUNT; 500 are accepted", async () => {
  assert.equal(await outcome("a.xlsx", await xlsx([{ name: "FRD", rows: table(501) }])), "ROW_COUNT");
  assert.equal(await outcome("a.xlsx", await xlsx([{ name: "FRD", rows: table(500) }])), "ok");
});

test("AC18 (decision 5): the 500 rows are the total over the sheets", async () => {
  assert.equal(await outcome("a.xlsx", await xlsx([{ name: "One", rows: table(251) }, { name: "Two", rows: table(250) }])), "ROW_COUNT");
  assert.equal(await outcome("a.xlsx", await xlsx([{ name: "One", rows: table(250) }, { name: "Two", rows: table(250) }])), "ok");
});

test("AC18: an XLSX over 64 columns is COLUMN_COUNT; 64 are accepted", async () => {
  assert.equal(await outcome("a.xlsx", await xlsx([{ name: "FRD", rows: table(2, 65) }])), "COLUMN_COUNT");
  assert.equal(await outcome("a.xlsx", await xlsx([{ name: "FRD", rows: table(2, 64) }])), "ok");
});

test("AC18: an XLSX with more than 10 visible sheets is SHEET_COUNT; 10 are accepted", async () => {
  const book = (count: number) => xlsx(Array.from({ length: count }, (_, n) => ({ name: "S" + n, rows: table(2) })));
  assert.equal(await outcome("a.xlsx", await book(11)), "SHEET_COUNT");
  assert.equal(await outcome("a.xlsx", await book(10)), "ok");
});

test("AC21 AC22 (worker half): a DOCX full of hidden runs, deleted text, comments, headers and drawings still extracts", async () => {
  const body =
    para("Heading") +
    '<w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>HIDDEN</w:t></w:r><w:del w:id="1" w:author="a"><w:r><w:delText>DELETED</w:delText></w:r></w:del><w:r><w:t>The system shall keep a record.</w:t></w:r></w:p>' +
    '<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"/></w:drawing></w:r></w:p>';
  const extra: Array<[string, string]> = [
    ["word/comments.xml", `<w:comments ${W}><w:comment w:id="0"><w:p><w:r><w:t>COMMENT</w:t></w:r></w:p></w:comment></w:comments>`],
    ["word/header1.xml", `<w:hdr ${W}><w:p><w:r><w:t>HEADER</w:t></w:r></w:p></w:hdr>`],
    ["word/footer1.xml", `<w:ftr ${W}><w:p><w:r><w:t>FOOTER</w:t></w:r></w:p></w:ftr>`],
  ];
  assert.equal(await outcome("a.docx", docx(body, { extra })), "ok");
});

test("EM decision Q-A: in document mode a DOCX may hold 20,000 paragraphs plus table rows; one more is DOCX_STRUCTURE", async () => {
  // A heading, plain paragraphs, and 500 one-cell rows (each row counts its own paragraph and itself).
  const body = (plain: number) =>
    para("1 Specification") +
    Array.from({ length: plain }, (_, n) => para("Line " + n + " of the specification.")).join("") +
    Array.from({ length: 500 }, (_, n) => `<w:tbl><w:tr><w:tc>${para("Row " + n + " of the table.")}</w:tc></w:tr></w:tbl>`).join("");
  assert.equal(await outcome("a.docx", docx(body(1_500))), "ok", "above the 1,000 of case import");
  assert.equal(await outcome("a.docx", docx(body(18_999))), "ok", "1 + 18,999 + 500 paragraphs + 500 rows = 20,000");
  assert.equal(await outcome("a.docx", docx(body(19_000))), "DOCX_STRUCTURE", "20,001");
  // Case import keeps its own limit.
  const imported = await importCases("docx", docx(body(1_001)));
  assert.equal(imported.ok ? "ok" : imported.code, "DOCX_STRUCTURE");
});

// ---------------------------------------------------------------- fix round 1

/** The candidates the worker built, or a failed assertion naming the refusal. */
async function candidatesOf(name: string, body: Buffer | string): Promise<DocumentCandidate[]> {
  const result = await extractDocument(name, Buffer.isBuffer(body) ? body : Buffer.from(body));
  assert.ok(result.ok, JSON.stringify(result));
  const { sheets, columns, blocks, format, prefix } = result.result;
  return sheets ? xlsxCandidates(sheets, columns, prefix) : blockCandidates(blocks ?? [], format, prefix);
}
const block = (text: string, level: number | null = null): DocumentBlock => ({ text, level, page: null });
const STYLES = (extra = "") =>
  `<w:styles ${W}><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style>${extra}</w:styles>`;
const styled = (style: string, text: string) => `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
const withStyles = (body: string, styles: string) => docx(body, { extra: [["word/styles.xml", styles]] });

// Wall time is the only clock here: the extraction runs in a child worker, which process.cpuUsage cannot see.
async function negativeOutline(boundMs?: number) {
  const negative = "-100000000";
  const variants: Array<[string, Buffer]> = [
    ["on the paragraph", withStyles(styled("Heading1", "Introduction") + para("The system shall keep a record.") + `<w:p><w:pPr><w:outlineLvl w:val="${negative}"/></w:pPr><w:r><w:t>Negative outline paragraph</w:t></w:r></w:p>` + para("More text."), STYLES())],
    [
      "in its style",
      withStyles(
        styled("Heading1", "Introduction") + para("The system shall keep a record.") + styled("Weird", "Negative outline paragraph") + para("More text."),
        STYLES(`<w:style w:type="paragraph" w:styleId="Weird"><w:name w:val="Weird"/><w:pPr><w:outlineLvl w:val="${negative}"/></w:pPr></w:style>`),
      ),
    ],
  ];
  for (const [label, file] of variants) {
    const started = Date.now();
    const found = await candidatesOf("frd.docx", file);
    if (boundMs !== undefined) assert.ok(Date.now() - started < boundMs, `${label}: took ${Date.now() - started} ms`);
    for (const item of found) {
      assert.ok(item.key.length <= 60, `${label}: key of ${item.key.length} characters`);
      assert.ok(item.anchor.length <= 300, `${label}: anchor of ${item.anchor.length} characters`);
      assert.doesNotMatch(item.title, /Negative outline/, `${label}: the paragraph is not a heading`);
    }
    assert.deepEqual(found.map((item) => [item.anchor, item.title]), [["§1", "Introduction"]], label);
    assert.match(found[0]!.text, /Negative outline paragraph/, `${label}: it stays body text of its section`);
  }
}

test("TB-058 fix 1: a negative w:outlineLvl (on the paragraph or in its style) is no heading", () => negativeOutline());

test("PERF: TB-058 fix 1: a negative w:outlineLvl (on the paragraph or in its style) is no heading, and extraction stays fast", () => negativeOutline(2000));

test("TB-058 fix 1 (pure): blockCandidates reads a level that is not a whole number from 1 to 9 as body text, and the depth stays within 9", () => {
  const blocks = [block("Introduction", 1), block("Intro text."), block("Minus five", -5), block("Zero", 0), block("Fractional", 1.5), block("Huge", 1e9), block("Tail text.")];
  const found = blockCandidates(blocks, "docx", "DOC");
  assert.deepEqual(found.map((item) => [item.anchor, item.title]), [["§1", "Introduction"]]);
  assert.equal(found[0]!.text, "Intro text.\nMinus five\nZero\nFractional\nHuge\nTail text.");
  // A typed 6-part number sets the outline; a level-9 heading under it must not reach a depth of 14.
  const deep = blockCandidates([block("1.2.3.4.5.6 Six deep", 1), block("Six text."), block("Ninth", 9), block("Ninth text."), block("Next ninth", 9), block("More text.")], "docx", "DOC");
  assert.ok(deep.length >= 2, JSON.stringify(deep.map((item) => item.section)));
  for (const item of deep) {
    assert.ok(item.section!.split(".").length <= 9, `section ${item.section}`);
    assert.ok(item.key.length <= 60 && item.anchor.length <= 300);
  }
});

test("TB-058 fix 2: a TOC Heading style based on Heading 1 with outlineLvl 9 is body text; Contents is no candidate", async () => {
  const styles = STYLES('<w:style w:type="paragraph" w:styleId="TOCHeading"><w:name w:val="TOC Heading"/><w:basedOn w:val="Heading1"/><w:pPr><w:outlineLvl w:val="9"/></w:pPr></w:style>');
  const found = await candidatesOf(
    "frd.docx",
    withStyles(styled("TOCHeading", "Contents") + styled("Heading1", "Introduction") + para("The system shall keep a record.") + styled("Heading2", "Login") + para("Users sign in with a password."), styles),
  );
  assert.deepEqual(found.map((item) => [item.anchor, item.title]), [["§1", "Introduction"], ["§1.1", "Login"]]);
  assert.ok(!found.some((item) => /Contents/.test(item.title)), "no Contents candidate");
});

test("TB-058 fix 3: a running header repeated at the top of pages is no new section; the section carries on across the pages", async () => {
  const file = await pdf((doc) => {
    doc.fontSize(16).text("1 Introduction");
    doc.fontSize(11).text("The system shall keep a record of every sign-in.");
    doc.addPage();
    doc.fontSize(16).text("2 Functional requirements");
    doc.fontSize(16).text("2.1 Lockout");
    doc.fontSize(11).text("The account locks after five failed attempts.");
    doc.addPage();
    doc.fontSize(16).text("2 Functional requirements");
    doc.fontSize(11).text("Unlocking needs an administrator to confirm the request.");
  });
  const found = await candidatesOf("frd.pdf", file);
  const lockout = found.find((item) => item.section === "2.1");
  assert.ok(lockout, JSON.stringify(found.map((item) => [item.section, item.title])));
  assert.match(lockout.text, /locks after five failed attempts/);
  assert.match(lockout.text, /Unlocking needs an administrator/, "the continuation on page 3 belongs to 2.1");
  assert.ok(found.filter((item) => item.section === "2").length <= 1, "no second section 2 from the repeated header");
  assert.ok(found.filter((item) => item.title === "Functional requirements").length <= 1);
});

test("TB-058 fix 4: SHA-256, UTF-8 and ISO-9001 at the start of a paragraph are not own IDs; FR-012 and FR-013: are", () => {
  const found = blockCandidates(
    [
      block("Notes", 1),
      block("SHA-256 hashes are stored for every upload."),
      block("UTF-8 text is expected in every file."),
      block("ISO-9001 certification applies to the vendor."),
      block("FR-012 The user shall sign in."),
      block("FR-013: The user shall sign out."),
    ],
    "md",
    "P",
  );
  assert.deepEqual(found.map((item) => [item.key, item.ownKey]), [["P-1", false], ["FR-012", true], ["FR-013", true]]);
  assert.equal(found[0]!.text, "SHA-256 hashes are stored for every upload.\nUTF-8 text is expected in every file.\nISO-9001 certification applies to the vendor.");
});

async function countsOneImage(side: number, boundMs?: number) {
  const pixels = deflateSync(Buffer.alloc(side * side));
  const image = `<< /Type /XObject /Subtype /Image /Width ${side} /Height ${side} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${pixels.length} >>\nstream\n${pixels.toString("latin1")}\nendstream`;
  const file = rawPdf("", { resources: "/XObject << /Im0 6 0 R >>", content: " q 100 0 0 100 72 500 cm /Im0 Do Q", objects: [image] });
  const started = Date.now();
  const result = await extractDocument("big-image.pdf", file);
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(result.result.images, 1);
  if (boundMs !== undefined) assert.ok(Date.now() - started < boundMs, `took ${Date.now() - started} ms`);
}

test("TB-058 fix 6: a PDF with one 4000x4000 Flate image counts 1 image", () => countsOneImage(4000));

test("PERF: TB-058 fix 6: a PDF with one 4000x4000 Flate image counts 1 image and extracts quickly", () => countsOneImage(4000, 5000));

test("TB-058 fix 7: a link action written /S /Java#53cript is PDF_ACTIVE_CONTENT (a name escape does not hide it)", async () => {
  const link = (action: string) => rawPdf("", { pageExtra: "/Annots [6 0 R]", objects: [`<< /Type /Annot /Subtype /Link /Rect [72 72 144 90] /Border [0 0 0] /A << ${action} >> >>`] });
  assert.equal(await outcome("a.pdf", link("/S /URI /URI (https://example.test/)")), "ok", "control");
  assert.equal(await outcome("a.pdf", link("/S /Java#53cript /JS (app.alert\\(1\\))")), "PDF_ACTIVE_CONTENT");
});

test("TB-058 fix 8: in document mode an XLSX cell without an r attribute is PARSE_FAILED", async () => {
  const base = await xlsx([{ name: "FRD", rows: [["ID", "Requirement"], ["FR-1", "The system shall keep a record."]] }]);
  assert.equal(await outcome("a.xlsx", base), "ok", "control");
  const patched = (await entries(base)).map(([name, text]): [string, string] => [name, /^xl\/worksheets\//.test(name) ? text.replace(' r="B2"', "") : text]);
  assert.ok(patched.some(([name, text]) => /^xl\/worksheets\//.test(name) && /<c t="s">/.test(text)), "the fixture lost the attribute");
  assert.equal(await outcome("a.xlsx", zip(patched)), "PARSE_FAILED");
});

// ---------------------------------------------------------------- fix round 2

const C1 = /[\u0080-\u009f]/;

for (const direct of [true, false]) {
  test(`TB-058 fix round 2: a sheet name with U+0085 ${direct ? "written directly" : "as &#x85; in workbook.xml"} gives an anchor with no C1 character`, async () => {
    const rows = [["ID", "Requirement"], ["FR-1", "The system shall keep a record."]];
    let file: Buffer;
    if (direct) file = await xlsx([{ name: "FRD", rows }]);
    else {
      const base = await entries(await xlsx([{ name: "FRD", rows }]));
      assert.ok(base.some(([name, text]) => name === "xl/workbook.xml" && text.includes('name="FRD"')), "the fixture has the sheet name to patch");
      file = zip(base.map(([name, text]): [string, string] => [name, name === "xl/workbook.xml" ? text.replace('name="FRD"', 'name="FR&#x85;D"') : text]));
    }
    const found = await candidatesOf("frd.xlsx", file);
    assert.equal(found.length, 1);
    for (const [field, value] of Object.entries({ anchor: found[0]!.anchor, key: found[0]!.key, title: found[0]!.title, text: found[0]!.text })) assert.doesNotMatch(value, C1, field);
    assert.match(found[0]!.anchor, /^FR.?D!2$/, `the anchor still names the sheet and row (${JSON.stringify(found[0]!.anchor)})`);
    const raw = await extractDocument("frd.xlsx", file);
    assert.ok(raw.ok && raw.result.sheets);
    assert.doesNotMatch(raw.result.sheets.map((sheet) => sheet.name).join("|"), C1, "sheet name");
  });
}

test("TB-058 fix round 2: with 2 running and 8 waiting, the next extraction is EXTRACTION_BUSY at once; the others succeed and every promise settles", async () => {
  const file = Buffer.from("# Login\n\nThe system shall let users sign in.\n");
  const started = Date.now();
  // 2 run + 8 wait + 1 over, all started in the same tick.
  const results = await Promise.all(Array.from({ length: 11 }, () => extractDocument("frd.md", file)));
  const busy = results.filter((item) => !item.ok && item.code === "EXTRACTION_BUSY");
  assert.ok(busy.length >= 1, `no job was refused: ${JSON.stringify(results.map((item) => (item.ok ? "ok" : item.code)))}`);
  assert.deepEqual(results.filter((item) => !(item.ok || item.code === "EXTRACTION_BUSY")), [], "every other job succeeds");
  assert.equal(results.length - busy.length, results.filter((item) => item.ok).length);
  // The queue drains: a new job is accepted once the flood is done.
  assert.ok((await extractDocument("after.md", file)).ok, "a job after the flood succeeds");
  console.log(`extraction flood: ${busy.length} busy, ${results.length - busy.length} ok, ${Date.now() - started} ms`);
});
