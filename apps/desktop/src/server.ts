// The server process (ADR 0016): started on the bundled Node, spoken to over Node's IPC channel.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { browserCommand, type BrowserCommand } from "./browser.ts";
import { SHUTDOWN_LINE } from "./logic.ts";

// TB-084: the desktop's own stderr may be a closed pipe (a terminal that went away); unhandled, Electron shows an error dialog.
process.stderr.on("error", () => undefined);

export interface Ready {
  /** `http://127.0.0.1:<port>`, no path. */
  origin: string;
  token: string;
  version: string;
}

export interface Status {
  runs: string[];
  jobs: string[];
  /** Local clones and updates, running or queued (TB-044). */
  localGit: number;
  /** A fast-forward merge runs: a stop waits for it instead of killing it. */
  merging: boolean;
}

/** Nothing active: before the server is ready, after it ended, and with no server. */
export const IDLE: Status = { runs: [], jobs: [], localGit: 0, merging: false };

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
// The server's MERGE_TIMEOUT_MS (5 minutes, apps/server/src/local-git.ts) plus a margin for its own kill and clean-up.
const MERGE_WAIT_MS = 5 * 60_000 + 30_000;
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
  /** The server's stderr after its last newline, not yet forwarded (TB-084). */
  private pending = "";
  /** A stop killed the tree; read by every stop's `[stop]` line, also one that overlapped it (TB-084). */
  private killed = false;
  private readonly gone: Promise<void>;
  /** The newest `notifications` message: the one sent right after `ready` can arrive before anyone subscribes. */
  private notices: unknown;

  constructor(options: StartOptions) {
    this.child = spawn(options.node, [...options.nodeArgs, options.script, ...options.args], {
      env: options.env,
      cwd: options.cwd,
      // stdout is never read: it prints the sign-in link with the token (criterion 4).
      stdio: [options.passphrase === undefined ? "ignore" : "pipe", "ignore", "pipe", "ipc"],
      windowsHide: true,
    });
    this.child.stderr?.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-8000);
      // TB-084: only whole lines that are shutdown stages reach the desktop's stderr; the partial last line waits, capped.
      const lines = (this.pending + chunk).split("\n");
      this.pending = lines.pop()!.slice(-100);
      for (const piece of lines) {
        const line = piece.replace(/\r$/, "");
        if (SHUTDOWN_LINE.test(line)) process.stderr.write(line + "\n");
      }
    });
    this.child.stdin?.on("error", () => undefined);
    this.child.stdin?.end(options.passphrase === undefined ? undefined : options.passphrase + "\n");
    this.gone = new Promise((done) => this.child.once("exit", () => ((this.ended = true), done())));
    this.outcome = new Promise((done) => {
      this.child.on("message", (message) => {
        if ((message as { type?: unknown })?.type === "notifications") this.notices = message;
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
   * Answers the server's `pick-workbook` requests (TB-055a) with `{ type: "picked-workbook", id, path }`, the path from
   * `pick` or null. `folder` is the folder to start in, null or a string; any other value ignores the message.
   */
  onPickWorkbook(pick: (folder: string | null) => Promise<string | null>) {
    this.child.on("message", (message) => {
      const m = message as { type?: unknown; id?: unknown; folder?: unknown };
      if (m?.type !== "pick-workbook" || !Number.isSafeInteger(m.id) || (m.folder !== null && typeof m.folder !== "string")) return;
      void pick(m.folder)
        .catch(() => null)
        .then((path) => this.child.connected && this.child.send({ type: "picked-workbook", id: m.id, path }, () => undefined));
    });
  }

  /**
   * Answers the server's `open-trace` messages (ADR 0027): `viewer` is the viewer folder, `trace` the trace file, both
   * absolute paths. `open` checks the files itself; nothing is sent back.
   */
  onOpenTrace(open: (viewer: string, trace: string) => void) {
    this.child.on("message", (message) => {
      const m = message as { type?: unknown; viewer?: unknown; trace?: unknown };
      if (m?.type !== "open-trace" || typeof m.viewer !== "string" || typeof m.trace !== "string" || !isAbsolute(m.viewer) || !isAbsolute(m.trace)) return;
      open(m.viewer, m.trace);
    });
  }

  /**
   * Hands the server's `notifications` messages (ADR 0024) to `handle`, the newest one received so far first; `handle`
   * validates every field (notices.ts). Ids repeat only in that first one, and the shell skips ids it saw.
   */
  onNotifications(handle: (message: unknown) => void) {
    if (this.notices !== undefined) handle(this.notices);
    this.child.on("message", (message) => (message as { type?: unknown })?.type === "notifications" && handle(message));
  }

  /** Marks a notification read after its OS notice was clicked; dropped when the channel is gone. */
  markRead(id: number) {
    if (!this.ended && this.child.connected) this.child.send({ type: "notification-read", id }, () => undefined);
  }

  /** Hands the server's manual browser messages (TB-053, ADR 0037) to `handle`, once each is checked field by field; others are ignored. */
  onBrowser(handle: (command: BrowserCommand) => void) {
    this.child.on("message", (message) => {
      const command = browserCommand(message);
      if (command) handle(command);
    });
  }

  /** A `browser-state`, `browser-captured` or `browser-ended` message to the server; dropped when the channel is gone. */
  sendBrowser(message: { type: `browser-${string}` } & Record<string, unknown>) {
    if (!this.ended && this.child.connected) this.child.send(message, () => undefined);
  }

  /**
   * What a shutdown would cancel. Empty before the server is ready and after it ended; undefined when the ready
   * server does not answer in time or the message cannot be sent (the caller then asks, TB-030 F5).
   */
  status(timeoutMs = STATUS_TIMEOUT_MS): Promise<Status | undefined> {
    if (!this.isReady || this.ended || !this.child.connected) return Promise.resolve(IDLE);
    return new Promise((done) => {
      const finish = (status: Status | undefined) => {
        clearTimeout(timer);
        this.child.off("message", listen);
        done(status);
      };
      const listen = (message: unknown) => {
        const m = message as { type?: unknown; runs?: unknown; jobs?: unknown; localGit?: unknown; merging?: unknown };
        if (m?.type !== "status") return;
        const names = (value: unknown) => (Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : []);
        finish({ runs: names(m.runs), jobs: names(m.jobs), localGit: Number.isSafeInteger(m.localGit) && (m.localGit as number) > 0 ? (m.localGit as number) : 0, merging: m.merging === true });
      };
      const timer = setTimeout(() => finish(undefined), timeoutMs);
      this.child.on("message", listen);
      this.child.send({ type: "status" }, (error) => error && finish(undefined));
    });
  }

  /** True when the process ended within `ms`. */
  private async endsWithin(ms: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((done) => (timer = setTimeout(done, Math.max(0, ms))));
    await Promise.race([this.gone, late]);
    clearTimeout(timer);
    return this.ended;
  }

  /**
   * Asks the server to cancel its work and end (it also ends alone when this channel closes); kills the tree if it does
   * not within `graceMs`. A fast-forward merge is never killed (TB-044, ADR 0022): when the server still runs at the
   * deadline and says a merge is running, it gets until `mergeMs` after the stop began, the merge's own limit plus a margin.
   * The question is asked then, not before, so a merge that started after the quit was confirmed is covered too.
   */
  async stop(graceMs = STOP_TIMEOUT_MS, mergeMs = MERGE_WAIT_MS): Promise<void> {
    if (this.ended) return;
    const began = Date.now();
    // Before it is ready there is no work to cancel and nothing listens for the message.
    if (this.isReady && this.child.connected) this.child.send({ type: "shutdown" }, () => undefined);
    else {
      killTree(this.child);
      this.killed = true;
    }
    if (!(await this.endsWithin(graceMs)) && (await this.status())?.merging) await this.endsWithin(mergeMs - (Date.now() - began));
    if (!this.ended) {
      killTree(this.child);
      this.killed = true;
      await this.gone;
    }
    // TB-084: how long the stop took and whether it had to kill; the desktop-e2e job log shows it.
    process.stderr.write(`[stop] ${this.killed ? "killed" : "ended"} ${Date.now() - began} ms\n`);
  }
}
