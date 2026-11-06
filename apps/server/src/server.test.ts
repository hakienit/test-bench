import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { bootstrapAdmin, createProject, createRun, createSuite, listAudit, openDb, prepareDataDir, updateRunStatus, type Db } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

function managers(db: Db, vault: Vault, dataDir: string) {
  const runs = new RunManager(db, vault, dataDir);
  return { runs, agent: new AgentManager(db, vault, runs, dataDir) };
}

const CANARY = "canary-51d0c4aa-do-not-leak";
let base: string;
let dataDir: string;
let db: Db;
let port: number;
let token: string;
let vault: Vault;
let close: () => Promise<void>;

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function call(
  method: string,
  path: string,
  options: { body?: unknown; headers?: Record<string, string>; session?: boolean; port?: number } = {},
): Promise<Reply> {
  const target = options.port ?? port;
  const origin = `http://127.0.0.1:${target}`;
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${target}`,
    ...(method !== "GET" ? { Origin: origin } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
    ...(options.session === false ? {} : { Cookie: `other=1; test_bench_session=${token}` }),
    ...options.headers,
  };
  return new Promise((resolve, reject) => {
    // agent: false, as the idle keep-alive sockets close after 5 s and a slow seed would reuse a dead one.
    const req = httpRequest({ host: "127.0.0.1", port: target, method, path, headers, agent: false }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-server-"));
  dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  vault = Vault.open(db, new MemoryProvider());
  const webDist = join(base, "web");
  await mkdir(webDist);
  await writeFile(join(webDist, "index.html"), "<!doctype html><title>t</title>");
  await writeFile(join(base, "outside.html"), "secret file");
  port = await freePort();
  const bench = createBenchServer({ db, vault, ...managers(db, vault, dataDir), dataDir, version: "test", port, webDist });
  token = bench.token;
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  close = () => new Promise((done) => bench.server.close(() => done()));
});

after(async () => {
  await close();
  db.close();
  await rm(base, { recursive: true, force: true });
});

test("the sign-in link sets an HttpOnly SameSite=Strict cookie and a wrong token does not", async () => {
  const ok = await call("GET", "/?token=" + token, { session: false });
  assert.equal(ok.status, 302);
  assert.match(String(ok.headers["set-cookie"]), /test_bench_session=.+; HttpOnly; SameSite=Strict; Path=\//);
  const wrong = await call("GET", "/?token=nope", { session: false });
  assert.equal(wrong.headers["set-cookie"], undefined);
});

test("API needs the session cookie", async () => {
  assert.equal((await call("GET", "/api/v1/projects", { session: false })).status, 401);
  assert.equal((await call("GET", "/api/v1/projects", { headers: { Cookie: "test_bench_session=x" } })).status, 401);
  assert.equal((await call("GET", "/api/v1/projects")).status, 200);
});

test("rejects foreign Host, cross-origin writes and cross-site fetches", async () => {
  assert.equal((await call("GET", "/api/v1/projects", { headers: { Host: "evil.test:" + port } })).status, 403);
  assert.equal((await call("GET", "/", { headers: { Host: "localhost:" + port } })).status, 302);
  assert.equal(
    (await call("POST", "/api/v1/projects", { body: { name: "X" }, headers: { Origin: "http://evil.test" } })).status,
    403,
  );
  assert.equal(
    (await call("POST", "/api/v1/projects", { body: { name: "X" }, headers: { Origin: "" } })).status,
    403,
  );
  assert.equal(
    (await call("GET", "/api/v1/projects", { headers: { "Sec-Fetch-Site": "cross-site" } })).status,
    403,
  );
});

test("hosted: accounts sign in, roles decide what each one may do, and external accounts only view", async () => {
  const hostedBase = await mkdtemp(join(tmpdir(), "tb-hosted-"));
  const hostedDir = await prepareDataDir(join(hostedBase, "data"));
  const hostedDb = openDb(hostedDir);
  const hostedVault = Vault.open(hostedDb, new MemoryProvider());
  const hostedPort = await freePort();
  const hosted = createBenchServer({
    db: hostedDb, vault: hostedVault, ...managers(hostedDb, hostedVault, hostedDir), dataDir: hostedDir, version: "test", port: hostedPort,
    publicOrigin: "https://bench.example.test",
  });
  await new Promise<void>((done) => hosted.server.listen(hostedPort, "127.0.0.1", done));
  const as = (cookie: string) => ({ port: hostedPort, session: false, headers: { Cookie: cookie } });
  const login = async (username: string, password = PASSWORD) => {
    const reply = await call("POST", "/api/v1/auth/login", { port: hostedPort, session: false, body: { username, password } });
    return { reply, cookie: String(reply.headers["set-cookie"] ?? "").split(";")[0]! };
  };
  const PASSWORD = "temporary password 1";
  try {
    assert.equal((await call("GET", "/healthz", { port: hostedPort, session: false })).status, 200);
    assert.equal((await call("GET", "/api/v1/projects", { port: hostedPort, session: false })).status, 401);
    const link = await call("GET", "/?token=" + hosted.token, { port: hostedPort, session: false });
    assert.equal(link.headers["set-cookie"], undefined, "the per-start link does not sign in on a hosted instance");

    bootstrapAdmin(hostedDb, "admin", PASSWORD);
    assert.equal((await login("admin", "wrong password!!")).reply.status, 400);
    const admin = await login("admin");
    assert.match(String(admin.reply.headers["set-cookie"]), /HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=43200/);
    assert.equal((await call("GET", "/api/v1/projects", as(admin.cookie))).status, 403, "a temporary password must be changed first");
    assert.equal(JSON.parse((await call("GET", "/api/v1/me", as(admin.cookie))).body).user.mustChangePassword, true);
    assert.equal((await call("PUT", "/api/v1/me/password", { ...as(admin.cookie), body: { current: PASSWORD, password: "the admin's own password" } })).status, 204);

    // The admin creates accounts, a custom role and a project with its lead.
    const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    for (const body of [
      { username: "lead.one", password: PASSWORD },
      { username: "tester", password: PASSWORD },
      { username: "outsider", password: PASSWORD },
      { username: "client.qa", password: PASSWORD, kind: "external", expiresAt: week },
    ])
      assert.equal((await call("POST", "/api/v1/users", { ...as(admin.cookie), body })).status, 201);
    hostedDb.exec("UPDATE users SET must_change_password = 0");
    const role = JSON.parse((await call("POST", "/api/v1/roles", { ...as(admin.cookie), body: { name: "QA", permissions: ["cases.write"] } })).body);
    const created = await call("POST", "/api/v1/projects", { ...as(admin.cookie), body: { name: "Shop", lead: "lead.one" } });
    assert.equal(created.status, 201);
    const project = JSON.parse(created.body);

    const lead = await login("lead.one");
    assert.equal((await call("POST", "/api/v1/projects", { ...as(lead.cookie), body: { name: "Mine" } })).status, 403, "only admins create projects");
    assert.equal((await call("PUT", `/api/v1/projects/${project.id}/members`, { ...as(lead.cookie), body: { username: "tester", roleId: role.id } })).status, 200);
    const external = await call("PUT", `/api/v1/projects/${project.id}/members`, { ...as(lead.cookie), body: { username: "client.qa", roleId: role.id } });
    assert.deepEqual([external.status, JSON.parse(external.body).error], [400, "external-viewer-only"]);
    assert.equal((await call("PUT", `/api/v1/projects/${project.id}/members`, { ...as(lead.cookie), body: { username: "client.qa", roleId: "viewer" } })).status, 200);
    assert.equal((await call("PUT", `/api/v1/projects/${project.id}/secrets`, { ...as(lead.cookie), body: { name: "API_TOKEN", value: "x" } })).status, 200);

    const tester = await login("tester");
    assert.deepEqual(JSON.parse((await call("GET", "/api/v1/projects", as(tester.cookie))).body).map((p: { name: string }) => p.name), ["Shop"]);
    assert.equal((await call("GET", `/api/v1/projects/${project.id}/secrets`, as(tester.cookie))).status, 403);
    assert.equal((await call("PUT", `/api/v1/projects/${project.id}/members`, { ...as(tester.cookie), body: { username: "outsider", roleId: "viewer" } })).status, 403);
    const item = await call("POST", `/api/v1/projects/${project.id}/cases`, { ...as(tester.cookie), body: { key: "L01", title: "Sign in" } });
    assert.equal(item.status, 201, "the custom role grants cases.write");

    const client = await login("client.qa");
    assert.equal((await call("GET", `/api/v1/projects/${project.id}/cases`, as(client.cookie))).status, 200);
    assert.equal((await call("GET", `/api/v1/projects/${project.id}/repositories`, as(client.cookie))).status, 403, "external accounts never see repositories");
    assert.equal((await call("GET", `/api/v1/projects/${project.id}/members`, as(client.cookie))).status, 403, "nor who works on the project");
    assert.equal((await call("GET", `/api/v1/projects/${project.id}/jobs`, as(client.cookie))).status, 403);
    assert.equal((await call("PATCH", `/api/v1/cases/${JSON.parse(item.body).id}`, { ...as(client.cookie), body: { title: "x" } })).status, 403);
    assert.equal((await call("GET", "/api/v1/users", as(client.cookie))).status, 403);
    // TB-036: only an admin switches code jobs on.
    const switchOn = { body: { codeJobs: true } };
    assert.equal((await call("PUT", "/api/v1/agent/settings", { ...as(lead.cookie), ...switchOn })).status, 403);
    assert.equal((await call("PUT", "/api/v1/agent/settings", { ...as(tester.cookie), ...switchOn })).status, 403);
    assert.equal((await call("PUT", "/api/v1/agent/settings", { port: hostedPort, session: false, ...switchOn })).status, 401);
    assert.equal(JSON.parse((await call("GET", "/api/v1/agent/settings", as(admin.cookie))).body).codeJobs, false, "refused calls changed nothing");
    assert.equal(JSON.parse((await call("PUT", "/api/v1/agent/settings", { ...as(admin.cookie), ...switchOn })).body).codeJobs, true);

    const outsider = await login("outsider");
    assert.deepEqual(JSON.parse((await call("GET", "/api/v1/projects", as(outsider.cookie))).body), []);
    assert.equal((await call("GET", `/api/v1/projects/${project.id}`, as(outsider.cookie))).status, 404, "other projects stay hidden");
    assert.equal((await call("GET", `/api/v1/cases/${JSON.parse(item.body).id}`, as(outsider.cookie))).status, 404);

    const foreign = { ...as(admin.cookie), headers: { Cookie: admin.cookie, Origin: "https://evil.test" }, body: { name: "X" } };
    assert.equal((await call("POST", "/api/v1/projects", foreign)).status, 403);
    const publicOrigin = { ...as(admin.cookie), headers: { Cookie: admin.cookie, Host: "bench.example.test", Origin: "https://bench.example.test" }, body: { name: "Public" } };
    assert.equal((await call("POST", "/api/v1/projects", publicOrigin)).status, 201);

    assert.equal((await call("POST", "/api/v1/auth/logout", as(tester.cookie))).status, 204);
    assert.equal((await call("GET", "/api/v1/projects", as(tester.cookie))).status, 401, "signing out ends the session");
  } finally {
    await new Promise((done) => hosted.server.close(done));
    hostedDb.close();
    await rm(hostedBase, { recursive: true, force: true });
  }
});

test("TB-036: code jobs are off by default; the settings route switches them and audits it", async () => {
  const read = async () => JSON.parse((await call("GET", "/api/v1/agent/settings")).body);
  assert.equal((await read()).codeJobs, false);
  // Over HTTP a write scenario answers code-jobs-off while off; once on, it gets past the switch (this server has no agent CLI).
  const project = createProject(db, { name: "Code jobs" });
  const start = async () => JSON.parse((await call("POST", `/api/v1/projects/${project.id}/jobs`, { body: { scenario: "fix-tests" } })).body);
  assert.deepEqual(await start(), { error: "code-jobs-off", field: "scenario" });
  const on =await call("PUT", "/api/v1/agent/settings", { body: { codeJobs: true } });
  assert.deepEqual([on.status, JSON.parse(on.body).codeJobs], [200, true]);
  assert.equal((await read()).codeJobs, true);
  assert.notEqual((await start()).error, "code-jobs-off");
  // A body without the field, or with a non-boolean, leaves it alone.
  await call("PUT", "/api/v1/agent/settings", { body: { codeJobs: "no" } });
  assert.equal((await read()).codeJobs, true);
  assert.equal(JSON.parse((await call("PUT", "/api/v1/agent/settings", { body: { codeJobs: false } })).body).codeJobs, false);
  assert.deepEqual(listAudit(db).filter((entry) => entry.action.startsWith("ai.code-jobs.")).map((entry) => entry.action), ["ai.code-jobs.forbid", "ai.code-jobs.allow"]);
});

test("sends security headers", async () => {
  const reply = await call("GET", "/");
  assert.match(String(reply.headers["content-security-policy"]), /default-src 'self'.*frame-ancestors 'none'/);
  assert.equal(reply.headers["x-frame-options"], "DENY");
  assert.equal(reply.headers["cache-control"], "no-store");
});

test("serves only files inside the web build", async () => {
  assert.equal((await call("GET", "/")).status, 200);
  assert.equal((await call("GET", "/../outside.html")).status, 404);
  assert.equal((await call("GET", "/%2e%2e/outside.html")).status, 404);
  assert.equal((await call("GET", "/%E0%A4%A")).status, 404);
});

test("rejects non-JSON and oversized bodies", async () => {
  const text = await call("POST", "/api/v1/projects", { headers: { "Content-Type": "text/plain" }, body: { name: "x" } });
  assert.equal(text.status, 415);
  const big = await call("POST", "/api/v1/projects", { body: { name: "x".repeat(200 * 1024) } });
  assert.equal(big.status, 413);
});

test("project lifecycle with validation errors that name the field, not the value", async () => {
  const created = await call("POST", "/api/v1/projects", { body: { name: "Shop", description: "demo" } });
  assert.equal(created.status, 201);
  const project = JSON.parse(created.body);
  const bad = await call("POST", `/api/v1/projects/${project.id}/environments`, {
    body: { name: "dev", baseUrl: "https://user:" + CANARY + "@dev.example.test" },
  });
  assert.equal(bad.status, 400);
  assert.deepEqual(JSON.parse(bad.body), { error: "credentials-in-url", field: "baseUrl" });
  const env = await call("POST", `/api/v1/projects/${project.id}/environments`, {
    body: { name: "dev", baseUrl: "https://dev.example.test" },
  });
  assert.equal(env.status, 201);
  assert.equal((await call("PATCH", `/api/v1/projects/${project.id}`, { body: { name: "Shop 2" } })).status, 200);
  assert.equal((await call("DELETE", `/api/v1/projects/${project.id}/environments`)).status, 405);
  assert.equal((await call("GET", "/api/v1/projects/00000000-0000-0000-0000-000000000000")).status, 404);
});

test("secrets are write-only: no response, export, audit or file ever contains the value", async () => {
  const project = JSON.parse((await call("POST", "/api/v1/projects", { body: { name: "Vaulted" } })).body);
  const set = await call("PUT", `/api/v1/projects/${project.id}/secrets`, {
    body: { name: "API_TOKEN", value: CANARY },
  });
  assert.equal(set.status, 200);
  const replies = [
    set,
    await call("GET", `/api/v1/projects/${project.id}/secrets`),
    await call("GET", `/api/v1/projects/${project.id}/export`),
    await call("GET", "/api/v1/audit?limit=500"),
  ];
  for (const reply of replies) assert.ok(!reply.body.includes(CANARY), reply.body);
  const exported = JSON.parse(replies[2]!.body);
  assert.deepEqual(exported.secrets, [{ name: "API_TOKEN", kind: "env", environmentId: null }]);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  for (const file of await readdir(dataDir)) {
    const bytes = await readFile(join(dataDir, file));
    assert.ok(!bytes.includes(Buffer.from(CANARY)), file);
  }
  const secret = JSON.parse(set.body);
  assert.equal((await call("DELETE", `/api/v1/secrets/${secret.id}`)).status, 204);
});

// The image route of a hosted server (runs go to the launcher, ADR 0005): a server whose RunManager has a launcher socket.
// Nothing is ever sent to it here. Local mode keeps the old behaviour (checked last).
async function withImageServer(local: boolean, work: (get: (path: string) => Promise<Reply>) => Promise<void>) {
  const backslash = String.fromCharCode(92);
  const socket = process.platform === "win32" ? [backslash, backslash, ".", backslash, "pipe", backslash, "tb-images-", randomUUID()].join("") : join(base, "no-launcher.sock");
  const runs = new RunManager(db, vault, dataDir, local ? {} : { socket });
  const imagePort = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dataDir), dataDir, version: "test", port: imagePort, webDist: join(base, "web") });
  await new Promise<void>((done) => bench.server.listen(imagePort, "127.0.0.1", done));
  try {
    await work((path) => call("GET", path, { port: imagePort, session: false, headers: { Cookie: `test_bench_session=${bench.token}` } }));
  } finally {
    await new Promise((done) => bench.server.close(done));
  }
}

async function runWithImages(name: string) {
  const project = JSON.parse((await call("POST", "/api/v1/projects", { body: { name } })).body);
  const run = createRun(db, { projectId: project.id, suiteId: null, label: name });
  const folder = join(dataDir, "artifacts", run.id);
  await mkdir(folder, { recursive: true });
  return { run, folder };
}

// TB-059: the artifact routes replace the images routes; what the old tests proved stays proven here.
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png-bytes")]);

test("TB-008 B3 / TB-059: a hosted run lists a regular PNG of a finished run and serves it; an oversized file is not listed and the run notes the size", async () => {
  const { run, folder } = await runWithImages("Shots");
  await writeFile(join(folder, "a-ok.png"), PNG_BYTES);
  // 10 MiB is the most a screenshot is stored at.
  const big = await open(join(folder, "b-big.png"), "w");
  await big.write(PNG_BYTES);
  await big.truncate(10 * 1024 * 1024 + 1);
  await big.close();
  updateRunStatus(db, run.id, "failed", "suite-failed");
  await withImageServer(false, async (get) => {
    const list = JSON.parse((await get(`/api/v1/runs/${run.id}/artifacts`)).body);
    assert.deepEqual(list.items.map((item: { name: string }) => item.name), ["a-ok.png"], "the oversized file is left out");
    assert.deepEqual(list.notStored, ["size"]);
    const ok = await get(`/api/v1/artifacts/${list.items[0].id}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers["content-length"], String(PNG_BYTES.length), "the file comes back whole");
    assert.equal(ok.headers["content-type"], "image/png");
  });
});

