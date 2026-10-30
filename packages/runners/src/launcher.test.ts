import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, request, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_JOB_MEMORY,
  type Host,
  LauncherError,
  launcherOptions,
  MIN_JOB_MEMORY,
  NEVER_SET,
  parseJobMemory,
  RUN_ENTRY,
  RUN_ENV,
  runTemplate,
  SENTINEL,
  startLauncher,
} from "./launcher.ts";
import { prepare } from "./prepare.ts";

// The hosted launcher (ADR 0005, C3/C4) against a stand-in Docker Engine on a socket.
const RUN_ID = "RUN-20261023T101500Z-0A1B2C3D";
const PROJECT = "tbtest";
let base: string;
let volumeRoot: string;
let dataDir: string;
let repository: string;
let engineSocket: string;
let engineServer: Server;
let launcher: ReturnType<typeof startLauncher>;
let launcherSocket: string;

interface Container {
  id: string;
  name: string;
  body: any;
  stream?: Duplex;
  stopped: boolean;
  removed: boolean;
}
const engine = {
  version: "1.56",
  network: null as Record<string, unknown> | null,
  networkCreated: null as Record<string, unknown> | null,
  leftovers: [
    { Id: "leftover-1", Labels: { "test-bench.run-id": RUN_ID } },
    { Id: "leftover-job", Labels: { "test-bench.job-id": "JOB-20261023T101500Z-0A1B2C3D" } },
    { Id: "leftover-prepare", Labels: { "test-bench.prepare": "1" } },
  ] as Array<{ Id: string; Labels: Record<string, string> }>,
  removedLeftovers: [] as string[],
  containers: [] as Container[],
  // What the next container prints and how it ends.
  output: [] as Array<[1 | 2, string]>,
  exitCode: 0,
  keepOpen: false,
  // Milliseconds the stand-in Engine waits before answering attach, start and stop.
  delay: { attach: 0, start: 0, stop: 0 },
  leftoverFilter: null as string | null,
  // TB-020: what GET /containers/<id>/json answers for State.OOMKilled, and each inspect with whether the container was already removed.
  oomKilled: false,
  inspects: [] as Array<{ id: string; removedAlready: boolean }>,
};

const pipe = (name: string) => (process.platform === "win32" ? `\\\\.\\pipe\\tb-${name}-${randomUUID()}` : join(base, name + ".sock"));
const frame = (type: 1 | 2, text: string) => {
  const data = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(data.length, 4);
  return Buffer.concat([header, data]);
};
const byId = (id: string) => engine.containers.find((item) => item.id === id);

function engineHandler(req: IncomingMessage, body: string): [number, unknown] {
  const url = new URL(req.url ?? "", "http://engine");
  const path = url.pathname;
  const key = `${req.method} ${path}`;
  if (key === "GET /version") return [200, { ApiVersion: engine.version }];
  // `prepare` (an operator command) names its own container by hostname().
  if (key === "GET /v1.45/containers/self-id/json" || key === `GET /v1.45/containers/${encodeURIComponent(hostname())}/json`)
    return [200, { Image: "sha256:launcher-image", Mounts: [{ Type: "volume", Name: "tbtest_data", Destination: volumeRoot }], Config: { Labels: { "com.docker.compose.project": PROJECT } } }];
  if (key === `GET /v1.45/networks/${PROJECT}-runs`) return engine.network ? [200, engine.network] : [404, { message: "not found" }];
  if (key === "POST /v1.45/networks/create") {
    const input = JSON.parse(body);
    engine.networkCreated = input;
    engine.network = { Driver: input.Driver, EnableIPv6: input.EnableIPv6, Internal: input.Internal, Options: input.Options, Labels: input.Labels };
    return [201, { Id: "net" }];
  }
  if (key === "GET /v1.45/containers/json") {
    engine.leftoverFilter = url.searchParams.get("filters");
    return [200, engine.leftovers];
  }
  if (key === "POST /v1.45/containers/create") {
    const container = { id: "c" + engine.containers.length, name: url.searchParams.get("name")!, body: JSON.parse(body), stopped: false, removed: false };
    engine.containers.push(container);
    return [201, { Id: container.id }];
  }
  const inspected = /^\/v1\.45\/containers\/([^/]+)\/json$/.exec(path);
  if (req.method === "GET" && inspected && byId(inspected[1]!)) {
    engine.inspects.push({ id: inspected[1]!, removedAlready: byId(inspected[1]!)!.removed });
    return [200, { State: { OOMKilled: engine.oomKilled } }];
  }
  let match = /^\/v1\.45\/containers\/([^/]+)\/(start|wait|stop)$/.exec(path);
  if (req.method === "POST" && match) {
    const container = byId(match[1]!);
    if (match[1]!.startsWith("leftover")) return [204, null];
    if (!container) return [404, { message: "no such container" }];
    if (match[2] === "start") {
      for (const [type, text] of engine.output) container.stream?.write(frame(type, text));
      if (!engine.keepOpen) container.stream?.end();
      return [204, null];
    }
    if (match[2] === "wait") return [200, { StatusCode: engine.exitCode }];
    container.stopped = true;
    container.stream?.end();
    return [204, null];
  }
  match = /^\/v1\.45\/containers\/([^/]+)$/.exec(path);
  if (req.method === "DELETE" && match) {
    if (match[1]!.startsWith("leftover")) engine.removedLeftovers.push(match[1]!);
    else byId(match[1]!)!.removed = true;
    return [204, null];
  }
  return [404, { message: "unexpected " + key }];
}

