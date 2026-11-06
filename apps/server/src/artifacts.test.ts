// TB-059 slice a, server side: registration of a run's files, the legacy scan, serving, upload checks, deletes and the
// trace open route (unit tests of artifacts.ts and routes-artifacts.ts; acceptance tests are tb059-evidence.test.ts).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import {
  closeCycle,
  createCase,
  createCycle,
  createProject,
  createRepository,
  createRun,
  createSuite,
  type Db,
  getArtifact,
  listAudit,
  listRunArtifacts,
  openDb,
  prepareDataDir,
  runEvidence,
  saveResults,
  updateRunStatus,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { legacyScan, listPng, registerRun, type RunFiles } from "./artifacts.ts";
import { RunManager } from "./runs.ts";
import { type BenchServerOptions, createBenchServer } from "./server.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]);
const MiB = 1024 * 1024;

let base: string;
let dataDir: string;
let repo: string;
let db: Db;
let runs: RunManager;
let options: BenchServerOptions;
let server: Server;
let port: number;
let token: string;
let projectId: string;
let suiteId: string;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-artifacts-"));
  dataDir = await prepareDataDir(join(base, "data"));
  repo = join(base, "repo");
  await mkdir(repo);
  db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  runs = new RunManager(db, vault, dataDir);
  projectId = createProject(db, { name: "Evidence" }).id;
  const repositoryId = createRepository(db, projectId, { name: "repo", location: repo }).id;
  suiteId = createSuite(db, projectId, { name: "E2E", kind: "playwright", repositoryId }).id;
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  port = (probe.address() as { port: number }).port;
  await new Promise((done) => probe.close(done));
  options = { db, vault, runs, agent: new AgentManager(db, vault, runs, dataDir), dataDir, version: "test", port };
  const bench = createBenchServer(options);
  token = bench.token;
  server = bench.server;
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
});

after(async () => {
  await new Promise((done) => server.close(done));
  db.close();
  await rm(base, { recursive: true, force: true });
});

