import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { lstat, mkdir, open, opendir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { audit } from "./audit.ts";
import { type AutomationLink, CASE_KEY, caseFields, caseInBaseline, caseInCycle, deleteCaseRow, getCase, linkRequirements, requirementFields, type TestCase } from "./cases.ts";
import { type Db, getMeta, setMeta, transaction } from "./db.ts";
import { notifyShare } from "./notifications.ts";
import { createProject, getProject, NotFoundError, type Project } from "./projects.ts";
import { deleteRequirementRow } from "./proposals.ts";
import { InputError, text } from "./validate.ts";

// Shared folders between local installs (TB-032, ADR 0018): one JSON file per case and requirement, merged three-way
// against the content hash at the last sync (share_state.base_hash). The folder is untrusted input from teammates.

export interface SyncResult {
  at: string;
  ok: boolean;
  error?: "share-folder-unavailable" | "share-folder-invalid" | "tester-name-required";
  written: number;
  applied: number;
  conflicts: number;
  skipped: Array<{ file: string; field: string; error: string }>;
  attention: Array<{ file: string; reason: "invalid-json" | "conflict-markers" | "conflicted-copy" | "unknown-file" | "too-large" | "folder-too-large" }>;
}

export interface ShareItem {
  shareId: string;
  caseId: string | null;
  key: string;
  state: "pending" | "conflict" | "key-clash" | "kept";
  reason: "changed-both" | "deleted-remote" | "has-results" | "in-baseline" | null;
  by: string | null;
  at: string | null;
}

export interface ShareStatus {
  folder: string | null;
  lastSync: SyncResult | null;
  items: ShareItem[];
}

const SHARE_FORMAT = "test-bench.share.v1";
const CASE_FORMAT = "test-bench.case.v1";
// Written only when a template v2 field is not default (ADR 0030); a reader takes both.
const CASE_FORMAT_V2 = "test-bench.case.v2";
const REQUIREMENT_FORMAT = "test-bench.requirement.v1";
const MANIFEST = "test-bench.json";
const MAX_FILE_BYTES = 8 * 1024 * 1024;
/**
 * A sync holds the folder's content in memory: above these (entries per subfolder, bytes read per sync) a teammate's
 * folder is refused instead of exhausting it. Tests lower them.
 */
export const SHARE_LIMITS = { files: 20_000, bytes: 256 * 1024 * 1024 };
const MAX_AHEAD_MS = 24 * 60 * 60 * 1000;
// shortcut: a case file carries its newest 1000 versions only; older ones stay in the local history. Raise it when a case needs more.
const MAX_HISTORY = 1000;
const MAX_LIST = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CASE_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;
const UUID_START = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const REQUIREMENT_NAME = /^[0-9a-f]{32}\.json$/;

/** A case's fields as read from a file; history entries never hold a link. */
type Content = Omit<ReturnType<typeof caseFields>, "automation"> & { automation: AutomationLink | null };
type Requirement = { key: string; title: string; url: string | null };
type Detail = { reason?: string; by?: string; at?: string; key?: string };
type State = { base: string | null; state: string; detail: Detail };
type Live = { deleted: false; data: Content; by: string; at: string; history: Array<{ at: string; author: string; data: Content }> };
type Gone = { deleted: true; key: string; by: string; at: string };
type RemoteCase = Live | Gone;
/** A case as a sync keeps it in memory: its history is read again when the case is applied. */
type Listed = Omit<Live, "history"> | Gone;
type RemoteRequirement = { deleted: false; data: Requirement; by: string; at: string } | { deleted: true; key: string; by: string; at: string };
type Read =
  | { item: RemoteCase | RemoteRequirement }
  | { reason: SyncResult["attention"][number]["reason"] }
  | { field: string; error: string }
  | null;
type Folder = { path: string; sharedProjectId: string };

// --- Tester name ---

export function getTesterName(db: Db): string | null {
  return getMeta(db, "tester_name") ?? null;
}

export function setTesterName(db: Db, name: unknown): string {
  const value = text(name, "name", 80);
  setMeta(db, "tester_name", value);
  return value;
}

/** The [user] name of ~/.gitconfig, else the OS user name, else "". */
export function suggestTesterName(): string {
  try {
    // shortcut: reads ~/.gitconfig only (no includes, no repository config, no git process); enough for a prefill.
    let user = false;
    for (const line of readFileSync(join(homedir(), ".gitconfig"), "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith("[")) user = /^\[user\]$/i.test(trimmed);
      const name = user ? /^name\s*=\s*"?([^"]*)"?\s*$/i.exec(trimmed)?.[1]?.trim() : undefined;
      if (name) return name.slice(0, 80);
    }
  } catch {
    // No .gitconfig: fall back to the OS user.
  }
  try {
    return userInfo().username.slice(0, 80);
  } catch {
    return "";
  }
}

// --- Content, hashes and files ---

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

const V1_FIELDS = 11;

/**
 * The shared fields in file order; requirement keys sorted so both sides hash the same. A template v2 field (step data too)
 * only when not default, so a default case keeps today's v1 file and hash (ADR 0030).
 */
function content(data: object) {
  const value = data as Partial<Content>;
  const link = value.automation;
  return {
    key: value.key!,
    title: value.title!,
    folder: value.folder ?? "",
    category: value.category!,
    priority: value.priority!,
    owner: value.owner ?? "",
    preconditions: value.preconditions ?? [],
    steps: (value.steps ?? []).map((step) =>
      step.data ? { action: step.action, expected: step.expected, data: step.data } : { action: step.action, expected: step.expected },
    ),
    tags: value.tags ?? [],
    status: value.status!,
    requirementKeys: [...(value.requirementKeys ?? [])].sort(),
    ...(value.objective ? { objective: value.objective } : {}),
    ...(value.testData?.length ? { testData: value.testData } : {}),
    ...(value.postconditions?.length ? { postconditions: value.postconditions } : {}),
    ...(value.riskKeys?.length ? { riskKeys: value.riskKeys } : {}),
    ...(value.executionType && value.executionType !== "manual" ? { executionType: value.executionType } : {}),
    ...(value.estimateMinutes != null ? { estimateMinutes: value.estimateMinutes } : {}),
    ...(link ? { automation: { specFile: link.specFile, testTitle: link.testTitle, commit: link.commit ?? null, forVersion: link.forVersion } } : {}),
  };
}

/** True when the content needs the v2 file: a field beyond the 11 of v1, or step data. */
const isV2 = (value: ReturnType<typeof content>) => Object.keys(value).length > V1_FIELDS || value.steps.some((step) => "data" in step);
/** The sync hash: covers the automation link (ADR 0030). */
const caseHash = (data: object) => sha256(JSON.stringify(content(data)));
/** The version comparison: the link is not versioned content (ADR 0029). */
const versionHash = (data: object) => caseHash({ ...data, automation: null });
const linkJson = (data: object) => {
  const link = content(data).automation;
  return link ? JSON.stringify(link) : null;
};
const requirementHash = (data: Requirement) => sha256(JSON.stringify({ key: data.key, title: data.title, url: data.url }));
const caseFile = (shareId: string) => `cases/${shareId}.json`;
const requirementFile = (key: string) => `requirements/${sha256(key).slice(0, 32)}.json`;
const serialize = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const fold = (path: string) => (process.platform === "win32" || process.platform === "darwin" ? path.toLowerCase() : path);
const samePath = (a: string, b: string) => fold(a) === fold(b);
const inside = (child: string, parent: string) => samePath(child, parent) || fold(child).startsWith(fold(parent.endsWith(sep) ? parent : parent + sep));
const now = () => new Date().toISOString();

/** A file system error (the folder went away, a permission); SQLite errors carry ERR_ codes and are not one. */
function ioError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return !(error instanceof InputError) && typeof code === "string" && !code.startsWith("ERR_");
}

