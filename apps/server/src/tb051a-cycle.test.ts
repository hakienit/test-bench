// TB-051 slice a, server half: GET cycles/:id tells the runner whether the project has a tracker (criteria 13 and 16).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { useTestDeadline } from "@test-bench/cases";
import { openDb, prepareDataDir, type Db } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

let base: string;
let db: Db;
let port: number;
let token: string;
let server: Server;

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

// agent: false, as the idle keep-alive sockets close after 5 s and a slow seed would reuse a dead one.
function json(method: string, path: string, value?: unknown): Promise<{ status: number; body: any }> {
  const origin = `http://127.0.0.1:${port}`;
  const body = value === undefined ? undefined : Buffer.from(JSON.stringify(value));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    Cookie: `test_bench_session=${token}`,
    ...(method !== "GET" ? { Origin: origin } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
  };
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

useTestDeadline();

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-051a-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  port = await freePort();
  const runs = new RunManager(db, vault, dataDir);
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dataDir), dataDir, version: "test", port });
  token = bench.token;
  server = bench.server;
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
});

after(async () => {
  await new Promise((done) => server.close(done));
  db.close();
  await rm(base, { recursive: true, force: true });
});

test("AC13/AC16: trackerConfigured is false without a tracker, true after PUT tracker, false after DELETE", async () => {
  const project = (await json("POST", "/api/v1/projects", { name: "Flag" })).body;
  await json("POST", `/api/v1/projects/${project.id}/cases`, { key: "F01", title: "Flag", steps: [{ action: "Open", expected: "Opens" }] });
  const cycle = (await json("POST", `/api/v1/projects/${project.id}/cycles`, { name: "Flag cycle", filter: {} })).body;

  const before = await json("GET", `/api/v1/cycles/${cycle.id}`);
  assert.equal(before.status, 200);
  assert.equal(before.body.trackerConfigured, false);
  // The rest of the shape is unchanged.
  assert.equal(before.body.id, cycle.id);
  assert.equal(before.body.items.length, 1);
  assert.equal(before.body.counts.untested, 1);

  const set = await json("PUT", `/api/v1/projects/${project.id}/tracker`, { kind: "gitlab", baseUrl: "https://gitlab.example.test", projectKey: "team/app", tokenSecret: "GITLAB_TOKEN" });
  assert.equal(set.status, 200);
  assert.equal((await json("GET", `/api/v1/cycles/${cycle.id}`)).body.trackerConfigured, true);

  assert.equal((await json("DELETE", `/api/v1/projects/${project.id}/tracker`)).status, 204);
  assert.equal((await json("GET", `/api/v1/cycles/${cycle.id}`)).body.trackerConfigured, false);
});

test("AC13: the flag follows the cycle's own project, not another project's tracker", async () => {
  const withTracker = (await json("POST", "/api/v1/projects", { name: "Has tracker" })).body;
  const without = (await json("POST", "/api/v1/projects", { name: "No tracker" })).body;
  await json("PUT", `/api/v1/projects/${withTracker.id}/tracker`, { kind: "gitlab", baseUrl: "https://gitlab.example.test", projectKey: "team/app", tokenSecret: "GITLAB_TOKEN" });
  const cycles: string[] = [];
  for (const project of [withTracker, without]) {
    await json("POST", `/api/v1/projects/${project.id}/cases`, { key: "G01", title: "Other", steps: [{ action: "Open", expected: "Opens" }] });
    cycles.push((await json("POST", `/api/v1/projects/${project.id}/cycles`, { name: "Other cycle", filter: {} })).body.id);
  }
  assert.equal((await json("GET", `/api/v1/cycles/${cycles[0]}`)).body.trackerConfigured, true);
  assert.equal((await json("GET", `/api/v1/cycles/${cycles[1]}`)).body.trackerConfigured, false);
});