function call(method: string, path: string, body?: Buffer): Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }> {
  const origin = `http://127.0.0.1:${port}`;
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    Cookie: `test_bench_session=${token}`,
    ...(method !== "GET" ? { Origin: origin } : {}),
    ...(body ? { "Content-Type": "application/octet-stream" } : {}),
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
const error = (reply: { body: Buffer }) => JSON.parse(reply.body.toString("utf8")).error;

/** A finished run with one result per entry, in that order. */
function finishedRun(statuses: Array<"passed" | "failed">) {
  const run = createRun(db, { projectId, suiteId, label: "E2E" });
  updateRunStatus(db, run.id, "running");
  saveResults(
    db,
    run.id,
    statuses.map((status, index) => ({ caseId: `T${index}`, title: `test ${index}`, file: null, status, durationMs: 1, retries: 0, flaky: false, errorCode: null, message: null })),
  );
  return run;
}

async function put(runId: string, path: string, head: Buffer, size = head.length) {
  const file = join(runs.artifactsDir(runId), path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, head);
  if (size > head.length) await truncate(file, size);
  return file;
}

const empty: Pick<RunFiles, "logs"> = { logs: { stdout: "", stderr: "" } };

test("registerRun: every failed attempt is kept with its number, a passed attempt's trace is deleted, oversized and unsafe files are not stored", async () => {
  const run = finishedRun(["failed", "passed"]);
  const files = {
    trace1: await put(run.id, "a/trace.zip", ZIP),
    shot1: await put(run.id, "a/test-failed-1.png", PNG),
    video2: await put(run.id, "a-retry1/video.webm", WEBM),
    big: await put(run.id, "a-retry1/huge.png", PNG, 11 * MiB),
    passedTrace: await put(run.id, "b/trace.zip", ZIP),
    loose: await put(run.id, "a/extra.png", PNG),
    unknown: await put(run.id, "a/notes.bin", Buffer.from("x")),
  };
  await writeFile(join(base, "outside.png"), PNG);
  const linked = await symlink(join(base, "outside.png"), join(runs.artifactsDir(run.id), "a", "link.png")).then(() => true, () => false);
  const attachment = (name: string, path: string) => ({ name, contentType: "application/octet-stream", path });
  await registerRun({ db, dataDir }, run.id, {
    ...empty,
    artifactsReadable: true,
    results: [
      {
        caseId: "T0",
        title: "test 0",
        attempts: [
          { attempt: 1, status: "failed", error: "Error: boom\n    at x", attachments: [attachment("trace", "a/trace.zip"), attachment("screenshot", "a/test-failed-1.png"), attachment("other", "a/notes.bin"), attachment("screenshot", "../../outside.png")] },
          { attempt: 2, status: "failed", attachments: [attachment("video", "a-retry1/video.webm"), attachment("screenshot", "a-retry1/huge.png")] },
        ],
      },
      { caseId: "T1", title: "test 1", attempts: [{ attempt: 1, status: "passed", attachments: [attachment("trace", "b/trace.zip")] }] },
    ],
  });
  const items = listRunArtifacts(db, run.id).items;
  const pick = (name: string) => items.find((item) => item.name === name);
  assert.deepEqual(
    items.map((item) => [item.kind, item.name, item.resultSeq, item.attempt]),
    [
      ["error", "error-attempt-1.txt", 0, 1],
      ["screenshot", "extra.png", 0, 1],
      ["screenshot", "test-failed-1.png", 0, 1],
      ["trace", "trace.zip", 0, 1],
      ["video", "video.webm", 0, 2],
    ],
  );
  assert.equal(pick("trace.zip")!.type, "application/zip");
  assert.equal(pick("video.webm")!.type, "video/webm");
  assert.equal(pick("extra.png")!.testTitle, "test 0", "a PNG no attachment named inherits its folder's result");
  assert.ok(!existsSync(files.passedTrace), "a passed attempt keeps no trace");
  assert.ok(!existsSync(files.big), "an oversized screenshot is deleted");
  assert.ok(existsSync(files.unknown) && existsSync(files.trace1) && existsSync(files.loose), "nothing kept is moved; unknown files stay");
  assert.ok(existsSync(join(base, "outside.png")), "a path out of the folder is never touched");
  if (linked) assert.ok(!items.some((item) => item.name === "link.png"), "a link is not registered");
  assert.deepEqual(runEvidence(db, run.id), { notStored: ["size"] });
  const error = getArtifact(db, pick("error-attempt-1.txt")!.id);
  assert.match(error.path, new RegExp(`^evidence/runs/${run.id}/[0-9a-f-]{36}\\.txt$`));
});

test("registerRun: over the run cap, the largest videos go first, then traces; unreadable runs keep their logs only", async (t) => {
  const run = finishedRun(["failed"]);
  await put(run.id, "v1.webm", WEBM, 40 * MiB);
  await put(run.id, "v2.webm", WEBM, 30 * MiB);
  await put(run.id, "t1.zip", ZIP, 20 * MiB);
  const { LIMITS } = await import("@test-bench/core");
  const cap = LIMITS.run;
  LIMITS.run = 55 * MiB;
  t.after(() => (LIMITS.run = cap));
  const attachment = (name: string, path: string) => ({ name, contentType: "x/y", path });
  await registerRun({ db, dataDir }, run.id, {
    logs: { stdout: "out line\n", stderr: "" },
    artifactsReadable: true,
    results: [{ caseId: "T0", title: "t", attempts: [{ attempt: 1, status: "failed", attachments: [attachment("video", "v1.webm"), attachment("video", "v2.webm"), attachment("trace", "t1.zip")] }] }],
  });
  assert.deepEqual(listRunArtifacts(db, run.id).items.map((item) => item.name).sort(), ["stdout.log", "t1.zip", "v2.webm"]);
  assert.deepEqual(runEvidence(db, run.id), { notStored: ["size"] });

  const kept = finishedRun(["failed"]);
  const left = await put(kept.id, "x/trace.zip", ZIP);
  await registerRun({ db, dataDir }, kept.id, {
    logs: { stdout: "", stderr: "err\n" },
    artifactsReadable: false,
    results: [{ caseId: "T0", title: "t", attempts: [{ attempt: 1, status: "passed", attachments: [attachment("trace", "x/trace.zip")] }] }],
  });
  assert.deepEqual(listRunArtifacts(db, kept.id).items.map((item) => item.name), ["stderr.log"]);
  assert.ok(existsSync(left), "nothing the run wrote is read or deleted while its container may live");
});

test("registerRun: past the row cap the extra files are deleted and noted as count, logs stay; pictures count into the run cap after videos and traces", async (t) => {
  const { LIMITS } = await import("@test-bench/core");
  const saved = { rows: LIMITS.runRows, run: LIMITS.run };
  t.after(() => Object.assign(LIMITS, { runRows: saved.rows, run: saved.run }));
  LIMITS.runRows = 3;
  const many = finishedRun(["failed"]);
  const shots = await Promise.all(["a", "b", "c", "d", "e"].map((name) => put(many.id, `${name}.png`, PNG)));
  await registerRun({ db, dataDir }, many.id, { logs: { stdout: "out\n", stderr: "" }, artifactsReadable: true, results: [] });
  assert.deepEqual(listRunArtifacts(db, many.id).items.map((item) => item.name).sort(), ["a.png", "b.png", "stdout.log"], "the log first, then files in order");
  assert.deepEqual(shots.map((file) => existsSync(file)), [true, true, false, false, false]);
  assert.deepEqual(runEvidence(db, many.id), { notStored: ["count"] });

  LIMITS.runRows = saved.rows;
  LIMITS.run = 15 * MiB;
  const heavy = finishedRun(["failed"]);
  const big = await Promise.all(["a", "b", "c"].map((name) => put(heavy.id, `${name}.png`, PNG, 8 * MiB)));
  await registerRun({ db, dataDir }, heavy.id, { ...empty, artifactsReadable: true, results: [] });
  assert.equal(listRunArtifacts(db, heavy.id).total, 1, "24 MiB of screenshots under a 15 MiB cap: the largest go until one fits");
  assert.equal(big.filter((file) => existsSync(file)).length, 1);
  assert.deepEqual(runEvidence(db, heavy.id), { notStored: ["size"] });
});

test("a run whose container was not confirmed gone is marked kept; deleting its project leaves its artifacts folder and removes the rest", async () => {
  const project = createProject(db, { name: "Kept run" });
  const make = () => {
    const run = createRun(db, { projectId: project.id, suiteId: null, label: "E2E" });
    updateRunStatus(db, run.id, "failed");
    return run;
  };
  const [live, gone, old] = [make(), make(), make()];
  const liveFile = await put(live.id, "x/shot.png", PNG);
  const goneFile = await put(gone.id, "x/shot.png", PNG);
  const oldFile = await put(old.id, "x/shot.png", PNG);
  await registerRun({ db, dataDir }, live.id, { logs: { stdout: "out\n", stderr: "" }, artifactsReadable: false, results: [] });
  await registerRun({ db, dataDir }, gone.id, { logs: { stdout: "out\n", stderr: "" }, artifactsReadable: true, results: [] });
  assert.deepEqual(runEvidence(db, live.id), { notStored: [], kept: true });
  assert.deepEqual(runEvidence(db, gone.id), { notStored: [] }, "a confirmed run is not marked");
  const { ownerIds, removeOwnerFolders } = await import("./artifacts.ts");
  const owners = ownerIds(db, { projectId: project.id });
  assert.deepEqual([owners.runIds.sort(), owners.keptRunIds], [[live.id, gone.id, old.id].sort(), [live.id]]);
  await removeOwnerFolders({ dataDir, runs: { confined: true } }, owners);
  assert.ok(existsSync(liveFile), "the folder a live container may write is neither unlocked nor removed");
  assert.ok(!existsSync(join(dataDir, "evidence", "runs", live.id)), "Test Bench's own folder of it goes");
  assert.ok(!existsSync(goneFile) && !existsSync(oldFile), "the others go whole");
});

test("listPng: sorted names with \"/\", nested folders, skipped names left out, links not followed, and a budget of entries read", async () => {
  const run = finishedRun(["failed"]);
  for (const name of ["b.png", "a/z.PNG", "a/c/y.png", "notes.txt", "a/readme.md"]) await put(run.id, name, PNG);
  const root = runs.artifactsDir(run.id);
  await writeFile(join(base, "elsewhere.png"), PNG);
  await mkdir(join(base, "elsewhere"), { recursive: true });
  await writeFile(join(base, "elsewhere", "deep.png"), PNG);
  const linked = await symlink(join(base, "elsewhere"), join(root, "linked-dir"), "dir").then(() => true, () => false);
  assert.deepEqual(await listPng(root), ["a/c/y.png", "a/z.PNG", "b.png"]);
  assert.deepEqual(await listPng(root, new Set(["a/z.PNG"])), ["a/c/y.png", "b.png"]);
  assert.deepEqual(await listPng(join(base, "no-such-folder")), []);
  assert.equal((await listPng(root, new Set(), 2)).length <= 2, true, "it stops reading after the budget");
  assert.ok(!linked || !(await listPng(root)).some((name) => name.includes("deep")), "a linked folder is not entered");
});

test("registerRun: a run already registered gets no second set of rows and keeps no stray text file", async () => {
  const run = finishedRun(["failed"]);
  const files = { ...empty, logs: { stdout: "once\n", stderr: "" }, artifactsReadable: true, results: [] };
  await registerRun({ db, dataDir }, run.id, files);
  await registerRun({ db, dataDir }, run.id, files);
  assert.equal(listRunArtifacts(db, run.id).total, 1);
  const { readdir } = await import("node:fs/promises");
  assert.equal((await readdir(join(dataDir, "evidence", "runs", run.id))).length, 1);
});

test("legacyScan: two lists at once register an old run's PNG files once, diffs grouped, metadata unknown", async () => {
  const run = finishedRun(["failed"]);
  updateRunStatus(db, run.id, "failed");
  await put(run.id, "t/shot-expected.png", PNG);
  await put(run.id, "t/shot-actual.png", PNG);
  await put(run.id, "t/shot-diff.png", PNG);
  await put(run.id, "t/page.png", PNG);
  await Promise.all([legacyScan(options, run.id), legacyScan(options, run.id)]);
  const items = listRunArtifacts(db, run.id).items;
  assert.equal(items.length, 4);
  assert.deepEqual(items.filter((item) => item.kind === "visual-diff").map((item) => [item.group, item.variant]).sort(), [
    ["t/shot", "actual"],
    ["t/shot", "diff"],
    ["t/shot", "expected"],
  ]);
  assert.ok(items.every((item) => item.resultSeq === null && item.attempt === null && item.caseKey === null));
  const listed = await call("GET", `/api/v1/runs/${run.id}/artifacts`);
  assert.equal(JSON.parse(listed.body.toString()).total, 4, "the list route scans no second time");
});

test("GET runs/:id/artifacts: empty while running; serving gives the stored type, inline only for images and videos", async () => {
  const run = finishedRun(["failed"]);
  await put(run.id, "a/trace.zip", ZIP);
  await put(run.id, "a/shot.png", PNG);
  assert.deepEqual(JSON.parse((await call("GET", `/api/v1/runs/${run.id}/artifacts`)).body.toString()), { total: 0, items: [], notStored: [], traceViewer: false });
  await registerRun({ db, dataDir }, run.id, {
    ...empty,
    artifactsReadable: true,
    results: [{ caseId: "T0", title: "t", attempts: [{ attempt: 1, status: "failed", attachments: [{ name: "trace", contentType: "application/zip", path: "a/trace.zip" }] }] }],
  });
  updateRunStatus(db, run.id, "failed");
  const page = JSON.parse((await call("GET", `/api/v1/runs/${run.id}/artifacts?limit=1`)).body.toString());
  assert.equal(page.total, 2);
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].path, undefined, "the stored path never leaves the server");
  const all = JSON.parse((await call("GET", `/api/v1/runs/${run.id}/artifacts`)).body.toString()).items as Array<{ id: string; name: string }>;
  const image = await call("GET", `/api/v1/artifacts/${all.find((item) => item.name === "shot.png")!.id}`);
  assert.equal(image.status, 200);
  assert.equal(image.headers["content-type"], "image/png");
  assert.equal(image.headers["content-disposition"], 'inline; filename="shot.png"');
  assert.equal(image.headers["x-content-type-options"], "nosniff");
  assert.deepEqual(image.body, PNG);
  const trace = await call("GET", `/api/v1/artifacts/${all.find((item) => item.name === "trace.zip")!.id}`);
  assert.equal(trace.headers["content-type"], "application/zip");
  assert.equal(trace.headers["content-disposition"], 'attachment; filename="trace.zip"');
  assert.equal(trace.headers["content-length"], String(ZIP.length));
  await rm(join(runs.artifactsDir(run.id), "a", "shot.png"));
  assert.equal((await call("GET", `/api/v1/artifacts/${all.find((item) => item.name === "shot.png")!.id}`)).status, 404, "file gone");
});

