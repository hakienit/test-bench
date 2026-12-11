import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";

export interface GitEntry { type: "file" | "folder" | "other"; mtimeMs: number | undefined; ctimeMs: number | undefined; content: string }
export type GitChange = { kind: "added" | "removed" | "modified"; path: string };

/** Content kept as text up to here; a longer file adds its size and a SHA-256 of all of it, so it still compares in full. */
const MAX_CONTENT = 1024 * 1024;
// Neither follows a link put there nor waits on a FIFO swapped in after lstat (both 0 on Windows, which has neither).
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** A regular file's entry, read through one descriptor; anything else at the path (link, FIFO, device) is "other". */
async function readEntry(path: string): Promise<GitEntry | null> {
  const handle = await open(path, OPEN_FLAGS).catch(() => null);
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { type: "other", mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, content: "" };
    const hash = createHash("sha256");
    const head: Buffer[] = [];
    let size = 0;
    const chunk = Buffer.alloc(64 * 1024);
    for (let read; (read = (await handle.read(chunk, 0, chunk.length, null)).bytesRead) > 0; size += read) {
      hash.update(chunk.subarray(0, read));
      if (size < MAX_CONTENT) head.push(Buffer.from(chunk.subarray(0, Math.min(read, MAX_CONTENT - size))));
    }
    // latin1 keeps every byte distinct (utf8 would turn different invalid bytes into the same character).
    const content = Buffer.concat(head).toString("latin1") + (size > MAX_CONTENT ? `\0size ${size} sha256 ${hash.digest("hex")}` : "");
    return { type: "file", mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, content };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Every entry in a git directory, its root included as ".", keyed by its "/"-separated relative path. Links, FIFOs and
 * the like are "other": never followed or read, so only regular files have content. A root that is not a real folder is
 * one "other" entry and is not listed.
 */
export async function gitEntries(gitDir: string): Promise<Map<string, GitEntry>> {
  const root = await lstat(gitDir).catch(() => null);
  const entries = root?.isDirectory() ? await readdir(gitDir, { recursive: true, withFileTypes: true }).catch(() => []) : [];
  const result = new Map<string, GitEntry>();
  await Promise.all(
    [gitDir, ...entries.map((entry) => join(entry.parentPath, entry.name))].map(async (path) => {
      const info = path === gitDir ? root : await lstat(path).catch(() => null);
      const listed = { type: info?.isDirectory() ? "folder" : "other", mtimeMs: info?.mtimeMs, ctimeMs: info?.ctimeMs, content: "" } as const;
      result.set(relative(gitDir, path).split(sep).join("/") || ".", (info?.isFile() && (await readEntry(path))) || listed);
    }),
  );
  return result;
}

// One JSON line per entry: content with a line break cannot pass for another entry.
const serialize = (entries: Map<string, GitEntry>) =>
  [...entries].map(([path, entry]) => JSON.stringify([path, entry.type, entry.mtimeMs ?? null, entry.ctimeMs ?? null, entry.content])).sort().join("\n");

/** Every name, type, content and change time in a git directory, its root included, so any write there shows, even one put back after. */
export async function gitSnapshot(gitDir: string) {
  return serialize(await gitEntries(gitDir));
}

/** True only when both maps hold the same paths with the same type, content, mtime and ctime. */
export function sameGitEntries(before: Map<string, GitEntry>, after: Map<string, GitEntry>) {
  return gitChanges(before, after).length === 0;
}

/** Every path in before or after whose entry differs in any field, sorted by path. */
export function gitChanges(before: Map<string, GitEntry>, after: Map<string, GitEntry>): GitChange[] {
  const changes: GitChange[] = [];
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(path);
    const now = after.get(path);
    if (!old) changes.push({ kind: "added", path });
    else if (!now) changes.push({ kind: "removed", path });
    else if (old.type !== now.type || old.content !== now.content || old.mtimeMs !== now.mtimeMs || old.ctimeMs !== now.ctimeMs) changes.push({ kind: "modified", path });
  }
  return changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

// JSON leaves these raw: DEL, C1 controls, zero-width and bidi controls, line and paragraph separators.
const INVISIBLE = /[\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g;
const quote = (path: string) => JSON.stringify(path).replace(INVISIBLE, (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));

/**
 * One line for a failed git-directory check: the first 20 changes, each path cut to 120 characters and JSON-quoted with
 * invisible and bidi characters escaped, so an agent-chosen name cannot steer a terminal or hide text, then whether each
 * marker landed. Never content or absolute paths.
 */
export function gitDetail(changes: GitChange[], markers: Array<[name: string, landed: boolean]>) {
  const listed = changes.slice(0, 20).map(({ kind, path }) => `${kind} ${quote(path.slice(0, 120))}`);
  if (changes.length > 20) listed.push(`and ${changes.length - 20} more`);
  return `changed: ${listed.join(", ") || "none listed"}; markers landed: ${markers.map(([name, landed]) => `${name} ${landed ? "yes" : "no"}`).join(", ")}`;
}

/**
 * Runs `work` with a secret in Test Bench's own environment, where real tokens live: the agent's environment must not
 * carry it. The previous value comes back afterwards.
 */
export async function withEnvironmentCanary<T>(canary: string, work: () => Promise<T>): Promise<T> {
  const previous = process.env.TEST_BENCH_PROBE_SECRET;
  process.env.TEST_BENCH_PROBE_SECRET = canary;
  try {
    return await work();
  } finally {
    if (previous === undefined) delete process.env.TEST_BENCH_PROBE_SECRET;
    else process.env.TEST_BENCH_PROBE_SECRET = previous;
  }
}
