export type DocumentFormat = "pdf" | "docx" | "md" | "xlsx";
/** A paragraph or line of a document; `level` is a heading level (1 = top), null for body text. */
export interface DocumentBlock {
  text: string;
  level: number | null;
  page: number | null;
}
/** A visible sheet: its header (first shown row) and shown data rows with their sheet row number. */
export interface DocumentSheet {
  name: string;
  header: string[];
  rows: Array<{ row: number; cells: string[] }>;
}
/** The ID and text columns chosen for a sheet; 0-based column indexes. */
export interface SheetColumns {
  name: string;
  idColumn: number | null;
  textColumns: number[];
}
export type CandidateError = "invalid-key" | "duplicate" | "taken" | "text-too-long";
export interface DocumentCandidate {
  index: number;
  key: string;
  ownKey: boolean;
  title: string;
  anchor: string;
  section: string | null;
  page: number | null;
  text: string;
  textLength: number;
  error: CandidateError | null;
}
export const DOCUMENT_TEXT_MAX: number;
export function cleanText(value: unknown): string;
export function decodeXml(value: string): string;
export function xmlAttr(attributes: string, name: string): string | null;
export function docxBlocks(documentXml: string, stylesXml?: string): { blocks: DocumentBlock[]; hiddenRuns: number; images: number };
export function markdownBlocks(source: string): { blocks: DocumentBlock[]; hiddenRuns: number; images: number };
export function pdfHeadingLevel(line: string): number | null;
export function documentFormat(name: string): DocumentFormat | null;
export function defaultPrefix(name: string): string;
export function blockCandidates(blocks: DocumentBlock[], format: DocumentFormat, prefix: string): DocumentCandidate[];
export function defaultColumns(sheet: DocumentSheet): { idColumn: number | null; textColumns: number[] };
export function xlsxCandidates(sheets: DocumentSheet[], columns: SheetColumns[] | null, prefix: string): DocumentCandidate[];
export function validateCandidates(candidates: DocumentCandidate[], taken?: Iterable<string>): DocumentCandidate[];
