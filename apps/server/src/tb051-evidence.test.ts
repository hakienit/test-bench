// TB-051 slice c, server half of criteria 46-65. The upload, delete, limit, name, audit, quota and local checks (49-55, 57, 58,
// 61, 62, 65) are tb059-evidence.test.ts AC10-15, AC11, AC19, AC23-25; this file adds what they do not reach: the list of one
// item's evidence (the runner's source for 46, 47, 60 and the external refusal of 59), the accepted types of 48, the read of 56
// by a Viewer, and the closed-cycle delete of 54.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { addArtifact, bootstrapAdmin, closeCycle, createCase, createCycle, createProject, type Db, openDb, prepareDataDir } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
const GIF = Buffer.from("GIF89a\u0001\u0000");
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]);
const PDF = Buffer.from("%PDF-1.7\n");
const PASSWORD = "temporary password 1";
const UNKNOWN = "00000000-0000-4000-8000-000000000000";

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}
interface Evidence {
  id: string;
  kind: string;
  name: string;
  type: string;
  source: string;
  step: number | null;
  caseId: string | null;
  [key: string]: unknown;
}

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    }),
  );
}

// agent: false, as the idle keep-alive sockets close after 5 s and a slow seed would reuse a dead one.
function send(port: number, method: string, path: string, options: { cookie?: string; json?: unknown; binary?: Buffer } = {}): Promise<Reply> {
  const body = options.binary ?? (options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json)));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(body ? { "Content-Type": options.binary ? "application/octet-stream" : "application/json" } : {}),
    ...(options.cookie ? { Cookie: options.cookie } : {}),
  };
  return new Promise((done, fail) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", fail);
    req.end(body);
  });
}
const parse = (reply: Reply) => JSON.parse(reply.body.toString("utf8"));
const statusAndCode = (reply: Reply) => [reply.status, parse(reply).error];

interface Stack {
  port: number;
  db: Db;
  dir: string;
  server: Server;
  runs: RunManager;
  cookie: Record<string, string>;
}
let base: string;
let local: Stack;
let hosted: Stack;
let shop: string;

async function start(publicOrigin?: string): Promise<Stack> {
  const dir = await prepareDataDir(join(base, publicOrigin ? "hosted" : "local"));
  const db = openDb(dir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dir);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dir), dataDir: dir, version: "test", port, ...(publicOrigin ? { publicOrigin } : {}) });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  return { port, db, dir, server: bench.server, runs, cookie: publicOrigin ? {} : { local: `test_bench_session=${bench.token}` } };
}

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-051c-evidence-"));
  local = await start();
  hosted = await start("https://bench.example.test");
  const { db, port, cookie } = hosted;
  const login = async (username: string) => {
    const reply = await send(port, "POST", "/api/v1/auth/login", { json: { username, password: PASSWORD } });
    assert.equal(reply.status, 200, username);
    return String(reply.headers["set-cookie"] ?? "").split(";")[0]!;
  };
  bootstrapAdmin(db, "admin", PASSWORD);
  db.exec("UPDATE users SET must_change_password = 0");
  cookie.admin = await login("admin");
  const api = (method: string, path: string, json?: unknown) => send(port, method, path, { cookie: cookie.admin, json });
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const body of [
    { username: "tester", password: PASSWORD },
    { username: "viewer.u", password: PASSWORD },
    { username: "outsider", password: PASSWORD },
    { username: "client.qa", password: PASSWORD, kind: "external", expiresAt: week },
  ])
    assert.equal((await api("POST", "/api/v1/users", body)).status, 201, body.username);
  db.exec("UPDATE users SET must_change_password = 0");
  const role = parse(await api("POST", "/api/v1/roles", { name: "Tester", permissions: ["manual.execute"] })).id;
  shop = parse(await api("POST", "/api/v1/projects", { name: "Shop", lead: "admin" })).id;
  parse(await api("POST", "/api/v1/projects", { name: "Elsewhere", lead: "outsider" }));
  for (const [username, roleId] of [["tester", role], ["viewer.u", "viewer"], ["client.qa", "viewer"]] as const)
    assert.equal((await api("PUT", `/api/v1/projects/${shop}/members`, { username, roleId })).status, 200, username);
  for (const username of ["tester", "viewer.u", "outsider", "client.qa"]) cookie[username] = await login(username);
}, { timeout: 60_000 });

