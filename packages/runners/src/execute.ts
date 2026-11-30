import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type RunMetrics, safeEnvironment, textArtifact } from "@test-bench/core";
import { runConfined, unlockTree, writeRunEnv } from "./confined.ts";
import { readContained } from "./contained.ts";
import { MAX_REPORT_BYTES } from "./junit.ts";
import { jpegFrame } from "./frame.ts";
import { lighthouseMetrics } from "./lighthouse.ts";
import { type ProcessResult, runProcess } from "./process.ts";
import { redactor } from "./redact.ts";
import { CASE_ID, type CaseResult, parseCtrf, parseLighthouseManifest, type ProgressEvent, sanitizeEvent } from "./results.ts";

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
  /**
   * Playwright only (ADR 0035): the run's environment for the wrapper config. `versionUrl` is passed only when the
   * server checked its origin against the environment's allowed origins.
   */
  environment?: { name: string; baseUrl: string; versionUrl: string | null };
  /** Playwright, local runs only: a visible browser, one worker, no live frames (the window is the view). Ignored when confined. */
  headed?: boolean;
  /** Playwright headless runs (ADR 0045): the followed test's latest frame, a JPEG checked by `jpegFrame`; never redacted or stored here. */
  onFrame?: (frame: { caseId: string | null; jpeg: Buffer }) => void;
}

export interface RunOutcome {
  status: "passed" | "failed" | "error" | "cancelled";
  errorCode: string | null;
  exitCode: number | null;
  results: CaseResult[];
  /** What the run printed, progress lines excluded: redacted, then cut to the text artifact limit; "" when nothing. */
  logs: { stdout: string; stderr: string };
  /** False when the run container was not confirmed gone: nothing in its folders may be read or deleted then. */
  artifactsReadable: boolean;
  /** Lighthouse only (TB-077): per-URL medians of the run's reports; null when nothing could be read. Absent for other kinds. */
  metrics?: RunMetrics | null;
}

const PREFIX = "TEST_BENCH_PROGRESS:";
const FRAME_PREFIX = PREFIX + '{"code":"frame",';
const STEP_PREFIX = PREFIX + '{"code":"step",';
const MAX_FRAME_LINE = 300 * 1024;
const MAX_STEP_LINE = 2048;
const REPORTERS = resolve(dirname(fileURLToPath(import.meta.url)), "../reporters");
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** Raw output kept per stream for the log artifacts; redaction runs on the whole text before textArtifact cuts it. */
const MAX_LOG_BYTES = 4 * 1024 * 1024;
const NO_LOGS = { stdout: "", stderr: "" };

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

/** A Playwright target's own `-c X`, `--config X` or `--config=X` (the last one wins, as in Playwright) and the other arguments. */
export function splitConfig(args: string[]): { config: string | null; rest: string[] } {
  let config: string | null = null;
  const rest: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "-c" || arg === "--config") config = args[++index] ?? config;
    else if (arg.startsWith("--config=")) config = arg.slice("--config=".length);
    else rest.push(arg);
  }
  return { config: config || null, rest };
}

export function argv(spec: RunSpec, tool: string): string[] {
  if (spec.kind === "vitest")
    return [process.execPath, tool, "run", "--reporter=" + join(REPORTERS, "vitest.mjs"), ...spec.args];
  if (spec.kind === "playwright")
    return [
      process.execPath,
      tool,
      "test",
      // The fixed wrapper extends the project's own config (ADR 0035); its path reaches it as TEST_BENCH_BASE_CONFIG.
      "--config",
      join(REPORTERS, "config.mjs"),
      "--reporter=" + join(REPORTERS, "playwright.mjs"),
      "--output",
      // Playwright empties and removes its output folder; in a run container the artifacts folder is a mount point.
      spec.confinement ? join(spec.artifactsDir, "playwright") : spec.artifactsDir,
      ...splitConfig(spec.args).rest,
      ...(spec.grep ? ["--grep", spec.grep] : []),
      // Last, so the run's own `--workers` cannot open several windows.
      ...(headed(spec) ? ["--headed", "--workers=1"] : []),
    ];
  return [process.execPath, tool, "autorun", ...spec.args];
}

// shortcut: Linux desktops start the server without DISPLAY/WAYLAND_DISPLAY (safeEnvironment), so a headed browser fails
// there; Windows and macOS work. Pass the display variables through when Linux desktop users need it.
const headed = (spec: RunSpec) => spec.kind === "playwright" && spec.headed === true && !spec.confinement;

/**
 * Which live lines (ADR 0045) do not count toward the 64 MB output limit, on stderr only: a frame line of at most 300 KB
 * at least 500 ms after the last exempt one (the only frame lines handled), and step lines of at most 2 KB, up to 1000 in
 * any second (more are handled but counted). Anything else counts, so a flood still ends `output-limit`.
 */
