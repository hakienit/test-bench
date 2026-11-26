// The run's secrets out of its own files before they are stored or served (TB-069). Playwright writes the failing message
// and the recorded actions, as typed, into `error-context.md` and the entries of `trace.zip`; the redactor the run's logs
// went through runs over them. Pictures, videos, PDFs and nested zips are left as they are. The work runs in a worker
// thread with a time limit per file and per run (`evidenceRedaction`), so the server's event loop never waits for it.
import { randomUUID } from "node:crypto";
import { open, rename, unlink } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import { crc32, deflateRaw, inflateRaw } from "node:zlib";
import { sniffType } from "@test-bench/core";
import { readContained, redactor, redactStrings } from "@test-bench/runners";

const MiB = 1024 * 1024;
/** Inflated bytes of one zip entry or one file read at most; a larger one is refused (`size`). */
export const ENTRY_MAX = 64 * MiB;
/** Inflated bytes of one zip, entries that share their data counted each time (a zip bomb); past it the zip is refused. */
export const TOTAL_MAX = 256 * MiB;
/** A JSON line that holds a value is parsed to redact its strings; a longer one is refused (the parse would need gigabytes of heap). */
export const LINE_MAX = 16 * MiB;
/** What one run may have redacted: inflated bytes read and files; past either, the file is refused (`size`). */
export const RUN_BUDGET = { bytes: 1024 * MiB, files: 1000 };
/** Time one file and one run's files may take in the worker; past it the worker is stopped and the file refused (`size`). */
export const TIME_LIMITS = { fileMs: 60_000, runMs: 300_000 };
/**
 * The worker's heap; past it the worker ends and the file is refused (`unreadable`). Buffers are outside it. A 16 MiB
 * JSON line of the shortest strings and a 64 MiB text of empty lines fit (artifacts-redact.test.ts).
 */
const WORKER_HEAP_MB = 768;
const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;

type Redact = (text: string) => string;
export type Refused = "size" | "unreadable";

/** One run's redactors: `text` for UTF-8 text, `bytes` for a latin1 view of other content; and what is left of its budget. */
export interface Redactors {
  text: Redact;
  bytes: Redact;
  budget: { bytes: number; files: number };
}

/** The redactors of a run with these secret values, and a fresh budget. */
export function evidenceRedactors(values: string[]): Redactors {
  // In bytes that are not UTF-8 text, a value with other than ASCII characters is found by its UTF-8 bytes.
  const views = values.filter((value) => /[^\x00-\x7f]/.test(value)).map((value) => Buffer.from(value).toString("latin1"));
  return { text: redactor(values), bytes: redactor([...values, ...views]), budget: { ...RUN_BUDGET } };
}

const refuse = (reason: Refused) => new Error(reason);

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** The bytes as text when they are UTF-8 without NUL; null otherwise. */
function asText(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  try {
    return UTF8.decode(bytes);
  } catch {
    return null;
  }
}

/**
 * A line that holds a value and parses as JSON, with each string and key redacted, so the line stays JSON (a value like
 * `true` or `1234` never touches a literal or a number); null when it holds none or does not parse.
 */
function jsonLine(line: string, redact: Redact): string | null {
  if (redact(line) === line) return null;
  if (line.length > LINE_MAX) throw refuse("size");
  try {
    return JSON.stringify(redactStrings(JSON.parse(line), redact, true));
  } catch {
    return null;
  }
}

/**
 * The text without the secrets. A line that starts like JSON (a trace event) and holds a value is redacted as JSON; the
 * text between such lines is redacted as one, so a value across line breaks is found. Lines are found by position, not
 * split into an array: a text of short lines takes no more heap than its own copy.
 */
export async function redactText(text: string, redact: Redact): Promise<string> {
  const out: string[] = [];
  let plain = 0;
  for (let start = 0; start <= text.length; ) {
    const found = text.indexOf("\n", start);
    const end = found === -1 ? text.length : found;
    const json = text[start] === "{" || text[start] === "[" ? jsonLine(text.slice(start, end), redact) : null;
    if (json !== null) {
      out.push(redact(text.slice(plain, start)), json);
      plain = end;
    }
    start = end + 1;
  }
  out.push(redact(text.slice(plain)));
  return out.join("");
}

