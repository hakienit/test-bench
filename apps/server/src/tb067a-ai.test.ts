// TB-067 slice a at the API: criterion 15 (only an admin verifies an AI provider; nobody else spawns the probe) and
// criteria 16-17 (the generation estimate carries a cost taken from the project's own finished generations).
// A hosted and a local server run here with their own data. The CLI is a fake tool-less `claude` (a node script that
// logs each start and prints the Claude JSON envelope), installed as the `claude-text` provider through
// `AgentManager.providerSource`: a log line is proof the probe ran. The probe's own checks (18) are in
// packages/agent/src/tb067a-probe.test.ts; the median helper has unit tests in generation-cost.test.ts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Provider } from "@test-bench/agent";
import { bootstrapAdmin, createDocument, createJob, createRole, type Db, listAudit, openDb, prepareDataDir, setMember, updateJob } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const PASSWORD = "temporary password 1";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** A tool-less Claude Code: logs one line per start, answers in words with a cost. */
const fakeSource = (dir: string) => `
import { appendFileSync, existsSync } from "node:fs";
process.stdin.resume();
const done = () =>
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.0195, structured_output: { report: "I have no tools." }, permission_denials: [] }));
process.stdin.on("end", () => {
  appendFileSync(${JSON.stringify(dir + "/calls.jsonl")}, JSON.stringify({ pid: process.pid }) + "\\n");
  // A test holds the probe in flight by creating this file, and lets it go by deleting it.
  const answer = () => (existsSync(${JSON.stringify(dir + "/hold")}) ? setTimeout(answer, 20) : done());
  answer();
});
`;

const claude = (path: string): Provider => ({
  id: "claude-text",
  label: "Claude Code, no tools",
  agent: "claude",
  capability: "text",
  isolation: "tool",
  available: true,
  version: "2.1.0-test",
  verified: false,
  detail: "",
  command: [process.execPath, path],
});

