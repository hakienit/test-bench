import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { after, afterEach, before, test as nodeTest } from "node:test";
import { DEFAULT_JOB_MEMORY, DEFAULT_RUN_MEMORY, SENTINEL, startLauncher } from "./launcher.ts";

// TB-011 (criterion numbers are the spec's): `/idle` answers 200 only once the Engine confirmed the removal, and per run.
// Own stand-in Engine with fault switches and own launcher, so a failed removal never leaks into another file's launcher.
// Every test has 30 s: a request that never ends fails that test instead of hanging the file.
const test = (name: string, body: () => Promise<void>) => nodeTest(name, { timeout: 30_000 }, body);
const PROJECT = "tbidle";
const RUN_A = "RUN-20261031T100000Z-AAAAAAA1";
const RUN_B = "RUN-20261031T100000Z-BBBBBBB2";
const RUN_C = "RUN-20261031T100000Z-CCCCCCC3"; // never requested
const JOB_A = "JOB-20261031T100000Z-DDDDDDD4";
const JOB_NEW = "JOB-20261031T100000Z-EEEEEEE5"; // never requested
const URL_OK = "https://gitlab.example.com/group/app.git";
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
  started: boolean;
  removed: boolean;
  removedAt: number;
}
const engine = {
  version: "1.56",
  network: null as Record<string, unknown> | null,
  leftovers: [] as Array<{ Id: string; Labels: Record<string, string> }>,
  containers: [] as Container[],
  /** Every DELETE the Engine received, by container id. */
  deletes: [] as string[],
  output: [[1, SENTINEL + "\n"]] as Array<[1 | 2, string]>,
  exitCode: 0,
  keepOpen: false,
  /**
   * Status the Engine answers instead of success; stop and start: null is success, DELETE: 204 is success, 404 means already
   * gone. `start: "destroy"` drops the connection without an answer.
   */
  fault: { stop: null as number | null, start: null as number | "destroy" | null, del: 204 },
  /** DELETE answers 500 for a container whose name matches, whatever `fault.del` says (a step of a job). */
  failDelete: null as RegExp | null,
  deleteDelay: 0,
};
const calm = () => {
  engine.version = "1.56";
  engine.leftovers = [];
  engine.output = [[1, SENTINEL + "\n"]];
  engine.exitCode = 0;
  engine.keepOpen = false;
  engine.fault = { stop: null, start: null, del: 204 };
  engine.failDelete = null;
  engine.deleteDelay = 0;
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
  if (key === "GET /v1.45/containers/self-id/json")
    return [200, { Image: "sha256:launcher-image", Mounts: [{ Type: "volume", Name: "tbidle_data", Destination: volumeRoot }], Config: { Labels: { "com.docker.compose.project": PROJECT } } }];
  if (key === `GET /v1.45/networks/${PROJECT}-runs`) return engine.network ? [200, engine.network] : [404, { message: "not found" }];
  if (key === "POST /v1.45/networks/create") {
    const input = JSON.parse(body);
    engine.network = { Driver: input.Driver, EnableIPv6: input.EnableIPv6, Internal: input.Internal, Options: input.Options, Labels: input.Labels };
    return [201, { Id: "net" }];
  }
  if (key === "GET /v1.45/containers/json") return [200, engine.leftovers];
  if (key === "POST /v1.45/containers/create") {
    const container: Container = { id: "k" + engine.containers.length, name: url.searchParams.get("name")!, body: JSON.parse(body), started: false, removed: false, removedAt: 0 };
    engine.containers.push(container);
    return [201, { Id: container.id }];
  }
  let match = /^\/v1\.45\/containers\/([^/]+)\/(start|wait|stop)$/.exec(path);
  if (req.method === "POST" && match) {
    const container = byId(match[1]!);
    if (match[2] === "stop") {
      if (engine.fault.stop) return [engine.fault.stop, { message: "engine fault" }];
      container?.stream?.end();
      return [204, null];
    }
    if (!container) return [404, { message: "no such container" }];
    if (match[2] === "start") {
      if (engine.fault.start === "destroy") return [0, null];
      if (engine.fault.start) return [engine.fault.start, { message: "engine fault" }];
      container.started = true;
      for (const [type, text] of engine.output) container.stream?.write(frame(type, text));
      if (!engine.keepOpen) container.stream?.end();
      return [204, null];
    }
    return [200, { StatusCode: engine.exitCode }];
  }
  match = /^\/v1\.45\/containers\/([^/]+)$/.exec(path);
  if (req.method === "DELETE" && match) {
    const id = match[1]!;
    engine.deletes.push(id);
    const container = byId(id);
    const status = container && engine.failDelete?.test(container.name) ? 500 : engine.fault.del;
    if (status === 204) {
      if (container) Object.assign(container, { removed: true, removedAt: Date.now() });
      return [204, null];
    }
    return [status, { message: status === 404 ? "no such container" : "engine fault" }];
  }
  return [404, { message: "unexpected " + key }];
}

