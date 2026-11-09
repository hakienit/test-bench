// TB-052 slice b, acceptance tests over HTTP of the live view (criteria 29, 31, 33, 35, 38, 40, 41). Real runs of
// web/e2e/fixtures/tb052b on a hosted server for the live steps, the frame and the trace; a local server with a fake tool for
// the headed and production cases. run-live.test.ts already covers the ring, the headed options, the refusals of the
// frame route by account kind, and the hosted 400s; they are not repeated here.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  bootstrapAdmin,
  createEnvironment,
  createProject,
  createRepository,
  createSuite,
  type Db,
  getRun,
  listEvents,
  listResults,
  openDb,
  prepareDataDir,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const PASSWORD = "temporary password 1";
const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, "../../web/e2e/fixtures/tb052b");
const WEB = resolve(HERE, "../../web");
const playwright = createRequire(createRequire(join(WEB, "package.json")).resolve("@playwright/test"))("playwright");
const pwBrowser: boolean = await playwright.chromium.launch().then((browser: { close(): Promise<void> }) => browser.close().then(() => true), () => false);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

const PAGE = `<!doctype html><title>live</title><body><h1 id="tick">tick 0</h1><input id="field" aria-label="Field">
<script>let n = 0; setInterval(() => { document.getElementById("tick").textContent = "tick " + ++n; document.body.style.background = "hsl(" + ((n * 7) % 360) + ",70%,80%)"; }, 100);</script>`;

// Stands in for Playwright's cli.js: records argv and TEST_BENCH_LIVE, prints the given lines, waits for a release file.
const FAKE_CLI = `const fs = require("node:fs");
fs.writeFileSync(process.env.FAKE_OUT, JSON.stringify({ argv: process.argv.slice(2), live: process.env.TEST_BENCH_LIVE ?? null }));
for (const line of JSON.parse(fs.readFileSync(process.env.FAKE_LINES, "utf8"))) process.stderr.write("TEST_BENCH_PROGRESS:" + JSON.stringify(line) + "\\n");
const end = Date.now() + 20000;
const wait = setInterval(() => { if (fs.existsSync(process.env.FAKE_RELEASE) || Date.now() > end) { clearInterval(wait); process.exit(0); } }, 20);
`;
const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...Buffer.from("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
const sof0 = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xc2, 800 >> 8, 800 & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof0, Buffer.alloc(64, 7), Buffer.from([0xff, 0xd9])]);

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    }),
  );
}
// agent: false, as the idle keep-alive sockets close after 5 s and a slow seed would reuse a dead one.
function send(port: number, method: string, path: string, cookie?: string, json?: unknown): Promise<Reply> {
  const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
    ...(cookie ? { Cookie: cookie } : {}),
  };
  return new Promise((done, fail) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", fail);
    req.end(body);
  });
}
const parse = (reply: Reply): Json => (reply.body[0] === 0x7b ? JSON.parse(reply.body.toString("utf8")) : null);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
/** Polls `read` until it gives a value, with its own deadline and a message naming what it waited for. */
async function until<T>(what: string, read: () => Promise<T | undefined | false>, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    assert.ok(Date.now() < deadline, "timed out waiting for " + what);
    await sleep(50);
  }
}

let base: string;
let app: Server;
let appOrigin: string;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-052b-server-"));
  app = createServer((_request, response) => response.writeHead(200, { "content-type": "text/html" }).end(PAGE));
  await new Promise<void>((done) => app.listen(0, "127.0.0.1", done));
  appOrigin = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  await startHosted();
}, { timeout: 60_000 });
after(async () => {
  await hosted?.stop();
  app.closeAllConnections();
  app.close();
  await rm(base, { recursive: true, force: true });
});

// ---------------------------------------------------------------- hosted: real runs

interface Hosted {
  db: Db;
  runs: RunManager;
  port: number;
  cookies: Record<string, string>;
  project: string;
  suite: (name: string, pattern: string, env?: Record<string, string>) => string;
  environment: string;
  stop: () => Promise<void>;
}
let hosted: Hosted;

