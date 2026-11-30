// TB-059c, server side (ADR 0064): registration records the baseline's repository path on a visual-diff group, and
// `POST runs/:runId/baselines` checks, records and answers a zip named by those paths without touching the repository.
// Acceptance tests (hosted, roles, concurrency) are tb059c-baseline.test.ts. Archives are read back with yauzl, a
// dependency of @test-bench/cases (not of the server).
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { after, before, test } from "node:test";
import {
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
  saveResults,
  updateRunStatus,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { baselineZip, registerRun, setBaselines } from "./artifacts.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const yauzl = createRequire(resolve(import.meta.dirname, "../../../packages/cases/package.json"))("yauzl");

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SNAPSHOT = "tests/a.spec.ts-snapshots/home.png";
const STORED = "e2e/" + SNAPSHOT;
const png = (tag: string) => Buffer.concat([PNG, Buffer.from(tag)]);
const sha256 = (value: Buffer) => createHash("sha256").update(value).digest("hex");

let base: string;
let dataDir: string;
let repo: string;
let db: Db;
let server: Server;
let port: number;
let token: string;
let projectId: string;
let suiteId: string;
let rootSuiteId: string;
let bareSuiteId: string;
let nestedSuiteId: string;
let store: { db: Db; dataDir: string };

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-baseline-zip-"));
  dataDir = await prepareDataDir(join(base, "data"));
  repo = join(base, "repo");
  // The repository's own baseline: never opened, changed or replaced by an accept.
  await mkdir(join(repo, "e2e", "tests", "a.spec.ts-snapshots"), { recursive: true });
  await writeFile(join(repo, "e2e", "tests", "a.spec.ts-snapshots", "home.png"), png("committed"));
  db = openDb(dataDir);
  store = { db, dataDir };
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  projectId = createProject(db, { name: "Visual" }).id;
  const repositoryId = createRepository(db, projectId, { name: "repo", location: repo }).id;
  suiteId = createSuite(db, projectId, { name: "E2E", kind: "playwright", repositoryId, workingDir: "e2e" }).id;
  rootSuiteId = createSuite(db, projectId, { name: "Root", kind: "playwright", repositoryId }).id;
  bareSuiteId = createSuite(db, projectId, { name: "Bare", kind: "playwright" }).id;
  // Stored with the platform's separator (`e2e\sub` on Windows).
  nestedSuiteId = createSuite(db, projectId, { name: "Nested", kind: "playwright", repositoryId, workingDir: "e2e/sub" }).id;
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

type Attempt = { folders: string[]; baselines: unknown[] };

/**
 * A registered run with one result whose attempts leave `<folder>/home-{expected,actual,diff}.png` (the expected copy
 * is found by the folder scan, as Playwright leaves it); its visual-diff rows.
 */
async function visualRun(
  o: { attempts?: Attempt[]; baselines?: unknown[]; suite?: string; worktree?: string; status?: "failed" | "passed"; flaky?: boolean; tag?: string; prepare?: (runId: string) => void } = {},
) {
  const status = o.status ?? "failed";
  const tag = o.tag ?? randomUUID();
  const attempts = o.attempts ?? [{ folders: ["a-chromium"], baselines: o.baselines ?? [{ name: "home-expected.png", path: SNAPSHOT }] }];
  const run = createRun(db, { projectId, suiteId: o.suite ?? suiteId, label: "Visual", worktree: o.worktree ?? null });
  updateRunStatus(db, run.id, "running");
  saveResults(db, run.id, [{ caseId: "V01", title: "home", file: null, status, durationMs: 1, retries: attempts.length - 1, flaky: o.flaky ?? false, errorCode: null, message: null }]);
  for (const { folders } of attempts)
    for (const folder of folders)
      for (const variant of ["expected", "actual", "diff"]) {
        const file = join(dataDir, "artifacts", run.id, folder, `home-${variant}.png`);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, png(`${tag}-${folder}-${variant}`));
      }
  o.prepare?.(run.id);
  await registerRun(store, run.id, {
    results: [
      {
        caseId: "V01",
        title: "home",
        attempts: attempts.map(({ folders, baselines }, at) => ({
          attempt: at + 1,
          status: status === "failed" || at < attempts.length - 1 ? "failed" : status,
          attachments: folders.flatMap((folder) => ["actual", "diff"].map((variant) => ({ name: `home-${variant}.png`, contentType: "image/png", path: `${folder}/home-${variant}.png` }))),
          baselines: baselines as Array<{ name: string; path: string }>,
        })),
      },
    ],
    logs: { stdout: "", stderr: "" },
    artifactsReadable: true,
  });
  updateRunStatus(db, run.id, status);
  const rows = listRunArtifacts(db, run.id).items.filter((row) => row.kind === "visual-diff");
  return { runId: run.id, tag, rows, actual: rows.find((row) => row.variant === "actual")! };
}

