// TB-059 slice b, acceptance tests over HTTP (criteria 33-51 and 53, the SHA-256 of ADR 0063, the testCommit rule of TB-063).
// Criterion 41 (the empty texts) and 43 and 49 (the screens) are in apps/web/e2e/tb059b-evidence.spec.ts; 52 is tested in 059d.
// The unit tests of the queries are packages/core/src/artifact-views.test.ts and of the zip writer zip.test.ts; here each test
// names its criterion and goes through HTTP. Rows are seeded with addArtifact (created_at moved by SQL, so the order and the
// date edges are exact); run files are registered with registerRun on real files; captures go through a fake shell.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, truncate, unlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { crc32 } from "node:zlib";
import { fileURLToPath } from "node:url";
import {
  addArtifact,
  ARTIFACT_KINDS,
  attachArtifacts,
  bootstrapAdmin,
  createCase,
  createCycle,
  createEnvironment,
  createProject,
  createRun,
  type Db,
  getArtifact,
  LIMITS,
  linkDefect,
  listAudit,
  listRunArtifacts,
  type NewArtifact,
  openDb,
  prepareDataDir,
  recordResults,
  type RunRecord,
  saveResults,
  setMember,
  transaction,
  updateCase,
  updateRunStatus,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { registerRun } from "./artifacts.ts";
import { BrowserRelay } from "./browser.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const MiB = 1024 * 1024;
const PASSWORD = "temporary password 1";
const UNKNOWN = "00000000-0000-4000-8000-000000000000";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]), Buffer.from("JFIF"), Buffer.alloc(200, 7)]);
const COMMIT = "c0ffee".repeat(6) + "c0ff";
const CANARY = "canary-59b-bundle-do-not-log";
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
// Not a server dependency (the TB-058 import guard covers non-test server files only): the zip reader of the cases package.
const yauzl = createRequire(join(REPO, "packages/cases/package.json"))("yauzl");
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const ARTIFACT_FIELDS = [
  "id", "projectId", "source", "kind", "runId", "resultSeq", "cycleId", "caseId", "caseKey", "caseVersion", "step", "testTitle", "attempt",
  "environment", "appVersion", "testCommit", "group", "variant", "name", "type", "size", "createdAt", "createdBy", "sha256",
];

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    }),
  );
}

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}
// agent: false, as the idle keep-alive sockets close after 5 s and a slow seed would reuse a dead one.
function send(port: number, method: string, path: string, options: { cookie?: string; json?: unknown; raw?: Buffer; type?: string } = {}): Promise<Reply> {
  const body = options.raw ?? (options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json)));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(body ? { "Content-Type": options.type ?? (options.raw ? "application/octet-stream" : "application/json") } : {}),
    ...(options.cookie ? { Cookie: options.cookie } : {}),
  };
  return new Promise((done, fail) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", fail);
    req.end(body);
  });
}
const parse = (reply: Reply): Json => JSON.parse(reply.body.toString("utf8"));
const outcome = (reply: Reply) => [reply.status, reply.body.length && reply.headers["content-type"]?.toString().startsWith("application/json") ? parse(reply).error : null];

/** Every entry of a zip with its name, bytes and the CRC the directory declares (yauzl refuses unsafe names and wrong sizes). */
function unzip(buffer: Buffer): Promise<Array<{ name: string; data: Buffer; crc: number }>> {
  return new Promise((done, fail) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (error: Error | null, zip: Json) => {
      if (error) return fail(error);
      const out: Array<{ name: string; data: Buffer; crc: number }> = [];
      zip.on("error", fail);
      zip.on("end", () => done(out));
      zip.on("entry", (entry: Json) =>
        zip.openReadStream(entry, (failure: Error | null, stream: NodeJS.ReadableStream) => {
          if (failure) return fail(failure);
          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk));
          stream.on("error", fail);
          stream.on("end", () => {
            out.push({ name: entry.fileName, data: Buffer.concat(chunks), crc: entry.crc32 });
            zip.readEntry();
          });
        }),
      );
      zip.readEntry();
    });
  });
}

// ---------------------------------------------------------------- instances

interface Instance {
  port: number;
  db: Db;
  vault: Vault;
  runs: RunManager;
  dir: string;
  cookie?: string;
  close(): Promise<void>;
}
let base: string;
const instances: Instance[] = [];
const MESSAGE = (text: string) => ({ lines: [{ text, source: null, line: null }], more: 0 });
const quiet = { lines: [], more: 0 };
/** What the fake shell answers to a capture. */
let answer: () => Json = () => ({ jpeg: JPEG.toString("base64"), console: quiet, requests: quiet });
const sent: Json[] = [];
const relay: BrowserRelay = new BrowserRelay((message) => {
  sent.push(message as Json);
  if (message.type === "browser-capture") setImmediate(() => relay.receive({ type: "browser-captured", id: message.id, session: message.session, ...answer() }));
  return true;
}, 400);

async function start(name: string, options: { hosted?: boolean } = {}): Promise<Instance> {
  const dir = await prepareDataDir(join(base, name));
  const db = openDb(dir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dir);
  const port = await freePort();
  const bench = createBenchServer({
    db,
    vault,
    runs,
    agent: new AgentManager(db, vault, runs, dir),
    dataDir: dir,
    version: "test",
    port,
    browser: options.hosted ? new BrowserRelay(() => true) : relay,
    ...(options.hosted ? { publicOrigin: "https://bench.example.test" } : {}),
  });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  const instance: Instance = {
    port,
    db,
    vault,
    runs,
    dir,
    cookie: options.hosted ? undefined : `test_bench_session=${bench.token}`,
    close: async () => {
      await new Promise((done) => bench.server.close(done));
      await runs.stop();
      db.close();
    },
  };
  instances.push(instance);
  return instance;
}

// A stand-in for the tracker's issue API (criterion 53): every call it gets is recorded.
const trackerCalls: Array<{ method?: string; url?: string; headers: Record<string, unknown>; body: string }> = [];
let tracker: Server;
let trackerPort: number;

let L: Instance;
let H: Instance;
const cookies: Record<string, string> = {};
const lc = (method: string, path: string, json?: unknown) => send(L.port, method, "/api/v1" + path, { cookie: L.cookie, json });
const as = (who: string | null, method: string, path: string, json?: unknown) => send(H.port, method, "/api/v1" + path, { cookie: who ? cookies[who] : undefined, json });
let counter = 0;
const uniq = (prefix: string) => `${prefix}${++counter}`;
const day = (n: number, time = "12:00:00.000") => `2026-03-${String(n).padStart(2, "0")}T${time}Z`;

// ---------------------------------------------------------------- seeding

interface World {
  inst: Instance;
  project: string;
}
let hostedProject = "";
let otherProject = "";
const localWorld = (): World => ({ inst: L, project: createProject(L.db, { name: uniq("QA project ") }).id });

function mkCase(w: World, steps = 3, key = uniq("EVB-")) {
  return createCase(w.inst.db, w.project, { key, title: "Case " + key, status: "ready", steps: Array.from({ length: steps }, (_, at) => ({ action: `${key} step ${at + 1}`, expected: "ok" })) });
}
function finishedRun(w: World, results: Array<{ status: "passed" | "failed"; flaky?: boolean; caseId?: string; caseKey?: string; title?: string; message?: string | null }>, final: "passed" | "failed" | "running" = "failed", record: RunRecord | null = null) {
  const run = createRun(w.inst.db, { projectId: w.project, suiteId: null, label: uniq("QA run "), record });
  updateRunStatus(w.inst.db, run.id, "running");
  saveResults(
    w.inst.db,
    run.id,
    results.map((item, index) => ({ caseId: item.caseId ?? `T${index}`, title: item.title ?? `test ${index}`, file: null, status: item.status, durationMs: 1, retries: 0, flaky: item.flaky ?? false, errorCode: null, message: item.message ?? null, caseKey: item.caseKey ?? null, caseVersion: item.caseKey ? 1 : null })),
  );
  if (final !== "running") updateRunStatus(w.inst.db, run.id, final);
  return run;
}
let rowNo = 0;
/** A run artifact row (no file on disk); `at` moves created_at. */
function runRow(w: World, runId: string, extra: Partial<NewArtifact> & { at?: string } = {}) {
  const { at, ...rest } = extra;
  const number = ++rowNo;
  const row = addArtifact(w.inst.db, { projectId: w.project, source: "run", kind: "screenshot", runId, name: `r${number}.png`, type: "image/png", size: 10, path: `artifacts/${runId}/r${number}.png`, ...rest });
  if (at) w.inst.db.prepare("UPDATE artifacts SET created_at = ? WHERE id = ?").run(at, row.id);
  return row;
}
/** A manual (or auto) row on a cycle item; `at` moves created_at. */
function itemRow(w: World, cycleId: string, caseId: string, extra: Partial<NewArtifact> & { at?: string } = {}) {
  const { at, ...rest } = extra;
  const number = ++rowNo;
  const row = addArtifact(w.inst.db, { projectId: w.project, source: "manual", kind: "file", cycleId, caseId, name: `m${number}.png`, type: "image/png", size: 10, path: `evidence/cycles/${cycleId}/m${number}`, ...rest });
  if (at) w.inst.db.prepare("UPDATE artifacts SET created_at = ? WHERE id = ?").run(at, row.id);
  return row;
}
async function put(dir: string, runId: string, path: string, head: Buffer, size = head.length) {
  const file = join(dir, "artifacts", runId, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, head);
  if (size > head.length) await truncate(file, size);
  return file;
}
const attachment = (name: string, path: string) => ({ name, contentType: "application/octet-stream", path });

interface Attempt {
  attempt: number;
  status: "passed" | "failed";
  failedStep?: number;
  error?: string;
  files?: Array<{ name: "screenshot" | "trace" | "video"; path: string; head: Buffer; size?: number }>;
}
/** A run of one test with real files, registered as a finished run is; the rows are read back from the store. */
async function registeredRun(w: World, caseKey: string, attempts: Attempt[], options: { record?: RunRecord | null; secrets?: string[]; logs?: { stdout: string; stderr: string }; unlisted?: Array<{ path: string; head: Buffer }> } = {}) {
  const run = finishedRun(w, [{ status: "failed", caseId: caseKey, caseKey, title: `${caseKey} flows` }], "running", options.record ?? null);
  // Files the reporter did not name: the folder scan gives them the owner of their folder.
  for (const file of options.unlisted ?? []) await put(w.inst.dir, run.id, file.path, file.head);
  for (const attempt of attempts) for (const file of attempt.files ?? []) await put(w.inst.dir, run.id, file.path, file.head, file.size);
  await registerRun(
    { db: w.inst.db, dataDir: w.inst.dir },
    run.id,
    {
      logs: options.logs ?? { stdout: "", stderr: "" },
      artifactsReadable: true,
      results: [
        {
          caseId: caseKey,
          title: `${caseKey} flows`,
          attempts: attempts.map((item) => ({
            attempt: item.attempt,
            status: item.status,
            ...(item.failedStep === undefined ? {} : { failedStep: item.failedStep }),
            ...(item.error === undefined ? {} : { error: item.error }),
            attachments: (item.files ?? []).map((file) => attachment(file.name, file.path)),
          })),
        },
      ],
    } as Parameters<typeof registerRun>[2],
    options.secrets ?? [],
  );
  updateRunStatus(w.inst.db, run.id, "failed");
  return { run, items: listRunArtifacts(w.inst.db, run.id).items };
}

const caseList = (w: World, caseId: string, query = "") => w.inst === L ? lc("GET", `/cases/${caseId}/artifacts${query}`) : as("lead.one", "GET", `/cases/${caseId}/artifacts${query}`);
const gallery = (project: string, query = "") => lc("GET", `/projects/${project}/artifacts${query}`);
const ids = (items: Json[]) => items.map((item) => item.id);

