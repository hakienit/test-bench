import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/** Every name, content and change time in a git directory, its root included, so any write there shows, even one put back after. */
export async function gitSnapshot(gitDir: string) {
  const entries = await readdir(gitDir, { recursive: true, withFileTypes: true }).catch(() => []);
  const lines = await Promise.all(
    [gitDir, ...entries.map((entry) => join(entry.parentPath, entry.name))].map(async (path) => {
      const info = await lstat(path).catch(() => null);
      const content = info?.isFile() ? await readFile(path, "utf8").catch(() => "") : info?.isDirectory() ? "folder" : "other";
      return [path, info?.mtimeMs, info?.ctimeMs, content].join("\0");
    }),
  );
  return lines.sort().join("\n");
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
