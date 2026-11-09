// TB-051d (ADR 0033): add, remove and assign items of an open cycle. Hosted: permissions, refusals, assignee validation and
// the names external accounts never see. Local: add and drafts work, the assignee route answers 404.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { addArtifact, bootstrapAdmin, createCase, createCycle, type Db, listAudit, openDb, prepareDataDir, recordResults, setMember } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const PASSWORD = "temporary password 1";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

interface Instance {
  db: Db;
  port: number;
  server: Server;
  runs: RunManager;
  token: string;
  base: string;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

async function start(prefix: string, publicOrigin?: string): Promise<Instance> {
  const base = await mkdtemp(join(tmpdir(), prefix));
  const dir = await prepareDataDir(join(base, "data"));
  const db = openDb(dir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dir);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dir), dataDir: dir, version: "test", port, publicOrigin });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  return { db, port, server: bench.server, runs, token: bench.token, base };
}

async function stop(instance: Instance) {
  await new Promise((done) => instance.server.close(done));
  await instance.runs.stop();
  instance.db.close();
  await rm(instance.base, { recursive: true, force: true });
}

function send(instance: Instance, method: string, path: string, cookie: string | null, json?: unknown): Promise<{ status: number; json: Json; cookie: string }> {
  const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${instance.port}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${instance.port}` } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
    ...(cookie ? { Cookie: cookie } : {}),
  };
  return new Promise((done, fail) => {
    const req = httpRequest({ host: "127.0.0.1", port: instance.port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        done({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null, cookie: String(res.headers["set-cookie"] ?? "").split(";")[0]! });
      });
    });
    req.on("error", fail);
    req.end(body);
  });
}

let hosted: Instance;
let project: string;
const cookies: Record<string, string> = {};
const hostedSend = (method: string, path: string, who: string | null, json?: unknown) => send(hosted, method, path, who ? cookies[who]! : null, json);

before(async () => {
  hosted = await start("tb-cycle-scope-hosted-", "https://bench.example.test");
  bootstrapAdmin(hosted.db, "admin", PASSWORD);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  cookies.admin = (await send(hosted, "POST", "/auth/login", null, { username: "admin", password: PASSWORD })).cookie;
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const body of [
    { username: "tess", name: "Tess T", password: PASSWORD },
    { username: "tom", password: PASSWORD },
    { username: "vera", password: PASSWORD },
    { username: "client", password: PASSWORD, kind: "external", expiresAt: week },
    { username: "outsider", password: PASSWORD },
    { username: "off", password: PASSWORD },
  ])
    assert.equal((await hostedSend("POST", "/users", "admin", body)).status, 201, body.username);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  project = (await hostedSend("POST", "/projects", "admin", { name: "Scope", lead: "admin" })).json.id;
  for (const [username, roleId] of [["tess", "member"], ["tom", "member"], ["vera", "viewer"], ["client", "viewer"], ["off", "member"]] as const) setMember(hosted.db, project, { username, roleId });
  hosted.db.exec("UPDATE users SET disabled = 1 WHERE username = 'off'");
  for (const username of ["tess", "tom", "vera", "client", "outsider"]) cookies[username] = (await send(hosted, "POST", "/auth/login", null, { username, password: PASSWORD })).cookie;
});

after(async () => {
  await stop(hosted);
});

const cases = (prefix: string, count: number, status = "ready") => Array.from({ length: count }, (_, n) => createCase(hosted.db, project, { key: `${prefix}-${n + 1}`, title: `${prefix} ${n + 1}`, status }).id);

test("hosted add: Member 200 with counts, Viewer 403, external 403, non-member 404, no session 401", async () => {
  const [a, b, c] = cases("ADD", 3);
  const cycle = createCycle(hosted.db, project, { name: "Add", caseIds: [a!] }).id;
  const path = `/cycles/${cycle}/items`;
  assert.equal((await hostedSend("POST", path, null, { caseIds: [b] })).status, 401);
  assert.equal((await hostedSend("POST", path, "vera", { caseIds: [b] })).status, 403);
  assert.equal((await hostedSend("POST", path, "client", { caseIds: [b] })).status, 403);
  assert.equal((await hostedSend("POST", path, "outsider", { caseIds: [b] })).status, 404);
  const added = await hostedSend("POST", path, "tess", { caseIds: [b, a, c] });
  assert.equal(added.status, 200);
  assert.deepEqual([added.json.added, added.json.skipped, added.json.cycle.counts.untested], [2, 1, 3]);
  const bad = await hostedSend("POST", path, "tess", { caseIds: [] });
  assert.deepEqual([bad.status, bad.json], [400, { error: "invalid", field: "caseIds" }]);
  const [dead] = cases("DEAD", 1, "deprecated");
  assert.deepEqual((await hostedSend("POST", path, "tess", { caseIds: [dead] })).json, { error: "case-deprecated", field: "caseIds" });
  assert.equal((await hostedSend("POST", `/cycles/${cycle}/close`, "tess")).status, 200);
  assert.deepEqual((await hostedSend("POST", path, "tess", { caseIds: [b] })).json, { error: "cycle-closed", field: "cycle" });
  assert.ok(listAudit(hosted.db, 50).some((entry) => entry.action === "cycle.items-add" && entry.detail.added === 2 && entry.detail.skipped === 1));
});

test("hosted remove: an unrun item goes (204); a result, history or evidence answers 409 has-result and stays; refusals", async () => {
  const [a, b, c, d] = cases("REM", 4);
  const cycle = createCycle(hosted.db, project, { name: "Remove", caseIds: [a!, b!, c!, d!] }).id;
  const path = (caseId: string) => `/cycles/${cycle}/items/${caseId}`;
  recordResults(hosted.db, cycle, [{ caseId: a!, status: "passed" }, { caseId: b!, status: "failed" }]);
  recordResults(hosted.db, cycle, [{ caseId: b!, status: "untested" }]);
  addArtifact(hosted.db, { projectId: project, source: "manual", kind: "file", cycleId: cycle, caseId: c!, name: "x.txt", type: "text/plain; charset=utf-8", size: 1, path: "evidence/cycles/x/x.txt" });
  assert.equal((await hostedSend("DELETE", path(d!), null)).status, 401);
  assert.equal((await hostedSend("DELETE", path(d!), "vera")).status, 403);
  assert.equal((await hostedSend("DELETE", path(d!), "client")).status, 403);
  assert.equal((await hostedSend("DELETE", path(d!), "outsider")).status, 404);
  for (const caseId of [a!, b!, c!]) assert.deepEqual((await hostedSend("DELETE", path(caseId), "tess")).json, { error: "has-result" }, caseId);
  assert.equal((await hostedSend("DELETE", path(d!), "tess")).status, 204);
  assert.equal((await hostedSend("DELETE", path(d!), "tess")).status, 404, "gone");
  assert.equal((await hostedSend("GET", `/cycles/${cycle}`, "tess")).json.items.length, 3, "no result or file lost");
  assert.equal((await hostedSend("GET", `/cycles/${cycle}/items/${c}/artifacts`, "tess")).json.items.length, 1);
  await hostedSend("POST", `/cycles/${cycle}/close`, "tess");
  assert.deepEqual((await hostedSend("DELETE", path(c!), "tess")).json, { error: "cycle-closed", field: "cycle" });
});

test("hosted assign: validated against the account, shown to members, null for external accounts, a save keeps it", async () => {
  const [a, b] = cases("ASG", 2);
  const cycle = createCycle(hosted.db, project, { name: "Assign", caseIds: [a!, b!] }).id;
  const path = `/cycles/${cycle}/assignee`;
  assert.equal((await hostedSend("PUT", path, null, { caseIds: [a], assignee: "tom" })).status, 401);
  assert.equal((await hostedSend("PUT", path, "vera", { caseIds: [a], assignee: "tom" })).status, 403);
  assert.equal((await hostedSend("PUT", path, "client", { caseIds: [a], assignee: "tom" })).status, 403);
  assert.equal((await hostedSend("PUT", path, "outsider", { caseIds: [a], assignee: "tom" })).status, 404);
  // Viewer, external, disabled, not a member and unknown accounts cannot be assigned; nothing is stored.
  for (const assignee of ["vera", "client", "off", "outsider", "nobody", undefined])
    assert.deepEqual((await hostedSend("PUT", path, "tess", { caseIds: [a], assignee })).json, { error: "invalid-assignee", field: "assignee" }, String(assignee));
  assert.deepEqual((await hostedSend("PUT", path, "tess", { caseIds: [a, "00000000-0000-4000-8000-000000000000"], assignee: "tom" })).json, { error: "not-in-cycle", field: "caseIds" });
  assert.ok((await hostedSend("GET", `/cycles/${cycle}`, "tess")).json.items.every((item: Json) => item.assignee === null));

  const done = await hostedSend("PUT", path, "tess", { caseIds: [a, b], assignee: "tom" });
  assert.deepEqual([done.status, done.json.assigned, done.json.cycle.id], [200, 2, cycle]);
  assert.equal((await hostedSend("PUT", path, "tess", { caseIds: [b], assignee: "admin" })).status, 200, "admins can be assigned");
  const seen = (await hostedSend("GET", `/cycles/${cycle}`, "vera")).json.items.map((item: Json) => item.assignee);
  assert.deepEqual(seen, [{ username: "tom", name: "tom" }, { username: "admin", name: "Administrator" }]);
  assert.deepEqual((await hostedSend("GET", `/cycles/${cycle}/items/${a}`, "vera")).json.assignee, { username: "tom", name: "tom" });
  // External accounts see no names: not on the list, not on the item.
  assert.ok((await hostedSend("GET", `/cycles/${cycle}`, "client")).json.items.every((item: Json) => item.assignee === null));
  assert.equal((await hostedSend("GET", `/cycles/${cycle}/items/${a}`, "client")).json.assignee, null);
  // Saving a result by someone else neither needs nor changes the assignee (a hint, not a lock).
  assert.equal((await hostedSend("POST", `/cycles/${cycle}/results`, "tess", { results: [{ caseId: a, status: "passed" }] })).status, 200);
  assert.equal((await hostedSend("GET", `/cycles/${cycle}/items/${a}`, "tess")).json.assignee.username, "tom");
  assert.equal((await hostedSend("PUT", path, "tess", { caseIds: [a, b], assignee: null })).json.assigned, 2);
  assert.ok((await hostedSend("GET", `/cycles/${cycle}`, "tess")).json.items.every((item: Json) => item.assignee === null));
  assert.ok(listAudit(hosted.db, 50).some((entry) => entry.action === "cycle.assign" && entry.detail.assignee === "tom" && entry.detail.assigned === 2));
  await hostedSend("POST", `/cycles/${cycle}/close`, "tess");
  assert.deepEqual((await hostedSend("PUT", path, "tess", { caseIds: [a], assignee: "tom" })).json, { error: "cycle-closed", field: "cycle" });
});

test("hosted new cycle: drafts left out unless includeDrafts, deprecated never", async () => {
  const [ready] = cases("DRF", 1);
  const [draft] = cases("DRF-D", 1, "draft");
  const keys = async (body: Json) => {
    const made = await hostedSend("POST", `/projects/${project}/cycles`, "tess", { name: "Drafts " + Math.random(), filter: { search: "DRF" }, ...body });
    assert.equal(made.status, 201);
    return (await hostedSend("GET", `/cycles/${made.json.id}`, "tess")).json.items.map((item: Json) => item.caseId).sort();
  };
  assert.deepEqual(await keys({}), [ready].sort());
  assert.deepEqual(await keys({ includeDrafts: true }), [ready, draft].sort());
  assert.deepEqual((await hostedSend("POST", `/projects/${project}/cycles`, "tess", { name: "Bad", includeDrafts: "yes" })).json, { error: "invalid", field: "includeDrafts" });
});

test("local: add and drafts work as before, the assignee route answers 404 and items carry no assignee", async () => {
  const local = await start("tb-cycle-scope-local-");
  try {
    const cookie = `test_bench_session=${local.token}`;
    const go = (method: string, path: string, json?: unknown) => send(local, method, path, cookie, json);
    const made = (await go("POST", "/projects", { name: "Local" })).json.id;
    const one = (await go("POST", `/projects/${made}/cases`, { key: "LOC-1", title: "One" })).json.id;
    const two = (await go("POST", `/projects/${made}/cases`, { key: "LOC-2", title: "Two" })).json.id;
    const draft = (await go("POST", `/projects/${made}/cases`, { key: "LOC-3", title: "Draft", status: "draft" })).json.id;
    const mk = await go("POST", `/projects/${made}/cycles`, { name: "Run" });
    const cycle = mk.json.id;
    assert.deepEqual((await go("GET", `/cycles/${cycle}`)).json.items.map((item: Json) => item.caseId).sort(), [one, two].sort());
    const added = await go("POST", `/cycles/${cycle}/items`, { caseIds: [draft, one] });
    assert.deepEqual([added.status, added.json.added, added.json.skipped], [200, 1, 1]);
    const items = (await go("GET", `/cycles/${cycle}`)).json.items;
    assert.equal(items.length, 3);
    assert.ok(items.every((item: Json) => item.assignee === null));
    assert.deepEqual((await go("PUT", `/cycles/${cycle}/assignee`, { caseIds: [one], assignee: "tess" })).status, 404);
    assert.equal((await go("DELETE", `/cycles/${cycle}/items/${draft}`)).status, 204);
    assert.deepEqual((await go("DELETE", `/cycles/${cycle}/items/${draft}`)).status, 404);
  } finally {
    await stop(local);
  }
});
