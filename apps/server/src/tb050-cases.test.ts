// TB-050 slice a, acceptance tests over HTTP: the API half of criteria 1-15, 18-22 and 29-30 (ADR 0028, 0029).
// Local server for the data and error criteria, a hosted server for the account and role criteria. The domain rules have
// their own tests in packages/core/src/tb050-cases.test.ts; here each test names its criterion.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { useTestDeadline } from "@test-bench/cases";
import { bootstrapAdmin, type Db, getCase, listAudit, openDb, prepareDataDir } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

interface Reply {
  status: number;
  body: any;
  text: string;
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

/** One HTTP call; `cookie` is the whole Cookie header. */
function send(port: number, method: string, path: string, options: { cookie?: string; json?: unknown } = {}): Promise<Reply> {
  const body = options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
    ...(options.cookie ? { Cookie: options.cookie } : {}),
  };
  return new Promise((done, fail) => {
    // agent: false, as the idle keep-alive sockets close after 5 s and a slow seed would reuse a dead one.
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed: unknown = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          parsed = null;
        }
        done({ status: res.statusCode ?? 0, body: parsed, text });
      });
    });
    req.on("error", fail);
    req.end(body);
  });
}

const step = { action: "Open the page", expected: "It loads" };
const link = { specFile: "e2e/login.spec.ts", testTitle: "LOGIN-01 signs in", commit: "abc1234", forVersion: 1 };
const FULL = {
  objective: "Prove that a locked user cannot sign in.",
  testData: ["user: locked.user"],
  postconditions: ["The account stays locked"],
  riskKeys: ["RISK-7"],
  executionType: "automation_candidate",
  estimateMinutes: 15,
};

useTestDeadline();

// ---------------------------------------------------------------- local server

let base: string;
let db: Db;
let port: number;
let token: string;
let server: Server;
let project: string;

const local = (method: string, path: string, json?: unknown) => send(port, method, path, { cookie: `test_bench_session=${token}`, json });
let counter = 0;
const key = () => "K" + String(++counter).padStart(2, "0");

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-tb050-api-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dataDir), dataDir, version: "test", port });
  token = bench.token;
  server = bench.server;
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  project = (await local("POST", "/api/v1/projects", { name: "Template" })).body.id;
}, { timeout: 60_000 });

after(async () => {
  await new Promise((done) => server.close(done));
  db.close();
  await rm(base, { recursive: true, force: true });
});

const create = (extra: Record<string, unknown> = {}) => local("POST", `/api/v1/projects/${project}/cases`, { key: key(), title: "Case", ...extra });

test("AC1 and AC22: local mode, a POST with only today's fields answers 201 and reads back with the defaults, no account needed", async () => {
  const made = await create({ steps: [step] });
  assert.equal(made.status, 201);
  const expected = { objective: "", testData: [], postconditions: [], riskKeys: [], automation: null, executionType: "manual", estimateMinutes: null };
  for (const body of [made.body, (await local("GET", `/api/v1/cases/${made.body.id}`)).body, (await local("GET", `/api/v1/projects/${project}/cases?search=${made.body.key}`)).body[0]])
    assert.deepEqual({ objective: body.objective, testData: body.testData, postconditions: body.postconditions, riskKeys: body.riskKeys, automation: body.automation, executionType: body.executionType, estimateMinutes: body.estimateMinutes }, expected);
});

test("AC2: a POST with every new field valid answers 201 and a GET returns each value unchanged", async () => {
  const made = await create({ ...FULL, steps: [{ ...step, data: "locked.user" }, step], automation: link });
  assert.equal(made.status, 201);
  const read = (await local("GET", `/api/v1/cases/${made.body.id}`)).body;
  for (const field of Object.keys(FULL) as Array<keyof typeof FULL>) assert.deepEqual(read[field], FULL[field], field);
  assert.deepEqual(read.automation, link);
  assert.equal(read.steps[0].data, "locked.user");
  assert.deepEqual(read, made.body, "the 201 body is the case as a GET reads it");
});

test("AC3: an objective over 1000 characters is refused 400 naming objective", async () => {
  assert.deepEqual(await create({ objective: "o".repeat(1001) }).then((r) => [r.status, r.body]), [400, { error: "too-long", field: "objective" }]);
  assert.equal((await create({ objective: "o".repeat(1000) })).status, 201);
});