function call(path: string, body?: unknown, onResponse?: (status: number) => void, socket = launcherSocket) {
  let req: ReturnType<typeof request>;
  const done = new Promise<{ status: number; text: string; lines: any[] }>((resolve, reject) => {
    req = request({ socketPath: socket, method: body === undefined ? "GET" : "POST", path }, (res) => {
      onResponse?.(res.statusCode ?? 0);
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const lines = res.headers["content-type"] === "application/x-ndjson" ? text.split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
        resolve({ status: res.statusCode ?? 0, text, lines });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  return { done, abort: () => req.destroy() };
}

const runBody = (overrides: Record<string, unknown> = {}) => ({ runId: RUN_ID, repository, cwd: join(repository, "web"), argv: [process.execPath, join(repository, "node_modules", "vitest", "vitest.mjs"), "run"], ...overrides });

async function until(check: () => boolean) {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((done) => setTimeout(done, 50));
  assert.ok(check(), "condition not reached");
}

before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "tb-launcher-")));
  volumeRoot = join(base, "data");
  dataDir = join(volumeRoot, "test-bench");
  repository = join(volumeRoot, "repos", "sample");
  for (const dir of [join(repository, "web"), join(repository, "nested", "inner"), join(dataDir, "tmp", RUN_ID), join(dataDir, "artifacts", RUN_ID), join(volumeRoot, "ms-playwright", "sample")])
    await mkdir(dir, { recursive: true });
  engineSocket = pipe("engine");
  engineServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const wait = /\/start$/.test(req.url ?? "") ? engine.delay.start : /\/stop\b/.test(req.url ?? "") ? engine.delay.stop : 0;
      setTimeout(() => {
        const [status, body] = engineHandler(req, Buffer.concat(chunks).toString("utf8"));
        res.writeHead(status, { "Content-Type": "application/json" }).end(body === null ? undefined : JSON.stringify(body));
      }, wait);
    });
  });
  engineServer.on("upgrade", (req: IncomingMessage, stream: Duplex) => {
    const id = /containers\/([^/]+)\/attach/.exec(req.url ?? "")?.[1];
    const container = id && byId(id);
    if (!container) return void stream.destroy();
    stream.on("error", () => {});
    setTimeout(() => {
      container.stream = stream;
      stream.write("HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
    }, engine.delay.attach);
  });
  await new Promise<void>((done) => engineServer.listen(engineSocket, done));
  launcherSocket = pipe("launcher");
  launcher = startLauncher(launcherSocket, { docker: engineSocket, dataDir, self: "self-id", jobMemory: DEFAULT_JOB_MEMORY });
  await new Promise<void>((done) => (launcher.server.listening ? done() : launcher.server.once("listening", done)));
});
after(async () => {
  await launcher.close();
  await new Promise((done) => engineServer.close(done));
  await rm(base, { recursive: true, force: true });
});

test("health: creates the runs network with IPv6 and inter-container traffic off, and removes leftovers first", async () => {
  const reply = await call("/healthz").done;
  assert.equal(reply.status, 200, reply.text);
  assert.equal(engine.networkCreated?.Name, PROJECT + "-runs");
  assert.equal(engine.networkCreated?.EnableIPv6, false);
  assert.equal(engine.networkCreated?.Internal, false);
  assert.deepEqual(engine.networkCreated?.Options, { "com.docker.network.bridge.enable_icc": "false" });
  // Run and job containers: an operator's prepare container is left alone.
  assert.deepEqual(engine.removedLeftovers, ["leftover-1", "leftover-job"]);
  assert.deepEqual(JSON.parse(engine.leftoverFilter!), { label: [`test-bench.run-of=${PROJECT}`] });
});