after(async () => {
  for (const stack of [local, hosted]) {
    await new Promise((done) => stack.server.close(done));
    await stack.runs.stop();
    stack.db.close();
  }
  await rm(base, { recursive: true, force: true });
});

let counter = 0;
/** A cycle of `count` cases in the stack's project (local: its own). */
function cycleOf(stack: Stack, projectId: string, count: number) {
  const cases = Array.from({ length: count }, (_, index) => createCase(stack.db, projectId, { key: `EV${++counter}-${index}`, title: "Evidence " + counter }));
  return { cycle: createCycle(stack.db, projectId, { name: "Evidence " + counter, caseIds: cases.map((item) => item.id) }), cases };
}
const mine = (stack: Stack) => (stack === local ? createProject(stack.db, { name: "Local " + ++counter }).id : shop);
const as = (stack: Stack, who: string | null, method: string, path: string, extra: { json?: unknown; binary?: Buffer } = {}) =>
  send(stack.port, method, "/api/v1" + path, { cookie: who ? stack.cookie[who] : undefined, ...extra });
const up = (stack: Stack, who: string, cycleId: string, caseId: string, query: string, binary: Buffer = PNG) => as(stack, who, "POST", `/cycles/${cycleId}/items/${caseId}/artifacts?${query}`, { binary });
const list = async (stack: Stack, who: string, cycleId: string, caseId: string): Promise<Evidence[]> => {
  const reply = await as(stack, who, "GET", `/cycles/${cycleId}/items/${caseId}/artifacts`);
  assert.equal(reply.status, 200, reply.body.toString());
  return parse(reply).items;
};

test("AC46, AC47: the item list holds a step's screenshot and file and a case-level file, by step with the case-level one last, without any stored path", async () => {
  const { cycle, cases } = cycleOf(local, mine(local), 2);
  const [first, second] = [cases[0]!.id, cases[1]!.id];
  // Uploaded out of order: the list is by step, not by arrival.
  const caseLevel = parse(await up(local, "local", cycle.id, first, "kind=file&name=whole.pdf", PDF));
  const step2 = parse(await up(local, "local", cycle.id, first, "kind=screenshot&name=paste.png&step=2"));
  const step1 = parse(await up(local, "local", cycle.id, first, "kind=file&name=log.txt&step=1", Buffer.from("line")));
  await up(local, "local", cycle.id, second, "kind=file&name=other-case.png&step=1");
  assert.deepEqual(
    (await list(local, "local", cycle.id, first)).map((item) => [item.id, item.name, item.kind, item.step, item.source]),
    [[step1.id, "log.txt", "file", 1, "manual"], [step2.id, "paste.png", "screenshot", 2, "manual"], [caseLevel.id, "whole.pdf", "file", null, "manual"]],
  );
  assert.deepEqual((await list(local, "local", cycle.id, second)).map((item) => item.name), ["other-case.png"], "another item's evidence is not mixed in");
  for (const item of await list(local, "local", cycle.id, first)) assert.ok(!("path" in item), "the stored path never reaches a client");
});

test("AC46: automatic evidence of the item is listed too, and an item with no evidence lists an empty array", async () => {
  const { cycle, cases } = cycleOf(local, mine(local), 2);
  addArtifact(local.db, { projectId: cycle.projectId, source: "auto", kind: "screenshot", cycleId: cycle.id, caseId: cases[0]!.id, name: "auto.png", type: "image/png", size: 1, path: `evidence/cycles/${cycle.id}/auto` });
  assert.deepEqual((await list(local, "local", cycle.id, cases[0]!.id)).map((item) => [item.name, item.source]), [["auto.png", "auto"]]);
  assert.deepEqual(await list(local, "local", cycle.id, cases[1]!.id), []);
});

