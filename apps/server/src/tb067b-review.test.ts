// TB-067 slice b at the API (criteria 19, 20, 24, 25, 27-31, 33, 34, 53, 54): what the review queue sends and what an accepted
// draft becomes, in a hosted and a local server. Proposals are seeded with core's `insertProposals` on a job made with
// `createJob`, as in tb058c-review.test.ts; no model runs. The decision logic is in packages/core/src/tb067b-review.test.ts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { bootstrapAdmin, createCase, createDocument, createJob, createProject, type Db, insertProposals, openDb, prepareDataDir, setMember, updateJob } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const PASSWORD = "temporary password 1";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

interface Reply {
  status: number;
  json: Json;
  text: string;
}
interface Env {
  hosted: boolean;
  db: Db;
  cookies: Record<string, string>;
  close: () => Promise<void>;
  send: (method: string, path: string, who: string | null, body?: unknown) => Promise<Reply>;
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
  const base = await mkdtemp(join(tmpdir(), hosted ? "tb-067b-hosted-" : "tb-067b-local-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  const db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const agent = new AgentManager(db, vault, runs, dataDir);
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
  const send: Env["send"] = async (method, path, who, body) => {
    const headers: Record<string, string> = {
      ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(hosted ? (who ? { Cookie: cookies[who]! } : {}) : { Cookie: `test_bench_session=${bench.token}` }),
    };
    const res = await raw(method, path, headers, body === undefined ? undefined : Buffer.from(JSON.stringify(body)));
    const text = res.bytes.toString("utf8");
    return { status: res.status, text, json: res.type.includes("json") && text ? JSON.parse(text) : null };
  };
  const login = async (username: string) =>
    (await raw("POST", "/auth/login", { Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json" }, Buffer.from(JSON.stringify({ username, password: PASSWORD })))).cookie;
  const env: Env = {
    hosted,
    db,
    cookies,
    send,
    close: async () => {
      await agent.stop(5000);
      await new Promise((done) => bench.server.close(done));
      await runs.stop();
      db.close();
      await rm(base, { recursive: true, force: true });
    },
  };
  if (hosted) {
    bootstrapAdmin(db, "admin", PASSWORD);
    db.exec("UPDATE users SET must_change_password = 0");
    cookies.admin = await login("admin");
    const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    for (const body of [
      { username: "alice", password: PASSWORD },
      { username: "client", password: PASSWORD, kind: "external", expiresAt: week },
    ])
      assert.equal((await send("POST", "/users", "admin", body)).status, 201, body.username);
    db.exec("UPDATE users SET must_change_password = 0");
    for (const username of ["alice", "client"]) cookies[username] = await login(username);
  }
  return env;
}

let hosted: Env;
let local: Env;
before(async () => {
  hosted = await boot(true);
  local = await boot(false);
});
after(async () => {
  await hosted.close();
  await local.close();
});

const who = (env: Env) => (env.hosted ? "alice" : null);
const both = (name: string, run: (env: Env) => Promise<void>) => {
  test(`${name} (hosted)`, { timeout: 120_000 }, () => run(hosted));
  test(`${name} (local)`, { timeout: 120_000 }, () => run(local));
};

let counter = 0;
const unique = (label: string) => `${label}${++counter}`;
const content = (tag: string, over: Json = {}) => ({
  title: `Scenario ${tag} verifies behaviour ${tag}`,
  objective: `Show that rule ${tag} holds`,
  priority: "medium",
  category: "functional",
  preconditions: [`A registered user for ${tag}`],
  testData: [`user: user-${tag}`],
  steps: [{ action: `Open screen ${tag} now`, data: "", expected: `The screen ${tag} shows a form` }],
  postconditions: [`The session of ${tag} is closed`],
  basis: "quote",
  assumptions: [] as string[],
  ...over,
});

interface Fx {
  env: Env;
  pid: string;
  req: Record<string, string>;
  jobId: string;
}
/** A project (hosted: alice a Member, client an external Viewer) with one document `name`, requirements R-1..R-3 and a job in review. */
function fx(env: Env, name = `doc-${unique("")}.md`): Fx {
  const pid = createProject(env.db, { name: unique("Review ") }).id;
  if (env.hosted) for (const [username, roleId] of [["alice", "member"], ["client", "viewer"]] as const) setMember(env.db, pid, { username, roleId });
  const document = createDocument(env.db, pid, {
    name, format: "md", sha256: sha256(name), size: 10, prefix: "T",
    rows: ["R-1", "R-2", "R-3"].map((key, index) => ({ key, title: "Title " + key, anchor: "§" + (index + 1), text: "The system shall do " + key + "." })),
  });
  const req = Object.fromEntries((env.db.prepare("SELECT id, key FROM requirements WHERE document_id = ?").all(document.id) as Array<{ id: string; key: string }>).map((row) => [row.key, row.id]));
  const made = createJob(env.db, { projectId: pid, scenario: "cases-from-documents" as never, title: "Cases from doc", provider: "claude-text", agent: "claude", input: { documentId: document.id } });
  updateJob(env.db, made.id, { status: "review" as never, output: { calls: [], kept: 0, dropped: { notSelected: 0, cut: 0, invalid: 0, rejected: 0 }, stopReason: null } });
  return { env, pid, req, jobId: made.id };
}

type Item = { req?: string; flags?: string[]; content?: Json };
function add(f: Fx, items: Item[]): string[] {
  const before = new Set((f.env.db.prepare("SELECT id FROM case_proposals").all() as Array<{ id: string }>).map((row) => row.id));
  insertProposals(f.env.db, f.pid, f.jobId, items.map((item) => ({ requirementId: f.req[item.req ?? "R-1"]!, technique: "equivalence-partitioning", flags: item.flags ?? [], content: item.content ?? content(unique("c")) })));
  return (f.env.db.prepare("SELECT id FROM case_proposals ORDER BY created_at, rowid").all() as Array<{ id: string }>).map((row) => row.id).filter((id) => !before.has(id));
}

const queue = async (f: Fx, user: string | null = who(f.env)): Promise<Json[]> => {
  const reply = await f.env.send("GET", `/projects/${f.pid}/proposals?jobId=${f.jobId}`, user);
  assert.equal(reply.status, 200, reply.text);
  return reply.json;
};
const accept = (env: Env, id: string, edits?: unknown) => env.send("POST", `/proposals/${id}/accept`, who(env), edits === undefined ? {} : { edits });
const acceptClean = (f: Fx) => f.env.send("POST", `/projects/${f.pid}/proposals/accept-clean`, who(f.env), { jobId: f.jobId });
const casesOf = async (f: Fx, user: string | null = who(f.env)): Promise<Json[]> => (await f.env.send("GET", `/projects/${f.pid}/cases`, user)).json;
const checksOf = async (env: Env, caseId: string): Promise<Json[]> => (await env.send("GET", `/cases/${caseId}/checks`, who(env))).json.checks;
const idOfKey = async (f: Fx, key: string) => (await casesOf(f)).find((item) => item.key === key).id as string;

const BASIS = "The minimum order value for a coupon is 20.00.";
const ASSUMPTIONS = ["The coupon is case-insensitive", "Expiry day is inclusive"];

both("AC19 AC20: a draft whose only flag is assumption is clean in the API and keeps the flag", async (env) => {
  const f = fx(env);
  const [one, two] = add(f, [{ flags: ["assumption"], content: content("a", { assumptions: ASSUMPTIONS }) }, { flags: ["assumption", "unsupported"], content: content("b", { assumptions: ASSUMPTIONS }) }]);
  const shown = await queue(f);
  assert.deepEqual([shown.find((item) => item.id === one)!.flags, shown.find((item) => item.id === one)!.clean], [["assumption"], true]);
  assert.deepEqual([shown.find((item) => item.id === two)!.flags, shown.find((item) => item.id === two)!.clean], [["assumption", "unsupported"], false]);
});

both("AC34: a pending row carries folder (the document name without extension), a decided row none, and Accept gives the case that Module", async (env) => {
  const f = fx(env, "coupons-frd.md");
  const [one, two] = add(f, [{}, {}]);
  const reply = await accept(env, one!);
  assert.equal(reply.status, 201, reply.text);
  assert.equal(reply.json.folder, "coupons-frd");
  const shown = await queue(f);
  assert.equal(shown.find((item) => item.id === two)!.folder, "coupons-frd");
  assert.equal("folder" in shown.find((item) => item.id === one)!, false);
});

both("AC24 AC27: Accept stores the preconditions then the Assumption lines; edited preconditions are stored as sent", async (env) => {
  const f = fx(env);
  const [plain, edited, deleted] = add(f, [0, 1, 2].map((n) => ({ flags: ["assumption"], content: content("p" + n, { preconditions: ["P"], assumptions: ASSUMPTIONS }) })));
  const first = await accept(env, plain!);
  assert.equal(first.status, 201, first.text);
  assert.deepEqual(first.json.preconditions, ["P", "Assumption: The coupon is case-insensitive", "Assumption: Expiry day is inclusive"]);
  const second = await accept(env, edited!, { preconditions: ["P", "Assumption: The coupon is case-insensitive"] });
  assert.deepEqual(second.json.preconditions, ["P", "Assumption: The coupon is case-insensitive"]);
  const third = await accept(env, deleted!, { preconditions: [] });
  assert.equal(third.status, 201, third.text);
  assert.deepEqual(third.json.preconditions, []);
  // What the server stored is what a read returns.
  const stored = await casesOf(f);
  assert.deepEqual(stored.find((item) => item.key === first.json.key).preconditions, first.json.preconditions);
});

both("AC25: Accept all clean takes the draft with assumptions and creates the same preconditions as Accept", async (env) => {
  const f = fx(env);
  add(f, [{ flags: ["assumption"], content: content("c", { preconditions: ["P"], assumptions: ASSUMPTIONS }) }]);
  const reply = await acceptClean(f);
  assert.equal(reply.status, 200, reply.text);
  assert.deepEqual([reply.json.failed, reply.json.created.length, reply.json.skipped], [[], 1, 0]);
  const made = (await casesOf(f)).find((item) => item.key === reply.json.created[0])!;
  assert.deepEqual(made.preconditions, ["P", "Assumption: The coupon is case-insensitive", "Assumption: Expiry day is inclusive"]);
});

both("AC29: the basis quote is in no field of the case, no version and no case list entry after Accept and after Accept all clean", async (env) => {
  const f = fx(env);
  const [one] = add(f, [{ flags: ["assumption"], content: content("q1", { basis: BASIS, assumptions: ASSUMPTIONS }) }]);
  add(f, [{ flags: ["assumption"], content: content("q2", { basis: BASIS, assumptions: ASSUMPTIONS }) }]);
  assert.equal((await accept(env, one!)).status, 201);
  assert.equal((await acceptClean(f)).json.created.length, 1);
  const cases = await casesOf(f);
  assert.equal(cases.length, 2);
  assert.ok(!JSON.stringify(cases).includes("minimum order value"));
  for (const item of cases) {
    assert.deepEqual(item.requirementKeys, ["R-1"]);
    const versions = await env.send("GET", `/cases/${item.id}/versions`, who(env));
    assert.equal(versions.status, 200);
    assert.ok(!versions.text.includes("minimum order value"));
  }
});

test("AC29 AC24 (hosted): an external Viewer reads the assumption lines of an accepted case, never the basis quote, and the queue stays closed to it", async () => {
  const f = fx(hosted);
  const [id] = add(f, [{ flags: ["assumption"], content: content("x", { basis: BASIS, assumptions: ASSUMPTIONS }) }]);
  assert.equal((await accept(hosted, id!)).status, 201);
  const seen = await casesOf(f, "client");
  assert.equal(seen.length, 1);
  assert.ok(seen[0].preconditions.includes("Assumption: Expiry day is inclusive"));
  assert.ok(!JSON.stringify(seen).includes("minimum order value"));
  assert.equal((await hosted.send("GET", `/projects/${f.pid}/proposals?jobId=${f.jobId}`, "client")).status, 403);
});

both("AC28: a case whose only preconditions are Assumption lines has S5 not met with 'preconditions empty' on the Review tab", async (env) => {
  const f = fx(env);
  const [id] = add(f, [{ flags: ["assumption"], content: content("s5", { preconditions: [], assumptions: ["Only an assumption"] }) }]);
  const made = await accept(env, id!);
  assert.deepEqual(made.json.preconditions, ["Assumption: Only an assumption"]);
  const s5 = (await checksOf(env, made.json.id)).find((check) => check.id === "S5");
  assert.deepEqual([s5.outcome, s5.hint], ["not-met", "preconditions empty"]);
  const stated = await accept(env, add(f, [{ content: content("s5b", { preconditions: ["A user"], assumptions: ["Plus one"] }) }])[0]!);
  assert.equal((await checksOf(env, stated.json.id)).find((check) => check.id === "S5").outcome, "met");
});

// ---------------------------------------------------------------- 30, 31: the real pairs through the routes

const shopCase = (title: string, testData: string, action: string, data: string, expected: string) =>
  content("fx", { title, testData: [testData], steps: [{ action, data, expected }], preconditions: ["Customer at checkout with cart total 50.00"], postconditions: ["State is unchanged"] });
const code = (title: string, value: string) => shopCase(title, `Code: ${value}`, "Enter the code and apply", value, "Code is rejected and total stays 50.00");
const state = (title: string, name: string, action: string, expected: string) => shopCase(title, `Order state: ${name}`, action, "", expected);
const pass = (title: string, line: string, data: string, expected: string) => shopCase(title, line, "Enter the password and submit", data, expected);
const REAL: Array<[string, Json]> = [
  ["R-1", code("Code with wrong prefix is rejected", "SALE10")],
  ["R-1", code("Code with one digit is rejected", "SAVE1")],
  ["R-1", code("Code with three digits is rejected", "SAVE100")],
  ["R-1", code("Code with non-digit suffix is rejected", "SAVEAB")],
  ["R-2", state("Cancel order in Placed state", "Placed", "Open the order and choose cancel", "Order state becomes Cancelled")],
  ["R-2", state("Cancel order in Paid state", "Paid", "Open the order and choose cancel", "Order state becomes Cancelled")],
  ["R-2", state("Cancel order in Packed state is refused", "Packed", "Try to cancel the order", "Cancel is refused or unavailable; state remains Packed")],
  ["R-2", state("Cancel order in Shipped state is refused", "Shipped", "Try to cancel the order", "Cancel is refused or unavailable; state remains Shipped")],
  ["R-3", pass("Password of 8 characters with a digit is accepted", "Password: abcdefg1 (synthetic)", "abcdefg1", "Password is accepted")],
  ["R-3", pass("Password of 64 characters with a digit is accepted", "Password: 63 letters 'a' followed by '1' (64 chars, synthetic)", "a".repeat(63) + "1", "Password is accepted")],
  ["R-3", pass("Password of 7 characters is rejected", "Password: abcdef1 (synthetic)", "abcdef1", "Password is rejected")],
  ["R-3", pass("Password of 65 characters is rejected", "Password: 64 letters 'a' followed by '1' (65 chars, synthetic)", "a".repeat(64) + "1", "Password is rejected")],
];

both("AC30: the queue of the twelve real drafts has no duplicate flag", async (env) => {
  const f = fx(env);
  add(f, REAL.map(([req, item]) => ({ req, content: item })));
  for (const row of await queue(f)) assert.deepEqual([row.title, row.flags.includes("duplicate"), row.duplicateOf], [row.title, false, null]);
});

both("AC30: the Review tab of the twelve real cases finds none similar (C3 met for each)", async (env) => {
  const f = fx(env);
  REAL.forEach(([req, item], index) => createCase(env.db, f.pid, { key: `TC-${index + 1}`, ...item, requirementKeys: [req] }));
  for (let index = 1; index <= REAL.length; index++) {
    const c3 = (await checksOf(env, await idOfKey(f, `TC-${index}`))).find((check) => check.id === "C3");
    assert.deepEqual([index, c3.outcome], [index, "met"]);
  }
});

both("AC31: same steps and data with a title one word apart: the later draft is a duplicate; a draft equal to a saved case says duplicate of its key", async (env) => {
  const f = fx(env);
  const base = {
    title: "Locked account is refused at sign in after five wrong tries",
    testData: ["user: locked.user", "attempts: 5"],
    steps: [{ action: "Enter the wrong password five times in a row", data: "wrong-pass", expected: "The account is locked and a notice is shown to the user" }],
  };
  createCase(env.db, f.pid, { key: "TC-14", ...content("saved"), ...base, requirementKeys: ["R-2"] });
  const [first, second, vsCase] = add(f, [
    { req: "R-1", content: content("w", base) },
    { req: "R-1", content: content("w", { ...base, title: base.title.replace("refused", "blocked") }) },
    { req: "R-2", content: content("w", base) },
  ]);
  const shown = await queue(f);
  const row = (id: string) => shown.find((item) => item.id === id)!;
  assert.equal(row(first!).duplicateOf, null);
  assert.deepEqual([row(second!).flags.includes("duplicate"), row(second!).duplicateOf.proposalId], [true, first]);
  assert.deepEqual([row(vsCase!).duplicateOf.caseKey, row(vsCase!).duplicateOf.similarity], ["TC-14", 100]);
});

both("AC53 AC54: S4 on the Review tab: described values are met, literal values are flagged secret-like", async (env) => {
  const f = fx(env);
  const make = (key: string, testData: string[]) => createCase(env.db, f.pid, { key, ...content(key), testData, requirementKeys: ["R-1"] });
  const described = make("TC-D", ["password: stored in the test vault, not in the case", "Password: 7 characters, letters and digits"]);
  const literal = make("TC-L", ["password: hunter2"]);
  const s4 = async (id: string) => (await checksOf(env, id)).find((check) => check.id === "S4");
  assert.deepEqual([(await s4(described.id)).outcome, (await s4(described.id)).label], ["met", null]);
  assert.deepEqual([(await s4(literal.id)).outcome, (await s4(literal.id)).label], ["flag", "secret-like"]);
  assert.ok(!(await s4(literal.id)).hint.includes("hunter2"));
});
