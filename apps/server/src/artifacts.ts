// Evidence store on disk (TB-059, ADR 0026). Rows live in core; this module registers a run's files, serves, writes and
// deletes them. Files a run wrote stay in `artifacts/<runId>/` and are only opened through openContained (ADR 0005);
// Test Bench's own files go to `evidence/runs/<runId>/` and `evidence/cycles/<cycleId>/`, named by the artifact id.
import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { chmod, type FileHandle, lstat, mkdir, opendir, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, posix, resolve } from "node:path";
import { Readable } from "node:stream";
import {
  acceptBaselines,
  addA11yEvidence,
  addArtifact,
  type A11yEvidence,
  type Artifact,
  audit,
  checkA11yEvidence,
  checkBaselinePath,
  cleanName,
  caseAtRunStart,
  cycleItems,
  type Db,
  deleteA11yEvidence,
  deleteArtifactRow,
  getA11yEvidence,
  getArtifact,
  getCycle,
  getEnvironment,
  getRepository,
  getRun,
  getSuite,
  InputError,
  LIMITS,
  type NewArtifact,
  NotFoundError,
  resultEvidence,
  type Run,
  runCode,
  setRunEvidence,
  sniffType,
  type StoredA11yEvidence,
  textArtifact,
  transaction,
} from "@test-bench/core";
import { openContained, resolveTool } from "@test-bench/runners";
import { ENTRY_MAX, evidenceRedaction } from "./artifacts-redact.ts";
import { HttpError, readBuffer } from "./http.ts";
import { zipStream } from "./zip.ts";

/** What registration and the file helpers need from the server. */
export interface Store {
  db: Db;
  dataDir: string;
}

/** What `registerRun` reads of a run's outcome (`RunOutcome` of @test-bench/runners). */
export interface RunFiles {
  results: Array<{
    caseId: string;
    title: string;
    attempts?: Array<{
      attempt: number;
      status: string;
      error?: string;
      failedStep?: number;
      attachments: Array<{ name: string; contentType: string; path: string }>;
      /** Snapshot files of failed screenshot comparisons (TB-059c): relative to the run's working folder, untrusted. */
      baselines?: Array<{ name: string; path: string }>;
    }>;
  }>;
  logs: { stdout: string; stderr: string };
  artifactsReadable: boolean;
}

type StoredArtifact = Artifact & { path: string };

const RUN_ID = /^RUN-[0-9TZ]+-[A-F0-9]{8}$/;
const UUID = /^[0-9a-f-]{36}$/;
const TEXT = "text/plain; charset=utf-8";
const DIFF = /^(.*)-(expected|actual|diff)\.png$/i;
/** Pictures, videos and PDFs a run leaves: never rewritten by the redaction (TB-069). */
const BINARY = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf", "video/webm"]);
/** The PNG files the folder scan looks at, as the images route did. */
const MAX_SCAN = 500;
/** Folder entries a scan reads at most: a run could leave millions. shortcut: PNG files past the first 20,000 entries are not listed. */
const MAX_VISIT = 20_000;
const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "application/pdf": "pdf",
  [TEXT]: "txt",
};
/** The largest file of each kind; serving refuses anything bigger. */
const CAPS: Record<string, number> = {
  screenshot: LIMITS.screenshot,
  "visual-diff": LIMITS.screenshot,
  video: LIMITS.video,
  trace: LIMITS.trace,
  file: LIMITS.manualFile,
  "console-log": LIMITS.text,
  "network-log": LIMITS.text,
  log: LIMITS.text,
  error: LIMITS.text,
};
const QUOTA_CODES = new Map([
  ["body-too-large", 413],
  ["item-quota-exceeded", 413],
  ["cycle-quota-exceeded", 413],
  ["unsupported-type", 415],
]);

const artifactsDir = (dataDir: string, runId: string) => join(dataDir, "artifacts", runId);

/** Size and type (from the first bytes) of a regular file inside `root`; null for links, FIFOs and paths out of it. */
async function probe(path: string, root: string): Promise<{ size: number; type: string | null } | null> {
  const opened = await openContained(path, root, Number.MAX_SAFE_INTEGER);
  if (!opened) return null;
  try {
    const head = Buffer.alloc(Math.min(16, opened.size));
    const { bytesRead } = await opened.handle.read(head, 0, head.length, 0);
    return { size: opened.size, type: sniffType(head.subarray(0, bytesRead), basename(path)) };
  } finally {
    await opened.handle.close();
  }
}

/** The kind a run file is stored as, from the reporter's attachment name and the file's content; null leaves it on disk. */
function classify(name: string, relativePath: string, type: string | null): Pick<NewArtifact, "kind" | "group" | "variant"> | null {
  if (name === "trace" && type === "application/zip") return { kind: "trace" };
  if (name === "video" && type === "video/webm") return { kind: "video" };
  const diff = DIFF.exec(relativePath);
  if (diff && type === "image/png") return { kind: "visual-diff", group: diff[1]!, variant: diff[2]!.toLowerCase() as "expected" | "actual" | "diff" };
  if (type === "image/png" || type === "image/jpeg") return { kind: "screenshot" };
  return null;
}

function environmentName(db: Db, id: string | null): string | null {
  try {
    return id ? getEnvironment(db, id).name : null;
  } catch {
    return null;
  }
}

