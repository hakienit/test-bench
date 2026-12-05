// TB-055 slice a, reader half: criteria 20-23 (reading safely), 49-54 (limits and odd files) and the sheet list of 1 and 9, directly on
// `readWorkbook` (packages/cases/src/workbook.ts) and through the real worker. Workbooks are built here: `pkg()` writes the package by hand
// (formula without a cached value, cached error, macro parts, zip bombs, merged cells ...); no binary fixture is committed.
// The mapping half is in packages/core/src/tb055a-workbook-map.test.ts. Each test names its criterion.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { extractDocument, importCases, readWorkbook, useTestDeadline } from "./index.ts";

useTestDeadline();

const MiB = 1024 * 1024;
// A private temporary folder for this test process, so "no tb-workbook-* folder is left" is exact even when other test files run beside it.
const root = await realpath(await mkdtemp(join(tmpdir(), "tb055a-read-")));
const own = join(root, "tmp");
await mkdir(own);
process.env.TMPDIR = process.env.TEMP = process.env.TMP = own;
const dataDir = join(root, "data");
const filesDir = join(root, "files");
await mkdir(dataDir);
await mkdir(filesDir);
test.after(async () => {
  await chmod(filesDir, 0o755).catch(() => {});
  await rm(root, { recursive: true, force: true });
});

// ---- builders ----------------------------------------------------------------------------------------------------------------------

/** A zip written by hand, so a test can plant any entry (a bomb, a macro, a link). */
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

