// The server process (ADR 0016): started on the bundled Node, spoken to over Node's IPC channel.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { join } from "node:path";

export interface Ready {
  /** `http://127.0.0.1:<port>`, no path. */
  origin: string;
  token: string;
  version: string;
}

export interface Status {
  runs: string[];
  jobs: string[];
}

/** The server ended before it was ready; `stderr` is the tail of what it wrote. */
export type Outcome = { kind: "ready"; ready: Ready } | { kind: "ended"; code: number | null; stderr: string };

export interface StartOptions {
  node: string;
  /** Node flags before the script (`--import <resolve hook>`). */
  nodeArgs: string[];
  script: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  /** Sent on stdin, never on the command line or in the environment (criterion 19). */
  passphrase?: string;
}

const STOP_TIMEOUT_MS = 45_000;
const STATUS_TIMEOUT_MS = 5_000;

function isReady(message: unknown): message is { type: "ready" } & Ready {
  const m = message as Partial<Ready> & { type?: unknown };
  return m?.type === "ready" && typeof m.token === "string" && m.token.length > 0 && typeof m.version === "string" && typeof m.origin === "string" && /^http:\/\/127\.0\.0\.1:\d+$/.test(m.origin);
}

/** Ends a process and everything it started: `taskkill /T` on Windows, where a signal does not reach the tree. */
export function killTree(child: ChildProcess) {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === "win32") spawnSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  else child.kill("SIGKILL");
}

export class Server {
  readonly child: ChildProcess;
  /** Resolves with the first thing that happens: ready, or the end of the process. */
  readonly outcome: Promise<Outcome>;
  private isReady = false;
  private ended = false;
  private stderr = "";
  private readonly gone: Promise<void>;

  constructor(options: StartOptions) {
    this.child = spawn(options.node, [...options.nodeArgs, options.script, ...options.args], {
      env: options.env,
      cwd: options.cwd,
      // stdout is never read: it prints the sign-in link with the token (criterion 4).
      stdio: [options.passphrase === undefined ? "ignore" : "pipe", "ignore", "pipe", "ipc"],
      windowsHide: true,
    });
    this.child.stderr?.on("data", (chunk) => (this.stderr = (this.stderr + chunk).slice(-8000)));
    this.child.stdin?.on("error", () => undefined);
    this.child.stdin?.end(options.passphrase === undefined ? undefined : options.passphrase + "\n");
    this.gone = new Promise((done) => this.child.once("exit", () => ((this.ended = true), done())));
    this.outcome = new Promise((done) => {
      this.child.on("message", (message) => {
        if (isReady(message)) {
          this.isReady = true;
          done({ kind: "ready", ready: { origin: message.origin, token: message.token, version: message.version } });
        }
      });
      // `close`, not `exit`: stderr is complete only after it.
      this.child.once("close", (code) => done({ kind: "ended", code, stderr: this.stderr }));
      this.child.once("error", (error) => done({ kind: "ended", code: null, stderr: error.message }));
    });
  }

  /** Calls `callback` when the process ends. */
  onExit(callback: (code: number | null, stderr: string) => void) {
    this.child.once("close", (code) => callback(code, this.stderr));
  }

  /**
   * Answers the server's `pick-folder` requests (ADR 0022) with `{ type: "picked-folder", id, path }`, the path from
   * `pick` or null. The server validates the path again and accepts it only for its pending id.
   */
  onPickFolder(pick: () => Promise<string | null>) {
    this.child.on("message", (message) => {
      const m = message as { type?: unknown; id?: unknown };
      if (m?.type !== "pick-folder" || !Number.isSafeInteger(m.id)) return;
      void pick()
        .catch(() => null)
        .then((path) => this.child.connected && this.child.send({ type: "picked-folder", id: m.id, path }, () => undefined));
    });
  }

  /**
   * What a shutdown would cancel. Empty before the server is ready and after it ended; undefined when the ready
   * server does not answer in time or the message cannot be sent (the caller then asks, TB-030 F5).
   */
  status(timeoutMs = STATUS_TIMEOUT_MS): Promise<Status | undefined> {
    if (!this.isReady || this.ended || !this.child.connected) return Promise.resolve({ runs: [], jobs: [] });
    return new Promise((done) => {
      const finish = (status: Status | undefined) => {
        clearTimeout(timer);
        this.child.off("message", listen);
        done(status);
      };
      const listen = (message: unknown) => {
        const m = message as { type?: unknown; runs?: unknown; jobs?: unknown };
        if (m?.type !== "status") return;
        const names = (value: unknown) => (Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : []);
        finish({ runs: names(m.runs), jobs: names(m.jobs) });
      };
      const timer = setTimeout(() => finish(undefined), timeoutMs);
      this.child.on("message", listen);
      this.child.send({ type: "status" }, (error) => error && finish(undefined));
    });
  }

  /** Asks the server to cancel its work and end (it also ends alone when this channel closes); kills the tree if it does not. */
  async stop(): Promise<void> {
    if (this.ended) return;
    // Before it is ready there is no work to cancel and nothing listens for the message.
    if (this.isReady && this.child.connected) this.child.send({ type: "shutdown" }, () => undefined);
    else killTree(this.child);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((done) => (timer = setTimeout(done, STOP_TIMEOUT_MS)));
    await Promise.race([this.gone, late]);
    clearTimeout(timer);
    if (!this.ended) {
      killTree(this.child);
      await this.gone;
    }
  }
}
