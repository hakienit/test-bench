import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { safeEnvironment } from "@test-bench/core";
import { runProcess } from "./process.ts";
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
      spec.artifactsDir,
      ...spec.args,
      ...(spec.grep ? ["--grep", spec.grep] : []),
    ];
  return [process.execPath, tool, "autorun", ...spec.args];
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
  try {
    const env: Record<string, string> = {
      ...safeEnvironment(process.env),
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
    const result = await runProcess({
      argv: argv(spec, tool),
      cwd: spec.cwd,
      env,
      timeoutMs: spec.timeoutMs,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      signal: spec.signal,
      onLine: (line) => {
        const at = line.indexOf(PREFIX);
        if (at === -1) return;
        try {
          const event = sanitizeEvent(JSON.parse(redact(line.slice(at + PREFIX.length))));
          if (event) spec.onEvent(event);
        } catch {
          // Not a complete progress line.
        }
      },
    });

    let results: CaseResult[] = [];
    if (spec.kind === "lighthouse") {
      const manifest = join(spec.cwd, ".lighthouseci", "manifest.json");
      const fresh = await stat(manifest).then((s) => s.mtimeMs >= started, () => false);
      if (fresh) results = parseLighthouseManifest(JSON.parse(await readFile(manifest, "utf8")), result.exitCode === 0);
    } else {
      const raw = await readFile(ctrfPath, "utf8").catch(() => null);
      if (raw) results = parseCtrf(JSON.parse(redact(raw)));
    }
    results = results.map((item) => ({
      ...item,
      title: redact(item.title),
      message: item.message && redact(item.message),
    }));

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
    await rm(spec.scratchDir, { recursive: true, force: true });
  }
}