const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const RELS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A cell: text, a number, nothing, or the raw parts of a `<c>`: formula, cached value, type, style (1 date, 2 date and time). */
type Spec = string | number | null | { f?: string; fx?: string; v?: string | number; t?: string; s?: number };
const letters = (column: number) => {
  let out = "";
  for (let n = column; n > 0; n = Math.floor((n - 1) / 26)) out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
  return out;
};
function cellXml(ref: string, spec: Spec): string {
  if (spec === null) return "";
  if (typeof spec === "string") return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escape(spec)}</t></is></c>`;
  if (typeof spec === "number") return `<c r="${ref}"><v>${spec}</v></c>`;
  const formula = spec.fx ?? (spec.f === undefined ? "" : `<f>${escape(spec.f)}</f>`);
  const inner = formula + (spec.v === undefined ? "" : `<v>${escape(String(spec.v))}</v>`);
  return `<c r="${ref}"${spec.t ? ` t="${spec.t}"` : ""}${spec.s ? ` s="${spec.s}"` : ""}${inner ? `>${inner}</c>` : "/>"}`;
}
/** Rows from sheet row `first`; an empty array is a row left out (a gap). */
function rowsXml(rows: Spec[][], first = 1, attrs: Record<number, string> = {}): string {
  return rows
    .map((cells, index) => {
      const r = first + index;
      return cells.length === 0 ? "" : `<row r="${r}"${attrs[r] ? " " + attrs[r] : ""}>${cells.map((spec, column) => cellXml(letters(column + 1) + r, spec)).join("")}</row>`;
    })
    .join("");
}
interface SheetOptions { cols?: string; merges?: string; tail?: string; first?: number; attrs?: Record<number, string> }
const sheetXml = (rows: Spec[][], o: SheetOptions = {}) =>
  `<?xml version="1.0"?><worksheet ${NS}>${o.cols ?? ""}<sheetData>${rowsXml(rows, o.first ?? 1, o.attrs)}${o.tail ?? ""}</sheetData>${o.merges ?? ""}</worksheet>`;

interface Sheet { name: string; xml: string; state?: string }
interface PackageOptions { extra?: Array<[string, Buffer | string]>; contentTypes?: string; sst?: string; target?: string; omit?: string[]; sheetRels?: string }
const STYLES = `<?xml version="1.0"?><styleSheet ${NS}><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/><xf numFmtId="22" applyNumberFormat="1"/></cellXfs></styleSheet>`;
function parts(sheets: Sheet[], o: PackageOptions = {}): Array<[string, Buffer | string]> {
  const target = (index: number) => (index === 0 && o.target ? o.target : `worksheets/sheet${index + 1}.xml`);
  const partName = (index: number) => (target(index).startsWith("/") ? target(index).slice(1) : "xl/" + target(index));
  const all: Array<[string, Buffer | string]> = [
    ["[Content_Types].xml", `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${o.contentTypes ?? ""}</Types>`],
    ["_rels/.rels", `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${RELS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ["xl/workbook.xml", `<?xml version="1.0"?><workbook ${NS}><sheets>${sheets.map((sheet, index) => `<sheet name="${escape(sheet.name)}" sheetId="${index + 1}"${sheet.state ? ` state="${sheet.state}"` : ""} r:id="rId${index + 1}"/>`).join("")}</sheets></workbook>`],
    [
      "xl/_rels/workbook.xml.rels",
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, index) => `<Relationship Id="rId${index + 1}" Type="${RELS}/worksheet" Target="${target(index)}"/>`).join("")}<Relationship Id="rIdS" Type="${RELS}/styles" Target="styles.xml"/>${o.sst ? `<Relationship Id="rIdT" Type="${RELS}/sharedStrings" Target="sharedStrings.xml"/>` : ""}</Relationships>`,
    ],
    ["xl/styles.xml", STYLES],
    ...sheets.map((sheet, index): [string, string] => [partName(index), sheet.xml]),
  ];
  if (o.sst) all.push(["xl/sharedStrings.xml", `<?xml version="1.0"?><sst ${NS}>${o.sst}</sst>`]);
  if (o.sheetRels) all.push(["xl/worksheets/_rels/sheet1.xml.rels", `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${o.sheetRels}</Relationships>`]);
  return [...all.filter(([name]) => !(o.omit ?? []).includes(name)), ...(o.extra ?? [])];
}
const pkg = (sheets: Sheet[], o: PackageOptions = {}) => zip(parts(sheets, o));
/** One sheet named Cases. */
const book = (rows: Spec[][], o: SheetOptions & PackageOptions = {}) => pkg([{ name: "Cases", xml: sheetXml(rows, o) }], o);

let counter = 0;
async function put(body: Buffer | string, name = `book${++counter}.xlsx`): Promise<string> {
  const path = join(filesDir, name);
  await writeFile(path, body);
  return path;
}
const read = (path: string, request: { sheet?: string; headerRow?: number; columns: string[] | null } | null, options: { deadlineMs?: number } = {}) =>
  readWorkbook(path, request === null ? null : { sheet: "Cases", headerRow: 1, ...request }, { dataDir, ...options });
type Outcome = Awaited<ReturnType<typeof readWorkbook>>;
const good = (result: Outcome) => {
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) throw new Error("unreachable");
  return result.read;
};
const refused = (result: Outcome, code: string, detail?: string) => {
  assert.equal(result.ok, false, "a refused read returns nothing: " + JSON.stringify(result).slice(0, 300));
  if (result.ok) return;
  assert.equal(result.code, code);
  assert.equal(result.detail, detail);
  assert.ok(!("read" in result), "nothing is returned with a refusal");
};
const leftovers = async () => (await readdir(own)).filter((name) => name.startsWith("tb-workbook-"));
const sha = (buffer: Buffer) => createHash("sha256").update(buffer).digest("hex");
const serial = (y: number, m: number, d: number, h = 0, mi = 0) => (Date.UTC(y, m - 1, d, h, mi) - Date.UTC(1899, 11, 30)) / 864e5;

const HEAD: Spec[] = ["Key", "Title", "Steps"];
const small = (...rows: Spec[][]) => book([HEAD, ...rows]);
const KT = { columns: ["Key", "Title"] };

// ---- the happy path and the sheet list ---------------------------------------------------------------------------------------------

test("AC1/AC9 (reader): setting the path lists the visible sheets in workbook order, hidden and very hidden ones left out, and reads no rows", async () => {
  const body = pkg([
    { name: "Cases", xml: sheetXml([HEAD, ["A-1", "t", "s"]]) },
    { name: "Hidden", xml: sheetXml([HEAD]), state: "hidden" },
    { name: "Secret", xml: sheetXml([HEAD]), state: "veryHidden" },
    { name: "Notes & more", xml: sheetXml([["x"]]) },
  ]);
  const path = await put(body);
  const result = await read(path, null);
  const data = good(result);
  assert.deepEqual(data.sheets, ["Cases", "Notes & more"]);
  assert.equal(data.header, null);
  assert.deepEqual(data.rows, []);
  if (result.ok) {
    assert.equal(result.realPath, await realpath(path));
    assert.equal(result.fileName, basename(path));
  }
});

test("AC9 (reader): a hidden or missing sheet is sheet-missing", async () => {
  const path = await put(pkg([{ name: "Cases", xml: sheetXml([HEAD]) }, { name: "Hidden", xml: sheetXml([HEAD, ["A-1", "t", "s"]]), state: "hidden" }]));
  refused(await read(path, { sheet: "Hidden", columns: null }), "sheet-missing");
  refused(await read(path, { sheet: "Gone", columns: null }), "sheet-missing");
});

test("reader: the header, the columns (sheet order, header text compared without case and spaces) and the data rows with their sheet row numbers", async () => {
  const path = await put(book([["Notes above"], ["", ""], ["Title", "Skip", "  KEY ", "Steps"], ["T1", "x", "A-1", "s1"], [], ["T2", "y", "A-2", "s2"], ["", "", "", ""], ["T3", "z", "A-3"]], {}));
  const data = good(await read(path, { headerRow: 3, columns: ["key", "TITLE ", "nothing"] }));
  assert.deepEqual(data.header, ["Title", "Skip", "KEY", "Steps"]);
  assert.deepEqual(data.columns, [0, 2], "indexes of the header cells that match, in sheet order");
  assert.deepEqual(data.rows, [
    { row: 4, cells: ["T1", "A-1"] },
    { row: 6, cells: ["T2", "A-2"] },
    { row: 8, cells: ["T3", "A-3"] },
  ]);
  const headerOnly = good(await read(path, { headerRow: 3, columns: null }));
  assert.deepEqual(headerOnly.header, ["Title", "Skip", "KEY", "Steps"]);
  assert.deepEqual(headerOnly.rows, []);
  assert.deepEqual(good(await read(path, { headerRow: 50, columns: ["Key"] })).header, [], "a header row beyond the data is empty");
});

// ---- 20: the copy, the original and the temporary folder ------------------------------------------------------------------------

test("AC20: the original is not changed (bytes, mtime), nothing is created beside it, and no temporary folder is left after success", async () => {
  const path = await put(small(["A-1", "t", "s"]), "untouched.xlsx");
  await chmod(path, 0o444);
  const before = { bytes: sha(await readFile(path)), stat: await stat(path), listing: await readdir(filesDir) };
  assert.deepEqual(good(await read(path, KT)).rows, [{ row: 2, cells: ["A-1", "t"] }]);
  const after = await stat(path);
  assert.equal(after.mtimeMs, before.stat.mtimeMs);
  assert.equal(after.size, before.stat.size);
  assert.equal(sha(await readFile(path)), before.bytes);
  assert.deepEqual(await readdir(filesDir), before.listing, "no lock or copy file beside the original");
  assert.deepEqual(await leftovers(), []);
  await chmod(path, 0o644);
});

test("AC20: a read-only original in a read-only folder is read (the original is only opened for reading)", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const folder = join(filesDir, "readonly-" + ++counter);
  await mkdir(folder);
  const path = join(folder, "a.xlsx");
  await writeFile(path, small(["A-1", "t", "s"]));
  await chmod(path, 0o444);
  await chmod(folder, 0o555);
  try {
    assert.equal(good(await read(path, KT)).rows.length, 1);
    assert.deepEqual(await readdir(folder), ["a.xlsx"]);
  } finally {
    await chmod(folder, 0o755);
  }
});

test("AC20: no tb-workbook-* folder is left after a format failure, an archive refusal, a limit refusal or a worker refusal", async () => {
  refused(await read(await put("not a zip at all"), KT), "workbook-format");
  refused(await read(await put(book([HEAD, ...Array.from({ length: 5001 }, (_, i): Spec[] => ["A-" + i, "t", "s"])])), KT), "workbook-too-large", "rows");
  refused(await read(await put(small()), { sheet: "Nope", columns: null }), "sheet-missing");
  refused(await read(await put(book([HEAD], { extra: [["xl/vbaProject.bin", "x"]] })), null), "workbook-active-content");
  refused(await read(await put(small(["A-1", "t", "s"])), { columns: null }, { deadlineMs: 1 }), "workbook-timeout");
  assert.deepEqual(await leftovers(), []);
});

test("AC52: a read past its deadline answers workbook-timeout and the copy is removed", async () => {
  const path = await put(small(["A-1", "t", "s"]));
  refused(await read(path, KT, { deadlineMs: 1 }), "workbook-timeout");
  assert.deepEqual(await leftovers(), [], "the temporary copy is removed on timeout");
  // The same file reads fine with a normal budget: the refusal was the deadline.
  assert.equal(good(await read(path, KT)).rows.length, 1);
});

// ---- 21: unreadable ---------------------------------------------------------------------------------------------------------------

test("AC21: a missing file, a directory and an unreadable file are workbook-unavailable with no data", async () => {
  refused(await read(join(filesDir, "missing.xlsx"), null), "workbook-unavailable");
  const folder = join(filesDir, "folder.xlsx");
  await mkdir(folder);
  refused(await read(folder, null), "workbook-unavailable");
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const locked = await put(small(["A-1", "t", "s"]), "locked.xlsx");
    await chmod(locked, 0o000);
    try {
      refused(await read(locked, KT), "workbook-unavailable");
    } finally {
      await chmod(locked, 0o644);
    }
  }
  assert.deepEqual(await leftovers(), []);
});

test("AC21: a FIFO named .xlsx is workbook-unavailable and does not block the read", { skip: process.platform === "win32", timeout: 20_000 }, async () => {
  const fifo = join(filesDir, "pipe.xlsx");
  execFileSync("mkfifo", [fifo]);
  refused(await read(fifo, null), "workbook-unavailable");
});

// ---- 2-4 at the reader (path rules; the HTTP side is in tb055a-workbook.test.ts of the server) ------------------------------------------

test("AC3/AC4 (reader): not absolute, a control character or over 1,024 characters is workbook-invalid; the extension is checked next, without case", async () => {
  refused(await read("relative/a.xlsx", null), "workbook-invalid");
  refused(await read(join(filesDir, "a\nb.xlsx"), null), "workbook-invalid");
  refused(await read(join(filesDir, "a\u0000b.xlsx"), null), "workbook-invalid");
  refused(await read(join(filesDir, "x".repeat(1100) + ".xlsx"), null), "workbook-invalid");
  for (const name of ["a.xls", "a.xlsm", "a.xlsb", "a.csv", "a.xlsx.txt", "a"]) refused(await read(join(filesDir, name), null), "workbook-format");
  const upper = await put(small(["A-1", "t", "s"]), "UPPER.XLSX");
  assert.equal(good(await read(upper, KT)).rows.length, 1, "the extension is compared without case");
});

test("AC4 (reader): a symbolic link file is workbook-invalid; a link in a parent folder is accepted and the real path comes back", { skip: process.platform === "win32" }, async () => {
  const real = await put(small(["A-1", "t", "s"]), "real-target.xlsx");
  const link = join(filesDir, "link.xlsx");
  await symlink(real, link);
  refused(await read(link, null), "workbook-invalid");
  const folder = join(filesDir, "real-folder");
  await mkdir(folder);
  await writeFile(join(folder, "a.xlsx"), small(["A-1", "t", "s"]));
  await symlink(folder, join(filesDir, "folder-link"));
  const result = await read(join(filesDir, "folder-link", "a.xlsx"), KT);
  assert.equal(good(result).rows.length, 1);
  if (result.ok) assert.equal(result.realPath, join(await realpath(folder), "a.xlsx"));
});

test("AC4 (reader): a file inside the data directory, or reached through a link into it, is workbook-invalid", async () => {
  const inside = join(dataDir, "inside.xlsx");
  await writeFile(inside, small(["A-1", "t", "s"]));
  refused(await read(inside, null), "workbook-invalid");
  if (process.platform !== "win32") {
    await symlink(dataDir, join(filesDir, "to-data"));
    refused(await read(join(filesDir, "to-data", "inside.xlsx"), null), "workbook-invalid");
  }
});

// ---- 22: formulas ------------------------------------------------------------------------------------------------------------------

test("AC22: a formula reads its cached value; one without <v> reads empty with no-cached-value; a shared formula counts as a formula; nothing is evaluated", async () => {
  const path = await put(
    book([
      HEAD,
      ["A-1", { f: "1+1", v: 2 }, "s"],
      ["A-2", { f: '"x"&"y"' }, "s"],
      ["A-3", { fx: '<f t="shared" ref="B4:B5" si="0">A1&amp;"z"</f><v>cached</v>', t: "str" }, "s"],
      ["A-4", { fx: '<f t="shared" si="0"/>' }, "s"],
      ["A-5", { f: "A1", t: "str", v: "text result" }, "s"],
      ["A-6", { f: "HYPERLINK(\"http://example.invalid\",\"x\")" }, "s"],
    ]),
  );
  const data = good(await read(path, KT));
  assert.deepEqual(data.rows.map((row) => row.cells[1]), ["2", "", "cached", "", "text result", ""]);
  assert.deepEqual(data.warnings, [
    { row: 3, column: 1, code: "no-cached-value" },
    { row: 5, column: 1, code: "no-cached-value" },
    { row: 7, column: 1, code: "no-cached-value" },
  ]);
});

test("AC22: a cached error (#N/A, #REF!, #DIV/0!, #NAME?) reads empty with cached-error", async () => {
  const errors = ["#N/A", "#REF!", "#DIV/0!", "#NAME?"];
  const path = await put(book([HEAD, ...errors.map((code, index): Spec[] => ["A-" + index, { f: "NA()", t: "e", v: code }, "s"])]));
  const data = good(await read(path, KT));
  assert.deepEqual(data.rows.map((row) => row.cells[1]), ["", "", "", ""]);
  assert.deepEqual(data.warnings, errors.map((_, index) => ({ row: index + 2, column: 1, code: "cached-error" })));
});

test("AC22: a warning is given only for a kept column and a data row", async () => {
  const path = await put(book([HEAD, ["A-1", "t", { f: "1" }], [{ f: "1" }, "t2", "s"]]));
  assert.deepEqual(good(await read(path, KT)).warnings, [{ row: 3, column: 0, code: "no-cached-value" }]);
  assert.deepEqual(good(await read(path, { columns: ["Steps"] })).warnings, [{ row: 2, column: 2, code: "no-cached-value" }]);
  assert.deepEqual(good(await read(path, { columns: null })).warnings, [], "no rows, no warnings");
});

// ---- 23: active content ------------------------------------------------------------------------------------------------------------

const ACTIVE: Array<[string, PackageOptions]> = [
  ["a macro project", { extra: [["xl/vbaProject.bin", "binary"]] }],
  ["a macro-enabled content type", { contentTypes: '<Override PartName="/xl/vbaProject.bin" ContentType="application/vnd.ms-office.vbaProject"/><Override PartName="/xl/other.xml" ContentType="application/vnd.ms-excel.sheet.macroEnabled.main+xml"/>' }],
  ["an external link part", { extra: [["xl/externalLinks/externalLink1.xml", "<externalLink/>"]] }],
  ["an external relationship target", { sheetRels: `<Relationship Id="rId9" Type="${RELS}/hyperlink" Target="https://example.invalid/x" TargetMode="External"/>` }],
  ["a data connection", { extra: [["xl/connections.xml", "<connections/>"]] }],
  ["a query table", { extra: [["xl/queryTables/queryTable1.xml", "<queryTable/>"]] }],
];
for (const [label, options] of ACTIVE)
  test(`AC23: ${label} is refused whole with workbook-active-content, with or without a sheet chosen`, async () => {
    const path = await put(book([HEAD, ["A-1", "t", "s"]], options));
    refused(await read(path, null), "workbook-active-content");
    refused(await read(path, KT), "workbook-active-content");
    assert.deepEqual(await leftovers(), []);
  });

test("AC23: the same workbook without the active part reads (control for the six cases above)", async () => {
  assert.equal(good(await read(await put(book([HEAD, ["A-1", "t", "s"]])), KT)).rows.length, 1);
});

test("AC23: a formula alone is not active content in workbook mode", async () => {
  assert.equal(good(await read(await put(book([HEAD, ["A-1", { f: "1+1", v: 2 }, "s"]])), KT)).rows[0]!.cells[1], "2");
});

// ---- 49: limits -------------------------------------------------------------------------------------------------------------------

const dataRows = (count: number): Spec[][] => Array.from({ length: count }, (_, index): Spec[] => ["A-" + index, "t" + index, "s"]);

test("AC49: 5,001 data rows give workbook-too-large rows; 5,000 pass", async () => {
  refused(await read(await put(book([HEAD, ...dataRows(5001)])), KT), "workbook-too-large", "rows");
  const ok = good(await read(await put(book([HEAD, ...dataRows(5000)])), KT));
  assert.equal(ok.rows.length, 5000);
  assert.deepEqual(ok.rows[4999], { row: 5001, cells: ["A-4999", "t4999"] });
});

test("AC49: a blank row does not count as a data row: 5,000 data rows with blank and empty rows between them pass", async () => {
  const rows: Spec[][] = [HEAD];
  for (let index = 0; index < 5000; index += 1) rows.push(["A-" + index, "t", "s"], index % 2 ? [] : ["", "", ""]);
  const data = good(await read(await put(book(rows)), KT));
  assert.equal(data.rows.length, 5000);
  assert.deepEqual(data.rows.slice(0, 2).map((row) => row.row), [2, 4]);
});

test("AC49: the rows and columns limits apply to the chosen sheet only; with no sheet chosen only bytes and archive apply", async () => {
  const body = pkg([{ name: "Cases", xml: sheetXml([HEAD, ["A-1", "t", "s"]]) }, { name: "Big", xml: sheetXml([HEAD, ...dataRows(5001)]) }]);
  const path = await put(body);
  assert.equal(good(await read(path, KT)).rows.length, 1);
  assert.deepEqual(good(await read(path, null)).sheets, ["Cases", "Big"]);
  const big = await put(body, "big-" + ++counter + ".xlsx");
  refused(await read(big, { sheet: "Big", columns: ["Key"] }), "workbook-too-large", "rows");
});

test("AC49: a value in column 257 gives workbook-too-large columns; column 256 passes; a formatted empty cell in column 300 does not count", async () => {
  const wide = (column: number): Spec[][] => [HEAD, [...["A-1", "t", "s"], ...Array.from({ length: column - 4 }, (): Spec => null), "far"]];
  // `wide` pads with nulls, which leave the cells out, so the far cell lands in `column` exactly.
  refused(await read(await put(book(wide(257))), KT), "workbook-too-large", "columns");
  const at256 = good(await read(await put(book(wide(256))), KT));
  assert.equal(at256.rows.length, 1);
  const formatted = book([HEAD, ["A-1", "t", "s", ...Array.from({ length: 296 }, (): Spec => null), { s: 1 }]]);
  assert.equal(good(await read(await put(formatted), KT)).rows.length, 1);
});

test("AC49: a value at row 20,001 gives workbook-too-large rows even with few data rows; row 20,000 passes", async () => {
  const at = (row: number): Spec[][] => [HEAD, ...Array.from({ length: row - 2 }, (): Spec[] => []), ["A-1", "t", "s"]];
  refused(await read(await put(book(at(20001))), KT), "workbook-too-large", "rows");
  const ok = good(await read(await put(book(at(20000))), KT));
  assert.deepEqual(ok.rows, [{ row: 20000, cells: ["A-1", "t"] }]);
});

test("AC49: a file over 25 MiB is workbook-too-large bytes; a file of exactly 25 MiB passes the size check (and is then a format error)", async () => {
  const over = join(filesDir, "over.xlsx");
  await writeFile(over, "");
  await truncate(over, 25 * MiB + 1);
  refused(await read(over, null), "workbook-too-large", "bytes");
  const exact = join(filesDir, "exact.xlsx");
  await writeFile(exact, "");
  await truncate(exact, 25 * MiB);
  refused(await read(exact, null), "workbook-format");
  assert.deepEqual(await leftovers(), []);
});

// ---- 50: archive ------------------------------------------------------------------------------------------------------------------

// Each archive refusal sits in a workbook that also has 5,001 data rows, so a rows check that ran first would answer rows, not archive.
const overRows = (): Spec[][] => [HEAD, ...dataRows(5001)];

test("AC50: more than 2,000 entries is workbook-too-large archive, before the rows check; exactly 2,000 entries pass", async () => {
  const base = parts([{ name: "Cases", xml: sheetXml([HEAD, ["A-1", "t", "s"]]) }]);
  const filler = (count: number): Array<[string, string]> => Array.from({ length: count }, (_, index) => [`docProps/p${index}.xml`, "<p/>"]);
  refused(await read(await put(zip([...parts([{ name: "Cases", xml: sheetXml(overRows()) }]), ...filler(2001 - 6)])), KT), "workbook-too-large", "archive");
  const exact = good(await read(await put(zip([...base, ...filler(2000 - base.length)])), KT));
  assert.equal(exact.rows.length, 1);
  refused(await read(await put(zip([...base, ...filler(2001 - base.length)])), KT), "workbook-too-large", "archive");
});

test("AC50: a compression ratio above 100:1 is workbook-too-large archive, before the rows check", async () => {
  const bomb: [string, Buffer] = ["docProps/zeros.bin", Buffer.alloc(30 * MiB)];
  refused(await read(await put(book(overRows(), { extra: [bomb] })), KT), "workbook-too-large", "archive");
  refused(await read(await put(book([HEAD, ["A-1", "t", "s"]], { extra: [bomb] })), null), "workbook-too-large", "archive");
});

test("AC50: an expanded size over 40 MiB is workbook-too-large archive, before the rows check", async () => {
  // Two symbols at random: about 8:1 under deflate, so the ratio rule does not answer first.
  const noise = randomBytes(41 * MiB);
  for (let index = 0; index < noise.length; index += 1) noise[index] = 97 + (noise[index]! & 1);
  const body = book(overRows(), { extra: [["docProps/noise.bin", noise]] });
  assert.ok(body.length < 25 * MiB, "the fixture stays under the file cap: " + body.length);
  refused(await read(await put(body), KT), "workbook-too-large", "archive");
});

// ---- 51: not a workbook -----------------------------------------------------------------------------------------------------------

test("AC51: a text file, an empty file, a CFB (password-protected) file and a truncated zip named .xlsx are workbook-format", async () => {
  const cfb = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(512)]);
  const whole = small(["A-1", "t", "s"]);
  for (const body of [Buffer.from("Key,Title\nA-1,t\n"), Buffer.alloc(0), cfb, whole.subarray(0, whole.length >> 1)]) {
    refused(await read(await put(body), KT), "workbook-format");
    refused(await read(await put(body), null), "workbook-format");
  }
  assert.deepEqual(await leftovers(), []);
});

test("AC51: a zip without xl/workbook.xml (another Office file, a plain zip) is workbook-format", async () => {
  refused(await read(await put(zip([["word/document.xml", "<w:document/>"], ["[Content_Types].xml", "<Types/>"]])), null), "workbook-format");
  refused(await read(await put(pkg([{ name: "Cases", xml: sheetXml([HEAD]) }], { omit: ["xl/workbook.xml"] })), null), "workbook-format");
  refused(await read(await put(zip([["hello.txt", "hi"]])), KT), "workbook-format");
});

test("AC51: a chosen sheet whose XML is missing or has no sheetData fails closed with workbook-format", async () => {
  refused(await read(await put(pkg([{ name: "Cases", xml: sheetXml([HEAD]) }], { omit: ["xl/worksheets/sheet1.xml"] })), KT), "workbook-format");
  refused(await read(await put(pkg([{ name: "Cases", xml: `<?xml version="1.0"?><worksheet ${NS}/>` }])), KT), "workbook-format");
});

// ---- 53, 54: what a row reads -----------------------------------------------------------------------------------------------------

test("AC53: a hidden column and a hidden row are read like visible ones", async () => {
  const path = await put(
    book([HEAD, ["A-1", "Hidden col", "s"], ["A-2", "Hidden row", "s"], ["A-3", "Shown", "s"]], {
      cols: '<cols><col min="2" max="2" width="0" hidden="1" customWidth="1"/></cols>',
      attrs: { 3: 'hidden="1"' },
    }),
  );
  assert.deepEqual(good(await read(path, KT)).rows.map((row) => row.cells), [["A-1", "Hidden col"], ["A-2", "Hidden row"], ["A-3", "Shown"]]);
});

test("AC53: below a vertically merged key or title cell the other cells read as blank", async () => {
  const path = await put(
    book([HEAD, ["A-1", "Merged title", "step 1"], [{ s: 1 }, null, "step 2"], ["A-2", "Next", "step 1"]], {
      merges: '<mergeCells count="2"><mergeCell ref="A2:A3"/><mergeCell ref="B2:B3"/></mergeCells>',
    }),
  );
  const data = good(await read(path, { columns: ["Key", "Title", "Steps"] }));
  assert.deepEqual(data.rows, [
    { row: 2, cells: ["A-1", "Merged title", "step 1"] },
    { row: 3, cells: ["", "", "step 2"] },
    { row: 4, cells: ["A-2", "Next", "step 1"] },
  ]);
});

test("AC54: a number reads as digits, a text number keeps its text, a date reads YYYY-MM-DD (HH:mm with a time), a shared string reads as its text", async () => {
  const sst = '<si><t>Shared text</t></si><si><r><t xml:space="preserve">Rich </t></r><r><t>text</t></r></si>';
  const rows: Spec[][] = [
    ["Key", "Value"],
    ["N1", 5],
    ["N2", "5"],
    ["N3", 5.5],
    ["N4", { s: 1, v: serial(2024, 3, 15) }],
    ["N5", { s: 2, v: serial(2024, 3, 15, 13, 45).toFixed(10) }],
    ["N6", { s: 2, v: serial(2024, 3, 15) }],
    ["N7", { t: "s", v: 0 }],
    ["N8", { t: "s", v: 1 }],
    ["N9", "  padded  "],
    ["N10", "line one\nline two"],
    ["N11", { t: "b", v: 1 }],
    ["N12", { t: "b", v: 0 }],
    ["N13", 1234567890123],
    ["N14", 30],
    ["N15", "30"],
    ["N16", { s: 1, v: serial(2024, 12, 31) }],
  ];
  const data = good(await read(await put(book(rows, { sst })), { columns: ["Key", "Value"] }));
  const value = Object.fromEntries(data.rows.map((row) => [row.cells[0], row.cells[1]]));
  assert.deepEqual(value, {
    N1: "5",
    N2: "5",
    N3: "5.5",
    N4: "2024-03-15",
    N5: "2024-03-15 13:45",
    N6: "2024-03-15",
    N7: "Shared text",
    N8: "Rich text",
    N9: "padded",
    N10: "line one\nline two",
    N11: "TRUE",
    N12: "FALSE",
    N13: "1234567890123",
    N14: "30",
    N15: "30",
    N16: "2024-12-31",
  });
});

test("AC54: a time stored with the full float precision of its serial (45366.572916666664 is 13:45) reads the right minute", async () => {
  // The parser turns this serial into 13:44:59.999 UTC; the minute must still read 13:45.
  const rows: Spec[][] = [["Key", "Value"], ["T1", { s: 2, v: "45366.572916666664" }], ["T2", { s: 2, v: "45366.99999999999" }], ["T3", { s: 2, v: serial(2024, 3, 15, 8, 5) }]];
  const data = good(await read(await put(book(rows)), { columns: ["Key", "Value"] }));
  assert.deepEqual(data.rows.map((row) => row.cells[1]), ["2024-03-15 13:45", "2024-03-16", "2024-03-15 08:05"]);
});

test("AC54: a workbook written by the spreadsheet library reads the same way (number, text number, date, date with time)", async () => {
  const writeExcelFile = (await import("write-excel-file/node")).default;
  const data = [
    ["Key", "Value"],
    ["W1", 5],
    ["W2", "5"],
    ["W3", { value: new Date(Date.UTC(2024, 2, 15)), type: Date, format: "yyyy-mm-dd" }],
    ["W4", { value: new Date(Date.UTC(2024, 2, 15, 13, 45)), type: Date, format: "yyyy-mm-dd hh:mm" }],
    ["W5", "plain text"],
  ];
  const body = await writeExcelFile([{ sheet: "Cases", data }] as never).toBuffer();
  const result = good(await read(await put(body), { columns: ["Key", "Value"] }));
  assert.deepEqual(result.rows.map((row) => row.cells[1]), ["5", "5", "2024-03-15", "2024-03-15 13:45", "plain text"]);
});

// ---- odd files --------------------------------------------------------------------------------------------------------------------

test("AC49 (safety bounds): an empty formatted <row r=\"1048576\"/> below the data passes; a row or cell above the last row is workbook-format, without a crash", async () => {
  const withRow = (tail: string, rows: Spec[][] = [HEAD, ["A-1", "t", "s"]]) => book(rows, { tail });
  const last = good(await read(await put(withRow('<row r="1048576" s="1" customFormat="1"/>')), KT));
  assert.deepEqual(last.rows, [{ row: 2, cells: ["A-1", "t"] }], "the parser's gap fill up to the last row fits the heap");
  refused(await read(await put(withRow('<row r="1048577"/>')), KT), "workbook-format");
  refused(await read(await put(withRow('<row r="2000000000"/>')), KT), "workbook-format");
  const cell = book([HEAD, ["A-1", "t", "s"]], { tail: '<row r="3"><c r="A2000000000" t="inlineStr"><is><t>x</t></is></c></row>' });
  refused(await read(await put(cell), KT), "workbook-format");
  const noRef = book([HEAD], { tail: '<row r="2"><c t="inlineStr"><is><t>x</t></is></c></row>' });
  refused(await read(await put(noRef), KT), "workbook-format");
  assert.deepEqual(await leftovers(), []);
});

test("AC49 (safety bounds): one shared string used by every cell of 5,000 rows times 18 kept columns is workbook-too-large archive (the text cap), not a crash", async () => {
  const headers = Array.from({ length: 18 }, (_, index) => "H" + index);
  const sst = `<si><t>${"x".repeat(1024)}</t></si>`;
  const cells = (row: number) => Array.from({ length: 18 }, (_, column) => `<c r="${letters(column + 1)}${row}" t="s"><v>0</v></c>`).join("");
  const rows = Array.from({ length: 5000 }, (_, index) => `<row r="${index + 2}">${cells(index + 2)}</row>`).join("");
  const body = book([headers], { sst, tail: rows });
  const path = await put(body);
  assert.ok(body.length < 2 * MiB, "the file is small: " + body.length);
  refused(await read(path, { columns: headers }), "workbook-too-large", "archive");
  assert.deepEqual(await leftovers(), []);
});

test("AC49 (safety bounds): a sheet whose relationship points outside xl/worksheets is read correctly or refused with workbook-format, and never read unscanned", async () => {
  const rows: Spec[][] = [HEAD, ["A-1", "t", "s"]];
  const moved = await read(await put(book(rows, { target: "/xl/custom/data1.xml" })), KT);
  if (moved.ok) assert.deepEqual(moved.read.rows, [{ row: 2, cells: ["A-1", "t"] }]);
  else refused(moved, "workbook-format");
  // The unscanned sheet would hold a row past the last one: if it were parsed, the read would succeed.
  const bad = await read(await put(book(rows, { target: "/xl/custom/data1.xml", tail: '<row r="1048577"/>' })), KT);
  refused(bad, "workbook-format");
  const relative = await read(await put(book(rows, { target: "custom/data1.xml", tail: '<row r="1048577"/>' })), KT);
  refused(relative, "workbook-format");
});

// ---- regression: the case import and the document extraction keep their rules ------------------------------------------------------

test("regression: importCases(\"xlsx\") still refuses a formula and more than 500 data rows, and keeps the 10 MiB upload cap", async () => {
  const cases = (rows: Spec[][]) => book(rows);
  const template = ["id", "module", "title", "category", "priority", "preconditions_json", "steps_json", "tags_json"];
  const formula = cases([template, ["LOGIN-01", "Auth", { f: "1+1", v: 2 }, "functional", "high", "[]", "[]", "[]"]]);
  const result = (await importCases("xlsx", formula)) as { ok: boolean; code?: string };
  assert.deepEqual([result.ok, result.code], [false, "XLSX_ACTIVE_CONTENT"]);
  const many = cases([template, ...Array.from({ length: 501 }, (_, index): Spec[] => ["T-" + index, "m", "t", "functional", "high", "[]", "[]", "[]"])]);
  const rows = (await importCases("xlsx", many)) as { ok: boolean; code?: string };
  assert.deepEqual([rows.ok, rows.code], [false, "ROW_COUNT"]);
  const big = (await importCases("xlsx", Buffer.alloc(10 * MiB + 1))) as { ok: boolean; code?: string };
  assert.deepEqual([big.ok, big.code], [false, "UPLOAD_TOO_LARGE"]);
});

test("regression: extractDocument of an xlsx with a formula is still XLSX_ACTIVE_CONTENT; a workbook with no formula still extracts", async () => {
  const formula = (await extractDocument("frd.xlsx", book([["ID", "Requirement"], ["FR-1", { f: "1+1", v: 2 }]]))) as { ok: boolean; code?: string };
  assert.deepEqual([formula.ok, formula.code], [false, "XLSX_ACTIVE_CONTENT"]);
  const plain = await extractDocument("frd.xlsx", book([["ID", "Requirement"], ["FR-1", "The system shall keep a record."]]));
  assert.equal(plain.ok, true, JSON.stringify(plain));
});

// ---- caps: the heap proof of the plan (section 3) ---------------------------------------------------------------------------------------

/**
 * A sheet of about 39 MiB expanded (the cap is 40 MiB) with 5,000 data rows: 18 kept columns of 180 characters each (15.4 MiB of text
 * leaves the worker, under the 16 MiB cap) and 14 more columns that nobody maps. Words come from a fixed vocabulary at random, so the
 * archive compresses about 5:1: the file is well under 25 MiB and the ratio rule does not fire.
 */
type Caps = { body: Buffer; headers: string[]; sheetBytes: number; keptBytes: number };
const capsFixtures = new Map<boolean, Promise<Caps>>();
/** `wide` ends every cell on a character outside Latin-1, so V8 holds the sheet and the text at two bytes a character (the worst case for the heap). */
const caps = (wide = false): Promise<Caps> => {
  if (!capsFixtures.has(wide)) capsFixtures.set(wide, buildCaps(wide));
  return capsFixtures.get(wide)!;
};
const buildCaps = async (wide: boolean): Promise<Caps> => {
  const kept = 18;
  const fillers = 14;
  const keptLength = 180;
  const rows = 5000;
  let seed = 12345;
  const next = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8);
  const vocabulary = Array.from({ length: 512 }, (_, index) => "w" + index.toString(36) + "ing");
  const text = (length: number) => {
    let out = "";
    while (out.length < length) out += vocabulary[next() % 512] + " ";
    // The worker trims text, so a cell must not end on a space.
    return out.slice(0, length - 1).replace(/ $/, "x") + (wide ? "\u1ec7" : "x");
  };
  const headers = [...Array.from({ length: kept }, (_, index) => "H" + (index + 1)), ...Array.from({ length: fillers }, (_, index) => "F" + (index + 1))];
  const row = (r: number, filler: number) =>
    `<row r="${r}">${headers.map((_, column) => `<c r="${letters(column + 1)}${r}" t="inlineStr"><is><t>${text(column < kept ? keptLength : filler)}</t></is></c>`).join("")}</row>`;
  const target = 39 * MiB - (wide ? rows * (kept + fillers) * 2 : 0); // UTF-8 bytes of the sheet, not characters
  const wideBytes = wide ? 2 : 0; // "\u1ec7" is 3 bytes in UTF-8, one character
  const head = `<?xml version="1.0"?><worksheet ${NS}><sheetData>${rowsXml([headers])}</sheetData></worksheet>`.length;
  const perRowBase = row(2000, 0).length - kept * keptLength;
  const filler = Math.floor((target - head - rows * (perRowBase + kept * keptLength)) / (rows * fillers));
  const chunks: string[] = [`<?xml version="1.0"?><worksheet ${NS}><sheetData>`, rowsXml([headers])];
  for (let r = 2; r < rows + 2; r += 1) chunks.push(row(r, filler));
  chunks.push("</sheetData></worksheet>");
  const xml = chunks.join("");
  const body = pkg([{ name: "Cases", xml }]);
  return { body, headers: headers.slice(0, kept), sheetBytes: Buffer.byteLength(xml), keptBytes: rows * kept * (keptLength + wideBytes) };
};

async function capsRun(deadlineMs?: number, wide = false) {
  const fixture = await caps(wide);
  assert.ok(fixture.sheetBytes > 38.5 * MiB && fixture.sheetBytes < 39.5 * MiB, "the sheet sits near 39 MiB expanded: " + fixture.sheetBytes / MiB);
  assert.ok(fixture.keptBytes < 16 * MiB, "the mapped text is under the 16 MiB cap");
  assert.ok(fixture.body.length < 25 * MiB, "the file is under the 25 MiB cap: " + fixture.body.length / MiB);
  const result = await read(await put(fixture.body, "caps-" + ++counter + ".xlsx"), { columns: fixture.headers }, deadlineMs === undefined ? {} : { deadlineMs });
  const data = good(result);
  assert.equal(data.rows.length, 5000);
  assert.equal(data.columns.length, 18);
  assert.ok(data.rows.every((item) => item.cells.length === 18 && item.cells[0]!.length === 180 && item.cells[0]!.endsWith(wide ? "\u1ec7" : "x")));
  assert.deepEqual(await leftovers(), []);
}

test("AC49 caps: a sheet near the 40 MiB expanded cap with 5,000 rows and 18 kept columns reads inside the 256 MiB worker heap", async () => {
  await capsRun();
});

test("AC49 caps: the same sheet with every cell ending on a character outside Latin-1 (two bytes a character in the heap) reads inside the 256 MiB worker heap", async () => {
  await capsRun(undefined, true);
});

test("PERF: caps: the same workbook completes inside the 15 s budget", async () => {
  await capsRun(15_000);
});

test("PERF: caps: the two-byte variant completes inside the 15 s budget", async () => {
  await capsRun(15_000, true);
});

// ---- parser/scan differentials (security review): what the scan sees must be what the parser reads ------------------------------------

type Raw = { name: string; data: Buffer | string; central?: boolean };
/** A zip with every entry's local header in order, but a central directory that lists only the entries not marked `central: false`. */
function rawZip(entries: Raw[]): Buffer {
  const blobs: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const { name, data, central: listed = true } of entries) {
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
    blobs.push(local, label, packed);
    if (listed) {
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
    }
    offset += 30 + label.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...blobs, directory, end]);
}
const asRaw = (list: Array<[string, Buffer | string]>): Raw[] => list.map(([name, data]) => ({ name, data }));
const SEEN: Spec[][] = [["Key"], ["SEEN-BY-SCAN"]];
const seenSheet = () => sheetXml(SEEN);
/** The scanned sheet is read, or the read is refused: never anything else. */
const scannedOrRefused = (result: Outcome, rows: unknown) => {
  if (result.ok) assert.deepEqual(result.read.rows, rows, "an unscanned part was read: " + JSON.stringify(result.read.rows).slice(0, 200));
};

test("AC23/AC49 (differential): an entry in the local headers but not in the central directory is never read: a later duplicate of the sheet, hiding a value or a row past 20,000", async () => {
  const base = asRaw(parts([{ name: "Cases", xml: seenSheet() }]));
  const hiddenValue = sheetXml([["Key"], ["HIDDEN-ENTRY"]]);
  const hiddenReach = sheetXml([["Key"], ["SEEN-BY-SCAN"]], { tail: '<row r="30000"><c r="A30000"><v>1</v></c></row>' });
  for (const hidden of [hiddenValue, hiddenReach]) {
    const path = await put(rawZip([...base, { name: "xl/worksheets/sheet1.xml", data: hidden, central: false }]));
    scannedOrRefused(await read(path, { columns: ["Key"] }), [{ row: 2, cells: ["SEEN-BY-SCAN"] }]);
  }
  assert.deepEqual(await leftovers(), []);
});

test("AC23/AC49 (differential): a local-only entry under another name, and a local-only copy placed before the listed sheet, leave the read on the scanned content", async () => {
  const base = asRaw(parts([{ name: "Cases", xml: seenSheet() }]));
  const hidden = sheetXml([["Key"], ["HIDDEN-ENTRY"]]);
  const extra = await read(await put(rawZip([...base, { name: "xl/pad.xml", data: hidden, central: false }])), { columns: ["Key"] });
  scannedOrRefused(extra, [{ row: 2, cells: ["SEEN-BY-SCAN"] }]);
  const before = await read(await put(rawZip([{ name: "xl/worksheets/sheet1.xml", data: hidden, central: false }, ...base])), { columns: ["Key"] });
  scannedOrRefused(before, [{ row: 2, cells: ["SEEN-BY-SCAN"] }]);
});

const GHOST_SHEETS = '<sheets><!-- <sheet name="Ghost" sheetId="9" r:id="rId1"/> --><sheet name="Real" sheetId="1" r:id="rId2"/></sheets>';
const withGhost = (first: Spec[][], second: Spec[][], secondOptions: SheetOptions = {}) =>
  zip(parts([{ name: "Ghost", xml: sheetXml(first) }, { name: "Real", xml: sheetXml(second, secondOptions) }]).map(([name, data]): [string, Buffer | string] => (name === "xl/workbook.xml" ? [name, String(data).replace(/<sheets>[\s\S]*<\/sheets>/, GHOST_SHEETS)] : [name, data])));

test("AC23 (differential): a commented-out <sheet> in xl/workbook.xml does not shift the chosen sheet: the right sheet or a refusal, never an unscanned one", async () => {
  const body = withGhost(SEEN, [["Key"], ["REAL-ROW"]]);
  scannedOrRefused(await read(await put(body), { sheet: "Real", columns: ["Key"] }), [{ row: 2, cells: ["REAL-ROW"] }]);
  const asGhost = await read(await put(body), { sheet: "Ghost", columns: ["Key"] });
  assert.equal(asGhost.ok, false, "a commented-out sheet is not a sheet: " + JSON.stringify(asGhost).slice(0, 200));
  // The real sheet holds a row past 20,000: it reads only if the scan was skipped for it.
  const trap = withGhost(SEEN, [["Key"]], { tail: '<row r="30000"><c r="A30000" t="inlineStr"><is><t>UNSCANNED</t></is></c></row>' });
  assert.equal((await read(await put(trap), { sheet: "Real", columns: ["Key"] })).ok, false, "a sheet with a row past 20,000 was read as if scanned");
});

// Markup the scan's regular expressions cannot follow the way an XML parser does: refused in every part the scan and the parser both read.
const MARKUP: Array<[string, string]> = [
  ["a comment", "<!-- x -->"],
  ["a CDATA section", "<![CDATA[ x ]]>"],
  ["a declaration", "<!ELEMENT x ANY>"],
  ["a processing instruction after the first byte", '<?pi x?>'],
];
const insertAt = (xml: string, tag: string, markup: string) => xml.replace(new RegExp(`</${tag}>`), markup + `</${tag}>`);
const patched = (part: string, tag: string, markup: string, sheet = sheetXml([HEAD, ["A-1", "t", "s"]])) =>
  zip(parts([{ name: "Cases", xml: sheet }]).map(([name, data]): [string, Buffer | string] => (name === part ? [name, insertAt(String(data), tag, markup)] : [name, data])));

test("AC23/AC49 (differential): a comment hiding a value around a quoted attribute in the chosen sheet (row 30000, column ZZ) is workbook-format", async () => {
  const hiding = sheetXml([["Key"]], { tail: '<!-- <v a=" --><row r="30000"><c r="ZZ30000" t="inlineStr"><is><t>COMMENT-HIDDEN</t></is></c></row><!-- " -->' });
  refused(await read(await put(book([["Key"]], { tail: '<!-- <v a=" --><row r="30000"><c r="ZZ30000" t="inlineStr"><is><t>COMMENT-HIDDEN</t></is></c></row><!-- " -->' })), { columns: ["Key"] }), "workbook-format");
  assert.ok(hiding.length > 0);
});

for (const [label, markup] of MARKUP)
  test(`AC23/AC49 (differential): ${label} in the chosen sheet, in xl/workbook.xml or in xl/_rels/workbook.xml.rels is workbook-format`, async () => {
    const sheet = await read(await put(patched("xl/worksheets/sheet1.xml", "sheetData", markup)), { columns: ["Key"] });
    refused(sheet, "workbook-format");
    refused(await read(await put(patched("xl/workbook.xml", "workbook", markup)), { columns: ["Key"] }), "workbook-format");
    refused(await read(await put(patched("xl/workbook.xml", "workbook", markup)), null), "workbook-format");
    refused(await read(await put(patched("xl/_rels/workbook.xml.rels", "Relationships", markup)), { columns: ["Key"] }), "workbook-format");
    refused(await read(await put(patched("xl/_rels/workbook.xml.rels", "Relationships", markup)), null), "workbook-format");
  });

test("AC23/AC49 (differential): the markup tests above refuse the markup, not the fixture: the same files without it read", async () => {
  const path = await put(book([HEAD, ["A-1", "t", "s"]]));
  assert.equal(good(await read(path, KT)).rows.length, 1);
  assert.equal(good(await read(path, null)).sheets[0], "Cases");
});

test("AC50 (differential): a small archive with a hidden large entry (listed nowhere in the central directory) returns the scanned content or a refusal, and never the hidden content", async () => {
  // 320 MiB of spaces inside a comment compress to about 0.3 MB; the entry is never listed. The test's own deadline bounds the read.
  const hidden = Buffer.concat([Buffer.from(`<?xml version="1.0"?><worksheet ${NS}><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Key</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>HIDDEN-ENTRY</t></is></c></row></sheetData><!--`), Buffer.alloc(320 * MiB, 0x20), Buffer.from("--></worksheet>")]);
  const body = rawZip([...asRaw(parts([{ name: "Cases", xml: seenSheet() }])), { name: "xl/worksheets/sheet1.xml", data: hidden, central: false }]);
  assert.ok(body.length < 2 * MiB, "the archive is small: " + body.length);
  const path = await put(body);
  const result = await read(path, { columns: ["Key"] }, { deadlineMs: 20_000 });
  assert.notEqual(!result.ok && result.code, "workbook-timeout", "the read answers within its deadline");
  scannedOrRefused(result, [{ row: 2, cells: ["SEEN-BY-SCAN"] }]);
  const list = await read(path, null, { deadlineMs: 20_000 });
  assert.notEqual(!list.ok && list.code, "workbook-timeout");
  if (list.ok) assert.deepEqual(list.read.sheets, ["Cases"]);
  assert.deepEqual(await leftovers(), []);
});

test("AC21/AC52 (differential): a second read of a path whose first read is still pending answers workbook-timeout without a second open", { skip: "untestable in-process: a read of a regular file cannot be held pending (a FIFO is refused before the open, and mocking node:fs/promises needs --experimental-test-module-mocks, which the package test script does not pass)" }, () => {});