function call(path: string, body?: unknown, onResponse?: () => void, socket = launcherSocket) {
  let req: ReturnType<typeof request>;
  const done = new Promise<{ status: number; text: string }>((resolve, reject) => {
    req = request({ socketPath: socket, method: body === undefined ? "GET" : "POST", path, agent: false }, (res) => {
      onResponse?.();
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  return { done, abort: () => req.destroy() };
}
const errorOf = (reply: { text: string }) => JSON.parse(reply.text).error;

const runBody = (runId: string) => ({ runId, repository, cwd: join(repository, "web"), argv: [process.execPath, join(repository, "node_modules", "vitest", "vitest.mjs"), "run"] });
const jobBody = (jobId: string) => ({ op: "adopt", jobId, repository, url: URL_OK });

/** Runs started by a test; afterEach hangs them up so the next test finds a free launcher. */
const live: Array<{ abort: () => void; done: Promise<unknown> }> = [];
/** A run or job that is connected and running (the container started and printed the sentinel). */
async function open(path: "/run" | "/job", body: unknown) {
  engine.output = [[1, SENTINEL + "\n"]];
  engine.keepOpen = true;
  let headers!: () => void;
  const started = new Promise<void>((done) => (headers = done));
  const connection = call(path, body, () => headers());
  live.push(connection);
  // A request that fails before the launcher answers rejects here, instead of leaving `started` pending for ever.
  await Promise.race([
    started,
    connection.done.then(() => {
      throw new Error("the request ended before the container started");
    }),
  ]);
  return { connection, container: engine.containers.at(-1)! };
}
const hangUp = async (connection: { abort: () => void; done: Promise<unknown> }) => {
  connection.abort();
  await connection.done.catch(() => {});
};

before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "tb-launcher-idle-")));
  volumeRoot = join(base, "data");
  dataDir = join(volumeRoot, "test-bench");
  repository = join(volumeRoot, "repos", "sample");
  // The git directory of the clone tests, so a clone goes straight to its steps (the stand-in Engine makes no folders).
  const dirs = [join(repository, "web"), join(volumeRoot, "git", "sample")];
  for (const id of [RUN_A, RUN_B, RUN_C, JOB_A, JOB_NEW]) dirs.push(join(dataDir, "tmp", id), join(dataDir, "artifacts", id));
  for (const dir of dirs) await mkdir(dir, { recursive: true });
  engineSocket = pipe("engine");
  engineServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      setTimeout(
        () => {
          const [status, body] = engineHandler(req, Buffer.concat(chunks).toString("utf8"));
          if (status === 0) return void req.socket.destroy();
          res.writeHead(status, { "Content-Type": "application/json" }).end(body === null ? undefined : JSON.stringify(body));
        },
        req.method === "DELETE" ? engine.deleteDelay : 0,
      );
    });
  });
  engineServer.on("upgrade", (req: IncomingMessage, stream: Duplex) => {
    const id = /containers\/([^/]+)\/attach/.exec(req.url ?? "")?.[1];
    const container = id && byId(id);
    if (!container) return void stream.destroy();
    stream.on("error", () => {});
    container.stream = stream;
    stream.write("HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
  });
  await new Promise<void>((done) => engineServer.listen(engineSocket, done));
  launcherSocket = pipe("launcher");
  launcher = startLauncher(launcherSocket, { docker: engineSocket, dataDir, self: "self-id", jobMemory: DEFAULT_JOB_MEMORY, runMemory: DEFAULT_RUN_MEMORY });
  await new Promise<void>((done) => (launcher.server.listening ? done() : launcher.server.once("listening", done)));
});
afterEach(async () => {
  for (const connection of live.splice(0)) await hangUp(connection);
  calm();
  // Flushes the launcher's retry of any container a test left unremoved, so the next test starts clean.
  await call("/idle").done.catch(() => {});
});
after(async () => {
  await launcher.close();
  await new Promise((done) => engineServer.close(done));
  await rm(base, { recursive: true, force: true });
});

