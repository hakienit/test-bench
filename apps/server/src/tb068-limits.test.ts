// TB-068 step 2: TS-SEC-08 step 1, the run queue limit over HTTP. Twenty runs may wait; the 21st is refused as
// `queue-full` and leaves no run row behind. The slot is held by a repository job, so nothing executes and every run
// waits; whether a run that is already running counts toward the 20 is not shown here (the code counts waiting runs only).
// The other steps of the scenario have their tests next to the code (extractions: tb058a-documents.test, evidence:
// tb059-evidence.test, bodies: server.test).
// Alone: 0.9 s on a quiet laptop; no test timeout is set.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createProject, createRepository, createSuite, type Db, listRuns, openDb, prepareDataDir } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { MAX_QUEUE, RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

let base = "";
let db: Db;
let runs: RunManager;
let port = 0;
let token = "";
let close: () => Promise<void> = async () => {};
let projectId = "";
let repositoryId = "";
let suiteId = "";

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address() as { port: number };
      probe.close(() => done(free));
    }),
  );
}

/** One HTTP call as the signed-in person; `agent: false` as idle keep-alive sockets close after 5 s. */
function call(method: string, path: string, json?: unknown): Promise<{ status: number; body: Json }> {
  const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    Cookie: "test_bench_session=" + token,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
  };
  return new Promise((done, fail) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => done({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null }));
    });
    req.on("error", fail);
    req.end(body);
  });
}

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-068-limits-"));
  const dir = await prepareDataDir(join(base, "data"));
  db = openDb(dir);
  const vault = Vault.open(db, new MemoryProvider());
  runs = new RunManager(db, vault, dir);
  port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dir), dataDir: dir, version: "test", port });
  token = bench.token;
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  close = async () => {
    await runs.stop();
    await new Promise((done) => bench.server.close(done));
    db.close();
  };
  projectId = createProject(db, { name: "Queue limit" }).id;
  // The folder is never read: no run reaches its turn.
  repositoryId = createRepository(db, projectId, { name: "held", location: base }).id;
  suiteId = createSuite(db, projectId, { name: "Queued", kind: "vitest", repositoryId }).id;
});

after(async () => {
  await close();
  await rm(base, { recursive: true, force: true });
});

test("TS-SEC-08 step 1: 20 queued runs are accepted, the 21st is refused as queue-full and leaves no run; a cancelled place can be taken again", async () => {
  assert.equal(MAX_QUEUE, 20);
  await runs.whenIdle();
  // While this job holds the slot, every run waits in the queue (the job is not a queued run).
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  runs.enqueueRepositoryJob(repositoryId, () => held, () => {});
  try {
    const accepted: string[] = [];
    for (let place = 1; place <= 20; place++) {
      const reply = await call("POST", `/suites/${suiteId}/runs`, {});
      assert.equal(reply.status, 201, `run ${place}: ${JSON.stringify(reply.body)}`);
      accepted.push(reply.body.id);
    }
    assert.deepEqual((await call("GET", "/queue")).body.queued, accepted, "the 20 wait in the order they came");

    const refused = await call("POST", `/suites/${suiteId}/runs`, {});
    assert.deepEqual([refused.status, refused.body], [400, { error: "queue-full", field: "queue" }]);
    assert.equal(listRuns(db, { projectId }).total, 20, "the refused start created no run");
    assert.equal((await call("GET", "/queue")).body.queued.length, 20, "and the queue still holds 20");

    // Cancelling one waiting run frees one place, not more.
    assert.equal((await call("POST", `/runs/${accepted[5]}/cancel`)).status, 204);
    assert.equal((await call("GET", "/queue")).body.queued.length, 19);
    assert.equal((await call("POST", `/suites/${suiteId}/runs`, {})).status, 201, "the freed place is taken");
    assert.equal((await call("POST", `/suites/${suiteId}/runs`, {})).body.error, "queue-full", "and the queue is full again");
  } finally {
    // Nothing may execute: drop the waiting runs before the slot is free.
    for (const id of runs.queued()) runs.cancel(id);
    release();
    await runs.whenIdle();
  }
  assert.deepEqual(runs.queued(), []);
});