test("AC48: PNG, JPEG, WebP, GIF, PDF, TXT and LOG are accepted and listed with the type of their content", async () => {
  const { cycle, cases } = cycleOf(local, mine(local), 1);
  const caseId = cases[0]!.id;
  const files: Array<[string, Buffer, string]> = [
    ["a.png", PNG, "image/png"],
    ["b.jpg", JPEG, "image/jpeg"],
    ["c.webp", WEBP, "image/webp"],
    ["d.gif", GIF, "image/gif"],
    ["e.pdf", PDF, "application/pdf"],
    ["f.txt", Buffer.from("plain text"), "text/plain; charset=utf-8"],
    ["g.log", Buffer.from("2026-11-09 started\n"), "text/plain; charset=utf-8"],
    // The type is the content's, not the name's.
    ["actually-a-jpeg.png", JPEG, "image/jpeg"],
  ];
  for (const [name, body] of files) assert.equal((await up(local, "local", cycle.id, caseId, "kind=file&name=" + name, body)).status, 201, name);
  assert.deepEqual((await list(local, "local", cycle.id, caseId)).map((item) => [item.name, item.type]).sort(), files.map(([name, , type]) => [name, type]).sort());
});

test("AC60: a delete removes the row and the file; the list no longer shows it and the address answers 404", async () => {
  const { cycle, cases } = cycleOf(local, mine(local), 1);
  const caseId = cases[0]!.id;
  const keep = parse(await up(local, "local", cycle.id, caseId, "kind=file&name=keep.png&step=1"));
  const gone = parse(await up(local, "local", cycle.id, caseId, "kind=file&name=gone.png&step=1"));
  assert.equal((await as(local, "local", "DELETE", `/cycles/${cycle.id}/artifacts/${gone.id}`)).status, 204);
  assert.deepEqual((await list(local, "local", cycle.id, caseId)).map((item) => item.id), [keep.id]);
  assert.equal((await as(local, "local", "GET", `/artifacts/${gone.id}`)).status, 404);
  assert.deepEqual((await readdir(join(local.dir, "evidence", "cycles", cycle.id))).map((name) => name.split(".")[0]), [keep.id], "only the other file is left on disk");
});

test("AC54: on a closed cycle a delete answers 400 cycle-closed and nothing goes; the list still reads", async () => {
  const { cycle, cases } = cycleOf(local, mine(local), 1);
  const caseId = cases[0]!.id;
  const file = parse(await up(local, "local", cycle.id, caseId, "kind=file&name=final.png"));
  closeCycle(local.db, cycle.id);
  assert.deepEqual(statusAndCode(await as(local, "local", "DELETE", `/cycles/${cycle.id}/artifacts/${file.id}`)), [400, "cycle-closed"]);
  assert.deepEqual(statusAndCode(await up(local, "local", cycle.id, caseId, "kind=file&name=late.png")), [400, "cycle-closed"]);
  assert.deepEqual((await list(local, "local", cycle.id, caseId)).map((item) => item.id), [file.id]);
  assert.ok(existsSync(join(local.dir, "evidence", "cycles", cycle.id, file.id + ".png")));
});

test("AC61: after the cycle is deleted its list answers 404 and its folder is gone", async () => {
  const { cycle, cases } = cycleOf(local, mine(local), 1);
  await up(local, "local", cycle.id, cases[0]!.id, "kind=file&name=a.png");
  assert.equal((await list(local, "local", cycle.id, cases[0]!.id)).length, 1);
  assert.equal((await as(local, "local", "DELETE", `/cycles/${cycle.id}`)).status, 204);
  assert.deepEqual(statusAndCode(await as(local, "local", "GET", `/cycles/${cycle.id}/items/${cases[0]!.id}/artifacts`)), [404, "not-found"]);
  assert.ok(!existsSync(join(local.dir, "evidence", "cycles", cycle.id)));
});

test("AC65: locally the list needs only the install's own session and answers 404 for an unknown cycle or an item outside the cycle", async () => {
  const { cycle, cases } = cycleOf(local, mine(local), 1);
  assert.equal((await as(local, null, "GET", `/cycles/${cycle.id}/items/${cases[0]!.id}/artifacts`)).status, 401, "the local session cookie is the only gate");
  assert.deepEqual(statusAndCode(await as(local, "local", "GET", `/cycles/${UNKNOWN}/items/${cases[0]!.id}/artifacts`)), [404, "not-found"]);
  assert.deepEqual(statusAndCode(await as(local, "local", "GET", `/cycles/${cycle.id}/items/${UNKNOWN}/artifacts`)), [404, "not-found"]);
  const stranger = createCase(local.db, cycle.projectId, { key: "STR" + ++counter, title: "In the project, not in the cycle" });
  assert.deepEqual(statusAndCode(await as(local, "local", "GET", `/cycles/${cycle.id}/items/${stranger.id}/artifacts`)), [404, "not-found"]);
});