// ---------------------------------------------------------------- setup

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-059b-"));
  tracker = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      trackerCalls.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ iid: 59, web_url: "https://gitlab.example.test/team/app/-/issues/59" }));
    });
  });
  trackerPort = await freePort();
  await new Promise<void>((done) => tracker.listen(trackerPort, "127.0.0.1", done));
  L = await start("local");
  H = await start("hosted", { hosted: true });

  bootstrapAdmin(H.db, "admin", PASSWORD);
  H.db.exec("UPDATE users SET must_change_password = 0");
  const login = async (username: string) => String((await send(H.port, "POST", "/api/v1/auth/login", { json: { username, password: PASSWORD } })).headers["set-cookie"] ?? "").split(";")[0]!;
  cookies.admin = await login("admin");
  const api = (method: string, path: string, json?: unknown) => send(H.port, method, "/api/v1" + path, { cookie: cookies.admin, json });
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const body of [
    { username: "lead.one", password: PASSWORD },
    { username: "member.u", password: PASSWORD },
    { username: "tester", password: PASSWORD },
    { username: "viewer.u", password: PASSWORD },
    { username: "outsider", password: PASSWORD },
    { username: "client.qa", password: PASSWORD, kind: "external", expiresAt: week },
  ])
    assert.equal((await api("POST", "/users", body)).status, 201, body.username);
  H.db.exec("UPDATE users SET must_change_password = 0");
  const testerRole = parse(await api("POST", "/roles", { name: "Tester", permissions: ["manual.execute"] })).id;
  hostedProject = parse(await api("POST", "/projects", { name: "Shop59b", lead: "lead.one" })).id;
  otherProject = parse(await api("POST", "/projects", { name: "Other59b", lead: "outsider" })).id;
  for (const [username, roleId] of [["member.u", "member"], ["tester", testerRole], ["viewer.u", "viewer"], ["client.qa", "viewer"]] as const) setMember(H.db, hostedProject, { username, roleId });
  for (const username of ["lead.one", "member.u", "tester", "viewer.u", "outsider", "client.qa"]) cookies[username] = await login(username);
}, { timeout: 60_000 });

after(async () => {
  for (const instance of instances) await instance.close();
  await new Promise((done) => tracker.close(done));
  await rm(base, { recursive: true, force: true });
});

// ================================================================ AC33-AC35: a case's evidence

test("AC33: a case with results in 3 runs and 1 cycle lists all four newest first with source, run or cycle, date, attempt; no path", async () => {
  const w = localWorld();
  const kase = mkCase(w);
  const cycle = createCycle(w.inst.db, w.project, { name: "Evidence cycle", caseIds: [kase.id] });
  const [r1, r2, r3] = [1, 2, 3].map(() => finishedRun(w, [{ status: "failed", caseId: kase.key }]));
  const rows = [
    runRow(w, r1!.id, { caseKey: kase.key, attempt: 1, resultSeq: 0, at: day(1) }),
    runRow(w, r2!.id, { caseKey: kase.key, attempt: 2, resultSeq: 0, at: day(3) }),
    runRow(w, r3!.id, { caseKey: kase.key, attempt: 1, resultSeq: 0, at: day(2) }),
    itemRow(w, cycle.id, kase.id, { at: day(4) }),
  ];
  const reply = await caseList(w, kase.id);
  assert.equal(reply.status, 200);
  const { total, items } = parse(reply);
  assert.equal(total, 4);
  assert.deepEqual(ids(items), [rows[3]!.id, rows[1]!.id, rows[2]!.id, rows[0]!.id], "newest first");
  assert.deepEqual(items.map((item: Json) => [item.source, item.runId, item.cycleId, item.attempt, item.createdAt]), [
    ["manual", null, cycle.id, null, day(4)],
    ["run", r2!.id, null, 2, day(3)],
    ["run", r3!.id, null, 1, day(2)],
    ["run", r1!.id, null, 1, day(1)],
  ]);
  assert.equal(items[0].cycleName, "Evidence cycle", "a cycle row names its cycle");
  assert.ok(items.slice(1).every((item: Json) => item.cycleName === null), "a run row has no cycle name");
  assert.ok(items.every((item: Json) => item.caseKey === kase.key && !("path" in item)));
  for (const field of [...ARTIFACT_FIELDS, "resultStatus", "failed", "cycleName", "defects"]) assert.ok(items.every((item: Json) => field in item), field + " is on every row");
  assert.ok(items.every((item: Json) => item.sha256 === null), "rows seeded without a hash read null");
});

test("AC33: 51 rows give a first page of 50 and total 51; the second page holds the last one; pages do not overlap and follow created_at, id", async () => {
  const w = localWorld();
  const kase = mkCase(w);
  const run = finishedRun(w, [{ status: "failed", caseId: kase.key }]);
  // Three rows share each created_at, so the order between them is the id.
  for (let at = 0; at < 51; at++) runRow(w, run.id, { caseKey: kase.key, attempt: 1, resultSeq: 0, at: day(1 + Math.floor(at / 3), "10:00:00.000") });
  const first = parse(await caseList(w, kase.id));
  assert.equal(first.total, 51);
  assert.equal(first.items.length, 50, "50 per page by default");
  const second = parse(await caseList(w, kase.id, "?offset=50"));
  assert.deepEqual([second.total, second.items.length], [51, 1]);
  const expected = (w.inst.db.prepare("SELECT id FROM artifacts WHERE project_id = ? AND case_key = ? ORDER BY created_at DESC, id DESC").all(w.project, kase.key) as Array<{ id: string }>).map((row) => row.id);
  assert.deepEqual([...ids(first.items), ...ids(second.items)], expected);
});

test("AC33: limit is clamped to 1-100 and offset to 0 or more, as the run list does", async () => {
  const w = localWorld();
  const kase = mkCase(w);
  const run = finishedRun(w, [{ status: "failed", caseId: kase.key }]);
  for (let at = 0; at < 105; at++) runRow(w, run.id, { caseKey: kase.key, attempt: 1, resultSeq: 0, at: day(1 + (at % 20)) });
  const page = async (query: string) => parse(await caseList(w, kase.id, query));
  assert.equal((await page("?limit=100")).items.length, 100);
  assert.equal((await page("?limit=1000")).items.length, 100, "over 100 gives 100");
  assert.equal((await page("?limit=0")).items.length, 1, "0 gives 1");
  assert.equal((await page("?limit=-4")).items.length, 50, "a negative limit is no limit: the default, as the run list reads it");
  assert.equal((await page("?offset=100")).items.length, 5);
  assert.deepEqual(ids((await page("?offset=-7")).items), ids((await page("")).items), "a negative offset reads from the start");
  assert.equal((await page("?offset=105")).items.length, 0);
  assert.equal((await page("")).total, 105);
});

test("AC33: rows of a queued or running run, rows of another project with the same key and rows with no case key are not in the list", async () => {
  const w = localWorld();
  const kase = mkCase(w);
  const done = finishedRun(w, [{ status: "failed", caseId: kase.key }]);
  const running = finishedRun(w, [{ status: "failed", caseId: kase.key }], "running");
  const queued = createRun(w.inst.db, { projectId: w.project, suiteId: null, label: "queued" });
  const kept = runRow(w, done.id, { caseKey: kase.key, attempt: 1, resultSeq: 0 });
  runRow(w, running.id, { caseKey: kase.key, attempt: 1, resultSeq: 0 });
  runRow(w, queued.id, { caseKey: kase.key, attempt: 1, resultSeq: 0 });
  runRow(w, done.id, { caseKey: null, attempt: 1, resultSeq: 0 });
  const stranger = localWorld();
  const strangerCase = mkCase(stranger, 3, kase.key);
  const strangerRun = finishedRun(stranger, [{ status: "failed", caseId: kase.key }]);
  runRow(stranger, strangerRun.id, { caseKey: kase.key, attempt: 1, resultSeq: 0 });
  const mine = parse(await caseList(w, kase.id));
  assert.deepEqual([mine.total, ids(mine.items)], [1, [kept.id]]);
  const theirs = parse(await caseList(stranger, strangerCase.id));
  assert.equal(theirs.total, 1, "each project's case lists its own project's row only");
  assert.notEqual(theirs.items[0].id, kept.id);
  // A run that ends makes its rows visible at once.
  updateRunStatus(w.inst.db, running.id, "failed");
  assert.equal(parse(await caseList(w, kase.id)).total, 2);
});

test("AC33: an unknown case is 404 not-found", async () => {
  assert.deepEqual(outcome(await lc("GET", `/cases/${UNKNOWN}/artifacts`)), [404, "not-found"]);
});

test("AC34: step=N lists the manual rows of step N and the run rows whose attempt sent failedStep N; the whole-test rows are under step=none", async () => {
  const w = localWorld();
  const kase = mkCase(w, 3);
  const cycle = createCycle(w.inst.db, w.project, { name: "Steps", caseIds: [kase.id] });
  const { items } = await registeredRun(w, kase.key, [
    {
      attempt: 1,
      status: "failed",
      failedStep: 2,
      error: "boom\n    at step two",
      files: [
        { name: "screenshot", path: "t1/shot.png", head: Buffer.concat([PNG, Buffer.from("shot-1")]) },
        { name: "trace", path: "t1/trace.zip", head: Buffer.concat([ZIP, Buffer.from("trace-1")]) },
      ],
    },
    { attempt: 2, status: "passed", files: [{ name: "screenshot", path: "t2/shot2.png", head: Buffer.concat([PNG, Buffer.from("shot-2")]) }] },
  ], { unlisted: [{ path: "t1/test-failed-1.png", head: Buffer.concat([PNG, Buffer.from("scan-1")]) }] });
  const manual = [itemRow(w, cycle.id, kase.id, { step: 2 }), itemRow(w, cycle.id, kase.id, { step: 1 }), itemRow(w, cycle.id, kase.id)];
  const names = async (query: string) => (parse(await caseList(w, kase.id, query)).items as Json[]).map((item) => item.name).sort();
  const byKind = (kind: string, name?: string) => items.find((item) => item.kind === kind && (!name || item.name === name))!;
  assert.deepEqual(await names("?step=2"), ["error-attempt-1.txt", manual[0]!.name, "shot.png", "test-failed-1.png"].sort(), "screenshots and the error of the failed attempt, the PNG the scan inherited, and the manual row of step 2");
  assert.deepEqual(await names("?step=1"), [manual[1]!.name]);
  assert.deepEqual(await names("?step=3"), []);
  assert.deepEqual(await names("?step=none"), [manual[2]!.name, "shot2.png", "trace.zip"].sort(), "the trace covers the whole test, as does a passed attempt");
  assert.equal((parse(await caseList(w, kase.id, "?step=none")).items as Json[]).find((item) => item.kind === "trace").step, null);
  assert.equal(parse(await caseList(w, kase.id)).total, 8, "no filter: every row of the case (the run's logs have no case key)");
  assert.equal(byKind("error").step, 2);
});