async function startHosted() {
  const dataDir = await prepareDataDir(join(base, "hosted-data"));
  const db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dataDir), dataDir, version: "test", port, publicOrigin: "https://bench.example.test" });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  const cookies: Record<string, string> = {};
  const login = async (username: string) => {
    const reply = await send(port, "POST", "/auth/login", undefined, { username, password: PASSWORD });
    cookies[username] = String(reply.headers["set-cookie"] ?? "").split(";")[0]!;
  };
  bootstrapAdmin(db, "admin", PASSWORD);
  db.exec("UPDATE users SET must_change_password = 0");
  await login("admin");
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const body of [
    { username: "staff.b", password: PASSWORD },
    { username: "client.b", password: PASSWORD, kind: "external", expiresAt: week },
    { username: "other.b", password: PASSWORD },
  ])
    assert.equal((await send(port, "POST", "/users", cookies.admin, body)).status, 201, body.username);
  db.exec("UPDATE users SET must_change_password = 0");
  const project = parse(await send(port, "POST", "/projects", cookies.admin, { name: "Live52b", lead: "admin" })).id as string;
  for (const username of ["staff.b", "client.b"]) assert.equal((await send(port, "PUT", `/projects/${project}/members`, cookies.admin, { username, roleId: "viewer" })).status, 200, username);
  for (const username of ["staff.b", "client.b", "other.b"]) await login(username);
  const repositoryId = createRepository(db, project, { name: "fixture", location: FIXTURE }).id;
  const environment = createEnvironment(db, project, { name: "local-app", baseUrl: appOrigin + "/" }).id;
  hosted = {
    db,
    runs,
    port,
    cookies,
    project,
    environment,
    suite: (name, pattern, env = {}) => createSuite(db, project, { name, kind: "playwright", repositoryId, environmentId: environment, env, targets: [{ id: "t", label: "T", args: [pattern] }] }).id,
    stop: async () => {
      await new Promise((done) => bench.server.close(done));
      await runs.stop();
      db.close();
    },
  };
}

const get = (path: string, who: string) => send(hosted.port, "GET", path, hosted.cookies[who]);

