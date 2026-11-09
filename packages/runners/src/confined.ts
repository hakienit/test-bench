import { request } from "node:http";
import { lstatSync, readdirSync } from "node:fs";
import { chmod, lstat, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { lineReader, type ProcessResult } from "./process.ts";

/** Why a hosted run never started its command (ADR 0005); the run ends `error` with this code. */
export type Refusal = "runner-unavailable" | "repository-not-allowed" | "confinement-failed" | "out-of-memory";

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
/** How long the server waits for the launcher's `/idle` by default; tests pass a shorter `idleTimeoutMs`. */
export const IDLE_TIMEOUT_MS = 30_000;
/** Run and repository job IDs as the launcher accepts them; each names its scratch folder `tmp/<id>`. */
export const RUN_ID = /^RUN-[0-9TZ]+-[A-F0-9]{8}$/;
export const JOB_ID = /^JOB-[0-9TZ]+-[A-F0-9]{8}$/;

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

// Every call below passes `agent: false`: one fresh connection per request. The shared agent keeps idle sockets, and
// after the runner service restarts on the same socket path the next call would reuse a dead one and fail with
// ECONNRESET, which the server reports as a spurious `runner-unavailable`.
function get(socket: string, path: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const call = request({ socketPath: socket, path, timeout: timeoutMs, agent: false }, (response) => {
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
 * other than the launcher's own last line then waits (`idleTimeoutMs`, 30 s by default) for its `/idle?run=<runId>`,
 * which answers once the container is removed. A run the kernel killed for TB_RUN_MEMORY ends `refused`
 * "out-of-memory" (ADR 0015).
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
  onLine: (line: string, stream: "stdout" | "stderr", exempt: boolean) => void;
  /** Lines that do not count toward `maxOutputBytes` (see lineReader). */
  exempt?: (line: string, stream: "stdout" | "stderr") => boolean;
  idleTimeoutMs?: number;
}): Promise<ConfinedResult> {
  const body = { runId: options.runId, repository: options.repository, cwd: options.cwd, argv: options.argv };
  const { started: _started, ...result } = await post("/run", body, options, (code) => (code === "repository-not-allowed" ? code : "runner-unavailable"));
  return result as ConfinedResult;
}

/** Codes the launcher refuses a job with before any container (400 and 409); anything else is runner-unavailable. */
const JOB_REFUSALS = new Set(["invalid", "repository-not-allowed", "no-lockfile", "tool-not-installed", "busy", "folder-in-use"]);

export interface JobResult extends Omit<ConfinedResult, "refused"> {
  refused: string | null;
  /** The launcher accepted the job (200); a stream that then ends without an exit line means it was interrupted. */
  started: boolean;
}

/**
 * Sends one repository job (POST /job, ADR 0007) and streams its output back like runConfined. `refused` is a
 * launcher refusal code (JOB_REFUSALS), "runner-unavailable", "confinement-failed" or "out-of-memory" (ADR 0011);
 * `exitCode` is the job's exit line (for a clone: the fetch's code, or 20 when the checkout failed).
 */
export function runJob(options: {
  socket: string;
  body: Record<string, unknown>;
  timeoutMs: number;
  maxOutputBytes: number;
  signal: AbortSignal;
  onLine: (line: string, stream: "stdout" | "stderr") => void;
  idleTimeoutMs?: number;
}): Promise<JobResult> {
  return post("/job", options.body, options, (code) => (typeof code === "string" && JOB_REFUSALS.has(code) ? code : "runner-unavailable"));
}

async function post(
  path: string,
  payload: Record<string, unknown>,
  options: { socket: string; timeoutMs: number; maxOutputBytes: number; signal: AbortSignal; onLine: (line: string, stream: "stdout" | "stderr", exempt: boolean) => void; exempt?: (line: string, stream: "stdout" | "stderr") => boolean; idleTimeoutMs?: number },
  refusal: (code: unknown) => string,
): Promise<JobResult> {
  const { clean, ...result } = await new Promise<Omit<JobResult, "idle"> & { clean: boolean }>((resolve) => {
    const state = { timedOut: false, cancelled: false, outputLimited: false, exitCode: null as number | null, refused: null as string | null, started: false, settled: false };
    if (options.signal.aborted) return resolve({ ...state, cancelled: true, clean: true });
    const body = JSON.stringify(payload);
    const call = request({
      socketPath: options.socket,
      agent: false,
      method: "POST",
      path,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    });
    let answered = false;

    // `clean`: the launcher's own last word, sent only after it removed the container (or never made one).
    const finish = (refused: string | null = null, clean = false) => {
      if (state.settled) return;
      state.settled = true;
      clearTimeout(timer);
      options.signal.removeEventListener("abort", onAbort);
      call.destroy();
      const ended = state.timedOut || state.cancelled || state.outputLimited;
      // Nothing came back and the run was not ended here: the launcher went away.
      const reason = state.refused ?? refused ?? (!ended && state.exitCode === null ? "runner-unavailable" : null);
      resolve({ timedOut: state.timedOut, cancelled: state.cancelled, outputLimited: state.outputLimited, exitCode: state.exitCode, refused: reason, started: state.started, clean });
    };
    const hangUp = (flag: "timedOut" | "cancelled" | "outputLimited") => {
      state[flag] = true;
      finish();
    };
    const timer = setTimeout(() => hangUp("timedOut"), options.timeoutMs);
    const onAbort = () => hangUp("cancelled");
    options.signal.addEventListener("abort", onAbort, { once: true });
    const output = lineReader(options.maxOutputBytes, options.onLine, () => hangUp("outputLimited"), false, options.exempt);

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
          // The launcher could not confirm a container gone: never "nothing to wait for".
          finish(refusal(code), code !== "removal-failed");
        });
        return;
      }
      state.started = true;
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
          else if (item.error === "confinement-failed" || item.error === "out-of-memory") state.refused = item.error;
          else return finish("runner-unavailable");
        }
      });
      response.on("end", () => {
        output.end("stdout");
        output.end("stderr");
        finish(null, state.exitCode !== null || state.refused !== null);
      });
      response.on("error", () => finish("runner-unavailable"));
    });
    call.end(body);
  });
  // Only this run's or job's own request: another one's work must not make the wait time out.
  const id = encodeURIComponent(String(payload.runId ?? payload.jobId));
  return { ...result, idle: clean || (await get(options.socket, `/idle?run=${id}`, options.idleTimeoutMs ?? IDLE_TIMEOUT_MS)) };
}

