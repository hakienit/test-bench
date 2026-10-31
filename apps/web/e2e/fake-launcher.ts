import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A stand-in for the `runner` service (TB-003, ADR 0007, plan section 2.7) on a Unix socket (a named pipe on Windows): /healthz, /idle,
// GET /repositories, GET /repositories/<name>, POST /job and POST /run with scripted answers, a "busy" and a
// "down" switch, and a record of every request. It never starts a container.
// Like the real launcher (packages/runners/src/launcher.ts) it validates every POST /job body before it answers:
// exact key set per operation, jobId shape, `url` equal to its own URL.href with the https rules, `branch` null or a
// valid name, `repository` /data/repos/<name>, a clone's or update's scratch folder tmp/<jobId> present; an update's
// `base` null or 12, 40 or 64 lowercase hex digits (TB-017) and its folder present on the fake VM (TB-004, plan 2.5); it keeps one slot (a
// request while another is active answers 409 busy). Refusal codes: invalid, repository-not-allowed, no-lockfile,
// tool-not-installed, busy, folder-in-use, runner-unavailable; `{"error":"confinement-failed"}` or `{"error":"out-of-memory"}` as a last line.
// Used by apps/server/src/repositories.test.ts (own server process) and apps/web/e2e/repositories-hosted.spec.ts.

/** A commit as the fetch step prints it: the short form padded with zeros to the 40 hex digits of a full id (TB-017). */
export const full = (short: string) => short.padEnd(40, "0");

/** A held answer: the fake waits for `open()` before it replies, and says when the request arrived. */
export class Gate {
  readonly opened: Promise<void>;
  readonly reached: Promise<void>;
  open!: () => void;
  reach!: () => void;
  constructor() {
    this.opened = new Promise((done) => (this.open = done));
    this.reached = new Promise((done) => (this.reach = done));
  }
}

export interface Reply {
  /** Output lines, written as NDJSON `{"s":"stdout"|"stderr","d":...}` before the exit line. */
  lines?: Array<[stream: "stdout" | "stderr", text: string]>;
  /** The exit code of the last line; default 0. */
  exit?: number;
  /** A refusal before any container: JSON `{"error": code}` with this status. */
  refuse?: { status: number; error: string };
  /** The `{"error":"confinement-failed"}` last line instead of an exit line. */
  confinementFailed?: boolean;
  /** The `{"error":"out-of-memory"}` last line instead of an exit line (TB-020): the job container hit its memory limit. */
  outOfMemory?: boolean;
  /** Send the first lines, then wait for the gate before the rest. */
  hold?: Gate;
}

export interface Recorded {
  method: string;
  path: string;
  /** Parsed JSON body of a POST; null for a GET. */
  body: Record<string, unknown> | null;
  /** The job's or run's `tmp/<id>/run.env` as it stood when the request arrived; null when there was none. */
  env: Record<string, string> | null;
  /** The raw text of the request body. */
  raw: string;
}

export type Script = Reply | ((body: Record<string, unknown>) => Reply);

const JOB_ID = /^JOB-[0-9TZ]+-[A-F0-9]{8}$/;
const RUN_ID = /^RUN-[0-9TZ]+-[A-F0-9]{8}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** Exact key sets of POST /job bodies, by operation (plan 2.7). */
const KEYS: Record<string, string> = {
  clone: "branch,fresh,jobId,op,repository,url",
  update: "base,branch,jobId,op,repository,url",
  adopt: "jobId,op,repository,url",
  install: "jobId,op,repository",
  browsers: "jobId,op,repository",
};