test("health: refuses an Engine older than API 1.45 and a runs network that differs", async () => {
  engine.version = "1.44";
  assert.deepEqual([(await call("/healthz").done).status, JSON.parse((await call("/healthz").done).text).error], [503, "engine-too-old"]);
  engine.version = "1.56";
  const good = engine.network;
  for (const bad of [{ ...good, EnableIPv6: true }, { ...good, Options: {} }, { ...good, Labels: {} }, { ...good, Driver: "host" }]) {
    engine.network = bad;
    const reply = await call("/healthz").done;
    assert.deepEqual([reply.status, JSON.parse(reply.text).error], [503, "network-mismatch"]);
    assert.equal((await call("/run", runBody()).done).status, 503, "no run on a network that differs");
  }
  engine.network = good;
  assert.equal((await call("/healthz").done).status, 200);
});

test("a run: fixed template, constant environment, output after the sentinel only, container removed before the end", async () => {
  engine.output = [
    [2, "root stage chatter\n"],
    [1, SENTINEL + "\nhello "],
    [1, "world\n"],
    [2, "TEST_BENCH_PROGRESS:{}\n"],
  ];
  engine.exitCode = 3;
  const before = engine.containers.length;
  const reply = await call("/run", runBody()).done;
  assert.equal(reply.status, 200, reply.text);
  const text = (stream: string) => reply.lines.filter((line) => line.s === stream).map((line) => line.d).join("");
  assert.equal(text("stdout"), "hello world\n");
  assert.equal(text("stderr"), "TEST_BENCH_PROGRESS:{}\n");
  assert.deepEqual(reply.lines.at(-1), { exit: 3 });
  assert.equal(engine.containers.length, before + 1);
  const container = engine.containers.at(-1)!;
  assert.ok(container.removed, "removed");
  assert.equal(container.name, `${PROJECT}-run-${RUN_ID}`);

  const config = container.body;
  const scratch = join(dataDir, "tmp", RUN_ID);
  assert.equal(config.Image, "sha256:launcher-image", "the launcher's own image");
  assert.deepEqual(config.Env, RUN_ENV, "constant environment");
  assert.deepEqual(config.Entrypoint, [RUN_ENTRY]);
  assert.deepEqual(config.Cmd, [join(scratch, "run.env"), join(repository, "web"), ...runBody().argv], "no environment in the command");
  assert.equal(config.User, "0:0");
  assert.equal(config.WorkingDir, "/");
  assert.deepEqual(config.Healthcheck, { Test: ["NONE"] }, "the image's HEALTHCHECK never runs in a run container");
  const host = config.HostConfig;
  for (const key of NEVER_SET) assert.ok(!(key in host), key + " is never set");
  assert.deepEqual(host.CapDrop, ["ALL"]);
  assert.deepEqual(host.CapAdd, ["CAP_NET_ADMIN", "CAP_SETUID", "CAP_SETGID", "CAP_SETPCAP"]);
  assert.deepEqual(host.SecurityOpt, ["no-new-privileges:true"]);
  assert.equal(host.ReadonlyRootfs, true);
  assert.ok(host.PidsLimit > 0);
  // TB-020 AC4: a suite run has no memory limit, as before.
  assert.ok(!("Memory" in host) && !("MemorySwap" in host), "a run container has no memory limit");
  assert.equal(host.NetworkMode, PROJECT + "-runs");
  assert.equal(host.LogConfig.Type, "none");
  assert.deepEqual(Object.keys(host.Tmpfs).sort(), ["/home/node", "/run", "/tmp"]);
  assert.deepEqual(
    host.Mounts.map((mount: any) => [mount.Type, mount.Source, mount.Target, mount.ReadOnly, mount.VolumeOptions.NoCopy, mount.VolumeOptions.Subpath]),
    [
      ["volume", "tbtest_data", repository, false, true, "repos/sample"],
      ["volume", "tbtest_data", scratch, false, true, `test-bench/tmp/${RUN_ID}`],
      ["volume", "tbtest_data", join(dataDir, "artifacts", RUN_ID), false, true, `test-bench/artifacts/${RUN_ID}`],
      // The repository's own browsers, read-only at the path its suites name.
      ["volume", "tbtest_data", join(volumeRoot, "ms-playwright"), true, true, "ms-playwright/sample"],
    ],
  );
});

