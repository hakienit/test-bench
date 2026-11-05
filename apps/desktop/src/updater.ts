// Requests to the release host and the files of the update (TB-033, ADR 0020). No Electron: fetch, the clock and
// the folders are passed in, so that tests run it against a local host and temporary folders.
// Errors carry a reason code only: never the token, an address or a text the host sent (AC55).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { Meter, pickRelease, sumsLine, type Progress } from "./updates.ts";

export type CheckReason = "offline" | "timeout" | "sign-in" | "unexpected";
export type DownloadReason = "interrupted" | "stalled" | "disk-full" | "not-writable" | "cancelled";

export class UpdateError extends Error {
  readonly reason: CheckReason | DownloadReason;
  /** The HTTP status that caused it, when one did. */
  readonly status?: number;

  constructor(reason: CheckReason | DownloadReason, status?: number) {
    super(reason);
    this.reason = reason;
    if (status !== undefined) this.status = status;
  }
}

type Fetch = typeof globalThis.fetch;

export interface Host {
  /** `https://<host>/api/v4/projects/<id>`, validated (validateReleaseSource). */
  source: string;
  token?: string;
  fetch?: Fetch;
}

export const CHECK_TIMEOUT_MS = 10_000;
export const CAP_BYTES = 1024 * 1024;
export const STALL_MS = 30_000;
/** No installer is near this size; a host that sends more is not trusted with the disk (TB-034). */
export const MAX_DOWNLOAD_BYTES = 1024 ** 3;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 3;

const packageUrl = (source: string, label: string, file: string) =>
  `${source}/packages/generic/test-bench-desktop/${encodeURIComponent(label)}/${encodeURIComponent(file)}`;

/**
 * GET `url`, following a redirect only to the source's origin (at most 3); the token goes to that origin only.
 * Resolves with a 2xx answer; throws UpdateError `unexpected` for a refused redirect or a status, `sign-in` for 401/403.
 */