function getJson(socket: string, path: string, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve) => {
    const call = request({ socketPath: socket, path, timeout: timeoutMs, agent: false }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_MESSAGE) call.destroy();
        else chunks.push(chunk);
      });
      response.on("end", () => {
        try {
          resolve(response.statusCode === 200 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null);
        } catch {
          resolve(null);
        }
      });
      response.on("error", () => resolve(null));
    });
    call.on("timeout", () => call.destroy());
    call.on("error", () => resolve(null));
    call.end();
  });
}

/** Names of the repository folders the launcher sees under /data/repos; null when it did not answer in time. */
export async function repositoryPresence(socket: string, timeoutMs = 3000): Promise<Set<string> | null> {
  const body = (await getJson(socket, "/repositories", timeoutMs)) as { present?: unknown } | null;
  return Array.isArray(body?.present) && body.present.every((name) => typeof name === "string") ? new Set(body.present as string[]) : null;
}

/** Whether /data/repos/<name> exists and its origin as the launcher reads it; null when unavailable. */
export async function repositoryOrigin(socket: string, name: string, timeoutMs = 3000): Promise<{ present: boolean; origin: string | null; managed: boolean } | null> {
  const body = (await getJson(socket, "/repositories/" + encodeURIComponent(name), timeoutMs)) as Record<string, unknown> | null;
  if (typeof body?.present !== "boolean" || typeof body.managed !== "boolean" || (body.origin !== null && typeof body.origin !== "string")) return null;
  return { present: body.present, origin: body.origin as string | null, managed: body.managed };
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

/**
 * Hosted start (ADR 0012): removes the scratch folders of runs and jobs that an earlier process kept because the launcher
 * did not confirm their container removed. The list is read before the first await, so the caller must call this before
 * the server accepts requests: no run or job started later is in it. Each folder is removed only after
 * `/idle?run=<id>` answers 200; on the first other answer the rest stays for the next start. Links are removed, never
 * followed. Logs carry ids only. Returns the ids removed.
 */
export async function sweepScratch(
  socket: string,
  tmpDir: string,
  options: { readyWithinMs?: number; idleTimeoutMs?: number } = {},
): Promise<string[]> {
  let ids: string[];
  try {
    // Only a real folder: a link here could point the removals below at any folder.
    ids = lstatSync(tmpDir).isDirectory() ? readdirSync(tmpDir).filter((name) => RUN_ID.test(name) || JOB_ID.test(name)) : [];
  } catch {
    ids = [];
  }
  if (!ids.length) return [];
  // `app` may start before `runner`: give the launcher a while to come up.
  const until = Date.now() + (options.readyWithinMs ?? 60_000);
  while (!(await runnerReady(socket, 2000))) {
    if (Date.now() >= until) {
      process.stderr.write("runner: sweep-skipped\n");
      return [];
    }
    await delay(Math.min(2000, until - Date.now()));
  }
  const swept: string[] = [];
  for (const id of ids) {
    if (!(await get(socket, `/idle?run=${id}`, options.idleTimeoutMs ?? IDLE_TIMEOUT_MS))) {
      process.stderr.write("runner: sweep-skipped\n");
      break;
    }
    const dir = join(tmpDir, id);
    try {
      await unlockTree(dir);
      await rm(dir, { recursive: true, force: true });
      swept.push(id);
      process.stderr.write(`runner: scratch-swept ${id}\n`);
    } catch {
      process.stderr.write(`runner: sweep-failed ${id}\n`);
    }
  }
  return swept;
}
