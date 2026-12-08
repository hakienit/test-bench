const EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"]);
// Manifests, lockfiles, tool configuration: code by extension, but not a test or a test helper.
const REFUSED_NAME = /^(package\.json|pnpm-lock\.yaml|tsconfig.*\.json|.*-lock\..*|.*\.lockb?|.*\.config\..*)$/i;
// With the suite at the repository root, the folder says nothing: only a test file or a file in a test folder passes.
const TEST_NAME = /\.(spec|test)\./;
const TEST_DIRS = new Set(["tests", "test", "e2e", "__tests__"]);
// File-based routers (Next.js app and pages) turn any file below these into a route, test-shaped names included; a
// test folder at the top (tests/pages/ for page objects) is no router's root.
const ROUTE_DIRS = new Set(["app", "pages"]);

/**
 * The first changed path the authoring job may not touch (TB-054b, criterion 34), or null: only test files and helpers
 * inside the suite's working folder. When that is empty (the repository root), only a `*.spec.*` or `*.test.*` file
 * or a file below a `tests`, `test`, `e2e` or `__tests__` folder at any depth, and never below an `app` or `pages`
 * folder unless the path starts with a test folder, so application source is refused.
 * `paths` are repository-relative with `/`, as in `worktreeDiff`. Allowed extensions match exactly; the refused names
 * and segments match in any case, as macOS does.
 */
export function forbiddenChange(paths: string[], workingDir: string): string | null {
  const dir = workingDir.replaceAll("\\", "/").replace(/\/+$/, "");
  return (
    paths.find((path) => {
      // A rename in numstat reads "old => new" or "dir/{old => new}"; either side could leave the folder, so refuse it.
      if (path.includes(" => ")) return true;
      if (dir && !path.startsWith(dir + "/")) return true;
      const segments = path.split("/");
      if (segments.some((segment) => segment.startsWith(".") || segment.toLowerCase() === "node_modules")) return true;
      const name = segments.at(-1)!;
      if (!dir && !TEST_NAME.test(name) && !segments.slice(0, -1).some((segment) => TEST_DIRS.has(segment))) return true;
      if (!dir && !TEST_DIRS.has(segments[0]!) && segments.some((segment) => ROUTE_DIRS.has(segment))) return true;
      const dot = name.lastIndexOf(".");
      return dot <= 0 || !EXTENSIONS.has(name.slice(dot)) || REFUSED_NAME.test(name);
    }) ?? null
  );
}