async function open(host: Host, url: string, signal: AbortSignal): Promise<Response> {
  const origin = new URL(host.source).origin;
  const fetch = host.fetch ?? globalThis.fetch;
  let target = new URL(url);
  for (let hops = 0; ; hops++) {
    if (target.origin !== origin) throw new UpdateError("unexpected");
    const headers: Record<string, string> = host.token ? { "PRIVATE-TOKEN": host.token } : {};
    const response = await fetch(target.href, { method: "GET", headers, redirect: "manual", signal });
    if (REDIRECTS.has(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (hops >= MAX_REDIRECTS || !location || !URL.canParse(location, target.href)) throw new UpdateError("unexpected", response.status);
      target = new URL(location, target);
      continue;
    }
    if (response.ok) return response;
    await response.body?.cancel();
    throw new UpdateError(response.status === 401 || response.status === 403 ? "sign-in" : "unexpected", response.status);
  }
}

/** A small answer as text: 10 s for the whole request, at most 1 MB (counted while reading). */
export async function request(host: Host, url: string, { timeoutMs = CHECK_TIMEOUT_MS, capBytes = CAP_BYTES } = {}): Promise<string> {
  const controller = new AbortController();
  let late = false;
  const timer = setTimeout(() => ((late = true), controller.abort()), timeoutMs);
  try {
    const response = await open(host, url, controller.signal);
    const length = Number(response.headers.get("content-length"));
    if (length > capBytes) throw new UpdateError("unexpected");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > capBytes) {
        controller.abort();
        throw new UpdateError("unexpected");
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch (error) {
    if (late) throw new UpdateError("timeout");
    if (error instanceof UpdateError) throw error;
    throw new UpdateError("offline");
  } finally {
    clearTimeout(timer);
  }
}

/** The SHA256SUMS text of a release label. */
export const fetchSums = (host: Host, label: string) => request(host, packageUrl(host.source, label, "SHA256SUMS"));

export type CheckResult =
  | { kind: "up-to-date" }
  | { kind: "no-installer"; label: string; releasePage?: string }
  | { kind: "found"; label: string; prerelease: boolean; notes: string; notesCut: boolean; releasePage?: string; name?: string };

/**
 * The release to offer (contract B): the releases list, then the SHA256SUMS of the chosen one. `name` is absent
 * when no installer is built for this computer (AC17); a release without its asset or SUMS line is `no-installer` (AC16).
 */
export async function check(host: Host, installed: string, options: { includePrerelease: boolean; suffix: string | null }): Promise<CheckResult> {
  const text = await request(host, `${host.source}/releases?per_page=100`);
  let releases: unknown;
  try {
    releases = JSON.parse(text);
  } catch {
    throw new UpdateError("unexpected");
  }
  const pick = pickRelease(releases, installed, { ...options, source: host.source });
  if (!pick) throw new UpdateError("unexpected");
  if (pick.kind === "up-to-date") return pick;
  const { listed, ...found } = pick;
  if (found.name === undefined) return { ...found, kind: "found" };
  const noInstaller = { kind: "no-installer" as const, label: found.label, ...(found.releasePage ? { releasePage: found.releasePage } : {}) };
  if (!listed) return noInstaller;
  let sums: string;
  try {
    sums = await fetchSums(host, found.label);
  } catch (error) {
    if (error instanceof UpdateError && error.status === 404) return noInstaller;
    throw error;
  }
  return sumsLine(sums, found.name) ? { ...found, kind: "found" } : noInstaller;
}

export interface DownloadOptions {
  label: string;
  name: string;
  folder: string;
  /** Called at most every 250 ms while bytes arrive, so at least once a second when they arrive that often. */
  onProgress: (progress: Progress) => void;
  signal: AbortSignal;
  stallMs?: number;
  maxBytes?: number;
  now?: () => number;
}

const PROGRESS_MS = 250;

/**
 * Streams the installer to `<folder>/<name>.part` and renames it to `<name>` after the last byte. Any failure or
 * cancel deletes the partial file and throws UpdateError: `cancelled` (signal), `stalled` (no byte for 30 s),
 * `disk-full`, `not-writable`, else `interrupted` (also for more bytes than the stated length or `maxBytes`).
 */
export async function download(host: Host, options: DownloadOptions): Promise<string> {
  const { folder, name, signal, onProgress, stallMs = STALL_MS, maxBytes = MAX_DOWNLOAD_BYTES, now = Date.now } = options;
  const part = join(folder, name + ".part");
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.addEventListener("abort", cancel);
  let stalled = false;
  let timer: NodeJS.Timeout | undefined;
  const watch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => ((stalled = true), controller.abort()), stallMs);
  };
  watch();
  try {
    if (signal.aborted) controller.abort();
    const response = await open(host, packageUrl(host.source, options.label, name), controller.signal);
    const length = response.headers.get("content-length");
    const total = length !== null && /^\d+$/.test(length) ? Number(length) : null;
    const meter = new Meter();
    let received = 0;
    let shown = -Infinity;
    const count = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        watch();
        received += chunk.byteLength;
        if (received > Math.min(maxBytes, total ?? Infinity)) return done(new Error("too-large"));
        const at = now();
        const progress = meter.update(at, received, total);
        if (at - shown >= PROGRESS_MS) {
          shown = at;
          onProgress(progress);
        }
        done(null, chunk);
      },
    });
    const file = createWriteStream(part, { mode: 0o600 });
    try {
      await pipeline(Readable.fromWeb(response.body! as import("node:stream/web").ReadableStream), count, file, { signal: controller.signal });
    } finally {
      // Windows keeps an open file from being renamed or deleted.
      if (!file.closed) await new Promise<void>((done) => file.once("close", () => done()));
    }
    clearTimeout(timer);
    const path = join(folder, name);
    await rename(part, path);
    return path;
  } catch (error) {
    await rm(part, { force: true }).catch(() => undefined);
    const code = (error as NodeJS.ErrnoException).code;
    if (signal.aborted) throw new UpdateError("cancelled");
    if (stalled) throw new UpdateError("stalled");
    if (code === "ENOSPC") throw new UpdateError("disk-full");
    if (code === "EACCES" || code === "EPERM" || code === "EROFS") throw new UpdateError("not-writable");
    throw new UpdateError("interrupted");
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

type Run = (command: string, args: string[]) => Promise<unknown>;
const run: Run = (command, args) => promisify(execFile)(command, args);

/**
 * Marks the installer as downloaded from the internet, as a browser would (TB-034): the Windows Zone.Identifier
 * stream with the release origin only, the macOS quarantine attribute, nothing on Linux. The content and its hash
 * do not change. Rejects when the mark cannot be written.
 */
export async function markDownloaded(file: string, source: string, platform: NodeJS.Platform = process.platform, exec: Run = run, now = Date.now) {
  if (platform === "win32") await writeFile(`${file}:Zone.Identifier`, `[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=${new URL(source).origin}\r\n`);
  else if (platform === "darwin") await exec("/usr/bin/xattr", ["-w", "com.apple.quarantine", `0081;${Math.floor(now() / 1000).toString(16)};Test Bench;`, file]);
}

/** The lower-case SHA-256 of a file, read as a stream; undefined when it cannot be read. */
export async function sha256(file: string): Promise<string | undefined> {
  const hash = createHash("sha256");
  try {
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  } catch {
    return undefined;
  }
  return hash.digest("hex");
}

/**
 * Checks a downloaded file against its SHA256SUMS line (AC34-36). Returns the expected hash when it matches;
 * otherwise deletes the file and returns `mismatch`, or `unchecked` when there is no readable line for it.
 */
export async function verify(file: string, name: string, sums: string | undefined): Promise<{ ok: true; hash: string } | { ok: false; reason: "mismatch" | "unchecked" }> {
  const expected = sums === undefined ? undefined : sumsLine(sums, name);
  const actual = expected === undefined ? undefined : await sha256(file);
  if (expected !== undefined && actual === expected) return { ok: true, hash: expected };
  rmSync(file, { force: true });
  return { ok: false, reason: expected === undefined ? "unchecked" : "mismatch" };
}

/** Empties the updates folder (files of an earlier start, AC33) and makes sure it exists, private to the user. */
export function clearFolder(folder: string) {
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true, mode: 0o700 });
}

