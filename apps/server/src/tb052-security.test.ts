// TB-052a security round: step error text and environment addresses are withheld from external accounts on every read
// path, a production confirmation names the environment, and the production checks run again right before the run starts.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  bootstrapAdmin,
  createCase,
  createEnvironment,
  createProject,
  createRepository,
  createRun,
  createSuite,
  type Db,
  getRun,
  listAudit,
  openDb,
  prepareDataDir,
  saveResults,
  updateEnvironment,
  updateRunStatus,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { HttpError } from "./http.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const PASSWORD = "temporary password 1";
const STEP_ERROR = "step-error-canary: Locator.click timed out at https://internal.example.test/secret-path";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

let base: string;
let db: Db;
let runs: RunManager;
let port: number;
let close: () => Promise<void>;
const cookies: Record<string, string> = {};

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address() as { port: number };
      probe.close(() => done(free));
    }),
  );
}

function send(method: string, path: string, who: string, json?: unknown): Promise<{ status: number; text: string }> {
  const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
    Cookie: cookies[who]!,
  };
  return new Promise((done, fail) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => done({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", fail);
    req.end(body);
  });
}
const get = async (who: string, path: string): Promise<{ status: number; text: string; json: Json }> => {
  const reply = await send("GET", path, who);
  return { ...reply, json: reply.text.startsWith("{") || reply.text.startsWith("[") ? JSON.parse(reply.text) : null };
};

let project: string;
let environmentId: string;
let runId: string;
let caseId: string;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-052-sec-"));
  const dir = await prepareDataDir(join(base, "data"));
  db = openDb(dir);
  const vault = Vault.open(db, new MemoryProvider());
  runs = new RunManager(db, vault, dir);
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
  const login = async (username: string) => {
    const reply = await new Promise<string>((done, fail) => {
      const body = Buffer.from(JSON.stringify({ username, password: PASSWORD }));
      const req = httpRequest(
        { host: "127.0.0.1", port, method: "POST", path: "/api/v1/auth/login", headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json" }, agent: false },
        (res) => {
          res.resume();
          res.on("end", () => done(String(res.headers["set-cookie"] ?? "").split(";")[0]!));
        },
      );
      req.on("error", fail);
      req.end(body);
    });
    return reply;
  };
  cookies.admin = await login("admin");
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const body of [
    { username: "staff.v", password: PASSWORD },
    { username: "client.v", password: PASSWORD, kind: "external", expiresAt: week },
  ])
    assert.equal((await send("POST", "/users", "admin", body)).status, 201, body.username);
  db.exec("UPDATE users SET must_change_password = 0");
  project = JSON.parse((await send("POST", "/projects", "admin", { name: "Sec52", lead: "admin" })).text).id;
  for (const username of ["staff.v", "client.v"]) assert.equal((await send("PUT", `/projects/${project}/members`, "admin", { username, roleId: "viewer" })).status, 200, username);
  for (const username of ["staff.v", "client.v"]) cookies[username] = await login(username);

  environmentId = createEnvironment(db, project, { name: "staging", baseUrl: "https://addr.example.test", allowedOrigins: ["https://addr.example.test"], production: true, versionUrl: "https://addr.example.test/version" }).id;
  caseId = createCase(db, project, { key: "SEC01", title: "Secure" }).id;
  const run = createRun(db, { projectId: project, suiteId: null, label: "Steps" });
  runId = run.id;
  updateRunStatus(db, runId, "running");
  saveResults(db, runId, [
    {
      caseId: "SEC01",
      title: "SEC01 saves",
      file: null,
      status: "failed",
      durationMs: 5,
      retries: 0,
      flaky: false,
      errorCode: null,
      message: "short message",
      caseKey: "SEC01",
      caseVersion: 1,
      steps: [
        { number: 1, title: "Open", status: "passed", durationMs: 1 },
        { number: 2, title: "Save", status: "failed", durationMs: 2, error: STEP_ERROR },
      ],
    },
  ]);
  updateRunStatus(db, runId, "failed");
});

after(async () => {
  await close?.();
  await rm(base, { recursive: true, force: true });
});

test("step error text reaches internal staff but not an external account on results, the case page, the formal report and the JSON export", async () => {
  const paths = {
    results: `/runs/${runId}/results`,
    automated: `/cases/${caseId}/automated`,
    json: `/runs/${runId}/report?format=json`,
    formal: `/runs/${runId}/report?format=html&style=formal`,
  };
  for (const [name, path] of Object.entries(paths)) {
    const staff = await get("staff.v", path);
    const client = await get("client.v", path);
    assert.deepEqual([staff.status, client.status], [200, 200], name);
    assert.ok(staff.text.includes("step-error-canary"), `${name}: staff keep the step error`);
    assert.ok(!client.text.includes("step-error-canary") && !client.text.includes("secret-path"), `${name}: external account must not see the step error`);
    assert.ok(client.text.includes("Save"), `${name}: the step title stays`);
  }
  // Same step list otherwise: numbers, titles, statuses and durations.
  const steps = (await get("client.v", paths.results)).json.items[0].steps;
  assert.deepEqual(steps, [
    { number: 1, title: "Open", status: "passed", durationMs: 1 },
    { number: 2, title: "Save", status: "failed", durationMs: 2 },
  ]);
  assert.equal((await get("client.v", paths.automated)).json.result.steps[1].error, undefined);
});