test("TB-008 B3 / TB-059: a run that is still live lists no artifact, hosted or local; once it is over its files are listed", async () => {
  const { run, folder } = await runWithImages("Live shots");
  await writeFile(join(folder, "a.png"), PNG_BYTES);
  const names = async (get: (path: string) => Promise<Reply>) => JSON.parse((await get(`/api/v1/runs/${run.id}/artifacts`)).body).items.map((item: { name: string }) => item.name);
  // A new RunManager marks runs it finds running as interrupted, so the status is set once the server is up.
  await withImageServer(false, async (get) => {
    updateRunStatus(db, run.id, "running");
    assert.deepEqual(await names(get), [], "hosted, running");
    updateRunStatus(db, run.id, "passed");
    assert.deepEqual(await names(get), ["a.png"]);
  });
  const later = await runWithImages("Live shots local");
  await writeFile(join(later.folder, "a.png"), PNG_BYTES);
  await withImageServer(true, async (get) => {
    updateRunStatus(db, later.run.id, "running");
    assert.deepEqual(JSON.parse((await get(`/api/v1/runs/${later.run.id}/artifacts`)).body).items, [], "local, running: nothing is registered before the run ends");
    updateRunStatus(db, later.run.id, "passed");
    assert.deepEqual(JSON.parse((await get(`/api/v1/runs/${later.run.id}/artifacts`)).body).items.map((item: { name: string }) => item.name), ["a.png"]);
  });
});