export interface Settings {
  autoCheck: boolean;
  includePrerelease: boolean;
  /** A version label the tester skipped (AC20). */
  skipped?: string;
  /** When the last automatic or manual check started, epoch ms. */
  lastAttempt?: number;
  /** base64 of safeStorage.encryptString(token); never the token itself. */
  token?: string;
}

/** `<userData>/settings.json` (contract C); defaults for a missing or unreadable file or field. */
export function loadSettings(file: string): Settings {
  let updates: Record<string, unknown> = {};
  try {
    const value = (JSON.parse(readFileSync(file, "utf8")) as { updates?: unknown }).updates;
    if (typeof value === "object" && value !== null) updates = value as Record<string, unknown>;
  } catch {
    // Missing or broken: defaults.
  }
  const settings: Settings = {
    autoCheck: typeof updates.autoCheck === "boolean" ? updates.autoCheck : true,
    includePrerelease: typeof updates.includePrerelease === "boolean" ? updates.includePrerelease : false,
  };
  if (typeof updates.skipped === "string") settings.skipped = updates.skipped;
  if (typeof updates.lastAttempt === "number" && Number.isFinite(updates.lastAttempt)) settings.lastAttempt = updates.lastAttempt;
  if (typeof updates.token === "string" && updates.token) settings.token = updates.token;
  return settings;
}

/** Writes the settings atomically: a temporary file, then a rename over the old one. */
export function saveSettings(file: string, settings: Settings) {
  const temporary = file + ".tmp";
  writeFileSync(temporary, JSON.stringify({ updates: settings }, null, 2) + "\n", { mode: 0o600 });
  renameSync(temporary, file);
}

/** The stored token, decrypted; undefined when none is stored or it cannot be decrypted (another keystore). */
export function storedToken(settings: Settings, decrypt: (cipher: Buffer) => string): string | undefined {
  if (!settings.token) return undefined;
  try {
    return decrypt(Buffer.from(settings.token, "base64")) || undefined;
  } catch {
    return undefined;
  }
}

export const encryptToken = (token: string, encrypt: (plain: string) => Buffer) => Buffer.from(encrypt(token)).toString("base64");