test("no sentinel: confinement-failed, nothing forwarded, container removed", async () => {
  engine.output = [[1, "something else\n"], [1, "more\n"]];
  engine.exitCode = 0;
  const reply = await call("/run", runBody()).done;
  assert.deepEqual(reply.lines, [{ error: "confinement-failed" }]);
  assert.ok(engine.containers.at(-1)!.removed);
  engine.output = [];
  assert.deepEqual((await call("/run", runBody()).done).lines, [{ error: "confinement-failed" }], "a container that ends silently");
});

test("hang-up stops and removes the container; busy while a run is connected; the slot is free again afterwards", async () => {
  engine.output = [[1, SENTINEL + "\n"]];
  engine.keepOpen = true;
  let started!: () => void;
  const opened = new Promise<void>((done) => (started = done));
  const first = call("/run", runBody(), () => started());
  await opened;
  const container = engine.containers.at(-1)!;
  const busy = await call("/run", runBody()).done;
  assert.deepEqual([busy.status, JSON.parse(busy.text).error], [409, "busy"]);
  first.abort();
  await first.done.catch(() => {});
  await until(() => container.stopped && container.removed);

  engine.keepOpen = false;
  engine.exitCode = 0;
  const next = await call("/run", runBody()).done;
  assert.deepEqual(next.lines.at(-1), { exit: 0 });
});

test("SIGTERM (close) stops and removes the active run's container", async () => {
  const socket = pipe("launcher2");
  const second = startLauncher(socket, { docker: engineSocket, dataDir, self: "self-id", jobMemory: DEFAULT_JOB_MEMORY });
  await new Promise<void>((done) => (second.server.listening ? done() : second.server.once("listening", done)));
  engine.output = [[1, SENTINEL + "\n"]];
  engine.keepOpen = true;
  let started!: () => void;
  const opened = new Promise<void>((done) => (started = done));
  const run = call("/run", runBody(), () => started(), socket);
  await opened;
  const container = engine.containers.at(-1)!;
  await second.close();
  assert.ok(container.stopped && container.removed);
  await run.done.catch(() => {});
  engine.keepOpen = false;
});

test("validation: no environment field, a known run ID, this node, a repository directly under repos, cwd inside it", async () => {
  const refused = async (body: unknown, code: string) => {
    const before = engine.containers.length;
    const reply = await call("/run", body).done;
    assert.deepEqual([reply.status, JSON.parse(reply.text).error], [400, code], JSON.stringify(body));
    assert.equal(engine.containers.length, before, "no container created");
  };
  await refused(runBody({ env: { A: "1" } }), "invalid");
  await refused({ ...runBody(), argv: undefined }, "invalid");
  await refused(runBody({ runId: "RUN-1-../../x" }), "invalid");
  await refused(runBody({ runId: "RUN-20261023T101500Z-FFFFFFFF" }), "invalid");
  await refused(runBody({ argv: ["/bin/sh", "-c", "id"] }), "invalid");
  await refused(runBody({ argv: [process.execPath, "a\0b"] }), "invalid");
  await refused(runBody({ cwd: join(volumeRoot, "repos") }), "invalid");
  await refused(runBody({ cwd: join(repository, "..", "other") }), "invalid");
  await refused(runBody({ repository: join(repository, "nested"), cwd: join(repository, "nested", "inner") }), "repository-not-allowed");
  await refused(runBody({ repository: join(volumeRoot, "repos", "missing"), cwd: join(volumeRoot, "repos", "missing") }), "repository-not-allowed");
  await refused(runBody({ repository: dataDir, cwd: dataDir }), "repository-not-allowed");
  await refused(runBody({ repository: "repos/sample" }), "repository-not-allowed");
  const linked = join(volumeRoot, "repos", "linked");
  if (await symlink(dataDir, linked, "dir").then(() => true, () => false)) await refused(runBody({ repository: linked, cwd: linked }), "repository-not-allowed");
  const notJson = await call("/run", "not json").done;
  assert.equal(notJson.status, 400);
});