/** What a run's rows carry of the run (registration, and the bundle's `run`): from its record (TB-052, ADR 0036) when it has one: the name as run, the reported version, the full commit. */
function runMeta(db: Db, run: Run): Pick<Artifact, "environment" | "appVersion" | "testCommit"> {
  const { appVersion, testCommit } = run.record ?? {};
  return {
    environment: run.record?.environment?.name ?? environmentName(db, run.environmentId),
    appVersion: typeof appVersion === "object" && appVersion ? [appVersion.version, appVersion.commit].filter(Boolean).join(" ") || null : null,
    testCommit: typeof testCommit === "object" && testCommit ? testCommit.sha : (runCode(db, run.id)?.commit ?? null),
  };
}

/** The SHA-256 (hex) of a file the contained open accepts (ADR 0063); null when it cannot be read whole. Never throws. */
export async function sha256File(file: string, root: string, max: number): Promise<string | null> {
  try {
    const opened = await openContained(file, root, max);
    return opened && (await sha256Opened(opened));
  } catch {
    return null;
  }
}

/** The SHA-256 (hex) of an opened file's first `size` bytes, closing its handle; null when fewer could be read. */
async function sha256Opened(opened: { handle: FileHandle; size: number }): Promise<string | null> {
  const hash = createHash("sha256");
  let read = 0;
  if (opened.size)
    for await (const chunk of opened.handle.createReadStream({ start: 0, end: opened.size - 1 }) as AsyncIterable<Buffer>) {
      read += chunk.length;
      hash.update(chunk);
    }
  else await opened.handle.close();
  return read === opened.size ? hash.digest("hex") : null;
}

/** The attempt's first failed step as the reporter sent it (untrusted): an integer 1-500, else null. */
const stepOf = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 500 ? value : null);

const isPng = (name: string) => name.toLowerCase().endsWith(".png");

/** The first `max` PNG (or `match`) file names (relative, with `/`, sorted) under `root` that are not in `skip`; reads at most `budget` entries. Links are not followed. */
export async function listPng(root: string, skip: Set<string> = new Set(), budget = MAX_VISIT, match = isPng, max = MAX_SCAN): Promise<string[]> {
  const found: string[] = [];
  const queue = [""];
  let visited = 0;
  for (let at = 0; at < queue.length && visited < budget; at++) {
    const folder = await opendir(join(root, queue[at]!)).catch(() => null);
    if (!folder) continue;
    for await (const entry of folder) {
      if (++visited > budget) break;
      const name = queue[at]! + entry.name;
      if (entry.isDirectory()) queue.push(name + "/");
      else if (match(entry.name) && !skip.has(name)) found.push(name);
    }
  }
  return found.sort().slice(0, max);
}

type Pending = NewArtifact & { file?: string; text?: string };

const EXPECTED = "-expected.png";

/**
 * The repository path of each attempt's baselines (TB-059c, ADR 0064), set on every row of the one visual-diff group of
 * that attempt it names (none when no group or several match): the reporter's path joined to the suite's working folder,
 * kept only when checkBaselinePath passes. Nothing for a run that verifies an AI job (`worktree`) or has no suite with a
 * repository. Strings only: nothing in the repository is read.
 */
export function setBaselines(db: Db, run: Run, results: RunFiles["results"], rows: Pending[]): void {
  // Each attempt's visual-diff rows under every "/"-suffix of their group ("a/b/home": "a/b/home", "b/home", "home"), so
  // a baseline is one lookup ("group is the stem or ends with /stem"), never a scan of the rows per entry.
  const index = new Map<string, Pending[]>();
  for (const row of rows) {
    if (row.kind !== "visual-diff" || typeof row.group !== "string") continue;
    const parts = row.group.split("/");
    for (let at = 0; at < parts.length; at++) {
      const key = `${row.resultSeq}/${row.attempt}/${parts.slice(at).join("/")}`;
      const list = index.get(key) ?? [];
      list.push(row);
      index.set(key, list);
    }
  }
  if (!index.size || run.worktree || !run.suiteId) return;
  let folder: string;
  try {
    const suite = getSuite(db, run.suiteId);
    if (!suite.repositoryId) return;
    folder = suite.workingDir.replaceAll("\\", "/");
  } catch {
    return; // the suite was deleted
  }
  for (const [seq, result] of results.entries())
    for (const attempt of result.attempts ?? [])
      for (const { name, path } of attempt.baselines ?? []) {
        if (!name.toLowerCase().endsWith(EXPECTED)) continue;
        // Playwright joins an array snapshot name with the platform's separator (`sub\a-expected.png` on Windows).
        const stem = name.slice(0, -EXPECTED.length).replaceAll("\\", "/");
        const own = index.get(`${seq}/${attempt.attempt}/${stem}`);
        if (!own || own.some((row) => row.group !== own[0]!.group)) continue;
        // A root suite's folder is ".", which posix.join drops; never a concatenation.
        const target = posix.normalize(posix.join(folder, path));
        if (!checkBaselinePath(target)) continue;
        for (const row of own) row.baselinePath = target;
      }
}

/**
 * Registers a finished run's files (called before its final status is written). Attachments are classified and capped
 * (per file, 2,000 rows, then 500 MB per run: videos first, then traces, then pictures); passed attempts keep no trace or video; failed attempts get
 * an `error` artifact; stdout and stderr become `log` artifacts. Files not kept are deleted; nothing is moved. When the
 * run container was not confirmed gone, nothing the run wrote is read: logs only. With the run's `secrets` (values), each
 * kept trace is redacted in place (TB-069), then every other file left in the run's folder but pictures, videos and PDFs
 * (`error-context.md`, attachments of a run that ended without results); one that cannot be is deleted, a trace noted
 * (`size` or `unreadable`).
 */
