// TB-052b, ADR 0045: the active run's live steps and latest frame live in RunManager's memory only, the frame route is
// internal only, and a headed run is local and Playwright only.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { bootstrapAdmin, createRepository, createSuite, type Db, getRun, InputError, listEvents, openDb, prepareDataDir, runOptions } from "@test-bench/core";
import type { ProgressEvent } from "@test-bench/runners";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { liveStep, type LiveStep, RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const PASSWORD = "temporary password 1";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

/** A minimal baseline JPEG as the reporter reads it from the trace: SOI, APP0, SOF0 800 px wide, EOI. */
const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...Buffer.from("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
const sof0 = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xc2, 800 >> 8, 800 & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof0, Buffer.alloc(64, 7), Buffer.from([0xff, 0xd9])]);

// Stands in for Playwright's cli.js: records its argv and TEST_BENCH_LIVE, prints the lines it is given, waits for a release file.
const FAKE_CLI = `const fs = require("node:fs");
fs.writeFileSync(process.env.FAKE_OUT, JSON.stringify({ argv: process.argv.slice(2), live: process.env.TEST_BENCH_LIVE ?? null }));
for (const line of JSON.parse(fs.readFileSync(process.env.FAKE_LINES, "utf8"))) process.stderr.write("TEST_BENCH_PROGRESS:" + JSON.stringify(line) + "\\n");
const end = Date.now() + 20000;
const wait = setInterval(() => { if (fs.existsSync(process.env.FAKE_RELEASE) || Date.now() > end) { clearInterval(wait); process.exit(0); } }, 20);
`;

let base: string;
let dataDir: string;
let db: Db;
let vault: Vault;
let runs: RunManager;
let port: number;
let close: () => Promise<void>;
let project: string;
let repositoryId: string;
let live: string;
let unit: string;
const cookies: Record<string, string> = {};
const file = (name: string) => join(base, name);

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address() as { port: number };
      probe.close(() => done(free));
    }),
  );
}

function send(method: string, path: string, who: string, json?: unknown): Promise<{ status: number; body: Buffer; headers: Record<string, unknown> }> {
  const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
    ...(cookies[who] ? { Cookie: cookies[who]! } : {}),
  };
  return new Promise((done, fail) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => done({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), headers: res.headers }));
    });
    req.on("error", fail);
    req.end(body);
  });
}
const json = async (method: string, path: string, who: string, body?: unknown): Promise<{ status: number; json: Json }> => {
  const reply = await send(method, path, who, body);
  const text = reply.body.toString("utf8");
  return { status: reply.status, json: text.startsWith("{") ? JSON.parse(text) : null };
};

/** Starts a Playwright run whose fake tool prints `lines`, then waits until `ready` holds for its live view. */
async function liveRun(lines: unknown[], ready: (view: NonNullable<ReturnType<RunManager["live"]>>) => boolean, options?: Record<string, unknown>) {
  await rm(file("release"), { force: true });
  await writeFile(file("lines.json"), JSON.stringify(lines));
  const run = runs.enqueue({ suiteId: live, options });
  const until = Date.now() + 15_000;
  for (;;) {
    const view = runs.live(run.id);
    if (view && ready(view)) return run.id;
    assert.ok(Date.now() < until, "the live view never got there: " + JSON.stringify(view));
    await new Promise((done) => setTimeout(done, 20));
  }
}
const release = async () => {
  await writeFile(file("release"), "");
  await runs.whenIdle();
};
const step = (caseId: string, attempt: number, stepId: number, state: "begin" | "end", extra: Record<string, unknown> = {}) => ({
  code: "step",
  caseId,
  attempt,
  stepId,
  kind: stepId % 3 ? "pw:api" : "expect",
  title: `Click #${stepId}`,
  state,
  ...extra,
});

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-run-live-"));
  dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  vault = Vault.open(db, new MemoryProvider());
  runs = new RunManager(db, vault, dataDir);
  port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dataDir), dataDir, version: "test", port, publicOrigin: "https://bench.example.test" });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  close = async () => {
    await new Promise((done) => bench.server.close(done));
    await runs.stop();
    db.close();
  };

  const repo = file("repo");
  await mkdir(join(repo, "node_modules", "@playwright", "test"), { recursive: true });
  await writeFile(join(repo, "node_modules", "@playwright", "test", "cli.js"), FAKE_CLI);

  bootstrapAdmin(db, "admin", PASSWORD);
  db.exec("UPDATE users SET must_change_password = 0");
  const login = (username: string) =>
    new Promise<string>((done, fail) => {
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
  cookies.admin = await login("admin");
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const body of [
    { username: "staff.l", password: PASSWORD },
    { username: "client.l", password: PASSWORD, kind: "external", expiresAt: week },
    { username: "other.l", password: PASSWORD },
  ])
    assert.equal((await send("POST", "/users", "admin", body)).status, 201, body.username);
  db.exec("UPDATE users SET must_change_password = 0");
  project = (await json("POST", "/projects", "admin", { name: "Live52", lead: "admin" })).json.id;
  for (const username of ["staff.l", "client.l"]) assert.equal((await send("PUT", `/projects/${project}/members`, "admin", { username, roleId: "viewer" })).status, 200, username);
  for (const username of ["staff.l", "client.l", "other.l"]) cookies[username] = await login(username);

  repositoryId = createRepository(db, project, { name: "fake", location: repo }).id;
  const env = { FAKE_OUT: file("out.json"), FAKE_LINES: file("lines.json"), FAKE_RELEASE: file("release") };
  live = createSuite(db, project, { name: "Live", kind: "playwright", repositoryId, env }).id;
  unit = createSuite(db, project, { name: "Unit", kind: "vitest", repositoryId }).id;
});