test("prepare: a repository name with a path in it is refused before any folder or container is made", async () => {
  const before = engine.containers.length;
  const entries = await readdir(volumeRoot, { recursive: true });
  for (const name of ["a/b", "../x", "..", ".hidden", "a\b"]) {
    await assert.rejects(
      prepare(["--docker", engineSocket, "--data-dir", dataDir, "repo", name, "--", "true"]),
      (error: unknown) => error instanceof LauncherError && error.message === "repository-not-allowed",
      name,
    );
  }
  assert.equal(engine.containers.length, before, "no container created");
  assert.deepEqual(await readdir(volumeRoot, { recursive: true }), entries, "nothing created on disk");
});

test("idle: after a hang-up, answers only once the run's container is removed", async () => {
  engine.output = [[1, SENTINEL + "\n"]];
  engine.keepOpen = true;
  engine.delay.stop = 300;
  try {
    let started!: () => void;
    const opened = new Promise<void>((done) => (started = done));
    const run = call("/run", runBody(), () => started());
    await opened;
    const container = engine.containers.at(-1)!;
    run.abort();
    await run.done.catch(() => {});
    const idle = await call("/idle").done;
    assert.equal(idle.status, 200);
    assert.ok(container.stopped && container.removed, "removed before /idle answered");
  } finally {
    engine.delay.stop = 0;
    engine.keepOpen = false;
  }
});

for (const step of ["attach", "start"] as const)
  test(`a hang-up while the Engine is slow to ${step} removes the container and frees the launcher`, async () => {
    engine.output = [[1, SENTINEL + "\n"]];
    engine.keepOpen = true;
    engine.delay[step] = 400;
    const before = engine.containers.length;
    try {
      const run = call("/run", runBody());
      await until(() => engine.containers.length === before + 1);
      run.abort();
      await run.done.catch(() => {});
      const container = engine.containers.at(-1)!;
      await until(() => container.removed);
      assert.equal((await call("/idle").done).status, 200);
    } finally {
      engine.delay[step] = 0;
      engine.keepOpen = false;
    }
    engine.exitCode = 0;
    const next = await call("/run", runBody()).done;
    assert.deepEqual(next.lines.at(-1), { exit: 0 }, "the next run is accepted");
  });

// ---------------------------------------------------------------------------------------------------------------------
// TB-020: hosted repository job containers have a memory limit (ADR 0011). Criterion numbers are the spec's.
// ---------------------------------------------------------------------------------------------------------------------
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

test("TB-020 AC1, AC2, AC3: parseJobMemory: unset is 2 GiB; whole numbers with k, m or g (1024 based, any case, spaces ignored); at least 512m", () => {
  assert.equal(DEFAULT_JOB_MEMORY, 2 * GIB);
  assert.equal(MIN_JOB_MEMORY, 512 * MIB);
  assert.equal(parseJobMemory(undefined), 2 * GIB);
  for (const [text, bytes] of [
    ["3g", 3 * GIB],
    ["3G", 3 * GIB],
    [" 3g ", 3 * GIB],
    ["\t3g\n", 3 * GIB],
    ["512m", 512 * MIB],
    ["512M", 512 * MIB],
    ["513m", 513 * MIB],
    ["1024m", GIB],
    ["524288k", 512 * MIB],
    ["524289K", 524289 * 1024],
    ["536870912", 512 * MIB],
    ["536870913", 536870913],
    ["0003g", 3 * GIB],
  ] as const)
    assert.equal(parseJobMemory(text), bytes, JSON.stringify(text));
});

test("TB-020 AC3: parseJobMemory refuses anything else with invalid-job-memory: empty, not a size, zero, negative, fraction, a unit that does not exist, below 512m, not a safe integer", () => {
  for (const text of [
    "",
    "   ",
    "lots",
    "g",
    "0",
    "0g",
    "-1",
    "-1g",
    "+3g",
    "1.5g",
    "3 g",
    "3gb",
    "3t",
    "3gi",
    "0x10g",
    "1e9",
    "511m",
    "524287k",
    "536870911",
    "1",
    "99999999999999999999",
    "9007199254740992",
    "9007199254740991g",
  ])
    assert.throws(() => parseJobMemory(text), (error: unknown) => error instanceof LauncherError && error.message === "invalid-job-memory" && error.status === 500, JSON.stringify(text));
});