test("AC34: a failedStep outside 1-500 or not an integer never becomes a row's step", async () => {
  const w = localWorld();
  const kase = mkCase(w, 3);
  for (const failedStep of [0, 501, 2.5, -1, 100000] as number[]) {
    const { items } = await registeredRun(w, kase.key, [{ attempt: 1, status: "failed", failedStep, error: "x", files: [{ name: "screenshot", path: "a/s.png", head: Buffer.concat([PNG, Buffer.from(String(failedStep))]) }] }]);
    assert.ok(items.length >= 2, "rows are stored all the same");
    assert.ok(items.every((item) => item.step === null), `failedStep ${failedStep} is dropped: ${JSON.stringify(items.map((item) => item.step))}`);
  }
  const edge = await registeredRun(w, kase.key, [{ attempt: 1, status: "failed", failedStep: 500, error: "x", files: [{ name: "screenshot", path: "a/s.png", head: Buffer.concat([PNG, Buffer.from("500")]) }] }]);
  assert.ok(edge.items.filter((item) => item.kind !== "log").every((item) => item.step === 500), "500 is allowed");
});

test("AC35: a row whose step the case does not have is under step=extra and its own number, not under none or steps 1-3; step=0, x, 501 are 400 step", async () => {
  const w = localWorld();
  const kase = mkCase(w, 3);
  const cycle = createCycle(w.inst.db, w.project, { name: "Extra", caseIds: [kase.id] });
  const rows = [1, 2, 3, 9].map((step) => itemRow(w, cycle.id, kase.id, { step }));
  const whole = itemRow(w, cycle.id, kase.id);
  const at = async (query: string) => ids(parse(await caseList(w, kase.id, query)).items);
  assert.deepEqual(await at("?step=extra"), [rows[3]!.id]);
  assert.deepEqual(await at("?step=9"), [rows[3]!.id]);
  assert.deepEqual(await at("?step=none"), [whole.id]);
  for (const [index, step] of [1, 2, 3].entries()) assert.deepEqual(await at("?step=" + step), [rows[index]!.id]);
  for (const bad of ["0", "x", "501", "-1", "1.5", "", "none2", "EXTRA"]) {
    const reply = await caseList(w, kase.id, "?step=" + bad);
    assert.deepEqual([reply.status, parse(reply)], [400, { error: "invalid", field: "step" }], "step=" + bad);
  }
  // "Extra" follows the case as it is now: with 9 steps the row belongs to step 9.
  updateCase(w.inst.db, kase.id, { steps: Array.from({ length: 9 }, (_, index) => ({ action: "a" + index, expected: "ok" })) });
  assert.deepEqual(await at("?step=extra"), []);
  assert.deepEqual(await at("?step=9"), [rows[3]!.id]);
});

// ================================================================ AC36-AC41: the gallery

test("AC36: the gallery lists newest first across runs and cycles, 50 per page, with the next page on request; another project's rows are not in it", async () => {
  const w = localWorld();
  const kase = mkCase(w);
  const cycle = createCycle(w.inst.db, w.project, { name: "Gallery cycle", caseIds: [kase.id] });
  const run = finishedRun(w, [{ status: "failed", caseId: kase.key }]);
  const rows: string[] = [];
  for (let index = 0; index < 55; index++) rows.push((index % 5 === 0 ? itemRow(w, cycle.id, kase.id, { at: day(1 + (index % 28)) }) : runRow(w, run.id, { caseKey: kase.key, attempt: 1, resultSeq: 0, at: day(1 + (index % 28)) })).id);
  const stranger = localWorld();
  runRow(stranger, finishedRun(stranger, [{ status: "failed" }]).id, { at: day(30) });
  const first = parse(await gallery(w.project));
  assert.deepEqual([first.total, first.items.length], [55, 50]);
  const second = parse(await gallery(w.project, "?offset=50"));
  assert.equal(second.items.length, 5);
  const expected = (w.inst.db.prepare("SELECT id FROM artifacts WHERE project_id = ? ORDER BY created_at DESC, id DESC").all(w.project) as Array<{ id: string }>).map((row) => row.id);
  assert.deepEqual([...ids(first.items), ...ids(second.items)], expected);
  assert.deepEqual(new Set(expected), new Set(rows));
  assert.ok(first.items.every((item: Json) => item.projectId === w.project && !("path" in item)));
  assert.ok(first.items.some((item: Json) => item.cycleName === "Gallery cycle"), "a cycle row names its cycle");
  assert.equal(parse(await gallery(w.project, "?limit=1000")).items.length, 55, "limit is clamped to 100, so all 55");
  assert.equal(parse(await gallery(w.project, "?limit=0")).items.length, 1);
  assert.deepEqual(outcome(await lc("GET", `/projects/${UNKNOWN}/artifacts`)), [404, "not-found"]);
});

test("AC36: the gallery leaves out the rows of a queued or running run", async () => {
  const w = localWorld();
  const running = finishedRun(w, [{ status: "failed" }], "running");
  const queued = createRun(w.inst.db, { projectId: w.project, suiteId: null, label: "q" });
  const done = finishedRun(w, [{ status: "failed" }]);
  runRow(w, running.id, { resultSeq: 0 });
  runRow(w, queued.id, { resultSeq: 0 });
  const kept = runRow(w, done.id, { resultSeq: 0 });
  assert.deepEqual(ids(parse(await gallery(w.project)).items), [kept.id]);
  assert.equal(parse(await gallery(w.project)).total, 1);
});

test("AC37: kind=video shows only videos; all nine kinds are accepted and each shows its own; a tenth is 400 kind", async () => {
  const w = localWorld();
  const run = finishedRun(w, [{ status: "failed" }]);
  const byKind = new Map(ARTIFACT_KINDS.map((kind) => [kind, runRow(w, run.id, { kind, resultSeq: 0 }).id]));
  assert.equal(byKind.size, 9);
  for (const kind of ARTIFACT_KINDS) {
    const reply = await gallery(w.project, "?kind=" + kind);
    assert.equal(reply.status, 200, kind);
    assert.deepEqual([parse(reply).total, ids(parse(reply).items)], [1, [byKind.get(kind)!]], kind);
  }
  assert.equal(parse(await gallery(w.project)).total, 9, "no filter shows all nine");
  for (const bad of ["pdf", "VIDEO", "", "video,trace", "screen shot"]) {
    const reply = await gallery(w.project, "?kind=" + encodeURIComponent(bad));
    assert.deepEqual([reply.status, parse(reply)], [400, { error: "invalid", field: "kind" }], JSON.stringify(bad));
  }
});

test("AC38: failed=1 keeps the rows of failed run results and failed manual or auto steps; passed and flaky results, passed steps and a step past the results are left out", async () => {
  const w = localWorld();
  const c1 = mkCase(w, 3);
  const c2 = mkCase(w, 2);
  const c3 = mkCase(w, 2);
  const cycle = createCycle(w.inst.db, w.project, { name: "Failed", caseIds: [c1.id, c2.id, c3.id] });
  const step = (status: string) => ({ status, actual: "" });
  recordResults(w.inst.db, cycle.id, [
    { caseId: c1.id, status: "failed", steps: [step("passed"), step("failed"), step("passed")] },
    { caseId: c2.id, status: "passed", steps: [step("failed"), step("passed")] },
    { caseId: c3.id, status: "passed", steps: [step("passed")] },
  ]);
  const run = finishedRun(w, [{ status: "failed" }, { status: "passed" }, { status: "passed", flaky: true }, { status: "failed" }]);
  const expectFailed = new Set<string>();
  const expectKept = new Set<string>();
  const add = (row: { id: string }, failed: boolean) => (failed ? expectFailed : expectKept).add(row.id);
  add(runRow(w, run.id, { resultSeq: 0, attempt: 1 }), true);
  add(runRow(w, run.id, { resultSeq: 3, attempt: 1, kind: "trace" }), true);
  add(runRow(w, run.id, { resultSeq: 1, attempt: 1 }), false);
  add(runRow(w, run.id, { resultSeq: 2, attempt: 1 }), false);
  add(runRow(w, run.id, { kind: "log" }), false);
  add(itemRow(w, cycle.id, c1.id, { step: 2 }), true);
  add(itemRow(w, cycle.id, c1.id, { step: 1 }), false);
  add(itemRow(w, cycle.id, c1.id, { step: 3 }), false);
  add(itemRow(w, cycle.id, c1.id, { step: 9 }), false);
  add(itemRow(w, cycle.id, c1.id), true);
  add(itemRow(w, cycle.id, c1.id, { source: "auto", kind: "screenshot", step: 2, type: "image/jpeg" }), true);
  add(itemRow(w, cycle.id, c2.id, { step: 1 }), true);
  add(itemRow(w, cycle.id, c2.id, { step: 2 }), false);
  add(itemRow(w, cycle.id, c2.id), false);
  add(itemRow(w, cycle.id, c3.id, { step: 2 }), false);
  add(itemRow(w, cycle.id, c3.id), false);
  const failed = parse(await gallery(w.project, "?failed=1"));
  assert.deepEqual(new Set(ids(failed.items)), expectFailed);
  assert.equal(failed.total, expectFailed.size);
  const all = parse(await gallery(w.project));
  assert.equal(all.total, expectFailed.size + expectKept.size);
  for (const item of all.items as Json[]) assert.equal(item.failed, expectFailed.has(item.id), `failed flag of ${item.name} (${item.source}, step ${item.step})`);
  assert.deepEqual(new Set((all.items as Json[]).filter((item) => item.resultStatus !== null).map((item) => `${item.resultSeq}:${item.resultStatus}`)), new Set(["0:failed", "1:passed", "2:flaky", "3:failed"]), "a flaky result reads flaky");
  for (const bad of ["0", "true", "", "2", "yes"]) {
    const reply = await gallery(w.project, "?failed=" + bad);
    assert.deepEqual([reply.status, parse(reply)], [400, { error: "invalid", field: "failed" }], JSON.stringify(bad));
  }
});

test("AC39: an environment filter shows only rows recorded on that name; the choices list every name of the project, sorted, whatever the filters", async () => {
  const w = localWorld();
  const run = finishedRun(w, [{ status: "failed" }]);
  const staging = runRow(w, run.id, { resultSeq: 0, environment: "staging" });
  const prod = runRow(w, run.id, { resultSeq: 0, environment: "prod" });
  runRow(w, run.id, { resultSeq: 0, environment: "Staging 2" });
  const none = runRow(w, run.id, { resultSeq: 0, environment: null });
  const stranger = localWorld();
  runRow(stranger, finishedRun(stranger, [{ status: "failed" }]).id, { environment: "other-project-env" });
  const at = async (query: string) => parse(await gallery(w.project, query));
  assert.deepEqual(ids((await at("?environment=staging")).items), [staging.id], "the whole name, not a prefix");
  assert.deepEqual(ids((await at("?environment=prod")).items), [prod.id]);
  assert.deepEqual((await at("?environment=nope")).items, []);
  assert.equal((await at("?environment=nope")).total, 0);
  assert.deepEqual((await at("?environment=staging")).environments, ["Staging 2", "prod", "staging"], "independent of the filter, null names left out, other projects not shown");
  assert.deepEqual((await at("?kind=video")).environments, ["Staging 2", "prod", "staging"]);
  assert.ok((await at("")).items.some((item: Json) => item.id === none.id));
  assert.equal((await at("?environment=" + "n".repeat(100))).total, 0, "100 characters are allowed");
  for (const bad of ["", "n".repeat(101)]) {
    const reply = await gallery(w.project, "?environment=" + bad);
    assert.deepEqual([reply.status, parse(reply)], [400, { error: "invalid", field: "environment" }], bad.length + " characters");
  }
});

test("AC39: the environment choices are at most 100 names", async () => {
  const w = localWorld();
  const run = finishedRun(w, [{ status: "failed" }]);
  transaction(w.inst.db, () => {
    for (let index = 0; index < 120; index++) runRow(w, run.id, { resultSeq: 0, environment: "env-" + String(index).padStart(3, "0") });
  });
  const { environments } = parse(await gallery(w.project));
  assert.equal(environments.length, 100);
  assert.deepEqual(environments, [...environments].sort());
});