test("AC4: testData, postconditions and riskKeys over their count limit are refused 400 naming that field", async () => {
  const many = (n: number, prefix: string) => Array.from({ length: n }, (_, at) => prefix + at);
  for (const [field, over] of [["testData", many(101, "d")], ["postconditions", many(101, "p")], ["riskKeys", many(51, "R")]] as const) {
    const reply = await create({ [field]: over });
    assert.deepEqual([reply.status, reply.body.field], [400, field], field);
  }
});

test("AC5: a step data over 2000 characters is refused 400 naming steps", async () => {
  const reply = await create({ steps: [{ ...step, data: "d".repeat(2001) }] });
  assert.deepEqual([reply.status, reply.body], [400, { error: "too-long", field: "steps" }]);
});

test("AC6: an executionType outside the list is refused 400 naming executionType", async () => {
  const reply = await create({ executionType: "sometimes" });
  assert.deepEqual([reply.status, reply.body], [400, { error: "invalid", field: "executionType" }]);
});

test("AC7: estimateMinutes of 0, 1441, 1.5 or abc is refused 400 naming estimateMinutes; 1 and 1440 are accepted", async () => {
  for (const bad of [0, 1441, 1.5, "abc"]) {
    const reply = await create({ estimateMinutes: bad });
    assert.deepEqual([reply.status, reply.body], [400, { error: "invalid", field: "estimateMinutes" }], String(bad));
  }
  for (const good of [1, 1440]) assert.equal((await create({ estimateMinutes: good })).status, 201);
});

test("AC8: executionType automated without a spec file and test title is refused 400 automation-link-required, on POST and PATCH", async () => {
  const wanted = [400, { error: "automation-link-required", field: "automation" }];
  assert.deepEqual(await create({ executionType: "automated" }).then((r) => [r.status, r.body]), wanted);
  assert.deepEqual(await create({ executionType: "automated", automation: { specFile: "a.spec.ts", testTitle: "" } }).then((r) => [r.status, r.body]), wanted);
  const made = (await create()).body;
  assert.deepEqual(await local("PATCH", `/api/v1/cases/${made.id}`, { executionType: "automated" }).then((r) => [r.status, r.body]), wanted);
  assert.equal((await local("GET", `/api/v1/cases/${made.id}`)).body.executionType, "manual");
  assert.equal((await local("PATCH", `/api/v1/cases/${made.id}`, { executionType: "automated", automation: link })).status, 200);
});

test("AC9: an automation commit that is not 7 to 40 hex characters is refused 400 naming automation, on POST and PATCH", async () => {
  for (const commit of ["abc123", "g".repeat(7), "a".repeat(41)]) {
    const reply = await create({ automation: { ...link, commit } });
    assert.deepEqual([reply.status, reply.body.field], [400, "automation"], commit);
  }
  const made = (await create()).body;
  assert.deepEqual(await local("PATCH", `/api/v1/cases/${made.id}`, { automation: { ...link, commit: "nothex!" } }).then((r) => [r.status, r.body.field]), [400, "automation"]);
});

test("AC10: an automation forVersion above the case's version is refused 400 naming automation, on POST and PATCH", async () => {
  assert.deepEqual(await create({ automation: { ...link, forVersion: 2 } }).then((r) => [r.status, r.body.field]), [400, "automation"]);
  const made = (await create({ automation: link })).body;
  assert.deepEqual(await local("PATCH", `/api/v1/cases/${made.id}`, { automation: { ...link, forVersion: 5 } }).then((r) => [r.status, r.body.field]), [400, "automation"]);
  assert.equal((await local("PATCH", `/api/v1/cases/${made.id}`, { title: "Second", automation: { ...link, forVersion: 2 } })).status, 200);
});

test("AC11: a PATCH of only the title keeps every new field", async () => {
  const made = (await create({ ...FULL, steps: [{ ...step, data: "d" }], automation: link })).body;
  const patched = await local("PATCH", `/api/v1/cases/${made.id}`, { title: "Renamed" });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.title, "Renamed");
  assert.equal(patched.body.version, 2);
  for (const field of Object.keys(FULL) as Array<keyof typeof FULL>) assert.deepEqual(patched.body[field], FULL[field], field);
  assert.deepEqual(patched.body.automation, link);
  assert.equal(patched.body.steps[0].data, "d");
});