test("TB-020 AC1, AC2, AC3: launcherOptions reads TB_JOB_MEMORY from the environment it is given: default, a value, and a refusal", () => {
  assert.equal(launcherOptions([], {}).options.jobMemory, 2 * GIB);
  assert.equal(launcherOptions([], { TB_JOB_MEMORY: "3g" }).options.jobMemory, 3 * GIB);
  assert.equal(launcherOptions(["x.sock", "--data-dir", "/d"], { TB_JOB_MEMORY: " 700M " }).options.jobMemory, 700 * MIB);
  assert.deepEqual(launcherOptions(["x.sock"], {}).positionals, ["x.sock"]);
  for (const value of ["lots", "", "0", "-1", "511m"])
    assert.throws(() => launcherOptions([], { TB_JOB_MEMORY: value }), (error: unknown) => error instanceof LauncherError && error.message === "invalid-job-memory", JSON.stringify(value));
});

test("TB-020 AC3: launcher.ts with TB_JOB_MEMORY=lots, empty or 511m exits non-zero, prints `launcher: invalid-job-memory` and never listens; a valid value starts it", () => {
  const entry = fileURLToPath(new URL("./launcher.ts", import.meta.url));
  const socket = join(base, "never.sock");
  for (const value of ["lots", "", "511m"]) {
    const run = spawnSync(process.execPath, [entry, socket], { env: { PATH: process.env.PATH ?? "", TB_JOB_MEMORY: value }, encoding: "utf8", timeout: 20_000 });
    assert.equal(run.signal, null, "it ended by itself: " + JSON.stringify(value));
    assert.notEqual(run.status, 0, JSON.stringify(value) + " " + run.stderr);
    assert.match(run.stderr, /launcher: invalid-job-memory/, JSON.stringify(value));
  }
  // No argument at all: usage, exit 2, which shows a valid value gets past the memory check.
  const usage = spawnSync(process.execPath, [entry], { env: { PATH: process.env.PATH ?? "", TB_JOB_MEMORY: "3g" }, encoding: "utf8", timeout: 20_000 });
  assert.equal(usage.status, 2, usage.stderr);
  assert.ok(!usage.stderr.includes("invalid-job-memory"), usage.stderr);
});

test("TB-020 AC1, AC2, AC4: runTemplate sets Memory and MemorySwap to the same value only when it is given one; none for a run", () => {
  const host: Host = { image: "sha256:x", volume: "tbtest_data", volumeRoot, project: PROJECT, network: PROJECT + "-runs" };
  const input = { labels: {}, mounts: [], cmd: ["-", "/tmp", "true"] };
  for (const memory of [MIN_JOB_MEMORY, 2 * GIB, 3 * GIB]) {
    const config = runTemplate(host, { ...input, memory });
    assert.equal(config.HostConfig.Memory, memory);
    assert.equal(config.HostConfig.MemorySwap, memory, "no swap on top");
    assert.ok(!("OomKillDisable" in config.HostConfig), "OomKillDisable is never set");
  }
  const none = runTemplate(host, input).HostConfig;
  assert.ok(!("Memory" in none) && !("MemorySwap" in none), "no memory key at all");
  assert.ok(!NEVER_SET.includes("Memory") && !NEVER_SET.includes("MemorySwap"));
  assert.ok(NEVER_SET.includes("OomKillDisable"), "OomKillDisable stays forbidden");
});

test("TB-020 AC1, AC3: runTemplate fails closed on a memory that is below the floor, not an integer or not a number", () => {
  const host: Host = { image: "sha256:x", volume: "tbtest_data", volumeRoot, project: PROJECT, network: PROJECT + "-runs" };
  const input = { labels: {}, mounts: [], cmd: ["-", "/tmp", "true"] };
  for (const memory of [1024, 0, -1, MIN_JOB_MEMORY - 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, "2147483648" as unknown as number])
    assert.throws(() => runTemplate(host, { ...input, memory }), /template-not-allowed/, String(memory));
  assert.equal(runTemplate(host, { ...input, memory: MIN_JOB_MEMORY }).HostConfig.Memory, MIN_JOB_MEMORY, "the floor itself is allowed");
});

test("TB-020 AC4: a run killed with exit 137 is never turned into out-of-memory and its container is never inspected", async () => {
  engine.output = [[1, SENTINEL + "\n"]];
  engine.exitCode = 137;
  engine.oomKilled = true;
  engine.inspects.length = 0;
  try {
    const reply = await call("/run", runBody()).done;
    assert.deepEqual(reply.lines.at(-1), { exit: 137 }, reply.text);
    assert.deepEqual(engine.inspects, [], "a run is not inspected");
    assert.ok(!("Memory" in engine.containers.at(-1)!.body.HostConfig));
  } finally {
    engine.oomKilled = false;
    engine.exitCode = 0;
  }
});

