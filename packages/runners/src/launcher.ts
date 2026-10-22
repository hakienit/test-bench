// Hosted run launcher (docs/adr/0005): the `runner` service runs this as uid 1000 with the Docker socket's
// group. `app` posts one run at a time on a Unix socket; the launcher starts it in a fresh container of its
// own image from the fixed template below, streams the output back as NDJSON, and stops and removes the
// container when the run ends or `app` hangs up. Usage: node launcher.ts <socketPath> [--data-dir <dir>] [--docker <socket>]
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { createServer, type IncomingMessage, request, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { parseArgs } from "node:util";

export interface LauncherOptions {
  /** The Docker Engine socket. */
  docker: string;
  /** The server's data directory, inside the data volume as this container mounts it. */
  dataDir: string;
  /** This container's ID or name; Docker sets the hostname to the short ID. */
  self: string;
}

/** What the launcher learns about its own container: every run container is built from it. */
export interface Host {
  image: string;
  volume: string;
  volumeRoot: string;
  project: string;
  network: string;
}

export interface Mount {
  Type: "volume";
  Source: string;
  Target: string;
  ReadOnly: boolean;
  VolumeOptions: { NoCopy: true; Subpath?: string };
}

/** Docker Engine 26: the first API with volume subpath mounts. */
export const API = "/v1.45";
export const SENTINEL = "TEST_BENCH_CONFINED";
/** Root stage of every run container (devops, deploy/run-entry.sh): blocks the metadata routes, drops to uid 1000, runs run-exec.mjs. */
export const RUN_ENTRY = "/app/deploy/run-entry.sh";
/** The whole environment of a run container. The suite's variables arrive later, in run.env. */
export const RUN_ENV = ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOME=/home/node", "TMPDIR=/tmp"];
/** HostConfig keys the template never sets: each would share the host's devices, namespaces, paths or masks. */
export const NEVER_SET = [
  "Binds",
  "Privileged",
  "Devices",
  "DeviceRequests",
  "DeviceCgroupRules",
  "PidMode",
  "UTSMode",
  "UsernsMode",
  "CgroupnsMode",
  "Cgroup",
  "CgroupParent",
  "VolumesFrom",
  "Links",
  "PortBindings",
  "PublishAllPorts",
  "GroupAdd",
  "Sysctls",
  "Runtime",
  "MaskedPaths",
  "ReadonlyPaths",
  "OomKillDisable",
];
const RUN_ID = /^RUN-[0-9TZ]+-[A-F0-9]{8}$/;
export const REPOSITORY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const MAX_BODY = 256 * 1024;
const MAX_FRAME = 1024 * 1024;
/** Output is sent in pieces of at most this many characters, so one NDJSON line stays under 1 MiB escaped. */
const PIECE = 64 * 1024;

export class LauncherError extends Error {
  readonly status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}
const unavailable = (code: string) => new LauncherError(503, code);

/** One call to the Docker Engine API; the body is JSON or empty. */
export function engine(docker: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const call = request(
      {
        socketPath: docker,
        method,
        path,
        timeout: 60_000,
        headers: data === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 8 * 1024 * 1024) return void call.destroy(new Error("engine-reply-too-large"));
          chunks.push(chunk);
        });
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown = null;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            parsed = text;
          }
          resolve({ status: response.statusCode ?? 0, body: parsed });
        });
        response.on("error", reject);
      },
    );
    call.on("timeout", () => call.destroy(new Error("engine-timeout")));
    call.on("error", reject);
    call.end(data);
  });
}

const atLeast = (version: unknown, minimum: string) => {
  const [major = 0, minor = 0] = String(version).split(".").map(Number);
  const [wantMajor = 0, wantMinor = 0] = minimum.split(".").map(Number);
  return major > wantMajor || (major === wantMajor && minor >= wantMinor);
};
const inside = (root: string, path: string) => path === root || path.startsWith(root + sep);
/** A path below the volume root as the Engine wants a subpath: relative, with forward slashes. */
const subpath = (host: Host, path: string) => relative(host.volumeRoot, path).split(sep).join("/");

