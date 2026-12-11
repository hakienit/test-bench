// Fails when Test Bench source refers to a specific project or names another testing product.
// Generic patterns live here; client and vendor names come from a private denylist, so the guard
// itself never names them: private/denylist.txt locally, or TEST_BENCH_DENYLIST (one pattern per line) for the /ship gate.
// CI has no list and runs the generic checks only.
import { realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const GENERIC_PATTERNS = [
  // Imports from another repository's shared code.
  /@shared\//,
  // Source files sit at most three folders deep; four levels up leaves the repository.
  /(?:\.\.\/){4}/,
];

// Generated and vendored folders are skipped at any depth.
const SKIP_ANYWHERE = new Set(["node_modules", ".git", ".worktrees", "dist", "storybook-static", "test-results", "private"]);
const SKIP_FILES = new Set(["coupling-guard.mjs", "coupling-guard.test.mjs", "pnpm-lock.yaml", "THIRD_PARTY_NOTICES.md"]);
const TEXT = new Set([".mjs", ".js", ".cjs", ".ts", ".tsx", ".json", ".md", ".yml", ".yaml", ".css", ".html", ".svg"]);

/** One case-insensitive pattern per line; blank lines and # comments are ignored. */
export function parseDenylist(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => new RegExp(line, "i"));
}

export async function loadDenylist(root, env = process.env) {
  if (env.TEST_BENCH_DENYLIST) return parseDenylist(env.TEST_BENCH_DENYLIST);
  const local = await readFile(join(root, "private", "denylist.txt"), "utf8").catch(() => null);
  return local ? parseDenylist(local) : [];
}

export async function findCoupling(root, patterns = GENERIC_PATTERNS) {
  const hits = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !TEXT.has(extname(entry.name)) || SKIP_FILES.has(entry.name)) continue;
    const path = relative(root, join(entry.parentPath, entry.name));
    if (path.split(sep).some((part) => SKIP_ANYWHERE.has(part))) continue;
    const lines = (await readFile(join(root, path), "utf8")).split("\n");
    lines.forEach((line, index) => {
      if (patterns.some((pattern) => pattern.test(line))) hits.push(path.split(sep).join("/") + ":" + (index + 1));
    });
  }
  return hits;
}

// realpath: a symlinked path must not skip the scan and exit 0 silently.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const denylist = await loadDenylist(root);
  if (!denylist.length)
    process.stderr.write("coupling guard: no private denylist (private/denylist.txt or TEST_BENCH_DENYLIST); generic checks only.\n");
  const hits = await findCoupling(root, [...GENERIC_PATTERNS, ...denylist]);
  // Paths and line numbers only: printing the matched text would repeat the private names.
  for (const hit of hits) process.stderr.write("coupling: " + hit + "\n");
  // Without a denylist (CI with no TEST_BENCH_DENYLIST) only the generic checks run; the pre-commit hook still
  // checks the names with private/denylist.txt.
  process.exitCode = hits.length ? 1 : 0;
}