const paths = (rows: Array<{ variant: string | null; baselinePath: string | null }>) => rows.map((row) => [row.variant, row.baselinePath]).sort();

test("registration stores the joined repository path on every row of the one matching group", async () => {
  assert.deepEqual(paths((await visualRun()).rows), [["actual", STORED], ["diff", STORED], ["expected", STORED]], "the scanned expected copy too");
  const one = async (path: string, suite?: string) => (await visualRun({ baselines: [{ name: "home-expected.png", path }], suite })).actual.baselinePath;
  assert.equal(await one("../x-snapshots/home.png"), "x-snapshots/home.png", "`..` that stays in the repository");
  assert.equal(await one("a-snapshots/home.png", rootSuiteId), "a-snapshots/home.png", "a root suite: no leading / or ./");
  assert.equal(await one("../../x-snapshots/home.png"), null, "`..` that leaves the repository");
  assert.equal(await one("tests/home.png"), null, "no -snapshots folder");
  assert.equal(await one("tests/home-snapshots.png"), null, "-snapshots only as the file name");
  assert.equal(await one("../.git/x-snapshots/home.png"), null, ".git");
  assert.equal(await one("tests\\a-snapshots\\home.png"), null, "backslash");
  assert.equal(await one(SNAPSHOT, nestedSuiteId), "e2e/sub/" + SNAPSHOT, "a nested working folder, `/` separators");
  assert.equal(await one(SNAPSHOT, bareSuiteId), null, "a suite without a repository");
  // A deleted suite leaves its runs with no suite (ON DELETE SET NULL): rows are stored, no path.
  const orphan = await visualRun({ prepare: (runId) => db.prepare("UPDATE runs SET suite_id = NULL WHERE id = ?").run(runId) });
  assert.equal(orphan.rows.length, 3);
  assert.equal(orphan.actual.baselinePath, null, "a deleted suite");
  assert.equal((await visualRun({ worktree: join(base, "worktree") })).actual.baselinePath, null, "an AI verification run");
  assert.equal((await visualRun({ baselines: [{ name: "other-expected.png", path: SNAPSHOT }] })).actual.baselinePath, null, "no group named");
  // An array snapshot name (`["sub", "home.png"]`): Playwright joins it with the platform's separator.
  for (const name of ["sub\\home-expected.png", "sub/home-expected.png"]) {
    const nested = await visualRun({ attempts: [{ folders: ["a-chromium/sub"], baselines: [{ name, path: "tests/a.spec.ts-snapshots/sub/home.png" }] }] });
    assert.equal(nested.actual.baselinePath, "e2e/tests/a.spec.ts-snapshots/sub/home.png", name);
  }
  const two = await visualRun({ attempts: [{ folders: ["a-chromium", "b-chromium"], baselines: [{ name: "home-expected.png", path: SNAPSHOT }] }] });
  assert.deepEqual(new Set(two.rows.map((row) => row.baselinePath)), new Set([null]), "two matching groups give nothing");
  const retried = await visualRun({
    attempts: [
      { folders: ["a-chromium"], baselines: [{ name: "home-expected.png", path: SNAPSHOT }] },
      { folders: ["a-chromium-retry1"], baselines: [{ name: "home-expected.png", path: SNAPSHOT }] },
    ],
  });
  assert.deepEqual(
    retried.rows.map((row) => [row.attempt, row.baselinePath]).sort(),
    [[1, STORED], [1, STORED], [1, STORED], [2, STORED], [2, STORED], [2, STORED]],
    "each attempt matches its own folder",
  );
});

