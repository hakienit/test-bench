// TB-051 slice b, server half (ADR 0031/0032): the executor comes from the session, a new defect key needs defects.write,
// GET cycles/:id/items/:caseId reads one item with its history, and external accounts never see who executed.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { bootstrapAdmin, createCase, createCycle, createRole, type Db, listDefects, openDb, prepareDataDir, setMember } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { buildReportData } from "./report-data.ts";
import { createBenchServer } from "./server.ts";

const PASSWORD = "temporary password 1";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

let base: string;
let db: Db;
let port: number;
let close: () => Promise<void>;
const cookies: Record<string, string> = {};
let project: string;
let cycle: string;
const cases: string[] = [];

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address() as { port: number };
      probe.close(() => done(free));
    }),
  );
}

function send(method: string, path: string, who: string | null, json?: unknown): Promise<{ status: number; json: Json }> {
  const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
    ...(who ? { Cookie: cookies[who]! } : {}),
  };
  return new Promise((done, fail) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        done({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null });
      });
    });
    req.on("error", fail);
    req.end(body);
  });
}

async function login(username: string): Promise<string> {
  return new Promise((done, fail) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, method: "POST", path: "/api/v1/auth/login", headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json" }, agent: false },
      (res) => {
        res.resume();
        res.on("end", () => done(String(res.headers["set-cookie"] ?? "").split(";")[0]!));
      },
    );
    req.on("error", fail);
    req.end(Buffer.from(JSON.stringify({ username, password: PASSWORD })));
  });
}

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-051b-"));
  const dir = await prepareDataDir(join(base, "data"));
  db = openDb(dir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dir);
  port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dir), dataDir: dir, version: "test", port, publicOrigin: "https://bench.example.test" });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  close = async () => {
    await new Promise((done) => bench.server.close(done));
    await runs.stop();
    db.close();
  };
  bootstrapAdmin(db, "admin", PASSWORD);
  db.exec("UPDATE users SET must_change_password = 0");
  cookies.admin = await login("admin");
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const body of [
    { username: "bob", name: "Bob K", password: PASSWORD },
    { username: "noname", password: PASSWORD },
    { username: "tester", password: PASSWORD },
    { username: "client", password: PASSWORD, kind: "external", expiresAt: week },
    { username: "outsider", password: PASSWORD },
  ])
    assert.equal((await send("POST", "/users", "admin", body)).status, 201, body.username);
  db.exec("UPDATE users SET must_change_password = 0");
  project = (await send("POST", "/projects", "admin", { name: "Runner", lead: "admin" })).json.id;
  const executeOnly = createRole(db, { name: "Execute only", permissions: ["manual.execute"] });
  for (const [username, roleId] of [["bob", "member"], ["noname", "member"], ["tester", executeOnly.id], ["client", "viewer"]] as const)
    setMember(db, project, { username, roleId });
  for (const username of ["bob", "noname", "tester", "client", "outsider"]) cookies[username] = await login(username);
  for (const key of ["S01", "S02", "S03"]) cases.push(createCase(db, project, { key, title: key }).id);
  cycle = createCycle(db, project, { name: "Hosted", tester: "Lena Lead", caseIds: cases }).id;
});

after(async () => {
  await close();
  await rm(base, { recursive: true, force: true });
});

test("AC27, AC28: the executor is the signed-in account (name, else username), whatever the body says", async () => {
  const saved = await send("POST", `/cycles/${cycle}/results`, "bob", { results: [{ caseId: cases[0], status: "passed", executedBy: "alice", executedByName: "Alice" }] });
  assert.equal(saved.status, 200);
  assert.ok(!("items" in saved.json));
  assert.equal(saved.json.counts.passed, 1);
  assert.deepEqual([saved.json.saved[0].executedBy, saved.json.saved[0].executedByName, saved.json.saved[0].revision], ["bob", "Bob K", 1]);
  const again = await send("POST", `/cycles/${cycle}/results`, "noname", { results: [{ caseId: cases[0], status: "failed", revision: 1 }] });
  assert.deepEqual([again.json.saved[0].executedBy, again.json.saved[0].executedByName], ["noname", "noname"]);
  const item = await send("GET", `/cycles/${cycle}/items/${cases[0]}`, "bob");
  assert.equal(item.status, 200);
  assert.deepEqual(item.json.history.map((entry: Json) => [entry.status, entry.executedByName]), [["failed", "noname"], ["passed", "Bob K"]]);
  assert.equal(item.json.case.key, "S01");
});

