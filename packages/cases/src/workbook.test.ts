// TB-055a T1 unit tests: workbook mode of the import worker and readWorkbook's path, copy and cleanup rules.
// The acceptance tests per criterion are in tb055a-workbook-read.test.ts.
import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import fsPromises from "node:fs/promises";
import { readWorkbook, useTestDeadline, workbookConflictCopies } from "./index.ts";

useTestDeadline();

// A private temporary root, so the "no tb-workbook-* folder left" checks never see another test file's copies.
const root = realpathSync(mkdtempSync(join(tmpdir(), "tb055a-unit-")));
const temp = join(root, "tmp");
const files = join(root, "files");
const dataDir = join(root, "data");
for (const folder of [temp, files, dataDir]) mkdirSync(folder);
process.env.TMPDIR = process.env.TEMP = process.env.TMP = temp;
after(() => rmSync(root, { recursive: true, force: true }));

/** A zip written by hand, so a test can plant any entry; `ghosts` get a local header but no central directory entry. */
function zip(entries: Array<[string, string]>, ghosts: Array<[string, string]> = []): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of [...entries, ...ghosts]) {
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
    if (entries.some((item) => item[1] === data && item[0] === name)) central.push(entry, label);
    offset += 30 + label.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  if (ghosts.length) end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
// numFmt 14 is a date, 22 a date with time.
const STYLES = `<styleSheet ${NS}><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/><xf numFmtId="22" applyNumberFormat="1"/></cellXfs></styleSheet>`;

/** A workbook from sheet XML bodies (the inside of sheetData), plus extra entries. */
function book(sheets: Array<{ name: string; rows: string; state?: string }>, options: { strings?: string[]; extra?: Array<[string, string]> } = {}) {
  const entries: Array<[string, string]> = [
    ["[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'],
    [
      "xl/workbook.xml",
      `<workbook ${NS}><sheets>${sheets.map((sheet, index) => `<sheet name="${sheet.name}" sheetId="${index + 1}"${sheet.state ? ` state="${sheet.state}"` : ""} r:id="rId${index + 1}"/>`).join("")}</sheets></workbook>`,
    ],
    [
      "xl/_rels/workbook.xml.rels",
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
        .map((_, index) => `<Relationship Id="rId${index + 1}" Type="${REL}worksheet" Target="worksheets/sheet${index + 1}.xml"/>`)
        .join("")}<Relationship Id="rS" Type="${REL}styles" Target="styles.xml"/><Relationship Id="rT" Type="${REL}sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    ],
    ["xl/styles.xml", STYLES],
    ["xl/sharedStrings.xml", `<sst ${NS}>${(options.strings ?? []).map((text) => `<si><t xml:space="preserve">${text}</t></si>`).join("")}</sst>`],
    ...sheets.map((sheet, index): [string, string] => [`xl/worksheets/sheet${index + 1}.xml`, `<worksheet ${NS}><sheetData>${sheet.rows}</sheetData></worksheet>`]),
    ...(options.extra ?? []),
  ];
  return zip(entries);
}

const inline = (ref: string, text: string) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;
const row = (number: number, cells: string) => `<row r="${number}">${cells}</row>`;

let count = 0;
function file(body: Buffer | string, name = `book${++count}.xlsx`) {
  const path = join(files, name);
  writeFileSync(path, body);
  return path;
}

const copiesLeft = () => readdirSync(temp).filter((name) => name.startsWith("tb-workbook-"));
const read = (path: string, request: Parameters<typeof readWorkbook>[1] = null, deadlineMs?: number) => readWorkbook(path, request, { dataDir, deadlineMs });

test("TB-055a T1: cell text — numbers without a decimal point, text numbers, dates in UTC rounded to the second, booleans, shared strings, _x000D_, headers matched across inner whitespace", async () => {
  const path = file(
    book(
      [
        {
          name: "Cases",
          rows:
            row(1, inline("A1", "Key") + inline("B1", "Number") + inline("C1", "Text") + inline("D1", "Date") + inline("E1", "Stamp") + inline("F1", "Flag") + inline("G1", "Shared") + inline("H1", "Late") + inline("I1", "Test\ncase   title")) +
            row(2, inline("A2", "A01") + '<c r="B2"><v>5</v></c>' + inline("C2", "5") + '<c r="D2" s="1"><v>45000</v></c>' + '<c r="E2" s="2"><v>45000.5</v></c>' + '<c r="F2" t="b"><v>1</v></c>' + '<c r="G2" t="s"><v>0</v></c>' + '<c r="H2" s="2"><v>45000.572916666664</v></c>' + inline("I2", "T")) +
            row(3, inline("A3", "A02") + '<c r="B3"><v>2.5</v></c>' + '<c r="F3" t="b"><v>0</v></c>'),
        },
      ],
      { strings: ["  line one_x000D_\nline two  "] },
    ),
  );
  const result = await read(path, { sheet: "Cases", headerRow: 1, columns: ["number", " TEXT ", "Date", "Stamp", "Flag", "Shared", "Key", "late", " test case\ttitle "] });
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(result.read.header, ["Key", "Number", "Text", "Date", "Stamp", "Flag", "Shared", "Late", "Test\ncase   title"]);
  assert.deepEqual(result.read.columns, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(result.read.rows, [
    { row: 2, cells: ["A01", "5", "5", "2023-03-15", "2023-03-15 12:00", "TRUE", "line one\nline two", "2023-03-15 13:45", "T"] },
    { row: 3, cells: ["A02", "2.5", "", "", "", "FALSE", "", "", ""] },
  ]);
  assert.deepEqual(result.read.warnings, []);
});

test("TB-055a T1: the chosen-sheet scan — cached values read, formulas without one and cached errors warn and read empty", async () => {
  const path = file(
    book([
      {
        name: "Cases",
        rows:
          row(1, inline("A1", "Key") + inline("B1", "Title") + inline("C1", "Unmapped")) +
          row(2, inline("A2", "A01") + '<c r="B2" t="str"><f>A2&amp;"x"</f><v>A01x</v></c>' + '<c r="C2"><f>1/0</f></c>') +
          row(3, inline("A3", "A02") + '<c r="B3"><f t="shared" si="0"/></c>') +
          row(4, inline("A4", "A03") + '<c r="B4" t="e"><f>NA()</f><v>#N/A</v></c>') +
          row(5, inline("A5", "A04") + '<c r="B5" t="e"><v>#REF!</v></c>' + '<c r="KN5" s="0"/>') +
          // A formula without a value in a row that holds no value is not a data row: no warning.
          row(7, '<c r="B7"><f>1</f></c>'),
      },
    ]),
  );
  const result = await read(path, { sheet: "Cases", headerRow: 1, columns: ["Key", "Title"] });
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(result.read.rows, [
    { row: 2, cells: ["A01", "A01x"] },
    { row: 3, cells: ["A02", ""] },
    { row: 4, cells: ["A03", ""] },
    { row: 5, cells: ["A04", ""] },
  ]);
  // The formula in the unmapped column C gives no warning; the formatted empty cell in column 300 counts for nothing.
  assert.deepEqual(result.read.warnings, [
    { row: 3, column: 1, code: "no-cached-value" },
    { row: 4, column: 1, code: "cached-error" },
    { row: 5, column: 1, code: "cached-error" },
  ]);
});

test("TB-055a T1: the scan's bounds — column 257, row 20,001, rows past the format, mismatched or missing references", async () => {
  const outcome = async (rows: string) => {
    const result = await read(file(book([{ name: "S", rows }])), { sheet: "S", headerRow: 1, columns: [] });
    return result.ok ? "ok" : result.code + (result.detail ? "/" + result.detail : "");
  };
  assert.equal(await outcome(row(1, '<c r="IW1"><v>1</v></c>')), "workbook-too-large/columns");
  assert.equal(await outcome(row(1, '<c r="IV1"><v>1</v></c>' + '<c r="KN1" s="0"/>')), "ok");
  assert.equal(await outcome(row(20_001, '<c r="A20001"><v>1</v></c>')), "workbook-too-large/rows");
  assert.equal(await outcome(row(1, inline("A1", "Key")) + '<row r="1048576"/>'), "ok");
  assert.equal(await outcome(row(1, inline("A1", "Key")) + '<row r="2000000000"/>'), "workbook-format");
  assert.equal(await outcome(row(1, '<c r="A2000000000"/>')), "workbook-format");
  // The parser places a cell by its row, not by its reference, so the two must agree.
  assert.equal(await outcome(row(900_000, '<c r="A1"><v>1</v></c>')), "workbook-format");
  assert.equal(await outcome(row(1, "<c><v>1</v></c>")), "workbook-format");
  assert.equal(await outcome(row(1, '<c r="a1"><v>1</v></c>')), "workbook-format");
  assert.equal(await outcome(row(1, '<c r="A1" r="A9"><v>1</v></c>')), "workbook-format");
});

test("TB-055a T1: data rows — blank rows do not count, 5,001 data rows are refused", async () => {
  const rows = (total: number) => row(1, inline("A1", "Key")) + Array.from({ length: total }, (_, index) => row(index * 2 + 3, `<c r="A${index * 2 + 3}"><v>${index}</v></c>`)).join("");
  const ok = await read(file(book([{ name: "S", rows: rows(5_000) }])), { sheet: "S", headerRow: 1, columns: ["key"] });
  assert.ok(ok.ok, JSON.stringify(ok));
  assert.equal(ok.read.rows.length, 5_000);
  assert.equal(ok.read.rows.at(-1)?.row, 10_001);
  const over = await read(file(book([{ name: "S", rows: rows(5_001) }])), { sheet: "S", headerRow: 1, columns: null });
  assert.deepEqual(over, { ok: false, code: "workbook-too-large", detail: "rows" });
});

test("TB-055a T1: sheets — hidden sheets are not listed or read, a header-only read, a sheet part that is not there", async () => {
  const path = file(
    book([
      { name: "Cases", rows: row(2, inline("A2", "Key") + inline("C2", "Title")) + row(3, inline("A3", "A01")) },
      { name: "Secret", rows: row(1, inline("A1", "x")), state: "hidden" },
      { name: "Gone", rows: row(1, inline("A1", "x")), state: "veryHidden" },
    ]),
  );
  const names = await read(path);
  assert.ok(names.ok);
  assert.deepEqual(names.read, { sheets: ["Cases"], header: null, columns: [], rows: [], warnings: [] });
  const header = await read(path, { sheet: "Cases", headerRow: 2, columns: null });
  assert.ok(header.ok);
  assert.deepEqual(header.read, { sheets: ["Cases"], header: ["Key", "", "Title"], columns: [], rows: [], warnings: [] });
  const beyond = await read(path, { sheet: "Cases", headerRow: 50, columns: ["Key"] });
  assert.ok(beyond.ok);
  assert.deepEqual(beyond.read.header, []);
  assert.deepEqual(await read(path, { sheet: "Secret", headerRow: 1, columns: null }), { ok: false, code: "sheet-missing" });
  assert.deepEqual(await read(path, { sheet: "Nope", headerRow: 1, columns: null }), { ok: false, code: "sheet-missing" });
  assert.deepEqual(await read(path, { sheet: "Cases\0", headerRow: 1, columns: null }), { ok: false, code: "sheet-missing" });
  // The relationship points at a part the archive does not hold: refused, never parsed unscanned.
  const moved = book([{ name: "Cases", rows: row(1, inline("A1", "Key")) }]);
  const broken = file(
    zip([
      ["[Content_Types].xml", "<Types/>"],
      ["xl/workbook.xml", `<workbook ${NS}><sheets><sheet name="Cases" sheetId="1" r:id="rId1"/></sheets></workbook>`],
      ["xl/_rels/workbook.xml.rels", `<Relationships><Relationship Id="rId1" Type="${REL}worksheet" Target="elsewhere/sheet1.xml"/></Relationships>`],
      ["xl/worksheets/sheet1.xml", `<worksheet ${NS}><sheetData>${row(1, inline("A1", "Key"))}</sheetData></worksheet>`],
    ]),
  );
  assert.ok((await read(file(moved), { sheet: "Cases", headerRow: 1, columns: null })).ok);
  assert.deepEqual(await read(broken, { sheet: "Cases", headerRow: 1, columns: null }), { ok: false, code: "workbook-format" });
});

test("TB-055a T1: active content — external data connections and query tables are refused in workbook mode", async () => {
  const sheet = [{ name: "Cases", rows: row(1, inline("A1", "Key")) }];
  for (const extra of ["xl/connections.xml", "xl/queryTables/queryTable1.xml", "xl/vbaProject.bin", "xl/externalLinks/externalLink1.xml"])
    assert.deepEqual(await read(file(book(sheet, { extra: [[extra, "<x/>"]] }))), { ok: false, code: "workbook-active-content" }, extra);
});

test("TB-055a T1: path rules — shape, extension, missing, directory, link, unreadable, data directory, size", async () => {
  const good = file(book([{ name: "Cases", rows: row(1, inline("A1", "Key")) }]));
  assert.deepEqual(await read("book.xlsx"), { ok: false, code: "workbook-invalid" });
  assert.deepEqual(await read(join(files, "a\u0007.xlsx")), { ok: false, code: "workbook-invalid" });
  assert.deepEqual(await read(join(files, "x".repeat(1_100) + ".xlsx")), { ok: false, code: "workbook-invalid" });
  for (const extension of [".xlsm", ".xlsb", ".xls", ".csv", ""]) assert.deepEqual(await read(join(files, "book" + extension)), { ok: false, code: "workbook-format" });
  assert.deepEqual(await read(join(files, "missing.xlsx")), { ok: false, code: "workbook-unavailable" });
  mkdirSync(join(files, "folder.xlsx"));
  assert.deepEqual(await read(join(files, "folder.xlsx")), { ok: false, code: "workbook-unavailable" });
  // Upper-case extension is the same format.
  const upper = file(book([{ name: "Cases", rows: row(1, inline("A1", "Key")) }]), "UPPER.XLSX");
  assert.ok((await read(upper)).ok);
  assert.deepEqual(await read(file(book([{ name: "S", rows: "" }]), "../data/inside.xlsx")), { ok: false, code: "workbook-invalid" });
  const big = file("", "big.xlsx");
  truncateSync(big, 25 * 1024 * 1024 + 1);
  assert.deepEqual(await read(big), { ok: false, code: "workbook-too-large", detail: "bytes" });
  if (process.platform !== "win32") {
    symlinkSync(good, join(files, "link.xlsx"));
    assert.deepEqual(await read(join(files, "link.xlsx")), { ok: false, code: "workbook-invalid" });
    // A link in a parent folder is allowed, and the real path is reported.
    symlinkSync(files, join(root, "linked"));
    const through = await read(join(root, "linked", "UPPER.XLSX"));
    assert.ok(through.ok);
    assert.equal(through.realPath, upper);
    assert.equal(through.fileName, "UPPER.XLSX");
    if (process.getuid?.() !== 0) {
      const locked = file(book([{ name: "S", rows: "" }]));
      chmodSync(locked, 0o000);
      assert.deepEqual(await read(locked), { ok: false, code: "workbook-unavailable" });
    }
  }
});

test("TB-055a T1: the private copy is gone after success, a worker failure and a timeout; the original is unchanged", async () => {
  const path = file(book([{ name: "Cases", rows: row(1, inline("A1", "Key")) }]));
  const before = statSync(path);
  assert.ok((await read(path, { sheet: "Cases", headerRow: 1, columns: ["Key"] })).ok);
  assert.deepEqual(copiesLeft(), []);
  assert.deepEqual(await read(file("not a zip")), { ok: false, code: "workbook-format" });
  assert.deepEqual(copiesLeft(), []);
  assert.deepEqual(await read(path, null, 1), { ok: false, code: "workbook-timeout" });
  assert.deepEqual(copiesLeft(), []);
  const now = statSync(path);
  assert.equal(now.mtimeMs, before.mtimeMs);
  assert.equal(now.size, before.size);
});

test("TB-055a T1: the parser reads only parts the preflight scanned — a local entry missing from the central directory is ignored", async () => {
  const good = `<worksheet ${NS}><sheetData>${row(1, inline("A1", "Key")) + row(2, inline("A2", "SCANNED"))}</sheetData></worksheet>`;
  const evil = `<worksheet ${NS}><sheetData>${row(1, inline("A1", "Key")) + row(2, inline("A2", "UNSCANNED")) + row(30_000, '<c r="A30000"><v>1</v></c>')}</sheetData></worksheet>`;
  const base: Array<[string, string]> = [
    ["[Content_Types].xml", "<Types/>"],
    ["xl/workbook.xml", `<workbook ${NS}><sheets><sheet name="Cases" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ["xl/_rels/workbook.xml.rels", `<Relationships><Relationship Id="rId1" Type="${REL}worksheet" Target="worksheets/sheet1.xml"/></Relationships>`],
    ["xl/worksheets/sheet1.xml", good],
  ];
  const result = await read(file(zip(base, [["xl/worksheets/sheet1.xml", evil]])), { sheet: "Cases", headerRow: 1, columns: ["Key"] });
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(result.read.rows, [{ row: 2, cells: ["SCANNED"] }]);
});

test("TB-055a T1: markup the scan and the parser could read differently is refused — comments, CDATA, DOCTYPE, instructions, < in a value", async () => {
  const outcome = async (workbookXml: string, sheetXml: string) => {
    const body = zip([
      ["[Content_Types].xml", "<Types/>"],
      ["xl/workbook.xml", workbookXml],
      ["xl/_rels/workbook.xml.rels", `<Relationships><Relationship Id="rId1" Type="${REL}worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}worksheet" Target="worksheets/sheet1.xml"/></Relationships>`],
      ["xl/worksheets/sheet1.xml", sheetXml],
    ]);
    const result = await read(file(body), { sheet: "Real", headerRow: 1, columns: ["Key"] });
    return result.ok ? "ok" : result.code;
  };
  const sheets = (inner: string) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook ${NS}><sheets>${inner}</sheets></workbook>`;
  const real = '<sheet name="Real" sheetId="1" r:id="rId1"/>';
  const sheet = (inner: string) => `\uFEFF<?xml version="1.0"?><worksheet ${NS}><sheetData>${row(1, inline("A1", "Key"))}${inner}</sheetData></worksheet>`;
  // A declaration (and a byte order mark) is the only markup allowed before the root.
  assert.equal(await outcome(sheets(real), sheet("")), "ok");
  assert.equal(await outcome(sheets('<!-- <sheet name="Ghost" sheetId="9" r:id="rId2"/> -->' + real), sheet("")), "workbook-format");
  assert.equal(await outcome(sheets('<x a="<sheet name=&quot;G&quot; r:id=&quot;rId2&quot;/>"/>' + real), sheet("")), "workbook-format");
  assert.equal(await outcome(sheets('<sheet.x name="Ghost" r:id="rId2"/>' + real), sheet("")), "ok");
  for (const inner of [
    '<!-- <v a=" -->' + row(30_000, '<c r="ZZ30000"><v>1</v></c>') + '<!-- " -->',
    "<![CDATA[" + row(30_000, '<c r="A30000"><v>1</v></c>') + "]]>",
    "<?pi x?>",
    '<row r="2" x="<c>"><c r="A2"><v>1</v></c></row>',
  ])
    assert.equal(await outcome(sheets(real), sheet(inner)), "workbook-format", inner);
  assert.equal(await outcome(sheets(real), sheet("").replace("<sheetData>", "<!DOCTYPE x><sheetData>")), "workbook-format");
  // The parser starts over at each sheetData.
  assert.equal(await outcome(sheets(real), sheet("</sheetData><sheetData>" + row(2, inline("A2", "x")))), "workbook-format");
});

/** Replaces fs/promises `open` for paths ending in `.xlsx` under `files`, then restores it. */
async function withOpen(replace: (real: typeof fsPromises.open, path: string) => ReturnType<typeof fsPromises.open>, work: () => Promise<void>) {
  const real = fsPromises.open;
  fsPromises.open = ((path: string, ...rest: never[]) => (String(path).startsWith(files) ? replace(real, String(path)) : real(path, ...rest))) as typeof real;
  syncBuiltinESMExports();
  try {
    await work();
  } finally {
    fsPromises.open = real;
    syncBuiltinESMExports();
  }
}

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("TB-055a T1: an original whose open or read outlives the deadline is not opened again until that call returns", async () => {
  const path = file(book([{ name: "Cases", rows: row(1, inline("A1", "Key")) }]));
  let opens = 0;
  // A slow open (an online-only file still downloading).
  await withOpen(
    async (real, at) => (opens++, await later(400), real(at, "r")),
    async () => {
      assert.deepEqual(await read(path, null, 50), { ok: false, code: "workbook-timeout" });
      assert.deepEqual(await read(path, null, 5_000), { ok: false, code: "workbook-timeout" });
      assert.equal(opens, 1);
      await later(500);
      assert.ok((await read(path, null, 5_000)).ok);
      assert.equal(opens, 2);
    },
  );
  // A slow read on an opened handle.
  opens = 0;
  await withOpen(
    async (real, at) => {
      opens++;
      const handle = await real(at, "r");
      const read = handle.read.bind(handle);
      handle.read = (async (...args: Parameters<typeof read>) => (await later(400), read(...args))) as typeof handle.read;
      return handle;
    },
    async () => {
      assert.deepEqual(await read(path, null, 50), { ok: false, code: "workbook-timeout" });
      assert.deepEqual(await read(path, null, 5_000), { ok: false, code: "workbook-timeout" });
      assert.equal(opens, 1);
      await later(600);
      assert.equal(copiesLeft().length, 0);
    },
  );
  assert.ok((await read(path, null, 5_000)).ok);
});

test("TB-055a T1: a file swapped between the check and the open is refused", { skip: process.platform === "win32" }, async () => {
  const path = file(book([{ name: "Cases", rows: row(1, inline("A1", "Key")) }]));
  const other = join(root, "other.xlsx");
  writeFileSync(other, book([{ name: "Other", rows: row(1, inline("A1", "Key")) }]));
  await withOpen(
    (real) => real(other, "r"),
    async () => assert.deepEqual(await read(path), { ok: false, code: "workbook-invalid" }),
  );
});

test("TB-055b T2: a successful read reports the chosen file's modified time", async () => {
  const path = file(book([{ name: "Cases", rows: "" }]));
  utimesSync(path, new Date("2026-01-02T03:04:05Z"), new Date("2026-01-02T03:04:05Z"));
  const result = await read(path);
  assert.ok(result.ok);
  assert.equal(result.modifiedAt, "2026-01-02T03:04:05.000Z");
});

test("TB-055b T2: conflict copies — the name rule, no lock file, no other stem, no folder, no link, by name, at most 20", { skip: process.platform === "win32" }, async () => {
  const folder = join(files, `copies${++count}`);
  mkdirSync(folder);
  const at = (name: string, when = "2026-03-04T05:06:07Z") => {
    writeFileSync(join(folder, name), "x");
    utimesSync(join(folder, name), new Date(when), new Date(when));
  };
  for (const name of ["team.xlsx", "team-DESKTOP-ABC.xlsx", "TEAM-mac.XLSX", "team (1).xlsx", "team (12).xlsx", "team-v2.xlsx", "~$team.xlsx", "~$team-x.xlsx", "team.csv", "team-x.csv", "other.xlsx", "teamwork.xlsx", "team-.xlsx", "team ().xlsx", "team (a).xlsx", "team (1)x.xlsx", "team (1) .xlsx"]) at(name);
  at("team-old.xlsx", "2020-01-01T00:00:00Z");
  mkdirSync(join(folder, "team (2).xlsx"));
  symlinkSync(join(folder, "team.xlsx"), join(folder, "team-link.xlsx"));
  chmodSync(join(folder, "team-DESKTOP-ABC.xlsx"), 0o000);
  try {
    const listed = await workbookConflictCopies(join(folder, "team.xlsx"));
    assert.deepEqual(
      listed.map((entry) => entry.name),
      ["TEAM-mac.XLSX", "team (1).xlsx", "team (12).xlsx", "team-DESKTOP-ABC.xlsx", "team-old.xlsx", "team-v2.xlsx"],
    );
    assert.equal(listed.find((entry) => entry.name === "team-old.xlsx")!.modifiedAt, "2020-01-01T00:00:00.000Z");
    assert.equal(listed[0]!.modifiedAt, "2026-03-04T05:06:07.000Z");
    // The stem is matched as text: regex characters in it mean nothing.
    at("a+b.xlsx");
    at("a+b (1).xlsx");
    at("aab (1).xlsx");
    assert.deepEqual((await workbookConflictCopies(join(folder, "a+b.xlsx"))).map((entry) => entry.name), ["a+b (1).xlsx"]);
    const many = join(folder, "many");
    mkdirSync(many);
    for (let i = 0; i < 25; i++) writeFileSync(join(many, `m-${String(i).padStart(2, "0")}.xlsx`), "x");
    const capped = await workbookConflictCopies(join(many, "m.xlsx"));
    assert.equal(capped.length, 20);
    assert.equal(capped[0]!.name, "m-00.xlsx");
    assert.equal(capped[19]!.name, "m-19.xlsx");
    assert.deepEqual(await workbookConflictCopies(join(folder, "no-such-folder", "team.xlsx")), []);
  } finally {
    chmodSync(join(folder, "team-DESKTOP-ABC.xlsx"), 0o600);
  }
});

test("TB-055b: conflict copies skip names with control or bidi characters", async () => {
  const folder = join(files, "copies-hostile");
  mkdirSync(folder);
  const good = "team-ok.xlsx";
  for (const name of [good, "team-a\u202eb.xlsx", "team-a\u2066b.xlsx", "team-a\u2069b.xlsx", "team-a\u0007b.xlsx", "team-a\u0085b.xlsx"]) writeFileSync(join(folder, name), "x");
  assert.deepEqual((await workbookConflictCopies(join(folder, "team.xlsx"))).map((entry) => entry.name), [good]);
});

test("TB-055b: a folder listing that never returns gives no copies at the deadline and is not listed again until it returns", async () => {
  const folder = join(files, "copies-stuck");
  mkdirSync(folder);
  writeFileSync(join(folder, "team-x.xlsx"), "x");
  const real = fsPromises.readdir;
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  fsPromises.readdir = ((path: string, ...rest: never[]) => (String(path) === folder ? (calls++, gate.then(() => [])) : (real as Function)(path, ...rest))) as typeof real;
  syncBuiltinESMExports();
  try {
    const started = Date.now();
    assert.deepEqual(await workbookConflictCopies(join(folder, "team.xlsx"), 50), []);
    assert.ok(Date.now() - started < 1_000);
    assert.deepEqual(await workbookConflictCopies(join(folder, "team.xlsx"), 50), []);
    assert.equal(calls, 1);
    release();
    await later(50);
  } finally {
    fsPromises.readdir = real;
    syncBuiltinESMExports();
  }
  assert.deepEqual((await workbookConflictCopies(join(folder, "team.xlsx"))).map((entry) => entry.name), ["team-x.xlsx"]);
});
