import { createHash, randomUUID } from "node:crypto";
import { instructionLike } from "@test-bench/agent";
import {
  blockCandidates,
  type DocumentBlock,
  type DocumentCandidate,
  type DocumentFormat,
  type DocumentSheet,
  type DocumentExtract,
  documentFormat,
  type SheetColumns,
  validateCandidates,
  xlsxCandidates,
} from "@test-bench/cases";
import { ConflictError, CONTROL, createDocument, type Db, documentExists, getProject, InputError, listRequirements, NotFoundError, text } from "@test-bench/core";
import { HttpError } from "./http.ts";

/**
 * Document intake (TB-058, ADR 0039): the worker's result waits here, in memory only, until the person confirms it. A
 * preview is bound to its project and, on hosted instances, to its account; it expires after 30 minutes. An account keeps
 * at most 5 (its own oldest dropped; local mode is one account) and the server at most 100: a full store refuses the
 * upload rather than drop another account's preview. A restart loses them: the person uploads again.
 */

const EXPIRY_MS = 30 * 60 * 1000;
const MAX_PER_ACCOUNT = 5;
const MAX_PREVIEWS = 100;
const PREFIX = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,39}$/;

interface Preview {
  id: string;
  projectId: string;
  accountId: string | undefined;
  name: string;
  format: DocumentFormat;
  size: number;
  sha256: string;
  expiresAt: number;
  pages: number | null;
  hiddenRuns: number;
  images: number;
  prefix: string;
  /** PDF, DOCX, MD: the blocks the candidates are rebuilt from with another prefix. */
  blocks: DocumentBlock[] | null;
  /** XLSX: the sheets and the chosen ID and text columns. */
  sheets: DocumentSheet[] | null;
  columns: SheetColumns[] | null;
}

const previews = new Map<string, Preview>();

function prune(now: number) {
  for (const [id, preview] of previews) if (preview.expiresAt <= now) previews.delete(id);
}

/** The account's previews, oldest first (a Map keeps insertion order). */
const own = (accountId: string | undefined) => [...previews.values()].filter((preview) => preview.accountId === accountId);

/**
 * Refuses an upload with 429 `too-many-previews` when the store is full and the account has none of its own to drop.
 * Called before the worker runs and again when its result is kept, since other uploads may fill the store meanwhile.
 */
export function checkPreviewRoom(accountId: string | undefined) {
  prune(Date.now());
  if (previews.size >= MAX_PREVIEWS && own(accountId).length < MAX_PER_ACCOUNT) throw new HttpError(429, "too-many-previews");
}

/** The base name of an uploaded file, 1-200 characters, with a document extension (decision 8). */
export function uploadName(value: string | null): string {
  let name: string;
  try {
    name = text((value ?? "").split(/[\\/]/).pop(), "name", 200);
  } catch {
    throw new InputError("name", "invalid");
  }
  if (!documentFormat(name)) throw new HttpError(400, "FORMAT_INVALID");
  return name;
}

/** The candidates of the stored result with the preview's prefix and columns, checked against the project's keys. */
function candidatesOf(db: Db, preview: Preview): DocumentCandidate[] {
  return validateCandidates(build(preview), projectKeys(db, preview.projectId));
}

const build = (preview: Preview) =>
  preview.sheets ? xlsxCandidates(preview.sheets, preview.columns, preview.prefix) : blockCandidates(preview.blocks ?? [], preview.format, preview.prefix);

const projectKeys = (db: Db, projectId: string) => listRequirements(db, projectId).map((item) => item.key);

function view(db: Db, preview: Preview) {
  const candidates = candidatesOf(db, preview);
  return {
    previewId: preview.id,
    document: {
      name: preview.name,
      format: preview.format,
      size: preview.size,
      pages: preview.pages,
      hiddenRuns: preview.hiddenRuns,
      images: preview.images,
      instructionLike: candidates.some((item) => instructionLike(item.title) || instructionLike(item.text)),
      exists: documentExists(db, preview.projectId, preview.name),
    },
    prefix: preview.prefix,
    sheets:
      preview.sheets?.map((sheet) => {
        const chosen = preview.columns!.find((item) => item.name === sheet.name)!;
        return { name: sheet.name, header: sheet.header, rows: sheet.rows.length, idColumn: chosen.idColumn, textColumns: chosen.textColumns };
      }) ?? null,
    // The text stays on the server until confirm; the preview shows its length.
    candidates: candidates.map(({ text: _text, ...item }) => item),
    expiresAt: new Date(preview.expiresAt).toISOString(),
  };
}

/** Another project's, another account's, an expired or unknown preview all answer 404. */
function find(projectId: string, accountId: string | undefined, id: string): Preview {
  prune(Date.now());
  const preview = previews.get(id);
  if (!preview || preview.projectId !== projectId || preview.accountId !== accountId) throw new NotFoundError("preview");
  return preview;
}