export async function registerRun(c: Store, runId: string, outcome: RunFiles, secrets: string[] = []): Promise<void> {
  const run = getRun(c.db, runId);
  const root = artifactsDir(c.dataDir, runId);
  const redact = secrets.length ? evidenceRedaction(secrets) : null;
  const base = { projectId: run.projectId, source: "run" as const, runId, ...runMeta(c.db, run) };
  const rows: Pending[] = [];
  const notStored = new Set<string>();
  const drop = (path: string) => unlink(path).catch(() => undefined);
  // A file that could not be redacted and stays on disk is logged by run id only.
  const discard = (path: string) => unlink(path).catch((error: NodeJS.ErrnoException) => error.code !== "ENOENT" && process.stderr.write(`artifacts: redact-failed ${runId}\n`));

  if (outcome.artifactsReadable) {
    const seen = new Set<string>();
    /** The owner of the first attachment of each folder: PNG files the reporter did not list inherit it. */
    const folders = new Map<string, Partial<NewArtifact>>();
    for (const [seq, result] of outcome.results.entries()) {
      const known = caseAtRunStart(c.db, run.projectId, result.caseId, run.startedAt);
      for (const attempt of result.attempts ?? []) {
        const owner = { ...base, resultSeq: seq, attempt: attempt.attempt, caseKey: known.caseKey, caseVersion: known.caseVersion, testTitle: result.title };
        // The attempt's pictures and error belong to its first failed step (TB-059b); traces and videos cover the whole test.
        const step = attempt.status === "failed" ? stepOf(attempt.failedStep) : null;
        for (const attachment of attempt.attachments) {
          if (seen.has(attachment.path)) continue;
          const file = join(root, attachment.path);
          const found = await probe(file, root);
          if (!found) continue;
          seen.add(attachment.path);
          const kind = classify(attachment.name, attachment.path, found.type);
          if (!kind) continue;
          if (attempt.status === "passed" && (kind.kind === "trace" || kind.kind === "video")) {
            await drop(file);
            continue;
          }
          if (found.size > CAPS[kind.kind]!) {
            await drop(file);
            notStored.add("size");
            continue;
          }
          // Only PNG files inherit the folder's owner, so its step goes with it.
          if (!folders.has(posix.dirname(attachment.path))) folders.set(posix.dirname(attachment.path), { ...owner, step });
          const picture = kind.kind === "screenshot" || kind.kind === "visual-diff";
          rows.push({ ...owner, ...kind, step: picture ? step : null, name: basename(attachment.path), type: found.type!, size: found.size, path: `artifacts/${runId}/${attachment.path}`, file });
        }
        if (attempt.status === "failed" && attempt.error)
          rows.push({ ...owner, step, kind: "error", name: `error-attempt-${attempt.attempt}.txt`, type: TEXT, size: 0, path: "", text: textArtifact(attempt.error) });
      }
    }
    // PNG files no attachment named (a test's own screenshots, other reporters, the old layout).
    for (const name of await listPng(root, seen)) {
      const file = join(root, name);
      const found = await probe(file, root);
      const kind = found && classify(basename(name), name, found.type);
      if (!found || !kind) continue;
      if (found.size > CAPS[kind.kind]!) {
        await drop(file);
        notStored.add("size");
        continue;
      }
      rows.push({ ...base, ...folders.get(posix.dirname(name)), ...kind, name: basename(name), type: found.type!, size: found.size, path: `artifacts/${runId}/${name}`, file });
    }
    // After the scan: the group's `-expected.png` copy is found by it, not by an attachment.
    setBaselines(c.db, run, outcome.results, rows);
  }
  for (const [stream, text] of [["stdout", outcome.logs.stdout], ["stderr", outcome.logs.stderr]] as const)
    if (text) rows.push({ ...base, kind: "log", name: stream + ".log", type: TEXT, size: 0, path: "", text: textArtifact(text) });
  for (const row of rows) if (row.text !== undefined) row.size = Buffer.byteLength(row.text);

  // Over the row cap: logs and errors stay, files go in the order they were found.
  if (rows.length > LIMITS.runRows) {
    const keep = new Set([...rows.filter((row) => row.text !== undefined), ...rows.filter((row) => row.text === undefined)].slice(0, LIMITS.runRows));
    for (const row of rows) if (!keep.has(row) && row.file) await drop(row.file);
    rows.splice(0, rows.length, ...rows.filter((row) => keep.has(row)));
    notStored.add("count");
  }
  // Over the run's cap: the largest videos first, then traces, then screenshots and diffs, until it fits; logs and errors stay.
  const texts = rows.reduce((sum, row) => sum + (LEAVE_ORDER.includes(row.kind) ? 0 : row.size), 0);
  for (const row of overLimit(rows.filter((item) => LEAVE_ORDER.includes(item.kind)), LIMITS.run - texts)) {
    rows.splice(rows.indexOf(row), 1);
    await drop(row.file!);
    notStored.add("size");
  }
  if (redact)
    try {
      // After the caps, so the work is bounded by the run's cap: a trace that cannot be redacted whole is not stored.
      for (const row of rows.filter((item) => item.kind === "trace")) {
        const size = await redact.file(row.file!, root, CAPS.trace!);
        if (typeof size === "number") {
          row.size = size;
          continue;
        }
        rows.splice(rows.indexOf(row), 1);
        await discard(row.file!);
        notStored.add(size);
      }
      // Never stored or served, but left in the run's folder: every other file loses the secrets too, or goes.
      const kept = new Set(rows.flatMap((row) => (row.file ? [row.path.slice(`artifacts/${runId}/`.length)] : [])));
      for (const name of outcome.artifactsReadable ? await listPng(root, kept, MAX_VISIT, () => true, MAX_VISIT) : []) {
        const file = join(root, name);
        const found = await probe(file, root);
        if (!found || BINARY.has(found.type ?? "")) continue;
        if (typeof (await redact.file(file, root, found.type === "application/zip" ? LIMITS.trace : ENTRY_MAX)) !== "number") await discard(file);
      }
    } finally {
      await redact.close();
    }

  // The hash of each stored file as it is served (ADR 0063): after the caps and the redaction. A file that cannot be read
  // keeps its row with no hash; the run's outcome never depends on it.
  let unhashed = false;
  for (const row of rows) {
    row.sha256 = row.text !== undefined ? createHash("sha256").update(row.text).digest("hex") : await sha256File(row.file!, root, CAPS[row.kind]!);
    unhashed ||= row.sha256 === null;
  }
  if (unhashed) process.stderr.write(`artifacts: hash-failed ${runId}\n`);

  const own = join(c.dataDir, "evidence", "runs", runId);
  for (const row of rows) {
    if (row.text === undefined) continue;
    row.id = randomUUID();
    row.path = `evidence/runs/${runId}/${row.id}.txt`;
    await mkdir(own, { recursive: true });
    await writeFile(join(c.dataDir, row.path), row.text, { flag: "wx" });
  }
  // The mark first: when the run was already registered nothing is inserted, and the texts just written go again.
  const marked = transaction(c.db, () => {
    if (!setRunEvidence(c.db, runId, { notStored: [...notStored], ...(outcome.artifactsReadable ? {} : { kept: true as const }) })) return false;
    for (const row of rows) addArtifact(c.db, row);
    return true;
  });
  if (!marked) for (const row of rows) if (row.text !== undefined) await unlink(join(c.dataDir, row.path)).catch(() => undefined);
}