/**
 * Runs `work` over `items`, 16 at a time: file I/O dominates a sync of thousands of files. Database work between awaits
 * stays synchronous, so items never interleave inside a decision. The first error stops the rest and is thrown.
 */
async function pool<T>(items: T[], work: (item: T, index: number) => Promise<void>) {
  let next = 0;
  let failed = false;
  let failure: unknown;
  await Promise.all(
    Array.from({ length: Math.min(16, items.length) }, async () => {
      while (!failed && next < items.length) {
        const index = next++;
        try {
          await work(items[index]!, index);
        } catch (error) {
          if (!failed) [failed, failure] = [true, error];
        }
      }
    }),
  );
  if (failed) throw failure;
}

function note<T>(list: T[], item: T) {
  if (list.length < MAX_LIST) list.push(item);
}

function iso(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length > 40 || !/^\d{4}-\d{2}-\d{2}T/.test(value) || Number.isNaN(Date.parse(value)))
    throw new InputError(field, "invalid");
  // A date far ahead would stay on top of every history and list; a day covers clocks set wrong.
  if (Date.parse(value) > Date.now() + MAX_AHEAD_MS) throw new InputError(field, "date-in-future");
  return value;
}

/** A v1 file holds no template v2 field (ADR 0030): any it carries is ignored, step data included. */
function withoutV2(data: Record<string, unknown>): Record<string, unknown> {
  const { objective, testData, postconditions, riskKeys, executionType, estimateMinutes, automation, steps, ...rest } = data;
  return { ...rest, steps: Array.isArray(steps) ? steps.map((step) => (step && typeof step === "object" ? { ...step, data: undefined } : step)) : steps };
}

function parseCase(file: Record<string, unknown>, v1 = false): RemoteCase {
  const by = text(file.updatedBy ?? "", "updatedBy", 80, false);
  const at = iso(file.updatedAt, "updatedAt");
  if (file.deleted === true) return { deleted: true, key: text(file.key, "key", 40), by, at };
  const data = caseFields(v1 ? withoutV2(file) : file);
  // The writer always pins the link; a file without forVersion is not ours.
  if (data.automation && data.automation.forVersion === undefined) throw new InputError("automation", "invalid");
  const raw = file.history ?? [];
  if (!Array.isArray(raw) || raw.length > MAX_HISTORY) throw new InputError("history", "invalid");
  const history = raw.map((entry: Record<string, unknown> | null) => {
    try {
      return { at: iso(entry?.at, "history"), author: text(entry?.author ?? "", "history", 80, false), data: caseFields(((v1 ? withoutV2((entry?.data ?? {}) as Record<string, unknown>) : entry?.data) ?? {}) as Record<string, unknown>, { snapshot: true }) as Content };
    } catch (error) {
      if (error instanceof InputError) throw new InputError("history", error.code);
      throw error;
    }
  });
  return { deleted: false, data: data as Content, by, at, history };
}

function parseRequirement(file: Record<string, unknown>): RemoteRequirement {
  const by = text(file.updatedBy ?? "", "updatedBy", 80, false);
  const at = iso(file.updatedAt, "updatedAt");
  if (file.deleted === true) return { deleted: true, key: requirementFields({ key: file.key, title: "-" }).key, by, at };
  return { deleted: false, data: requirementFields({ key: file.key, title: file.title, url: file.url ?? undefined }), by, at };
}

/** Stops a sync whose folder is above SHARE_LIMITS; `dir` is the subfolder being read. */
class FolderTooLarge extends Error {
  readonly dir: string;
  constructor(dir: string) {
    super("share-folder-too-large");
    this.dir = dir;
  }
}

// O_NOFOLLOW where the platform has it (not Windows); O_NONBLOCK so a FIFO swapped in never blocks the open.
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/**
 * A regular file's text, at most `max` bytes, read through one handle: the handle is checked, so a link or device swapped
 * in after the lstat is never read past `max`. `charge` gets the size before the read (and may throw to stop).
 */
async function readRegular(path: string, max: number, charge?: (size: number) => void): Promise<{ text: string } | "missing" | "not-file" | "too-large"> {
  const info = await entry(path);
  if (!info) return "missing";
  if (!info.isFile()) return "not-file";
  if (info.size > max) return "too-large";
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, READ_FLAGS);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT") return "missing";
    if (code === "ELOOP") return "not-file";
    throw error;
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) return "not-file";
    if (opened.size > max) return "too-large";
    charge?.(opened.size);
    const chunks: Buffer[] = [];
    let total = 0;
    // `end` is inclusive: at most max + 1 bytes, so a file grown since the stat shows as too large.
    for await (const chunk of handle.createReadStream({ start: 0, end: max, autoClose: false }) as AsyncIterable<Buffer>) {
      chunks.push(chunk);
      total += chunk.length;
    }
    return total > max ? "too-large" : { text: Buffer.concat(chunks).toString("utf8") };
  } finally {
    await handle.close();
  }
}

/** One file of the folder (`cases/x.json`); null when it is missing or not a regular file. I/O errors propagate. */
async function readItem(folder: string, file: string, charge?: (size: number) => void): Promise<Read> {
  const [dir, name] = file.split("/") as [string, string];
  const isCase = dir === "cases";
  if (!(isCase ? CASE_NAME : REQUIREMENT_NAME).test(name)) return { reason: isCase && UUID_START.test(name) ? "conflicted-copy" : "unknown-file" };
  const read = await readRegular(join(folder, dir, name), MAX_FILE_BYTES, charge);
  if (read === "missing" || read === "not-file") return null;
  if (read === "too-large") return { reason: "too-large" };
  const raw = read.text;
  if (/^(<<<<<<<|>>>>>>>)/m.test(raw)) return { reason: "conflict-markers" };
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(raw);
  } catch {
    return { reason: "invalid-json" };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { reason: "unknown-file" };
  try {
    if (isCase) return (value.format === CASE_FORMAT || value.format === CASE_FORMAT_V2) && value.id === name.slice(0, -5) ? { item: parseCase(value, value.format === CASE_FORMAT) } : { reason: "unknown-file" };
    if (value.format !== REQUIREMENT_FORMAT) return { reason: "unknown-file" };
    const item = parseRequirement(value);
    return requirementFile(item.deleted ? item.key : item.data.key) === file ? { item } : { reason: "unknown-file" };
  } catch (error) {
    if (error instanceof InputError) return { field: error.field, error: error.code };
    throw error;
  }
}

