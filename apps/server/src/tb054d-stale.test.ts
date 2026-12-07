// TB-054d, criteria 51 (data half) and 52: saving a case never moves its automation link and never starts a job.
// Own local server; the wording of the marker is tested in apps/web (unit) and e2e/case-template.spec.ts.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { useTestDeadline } from "@test-bench/cases";
import { type Db, listJobs, openDb, prepareDataDir } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    }),
  );
}

function send(method: string, path: string, json?: unknown): Promise<{ status: number; body: any }> {
  const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
    Cookie: `test_bench_session=${token}`,
  };
  return new Promise((done, fail) => {
    // agent: false, as the idle keep-alive sockets close after 5 s and a slow seed would reuse a dead one.
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        done({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null });
      });
    });
    req.on("error", fail);
    req.end(body);
  });
}

useTestDeadline();

let base: string;
let db: Db;
let port: number;
let token: string;
let server: Server;
let project: string;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-tb054d-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dataDir), dataDir, version: "test", port });
  token = bench.token;
  server = bench.server;
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  project = (await send("POST", "/api/v1/projects", { name: "Stale link" })).body.id;
}, { timeout: 60_000 });

after(async () => {
  await new Promise((done) => server.close(done));
  db.close();
  await rm(base, { recursive: true, force: true });
});

const step = (n: number) => ({ action: "Do " + n, expected: "Done " + n });
const link = { specFile: "e2e/stale.spec.ts", testTitle: "STALE-01 stays", commit: "abc1234", forVersion: 1 };
const jobRows = () => (db.prepare("SELECT COUNT(*) AS n FROM agent_jobs").get() as { n: number }).n;

test("AC52: saving a case twice keeps the automation link as it was and starts no job", async () => {
  const made = (await send("POST", `/api/v1/projects/${project}/cases`, { key: "STALE-01", title: "Stale", steps: [step(1)], executionType: "automated", automation: link })).body;
  const [jobsBefore, rowsBefore] = [listJobs(db).length, jobRows()];
  assert.equal((await send("PATCH", `/api/v1/cases/${made.id}`, { title: "Stale, edited", steps: [step(1), step(2)] })).body.version, 2);
  const last = await send("PATCH", `/api/v1/cases/${made.id}`, { title: "Stale, edited twice", steps: [step(2)] });
  assert.equal(last.status, 200);
  assert.equal(last.body.version, 3);
  assert.deepEqual(last.body.automation, link, "specFile, testTitle, commit and forVersion 1 are untouched");
  assert.equal(listJobs(db).length, jobsBefore, "no job in the list");
  assert.equal(jobRows(), rowsBefore, "no agent_jobs row, whatever the status");
  assert.equal((await send("GET", `/api/v1/projects/${project}/jobs`)).body.length, jobsBefore);
  // A link-only PATCH starts no job either.
  const relink = await send("PATCH", `/api/v1/cases/${made.id}`, { automation: { ...link, commit: "def5678", forVersion: 3 } });
  assert.equal(relink.status, 200);
  assert.equal(jobRows(), rowsBefore, "a link-only PATCH starts no job");
});

test("AC51: a read of a twice-saved case gives version 3 and forVersion 1; a link saved at the current version reads back equal", async () => {
  const made = (await send("POST", `/api/v1/projects/${project}/cases`, { key: "STALE-02", title: "Stale read", steps: [step(1)], automation: link })).body;
  await send("PATCH", `/api/v1/cases/${made.id}`, { title: "Edited" });
  await send("PATCH", `/api/v1/cases/${made.id}`, { title: "Edited twice" });
  const read = (await send("GET", `/api/v1/cases/${made.id}`)).body;
  assert.equal(read.version, 3);
  assert.equal(read.automation.forVersion, 1);
  const current = { ...link, forVersion: 3 };
  assert.equal((await send("PATCH", `/api/v1/cases/${made.id}`, { automation: current })).status, 200);
  const again = (await send("GET", `/api/v1/cases/${made.id}`)).body;
  assert.deepEqual([again.version, again.automation], [3, current], "equal versions: the page shows no marker");
});