test("AC1: the Engine fails stop (500) but removes the container (204): /idle after a hang-up answers 200, with and without run=", async () => {
  engine.fault.stop = 500;
  const { connection, container } = await open("/run", runBody(RUN_A));
  await hangUp(connection);
  const idle = await call("/idle").done;
  assert.equal(idle.status, 200, idle.text);
  assert.ok(container.removed, "the container is removed");
  assert.equal((await call(`/idle?run=${RUN_A}`).done).status, 200);
});

test("AC2: DELETE answers 500 (the container still exists): /idle answers 503 removal-failed at once and keeps doing so until the Engine removes it", async () => {
  engine.fault.del = 500;
  const { connection, container } = await open("/run", runBody(RUN_A));
  await hangUp(connection);
  const asked = Date.now();
  const idle = await call("/idle").done;
  assert.deepEqual([idle.status, errorOf(idle)], [503, "removal-failed"]);
  assert.ok(Date.now() - asked < 2000, "at once, no wait");
  const perRun = await call(`/idle?run=${RUN_A}`).done;
  assert.deepEqual([perRun.status, errorOf(perRun)], [503, "removal-failed"]);
  assert.ok(!container.removed);

  // Every entry point answers 503 while a container is unremoved; no new container is made.
  const before = engine.containers.length;
  for (const path of ["/healthz", "/repositories"]) {
    const reply = await call(path).done;
    assert.deepEqual([reply.status, errorOf(reply)], [503, "removal-failed"], path);
  }
  const refused = await call("/run", runBody(RUN_B)).done;
  assert.deepEqual([refused.status, errorOf(refused)], [503, "removal-failed"]);
  assert.equal(engine.containers.length, before, "no container while one is unremoved");

  // The Engine recovers: the next request retries the DELETE for that id and the launcher is healthy again.
  engine.fault.del = 204;
  const deletesBefore = engine.deletes.filter((id) => id === container.id).length;
  assert.equal((await call("/idle").done).status, 200);
  assert.ok(container.removed, "the retry removed the container");
  assert.ok(engine.deletes.filter((id) => id === container.id).length > deletesBefore, "DELETE sent again for the same id");
  assert.equal((await call("/healthz").done).status, 200);
  engine.keepOpen = false;
  const next = await call("/run", runBody(RUN_B)).done;
  assert.equal(next.status, 200, next.text);
});

test("AC2: a run that ends by itself with DELETE failing never reports exit; the last line is an error", async () => {
  engine.fault.del = 500;
  engine.keepOpen = false;
  engine.exitCode = 0;
  const reply = await call("/run", runBody(RUN_A)).done;
  assert.ok(!reply.text.includes('"exit"'), reply.text);
  assert.ok("error" in JSON.parse(reply.text.trim().split("\n").at(-1)!), reply.text);
  assert.equal((await call("/idle").done).status, 503);
});

test("AC3: DELETE answers 404 (the container is already gone): /idle answers 200, with and without run=", async () => {
  engine.fault.del = 404;
  engine.fault.stop = 404;
  const { connection, container } = await open("/run", runBody(RUN_A));
  await hangUp(connection);
  const idle = await call("/idle").done;
  assert.equal(idle.status, 200, idle.text);
  assert.ok(engine.deletes.includes(container.id), "the Engine was asked to delete it");
  assert.equal((await call(`/idle?run=${RUN_A}`).done).status, 200);
  assert.equal((await call("/healthz").done).status, 200, "nothing left unremoved");
});

