import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { bootstrapAdmin, createCase, createCycle, createRun, openDb, prepareDataDir, saveResults, transaction, type Db } from "@test-bench/core";
import { findBrowser } from "@test-bench/reports";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

// TB-024: the PDF row limit in local mode (a browser that cannot start tells "never started" from "started and
// failed") and on a hosted server (who may ask, and what is printed). Own process: it sets TEST_BENCH_BROWSER.
const PDF = "%PDF-1.7 from the print service";
const PASSWORD = "temporary password 1";

interface Bench {
  port: number;
  db: Db;
  token: string;
  server: Server;
}
interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

let base: string;
let realBrowser: string | null;
let local: Bench;
let hosted: Bench;
let printer: Server;
const sent: string[] = [];
const benches: Bench[] = [];

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

async function startBench(name: string, extra: { publicOrigin?: string; pdfSocket?: string } = {}): Promise<Bench> {
  const dataDir = await prepareDataDir(join(base, name));
  const db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const port = await freePort();
  const created = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dataDir), dataDir, version: "test", port, ...extra });
  await new Promise<void>((done) => created.server.listen(port, "127.0.0.1", done));
  const bench = { port, db, token: created.token, server: created.server };
  benches.push(bench);
  return bench;
}

function call(bench: Bench, method: string, path: string, options: { cookie?: string | null; json?: unknown } = {}): Promise<Reply> {
  const body = options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json));
  const cookie = options.cookie === undefined ? `test_bench_session=${bench.token}` : options.cookie;
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${bench.port}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${bench.port}` } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
    ...(cookie ? { Cookie: cookie } : {}),
  };
  // A fresh socket each call: seeding 1001 rows can outlast the server's 5 s keep-alive and reset a reused one.
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: bench.port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

/**
 * Cases, one run of that many results and a cycle of the same cases, made straight in the database; the export URLs.
 * One commit: a commit per row costs minutes on a CI disk with slow fsync, and the test timeout cannot stop a synchronous loop.
 */
function seed(bench: Bench, projectId: string, rows: number) {
  const { run, cycle } = transaction(bench.db, () => {
    for (let i = 1; i <= rows; i++) createCase(bench.db, projectId, { key: `BIG-${i}`, title: `Case ${i}`, steps: [{ action: "Do it", expected: "It works" }] });
    const run = createRun(bench.db, { projectId, suiteId: null, label: "Big run", status: "passed" });
    saveResults(bench.db, run.id, Array.from({ length: rows }, (_, i) => ({ caseId: `BIG-${i + 1}`, title: `Case ${i + 1}`, file: null, status: "passed" as const, durationMs: 1, retries: 0, flaky: false, errorCode: null, message: null })));
    return { run, cycle: createCycle(bench.db, projectId, { name: `Cycle ${rows}` }) };
  });
  return {
    cases: `/api/v1/projects/${projectId}/cases/export?format=pdf`,
    run: `/api/v1/runs/${run.id}/report?format=pdf`,
    cycle: `/api/v1/cycles/${cycle.id}/report?format=pdf`,
  };
}

const KINDS = ["cases", "run", "cycle"] as const;
const error = (reply: Reply) => (JSON.parse(reply.body) as { error?: string }).error;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-pdf-limit-"));
  realBrowser = await findBrowser(process.env);
  // Any browser start gives pdf-failed: the file is there but is not a program.
  const notABrowser = join(base, "not-a-browser");
  await writeFile(notABrowser, "this file is not an executable\n");
  process.env.TEST_BENCH_BROWSER = notABrowser;

  local = await startBench("local");

  // The hosted server prints through a stand-in service that records what it is sent; Windows takes a named pipe.
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\tb-pdf-limit-${randomUUID()}` : join(base, "print.sock");
  printer = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      sent.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "Content-Type": "application/pdf" }).end(PDF);
    });
  });
  await new Promise<void>((resolve, reject) => printer.once("error", reject).listen(socket, resolve));
  hosted = await startBench("hosted", { publicOrigin: "https://bench.example.test", pdfSocket: socket });
});

after(async () => {
  for (const bench of benches) {
    await new Promise((done) => bench.server.close(done));
    bench.db.close();
  }
  await new Promise((done) => printer.close(done));
  await rm(base, { recursive: true, force: true });
});

test("AC4: local, 1001 rows answer 503 pdf-too-large without starting a browser; 1000 rows do start one", { timeout: 120_000 }, async () => {
  const over = JSON.parse((await call(local, "POST", "/api/v1/projects", { json: { name: "Over " + randomUUID() } })).body);
  const urlsOver = seed(local, over.id, 1001);
  for (const kind of KINDS) {
    const reply = await call(local, "GET", urlsOver[kind]);
    // A started browser here would give pdf-failed: TEST_BENCH_BROWSER is not a program.
    assert.equal(reply.status, 503, kind + " " + reply.body.slice(0, 200));
    assert.equal(error(reply), "pdf-too-large", kind);
    assert.deepEqual(JSON.parse(reply.body), { error: "pdf-too-large" }, kind + ": no extra keys");
  }
  const at = JSON.parse((await call(local, "POST", "/api/v1/projects", { json: { name: "At limit " + randomUUID() } })).body);
  const urlsAt = seed(local, at.id, 1000);
  for (const kind of KINDS) {
    const reply = await call(local, "GET", urlsAt[kind]);
    assert.equal(reply.status, 503, kind + " " + reply.body.slice(0, 200));
    assert.equal(error(reply), "pdf-failed", kind + ": the limit allows 1000 rows, so the print was tried");
  }
});