/**
 * A finished run whose files were never registered (made before TB-059, or cut by a restart): its PNG files as the images
 * route listed them, metadata unknown, nothing moved or deleted. Registered once: the first call to mark the run wins.
 */
export async function legacyScan(c: Store & { runs: { images(runId: string): Promise<Array<{ name: string; path: string }>> } }, runId: string): Promise<void> {
  const run = getRun(c.db, runId);
  const root = artifactsDir(c.dataDir, runId);
  const rows: NewArtifact[] = [];
  const notStored = new Set<string>();
  for (const image of await c.runs.images(runId)) {
    const found = await probe(image.path, root);
    const kind = found && classify(basename(image.name), image.name, found.type);
    if (!found || !kind) continue;
    if (found.size > CAPS[kind.kind]!) {
      notStored.add("size");
      continue;
    }
    rows.push({ projectId: run.projectId, source: "run", runId, ...kind, name: basename(image.name), type: found.type!, size: found.size, path: `artifacts/${runId}/${image.name}` });
  }
  transaction(c.db, () => {
    if (setRunEvidence(c.db, runId, { notStored: [...notStored] })) for (const row of rows) addArtifact(c.db, row);
  });
}

/** Opens the artifact's file if it is a regular file inside its owner's folder (built from validated ids, never the path). */
async function openFile(c: Store, artifact: StoredArtifact): Promise<{ handle: FileHandle; size: number; file: string; root: string } | null> {
  const owners = [
    ...(artifact.runId && RUN_ID.test(artifact.runId) ? [`artifacts/${artifact.runId}`, `evidence/runs/${artifact.runId}`] : []),
    ...(artifact.cycleId && UUID.test(artifact.cycleId) ? [`evidence/cycles/${artifact.cycleId}`] : []),
  ];
  const owner = owners.find((folder) => artifact.path.startsWith(folder + "/"));
  if (!owner) return null;
  const file = join(c.dataDir, artifact.path);
  const root = join(c.dataDir, owner);
  const opened = await openContained(file, root, CAPS[artifact.kind] ?? 0);
  return opened && { ...opened, file, root };
}

/** The file of `artifacts/:id`, streamed by handleApi. */
export async function openArtifact(c: Store, id: string): Promise<{ artifact: StoredArtifact; handle: FileHandle; size: number; file: string }> {
  const artifact = getArtifact(c.db, id);
  const opened = await openFile(c, artifact);
  if (!opened) throw new HttpError(404, "not-found");
  return { artifact, ...opened };
}

/** The kinds a bundle or a run over its cap leaves out first, in this order (largest first within each); every other kind after them. */
const LEAVE_ORDER = ["video", "trace", "screenshot", "visual-diff"];

