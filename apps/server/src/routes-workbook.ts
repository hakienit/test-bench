import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { readWorkbook, type WorkbookRequest, workbookConflictCopies } from "@test-bench/cases";
import {
  applyWorkbookPreview,
  checkWorkbookMapping,
  CONTROL,
  deleteWorkbookSource,
  getWorkbookSource,
  InputError,
  type PreviewRecord,
  previewWorkbook,
  setWorkbookMapping,
  setWorkbookPath,
  WorkbookError,
  workbookColumns,
} from "@test-bench/core";
import { type ApiContext, type Handler, query, Reply, type Route } from "./api.ts";
import { HttpError, readJson } from "./http.ts";
import { localOnly } from "./share.ts";

// Workbook source (TB-055a, ADR 0072; apply TB-055b, ADR 0073), local mode only: every handler answers 404 on a hosted
// instance before anything is read. The file is read by packages/cases (a private copy, the import worker); this file
// holds the routes, the one-read-or-apply-per-project lock and the in-memory preview. The apply route writes cases, but
// only through core (applyWorkbookPreview, one transaction) and never reads the file. No cell text is logged.

const ID = "([0-9a-f-]{36})";
const P = `^/api/v1/projects/${ID}/workbook`;

const running = new Set<string>();

/** One read or apply per project at a time: a worker of up to 256 MiB and a 25 MiB copy each. */
export async function workbookLocked<T>(projectId: string, work: () => Promise<T>): Promise<T> {
  if (running.has(projectId)) throw new HttpError(409, "workbook-busy");
  running.add(projectId);
  try {
    return await work();
  } finally {
    running.delete(projectId);
  }
}

const PREVIEW_MS = 30 * 60 * 1000;
const previews = new Map<string, { id: string; expiresAt: number; record: PreviewRecord }>();

const prune = (now: number) => {
  for (const [projectId, entry] of previews) if (entry.expiresAt <= now) previews.delete(projectId);
};

/** The project's one preview, replacing an older one; 30 minutes. Returns its id. */
export function storeWorkbookPreview(projectId: string, record: PreviewRecord, now = Date.now()): string {
  prune(now);
  const id = randomUUID();
  previews.set(projectId, { id, expiresAt: now + PREVIEW_MS, record });
  return id;
}

/** The preview of this project when `id` is still its current one; null otherwise (replaced, dropped or expired). */
export function findWorkbookPreview(projectId: string, id: string, now = Date.now()): PreviewRecord | null {
  prune(now);
  const entry = previews.get(projectId);
  return entry && entry.id === id ? entry.record : null;
}

export const dropWorkbookPreview = (projectId: string) => void previews.delete(projectId);

/** `WorkbookError` answers 400 `{ error, field, detail }`; `InputError` and the rest keep their usual answers. */
const workbook =
  (handler: Handler): Handler =>
  localOnly(async (c, params, request) => {
    try {
      return await handler(c, params, request);
    } catch (error) {
      if (error instanceof WorkbookError) return new Reply(400, { error: error.code, field: error.field, ...(error.detail === undefined ? {} : { detail: error.detail }) });
      throw error;
    }
  });

const state = (c: ApiContext, projectId: string) => ({ source: getWorkbookSource(c.db, projectId), filePicker: Boolean(c.pickWorkbook) });

/** A failed read is `field: "path"`; `sheet-missing` is the sheet's own, and `onSheet` renames it for the routes that ask for a sheet. */
async function readFile(c: ApiContext, path: string, request: WorkbookRequest | null, onSheet = "sheet-missing") {
  const result = await readWorkbook(path, request, { dataDir: c.dataDir });
  if (result.ok) return result;
  if (result.code === "sheet-missing") throw new WorkbookError("sheet", onSheet);
  throw new WorkbookError("path", result.code, result.detail);
}

const sourceOf = (c: ApiContext, projectId: string) => {
  const source = getWorkbookSource(c.db, projectId);
  if (!source) throw new WorkbookError("path", "workbook-not-set");
  return source;
};

/** `headerRow` as a query value: absent is 1; anything but a whole number from 1 to 50 is refused. */
function headerRowOf(value: string | null): number {
  if (value === null) return 1;
  const row = /^\d{1,2}$/.test(value) ? Number(value) : 0;
  if (row < 1 || row > 50) throw new InputError("headerRow", "invalid");
  return row;
}

const getState = workbook((c, [id]) => state(c, id!));