test("AC29, AC33: a real run's steps show in GET runs/:id while it runs and its picture is served as a JPEG that changes; afterwards both are gone and nothing was stored", { timeout: 240_000 }, async (t) => {
  if (!pwBrowser) return t.skip("no Playwright Chromium on this computer");
  const suite = hosted.suite("Slow", "live\\.check", { TB052B_WAIT: "6000" });
  const run = hosted.runs.enqueue({ suiteId: suite, target: "t", options: { workers: 1 } });
  const view = (who: string) => get(`/runs/${run.id}`, who).then((reply) => ({ status: reply.status, run: parse(reply) }));

  // The step "1. Open" is in the live block while the run is still running.
  const open = await until("the step 1. Open to show in live.steps", async () => {
    const { run: current } = await view("staff.b");
    return current?.live?.steps?.find((step: Json) => step.title === "1. Open") ?? undefined;
  });
  assert.deepEqual([open.kind, open.caseId], ["step", "LV01"]);
  const during = (await view("staff.b")).run;
  assert.equal(during.status, "running");
  assert.ok(during.live.steps.some((step: Json) => step.kind === "pw:api") && during.live.steps.some((step: Json) => step.kind === "expect"), "all three kinds");

  // The latest frame: a JPEG of at most 200 KB; a later frame replaces it (frameAt moves on).
  const picture = await until("the frame route to answer 200", async () => {
    const reply = await get(`/runs/${run.id}/frame`, "staff.b");
    return reply.status === 200 ? reply : undefined;
  });
  assert.equal(picture.headers["content-type"], "image/jpeg");
  assert.deepEqual([...picture.body.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  assert.ok(picture.body.length <= 204_800);
  const first = (await view("staff.b")).run.live.frameAt;
  assert.equal((await view("staff.b")).run.live.picture, "live");
  await until("a newer frame", async () => (await view("staff.b")).run.live.frameAt !== first);
  assert.equal(getRun(hosted.db, run.id).status, "running", "still running when the newer frame came");

  await hosted.runs.whenIdle();
  const done = getRun(hosted.db, run.id);
  assert.equal(done.status, "passed");
  assert.equal((await view("staff.b")).run.live, null);
  const gone = await get(`/runs/${run.id}/frame`, "staff.b");
  assert.deepEqual([gone.status, parse(gone)], [404, { error: "no-live-frame" }]);

  // Criterion 33: nothing of the live view was written.
  const stored = JSON.stringify({ events: listEvents(hosted.db, run.id), results: listResults(hosted.db, run.id), row: done });
  assert.ok(!stored.includes('"step"') && !stored.includes("/9j/"), "no step event or frame in the database");
  assert.deepEqual(
    listEvents(hosted.db, run.id).map((event) => event.code).filter((code) => ["step", "frame", "live-picture"].includes(code)),
    [],
    "no live event in run_events",
  );
  const root = hosted.runs.artifactsDir(run.id);
  for (const name of await readdir(root, { recursive: true }).catch(() => [] as string[])) {
    assert.ok(!/\.jpe?g$/i.test(name), "a picture in the artifacts: " + name);
    const body = await readFile(join(root, name)).catch(() => Buffer.alloc(0));
    assert.ok(!body.includes("/9j/") && !body.includes(Buffer.from([0xff, 0xd8, 0xff])), "frame bytes in " + name);
  }
});

test("AC31: a test with ten thousand steps shows its latest 200, all of one case, and its result and the run's other results are saved; no step is in run_events", { timeout: 240_000 }, async () => {
  const suite = hosted.suite("Many", "many\\.check", { TB052B_HOLD: "5000" });
  const run = hosted.runs.enqueue({ suiteId: suite, target: "t", options: { workers: 1 } });
  const seen = await until("200 steps of LV03 in the live view", async () => {
    const view = parse(await get(`/runs/${run.id}`, "staff.b")).live;
    return view?.steps?.length === 200 && view.steps.at(-1).id >= 5000 ? view.steps : undefined;
  });
  assert.ok(seen.every((step: Json) => step.caseId === "LV03" && step.attempt === 1));
  assert.deepEqual(seen.map((step: Json) => step.id), [...seen.map((step: Json) => step.id)].sort((a: number, b: number) => a - b), "oldest first");
  // The case list keeps working while the steps flood: the run's own endpoints answer.
  assert.equal((await get(`/runs/${run.id}/results`, "staff.b")).status, 200);
  assert.equal((await get(`/runs/${run.id}/events`, "staff.b")).status, 200);
  await hosted.runs.whenIdle();
  assert.deepEqual([getRun(hosted.db, run.id).status, listResults(hosted.db, run.id).items.map((item) => item.status)], ["passed", ["passed"]], "the result is saved");
  assert.ok(listEvents(hosted.db, run.id).every((event) => event.code !== "step" && event.code !== "live-picture"));
  assert.ok(listEvents(hosted.db, run.id).length < 20, "the event store holds test-level events only");
});

test("AC38, AC35: a failed run's trace is listed and served to an internal member; an external account gets 403 on the list, the file and open, a non-member 404", { timeout: 240_000 }, async (t) => {
  if (!pwBrowser) return t.skip("no Playwright Chromium on this computer");
  const run = hosted.runs.enqueue({ suiteId: hosted.suite("Failing", "fail\\.check"), target: "t", options: { workers: 1 } });
  await hosted.runs.whenIdle();
  assert.equal(getRun(hosted.db, run.id).status, "failed");
  const listed = parse(await get(`/runs/${run.id}/artifacts`, "staff.b"));
  const trace = listed.items.find((item: Json) => item.kind === "trace");
  assert.ok(trace, "the wrapper keeps the trace of the failed test: " + JSON.stringify(listed.items.map((item: Json) => item.kind)));
  const file = await get(`/artifacts/${trace.id}`, "staff.b");
  assert.deepEqual([file.status, file.headers["content-type"]], [200, "application/zip"]);
  assert.deepEqual([...file.body.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
  for (const reply of [await get(`/runs/${run.id}/artifacts`, "client.b"), await get(`/artifacts/${trace.id}`, "client.b"), await send(hosted.port, "POST", `/artifacts/${trace.id}/open`, hosted.cookies["client.b"], {})])
    assert.deepEqual([reply.status, parse(reply)?.error], [403, "forbidden"]);
  for (const reply of [await get(`/runs/${run.id}/artifacts`, "other.b"), await get(`/artifacts/${trace.id}`, "other.b")]) assert.equal(reply.status, 404);
  assert.equal((await get(`/runs/${run.id}/artifacts`, "nobody")).status, 401);
});

// ---------------------------------------------------------------- local: a fake tool

test("AC41, AC39, AC33: headed on a production environment with its confirmation makes a headed run; without the confirmation nothing is queued; local frame and live view work with no account", { timeout: 120_000 }, async () => {
  const dataDir = await prepareDataDir(join(base, "local-data"));
  const db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dataDir), dataDir, version: "test", port });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  const cookie = `test_bench_session=${bench.token}`;
  const file = (name: string) => join(base, name);
  try {
    const repo = file("fake-repo");
    await mkdir(join(repo, "node_modules", "@playwright", "test"), { recursive: true });
    await writeFile(join(repo, "node_modules", "@playwright", "test", "cli.js"), FAKE_CLI);
    const project = createProject(db, { name: "Local52b" }).id;
    const repositoryId = createRepository(db, project, { name: "fake", location: repo }).id;
    const prod = createEnvironment(db, project, { name: "live-prod", baseUrl: "https://prod.example.test/", production: true });
    const env = { FAKE_OUT: file("out.json"), FAKE_LINES: file("lines.json"), FAKE_RELEASE: file("release") };
    const suite = createSuite(db, project, { name: "Local", kind: "playwright", repositoryId, environmentId: prod.id, env }).id;
    await writeFile(file("lines.json"), JSON.stringify([{ code: "frame", caseId: "L01", data: JPEG.toString("base64") }]));
    const start = (body: object) => send(port, "POST", `/suites/${suite}/runs`, cookie, body);
    const count = () => (db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n;

    // Criterion 41: the production rule is unchanged by headed.
    const refused = await start({ headed: true });
    assert.deepEqual([refused.status, parse(refused).error], [409, "production-confirmation-required"]);
    assert.equal(count(), 0, "nothing queued");

    const started = await start({ headed: true, workers: 4, confirmProduction: prod.id });
    assert.equal(started.status, 201, started.body.toString());
    const run = parse(started);
    assert.deepEqual(run.options, { workers: 4, headed: true });
    assert.equal(run.record.environment.production, true);
    // Criterion 39: the window is the view, so the picture state says so and no frame is kept.
    const view = await until("the headed live block", async () => {
      const current = parse(await send(port, "GET", `/runs/${run.id}`, cookie));
      return current.status === "running" && current.live ? current.live : undefined;
    });
    assert.deepEqual([view.picture, view.frameAt], ["headed", null]);
    const none = await send(port, "GET", `/runs/${run.id}/frame`, cookie);
    assert.deepEqual([none.status, parse(none).error], [404, "no-live-frame"]);
    await writeFile(file("release"), "");
    await runs.whenIdle();
    const out = JSON.parse(await readFile(file("out.json"), "utf8")) as { argv: string[]; live: string | null };
    assert.ok(out.argv.includes("--headed"));
    assert.equal(out.argv.filter((arg) => arg.startsWith("--workers=")).at(-1), "--workers=1");
    assert.equal(out.live, null);

    // A headless local run: the same routes answer without an account (local mode has no checks).
    await rm(file("release"), { force: true });
    const plain = parse(await start({ confirmProduction: prod.id }));
    assert.equal(plain.options.headed, undefined);
    const shown = await until("a local frame", async () => {
      const reply = await send(port, "GET", `/runs/${plain.id}/frame`, cookie);
      return reply.status === 200 ? reply : undefined;
    });
    assert.deepEqual([shown.headers["content-type"], shown.body], ["image/jpeg", JPEG]);
    assert.equal(parse(await send(port, "GET", `/runs/${plain.id}`, cookie)).live.picture, "live");
    await writeFile(file("release"), "");
    await runs.whenIdle();
    assert.equal(parse(await send(port, "GET", `/runs/${plain.id}`, cookie)).live, null);
    assert.equal((await send(port, "GET", `/runs/${plain.id}/frame`, cookie)).status, 404);
  } finally {
    await new Promise((done) => bench.server.close(done));
    await runs.stop();
    db.close();
  }
});