/** Every case (by share id) and requirement (by file) of the folder; null marks a file present but not usable this sync. */
async function readFolder(folder: string, result: SyncResult) {
  const cases = new Map<string, Listed | null>();
  const requirements = new Map<string, RemoteRequirement | null>();
  let left = SHARE_LIMITS.bytes;
  for (const dir of ["requirements", "cases"]) {
    const names: string[] = [];
    try {
      // Listed one entry at a time: a folder of millions of names is refused without holding them.
      let count = 0;
      for await (const item of await opendir(join(folder, dir))) {
        if (++count > SHARE_LIMITS.files) throw new FolderTooLarge(dir);
        names.push(item.name);
      }
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") continue;
      throw error;
    }
    const wanted = names.filter((name) => !name.startsWith(".") && name.endsWith(".json")).sort();
    const reads: Array<Read | { item: Listed }> = [];
    const charge = (size: number) => {
      if ((left -= size) < 0) throw new FolderTooLarge(dir);
    };
    await pool(wanted, async (name, index) => {
      const read = await readItem(folder, `${dir}/${name}`, charge);
      // Only the content stays in memory; syncOneCase reads the history again.
      if (read && "item" in read && dir === "cases" && !read.item.deleted) {
        const { history: _, ...listed } = read.item as Live;
        reads[index] = { item: listed };
      } else reads[index] = read;
    });
    for (const [index, name] of wanted.entries()) {
      const file = `${dir}/${name}`;
      const read = reads[index]!;
      if (!read) continue;
      if ("reason" in read) note(result.attention, { file, reason: read.reason });
      if ("field" in read) note(result.skipped, { file, field: read.field, error: read.error });
      const item = "item" in read ? read.item : null;
      if (dir === "cases" && CASE_NAME.test(name)) cases.set(name.slice(0, -5), item as Listed | null);
      if (dir === "requirements" && REQUIREMENT_NAME.test(name)) requirements.set(file, item as RemoteRequirement | null);
    }
  }
  return { cases, requirements };
}

/** The entry itself (links not followed); null when missing. */
const entry = (path: string) => lstat(path).catch((error) => ((error as { code?: string }).code === "ENOENT" ? null : Promise.reject(error)));

/** True when `path` exists but is not a real directory: a link could point the writes anywhere, the data directory included. */
async function notDirectory(path: string): Promise<boolean> {
  const info = await entry(path);
  return !!info && !info.isDirectory();
}

/** Writes atomically (dot-file in the same folder, then rename) and only when the bytes differ; true when written. */
async function writeItem(folder: string, file: string, body: string): Promise<boolean> {
  const target = join(folder, ...file.split("/"));
  // Only a regular file of at most the body's size is read: a teammate's link to a device or FIFO would hang; the rename replaces it.
  const current = await readRegular(target, Buffer.byteLength(body));
  if (typeof current === "object" && current.text === body) return false;
  // The folder itself may have been moved and replaced by a link since it was checked: no write lands elsewhere.
  if (!samePath(await realpath(folder), folder)) throw Object.assign(new Error("Share folder moved"), { code: "ENOTDIR" });
  await mkdir(dirname(target), { recursive: true });
  // Checked again right before writing: the subfolder may have become a link since unreachable() ran.
  if (await notDirectory(dirname(target))) throw Object.assign(new Error("Not a directory"), { code: "ENOTDIR" });
  const temporary = join(dirname(target), `.${basename(target)}.tmp-${randomBytes(6).toString("hex")}`);
  try {
    await writeFile(temporary, body, { flag: "wx" });
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return true;
}

/** The case file: whitelisted fields only, history sorted by time (AC5, AC7). */
function caseBody(db: Db, item: TestCase, shareId: string): string {
  const versions = db
    .prepare("SELECT version, data, created_at, author FROM case_versions WHERE case_id = ? ORDER BY created_at, version")
    .all(item.id) as Array<{ version: number; data: string; created_at: string; author: string }>;
  const history = versions
    .slice(-MAX_HISTORY)
    .map((row) => ({ version: row.version, at: row.created_at, author: row.author, data: content(JSON.parse(row.data)) }));
  // A case saved before a tester name existed is attributed to the tester who shares it (AC7).
  const updatedBy = item.updatedBy || (getTesterName(db) ?? "");
  const body = content(item);
  const format = isV2(body) || history.some((entry) => isV2(entry.data)) ? CASE_FORMAT_V2 : CASE_FORMAT;
  return serialize({ format, id: shareId, ...body, updatedBy, updatedAt: item.updatedAt, history });
}

// --- Local state ---

function folderOf(db: Db, projectId: string): Folder | null {
  const row = db.prepare("SELECT path, shared_project_id FROM share_folders WHERE project_id = ?").get(projectId) as
    | { path: string; shared_project_id: string }
    | undefined;
  return row ? { path: row.path, sharedProjectId: row.shared_project_id } : null;
}

function getState(db: Db, projectId: string, kind: string, shareId: string): State | null {
  const row = db.prepare("SELECT base_hash, state, detail FROM share_state WHERE project_id = ? AND kind = ? AND share_id = ?").get(projectId, kind, shareId) as
    | { base_hash: string | null; state: string; detail: string }
    | undefined;
  return row ? { base: row.base_hash, state: row.state, detail: JSON.parse(row.detail) } : null;
}

function setState(db: Db, projectId: string, kind: string, shareId: string, base: string | null, state = "synced", detail: Detail = {}) {
  db.prepare(
    "INSERT INTO share_state (project_id, kind, share_id, base_hash, state, detail) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET base_hash = excluded.base_hash, state = excluded.state, detail = excluded.detail",
  ).run(projectId, kind, shareId, base, state, JSON.stringify(detail));
}

function dropState(db: Db, projectId: string, kind: string, shareId: string) {
  db.prepare("DELETE FROM share_state WHERE project_id = ? AND kind = ? AND share_id = ?").run(projectId, kind, shareId);
}

/** A save not shared yet (AC25); conflicts and clashes keep their state. */
function markPending(db: Db, projectId: string, shareId: string) {
  db.prepare(
    "INSERT INTO share_state (project_id, kind, share_id, state) VALUES (?, 'case', ?, 'pending') ON CONFLICT DO UPDATE SET state = 'pending' WHERE share_state.state = 'synced'",
  ).run(projectId, shareId);
}

function localCase(db: Db, projectId: string, shareId: string): TestCase | null {
  const row = db.prepare("SELECT id FROM cases WHERE project_id = ? AND share_id = ?").get(projectId, shareId) as { id: string } | undefined;
  return row ? getCase(db, row.id) : null;
}

function localRequirement(db: Db, projectId: string, key: string) {
  return db.prepare("SELECT id, key, title, url, created_at FROM requirements WHERE project_id = ? AND key = ?").get(projectId, key) as
    | (Requirement & { id: string; created_at: string })
    | undefined;
}

/**
 * Records the content now in the folder as the base; a case saved again while the file was written stays pending (the
 * next sync shares it), and an item deleted here meanwhile keeps its delete.
 */
function written(db: Db, projectId: string, kind: "case" | "requirement", shareId: string, hash: string, key: string) {
  const local = kind === "case" ? localCase(db, projectId, shareId) : localRequirement(db, projectId, shareId);
  if (local) return setState(db, projectId, kind, shareId, hash, kind === "case" && caseHash(local) !== hash ? "pending" : "synced");
  const state = getState(db, projectId, kind, shareId);
  setState(db, projectId, kind, shareId, hash, "deleted", state?.state === "deleted" ? state.detail : { by: getTesterName(db) ?? "", at: now(), key });
}

async function writeCase(db: Db, projectId: string, folder: string, item: TestCase, shareId: string): Promise<boolean> {
  const hash = caseHash(item);
  const changed = await writeItem(folder, caseFile(shareId), caseBody(db, item, shareId));
  written(db, projectId, "case", shareId, hash, item.key);
  return changed;
}

function tombstone(format: string, id: string | null, detail: Detail) {
  return serialize({ format, ...(id ? { id } : {}), key: detail.key ?? "", deleted: true, updatedBy: detail.by ?? "", updatedAt: detail.at ?? now() });
}

/**
 * Inserts the history entries whose content this install does not have, numbered after its highest version in time order
 * (Q7). Existing numbers never change: results keep their case_version. Content alone identifies an entry: a teammate
 * rewriting times or authors must not add up to MAX_HISTORY versions at every sync; a return to older content is not
 * imported again (ensureVersion keeps the current content on top).
 */
function importHistory(db: Db, caseId: string, history: Live["history"]) {
  const rows = db.prepare("SELECT data FROM case_versions WHERE case_id = ?").all(caseId) as Array<{ data: string }>;
  const known = new Set(rows.map((row) => versionHash(JSON.parse(row.data))));
  let version = (db.prepare("SELECT MAX(version) AS v FROM case_versions WHERE case_id = ?").get(caseId) as { v: number | null }).v ?? 0;
  for (const entry of [...history].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))) {
    const id = versionHash(entry.data);
    if (known.has(id)) continue;
    known.add(id);
    version += 1;
    // A snapshot never holds the link (ADR 0029).
    const { automation: _, ...data } = entry.data;
    db.prepare("INSERT INTO case_versions (case_id, version, data, created_at, author) VALUES (?, ?, ?, ?, ?)").run(
      caseId,
      version,
      JSON.stringify({ ...data, version, updatedAt: entry.at, updatedBy: entry.author }),
      entry.at,
      entry.author,
    );
  }
}