/** The content redacted (null when nothing changed): UTF-8 text as text, pictures, videos, PDFs and zips left, anything else as latin1. */
async function redactContent(bytes: Buffer, r: Redactors): Promise<Buffer | null> {
  if ((r.budget.bytes -= bytes.length) < 0) throw refuse("size");
  const text = asText(bytes);
  if (text !== null) {
    const redacted = await redactText(text, r.text);
    return redacted === text ? null : Buffer.from(redacted);
  }
  if (sniffType(bytes.subarray(0, 16), "")) return null;
  // A multipart body, a binary request: the value's bytes are found in place; every other byte is kept.
  const view = bytes.toString("latin1");
  const redacted = r.bytes(view);
  return redacted === view ? null : Buffer.from(redacted, "latin1");
}

const inflate = (data: Buffer) =>
  new Promise<Buffer>((done, fail) =>
    inflateRaw(data, { maxOutputLength: ENTRY_MAX }, (error, out) => (error ? fail(refuse((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE" ? "size" : "unreadable")) : done(out))),
  );
const deflate = (data: Buffer) => new Promise<Buffer>((done, fail) => deflateRaw(data, (error, out) => (error ? fail(error) : done(out))));

/** Offset of the end-of-central-directory record, which must end the file (after its comment). */
function findEnd(zip: Buffer): number {
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xffff); at--) if (zip.readUInt32LE(at) === END && at + 22 + zip.readUInt16LE(at + 20) === zip.length) return at;
  throw refuse("unreadable");
}

/**
 * A zip with its entries redacted: same entry names, order, methods, times and central-directory fields; each local
 * header is written again with the sizes and CRC (no data descriptor). Unchanged entries keep their compressed bytes.
 * Null when no entry changed. Refuses (throws `size` or `unreadable`) zip64, encrypted or split archives, methods other
 * than stored and deflate, offsets out of the file, a CRC or size that does not match, and anything past the limits.
 * Entry names and the zip comment are not redacted.
 */
export async function redactZip(zip: Buffer, r: Redactors): Promise<Buffer[] | null> {
  const end = findEnd(zip);
  const count = zip.readUInt16LE(end + 10);
  const cdSize = zip.readUInt32LE(end + 12);
  const cdStart = zip.readUInt32LE(end + 16);
  const cdEnd = cdStart + cdSize;
  if (zip.readUInt16LE(end + 4) || zip.readUInt16LE(end + 6) || zip.readUInt16LE(end + 8) !== count) throw refuse("unreadable");
  if (count === 0xffff || cdStart === 0xffffffff || cdEnd > end) throw refuse("unreadable");
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  let total = 0;
  let changed = false;
  for (let at = cdStart, index = 0; index < count; index++) {
    if (at + 46 > cdEnd || zip.readUInt32LE(at) !== CENTRAL) throw refuse("unreadable");
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const csize = zip.readUInt32LE(at + 20);
    const usize = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const next = at + 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    if (next > cdEnd || flags & 1 || (method !== 0 && method !== 8) || [csize, usize, local].includes(0xffffffff)) throw refuse("unreadable");
    if (local + 30 > cdStart || zip.readUInt32LE(local) !== LOCAL) throw refuse("unreadable");
    if (usize > ENTRY_MAX) throw refuse("size");
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    if (start + csize > cdStart) throw refuse("unreadable");
    const data = zip.subarray(start, start + csize);
    const raw = method === 8 ? await inflate(data) : data;
    if (raw.length !== usize || crc32(raw) !== crc) throw refuse("unreadable");
    if ((total += raw.length) > TOTAL_MAX) throw refuse("size");
    const redacted = await redactContent(raw, r);
    let [body, sum, packed, plain] = [data, crc, csize, usize];
    if (redacted) {
      body = method === 8 ? await deflate(redacted) : redacted;
      [sum, packed, plain] = [crc32(redacted), body.length, redacted.length];
      changed = true;
    }
    const name = zip.subarray(at + 46, at + 46 + nameLength);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(LOCAL, 0);
    header.writeUInt16LE(zip.readUInt16LE(at + 6), 4);
    header.writeUInt16LE(flags & ~8, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt32LE(zip.readUInt32LE(at + 12), 10);
    header.writeUInt32LE(sum, 14);
    header.writeUInt32LE(packed, 18);
    header.writeUInt32LE(plain, 22);
    header.writeUInt16LE(nameLength, 26);
    const record = Buffer.from(zip.subarray(at, next));
    record.writeUInt16LE(flags & ~8, 8);
    record.writeUInt32LE(sum, 16);
    record.writeUInt32LE(packed, 20);
    record.writeUInt32LE(plain, 24);
    record.writeUInt32LE(offset, 42);
    parts.push(header, name, body);
    central.push(record);
    offset += header.length + name.length + body.length;
    at = next;
  }
  if (!changed) return null;
  const tail = Buffer.from(zip.subarray(end));
  tail.writeUInt32LE(central.reduce((sum, record) => sum + record.length, 0), 12);
  tail.writeUInt32LE(offset, 16);
  return [...parts, ...central, tail];
}

/** Writes beside the file under an unguessable name and renames over it: a reader never sees half a file, and a link in its place is replaced, not followed. */
async function replace(file: string, parts: Buffer[]): Promise<void> {
  const temp = `${file}.${randomUUID()}.redacting`;
  try {
    const handle = await open(temp, "wx");
    try {
      for (const part of parts) await handle.write(part);
    } finally {
      await handle.close();
    }
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

/**
 * Takes the run's secrets out of one of its files in place: a zip's entries, or the file's own content. Read only as a
 * regular file inside `root` of at most `max` bytes, within the run's budget. Returns the size after, or why the file
 * must not be kept: `size` past a limit or the budget, `unreadable` when it cannot be read whole or rewritten.
 */
export async function redactFile(file: string, root: string, r: Redactors, max: number): Promise<number | Refused> {
  try {
    if (--r.budget.files < 0) return "size";
    const bytes = await readContained(file, root, max);
    if (!bytes) return "unreadable";
    let out: Buffer[] | null;
    if (bytes.length >= 4 && bytes.readUInt32LE(0) === LOCAL) out = await redactZip(bytes, r);
    else {
      if (bytes.length > ENTRY_MAX) return "size";
      const redacted = await redactContent(bytes, r);
      out = redacted && [redacted];
    }
    if (!out) return bytes.length;
    const size = out.reduce((sum, part) => sum + part.length, 0);
    if (size > max) return "size";
    await replace(file, out);
    return size;
  } catch (error) {
    return error instanceof Error && error.message === "size" ? "size" : "unreadable";
  }
}

/** One run's redaction: `file` redacts one file in place (see redactFile) in the worker; `close` ends the worker. */
export interface Redaction {
  file(file: string, root: string, max: number): Promise<number | Refused>;
  close(): Promise<void>;
}

/**
 * The redaction of one run's files in a worker thread (artifacts-redact-worker.ts), one file at a time. The budget is
 * kept here, so a worker stopped at a time limit (the file is `size`) and started again does not start a new one. Past
 * the run's time limit every file is `size`; a worker that fails or runs out of heap makes its file `unreadable`.
 */
export function evidenceRedaction(values: string[], limits = TIME_LIMITS): Redaction {
  const deadline = Date.now() + limits.runMs;
  const budget = { ...RUN_BUDGET };
  let worker: Worker | null = null;
  let waiting: ((result: number | Refused) => void) | null = null;
  const stop = () => {
    void worker?.terminate();
    worker = null;
  };
  const start = () => {
    const started = new Worker(new URL("./artifacts-redact-worker.ts", import.meta.url), { workerData: { values }, resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB } });
    // A worker stopped at a time limit may still have a reply queued: only the current one answers.
    started.on("message", (reply: { result: number | Refused; budget: typeof budget }) => {
      if (worker !== started) return;
      Object.assign(budget, reply.budget);
      waiting?.(reply.result);
    });
    started.on("error", () => undefined);
    started.on("exit", () => {
      if (worker !== started) return;
      worker = null;
      waiting?.("unreadable");
    });
    return started;
  };
  return {
    file(file, root, max) {
      const left = deadline - Date.now();
      if (left <= 0) return Promise.resolve("size");
      const current = (worker ??= start());
      return new Promise((done) => {
        const timer = setTimeout(() => {
          waiting = null;
          stop();
          done("size");
        }, Math.min(limits.fileMs, left));
        waiting = (result) => {
          clearTimeout(timer);
          waiting = null;
          done(result);
        };
        current.postMessage({ file, root, max, budget });
      });
    },
    async close() {
      waiting = null;
      await worker?.terminate();
      worker = null;
    },
  };
}