test("upload: errors in the contract's order, then 201 with the item's metadata; delete checks the owner; cycle delete removes the folder", async () => {
  const item = createCase(db, projectId, { key: "LOGIN-1", title: "Sign in" });
  const cycle = createCycle(db, projectId, { name: "C1", caseIds: [item.id] });
  const other = createCycle(db, projectId, { name: "C2", caseIds: [item.id] });
  const url = (query: string, cycleId = cycle.id) => `/api/v1/cycles/${cycleId}/items/${item.id}/artifacts?${query}`;
  assert.equal((await call("POST", `/api/v1/cycles/${cycle.id}/items/00000000-0000-4000-8000-000000000000/artifacts?kind=file`, PNG)).status, 404);
  const kind = await call("POST", url("kind=video&step=0"), PNG);
  assert.equal(error(kind), "kind-invalid", "kind before step");
  assert.equal(error(await call("POST", url("kind=file&step=501"), Buffer.alloc(0))), "invalid", "step before the body");
  assert.equal(error(await call("POST", url("kind=file&step=2"), Buffer.alloc(0))), "empty-file");
  const exe = await call("POST", url("kind=file&name=x.png"), Buffer.from("MZ\u0090\u0000"));
  assert.deepEqual([exe.status, error(exe)], [415, "unsupported-type"]);
  const pdfAsShot = await call("POST", url("kind=screenshot&name=a.pdf"), Buffer.from("%PDF-1.7"));
  assert.deepEqual([pdfAsShot.status, error(pdfAsShot)], [415, "unsupported-type"]);
  const created = await call("POST", url("kind=screenshot&step=2&name=..%2F..%2Fx.png"), PNG);
  assert.equal(created.status, 201);
  const artifact = JSON.parse(created.body.toString());
  assert.deepEqual([artifact.name, artifact.caseKey, artifact.step, artifact.source, artifact.type], ["x.png", "LOGIN-1", 2, "manual", "image/png"]);
  const stored = getArtifact(db, artifact.id);
  assert.equal(stored.path, `evidence/cycles/${cycle.id}/${artifact.id}.png`);
  assert.ok(existsSync(join(dataDir, stored.path)));
  const entry = listAudit(db, 5).find((row) => row.action === "artifact.upload");
  assert.deepEqual(entry?.detail, { projectId, cycleId: cycle.id, caseKey: "LOGIN-1", name: "x.png", size: PNG.length });

  assert.equal((await call("DELETE", `/api/v1/cycles/${other.id}/artifacts/${artifact.id}`)).status, 404, "artifact of another cycle");
  const run = finishedRun(["failed"]);
  assert.equal((await call("DELETE", `/api/v1/runs/${run.id}/artifacts/${artifact.id}`)).status, 404, "a cycle artifact is no run's");
  closeCycle(db, other.id);
  assert.equal(error(await call("POST", url("kind=video", other.id), PNG)), "cycle-closed", "closed before kind");

  const second = JSON.parse((await call("POST", url("kind=file&name=b.png"), PNG)).body.toString());
  assert.equal((await call("DELETE", `/api/v1/cycles/${cycle.id}/artifacts/${second.id}`)).status, 204);
  assert.ok(!existsSync(join(dataDir, "evidence", "cycles", cycle.id, second.id + ".png")));
  assert.equal(listAudit(db, 5).find((row) => row.action === "artifact.delete")?.detail.name, "b.png");

  assert.equal((await call("DELETE", `/api/v1/cycles/${cycle.id}`)).status, 204);
  assert.ok(!existsSync(join(dataDir, "evidence", "cycles", cycle.id)), "the cycle's folder goes with it");
});