test("AC12: a case of 3 steps reads with the numbers 1, 2, 3 on the case, in the list and in the versions", async () => {
  const made = (await create({ steps: [1, 2, 3].map((n) => ({ action: "Do " + n, expected: "Done " + n })) })).body;
  const numbers = (steps: Array<{ number: number }>) => steps.map((item) => item.number);
  assert.deepEqual(numbers(made.steps), [1, 2, 3]);
  assert.deepEqual(numbers((await local("GET", `/api/v1/cases/${made.id}`)).body.steps), [1, 2, 3]);
  assert.deepEqual(numbers((await local("GET", `/api/v1/projects/${project}/cases?search=${made.key}`)).body[0].steps), [1, 2, 3]);
  assert.deepEqual(numbers((await local("GET", `/api/v1/cases/${made.id}/versions`)).body[0].steps), [1, 2, 3]);
});

test("AC13: a PATCH that moves step 3 to first place numbers the response by the new order and makes version 2", async () => {
  const steps = [1, 2, 3].map((n) => ({ action: "Do " + n, expected: "Done " + n }));
  const made = (await create({ steps })).body;
  const patched = await local("PATCH", `/api/v1/cases/${made.id}`, { steps: [steps[2], steps[0], steps[1]] });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.version, 2);
  assert.deepEqual(patched.body.steps.map((item: { number: number; action: string }) => [item.number, item.action]), [[1, "Do 3"], [2, "Do 1"], [3, "Do 2"]]);
});

test("AC15: a link-only PATCH keeps the version, adds no history row and audits case.automation", async () => {
  const made = (await create()).body;
  const patched = await local("PATCH", `/api/v1/cases/${made.id}`, { automation: link });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.version, 1);
  assert.equal(patched.body.updatedAt, made.updatedAt);
  assert.deepEqual(patched.body.automation, link);
  const versions = (await local("GET", `/api/v1/cases/${made.id}/versions`)).body;
  assert.equal(versions.length, 1);
  assert.ok(versions.every((version: object) => !("automation" in version)), "a version never holds the link");
  assert.deepEqual(listAudit(db, 50).find((entry) => entry.action === "case.automation" && entry.target === made.id)?.detail, { projectId: project, key: made.key, version: 1, linked: true });
});

test("AC18: a PATCH that sends back every field of an untouched old case makes no new version", async () => {
  const made = (await create({ steps: [step] })).body;
  const resend = await local("PATCH", `/api/v1/cases/${made.id}`, made);
  assert.equal(resend.status, 200);
  assert.equal(resend.body.version, 1);
  assert.equal(getCase(db, made.id).version, 1);
  assert.equal((await local("GET", `/api/v1/cases/${made.id}/versions`)).body.length, 1);
});

test("AC29: the case list filters by executionType; an unknown value lists nothing; the other filters work", async () => {
  const tag = "t" + Math.random().toString(36).slice(2, 8);
  const [m, c, a] = [await create({ tags: [tag] }), await create({ tags: [tag], executionType: "automation_candidate" }), await create({ tags: [tag], executionType: "automated", automation: link })];
  const keys = async (query: string) => (await local("GET", `/api/v1/projects/${project}/cases?tag=${tag}${query}`)).body.map((item: { key: string }) => item.key).sort();
  assert.deepEqual(await keys("&executionType=automation_candidate"), [c.body.key]);
  assert.deepEqual(await keys("&executionType=manual"), [m.body.key]);
  assert.deepEqual(await keys("&executionType=automated"), [a.body.key]);
  assert.deepEqual(await keys("&executionType=nope"), []);
  assert.deepEqual(await keys(""), [m.body.key, c.body.key, a.body.key].sort());
});

test("AC30: a cycle's items carry objective, test data, postconditions and numbered steps with data, and never the link", async () => {
  const made = (await create({ ...FULL, steps: [{ ...step, data: "locked.user" }, step], automation: link })).body;
  const cycle = (await local("POST", `/api/v1/projects/${project}/cycles`, { name: "Runner " + made.key, caseIds: [made.id] })).body;
  const item = (await local("GET", `/api/v1/cycles/${cycle.id}`)).body.items[0];
  assert.equal(item.case.objective, FULL.objective);
  assert.deepEqual(item.case.testData, FULL.testData);
  assert.deepEqual(item.case.postconditions, FULL.postconditions);
  assert.deepEqual(item.case.steps.map((entry: { number: number; data?: string }) => [entry.number, entry.data ?? ""]), [[1, "locked.user"], [2, ""]]);
  assert.ok(!("automation" in item.case));
});

