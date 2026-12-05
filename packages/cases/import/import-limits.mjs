import { ImportError, LIMITS } from "./case-model.mjs";

function reject(code) {
  throw new ImportError(code);
}

export function assertUploadBytes(bytes, max = LIMITS.uploadBytes) {
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > max)
    reject("UPLOAD_TOO_LARGE");
}

export function assertRowCount(dataRows) {
  if (!Number.isSafeInteger(dataRows) || dataRows < 0 || dataRows > LIMITS.rows)
    reject("ROW_COUNT");
}

export function assertColumnCount(columns) {
  if (!Number.isSafeInteger(columns) || columns < 0 || columns > LIMITS.columns)
    reject("COLUMN_COUNT");
}

export function assertZipEntryCount(entries) {
  if (
    !Number.isSafeInteger(entries) ||
    entries < 0 ||
    entries > LIMITS.zipEntries
  )
    reject("ZIP_ENTRY_COUNT");
}

export function assertExpandedBytes(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > LIMITS.expandedBytes)
    reject("ZIP_EXPANDED_SIZE");
}

export function assertCompressionRatio(expandedBytes, compressedBytes) {
  const ratio = expandedBytes / Math.max(compressedBytes, 1);
  if (!Number.isFinite(ratio) || ratio > LIMITS.zipRatio) reject("ZIP_RATIO");
}

export function assertDocumentTextBytes(bytes, code) {
  if (
    !Number.isSafeInteger(bytes) ||
    bytes < 0 ||
    bytes > LIMITS.documentTextBytes
  )
    reject(code);
}

export function assertDocumentStructure(paragraphs, tableRows, max = LIMITS.docxParagraphsAndRows) {
  if (
    !Number.isSafeInteger(paragraphs) ||
    !Number.isSafeInteger(tableRows) ||
    paragraphs < 0 ||
    tableRows < 0 ||
    paragraphs + tableRows > max
  )
    reject("DOCX_STRUCTURE");
}

export function assertPdfPages(pages, max = LIMITS.pdfPages) {
  if (!Number.isSafeInteger(pages) || pages < 0 || pages > max)
    reject("PDF_PAGES");
}

export function assertSheetCount(sheets) {
  if (!Number.isSafeInteger(sheets) || sheets < 0 || sheets > LIMITS.documentSheets)
    reject("SHEET_COUNT");
}