/** Every file under `root` with its size, mtime and hash. */
async function tree(root: string): Promise<string[]> {
  const out: string[] = [];
  for (const name of (await readdir(root, { recursive: true })).sort()) {
    const info = await stat(join(root, name));
    out.push(`${name}:${info.isFile() ? `${info.size}:${info.mtimeMs}:${sha256(await readFile(join(root, name)))}` : "dir"}`);
  }
  return out;
}

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function unzip(buffer: Buffer): Promise<Array<{ name: string; data: Buffer }>> {
  return new Promise((done, fail) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (error: Error | null, zip: any) => {
      if (error) return fail(error);
      const out: Array<{ name: string; data: Buffer }> = [];
      zip.on("error", fail);
      zip.on("end", () => done(out));
      zip.on("entry", (entry: any) =>
        zip.openReadStream(entry, (failure: Error | null, stream: Readable) => {
          if (failure) return fail(failure);
          collect(stream).then((data) => {
            out.push({ name: entry.fileName, data });
            zip.readEntry();
          }, fail);
        }),
      );
      zip.readEntry();
    });
  });
}

const audits = (id: string) => listAudit(db, 500).filter((entry) => entry.action === "artifact.baseline" && entry.target === id);

/** Rows (a pair per result) and results of `count` results with `attempts` attempts of 20 baselines each, for the lookup tests. */
function lookupFixture(count: number, attempts: number) {
  const run = createRun(db, { projectId, suiteId, label: "Visual" });
  const rows: Parameters<typeof setBaselines>[3] = Array.from({ length: count * 2 }, (_, n) => ({
    projectId,
    source: "run",
    runId: run.id,
    kind: "visual-diff",
    resultSeq: n % count,
    attempt: 1,
    group: `a-chromium-${n % count}/home`,
    variant: n < count ? "actual" : "diff",
    name: "home.png",
    type: "image/png",
    size: 1,
    path: "x",
  }));
  const baselines = Array.from({ length: 20 }, () => ({ name: "home-expected.png", path: SNAPSHOT }));
  const results = Array.from({ length: count }, () => ({
    caseId: "V01",
    title: "home",
    attempts: Array.from({ length: attempts }, (_, at) => ({ attempt: at + 1, status: "failed", attachments: [], baselines })),
  }));
  return { run, rows, results };
}

test("setBaselines gives every group of an attempt its path, however many attempts and baselines there are (the behaviour twin of the PERF test below)", () => {
  const { run, rows, results } = lookupFixture(50, 4);
  setBaselines(db, run, results, rows);
  assert.ok(rows.every((row) => row.baselinePath === STORED), "every group of attempt 1 gets its path");
});

// Alone: about 200 ms of CPU for 20,000 attempts of 20 baselines over 2,000 rows; a scan of the rows per attempt is far above a second.
test("PERF: setBaselines looks each attempt's rows up once: 20,000 attempts of 20 baselines over 2,000 rows stay well under a second", () => {
  const { run, rows, results } = lookupFixture(1000, 20);
  // CPU time of this process (one test file per process, its tests in turn), so other test files do not count.
  const before = process.cpuUsage();
  setBaselines(db, run, results, rows);
  const used = process.cpuUsage(before);
  const took = (used.user + used.system) / 1000;
  assert.ok(took < 1000, `took ${Math.round(took)} ms of CPU`);
  assert.ok(rows.every((row) => row.baselinePath === STORED), "every group of attempt 1 still gets its path");
});

test("a file rewritten with the same size after the check fails the archive instead of shipping other bytes", async () => {
  const { runId, tag, actual } = await visualRun();
  const { stream } = await baselineZip(store, runId, [actual.id]);
  const bytes = png(`${tag}-a-chromium-actual`);
  bytes[bytes.length - 1] = bytes.at(-1)! ^ 1;
  await writeFile(join(dataDir, "artifacts", runId, "a-chromium", "home-actual.png"), bytes);
  await assert.rejects(collect(stream), /baseline-file-changed/);
});