after(async () => {
  await close();
  await rm(base, { recursive: true, force: true });
});

test("liveStep keeps the latest 200 steps of one test attempt and an end updates its begin", () => {
  const event = (caseId: string, attempt: number, stepId: number, state: "begin" | "end", extra = {}) => step(caseId, attempt, stepId, state, extra) as ProgressEvent;
  let ring: LiveStep[] = [];
  for (let id = 1; id <= 205; id++) ring = liveStep(ring, event("L01", 1, id, "begin"));
  assert.equal(ring.length, 200);
  assert.equal(ring[0]!.id, 6);
  ring = liveStep(ring, event("L01", 1, 205, "end", { durationMs: 12, failed: true }));
  assert.deepEqual(ring.at(-1), { id: 205, caseId: "L01", attempt: 1, kind: "pw:api", title: "Click #205", state: "failed", durationMs: 12 });
  ring = liveStep(ring, event("L01", 1, 3, "end", { durationMs: 1 }));
  assert.equal(ring.length, 200, "an end whose begin left the ring adds nothing");
  ring = liveStep(ring, event("L01", 2, 206, "begin"));
  assert.deepEqual(ring.map((item) => [item.attempt, item.id]), [[2, 206]], "a retry starts afresh");
  ring = liveStep(ring, event("L02", 1, 207, "begin"));
  assert.deepEqual(ring.map((item) => [item.caseId, item.state]), [["L02", "running"]], "another test starts afresh");
});

test("runOptions takes headed as a boolean only", () => {
  assert.deepEqual(runOptions({ headed: true, workers: 2 }), { headed: true, workers: 2 });
  for (const headed of [false, null, undefined]) assert.deepEqual(runOptions({ headed }), {});
  for (const headed of ["true", 1, {}])
    assert.throws(() => runOptions({ headed }), (error) => error instanceof InputError && error.field === "headed" && error.code === "invalid");
});

test("an active run's steps and frame are served from memory to internal members only and leave with the run", async () => {
  const lines = [
    { code: "test-started", caseId: "L01", title: "L01 opens", attempt: 1 },
    ...[1, 2, 3].flatMap((id) => [step("L01", 1, id, "begin"), step("L01", 1, id, "end", { durationMs: 1 })]),
    { code: "test-started", caseId: "L02", title: "L02 saves", attempt: 1 },
    ...Array.from({ length: 205 }, (_, index) => index + 4).flatMap((id) => [step("L02", 1, id, "begin"), step("L02", 1, id, "end", { durationMs: 2, ...(id === 100 ? { failed: true } : {}) })]),
    { code: "frame", caseId: "L02", data: JPEG.toString("base64") },
  ];
  const runId = await liveRun(lines, (view) => view.frameAt !== null && view.steps.at(-1)?.id === 208 && view.steps.at(-1)?.state === "passed");

  const view = runs.live(runId)!;
  assert.equal(view.picture, "live");
  assert.equal(view.frameCaseId, "L02");
  assert.equal(view.steps.length, 200);
  assert.ok(view.steps.every((item) => item.caseId === "L02" && item.attempt === 1));
  assert.equal(view.steps[0]!.id, 9);
  assert.equal(view.steps.find((item) => item.id === 100)?.state, "failed");
  assert.deepEqual(runs.frame(runId), JPEG);
  assert.equal((JSON.parse(await readFile(file("out.json"), "utf8")) as Json).live, "1");

  const staff = await json("GET", `/runs/${runId}`, "staff.l");
  assert.equal(staff.status, 200);
  assert.equal(staff.json.live.picture, "live");
  assert.equal(staff.json.live.steps.length, 200);
  assert.equal(staff.json.live.frameAt, view.frameAt);
  const picture = await send("GET", `/runs/${runId}/frame`, "staff.l");
  assert.equal(picture.status, 200);
  assert.equal(picture.headers["content-type"], "image/jpeg");
  assert.equal(picture.headers["x-content-type-options"], "nosniff");
  assert.equal(picture.headers["cache-control"], "no-store");
  assert.deepEqual(picture.body, JPEG);

  const external = await json("GET", `/runs/${runId}`, "client.l");
  assert.equal(external.status, 200);
  assert.ok(!("live" in external.json), "an external account gets no live block");
  assert.equal((await json("GET", `/runs/${runId}/frame`, "client.l")).status, 403);
  assert.equal((await json("GET", `/runs/${runId}/frame`, "other.l")).status, 404);
  assert.equal((await json("GET", `/runs/${runId}/frame`, "nobody")).status, 401);

  await release();
  assert.equal(runs.live(runId), null);
  assert.equal(runs.frame(runId), null);
  assert.equal((await json("GET", `/runs/${runId}`, "staff.l")).json.live, null);
  assert.deepEqual((await json("GET", `/runs/${runId}/frame`, "staff.l")).json, { error: "no-live-frame" });
  assert.deepEqual(
    listEvents(db, runId).map((event) => event.code),
    ["test-started", "test-started"],
    "steps and frames never reach run_events",
  );
  const kept = await readdir(runs.artifactsDir(runId), { recursive: true }).catch(() => [] as string[]);
  for (const name of kept) {
    const path = join(runs.artifactsDir(runId), name);
    const content = await readFile(path).catch(() => Buffer.alloc(0));
    assert.ok(!content.includes(JPEG.toString("base64")) && !content.includes(JPEG), `frame bytes on disk in ${name}`);
  }
});