/** Keeps the worker's result of an upload as a new preview. */
export function addPreview(db: Db, projectId: string, accountId: string | undefined, name: string, buffer: Buffer, result: DocumentExtract) {
  getProject(db, projectId); // the project may have gone while the worker ran
  checkPreviewRoom(accountId);
  const now = Date.now();
  // Only the account's own oldest go, which also frees a slot when the store is full.
  for (const preview of own(accountId).slice(0, -(MAX_PER_ACCOUNT - 1))) previews.delete(preview.id);
  const preview: Preview = {
    id: randomUUID(),
    projectId,
    accountId,
    name,
    format: result.format,
    size: buffer.length,
    sha256: createHash("sha256").update(buffer).digest("hex"),
    expiresAt: now + EXPIRY_MS,
    pages: result.pages,
    hiddenRuns: result.hiddenRuns,
    images: result.images,
    prefix: result.prefix,
    blocks: result.blocks,
    sheets: result.sheets,
    columns: result.columns,
  };
  previews.set(preview.id, preview);
  return view(db, preview);
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A new key prefix and, for XLSX, other ID and text columns; the candidates are rebuilt from the stored result. */
export function updatePreview(db: Db, projectId: string, accountId: string | undefined, id: string, body: Record<string, unknown>) {
  getProject(db, projectId);
  const preview = find(projectId, accountId, id);
  let prefix = preview.prefix;
  if (body.prefix !== undefined) {
    if (typeof body.prefix !== "string" || !PREFIX.test(body.prefix)) throw new InputError("prefix", "invalid");
    prefix = body.prefix;
  }
  let columns = preview.columns;
  if (body.sheets !== undefined) {
    const sheets = preview.sheets;
    if (!sheets || !Array.isArray(body.sheets)) throw new InputError("sheets", "invalid");
    const chosen = new Map<string, SheetColumns>();
    for (const item of body.sheets as unknown[]) {
      const sheet = isRecord(item) ? sheets.find((candidate) => candidate.name === item.name) : undefined;
      if (!sheet || chosen.has(sheet.name)) throw new InputError("sheets", "invalid");
      const column = (value: unknown) => Number.isInteger(value) && (value as number) >= 0 && (value as number) < sheet.header.length;
      const { idColumn, textColumns } = item as Record<string, unknown>;
      if (!(idColumn === null || column(idColumn))) throw new InputError("sheets", "invalid");
      if (!Array.isArray(textColumns) || textColumns.length < 1 || textColumns.length > 64 || !textColumns.every(column)) throw new InputError("sheets", "invalid");
      if (new Set(textColumns).size !== textColumns.length || textColumns.includes(idColumn)) throw new InputError("sheets", "invalid");
      chosen.set(sheet.name, { name: sheet.name, idColumn: idColumn as number | null, textColumns: textColumns as number[] });
    }
    columns = preview.columns!.map((item) => chosen.get(item.name) ?? item);
  }
  // Applied only after every check, so a refused body leaves the preview as it was.
  preview.prefix = prefix;
  preview.columns = columns;
  return view(db, preview);
}

/** Per-row overrides `{ "<index>": value }` of the candidates; anything else is `invalid` on the field. */
function overrides(value: unknown, field: string, count: number): Map<number, string> {
  if (value === undefined) return new Map();
  if (!isRecord(value)) throw new InputError(field, "invalid");
  return new Map(
    Object.entries(value).map(([index, item]) => {
      if (!/^\d{1,6}$/.test(index) || Number(index) >= count || typeof item !== "string") throw new InputError(field, "invalid");
      return [Number(index), item.trim()] as const;
    }),
  );
}

/** Writes the preview, with per-row key and title overrides, as a document and its requirements; drops the preview. */
export function confirmPreview(db: Db, projectId: string, accountId: string | undefined, id: string, body: Record<string, unknown>) {
  getProject(db, projectId);
  const preview = find(projectId, accountId, id);
  // 058a keeps one document per name; 058d turns a second upload into a version.
  if (documentExists(db, projectId, preview.name)) throw new ConflictError("document-exists");
  const built = build(preview);
  const keys = overrides(body.keys, "keys", built.length);
  const titles = overrides(body.titles, "titles", built.length);
  for (const title of titles.values()) if (!title || title.length > 300 || CONTROL.test(title)) throw new InputError("titles", "invalid");
  const rows = validateCandidates(
    built.map((item) => ({ ...item, key: keys.get(item.index) ?? item.key, title: titles.get(item.index) ?? item.title })),
    projectKeys(db, projectId),
  );
  const failed = rows.find((item) => item.error !== null);
  if (failed) throw new InputError("rows", failed.error!);
  // createDocument checks the rows again inside its transaction, so a key taken meanwhile still answers `taken`.
  const document = createDocument(db, projectId, {
    name: preview.name,
    format: preview.format,
    sha256: preview.sha256,
    size: preview.size,
    prefix: preview.prefix,
    rows: rows.map(({ key, title, anchor, text }) => ({ key, title, anchor, text })),
  });
  previews.delete(preview.id);
  return { document, created: rows.length };
}