/**
 * Adds a version unless both the highest-numbered and the newest version hold `data`, so the case's number and the top
 * of the history (listed by time) show the current content; sets cases.version to the highest. True when added.
 */
function ensureVersion(db: Db, caseId: string, data: object, at: string, author: string): boolean {
  const top = (order: string) =>
    db.prepare(`SELECT version, data FROM case_versions WHERE case_id = ? ORDER BY ${order} LIMIT 1`).get(caseId) as { version: number; data: string } | undefined;
  const [last, newest] = [top("version DESC"), top("created_at DESC, version DESC")];
  let version = last?.version ?? 0;
  const hash = versionHash(data);
  const added = !last || !newest || versionHash(JSON.parse(last.data)) !== hash || versionHash(JSON.parse(newest.data)) !== hash;
  if (added) {
    version += 1;
    db.prepare("INSERT INTO case_versions (case_id, version, data, created_at, author) VALUES (?, ?, ?, ?, ?)").run(
      caseId,
      version,
      JSON.stringify({ ...content({ ...data, automation: null }), version, updatedAt: at, updatedBy: author }),
      at,
      author,
    );
  }
  db.prepare("UPDATE cases SET version = ? WHERE id = ?").run(version, caseId);
  return added;
}

/** Creates (caseId null) or updates a local case from folder content, history included; returns the case id. */
function applyRemote(db: Db, projectId: string, shareId: string, caseId: string | null, data: Content, history: Live["history"], at: string, by: string): string {
  return transaction(db, () => {
    const id = caseId ?? randomUUID();
    const current = caseId ? getCase(db, caseId) : null;
    const link = linkJson(data);
    const linkChanged = !!current && linkJson(current) !== link;
    const linkAudit = () =>
      audit(db, "case.automation", id, { projectId, key: data.key, version: getCase(db, id).version, linked: !!link, source: "share", by });
    // forVersion is install-local (ADR 0029): a synced link ahead of the local version is lowered to it.
    const clampLink = () => {
      if (!data.automation || data.automation.forVersion <= getCase(db, id).version) return;
      db.prepare("UPDATE cases SET automation = ? WHERE id = ?").run(JSON.stringify({ ...JSON.parse(link!), forVersion: getCase(db, id).version }), id);
    };
    if (current && versionHash(current) === versionHash(data)) {
      // Only the link changed (ADR 0029, 0030): no version, updatedAt and updatedBy unchanged; the history still merges.
      db.prepare("UPDATE cases SET automation = ? WHERE id = ?").run(link, id);
      importHistory(db, id, history);
      ensureVersion(db, id, data, at, by);
      clampLink();
      if (linkChanged) linkAudit();
      return id;
    }
    const values = [
      data.key,
      data.title,
      data.folder,
      data.category,
      data.priority,
      data.owner,
      JSON.stringify(data.preconditions),
      JSON.stringify(data.steps),
      JSON.stringify(data.tags),
      data.status,
      data.objective,
      JSON.stringify(data.testData),
      JSON.stringify(data.postconditions),
      JSON.stringify(data.riskKeys),
      data.executionType,
      data.estimateMinutes,
      link,
    ];
    try {
      if (caseId)
        db.prepare(
          "UPDATE cases SET key = ?, title = ?, folder = ?, category = ?, priority = ?, owner = ?, preconditions = ?, steps = ?, tags = ?, status = ?, objective = ?, test_data = ?, postconditions = ?, risk_keys = ?, execution_type = ?, estimate_minutes = ?, automation = ?, updated_at = ?, updated_by = ? WHERE id = ?",
        ).run(...values, at, by, id);
      else
        db.prepare(
          "INSERT INTO cases (key, title, folder, category, priority, owner, preconditions, steps, tags, status, objective, test_data, postconditions, risk_keys, execution_type, estimate_minutes, automation, updated_at, updated_by, id, share_id, project_id, source, version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'import', 0, ?)",
        ).run(...values, at, by, id, shareId, projectId, history.reduce((first, entry) => (entry.at < first ? entry.at : first), at));
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint/.test(error.message)) throw new InputError("key", "taken");
      throw error;
    }
    linkRequirements(db, projectId, id, data.requirementKeys);
    importHistory(db, id, history);
    ensureVersion(db, id, data, at, by);
    clampLink();
    audit(db, caseId ? "case.update" : "case.create", id, { projectId, key: data.key, source: "share", by });
    if (linkChanged) linkAudit();
    return id;
  });
}