test("TB-050: a case with the new fields exports (schema 2) and imports back without a change; the new fields stay", async () => {
  const own = (await local("POST", "/api/v1/projects", { name: "Roundtrip" })).body.id;
  const made = await local("POST", `/api/v1/projects/${own}/cases`, { key: "RT-1", title: "Round trip", folder: "Auth", steps: [step, step], ...FULL, automation: link });
  assert.equal(made.status, 201);
  const exported = await send(port, "GET", `/api/v1/projects/${own}/cases/export?format=json`, { cookie: `test_bench_session=${token}` });
  assert.equal(exported.status, 200);
  const again = await fetchImport(own, exported.text);
  assert.equal(again.status, 200, again.text);
  assert.deepEqual(again.body, { created: 0, updated: 0, unchanged: 1 });
  const kept = getCase(db, made.body.id);
  assert.equal(kept.version, 1);
  assert.equal(kept.objective, FULL.objective, "an old-format export never clears the new fields");
  assert.deepEqual(kept.automation, link);
});

// TB-050b: the export is schema 2 and carries step data, so a re-import of the same project changes nothing (was a todo in 050a).
test("TB-050b crit 37: step data survives an export and import of the same project", async () => {
  const own = (await local("POST", "/api/v1/projects", { name: "Roundtrip data" })).body.id;
  const made = await local("POST", `/api/v1/projects/${own}/cases`, { key: "RT-2", title: "Round trip", folder: "Auth", steps: [{ ...step, data: "d" }, step] });
  const exported = await send(port, "GET", `/api/v1/projects/${own}/cases/export?format=json`, { cookie: `test_bench_session=${token}` });
  assert.deepEqual((await fetchImport(own, exported.text)).body, { created: 0, updated: 0, unchanged: 1 });
  assert.equal(getCase(db, made.body.id).steps[0]!.data, "d");
});

/** The import route reads a raw upload; send it as application/octet-stream. */
function fetchImport(projectId: string, content: string): Promise<Reply> {
  return new Promise((done, fail) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, method: "POST", path: `/api/v1/projects/${projectId}/cases/import?format=json`, agent: false, headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, Cookie: `test_bench_session=${token}`, "Content-Type": "application/octet-stream" } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          done({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null, text });
        });
      },
    );
    req.on("error", fail);
    req.end(content);
  });
}

// ---------------------------------------------------------------- hosted server

interface Hosted {
  port: number;
  db: Db;
  cookies: Record<string, string>;
  shop: string;
  other: string;
  caseId: string;
  cycleId: string;
  close(): Promise<void>;
}
const PASSWORD = "temporary password 1";
const CANARY = "canary-50-spec-do-not-leak";
let hostedBase: string;
let hosted: Hosted;

async function startHosted(): Promise<Hosted> {
  hostedBase = await mkdtemp(join(tmpdir(), "tb-tb050-hosted-"));
  const dir = await prepareDataDir(join(hostedBase, "data"));
  const hdb = openDb(dir);
  const vault = Vault.open(hdb, new MemoryProvider());
  const runs = new RunManager(hdb, vault, dir);
  const hport = await freePort();
  const bench = createBenchServer({ db: hdb, vault, runs, agent: new AgentManager(hdb, vault, runs, dir), dataDir: dir, version: "test", port: hport, publicOrigin: "https://bench.example.test" });
  await new Promise<void>((done) => bench.server.listen(hport, "127.0.0.1", done));
  bootstrapAdmin(hdb, "admin", PASSWORD);
  hdb.exec("UPDATE users SET must_change_password = 0");
  const cookies: Record<string, string> = {};
  const signIn = async (username: string) => {
    cookies[username] = await rawLogin(hport, username);
  };
  await signIn("admin");
  const api = (method: string, path: string, json?: unknown) => send(hport, method, path, { cookie: cookies.admin, json });
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const body of [
    { username: "lead.one", password: PASSWORD },
    { username: "member.u", password: PASSWORD },
    { username: "viewer.u", password: PASSWORD },
    { username: "tester", password: PASSWORD },
    { username: "outsider", password: PASSWORD },
    { username: "client.qa", password: PASSWORD, kind: "external", expiresAt: week },
  ])
    assert.equal((await api("POST", "/api/v1/users", body)).status, 201, body.username);
  hdb.exec("UPDATE users SET must_change_password = 0");
  const testerRole = (await api("POST", "/api/v1/roles", { name: "Tester", permissions: ["manual.execute"] })).body.id;
  const shop = (await api("POST", "/api/v1/projects", { name: "Shop", lead: "lead.one" })).body.id as string;
  const other = (await api("POST", "/api/v1/projects", { name: "Other", lead: "outsider" })).body.id as string;
  await signIn("lead.one");
  for (const [username, roleId] of [["member.u", "member"], ["viewer.u", "viewer"], ["tester", testerRole], ["client.qa", "viewer"]] as const)
    assert.equal((await send(hport, "PUT", `/api/v1/projects/${shop}/members`, { cookie: cookies["lead.one"], json: { username, roleId } })).status, 200, username);
  for (const username of ["member.u", "viewer.u", "tester", "outsider", "client.qa"]) await signIn(username);
  // A case with a link whose spec file holds a canary, and a cycle on it.
  const made = await send(hport, "POST", `/api/v1/projects/${shop}/cases`, {
    cookie: cookies["member.u"],
    json: { key: "H-1", title: "Hosted case", steps: [step], ...FULL, executionType: "automated", automation: { ...link, specFile: CANARY + ".spec.ts" } },
  });
  assert.equal(made.status, 201, made.text);
  const cycle = await send(hport, "POST", `/api/v1/projects/${shop}/cycles`, { cookie: cookies["lead.one"], json: { name: "Hosted cycle", caseIds: [made.body.id] } });
  assert.equal(cycle.status, 201, cycle.text);
  return {
    port: hport,
    db: hdb,
    cookies,
    shop,
    other,
    caseId: made.body.id,
    cycleId: cycle.body.id,
    close: async () => {
      await new Promise((done) => bench.server.close(done));
      await runs.stop();
      hdb.close();
    },
  };
}

