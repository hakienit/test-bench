import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { safeEnvironment } from "@test-bench/core";
import { runConfined, unlockTree, writeRunEnv } from "./confined.ts";
import { readContained } from "./contained.ts";
import { MAX_REPORT_BYTES } from "./junit.ts";
import { type ProcessResult, runProcess } from "./process.ts";
import { redactor } from "./redact.ts";
import { type CaseResult, parseCtrf, parseLighthouseManifest, type ProgressEvent, sanitizeEvent } from "./results.ts";

export type RunnerKind = "vitest" | "playwright" | "lighthouse";

export interface RunSpec {
  kind: RunnerKind;
  /** Absolute working directory inside the project checkout. */
  cwd: string;
  /** Fixed arguments of the chosen target, from the suite definition. */
  args: string[];
  /** Playwright `--grep` for reruns of failed cases. */
  grep?: string;
  /** Non-secret variables from the suite. */
  env: Record<string, string>;
  secrets: Array<{ name: string; kind: "env" | "file"; value: string }>;
  artifactsDir: string;
  /** Per-run private folder for file secrets and the report; deleted afterwards. */
  scratchDir: string;
  timeoutMs: number;
  signal: AbortSignal;
  onEvent: (event: ProgressEvent) => void;
  /**
   * Hosted (ADR 0005): run in a fresh container through the launcher's socket instead of as a child.
   * `repository` is the checkout root (a folder directly under /data/repos); `scratchDir` and
   * `artifactsDir` must be the data directory's `tmp/<runId>` and `artifacts/<runId>`. `idleTimeoutMs`: see runConfined.
   */
  confinement?: { socket: string; runId: string; repository: string; idleTimeoutMs?: number };
}

export interface RunOutcome {
  status: "passed" | "failed" | "error" | "cancelled";
  errorCode: string | null;
  exitCode: number | null;
  results: CaseResult[];
}

const PREFIX = "TEST_BENCH_PROGRESS:";
const REPORTERS = resolve(dirname(fileURLToPath(import.meta.url)), "../reporters");
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

const TOOLS: Record<RunnerKind, [pkg: string, entry: string]> = {
  vitest: ["vitest", "vitest.mjs"],
  playwright: ["@playwright/test", "cli.js"],
  lighthouse: ["@lhci/cli", "src/cli.js"],
};

/** Finds the project's own copy of the test tool by walking up from the working directory. */
export function resolveTool(kind: RunnerKind, cwd: string): string | null {
  const [pkg, entry] = TOOLS[kind];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", pkg, entry);
    if (existsSync(candidate)) return candidate;
    if (dirname(dir) === dir) return null;
  }
}

function argv(spec: RunSpec, tool: string): string[] {
  if (spec.kind === "vitest")
    return [process.execPath, tool, "run", "--reporter=" + join(REPORTERS, "vitest.mjs"), ...spec.args];
  if (spec.kind === "playwright")
    return [
      process.execPath,
      tool,
      "test",
      "--reporter=" + join(REPORTERS, "playwright.mjs"),
      "--output",
      // Playwright empties and removes its output folder; in a run container the artifacts folder is a mount point.
      spec.confinement ? join(spec.artifactsDir, "playwright") : spec.artifactsDir,
      ...spec.args,
      ...(spec.grep ? ["--grep", spec.grep] : []),
    ];
  return [process.execPath, tool, "autorun", ...spec.args];
}

/**
 * Every string of a parsed report or event, redacted before anything cuts it: in the raw JSON a secret with `"`, `\` or a
 * control character is escaped and the raw pass misses it, and a cut first would keep the secret's start.
 */
function redactStrings(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactStrings(item, redact));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactStrings(item, redact)]));
  return value;
}

