import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { sandboxDeadlineMs } from "@test-bench/cases";
import { openDb, prepareDataDir, type Db } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

// This file never calls useTestDeadline: the server here runs with the production setting.
let base: string;
let db: Db;
let port: number;
let token: string;
let server: Server;

function call(method: string, path: string, options: { json?: unknown; binary?: Buffer; headers?: Record<string, string> } = {}): Promise<{ status: number; body: Buffer }> {
  const body = options.binary ?? (options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json)));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(options.binary ? { "Content-Type": "application/octet-stream" } : body ? { "Content-Type": "application/json" } : {}),
    Cookie: `test_bench_session=${token}`,
    ...options.headers,
  };
  return new Promise((resolve, reject) => {
    // agent: false, as the idle keep-alive sockets close after 5 s and a slow seed would reuse a dead one.
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-import-deadline-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  port = (probe.address() as { port: number }).port;
  await new Promise((done) => probe.close(done));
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

test("TB-010 AC5: a timeoutMs query parameter or header on the import route does not change the sandbox deadline", async () => {
  assert.equal(sandboxDeadlineMs(), 5_000);
  const project = JSON.parse((await call("POST", "/api/v1/projects", { json: { name: "Deadline" } })).body.toString("utf8"));
  const answer = await call("POST", `/api/v1/projects/${project.id}/cases/import?format=json&timeoutMs=60000`, {
    binary: Buffer.from("{}"),
    headers: { "X-Import-Timeout-Ms": "60000" },
  });
  // An empty JSON document is parsed by the sandbox and refused as a case: proves the upload reached it.
  assert.equal(answer.status, 400);
  assert.equal(JSON.parse(answer.body.toString("utf8")).error, "import-case-invalid");
  assert.equal(sandboxDeadlineMs(), 5_000);
});
