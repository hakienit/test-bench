import { request } from "node:http";
import { chmod, lstat, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { lineReader, type ProcessResult } from "./process.ts";

/** Why a hosted run never started its command (ADR 0005); the run ends `error` with this code. */
export type Refusal = "runner-unavailable" | "repository-not-allowed" | "confinement-failed";

export interface ConfinedResult extends ProcessResult {
  refused: Refusal | null;
  /**
   * The launcher confirmed that the run's container is removed, so its folders are no longer mounted anywhere.
   * When false, nothing may read or remove the run's scratch folder: a live container could swap links in it.
   */
  idle: boolean;
}

/** Longest NDJSON line the launcher sends: one chunk of output, JSON-escaped. */
const MAX_MESSAGE = 1024 * 1024;
const IDLE_TIMEOUT_MS = 30_000;

/**
 * The run's variables and secrets as `KEY=VALUE\0`, mode 600, in its scratch folder. Only `run-exec.mjs`,
 * after the drop to uid 1000 inside the run container, reads it: nothing secret passes through the
 * launcher or into the container configuration Docker stores.
 */
export async function writeRunEnv(file: string, env: Record<string, string>): Promise<void> {
  const entries = Object.entries(env);
  if (entries.some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || value.includes("\0")))
    throw new Error("invalid-environment");
  await writeFile(file, entries.map(([key, value]) => `${key}=${value}\0`).join(""), { mode: 0o600, flag: "wx" });
}

function get(socket: string, path: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const call = request({ socketPath: socket, path, timeout: timeoutMs }, (response) => {
      response.resume();
      resolve(response.statusCode === 200);
    });
    call.on("timeout", () => call.destroy());
    call.on("error", () => resolve(false));
    call.end();
  });
}

/** True when the launcher answers its health check: the Docker Engine, the image and the runs network are usable. */
export const runnerReady = (socket: string, timeoutMs = 10_000) => get(socket, "/healthz", timeoutMs);

/**
 * Sends one run to the hosted launcher (`--run-socket`) and streams its output back like `runProcess`.
 * Cancel, timeout and output overflow hang up, which makes the launcher stop and remove the container; any end
 * other than the launcher's own last line then waits (30 s at most) for its `/idle`, which answers once the
 * container is removed.
 */
export async function runConfined(options: {
  socket: string;
  runId: string;
  repository: string;
  cwd: string;
  argv: string[];
  timeoutMs: number;
  maxOutputBytes: number;
  signal: AbortSignal;
  onLine: (line: string, stream: "stdout" | "stderr") => void;
}): Promise<ConfinedResult> {
  const { clean, ...result } = await new Promise<Omit<ConfinedResult, "idle"> & { clean: boolean }>((resolve) => {
    const state = { timedOut: false, cancelled: false, outputLimited: false, exitCode: null as number | null, refused: null as Refusal | null, settled: false };
    if (options.signal.aborted) return resolve({ ...state, cancelled: true, clean: true });
    const body = JSON.stringify({ runId: options.runId, repository: options.repository, cwd: options.cwd, argv: options.argv });
    const call = request({
      socketPath: options.socket,
      method: "POST",
      path: "/run",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    });
    let answered = false;

    // `clean`: the launcher's own last word, sent only after it removed the container (or never made one).
    const finish = (refused: Refusal | null = null, clean = false) => {
      if (state.settled) return;
      state.settled = true;
      clearTimeout(timer);
      options.signal.removeEventListener("abort", onAbort);
      call.destroy();
      const ended = state.timedOut || state.cancelled || state.outputLimited;
      // Nothing came back and the run was not ended here: the launcher went away.
      const reason = state.refused ?? refused ?? (!ended && state.exitCode === null ? "runner-unavailable" : null);
      resolve({ timedOut: state.timedOut, cancelled: state.cancelled, outputLimited: state.outputLimited, exitCode: state.exitCode, refused: reason, clean });
    };
    const hangUp = (flag: "timedOut" | "cancelled" | "outputLimited") => {
      state[flag] = true;
      finish();
    };
    const timer = setTimeout(() => hangUp("timedOut"), options.timeoutMs);
    const onAbort = () => hangUp("cancelled");
    options.signal.addEventListener("abort", onAbort, { once: true });
    const output = lineReader(options.maxOutputBytes, options.onLine, () => hangUp("outputLimited"));

    // No launcher listening: nothing was sent, so no container exists.
    call.on("error", (error: NodeJS.ErrnoException) => finish("runner-unavailable", !answered && (error.code === "ENOENT" || error.code === "ECONNREFUSED")));
    call.on("response", (response) => {
      answered = true;
      response.setEncoding("utf8");
      let buffer = "";
      if (response.statusCode !== 200) {
        response.on("data", (chunk: string) => (buffer = (buffer + chunk).slice(0, 4096)));
        response.on("end", () => {
          let code: unknown;
          try {
            code = JSON.parse(buffer).error;
          } catch {
            code = null;
          }
          finish(code === "repository-not-allowed" ? "repository-not-allowed" : "runner-unavailable", true);
        });
        return;
      }
      response.on("data", (chunk: string) => {
        buffer += chunk;
        const messages = buffer.split("\n");
        buffer = messages.pop() ?? "";
        if (buffer.length > MAX_MESSAGE) return finish("runner-unavailable");
        for (const message of messages) {
          if (state.settled) return;
          let item: { s?: unknown; d?: unknown; exit?: unknown; error?: unknown };
          try {
            item = JSON.parse(message);
          } catch {
            return finish("runner-unavailable");
          }
          if ((item.s === "stdout" || item.s === "stderr") && typeof item.d === "string") output.push(item.s, item.d);
          else if (typeof item.exit === "number") state.exitCode = item.exit;
          else if (item.error === "confinement-failed") state.refused = "confinement-failed";
          else return finish("runner-unavailable");
        }
      });
      response.on("end", () => {
        output.end("stdout");
        output.end("stderr");
        finish(null, state.exitCode !== null || state.refused === "confinement-failed");
      });
      response.on("error", () => finish("runner-unavailable"));
    });
    call.end(body);
  });
  return { ...result, idle: clean || (await get(options.socket, "/idle", IDLE_TIMEOUT_MS)) };
}

/**
 * Gives the owner back every directory under `root` (a run may leave one at mode 000) so it can be removed.
 * Symlinks are never followed. Call it only once the launcher confirmed the run's container is removed (`idle`).
 */
export async function unlockTree(root: string): Promise<void> {
  const info = await lstat(root).catch(() => null);
  if (!info?.isDirectory()) return;
  await chmod(root, 0o700).catch(() => {});
  for (const name of await readdir(root).catch(() => [] as string[])) await unlockTree(join(root, name));
}
