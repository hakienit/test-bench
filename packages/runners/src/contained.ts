import { constants } from "node:fs";
import { lstat, open, readFile, readlink, realpath } from "node:fs/promises";
import { sep } from "node:path";

/**
 * Reads a file that run code could have written (report, manifest, package.json, screenshot) only if
 * it is a regular file of at most `max` bytes whose real path is inside `root`; otherwise null. On
 * Linux the checks run on the open descriptor: no symlink at the last step (O_NOFOLLOW), no blocking
 * on a FIFO (O_NONBLOCK), and the real path from /proc/self/fd, so a link swapped in between checks
 * cannot redirect the read (ADR 0005).
 */
export async function readContained(path: string, root: string, max: number): Promise<Buffer | null> {
  const base = await realpath(root).catch(() => null);
  if (!base) return null;
  const inside = (real: string) => real.startsWith(base + sep);
  if (process.platform !== "linux") {
    // shortcut: lstat + realpath can race with a run that swaps a link in; hosted runs are Linux only.
    const info = await lstat(path).catch(() => null);
    if (!info?.isFile() || info.size > max) return null;
    const real = await realpath(path).catch(() => null);
    if (!real || !inside(real)) return null;
    const data = await readFile(path).catch(() => null);
    return data && data.length <= max ? data : null;
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!file) return null;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > max) return null;
    const real = await readlink(`/proc/self/fd/${file.fd}`).catch(() => null);
    if (!real || !inside(real)) return null;
    // One byte past the size fstat gave: a file that grows while being read is refused.
    const buffer = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    return length > info.size ? null : buffer.subarray(0, length);
  } finally {
    await file.close();
  }
}