/** `source` (a path below the volume root) mounted at `target`, by default the same path. */
export function volumeMount(host: Host, source: string, readOnly: boolean, target = source): Mount {
  const path = subpath(host, source);
  return { Type: "volume", Source: host.volume, Target: target, ReadOnly: readOnly, VolumeOptions: { NoCopy: true, ...(path ? { Subpath: path } : {}) } };
}

/**
 * The only container configuration the launcher sends to Docker (C4): its own image, a constant
 * environment, a root stage that may only change routes and drop to uid 1000, a read-only root with
 * tmpfs for the writable places, and nothing of the host but the given subpaths of the data volume.
 */
export function runTemplate(host: Host, input: { labels: Record<string, string>; mounts: Mount[]; cmd: string[]; env?: string[] }) {
  const config = {
    Image: host.image,
    Entrypoint: [RUN_ENTRY],
    Cmd: input.cmd,
    Env: input.env ?? RUN_ENV,
    User: "0:0",
    WorkingDir: "/",
    Hostname: "run",
    Labels: input.labels,
    AttachStdin: false,
    AttachStdout: true,
    AttachStderr: true,
    OpenStdin: false,
    Tty: false,
    // Never the image's HEALTHCHECK: Docker would exec it as root with the stage's capabilities inside the
    // run's namespaces, where run code could answer it.
    Healthcheck: { Test: ["NONE"] },
    HostConfig: {
      Mounts: input.mounts,
      NetworkMode: host.network,
      CapDrop: ["ALL"],
      // SETPCAP only so run-entry.sh can empty the bounding set before the drop (run-exec checks CapBnd is 0).
      CapAdd: ["CAP_NET_ADMIN", "CAP_SETUID", "CAP_SETGID", "CAP_SETPCAP"],
      SecurityOpt: ["no-new-privileges:true"],
      ReadonlyRootfs: true,
      // /run is empty, so the pdf socket's mount point and anything else under /run in the image is gone.
      Tmpfs: {
        "/tmp": "rw,nosuid,nodev,mode=1777",
        "/home/node": "rw,nosuid,nodev,mode=0700,uid=1000,gid=1000",
        "/run": "rw,nosuid,nodev,noexec,mode=0755",
      },
      IpcMode: "private",
      // Chromium needs more than Docker's 64 MiB of /dev/shm.
      ShmSize: 512 * 1024 * 1024,
      PidsLimit: 4096,
      LogConfig: { Type: "none", Config: {} },
      RestartPolicy: { Name: "no" },
      AutoRemove: false,
      Init: false,
    },
  };
  for (const key of NEVER_SET) if (key in config.HostConfig) throw new Error("template-not-allowed");
  if (input.mounts.some((mount) => mount.Type !== "volume" || mount.Source !== host.volume)) throw new Error("template-not-allowed");
  return config;
}

/** The Engine is new enough, this container's image, data volume and compose project are known, and the runs network is ours. */
export async function inspectHost(options: LauncherOptions): Promise<Host> {
  const version = await engine(options.docker, "GET", "/version").catch(() => null);
  if (version?.status !== 200) throw unavailable("engine-unreachable");
  if (!atLeast(version.body?.ApiVersion, "1.45")) throw unavailable("engine-too-old");
  const self = await engine(options.docker, "GET", `${API}/containers/${encodeURIComponent(options.self)}/json`);
  const mount = (self.body?.Mounts ?? []).find(
    (item: { Type?: string; Destination?: string; Name?: string }) => item.Type === "volume" && item.Destination && item.Name && inside(item.Destination, options.dataDir),
  );
  const project = self.body?.Config?.Labels?.["com.docker.compose.project"];
  if (self.status !== 200 || typeof self.body?.Image !== "string" || !mount || typeof project !== "string" || !project)
    throw unavailable("launcher-not-in-compose");
  const host: Host = { image: self.body.Image, volume: mount.Name, volumeRoot: mount.Destination, project, network: project + "-runs" };
  await ensureNetwork(options, host);
  return host;
}