test("an accept answers the actual image under its repository path, records once and leaves the repository alone", async () => {
  const repository = await tree(repo);
  const { runId, tag, actual } = await visualRun();
  const bytes = png(`${tag}-a-chromium-actual`);
  for (let round = 0; round < 2; round++) {
    const { stream, filename } = await baselineZip(store, runId, [actual.id]);
    assert.equal(filename, `baselines-${runId}.zip`);
    assert.deepEqual(await unzip(await collect(stream)), [{ name: STORED, data: bytes }]);
  }
  assert.ok(getArtifact(db, actual.id).baselineAccepted, "recorded");
  const entries = audits(actual.id);
  assert.equal(entries.length, 1, "the repeat records nothing");
  assert.deepEqual({ path: entries[0]!.detail.path, sha256: entries[0]!.detail.sha256, runId: entries[0]!.detail.runId }, { path: STORED, sha256: sha256(bytes), runId });
  assert.deepEqual(await tree(repo), repository, "no repository file added or changed");
});

test("the checks refuse in the contract's order and record nothing", async () => {
  const failed = await visualRun();
  const passed = await visualRun({ status: "passed" });
  const flaky = await visualRun({ status: "passed", flaky: true });
  const none = await visualRun({ baselines: [] });
  const refused = (runId: string, ids: unknown) => baselineZip(store, runId, ids);
  const code = (code: string, status?: number) => (error: Error & { status?: number; code?: string }) => {
    assert.equal(status === undefined ? error.code : error.message, code);
    if (status !== undefined) assert.equal(error.status, status);
    return true;
  };

  for (const ids of ["x", [], Array.from({ length: 21 }, () => randomUUID()), ["nope"], [5], [failed.actual.id, failed.actual.id], undefined])
    await assert.rejects(refused(failed.runId, ids), code("invalid"), JSON.stringify(ids));
  const expected = failed.rows.find((row) => row.variant === "expected")!;
  for (const id of [randomUUID(), expected.id, passed.actual.id]) await assert.rejects(refused(failed.runId, [id]), code("not-found", 404));
  db.prepare("UPDATE artifacts SET type = 'image/jpeg' WHERE id = ?").run(none.actual.id);
  await assert.rejects(refused(none.runId, [none.actual.id]), code("not-found", 404), "not stored as PNG");
  db.prepare("UPDATE artifacts SET type = 'image/png' WHERE id = ?").run(none.actual.id);
  await assert.rejects(refused(passed.runId, [passed.actual.id, randomUUID()]), code("not-found", 404), "404 before 409");

  await assert.rejects(refused(passed.runId, [passed.actual.id]), code("result-not-failed", 409));
  await assert.rejects(refused(flaky.runId, [flaky.actual.id]), code("result-not-failed", 409), "flaky counts as passed");
  const orphan = await visualRun();
  for (const seq of [null, 7]) {
    db.prepare("UPDATE artifacts SET result_seq = ? WHERE id = ?").run(seq, orphan.actual.id);
    await assert.rejects(refused(orphan.runId, [orphan.actual.id]), code("result-not-failed", 409), `result_seq ${seq}: no result`);
  }
  db.prepare("UPDATE artifacts SET baseline_path = NULL WHERE id = ?").run(passed.actual.id);
  await assert.rejects(refused(passed.runId, [passed.actual.id]), code("result-not-failed", 409), "before the path");

  await assert.rejects(refused(none.runId, [none.actual.id]), code("baseline-path-invalid"), "no path recorded");
  for (const path of ["../x-snapshots/a.png", "/abs/a-snapshots/b.png", "tests/a.png", ".git/x-snapshots/a.png"]) {
    db.prepare("UPDATE artifacts SET baseline_path = ? WHERE id = ?").run(path, none.actual.id);
    await assert.rejects(refused(none.runId, [none.actual.id]), code("baseline-path-invalid"), path);
  }

  // Two groups of one run: path before hash, then repeated paths, then the hash.
  const pair = await visualRun({ attempts: [{ folders: ["a-chromium", "b-chromium"], baselines: [] }] });
  const [a, b] = pair.rows.filter((row) => row.variant === "actual");
  db.prepare("UPDATE artifacts SET baseline_path = ? WHERE id = ?").run(STORED, a!.id);
  db.prepare("UPDATE artifacts SET baseline_path = ?, sha256 = NULL WHERE id = ?").run("../x-snapshots/a.png", b!.id);
  await assert.rejects(refused(pair.runId, [a!.id, b!.id]), code("baseline-path-invalid"), "before image-changed");
  db.prepare("UPDATE artifacts SET baseline_path = ? WHERE id = ?").run(STORED, b!.id);
  await assert.rejects(refused(pair.runId, [a!.id, b!.id]), code("invalid"), "one path twice");
  db.prepare("UPDATE artifacts SET baseline_path = ? WHERE id = ?").run("e2e/tests/a.spec.ts-snapshots/other.png", b!.id);
  await assert.rejects(refused(pair.runId, [a!.id, b!.id]), code("image-changed", 409), "no hash recorded");

  // The file changed after registration.
  const changed = await visualRun();
  await writeFile(join(dataDir, "artifacts", changed.runId, "a-chromium", "home-actual.png"), png("rewritten by someone"));
  await assert.rejects(refused(changed.runId, [changed.actual.id]), code("image-changed", 409));

  for (const row of [failed.actual, passed.actual, flaky.actual, none.actual, a!, b!, changed.actual]) {
    assert.equal(getArtifact(db, row.id).baselineAccepted, null);
    assert.equal(audits(row.id).length, 0);
  }
});