test("an external account lists an environment's id and name only; staff read the addresses and the production flag", async () => {
  const client = (await get("client.v", `/projects/${project}/environments`)).json;
  assert.deepEqual(client, [{ id: environmentId, name: "staging" }]);
  const text = JSON.stringify(client);
  for (const hidden of ["addr.example.test", "baseUrl", "versionUrl", "allowedOrigins", "production"]) assert.ok(!text.includes(hidden), hidden);
  const staff = (await get("staff.v", `/projects/${project}/environments`)).json[0];
  assert.deepEqual([staff.baseUrl, staff.production, staff.versionUrl, staff.allowedOrigins], ["https://addr.example.test/", true, "https://addr.example.test/version", ["https://addr.example.test"]]);
});

const refusal = (action: () => unknown, code: string) =>
  assert.throws(action, (error: unknown) => error instanceof HttpError && error.status === 409 && error.message === code, code);

test("a production confirmation is the environment's id: true, another environment's id and nothing are refused with no run row", async () => {
  const other = createEnvironment(db, project, { name: "other-prod", baseUrl: "https://other.example.test", production: true });
  await mkdir(join(base, "repo-confirm"));
  const repository = createRepository(db, project, { name: "confirm", location: join(base, "repo-confirm") }).id;
  const suite = createSuite(db, project, { name: "Confirm", kind: "vitest", repositoryId: repository, environmentId: environmentId });
  const count = () => (db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n;
  const rows = count();
  for (const confirmProduction of [undefined, "", "true", other.id, "00000000-0000-4000-8000-000000000000"])
    refusal(() => runs.enqueue({ suiteId: suite.id, confirmProduction: confirmProduction as string | undefined }), "production-confirmation-required");
  refusal(() => runs.enqueue({ suiteId: suite.id, confirmProduction: true as unknown as string }), "production-confirmation-required");
  assert.equal(count(), rows, "no run row on a refusal");
  // Over HTTP: a boolean is not an id either, and rerun-failed reads the same field.
  const admin = async (body: unknown) => send("POST", `/suites/${suite.id}/runs`, "admin", body);
  for (const body of [{ confirmProduction: true }, { confirmProduction: other.id }]) {
    const reply = await admin(body);
    assert.deepEqual([reply.status, JSON.parse(reply.text).error], [409, "production-confirmation-required"]);
  }
  assert.equal(count(), rows);
  const ok = await admin({ confirmProduction: environmentId });
  assert.equal(ok.status, 201, ok.text);
  runs.cancel(JSON.parse(ok.text).id);
  await runs.whenIdle();
});

test("the production checks run again right before the run starts: an environment that turns production during the run's own awaits ends the run", async () => {
  const dev = createEnvironment(db, project, { name: "turns-prod", baseUrl: "https://turn.example.test" });
  await mkdir(join(base, "repo-turn"));
  const repository = createRepository(db, project, { name: "turn", location: join(base, "repo-turn") }).id;
  const suite = createSuite(db, project, { name: "Turn", kind: "vitest", repositoryId: repository, environmentId: dev.id });
  await runs.whenIdle();
  // The first check is synchronous inside enqueue; the run then awaits (the test commit) before it starts.
  const run = runs.enqueue({ suiteId: suite.id });
  updateEnvironment(db, dev.id, { production: true });
  await runs.whenIdle();
  assert.deepEqual([getRun(db, run.id).status, getRun(db, run.id).errorCode], ["error", "production-confirmation-required"]);
  assert.ok(!listAudit(db, 500).some((entry) => entry.action === "run.start" && entry.target === run.id), "never started");
  // Deleted in the same window: environment-missing.
  const gone = createEnvironment(db, project, { name: "turns-gone", baseUrl: "https://gone.example.test" });
  const goneSuite = createSuite(db, project, { name: "Gone", kind: "vitest", repositoryId: repository, environmentId: gone.id });
  const second = runs.enqueue({ suiteId: goneSuite.id });
  db.prepare("DELETE FROM environments WHERE id = ?").run(gone.id);
  await runs.whenIdle();
  assert.deepEqual([getRun(db, second.id).status, getRun(db, second.id).errorCode], ["error", "environment-missing"]);
});