/** Creates `<project>-runs` (bridge, IPv6 off, no traffic between run containers) or refuses one that differs. */
async function ensureNetwork(options: LauncherOptions, host: Host) {
  const path = `${API}/networks/${encodeURIComponent(host.network)}`;
  let network = await engine(options.docker, "GET", path);
  if (network.status === 404) {
    const created = await engine(options.docker, "POST", `${API}/networks/create`, {
      Name: host.network,
      Driver: "bridge",
      EnableIPv6: false,
      Internal: false,
      Attachable: false,
      Options: { "com.docker.network.bridge.enable_icc": "false" },
      Labels: { "test-bench.runs": host.project },
    });
    // 409: another call created it meanwhile; it is checked below like any existing one.
    if (created.status !== 201 && created.status !== 409) throw unavailable("network-failed");
    network = await engine(options.docker, "GET", path);
  }
  const body = network.body ?? {};
  const ok =
    network.status === 200 &&
    body.Driver === "bridge" &&
    body.EnableIPv6 !== true &&
    body.Internal !== true &&
    body.Options?.["com.docker.network.bridge.enable_icc"] === "false" &&
    body.Labels?.["test-bench.runs"] === host.project;
  if (!ok) throw unavailable("network-mismatch");
}

/** Stops (SIGTERM, then SIGKILL after 5 s) and removes a container; a missing one is fine. */
export async function removeContainer(docker: string, id: string): Promise<void> {
  await engine(docker, "POST", `${API}/containers/${id}/stop?t=5`).catch(() => null);
  await engine(docker, "DELETE", `${API}/containers/${id}?force=true`).catch(() => null);
}

function attach(docker: string, id: string, signal: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const call = request({
      socketPath: docker,
      method: "POST",
      path: `${API}/containers/${id}/attach?stream=1&stdout=1&stderr=1`,
      headers: { Connection: "Upgrade", Upgrade: "tcp" },
      signal,
    });
    call.on("upgrade", (_response, socket, head) => {
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    call.on("response", (response) => {
      response.resume();
      reject(new Error("attach-failed"));
    });
    call.on("error", reject);
    call.end();
  });
}

type Sink = (stream: "stdout" | "stderr", text: string) => Promise<void> | void;

/**
 * Creates, attaches and starts one container, waits for run-exec's sentinel line on stdout, then passes the
 * output to `sink` until the container ends. Returns its exit code, or "confinement-failed" when the first
 * line was not the sentinel; nothing before the sentinel reaches `sink`. An abort at any step ends it with
 * "aborted". The caller removes the container (`id`, also on errors thrown with an `id`).
 */