const putSource = workbook(async (c, [id], r) => {
  getWorkbookSource(c.db, id!);
  const body = await readJson(r);
  if (typeof body.path !== "string" || !body.path.trim()) throw new InputError("path", "required");
  const path = body.path.trim();
  return workbookLocked(id!, async () => {
    const { realPath, read } = await readFile(c, path, null);
    setWorkbookPath(c.db, id!, realPath);
    dropWorkbookPreview(id!);
    return { ...state(c, id!), sheets: read.sheets };
  });
});

const deleteSource = workbook((c, [id]) => {
  getWorkbookSource(c.db, id!);
  return workbookLocked(id!, async () => {
    deleteWorkbookSource(c.db, id!);
    dropWorkbookPreview(id!);
  });
});

const getHeaders = workbook((c, [id], r) => {
  sourceOf(c, id!);
  const q = query(r);
  const headerRow = headerRowOf(q.get("headerRow"));
  const sheet = q.get("sheet");
  // A name no sheet can have (Excel stops at 31 characters, other writers at 255) never reaches the worker's argument list.
  const impossible = sheet !== null && (sheet.length > 255 || CONTROL.test(sheet));
  return workbookLocked(id!, async () => {
    const { read } = await readFile(c, sourceOf(c, id!).path, sheet === null || impossible ? null : { sheet, headerRow, columns: null }, "sheet-invalid");
    if (impossible) throw new WorkbookError("sheet", "sheet-invalid");
    return { sheets: read.sheets, headers: read.header };
  });
});

const putMapping = workbook(async (c, [id], r) => {
  sourceOf(c, id!);
  const value = checkWorkbookMapping(await readJson(r));
  return workbookLocked(id!, async () => {
    await readFile(c, sourceOf(c, id!).path, { sheet: value.sheet, headerRow: value.headerRow, columns: null }, "sheet-invalid");
    setWorkbookMapping(c.db, id!, value);
    dropWorkbookPreview(id!);
    return state(c, id!);
  });
});

const postPreview = workbook((c, [id]) => {
  const stored = sourceOf(c, id!);
  if (!stored.sheet) throw new WorkbookError("mapping", "mapping-incomplete", "key");
  return workbookLocked(id!, async () => {
    // Read again inside the lock: a path or mapping saved while this request waited is the one to use.
    const source = sourceOf(c, id!);
    if (!source.sheet) throw new WorkbookError("mapping", "mapping-incomplete", "key");
    const { read, realPath, modifiedAt } = await readFile(c, source.path, { sheet: source.sheet, headerRow: source.headerRow, columns: workbookColumns(source) });
    const preview = previewWorkbook(c.db, id!, source, read);
    // Names and times of sibling files only (TB-055b, criteria 55, 56); never fails the check.
    const conflictCopies = await workbookConflictCopies(realPath);
    return { previewId: storeWorkbookPreview(id!, preview.record), sheet: preview.sheet, counts: preview.counts, rows: preview.rows, modifiedAt, conflictCopies };
  });
});

/** Writes the rows of the project's current preview (TB-055b). The id is consumed before any write: a double submit finds nothing (criterion 43). */
const postApply = workbook(async (c, [id], r) => {
  getWorkbookSource(c.db, id!);
  const body = await readJson(r);
  if (typeof body.previewId !== "string" || !body.previewId || body.previewId.length > 64) throw new InputError("previewId", "required");
  const previewId = body.previewId;
  return workbookLocked(id!, async () => {
    const source = getWorkbookSource(c.db, id!);
    const record = source && findWorkbookPreview(id!, previewId);
    if (!source || !record) throw new HttpError(404, "preview-missing");
    dropWorkbookPreview(id!);
    return applyWorkbookPreview(c.db, id!, record, source.fileName);
  });
});

/** The desktop shell's open-file dialog, starting in the stored workbook's folder; null when cancelled. Changes no setting. */
const pickWorkbook = localOnly(async (c, [id]) => {
  const source = getWorkbookSource(c.db, id!);
  if (!c.pickWorkbook) throw new HttpError(404, "not-found");
  return { path: await c.pickWorkbook(source ? dirname(source.path) : null) };
});

export const workbookRoutes: Route[] = [
  ["GET", new RegExp(`${P}$`), getState],
  ["PUT", new RegExp(`${P}$`), putSource],
  ["DELETE", new RegExp(`${P}$`), deleteSource, 204],
  ["GET", new RegExp(`${P}/headers$`), getHeaders],
  ["PUT", new RegExp(`${P}/mapping$`), putMapping],
  ["POST", new RegExp(`${P}/preview$`), postPreview],
  ["POST", new RegExp(`${P}/apply$`), postApply],
  ["POST", new RegExp(`${P}/picker$`), pickWorkbook],
];