/** The overview entry of a fresh project holding the given suites, each with runs inserted in order as [createdAt, ...]. */
async function overviewLatest(runsBySuite: string[][]) {
  const project = createProject(db, { name: "Overview ties " + randomUUID().slice(0, 8) });
  const suites = runsBySuite.map((stamps, i) => {
    const suite = createSuite(db, project.id, { name: "S" + i, kind: "vitest" });
    return { suite, ids: stamps.map((createdAt) => createRun(db, { projectId: project.id, suiteId: suite.id, label: "S", createdAt }).id) };
  });
  const reply = await call("GET", "/api/v1/overview");
  assert.equal(reply.status, 200);
  const entry = (JSON.parse(reply.body) as Array<{ project: { id: string }; suites: Array<{ suite: { id: string }; latestRun: { id: string } | null }> }>).find((item) => item.project.id === project.id)!;
  return suites.map(({ suite, ids }) => ({ ids, latest: entry.suites.filter((s) => s.suite.id === suite.id).map((s) => s.latestRun?.id) }));
}

test("AC1: overview latest run of a suite with tied runs is the later insertion", async () => {
  const tied = "2026-03-01T10:00:00.000Z";
  const { ids, latest } = (await overviewLatest([[tied, tied]]))[0]!;
  assert.deepEqual(latest, [ids[1]]);
});

test("AC2: overview latest run is the newest created_at even when inserted earlier", async () => {
  const { ids, latest } = (await overviewLatest([["2026-03-01T10:00:05.000Z", "2026-03-01T10:00:00.000Z"]]))[0]!;
  assert.deepEqual(latest, [ids[0]]);
});