/** The rows a bundle leaves out to keep its files within `limit` bytes (ADR 0041). */
export function overLimit<T extends { kind: string; size: number }>(rows: T[], limit: number): Set<T> {
  const rank = (kind: string) => (LEAVE_ORDER.includes(kind) ? LEAVE_ORDER.indexOf(kind) : LEAVE_ORDER.length);
  let total = rows.reduce((sum, row) => sum + row.size, 0);
  const out = new Set<T>();
  for (const row of [...rows].sort((a, b) => rank(a.kind) - rank(b.kind) || b.size - a.size)) {
    if (total <= limit) break;
    out.add(row);
    total -= row.size;
  }
  return out;
}

/** A bundled file's extension, from its stored type: never the one the run chose (a picture named `shot.hta`). */
const ENTRY_EXTENSIONS: Record<string, string> = { ...EXTENSIONS, "application/zip": "zip", "video/webm": "webm" };

/**
 * The entry name of a bundled file: `attempt-<n>/<stem>.<extension of its type>` (`run/` when the attempt is unknown),
 * the stem limited to letters, digits and ` _.()-`; "-2", "-3" before the extension when taken in any letter case.
 */
export function entryName(artifact: Pick<Artifact, "id" | "attempt" | "name" | "type">, used: Set<string>): string {
  const folder = artifact.attempt === null ? "run/" : `attempt-${artifact.attempt}/`;
  const extension = "." + (ENTRY_EXTENSIONS[artifact.type] ?? "bin");
  const name = cleanName(artifact.name);
  const dot = name.lastIndexOf(".");
  let stem = (dot > 0 ? name.slice(0, dot) : name).replace(/[^\w .()-]/g, "-");
  // Unreachable while cleanName keeps 120 characters; guards the 255-byte entry limit if that changes.
  if (Buffer.byteLength(stem) > 200) stem = artifact.id;
  let entry = folder + stem + extension;
  for (let n = 2; used.has(entry.toLowerCase()); n++) entry = `${folder}${stem}-${n}${extension}`;
  used.add(entry.toLowerCase());
  return entry;
}

/** The artifact as an account reads it: the test commit only for those who see the run code's commit (isMember, TB-063). */
export const withholdCommit = <T extends { testCommit: string | null }>(item: T, member: boolean): T => (member ? item : { ...item, testCommit: null });

/** Reopens a probed file for the bundle; a file refused now or of another size fails the archive. */
async function reopen(c: Store, artifact: StoredArtifact, size: number): Promise<Readable> {
  const opened = await openFile(c, artifact);
  if (!opened || opened.size !== size) {
    await opened?.handle.close();
    throw new Error("bundle-file-changed");
  }
  if (!size) {
    await opened.handle.close();
    return Readable.from([]);
  }
  // The stream closes the handle on end, error and destroy (a client that went away).
  return opened.handle.createReadStream({ start: 0, end: size - 1 });
}

/**
 * The evidence bundle of one result of a finished run (TB-059b, ADR 0041): `summary.json`, `error.txt`, then the result's
 * files of every attempt. Every file is probed through the contained open first (sizes from the handle); one refused is
 * left out as `missing`, and over `LIMITS.bundle` (read now) the largest videos, traces, screenshots, diffs, then the rest
 * as `size`. The audit entry is written before the first byte. `member` false withholds the test commit (TB-063).
 */
export async function resultBundle(c: Store, runId: string, seq: number, member: boolean): Promise<{ stream: Readable; filename: string }> {
  const run = getRun(c.db, runId);
  const evidence = resultEvidence(c.db, runId, seq);
  const leftOut: Array<{ id: string; name: string; kind: string; size: number; reason: "size" | "missing" }> = [];
  const left = (artifact: Artifact, size: number, reason: "size" | "missing") => leftOut.push({ id: artifact.id, name: artifact.name, kind: artifact.kind, size, reason });
  const probed: Array<{ artifact: StoredArtifact; kind: string; size: number }> = [];
  const errors: Array<{ attempt: number; text: string }> = [];
  for (const artifact of evidence.artifacts) {
    const opened = await openFile(c, artifact);
    if (!opened) {
      left(artifact, artifact.size, "missing");
      continue;
    }
    try {
      // At most LIMITS.text: openFile caps an error row's file at its kind's size.
      if (artifact.kind === "error") {
        const { bytesRead, buffer } = await opened.handle.read(Buffer.alloc(opened.size), 0, opened.size, 0);
        errors.push({ attempt: artifact.attempt ?? 0, text: buffer.subarray(0, bytesRead).toString("utf8") });
      }
    } finally {
      await opened.handle.close();
    }
    probed.push({ artifact, kind: artifact.kind, size: opened.size });
  }
  const dropped = overLimit(probed, LIMITS.bundle);
  for (const { artifact, size } of dropped) left(artifact, size, "size");
  const used = new Set<string>();
  const sent = probed.filter((item) => !dropped.has(item)).map((item) => ({ ...item, file: entryName(item.artifact, used) }));

  const shown = ({ path: _path, ...artifact }: StoredArtifact) => withholdCommit(artifact, member);
  const meta = runMeta(c.db, run);
  const { message, ...result } = evidence.result;
  const summary = {
    run: { id: run.id, label: run.label, status: run.status, environment: meta.environment, appVersion: meta.appVersion, testCommit: member ? meta.testCommit : null },
    result,
    artifacts: sent.map(({ artifact, file }) => ({ ...shown(artifact), file })),
    leftOut,
  };
  const error = errors.length
    ? errors
        .sort((a, b) => a.attempt - b.attempt)
        .map((item) => `Attempt ${item.attempt}\n${item.text}`)
        .join("\n\n")
    : message || "No error recorded.";
  // Built (names checked) before the audit entry; nothing is read until the response pulls.
  const stream = zipStream([
    { name: "summary.json", data: Buffer.from(JSON.stringify(summary, null, 2)) },
    { name: "error.txt", data: Buffer.from(textArtifact(error)) },
    ...sent.map(({ artifact, size, file }) => ({ name: file, size, open: () => reopen(c, artifact, size) })),
  ]);
  audit(c.db, "artifact.bundle", runId, { projectId: run.projectId, seq, caseKey: result.caseKey, files: sent.length, size: sent.reduce((sum, item) => sum + item.size, 0) });
  return { stream, filename: `evidence-${runId}-${seq}.zip` };
}

