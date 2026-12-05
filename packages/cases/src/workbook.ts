// Workbook source reader (TB-055, ADR 0072): checks a user-chosen .xlsx path, copies the file into a private
// temporary folder from a read-only handle, and hands the copy to the import worker's workbook mode. The original is
// never opened for writing and nothing is created beside it; the copy is removed on every path.
import { constants } from "node:fs";
import type { Stats } from "node:fs";
import { type FileHandle, lstat, mkdtemp, open, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, isAbsolute, join, sep } from "node:path";
import { LIMITS } from "../import/case-model.mjs";
import { runSandboxed, sandboxDeadlineMs } from "../import/worker-process.mjs";

export type WorkbookCode =
  | "workbook-invalid"
  | "workbook-format"
  | "workbook-unavailable"
  | "workbook-active-content"
  | "workbook-too-large"
  | "workbook-timeout"
  | "sheet-missing";
export type WorkbookLimit = "rows" | "columns" | "bytes" | "archive";
export interface WorkbookRequest {
  sheet: string;
  headerRow: number;
  /** Header texts whose columns are read (matched trimmed, ignoring case); null reads the header row only. */
  columns: string[] | null;
}
export interface WorkbookWarning {
  row: number;
  /** 0-based sheet column, as in `columns`. */
  column: number;
  code: "no-cached-value" | "cached-error";
}
export interface WorkbookRead {
  /** Visible sheet names in workbook order. */
  sheets: string[];
  /** The header row's texts up to its last non-blank cell; null without a request. */
  header: string[] | null;
  /** 0-based indexes of the header cells that match a requested text, in sheet order. */
  columns: number[];
  /** Data rows (any non-blank cell below the header row): sheet row number and the texts of `columns`. */
  rows: Array<{ row: number; cells: string[] }>;
  warnings: WorkbookWarning[];
}
export type WorkbookResult =
  | { ok: true; realPath: string; fileName: string; read: WorkbookRead }
  | { ok: false; code: WorkbookCode; detail?: WorkbookLimit };

const PATH_MAX = 1024;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const CHUNK = 1024 * 1024;
const LATE = Symbol("late");
// The data directory rule of the server's `within` (local-clone.ts): case folded except on Linux.
const folded = (path: string) => (process.platform === "linux" ? path : path.toLowerCase());
const within = (path: string, folder: string) => folded(path) === folded(folder) || folded(path).startsWith(folded(folder) + sep);
// Real paths whose open or read of the original outlived its deadline and still holds a thread: a new read of the same
// file answers workbook-timeout at once instead of blocking another thread. Cleared when the pending call settles.
const stuck = new Set<string>();

const WORKER_CODES = new Map<string, [WorkbookCode, WorkbookLimit?]>([
  ["UPLOAD_TOO_LARGE", ["workbook-too-large", "bytes"]],
  ["ZIP_ENTRY_COUNT", ["workbook-too-large", "archive"]],
  ["ZIP_EXPANDED_SIZE", ["workbook-too-large", "archive"]],
  ["ZIP_RATIO", ["workbook-too-large", "archive"]],
  ["WORKBOOK_TEXT", ["workbook-too-large", "archive"]],
  ["CANONICAL_SIZE", ["workbook-too-large", "archive"]],
  ["WORKBOOK_ROWS", ["workbook-too-large", "rows"]],
  ["WORKBOOK_COLUMNS", ["workbook-too-large", "columns"]],
  ["XLSX_ACTIVE_CONTENT", ["workbook-active-content"]],
  ["TIMEOUT", ["workbook-timeout"]],
  ["SHEET_MISSING", ["sheet-missing"]],
]);

const refuse = (code: WorkbookCode, detail?: WorkbookLimit): WorkbookResult => (detail ? { ok: false, code, detail } : { ok: false, code });

// ponytail: Node cannot cancel a blocked open or read (an online-only file still downloading), so the read answers
// workbook-timeout at the deadline and the original's handle closes when the pending call returns. Use a cancellable
// read if Node gets one.
function beforeDeadline<T>(work: Promise<T>, deadline: number): Promise<T | typeof LATE> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<typeof LATE>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, deadline - Date.now()), LATE);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/**
 * Reads a workbook source. `request` null lists the visible sheets only (bytes and archive limits); otherwise the chosen
 * sheet is read too (rows, reach and columns limits). One budget (`deadlineMs`, at least 15 s by default) covers the copy
 * and the worker. The first failing check answers, in this order: path shape, extension, lstat, link, regular file,
 * data directory, open, size, copy, worker.
 */
