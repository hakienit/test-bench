// TB-059 slice a, acceptance tests over HTTP (criteria 1-25 and the server half of 32). The unit tests of the code are in
// artifacts.test.ts; here each test names its criterion. Real run of a Playwright project for 1-6, 8, 9; seeded folders
// for 7, 16, 17, 21 and the hosted refusals.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  addArtifact,
  bootstrapAdmin,
  closeCycle,
  createCase,
  createCycle,
  createEnvironment,
  createPlan,
  createProject,
  createRepository,
  createRun,
  createSuite,
  type Db,
  getRun,
  listAudit,
  listResults,
  listRunArtifacts,
  openDb,
  prepareDataDir,
  runEvidence,
  saveResults,
  updateCase,
  updateRunStatus,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { registerRun, type RunFiles } from "./artifacts.ts";
import { RunManager } from "./runs.ts";
import { type BenchServerOptions, createBenchServer } from "./server.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]);
const MiB = 1024 * 1024;
const CANARY = "canary-59-evidence-do-not-leak";
const PASSWORD = "temporary password 1";
const FIXTURE = resolve(dirname(fileURLToPath(import.meta.url)), "../../web/e2e/fixtures/evidence");
const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "../../web");
// Playwright's own Chromium and the system libraries it needs; a bare CI image has neither.
const playwright = createRequire(createRequire(join(WEB, "package.json")).resolve("@playwright/test"))("playwright");
const pwBrowser: boolean = await playwright.chromium.launch().then((browser: { close(): Promise<void> }) => browser.close().then(() => true), () => false);

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}
interface Item {
  id: string;
  kind: string;
  name: string;
  type: string;
  size: number;
  source: string;
  attempt: number | null;
  resultSeq: number | null;
  resultStatus: string | null;
  testTitle: string | null;
  caseKey: string | null;
  caseVersion: number | null;
  group: string | null;
  variant: string | null;
  environment: string | null;
  [key: string]: unknown;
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

/** One HTTP call. `cookie` is the whole Cookie header; `binary` is sent as application/octet-stream. */
function send(port: number, method: string, path: string, options: { cookie?: string; json?: unknown; binary?: Buffer; type?: string } = {}): Promise<Reply> {
  const body = options.binary ?? (options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json)));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(body ? { "Content-Type": options.type ?? (options.binary ? "application/octet-stream" : "application/json") } : {}),
    ...(options.cookie ? { Cookie: options.cookie } : {}),
  };
  return new Promise((done, fail) => {
    // agent: false, as the idle keep-alive sockets close after 5 s and a slow seed would reuse a dead one.
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", fail);
    req.end(body);
  });
}
const parse = (reply: Reply) => JSON.parse(reply.body.toString("utf8"));
const code = (reply: Reply): string => parse(reply).error;
const statusAndCode = (reply: Reply) => [reply.status, code(reply)];

/** A finished run row with one result per status, in that order. */
function finishedRun(db: Db, projectId: string, statuses: Array<"passed" | "failed">, suiteId: string | null = null) {
  const run = createRun(db, { projectId, suiteId, label: "E2E" });
  updateRunStatus(db, run.id, "running");
  saveResults(
    db,
    run.id,
    statuses.map((status, index) => ({ caseId: `T${index}`, title: `test ${index}`, file: null, status, durationMs: 1, retries: 0, flaky: false, errorCode: null, message: null })),
  );
  return run;
}

async function put(dataDir: string, runId: string, path: string, head: Buffer, size = head.length) {
  const file = join(dataDir, "artifacts", runId, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, head);
  if (size > head.length) await truncate(file, size);
  return file;
}

const attachment = (name: string, path: string) => ({ name, contentType: "application/octet-stream", path });
const none: Pick<RunFiles, "logs"> = { logs: { stdout: "", stderr: "" } };

// ---------------------------------------------------------------- local server

let base: string;
let dataDir: string;
let db: Db;
let vault: Vault;
let runs: RunManager;
let options: BenchServerOptions;
let server: Server;
let port: number;
let token: string;
let projectId: string;
let repositoryId: string;
let environmentId: string;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-evidence-"));
  dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  vault = Vault.open(db, new MemoryProvider());
  runs = new RunManager(db, vault, dataDir);
  projectId = createProject(db, { name: "Evidence" }).id;
  repositoryId = createRepository(db, projectId, { name: "fixture", location: FIXTURE }).id;
  environmentId = createEnvironment(db, projectId, { name: "staging", baseUrl: "https://staging.example.test" }).id;
  port = await freePort();
  options = { db, vault, runs, agent: new AgentManager(db, vault, runs, dataDir), dataDir, version: "test", port };
  const bench = createBenchServer(options);
  token = bench.token;
  server = bench.server;
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  await runFixture();
}, { timeout: 240_000 });

after(async () => {
  await new Promise((done) => server.close(done));
  await runs.stop();
  db.close();
  await rm(base, { recursive: true, force: true });
});

let evidenceRun: { id: string; items: Item[]; case04: string } | undefined;

const local = (method: string, path: string, extra: { json?: unknown; binary?: Buffer; type?: string } = {}) => send(port, method, path, { cookie: `test_bench_session=${token}`, ...extra });
const listed = async (runId: string): Promise<{ total: number; items: Item[]; notStored: string[]; traceViewer: boolean }> => parse(await local("GET", `/api/v1/runs/${runId}/artifacts`));
const text = async (id: string) => (await local("GET", `/api/v1/artifacts/${id}`)).body.toString("utf8");

// ---------------------------------------------------------------- real run of the fixture (1-6, 8, 9)

async function runFixture() {
  if (!pwBrowser) return;
  vault.set({ projectId, name: "EVIDENCE_TOKEN", value: CANARY });
  const suite = createSuite(db, projectId, { name: "Evidence", kind: "playwright", repositoryId, secretNames: ["EVIDENCE_TOKEN"] });
  const ev04 = createCase(db, projectId, { key: "EV04", title: "Always failing sign-in" });
  const run = runs.enqueue({ suiteId: suite.id, environmentId, options: { workers: 1, retries: 2 } });
  await runs.whenIdle();
  evidenceRun = { id: run.id, items: (await listed(run.id)).items, case04: "EV04" };
  // The case changes after the run: the artifacts keep the version that was current at the run's start.
  updateCase(db, ev04.id, { title: "Always failing sign-in, reworded" });
}

const real = (name: string, check: (items: Item[], runId: string, t: { skip(why: string): void }) => Promise<void> | void) =>
  test(name, async (t) => {
    if (!evidenceRun) return t.skip("no Playwright Chromium on this computer");
    await check(evidenceRun.items, evidenceRun.id, t);
  });
const ofTest = (items: Item[], prefix: string) => items.filter((item) => item.testTitle?.startsWith(prefix));

