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
  assertUploadBytes,
  assertZipEntryCount,
} from "./import-limits.mjs";
import "./network-guard.mjs";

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
  PDF_PAGES: "PDF exceeds the 20-page limit.",
  PDF_ACTIVE_CONTENT: "PDF JavaScript and embedded files are not allowed.",
  PDF_SCAN: "Scanned PDFs without selectable text are not supported.",
  PDF_INVALID:
    "PDF could not be parsed. Encrypted files and password prompts are unsupported.",
  TIMEOUT: "Import exceeded the 5-second processing limit.",
};

const formats = new Set(["json", "csv", "xlsx", "pdf", "docx", "pdf-text", "docx-text"]);

function fail(code) {
  throw new ImportError(code);
}

async function readInput() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    assertUploadBytes(size);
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

async function preflightOffice(buffer, kind) {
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
    const counter = { entries: 0, expanded: 0, compressed: 0 };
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
      if (
        lower.endsWith("/vbaproject.bin") ||
        lower.includes("/externallinks/") ||
        (kind === "docx" &&
          (lower.includes("/embeddings/") ||
            lower.includes("/activex/") ||
            lower.includes("altchunk")))
      )
        fail(kind === "xlsx" ? "XLSX_ACTIVE_CONTENT" : "DOCX_EXTERNAL_CONTENT");
      const isXml = lower.endsWith(".xml") || lower.endsWith(".rels");
      const keep =
        isXml &&
        (name === "[Content_Types].xml" ||
          name === "xl/workbook.xml" ||
          name.startsWith("xl/worksheets/") ||
          name.startsWith("xl/_rels/") ||
          name === "word/document.xml" ||
          name.startsWith("word/_rels/"));
      const storedXml = isXml && keep;
      let xml = "";
      if (name.endsWith("/")) {
        if (entry.uncompressedSize !== 0) fail("ZIP_INVALID");
      } else {
        xml = await readZipEntry(zip, entry, counter, isXml);
      }
      if (isXml && /<!DOCTYPE|<!ENTITY/i.test(xml)) fail("ZIP_INVALID");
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
        // Cell formulas live in sheetData; <xm:f> in extLst (dropdown lists, conditional formats) is not a cell formula.
        const sheetData = /<((?:\w+:)?)sheetData\b[\s\S]*?<\/\1sheetData>/.exec(xml)?.[0] ?? "";
        if (/<(?:\w+:)?f(?:\s|\/|>)/i.test(sheetData)) fail("XLSX_ACTIVE_CONTENT");
        const rowTags = xml.match(/<(?:\w+:)?row(?:\s[^>]*)?\/?>/gi) ?? [];
        assertRowCount(Math.max(0, rowTags.length - 1));
        for (const row of xml.matchAll(
          /<(?:\w+:)?row(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?row>/gi,
        )) {
          const cells = row[1].match(/<(?:\w+:)?c(?:\s|\/|>)/gi) ?? [];
          assertColumnCount(cells.length);
        }
        for (const cell of xml.matchAll(/<(?:\w+:)?c(?:\s[^>]*)?\/?>/g)) {
          const reference = /\br=["']([A-Z]+)\d+["']/.exec(cell[0]);
          if (!reference) fail("XLSX_TEMPLATE");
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
    if (kind === "xlsx") {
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
      if (!document) fail("DOCX_EXTERNAL_CONTENT");
      const paragraphs = document.match(/<w:p(?:\s|\/|>)/g) ?? [];
      const rows = document.match(/<w:tr(?:\s|\/|>)/g) ?? [];
      assertDocumentStructure(paragraphs.length, rows.length);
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
  // pdfjs builds one DOMMatrix at load time for rendering, which text extraction never
  // uses; the sandbox blocks the native canvas addon that would otherwise supply it.
  globalThis.DOMMatrix ??= class DOMMatrix {};
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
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
    const document = await loadingTask.promise;
    try {
      assertPdfPages(document.numPages);
      const scripts = await document.getJavaScript?.();
      const attachments = await document.getAttachments?.();
      if (
        (scripts?.length ?? 0) > 0 ||
        Object.keys(attachments ?? {}).length > 0
      )
        fail("PDF_ACTIVE_CONTENT");
      let text = "";
      for (
        let pageNumber = 1;
        pageNumber <= document.numPages;
        pageNumber += 1
      ) {
        const page = await document.getPage(pageNumber);
        const content = await page.getTextContent();
        text +=
          content.items
            .map((item) => ("str" in item ? item.str : ""))
            .join(" ") + "\n";
        assertDocumentTextBytes(Buffer.byteLength(text, "utf8"), "PDF_SIZE");
      }
      if (!text.trim()) fail("PDF_SCAN");
      return text;
    } finally {
      await document.destroy();
    }
  } catch (error) {
    if (error instanceof ImportError) throw error;
    if (error?.name === "PasswordException") fail("PDF_ENCRYPTED");
    fail("PDF_INVALID");
  } finally {
    await loadingTask?.destroy?.();
  }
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
  const buffer = await readInput();
  let result;
  if (format === "json")
    result = normalizeCases(parseLimitedJson(decodeUtf8(buffer)));
  else if (format === "csv") result = await parseCsv(buffer);
  else if (format === "xlsx") result = await parseXlsx(buffer);
  else if (format === "docx") result = await parseDocx(buffer);
  else if (format === "pdf-text") result = { text: await pdfText(buffer) };
  else if (format === "docx-text") result = { text: await docxText(buffer) };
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
