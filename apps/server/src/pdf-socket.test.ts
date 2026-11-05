import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createCase, createCycle, createRun, openDb, prepareDataDir, saveResults, transaction, type Db } from "@test-bench/core";
import { REPORT_HEAD } from "@test-bench/reports";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

// Hosted wiring (TB-004): `--pdf-socket` reaches the report route, which prints through the socket and
// never with a browser of its own. entrypoint.sh and compose agree on the path (scripts/check-image-pdf.test.mjs).
const PDF = "%PDF-1.7 from the print service";
let base: string;
let db: Db;
let port: number;
let token: string;
let bench: Server;
let printer: Server;
let answer: (response: ServerResponse) => void = (response) => response.writeHead(200, { "Content-Type": "application/pdf" }).end(PDF);
const sent: string[] = [];

function call(method: string, path: string, json?: unknown): Promise<{ status: number; type?: string; body: string }> {
  const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
    Cookie: `test_bench_session=${token}`,
  };
  return new Promise((resolve, reject) => {
    // A fresh socket each call: seeding 1001 rows can outlast the server's 5 s keep-alive and reset a reused one.
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, type: res.headers["content-type"], body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

async function startBench(dataDir: string, pdfSocket: string) {
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  port = await freePort();
  const created = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dataDir), dataDir, version: "test", port, pdfSocket });
  token = created.token;
  bench = created.server;
  await new Promise<void>((done) => bench.listen(port, "127.0.0.1", done));
}

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-pdf-socket-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  // A stand-in for the pdf container. Windows cannot listen on a socket file here; a named pipe takes the same option.
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\tb-pdf-socket-${randomUUID()}` : join(base, "print.sock");
  printer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      sent.push(`${req.method} ${req.url} ${Buffer.concat(chunks).toString("utf8")}`);
      answer(res);
    });
  });
  await new Promise<void>((resolve, reject) => printer.once("error", reject).listen(socket, resolve));
  await startBench(dataDir, socket);
});

after(async () => {
  await new Promise((done) => bench.close(done));
  await new Promise((done) => printer.close(done));
  db.close();
  await rm(base, { recursive: true, force: true });
});

test("TB-004: with a print socket, ?format=pdf returns the service's PDF and posts the rendered report to it", async () => {
  const project = JSON.parse((await call("POST", "/api/v1/projects", { name: "Hosted PDF " + randomUUID() })).body);
  const before = sent.length;
  const reply = await call("GET", `/api/v1/projects/${project.id}/reports/summary?format=pdf`);
  assert.equal(reply.status, 200, reply.body.slice(0, 200));
  assert.equal(reply.type, "application/pdf");
  assert.equal(reply.body, PDF);
  assert.equal(sent.length, before + 1);
  const [request] = sent.slice(before);
  assert.ok(request!.startsWith("POST /pdf " + REPORT_HEAD), "what the app posts is a rendered report the service accepts");
  assert.match(request!, /Hosted PDF/);
});

test("TB-004: a print service that refuses or answers badly gives 503 pdf-failed, never a local browser", async () => {
  const project = JSON.parse((await call("POST", "/api/v1/projects", { name: "Hosted PDF fail " + randomUUID() })).body);
  const url = `/api/v1/projects/${project.id}/reports/summary?format=pdf`;
  for (const respond of [
    (res: ServerResponse) => res.writeHead(400).end('{"error":"not-a-report"}'),
    (res: ServerResponse) => res.writeHead(503).end('{"error":"busy"}'),
    (res: ServerResponse) => res.writeHead(200).end("<html>not a pdf</html>"),
  ]) {
    answer = respond;
    const reply = await call("GET", url);
    assert.equal(reply.status, 503, reply.body);
    assert.equal(JSON.parse(reply.body).error, "pdf-failed");
  }
});

// TB-024: the row limit and the two new codes, through the route with a stand-in print service.
const ok = (res: ServerResponse) => res.writeHead(200, { "Content-Type": "application/pdf" }).end(PDF);
const refuse = (error: string) => (res: ServerResponse) => res.writeHead(503, { "Content-Type": "application/json" }).end(JSON.stringify({ error }));

/**
 * A project with `rows` cases, a run of `rows` results and a cycle of the same cases, made straight in the database.
 * One commit: a commit per row costs minutes on a CI disk with slow fsync, and the test timeout cannot stop a synchronous loop.
 */
async function bigProject(rows: number) {
  const project = JSON.parse((await call("POST", "/api/v1/projects", { name: `Big ${rows} ${randomUUID()}` })).body);
  const { run, cycle } = transaction(db, () => {
    for (let i = 1; i <= rows; i++) createCase(db, project.id, { key: `BIG-${i}`, title: `Case ${i}`, steps: [{ action: "Do it", expected: "It works" }] });
    const run = createRun(db, { projectId: project.id, suiteId: null, label: "Big run", status: "passed" });
    saveResults(db, run.id, Array.from({ length: rows }, (_, i) => ({ caseId: `BIG-${i + 1}`, title: `Case ${i + 1}`, file: null, status: "passed" as const, durationMs: 1, retries: 0, flaky: false, errorCode: null, message: null })));
    return { run, cycle: createCycle(db, project.id, { name: `Big cycle ${rows}` }) };
  });
  const urls = {
    cases: `/api/v1/projects/${project.id}/cases/export?format=pdf`,
    run: `/api/v1/runs/${run.id}/report?format=pdf`,
    cycle: `/api/v1/cycles/${cycle.id}/report?format=pdf`,
    summary: `/api/v1/projects/${project.id}/reports/summary?format=pdf`,
    gate: `/api/v1/projects/${project.id}/reports/gate?format=pdf`,
  };
  return urls;
}

test("AC4: 1001 cases, run results or cycle items answer 503 pdf-too-large and nothing reaches the print service", { timeout: 120_000 }, async () => {
  const urls = await bigProject(1001);
  answer = ok;
  for (const kind of ["cases", "run", "cycle"] as const) {
    const before = sent.length;
    const reply = await call("GET", urls[kind]);
    assert.equal(reply.status, 503, kind + " " + reply.body.slice(0, 200));
    assert.deepEqual(JSON.parse(reply.body), { error: "pdf-too-large" }, kind);
    assert.equal(sent.length, before, kind + ": nothing was printed");
  }
  // AC3: summary and gate cap their lists, so a big project still prints them.
  for (const kind of ["summary", "gate"] as const) {
    const before = sent.length;
    const reply = await call("GET", urls[kind]);
    assert.equal(reply.status, 200, kind + " " + reply.body.slice(0, 200));
    assert.equal(reply.type, "application/pdf");
    assert.equal(reply.body, PDF);
    assert.equal(sent.length, before + 1, kind);
  }
});

test("AC4: exactly 1000 cases, run results or cycle items are printed", { timeout: 120_000 }, async () => {
  const urls = await bigProject(1000);
  answer = ok;
  for (const kind of ["cases", "run", "cycle"] as const) {
    const before = sent.length;
    const reply = await call("GET", urls[kind]);
    assert.equal(reply.status, 200, kind + " " + reply.body.slice(0, 200));
    assert.equal(reply.body, PDF);
    assert.equal(sent.length, before + 1, kind);
  }
});

test("AC6, AC7: a print service that answers 503 pdf-timeout gives 503 pdf-timeout; busy and the rest stay pdf-failed", async () => {
  const project = JSON.parse((await call("POST", "/api/v1/projects", { name: "Hosted PDF timeout " + randomUUID() })).body);
  const url = `/api/v1/projects/${project.id}/reports/summary?format=pdf`;
  answer = refuse("pdf-timeout");
  const timeout = await call("GET", url);
  assert.equal(timeout.status, 503);
  assert.deepEqual(JSON.parse(timeout.body), { error: "pdf-timeout" });
  for (const respond of [refuse("busy"), refuse("pdf-failed"), refuse("pdf-browser-missing"), (res: ServerResponse) => res.writeHead(413).end('{"error":"too-large"}')]) {
    answer = respond;
    const reply = await call("GET", url);
    assert.equal(reply.status, 503, reply.body);
    assert.equal(JSON.parse(reply.body).error, "pdf-failed");
  }
  answer = ok;
});
