// TB-059b, server side: the stored zip writer (ADR 0041), the bundle of one result (leave-out order, entry names,
// summary, error text, a file that goes away mid-download), and what registration adds (step and SHA-256, ADR 0063).
// Archives are read back with yauzl, a dependency of @test-bench/cases (not of the server).
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, truncate, unlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { after, before, test } from "node:test";
import { crc32 } from "node:zlib";
import { addArtifact, createProject, createRun, type Db, LIMITS, listRunArtifacts, openDb, prepareDataDir, saveResults, updateRunStatus } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { entryName, overLimit, registerRun, resultBundle, sha256File } from "./artifacts.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";
import { zipName, zipStream } from "./zip.ts";

const yauzl = createRequire(resolve(import.meta.dirname, "../../../packages/cases/package.json"))("yauzl");

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]);
const MiB = 1024 * 1024;
const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

type Unzipped = { name: string; crc: number; method: number; data: Buffer };

/** Every entry of an archive, in order, with its stored CRC and bytes. */
function unzip(buffer: Buffer): Promise<Unzipped[]> {
  return new Promise((done, fail) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (error: Error | null, zip: any) => {
      if (error) return fail(error);
      const out: Unzipped[] = [];
      zip.on("error", fail);
      zip.on("end", () => done(out));
      zip.on("entry", (entry: any) =>
        zip.openReadStream(entry, (failure: Error | null, stream: Readable) => {
          if (failure) return fail(failure);
          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk));
          stream.on("error", fail);
          stream.on("end", () => {
            out.push({ name: entry.fileName, crc: entry.crc32, method: entry.compressionMethod, data: Buffer.concat(chunks) });
            zip.readEntry();
          });
        }),
      );
      zip.readEntry();
    });
  });
}

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

const source = (data: Buffer, size = data.length) => ({ size, open: async () => Readable.from([data.subarray(0, data.length / 2), data.subarray(data.length / 2)]) });

test("zipStream: stored entries read back with their names, bytes and CRCs, a 0-byte entry and a multi-MB entry included", async () => {
  const big = randomBytes(3 * MiB + 17);
  const archive = await collect(
    zipStream([
      { name: "summary.json", data: Buffer.from('{"a":1}') },
      { name: "error.txt", data: Buffer.alloc(0) },
      { name: "attempt-1/ảnh chụp.png", ...source(PNG) },
      { name: "attempt-1/empty.txt", size: 0, open: async () => Readable.from([]) },
      { name: "attempt-2/video.webm", ...source(big) },
    ]),
  );
  const entries = await unzip(archive);
  assert.deepEqual(
    entries.map((entry) => entry.name),
    ["summary.json", "error.txt", "attempt-1/ảnh chụp.png", "attempt-1/empty.txt", "attempt-2/video.webm"],
  );
  const expected = [Buffer.from('{"a":1}'), Buffer.alloc(0), PNG, Buffer.alloc(0), big];
  for (const [index, entry] of entries.entries()) {
    assert.equal(entry.method, 0, entry.name + " is stored");
    assert.ok(entry.data.equals(expected[index]!), entry.name + " bytes");
    assert.equal(entry.crc, crc32(expected[index]!), entry.name + " CRC");
  }
});

test("zipName and zipStream refuse unsafe or repeated names before anything is read", () => {
  for (const name of ["", "a".repeat(256), "/a", "a/../b", "..", "a\\b", "a\u0001b", "a\u007fb", "a//b", "a/"]) assert.equal(zipName(name), false, JSON.stringify(name));
  for (const name of ["summary.json", "attempt-1/x.png", "run/a b.txt", "ả".repeat(85)]) assert.equal(zipName(name), true, name);
  let opened = false;
  const entry = { size: 1, open: async () => ((opened = true), Readable.from([Buffer.from("x")])) };
  assert.throws(() => zipStream([{ name: "ok.txt", ...entry }, { name: "../x", ...entry }]), /zip-name/);
  assert.throws(() => zipStream([{ name: "a.txt", ...entry }, { name: "a.txt", ...entry }]), /zip-name/);
  assert.equal(opened, false);
});

test("zipStream: a source shorter or longer than its size, or failing, errors the archive", async () => {
  await assert.rejects(collect(zipStream([{ name: "a.bin", ...source(Buffer.alloc(10), 11) }])), /zip-source-size/);
  await assert.rejects(collect(zipStream([{ name: "a.bin", ...source(Buffer.alloc(12), 11) }])), /zip-source-size/);
  const failing = new Readable({ read() {} });
  const stream = zipStream([{ name: "a.bin", size: 5, open: async () => failing }]);
  const done = collect(stream);
  setImmediate(() => failing.destroy(new Error("disk")));
  await assert.rejects(done, /disk/);
});