// ---------------------------------------------------------------- hosted

test("AC46, AC56, AC58: a member and a Viewer read the item's list; the Viewer also reads a PDF as an attachment with nosniff", async () => {
  const { cycle, cases } = cycleOf(hosted, shop, 1);
  const caseId = cases[0]!.id;
  const pdf = parse(await up(hosted, "tester", cycle.id, caseId, "kind=file&name=spec.pdf&step=1", PDF));
  assert.equal(pdf.createdBy, "tester");
  for (const who of ["admin", "tester", "viewer.u"]) assert.deepEqual((await list(hosted, who, cycle.id, caseId)).map((item) => item.id), [pdf.id], who);
  const served = await as(hosted, "viewer.u", "GET", `/artifacts/${pdf.id}`);
  assert.deepEqual([served.status, served.headers["content-type"], served.headers["content-disposition"], served.headers["x-content-type-options"]], [200, "application/pdf", 'attachment; filename="spec.pdf"', "nosniff"]);
});

test("AC59: an external account reads neither the item's list nor a file: 403 forbidden", async () => {
  const { cycle, cases } = cycleOf(hosted, shop, 1);
  const file = parse(await up(hosted, "tester", cycle.id, cases[0]!.id, "kind=file&name=a.png"));
  assert.deepEqual(statusAndCode(await as(hosted, "client.qa", "GET", `/cycles/${cycle.id}/items/${cases[0]!.id}/artifacts`)), [403, "forbidden"]);
  assert.deepEqual(statusAndCode(await as(hosted, "client.qa", "GET", `/artifacts/${file.id}`)), [403, "forbidden"]);
  // The item itself is still readable by an external account (view), without names; the evidence is not part of it.
  const item = await as(hosted, "client.qa", "GET", `/cycles/${cycle.id}/items/${cases[0]!.id}`);
  assert.equal(item.status, 200);
  assert.ok(!item.body.toString().includes("a.png"), "no evidence name in the item");
});

test("AC57: a non-member reads no list (404, the project stays hidden) and uploads nothing; no session is 401", async () => {
  const { cycle, cases } = cycleOf(hosted, shop, 1);
  const path = `/cycles/${cycle.id}/items/${cases[0]!.id}/artifacts`;
  assert.deepEqual(statusAndCode(await as(hosted, "outsider", "GET", path)), [404, "not-found"]);
  assert.deepEqual(statusAndCode(await as(hosted, "outsider", "POST", path + "?kind=file&name=x.png", { binary: PNG })), [404, "not-found"]);
  assert.deepEqual(statusAndCode(await as(hosted, null, "GET", path)), [401, "login-required"]);
  assert.deepEqual((await list(hosted, "admin", cycle.id, cases[0]!.id)), [], "nothing was stored");
});

test("AC46: an item of another cycle under this cycle answers 404", async () => {
  const { cycle } = cycleOf(hosted, shop, 1);
  const other = cycleOf(hosted, shop, 1);
  assert.deepEqual(statusAndCode(await as(hosted, "admin", "GET", `/cycles/${cycle.id}/items/${other.cases[0]!.id}/artifacts`)), [404, "not-found"], "an item of another cycle");
});

test("AC58: a Viewer uploads or deletes nothing: 403 forbidden, and the list stays as it was", async () => {
  const { cycle, cases } = cycleOf(hosted, shop, 1);
  const caseId = cases[0]!.id;
  const file = parse(await up(hosted, "tester", cycle.id, caseId, "kind=file&name=a.png"));
  assert.deepEqual(statusAndCode(await up(hosted, "viewer.u", cycle.id, caseId, "kind=file&name=v.png")), [403, "forbidden"]);
  assert.deepEqual(statusAndCode(await as(hosted, "viewer.u", "DELETE", `/cycles/${cycle.id}/artifacts/${file.id}`)), [403, "forbidden"]);
  assert.deepEqual((await list(hosted, "viewer.u", cycle.id, caseId)).map((item) => item.id), [file.id]);
});
