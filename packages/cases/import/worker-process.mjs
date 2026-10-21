import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { LIMITS } from "./case-model.mjs";

const IMPORT_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = dirname(IMPORT_DIR);
const BASE_KEYS = ["PATH", "HOME", "TMPDIR", "SystemRoot", "windir", "TEMP", "TMP", "USERPROFILE"];

// Where the parser libraries really live: pnpm links them from its store, and their own
// dependencies are links into the same store, so the store folder is readable as a whole.
async function dependencyRoots() {
  const roots = new Set([IMPORT_DIR, join(PACKAGE_DIR, "node_modules")]);
  for (const name of ["csv", "read-excel-file", "yauzl", "mammoth", "pdfjs-dist"]) {
    const real = await realpath(join(PACKAGE_DIR, "node_modules", name)).catch(() => null);
    const store = real?.lastIndexOf(sep + ".pnpm" + sep);
    roots.add(real && store !== undefined && store > -1 ? real.slice(0, store + 6) : real ? dirname(real) : IMPORT_DIR);
  }
  return [...roots];
}

/**
 * Runs the import worker in its own Node process: 256 MiB heap, 5 s deadline, no network, and
 * where Node has the permission model, read-only access to the worker and its parsers only
 * (no writes, child processes or worker threads).
 */
export function runImportWorker(format, input, options = {}) {
  return runSandboxed("import-worker.mjs", [format], input, options);
}

/** Runs a script from this folder in the sandbox; exported for the sandbox tests. */
export async function runSandboxed(script, args, input, { timeoutMs = 5_000 } = {}) {
  const sandbox = process.allowedNodeEnvironmentFlags.has("--permission")
    ? ["--permission", ...(await dependencyRoots()).map((root) => "--allow-fs-read=" + root)]
    : [];
  const env = Object.fromEntries(BASE_KEYS.filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
  const maxOutputBytes = LIMITS.canonicalBytes + 64 * 1024;
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["--max-old-space-size=256", ...sandbox, join(IMPORT_DIR, script), ...args],
      { cwd: IMPORT_DIR, env, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] },
    );
    const chunks = [];
    let outputBytes = 0;
    let timedOut = false;
    let outputLimited = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        outputLimited = true;
        child.kill("SIGKILL");
      } else chunks.push(chunk);
    });
    child.stdin.on("error", () => {});
    child.once("error", () => {
      clearTimeout(timer);
      resolve({ ok: false, code: "PARSE_FAILED" });
    });
    child.once("close", () => {
      clearTimeout(timer);
      if (timedOut) return resolve({ ok: false, code: "TIMEOUT" });
      if (outputLimited) return resolve({ ok: false, code: "CANONICAL_SIZE" });
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        resolve({ ok: false, code: "PARSE_FAILED" });
      }
    });
    child.stdin.end(input);
  });
}