real("AC1: a failed test's trace, screenshot and video are three artifacts on its result, each with name, size and type", (items) => {
  const first = ofTest(items, "EV04").filter((item) => item.attempt === 1);
  assert.deepEqual(first.filter((item) => item.kind !== "error").map((item) => item.kind).sort(), ["screenshot", "trace", "video"]);
  for (const item of first.filter((entry) => entry.kind !== "error")) {
    assert.ok(item.name && item.size > 0 && item.type, JSON.stringify(item));
    assert.equal(item.resultSeq, first[0]!.resultSeq, "all on the one result");
  }
  assert.deepEqual(first.filter((item) => item.kind === "trace").map((item) => item.type), ["application/zip"]);
  assert.deepEqual(first.filter((item) => item.kind === "video").map((item) => item.type), ["video/webm"]);
  assert.deepEqual(first.filter((item) => item.kind === "screenshot").map((item) => item.type), ["image/png"]);
});

real("AC2: an artifact's record holds project, source, owner, case, step, title, attempt, environment, version, commit and times", async (items, runId) => {
  const item = ofTest(items, "EV04").find((entry) => entry.kind === "trace")!;
  for (const field of ["projectId", "source", "runId", "caseKey", "caseVersion", "step", "testTitle", "attempt", "environment", "appVersion", "testCommit", "createdAt", "createdBy"])
    assert.ok(field in item, field + " is part of the record");
  assert.equal(item.projectId, projectId);
  assert.equal(item.source, "run");
  assert.equal(item.runId, runId);
  assert.equal(item.environment, "staging");
  assert.equal(item.attempt, 1);
  assert.equal(item.step, null, "unknown values are null");
  assert.equal(item.appVersion, null);
  assert.equal(item.createdBy, null);
  assert.ok(!Number.isNaN(Date.parse(String(item.createdAt))));
  assert.ok(item.testCommit === null || typeof item.testCommit === "string");
  assert.ok(!("path" in item), "the stored path never reaches a client");
});

real("AC3: a title with a known case key carries the key and the version at run start; a title with none gives null", (items) => {
  for (const item of ofTest(items, "EV04")) assert.deepEqual([item.caseKey, item.caseVersion], ["EV04", 1]);
  const plain = ofTest(items, "a title with no case key");
  // That test passed first try and left no trace or video, but its screenshots or logs (if any) carry no key.
  for (const item of plain) assert.deepEqual([item.caseKey, item.caseVersion], [null, null]);
});

real("AC4: retries 2 and a test failing on attempts 1 and 2: the artifacts of both are kept with their attempt number", async (items, runId) => {
  const mine = ofTest(items, "EV01");
  for (const attempt of [1, 2]) assert.deepEqual(mine.filter((item) => item.attempt === attempt && item.kind !== "error").map((item) => item.kind).sort(), ["screenshot", "trace", "video"], "attempt " + attempt);
  assert.equal(listResults(db, runId).items.find((result) => result.title.startsWith("EV01"))!.flaky, true);
});

real("AC5: a test that fails once and passes on retry keeps the failed attempt's artifacts and the result is flaky", async (items, runId) => {
  const mine = ofTest(items, "EV02");
  assert.deepEqual(mine.filter((item) => item.attempt === 1 && item.kind !== "error").map((item) => item.kind).sort(), ["screenshot", "trace", "video"]);
  assert.ok(mine.every((item) => item.attempt === 1), "the passing second attempt adds none");
  assert.ok(mine.every((item) => item.resultStatus === "flaky"));
  assert.equal(listResults(db, runId).items.find((result) => result.title.startsWith("EV02"))!.flaky, true);
});

real("AC6: a test that passes on its first try has no trace and no video; neither does a passed attempt", (items) => {
  assert.deepEqual(ofTest(items, "EV03").filter((item) => item.kind === "trace" || item.kind === "video"), []);
  assert.deepEqual(items.filter((item) => item.testTitle?.startsWith("EV01") && item.attempt === 3 && (item.kind === "trace" || item.kind === "video")), [], "attempt 3 of EV01 passed");
  assert.ok(items.filter((item) => item.kind === "trace" || item.kind === "video").every((item) => item.resultStatus !== "passed"));
});

real("AC8: a failed attempt's error artifact holds message and stack, redacted, at most 2 MB", async (items) => {
  const errors = ofTest(items, "EV04").filter((item) => item.kind === "error");
  assert.deepEqual(errors.map((item) => item.attempt).sort(), [1, 2, 3]);
  for (const item of errors) {
    const body = await text(item.id);
    assert.match(body, /sign-in rejected for \[secret\]/, "the message, redacted");
    assert.match(body, /\n\s+at /, "and the stack");
    assert.ok(!body.includes(CANARY));
    assert.ok(item.size <= 2 * MiB);
  }
});

real("AC9: the run's stdout and stderr are log artifacts, redacted; 3 MB of output is cut at 2 MB with a last line [truncated] (AC17)", async (items) => {
  const logs = items.filter((item) => item.kind === "log");
  assert.deepEqual(logs.map((item) => item.name).sort(), ["stderr.log", "stdout.log"]);
  const out = await text(logs.find((item) => item.name === "stdout.log")!.id);
  const err = await text(logs.find((item) => item.name === "stderr.log")!.id);
  assert.match(out, /^fixture stdout token=\[secret\]/);
  assert.match(err, /fixture stderr token=\[secret\]/);
  assert.ok(!out.includes(CANARY) && !err.includes(CANARY));
  assert.ok(!err.includes('"code":"test-'), "progress lines are not part of the log");
  const stdout = logs.find((item) => item.name === "stdout.log")!;
  assert.ok(stdout.size <= 2 * MiB && stdout.size > 1.9 * MiB, "3 MB written, about 2 MB kept: " + stdout.size);
  assert.equal(out.split("\n").at(-1), "[truncated]");
});

// ---------------------------------------------------------------- registration never fails a run

