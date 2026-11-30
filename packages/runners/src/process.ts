import { spawn } from "node:child_process";
import { join } from "node:path";
import { contained, containmentAvailable } from "@test-bench/core";

export interface ProcessResult {
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  outputLimited: boolean;
}

/**
 * Splits output into lines per stream. Past `maxBytes` (both streams together) it drops the rest and
 * calls `onLimit` once. Shared by local runs and runs streamed back from the hosted launcher.
 * `splitCarriageReturn`: a lone `\r` ends a line too (git's progress redraws one line with it).
 * `exempt`: a complete line it accepts no longer counts toward `maxBytes` (live frames and steps, ADR 0045); the pending
 * partial line always counts, so an endless line still reaches the limit. `onLine` gets its answer as third argument.
 */
export function lineReader(
  maxBytes: number,
  onLine: (line: string, stream: "stdout" | "stderr", exempt: boolean) => void,
  onLimit: () => void,
  splitCarriageReturn = false,
  exempt?: (line: string, stream: "stdout" | "stderr") => boolean,
) {
  const breaks = splitCarriageReturn ? /\r\n?|\n/ : /\r?\n/;
  let bytes = 0;
  let limited = false;
  const buffers = { stdout: "", stderr: "" };
  const handle = (line: string, stream: "stdout" | "stderr") => {
    const free = exempt?.(line, stream) === true;
    // The line and its break; a `\r\n` break still counts one byte.
    if (free) bytes -= Buffer.byteLength(line) + 1;
    onLine(line, stream, free);
  };
  return {
    push(stream: "stdout" | "stderr", chunk: string) {
      bytes += Buffer.byteLength(chunk);
      if (bytes > maxBytes) {
        if (!limited) {
          limited = true;
          onLimit();
        }
        return;
      }
      buffers[stream] += chunk;
      const lines = buffers[stream].split(breaks);
      buffers[stream] = lines.pop() ?? "";
      for (const line of lines) handle(line, stream);
    },
    end(stream: "stdout" | "stderr") {
      if (buffers[stream]) handle(buffers[stream], stream);
      buffers[stream] = "";
    },
  };
}

/**
 * Runs a process tree without a shell, streams its lines, and ends the whole tree on timeout,
 * cancel or output overflow (Playwright web servers would outlive a plain kill).
 */
export function runProcess(options: {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes: number;
  signal: AbortSignal;
  onLine: (line: string, stream: "stdout" | "stderr", exempt: boolean) => void;
  /** A lone `\r` ends a line too; off by default. */
  splitCarriageReturn?: boolean;
  /** Lines that do not count toward `maxOutputBytes` (see lineReader). */
  exempt?: (line: string, stream: "stdout" | "stderr") => boolean;
  /** Called with the child's pid, which is also its process group id outside Windows. */
  onSpawn?: (pid: number) => void;
  /** Suite runs: hold the whole tree in a Windows job when containment is available, else log one note (ADR 0062). */
  contain?: boolean;
}): Promise<ProcessResult> {
  // Only this path awaits before spawning: every other call keeps its synchronous start.
  if (options.contain && process.platform === "win32")
    return containmentAvailable().then((available) => {
      if (!available) {
        process.stderr.write("runner: containment-unavailable\n");
        return runProcess({ ...options, contain: false });
      }
      const run = contained(options.argv);
      return runProcess({ ...options, argv: run.argv, env: { ...options.env, ...run.env }, contain: false });
    });
  return new Promise((resolve) => {
    if (options.signal.aborted) return resolve({ exitCode: null, timedOut: false, cancelled: true, outputLimited: false });
    const [command, ...args] = options.argv;
    const child = spawn(command!, args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const state = { timedOut: false, cancelled: false, outputLimited: false, settled: false };
    if (child.pid) options.onSpawn?.(child.pid);

    const killTree = () => {
      try {
        // A dead pid can be reused by another process; taskkill /T would end that one's tree.
        if (process.platform === "win32") {
          if (child.pid && child.exitCode === null && child.signalCode === null)
            spawn(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/pid", String(child.pid), "/T", "/F"], {
              stdio: "ignore",
              windowsHide: true,
            }).once("error", () => child.kill("SIGKILL"));
        } else if (child.pid) {
          const group = -child.pid;
          process.kill(group, "SIGTERM");
          // A child that ignores SIGTERM would keep its pipes, and this run, open forever.
          setTimeout(() => {
            try {
              // Throws once the group is gone: its id may then belong to another process group.
              process.kill(group, 0);
              process.kill(group, "SIGKILL");
            } catch {
              // Already stopped.
            }
          }, 5000).unref();
        }
      } catch {
        // Already stopped.
      }
    };

    const timer = setTimeout(() => {
      state.timedOut = true;
      killTree();
    }, options.timeoutMs);
    const onAbort = () => {
      state.cancelled = true;
      killTree();
    };
    options.signal.addEventListener("abort", onAbort, { once: true });

    const output = lineReader(
      options.maxOutputBytes,
      options.onLine,
      () => {
        state.outputLimited = true;
        killTree();
      },
      options.splitCarriageReturn,
      options.exempt,
    );
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream].setEncoding("utf8");
      child[stream].on("data", (chunk: string) => output.push(stream, chunk));
      child[stream].on("end", () => output.end(stream));
    }

    let grace: NodeJS.Timeout | undefined;
    const finish = (exitCode: number | null) => {
      if (state.settled) return;
      state.settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      options.signal.removeEventListener("abort", onAbort);
      resolve({ exitCode, timedOut: state.timedOut, cancelled: state.cancelled, outputLimited: state.outputLimited });
    };
    child.once("error", () => finish(null));
    // A descendant with its output ignored does not hold the pipes, so "close" comes while it still runs
    // with the suite's secrets: its process group ends too (on Windows the exited pid makes this a no-op).
    child.once("close", (code) => {
      finish(code);
      killTree();
    });
    // A descendant that outlives the process can hold its pipes open, so "close" may never come: settle
    // shortly after "exit", ending its process group first (it holds the suite's secrets).
    // shortcut: on Windows the dead pid no longer leads to the descendant, so it lives on with the suite's secrets (the
    // run logs runner: containment-unavailable). A PowerShell Job Object helper ends ordinary descendants, but a process
    // that reaches the job through a parent's handle escapes it, and so does one started through WMI or Task Scheduler.
    // Revisit with a signed native helper.
    child.once("exit", (code) => {
      grace = setTimeout(() => {
        killTree();
        for (const stream of ["stdout", "stderr"] as const) {
          child[stream].destroy();
          output.end(stream);
        }
        finish(code);
      }, 3000);
    });
  });
}
