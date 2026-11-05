// Resolves `@test-bench/*` without node_modules links (TB-030, ADR 0016): the packaged desktop tree has none, and
// Node refuses to strip types from files under node_modules. Start Node with `--import <this file>`.
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** The file URL for a workspace specifier through its package.json `exports`, or null for anything else. */
export function resolveWorkspace(specifier, root = ROOT) {
  const match = /^@test-bench\/([a-z0-9-]+)(?:\/([a-z0-9./-]+))?$/.exec(specifier);
  if (!match) return null;
  const [, name, sub] = match;
  const folder = name === "server" ? join(root, "apps", "server") : name === "web" ? join(root, "apps", "web") : join(root, "packages", name);
  let exports;
  try {
    exports = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")).exports;
  } catch {
    return null;
  }
  const target = exports?.[sub ? "./" + sub : "."];
  if (typeof target !== "string") return null;
  const file = resolve(folder, target);
  const inside = relative(resolve(root), file);
  if (!inside || inside === ".." || inside.startsWith(".." + sep) || isAbsolute(inside)) throw new Error("Workspace export outside the root: " + specifier);
  return pathToFileURL(file).href;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const url = resolveWorkspace(specifier);
    return url ? { url, shortCircuit: true } : nextResolve(specifier, context);
  },
});