test("AC40: from and to are inclusive days (UTC); same day, one end only, and the first and last instant of a day", async () => {
  const w = localWorld();
  const run = finishedRun(w, [{ status: "failed" }]);
  const stamps: Record<string, string> = {
    before: "2026-03-09T23:59:59.999Z",
    start: "2026-03-10T00:00:00.000Z",
    end: "2026-03-10T23:59:59.999Z",
    next: "2026-03-11T00:00:00.000Z",
    later: "2026-03-12T12:00:00.000Z",
  };
  const rows = Object.fromEntries(Object.entries(stamps).map(([name, at]) => [name, runRow(w, run.id, { resultSeq: 0, at }).id]));
  const at = async (query: string) => new Set(ids(parse(await gallery(w.project, query)).items));
  const names = (set: Set<string>) => Object.keys(rows).filter((name) => set.has(rows[name]!));
  assert.deepEqual(names(await at("?from=2026-03-10&to=2026-03-10")), ["start", "end"], "a single day holds its first and last instant");
  assert.deepEqual(names(await at("?from=2026-03-10")), ["start", "end", "next", "later"]);
  assert.deepEqual(names(await at("?to=2026-03-10")), ["before", "start", "end"], "to is inclusive");
  assert.deepEqual(names(await at("?from=2026-03-10&to=2026-03-11")), ["start", "end", "next"]);
  assert.deepEqual(names(await at("?from=2026-03-13")), []);
  for (const query of ["?from=2026-03-11&to=2026-03-10", "?from=2026-13-01", "?to=2026-00-10", "?from=26-03-10", "?from=2026-3-1", "?to=yesterday", "?from=2026-03-10T00:00:00Z"]) {
    const reply = await gallery(w.project, query);
    assert.deepEqual([reply.status, parse(reply)], [400, { error: "invalid", field: "range" }], query);
  }
});

test("AC41: filters that match nothing answer 200 with no items and a total of 0 (the text is in the e2e)", async () => {
  const w = localWorld();
  const run = finishedRun(w, [{ status: "passed" }]);
  runRow(w, run.id, { resultSeq: 0, kind: "screenshot", environment: "staging" });
  const reply = await gallery(w.project, "?kind=video&failed=1&environment=staging");
  assert.deepEqual([reply.status, parse(reply).total, parse(reply).items], [200, 0, []]);
  const empty = parse(await gallery(localWorld().project));
  assert.deepEqual([empty.total, empty.items, empty.environments], [0, [], []]);
});

// PERF: the bound is the spec's (criterion 42). In process, so the CPU time of the whole request (server, client and JSON)
// is measured, not the wall time. Alone (measured): 156 ms of CPU for the unfiltered first page, 47 to 109 ms filtered;
// the whole test about 6 s with its seeding. The gate keeps the small-fixture twins above (AC33, AC36) with no time assertion.
test("PERF: AC42: a project of 10,000 artifacts opens its gallery's first page, 50 items, in under 1 s of CPU time", { timeout: 120_000 }, async (t) => {
  const w = localWorld();
  const runs = Array.from({ length: 50 }, () => finishedRun(w, Array.from({ length: 10 }, (_, index) => ({ status: index % 4 === 0 ? ("failed" as const) : ("passed" as const) }))));
  const insert = w.inst.db.prepare(
    `INSERT INTO artifacts (id, project_id, source, kind, run_id, result_seq, case_key, step, attempt, environment, name, type, size, path, created_at)
     VALUES (?, ?, 'run', ?, ?, ?, ?, ?, 1, ?, ?, 'image/png', 100, ?, ?)`,
  );
  const environments = ["staging", "prod", "qa"];
  const start = Date.parse("2026-01-01T00:00:00.000Z");
  transaction(w.inst.db, () => {
    for (let index = 0; index < 10_000; index++) {
      const run = runs[index % 50]!.id;
      insert.run(randomUUID(), w.project, ARTIFACT_KINDS[index % 9]!, run, index % 10, "PF-" + (index % 40), index % 7 === 0 ? null : 1 + (index % 5), environments[index % 3]!, `p${index}.png`, `artifacts/${run}/p${index}.png`, new Date(start + index * 1000).toISOString());
    }
  });
  for (const query of ["", "?failed=1", "?kind=screenshot&environment=staging"]) {
    const before = process.cpuUsage();
    const reply = await gallery(w.project, query);
    const spent = process.cpuUsage(before);
    const ms = (spent.user + spent.system) / 1000;
    t.diagnostic(`gallery ${query || "(no filter)"}: ${Math.round(ms)} ms of CPU time`);
    assert.equal(reply.status, 200);
    assert.equal(parse(reply).items.length, 50, query);
    assert.ok(ms < 1000, `the first page took ${Math.round(ms)} ms of CPU time (bound 1000 ms) ${query}`);
  }
  assert.equal(parse(await gallery(w.project)).total, 10_000);
});

// ================================================================ AC44-AC47: the bundle

/** One failed test with two attempts: the files, errors and a second file of the same name in one attempt. */
async function bundleRun(w: World, options: { record?: RunRecord | null } = {}) {
  const kase = mkCase(w, 3);
  const bytes = {
    shot1: Buffer.concat([PNG, Buffer.from("attempt-one-shot " + CANARY)]),
    trace1: Buffer.concat([ZIP, Buffer.from("attempt-one-trace")]),
    shot2: Buffer.concat([PNG, Buffer.from("attempt-two-shot")]),
    other2: Buffer.concat([PNG, Buffer.from("attempt-two-same-name")]),
    video2: Buffer.concat([WEBM, Buffer.from("attempt-two-video")]),
  };
  const made = await registeredRun(
    w,
    kase.key,
    [
      { attempt: 1, status: "failed", failedStep: 2, error: "first failure\n    at one", files: [{ name: "screenshot", path: "a1/shot.png", head: bytes.shot1 }, { name: "trace", path: "a1/trace.zip", head: bytes.trace1 }] },
      {
        attempt: 2,
        status: "failed",
        failedStep: 3,
        error: "second failure\n    at two",
        files: [
          { name: "screenshot", path: "a2/shot.png", head: bytes.shot2 },
          { name: "screenshot", path: "a2b/shot.png", head: bytes.other2 },
          { name: "video", path: "a2/video.webm", head: bytes.video2 },
        ],
      },
    ],
    { logs: { stdout: "whole run output\n", stderr: "" }, record: options.record ?? { environment: { id: "e", name: "staging", baseUrl: "https://s.example.test", production: false }, appVersion: { version: "1.4.0", commit: null }, testCommit: { sha: COMMIT, dirty: false }, notFound: [] } },
  );
  return { ...made, kase, bytes };
}
const bundleOf = (w: World, runId: string, seq: number) => (w.inst === L ? lc("GET", `/runs/${runId}/results/${seq}/bundle`) : as("lead.one", "GET", `/runs/${runId}/results/${seq}/bundle`));