function deleteLocal(db: Db, projectId: string, item: TestCase, shareId: string, by: string) {
  transaction(db, () => {
    deleteCaseRow(db, item.id);
    dropState(db, projectId, "case", shareId);
    audit(db, "case.delete", item.id, { projectId, key: item.key, source: "share", by });
  });
}

// --- Folder checks ---

const invalid = () => new InputError("path", "share-folder-invalid");
const unavailable = () => new InputError("path", "share-folder-unavailable");

/** The folder's test-bench.json; null when there is none, InputError share-folder-invalid when it is not ours. */
async function readManifest(folder: string): Promise<{ projectId: string; name: string } | null> {
  const read = await readRegular(join(folder, MANIFEST), 64 * 1024);
  if (read === "missing") return null;
  if (typeof read !== "object") throw invalid();
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(read.text);
  } catch {
    throw invalid();
  }
  if (value?.format !== SHARE_FORMAT || typeof value.projectId !== "string" || !UUID.test(value.projectId)) throw invalid();
  try {
    return { projectId: value.projectId, name: text(value.name, "name", 80) };
  } catch {
    throw invalid();
  }
}

/**
 * The connect (projectId set) and join (null) checks, in the contract's order; nothing is written but a removed probe
 * file. A join needs a test-bench.json whose name no local project has (AC30: connect from that project instead).
 */
async function checkFolder(db: Db, dataDir: string, projectId: string | null, path: unknown) {
  if (!getTesterName(db)) throw new InputError("tester", "tester-name-required");
  const value = text(path, "path", 1024);
  if (!isAbsolute(value)) throw invalid();
  let real: string;
  try {
    real = await realpath(value);
  } catch {
    throw unavailable();
  }
  const data = await realpath(dataDir);
  if (inside(real, data) || inside(data, real)) throw invalid();
  try {
    if (!(await stat(real)).isDirectory()) throw unavailable();
  } catch {
    throw unavailable();
  }
  let manifest: Awaited<ReturnType<typeof readManifest>>;
  try {
    manifest = await readManifest(real);
  } catch (error) {
    throw error instanceof InputError ? error : unavailable();
  }
  if (projectId === null && !manifest) throw invalid();
  if (projectId === null && db.prepare("SELECT 1 FROM projects WHERE name = ?").get(manifest!.name)) throw new InputError("name", "taken");
  const others = db.prepare("SELECT path FROM share_folders WHERE project_id <> ?").all(projectId ?? "") as Array<{ path: string }>;
  if (others.some((row) => samePath(row.path, real))) throw invalid();
  if (manifest && db.prepare("SELECT 1 FROM share_folders WHERE shared_project_id = ? AND project_id <> ?").get(manifest.projectId, projectId ?? ""))
    throw invalid();
  const probe = join(real, `.test-bench-probe-${randomBytes(6).toString("hex")}`);
  try {
    await writeFile(probe, "", { flag: "wx" });
    await rm(probe, { force: true });
  } catch {
    throw unavailable();
  }
  return { real, manifest };
}

/** Why a connected folder cannot be synced now, or undefined (AC26). */
async function unreachable(folder: Folder): Promise<SyncResult["error"]> {
  try {
    if (!samePath(await realpath(folder.path), folder.path)) return "share-folder-invalid";
    for (const dir of ["cases", "requirements"]) if (await notDirectory(join(folder.path, dir))) return "share-folder-invalid";
    const manifest = await readManifest(folder.path);
    if (!manifest) return "share-folder-unavailable";
    if (manifest.projectId !== folder.sharedProjectId) return "share-folder-invalid";
    return undefined;
  } catch (error) {
    return error instanceof InputError ? "share-folder-invalid" : "share-folder-unavailable";
  }
}

// --- Sync ---