/** Signs in and returns the session cookie as "name=value". */
function rawLogin(hport: number, username: string): Promise<string> {
  return new Promise((done, fail) => {
    const body = Buffer.from(JSON.stringify({ username, password: PASSWORD }));
    const req = httpRequest(
      { host: "127.0.0.1", port: hport, method: "POST", path: "/api/v1/auth/login", agent: false, headers: { Host: `127.0.0.1:${hport}`, Origin: `http://127.0.0.1:${hport}`, "Content-Type": "application/json" } },
      (res) => {
        res.resume();
        res.on("end", () => {
          assert.equal(res.statusCode, 200, username);
          done(String(res.headers["set-cookie"] ?? "").split(";")[0]!);
        });
      },
    );
    req.on("error", fail);
    req.end(body);
  });
}

before(async () => {
  hosted = await startHosted();
}, { timeout: 60_000 });
after(async () => {
  await hosted.close();
  await rm(hostedBase, { recursive: true, force: true });
});

const as = (who: string | null, method: string, path: string, json?: unknown) => send(hosted.port, method, path, { cookie: who ? hosted.cookies[who] : undefined, json });

test("AC19: a Viewer, a custom role without cases.write and an external account get 403 on POST and PATCH of a case, and nothing changes", async () => {
  const before = JSON.stringify(getCase(hosted.db, hosted.caseId));
  for (const who of ["viewer.u", "tester", "client.qa"]) {
    const post = await as(who, "POST", `/api/v1/projects/${hosted.shop}/cases`, { key: "NO-1", title: "Refused", ...FULL });
    assert.deepEqual([who, post.status, post.body.error], [who, 403, "forbidden"]);
    const patch = await as(who, "PATCH", `/api/v1/cases/${hosted.caseId}`, { objective: "Changed", automation: null });
    assert.deepEqual([who, patch.status, patch.body.error], [who, 403, "forbidden"]);
  }
  assert.equal(JSON.stringify(getCase(hosted.db, hosted.caseId)), before, "the case is as it was");
  assert.equal((await as("member.u", "GET", `/api/v1/projects/${hosted.shop}/cases`)).body.some((item: { key: string }) => item.key === "NO-1"), false);
});

test("AC19: a Member and a Lead, who hold cases.write, can POST and PATCH the new fields", async () => {
  for (const who of ["member.u", "lead.one"]) {
    const made = await as(who, "POST", `/api/v1/projects/${hosted.shop}/cases`, { key: "OK-" + who.slice(0, 1).toUpperCase(), title: "Allowed", ...FULL });
    assert.equal(made.status, 201, who);
    assert.equal((await as(who, "PATCH", `/api/v1/cases/${made.body.id}`, { estimateMinutes: 30 })).body.estimateMinutes, 30);
  }
});