export async function executeRun(spec: RunSpec): Promise<RunOutcome> {
  const tool = resolveTool(spec.kind, spec.cwd);
  if (!tool) return { status: "error", errorCode: "tool-not-installed", exitCode: null, results: [] };
  if (!(await stat(spec.cwd).then((s) => s.isDirectory(), () => false)))
    return { status: "error", errorCode: "working-dir-missing", exitCode: null, results: [] };

  await mkdir(spec.scratchDir, { recursive: true, mode: 0o700 });
  await mkdir(spec.artifactsDir, { recursive: true });
  const redact = redactor(spec.secrets.map((secret) => secret.value));
  const ctrfPath = join(spec.scratchDir, "report.ctrf.json");
  let keepScratch = false;
  try {
    // A confined run gets PATH, HOME and TMPDIR from its container, never the server's.
    const env: Record<string, string> = {
      ...(spec.confinement ? {} : safeEnvironment(process.env)),
      ...spec.env,
      FORCE_COLOR: "0",
      TEST_BENCH_CTRF: ctrfPath,
      TEST_BENCH_ARTIFACTS: spec.artifactsDir,
    };
    for (const secret of spec.secrets) {
      if (secret.kind === "env") env[secret.name] = secret.value;
      else {
        // File secrets (JSON keys, certificates) become owner-only files; the variable holds the path.
        const file = join(spec.scratchDir, "secret-" + secret.name);
        await writeFile(file, secret.value, { mode: 0o600 });
        env[secret.name] = file;
      }
    }

    const started = Date.now();
    const onLine = (line: string) => {
      const at = line.indexOf(PREFIX);
      if (at === -1) return;
      try {
        const event = sanitizeEvent(redactStrings(JSON.parse(redact(line.slice(at + PREFIX.length))), redact));
        if (event) spec.onEvent(event);
      } catch {
        // Not a complete progress line.
      }
    };
    let result: ProcessResult;
    if (spec.confinement) {
      await writeRunEnv(join(spec.scratchDir, "run.env"), env);
      const confined = await runConfined({
        ...spec.confinement,
        cwd: spec.cwd,
        argv: argv(spec, tool),
        timeoutMs: spec.timeoutMs,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        signal: spec.signal,
        onLine,
      });
      if (!confined.idle) {
        // The container may still run with this folder mounted: leave it for an operator rather than follow its links.
        keepScratch = true;
        process.stderr.write(`runner: scratch-kept ${spec.confinement.runId}\n`);
      }
      if (confined.refused) return { status: "error", errorCode: confined.refused, exitCode: null, results: [] };
      result = confined;
    } else
      result = await runProcess({ argv: argv(spec, tool), cwd: spec.cwd, env, timeoutMs: spec.timeoutMs, maxOutputBytes: MAX_OUTPUT_BYTES, signal: spec.signal, onLine });

    // A confined run's files are read only as regular files inside its folders (ADR 0005); local runs as before.
    const read = (path: string, root: string) =>
      spec.confinement ? readContained(path, root, MAX_REPORT_BYTES).then((raw) => raw?.toString("utf8") ?? null) : readFile(path, "utf8").catch(() => null);
    let results: CaseResult[] = [];
    if (keepScratch) {
      // Nothing the run wrote is read while its container may still be there.
    } else if (spec.kind === "lighthouse") {
      const manifest = join(spec.cwd, ".lighthouseci", "manifest.json");
      const fresh = await stat(manifest).then((s) => s.mtimeMs >= started, () => false);
      const raw = fresh ? await read(manifest, spec.confinement?.repository ?? spec.cwd) : null;
      if (raw) results = parseLighthouseManifest(JSON.parse(raw), result.exitCode === 0);
    } else {
      const raw = await read(ctrfPath, spec.scratchDir);
      if (raw) results = parseCtrf(redactStrings(JSON.parse(redact(raw)), redact));
    }

    if (result.cancelled) return { status: "cancelled", errorCode: "cancelled", exitCode: result.exitCode, results };
    if (result.timedOut) return { status: "error", errorCode: "timeout", exitCode: result.exitCode, results };
    if (result.outputLimited) return { status: "error", errorCode: "output-limit", exitCode: result.exitCode, results };
    if (result.exitCode === null) return { status: "error", errorCode: "spawn-failed", exitCode: null, results };
    if (result.exitCode === 0) return { status: "passed", errorCode: null, exitCode: 0, results };
    // A non-zero exit without results means the tool failed before running tests (config, build, login).
    return results.some((item) => item.status === "failed")
      ? { status: "failed", errorCode: "suite-failed", exitCode: result.exitCode, results }
      : { status: "error", errorCode: "runner-failed", exitCode: result.exitCode, results };
  } finally {
    if (!keepScratch) {
      if (spec.confinement) await unlockTree(spec.scratchDir);
      // A process left behind can hold a file open (Windows): the run still reports; the folder name is logged, never its files.
      await rm(spec.scratchDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => process.stderr.write(`runner: scratch-kept ${basename(spec.scratchDir)}\n`));
    }
  }
}