async function syncRequirement(db: Db, projectId: string, folder: string, key: string, remote: RemoteRequirement | null | undefined, result: SyncResult) {
  if (remote === null) return;
  const file = requirementFile(key);
  const local = localRequirement(db, projectId, key);
  const state = getState(db, projectId, "requirement", key);
  const writeLocal = async (item: Requirement & { created_at: string }) => {
    const body = serialize({ format: REQUIREMENT_FORMAT, key, title: item.title, url: item.url, updatedBy: getTesterName(db) ?? "", updatedAt: item.created_at });
    if (await writeItem(folder, file, body)) result.written += 1;
    written(db, projectId, "requirement", key, requirementHash(item), key);
  };
  // shortcut: requirements cannot be edited, so they have no conflicts: a change on both sides takes the folder's title
  // and URL, and a requirement linked here survives a teammate's delete. Add conflicts when requirements become editable.
  if (local) {
    const mine = requirementHash(local);
    if (!remote) return writeLocal(local);
    if (remote.deleted) {
      if (state?.base !== mine) return writeLocal(local);
      transaction(db, () => {
        deleteRequirementRow(db, local.id);
        dropState(db, projectId, "requirement", key);
        audit(db, "requirement.delete", local.id, { projectId, key, source: "share", by: remote.by });
      });
      result.applied += 1;
      return;
    }
    const theirs = requirementHash(remote.data);
    if (mine === theirs) return setState(db, projectId, "requirement", key, mine);
    if (state?.base === theirs) return writeLocal(local);
    transaction(db, () => {
      db.prepare("UPDATE requirements SET title = ?, url = ? WHERE id = ?").run(remote.data.title, remote.data.url, local.id);
      setState(db, projectId, "requirement", key, theirs);
    });
    result.applied += 1;
    return;
  }
  if (state?.state === "deleted" && (!remote || remote.deleted || requirementHash(remote.data) === state.base)) {
    if (!remote?.deleted && (await writeItem(folder, file, tombstone(REQUIREMENT_FORMAT, null, state.detail)))) result.written += 1;
    return dropState(db, projectId, "requirement", key);
  }
  if (!remote || remote.deleted) return state ? dropState(db, projectId, "requirement", key) : undefined;
  transaction(db, () => {
    const id = randomUUID();
    db.prepare("INSERT INTO requirements (id, project_id, key, title, url, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, projectId, key, remote.data.title, remote.data.url, remote.at);
    setState(db, projectId, "requirement", key, requirementHash(remote.data));
    audit(db, "requirement.create", id, { projectId, key, source: "share", by: remote.by });
  });
  result.applied += 1;
}

/** AC30: a folder case whose key belongs to a case never synced here becomes that case (same share id). */
function linkByKey(db: Db, projectId: string, cases: Map<string, Listed | null>) {
  for (const [shareId, remote] of cases) {
    if (!remote || remote.deleted || localCase(db, projectId, shareId) || getState(db, projectId, "case", shareId)?.state === "deleted") continue;
    const other = db
      .prepare(
        "SELECT c.id, c.share_id FROM cases c LEFT JOIN share_state s ON s.project_id = c.project_id AND s.kind = 'case' AND s.share_id = c.share_id WHERE c.project_id = ? AND c.key = ? AND s.base_hash IS NULL",
      )
      .get(projectId, remote.data.key) as { id: string; share_id: string } | undefined;
    if (!other || cases.has(other.share_id)) continue;
    transaction(db, () => {
      db.prepare("UPDATE cases SET share_id = ? WHERE id = ?").run(shareId, other.id);
      dropState(db, projectId, "case", other.share_id);
      dropState(db, projectId, "case", shareId);
    });
  }
}

/** The case file read again for its history; null when it no longer holds the listed content (the next sync takes it). */
async function withHistory(folder: string, shareId: string, listed: Omit<Live, "history">): Promise<Live | null> {
  const read = await readItem(folder, caseFile(shareId));
  const item = read && "item" in read ? (read.item as RemoteCase) : null;
  return item && !item.deleted && caseHash(item.data) === caseHash(listed.data) ? item : null;
}

async function syncOneCase(db: Db, projectId: string, folder: string, shareId: string, listed: Listed | null | undefined, result: SyncResult) {
  if (listed === null) return;
  // Before any decision: no await may split one (a save could land in between).
  const remote = listed && !listed.deleted ? await withHistory(folder, shareId, listed) : listed;
  if (remote === null) return;
  // Read right before deciding: a save may have happened during the previous item's awaits.
  const local = localCase(db, projectId, shareId);
  let state = getState(db, projectId, "case", shareId);
  if (local) {
    const mine = caseHash(local);
    const base = state?.base ?? null;
    if (!remote) {
      // A missing file is never a delete: write it again.
      if (await writeCase(db, projectId, folder, local, shareId)) result.written += 1;
      return;
    }
    if (remote.deleted) {
      const detail = { by: remote.by, at: remote.at };
      if (base !== mine) return setState(db, projectId, "case", shareId, base, "conflict", { reason: "deleted-remote", ...detail });
      // A release baseline records the case as tested (TB-075).
      if (caseInBaseline(db, local.id)) return setState(db, projectId, "case", shareId, base, "kept", { reason: "in-baseline", ...detail });
      // Any cycle row counts, run or not: deleting the case would cascade its cycle results away (TB-049). The reason code stays has-results.
      if (caseInCycle(db, local.id)) return setState(db, projectId, "case", shareId, base, "kept", { reason: "has-results", ...detail });
      deleteLocal(db, projectId, local, shareId, remote.by);
      result.applied += 1;
      return;
    }
    const theirs = caseHash(remote.data);
    if (mine === theirs) return setState(db, projectId, "case", shareId, mine);
    if (base && base === mine) {
      applyRemote(db, projectId, shareId, local.id, remote.data, remote.history, remote.at, remote.by);
      setState(db, projectId, "case", shareId, theirs);
      result.applied += 1;
      return;
    }
    if (base && base === theirs) {
      if (await writeCase(db, projectId, folder, local, shareId)) result.written += 1;
      return;
    }
    return setState(db, projectId, "case", shareId, base, "conflict", { reason: "changed-both", by: remote.by, at: remote.at });
  }
  if (state?.state === "deleted") {
    // Deleted here: tombstone, unless a teammate changed the case since (then it comes back below).
    if (!remote || remote.deleted || caseHash(remote.data) === state.base) {
      if (!remote?.deleted && (await writeItem(folder, caseFile(shareId), tombstone(CASE_FORMAT, shareId, state.detail)))) result.written += 1;
      return dropState(db, projectId, "case", shareId);
    }
  } else if (state) {
    // Clashes are recomputed each sync; any other state without a local case is stale.
    dropState(db, projectId, "case", shareId);
    state = null;
  }
  if (!remote || remote.deleted) return;
  if (db.prepare("SELECT 1 FROM cases WHERE project_id = ? AND key = ?").get(projectId, remote.data.key))
    return setState(db, projectId, "case", shareId, null, "key-clash", { by: remote.by, at: remote.at, key: remote.data.key });
  applyRemote(db, projectId, shareId, null, remote.data, remote.history, remote.at, remote.by);
  setState(db, projectId, "case", shareId, caseHash(remote.data));
  result.applied += 1;
}

/** Every local case's content hash by share id, in two queries. */
function localHashes(db: Db, projectId: string): Map<string, string> {
  const keys = new Map<string, string[]>();
  for (const row of db
    .prepare("SELECT cr.case_id, r.key FROM case_requirements cr JOIN requirements r ON r.id = cr.requirement_id WHERE r.project_id = ?")
    .all(projectId) as Array<{ case_id: string; key: string }>)
    keys.set(row.case_id, [...(keys.get(row.case_id) ?? []), row.key]);
  const rows = db.prepare("SELECT * FROM cases WHERE project_id = ?").all(projectId) as Array<Record<string, string>>;
  return new Map(
    rows.map((row) => [
      row.share_id!,
      caseHash({
        ...row,
        preconditions: JSON.parse(row.preconditions!),
        steps: JSON.parse(row.steps!),
        tags: JSON.parse(row.tags!),
        requirementKeys: keys.get(row.id!) ?? [],
        testData: JSON.parse(row.test_data!),
        postconditions: JSON.parse(row.postconditions!),
        riskKeys: JSON.parse(row.risk_keys!),
        executionType: row.execution_type,
        estimateMinutes: row.estimate_minutes,
        automation: row.automation ? JSON.parse(row.automation) : null,
      }),
    ]),
  );
}

async function syncFolder(db: Db, projectId: string, folder: string, result: SyncResult, link: boolean) {
  const files = await readFolder(folder, result);
  // Requirements first: cases name them.
  const requirementKeys = new Set<string>();
  for (const row of db.prepare("SELECT key FROM requirements WHERE project_id = ?").all(projectId) as Array<{ key: string }>) requirementKeys.add(row.key);
  for (const row of db.prepare("SELECT share_id FROM share_state WHERE project_id = ? AND kind = 'requirement'").all(projectId) as Array<{ share_id: string }>)
    requirementKeys.add(row.share_id);
  for (const item of files.requirements.values()) if (item) requirementKeys.add(item.deleted ? item.key : item.data.key);
  // A field error of one item (an unknown requirement, a key taken by a rename) skips that item only.
  const each = (ids: string[], file: (id: string) => string, work: (id: string) => Promise<void>) =>
    pool(ids, async (id) => {
      try {
        await work(id);
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        note(result.skipped, { file: file(id), field: error.field, error: error.code });
      }
    });
  await each([...requirementKeys].sort(), requirementFile, (key) => syncRequirement(db, projectId, folder, key, files.requirements.get(requirementFile(key)), result));
  // Only on connect: later, a case with no base was never written to the folder (offline, import, AI agent) and a same-key file is a teammate's other case.
  if (link) linkByKey(db, projectId, files.cases);
  // Local cases first: their renames and deletes free the keys that incoming cases may take.
  const local = (db.prepare("SELECT share_id FROM cases WHERE project_id = ?").all(projectId) as Array<{ share_id: string }>).map((row) => row.share_id).sort();
  const incoming = new Set(files.cases.keys());
  for (const row of db.prepare("SELECT share_id FROM share_state WHERE project_id = ? AND kind = 'case'").all(projectId) as Array<{ share_id: string }>)
    incoming.add(row.share_id);
  for (const shareId of local) incoming.delete(shareId);
  // Fast path (AC28): items already in step need no per-item reads or writes. Skipping is never destructive: a save
  // made during this sync is marked pending by the save hook and shared by the next sync.
  const inStep = new Set<string>();
  const bases = new Map(
    (db.prepare("SELECT share_id, base_hash FROM share_state WHERE project_id = ? AND kind = 'case' AND state = 'synced'").all(projectId) as Array<{ share_id: string; base_hash: string | null }>).map(
      (row) => [row.share_id, row.base_hash],
    ),
  );
  for (const [shareId, hash] of localHashes(db, projectId)) {
    const remote = files.cases.get(shareId);
    if (remote && !remote.deleted && bases.get(shareId) === hash && caseHash(remote.data) === hash) inStep.add(shareId);
  }
  const syncId = async (shareId: string) => {
    if (!inStep.has(shareId)) await syncOneCase(db, projectId, folder, shareId, files.cases.get(shareId), result);
  };
  await each(local, caseFile, syncId);
  await each([...incoming].sort(), caseFile, syncId);
}

const conflictsOf = (db: Db, projectId: string): number =>
  (db.prepare("SELECT count(*) AS n FROM share_state WHERE project_id = ? AND state = 'conflict'").get(projectId) as { n: number }).n;

function finish(db: Db, projectId: string, result: SyncResult): SyncResult {
  result.ok = !result.error;
  result.at = now();
  result.conflicts = conflictsOf(db, projectId);
  db.prepare("UPDATE share_folders SET last_sync = ? WHERE project_id = ?").run(JSON.stringify(result), projectId);
  return result;
}

const emptyResult = (): SyncResult => ({ at: now(), ok: true, written: 0, applied: 0, conflicts: 0, skipped: [], attention: [] });

/** A full sync of one project (open, "Sync now"); stores the result as last_sync. `link` (connect only) joins same-key cases (AC30). */
export async function syncProject(db: Db, projectId: string, options: { link?: boolean } = {}): Promise<SyncResult> {
  getProject(db, projectId);
  const folder = folderOf(db, projectId);
  if (!folder) throw new InputError("path", "share-folder-not-set");
  const result = emptyResult();
  const before = conflictsOf(db, projectId);
  if (!getTesterName(db)) {
    finish(db, projectId, { ...result, error: "tester-name-required" });
    throw new InputError("tester", "tester-name-required");
  }
  result.error = await unreachable(folder);
  if (!result.error)
    try {
      await syncFolder(db, projectId, folder.path, result, options.link === true);
    } catch (error) {
      if (error instanceof FolderTooLarge) {
        // Refused whole; the notes of the files read before the stop would only mislead.
        Object.assign(result, { error: "share-folder-invalid", skipped: [], attention: [{ file: error.dir, reason: "folder-too-large" }] });
      } else if (ioError(error)) result.error = "share-folder-unavailable";
      else throw error;
    }
  if (!result.error) delete result.error;
  const ended = finish(db, projectId, result);
  if (ended.conflicts > before) notifyShare(db, projectId, ended.conflicts, ended.at);
  return ended;
}

/** The projects with a folder, for the sync at start. */
export function sharedProjectIds(db: Db): string[] {
  return (db.prepare("SELECT project_id FROM share_folders ORDER BY project_id").all() as Array<{ project_id: string }>).map((row) => row.project_id);
}

/** A save during a running sync: only flagged, the next sync shares it (AC25). Projects without a folder are left alone. */
export function markSharePending(db: Db, caseId: string) {
  const row = db.prepare("SELECT c.project_id, c.share_id FROM cases c JOIN share_folders f ON f.project_id = c.project_id WHERE c.id = ?").get(caseId) as
    | { project_id: string; share_id: string }
    | undefined;
  if (row) markPending(db, row.project_id, row.share_id);
}

/** Save hook (AC24, AC25): writes the case file when the folder still holds the last synced content; else marks it pending. */
export async function syncCase(db: Db, caseId: string): Promise<void> {
  const row = db.prepare("SELECT project_id, share_id FROM cases WHERE id = ?").get(caseId) as { project_id: string; share_id: string } | undefined;
  const folder = row && folderOf(db, row.project_id);
  if (!row || !folder) return;
  const { project_id: projectId, share_id: shareId } = row;
  try {
    if (getTesterName(db) && !(await unreachable(folder))) {
      const read = await readItem(folder.path, caseFile(shareId));
      const local = localCase(db, projectId, shareId);
      if (!local) return;
      const remote = read && "item" in read ? (read.item as RemoteCase) : undefined;
      const theirs = remote && !remote.deleted ? caseHash(remote.data) : undefined;
      if (theirs === caseHash(local)) return setState(db, projectId, "case", shareId, theirs);
      if (read === null || (theirs && theirs === getState(db, projectId, "case", shareId)?.base)) {
        await writeCase(db, projectId, folder.path, local, shareId);
        return;
      }
    }
  } catch (error) {
    if (!ioError(error)) throw error;
  }
  markPending(db, projectId, shareId);
}

/** Delete hook: writes the tombstone when the folder still holds the last synced content; else the next sync decides. */
export async function syncDeletedCase(db: Db, projectId: string, shareId: string): Promise<void> {
  const folder = folderOf(db, projectId);
  const state = folder && getState(db, projectId, "case", shareId);
  if (!folder || state?.state !== "deleted") return;
  try {
    if (await unreachable(folder)) return;
    const read = await readItem(folder.path, caseFile(shareId));
    const remote = read && "item" in read ? (read.item as RemoteCase) : undefined;
    if (read !== null && !remote?.deleted && !(remote && caseHash(remote.data) === state.base)) return;
    if (!remote?.deleted) await writeItem(folder.path, caseFile(shareId), tombstone(CASE_FORMAT, shareId, state.detail));
    if (!localCase(db, projectId, shareId)) dropState(db, projectId, "case", shareId);
  } catch (error) {
    if (!ioError(error)) throw error;
  }
}

export function shareStatus(db: Db, projectId: string): ShareStatus {
  getProject(db, projectId);
  const row = db.prepare("SELECT path, last_sync FROM share_folders WHERE project_id = ?").get(projectId) as { path: string; last_sync: string | null } | undefined;
  const rows = db
    .prepare(
      `SELECT s.share_id, s.state, s.detail, c.id AS case_id, c.key FROM share_state s
       LEFT JOIN cases c ON c.project_id = s.project_id AND c.share_id = s.share_id
       WHERE s.project_id = ? AND s.kind = 'case' AND s.state IN ('pending', 'conflict', 'key-clash', 'kept')`,
    )
    .all(projectId) as Array<{ share_id: string; state: ShareItem["state"]; detail: string; case_id: string | null; key: string | null }>;
  const items = rows.map((item): ShareItem => {
    const detail = JSON.parse(item.detail) as Detail;
    const clash = item.state === "key-clash";
    return {
      shareId: item.share_id,
      caseId: clash ? null : item.case_id,
      key: (clash ? detail.key : item.key) ?? detail.key ?? "",
      state: item.state,
      reason: (detail.reason as ShareItem["reason"]) ?? null,
      by: detail.by ?? null,
      at: detail.at ?? null,
    };
  });
  return { folder: row?.path ?? null, lastSync: row?.last_sync ? JSON.parse(row.last_sync) : null, items: items.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) };
}