export async function runInContainer(
  options: LauncherOptions,
  config: ReturnType<typeof runTemplate>,
  name: string,
  sink: Sink,
  signal: AbortSignal,
  onStarted: (id: string) => void = () => {},
): Promise<{ id: string | null; result: number | "confinement-failed" | "aborted" }> {
  const created = await engine(options.docker, "POST", `${API}/containers/create?name=${encodeURIComponent(name)}`, config);
  if (created.status !== 201 || typeof created.body?.Id !== "string") throw unavailable("create-failed");
  const id: string = created.body.Id;
  if (signal.aborted) return { id, result: "aborted" };
  const socket = await attach(options.docker, id, signal).catch(() => null);
  if (!socket) {
    if (signal.aborted) return { id, result: "aborted" };
    throw Object.assign(unavailable("attach-failed"), { id });
  }

  const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  let confirmed = false;
  let failed = false;
  let first = Buffer.alloc(0);
  let early = "";
  let pending = Buffer.alloc(0);
  const send = (stream: "stdout" | "stderr", data: Buffer) => {
    const text = decoders[stream].write(data);
    for (let at = 0; at < text.length; at += PIECE) {
      const wait = sink(stream, text.slice(at, at + PIECE));
      if (wait) {
        socket.pause();
        void wait.then(() => socket.resume());
      }
    }
  };
  const frame = (type: number, data: Buffer) => {
    const stream = type === 2 ? "stderr" : "stdout";
    if (confirmed) return send(stream, data);
    // Before the sentinel only the root stage and run-exec's checks speak: keep a little stderr for the operator.
    if (stream === "stderr") return void (early = (early + data.toString("utf8")).slice(0, 2000));
    first = Buffer.concat([first, data]);
    const end = first.indexOf(10);
    if (end === -1 && first.length < 4096) return;
    if (end === -1 || first.subarray(0, end).toString("utf8").replace(/\r$/, "") !== SENTINEL) {
      failed = true;
      return void socket.destroy();
    }
    confirmed = true;
    if (end + 1 < first.length) send("stdout", first.subarray(end + 1));
  };
  // Listeners before start, so a stream that closes at any moment is seen; paused until the run has started.
  const closed = new Promise<void>((done) => socket.once("close", () => done()));
  socket.on("error", () => {});
  socket.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 8 && !socket.destroyed) {
      const size = pending.readUInt32BE(4);
      if (size > MAX_FRAME) {
        failed = !confirmed;
        socket.destroy();
        break;
      }
      if (pending.length < 8 + size) break;
      const type = pending[0]!;
      const data = pending.subarray(8, 8 + size);
      pending = pending.subarray(8 + size);
      frame(type, data);
    }
  });
  socket.pause();
  const stop = () => socket.destroy();
  signal.addEventListener("abort", stop, { once: true });
  try {
    if (signal.aborted) stop();
    else {
      const started = await engine(options.docker, "POST", `${API}/containers/${id}/start`);
      if (started.status !== 204) throw Object.assign(unavailable("start-failed"), { id });
      if (signal.aborted) stop();
      else {
        onStarted(id);
        socket.resume();
      }
    }
    await closed;
    if (signal.aborted) return { id, result: "aborted" };
    if (failed || !confirmed) {
      process.stderr.write(`launcher: ${name} confinement-failed ${JSON.stringify(early.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " "))}\n`);
      return { id, result: "confinement-failed" };
    }
    for (const stream of ["stdout", "stderr"] as const) {
      const rest = decoders[stream].end();
      if (rest) await sink(stream, rest);
    }
    const waited = await engine(options.docker, "POST", `${API}/containers/${id}/wait?condition=not-running`);
    if (waited.status !== 200 || typeof waited.body?.StatusCode !== "number") throw Object.assign(unavailable("wait-failed"), { id });
    return { id, result: waited.body.StatusCode };
  } finally {
    signal.removeEventListener("abort", stop);
    socket.destroy();
  }
}

/** A real folder directly under `<volume>/repos`, the only place a hosted repository may live (PM, 2026-10-23). */
export async function checkRepository(host: Host, repository: unknown): Promise<string> {
  const repos = join(host.volumeRoot, "repos");
  const refuse = () => new LauncherError(400, "repository-not-allowed");
  if (typeof repository !== "string" || !isAbsolute(repository) || normalize(repository) !== repository) throw refuse();
  if (dirname(repository) !== repos || !REPOSITORY_NAME.test(basename(repository))) throw refuse();
  const info = await lstat(repository).catch(() => null);
  if (!info?.isDirectory() || (await realpath(repository).catch(() => null)) !== repository) throw refuse();
  return repository;
}

const isRealDir = async (path: string) =>
  (await lstat(path).catch(() => null))?.isDirectory() === true && (await realpath(path).catch(() => null)) === path;