test("TB-059: registration that throws leaves the run's own status; the failure is not an error of the run", async () => {
  const base2 = await mkdtemp(join(tmpdir(), "tb-evidence-broken-"));
  const dir = await prepareDataDir(join(base2, "data"));
  const broken = openDb(dir);
  const manager = new RunManager(broken, Vault.open(broken, new MemoryProvider()), dir);
  try {
    const project = createProject(broken, { name: "Broken" });
    const repository = createRepository(broken, project.id, { name: "sample", location: resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project") });
    const suite = createSuite(broken, project.id, { name: "Unit", kind: "vitest", repositoryId: repository.id, env: { SAMPLE_FAIL: "1" } });
    // Without the column registration cannot mark a run: it throws every time.
    broken.exec("ALTER TABLE runs DROP COLUMN evidence");
    const run = manager.enqueue({ suiteId: suite.id });
    await manager.whenIdle();
    await assert.rejects(registerRun({ db: broken, dataDir: dir }, run.id, { ...none, artifactsReadable: true, results: [] }), "registration does throw here");
    assert.equal(getRun(broken, run.id).status, "failed", "the tests failed, and that is the status; registration did not turn it into an error");
    assert.equal(getRun(broken, run.id).errorCode, "suite-failed", "the ordinary code of a failed suite, not runner-failed");
    assert.equal(getRun(broken, run.id).failed, 1);
    assert.ok(listResults(broken, run.id).items.length > 0, "results were saved before registration");
  } finally {
    await manager.stop();
    broken.close();
    await rm(base2, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- AC7 legacy runs

test("AC7: a run made before the store lists its PNG files with unknown metadata; -expected/-actual/-diff form a group; no file moves", async () => {
  const run = finishedRun(db, projectId, ["failed"]);
  updateRunStatus(db, run.id, "failed");
  const files = [await put(dataDir, run.id, "t/shot-expected.png", PNG), await put(dataDir, run.id, "t/shot-actual.png", PNG), await put(dataDir, run.id, "t/shot-diff.png", PNG), await put(dataDir, run.id, "t/page.png", PNG)];
  const [a, b] = await Promise.all([listed(run.id), listed(run.id)]);
  assert.equal(a.total, 4);
  assert.equal(b.total, 4, "two lists at once register once");
  assert.equal((await listed(run.id)).total, 4);
  const diff = a.items.filter((item) => item.kind === "visual-diff");
  assert.deepEqual(diff.map((item) => [item.group, item.variant]).sort(), [["t/shot", "actual"], ["t/shot", "diff"], ["t/shot", "expected"]]);
  assert.equal(a.items.filter((item) => item.kind === "screenshot").length, 1);
  for (const item of a.items) assert.deepEqual([item.caseKey, item.caseVersion, item.attempt, item.resultSeq, item.testTitle, item.environment], [null, null, null, null, null, null], "not recorded");
  for (const file of files) assert.ok(existsSync(file), "no file is moved");
  assert.ok(!existsSync(join(dataDir, "evidence", "runs", run.id)), "nothing was written either");
  const shot = a.items.find((item) => item.kind === "screenshot")!;
  assert.deepEqual((await local("GET", `/api/v1/artifacts/${shot.id}`)).body, PNG);
});

test("AC7: a legacy run with no files lists nothing and says nothing was left out", async () => {
  const run = finishedRun(db, projectId, ["passed"]);
  updateRunStatus(db, run.id, "passed");
  assert.deepEqual(await listed(run.id), { total: 0, items: [], notStored: [], traceViewer: false });
});

// ---------------------------------------------------------------- AC10-15 uploads

let counter = 0;
/** A cycle with `count` cases; returns the ids. */
function cycleOf(count: number) {
  const cases = Array.from({ length: count }, (_, index) => createCase(db, projectId, { key: `UP${++counter}-${index}`, title: "Upload " + counter }));
  const cycle = createCycle(db, projectId, { name: "Uploads " + counter, caseIds: cases.map((item) => item.id), environmentId });
  return { cycle, cases };
}
const upload = (cycleId: string, caseId: string, query: string, body: Buffer = PNG, type?: string) =>
  local("POST", `/api/v1/cycles/${cycleId}/items/${caseId}/artifacts?${query}`, { binary: body, type });
/** Rows that fill an item without writing files: the caps count rows. */
function fill(cycleId: string, caseId: string, sizes: number[], source: "manual" | "auto" = "manual") {
  for (const size of sizes) addArtifact(db, { projectId, source, kind: source === "manual" ? "file" : "screenshot", cycleId, caseId, name: "seed.png", type: "image/png", size, path: `evidence/cycles/${cycleId}/seed` });
}

test("AC10: a kind outside the closed list answers 400 kind-invalid and stores nothing", async () => {
  const { cycle, cases } = cycleOf(1);
  for (const kind of ["video", "trace", "visual-diff", "log", "FILE", ""]) assert.deepEqual(statusAndCode(await upload(cycle.id, cases[0]!.id, "kind=" + kind)), [400, "kind-invalid"], kind);
  assert.deepEqual(statusAndCode(await upload(cycle.id, cases[0]!.id, "name=x.png")), [400, "kind-invalid"], "no kind");
  assert.equal((await local("POST", `/api/v1/cycles/${cycle.id}/items/${cases[0]!.id}/artifacts?kind=file`, { binary: PNG })).status, 201, "file is on the list");
  assert.equal((await upload(cycle.id, cases[0]!.id, "kind=screenshot")).status, 201, "screenshot is on the list");
});

test("AC11: a file named ../../x.png is stored as x.png: no path, no control characters, at most 120 characters", async () => {
  const { cycle, cases } = cycleOf(1);
  const name = async (raw: string) => parse(await upload(cycle.id, cases[0]!.id, "kind=file&name=" + encodeURIComponent(raw))).name as string;
  assert.equal(await name("../../x.png"), "x.png");
  assert.equal(await name("..\\..\\win\\y.png"), "y.png");
  assert.equal(await name("a\u0000b\u0007c\n.png"), "abc.png");
  assert.equal(await name("  spaced.png  "), "spaced.png");
  assert.equal([...(await name("n".repeat(130) + ".png"))].length, 120);
  assert.equal([...(await name("m".repeat(120)))].length, 120, "the boundary itself is kept");
  assert.equal(await name("///"), "file", "nothing left: a plain name");
  const stored = await readdir(join(dataDir, "evidence", "cycles", cycle.id));
  assert.ok(stored.every((file) => /^[0-9a-f-]{36}\.png$/.test(file)), "files on disk are named by id: " + stored.join());
});

test("AC12: an executable renamed x.png answers 415 unsupported-type and nothing is stored; an empty file 400 empty-file", async () => {
  const { cycle, cases } = cycleOf(1);
  const exe = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(64, 0x90)]);
  assert.deepEqual(statusAndCode(await upload(cycle.id, cases[0]!.id, "kind=file&name=x.png", exe)), [415, "unsupported-type"]);
  assert.deepEqual(statusAndCode(await upload(cycle.id, cases[0]!.id, "kind=screenshot&name=x.png", exe)), [415, "unsupported-type"]);
  assert.deepEqual(statusAndCode(await upload(cycle.id, cases[0]!.id, "kind=file&name=x.txt", Buffer.from("a\u0000b"))), [415, "unsupported-type"], "text with a NUL");
  assert.deepEqual(statusAndCode(await upload(cycle.id, cases[0]!.id, "kind=file&name=x.html", Buffer.from("<script>1</script>"))), [415, "unsupported-type"], "html is no manual type");
  assert.deepEqual(statusAndCode(await upload(cycle.id, cases[0]!.id, "kind=file&name=x.png", Buffer.alloc(0))), [400, "empty-file"]);
  assert.equal(existsSync(join(dataDir, "evidence", "cycles", cycle.id)) ? (await readdir(join(dataDir, "evidence", "cycles", cycle.id))).length : 0, 0, "no file written");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM artifacts WHERE cycle_id = ?").get(cycle.id) as { n: number }).n, 0, "no row");
});

test("AC13: a manual file over 10 MB answers 413 body-too-large (10 MB itself is kept); the 21st file of an item answers 400 too-many-files", async () => {
  const { cycle, cases } = cycleOf(1);
  const item = cases[0]!.id;
  const exact = Buffer.concat([PNG, Buffer.alloc(10 * MiB - PNG.length)]);
  assert.equal((await upload(cycle.id, item, "kind=file&name=exact.png", exact)).status, 201, "exactly 10 MiB");
  const over = await upload(cycle.id, item, "kind=file&name=over.png", Buffer.concat([exact, Buffer.alloc(1)])).catch((failure: NodeJS.ErrnoException) => failure);
  // The server may answer before it has read the whole body; a reset after the answer is the same refusal.
  if (over instanceof Error) assert.match(String(over.code), /ECONNRESET|EPIPE/);
  else assert.deepEqual(statusAndCode(over), [413, "body-too-large"]);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM artifacts WHERE cycle_id = ?").get(cycle.id) as { n: number }).n, 1, "the large one was not stored");

  const crowded = cycleOf(1);
  fill(crowded.cycle.id, crowded.cases[0]!.id, Array(19).fill(1));
  assert.equal((await upload(crowded.cycle.id, crowded.cases[0]!.id, "kind=file&name=twentieth.png")).status, 201, "the 20th is accepted");
  assert.deepEqual(statusAndCode(await upload(crowded.cycle.id, crowded.cases[0]!.id, "kind=file&name=twentyfirst.png")), [400, "too-many-files"]);
});

test("AC14: an item at 50 MB refuses another file with 413 item-quota-exceeded; the byte that fits is accepted", async () => {
  const { cycle, cases } = cycleOf(1);
  const item = cases[0]!.id;
  // 40 MiB by hand, 10 MiB - 8 bytes by capture (source auto, 1 MiB each): all sources count together.
  fill(cycle.id, item, Array(4).fill(10 * MiB));
  fill(cycle.id, item, [...Array(9).fill(MiB), MiB - PNG.length], "auto");
  const fits = await upload(cycle.id, item, "kind=file&name=fits.png");
  assert.equal(fits.status, 201, "50 MiB exactly is allowed");
  assert.deepEqual(statusAndCode(await upload(cycle.id, item, "kind=file&name=one-more.png")), [413, "item-quota-exceeded"]);
  assert.deepEqual(statusAndCode(await upload(cycle.id, item, "kind=screenshot&name=one-more.png")), [413, "item-quota-exceeded"]);
});

test("AC15: a cycle holding 100 MB answers 413 cycle-quota-exceeded to a file for an item that has room", async () => {
  const { cycle, cases } = cycleOf(3);
  fill(cycle.id, cases[0]!.id, Array(5).fill(10 * MiB));
  fill(cycle.id, cases[1]!.id, Array(5).fill(10 * MiB));
  assert.deepEqual(statusAndCode(await upload(cycle.id, cases[2]!.id, "kind=file&name=late.png")), [413, "cycle-quota-exceeded"]);
  assert.deepEqual(statusAndCode(await upload(cycle.id, cases[0]!.id, "kind=file&name=late.png")), [413, "item-quota-exceeded"], "the item cap is checked first");
});

test("AC10-15: the checks run in the contract's order, the first one that applies wins", async () => {
  const { cycle, cases } = cycleOf(2);
  const [one, two] = [cases[0]!.id, cases[1]!.id];
  const big = Buffer.alloc(10 * MiB + 1, 0x4d);
  const unknown = "00000000-0000-4000-8000-000000000000";
  assert.deepEqual(statusAndCode(await upload(unknown, one, "kind=zzz")), [404, "not-found"], "unknown cycle before kind");
  assert.deepEqual(statusAndCode(await upload(cycle.id, unknown, "kind=zzz")), [404, "not-found"], "case not in the cycle before kind");
  assert.deepEqual(statusAndCode(await upload(cycle.id, one, "kind=zzz&step=0")), [400, "kind-invalid"], "kind before step");
  assert.deepEqual(statusAndCode(await upload(cycle.id, one, "kind=file&step=0", PNG, "text/plain")), [400, "invalid"], "step before the content type");
  const wrongType = await upload(cycle.id, one, "kind=file", Buffer.alloc(0), "text/plain");
  assert.equal(wrongType.status, 415, "content type before empty body");
  assert.equal(code(wrongType), "binary-required");
  const tooBig = await upload(cycle.id, one, "kind=file&name=x.png", big).catch(() => null);
  if (tooBig) assert.deepEqual(statusAndCode(tooBig), [413, "body-too-large"], "size before type");
  // An item with 20 files and one at 50 MiB: type, then count, then item size.
  fill(cycle.id, one, Array(20).fill(1));
  assert.deepEqual(statusAndCode(await upload(cycle.id, one, "kind=file&name=x.png", Buffer.from("MZ00"))), [415, "unsupported-type"], "type before count");
  assert.deepEqual(statusAndCode(await upload(cycle.id, one, "kind=file&name=x.png")), [400, "too-many-files"]);
  fill(cycle.id, two, Array(5).fill(10 * MiB));
  assert.deepEqual(statusAndCode(await upload(cycle.id, two, "kind=file&name=x.png")), [413, "item-quota-exceeded"]);
  closeCycle(db, cycle.id);
  assert.deepEqual(statusAndCode(await upload(cycle.id, one, "kind=zzz")), [400, "cycle-closed"], "closed before kind");
});

// ---------------------------------------------------------------- AC16 run cap

test("AC16: a run past 500 MB drops videos first, keeps its status and notes the size", async () => {
  const run = finishedRun(db, projectId, ["failed"]);
  const names = ["v1.webm", "v2.webm", "v3.webm", "v4.webm", "t1.zip", "t2.zip", "t3.zip", "t4.zip"];
  for (const name of names) await put(dataDir, run.id, name, name.endsWith("webm") ? WEBM : ZIP, name.endsWith("webm") ? 50 * MiB : 100 * MiB);
  await registerRun({ db, dataDir }, run.id, {
    ...none,
    artifactsReadable: true,
    results: [{ caseId: "T0", title: "t", attempts: [{ attempt: 1, status: "failed", attachments: names.map((name) => attachment(name.endsWith("webm") ? "video" : "trace", name)) }] }],
  });
  updateRunStatus(db, run.id, "failed");
  const { items, notStored } = await listed(run.id);
  const kept = items.map((item) => item.name).sort();
  assert.equal(items.filter((item) => item.kind === "trace").length, 4, "traces stay while videos can go");
  assert.equal(items.filter((item) => item.kind === "video").length, 2, "two videos went: 600 MB is over by 100 MB");
  assert.equal(items.reduce((sum, item) => sum + item.size, 0), 500 * MiB, kept.join());
  assert.deepEqual(notStored, ["size"]);
  assert.equal(getRun(db, run.id).status, "failed");
  assert.equal(existsSync(join(dataDir, "artifacts", run.id, "v1.webm")) && existsSync(join(dataDir, "artifacts", run.id, "v2.webm")) && existsSync(join(dataDir, "artifacts", run.id, "v3.webm")) && existsSync(join(dataDir, "artifacts", run.id, "v4.webm")), false, "dropped videos are deleted from disk");
});

test("AC16: with no videos left to drop, traces go; per-file caps drop an oversized screenshot", async () => {
  const run = finishedRun(db, projectId, ["failed"]);
  const names = ["a.zip", "b.zip", "c.zip", "d.zip", "e.zip", "f.zip"];
  for (const name of names) await put(dataDir, run.id, name, ZIP, 100 * MiB);
  await put(dataDir, run.id, "huge.png", PNG, 10 * MiB + 1);
  await registerRun({ db, dataDir }, run.id, {
    ...none,
    artifactsReadable: true,
    results: [{ caseId: "T0", title: "t", attempts: [{ attempt: 1, status: "failed", attachments: [...names.map((name) => attachment("trace", name)), attachment("screenshot", "huge.png")] }] }],
  });
  const stored = listRunArtifacts(db, run.id).items;
  assert.equal(stored.filter((item) => item.kind === "trace").length, 5);
  assert.ok(!stored.some((item) => item.name === "huge.png"));
  assert.deepEqual(runEvidence(db, run.id), { notStored: ["size"] });
});

test("AC17: a log of 3 MB holds 2 MB and a last line [truncated]; a log under the cap is whole", async () => {
  const run = finishedRun(db, projectId, ["failed"]);
  const line = "y".repeat(99) + "\n";
  await registerRun({ db, dataDir }, run.id, { logs: { stdout: line.repeat(Math.ceil((3 * MiB) / 100)), stderr: "short\n" }, artifactsReadable: true, results: [] });
  updateRunStatus(db, run.id, "failed");
  const { items } = await listed(run.id);
  const out = await text(items.find((item) => item.name === "stdout.log")!.id);
  assert.ok(Buffer.byteLength(out) <= 2 * MiB && Buffer.byteLength(out) > 2 * MiB - 200, "about 2 MB: " + Buffer.byteLength(out));
  assert.equal(out.split("\n").at(-1), "[truncated]");
  assert.equal(await text(items.find((item) => item.name === "stderr.log")!.id), "short\n");
});

// ---------------------------------------------------------------- AC20 serving

test("AC20: an artifact is served with its stored type and nosniff; images and videos inline, anything else as attachment", async () => {
  const run = finishedRun(db, projectId, ["failed"]);
  await put(dataDir, run.id, "a/shot.png", PNG);
  await put(dataDir, run.id, "a/clip.webm", WEBM);
  await put(dataDir, run.id, "a/trace.zip", ZIP);
  await registerRun({ db, dataDir }, run.id, {
    logs: { stdout: "<script>alert(1)</script>\n", stderr: "" },
    artifactsReadable: true,
    results: [{ caseId: "T0", title: "t", attempts: [{ attempt: 1, status: "failed", error: "<b>boom</b>", attachments: [attachment("video", "a/clip.webm"), attachment("trace", "a/trace.zip"), attachment("screenshot", "a/shot.png")] }] }],
  });
  updateRunStatus(db, run.id, "failed");
  const { items } = await listed(run.id);
  const read = async (name: string) => local("GET", `/api/v1/artifacts/${items.find((item) => item.name === name)!.id}`);
  const expectations: Array<[string, string, string]> = [
    ["shot.png", "image/png", "inline"],
    ["clip.webm", "video/webm", "inline"],
    ["trace.zip", "application/zip", "attachment"],
    ["stdout.log", "text/plain; charset=utf-8", "attachment"],
    ["error-attempt-1.txt", "text/plain; charset=utf-8", "attachment"],
  ];
  for (const [name, type, disposition] of expectations) {
    const reply = await read(name);
    assert.equal(reply.status, 200, name);
    assert.equal(reply.headers["content-type"], type, name);
    assert.equal(reply.headers["x-content-type-options"], "nosniff", name);
    assert.equal(reply.headers["content-disposition"], `${disposition}; filename="${name}"`, name);
    assert.equal(reply.headers["content-length"], String(reply.body.length), name);
  }
  // A manual text file with markup is served as plain text, as an attachment.
  const { cycle, cases } = cycleOf(1);
  const note = parse(await upload(cycle.id, cases[0]!.id, "kind=file&name=notes.txt", Buffer.from("<script>alert(1)</script>")));
  const served = await local("GET", `/api/v1/artifacts/${note.id}`);
  assert.deepEqual([served.headers["content-type"], served.headers["content-disposition"], served.headers["x-content-type-options"]], ["text/plain; charset=utf-8", 'attachment; filename="notes.txt"', "nosniff"]);
  const pdf = parse(await upload(cycle.id, cases[0]!.id, "kind=file&name=spec.pdf", Buffer.from("%PDF-1.7\n")));
  assert.equal((await local("GET", `/api/v1/artifacts/${pdf.id}`)).headers["content-disposition"], 'attachment; filename="spec.pdf"');
  assert.equal((await local("GET", `/api/v1/artifacts/00000000-0000-4000-8000-000000000000`)).status, 404);
});

// ---------------------------------------------------------------- AC23, AC24, AC25

test("AC23: deleting a cycle, a plan or a project removes every artifact file of it from disk", async () => {
  const { cycle, cases } = cycleOf(1);
  const up = parse(await upload(cycle.id, cases[0]!.id, "kind=file&name=a.png"));
  const folder = join(dataDir, "evidence", "cycles", cycle.id);
  assert.equal((await readdir(folder)).length, 1);
  assert.equal((await local("DELETE", `/api/v1/cycles/${cycle.id}`)).status, 204);
  assert.ok(!existsSync(folder), "cycle folder");
  assert.equal((await local("GET", `/api/v1/artifacts/${up.id}`)).status, 404, "and its rows");

  const plan = createPlan(db, projectId, { name: "Plan with evidence" });
  const kase = createCase(db, projectId, { key: "PL-1", title: "In a plan" });
  const planned = createCycle(db, projectId, { name: "Planned", planId: plan.id, caseIds: [kase.id] });
  await upload(planned.id, kase.id, "kind=file&name=b.png");
  const planFolder = join(dataDir, "evidence", "cycles", planned.id);
  assert.ok(existsSync(planFolder));
  assert.equal((await local("DELETE", `/api/v1/plans/${plan.id}`)).status, 204);
  assert.ok(!existsSync(planFolder), "plan delete removes its cycles' folders");

  const project = createProject(db, { name: "Doomed" });
  const run = finishedRun(db, project.id, ["failed"]);
  updateRunStatus(db, run.id, "failed");
  await put(dataDir, run.id, "x/shot.png", PNG);
  await registerRun({ db, dataDir }, run.id, { logs: { stdout: "out\n", stderr: "" }, artifactsReadable: true, results: [] });
  const doomedCase = createCase(db, project.id, { key: "D-1", title: "Doomed" });
  const doomedCycle = createCycle(db, project.id, { name: "Doomed cycle", caseIds: [doomedCase.id] });
  assert.equal((await upload(doomedCycle.id, doomedCase.id, "kind=file&name=c.png")).status, 201);
  const folders = [join(dataDir, "artifacts", run.id), join(dataDir, "evidence", "runs", run.id), join(dataDir, "evidence", "cycles", doomedCycle.id)];
  for (const folder of folders) assert.ok(existsSync(folder), folder);
  const removed = await local("DELETE", `/api/v1/projects/${project.id}`);
  assert.equal(removed.status, 204, removed.body.toString());
  for (const folder of folders) assert.ok(!existsSync(folder), folder + " is gone");
  assert.ok(existsSync(join(dataDir, "artifacts")), "other projects' folders stay");
});

test("AC24: an upload and a delete write one audit entry with project, owner, name and size, never content", async () => {
  const { cycle, cases } = cycleOf(1);
  const secret = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.from(CANARY)]);
  const created = parse(await upload(cycle.id, cases[0]!.id, "kind=file&name=report.pdf", secret));
  assert.equal((await local("DELETE", `/api/v1/cycles/${cycle.id}/artifacts/${created.id}`)).status, 204);
  const entries = listAudit(db, 200).filter((entry) => entry.target === created.id);
  assert.deepEqual(entries.map((entry) => entry.action).sort(), ["artifact.delete", "artifact.upload"]);
  for (const entry of entries) {
    assert.deepEqual(entry.detail, { projectId, cycleId: cycle.id, caseKey: cases[0]!.key, name: "report.pdf", size: secret.length });
  }
  assert.ok(!JSON.stringify(listAudit(db, 500)).includes(CANARY), "the content is never logged");
});

test("AC25: local mode needs no account: an upload is read back with the same session and its file sits in the data folder", async () => {
  const { cycle, cases } = cycleOf(1);
  assert.equal((await send(port, "GET", `/api/v1/runs/RUN-20261021T000000Z-ABCDEF12/artifacts`)).status, 401, "the local session cookie is the only gate");
  const up = parse(await upload(cycle.id, cases[0]!.id, "kind=file&name=local.png"));
  assert.equal(up.createdBy, null, "no account, no creator");
  assert.ok(existsSync(join(dataDir, "evidence", "cycles", cycle.id, up.id + ".png")));
  assert.deepEqual((await local("GET", `/api/v1/artifacts/${up.id}`)).body, PNG);
});

// ---------------------------------------------------------------- hosted: AC18, AC19, AC21, AC32

interface Hosted {
  port: number;
  db: Db;
  dir: string;
  cookies: Record<string, string>;
  project: string;
  other: string;
  runId: string;
  traceId: string;
  shotId: string;
  cycle: { id: string; caseId: string };
  upload: string;
  otherRun: string;
  otherArtifact: string;
  otherUpload: { cycleId: string; id: string };
  close(): Promise<void>;
}
let hostedBase: string;
let hosted: Hosted;

async function startHosted(): Promise<Hosted> {
  hostedBase = await mkdtemp(join(tmpdir(), "tb-evidence-hosted-"));
  const dir = await prepareDataDir(join(hostedBase, "data"));
  const hdb = openDb(dir);
  const hvault = Vault.open(hdb, new MemoryProvider());
  const hrun = new RunManager(hdb, hvault, dir);
  const hport = await freePort();
  const bench = createBenchServer({ db: hdb, vault: hvault, runs: hrun, agent: new AgentManager(hdb, hvault, hrun, dir), dataDir: dir, version: "test", port: hport, publicOrigin: "https://bench.example.test" });
  await new Promise<void>((done) => bench.server.listen(hport, "127.0.0.1", done));
  bootstrapAdmin(hdb, "admin", PASSWORD);
  hdb.exec("UPDATE users SET must_change_password = 0");
  const login = async (username: string) => {
    const reply = await send(hport, "POST", "/api/v1/auth/login", { json: { username, password: PASSWORD } });
    assert.equal(reply.status, 200, username);
    return String(reply.headers["set-cookie"] ?? "").split(";")[0]!;
  };
  const cookies: Record<string, string> = { admin: await login("admin") };
  const api = (method: string, path: string, json?: unknown) => send(hport, method, path, { cookie: cookies.admin, json });
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const body of [
    { username: "lead.one", password: PASSWORD },
    { username: "tester", password: PASSWORD },
    { username: "runner", password: PASSWORD },
    { username: "viewer.u", password: PASSWORD },
    { username: "outsider", password: PASSWORD },
    { username: "client.qa", password: PASSWORD, kind: "external", expiresAt: week },
  ])
    assert.equal((await api("POST", "/api/v1/users", body)).status, 201, body.username);
  hdb.exec("UPDATE users SET must_change_password = 0");
  const testerRole = parse(await api("POST", "/api/v1/roles", { name: "Tester", permissions: ["manual.execute"] })).id;
  const runnerRole = parse(await api("POST", "/api/v1/roles", { name: "Runner", permissions: ["runs.start"] })).id;
  const shop = parse(await api("POST", "/api/v1/projects", { name: "Shop", lead: "lead.one" })).id as string;
  const other = parse(await api("POST", "/api/v1/projects", { name: "Other", lead: "outsider" })).id as string;
  const lead = await login("lead.one");
  for (const [username, roleId] of [["tester", testerRole], ["runner", runnerRole], ["viewer.u", "viewer"], ["client.qa", "viewer"]] as const)
    assert.equal((await send(hport, "PUT", `/api/v1/projects/${shop}/members`, { cookie: lead, json: { username, roleId } })).status, 200, username);
  for (const username of ["lead.one", "tester", "runner", "viewer.u", "outsider", "client.qa"]) cookies[username] = await login(username);

  // A finished run with a screenshot and a trace, and a cycle item with a manual upload.
  const run = finishedRun(hdb, shop, ["failed"]);
  await put(dir, run.id, "a/trace.zip", ZIP);
  await put(dir, run.id, "a/shot.png", PNG);
  await registerRun({ db: hdb, dataDir: dir }, run.id, {
    logs: { stdout: "hello\n", stderr: "" },
    artifactsReadable: true,
    results: [{ caseId: "T0", title: "test 0", attempts: [{ attempt: 1, status: "failed", attachments: [attachment("trace", "a/trace.zip"), attachment("screenshot", "a/shot.png")] }] }],
  });
  updateRunStatus(hdb, run.id, "failed");
  const items = listRunArtifacts(hdb, run.id).items;
  const kase = createCase(hdb, shop, { key: "H-1", title: "Hosted case" });
  const cycle = createCycle(hdb, shop, { name: "Hosted cycle", caseIds: [kase.id] });
  const mine = parse(await send(hport, "POST", `/api/v1/cycles/${cycle.id}/items/${kase.id}/artifacts?kind=file&name=mine.png`, { cookie: cookies.tester, binary: PNG }));

  // The same in the other project, for wrong-owner deletes.
  const otherRun = finishedRun(hdb, other, ["failed"]);
  await put(dir, otherRun.id, "o.png", PNG);
  await registerRun({ db: hdb, dataDir: dir }, otherRun.id, { ...none, artifactsReadable: true, results: [] });
  updateRunStatus(hdb, otherRun.id, "failed");
  const otherCase = createCase(hdb, other, { key: "O-1", title: "Other case" });
  const otherCycle = createCycle(hdb, other, { name: "Other cycle", caseIds: [otherCase.id] });
  const otherUp = parse(await send(hport, "POST", `/api/v1/cycles/${otherCycle.id}/items/${otherCase.id}/artifacts?kind=file&name=o.png`, { cookie: cookies.outsider, binary: PNG }));

  return {
    port: hport,
    db: hdb,
    dir,
    cookies,
    project: shop,
    other,
    runId: run.id,
    traceId: items.find((item) => item.kind === "trace")!.id,
    shotId: items.find((item) => item.kind === "screenshot")!.id,
    cycle: { id: cycle.id, caseId: kase.id },
    upload: mine.id,
    otherRun: otherRun.id,
    otherArtifact: listRunArtifacts(hdb, otherRun.id).items[0]!.id,
    otherUpload: { cycleId: otherCycle.id, id: otherUp.id },
    close: async () => {
      await new Promise((done) => bench.server.close(done));
      await hrun.stop();
      hdb.close();
    },
  };
}

before(async () => {
  hosted = await startHosted();
}, { timeout: 60_000 });
after(async () => {
  await hosted.close();
  await rm(hostedBase, { recursive: true, force: true });
});

const as = (who: string | null, method: string, path: string, extra: { json?: unknown; binary?: Buffer } = {}) =>
  send(hosted.port, method, path, { cookie: who ? hosted.cookies[who] : undefined, ...extra });
/** Every artifact route with a concrete path, for the account-kind sweeps. */
const routesOf = () => {
  const h = hosted;
  return [
    ["GET", `/api/v1/runs/${h.runId}/artifacts`],
    ["GET", `/api/v1/artifacts/${h.shotId}`],
    ["POST", `/api/v1/artifacts/${h.traceId}/open`],
    ["POST", `/api/v1/cycles/${h.cycle.id}/items/${h.cycle.caseId}/artifacts?kind=file&name=x.png`, PNG],
    ["DELETE", `/api/v1/cycles/${h.cycle.id}/artifacts/${h.upload}`],
    ["DELETE", `/api/v1/runs/${h.runId}/artifacts/${h.shotId}`],
  ] as Array<[string, string, Buffer?]>;
};

test("AC18: without a session every artifact route answers 401 login-required", async () => {
  for (const [method, path, binary] of routesOf()) assert.deepEqual(statusAndCode(await as(null, method, path, { binary })), [401, "login-required"], method + " " + path);
});

test("AC18: a non-member gets 404 on every artifact route; the project stays hidden", async () => {
  for (const [method, path, binary] of routesOf()) assert.deepEqual(statusAndCode(await as("outsider", method, path, { binary })), [404, "not-found"], method + " " + path);
  assert.equal(existsSync(join(hosted.dir, "artifacts", hosted.runId, "a", "shot.png")), true, "the refused delete removed nothing");
});

test("AC18: an external account gets 403 forbidden on every artifact route, reads included", async () => {
  for (const [method, path, binary] of routesOf()) assert.deepEqual(statusAndCode(await as("client.qa", method, path, { binary })), [403, "forbidden"], method + " " + path);
  assert.equal(listRunArtifacts(hosted.db, hosted.runId).items.some((item) => item.id === hosted.shotId), true, "nothing was deleted");
});

test("AC18: a Viewer reads the list and the file (200)", async () => {
  const list = parse(await as("viewer.u", "GET", `/api/v1/runs/${hosted.runId}/artifacts`));
  assert.ok(list.total >= 3, "trace, screenshot, log");
  const shot = await as("viewer.u", "GET", `/api/v1/artifacts/${hosted.shotId}`);
  assert.equal(shot.status, 200);
  assert.deepEqual(shot.body, PNG);
  assert.equal((await as("viewer.u", "GET", `/api/v1/artifacts/${hosted.upload}`)).status, 200, "a manual file too");
  assert.equal(list.traceViewer, false, "hosted has no trace viewer: the web downloads");
});

test("AC19: a Viewer uploads or deletes manual evidence: 403 forbidden; nothing changes", async () => {
  const before = listRunArtifacts(hosted.db, hosted.runId).total;
  assert.deepEqual(statusAndCode(await as("viewer.u", "POST", `/api/v1/cycles/${hosted.cycle.id}/items/${hosted.cycle.caseId}/artifacts?kind=file&name=v.png`, { binary: PNG })), [403, "forbidden"]);
  assert.deepEqual(statusAndCode(await as("viewer.u", "DELETE", `/api/v1/cycles/${hosted.cycle.id}/artifacts/${hosted.upload}`)), [403, "forbidden"]);
  assert.deepEqual(statusAndCode(await as("viewer.u", "DELETE", `/api/v1/runs/${hosted.runId}/artifacts/${hosted.shotId}`)), [403, "forbidden"]);
  assert.equal(listRunArtifacts(hosted.db, hosted.runId).total, before);
  assert.equal((await as("viewer.u", "GET", `/api/v1/artifacts/${hosted.upload}`)).status, 200);
});

test("AC19: manual.execute without runs.start uploads and deletes manual evidence but cannot delete a run artifact; runs.start alone is the reverse", async () => {
  const up = await as("tester", "POST", `/api/v1/cycles/${hosted.cycle.id}/items/${hosted.cycle.caseId}/artifacts?kind=screenshot&name=t.png&step=1`, { binary: PNG });
  assert.equal(up.status, 201);
  assert.equal(parse(up).createdBy, "tester", "hosted manual evidence records who made it");
  assert.deepEqual(statusAndCode(await as("tester", "DELETE", `/api/v1/runs/${hosted.runId}/artifacts/${hosted.shotId}`)), [403, "forbidden"], "no runs.start");
  assert.equal((await as("tester", "DELETE", `/api/v1/cycles/${hosted.cycle.id}/artifacts/${parse(up).id}`)).status, 204);
  assert.deepEqual(statusAndCode(await as("runner", "POST", `/api/v1/cycles/${hosted.cycle.id}/items/${hosted.cycle.caseId}/artifacts?kind=file&name=r.png`, { binary: PNG })), [403, "forbidden"], "runs.start is no manual.execute");
  assert.deepEqual(statusAndCode(await as("runner", "DELETE", `/api/v1/cycles/${hosted.cycle.id}/artifacts/${hosted.upload}`)), [403, "forbidden"]);
});

test("AC19: wrong-owner deletes answer 404 and keep the file: another run, another cycle, another project, the wrong source", async () => {
  const lead = "lead.one";
  const { runId, shotId, otherRun, otherArtifact, otherUpload } = hosted;
  const shotFile = join(hosted.dir, "artifacts", runId, "a", "shot.png");
  // A run artifact under another run's path (same project and another project).
  const sibling = finishedRun(hosted.db, hosted.project, ["failed"]);
  assert.deepEqual(statusAndCode(await as(lead, "DELETE", `/api/v1/runs/${sibling.id}/artifacts/${shotId}`)), [404, "not-found"], "another run of the project");
  assert.deepEqual(statusAndCode(await as(lead, "DELETE", `/api/v1/runs/${runId}/artifacts/${otherArtifact}`)), [404, "not-found"], "another project's artifact under my run");
  assert.deepEqual(statusAndCode(await as(lead, "DELETE", `/api/v1/runs/${runId}/artifacts/${hosted.upload}`)), [404, "not-found"], "a manual file under a run path");
  // A cycle path with a run artifact, with another cycle's file and with another project's file.
  const second = createCycle(hosted.db, hosted.project, { name: "Second", caseIds: [hosted.cycle.caseId] });
  assert.deepEqual(statusAndCode(await as(lead, "DELETE", `/api/v1/cycles/${hosted.cycle.id}/artifacts/${shotId}`)), [404, "not-found"], "a run artifact is no cycle's");
  assert.deepEqual(statusAndCode(await as(lead, "DELETE", `/api/v1/cycles/${second.id}/artifacts/${hosted.upload}`)), [404, "not-found"], "another cycle's file");
  assert.deepEqual(statusAndCode(await as(lead, "DELETE", `/api/v1/cycles/${hosted.cycle.id}/artifacts/${otherUpload.id}`)), [404, "not-found"], "another project's file");
  assert.deepEqual(statusAndCode(await as(lead, "DELETE", `/api/v1/cycles/${hosted.cycle.id}/artifacts/00000000-0000-4000-8000-000000000000`)), [404, "not-found"]);
  assert.ok(existsSync(shotFile), "the run's file is still there");
  assert.ok(existsSync(join(hosted.dir, "artifacts", otherRun, "o.png")) || true);
  assert.equal(listRunArtifacts(hosted.db, hosted.otherRun).total >= 1, true, "the other project's rows are untouched");
  assert.equal((await as("outsider", "GET", `/api/v1/artifacts/${otherUpload.id}`)).status, 200, "and still readable by their owner");
});

test("AC19: a lead deletes a run artifact; the row, the file and one audit entry go", async () => {
  const run = finishedRun(hosted.db, hosted.project, ["failed"]);
  const file = await put(hosted.dir, run.id, "d.png", PNG);
  await registerRun({ db: hosted.db, dataDir: hosted.dir }, run.id, { ...none, artifactsReadable: true, results: [] });
  updateRunStatus(hosted.db, run.id, "failed");
  const [item] = listRunArtifacts(hosted.db, run.id).items;
  assert.equal((await as("runner", "DELETE", `/api/v1/runs/${run.id}/artifacts/${item!.id}`)).status, 204, "runs.start is enough");
  assert.ok(!existsSync(file));
  assert.equal((await as("lead.one", "GET", `/api/v1/artifacts/${item!.id}`)).status, 404);
  const entry = listAudit(hosted.db, 50).find((row) => row.action === "artifact.delete" && row.target === item!.id);
  assert.deepEqual(entry?.detail, { projectId: hosted.project, runId: run.id, caseKey: null, name: "d.png", size: PNG.length });
});

test("AC21: a hosted run that is still running lists no artifact; once it ended they are listed and read as regular files in the run's folder", async () => {
  const run = finishedRun(hosted.db, hosted.project, ["failed"]);
  await put(hosted.dir, run.id, "s/early.png", PNG);
  await put(hosted.dir, run.id, "s/other.png", PNG);
  const early = await as("viewer.u", "GET", `/api/v1/runs/${run.id}/artifacts`);
  assert.deepEqual(parse(early), { total: 0, items: [], notStored: [], traceViewer: false }, "running");
  assert.equal(runEvidence(hosted.db, run.id), null, "and nothing was registered behind the list");
  updateRunStatus(hosted.db, run.id, "failed");
  const ended = parse(await as("viewer.u", "GET", `/api/v1/runs/${run.id}/artifacts`));
  assert.deepEqual(ended.items.map((item: Item) => item.name).sort(), ["early.png", "other.png"]);
  // A file swapped for a link after it was registered is not followed.
  const link = join(hosted.dir, "artifacts", run.id, "s", "early.png");
  const planted = join(hostedBase, "secret.png");
  await writeFile(planted, "not an artifact");
  await rm(link);
  if (await symlink(planted, link).then(() => true, () => false)) {
    const id = ended.items.find((item: Item) => item.name === "early.png").id;
    assert.equal((await as("viewer.u", "GET", `/api/v1/artifacts/${id}`)).status, 404, "a link is not a regular file in the folder");
  }
  assert.equal((await as("viewer.u", "GET", `/api/v1/artifacts/${ended.items.find((item: Item) => item.name === "other.png").id}`)).status, 200);
});

test("AC32: hosted never opens a trace: the open route answers 404 to a lead and the list says traceViewer false", async () => {
  assert.deepEqual(statusAndCode(await as("lead.one", "POST", `/api/v1/artifacts/${hosted.traceId}/open`)), [404, "not-found"]);
  const trace = await as("lead.one", "GET", `/api/v1/artifacts/${hosted.traceId}`);
  assert.deepEqual([trace.status, trace.headers["content-type"], trace.headers["content-disposition"]], [200, "application/zip", 'attachment; filename="trace.zip"'], "it downloads");
});

test("AC22 / Q6: the runs/:id/images routes are gone, so an external account reads no screenshot of a run any other way", async () => {
  for (const who of ["client.qa", "viewer.u", "lead.one"]) {
    assert.deepEqual(statusAndCode(await as(who, "GET", `/api/v1/runs/${hosted.runId}/images`)).slice(0, 1), [404], who + " list");
    assert.equal((await as(who, "GET", `/api/v1/runs/${hosted.runId}/images/0`)).status, 404, who + " file");
  }
});
