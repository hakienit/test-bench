// TB-067 slice e, acceptance tests over HTTP for the server half of criteria 83 and 84: the search answers a "requirements"
// group for internal accounts only (none for an external account), and each error hit carries the run's creation time.
// Hosted and local servers are booted as in tb067c-links.test.ts; results are seeded with core's `ingestResults`.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { useTestDeadline } from "@test-bench/cases";
import { bootstrapAdmin, type Db, ingestResults, openDb, prepareDataDir, setMember } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

useTestDeadline();

const PASSWORD = "temporary password 1";
const CANARY = "ZEBRA-CANARY-9054";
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
  const base = await mkdtemp(join(tmpdir(), hosted ? "tb-067e-hosted-" : "tb-067e-local-"));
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
      { username: "outsider", password: PASSWORD },
      { username: "client", password: PASSWORD, kind: "external", expiresAt: week },
    ])
      assert.equal((await send("POST", "/users", "admin", body)).status, 201, body.username);
    db.exec("UPDATE users SET must_change_password = 0");
    for (const username of ["alice", "viewer", "outsider", "client"]) cookies[username] = await login(username);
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

/** A fresh project; hosted members are alice (Member), viewer and client (external Viewer); outsider is no member. */
async function project(env: Env): Promise<string> {
  const created = await env.send("POST", "/projects", env.hosted ? "admin" : null, { name: "Search " + ++counter + Math.random().toString(36).slice(2, 6), ...(env.hosted ? { lead: "admin" } : {}) });
  assert.equal(created.status, 201, created.text);
  const id = created.json.id as string;
  if (env.hosted) for (const [username, roleId] of [["alice", "member"], ["viewer", "viewer"], ["client", "viewer"]] as const) setMember(env.db, id, { username, roleId });
  return id;
}

async function requirement(env: Env, pid: string, key: string, title: string): Promise<string> {
  const made = await env.send("POST", `/projects/${pid}/requirements`, who(env), { key, title });
  assert.equal(made.status, 201, made.text);
  return made.json.id;
}

const search = async (env: Env, pid: string, q: string, name: string | null) => {
  const reply = await env.send("GET", `/projects/${pid}/search?q=${encodeURIComponent(q)}`, name);
  assert.equal(reply.status, 200, reply.text);
  return reply.json;
};

test("AC83: FR-2 or 'coupon' finds the requirement as { id, key, title } in a requirements group, in local mode and for a hosted Member and Viewer", async () => {
  for (const [env, names] of [[local, [null]], [hosted, ["alice", "viewer"]]] as const) {
    const pid = await project(env);
    const id = await requirement(env, pid, "FR-2", "Coupons");
    await requirement(env, pid, "FR-9", "Shipping rates");
    for (const name of names)
      for (const q of ["FR-2", "coupon", "COUPON", "fr-2"]) {
        const found = await search(env, pid, q, name);
        assert.deepEqual(found.requirements, [{ id, key: "FR-2", title: "Coupons" }], `${env.hosted ? "hosted" : "local"} ${name ?? "local"} ${q}`);
      }
  }
});

test("AC83: an external account gets an empty requirements group for the same query, while cases and runs still answer", async () => {
  const pid = await project(hosted);
  await requirement(hosted, pid, "FR-2", "Coupons");
  const made = await hosted.send("POST", `/projects/${pid}/cases`, "alice", { key: "COUPON-1", title: "Coupon is applied", steps: [step] });
  assert.equal(made.status, 201, made.text);
  ingestResults(hosted.db, pid, { label: "Coupon nightly", results: [] });
  const internal = await search(hosted, pid, "coupon", "viewer");
  assert.equal(internal.requirements.length, 1);
  const external = await search(hosted, pid, "coupon", "client");
  assert.deepEqual(external.requirements, [], "external accounts never see requirement titles");
  assert.deepEqual(external.cases.map((entry: { key: string }) => entry.key), ["COUPON-1"], "the cases group is unchanged for them");
  assert.deepEqual(external.runs.map((entry: { label: string }) => entry.label), ["Coupon nightly"], "so is the runs group");
  const byKey = await hosted.send("GET", `/projects/${pid}/search?q=FR-2`, "client");
  assert.equal(byKey.status, 200);
  assert.deepEqual(byKey.json.requirements, []);
  assert.ok(!byKey.text.includes("Coupons"), "the title is nowhere in the external body");
});