/** Sets or changes the project's folder (AC1-AC4, AC30) and runs the first sync. */
export async function connectShareFolder(db: Db, dataDir: string, projectId: string, path: unknown): Promise<SyncResult> {
  const project = getProject(db, projectId);
  const { real, manifest } = await checkFolder(db, dataDir, projectId, path);
  let wrote = false;
  if (!manifest)
    try {
      wrote = await writeItem(real, MANIFEST, serialize({ format: SHARE_FORMAT, projectId, name: project.name }));
    } catch {
      throw unavailable();
    }
  const current = folderOf(db, projectId);
  transaction(db, () => {
    // Merge bases belong to the folder they were taken from.
    if (current && !samePath(current.path, real)) db.prepare("DELETE FROM share_state WHERE project_id = ?").run(projectId);
    db.prepare(
      "INSERT INTO share_folders (project_id, path, shared_project_id) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET path = excluded.path, shared_project_id = excluded.shared_project_id",
    ).run(projectId, real, manifest?.projectId ?? projectId);
    audit(db, "share.connect", projectId, { projectId });
  });
  const result = await syncProject(db, projectId, { link: true });
  if (!wrote) return result;
  result.written += 1;
  return finish(db, projectId, result);
}

/** Stops sharing; the folder's files are never touched. */
export function disconnectShareFolder(db: Db, projectId: string) {
  getProject(db, projectId);
  transaction(db, () => {
    db.prepare("DELETE FROM share_state WHERE project_id = ?").run(projectId);
    db.prepare("DELETE FROM share_folders WHERE project_id = ?").run(projectId);
    audit(db, "share.disconnect", projectId, { projectId });
  });
}