/** The images one accept takes at most (ADR 0064). */
const MAX_BASELINES = 20;

/** `source` as read, failing at its end when its bytes do not hash to `sha256` (a same-size rewrite after the check): the archive is then cut. */
function matching(source: Readable, sha256: string): Readable {
  const hash = createHash("sha256");
  async function* read() {
    try {
      for await (const chunk of source as AsyncIterable<Buffer>) {
        hash.update(chunk);
        yield chunk;
      }
    } finally {
      source.destroy();
    }
    if (hash.digest("hex") !== sha256) throw new Error("baseline-file-changed");
  }
  return Readable.from(read(), { objectMode: false });
}

/**
 * Accepts actual images of a finished run's visual-diff groups as new baselines (TB-059c, ADR 0064) and answers a zip of
 * them named by their repository paths, to unpack at the repository root; nothing in a repository is opened or written.
 * The contract's checks run in its order, each over every id before the next, all before anything is recorded: the body,
 * the rows, the result, the path again, repeated paths, the bytes against the recorded SHA-256. Then core records the
 * first acceptance with its audit entry in one transaction (`baseline-changed` there). The caller guards the run.
 */
export async function baselineZip(c: Store, runId: string, ids: unknown): Promise<{ stream: Readable; filename: string }> {
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_BASELINES || !ids.every((id) => typeof id === "string" && UUID.test(id)) || new Set(ids).size !== ids.length)
    throw new InputError("artifactIds", "invalid");
  const known = (load: () => StoredArtifact | boolean) => {
    try {
      return load();
    } catch (failure) {
      if (failure instanceof NotFoundError) return false;
      throw failure;
    }
  };
  const rows = (ids as string[]).map((id) => {
    const row = known(() => getArtifact(c.db, id));
    // The entry name is the stored path, which ends ".png": only a PNG row may carry it.
    if (typeof row === "object" && row.kind === "visual-diff" && row.variant === "actual" && row.runId === runId && row.type === "image/png") return row;
    throw new HttpError(404, "not-found");
  });
  // Flaky counts as passed: a flaky attempt's image is not a baseline.
  for (const row of rows)
    if (row.resultSeq === null || !known(() => resultEvidence(c.db, runId, row.resultSeq!).result.status === "failed")) throw new HttpError(409, "result-not-failed");
  if (!rows.every((row) => checkBaselinePath(row.baselinePath))) throw new InputError("artifactIds", "baseline-path-invalid");
  if (new Set(rows.map((row) => row.baselinePath)).size !== rows.length) throw new InputError("artifactIds", "invalid");
  const sizes: number[] = [];
  for (const row of rows) {
    // One open for the hash and the size (openFile caps it at the visual-diff size).
    const opened = row.sha256 ? await openFile(c, row) : null;
    if (!opened || (await sha256Opened(opened).catch(() => null)) !== row.sha256) throw new HttpError(409, "image-changed");
    sizes.push(opened.size);
  }
  // Built (names checked) before the record; nothing is read until the response pulls. The bytes sent are hashed again.
  const stream = zipStream(
    rows.map((row, at) => ({ name: row.baselinePath!, size: sizes[at]!, open: async () => matching(await reopen(c, row, sizes[at]!), row.sha256!) })),
  );
  try {
    acceptBaselines(c.db, runId, ids as string[]);
  } catch (failure) {
    stream.destroy();
    if (failure instanceof InputError && failure.code === "baseline-changed") throw new HttpError(409, failure.code);
    throw failure;
  }
  return { stream, filename: `baselines-${runId}.zip` };
}

/** Unlinks the artifact's file after the contained check; a link or a file out of its folder is left alone. */
export async function removeArtifactFile(c: Store, artifact: StoredArtifact): Promise<void> {
  const opened = await openFile(c, artifact);
  if (!opened) return;
  await opened.handle.close();
  await unlink(opened.file).catch(() => undefined);
}

/** A delete of a run's or a cycle's own artifact: the row and its audit entry in one transaction, then the file. */
export async function deleteArtifact(c: Store, artifact: StoredArtifact, owner: { runId: string } | { cycleId: string }): Promise<void> {
  transaction(c.db, () => {
    deleteArtifactRow(c.db, artifact.id);
    audit(c.db, "artifact.delete", artifact.id, { projectId: artifact.projectId, ...owner, caseKey: artifact.caseKey, name: artifact.name, size: artifact.size });
  });
  await removeArtifactFile(c, artifact);
}