export function liveGate(now = Date.now): (line: string, stream: "stdout" | "stderr") => boolean {
  let lastFrame = -Infinity;
  const steps: number[] = [];
  return (line, stream) => {
    if (stream !== "stderr") return false;
    if (line.startsWith(FRAME_PREFIX)) {
      const at = now();
      if (at - lastFrame < 500 || line.length > MAX_FRAME_LINE || Buffer.byteLength(line) > MAX_FRAME_LINE) return false;
      lastFrame = at;
      return true;
    }
    if (line.startsWith(STEP_PREFIX)) {
      if (line.length > MAX_STEP_LINE || Buffer.byteLength(line) > MAX_STEP_LINE) return false;
      const at = now();
      while (steps.length && steps[0]! <= at - 1000) steps.shift();
      if (steps.length >= 1000) return false;
      steps.push(at);
      return true;
    }
    return false;
  };
}

/** A frame line's case ID (or null) and JPEG; nothing else of the line is kept. */
function frameLine(line: string): { caseId: string | null; jpeg: Buffer } | null {
  try {
    const raw = JSON.parse(line.slice(PREFIX.length)) as Record<string, unknown> | null;
    const jpeg = jpegFrame(raw?.data);
    return jpeg && { caseId: typeof raw!.caseId === "string" && CASE_ID.test(raw!.caseId) ? raw!.caseId : null, jpeg };
  } catch {
    return null;
  }
}

/**
 * Every string of a parsed report or event, redacted before anything cuts it: in the raw JSON a secret with `"`, `\` or a
 * control character is escaped and the raw pass misses it, and a cut first would keep the secret's start.
 */
export function redactStrings(value: unknown, redact: (text: string) => string, keys = false): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactStrings(item, redact, keys));
  // `keys`: a stored file's names too (TB-069); a report's names stay, the parser reads them.
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [keys ? redact(key) : key, redactStrings(item, redact, keys)]));
  return value;
}