test("AC83: the group lists at most 6 requirements ordered by key, matches the title, and a query under 2 characters answers an empty group", async () => {
  const pid = await project(local);
  for (let index = 1; index <= 8; index++) await requirement(local, pid, "NUM-" + index, "Number " + index);
  await requirement(local, pid, "ZZ-1", "Contains NUM-3 in its title");
  const keys = (await search(local, pid, "NUM-", null)).requirements.map((entry: { key: string }) => entry.key);
  assert.deepEqual(keys, ["NUM-1", "NUM-2", "NUM-3", "NUM-4", "NUM-5", "NUM-6"], "six, by key");
  const byTitle = (await search(local, pid, "its title", null)).requirements.map((entry: { key: string }) => entry.key);
  assert.deepEqual(byTitle, ["ZZ-1"], "a title match counts");
  const short = await search(local, pid, "N", null);
  assert.deepEqual([short.cases, short.runs, short.errors, short.requirements], [[], [], [], []]);
  assert.deepEqual((await search(local, pid, "   ", null)).requirements, []);
});

test("AC83: % and _ in the query are literal, not wildcards", async () => {
  const pid = await project(local);
  await requirement(local, pid, "AB-1", "Alpha");
  await requirement(local, pid, "A_1", "Under score");
  assert.deepEqual((await search(local, pid, "%%", null)).requirements, []);
  assert.deepEqual((await search(local, pid, "A_", null)).requirements.map((entry: { key: string }) => entry.key), ["A_1"], "_ is not 'any one character' (AB-1 would match)");
});

test("AC83: requirement text is not searched and never returned; another project's requirements are not found", async () => {
  const pid = await project(hosted);
  const other = await project(hosted);
  const name = `frd-${++counter}.md`;
  const preview = await hosted.send("POST", `/projects/${pid}/documents/extract?name=${encodeURIComponent(name)}`, "alice", undefined, Buffer.from(`# Limits\n\nThe order limit is 20.00. ${CANARY}\n`));
  assert.equal(preview.status, 200, preview.text);
  const done = await hosted.send("POST", `/projects/${pid}/documents/previews/${preview.json.previewId}/confirm`, "alice", {});
  assert.equal(done.status, 200, done.text);
  await requirement(hosted, other, "OTHER-1", "Elsewhere");
  const byText = await search(hosted, pid, CANARY, "viewer");
  assert.deepEqual(byText.requirements, [], "the search reads key and title, not the text");
  assert.ok(!JSON.stringify(await search(hosted, pid, "limit", "viewer")).includes(CANARY));
  assert.deepEqual((await search(hosted, pid, "OTHER", "viewer")).requirements, [], "not from another project");
});

test("AC83: a stranger to the project gets 404 and no requirement data", async () => {
  const pid = await project(hosted);
  await requirement(hosted, pid, "FR-2", "Coupons");
  const reply = await hosted.send("GET", `/projects/${pid}/search?q=FR-2`, "outsider");
  assert.deepEqual([reply.status, reply.json.error], [404, "not-found"]);
  assert.ok(!reply.text.includes("Coupons"));
  const nobody = await hosted.send("GET", `/projects/${pid}/search?q=FR-2`, null);
  assert.deepEqual([nobody.status, nobody.json.error], [401, "login-required"]);
});

test("AC84: two failing results with the same message give two error hits, each with its case, run and the run's creation time", async () => {
  for (const [env, name] of [[local, null], [hosted, "viewer"], [hosted, "client"]] as const) {
    const pid = await project(env);
    const message = "Timeout 5000ms waiting for #pay-" + ++counter;
    const result = (caseId: string) => ({ caseId, title: caseId + " fails", file: null, status: "failed" as const, durationMs: 5, retries: 0, flaky: false, errorCode: null, message });
    const first = ingestResults(env.db, pid, { label: "First", results: [result("UI02")] });
    const second = ingestResults(env.db, pid, { label: "Second", results: [result("UI03")] });
    const found = await search(env, pid, message, name);
    assert.equal(found.errors.length, 2, String(name));
    for (const [caseId, run] of [["UI02", first], ["UI03", second]] as const) {
      const hit = found.errors.find((entry: { caseId: string }) => entry.caseId === caseId);
      assert.ok(hit, caseId);
      assert.equal(hit.runId, run.id);
      assert.equal(hit.message, message);
      assert.equal(hit.createdAt, run.createdAt, "the run's created_at, as the runs group reports it");
      assert.equal(new Date(hit.createdAt).toISOString(), hit.createdAt, "an ISO time");
    }
  }
});

test("AC84: passed results and other projects' runs are not error hits", async () => {
  const pid = await project(local);
  const other = await project(local);
  const message = "Unique failure text " + ++counter;
  const make = (status: "passed" | "failed") => ({ caseId: "T1", title: "T1", file: null, status, durationMs: 1, retries: 0, flaky: false, errorCode: null, message });
  ingestResults(local.db, pid, { label: "Green", results: [make("passed")] });
  ingestResults(local.db, other, { label: "Elsewhere", results: [make("failed")] });
  assert.deepEqual((await search(local, pid, message, null)).errors, []);
});