export async function readWorkbook(path: string, request: WorkbookRequest | null, options: { dataDir: string; deadlineMs?: number }): Promise<WorkbookResult> {
  if (typeof path !== "string" || path.length > PATH_MAX || CONTROL.test(path) || !isAbsolute(path)) return refuse("workbook-invalid");
  if (extname(path).toLowerCase() !== ".xlsx") return refuse("workbook-format");
  const info = await lstat(path).catch(() => null);
  if (!info) return refuse("workbook-unavailable");
  if (info.isSymbolicLink()) return refuse("workbook-invalid");
  if (!info.isFile()) return refuse("workbook-unavailable");
  const realPath = await realpath(path).catch(() => null);
  if (!realPath) return refuse("workbook-unavailable");
  const dataDir = await realpath(options.dataDir);
  if (within(realPath, dataDir)) return refuse("workbook-invalid");
  const key = folded(realPath);
  if (stuck.has(key)) return refuse("workbook-timeout");

  const deadline = Date.now() + (options.deadlineMs ?? Math.max(LIMITS.workbookDeadlineMs!, sandboxDeadlineMs()));
  const opening = open(realPath, READ_FLAGS);
  let handle: FileHandle | typeof LATE;
  try {
    handle = await beforeDeadline(opening, deadline);
  } catch (error) {
    return refuse((error as NodeJS.ErrnoException).code === "ELOOP" ? "workbook-invalid" : "workbook-unavailable");
  }
  if (handle === LATE) {
    stuck.add(key);
    opening
      .then((late) => late.close())
      .catch(() => {})
      .finally(() => stuck.delete(key));
    return refuse("workbook-timeout");
  }
  let folder: string | undefined;
  try {
    const copy = await copyOriginal(handle, info, deadline, () => stuck.add(key), () => stuck.delete(key), async () => (folder = await mkdtemp(join(tmpdir(), "tb-workbook-"))));
    if (!Buffer.isBuffer(copy)) return copy;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return refuse("workbook-timeout");
    // A NUL cannot pass through argv; no visible sheet name holds a control character, so the worker answers SHEET_MISSING.
    const argv = request ? ["workbook", String(request.sheet).replaceAll("\0", "\u0001"), String(request.headerRow), JSON.stringify(request.columns)] : ["workbook"];
    let run: Record<string, unknown>;
    try {
      run = await runSandboxed("import-worker.mjs", argv, copy, { timeoutMs: remaining, maxOutputBytes: LIMITS.workbookOutputBytes! });
    } catch {
      return refuse("workbook-format");
    }
    if (run.ok !== true) {
      const [code, detail] = WORKER_CODES.get(String(run.code)) ?? ["workbook-format"];
      return refuse(code, detail);
    }
    return { ok: true, realPath, fileName: basename(realPath), read: run.result as WorkbookRead };
  } finally {
    if (folder) await rm(folder, { recursive: true, force: true });
  }
}

/**
 * Copies the open original into `copy.xlsx` in the folder `makeFolder` creates (mode 0600, never overwriting), at most
 * the byte limit + 1, then reads the copy back. The original's handle is closed here; a read still pending at the
 * deadline closes it when it returns, and the path is held (`hold`) until then (`release`).
 */
async function copyOriginal(
  handle: FileHandle,
  checked: Stats,
  deadline: number,
  hold: () => void,
  release: () => void,
  makeFolder: () => Promise<string>,
): Promise<Buffer | WorkbookResult> {
  let pending: Promise<unknown> | null = null;
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) return refuse("workbook-unavailable");
    // The file opened is the file checked: a swap between the lstat and the open is refused. Windows reports no
    // reliable inode through Node, so the check runs elsewhere only.
    if (process.platform !== "win32" && (opened.dev !== checked.dev || opened.ino !== checked.ino)) return refuse("workbook-invalid");
    if (opened.size > LIMITS.workbookBytes!) return refuse("workbook-too-large", "bytes");
    const target = join(await makeFolder(), "copy.xlsx");
    const out = await open(target, "wx", 0o600);
    let total = 0;
    try {
      const buffer = Buffer.alloc(CHUNK);
      for (;;) {
        if (Date.now() >= deadline) return refuse("workbook-timeout");
        const reading = handle.read(buffer, 0, Math.min(CHUNK, LIMITS.workbookBytes! + 1 - total), total);
        const read = await beforeDeadline(reading, deadline);
        if (read === LATE) {
          pending = reading;
          hold();
          return refuse("workbook-timeout");
        }
        if (!read.bytesRead) break;
        total += read.bytesRead;
        if (total > LIMITS.workbookBytes!) return refuse("workbook-too-large", "bytes");
        await out.write(buffer, 0, read.bytesRead);
      }
    } finally {
      await out.close();
    }
    // A size change during the copy means the file is being written (saved in Excel, synced): try again later.
    if (total !== opened.size) return refuse("workbook-unavailable");
    return await readFile(target);
  } catch {
    return refuse("workbook-unavailable");
  } finally {
    // A read still pending at the deadline: the handle closes, and the path is released, once it returns.
    if (pending)
      pending
        .catch(() => {})
        .then(() => handle.close())
        .catch(() => {})
        .finally(release);
    else await handle.close().catch(() => {});
  }
}