/**
 * A tester's file on a cycle item. Everything that needs no body is checked before the body is read (the order of the
 * contract); the caps are checked again with the insert in one transaction. The file is written first, under the
 * artifact id, and removed when the insert is refused.
 */
export async function storeUpload(c: Store & { user?: { username: string } }, cycleId: string, caseId: string, request: IncomingMessage): Promise<Artifact> {
  const cycle = getCycle(c.db, cycleId);
  // shortcut: reads every item of the cycle (fine for hundreds); a core lookup of one item if cycles grow to thousands.
  if (!cycleItems(c.db, cycleId).some((item) => item.caseId === caseId)) throw new HttpError(404, "not-found");
  if (cycle.status === "closed") throw new InputError("cycle", "cycle-closed");
  const q = new URL(request.url ?? "", "http://local").searchParams;
  const kind = q.get("kind");
  if (kind !== "screenshot" && kind !== "file") throw new InputError("kind", "kind-invalid");
  const stepText = q.get("step");
  if (stepText !== null && stepText !== "" && (!/^\d{1,3}$/.test(stepText) || Number(stepText) < 1 || Number(stepText) > 500)) throw new InputError("step", "invalid");
  const step = stepText ? Number(stepText) : null;
  const name = cleanName(q.get("name") ?? "");
  const body = await readBuffer(request, LIMITS.manualFile);
  if (!body.length) throw new InputError("file", "empty-file");
  const type = sniffType(body, name);
  if (!type || !EXTENSIONS[type] || (kind === "screenshot" && !type.startsWith("image/"))) throw new HttpError(415, "unsupported-type");

  const id = randomUUID();
  const path = `evidence/cycles/${cycleId}/${id}.${EXTENSIONS[type]}`;
  const file = join(c.dataDir, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, body, { flag: "wx" });
  try {
    return transaction(c.db, () => {
      const artifact = addArtifact(c.db, {
        id,
        projectId: cycle.projectId,
        source: "manual",
        kind,
        cycleId,
        caseId,
        step,
        name,
        type,
        size: body.length,
        path,
        sha256: createHash("sha256").update(body).digest("hex"),
        createdBy: c.user?.username ?? null,
      });
      audit(c.db, "artifact.upload", id, { projectId: cycle.projectId, cycleId, caseKey: artifact.caseKey, name: artifact.name, size: artifact.size });
      // The stored path stays on the server, as in every other artifact answer.
      const { path: _path, ...shown } = artifact as typeof artifact & { path?: string };
      return shown;
    });
  } catch (failure) {
    await unlink(file).catch(() => undefined);
    const status = failure instanceof InputError ? QUOTA_CODES.get(failure.code) : undefined;
    throw status ? new HttpError(status, (failure as InputError).code) : failure;
  }
}

/** A project's criterion evidence folder (TB-080b, ADR 0071), relative to the data directory; from the validated project id only. */
const a11yFolder = (projectId: string) => {
  if (!UUID.test(projectId)) throw new HttpError(404, "not-found");
  return `evidence/a11y/${projectId}`;
};

/**
 * A criterion evidence file (TB-080b, ADR 0071), with the rules of a manual `file` on a cycle item (TB-059): the checks
 * that need no body first (the contract's order), then the body (10 MiB), the cleaned name and the sniffed type. The file
 * is written under the evidence id first; core checks the pinned target and the cap of 20 again with the insert and its
 * audit entry in one transaction, and a refusal there removes the file.
 */
export async function storeA11yEvidence(c: Store & { user?: { username: string } }, projectId: string, request: IncomingMessage): Promise<A11yEvidence> {
  const q = new URL(request.url ?? "", "http://local").searchParams;
  const { target, criterion } = checkA11yEvidence(c.db, projectId, q.get("target"), q.get("criterion"));
  const folder = a11yFolder(projectId);
  const name = cleanName(q.get("name") ?? "");
  const body = await readBuffer(request, LIMITS.manualFile);
  if (!body.length) throw new InputError("file", "empty-file");
  const type = sniffType(body, name);
  if (!type || !EXTENSIONS[type]) throw new HttpError(415, "unsupported-type");

  const id = randomUUID();
  const path = `${folder}/${id}.${EXTENSIONS[type]}`;
  const file = join(c.dataDir, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, body, { flag: "wx" });
  try {
    return addA11yEvidence(c.db, {
      id,
      projectId,
      target,
      criterion,
      name,
      type,
      size: body.length,
      sha256: createHash("sha256").update(body).digest("hex"),
      path,
      createdBy: c.user?.username ?? null,
    });
  } catch (failure) {
    await unlink(file).catch(() => undefined);
    const status = failure instanceof InputError ? QUOTA_CODES.get(failure.code) : undefined;
    throw status ? new HttpError(status, (failure as InputError).code) : failure;
  }
}

/** Opens a criterion evidence file if it is a regular file in its project's folder, at most 10 MiB; null otherwise. */
async function openA11yFile(c: Store, row: StoredA11yEvidence): Promise<{ handle: FileHandle; size: number; file: string } | null> {
  const folder = a11yFolder(row.projectId);
  if (!row.path.startsWith(folder + "/")) return null;
  const file = join(c.dataDir, row.path);
  const opened = await openContained(file, join(c.dataDir, folder), LIMITS.manualFile);
  return opened && { ...opened, file };
}

