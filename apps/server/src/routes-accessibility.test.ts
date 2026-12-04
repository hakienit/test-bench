import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { useTestDeadline } from "@test-bench/cases";
import { openDb, prepareDataDir, type Db, type User } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { type ApiContext, Download } from "./api.ts";
import { reportRoutes } from "./routes-reports.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

// TB-080b server side (ADR 0071): criterion evidence files (store, serve, project check, delete, project folder removal)
// and the conformance report route. Local mode over HTTP; QA's tb080b test covers the acceptance criteria and roles.

let base: string;
let dataDir: string;
let db: Db;
let port: number;
let session: string;
let server: Server;

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

function call(method: string, path: string, options: { json?: unknown; binary?: Buffer; type?: string } = {}) {
  const body = options.binary ?? (options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json)));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    Cookie: `test_bench_session=${session}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(options.json !== undefined ? { "Content-Type": "application/json" } : {}),
    ...(options.binary ? { "Content-Type": options.type ?? "application/octet-stream" } : {}),
  };
  return new Promise<{ status: number; headers: IncomingHttpHeaders; raw: Buffer; body: any }>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const raw = Buffer.concat(chunks);
        const json = /json/.test(res.headers["content-type"] ?? "");
        resolve({ status: res.statusCode ?? 0, headers: res.headers, raw, body: json && raw.length ? JSON.parse(raw.toString("utf8")) : null });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const actions = (action: string) => (db.prepare("SELECT detail FROM audit_log WHERE action = ?").all(action) as Array<{ detail: string }>).map((row) => JSON.parse(row.detail));

/** A project pinned to WCAG 2.2 AA. */
async function project(name: string) {
  const id = (await call("POST", "/projects", { json: { name } })).body.id as string;
  assert.equal((await call("PUT", `/projects/${id}/accessibility/target`, { json: { target: "wcag-2.2-aa" } })).status, 200);
  return id;
}

const upload = (projectId: string, body: Buffer, name: string, extra = "", type?: string) =>
  call("POST", `/projects/${projectId}/accessibility/evidence?target=wcag-2.2-aa&criterion=1.1.1&name=${encodeURIComponent(name)}${extra}`, { binary: body, type });

useTestDeadline();

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb080b-server-a11y-"));
  dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  port = await freePort();
  const runs = new RunManager(db, vault, dataDir);
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dataDir), dataDir, version: "test", port });
  session = bench.token;
  server = bench.server;
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
});

after(async () => {
  await new Promise((done) => server.close(done));
  db.close();
  await rm(base, { recursive: true, force: true });
});

test("evidence: stored under the project's folder by id, served inline for images and as an attachment otherwise", async () => {
  const id = await project("Evidence store");
  const png = await upload(id, PNG, "../shot\u0007.png");
  assert.equal(png.status, 201);
  assert.deepEqual({ ...png.body, id: undefined, createdAt: undefined }, { id: undefined, name: "shot.png", type: "image/png", size: PNG.length, createdAt: undefined, createdBy: null });
  assert.deepEqual(await readdir(join(dataDir, "evidence", "a11y", id)), [`${png.body.id}.png`]);
  assert.deepEqual(actions("a11y.evidence").at(-1), { projectId: id, target: "wcag-2.2-aa", criterion: "1.1.1", name: "shot.png", size: PNG.length });

  const read = await call("GET", `/projects/${id}/accessibility/evidence/${png.body.id}`);
  assert.deepEqual([read.status, read.headers["content-type"], read.headers["content-disposition"]], [200, "image/png", 'inline; filename="shot.png"']);
  assert.deepEqual(read.raw, PNG);
  const log = await upload(id, Buffer.from("line one\n"), "out.log");
  const text = await call("GET", `/projects/${id}/accessibility/evidence/${log.body.id}`);
  assert.deepEqual([text.status, text.headers["content-disposition"]], [200, 'attachment; filename="out.log"']);
  assert.equal((await call("GET", `/projects/${id}/accessibility/detail?criterion=1.1.1`)).body.evidence.length, 2);
});

test("evidence: refusals in the contract's order store nothing", async () => {
  const id = await project("Evidence refusals");
  const status = async (reply: Promise<{ status: number; body: any }>) => {
    const { status, body } = await reply;
    return [status, body?.error, body?.field];
  };
  assert.deepEqual(await status(call("POST", `/projects/${id}/accessibility/evidence?criterion=1.1.1`, { binary: PNG })), [400, "invalid", "target"]);
  assert.deepEqual(await status(upload(id, PNG, "a.png", "", "image/png")), [415, "binary-required", undefined]);
  assert.deepEqual(await status(upload(id, Buffer.alloc(0), "a.png")), [400, "empty-file", "file"]);
  assert.deepEqual(await status(upload(id, Buffer.from("MZ\x90\x00 not a picture"), "x.png")), [415, "unsupported-type", undefined]);
  assert.deepEqual(await status(upload(id, Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2]), "x.zip")), [415, "unsupported-type", undefined]);
  const big = await status(upload(id, Buffer.alloc(10 * 1024 * 1024 + 1, 1), "big.txt")).catch((failure: NodeJS.ErrnoException) => failure);
  // The server may answer before it has read the whole body; a reset after the answer is the same refusal.
  if (big instanceof Error) assert.match(String(big.code), /ECONNRESET|EPIPE/);
  else assert.deepEqual(big, [413, "body-too-large", undefined]);
  await call("PUT", `/projects/${id}/accessibility/target`, { json: { target: "wcag-2.1-aa" } });
  assert.deepEqual(await status(upload(id, PNG, "a.png")), [409, "target-changed", undefined]);
  assert.equal(existsSync(join(dataDir, "evidence", "a11y", id)), false);
});

test("evidence: over 50 MiB per target and criterion answers 413 item-quota-exceeded and the written file is removed", async () => {
  const id = await project("Evidence bytes");
  const first = (await upload(id, PNG, "a.png")).body.id as string;
  db.prepare("UPDATE a11y_evidence SET size = 50 * 1024 * 1024 WHERE id = ?").run(first);
  const reply = await upload(id, PNG, "b.png");
  assert.deepEqual([reply.status, reply.body], [413, { error: "item-quota-exceeded" }]);
  assert.deepEqual(await readdir(join(dataDir, "evidence", "a11y", id)), [`${first}.png`]);
});

test("evidence: a row of another project is 404 on read and delete and its file stays; a delete removes row and file", async () => {
  const a = await project("Evidence A");
  const b = await project("Evidence B");
  const stored = (await upload(b, PNG, "b.png")).body.id as string;
  const file = join(dataDir, "evidence", "a11y", b, `${stored}.png`);
  assert.equal((await call("GET", `/projects/${a}/accessibility/evidence/${stored}`)).status, 404);
  assert.equal((await call("DELETE", `/projects/${a}/accessibility/evidence/${stored}`)).status, 404);
  assert.equal(existsSync(file), true);
  assert.equal((await call("DELETE", `/projects/${b}/accessibility/evidence/${stored}`)).status, 204);
  assert.equal(existsSync(file), false);
  assert.equal((await call("GET", `/projects/${b}/accessibility/evidence/${stored}`)).status, 404);
  assert.deepEqual(actions("a11y.evidence-delete").at(-1), { projectId: b, target: "wcag-2.2-aa", criterion: "1.1.1", name: "b.png", size: PNG.length });
});

test("deleting a project removes its criterion evidence folder", async () => {
  const id = await project("Evidence delete");
  await upload(id, PNG, "a.png");
  assert.equal(existsSync(join(dataDir, "evidence", "a11y", id)), true);
  assert.equal((await call("DELETE", `/projects/${id}`)).status, 204);
  assert.equal(existsSync(join(dataDir, "evidence", "a11y", id)), false);
});

test("report: format first, then the target; HTML and DOCX download with the audit entry and no content in it", async () => {
  const id = (await call("POST", "/projects", { json: { name: "Report" } })).body.id as string;
  for (const format of ["", "&format=xlsx", "&format=HTML"]) {
    const reply = await call("GET", `/projects/${id}/accessibility/report?x=1${format}`);
    assert.deepEqual([reply.status, reply.body], [400, { error: "format-invalid", field: "format" }]);
  }
  assert.deepEqual((await call("GET", `/projects/${id}/accessibility/report?format=html`)).body, { error: "target-not-set" });
  await call("PUT", `/projects/${id}/accessibility/target`, { json: { target: "wcag-2.2-aa" } });
  const html = await call("GET", `/projects/${id}/accessibility/report?format=html`);
  assert.equal(html.status, 200);
  assert.equal(html.headers["content-type"], "text/html; charset=utf-8");
  assert.match(html.headers["content-disposition"]!, /^attachment; filename="Report-accessibility-wcag-2\.2-aa-\d{4}-\d{2}-\d{2}\.html"$/);
  const docx = await call("GET", `/projects/${id}/accessibility/report?format=docx`);
  assert.deepEqual([docx.status, docx.raw.subarray(0, 2).toString()], [200, "PK"]);
  assert.deepEqual(actions("a11y.report").slice(-2), [
    { projectId: id, target: "wcag-2.2-aa", format: "html" },
    { projectId: id, target: "wcag-2.2-aa", format: "docx" },
  ]);
});

test("report: an external account gets it without the recorder and the evidence names", async () => {
  const id = await project("Report names");
  assert.equal((await call("PUT", "/tester", { json: { name: "Recorder Zed" } })).status, 200);
  const saved = await call("POST", `/projects/${id}/accessibility/results`, { json: { target: "wcag-2.2-aa", criterion: "1.1.1", value: "supports", note: "Checked" } });
  assert.deepEqual([saved.status, saved.body.by], [201, "Recorder Zed"]);
  await call("PUT", "/tester", { json: { name: "" } });
  await upload(id, PNG, "secret-evidence-name.png");
  const route = reportRoutes.find(([, pattern]) => pattern.test(`/api/v1/projects/${id}/accessibility/report`))!;
  const html = async (user?: Partial<User>) => {
    const c = { db, dataDir, user } as unknown as ApiContext;
    const reply = (await route[2](c, [id], { url: `/api/v1/projects/${id}/accessibility/report?format=html` } as IncomingMessage)) as Download;
    return reply.buffer.toString("utf8");
  };
  const internal = await html();
  assert.match(internal, /secret-evidence-name\.png/);
  assert.match(internal, /Recorder Zed/);
  const shown = await html({ kind: "external" });
  assert.doesNotMatch(shown, /secret-evidence-name|Recorder Zed/);
  assert.match(shown, /Checked/);
});