test("TB-020 AC1, AC2: prepare caps its container with TB_JOB_MEMORY (default 2 GiB), like a job step", async () => {
  engine.output = [[1, SENTINEL + "\n"]];
  engine.exitCode = 0;
  const saved = process.env.TB_JOB_MEMORY;
  try {
    for (const [value, bytes] of [[undefined, 2 * GIB], ["3g", 3 * GIB], ["512m", 512 * MIB]] as const) {
      if (value === undefined) delete process.env.TB_JOB_MEMORY;
      else process.env.TB_JOB_MEMORY = value;
      const before = engine.containers.length;
      assert.equal(await prepare(["--docker", engineSocket, "--data-dir", dataDir, "repo", "sample", "--", "true"]), 0);
      const made = engine.containers.slice(before);
      assert.ok(made.length >= 1);
      for (const container of made) {
        assert.equal(container.body.HostConfig.Memory, bytes, String(value));
        assert.equal(container.body.HostConfig.MemorySwap, bytes, String(value));
      }
    }
  } finally {
    if (saved === undefined) delete process.env.TB_JOB_MEMORY;
    else process.env.TB_JOB_MEMORY = saved;
  }
});

test("TB-020 AC3: prepare with an invalid TB_JOB_MEMORY is refused before any container is created", async () => {
  const saved = process.env.TB_JOB_MEMORY;
  const before = engine.containers.length;
  try {
    for (const value of ["lots", "", "0", "511m"]) {
      process.env.TB_JOB_MEMORY = value;
      await assert.rejects(
        prepare(["--docker", engineSocket, "--data-dir", dataDir, "repo", "sample", "--", "true"]),
        (error: unknown) => error instanceof LauncherError && error.message === "invalid-job-memory",
        JSON.stringify(value),
      );
    }
  } finally {
    if (saved === undefined) delete process.env.TB_JOB_MEMORY;
    else process.env.TB_JOB_MEMORY = saved;
  }
  assert.equal(engine.containers.length, before, "no container created");
});

