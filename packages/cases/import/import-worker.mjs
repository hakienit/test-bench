import {
  LIMITS,
  ImportError,
  normalizeCases,
  normalizeTabularRows,
  parseLimitedJson,
} from "./case-model.mjs";
import {
  assertColumnCount,
  assertCompressionRatio,
  assertDocumentStructure,
  assertDocumentTextBytes,
  assertExpandedBytes,
  assertPdfPages,
  assertRowCount,
  assertSheetCount,
  assertUploadBytes,
  assertZipEntryCount,
} from "./import-limits.mjs";
import { cleanText, docxBlocks, markdownBlocks, pdfHeadingLevel, xmlAttr } from "./document-model.mjs";
import "./network-guard.mjs";
import { crc32 } from "node:zlib";

const MESSAGES = {
  FORMAT_INVALID: "Choose JSON, CSV, XLSX, PDF, or DOCX.",
  ENV_BLOCKED: "The import worker refused to run with extra environment variables.",
  UPLOAD_TOO_LARGE: "File exceeds the 10 MiB upload limit.",
  JSON_SIZE: "JSON exceeds the normalized size limit.",
  JSON_DEPTH: "JSON nesting exceeds the depth limit.",
  JSON_INVALID: "The file does not contain valid UTF-8 JSON.",
  CASE_INVALID: "The file does not match the test case schema.",
  CASE_COUNT: "Import must contain between 1 and 500 cases.",
  ROW_COUNT: "CSV/XLSX must contain a header and at most 500 cases.",
  COLUMN_COUNT: "CSV/XLSX exceeds the 64-column limit.",
  TEMPLATE_INVALID: "The table does not match the test case template.",
  CASE_ID_INVALID:
    "Case IDs must use uppercase test case IDs such as A01 or AUTH-01.",
  FIELD_TOO_LONG: "A field exceeds the 10,000-character limit.",
  CANONICAL_SIZE: "Normalized test cases exceed the 2 MiB limit.",
  ZIP_ENTRY_COUNT: "Office archive exceeds the 2,000-entry limit.",
  ZIP_EXPANDED_SIZE: "Office archive exceeds the 40 MiB expanded-size limit.",
  ZIP_RATIO: "Office archive exceeds the 100:1 compression-ratio limit.",
  ZIP_INVALID:
    "Office archive is malformed, encrypted, or contains unsafe paths.",
  XLSX_ACTIVE_CONTENT:
    "XLSX formulas, macros, and external links are not allowed.",
  XLSX_TEMPLATE: "XLSX must contain one visible Cases worksheet.",
  DOCX_EXTERNAL_CONTENT:
    "DOCX external links, entities, and embedded files are not allowed.",
  DOCX_SIZE: "DOCX text exceeds the 2 MiB limit.",
  DOCX_STRUCTURE: "DOCX exceeds the paragraph and table-row limit.",
  PDF_ENCRYPTED: "Encrypted PDFs are not supported.",
  PDF_SIZE: "PDF text exceeds the 2 MiB limit.",
  PDF_PAGES: "PDF exceeds the page limit.",
  PDF_ACTIVE_CONTENT: "PDF JavaScript and embedded files are not allowed.",
  PDF_SCAN: "Scanned PDFs without selectable text are not supported.",
  PDF_INVALID:
    "PDF could not be parsed. Encrypted files and password prompts are unsupported.",
  TIMEOUT: "Import exceeded the 5-second processing limit.",
  TEXT_INVALID: "The file is not valid UTF-8 text.",
  TEXT_SIZE: "The document text exceeds the 2 MiB limit.",
  SHEET_COUNT: "XLSX exceeds the 10 visible-sheet limit.",
  DOCUMENT_EMPTY: "The document has no text to read.",
  SHEET_MISSING: "The chosen sheet is not a visible sheet of the workbook.",
  WORKBOOK_ROWS: "The sheet exceeds the 5,000 data-row limit.",
  WORKBOOK_COLUMNS: "The sheet exceeds the 256-column limit.",
  WORKBOOK_TEXT: "The mapped cell text exceeds the 16 MiB limit.",
};

const formats = new Set([
  "json", "csv", "xlsx", "pdf", "docx", "pdf-text", "docx-text",
  "document-pdf", "document-docx", "document-md", "document-xlsx", "workbook",
]);

function fail(code) {
  throw new ImportError(code);
}

async function readInput(max) {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    assertUploadBytes(size, max);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function decodeUtf8(buffer) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    fail("JSON_INVALID");
  }
}

async function readZipEntry(zip, entry, counter, keep) {
  const stream = await zip.openReadStreamPromise(entry);
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    counter.expanded += chunk.length;
    assertExpandedBytes(counter.expanded);
    assertExpandedBytes(size);
    if (keep) chunks.push(chunk);
  }
  if (size !== entry.uncompressedSize) fail("ZIP_INVALID");
  return keep ? Buffer.concat(chunks, size).toString("utf8") : "";
}