/** Validates a POST /run body (C3) and turns it into the container configuration. No environment field exists. */
async function runRequest(options: LauncherOptions, host: Host, body: unknown) {
  const invalid = () => new LauncherError(400, "invalid");
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid();
  const input = body as Record<string, unknown>;
  if (Object.keys(input).sort().join() !== "argv,cwd,repository,runId") throw invalid();
  const { runId, cwd, argv } = input;
  if (typeof runId !== "string" || !RUN_ID.test(runId)) throw invalid();
  // The command is always this image's node running the project's own test tool (execute.ts).
  if (
    !Array.isArray(argv) ||
    argv.length < 2 ||
    argv.length > 1000 ||
    argv[0] !== process.execPath ||
    !argv.every((item) => typeof item === "string" && item.length <= 32_768 && !item.includes("\0"))
  )
    throw invalid();
  const repository = await checkRepository(host, input.repository);
  if (typeof cwd !== "string" || !isAbsolute(cwd) || normalize(cwd) !== cwd || !inside(repository, cwd)) throw invalid();
  const scratch = join(options.dataDir, "tmp", runId);
  const artifacts = join(options.dataDir, "artifacts", runId);
  if (!(await isRealDir(scratch)) || !(await isRealDir(artifacts))) throw invalid();
  // The repository's own browsers (prepare.ts), read-only at the shared path its suites name.
  const browsers = join(host.volumeRoot, "ms-playwright", basename(repository));
  const mounts = [volumeMount(host, repository, false), volumeMount(host, scratch, false), volumeMount(host, artifacts, false)];
  if (await isRealDir(browsers)) mounts.push(volumeMount(host, browsers, true, join(host.volumeRoot, "ms-playwright")));
  return {
    runId,
    config: runTemplate(host, {
      labels: { "test-bench.run-of": host.project, "test-bench.run-id": runId },
      mounts,
      cmd: [join(scratch, "run.env"), cwd, ...(argv as string[])],
    }),
  };
}

function readBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) reject(new LauncherError(413, "too-large"));
      else chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new LauncherError(400, "invalid"));
      }
    });
    request.on("error", reject);
    request.on("close", () => reject(new LauncherError(400, "invalid")));
  });
}

function reply(response: ServerResponse, status: number, code: string) {
  if (status >= 500) process.stderr.write(`launcher: ${code}\n`);
  if (response.headersSent) return void response.end(JSON.stringify({ error: "runner-unavailable" }) + "\n");
  response.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
  response.end(JSON.stringify({ error: code }));
}