test("TB-020 AC5, AC7: prepare turns a memory kill into LauncherError out-of-memory (the command prints `prepare: out-of-memory`); a plain failure keeps its exit code", async () => {
  const saved = process.env.TB_JOB_MEMORY;
  process.env.TB_JOB_MEMORY = "512m";
  engine.output = [[1, SENTINEL + "\n"]];
  try {
    engine.exitCode = 137;
    engine.oomKilled = true;
    engine.inspects.length = 0;
    await assert.rejects(
      prepare(["--docker", engineSocket, "--data-dir", dataDir, "repo", "sample", "--", "node", "-e", "x"]),
      (error: unknown) => error instanceof LauncherError && error.message === "out-of-memory",
    );
    assert.ok(engine.inspects.length >= 1 && engine.inspects.every((item) => !item.removedAlready), "inspected before the container was removed");
    engine.oomKilled = false;
    assert.equal(await prepare(["--docker", engineSocket, "--data-dir", dataDir, "repo", "sample", "--", "node", "-e", "x"]), 137, "no OOMKilled: the exit code");
    engine.exitCode = 1;
    assert.equal(await prepare(["--docker", engineSocket, "--data-dir", dataDir, "repo", "sample", "--", "false"]), 1);
  } finally {
    engine.exitCode = 0;
    engine.oomKilled = false;
    if (saved === undefined) delete process.env.TB_JOB_MEMORY;
    else process.env.TB_JOB_MEMORY = saved;
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// TB-011: a linked browsers folder is never written through (install) or mounted (run). Criterion numbers are the spec's.
// ---------------------------------------------------------------------------------------------------------------------
// A junction needs no privilege on Windows and is a plain link elsewhere.
const link = (target: string, path: string) => symlink(target, path, "junction");

/** Replaces `<volume>/ms-playwright` by what `build` makes, runs `use`, shows nothing was written through a link, restores it. */
async function withBrowsersFolder(build: (shared: string, outside: string) => Promise<void>, use: () => Promise<void>) {
  const shared = join(volumeRoot, "ms-playwright");
  const kept = shared + ".kept";
  const outside = join(base, "outside-" + randomUUID());
  await mkdir(outside, { recursive: true });
  await rename(shared, kept);
  try {
    await build(shared, outside);
    await use();
    assert.deepEqual(await readdir(outside), [], "nothing written through the link");
  } finally {
    await rm(shared, { recursive: true, force: true });
    await rename(kept, shared);
  }
}

const PW_NAME = "pwprep";
const prepareBrowsers = () => prepare(["--docker", engineSocket, "--data-dir", dataDir, "browsers", PW_NAME]);
const refusedNotAllowed = (error: unknown) => error instanceof LauncherError && error.message === "repository-not-allowed" && error.status === 400;

test("TB-011 AC14, AC15, AC16: prepare browsers refuses repository-not-allowed, with no container, when ms-playwright/<name> is a link or a file or ms-playwright is a link", async () => {
  const tool = join(volumeRoot, "repos", PW_NAME, "node_modules", "@playwright", "test");
  await mkdir(tool, { recursive: true });
  await writeFile(join(tool, "cli.js"), "");
  const cases: Array<[string, (shared: string, outside: string) => Promise<void>]> = [
    [
      "AC14: the repository's own folder is a link",
      async (shared, outside) => {
        await mkdir(shared);
        await link(outside, join(shared, PW_NAME));
      },
    ],
    [
      "AC15: the repository's own folder is a file",
      async (shared) => {
        await mkdir(shared);
        await writeFile(join(shared, PW_NAME), "");
      },
    ],
    ["AC16: ms-playwright itself is a link", async (shared, outside) => link(outside, shared)],
  ];
  for (const [label, build] of cases) {
    const before = engine.containers.length;
    await withBrowsersFolder(build, async () => {
      await assert.rejects(prepareBrowsers(), refusedNotAllowed, label);
    });
    assert.equal(engine.containers.length, before, label + ": no container created");
  }
});

test("TB-011 AC14: control: with real folders prepare browsers goes on and mounts its own folder read-write at the shared path", async () => {
  engine.output = [[1, SENTINEL + "\n"]];
  engine.exitCode = 0;
  const before = engine.containers.length;
  await withBrowsersFolder(
    async (shared) => void (await mkdir(join(shared, PW_NAME), { recursive: true })),
    async () => {
      assert.equal(await prepareBrowsers(), 0);
      const made = engine.containers.slice(before);
      assert.ok(made.length >= 2, "the folder step and the install step");
      const shared = join(volumeRoot, "ms-playwright");
      const install = made.at(-1)!.body.HostConfig.Mounts.find((mount: any) => mount.Target === shared);
      assert.deepEqual([install?.ReadOnly, install?.VolumeOptions.Subpath], [false, `ms-playwright/${PW_NAME}`]);
    },
  );
});

test("TB-011 AC14: a folder the helper container did not make as a real folder is refused before the install container", async () => {
  engine.output = [[1, SENTINEL + "\n"]];
  engine.exitCode = 0;
  const before = engine.containers.length;
  // The stand-in Engine makes no folder: after the folder step ms-playwright/<name> is still missing.
  await withBrowsersFolder(
    async () => {},
    async () => {
      await assert.rejects(prepareBrowsers(), refusedNotAllowed);
    },
  );
  const made = engine.containers.slice(before);
  assert.equal(made.length, 1, "only the folder step ran");
  assert.ok(made[0]!.body.Cmd.includes("/usr/bin/mkdir"));
});

test("TB-011 AC17: ms-playwright/sample is a link: the run starts and its container has no mount at the shared browsers path", async () => {
  engine.output = [[1, SENTINEL + "\n"]];
  engine.exitCode = 0;
  const shared = join(volumeRoot, "ms-playwright");
  await withBrowsersFolder(
    async (shared, outside) => {
      await mkdir(shared);
      await link(outside, join(shared, "sample"));
    },
    async () => {
      const reply = await call("/run", runBody()).done;
      assert.equal(reply.status, 200, reply.text);
      assert.deepEqual(reply.lines.at(-1), { exit: 0 });
      const mounts: any[] = engine.containers.at(-1)!.body.HostConfig.Mounts;
      assert.ok(!mounts.some((mount) => mount.Target === shared), "no mount at the browsers path");
      assert.ok(!mounts.some((mount) => String(mount.VolumeOptions.Subpath).startsWith("ms-playwright")), "no mount of the linked folder");
      assert.equal(mounts.length, 3, "the repository, the scratch folder and the artifacts only");
    },
  );
});