// The address and branch rules of repo-job.mjs, written out again so the fake is an independent check.
function validUrl(url: unknown): boolean {
  if (typeof url !== "string" || url.length > 1024 || /[\s\u0000-\u001f\u007f-\u009f?#]/.test(url) || !url.startsWith("https://")) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password && parsed.pathname.length > 1 && parsed.href === url;
  } catch {
    return false;
  }
}

function validBranch(branch: unknown): boolean {
  return (
    typeof branch === "string" && branch.length >= 1 && branch.length <= 255 &&
    !/[\s\u0000-\u001f\u007f-\u009f~^:?*[\\]/.test(branch) && !/^[-/]/.test(branch) &&
    !/(\/|\.|\.lock)$/.test(branch) && !/\.\.|\/\/|@\{/.test(branch)
  );
}

/**
 * The last line of a successful clone or update: what repo-job.mjs prints (plan 2.7). `lockfileChanged` is the
 * update's flag (TB-004); left out, the line has no such key (the app then counts it as true).
 */
export const resultLine = (branch: string, commit: string, lockfileChanged?: boolean): [stream: "stdout", text: string] => [
  "stdout",
  "TEST_BENCH_RESULT " + JSON.stringify(lockfileChanged === undefined ? { branch, commit } : { branch, commit, lockfileChanged }) + "\n",
];

export class FakeLauncher {
  readonly socket: string;
  readonly requests: Recorded[] = [];
  /** Folders that exist on the fake VM: name to origin and whether Test Bench manages them (git dir under /data/git). */
  readonly repositories = new Map<string, { origin: string | null; managed: boolean }>();
  /** Every connection is dropped: the launcher is unreachable. */
  down = false;
  /** GET /repositories and GET /repositories/<name> drop the connection, jobs still work: presence cannot be read. */
  presenceDown = false;
  /** POST /job and POST /run answer 409 busy. */
  busy = false;
  private readonly dataDir: string | null;
  private active = false;
  private readonly scripts = new Map<string, Script[]>();
  private readonly gates: Gate[] = [];
  private readonly server: Server;

  constructor(dataDir: string | null) {
    // Windows has no file sockets: a named pipe there, a short temp path elsewhere (sun_path is ~104 bytes).
    this.socket = process.platform === "win32" ? `\\\\.\\pipe\\tb-fake-${randomUUID()}` : join(tmpdir(), `tb-fk-${randomUUID().slice(0, 8)}.sock`);
    this.dataDir = dataDir;
    this.server = createServer((request, response) => void this.handle(request, response));
  }

  async listen(): Promise<void> {
    await new Promise<void>((done) => this.server.listen(this.socket, done));
  }

  async close(): Promise<void> {
    this.openAll();
    this.server.closeAllConnections();
    await new Promise<void>((done) => this.server.close(() => done()));
    // A pipe name is not a file; Node removes the socket file itself on close, this covers a crash.
    if (process.platform !== "win32") rmSync(this.socket, { force: true });
  }

  /** Forgets requests and scripts, drops the switches and opens every held answer; folders stay when `keepFolders`. */
  reset(keepFolders = false): void {
    this.openAll();
    this.requests.length = 0;
    if (!keepFolders) this.repositories.clear();
    this.scripts.clear();
    this.down = false;
    this.presenceDown = false;
    this.busy = false;
  }

  /** Answers the next POST /job of this operation (`clone`, `update`, `adopt`, `install`, `browsers`) or POST /run (`run`) with this. */
  script(operation: string, ...replies: Script[]): void {
    this.scripts.set(operation, [...(this.scripts.get(operation) ?? []), ...replies]);
  }

  /** A gate for a reply: `fake.script("clone", { hold: gate })`. */
  gate(): Gate {
    const gate = new Gate();
    this.gates.push(gate);
    return gate;
  }

  openAll(): void {
    for (const gate of this.gates.splice(0)) gate.open();
  }

  /** The recorded POST /job bodies, in order; `operation` filters. */
  jobs(operation?: string): Recorded[] {
    return this.requests.filter((item) => item.path === "/job" && (operation === undefined || item.body?.op === operation));
  }

  runs(): Recorded[] {
    return this.requests.filter((item) => item.path === "/run");
  }

  /** The reply for an operation: the next scripted one, else a success. */
  private next(operation: string, body: Record<string, unknown>): Reply {
    const queued = this.scripts.get(operation)?.shift();
    if (queued) return typeof queued === "function" ? queued(body) : queued;
    if (operation === "update") return { lines: [resultLine(typeof body.branch === "string" ? body.branch : "main", full("0123456789ab"), false)] };
    return operation === "clone" ? { lines: [resultLine("main", full("0123456789ab"))] } : {};
  }

  /** The code the real launcher answers 400 with for a malformed body, else null. */
  private validate(path: string, operation: string, body: Record<string, unknown> | null): string | null {
    if (!body || Array.isArray(body)) return "invalid";
    if (path === "/run") return Object.keys(body).sort().join() === "argv,cwd,repository,runId" && RUN_ID.test(String(body.runId)) ? null : "invalid";
    if (!Object.hasOwn(KEYS, operation) || Object.keys(body).sort().join() !== KEYS[operation]) return "invalid";
    if (!JOB_ID.test(String(body.jobId))) return "invalid";
    if ("url" in body && !validUrl(body.url)) return "invalid";
    if (operation === "clone" && ((body.branch !== null && !validBranch(body.branch)) || typeof body.fresh !== "boolean")) return "invalid";
    if (operation === "update" && ((body.branch !== null && !validBranch(body.branch)) || (body.base !== null && !(typeof body.base === "string" && /^(?:[0-9a-f]{12}|[0-9a-f]{40}|[0-9a-f]{64})$/.test(body.base))))) return "invalid";
    const repository = body.repository;
    const name = typeof repository === "string" && repository.startsWith("/data/repos/") ? repository.slice("/data/repos/".length) : "";
    if (!NAME.test(name)) return "repository-not-allowed";
    // An update never creates the checkout folder: a missing one is refused, as the real launcher does.
    if (operation === "update" && !this.repositories.has(name)) return "repository-not-allowed";
    // A clone or update writes its token into tmp/<jobId>/run.env first; the folder must be there.
    if ((operation === "clone" || operation === "update") && this.dataDir) {
      try {
        if (!statSync(join(this.dataDir, "tmp", String(body.jobId))).isDirectory()) return "invalid";
      } catch {
        return "invalid";
      }
    }
    return null;
  }

  private env(id: unknown): Record<string, string> | null {
    if (!this.dataDir || typeof id !== "string" || !/^[A-Za-z0-9-]+$/.test(id)) return null;
    try {
      const entries = readFileSync(join(this.dataDir, "tmp", id, "run.env"), "utf8").split("\0").filter(Boolean);
      return Object.fromEntries(entries.map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]));
    } catch {
      return null;
    }
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (this.down) return void request.socket.destroy();
    const path = new URL(request.url ?? "/", "http://runner").pathname;
    const json = (status: number, body: unknown) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    };
    let raw = "";
    for await (const chunk of request) raw += chunk;
    let body: Record<string, unknown> | null = null;
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    } catch {
      body = null;
    }
    const post = request.method === "POST";
    const id = post ? (path === "/run" ? body?.runId : body?.jobId) : undefined;
    this.requests.push({ method: request.method ?? "GET", path, body, env: post ? this.env(id) : null, raw });

    const text = () => void response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" }).end("ok");
    if (request.method === "GET" && path === "/healthz") return text();
    if (request.method === "GET" && path === "/idle") return text();
    if (this.presenceDown && request.method === "GET" && path.startsWith("/repositories")) return void request.socket.destroy();
    if (request.method === "GET" && path === "/repositories") return json(200, { present: [...this.repositories.keys()] });
    const one = /^\/repositories\/([^/]+)$/.exec(path);
    if (request.method === "GET" && one) {
      const name = decodeURIComponent(one[1]!);
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name)) return json(400, { error: "invalid" });
      const found = this.repositories.get(name);
      return json(200, { present: Boolean(found), origin: found?.origin ?? null, managed: found?.managed ?? false });
    }
    if (post && (path === "/job" || path === "/run")) {
      // One container at a time, as the real launcher: a second request while one is active is refused.
      if (this.busy || this.active) return json(409, { error: "busy" });
      const operation = path === "/run" ? "run" : String(body?.op);
      const refusal = this.validate(path, operation, body);
      if (refusal) return json(400, { error: refusal });
      const reply = this.next(operation, body ?? {});
      if (reply.refuse) return json(reply.refuse.status, { error: reply.refuse.error });
      this.active = true;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this.active = false;
      };
      response.on("close", release);
      let gone = false;
      response.on("close", () => (gone = true));
      response.writeHead(200, { "Content-Type": "application/x-ndjson" });
      const write = (value: unknown) => gone || response.write(JSON.stringify(value) + "\n");
      for (const [stream, text] of reply.lines ?? []) write({ s: stream, d: text });
      if (reply.hold) {
        reply.hold.reach();
        await Promise.race([reply.hold.opened, new Promise<void>((done) => response.on("close", done))]);
      }
      if (gone) return;
      // The slot is free once the last line is written, as in the real launcher, before the client can ask again.
      release();
      if (reply.confinementFailed) write({ error: "confinement-failed" });
      else if (reply.outOfMemory) write({ error: "out-of-memory" });
      else {
        write({ exit: reply.exit ?? 0 });
        // A finished clone leaves a folder behind: the VM now has it, with Test Bench's own git directory.
        if (operation === "clone" && (reply.exit ?? 0) === 0 && typeof body?.repository === "string")
          this.repositories.set(body.repository.split("/").pop()!, { origin: String(body.url), managed: true });
      }
      response.end();
      return;
    }
    json(404, { error: "not-found" });
  }
}

/** Starts a fake on its own fresh socket (`fake.socket`: a named pipe on Windows); pass that to `--run-socket`. */
export async function startFakeLauncher(dataDir: string | null = null): Promise<FakeLauncher> {
  const fake = new FakeLauncher(dataDir);
  await fake.listen();
  return fake;
}