test("an image of a newer run accepted for the same path refuses the older one with baseline-changed", async () => {
  const baselines = [{ name: "home-expected.png", path: "tests/b.spec.ts-snapshots/home.png" }];
  const older = await visualRun({ baselines });
  const newer = await visualRun({ baselines });
  await collect((await baselineZip(store, newer.runId, [newer.actual.id])).stream);
  await assert.rejects(baselineZip(store, older.runId, [older.actual.id]), (error: Error & { status?: number }) => error.message === "baseline-changed" && error.status === 409);
  assert.equal(getArtifact(db, older.actual.id).baselineAccepted, null);
});

function call(method: string, path: string, body?: unknown): Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }> {
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    Cookie: `test_bench_session=${token}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json" } : {}),
  };
  return new Promise((done, fail) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", fail);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
const error = (reply: { body: Buffer }) => JSON.parse(reply.body.toString("utf8"));

test("POST runs/:runId/baselines answers a chunked zip; a running or unknown run is not found; the gallery passes review through", async () => {
  const { runId, tag, actual } = await visualRun();
  const reply = await call("POST", `/api/v1/runs/${runId}/baselines`, { artifactIds: [actual.id] });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers["content-type"], "application/zip");
  assert.equal(reply.headers["content-disposition"], `attachment; filename="baselines-${runId}.zip"`);
  assert.equal(reply.headers["content-length"], undefined);
  assert.deepEqual(await unzip(reply.body), [{ name: STORED, data: png(`${tag}-a-chromium-actual`) }]);

  assert.deepEqual(error(await call("POST", `/api/v1/runs/${runId}/baselines`, { artifactIds: "x" })), { error: "invalid", field: "artifactIds" });
  assert.equal((await call("POST", `/api/v1/runs/RUN-20260101T000000Z-ABCDEF12/baselines`, { artifactIds: [actual.id] })).status, 404);
  const running = createRun(db, { projectId, suiteId, label: "Visual" });
  updateRunStatus(db, running.id, "running");
  assert.equal((await call("POST", `/api/v1/runs/${running.id}/baselines`, { artifactIds: [actual.id] })).status, 404);

  assert.deepEqual(error(await call("GET", `/api/v1/projects/${projectId}/artifacts?review=x`)), { error: "invalid", field: "review" });
  assert.equal((await call("GET", `/api/v1/projects/${projectId}/artifacts?review=accepted`)).status, 200);
});