// mode "cases": a case file (one Cases sheet, 1,000 paragraphs); "document": a requirements document (TB-058);
// "workbook": a team workbook (TB-055), formulas allowed, external data connections refused, every sheet part kept
// under its entry name and bounded later, once the chosen sheet is known.
async function preflightOffice(buffer, kind, mode = "cases") {
  const yauzl = await import("yauzl");
  let zip;
  try {
    zip = await yauzl.fromBufferPromise(buffer, {
      lazyEntries: true,
      validateEntrySizes: true,
      strictFileNames: true,
    });
    const seen = new Set();
    const files = new Map();
    const counter = { entries: 0, expanded: 0, compressed: 0, media: 0 };
    for await (const entry of zip.eachEntry()) {
      counter.entries += 1;
      assertZipEntryCount(counter.entries);
      const name = entry.fileName;
      if (
        seen.has(name) ||
        (entry.generalPurposeBitFlag & 1) !== 0 ||
        name.startsWith("/") ||
        name.split("/").some((part) => part === ".." || part === ".")
      )
        fail("ZIP_INVALID");
      seen.add(name);
      assertExpandedBytes(entry.uncompressedSize);
      assertCompressionRatio(entry.uncompressedSize, entry.compressedSize);
      counter.compressed += entry.compressedSize;
      const lower = name.toLowerCase();
      if (lower.startsWith("xl/media/") && !name.endsWith("/")) counter.media += 1;
      if (
        lower.endsWith("/vbaproject.bin") ||
        lower.includes("/externallinks/") ||
        (mode === "workbook" && (lower.endsWith("/connections.xml") || lower.includes("/querytables/"))) ||
        (kind === "docx" &&
          (lower.includes("/embeddings/") ||
            lower.includes("/activex/") ||
            lower.includes("altchunk")))
      )
        fail(kind === "xlsx" ? "XLSX_ACTIVE_CONTENT" : "DOCX_EXTERNAL_CONTENT");
      const isXml = lower.endsWith(".xml") || lower.endsWith(".rels");
      // Workbook mode keeps every XML part (all within the expanded cap): the parser is later given only parts read here.
      const keep =
        isXml &&
        (mode === "workbook" ||
          name === "[Content_Types].xml" ||
          name === "xl/workbook.xml" ||
          name.startsWith("xl/worksheets/") ||
          name.startsWith("xl/_rels/") ||
          name === "word/document.xml" ||
          name === "word/styles.xml" ||
          name.startsWith("word/_rels/"));
      const storedXml = isXml && keep;
      let xml = "";
      if (name.endsWith("/")) {
        if (entry.uncompressedSize !== 0) fail("ZIP_INVALID");
      } else {
        xml = await readZipEntry(zip, entry, counter, isXml);
      }
      if (isXml && /<!DOCTYPE|<!ENTITY/i.test(xml))
        fail(mode === "document" && kind === "docx" ? "DOCX_EXTERNAL_CONTENT" : "ZIP_INVALID");
      if (isXml && /TargetMode\s*=\s*["']External["']/i.test(xml))
        fail(kind === "xlsx" ? "XLSX_ACTIVE_CONTENT" : "DOCX_EXTERNAL_CONTENT");
      if (
        kind === "xlsx" &&
        name === "[Content_Types].xml" &&
        /macroEnabled/i.test(xml)
      )
        fail("XLSX_ACTIVE_CONTENT");
      // Any sheet part, wherever the package puts it; tags may carry a namespace prefix (<x:f>).
      if (
        kind === "xlsx" &&
        lower.startsWith("xl/") &&
        lower.endsWith(".xml") &&
        /<(?:\w+:)?sheetData\b/.test(xml)
      ) {
        if (mode === "workbook") {
          files.set(name, xml);
          continue;
        }
        // Cell formulas live in sheetData; <xm:f> in extLst (dropdown lists, conditional formats) is not a cell formula.
        const sheetData = /<((?:\w+:)?)sheetData\b[\s\S]*?<\/\1sheetData>/.exec(xml)?.[0] ?? "";
        if (/<(?:\w+:)?f(?:\s|\/|>)/i.test(sheetData)) fail("XLSX_ACTIVE_CONTENT");
        // A document counts its data rows over the visible sheets once read; hidden sheets are not read.
        const rowTags = xml.match(/<(?:\w+:)?row(?:\s[^>]*)?\/?>/gi) ?? [];
        if (mode === "cases") assertRowCount(Math.max(0, rowTags.length - 1));
        for (const row of xml.matchAll(
          /<(?:\w+:)?row(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?row>/gi,
        )) {
          const cells = row[1].match(/<(?:\w+:)?c(?:\s|\/|>)/gi) ?? [];
          assertColumnCount(cells.length);
        }
        for (const cell of xml.matchAll(/<(?:\w+:)?c(?:\s[^>]*)?\/?>/g)) {
          const reference = /\br=["']([A-Z]+)\d+["']/.exec(cell[0]);
          if (!reference) fail(mode === "document" ? "PARSE_FAILED" : "XLSX_TEMPLATE");
          let column = 0;
          for (const letter of reference[1])
            column = column * 26 + letter.charCodeAt(0) - 64;
          assertColumnCount(column);
        }
        if (!files.has("worksheets")) files.set("worksheets", []);
        files.get("worksheets").push(xml);
      }
      if (storedXml) files.set(name, xml);
    }
    assertCompressionRatio(counter.expanded, counter.compressed);
    files.set("media", counter.media);
    if (kind === "xlsx" && (mode === "document" || mode === "workbook")) {
      if (!files.has("xl/workbook.xml")) fail("FORMAT_INVALID");
    } else if (kind === "xlsx") {
      const workbook = files.get("xl/workbook.xml") ?? "";
      const sheets = workbook.match(/<sheet(?:\s|>)/gi) ?? [];
      const worksheetFiles = files.get("worksheets") ?? [];
      if (
        sheets.length !== 1 ||
        !/<sheet\s+[^>]*name=["']Cases["']/i.test(workbook) ||
        /<sheet\s+[^>]*state=["'](?:hidden|veryHidden)["']/i.test(workbook) ||
        worksheetFiles.length !== 1
      )
        fail("XLSX_TEMPLATE");
    }
    if (kind === "docx") {
      const document = files.get("word/document.xml") ?? "";
      if (!document) fail(mode === "document" ? "FORMAT_INVALID" : "DOCX_EXTERNAL_CONTENT");
      const paragraphs = document.match(/<w:p(?:\s|\/|>)/g) ?? [];
      const rows = document.match(/<w:tr(?:\s|\/|>)/g) ?? [];
      assertDocumentStructure(
        paragraphs.length,
        rows.length,
        mode === "document" ? LIMITS.documentParagraphsAndRows : LIMITS.docxParagraphsAndRows,
      );
    }
    return files;
  } catch (error) {
    if (error instanceof ImportError) throw error;
    fail("ZIP_INVALID");
  } finally {
    if (zip) zip.close();
  }
}

async function parseXlsx(buffer) {
  await preflightOffice(buffer, "xlsx");
  const { readSheet } = await import("read-excel-file/node");
  const rows = await readSheet(buffer, "Cases");
  return normalizeTabularRows(rows);
}

async function parseDocx(buffer) {
  return normalizeCases(parseLimitedJson(await docxText(buffer), LIMITS.documentTextBytes));
}

// Plain text of a document, for requirement files given to the AI workbench.
async function docxText(buffer) {
  await preflightOffice(buffer, "docx");
  const mammoth = await import("mammoth");
  const result = await mammoth.extractRawText(
    { buffer },
    { externalFileAccess: false },
  );
  const text = result.value;
  assertDocumentTextBytes(Buffer.byteLength(text, "utf8"), "DOCX_SIZE");
  return text;
}

async function parsePdf(buffer) {
  return normalizeCases(parseLimitedJson(await pdfText(buffer), LIMITS.documentTextBytes));
}

async function pdfText(buffer) {
  return (await readPdf(buffer)).pages.map((lines) => lines.join("\n") + "\n").join("");
}

// Text of each page: one line per page for case files and requirement files; for a document (TB-058) its
// lines, split where pdfjs marks a line end or the baseline moves, and the number of images it holds.
async function readPdf(buffer, document = false) {
  // pdfjs builds one DOMMatrix at load time for rendering, which text extraction never
  // uses; the sandbox blocks the native canvas addon that would otherwise supply it.
  globalThis.DOMMatrix ??= class DOMMatrix {};
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  // The bytes with name escapes decoded (/#4A#61vaScript is /JavaScript), for the scans below.
  const raw = buffer.toString("latin1").replace(/#([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  let loadingTask;
  try {
    loadingTask = getDocument({
      data: new Uint8Array(buffer),
      isEvalSupported: false,
      enableScripting: false,
      enableXfa: false,
      useWorkerFetch: false,
      disableFontFace: true,
      useSystemFonts: false,
      verbosity: 0,
    });
    const pdf = await loadingTask.promise;
    try {
      assertPdfPages(pdf.numPages, document ? LIMITS.documentPdfPages : LIMITS.pdfPages);
      // Document JavaScript (name tree, open action, document actions) and embedded files. pdfjs drops a
      // link's JavaScript action from its API, so a JavaScript action written in the clear is refused by its bytes
      // too (shortcut: misses one inside a compressed object stream, whose bytes are not inflated here; pdfjs never
      // runs it either way, so inflate object streams only if the result ever leaves the sandbox as a script).
      const scripts = await pdf.getJSActions();
      const attachments = await pdf.getAttachments();
      if (
        /\/S\s*\/JavaScript\b/.test(raw) ||
        Object.keys(scripts ?? {}).length > 0 ||
        Object.keys(attachments ?? {}).length > 0
      )
        fail("PDF_ACTIVE_CONTENT");
      const pages = [];
      let bytes = 0;
      // Image XObjects, counted from their dictionaries without decoding them (a stream is never inside an object
      // stream, so the dictionary is in the clear); soft and stencil masks are part of another image. Inline images
      // in compressed page content are not counted.
      const images = document
        ? Math.max(0, (raw.match(/\/Subtype\s*\/Image\b/g) ?? []).length - (raw.match(/\/S?Mask\s+\d+\s+\d+\s+R\b/g) ?? []).length)
        : 0;
      for (
        let pageNumber = 1;
        pageNumber <= pdf.numPages;
        pageNumber += 1
      ) {
        const page = await pdf.getPage(pageNumber);
        // Page actions, and annotations that run JavaScript or carry a file (type 17, file attachment).
        if (
          Object.keys((await page.getJSActions()) ?? {}).length > 0 ||
          (await page.getAnnotations()).some(
            (annotation) =>
              Object.keys(annotation.actions ?? {}).length > 0 ||
              annotation.annotationType === 17 ||
              /^\s*javascript:/i.test(annotation.unsafeUrl ?? ""),
          )
        )
          fail("PDF_ACTIVE_CONTENT");
        const content = await page.getTextContent();
        const lines = document
          ? pdfLines(content.items)
          : [content.items.map((item) => ("str" in item ? item.str : "")).join(" ")];
        pages.push(lines);
        bytes += Buffer.byteLength(lines.join("\n") + "\n", "utf8");
        assertDocumentTextBytes(bytes, "PDF_SIZE");
        page.cleanup();
      }
      if (!pages.some((lines) => lines.some((line) => line.trim()))) fail("PDF_SCAN");
      return { pages, images };
    } finally {
      await pdf.destroy();
    }
  } catch (error) {
    if (error instanceof ImportError) throw error;
    if (error?.name === "PasswordException") fail("PDF_ENCRYPTED");
    fail("PDF_INVALID");
  } finally {
    await loadingTask?.destroy?.();
  }
}

function pdfLines(items) {
  const lines = [];
  let line = "";
  let baseline = null;
  for (const item of items) {
    if (!("str" in item)) continue;
    const y = item.transform?.[5];
    if (line && baseline !== null && typeof y === "number" && Math.abs(y - baseline) > 1) {
      lines.push(line);
      line = "";
    }
    line += item.str;
    if (typeof y === "number") baseline = y;
    if (item.hasEOL) {
      lines.push(line);
      line = "";
    }
  }
  if (line) lines.push(line);
  return lines.map((text) => cleanText(text).replace(/[ \t]+/g, " ").trim()).filter(Boolean);
}

function isZip(buffer) {
  return buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50;
}

function textBytes(texts, code) {
  let bytes = 0;
  for (const text of texts) bytes += Buffer.byteLength(text, "utf8") + 1;
  assertDocumentTextBytes(bytes, code);
}

// Requirements documents (TB-058, ADR 0039): blocks of text (PDF, DOCX, MD) or sheet rows (XLSX) for the
// server to turn into requirement candidates. The bytes must be the format the file name claims.
async function documentPdf(buffer) {
  if (buffer.subarray(0, 1024).indexOf("%PDF-") === -1) fail("FORMAT_INVALID");
  const { pages, images } = await readPdf(buffer, true);
  const blocks = pages.flatMap((lines, index) =>
    lines.map((text) => ({ text, level: pdfHeadingLevel(text), page: index + 1 })),
  );
  return { format: "pdf", pages: pages.length, hiddenRuns: 0, images, blocks, sheets: null };
}

async function documentDocx(buffer) {
  if (!isZip(buffer)) fail("FORMAT_INVALID");
  const files = await preflightOffice(buffer, "docx", "document");
  const { blocks, hiddenRuns, images } = docxBlocks(files.get("word/document.xml"), files.get("word/styles.xml") ?? "");
  textBytes(blocks.map((block) => block.text), "DOCX_SIZE");
  if (!blocks.length) fail("DOCUMENT_EMPTY");
  return { format: "docx", pages: null, hiddenRuns, images, blocks, sheets: null };
}

function documentMd(buffer) {
  if (buffer.includes(0)) fail("FORMAT_INVALID");
  const bom = buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf ? 3 : 0;
  assertDocumentTextBytes(buffer.length - bom, "TEXT_SIZE");
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    fail("TEXT_INVALID");
  }
  const { blocks, hiddenRuns, images } = markdownBlocks(text);
  if (!blocks.some((block) => block.text)) fail("DOCUMENT_EMPTY");
  return { format: "md", pages: null, hiddenRuns, images, blocks, sheets: null };
}

function cellText(value) {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) {
    const iso = value.toISOString();
    return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso;
  }
  return cleanText(value).trim();
}

// Visible sheets in workbook order, each with the rows and columns Excel hides; their text is not read.
function visibleSheets(files) {
  const rels = files.get("xl/_rels/workbook.xml.rels") ?? "";
  const targets = new Map(
    [...rels.matchAll(/<(?:[\w.-]+:)?Relationship\b([^>]*)>/g)].map((match) => [
      xmlAttr(match[1], "Id"),
      xmlAttr(match[1], "Target") ?? "",
    ]),
  );
  const sheets = [];
  for (const match of (files.get("xl/workbook.xml") ?? "").matchAll(/<(?:[\w.-]+:)?sheet\b([^>]*)>/g)) {
    const name = xmlAttr(match[1], "name");
    const state = xmlAttr(match[1], "state");
    if (name === null || state === "hidden" || state === "veryHidden") continue;
    const target = targets.get(xmlAttr(match[1], "id")) ?? "";
    const xml = files.get(target.startsWith("/") ? target.slice(1) : "xl/" + target.replace(/^\.\//, "")) ?? "";
    const rows = new Set();
    const columns = new Set();
    for (const row of xml.matchAll(/<(?:[\w.-]+:)?row\b([^>]*)>/g))
      if (/^(?:1|true)$/.test(xmlAttr(row[1], "hidden") ?? "")) rows.add(Number(xmlAttr(row[1], "r")));
    for (const column of xml.matchAll(/<(?:[\w.-]+:)?col\b([^>]*)>/g)) {
      if (!/^(?:1|true)$/.test(xmlAttr(column[1], "hidden") ?? "")) continue;
      const last = Math.min(Number(xmlAttr(column[1], "max")), LIMITS.columns);
      for (let index = Number(xmlAttr(column[1], "min")); index <= last; index += 1) columns.add(index - 1);
    }
    // `source` is the name as the parser knows it; `name` goes out clean.
    sheets.push({ name: cleanText(name), source: name, rows, columns });
  }
  return sheets;
}

async function documentXlsx(buffer) {
  if (!isZip(buffer)) fail("FORMAT_INVALID");
  const files = await preflightOffice(buffer, "xlsx", "document");
  const visible = visibleSheets(files);
  assertSheetCount(visible.length);
  const readExcelFile = (await import("read-excel-file/node")).default;
  const workbook = await readExcelFile(buffer);
  const sheets = [];
  const texts = [];
  let dataRows = 0;
  let hiddenRuns = 0;
  for (const { name, source, rows: hiddenRows, columns: hiddenColumns } of visible) {
    const data = workbook.find((sheet) => sheet.sheet === source)?.data ?? [];
    let header = null;
    const rows = [];
    // read-excel-file fills the gaps from row 1, so data[i] is sheet row i + 1.
    data.forEach((values, index) => {
      const row = index + 1;
      const cells = values.map(cellText);
      hiddenRuns += cells.filter((cell, column) => cell && (hiddenRows.has(row) || hiddenColumns.has(column))).length;
      if (hiddenRows.has(row)) return;
      const shown = cells.map((cell, column) => (hiddenColumns.has(column) ? "" : cell));
      if (!shown.some(Boolean)) return;
      texts.push(...shown);
      if (header) rows.push({ row, cells: shown });
      else header = shown;
    });
    dataRows += rows.length;
    assertRowCount(dataRows);
    if (header) sheets.push({ name, header, rows });
  }
  textBytes(texts, "TEXT_SIZE");
  if (!dataRows) fail("DOCUMENT_EMPTY");
  return { format: "xlsx", pages: null, hiddenRuns, images: files.get("media"), blocks: null, sheets };
}

// Workbook mode (TB-055, ADR 0072). The scan below must see every row and cell the parser will see, so each rule
// follows read-excel-file 9.3.10 (xlsx/parseSpreadsheetInfo.js, parseFilePaths.js, parseSheet.js), and wherever the
// two could read the XML differently the file is refused as FORMAT_INVALID.
const LAST_ROW = 1_048_576;
const LAST_COLUMN = 16_384;
const ATTRIBUTES = `((?:[^>"']|"[^"]*"|'[^']*')*)`;
const WORKSHEET =
  /^http:\/\/(?:schemas\.openxmlformats\.org\/officeDocument\/2006|purl\.oclc\.org\/ooxml\/officeDocument)\/relationships\/worksheet$/;

const RELATIONSHIP_BASES = [
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/",
  "http://purl.oclc.org/ooxml/officeDocument/relationships/",
];
// The XML declaration a part may start with, and one well-formed tag: a name, then attributes whose values hold no "<".
const DECLARATION = /^\uFEFF?<\?xml\s(?:[^?]|\?(?!>))*\?>/;
const TAG = /<\/?[A-Za-z_][\w.:-]*(?:[^<>"']|"[^"<]*"|'[^'<]*')*>/g;

/**
 * Refuses a part the scans and the parser could read differently: every "<" after the declaration must open a plain
 * tag. A comment, CDATA, DOCTYPE or processing instruction (the parser skips them, a regex does not), or a "<" inside an
 * attribute value, is FORMAT_INVALID.
 */
function plainXml(xml) {
  const start = DECLARATION.exec(xml)?.[0].length ?? 0;
  let opens = 0;
  for (let at = xml.indexOf("<", start); at !== -1; at = xml.indexOf("<", at + 1)) opens += 1;
  let tags = 0;
  TAG.lastIndex = start;
  while (TAG.exec(xml)) tags += 1;
  if (tags !== opens) fail("FORMAT_INVALID");
}

// The parser drops attribute prefixes, so a second attribute of the same local name could be the one it reads.
function attribute(attributes, name) {
  const count = attributes.match(new RegExp(`(?:^|\\s)(?:[\\w.-]+:)?${name}\\s*=`, "g"))?.length ?? 0;
  if (count > 1) fail("FORMAT_INVALID");
  return xmlAttr(attributes, name);
}

// A relationship target as the parser resolves it: a leading "/" is dropped, anything else is under "xl/".
const partPath = (target) => (target.startsWith("/") ? target.slice(1) : "xl/" + target);

/**
 * Every sheet as the parser lists it (a non-empty name), in workbook order, with its part; hidden and very hidden sheets
 * are marked. Also the shared strings and styles parts the parser will load (the last relationship of each type, else
 * its default path).
 */
function workbookParts(files) {
  const rels = files.get("xl/_rels/workbook.xml.rels") ?? "";
  const workbook = files.get("xl/workbook.xml") ?? "";
  plainXml(rels);
  plainXml(workbook);
  const targets = new Map();
  const parts = { sharedStrings: "xl/sharedStrings.xml", styles: "xl/styles.xml" };
  for (const match of rels.matchAll(new RegExp(`<(?:[\\w.-]+:)?Relationship(?=[\\s/>])${ATTRIBUTES}>`, "g"))) {
    const id = attribute(match[1], "Id");
    const type = attribute(match[1], "Type") ?? "";
    const target = attribute(match[1], "Target");
    if (targets.has(id)) fail("FORMAT_INVALID");
    targets.set(id, WORKSHEET.test(type) ? target : null);
    for (const kind of ["sharedStrings", "styles"])
      if (target !== null && RELATIONSHIP_BASES.some((base) => type === base + kind)) parts[kind] = partPath(target);
  }
  const sheets = [];
  for (const match of workbook.matchAll(new RegExp(`<(?:[\\w.-]+:)?sheet(?=[\\s/>])${ATTRIBUTES}>`, "g"))) {
    const name = attribute(match[1], "name");
    const raw = /(?:^|\s)(?:[\w.-]+:)?name\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(match[1]);
    if (!(raw?.[1] || raw?.[2])) continue;
    const state = attribute(match[1], "state");
    const target = targets.get(attribute(match[1], "id"));
    sheets.push({ name: cleanText(name), hidden: state === "hidden" || state === "veryHidden", part: target ? partPath(target) : null });
  }
  return { sheets, ...parts };
}

/** A zip of stored (uncompressed) entries, for the parser: it holds only parts the preflight inflated and checked. */
function storedZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const label = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(label.length, 26);
    parts.push(local, label, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(label.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, label);
    offset += 30 + label.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

function cellRow(value) {
  if (!/^[1-9]\d{0,6}$/.test(value ?? "")) fail("FORMAT_INVALID");
  const row = Number(value);
  if (row > LAST_ROW) fail("FORMAT_INVALID");
  return row;
}

/**
 * One pass over the chosen sheet's XML, before the parser runs. Every row number stays within the format (the parser
 * fills gap rows up to any it sees), each cell's reference matches its row (the parser places a cell by its row, not
 * its reference), the highest value row and the widest value column stay within the limits (the parser keeps rows
 * down to the last value row and pads each to the widest value column). Formatted empty cells count for neither.
 * Returns the warnings as numbers, `((row * 256 + column) * 2 + error)` with a 0-based column, kept only where a data
 * row and a mapped column can be (every value sits inside the limits), so a sheet of formulas stays small.
 */
function scanSheet(xml) {
  // Fail closed: the parser must never read a sheet this scan did not see.
  if (!xml) fail("FORMAT_INVALID");
  plainXml(xml);
  // The parser starts over at each <sheetData>, so exactly one.
  const sheetData = /<(?:[\w.-]+:)?sheetData(?=[\s/>])/g;
  if (!sheetData.exec(xml) || sheetData.exec(xml)) fail("FORMAT_INVALID");
  const warnings = [];
  let position = 0;
  let row = null;
  let rowOpen = false;
  let cell = null;
  const closeRow = () => {
    if (cell) fail("FORMAT_INVALID");
    const number = row ?? position + 1;
    if (number <= position || number > LAST_ROW) fail("FORMAT_INVALID");
    position = number;
    row = null;
    rowOpen = false;
  };
  const closeCell = () => {
    const { number, column, value, formula, error } = cell;
    cell = null;
    if (value) {
      if (column > LIMITS.workbookColumns) fail("WORKBOOK_COLUMNS");
      if (number > LIMITS.workbookRowReach) fail("WORKBOOK_ROWS");
    }
    if ((error || (formula && !value)) && number <= LIMITS.workbookRowReach && column <= LIMITS.workbookColumns)
      warnings.push((number * 256 + column - 1) * 2 + (error ? 1 : 0));
  };
  for (const [, close, tag, attributes] of xml.matchAll(new RegExp(`<(\\/?)(?:[\\w.-]+:)?(row|c|v|is|f)(?=[\\s/>])${ATTRIBUTES}>`, "g"))) {
    const empty = attributes.endsWith("/");
    if (tag === "row") {
      if (close) {
        if (!rowOpen) fail("FORMAT_INVALID");
        closeRow();
        continue;
      }
      if (rowOpen) fail("FORMAT_INVALID");
      rowOpen = true;
      const r = attribute(attributes, "r");
      row = r === null ? null : cellRow(r);
      if (empty) closeRow();
    } else if (tag === "c") {
      if (close) {
        if (!cell) fail("FORMAT_INVALID");
        closeCell();
        continue;
      }
      if (!rowOpen || cell) fail("FORMAT_INVALID");
      const reference = /^([A-Z]{1,3})(\d+)$/.exec(attribute(attributes, "r") ?? "");
      if (!reference) fail("FORMAT_INVALID");
      let column = 0;
      for (const letter of reference[1]) column = column * 26 + letter.charCodeAt(0) - 64;
      const number = cellRow(reference[2]);
      if (column > LAST_COLUMN || (row !== null && number !== row)) fail("FORMAT_INVALID");
      row = number;
      cell = { number, column, value: false, formula: false, error: attribute(attributes, "t") === "e" };
      if (empty) closeCell();
    } else if (cell && !close) {
      if (tag === "f") cell.formula = true;
      else cell.value = true;
    }
  }
  if (rowOpen || cell) fail("FORMAT_INVALID");
  return warnings;
}

// A cell as the tester sees it: dates from their UTC fields so the machine's time zone never shifts them, rounded to
// the second (a serial time such as 13:45 converts to 13:44:59.999), whole numbers without a decimal point, Excel's
// escaped carriage return dropped (the parser leaves `_x000D_` in place).
function workbookText(value) {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return "";
    const iso = new Date(Math.round(value.getTime() / 1000) * 1000).toISOString();
    const time = iso.slice(11, 16);
    return iso.slice(0, 10) + (time === "00:00" ? "" : " " + time);
  }
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  return cleanText(String(value).replace(/_x000D_/g, "")).trim();
}

// The header match rule of core's `headerKey` (packages/core/src/workbook.ts); keep the two the same.
const headerKey = (value) => value.trim().toLowerCase().replace(/\s+/g, " ");

function workbookRequest(args) {
  if (!args.length) return null;
  const [sheet, headerRow, columns] = args;
  let keep;
  try {
    keep = JSON.parse(columns);
  } catch {
    fail("FORMAT_INVALID");
  }
  if (
    args.length !== 3 ||
    !/^[1-9]\d?$/.test(headerRow) ||
    Number(headerRow) > 50 ||
    (keep !== null && !(Array.isArray(keep) && keep.every((text) => typeof text === "string")))
  )
    fail("FORMAT_INVALID");
  return { sheet, headerRow: Number(headerRow), columns: keep };
}

// argv `[]`: the visible sheet names. argv `[sheet, headerRow, columnsJson]`: that sheet's header row, and when
// columnsJson is an array of header texts, the data rows' cells in the columns whose header matches one of them.
async function workbook(buffer, args) {
  const request = workbookRequest(args);
  if (!isZip(buffer)) fail("FORMAT_INVALID");
  let files = await preflightOffice(buffer, "xlsx", "workbook");
  const parts = workbookParts(files);
  const all = parts.sheets;
  const sheets = all.filter((sheet) => !sheet.hidden).map((sheet) => sheet.name);
  const result = { sheets, header: null, columns: [], rows: [], warnings: [] };
  if (!request) return result;
  // The parser is given the sheet's position, so a name it decodes differently cannot point it at another sheet.
  const index = all.findIndex((sheet) => !sheet.hidden && sheet.name === request.sheet);
  if (index === -1) fail("SHEET_MISSING");
  const part = all[index].part;
  const found = scanSheet(part ? files.get(part) : undefined);
  // The parser reads a zip of the parts the preflight inflated and checked, never the original bytes: an entry missing
  // from the central directory, or a local header that disagrees with it, cannot reach it.
  const names = new Set(["xl/workbook.xml", "xl/_rels/workbook.xml.rels", part, parts.sharedStrings, parts.styles]);
  const parsed = storedZip([...names].filter((name) => files.has(name)).map((name) => [name, Buffer.from(files.get(name), "utf8")]));
  // The preflight's strings go before the parse (no local holds them).
  files = null;
  const { readSheet } = await import("read-excel-file/node");
  const data = await readSheet(parsed, index + 1);
  const header = (data[request.headerRow - 1] ?? []).map(workbookText);
  while (header.length && !header[header.length - 1]) header.pop();
  result.header = header;
  let bytes = 0;
  const count = (texts) => {
    for (const text of texts) bytes += Buffer.byteLength(text, "utf8");
    if (bytes > LIMITS.workbookTextBytes) fail("WORKBOOK_TEXT");
  };
  count(sheets);
  count(header);
  const keys = new Set((request.columns ?? []).map(headerKey).filter(Boolean));
  result.columns = header.flatMap((text, column) => (text && keys.has(headerKey(text)) ? [column] : []));
  const kept = new Set(result.columns);
  // Warned cells read as empty whatever the parser returned for them.
  const warned = new Map();
  for (const code of found) {
    const at = code >> 1;
    if (kept.has(at % 256)) warned.set(at, code & 1 ? "cached-error" : "no-cached-value");
  }
  let dataRows = 0;
  for (let index = request.headerRow; index < data.length; index += 1) {
    const values = data[index];
    if (!values.some((value) => workbookText(value))) continue;
    dataRows += 1;
    if (dataRows > LIMITS.workbookRows) fail("WORKBOOK_ROWS");
    if (request.columns === null) continue;
    const row = index + 1;
    const cells = result.columns.map((column) => (warned.has(row * 256 + column) ? "" : workbookText(values[column])));
    count(cells);
    result.rows.push({ row, cells });
    for (const column of result.columns) {
      const code = warned.get(row * 256 + column);
      if (code) result.warnings.push({ row, column, code });
    }
  }
  return result;
}

async function parseCsv(buffer) {
  const { parse } = await import("csv/sync");
  try {
    const rows = parse(decodeUtf8(buffer), {
      bom: true,
      skip_empty_lines: true,
      relax_column_count: false,
      max_record_size: LIMITS.fieldCharacters * LIMITS.columns,
    });
    // Undo the ' that CSV export (csvSafe) puts before cells a spreadsheet would run as formulas.
    return normalizeTabularRows(
      rows.map((row) =>
        row.map((cell) =>
          /^'[\t\r\n ﻿]*[=+\-@]/u.test(cell) ? cell.slice(1) : cell,
        ),
      ),
    );
  } catch (error) {
    if (error instanceof ImportError) throw error;
    fail("TEMPLATE_INVALID");
  }
}

async function main() {
  // The parent passes only these; anything else (a credential) means it was started some other way.
  // Windows adds the profile variables (HOMEDRIVE, USERNAME, WINDIR, ...) to every new process itself.
  // Windows names ignore case and it spells some its own way (WINDIR for windir), so compare them folded
  // there. ASCII letters only: Unicode case mapping would let a name such as "USERPROFıLE" through.
  // Other platforms compare exactly.
  const fold = process.platform === "win32" ? (key) => key.replace(/[a-z]+/g, (s) => s.toUpperCase()) : (key) => key;
  const allowed = new Set([
    "PATH", "HOME", "TMPDIR", "SystemRoot", "windir", "TEMP", "TMP", "USERPROFILE",
    "HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "SYSTEMDRIVE", "USERDOMAIN", "USERNAME",
  ].map(fold));
  // macOS adds __CF_USER_TEXT_ENCODING to every new process itself; the parent never passes it and
  // the worker never reads it. Tolerated on darwin only, so other platforms keep the set above.
  if (process.platform === "darwin") allowed.add("__CF_USER_TEXT_ENCODING");
  if (Object.keys(process.env).some((key) => !allowed.has(fold(key))))
    fail("ENV_BLOCKED");
  const format = process.argv[2];
  if (!formats.has(format)) fail("FORMAT_INVALID");
  const buffer = await readInput(format === "workbook" ? LIMITS.workbookBytes : LIMITS.uploadBytes);
  let result;
  if (format === "workbook") result = await workbook(buffer, process.argv.slice(3));
  else if (format === "json")
    result = normalizeCases(parseLimitedJson(decodeUtf8(buffer)));
  else if (format === "csv") result = await parseCsv(buffer);
  else if (format === "xlsx") result = await parseXlsx(buffer);
  else if (format === "docx") result = await parseDocx(buffer);
  else if (format === "pdf-text") result = { text: await pdfText(buffer) };
  else if (format === "docx-text") result = { text: await docxText(buffer) };
  else if (format === "document-pdf") result = await documentPdf(buffer);
  else if (format === "document-docx") result = await documentDocx(buffer);
  else if (format === "document-md") result = documentMd(buffer);
  else if (format === "document-xlsx") result = await documentXlsx(buffer);
  else result = await parsePdf(buffer);
  process.stdout.write(JSON.stringify({ ok: true, result }));
}

try {
  await main();
} catch (error) {
  const code = error instanceof ImportError ? error.code : "PARSE_FAILED";
  process.stdout.write(
    JSON.stringify({
      ok: false,
      code,
      message: MESSAGES[code] ?? "The file could not be safely parsed.",
    }),
  );
  process.exitCode = 1;
}