test("AC4: start answers 500 after create: the created container is deleted and the run is refused 503", async () => {
  engine.fault.start = 500;
  const before = engine.containers.length;
  const reply = await call("/run", runBody(RUN_A)).done;
  assert.equal(reply.status, 503, reply.text);
  assert.equal(engine.containers.length, before + 1, "the container was created");
  const container = engine.containers.at(-1)!;
  assert.ok(engine.deletes.includes(container.id), "the Engine received DELETE for that id");
  assert.ok(container.removed);
  assert.equal((await call("/idle").done).status, 200);
});

test("AC4: start answers 500 and DELETE answers 500: the refusal is removal-failed, the id is kept, and the next request deletes it", async () => {
  engine.fault.start = 500;
  engine.fault.del = 500;
  const reply = await call("/run", runBody(RUN_A)).done;
  assert.deepEqual([reply.status, errorOf(reply)], [503, "removal-failed"]);
  const container = engine.containers.at(-1)!;
  assert.ok(!container.removed);
  assert.equal((await call("/idle").done).status, 503);
  engine.fault.start = null;
  engine.fault.del = 204;
  assert.equal((await call("/idle").done).status, 200);
  assert.ok(container.removed, "removed by the retry");
});

test("AC4: the Engine's connection is destroyed during start: the created container is still deleted and the run is refused 503 start-failed", async () => {
  engine.fault.start = "destroy";
  const before = engine.containers.length;
  const reply = await call("/run", runBody(RUN_A)).done;
  assert.deepEqual([reply.status, errorOf(reply)], [503, "start-failed"]);
  assert.equal(engine.containers.length, before + 1, "the container was created");
  const container = engine.containers.at(-1)!;
  assert.ok(engine.deletes.includes(container.id), "the Engine received DELETE for that id");
  assert.ok(container.removed);
  assert.equal((await call("/idle").done).status, 200);
});

test("AC4: the connection is destroyed during start and DELETE answers 500: 503 removal-failed, the id is kept, the next request deletes it", async () => {
  engine.fault.start = "destroy";
  engine.fault.del = 500;
  const reply = await call("/run", runBody(RUN_A)).done;
  assert.deepEqual([reply.status, errorOf(reply)], [503, "removal-failed"]);
  const container = engine.containers.at(-1)!;
  assert.ok(engine.deletes.includes(container.id) && !container.removed);
  assert.equal((await call("/idle").done).status, 503, "unremoved: not idle");
  engine.fault.start = null;
  engine.fault.del = 204;
  const deletesBefore = engine.deletes.filter((id) => id === container.id).length;
  assert.equal((await call("/idle").done).status, 200);
  assert.ok(container.removed, "removed by the retry");
  assert.ok(engine.deletes.filter((id) => id === container.id).length > deletesBefore, "DELETE sent again for the same id");
});

// A repository job of several containers, as the stand-in Engine sees it: its steps are named `<project>-job-<id>-<step>`.
const cloneBody = (fresh: boolean) => ({ op: "clone", jobId: JOB_A, repository, url: URL_OK, branch: null, fresh });
const stepsFrom = (first: number) => engine.containers.slice(first).map((item) => item.name.slice(`${PROJECT}-job-${JOB_A}-`.length));
/** A reply that ends with the launcher's error line and never with `{exit: N}`: the app must not take it for an end. */
const endsWithError = (reply: { text: string }) => {
  const last = JSON.parse(reply.text.trim().split("\n").at(-1)!);
  assert.ok("error" in last && !("exit" in last), reply.text);
  assert.ok(!reply.text.includes('"exit"'), reply.text);
};

test("AC2: a fresh clone with nothing failing runs pre-clean, fetch and checkout and ends {exit:0} (the base of the next tests)", async () => {
  const first = engine.containers.length;
  const reply = await call("/job", cloneBody(true)).done;
  assert.deepEqual(stepsFrom(first), ["pre-clean", "fetch", "checkout"]);
  assert.equal(JSON.parse(reply.text.trim().split("\n").at(-1)!).exit, 0, reply.text);
  assert.equal((await call("/idle").done).status, 200);
});