test("zipStream: destroying the archive destroys the source being read", async () => {
  let destroyed = false;
  const endless = new Readable({
    read() {
      this.push(Buffer.alloc(64 * 1024));
    },
    destroy(error, callback) {
      destroyed = true;
      callback(error);
    },
  });
  const stream = zipStream([{ name: "a.bin", size: 100 * MiB, open: async () => endless }]);
  for await (const _ of stream) {
    stream.destroy();
    break;
  }
  await new Promise((done) => setImmediate(done));
  assert.equal(destroyed, true);
});

test("overLimit: the largest videos leave first, then traces, screenshots, diffs and the rest, only until the files fit", () => {
  const rows = [
    { id: "log", kind: "error", size: 5 },
    { id: "shot", kind: "screenshot", size: 30 },
    { id: "trace", kind: "trace", size: 20 },
    { id: "small video", kind: "video", size: 10 },
    { id: "big video", kind: "video", size: 40 },
    { id: "diff", kind: "visual-diff", size: 50 },
  ];
  const out = (limit: number) => [...overLimit(rows, limit)].map((row) => row.id);
  assert.deepEqual(out(155), []);
  assert.deepEqual(out(154), ["big video"]);
  assert.deepEqual(out(105), ["big video", "small video"]);
  assert.deepEqual(out(100), ["big video", "small video", "trace"]);
  assert.deepEqual(out(54), ["big video", "small video", "trace", "shot", "diff"]);
  assert.deepEqual(out(0), ["big video", "small video", "trace", "shot", "diff", "log"]);
});

test("entryName: the attempt folder, the extension of the stored type, a safe stem, -2 and -3 in any letter case", () => {
  const used = new Set<string>();
  const id = "0f0f0f0f-0000-4000-8000-000000000000";
  const png = (attempt: number | null, name: string) => entryName({ id, attempt, name, type: "image/png" }, used);
  assert.equal(png(1, "shot.png"), "attempt-1/shot.png");
  assert.equal(png(1, "shot.png"), "attempt-1/shot-2.png");
  assert.equal(png(1, "SHOT.png"), "attempt-1/SHOT-3.png", "a name taken in another case is taken");
  assert.equal(png(2, "shot.png"), "attempt-2/shot.png");
  assert.equal(png(2, "shot.hta"), "attempt-2/shot-2.png", "the run's extension never survives");
  assert.equal(png(null, "a<b>:c|d?.png"), "run/a-b--c-d-.png");
  assert.equal(png(null, "ảnh (1).png"), "run/-nh (1).png");
  assert.equal(entryName({ id, attempt: 1, name: "report.jar", type: "application/zip" }, used), "attempt-1/report.zip");
  assert.equal(entryName({ id, attempt: 1, name: "video", type: "video/webm" }, used), "attempt-1/video.webm");
  assert.equal(entryName({ id, attempt: null, name: "stdout.log", type: "text/plain; charset=utf-8" }, used), "run/stdout.txt");
  assert.equal(entryName({ id, attempt: null, name: "x.exe", type: "application/x-other" }, used), "run/x.bin");
});

// The bundle through the store and over HTTP (local mode).
let base: string;
let dataDir: string;
let db: Db;
let server: Server;
let port: number;
let token: string;
let projectId: string;


before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-zip-"));
  dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  projectId = createProject(db, { name: "Bundles" }).id;
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  port = (probe.address() as { port: number }).port;
  await new Promise((done) => probe.close(done));
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dataDir), dataDir, version: "test", port });
  token = bench.token;
  server = bench.server;
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
});

after(async () => {
  await new Promise((done) => server.close(done));
  db.close();
  await rm(base, { recursive: true, force: true });
});

/** A run that is running, with one failed result (seq 0) that took two attempts. */
function failedRun() {
  const run = createRun(db, { projectId, suiteId: null, label: "E2E" });
  updateRunStatus(db, run.id, "running");
  saveResults(db, run.id, [{ caseId: "T0", title: "test 0", file: null, status: "failed", durationMs: 1, retries: 1, flaky: false, errorCode: null, message: "fallback message" }]);
  return run;
}