test("a Playwright older than 1.59 shows the picture as unavailable", async () => {
  const runId = await liveRun([{ code: "live-picture", available: false }], (view) => view.picture === "unavailable");
  assert.equal(runs.frame(runId), null);
  await release();
  assert.deepEqual(listEvents(db, runId), []);
});

test("a headed run uses one worker, no live frames, and keeps its picture as the window", async () => {
  const lines = [{ code: "live-picture", available: false }, { code: "frame", caseId: "L01", data: JPEG.toString("base64") }, step("L01", 1, 1, "begin")];
  const runId = await liveRun(lines, (view) => view.steps.length === 1, { headed: true, workers: 4 });
  const view = runs.live(runId)!;
  assert.equal(view.picture, "headed");
  assert.equal(view.frameAt, null);
  assert.equal(runs.frame(runId), null);
  assert.equal((await json("GET", `/runs/${runId}/frame`, "staff.l")).json.error, "no-live-frame");
  await release();
  assert.deepEqual(getRun(db, runId).options, { workers: 4, headed: true });
  const out = JSON.parse(await readFile(file("out.json"), "utf8")) as { argv: string[]; live: string | null };
  assert.equal(out.live, null);
  assert.ok(out.argv.includes("--headed"));
  assert.equal(out.argv.filter((arg) => arg.startsWith("--workers=")).at(-1), "--workers=1");
});

test("headed is dropped for other kinds and refused on a hosted runner, before anything is queued", async () => {
  const vitest = runs.enqueue({ suiteId: unit, options: { headed: true } });
  await runs.whenIdle();
  assert.deepEqual(getRun(db, vitest.id).options, {});

  const count = () => (db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n;
  const before = count();
  for (const confinement of [{ socket: file("no-launcher.sock") }, { required: true }]) {
    const hosted = new RunManager(db, vault, dataDir, confinement);
    assert.throws(
      () => hosted.enqueue({ suiteId: live, options: { headed: true } }),
      (error) => error instanceof InputError && error.field === "headed" && error.code === "headed-not-available",
    );
    assert.throws(() => hosted.runCases({ suiteId: live, caseIds: ["L01"], options: { headed: true } }), (error) => error instanceof InputError && error.code === "headed-not-available");
    assert.deepEqual(hosted.queued(), []);
  }
  assert.equal(count(), before);
  assert.ok(!existsSync(file("no-launcher.sock")));
});

test("POST suites/:id/runs refuses headed on a hosted instance and a non-boolean headed", async () => {
  const before = runs.pending().length;
  assert.deepEqual((await json("POST", `/suites/${live}/runs`, "admin", { headed: true })).json, { error: "headed-not-available", field: "headed" });
  assert.deepEqual((await json("POST", `/suites/${live}/runs`, "admin", { headed: true, caseIds: ["L01"] })).json, { error: "headed-not-available", field: "headed" });
  const invalid = await json("POST", `/suites/${live}/runs`, "admin", { headed: "yes" });
  assert.equal(invalid.status, 400);
  assert.deepEqual(invalid.json, { error: "invalid", field: "headed" });
  assert.equal(runs.pending().length, before);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM runs WHERE suite_id = ? AND status = 'queued'").get(live) as { n: number }).n, 0);
});