test("AC2: a job's first step cannot be removed: no container is created for the later steps, the end is an error, /idle stays 503", async () => {
  engine.failDelete = /-pre-clean$/;
  const first = engine.containers.length;
  const reply = await call("/job", cloneBody(true)).done;
  assert.deepEqual(stepsFrom(first), ["pre-clean"], "no fetch, no checkout, no post-clean");
  endsWithError(reply);
  const idle = await call("/idle").done;
  assert.deepEqual([idle.status, errorOf(idle)], [503, "removal-failed"]);
  engine.failDelete = null;
  assert.equal((await call("/idle").done).status, 200, "removed by the retry");
  assert.ok(engine.containers[first]!.removed);
});

test("AC2: a clone whose fetch cannot be removed creates no checkout and no post-clean, and never ends {exit:N} (fresh or not)", async () => {
  for (const fresh of [true, false]) {
    engine.failDelete = /-fetch$/;
    const first = engine.containers.length;
    const reply = await call("/job", cloneBody(fresh)).done;
    assert.deepEqual(stepsFrom(first), fresh ? ["pre-clean", "fetch"] : ["fetch"], `fresh ${fresh}: nothing after the fetch`);
    endsWithError(reply);
    assert.equal((await call("/idle").done).status, 503, `fresh ${fresh}: fetch is unremoved`);
    engine.failDelete = null;
    assert.equal((await call("/idle").done).status, 200, `fresh ${fresh}: removed by the retry`);
    assert.ok(engine.containers[first + (fresh ? 1 : 0)]!.removed);
  }
});

test("AC2: a fresh clone that fails normally (exit 1) but whose post-clean cannot be removed ends in an error, never {exit:19}", async () => {
  engine.exitCode = 1;
  engine.failDelete = /-post-clean$/;
  const first = engine.containers.length;
  const reply = await call("/job", cloneBody(true)).done;
  assert.deepEqual(stepsFrom(first), ["pre-clean", "post-clean"], "the failed clone was cleaned up, which the Engine could not remove");
  endsWithError(reply);
  assert.equal((await call("/idle").done).status, 503);
  engine.failDelete = null;
  assert.equal((await call("/idle").done).status, 200);
  assert.ok(engine.containers.at(-1)!.removed);
});

test("AC18: /idle?run=A answers 200 only after run A's container is removed (the Engine is slow to delete it)", async () => {
  engine.deleteDelay = 400;
  const { connection, container } = await open("/run", runBody(RUN_A));
  await hangUp(connection);
  assert.ok(!container.removed, "removal still in flight when /idle is asked");
  const idle = await call(`/idle?run=${RUN_A}`).done;
  const answered = Date.now();
  assert.equal(idle.status, 200, idle.text);
  assert.ok(container.removed && container.removedAt <= answered, "answered after the removal");
});

test("AC18: the same for a repository job: /idle?run=<job id> waits for the job's container", async () => {
  engine.deleteDelay = 400;
  const { connection, container } = await open("/job", jobBody(JOB_A));
  await hangUp(connection);
  assert.ok(!container.removed);
  const idle = await call(`/idle?run=${JOB_A}`).done;
  const answered = Date.now();
  assert.equal(idle.status, 200, idle.text);
  assert.ok(container.removed && container.removedAt <= answered, "answered after the removal");
});

test("AC19: run A is removed and run B is executing: /idle?run=A answers 200 within 1 s; /idle?run=B waits for B's removal", async () => {
  const first = await open("/run", runBody(RUN_A));
  await hangUp(first.connection);
  assert.equal((await call("/idle").done).status, 200);
  assert.ok(first.container.removed);

  engine.deleteDelay = 300;
  const second = await open("/run", runBody(RUN_B));
  let settled = false;
  const waitB = call(`/idle?run=${RUN_B}`);
  void waitB.done.then(() => (settled = true));
  const asked = Date.now();
  const idleA = await call(`/idle?run=${RUN_A}`).done;
  assert.equal(idleA.status, 200, idleA.text);
  assert.ok(Date.now() - asked < 1000, `took ${Date.now() - asked} ms`);
  assert.ok(!settled, "B is still executing: its /idle waits");

  await hangUp(second.connection);
  const idleB = await waitB.done;
  const answered = Date.now();
  assert.equal(idleB.status, 200, idleB.text);
  assert.ok(second.container.removed && second.container.removedAt <= answered, "B's answer came after B's removal");
});