test("AC4: local, the other formats of a 1001-row report are not limited", { timeout: 120_000 }, async () => {
  const project = JSON.parse((await call(local, "POST", "/api/v1/projects", { json: { name: "Other formats " + randomUUID() } })).body);
  const urls = seed(local, project.id, 1001);
  for (const kind of KINDS) assert.equal((await call(local, "GET", urls[kind].replace("format=pdf", "format=html"))).status, 200, kind);
});

test("AC14: local, a report within the limit is still a PDF with the same file name", async (t) => {
  if (!realBrowser) return t.skip("no Chromium-family browser on this computer");
  const name = "Small" + randomUUID().replaceAll("-", "").slice(0, 8);
  const project = JSON.parse((await call(local, "POST", "/api/v1/projects", { json: { name } })).body);
  seed(local, project.id, 3);
  const before = process.env.TEST_BENCH_BROWSER;
  process.env.TEST_BENCH_BROWSER = realBrowser;
  try {
    const reply = await call(local, "GET", `/api/v1/projects/${project.id}/cases/export?format=pdf`);
    assert.equal(reply.status, 200, reply.body.slice(0, 200));
    assert.equal(reply.headers["content-type"], "application/pdf");
    assert.match(String(reply.headers["content-disposition"]), new RegExp(`^attachment; filename="${name}-cases-\\d{4}-\\d{2}-\\d{2}\\.pdf"$`));
    assert.equal(reply.body.slice(0, 5), "%PDF-");
  } finally {
    process.env.TEST_BENCH_BROWSER = before;
  }
});

test("AC13: hosted, a non-member gets 404 and nothing is printed; viewer, member and external member get the PDF", { timeout: 180_000 }, async () => {
  const login = async (username: string) => {
    const reply = await call(hosted, "POST", "/api/v1/auth/login", { cookie: null, json: { username, password: PASSWORD } });
    assert.equal(reply.status, 200, username + " " + reply.body);
    return String(reply.headers["set-cookie"] ?? "").split(";")[0]!;
  };
  bootstrapAdmin(hosted.db, "admin", PASSWORD);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  const admin = await login("admin");
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const json of [
    { username: "lead.one", password: PASSWORD },
    { username: "member.one", password: PASSWORD },
    { username: "viewer.one", password: PASSWORD },
    { username: "outsider", password: PASSWORD },
    { username: "client.qa", password: PASSWORD, kind: "external", expiresAt: week },
  ])
    assert.equal((await call(hosted, "POST", "/api/v1/users", { cookie: admin, json })).status, 201, json.username);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  const lead = await login("lead.one");

  const projects: Record<"big" | "small", { id: string; urls: ReturnType<typeof seed> }> = {} as never;
  for (const [size, rows] of [["big", 1001], ["small", 2]] as const) {
    const made = await call(hosted, "POST", "/api/v1/projects", { cookie: admin, json: { name: `Hosted ${size} ${randomUUID()}`, lead: "lead.one" } });
    assert.equal(made.status, 201, made.body);
    const id = JSON.parse(made.body).id as string;
    for (const [username, roleId] of [["member.one", "member"], ["viewer.one", "viewer"], ["client.qa", "viewer"]])
      assert.equal((await call(hosted, "PUT", `/api/v1/projects/${id}/members`, { cookie: lead, json: { username, roleId } })).status, 200, `${username} in ${size}`);
    projects[size] = { id, urls: seed(hosted, id, rows) };
  }

  // Not signed in, and signed in but not a member: the project stays hidden, before any count or print.
  const outsider = await login("outsider");
  const before = sent.length;
  assert.equal((await call(hosted, "GET", projects.small.urls.cases, { cookie: null })).status, 401);
  for (const size of ["big", "small"] as const)
    for (const kind of KINDS) {
      const reply = await call(hosted, "GET", projects[size].urls[kind], { cookie: outsider });
      assert.equal(reply.status, 404, `${size} ${kind} ${reply.body.slice(0, 120)}`);
      assert.equal(error(reply), "not-found", `${size} ${kind}`);
    }
  assert.equal(sent.length, before, "nothing was printed for the outsider");

  // Everyone who may view gets the same answers: the PDF of a small report, the limit of a big one.
  for (const [username, cookie] of [["viewer.one", await login("viewer.one")], ["member.one", await login("member.one")], ["client.qa", await login("client.qa")], ["lead.one", lead]] as const) {
    for (const kind of KINDS) {
      const count = sent.length;
      const reply = await call(hosted, "GET", projects.small.urls[kind], { cookie });
      assert.equal(reply.status, 200, `${username} small ${kind} ${reply.body.slice(0, 120)}`);
      assert.equal(reply.headers["content-type"], "application/pdf");
      assert.equal(reply.body, PDF);
      assert.equal(sent.length, count + 1, `${username} small ${kind}`);
    }
    const count = sent.length;
    const big = await call(hosted, "GET", projects.big.urls.cases, { cookie });
    assert.equal(big.status, 503, `${username} big ${big.body.slice(0, 120)}`);
    assert.equal(error(big), "pdf-too-large", username);
    assert.equal(sent.length, count, `${username}: the big report was not printed`);
  }
});