export function startLauncher(socketPath: string, options: LauncherOptions): { server: Server; close: () => Promise<void> } {
  // Leftovers of a launcher that died are removed once, before the first run.
  let leftovers: Promise<void> | null = null;
  const ready = async () => {
    const host = await inspectHost(options);
    leftovers ??= (async () => {
      // Run containers only: an operator's prepare container (no run ID) is left alone.
      const filter = encodeURIComponent(JSON.stringify({ label: [`test-bench.run-of=${host.project}`, "test-bench.run-id"] }));
      const list = await engine(options.docker, "GET", `${API}/containers/json?all=true&filters=${filter}`);
      if (list.status !== 200 || !Array.isArray(list.body)) throw unavailable("list-failed");
      for (const item of list.body) await removeContainer(options.docker, item.Id);
    })().catch((error) => {
      leftovers = null;
      throw error;
    });
    await leftovers;
    return host;
  };

  // One container at a time. A run whose client hung up frees the slot at once; the next run waits for its removal.
  let owner: AbortController | null = null;
  let cleanup: Promise<unknown> = Promise.resolve();

  const run = async (request: IncomingMessage, response: ServerResponse) => {
    if (owner) return reply(response, 409, "busy");
    const controller = new AbortController();
    owner = controller;
    const previous = cleanup;
    response.on("close", () => {
      if (response.writableFinished) return;
      controller.abort();
      if (owner === controller) owner = null;
    });
    const work = (async () => {
      let id: string | null = null;
      try {
        const body = await readBody(request);
        await previous;
        const host = await ready();
        const { runId, config } = await runRequest(options, host, body);
        if (controller.signal.aborted) return;
        // A destroyed response never drains: the sink must not wait on it.
        const write: Sink = (stream, text) =>
          response.destroyed || response.write(JSON.stringify({ s: stream, d: text }) + "\n")
            ? undefined
            : new Promise((done) => (response.destroyed ? done(undefined) : response.once("drain", done).once("close", done)));
        const outcome = await runInContainer(options, config, `${host.project}-run-${runId}`, write, controller.signal, (started) => {
          id = started;
          response.writeHead(200, { "Content-Type": "application/x-ndjson" }).flushHeaders();
        }).catch((error) => {
          id = (error as { id?: string }).id ?? id;
          throw error;
        });
        id = outcome.id;
        if (outcome.result === "aborted") return;
        // Removed before `app` hears the end, so no process of the run outlives it.
        await removeContainer(options.docker, outcome.id!);
        id = null;
        response.end(JSON.stringify(outcome.result === "confinement-failed" ? { error: outcome.result } : { exit: outcome.result }) + "\n");
      } catch (error) {
        // Removed before `app` hears the refusal, as after a normal end.
        if (id) await removeContainer(options.docker, id);
        id = null;
        if (!response.writableEnded && !controller.signal.aborted)
          reply(response, error instanceof LauncherError ? error.status : 503, error instanceof LauncherError ? error.message : "runner-unavailable");
      } finally {
        if (id) await removeContainer(options.docker, id);
      }
    })();
    cleanup = work;
    await work;
    if (owner === controller) owner = null;
  };

  const server = createServer((request, response) => {
    void (async () => {
      if (request.url === "/healthz") {
        if (request.method !== "GET") return reply(response, 405, "method-not-allowed");
        return ready().then(
          () => response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" }).end("ok"),
          (error) => reply(response, 503, error instanceof LauncherError ? error.message : "runner-unavailable"),
        );
      }
      // After a hang-up `app` waits here before it touches the run's folders: 200 only once that container is removed.
      if (request.url === "/idle") {
        if (request.method !== "GET") return reply(response, 405, "method-not-allowed");
        await cleanup.catch(() => {});
        return void response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" }).end("ok");
      }
      if (request.url !== "/run") return reply(response, 404, "not-found");
      if (request.method !== "POST") return reply(response, 405, "method-not-allowed");
      await run(request, response);
    })();
  });
  server.requestTimeout = 30_000;
  // A socket left by a killed launcher blocks listen; only a socket is removed, never another file.
  if (process.platform !== "win32" && lstatSync(socketPath, { throwIfNoEntry: false })?.isSocket()) unlinkSync(socketPath);
  server.listen(socketPath, () => {
    if (process.platform !== "win32") chmodSync(socketPath, 0o600);
  });
  return {
    server,
    // SIGTERM: the active run's container is stopped and removed before the launcher exits.
    close: async () => {
      owner?.abort();
      await cleanup.catch(() => {});
      const closed = new Promise((done) => server.close(done));
      server.closeAllConnections();
      await closed;
    },
  };
}

export function launcherOptions(args: string[]): { positionals: string[]; options: LauncherOptions } {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { "data-dir": { type: "string", default: "/data/test-bench" }, docker: { type: "string", default: "/var/run/docker.sock" } },
  });
  return { positionals, options: { docker: values.docker, dataDir: values["data-dir"], self: hostname() } };
}

if (import.meta.main) {
  const { positionals, options } = launcherOptions(process.argv.slice(2));
  if (positionals.length !== 1) {
    process.stderr.write("Usage: node launcher.ts <socketPath> [--data-dir <dir>] [--docker <socket>]\n");
    process.exit(2);
  }
  const launcher = startLauncher(positionals[0]!, options);
  process.on("SIGTERM", () => void launcher.close().then(() => process.exit(0)));
}