test("AC32: a stale revision answers 409 conflict and stores nothing", async () => {
  const stale = await send("POST", `/cycles/${cycle}/results`, "bob", { results: [{ caseId: cases[0], status: "blocked", revision: 0 }] });
  assert.deepEqual([stale.status, stale.json], [409, { error: "conflict" }]);
  assert.equal((await send("GET", `/cycles/${cycle}/items/${cases[0]}`, "bob")).json.status, "failed");
});

test("AC41: without defects.write a new key answers 403 and stores nothing; without a key the same result saves", async () => {
  const refused = await send("POST", `/cycles/${cycle}/results`, "tester", { results: [{ caseId: cases[1], status: "failed", defectKey: "BUG-7" }] });
  assert.deepEqual([refused.status, refused.json.error], [403, "forbidden"]);
  assert.equal((await send("GET", `/cycles/${cycle}/items/${cases[1]}`, "tester")).json.revision, 0);
  assert.equal(listDefects(db, project).length, 0);
  assert.equal((await send("POST", `/cycles/${cycle}/results`, "tester", { results: [{ caseId: cases[1], status: "failed" }] })).status, 200);
  // A member with defects.write links it; the tester may then re-save the item with that key.
  assert.equal((await send("POST", `/cycles/${cycle}/results`, "bob", { results: [{ caseId: cases[1], status: "failed", defectKey: "BUG-7" }] })).status, 200);
  assert.deepEqual(listDefects(db, project).map((defect) => [defect.key, defect.caseKey]), [["BUG-7", "S02"]]);
  assert.equal((await send("POST", `/cycles/${cycle}/results`, "tester", { results: [{ caseId: cases[1], status: "failed", defectKey: "BUG-7" }] })).status, 200);
});

test("AC41 bulk: one result fine and one naming a new key without defects.write answers 403 and stores neither", async () => {
  const before = (await send("GET", `/cycles/${cycle}`, "tester")).json.items.map((item: Json) => [item.status, item.defectKey, item.revision]);
  const defects = listDefects(db, project).length;
  const refused = await send("POST", `/cycles/${cycle}/results`, "tester", { results: [{ caseId: cases[2], status: "passed" }, { caseId: cases[1], status: "failed", defectKey: "BUG-8" }] });
  assert.deepEqual([refused.status, refused.json.error], [403, "forbidden"]);
  assert.deepEqual((await send("GET", `/cycles/${cycle}`, "tester")).json.items.map((item: Json) => [item.status, item.defectKey, item.revision]), before);
  assert.equal((await send("GET", `/cycles/${cycle}/items/${cases[2]}`, "tester")).json.history.length, 0);
  assert.equal(listDefects(db, project).length, defects);
});

test("external accounts see no executor or history names on GET cycle and GET item", async () => {
  const full = await send("GET", `/cycles/${cycle}`, "client");
  assert.equal(full.status, 200);
  for (const item of full.json.items) assert.deepEqual([item.executedBy, item.executedByName], [null, null]);
  assert.ok(full.json.items.some((item: Json) => item.revision > 0), "the rest of the item is still there");
  const one = await send("GET", `/cycles/${cycle}/items/${cases[0]}`, "client");
  assert.equal(one.status, 200);
  assert.deepEqual([one.json.executedBy, one.json.executedByName], [null, null]);
  assert.equal(one.json.history.length, 2);
  for (const entry of one.json.history) assert.deepEqual([entry.executedBy, entry.executedByName], [null, null]);
  // The cycle's free-text tester is a person too: null on the cycle and in the list.
  assert.equal(full.json.tester, null);
  const list = await send("GET", `/projects/${project}/cycles`, "client");
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.map((item: Json) => item.tester), [null]);
  // An internal account still sees them.
  const internal = await send("GET", `/cycles/${cycle}`, "tester");
  assert.deepEqual([internal.json.items[0].executedByName, internal.json.tester], ["noname", "Lena Lead"]);
  assert.deepEqual((await send("GET", `/projects/${project}/cycles`, "tester")).json.map((item: Json) => item.tester), ["Lena Lead"]);
});