test("AC44: a failed result's bundle is a zip of summary.json, error.txt and the files of every attempt, byte for byte, streamed with no length", async () => {
  const w = localWorld();
  const { run, items, kase, bytes } = await bundleRun(w);
  const reply = await bundleOf(w, run.id, 0);
  assert.equal(reply.status, 200, reply.body.toString().slice(0, 200));
  assert.equal(reply.headers["content-type"], "application/zip");
  assert.equal(reply.headers["content-disposition"], `attachment; filename="evidence-${run.id}-0.zip"`);
  assert.equal(reply.headers["content-length"], undefined, "streamed, not sized up front");
  assert.equal(reply.headers["transfer-encoding"], "chunked");
  const entries = await unzip(reply.body);
  const names = entries.map((entry) => entry.name);
  assert.deepEqual(names.slice(0, 2), ["summary.json", "error.txt"], "the two documents come first");
  for (const entry of entries) assert.equal(entry.crc, crc32(entry.data), entry.name + ": the declared CRC is the data's");
  const files = names.slice(2);
  assert.deepEqual([...files].sort(), ["attempt-1/error-attempt-1.txt", "attempt-1/shot.png", "attempt-1/trace.zip", "attempt-2/error-attempt-2.txt", "attempt-2/shot-2.png", "attempt-2/shot.png", "attempt-2/video.webm"], "every row of the result is a file, the errors too; a repeated name gets -2 before its extension");
  assert.ok(files.findIndex((name) => name.startsWith("attempt-2/")) > files.findLastIndex((name) => name.startsWith("attempt-1/")), "attempt 1 before attempt 2");
  const data = (name: string) => entries.find((entry) => entry.name === name)!.data;
  assert.deepEqual(data("attempt-1/shot.png"), bytes.shot1);
  assert.deepEqual(data("attempt-1/trace.zip"), bytes.trace1);
  assert.deepEqual(data("attempt-2/video.webm"), bytes.video2);
  assert.deepEqual([data("attempt-2/shot.png"), data("attempt-2/shot-2.png")].map((buffer) => buffer.toString("latin1").slice(8)).sort(), ["attempt-two-same-name", "attempt-two-shot"]);
  assert.ok(!names.some((name) => /stdout|stderr|\.log$/.test(name)), "the whole run's logs are not in a result's bundle");

  const summary = JSON.parse(data("summary.json").toString("utf8"));
  assert.deepEqual(Object.keys(summary).sort(), ["artifacts", "leftOut", "result", "run"]);
  assert.deepEqual(summary.run, { id: run.id, label: getRunLabel(w, run.id), status: "failed", environment: "staging", appVersion: "1.4.0", testCommit: COMMIT });
  assert.deepEqual(summary.result, { seq: 0, caseKey: kase.key, caseVersion: 1, title: `${kase.key} flows`, status: "failed" });
  assert.deepEqual(summary.leftOut, []);
  const mine = items.filter((item) => item.resultSeq === 0 && item.kind !== "error");
  assert.equal(summary.artifacts.length, mine.length + 2, "every file and both errors, and no log");
  for (const entry of summary.artifacts) {
    for (const field of ARTIFACT_FIELDS) assert.ok(field in entry, field + " is in the summary");
    assert.ok(!("path" in entry), "never path");
    assert.equal(typeof entry.file, "string");
    assert.match(entry.sha256, /^[0-9a-f]{64}$/, "the registered hash travels with the file");
    if (entry.kind !== "error") {
      assert.match(entry.file, /^attempt-[12]\/|^run\//);
      assert.ok(names.includes(entry.file), entry.file + " is an entry");
    }
  }
  assert.deepEqual(new Set(summary.artifacts.map((entry: Json) => entry.id)), new Set(items.filter((item) => item.resultSeq === 0).map((item) => item.id)));
  assert.equal(summary.artifacts.find((entry: Json) => entry.name === "shot.png" && entry.attempt === 1).sha256, sha(bytes.shot1));

  const error = data("error.txt").toString("utf8");
  assert.ok(error.indexOf("Attempt 1") >= 0 && error.indexOf("first failure") > error.indexOf("Attempt 1"), "attempt 1 under its line");
  assert.ok(error.indexOf("Attempt 2") > error.indexOf("first failure") && error.indexOf("second failure") > error.indexOf("Attempt 2"), "attempt 2 after it");
});
function getRunLabel(w: World, runId: string): string {
  return (w.inst.db.prepare("SELECT label FROM runs WHERE id = ?").get(runId) as { label: string }).label;
}

test("AC44: error.txt falls back to the result's message, then to 'No error recorded.'; a result with no files still gets a bundle; other results' files stay out", async () => {
  const w = localWorld();
  const kase = mkCase(w, 2);
  const run = finishedRun(w, [{ status: "failed", caseId: kase.key, message: "only a message" }, { status: "failed", caseId: "NOPE-1" }, { status: "failed", caseId: kase.key }], "running");
  updateRunStatus(w.inst.db, run.id, "failed");
  const other = runRow(w, run.id, { resultSeq: 2, attempt: 1, caseKey: kase.key });
  await mkdir(dirname(join(w.inst.dir, getArtifact(w.inst.db, other.id).path)), { recursive: true });
  await writeFile(join(w.inst.dir, getArtifact(w.inst.db, other.id).path), PNG);
  const read = async (seq: number) => {
    const reply = await bundleOf(w, run.id, seq);
    assert.equal(reply.status, 200, "seq " + seq);
    const entries = await unzip(reply.body);
    return { entries, error: entries.find((entry) => entry.name === "error.txt")!.data.toString("utf8"), summary: JSON.parse(entries.find((entry) => entry.name === "summary.json")!.data.toString("utf8")) };
  };
  const first = await read(0);
  assert.match(first.error, /only a message/);
  assert.deepEqual(first.entries.map((entry) => entry.name), ["summary.json", "error.txt"]);
  assert.deepEqual(first.summary.artifacts, []);
  assert.equal((await read(1)).error, "No error recorded.");
  assert.equal((await read(1)).summary.result.caseKey, null, "a title with no known case: null key");
  const third = await read(2);
  assert.deepEqual(third.summary.artifacts.map((entry: Json) => entry.id), [other.id], "only rows of that result");
  assert.ok(!first.summary.artifacts.some((entry: Json) => entry.id === other.id));
});

test("AC45: over the bundle limit the largest video leaves first, then the other videos, then traces; summary.json lists them with reason size", async () => {
  const w = localWorld();
  const kase = mkCase(w, 2);
  // The trace is the largest file, so videos leave first by kind and not by size.
  const { run, items } = await registeredRun(w, kase.key, [
    {
      attempt: 1,
      status: "failed",
      error: "x",
      files: [
        { name: "video", path: "a/big.webm", head: WEBM, size: 3 * MiB },
        { name: "video", path: "a/small.webm", head: WEBM, size: 1 * MiB },
        { name: "trace", path: "a/trace.zip", head: ZIP, size: 4 * MiB },
        { name: "screenshot", path: "a/shot.png", head: PNG, size: MiB / 2 },
      ],
    },
  ]);
  const size = (name: string) => items.find((item) => item.name === name)!.size;
  const original = LIMITS.bundle;
  try {
    LIMITS.bundle = 6 * MiB;
    const one = await bundleOf(w, run.id, 0);
    assert.equal(one.status, 200);
    const sumOne = JSON.parse((await unzip(one.body)).find((entry) => entry.name === "summary.json")!.data.toString("utf8"));
    assert.deepEqual(sumOne.leftOut.map((entry: Json) => [entry.name, entry.kind, entry.size, entry.reason]), [["big.webm", "video", size("big.webm"), "size"]], "8.5 MiB over 6: the biggest video alone");
    assert.deepEqual(new Set(Object.keys(sumOne.leftOut[0])), new Set(["id", "name", "kind", "size", "reason"]));
    assert.ok(!sumOne.artifacts.some((entry: Json) => entry.name === "big.webm"), "a file left out is not in the artifacts");
    assert.ok(sumOne.artifacts.some((entry: Json) => entry.name === "trace.zip"));

    LIMITS.bundle = Math.floor(3.5 * MiB);
    const two = await bundleOf(w, run.id, 0);
    const entriesTwo = await unzip(two.body);
    const sumTwo = JSON.parse(entriesTwo.find((entry) => entry.name === "summary.json")!.data.toString("utf8"));
    assert.deepEqual(new Set(sumTwo.leftOut.map((entry: Json) => `${entry.name}:${entry.reason}`)), new Set(["big.webm:size", "small.webm:size", "trace.zip:size"]), "both videos, then the trace");
    assert.deepEqual(entriesTwo.map((entry) => entry.name).filter((name) => name.startsWith("attempt-") && !name.includes("/error-")), ["attempt-1/shot.png"], "the screenshot stays");

    const total = items.reduce((sum, item) => sum + item.size, 0);
    const leftOutAt = async (_limit: number) => JSON.parse((await unzip((await bundleOf(w, run.id, 0)).body)).find((entry) => entry.name === "summary.json")!.data.toString("utf8")).leftOut as Json[];
    LIMITS.bundle = total;
    assert.deepEqual(await leftOutAt(total), [], "a bundle exactly at the limit is whole");
    LIMITS.bundle = total - 1;
    assert.deepEqual((await leftOutAt(total - 1)).map((entry) => entry.name), ["big.webm"], "one byte over: the largest video goes");
  } finally {
    LIMITS.bundle = original;
  }
  assert.equal(LIMITS.bundle, 200 * MiB, "the limit is 200 MiB");
});

test("AC45: a file that is gone from the disk is left out with reason missing and the rest is sent", async () => {
  const w = localWorld();
  const kase = mkCase(w, 2);
  const { run, items } = await registeredRun(w, kase.key, [
    { attempt: 1, status: "failed", error: "x", files: [{ name: "screenshot", path: "a/gone.png", head: Buffer.concat([PNG, Buffer.from("gone")]) }, { name: "screenshot", path: "a/here.png", head: Buffer.concat([PNG, Buffer.from("here")]) }] },
  ]);
  await unlink(join(w.inst.dir, "artifacts", run.id, "a", "gone.png"));
  const reply = await bundleOf(w, run.id, 0);
  assert.equal(reply.status, 200);
  const entries = await unzip(reply.body);
  assert.deepEqual(entries.map((entry) => entry.name).filter((name) => name.startsWith("attempt-") && !name.includes("/error-")), ["attempt-1/here.png"]);
  const summary = JSON.parse(entries.find((entry) => entry.name === "summary.json")!.data.toString("utf8"));
  assert.deepEqual(summary.leftOut.map((entry: Json) => [entry.id, entry.name, entry.reason]), [[items.find((item) => item.name === "gone.png")!.id, "gone.png", "missing"]]);
});

test("AC44: a stored name that is not a safe entry name never makes an unsafe archive", async () => {
  const w = localWorld();
  const kase = mkCase(w, 2);
  const { run, items } = await registeredRun(w, kase.key, [{ attempt: 1, status: "failed", error: "x", files: [{ name: "screenshot", path: "a/ok.png", head: Buffer.concat([PNG, Buffer.from("ok")]) }] }]);
  w.inst.db.prepare("UPDATE artifacts SET name = ? WHERE id = ?").run("..\\..\\evil/../x.png", items.find((item) => item.name === "ok.png")!.id);
  const reply = await bundleOf(w, run.id, 0);
  if (reply.status === 200) {
    for (const entry of await unzip(reply.body)) assert.ok(!/(^|\/)\.\.(\/|$)|^\/|\\/.test(entry.name), "unsafe entry name: " + entry.name);
  } else assert.ok(reply.status >= 400 && reply.status < 600, "refused whole: " + reply.status);
});

test("AC47: a successful download writes one artifact.bundle audit row with project, result, count and size, the local tester as actor and no content", async () => {
  const w = localWorld();
  const { run, kase, bytes, items } = await bundleRun(w);
  const before = listAudit(w.inst.db, 500).filter((entry) => entry.action === "artifact.bundle").length;
  const reply = await bundleOf(w, run.id, 0);
  assert.equal(reply.status, 200);
  const rows = listAudit(w.inst.db, 500).filter((entry) => entry.action === "artifact.bundle");
  assert.equal(rows.length - before, 1, "one row per download");
  const row = rows.find((entry) => entry.target === run.id)!;
  // Every row of the result is a file of the bundle, the two error texts included.
  const rowsOf = items.filter((item) => item.resultSeq === 0);
  const sent = Object.values(bytes).reduce((sum, buffer) => sum + buffer.length, 0) + rowsOf.filter((item) => item.kind === "error").reduce((sum, item) => sum + item.size, 0);
  assert.deepEqual(row.detail, { projectId: w.project, seq: 0, caseKey: kase.key, files: rowsOf.length, size: sent });
  assert.equal(rowsOf.length, 7);
  assert.equal(row.projectId, w.project);
  assert.equal(row.actor?.kind, "local", "local mode: no account");
  assert.ok(!JSON.stringify(listAudit(w.inst.db, 500)).includes(CANARY), "the content is never logged");
  assert.ok(!("path" in row.detail));
  // A refused request writes nothing.
  assert.equal((await bundleOf(w, run.id, 9)).status, 404);
  assert.equal(listAudit(w.inst.db, 500).filter((entry) => entry.action === "artifact.bundle").length - before, 1);
});

test("AC47: with files left out, the audit row counts only the files sent and their bytes", async () => {
  const w = localWorld();
  const kase = mkCase(w, 2);
  const { run, items } = await registeredRun(w, kase.key, [
    { attempt: 1, status: "failed", error: "x", files: [{ name: "video", path: "a/v.webm", head: WEBM, size: 2 * MiB }, { name: "screenshot", path: "a/s.png", head: PNG, size: 1000 }] },
  ]);
  const original = LIMITS.bundle;
  try {
    LIMITS.bundle = MiB;
    assert.equal((await bundleOf(w, run.id, 0)).status, 200);
  } finally {
    LIMITS.bundle = original;
  }
  const row = listAudit(w.inst.db, 500).find((entry) => entry.action === "artifact.bundle" && entry.target === run.id)!;
  const sentRows = items.filter((item) => item.name === "s.png" || item.kind === "error");
  assert.deepEqual([row.detail.files, row.detail.size], [sentRows.length, sentRows.reduce((sum, item) => sum + item.size, 0)], "the screenshot and the error text; the video was left out");
  assert.equal(sentRows.length, 2);
});

test("AC46: a bundle of an unknown run, an unknown result, a result seq of six digits and a run that has not ended is 404", async () => {
  const w = localWorld();
  const { run } = await bundleRun(w);
  const unfinished = finishedRun(w, [{ status: "failed" }], "running");
  runRow(w, unfinished.id, { resultSeq: 0 });
  assert.deepEqual(outcome(await bundleOf(w, run.id, 1)), [404, "not-found"], "unknown seq");
  assert.deepEqual(outcome(await bundleOf(w, run.id, 99999)), [404, "not-found"]);
  assert.deepEqual(outcome(await bundleOf(w, "RUN-20260101T000000Z-DEADBEEF", 0)), [404, "not-found"], "unknown run");
  assert.deepEqual(outcome(await bundleOf(w, unfinished.id, 0)), [404, "not-found"], "running");
  assert.equal((await bundleOf(w, run.id, 100000)).status, 404, "no route for six digits");
  const queued = createRun(w.inst.db, { projectId: w.project, suiteId: null, label: "q" });
  assert.deepEqual(outcome(await bundleOf(w, queued.id, 0)), [404, "not-found"], "queued");
});

// ================================================================ hosted: access, testCommit, audit actor

interface HostedSeed {
  kase: { id: string; key: string };
  run: { id: string };
  defect: { id: string; key: string };
  items: Json[];
  cycle: { id: string };
}
let seeded: HostedSeed | undefined;
async function hostedSeed(): Promise<HostedSeed> {
  if (seeded) return seeded;
  const w: World = { inst: H, project: hostedProject };
  const made = await bundleRun(w);
  const cycle = createCycle(H.db, hostedProject, { name: "Hosted cycle", caseIds: [made.kase.id] });
  const defect = linkDefect(H.db, hostedProject, { key: "HD-1", url: "https://tracker.example.test/HD-1", title: "Hosted defect" });
  attachArtifacts(H.db, defect.id, [made.items.find((item) => item.kind === "screenshot")!.id]);
  return (seeded = { kase: made.kase, run: made.run, defect, items: made.items, cycle });
}
let foreign: { run: string; artifact: string; defect: string; kase: string } | undefined;
async function foreignSeed() {
  if (foreign) return foreign;
  const w: World = { inst: H, project: otherProject };
  const kase = mkCase(w, 2);
  const run = finishedRun(w, [{ status: "failed", caseId: kase.key }]);
  const row = runRow(w, run.id, { caseKey: kase.key, attempt: 1, resultSeq: 0 });
  return (foreign = { run: run.id, artifact: row.id, defect: linkDefect(H.db, otherProject, { key: "OD-1" }).id, kase: kase.id });
}
/** The five reads, as a list of [name, path] for the account sweeps. */
const reads = (s: HostedSeed) => [
  ["case list", `/cases/${s.kase.id}/artifacts`],
  ["gallery", `/projects/${hostedProject}/artifacts`],
  ["bundle", `/runs/${s.run.id}/results/0/bundle`],
  ["defect list", `/defects/${s.defect.id}/artifacts`],
] as const;
const attachPath = (s: HostedSeed) => `/defects/${s.defect.id}/artifacts`;

test("AC46: without a session every new evidence route answers 401 login-required", async () => {
  const s = await hostedSeed();
  for (const [name, path] of reads(s)) assert.deepEqual(outcome(await as(null, "GET", path)), [401, "login-required"], name);
  assert.deepEqual(outcome(await as(null, "POST", attachPath(s), { artifactIds: [s.items[0].id] })), [401, "login-required"], "attach");
});

test("AC46: an external account gets 403 forbidden on the case list, gallery, bundle, defect list and attach; nothing is written", async () => {
  const s = await hostedSeed();
  const audits = listAudit(H.db, 1000).length;
  const attached = () => (H.db.prepare("SELECT COUNT(*) AS n FROM artifact_defects WHERE defect_id = ?").get(s.defect.id) as { n: number }).n;
  const linked = attached();
  for (const [name, path] of reads(s)) assert.deepEqual(outcome(await as("client.qa", "GET", path)), [403, "forbidden"], name);
  assert.deepEqual(outcome(await as("client.qa", "POST", attachPath(s), { artifactIds: [s.items[0].id] })), [403, "forbidden"], "attach");
  assert.equal(listAudit(H.db, 1000).length, audits, "no bundle or attach audit row");
  assert.equal(attached(), linked, "nothing attached");
});

test("AC46: a non-member gets 404 not-found on the five routes, as the project stays hidden", async () => {
  const s = await hostedSeed();
  for (const [name, path] of reads(s)) assert.deepEqual(outcome(await as("outsider", "GET", path)), [404, "not-found"], name);
  assert.deepEqual(outcome(await as("outsider", "POST", attachPath(s), { artifactIds: [s.items[0].id] })), [404, "not-found"], "attach");
});

test("AC46, TB-063: a Viewer reads the case list, gallery, bundle and defect list and the run list, all with testCommit null; a Member and the lead see the commit on the same rows", async () => {
  const s = await hostedSeed();
  const commitsOf = (reply: Reply): Array<string | null> => (parse(reply).items as Json[]).map((item) => item.testCommit);
  const paths = [...reads(s).filter(([name]) => name !== "bundle").map(([name, path]) => [name, path] as const), ["run list", `/runs/${s.run.id}/artifacts`] as const];
  for (const [name, path] of paths) {
    const viewer = await as("viewer.u", "GET", path);
    assert.equal(viewer.status, 200, name);
    assert.ok(commitsOf(viewer).length > 0 && commitsOf(viewer).every((commit) => commit === null), name + ": Viewer reads null");
    for (const who of ["member.u", "lead.one", "admin"]) {
      const full = await as(who, "GET", path);
      assert.equal(full.status, 200, `${name} (${who})`);
      assert.ok(commitsOf(full).some((commit) => commit === COMMIT), `${name}: ${who} sees the commit`);
    }
  }
  const summary = async (who: string) => JSON.parse((await unzip((await as(who, "GET", `/runs/${s.run.id}/results/0/bundle`)).body)).find((entry) => entry.name === "summary.json")!.data.toString("utf8"));
  const viewer = await summary("viewer.u");
  assert.equal(viewer.run.testCommit, null, "run.testCommit");
  assert.ok(viewer.artifacts.length > 0 && viewer.artifacts.every((entry: Json) => entry.testCommit === null), "every artifact");
  const member = await summary("member.u");
  assert.equal(member.run.testCommit, COMMIT);
  assert.ok(member.artifacts.every((entry: Json) => entry.testCommit === COMMIT));
  assert.ok(!JSON.stringify(viewer).includes(COMMIT), "the commit is nowhere in the Viewer's summary");
  // A Viewer's bundle carries the files like a member's.
  assert.equal((await unzip((await as("viewer.u", "GET", `/runs/${s.run.id}/results/0/bundle`)).body)).length, (await unzip((await as("member.u", "GET", `/runs/${s.run.id}/results/0/bundle`)).body)).length);
});

test("AC47: in hosted mode the bundle's audit row names the account", async () => {
  const s = await hostedSeed();
  assert.equal((await as("member.u", "GET", `/runs/${s.run.id}/results/0/bundle`)).status, 200);
  const rows = listAudit(H.db, 1000).filter((entry) => entry.action === "artifact.bundle" && entry.actor?.name === "member.u");
  assert.ok(rows.length >= 1);
  assert.deepEqual([rows[0]!.actor?.kind, rows[0]!.projectId, rows[0]!.target], ["account", hostedProject, s.run.id]);
});

test("AC46: a member of one project reads nothing of another project's case, gallery, defect or bundle", async () => {
  await hostedSeed();
  const f = await foreignSeed();
  for (const path of [`/cases/${f.kase}/artifacts`, `/projects/${otherProject}/artifacts`, `/defects/${f.defect}/artifacts`, `/runs/${f.run}/results/0/bundle`])
    for (const who of ["member.u", "lead.one", "viewer.u"]) assert.deepEqual(outcome(await as(who, "GET", path)), [404, "not-found"], `${who} ${path}`);
  assert.equal(parse(await as("outsider", "GET", `/projects/${otherProject}/artifacts`)).total, 1, "its own member reads it");
});

// ================================================================ AC48, AC50, AC51: evidence on a defect

/** `count` run rows of one fresh finished run and a fresh defect, local. */
function attachWorld(count: number) {
  const w = localWorld();
  const run = finishedRun(w, [{ status: "failed" }]);
  const rows = Array.from({ length: count }, (_, index) => runRow(w, run.id, { resultSeq: 0, attempt: 1, at: day(1 + (index % 28), "08:00:00.000") }));
  const defect = linkDefect(w.inst.db, w.project, { key: uniq("QA-"), url: "https://tracker.example.test/x", title: "Defect" });
  return { w, rows, defect };
}
const attach = (defectId: string, artifactIds: unknown) => lc("POST", `/defects/${defectId}/artifacts`, { artifactIds });
const links = (defectId: string) => (L.db.prepare("SELECT artifact_id FROM artifact_defects WHERE defect_id = ? ORDER BY created_at, artifact_id").all(defectId) as Array<{ artifact_id: string }>).map((row) => row.artifact_id);

test("AC48: up to 20 artifacts attach to a defect; the defect lists them in attach order and each listing of the artifact names the defect", async () => {
  const { w, rows, defect } = attachWorld(20);
  const first = await attach(defect.id, ids(rows.slice(0, 12)));
  assert.equal(first.status, 200, first.body.toString());
  assert.deepEqual(new Set(ids(parse(first).items)), new Set(ids(rows.slice(0, 12))), "the answer lists every artifact attached after the call");
  const second = await attach(defect.id, ids(rows.slice(8)));
  assert.equal(second.status, 200);
  assert.equal(parse(second).items.length, 20, "an id already attached is a no-op, the others are added");
  assert.equal(links(defect.id).length, 20);
  const listed = parse(await lc("GET", `/defects/${defect.id}/artifacts`));
  assert.deepEqual(ids(listed.items), links(defect.id), "created_at, then artifact id");
  assert.deepEqual(Object.keys(listed), ["items"]);
  // The order is the link time: moving it moves the artifact.
  const reversed = [...links(defect.id)].reverse();
  reversed.forEach((id, index) => L.db.prepare("UPDATE artifact_defects SET created_at = ? WHERE defect_id = ? AND artifact_id = ?").run(day(1 + index, "09:00:00.000"), defect.id, id));
  assert.deepEqual(ids(parse(await lc("GET", `/defects/${defect.id}/artifacts`)).items), reversed);
  assert.ok(parse(await lc("GET", `/defects/${defect.id}/artifacts`)).items.every((item: Json) => item.defects.some((entry: Json) => entry.id === defect.id)));
  // The gallery shows the defect on each row; the case list too.
  const gal = parse(await gallery(w.project, "?limit=100"));
  assert.equal(gal.total, 20);
  for (const item of gal.items as Json[]) assert.deepEqual(item.defects, [{ id: defect.id, key: defect.key, url: "https://tracker.example.test/x" }]);
});

test("AC48: an artifact on two defects lists both in the order they were attached; the case list shows them", async () => {
  const w = localWorld();
  const kase = mkCase(w);
  const run = finishedRun(w, [{ status: "failed", caseId: kase.key }]);
  const row = runRow(w, run.id, { caseKey: kase.key, attempt: 1, resultSeq: 0 });
  const [one, two] = [linkDefect(L.db, w.project, { key: uniq("QA-") }), linkDefect(L.db, w.project, { key: uniq("QA-"), url: "https://t.example.test/2" })];
  assert.equal((await attach(one.id, [row.id])).status, 200);
  assert.equal((await attach(two.id, [row.id])).status, 200);
  L.db.prepare("UPDATE artifact_defects SET created_at = ? WHERE defect_id = ?").run(day(1), two.id);
  L.db.prepare("UPDATE artifact_defects SET created_at = ? WHERE defect_id = ?").run(day(2), one.id);
  const item = parse(await caseList(w, kase.id)).items[0];
  assert.deepEqual(item.defects, [{ id: two.id, key: two.key, url: "https://t.example.test/2" }, { id: one.id, key: one.key, url: null }]);
});

test("AC48: an attach writes one defect.attach audit row with the project, key, count and new ids, and none when nothing was added", async () => {
  const { w, rows, defect } = attachWorld(3);
  assert.equal((await attach(defect.id, ids(rows.slice(0, 2)))).status, 200);
  assert.equal((await attach(defect.id, ids(rows.slice(0, 2)))).status, 200, "again: a no-op");
  const mine = () => listAudit(L.db, 500).filter((entry) => entry.action === "defect.attach" && entry.target === defect.id);
  assert.equal(mine().length, 1, "the no-op wrote nothing");
  assert.equal(mine()[0]!.detail.added, 2);
  assert.equal(mine()[0]!.detail.projectId, w.project);
  assert.equal(mine()[0]!.detail.key, defect.key);
  assert.deepEqual(String(mine()[0]!.detail.artifactIds).split(",").sort(), ids(rows.slice(0, 2)).sort());
  assert.equal(mine()[0]!.actor?.kind, "local");
  assert.equal((await attach(defect.id, [rows[2]!.id])).status, 200);
  assert.equal(mine().length, 2);
  assert.equal(mine().find((entry) => entry.detail.added === 1)!.detail.artifactIds, rows[2]!.id);
});

test("AC50: a 21st artifact answers 400 too-many-attachments and attaches nothing; so do 21 ids in one body and a body that takes the total past 20", async () => {
  const { rows, defect } = attachWorld(25);
  const tooMany = (reply: Reply) => assert.deepEqual([reply.status, parse(reply)], [400, { error: "too-many-attachments", field: "artifactIds" }]);
  tooMany(await attach(defect.id, ids(rows.slice(0, 21))));
  assert.equal(links(defect.id).length, 0, "21 in one body: nothing");
  assert.equal((await attach(defect.id, ids(rows.slice(0, 20)))).status, 200, "20 are fine");
  tooMany(await attach(defect.id, [rows[20]!.id]));
  assert.deepEqual(links(defect.id).length, 20, "the 21st, in a second call: not attached");
  tooMany(await attach(defect.id, ids(rows.slice(15, 22))));
  assert.equal(links(defect.id).length, 20, "5 old and 2 new: not partly attached");
  assert.equal((await attach(defect.id, ids(rows.slice(0, 20)))).status, 200, "re-sending the attached 20 is no new link");
  const audits = listAudit(L.db, 500).filter((entry) => entry.action === "defect.attach" && entry.target === defect.id);
  assert.equal(audits.length, 1, "the refusals wrote no audit row");
});

test("AC50: a body that is not an array, is empty, holds a non-UUID, a repeat, an unknown id or another project's artifact is 400 invalid artifactIds; nothing is attached", async () => {
  const { rows, defect } = attachWorld(2);
  const stranger = attachWorld(1);
  const cases: Array<[string, unknown]> = [
    ["not an array", "abc"],
    ["an object", { 0: rows[0]!.id }],
    ["null", null],
    ["empty", []],
    ["a non-UUID", ["not-a-uuid"]],
    ["a number", [7]],
    ["a repeat", [rows[0]!.id, rows[0]!.id]],
    ["an unknown id", [rows[0]!.id, UNKNOWN]],
    ["another project's artifact", [rows[0]!.id, stranger.rows[0]!.id]],
  ];
  for (const [label, value] of cases) {
    const reply = await attach(defect.id, value);
    assert.deepEqual([reply.status, parse(reply)], [400, { error: "invalid", field: "artifactIds" }], label);
  }
  const noBody = await lc("POST", `/defects/${defect.id}/artifacts`, {});
  assert.deepEqual([noBody.status, parse(noBody)], [400, { error: "invalid", field: "artifactIds" }], "no artifactIds");
  assert.equal(links(defect.id).length, 0, "no refusal attached anything, not even the valid id beside a bad one");
  assert.deepEqual(outcome(await attach(UNKNOWN, ["not-a-uuid"])), [404, "not-found"], "an unknown defect is answered before the body is read");
  assert.deepEqual(outcome(await lc("GET", `/defects/${UNKNOWN}/artifacts`)), [404, "not-found"]);
});

test("AC51: manual.execute without defects.write gets 403 on attach; a Viewer too; a Member attaches and the audit row names the account; the same list is readable by all internal accounts", async () => {
  const s = await hostedSeed();
  const fresh = s.items.find((item) => item.kind === "trace")!.id;
  const count = () => (H.db.prepare("SELECT COUNT(*) AS n FROM artifact_defects WHERE defect_id = ?").get(s.defect.id) as { n: number }).n;
  const linked = count();
  for (const who of ["tester", "viewer.u", "client.qa"]) assert.deepEqual(outcome(await as(who, "POST", attachPath(s), { artifactIds: [fresh] })), [403, "forbidden"], who);
  assert.equal(count(), linked, "nothing attached by a refused account");
  const done = await as("member.u", "POST", attachPath(s), { artifactIds: [fresh] });
  assert.equal(done.status, 200);
  assert.ok(ids(parse(done).items).includes(fresh));
  const row = listAudit(H.db, 1000).find((entry) => entry.action === "defect.attach" && entry.target === s.defect.id && entry.actor?.name === "member.u")!;
  assert.deepEqual([row.actor?.kind, row.detail.added, row.detail.artifactIds], ["account", 1, fresh]);
  for (const who of ["tester", "viewer.u", "lead.one"]) assert.equal(parse(await as(who, "GET", `/defects/${s.defect.id}/artifacts`)).items.length, linked + 1, who + " reads it");
  const seen = (parse(await as("viewer.u", "GET", `/defects/${s.defect.id}/artifacts`)).items as Json[]).find((item) => item.id === fresh);
  assert.deepEqual(seen.defects, [{ id: s.defect.id, key: "HD-1", url: "https://tracker.example.test/HD-1" }]);
});

test("AC50: in hosted mode another project's artifact and another project's defect are refused (400 invalid, 404)", async () => {
  const s = await hostedSeed();
  const f = await foreignSeed();
  const mine = await as("member.u", "POST", attachPath(s), { artifactIds: [f.artifact] });
  assert.deepEqual([mine.status, parse(mine)], [400, { error: "invalid", field: "artifactIds" }]);
  assert.deepEqual(outcome(await as("member.u", "POST", `/defects/${f.defect}/artifacts`, { artifactIds: [s.items[0].id] })), [404, "not-found"], "a defect of a project the account is not in stays hidden");
  assert.equal((H.db.prepare("SELECT COUNT(*) AS n FROM artifact_defects WHERE defect_id = ?").get(f.defect) as { n: number }).n, 0);
});

// ================================================================ shared decision 8 and criterion 53

async function openBrowser(cycleId: string, environmentId: string) {
  const reply = await lc("POST", "/browser", { action: "open", cycleId, environmentId });
  assert.equal(reply.status, 200, reply.body.toString());
}
const captureStep = (cycleId: string, caseId: string, step: number) => lc("POST", `/cycles/${cycleId}/items/${caseId}/capture`, { step });

test("shared decision 8: a re-capture of a step keeps the auto screenshot that is attached to a defect, still readable with its old bytes, and adds the new one beside it", async () => {
  const w = localWorld();
  const kase = mkCase(w, 3);
  const cycle = createCycle(L.db, w.project, { name: "Recapture", caseIds: [kase.id] });
  const environment = createEnvironment(L.db, w.project, { name: "dev", baseUrl: "http://127.0.0.1:4821", allowedOrigins: [], manualBrowser: true });
  await openBrowser(cycle.id, environment.id);
  try {
    const first = Buffer.concat([JPEG, Buffer.from("first")]);
    answer = () => ({ jpeg: first.toString("base64"), console: MESSAGE("first console"), requests: quiet });
    const one = parse(await captureStep(cycle.id, kase.id, 1)).artifacts as Json[];
    const shot = one.find((item) => item.kind === "screenshot")!;
    const log = one.find((item) => item.kind === "console-log")!;
    const defect = linkDefect(L.db, w.project, { key: uniq("QA-") });
    assert.equal((await attach(defect.id, [shot.id])).status, 200);
    const second = Buffer.concat([JPEG, Buffer.from("second")]);
    answer = () => ({ jpeg: second.toString("base64"), console: MESSAGE("second console"), requests: quiet });
    const again = parse(await captureStep(cycle.id, kase.id, 1)).artifacts as Json[];
    const now = parse(await lc("GET", `/cycles/${cycle.id}/items/${kase.id}/artifacts`)).items as Json[];
    const screenshots = now.filter((item) => item.step === 1 && item.kind === "screenshot");
    assert.equal(screenshots.length, 2, "the attached one and the new one");
    assert.ok(screenshots.some((item) => item.id === shot.id), "the attached screenshot is kept");
    assert.ok(screenshots.some((item) => item.id === again.find((entry) => entry.kind === "screenshot")!.id));
    assert.deepEqual((await lc("GET", `/artifacts/${shot.id}`)).body, first, "and still readable, with its old bytes");
    assert.ok(!now.some((item) => item.id === log.id), "an unattached console log is replaced as before");
    assert.equal(now.filter((item) => item.kind === "console-log").length, 1);
    assert.deepEqual(parse(await lc("GET", `/defects/${defect.id}/artifacts`)).items.map((item: Json) => item.id), [shot.id]);
    // A person's explicit delete is still allowed and drops the link.
    assert.equal((await lc("DELETE", `/cycles/${cycle.id}/artifacts/${shot.id}`)).status, 204);
    assert.deepEqual(parse(await lc("GET", `/defects/${defect.id}/artifacts`)).items, []);
    assert.equal((L.db.prepare("SELECT COUNT(*) AS n FROM artifact_defects WHERE artifact_id = ?").get(shot.id) as { n: number }).n, 0);
    assert.ok(listAudit(L.db, 500).some((entry) => entry.action === "artifact.delete" && entry.target === shot.id), "the delete is audited");
  } finally {
    await lc("POST", "/browser", { action: "close" });
    answer = () => ({ jpeg: JPEG.toString("base64"), console: quiet, requests: quiet });
  }
});

test("AC53: creating a defect in the tracker sends text only; attaching evidence afterwards sends the tracker nothing", async () => {
  const w = localWorld();
  const kase = mkCase(w, 2);
  const run = finishedRun(w, [{ status: "failed", caseId: kase.key }]);
  const secretName = "tracker-must-not-see-this-name.png";
  const row = runRow(w, run.id, { caseKey: kase.key, attempt: 1, resultSeq: 0, name: secretName });
  L.vault.set({ projectId: w.project, name: "GITLAB_TOKEN", value: "glpat-59b-token" });
  L.db.prepare("INSERT INTO trackers (project_id, kind, base_url, project_key, token_secret) VALUES (?, 'gitlab', ?, 'team/app', 'GITLAB_TOKEN')").run(w.project, `http://127.0.0.1:${trackerPort}`);
  const before = trackerCalls.length;
  const created = await lc("POST", `/projects/${w.project}/defects/create`, { title: "Sign-in fails", description: "Run " + run.id, caseKey: kase.key, runId: run.id });
  assert.equal(created.status, 201, created.body.toString());
  assert.equal(trackerCalls.length - before, 1, "one call to the tracker");
  const call = trackerCalls.at(-1)!;
  assert.match(String(call.headers["content-type"]), /^application\/json/, "JSON, not a file upload");
  const body = JSON.parse(call.body) as Record<string, unknown>;
  assert.ok(Object.values(body).every((value) => typeof value === "string" || (Array.isArray(value) && value.every((entry) => typeof entry === "string"))), "every field is text: " + Object.keys(body));
  assert.ok(Object.keys(body).every((key) => !/artifact|attach|file|upload|evidence/i.test(key)), Object.keys(body).join());
  assert.ok(!call.body.includes(secretName) && !call.body.includes(row.id), "no evidence name or id");
  assert.ok(!/artifact|evidence/i.test(String(call.url)));
  const defect = parse(created);
  assert.ok(!("artifacts" in defect) && !("sha256" in defect));
  const afterCreate = trackerCalls.length;
  assert.equal((await attach(defect.id, [row.id])).status, 200);
  assert.deepEqual(ids(parse(await lc("GET", `/defects/${defect.id}/artifacts`)).items), [row.id]);
  assert.equal(trackerCalls.length, afterCreate, "attaching sends the tracker nothing");
});

// ================================================================ ADR 0063: the hash of the stored bytes

const readStored = (w: World, id: string) => readFile(join(w.inst.dir, getArtifact(w.inst.db, id).path));

test("ADR 0063: an upload's sha256 is the hash of the stored file, in the 201, the item list and the case list", async () => {
  const w = localWorld();
  const kase = mkCase(w, 2);
  const cycle = createCycle(L.db, w.project, { name: "Hash upload", caseIds: [kase.id] });
  const [a, b] = [Buffer.concat([PNG, Buffer.from("upload-a")]), Buffer.concat([PNG, Buffer.from("upload-b")])];
  const up = async (bytes: Buffer) => send(L.port, "POST", `/api/v1/cycles/${cycle.id}/items/${kase.id}/artifacts?kind=file&name=u.png`, { cookie: L.cookie, raw: bytes });
  const first = await up(a);
  assert.equal(first.status, 201);
  assert.equal(parse(first).sha256, sha(a));
  assert.equal(parse(await up(b)).sha256, sha(b), "another file, another hash");
  assert.equal(sha(await readStored(w, parse(first).id)), parse(first).sha256, "the hash of the file on disk now");
  assert.ok(!("path" in parse(first)));
  const listed = parse(await lc("GET", `/cycles/${cycle.id}/items/${kase.id}/artifacts`)).items as Json[];
  assert.deepEqual(listed.map((item) => item.sha256).sort(), [sha(a), sha(b)].sort());
  assert.deepEqual((parse(await caseList(w, kase.id)).items as Json[]).map((item) => item.sha256).sort(), [sha(a), sha(b)].sort());
});

test("ADR 0063: a capture's screenshot and text logs each carry the hash of the file stored", async () => {
  const w = localWorld();
  const kase = mkCase(w, 3);
  const cycle = createCycle(L.db, w.project, { name: "Hash capture", caseIds: [kase.id] });
  const environment = createEnvironment(L.db, w.project, { name: "dev-h", baseUrl: "http://127.0.0.1:4822", allowedOrigins: [], manualBrowser: true });
  await openBrowser(cycle.id, environment.id);
  try {
    answer = () => ({ jpeg: JPEG.toString("base64"), console: MESSAGE("Uncaught Error: boom"), requests: quiet });
    const made = parse(await captureStep(cycle.id, kase.id, 2)).artifacts as Json[];
    assert.ok(made.length >= 2);
    for (const item of made) {
      assert.match(item.sha256, /^[0-9a-f]{64}$/, item.kind);
      assert.equal(sha(await readStored(w, item.id)), item.sha256, item.kind + ": the hash of the file on disk now");
    }
    assert.equal(made.find((item) => item.kind === "screenshot").sha256, sha(JPEG));
  } finally {
    await lc("POST", "/browser", { action: "close" });
    answer = () => ({ jpeg: JPEG.toString("base64"), console: quiet, requests: quiet });
  }
});

test("ADR 0063: a run's screenshot and a log carry the hash of what is stored; a trace is hashed after its secrets were redacted", async () => {
  const w = localWorld();
  const kase = mkCase(w, 2);
  const SECRET = "run-secret-59b-value-7f3e";
  const shot = Buffer.concat([PNG, Buffer.from("a screenshot")]);
  // A zip of one stored entry that holds the secret in a text entry (the redactor rewrites it).
  const name = Buffer.from("test.trace");
  const text = Buffer.from(JSON.stringify({ type: "stdout", text: "token " + SECRET }) + "\n");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x800, 6);
  local.writeUInt32LE(crc32(text), 14);
  local.writeUInt32LE(text.length, 18);
  local.writeUInt32LE(text.length, 22);
  local.writeUInt16LE(name.length, 26);
  const record = Buffer.alloc(46);
  record.writeUInt32LE(0x02014b50, 0);
  record.writeUInt16LE(20, 4);
  record.writeUInt16LE(20, 6);
  record.writeUInt16LE(0x800, 8);
  record.writeUInt32LE(crc32(text), 16);
  record.writeUInt32LE(text.length, 20);
  record.writeUInt32LE(text.length, 24);
  record.writeUInt16LE(name.length, 28);
  const body = Buffer.concat([local, name, text]);
  const directory = Buffer.concat([record, name]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(body.length, 16);
  const trace = Buffer.concat([body, directory, end]);
  assert.ok(trace.includes(SECRET));
  const { items } = await registeredRun(w, kase.key, [{ attempt: 1, status: "failed", error: "x", files: [{ name: "screenshot", path: "a/shot.png", head: shot }, { name: "trace", path: "a/trace.zip", head: trace }] }], {
    secrets: [SECRET],
    logs: { stdout: "plain output\n", stderr: "" },
  });
  const of = (kind: string) => items.find((item) => item.kind === kind)!;
  assert.equal(of("screenshot").sha256, sha(shot));
  assert.equal(of("log").sha256, sha(await readStored(w, of("log").id)), "a log: the text written");
  assert.equal(of("log").sha256, sha("plain output\n"));
  const stored = await readStored(w, of("trace").id);
  assert.ok(!stored.includes(SECRET), "the trace on disk is redacted");
  assert.equal(of("trace").sha256, sha(stored), "the hash of the bytes on disk now");
  assert.notEqual(of("trace").sha256, sha(trace), "and not of the bytes the run wrote");
  assert.equal(of("error").sha256, sha(await readStored(w, of("error").id)));
  for (const item of items) assert.match(String(item.sha256), /^[0-9a-f]{64}$/, item.kind);
  assert.ok((parse(await lc("GET", `/runs/${items[0]!.runId}/artifacts`)).items as Json[]).every((item) => /^[0-9a-f]{64}$/.test(item.sha256)), "and the run list carries it");
});

test("ADR 0063: a legacy-scanned run's artifacts read sha256 null, never computed afterwards", async () => {
  const w = localWorld();
  const run = finishedRun(w, [{ status: "failed" }]);
  await put(w.inst.dir, run.id, "t/page.png", Buffer.concat([PNG, Buffer.from("legacy")]));
  const listed = parse(await lc("GET", `/runs/${run.id}/artifacts`));
  assert.equal(listed.total, 1);
  assert.equal(listed.items[0].sha256, null);
  assert.equal(parse(await lc("GET", `/runs/${run.id}/artifacts`)).items[0].sha256, null, "a second read does not fill it in");
  assert.equal(getArtifact(L.db, listed.items[0].id).sha256, null);
});

test("ADR 0063: sha256 is on every artifact JSON: the run list, the item list, the upload answer and the new lists", async () => {
  const s = await hostedSeed();
  for (const [name, path] of [...reads(s).filter(([label]) => label !== "bundle"), ["run list", `/runs/${s.run.id}/artifacts`]] as const) {
    const items = parse(await as("lead.one", "GET", path)).items as Json[];
    assert.ok(items.length > 0, name);
    assert.ok(items.every((item) => "sha256" in item), name);
  }
});

// ================================================================ fix round: held slot, entry names, environments, passed attempt

test("AC46: a run whose status is final but whose slot is still held (runs.progress has a value) answers 404 on its bundle until the slot is free", async () => {
  const w = localWorld();
  const { run } = await bundleRun(w);
  assert.equal((await bundleOf(w, run.id, 0)).status, 200, "before: the finished run's bundle is served");
  // The manager's in-memory state of a run that left its status final but still holds the slot (hosted).
  const held = w.inst.runs as unknown as { active: unknown };
  const before = held.active;
  held.active = { runId: run.id, controller: new AbortController(), progress: { completed: 0, total: null, currentCaseId: null, passed: 0, failed: 0, flaky: 0 }, live: null };
  try {
    assert.equal(w.inst.runs.progress(run.id) !== null, true, "the stand-in holds the slot");
    assert.deepEqual(outcome(await bundleOf(w, run.id, 0)), [404, "not-found"]);
    assert.equal(listAudit(w.inst.db, 500).filter((entry) => entry.action === "artifact.bundle" && entry.target === run.id).length, 1, "the refused request wrote no audit row");
  } finally {
    held.active = before;
  }
  assert.equal((await bundleOf(w, run.id, 0)).status, 200, "after: served again");
});

test("AC44: a bundle entry's extension follows the stored type, not the name the run chose; odd characters in the stem become -", async () => {
  const w = localWorld();
  const kase = mkCase(w, 2);
  const { run } = await registeredRun(w, kase.key, [
    {
      attempt: 1,
      status: "failed",
      error: "x",
      files: [
        { name: "screenshot", path: "a/shot.hta", head: Buffer.concat([PNG, Buffer.from("png under another name")]) },
        { name: "trace", path: "a/trace.bin", head: Buffer.concat([ZIP, Buffer.from("trace")]) },
        { name: "video", path: "a/clip.exe", head: Buffer.concat([WEBM, Buffer.from("video")]) },
        { name: "screenshot", path: "a/we!rd$na@me.png", head: Buffer.concat([PNG, Buffer.from("odd stem")]) },
      ],
    },
  ]);
  const reply = await bundleOf(w, run.id, 0);
  assert.equal(reply.status, 200);
  const names = (await unzip(reply.body)).map((entry) => entry.name).filter((name) => name !== "summary.json" && name !== "error.txt").sort();
  assert.deepEqual(names, ["attempt-1/clip.webm", "attempt-1/error-attempt-1.txt", "attempt-1/shot.png", "attempt-1/trace.zip", "attempt-1/we-rd-na-me.png"]);
  for (const name of names) assert.match(name, /^attempt-1\/[\w .()-]+\.(png|zip|webm|txt)$/, name);
});

test("AC44: the duplicate check of entry names ignores case: Shot.png and shot.png in one attempt get -2", async () => {
  const w = localWorld();
  const kase = mkCase(w, 2);
  const { run } = await registeredRun(w, kase.key, [
    {
      attempt: 1,
      status: "failed",
      error: "x",
      files: [
        { name: "screenshot", path: "a/Shot.png", head: Buffer.concat([PNG, Buffer.from("upper")]) },
        { name: "screenshot", path: "b/shot.png", head: Buffer.concat([PNG, Buffer.from("lower")]) },
      ],
    },
  ]);
  const entries = await unzip((await bundleOf(w, run.id, 0)).body);
  const files = entries.map((entry) => entry.name).filter((name) => /shot/i.test(name));
  assert.equal(files.length, 2);
  assert.equal(new Set(files.map((name) => name.toLowerCase())).size, 2, "no two entries differ only by case: " + files.join());
  assert.ok(files.some((name) => /-2\.png$/.test(name)), files.join());
  assert.deepEqual(entries.filter((entry) => /shot/i.test(entry.name)).map((entry) => entry.data.toString("latin1").slice(8)).sort(), ["lower", "upper"], "both files are in it");
});

test("AC39: the environment choices come with the first page only; a later page has an empty list", async () => {
  const w = localWorld();
  const run = finishedRun(w, [{ status: "failed" }]);
  for (let index = 0; index < 3; index++) runRow(w, run.id, { resultSeq: 0, environment: index % 2 ? "prod" : "staging", at: day(1 + index) });
  const first = parse(await gallery(w.project, "?limit=2"));
  assert.deepEqual(first.environments, ["prod", "staging"], "the first page keeps the list");
  const later = parse(await gallery(w.project, "?limit=2&offset=2"));
  assert.equal(later.items.length, 1);
  assert.deepEqual(later.environments, [], "a later page does not repeat it");
  assert.equal(later.total, 3);
});

test("AC34: a passed attempt that carries a failedStep gets step null on its files; the failed attempt beside it keeps its step", async () => {
  const w = localWorld();
  const kase = mkCase(w, 3);
  const { items } = await registeredRun(w, kase.key, [
    { attempt: 1, status: "failed", failedStep: 2, error: "boom", files: [{ name: "screenshot", path: "f/shot.png", head: Buffer.concat([PNG, Buffer.from("failed attempt")]) }] },
    { attempt: 2, status: "passed", failedStep: 3, files: [{ name: "screenshot", path: "p/shot.png", head: Buffer.concat([PNG, Buffer.from("passed attempt")]) }] },
  ]);
  const of = (attempt: number) => items.filter((item) => item.attempt === attempt && item.resultSeq === 0).map((item) => [item.kind, item.step]).sort();
  assert.deepEqual(of(1), [["error", 2], ["screenshot", 2]]);
  assert.deepEqual(of(2), [["screenshot", null]], "a passed attempt has no failed step");
});