async function put(runId: string, path: string, head: Buffer, size = head.length) {
  const file = join(dataDir, "artifacts", runId, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, head);
  if (size > head.length) await truncate(file, size);
  return file;
}

const attachment = (name: string, path: string) => ({ name, contentType: "application/octet-stream", path });

test("registerRun sets the attempt's failed step on its pictures and error and a SHA-256 on every row; the bundle holds the result's files", async () => {
  const run = failedRun();
  const files = {
    trace: await put(run.id, "a/trace.zip", ZIP),
    shot1: await put(run.id, "a/test-failed-1.png", PNG),
    loose: await put(run.id, "a/extra.png", Buffer.concat([PNG, Buffer.from("loose")])),
    video: await put(run.id, "a-retry1/video.webm", WEBM),
    shot2: await put(run.id, "a-retry1/test-failed-1.png", Buffer.concat([PNG, Buffer.from("2")])),
  };
  await registerRun({ db, dataDir }, run.id, {
    results: [
      {
        caseId: "T0",
        title: "test 0",
        attempts: [
          { attempt: 1, status: "failed", error: "first failure", failedStep: 2, attachments: [attachment("trace", "a/trace.zip"), attachment("screenshot", "a/test-failed-1.png")] },
          // Out of range: the reporter's value is dropped, the rows have no step.
          { attempt: 2, status: "failed", error: "second failure", failedStep: 501, attachments: [attachment("video", "a-retry1/video.webm"), attachment("screenshot", "a-retry1/test-failed-1.png")] },
        ],
      },
    ],
    logs: { stdout: "out", stderr: "" },
    artifactsReadable: true,
  });
  updateRunStatus(db, run.id, "failed");

  const rows = listRunArtifacts(db, run.id).items;
  const find = (attempt: number | null, kind: string, name?: string) => rows.find((row) => row.attempt === attempt && row.kind === kind && (!name || row.name === name))!;
  assert.equal(find(1, "screenshot", "test-failed-1.png").step, 2);
  assert.equal(find(1, "screenshot", "extra.png").step, 2, "a PNG of the attempt's folder inherits the step");
  assert.equal(find(1, "error").step, 2);
  assert.equal(find(1, "trace").step, null, "a trace covers the whole test");
  for (const row of rows.filter((row) => row.attempt === 2)) assert.equal(row.step, null, row.name);
  for (const [file, row] of [
    [files.trace, find(1, "trace")],
    [files.shot1, find(1, "screenshot", "test-failed-1.png")],
    [files.loose, find(1, "screenshot", "extra.png")],
    [files.video, find(2, "video")],
    [files.shot2, find(2, "screenshot")],
  ] as const)
    assert.equal(row.sha256, sha256(await readFile(file)), row.name);
  assert.equal(find(1, "error").sha256, sha256("first failure"));
  assert.equal(rows.find((row) => row.kind === "log")!.sha256, sha256("out"));

  const bundle = await resultBundle({ db, dataDir }, run.id, 0, false);
  assert.equal(bundle.filename, `evidence-${run.id}-0.zip`);
  const entries = await unzip(await collect(bundle.stream));
  assert.deepEqual(
    entries.map((entry) => entry.name),
    [
      "summary.json",
      "error.txt",
      "attempt-1/error-attempt-1.txt",
      "attempt-1/extra.png",
      "attempt-1/test-failed-1.png",
      "attempt-1/trace.zip",
      "attempt-2/error-attempt-2.txt",
      "attempt-2/test-failed-1.png",
      "attempt-2/video.webm",
    ],
  );
  assert.equal(entries[1]!.data.toString(), "Attempt 1\nfirst failure\n\nAttempt 2\nsecond failure");
  const summary = JSON.parse(entries[0]!.data.toString());
  assert.deepEqual(summary.run, { id: run.id, label: "E2E", status: "failed", environment: null, appVersion: null, testCommit: null });
  assert.deepEqual(summary.result, { seq: 0, caseKey: null, caseVersion: null, title: "test 0", status: "failed" });
  assert.deepEqual(summary.leftOut, []);
  assert.equal(summary.artifacts.length, 7, "the whole-run log is not in it");
  for (const artifact of summary.artifacts) {
    assert.equal("path" in artifact, false);
    assert.equal(artifact.testCommit, null);
    const entry = entries.find((item) => item.name === artifact.file)!;
    assert.equal(artifact.sha256, sha256(entry.data), artifact.file);
  }
  const audit = db.prepare("SELECT detail FROM audit_log WHERE action = 'artifact.bundle' AND target = ?").all(run.id) as Array<{ detail: string }>;
  assert.deepEqual(JSON.parse(audit[0]!.detail), { projectId, seq: 0, caseKey: null, files: 7, size: summary.artifacts.reduce((sum: number, item: { size: number }) => sum + item.size, 0) });

  // Over the cap (read at call time): the video leaves first; a deleted file is missing.
  const cap = LIMITS.bundle;
  try {
    LIMITS.bundle = 52;
    await unlink(files.loose);
    const small = JSON.parse((await unzip(await collect((await resultBundle({ db, dataDir }, run.id, 0, true)).stream)))[0]!.data.toString());
    assert.deepEqual(
      small.leftOut.map((item: { name: string; reason: string }) => [item.name, item.reason]),
      [["extra.png", "missing"], ["video.webm", "size"]],
    );
  } finally {
    LIMITS.bundle = cap;
  }
});