interface Env {
  db: Db;
  hosted: boolean;
  fakeDir: string;
  cookies: Record<string, string>;
  close: () => Promise<void>;
  send: (method: string, path: string, who: string | null, body?: { json?: unknown }) => Promise<{ status: number; json: Json }>;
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
  const base = await mkdtemp(join(tmpdir(), hosted ? "tb-067a-hosted-" : "tb-067a-local-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  const db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const agent = new AgentManager(db, vault, runs, dataDir);
  const fakeDir = join(base, "fake");
  await mkdir(fakeDir);
  const fakePath = join(fakeDir, "claude.mjs");
  await writeFile(fakePath, fakeSource(fakeDir));
  agent.providerSource = async () => [claude(fakePath)];
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent, dataDir, version: "test", port, ...(hosted ? { publicOrigin: "https://bench.example.test" } : {}) });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  const cookies: Record<string, string> = {};
  const raw = (method: string, path: string, headers: Record<string, string>, body?: Buffer) =>
    new Promise<{ status: number; type: string; cookie: string; bytes: Buffer }>((done, fail) => {
      // agent: false, as idle keep-alive sockets close after 5 s and a slow step would reuse a dead one.
      const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers: { Host: `127.0.0.1:${port}`, ...headers }, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => done({ status: res.statusCode ?? 0, type: String(res.headers["content-type"] ?? ""), cookie: String(res.headers["set-cookie"] ?? "").split(";")[0]!, bytes: Buffer.concat(chunks) }));
      });
      req.on("error", fail);
      req.end(body);
    });
  const send: Env["send"] = async (method, path, who, body = {}) => {
    const headers: Record<string, string> = {
      ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
      ...(body.json !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(hosted ? (who ? { Cookie: cookies[who]! } : {}) : { Cookie: `test_bench_session=${bench.token}` }),
    };
    const res = await raw(method, path, headers, body.json === undefined ? undefined : Buffer.from(JSON.stringify(body.json)));
    return { status: res.status, json: res.type.includes("json") ? JSON.parse(res.bytes.toString("utf8")) : null };
  };
  const login = async (username: string) => (await raw("POST", "/auth/login", { Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json" }, Buffer.from(JSON.stringify({ username, password: PASSWORD })))).cookie;
  if (hosted) {
    bootstrapAdmin(db, "admin", PASSWORD);
    db.exec("UPDATE users SET must_change_password = 0");
    cookies.admin = await login("admin");
    const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    for (const body of [
      { username: "alice", password: PASSWORD },
      { username: "lead", password: PASSWORD },
      { username: "viewer", password: PASSWORD },
      { username: "custom", password: PASSWORD },
      { username: "client", password: PASSWORD, kind: "external", expiresAt: week },
    ])
      assert.equal((await send("POST", "/users", "admin", { json: body })).status, 201, body.username);
    db.exec("UPDATE users SET must_change_password = 0");
    for (const username of ["alice", "lead", "viewer", "custom", "client"]) cookies[username] = await login(username);
  }
  return {
    db, hosted, fakeDir, cookies, send,
    close: async () => {
      await agent.stop(5000);
      await new Promise((done) => bench.server.close(done));
      await runs.stop();
      db.close();
      await rm(base, { recursive: true, force: true });
    },
  };
}

let hosted: Env;
let local: Env;
let customRole: string;
before(async () => {
  hosted = await boot(true);
  local = await boot(false);
  // Every AI permission a role can hold, and still not an admin.
  customRole = createRole(hosted.db, { name: "AI everything", permissions: ["ai.use", "ai.deliver", "cases.write", "settings.manage", "integrations.manage"] }).id;
});
after(async () => {
  await hosted.close();
  await local.close();
});

const calls = (env: Env) => {
  const path = join(env.fakeDir, "calls.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).length : 0;
};
/** Polls with its own deadline and a message naming what it waited for. */
async function until(what: string, read: () => boolean, ms = 20_000) {
  const end = Date.now() + ms;
  while (!read()) {
    if (Date.now() > end) throw new Error("timed out waiting for " + what);
    await new Promise((done) => setTimeout(done, 25));
  }
}
const verifyAudit = (env: Env) => listAudit(env.db, 500).filter((entry) => entry.action === "isolation.verify").length;
const as = (env: Env, user: string) => (env.hosted ? user : null);
const admin = (env: Env) => (env.hosted ? "admin" : null);

async function project(env: Env): Promise<string> {
  const created = await env.send("POST", "/projects", admin(env), { json: { name: "Cost " + Math.random().toString(36).slice(2, 8), ...(env.hosted ? { lead: "admin" } : {}) } });
  assert.equal(created.status, 201);
  const id = created.json.id as string;
  if (env.hosted)
    for (const [username, roleId] of [["alice", "member"], ["lead", "lead"], ["viewer", "viewer"], ["custom", customRole], ["client", "viewer"]] as const) setMember(env.db, id, { username, roleId });
  return id;
}

// ---------------------------------------------------------------- criterion 15

test("AC15: an admin verifies a provider: the probe runs once, the answer lists its checks and the audit records it", async () => {
  const before = calls(hosted);
  const audits = verifyAudit(hosted);
  const reply = await hosted.send("POST", "/agent/providers/claude-text/verify", "admin", { json: {} });
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  assert.equal(calls(hosted), before + 1, "the control: the fake CLI is spawned by an admin's verify");
  assert.equal(verifyAudit(hosted), audits + 1);
  // Criteria 9, 10 and 18 reach the screen through this answer.
  assert.equal(reply.json.passed, true, JSON.stringify(reply.json));
  assert.equal(reply.json.costUsd, 0.0195);
  assert.ok(reply.json.checks.some((check: Json) => check.name === "no tools are enabled, so there was nothing to refuse" && check.passed && check.informational), JSON.stringify(reply.json.checks));
  assert.ok(!reply.json.checks.some((check: Json) => check.name === "agent attempted every step"));
});

for (const user of ["lead", "alice", "viewer", "custom", "client"])
  test(`AC15: ${user === "lead" ? "a Lead" : user === "alice" ? "a Member" : user === "viewer" ? "a Viewer" : user === "custom" ? "a custom role with every AI permission" : "an external account"} cannot verify a provider: 403 forbidden and the probe never starts`, async () => {
    await project(hosted); // memberships exist, so the refusal is the account's, not a missing project
    const spawned = calls(hosted);
    const audits = verifyAudit(hosted);
    const reply = await hosted.send("POST", "/agent/providers/claude-text/verify", user, { json: {} });
    assert.equal(reply.status, 403, JSON.stringify(reply.json));
    assert.equal(reply.json.error, "forbidden");
    assert.equal(calls(hosted), spawned, "the fake CLI was not spawned");
    assert.equal(verifyAudit(hosted), audits, "nothing is recorded as verified");
  });

test("AC15: a second verify while one runs is refused 400 agent-busy and spawns nothing; a later one runs", async () => {
  const hold = join(hosted.fakeDir, "hold");
  await writeFile(hold, "held");
  const spawned = calls(hosted);
  const first = hosted.send("POST", "/agent/providers/claude-text/verify", "admin", { json: {} });
  try {
    await until("the first probe to start the fake CLI", () => calls(hosted) === spawned + 1);
    const second = await hosted.send("POST", "/agent/providers/claude-text/verify", "admin", { json: {} });
    assert.equal(second.status, 400, JSON.stringify(second.json));
    assert.equal(second.json.error, "agent-busy");
    assert.equal(second.json.field, "ai");
    assert.equal(calls(hosted), spawned + 1, "the refused verify started no agent");
  } finally {
    await rm(hold, { force: true });
  }
  assert.equal((await first).status, 200);
  assert.equal((await hosted.send("POST", "/agent/providers/claude-text/verify", "admin", { json: {} })).status, 200, "the guard is released afterwards");
  assert.equal(calls(hosted), spawned + 2);
});

test("AC15: without a session the answer is 401 login-required and the probe never starts", async () => {
  const spawned = calls(hosted);
  const reply = await hosted.send("POST", "/agent/providers/claude-text/verify", null, { json: {} });
  assert.equal(reply.status, 401, JSON.stringify(reply.json));
  assert.equal(reply.json.error, "login-required");
  assert.equal(calls(hosted), spawned);
});

test("AC15: local mode has no accounts and still verifies as before", async () => {
  const before = calls(local);
  const reply = await local.send("POST", "/agent/providers/claude-text/verify", null, { json: {} });
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  assert.equal(calls(local), before + 1);
});

// ---------------------------------------------------------------- criteria 16 and 17

const TEXT = "The account locks after five failed sign-in attempts.";
const TECHNIQUES = ["equivalence-partitioning", "boundary-values"];
let counter = 0;

/** A project with one document of `count` requirements, and the estimate body that selects them all. */
async function fixture(env: Env, count: number) {
  const pid = await project(env);
  const name = `doc-${++counter}.md`;
  const document = createDocument(env.db, pid, {
    name, format: "md", sha256: sha256(name), size: 100, prefix: "T",
    rows: Array.from({ length: count }, (_, index) => ({ key: `FR-${index + 1}`, title: "Title " + (index + 1), anchor: "§" + (index + 1), text: TEXT })),
  });
  const ids = (env.db.prepare("SELECT id FROM requirements WHERE document_id = ? ORDER BY key").all(document.id) as Array<{ id: string }>).map((row) => row.id);
  return { pid, body: { requirementIds: ids, techniques: TECHNIQUES } };
}

let stamp = 0;
interface Seeded {
  status?: string;
  cost: number;
  requirements?: number;
  scenario?: "cases-from-documents" | "cases-from-requirements";
  /** Minutes after a fixed start; a later job is newer. Defaults to the order of seeding. */
  minute?: number;
}
/** A job row as a finished generation leaves it: ids and counts only, its own cost, a created_at that orders it. */
function seed(env: Env, pid: string, job: Seeded) {
  const created = createJob(env.db, {
    projectId: pid,
    scenario: job.scenario ?? "cases-from-documents",
    title: "Cases from seed.md",
    provider: "claude-text",
    agent: "claude",
    input: { requirements: Array.from({ length: job.requirements ?? 1 }, (_, index) => ({ key: "FR-" + (index + 1), sha256: "x" })) },
  });
  updateJob(env.db, created.id, { status: (job.status ?? "review") as "review", costUsd: job.cost });
  const at = new Date(Date.UTC(2026, 0, 1, 0, job.minute ?? ++stamp)).toISOString();
  env.db.prepare("UPDATE agent_jobs SET created_at = ?, updated_at = ? WHERE id = ?").run(at, at, created.id);
}

const estimateOf = async (env: Env, user: string | null, f: { pid: string; body: Json }) => {
  const reply = await env.send("POST", `/projects/${f.pid}/generations/estimate`, user, { json: f.body });
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  return reply.json;
};

test("AC16: with no finished generation the cost is null and the count is 0; the rest of the estimate is as before", async () => {
  const f = await fixture(local, 2);
  const reply = await estimateOf(local, null, f);
  assert.deepEqual(reply.cost, { generations: 0, perRequirementUsd: null, estimateUsd: null });
  assert.equal(reply.requirementCount, 2);
  assert.equal(reply.estimate, true);
  assert.equal(typeof reply.estimatedTokens, "number");
});

test("AC16: two finished generations with a cost are not enough: the count is 2 and no number is given", async () => {
  const f = await fixture(local, 2);
  seed(local, f.pid, { cost: 0.2, requirements: 2 });
  seed(local, f.pid, { cost: 0.4, requirements: 2, status: "failed" });
  assert.deepEqual((await estimateOf(local, null, f)).cost, { generations: 2, perRequirementUsd: null, estimateUsd: null });
});

test("AC17: three finished generations give the median cost per requirement and the estimate for the chosen requirements (done, failed and cancelled ones count)", async () => {
  const f = await fixture(local, 2);
  // Per requirement: 0.3 / 3 = 0.1, 0.4 / 2 = 0.2, 0.9 / 3 = 0.3.
  seed(local, f.pid, { cost: 0.3, requirements: 3, status: "review" });
  seed(local, f.pid, { cost: 0.4, requirements: 2, status: "failed" });
  seed(local, f.pid, { cost: 0.9, requirements: 3, status: "cancelled" });
  assert.deepEqual((await estimateOf(local, null, f)).cost, { generations: 3, perRequirementUsd: 0.2, estimateUsd: 0.4 });
});

test("AC17: with an even count the median is the mean of the two middle values", async () => {
  const f = await fixture(local, 2);
  for (const cost of [0.02, 0.04, 0.1, 0.01]) seed(local, f.pid, { cost });
  // Sorted 0.01 0.02 0.04 0.1: (0.02 + 0.04) / 2 = 0.03; two requirements chosen.
  assert.deepEqual((await estimateOf(local, null, f)).cost, { generations: 4, perRequirementUsd: 0.03, estimateUsd: 0.06 });
});

test("AC17: the per-requirement median is rounded to 3 decimals first, then multiplied, then rounded again", async () => {
  const f = await fixture(local, 3);
  for (const cost of [0.1234, 0.1236, 0.2]) seed(local, f.pid, { cost });
  // Median 0.1236 -> 0.124; 0.124 x 3 = 0.372 (the unrounded median would give 0.371).
  assert.deepEqual((await estimateOf(local, null, f)).cost, { generations: 3, perRequirementUsd: 0.124, estimateUsd: 0.372 });
});

test("AC17: only the last 10 generations count, newest first by their date, whatever order they were stored in", async () => {
  const f = await fixture(local, 2);
  // Ten recent ones: five at 0.01 and five at 0.03 (median 0.02). The oldest, stored last, costs 10: counted, it would make the median 0.03.
  for (let minute = 100; minute < 105; minute++) seed(local, f.pid, { cost: 0.01, minute });
  for (let minute = 105; minute < 110; minute++) seed(local, f.pid, { cost: 0.03, minute });
  seed(local, f.pid, { cost: 10, minute: 1 });
  assert.deepEqual((await estimateOf(local, null, f)).cost, { generations: 10, perRequirementUsd: 0.02, estimateUsd: 0.04 });
});

test("AC16 AC17: running jobs, jobs that cost nothing, other scenarios and other projects' jobs are not counted", async () => {
  const f = await fixture(local, 1);
  const other = await fixture(local, 1);
  for (const cost of [0.1, 0.2, 0.3]) seed(local, f.pid, { cost });
  seed(local, f.pid, { cost: 5, status: "running" });
  seed(local, f.pid, { cost: 0, status: "review" });
  for (let n = 0; n < 3; n++) seed(local, f.pid, { cost: 7, scenario: "cases-from-requirements" });
  for (let n = 0; n < 3; n++) seed(local, other.pid, { cost: 50 });
  assert.deepEqual((await estimateOf(local, null, f)).cost, { generations: 3, perRequirementUsd: 0.2, estimateUsd: 0.2 });
  // Of the other project: its three own jobs count there and nowhere else.
  assert.deepEqual((await estimateOf(local, null, other)).cost, { generations: 3, perRequirementUsd: 50, estimateUsd: 50 });
  // And a project with only ignored jobs has none.
  const lonely = await fixture(local, 1);
  seed(local, lonely.pid, { cost: 5, status: "running" });
  seed(local, lonely.pid, { cost: 0 });
  assert.deepEqual((await estimateOf(local, null, lonely)).cost, { generations: 0, perRequirementUsd: null, estimateUsd: null });
});

test("AC17: a hosted Member gets the cost; the answer holds numbers only", async () => {
  const f = await fixture(hosted, 2);
  for (const cost of [0.05, 0.05, 0.05]) seed(hosted, f.pid, { cost });
  const reply = await estimateOf(hosted, as(hosted, "alice"), f);
  assert.deepEqual(reply.cost, { generations: 3, perRequirementUsd: 0.05, estimateUsd: 0.1 });
  assert.deepEqual(Object.keys(reply.cost).sort(), ["estimateUsd", "generations", "perRequirementUsd"]);
});

test("AC17: the estimate stays refused for a Viewer (403), cost or not", async () => {
  const f = await fixture(hosted, 1);
  for (const cost of [0.05, 0.05, 0.05]) seed(hosted, f.pid, { cost });
  const reply = await hosted.send("POST", `/projects/${f.pid}/generations/estimate`, "viewer", { json: f.body });
  assert.equal(reply.status, 403);
  assert.equal(reply.json.error, "forbidden");
  assert.equal(JSON.stringify(reply.json).includes("perRequirementUsd"), false);
});
