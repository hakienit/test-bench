// Hosted run launcher (docs/adr/0005): the `runner` service runs this as uid 1000 with the Docker socket's
// group. `app` posts one run at a time on a Unix socket; the launcher starts it in a fresh container of its
// own image from the fixed template below, streams the output back as NDJSON, and stops and removes the
// container when the run ends or `app` hangs up. On the same one-container slot it runs the fixed steps of a hosted
// repository job (POST /job, docs/adr/0007 and 0008) and reports which repository folders exist (GET /repositories).
// Job containers get the memory limit TB_JOB_MEMORY (docs/adr/0011), run containers TB_RUN_MEMORY and sized tmpfs
// (docs/adr/0015); a job or run killed for its limit ends "out-of-memory".
// Usage: node launcher.ts <socketPath> [--data-dir <dir>] [--docker <socket>]
import { chmodSync, existsSync, lstatSync, unlinkSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { createServer, type IncomingMessage, request, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { JOB_ID, RUN_ID } from "./confined.ts";
import { readContained } from "./contained.ts";

// The address and branch rules of the git script itself, so the launcher and the script never disagree.
const repoJob: { validUrl(url: unknown): boolean; validBranch(branch: unknown): boolean; BASE: RegExp } = await import(String(new URL("./repo-job.mjs", import.meta.url)));

export interface LauncherOptions {
  /** The Docker Engine socket. */
  docker: string;
  /** The server's data directory, inside the data volume as this container mounts it. */
  dataDir: string;
  /** This container's ID or name; Docker sets the hostname to the short ID. */
  self: string;
  /** Memory and swap limit in bytes of every repository job container (TB_JOB_MEMORY). */
  jobMemory: number;
  /** Memory and swap limit in bytes of every suite run container (TB_RUN_MEMORY). */
  runMemory: number;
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
/** The git script of repository jobs, fixed in the image like run-exec.mjs. */
export const REPO_JOB = fileURLToPath(new URL("./repo-job.mjs", import.meta.url));
/** Exact key sets of a POST /job body, by operation. */
const JOB_KEYS: Record<string, string> = {
  clone: "branch,fresh,jobId,op,repository,url",
  update: "base,branch,jobId,op,repository,url",
  adopt: "jobId,op,repository,url",
  install: "jobId,op,repository",
  browsers: "jobId,op,repository",
};
const MAX_LISTED = 1000;
const MAX_GIT_CONFIG = 64 * 1024;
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

export const DEFAULT_JOB_MEMORY = 2 * 1024 ** 3;
export const MIN_JOB_MEMORY = 512 * 1024 ** 2;
const UNITS: Record<string, number> = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 };

export const DEFAULT_RUN_MEMORY = 3 * 1024 ** 3;
export const MIN_RUN_MEMORY = 1024 ** 3;

/** A memory setting in bytes: unset gives `fallback`; otherwise a whole number with k, m or g (1024 based), at least `floor`. */
function parseMemory(value: string | undefined, fallback: number, floor: number, code: string): number {
  if (value === undefined) return fallback;
  const match = /^([0-9]+)([kmg])?$/i.exec(value.trim());
  const bytes = match ? Number(match[1]) * (match[2] ? UNITS[match[2].toLowerCase()]! : 1) : NaN;
  if (!Number.isSafeInteger(bytes) || bytes < floor) throw new LauncherError(500, code);
  return bytes;
}

/** TB_JOB_MEMORY in bytes: unset gives 2 GiB; otherwise at least 512 MiB. */
export const parseJobMemory = (value: string | undefined) => parseMemory(value, DEFAULT_JOB_MEMORY, MIN_JOB_MEMORY, "invalid-job-memory");
/** TB_RUN_MEMORY in bytes: unset gives 3 GiB; otherwise at least 1 GiB (an empty value is invalid, not unset). */
export const parseRunMemory = (value: string | undefined) => parseMemory(value, DEFAULT_RUN_MEMORY, MIN_RUN_MEMORY, "invalid-run-memory");

/** One call to the Docker Engine API; the body is JSON or empty. */
export function engine(docker: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const call = request(
      {
        socketPath: docker,
        agent: false, // no pooled socket: a Docker daemon restart must not fail the next call with ECONNRESET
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
 * `memory` sets the memory and swap limit; jobs may omit it (prepare.ts). `run` (suite runs, docs/adr/0015) requires a
 * memory of at least MIN_RUN_MEMORY and caps each tmpfs with a fixed size, since tmpfs pages count against the limit.
 */
export function runTemplate(host: Host, input: { labels: Record<string, string>; mounts: Mount[]; cmd: string[]; env?: string[]; memory?: number; run?: boolean }) {
  const memoryAllowed =
    input.run === true
      ? Number.isSafeInteger(input.memory) && input.memory! >= MIN_RUN_MEMORY
      : input.memory === undefined || (Number.isSafeInteger(input.memory) && input.memory >= MIN_JOB_MEMORY);
  if (!memoryAllowed) throw new Error("template-not-allowed");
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
      Tmpfs:
        input.run === true
          ? {
              "/tmp": "rw,nosuid,nodev,mode=1777,size=1g",
              "/home/node": "rw,nosuid,nodev,mode=0700,uid=1000,gid=1000,size=256m",
              "/run": "rw,nosuid,nodev,noexec,mode=0755,size=16m",
            }
          : {
              "/tmp": "rw,nosuid,nodev,mode=1777",
              "/home/node": "rw,nosuid,nodev,mode=0700,uid=1000,gid=1000",
              "/run": "rw,nosuid,nodev,noexec,mode=0755",
            },
      IpcMode: "private",
      // Chromium needs more than Docker's 64 MiB of /dev/shm.
      ShmSize: 512 * 1024 * 1024,
      PidsLimit: 4096,
      // Swap equal to the limit: no swap on top, so a job or run over it fails instead of slowing the VM.
      ...(input.memory === undefined ? {} : { Memory: input.memory, MemorySwap: input.memory }),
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

/**
 * Stops (SIGTERM, then SIGKILL after 5 s) and removes a container (docs/adr/0012). True only when the Engine confirms
 * it: DELETE answers 204, or 404 (already gone). The stop's answer does not count; a network error is false.
 */
export async function removeContainer(docker: string, id: string): Promise<boolean> {
  await engine(docker, "POST", `${API}/containers/${id}/stop?t=5`).catch(() => null);
  const removed = await engine(docker, "DELETE", `${API}/containers/${id}?force=true`).catch(() => null);
  return removed?.status === 204 || removed?.status === 404;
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
      // A start that fails on the wire may still have started the container: the id goes with the error for removal.
      const started = await engine(options.docker, "POST", `${API}/containers/${id}/start`).catch(() => null);
      if (started?.status !== 204) throw Object.assign(unavailable("start-failed"), { id });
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

export type StepResult = number | "confinement-failed" | "aborted" | "out-of-memory";

/** What every container of one request shares: labels, names, where output goes, and the request's abort. */
export interface Steps {
  options: LauncherOptions;
  host: Host;
  labels: Record<string, string>;
  name: (step: string) => string;
  sink: Sink;
  signal: AbortSignal;
  started?: (id: string) => void;
  /** The memory limit of each container (TB_JOB_MEMORY for job steps and prepare.ts, TB_RUN_MEMORY for runs). */
  memory?: number;
  /** The launcher's containers whose removal the Engine did not confirm; ready() retries them. Unset in prepare.ts. */
  unremoved?: Set<string>;
}

/** Whether the kernel killed the container for its memory limit; any failure to tell counts as no. */
const oomKilled = (docker: string, id: string) =>
  engine(docker, "GET", `${API}/containers/${id}/json`).then(
    (inspected) => inspected.status === 200 && inspected.body?.State?.OOMKilled === true,
    () => false,
  );

/**
 * Runs one container of the template to its end and removes it, also after an abort or an error. A capped container
 * that exits non-zero is inspected before its removal: killed for memory, the result is "out-of-memory". A removal
 * the Engine does not confirm replaces the result or error with 503 "removal-failed" and records the id in `unremoved`.
 */
export async function step(steps: Steps, name: string, input: { mounts: Mount[]; cmd: string[]; env?: string[]; run?: boolean }, signal = steps.signal): Promise<StepResult> {
  // An earlier container of this request may still run: no later step may start or report an end.
  if (steps.unremoved?.size) throw unavailable("removal-failed");
  if (signal.aborted) return "aborted";
  const config = runTemplate(steps.host, { ...input, labels: steps.labels, memory: steps.memory });
  let id: string | null = null;
  try {
    const outcome = await runInContainer(steps.options, config, steps.name(name), steps.sink, signal, (started) => {
      id = started;
      steps.started?.(started);
    }).catch((error) => {
      id = (error as { id?: string }).id ?? id;
      throw error;
    });
    id = outcome.id;
    const { result } = outcome;
    if (steps.memory !== undefined && typeof result === "number" && result !== 0 && id && (await oomKilled(steps.options.docker, id))) return "out-of-memory";
    return result;
  } finally {
    // A throw here replaces the step's result: no step may report an end while its container may still run.
    if (id && !(await removeContainer(steps.options.docker, id))) {
      steps.unremoved?.add(id);
      throw unavailable("removal-failed");
    }
  }
}

/** Creates folders of the data volume as uid 1000 with a fixed command; nothing of a project runs here. */
export const ensureFolder = (steps: Steps, name: string, ...paths: string[]) =>
  step(steps, name, { mounts: [volumeMount(steps.host, steps.host.volumeRoot, false)], cmd: ["-", steps.host.volumeRoot, "/usr/bin/mkdir", "-p", "--", ...paths] });

/**
 * Installs a repository's Playwright browsers with its own Playwright, into its own folder `<volume>/ms-playwright/<name>`,
 * so no project can change the browsers another project's runs start; runs mount that folder read-only at the shared
 * path (runRequest), which suites name in PLAYWRIGHT_BROWSERS_PATH. The repository itself is read-only here.
 * Both folders must be link-free real folders, before any container and again after creating them, so the read-write
 * mount never writes through a link (docs/adr/0012).
 */
export async function installBrowsers(steps: Steps, repository: string, browsers: string[]): Promise<StepResult> {
  const tool = join(repository, "node_modules", "@playwright", "test", "cli.js");
  if (!existsSync(tool)) throw new LauncherError(400, "tool-not-installed");
  const shared = join(steps.host.volumeRoot, "ms-playwright");
  const own = join(shared, basename(repository));
  const refuse = () => new LauncherError(400, "repository-not-allowed");
  for (const path of [shared, own]) if ((await lstat(path).catch(() => null)) && !(await isRealDir(path))) throw refuse();
  const made = await ensureFolder(steps, "browsers-folder", own);
  if (made === "aborted" || made === "confinement-failed") return made;
  if (made !== 0) throw new LauncherError(500, "mkdir-failed");
  if (!(await isRealDir(shared)) || !(await isRealDir(own))) throw refuse();
  return step(steps, "browsers", {
    mounts: [volumeMount(steps.host, repository, true), volumeMount(steps.host, own, false, shared)],
    env: [...RUN_ENV, "PLAYWRIGHT_BROWSERS_PATH=" + shared],
    cmd: ["-", repository, process.execPath, tool, "install", ...browsers],
  });
}

/** `<volume>/repos/<name>` by its shape only; the folder may not exist yet. */
function repositoryPath(host: Host, repository: unknown): string {
  const refuse = () => new LauncherError(400, "repository-not-allowed");
  if (typeof repository !== "string" || !isAbsolute(repository) || normalize(repository) !== repository) throw refuse();
  if (dirname(repository) !== join(host.volumeRoot, "repos") || !REPOSITORY_NAME.test(basename(repository))) throw refuse();
  return repository;
}

/** A real folder directly under `<volume>/repos`, the only place a hosted repository may live (PM, 2026-10-23). */
export async function checkRepository(host: Host, repository: unknown): Promise<string> {
  const path = repositoryPath(host, repository);
  if (!(await isRealDir(path))) throw new LauncherError(400, "repository-not-allowed");
  return path;
}

const isRealDir = async (path: string) =>
  (await lstat(path).catch(() => null))?.isDirectory() === true && (await realpath(path).catch(() => null)) === path;

/**
 * remote.origin.url of a git config file that a run may have written, or null for anything unusual: exactly one
 * [remote "origin"] section, exactly one plain url line in it, no include, no quotes or backslashes outside section
 * headers, no URL user info except on the origin url (stripped) and no extraheader key.
 */
export function parseOrigin(text: string): string | null {
  let section: "origin" | "other" | null = null;
  let sections = 0;
  const urls: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    // The origin url may carry user info (stripped below); anywhere else it is a leftover token.
    if ((/:\/\/[^/]*@/.test(line) && !(section === "origin" && /^url\s*=/i.test(line))) || /^extraheader\b/i.test(line)) return null;
    const header = /^\[([A-Za-z0-9-]+)(?: "([^"\\]*)")?\]$/.exec(line);
    if (header) {
      const name = header[1]!.toLowerCase();
      if (name === "include" || name === "includeif") return null;
      section = name === "remote" && header[2] === "origin" ? "origin" : "other";
      if (section === "origin") sections++;
      continue;
    }
    if (line.startsWith("[") || /["\\]/.test(line) || !section) return null;
    if (section === "other") continue;
    const entry = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*))?$/.exec(line);
    if (!entry) return null;
    if (entry[1]!.toLowerCase() === "url") urls.push(entry[2] ?? "");
  }
  if (sections !== 1 || urls.length !== 1 || !/^[^\s#;]+$/.test(urls[0]!)) return null;
  try {
    const url = new URL(urls[0]!);
    url.username = "";
    url.password = "";
    return url.href;
  } catch {
    return null;
  }
}

/** Real repository folders directly under `<volume>/repos` (GET /repositories). */
async function listRepositories(host: Host): Promise<string[]> {
  const repos = join(host.volumeRoot, "repos");
  const present: string[] = [];
  for (const name of (await readdir(repos).catch(() => [] as string[])).filter((item) => REPOSITORY_NAME.test(item)).sort()) {
    if (present.length >= MAX_LISTED) break;
    if (await isRealDir(join(repos, name))) present.push(name);
  }
  return present;
}

/** GET /repositories/<name>: whether the folder exists and its origin, from the managed git directory first. */
async function repositoryState(host: Host, name: string) {
  const repo = join(host.volumeRoot, "repos", name);
  const gitDir = join(host.volumeRoot, "git", name);
  const present = await isRealDir(repo);
  const managed = await isRealDir(gitDir);
  const dir = managed ? gitDir : join(repo, ".git");
  const data = managed || (present && (await isRealDir(dir))) ? await readContained(join(dir, "config"), dir, MAX_GIT_CONFIG) : null;
  return { present, origin: data ? parseOrigin(data.toString("utf8")) : null, managed };
}

/**
 * Validates a POST /job body and returns its fixed steps (ADR 0007). Every refusal happens here, before any
 * container; no command or argument list comes from the body.
 */
async function jobRequest(options: LauncherOptions, host: Host, body: unknown) {
  const invalid = () => new LauncherError(400, "invalid");
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid();
  const input = body as Record<string, unknown>;
  const op = input.op;
  if (typeof op !== "string" || !Object.hasOwn(JOB_KEYS, op) || Object.keys(input).sort().join() !== JOB_KEYS[op]) throw invalid();
  const jobId = input.jobId;
  if (typeof jobId !== "string" || !JOB_ID.test(jobId)) throw invalid();
  if ("url" in input && !repoJob.validUrl(input.url)) throw invalid();
  const url = input.url as string;
  const labels = { "test-bench.run-of": host.project, "test-bench.job-id": jobId };
  const name = (step: string) => `${host.project}-job-${jobId}-${step}`;
  const job = (run: (steps: Steps) => Promise<StepResult>) => ({ labels, name, run, memory: options.jobMemory });
  const other = (result: StepResult) => (result === "aborted" || result === "confinement-failed" ? result : 19);
  const notAllowed = () => new LauncherError(400, "repository-not-allowed");
  const branch = input.branch ?? null;
  if ("branch" in input && branch !== null && !repoJob.validBranch(branch)) throw invalid();
  const gitRoot = join(host.volumeRoot, "git");
  const scratch = join(options.dataDir, "tmp", jobId);
  /**
   * The token's container holds the git directory and the scratch folder with run.env, never a checkout; the checkout's
   * holds no token and the git directory read-only. The fetch's code when it fails, 20 when the checkout fails.
   */
  const sync = async (steps: Steps, repo: string, gitDir: string, clean: boolean, base: string | null): Promise<StepResult> => {
    const fetched = await step(steps, "fetch", {
      mounts: [volumeMount(host, gitDir, false), volumeMount(host, scratch, false)],
      cmd: [join(scratch, "run.env"), "/tmp", process.execPath, REPO_JOB, "fetch", gitDir, url, (branch as string | null) ?? "", base ?? ""],
    });
    if (fetched !== 0) return fetched;
    const checkedOut = await step(steps, "checkout", {
      mounts: [volumeMount(host, gitDir, true), volumeMount(host, repo, false)],
      cmd: ["-", "/tmp", process.execPath, REPO_JOB, "checkout", gitDir, repo, clean ? "1" : "0", base ?? ""],
    });
    return checkedOut === 0 ? 0 : typeof checkedOut === "number" ? 20 : checkedOut;
  };

  // An update (docs/adr/0008) never removes or cleans anything: no pre- or post-clean, no git clean, no rm.
  if (op === "update") {
    const base = input.base;
    if (base !== null && (typeof base !== "string" || !repoJob.BASE.test(base))) throw invalid();
    const repo = await checkRepository(host, input.repository);
    const gitDir = join(gitRoot, basename(repo));
    if (!(await isRealDir(scratch))) throw invalid();
    // Absent (an adopted hand clone's first update) is created; a link or a file is refused.
    if ((await lstat(gitDir).catch(() => null)) && !(await isRealDir(gitDir))) throw notAllowed();
    return job(async (steps) => {
      if (!(await isRealDir(gitDir))) {
        const made = await ensureFolder(steps, "folders", gitDir);
        if (made !== 0) return other(made);
        if (!(await isRealDir(gitDir))) return 19;
      }
      return sync(steps, repo, gitDir, false, base);
    });
  }

  if (op === "clone") {
    const { fresh } = input;
    if (typeof fresh !== "boolean") throw invalid();
    const repo = repositoryPath(host, input.repository);
    const repos = join(host.volumeRoot, "repos");
    const gitDir = join(gitRoot, basename(repo));
    if (!(await isRealDir(scratch))) throw invalid();
    for (const path of [repo, gitDir]) if ((await lstat(path).catch(() => null)) && !(await isRealDir(path))) throw notAllowed();
    // A fresh clone removes the folder first: never one that holds a hand clone.
    if (fresh && (await lstat(join(repo, ".git")).catch(() => null))) throw new LauncherError(409, "folder-in-use");
    return job(async (steps) => {
      const remove = (name: string, signal?: AbortSignal) =>
        step(steps, name, { mounts: [volumeMount(host, repos, false), volumeMount(host, gitRoot, false)], cmd: ["-", repos, "/usr/bin/rm", "-rf", "--", repo, gitDir] }, signal);
      let result: StepResult = 19;
      try {
        if (fresh) {
          if (!(await isRealDir(repos)) || !(await isRealDir(gitRoot))) {
            const made = await ensureFolder(steps, "roots", repos, gitRoot);
            if (made !== 0) return (result = other(made));
          }
          const removed = await remove("pre-clean");
          if (removed !== 0) return (result = other(removed));
        }
        if (!(await isRealDir(repo)) || !(await isRealDir(gitDir))) {
          const made = await ensureFolder(steps, "folders", repo, gitDir);
          if (made !== 0) return (result = other(made));
          if (!(await isRealDir(repo)) || !(await isRealDir(gitDir))) return (result = 19);
        }
        return (result = await sync(steps, repo, gitDir, true, null));
      } finally {
        // A failed first clone leaves nothing that could count as on the VM, also after a hang-up (own signal).
        // With a container left unremoved, step() refuses at once: "removal-failed" replaces the result, never an exit code.
        if (fresh && result !== 0)
          await remove("post-clean", new AbortController().signal).catch((error) => {
            if (error instanceof LauncherError && error.message === "removal-failed") throw error;
          });
      }
    });
  }

  const repo = await checkRepository(host, input.repository);
  if (op === "adopt")
    return job((steps) => step(steps, "adopt", { mounts: [volumeMount(host, repo, false)], cmd: ["-", "/tmp", process.execPath, REPO_JOB, "adopt", repo, url] }));
  // No Playwright: 400 tool-not-installed from installBrowsers, before its first container.
  if (op === "browsers") return job((steps) => installBrowsers(steps, repo, ["chromium"]));
  const isFile = async (file: string) => (await lstat(join(repo, file)).catch(() => null))?.isFile() === true;
  const command = (await isFile("pnpm-lock.yaml")) ? ["corepack", "pnpm", "install", "--frozen-lockfile"] : (await isFile("package-lock.json")) ? ["npm", "ci"] : null;
  if (!command) throw new LauncherError(400, "no-lockfile");
  return job((steps) => step(steps, "install", { mounts: [volumeMount(host, repo, false)], cmd: ["-", repo, ...command] }));
}

/** Validates a POST /run body (C3) and turns it into the run's container. No environment field exists. */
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
    labels: { "test-bench.run-of": host.project, "test-bench.run-id": runId },
    name: () => `${host.project}-run-${runId}`,
    memory: options.runMemory,
    run: (steps: Steps) => step(steps, "run", { mounts, cmd: [join(scratch, "run.env"), cwd, ...(argv as string[])], run: true }),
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
  // Leftovers of a launcher that died are removed once, before the first run; every one must be confirmed removed.
  let leftovers: Promise<void> | null = null;
  // Containers of this launcher whose removal the Engine did not confirm: no new container starts beside them.
  const unremoved = new Set<string>();
  const ready = async () => {
    const host = await inspectHost(options);
    leftovers ??= (async () => {
      // Run and job containers only: an operator's prepare container is left alone.
      const filter = encodeURIComponent(JSON.stringify({ label: [`test-bench.run-of=${host.project}`] }));
      const list = await engine(options.docker, "GET", `${API}/containers/json?all=true&filters=${filter}`);
      if (list.status !== 200 || !Array.isArray(list.body)) throw unavailable("list-failed");
      let failed = false;
      for (const item of list.body) if (!item.Labels?.["test-bench.prepare"] && !(await removeContainer(options.docker, item.Id))) failed = true;
      if (failed) throw unavailable("removal-failed");
    })().catch((error) => {
      leftovers = null;
      throw error;
    });
    await leftovers;
    for (const id of unremoved) if (await removeContainer(options.docker, id)) unremoved.delete(id);
    if (unremoved.size) throw unavailable("removal-failed");
    return host;
  };
  const answerReady = (response: ServerResponse) =>
    ready().then(
      () => response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" }).end("ok"),
      (error) => reply(response, 503, error instanceof LauncherError ? error.message : "runner-unavailable"),
    );

  // One container at a time. A run or job whose client hung up frees the slot at once; the next one waits until
  // the last container of the previous one is removed (and a failed fresh clone is cleaned up).
  let owner: AbortController | null = null;
  let cleanup: Promise<unknown> = Promise.resolve();
  // The work of each request by its run or job ID, until that work (removal of its containers included) has ended.
  const pending = new Map<string, Promise<unknown>>();

  type Plan = (
    host: Host,
    body: unknown,
  ) => Promise<{ labels: Record<string, string>; name: (step: string) => string; run: (steps: Steps) => Promise<StepResult>; memory?: number }>;
  const occupy = async (request: IncomingMessage, response: ServerResponse, plan: Plan) => {
    if (owner) return reply(response, 409, "busy");
    const controller = new AbortController();
    owner = controller;
    const previous = cleanup;
    response.on("close", () => {
      if (response.writableFinished) return;
      controller.abort();
      if (owner === controller) owner = null;
    });
    const [key, pattern] = request.url === "/run" ? (["runId", RUN_ID] as const) : (["jobId", JOB_ID] as const);
    let tracked: string | null = null;
    // Called after its declaration, so the work can register its own promise once the body names its ID.
    const serve = async () => {
      try {
        const body = await readBody(request);
        const id = body && typeof body === "object" ? (body as Record<string, unknown>)[key] : undefined;
        if (typeof id === "string" && pattern.test(id)) pending.set((tracked = id), work);
        await previous;
        const host = await ready();
        const { labels, name, run, memory } = await plan(host, body);
        // A destroyed response never drains: the sink must not wait on it.
        const sink: Sink = (stream, text) =>
          response.destroyed || response.write(JSON.stringify({ s: stream, d: text }) + "\n")
            ? undefined
            : new Promise((done) => (response.destroyed ? done(undefined) : response.once("drain", done).once("close", done)));
        const started = () => {
          if (!response.headersSent) response.writeHead(200, { "Content-Type": "application/x-ndjson" }).flushHeaders();
        };
        // Each container is removed before `app` hears the end, so no process of it outlives the request.
        const result = await run({ options, host, labels, name, sink, signal: controller.signal, started, memory, unremoved });
        if (result === "aborted" || controller.signal.aborted) return;
        response.end(JSON.stringify(typeof result === "string" ? { error: result } : { exit: result }) + "\n");
      } catch (error) {
        if (!response.writableEnded && !controller.signal.aborted)
          reply(response, error instanceof LauncherError ? error.status : 503, error instanceof LauncherError ? error.message : "runner-unavailable");
      } finally {
        if (tracked && pending.get(tracked) === work) pending.delete(tracked);
      }
    };
    const work = serve();
    cleanup = work;
    await work;
    if (owner === controller) owner = null;
  };

  const json = (response: ServerResponse, body: unknown) =>
    void response.writeHead(200, { "Content-Type": "application/json", Connection: "close" }).end(JSON.stringify(body));

  const server = createServer((request, response) => {
    void (async () => {
      if (request.url === "/healthz") {
        if (request.method !== "GET") return reply(response, 405, "method-not-allowed");
        return answerReady(response);
      }
      // After a hang-up `app` waits here before it touches a run's or job's folders (docs/adr/0012). `?run=<id>` waits
      // for the request that carried that ID (none: at once), plain `/idle` for the current one. Then ready() must
      // confirm every container of this launcher removed: 200, otherwise 503 with its code.
      const idle = /^\/idle(?:\?run=([^&]*))?$/.exec(request.url ?? "");
      if (idle) {
        if (request.method !== "GET") return reply(response, 405, "method-not-allowed");
        const id = idle[1];
        if (id !== undefined && !RUN_ID.test(id) && !JOB_ID.test(id)) return reply(response, 400, "invalid");
        await (id === undefined ? cleanup : pending.get(id))?.catch(() => {});
        return answerReady(response);
      }
      // What is on the disk, read without a container; a name is only ever a REPOSITORY_NAME.
      const named = /^\/repositories\/([^/?#]*)$/.exec(request.url ?? "");
      if (request.url === "/repositories" || named) {
        if (request.method !== "GET") return reply(response, 405, "method-not-allowed");
        if (named && !REPOSITORY_NAME.test(named[1]!)) return reply(response, 400, "invalid");
        const host = await ready().catch((error) => void reply(response, 503, error instanceof LauncherError ? error.message : "runner-unavailable"));
        if (!host) return;
        return json(response, named ? await repositoryState(host, named[1]!) : { present: await listRepositories(host) });
      }
      if (request.url !== "/run" && request.url !== "/job") return reply(response, 404, "not-found");
      if (request.method !== "POST") return reply(response, 405, "method-not-allowed");
      await occupy(request, response, (host, body) => (request.url === "/run" ? runRequest(options, host, body) : jobRequest(options, host, body)));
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
    // SIGTERM: the active run's or job's container is stopped and removed before the launcher exits.
    close: async () => {
      owner?.abort();
      await cleanup.catch(() => {});
      const closed = new Promise((done) => server.close(done));
      server.closeAllConnections();
      await closed;
    },
  };
}

/** Command line and environment of the launcher and prepare.ts; throws invalid-job-memory or invalid-run-memory for a bad TB_JOB_MEMORY or TB_RUN_MEMORY. */
export function launcherOptions(args: string[], env: NodeJS.ProcessEnv = process.env): { positionals: string[]; options: LauncherOptions } {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { "data-dir": { type: "string", default: "/data/test-bench" }, docker: { type: "string", default: "/var/run/docker.sock" } },
  });
  return { positionals, options: { docker: values.docker, dataDir: values["data-dir"], self: hostname(), jobMemory: parseJobMemory(env.TB_JOB_MEMORY), runMemory: parseRunMemory(env.TB_RUN_MEMORY) } };
}

if (import.meta.main) {
  // A bad TB_JOB_MEMORY or TB_RUN_MEMORY stops the runner before it listens: no silent fallback (docs/adr/0011, 0015).
  const { positionals, options } = (() => {
    try {
      return launcherOptions(process.argv.slice(2));
    } catch (error) {
      if (!(error instanceof LauncherError)) throw error;
      process.stderr.write(`launcher: ${error.message}\n`);
      process.exit(1);
    }
  })();
  if (positionals.length !== 1) {
    process.stderr.write("Usage: node launcher.ts <socketPath> [--data-dir <dir>] [--docker <socket>]\n");
    process.exit(2);
  }
  const launcher = startLauncher(positionals[0]!, options);
  process.on("SIGTERM", () => void launcher.close().then(() => process.exit(0)));
}