/** The criterion evidence file of the path's project: 404 for a row of another project or a file the contained open refuses. */
export async function openA11yEvidence(c: Store, projectId: string, id: string): Promise<{ row: StoredA11yEvidence; handle: FileHandle; size: number }> {
  const row = getA11yEvidence(c.db, projectId, id);
  const opened = await openA11yFile(c, row);
  if (!opened) throw new HttpError(404, "not-found");
  return { row, handle: opened.handle, size: opened.size };
}

/** Deletes a criterion evidence file of the path's project: the row and its audit entry in one transaction, then the file (contained check first). */
export async function removeA11yEvidence(c: Store, projectId: string, id: string): Promise<void> {
  const row = deleteA11yEvidence(c.db, projectId, id);
  const opened = await openA11yFile(c, row);
  if (!opened) return;
  await opened.handle.close();
  await unlink(opened.file).catch(() => undefined);
}

/**
 * The runs and cycles whose folders go with a project, a plan or a cycle; read before the rows are deleted. A run whose
 * container was never confirmed gone is `keptRunIds`: its own folder under `artifacts/` may still be written by the run,
 * so it is neither unlocked nor removed here (an operator's sweep, slice d); Test Bench's own `evidence/runs/` folder goes.
 */
export function ownerIds(
  db: Db,
  scope: { projectId: string } | { planId: string } | { cycleId: string },
): { runIds: string[]; keptRunIds: string[]; cycleIds: string[]; projectIds?: string[] } {
  const ids = (sql: string, value: string) => (db.prepare(sql).all(value) as Array<{ id: string }>).map((row) => row.id);
  if ("cycleId" in scope) return { runIds: [], keptRunIds: [], cycleIds: [scope.cycleId] };
  if ("planId" in scope) return { runIds: [], keptRunIds: [], cycleIds: ids("SELECT id FROM cycles WHERE plan_id = ?", scope.planId) };
  return {
    runIds: ids("SELECT id FROM runs WHERE project_id = ?", scope.projectId),
    keptRunIds: ids("SELECT id FROM runs WHERE project_id = ? AND json_extract(evidence, '$.kept') = 1", scope.projectId),
    cycleIds: ids("SELECT id FROM cycles WHERE project_id = ?", scope.projectId),
    // The project's criterion evidence (TB-080b) under evidence/a11y/.
    projectIds: [scope.projectId],
  };
}

// The runners' unlockTree, which is not exported: a run may leave folders without owner permissions; links are not followed.
async function unlock(root: string): Promise<void> {
  const info = await lstat(root).catch(() => null);
  if (!info?.isDirectory()) return;
  await chmod(root, 0o700).catch(() => undefined);
  for (const name of await readdir(root).catch(() => [] as string[])) await unlock(join(root, name));
}

/**
 * Removes the folders of deleted runs, cycles and projects (criterion evidence). Folder names come from validated ids, never from stored paths; `rm`
 * removes links without following them. A failure is logged by id only and leaves the files for slice d's sweep.
 */
export async function removeOwnerFolders(
  c: { dataDir: string; runs: { confined: boolean } },
  owners: { runIds: string[]; keptRunIds?: string[]; cycleIds: string[]; projectIds?: string[] },
): Promise<void> {
  const kept = new Set(owners.keptRunIds);
  for (const id of kept) process.stderr.write(`artifacts: left-in-place ${id}\n`);
  const folders = [
    ...owners.runIds.filter((id) => RUN_ID.test(id)).flatMap((id) => [...(kept.has(id) ? [] : [artifactsDir(c.dataDir, id)]), join(c.dataDir, "evidence", "runs", id)]),
    ...owners.cycleIds.filter((id) => UUID.test(id)).map((id) => join(c.dataDir, "evidence", "cycles", id)),
    ...(owners.projectIds ?? []).filter((id) => UUID.test(id)).map((id) => join(c.dataDir, "evidence", "a11y", id)),
  ];
  for (const folder of folders) {
    try {
      if (c.runs.confined) await unlock(folder);
      await rm(folder, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      process.stderr.write(`artifacts: remove-failed ${basename(folder)}\n`);
    }
  }
}

/**
 * The static trace viewer of the run's own Playwright (ADR 0027): the suite's repository and working folder, as a run
 * resolves the tool, then `playwright-core/lib/vite/traceViewer`. Null when any step is missing (internal to Playwright,
 * so a later version may move it).
 */
export async function traceViewerDir(db: Db, runId: string): Promise<string | null> {
  try {
    const run = getRun(db, runId);
    const suite = run.suiteId ? getSuite(db, run.suiteId) : null;
    if (suite?.kind !== "playwright" || !suite.repositoryId) return null;
    const tool = resolveTool("playwright", resolve(getRepository(db, suite.repositoryId).location, suite.workingDir));
    if (!tool) return null;
    const find = (from: string, name: string) => {
      try {
        return createRequire(from).resolve(name + "/package.json");
      } catch {
        return null;
      }
    };
    // pnpm puts a package's dependencies beside its real folder only: @playwright/test -> playwright -> playwright-core.
    const from = await realpath(tool);
    const via = find(from, "playwright");
    const core = find(from, "playwright-core") ?? (via && find(await realpath(via), "playwright-core"));
    if (!core) return null;
    const viewer = join(dirname(await realpath(core)), "lib", "vite", "traceViewer");
    return (await lstat(join(viewer, "index.html")).catch(() => null))?.isFile() ? viewer : null;
  } catch {
    return null;
  }
}