test("GET cycles/:id/items/:caseId: no session 401, non-member 404, case not in the cycle 404", async () => {
  assert.equal((await send("GET", `/cycles/${cycle}/items/${cases[0]}`, null)).status, 401);
  assert.equal((await send("GET", `/cycles/${cycle}/items/${cases[0]}`, "outsider")).status, 404);
  const elsewhere = createCase(db, project, { key: "S99", title: "Not in the cycle" }).id;
  assert.deepEqual((await send("GET", `/cycles/${cycle}/items/${elsewhere}`, "bob")).json, { error: "not-found" });
});

test("AC25, AC26 local mode: the executor is the install's tester name, null when none is set", async () => {
  const dir = await prepareDataDir(join(base, "local"));
  const local = openDb(dir);
  const vault = Vault.open(local, new MemoryProvider());
  const runs = new RunManager(local, vault, dir);
  const localPort = await freePort();
  const bench = createBenchServer({ db: local, vault, runs, agent: new AgentManager(local, vault, runs, dir), dataDir: dir, version: "test", port: localPort });
  await new Promise<void>((done) => bench.server.listen(localPort, "127.0.0.1", done));
  try {
    const call = (method: string, path: string, json: unknown) =>
      new Promise<Json>((done, fail) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: localPort,
            method,
            path: "/api/v1" + path,
            headers: { Host: `127.0.0.1:${localPort}`, Origin: `http://127.0.0.1:${localPort}`, "Content-Type": "application/json", Cookie: `test_bench_session=${bench.token}` },
            agent: false,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () => done({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }));
          },
        );
        req.on("error", fail);
        req.end(Buffer.from(JSON.stringify(json)));
      });
    const projectId = (await call("POST", "/projects", { name: "Local" })).json.id;
    const caseId = createCase(local, projectId, { key: "L01", title: "Local" }).id;
    const cycleId = createCycle(local, projectId, { name: "Local", caseIds: [caseId] }).id;
    const nobody = await call("POST", `/cycles/${cycleId}/results`, { results: [{ caseId, status: "passed", executedBy: "alice" }] });
    assert.deepEqual([nobody.status, nobody.json.saved[0].executedBy, nobody.json.saved[0].executedByName], [200, null, null]);
    assert.equal((await call("PUT", "/tester", { name: "Alice B" })).status, 200);
    const named = await call("POST", `/cycles/${cycleId}/results`, { results: [{ caseId, status: "failed", defectKey: "BUG-1" }] });
    assert.deepEqual([named.json.saved[0].executedBy, named.json.saved[0].executedByName], ["Alice B", "Alice B"]);
    assert.deepEqual(listDefects(local, projectId).map((defect) => defect.key), ["BUG-1"], "local mode links without any check");
  } finally {
    await new Promise((done) => bench.server.close(done));
    await runs.stop();
    local.close();
  }
});

test("report data for an external account: the testers list says withheld, no names and no false not recorded; cycle tester empty", () => {
  const external = buildReportData(db, { projectId: project, kind: "cycle", cycleId: cycle, external: true });
  assert.equal(external.cycle!.tester, "");
  assert.deepEqual(external.manual!.testers.map((tester) => tester.name), ["withheld"]);
  assert.equal(external.manual!.testers[0]!.executed, external.cycle!.items.filter((item) => item.status !== "untested").length);
  const internal = buildReportData(db, { projectId: project, kind: "cycle", cycleId: cycle });
  assert.equal(internal.cycle!.tester, "Lena Lead");
  assert.ok(!internal.manual!.testers.some((tester) => tester.name === "withheld"));
  assert.ok(internal.manual!.testers.some((tester) => tester.name === "noname"));
});