test("DELETE runs/:id/artifacts/:id: only the run's own artifact; the file goes after the row", async () => {
  const run = finishedRun(["failed"]);
  const file = await put(run.id, "s.png", PNG);
  const other = finishedRun(["failed"]);
  await registerRun({ db, dataDir }, run.id, { ...empty, artifactsReadable: true, results: [] });
  await registerRun({ db, dataDir }, other.id, { ...empty, artifactsReadable: true, results: [] });
  const [shot] = listRunArtifacts(db, run.id).items;
  assert.equal((await call("DELETE", `/api/v1/runs/${other.id}/artifacts/${shot!.id}`)).status, 404);
  assert.equal((await call("DELETE", `/api/v1/runs/${run.id}/artifacts/${shot!.id}`)).status, 204);
  assert.ok(!existsSync(file));
  assert.equal(listRunArtifacts(db, run.id).total, 0);
});

test("POST artifacts/:id/open: 404 without the shell or for a non-trace, 409 without a viewer, else the shell gets both paths", async (t) => {
  const run = finishedRun(["failed"]);
  await put(run.id, "a/trace.zip", ZIP);
  await put(run.id, "a/shot.png", PNG);
  await registerRun({ db, dataDir }, run.id, {
    ...empty,
    artifactsReadable: true,
    results: [{ caseId: "T0", title: "t", attempts: [{ attempt: 1, status: "failed", attachments: [{ name: "trace", contentType: "application/zip", path: "a/trace.zip" }] }] }],
  });
  updateRunStatus(db, run.id, "failed");
  const items = listRunArtifacts(db, run.id).items;
  const trace = items.find((item) => item.kind === "trace")!;
  const shot = items.find((item) => item.kind === "screenshot")!;
  assert.equal((await call("POST", `/api/v1/artifacts/${trace.id}/open`)).status, 404, "no shell");
  const sent: Array<[string, string]> = [];
  options.openTrace = (viewer, file) => (sent.push([viewer, file]), true);
  t.after(() => delete options.openTrace);
  assert.equal(JSON.parse((await call("GET", `/api/v1/runs/${run.id}/artifacts`)).body.toString()).traceViewer, true);
  assert.equal((await call("POST", `/api/v1/artifacts/${shot.id}/open`)).status, 404, "not a trace");
  const missing = await call("POST", `/api/v1/artifacts/${trace.id}/open`);
  assert.deepEqual([missing.status, error(missing)], [409, "trace-viewer-unavailable"]);
  // The project's own Playwright: @playwright/test beside playwright-core with its static viewer.
  await mkdir(join(repo, "node_modules", "@playwright", "test"), { recursive: true });
  await writeFile(join(repo, "node_modules", "@playwright", "test", "cli.js"), "");
  const viewer = join(repo, "node_modules", "playwright-core", "lib", "vite", "traceViewer");
  await mkdir(viewer, { recursive: true });
  await writeFile(join(repo, "node_modules", "playwright-core", "package.json"), JSON.stringify({ name: "playwright-core" }));
  await writeFile(join(viewer, "index.html"), "<!doctype html>");
  assert.equal((await call("POST", `/api/v1/artifacts/${trace.id}/open`)).status, 204);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]![1], join(dataDir, "artifacts", run.id, "a", "trace.zip"));
  assert.ok(sent[0]![0].endsWith(join("playwright-core", "lib", "vite", "traceViewer")));
  await rm(join(repo, "node_modules"), { recursive: true, force: true });
});

test("project delete removes its runs' and cycles' folders", async () => {
  const project = createProject(db, { name: "Gone" });
  const run = createRun(db, { projectId: project.id, suiteId: null, label: "x", status: "failed" });
  const file = join(runs.artifactsDir(run.id), "s.png");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, PNG);
  await mkdir(join(dataDir, "evidence", "runs", run.id), { recursive: true });
  assert.equal((await call("DELETE", `/api/v1/projects/${project.id}`)).status, 204);
  assert.ok(!existsSync(runs.artifactsDir(run.id)));
  assert.ok(!existsSync(join(dataDir, "evidence", "runs", run.id)));
});