test("AC20: a well-formed run or job id the launcher never saw, or one that already finished, answers 200", async () => {
  for (const id of [RUN_C, JOB_NEW]) {
    const reply = await call(`/idle?run=${id}`).done;
    assert.equal(reply.status, 200, id + " " + reply.text);
  }
  engine.keepOpen = false;
  assert.equal((await call("/run", runBody(RUN_A)).done).status, 200);
  assert.equal((await call(`/idle?run=${RUN_A}`).done).status, 200, "finished");
});

test("AC20: an id the launcher never saw is answered only while the Engine is healthy: /idle runs the readiness check", async () => {
  engine.version = "1.44";
  for (const path of ["/idle", `/idle?run=${RUN_C}`]) {
    const reply = await call(path).done;
    assert.deepEqual([reply.status, errorOf(reply)], [503, "engine-too-old"], path);
  }
  engine.version = "1.56";
  assert.equal((await call(`/idle?run=${RUN_C}`).done).status, 200);
});

test("AC20: a leftover container of a dead launcher that the Engine will not delete keeps /idle at 503 until it can", async () => {
  engine.leftovers = [{ Id: "leftover-stuck", Labels: { "test-bench.run-id": RUN_A } }];
  engine.fault.del = 500;
  const socket = pipe("launcher-restarted");
  const restarted = startLauncher(socket, { docker: engineSocket, dataDir, self: "self-id", jobMemory: DEFAULT_JOB_MEMORY, runMemory: DEFAULT_RUN_MEMORY });
  try {
    await new Promise<void>((done) => (restarted.server.listening ? done() : restarted.server.once("listening", done)));
    for (const path of ["/idle", `/idle?run=${RUN_C}`]) {
      const reply = await call(path, undefined, undefined, socket).done;
      assert.deepEqual([reply.status, errorOf(reply)], [503, "removal-failed"], path);
    }
    engine.fault.del = 204;
    assert.equal((await call("/idle", undefined, undefined, socket).done).status, 200);
    assert.ok(engine.deletes.filter((id) => id === "leftover-stuck").length >= 2, "the leftover was deleted again");
  } finally {
    await restarted.close();
  }
});

test("AC21: run= that is not a run or job id answers 400 invalid; another query string 404; another method 405", async () => {
  const bad = [
    "",
    "x",
    "RUN-",
    "RUN-20261031T100000Z-aaaaaaa1",
    "RUN-20261031T100000Z-AAAAAAA",
    "RUN-20261031T100000Z-AAAAAAA12",
    "RUN-20261031T100000Z-GGGGGGG1",
    "run-20261031T100000Z-AAAAAAA1",
    "TASK-20261031T100000Z-AAAAAAA1",
    "RUN-1-../../x",
    "../etc/passwd",
    "\0",
    ` ${RUN_A}`,
    `${RUN_A}\n`,
    `${RUN_A}&run=${RUN_B}`,
  ];
  for (const value of bad) {
    const reply = await call(`/idle?run=${encodeURIComponent(value)}`).done;
    assert.deepEqual([reply.status, errorOf(reply)], [400, "invalid"], JSON.stringify(value));
  }
  const other = await call("/idle?x=1").done;
  assert.deepEqual([other.status, errorOf(other)], [404, "not-found"]);
  const post = await call(`/idle?run=${RUN_A}`, {}).done;
  assert.deepEqual([post.status, errorOf(post)], [405, "method-not-allowed"]);
  assert.equal((await call(`/idle?run=${RUN_A}`).done).status, 200, "the same call with a good id");
});

test("AC22: /idle without run keeps today's meaning: it waits for the request in flight, then for its removal", async () => {
  engine.deleteDelay = 300;
  const { connection, container } = await open("/run", runBody(RUN_A));
  const waiting = call("/idle");
  await hangUp(connection);
  const idle = await waiting.done;
  const answered = Date.now();
  assert.equal(idle.status, 200, idle.text);
  assert.ok(container.removed && container.removedAt <= answered, "answered after the removal");
});