test("registerRun: a passed attempt's failedStep is ignored", async () => {
  const run = failedRun();
  await put(run.id, "p/shot.png", PNG);
  await registerRun({ db, dataDir }, run.id, {
    results: [{ caseId: "T0", title: "test 0", attempts: [{ attempt: 1, status: "passed", failedStep: 1, attachments: [attachment("screenshot", "p/shot.png")] }] }],
    logs: { stdout: "", stderr: "" },
    artifactsReadable: true,
  });
  assert.deepEqual(
    listRunArtifacts(db, run.id).items.map((row) => [row.name, row.step]),
    [["shot.png", null]],
  );
});

test("sha256File: the hash of a contained file, empty included; null for a missing file, one over the cap or out of the root", async () => {
  const root = join(base, "hash-root");
  await mkdir(root);
  await writeFile(join(root, "a.bin"), "abc");
  await writeFile(join(root, "empty.bin"), "");
  await writeFile(join(base, "outside.bin"), "abc");
  assert.equal(await sha256File(join(root, "a.bin"), root, 3), sha256("abc"));
  assert.equal(await sha256File(join(root, "empty.bin"), root, 3), sha256(""));
  assert.equal(await sha256File(join(root, "gone.bin"), root, 3), null);
  assert.equal(await sha256File(join(root, "a.bin"), root, 2), null);
  assert.equal(await sha256File(join(root, "..", "outside.bin"), root, 3), null);
});

test("bundle over HTTP: a zip download with no length; a file gone after the start cuts the download", async () => {
  const run = failedRun();
  // The first file is large enough to stall on a paused client; the second goes away meanwhile.
  await put(run.id, "a/video.webm", WEBM, 40 * MiB);
  const shot = await put(run.id, "b/z.png", PNG);
  const row = (attempt: number, kind: string, file: string, path: string, size: number) =>
    addArtifact(db, { projectId, source: "run", runId: run.id, resultSeq: 0, attempt, kind, name: file, type: kind === "video" ? "video/webm" : "image/png", size, path: `artifacts/${run.id}/${path}` });
  row(1, "video", "video.webm", "a/video.webm", 40 * MiB);
  row(2, "screenshot", "z.png", "b/z.png", PNG.length);
  updateRunStatus(db, run.id, "failed");

  const result = await new Promise<{ status: number; headers: Record<string, unknown>; complete: boolean }>((done, fail) => {
    const request = httpRequest(
      { host: "127.0.0.1", port, method: "GET", path: `/api/v1/runs/${run.id}/results/0/bundle`, headers: { Host: `127.0.0.1:${port}`, Cookie: `test_bench_session=${token}` }, agent: false },
      (response) => {
        response.pause();
        setTimeout(async () => {
          await unlink(shot);
          response.resume();
          response.on("data", () => undefined);
        }, 300);
        response.on("error", () => undefined);
        response.on("close", () => done({ status: response.statusCode!, headers: response.headers, complete: response.complete }));
      },
    );
    request.on("error", fail);
    request.end();
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers["content-type"], "application/zip");
  assert.equal(result.headers["content-disposition"], `attachment; filename="evidence-${run.id}-0.zip"`);
  assert.equal(result.headers["content-length"], undefined);
  assert.equal(result.complete, false, "the response is cut, not ended");
  const audit = db.prepare("SELECT actor_kind FROM audit_log WHERE action = 'artifact.bundle' AND target = ?").all(run.id) as Array<{ actor_kind: string }>;
  assert.deepEqual(audit.map((entry) => entry.actor_kind), ["local"]);
});