test("AC19: without a session the case routes answer 401 login-required", async () => {
  for (const [method, path] of [["POST", `/api/v1/projects/${hosted.shop}/cases`], ["PATCH", `/api/v1/cases/${hosted.caseId}`], ["GET", `/api/v1/cases/${hosted.caseId}`]] as const) {
    const reply = await as(null, method, path, method === "GET" ? undefined : { title: "x" });
    assert.deepEqual([reply.status, reply.body.error], [401, "login-required"], method);
  }
});

test("AC20: an account that is not a member of the project gets 404 on every case read and write", async () => {
  for (const [method, path, json] of [
    ["GET", `/api/v1/cases/${hosted.caseId}`, undefined],
    ["GET", `/api/v1/cases/${hosted.caseId}/versions`, undefined],
    ["GET", `/api/v1/projects/${hosted.shop}/cases`, undefined],
    ["GET", `/api/v1/projects/${hosted.shop}/cases?executionType=automated`, undefined],
    ["GET", `/api/v1/cycles/${hosted.cycleId}`, undefined],
    ["POST", `/api/v1/projects/${hosted.shop}/cases`, { key: "NO-2", title: "x" }],
    ["PATCH", `/api/v1/cases/${hosted.caseId}`, { objective: "x", automation: link }],
  ] as const) {
    const reply = await as("outsider", method, path, json);
    assert.equal(reply.status, 404, method + " " + path);
    assert.ok(!reply.text.includes(CANARY), "nothing of the case leaks in the refusal");
  }
});

test("AC21: an external account reads a case and the list without an automation property; an internal member has it", async () => {
  const one = await as("client.qa", "GET", `/api/v1/cases/${hosted.caseId}`);
  assert.equal(one.status, 200);
  assert.ok(!("automation" in one.body), "no automation key on the case");
  assert.equal(one.body.objective, FULL.objective, "the rest of the case is readable");
  const list = await as("client.qa", "GET", `/api/v1/projects/${hosted.shop}/cases`);
  assert.equal(list.status, 200);
  assert.ok(list.body.length >= 1);
  for (const item of list.body) assert.ok(!("automation" in item), "no automation key on a listed case");
  const filtered = await as("client.qa", "GET", `/api/v1/projects/${hosted.shop}/cases?executionType=automated`);
  assert.ok(filtered.body.length >= 1);
  for (const item of filtered.body) assert.ok(!("automation" in item));
  for (const who of ["member.u", "viewer.u", "lead.one"]) {
    const internal = await as(who, "GET", `/api/v1/cases/${hosted.caseId}`);
    assert.ok("automation" in internal.body, who);
    assert.equal(internal.body.automation.specFile, CANARY + ".spec.ts", who);
    assert.ok("automation" in (await as(who, "GET", `/api/v1/projects/${hosted.shop}/cases`)).body.find((item: { id: string }) => item.id === hosted.caseId), who);
  }
});

test("AC21: no other read path carries the link to an external account: versions, cycle items and the raw bodies", async () => {
  const versions = await as("client.qa", "GET", `/api/v1/cases/${hosted.caseId}/versions`);
  assert.equal(versions.status, 200);
  for (const version of versions.body) assert.ok(!("automation" in version));
  const cycle = await as("client.qa", "GET", `/api/v1/cycles/${hosted.cycleId}`);
  assert.equal(cycle.status, 200);
  for (const item of cycle.body.items) assert.ok(!("automation" in item.case));
  for (const reply of [versions, cycle, await as("client.qa", "GET", `/api/v1/cases/${hosted.caseId}`), await as("client.qa", "GET", `/api/v1/projects/${hosted.shop}/cases`)])
    assert.ok(!reply.text.includes(CANARY), "the spec file name is nowhere in the body");
  // An internal viewer reads versions and cycle items without the link too: they never hold it.
  const internal = await as("viewer.u", "GET", `/api/v1/cases/${hosted.caseId}/versions`);
  assert.ok(!internal.text.includes(CANARY));
});

test("AC19 and AC21: an external account cannot set the link, and the refusal does not echo it", async () => {
  const reply = await as("client.qa", "PATCH", `/api/v1/cases/${hosted.caseId}`, { automation: { ...link, specFile: CANARY + "-2.spec.ts" } });
  assert.equal(reply.status, 403);
  assert.ok(!reply.text.includes(CANARY));
  assert.equal(getCase(hosted.db, hosted.caseId).automation!.specFile, CANARY + ".spec.ts");
});