/** "Keep mine", "take theirs" or "rename" for one item (AC15, AC16, AC17, AC21). */
export async function resolveShare(db: Db, projectId: string, input: { shareId: unknown; choice: unknown; key?: unknown }): Promise<void> {
  getProject(db, projectId);
  const folder = folderOf(db, projectId);
  if (!folder) throw new InputError("path", "share-folder-not-set");
  const shareId = typeof input.shareId === "string" && UUID.test(input.shareId) ? input.shareId : null;
  const state = shareId ? getState(db, projectId, "case", shareId) : null;
  if (!shareId || !state || !["conflict", "key-clash", "kept"].includes(state.state)) throw new NotFoundError("share item");
  if (!(state.state === "key-clash" ? ["rename"] : ["mine", "theirs"]).includes(input.choice as string)) throw new InputError("choice", "invalid");
  const tester = getTesterName(db);
  if (!tester) throw new InputError("tester", "tester-name-required");
  if (await unreachable(folder)) throw unavailable();
  try {
    const read = await readItem(folder.path, caseFile(shareId));
    const remote = read && "item" in read ? (read.item as RemoteCase) : undefined;
    const live = remote && !remote.deleted ? remote : undefined;
    const local = localCase(db, projectId, shareId);
    if (input.choice === "rename") {
      if (!live) throw new NotFoundError("share item");
      const key = text(input.key, "key", 40);
      if (!CASE_KEY.test(key)) throw new InputError("key", "invalid-case-key");
      const id = applyRemote(db, projectId, shareId, null, { ...live.data, key }, live.history, now(), tester);
      await writeCase(db, projectId, folder.path, getCase(db, id), shareId);
      return;
    }
    if (!local) throw new NotFoundError("share item");
    if (input.choice === "mine") {
      // The teammate's versions stay readable with their names; the local content becomes the newest version (AC15).
      if (live)
        transaction(db, () => {
          importHistory(db, local.id, live.history);
          const at = now();
          if (ensureVersion(db, local.id, local, at, tester)) db.prepare("UPDATE cases SET updated_at = ?, updated_by = ? WHERE id = ?").run(at, tester, local.id);
        });
      await writeCase(db, projectId, folder.path, getCase(db, local.id), shareId);
      return;
    }
    if (live) {
      // The teammate's content becomes the newest local version, dated now so it tops the history (AC16).
      applyRemote(db, projectId, shareId, local.id, live.data, live.history, now(), live.by);
      setState(db, projectId, "case", shareId, caseHash(live.data));
    } else if (state.detail.reason === "changed-both") throw new InputError("choice", "invalid");
    else deleteLocal(db, projectId, local, shareId, state.detail.by ?? "");
  } catch (error) {
    if (ioError(error)) throw unavailable();
    throw error;
  }
}

/** A new project from a shared folder (AC29): named as its test-bench.json, every case and requirement imported. */
export async function joinShareFolder(
  db: Db,
  dataDir: string,
  path: unknown,
  onProject?: (projectId: string) => void,
): Promise<{ project: Project; imported: { cases: number; requirements: number }; result: SyncResult }> {
  const { real, manifest } = await checkFolder(db, dataDir, null, path);
  if (!manifest) throw invalid();
  const project = transaction(db, () => {
    const created = createProject(db, { name: manifest.name });
    db.prepare("INSERT INTO share_folders (project_id, path, shared_project_id) VALUES (?, ?, ?)").run(created.id, real, manifest.projectId);
    audit(db, "share.connect", created.id, { projectId: created.id });
    return created;
  });
  onProject?.(project.id);
  const result = await syncProject(db, project.id);
  const count = (table: string) => (db.prepare(`SELECT count(*) AS n FROM ${table} WHERE project_id = ?`).get(project.id) as { n: number }).n;
  return { project, imported: { cases: count("cases"), requirements: count("requirements") }, result };
}
