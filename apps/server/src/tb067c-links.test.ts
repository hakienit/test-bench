// TB-067 slice c, acceptance tests over HTTP for the server half of criteria 39, 43, 45, 46 and 47: linking a case to a
// requirement is one PATCH per case (there is no PUT /cases/:id), and requirement text stays an internal read.
// Everything here is already true on main; these tests pin the contract the new requirement screens rely on.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { useTestDeadline } from "@test-bench/cases";
import { bootstrapAdmin, createRole, type Db, openDb, prepareDataDir, setMember } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

useTestDeadline();

const PASSWORD = "temporary password 1";
const CANARY = "ZEBRA-CANARY-7731";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

interface Env {
  hosted: boolean;
  db: Db;
  close: () => Promise<void>;
  send: (method: string, path: string, who: string | null, json?: unknown, binary?: Buffer) => Promise<{ status: number; json: Json; text: string }>;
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

async function boot(hosted: boolean): Promise<Env> {
  const base = await mkdtemp(join(tmpdir(), hosted ? "tb-067c-hosted-" : "tb-067c-local-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  const db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dataDir), dataDir, version: "test", port, ...(hosted ? { publicOrigin: "https://bench.example.test" } : {}) });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  const cookies: Record<string, string> = {};
  const raw = (method: string, path: string, headers: Record<string, string>, body?: Buffer) =>
    new Promise<{ status: number; cookie: string; text: string }>((done, fail) => {
      // agent: false, as idle keep-alive sockets close after 5 s and a slow seed would reuse a dead one.
      const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers: { Host: `127.0.0.1:${port}`, ...headers }, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => done({ status: res.statusCode ?? 0, cookie: String(res.headers["set-cookie"] ?? "").split(";")[0]!, text: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", fail);
      req.end(body);
    });
  const send: Env["send"] = async (method, path, who, json, binary) => {
    const headers: Record<string, string> = {
      ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
      ...(binary ? { "Content-Type": "application/octet-stream" } : json !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(hosted ? (who ? { Cookie: cookies[who]! } : {}) : { Cookie: `test_bench_session=${bench.token}` }),
    };
    const res = await raw(method, path, headers, binary ?? (json === undefined ? undefined : Buffer.from(JSON.stringify(json))));
    let parsed: unknown = null;
    try {
      parsed = res.text ? JSON.parse(res.text) : null;
    } catch {
      parsed = null;
    }
    return { status: res.status, json: parsed, text: res.text };
  };
  const login = async (username: string) => (await raw("POST", "/auth/login", { Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json" }, Buffer.from(JSON.stringify({ username, password: PASSWORD })))).cookie;
  if (hosted) {
    bootstrapAdmin(db, "admin", PASSWORD);
    db.exec("UPDATE users SET must_change_password = 0");
    cookies.admin = await login("admin");
    const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    for (const body of [
      { username: "alice", password: PASSWORD },
      { username: "viewer", password: PASSWORD },
      { username: "custom", password: PASSWORD },
      { username: "outsider", password: PASSWORD },
      { username: "client", password: PASSWORD, kind: "external", expiresAt: week },
    ])
      assert.equal((await send("POST", "/users", "admin", body)).status, 201, body.username);
    db.exec("UPDATE users SET must_change_password = 0");
    for (const username of ["alice", "viewer", "custom", "outsider", "client"]) cookies[username] = await login(username);
  }
  return {
    hosted,
    db,
    send,
    close: async () => {
      await new Promise((done) => bench.server.close(done));
      await runs.stop();
      db.close();
      await rm(base, { recursive: true, force: true });
    },
  };
}

let hosted: Env;
let local: Env;
let counter = 0;

before(async () => {
  hosted = await boot(true);
  local = await boot(false);
}, { timeout: 60_000 });
after(async () => {
  await hosted.close();
  await local.close();
});

const who = (env: Env) => (env.hosted ? "alice" : null);
const step = { action: "Open the page", expected: "It loads" };

/** A fresh project; hosted members are alice (Member), viewer, custom (no cases.write) and client (external Viewer). */
async function project(env: Env): Promise<string> {
  const created = await env.send("POST", "/projects", env.hosted ? "admin" : null, { name: "Links " + ++counter + Math.random().toString(36).slice(2, 6), ...(env.hosted ? { lead: "admin" } : {}) });
  assert.equal(created.status, 201, created.text);
  const id = created.json.id as string;
  if (env.hosted) {
    const readOnly = createRole(env.db, { name: "Reader " + counter + Math.random().toString(36).slice(2, 6), permissions: ["manual.execute"] }).id;
    for (const [username, roleId] of [["alice", "member"], ["viewer", "viewer"], ["custom", readOnly], ["client", "viewer"]] as const) setMember(env.db, id, { username, roleId });
  }
  return id;
}

async function requirement(env: Env, pid: string, key: string): Promise<string> {
  const made = await env.send("POST", `/projects/${pid}/requirements`, who(env), { key, title: "Title of " + key });
  assert.equal(made.status, 201, made.text);
  return made.json.id;
}

async function makeCase(env: Env, pid: string, key: string, requirementKeys: string[] = []): Promise<Json> {
  const made = await env.send("POST", `/projects/${pid}/cases`, who(env), { key, title: "Case " + key, steps: [step], requirementKeys });
  assert.equal(made.status, 201, made.text);
  return made.json;
}

test("AC45: linking two cases to a requirement is one PATCH each, keeps their other links, and each case gets a new version", async () => {
  const pid = await project(local);
  await requirement(local, pid, "FR-1");
  await requirement(local, pid, "FR-2");
  const a = await makeCase(local, pid, "LNK-A");
  const b = await makeCase(local, pid, "LNK-B", ["FR-2"]);
  assert.deepEqual([a.version, b.version], [1, 1]);
  for (const item of [a, b]) {
    const patched = await local.send("PATCH", `/cases/${item.id}`, null, { requirementKeys: [...item.requirementKeys, "FR-1"] });
    assert.equal(patched.status, 200, patched.text);
    assert.equal(patched.json.version, 2, item.key + " has a new version");
  }
  const after = (await local.send("GET", `/cases/${b.id}`, null)).json;
  assert.deepEqual([...after.requirementKeys].sort(), ["FR-1", "FR-2"], "the link it had stays");
  assert.deepEqual((await local.send("GET", `/cases/${a.id}`, null)).json.requirementKeys, ["FR-1"]);
  for (const item of [a, b]) assert.equal((await local.send("GET", `/cases/${item.id}/versions`, null)).json.length, 2, item.key + " has two versions");
  const matrix = (await local.send("GET", `/projects/${pid}/traceability`, null)).json;
  const fr1 = matrix.requirements.find((entry: { key: string }) => entry.key === "FR-1");
  assert.deepEqual(fr1.cases.map((entry: { key: string }) => entry.key).sort(), ["LNK-A", "LNK-B"]);
});

test("AC39: a key that is not a requirement of the project is refused 400 unknown-requirement on requirementKeys, on create and on PATCH, and the case is unchanged", async () => {
  const pid = await project(local);
  await requirement(local, pid, "FR-1");
  const kept = await makeCase(local, pid, "GONE-1", ["FR-1"]);
  const create = await local.send("POST", `/projects/${pid}/cases`, null, { key: "GONE-2", title: "x", requirementKeys: ["FR-1", "NOPE-9"] });
  assert.deepEqual([create.status, create.json.error, create.json.field], [400, "unknown-requirement", "requirementKeys"]);
  const patch = await local.send("PATCH", `/cases/${kept.id}`, null, { requirementKeys: ["FR-1", "NOPE-9"] });
  assert.deepEqual([patch.status, patch.json.error, patch.json.field], [400, "unknown-requirement", "requirementKeys"]);
  const read = (await local.send("GET", `/cases/${kept.id}`, null)).json;
  assert.deepEqual([read.version, read.requirementKeys], [1, ["FR-1"]]);
  assert.equal((await local.send("GET", `/projects/${pid}/cases?search=GONE-2`, null)).json.length, 0, "nothing was created");
});

test("AC47: a Viewer, a role without cases.write and an external account get 403 on PATCH of requirementKeys and nothing changes; a stranger gets 404; a Member succeeds", async () => {
  const pid = await project(hosted);
  await requirement(hosted, pid, "FR-1");
  const item = await makeCase(hosted, pid, "ACL-1");
  for (const name of ["viewer", "custom", "client"]) {
    const reply = await hosted.send("PATCH", `/cases/${item.id}`, name, { requirementKeys: ["FR-1"] });
    assert.deepEqual([name, reply.status, reply.json.error], [name, 403, "forbidden"]);
  }
  const stranger = await hosted.send("PATCH", `/cases/${item.id}`, "outsider", { requirementKeys: ["FR-1"] });
  assert.deepEqual([stranger.status, stranger.json.error], [404, "not-found"]);
  const nobody = await hosted.send("PATCH", `/cases/${item.id}`, null, { requirementKeys: ["FR-1"] });
  assert.deepEqual([nobody.status, nobody.json.error], [401, "login-required"]);
  const unchanged = (await hosted.send("GET", `/cases/${item.id}`, "alice")).json;
  assert.deepEqual([unchanged.version, unchanged.requirementKeys], [1, []], "no refused call changed the case");
  const ok = await hosted.send("PATCH", `/cases/${item.id}`, "alice", { requirementKeys: ["FR-1"] });
  assert.deepEqual([ok.status, ok.json.version, ok.json.requirementKeys], [200, 2, ["FR-1"]]);
});

test("AC43 and AC46 (server half): requirement text is an internal read; a Viewer reads it, an external account gets 403 and no text anywhere the Requirements tab reads", async () => {
  const pid = await project(hosted);
  const upload = Buffer.from(`# Coupons\n\nThe minimum order for a coupon is 20.00. ${CANARY}\n`);
  const made = await uploadDocument(hosted, pid, upload);
  const [row] = made;
  assert.ok(row, "the document made a requirement");
  const viewer = await hosted.send("GET", `/requirements/${row.id}`, "viewer");
  assert.equal(viewer.status, 200, "a Viewer reads the text: it has no create right and needs none");
  assert.ok(viewer.text.includes(CANARY));
  const external = await hosted.send("GET", `/requirements/${row.id}`, "client");
  assert.deepEqual([external.status, external.json.error], [403, "forbidden"]);
  assert.ok(!external.text.includes(CANARY));
  const reads = [await hosted.send("GET", `/projects/${pid}/requirements`, "client"), await hosted.send("GET", `/projects/${pid}/traceability`, "client")];
  for (const reply of reads) {
    assert.ok(!reply.text.includes(CANARY), "no requirement text in a body the external account can read");
  }
  const list = reads[0]!;
  assert.equal(list.status, 200);
  for (const entry of list.json) assert.deepEqual([entry.source, entry.anchor, entry.textLength], ["", "", 0]);
  assert.ok(list.json.every((entry: { key: string; title: string }) => entry.key && entry.title), "key and title stay");
});

/** Loads a document through the real intake routes (as a Member) and returns the requirements it made. */
async function uploadDocument(env: Env, pid: string, bytes: Buffer): Promise<Array<{ id: string }>> {
  const name = `frd-${++counter}-${Math.random().toString(36).slice(2, 6)}.md`;
  const preview = await env.send("POST", `/projects/${pid}/documents/extract?name=${encodeURIComponent(name)}`, "alice", undefined, bytes);
  assert.equal(preview.status, 200, preview.text);
  const done = await env.send("POST", `/projects/${pid}/documents/previews/${preview.json.previewId}/confirm`, "alice", {});
  assert.equal(done.status, 200, done.text);
  const list = await env.send("GET", `/projects/${pid}/requirements`, "alice");
  return list.json.filter((entry: { documentId: string | null }) => entry.documentId === done.json.document.id);
}
