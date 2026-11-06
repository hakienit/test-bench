import { constants } from "node:fs";
import { type FileHandle, lstat, open, readlink, realpath } from "node:fs/promises";
import { sep } from "node:path";

/**
 * Opens a file that run code could have written (report, manifest, package.json, screenshot, trace) only if it is a
 * regular file of at most `max` bytes whose real path is inside `root`; otherwise null. On Linux the checks run on the
 * open descriptor: no symlink at the last step (O_NOFOLLOW), no blocking on a FIFO (O_NONBLOCK), and the real path from
 * /proc/self/fd, so a link swapped in between checks cannot redirect the read (ADR 0005). The caller closes `handle`.
 */
export async function openContained(path: string, root: string, max: number): Promise<{ handle: FileHandle; size: number } | null> {
  const base = await realpath(root).catch(() => null);
  if (!base) return null;
  const inside = (real: string) => real.startsWith(base + sep);
  if (process.platform !== "linux") {
    // shortcut: lstat + realpath can race with a run that swaps a link in; hosted runs are Linux only.
    const info = await lstat(path).catch(() => null);
    if (!info?.isFile() || info.size > max) return null;
    const real = await realpath(path).catch(() => null);
    if (!real || !inside(real)) return null;
  }
  const flags = process.platform === "linux" ? constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK : constants.O_RDONLY;
  const handle = await open(path, flags).catch(() => null);
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > max) throw new Error("not-contained");
    if (process.platform === "linux") {
      const real = await readlink(`/proc/self/fd/${handle.fd}`).catch(() => null);
      if (!real || !inside(real)) throw new Error("not-contained");
    }
    return { handle, size: info.size };
  } catch {
    await handle.close();
    return null;
  }
}

/** The bytes of a file `openContained` accepts; null otherwise or when it grew past its size while being read. */
export async function readContained(path: string, root: string, max: number): Promise<Buffer | null> {
  const opened = await openContained(path, root, max);
  if (!opened) return null;
  try {
    // One byte past the size fstat gave: a file that grows while being read is refused.
    const buffer = Buffer.alloc(opened.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await opened.handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    return length > opened.size ? null : buffer.subarray(0, length);
  } finally {
    await opened.handle.close();
  }
}