export async function executeRun(spec: RunSpec): Promise<RunOutcome> {
  const tool = resolveTool(spec.kind, spec.cwd);
  if (!tool) return { status: "error", errorCode: "tool-not-installed", exitCode: null, results: [], logs: NO_LOGS, artifactsReadable: true };
  if (!(await stat(spec.cwd).then((s) => s.isDirectory(), () => false)))
    return { status: "error", errorCode: "working-dir-missing", exitCode: null, results: [], logs: NO_LOGS, artifactsReadable: true };

  await mkdir(spec.scratchDir, { recursive: true, mode: 0o700 });
  await mkdir(spec.artifactsDir, { recursive: true });
  const redact = redactor(spec.secrets.map((secret) => secret.value));
  const ctrfPath = join(spec.scratchDir, "report.ctrf.json");
  let keepScratch = false;
  let metrics: RunMetrics | null = null;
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
    if (spec.kind === "playwright") {
      // Only Test Bench sets these (after the secrets, so no suite variable or secret can pass a version URL the server did not check).
      for (const name of ["TEST_BENCH_BASE_CONFIG", "TEST_BENCH_ENVIRONMENT", "TEST_BENCH_VERSION_URL", "TEST_BENCH_LIVE"]) delete env[name];
      const config = splitConfig(spec.args).config;
      if (config) env.TEST_BENCH_BASE_CONFIG = resolve(spec.cwd, config);
      if (spec.environment) env.TEST_BENCH_ENVIRONMENT = spec.environment.name;
      if (spec.environment?.versionUrl) env.TEST_BENCH_VERSION_URL = spec.environment.versionUrl;
      // The reporter reads the trace's frames only when asked; a headed run's window is the view.
      if (!headed(spec)) env.TEST_BENCH_LIVE = "1";
    }

    const started = Date.now();
    let configInvalid = false;
    const output = { stdout: { lines: [] as string[], bytes: 0 }, stderr: { lines: [] as string[], bytes: 0 } };
    const exempt = spec.kind === "playwright" ? liveGate() : undefined;
    const onLine = (line: string, stream: "stdout" | "stderr", free = false) => {
      // A frame line never reaches the redactor, the logs or onEvent: only its checked JPEG and case ID go on (ADR 0045).
      if (line.startsWith(FRAME_PREFIX)) {
        const frame = free && !headed(spec) ? frameLine(line) : null;
        if (frame) spec.onFrame?.(frame);
        return;
      }
      const at = line.indexOf(PREFIX);
      if (at === -1) {
        const kept = output[stream];
        // One long line is cut too; what lies past 4 MB never reaches the 2 MB artifact.
        if (kept.bytes < MAX_LOG_BYTES) (kept.lines.push(line.slice(0, MAX_LOG_BYTES - kept.bytes)), (kept.bytes += Buffer.byteLength(line) + 1));
        return;
      }
      try {
        const event = sanitizeEvent(redactStrings(JSON.parse(redact(line.slice(at + PREFIX.length))), redact));
        // An exempt line started as a step line; a repeated "code" key must not pass another event through the exemption.
        if (free && event?.code !== "step") return;
        if (event?.code === "config-invalid") configInvalid = true;
        if (event) spec.onEvent(event);
      } catch {
        // Not a complete progress line.
      }
    };
    // Lines are redacted joined, so a secret that spans a line break (a file secret) is found too.
    const log = (stream: "stdout" | "stderr") => {
      const lines = output[stream].lines;
      return lines.length ? textArtifact(redact(lines.join("\n") + "\n")) : "";
    };
    const done = (outcome: Omit<RunOutcome, "logs" | "artifactsReadable">): RunOutcome => ({
      ...outcome,
      logs: { stdout: log("stdout"), stderr: log("stderr") },
      artifactsReadable: !keepScratch,
      ...(spec.kind === "lighthouse" ? { metrics } : {}),
    });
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
        exempt,
      });
      if (!confined.idle) {
        // The container may still run with this folder mounted: leave it for an operator rather than follow its links.
        keepScratch = true;
        process.stderr.write(`runner: scratch-kept ${spec.confinement.runId}\n`);
      }
      if (confined.refused) return done({ status: "error", errorCode: confined.refused, exitCode: null, results: [] });
      result = confined;
    } else
      result = await runProcess({ argv: argv(spec, tool), cwd: spec.cwd, env, timeoutMs: spec.timeoutMs, maxOutputBytes: MAX_OUTPUT_BYTES, signal: spec.signal, onLine, exempt, contain: true });

    // A confined run's files are read only as regular files inside its folders (ADR 0005); local runs as before.
    const read = (path: string, root: string) =>
      spec.confinement ? readContained(path, root, MAX_REPORT_BYTES).then((raw) => raw?.toString("utf8") ?? null) : readFile(path, "utf8").catch(() => null);
    let results: CaseResult[] = [];
    if (keepScratch) {
      // Nothing the run wrote is read while its container may still be there.
    } else if (spec.kind === "lighthouse") {
      const manifest = join(spec.cwd, ".lighthouseci", "manifest.json");
      const fresh = await stat(manifest).then((s) => s.mtimeMs >= started, () => false);
      const root = spec.confinement?.repository ?? spec.cwd;
      const raw = fresh ? await read(manifest, root) : null;
      const parsed: unknown = raw ? JSON.parse(raw) : null;
      if (raw) results = parseLighthouseManifest(parsed, result.exitCode === 0);
      // Metrics never fail a run (TB-077): read in a worker, any failure is "no metrics"; a cut-short run has none.
      if (raw && !result.cancelled && !result.timedOut && !result.outputLimited) metrics = await lighthouseMetrics(raw, { cwd: spec.cwd, root });
    } else {
      const raw = await read(ctrfPath, spec.scratchDir);
      if (raw) results = parseCtrf(redactStrings(JSON.parse(redact(raw)), redact));
    }

    if (result.cancelled) return done({ status: "cancelled", errorCode: "cancelled", exitCode: result.exitCode, results });
    if (result.timedOut) return done({ status: "error", errorCode: "timeout", exitCode: result.exitCode, results });
    if (result.outputLimited) return done({ status: "error", errorCode: "output-limit", exitCode: result.exitCode, results });
    // The wrapper could not load the project's config (ADR 0035): no test ran.
    if (configInvalid && spec.kind === "playwright" && !results.length) return done({ status: "error", errorCode: "config-invalid", exitCode: result.exitCode, results });
    if (result.exitCode === null) return done({ status: "error", errorCode: "spawn-failed", exitCode: null, results });
    if (result.exitCode === 0) return done({ status: "passed", errorCode: null, exitCode: 0, results });
    // A non-zero exit without results means the tool failed before running tests (config, build, login).
    return done(
      results.some((item) => item.status === "failed")
        ? { status: "failed", errorCode: "suite-failed", exitCode: result.exitCode, results }
        : { status: "error", errorCode: "runner-failed", exitCode: result.exitCode, results },
    );
  } finally {
    if (!keepScratch) {
      if (spec.confinement) await unlockTree(spec.scratchDir);
      // A process left behind can hold a file open (Windows): the run still reports; the folder name is logged, never its files.
      await rm(spec.scratchDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => process.stderr.write(`runner: scratch-kept ${basename(spec.scratchDir)}\n`));
    }
  }
}
