// TB-059 slice c, acceptance tests over HTTP (criteria 57-62 of the spec, ADR 0064): the baseline path a run records, the
// zip that "Accept as new baseline" answers in both modes, the first-wins record, the stale and concurrency rules, the
// review queue and the hosted roles. The core unit tests are packages/core/src/baseline-accept.test.ts and the server's own
// checks baseline-zip.test.ts; here each test names its criterion and goes through the real server. Criteria 54-56 (the
// viewer) and the real Playwright run of criterion 57 are in apps/web/e2e/tb059c-visual.spec.ts.
// Criterion 58 (the spec's local write) is replaced by the EM's decision: local mode answers the same zip and writes into no
// repository, so its test here proves the repository folder is byte for byte unchanged.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, truncate, unlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { crc32 } from "node:zlib";
import { fileURLToPath } from "node:url";
import {
  addArtifact,
  bootstrapAdmin,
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
  type Run,
  saveResults,
  setMember,
  updateRunStatus,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { baselineZip, registerRun, setBaselines } from "./artifacts.ts";
import { BrowserRelay } from "./browser.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const PASSWORD = "temporary password 1";
const UNKNOWN = "00000000-0000-4000-8000-000000000000";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const COMMIT = "c0ffee".repeat(6) + "c0ff";
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
// Not a server dependency (the TB-058 import guard covers non-test server files only): the zip reader of the cases package.
const yauzl = createRequire(join(REPO, "packages/cases/package.json"))("yauzl");
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const image = (tag: string) => Buffer.concat([PNG, Buffer.from(tag + "-" + randomBytes(6).toString("hex"))]);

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
function send(port: number, method: string, path: string, options: { cookie?: string; json?: unknown } = {}): Promise<Reply> {
  const body = options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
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
/** [status, error code, field] of a JSON answer; null where there is none (a zip has no error). */
const outcome = (reply: Reply) => {
  const json = reply.body.length && String(reply.headers["content-type"]).startsWith("application/json") ? parse(reply) : null;
  return [reply.status, json?.error ?? null, json?.field ?? null];
};

/** Every entry of a zip with its name, bytes and the CRC the directory declares (yauzl refuses unsafe names). */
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

/** Every file under `root` with its size, mtime and hash; `skip` leaves out the database files, which change on every read. */
async function tree(root: string, skip = (name: string) => false): Promise<string[]> {
  const out: string[] = [];
  for (const name of (await readdir(root, { recursive: true })).sort()) {
    if (skip(name)) continue;
    const info = await stat(join(root, name));
    out.push(`${name}:${info.isFile() ? `${info.size}:${info.mtimeMs}:${sha(await readFile(join(root, name)))}` : "dir"}`);
  }
  return out;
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
    browser: new BrowserRelay(() => true),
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

let L: Instance;
let H: Instance;
const cookies: Record<string, string> = {};
const lc = (method: string, path: string, json?: unknown) => send(L.port, method, "/api/v1" + path, { cookie: L.cookie, json });
const as = (who: string | null, method: string, path: string, json?: unknown) => send(H.port, method, "/api/v1" + path, { cookie: who ? cookies[who] : undefined, json });
let counter = 0;
const uniq = (prefix: string) => `${prefix}${++counter}`;
const day = (n: number) => `2026-03-${String(n).padStart(2, "0")}T12:00:00.000Z`;

interface World {
  inst: Instance;
  project: string;
}
let hostedProject = "";
let otherProject = "";
const localWorld = (): World => ({ inst: L, project: createProject(L.db, { name: uniq("QA project ") }).id });
const hostedWorld = (): World => ({ inst: H, project: hostedProject });
const BOTH: Array<[string, () => World]> = [["local", localWorld], ["hosted", hostedWorld]];

/** The accept call: the local tester, or the hosted account `who` (the lead by default). */
const post = (w: World, runId: string, body: unknown, who = "lead.one") => (w.inst === L ? lc("POST", `/runs/${runId}/baselines`, body) : as(who, "POST", `/runs/${runId}/baselines`, body));
const accept = (w: World, runId: string, ids: string[], who?: string) => post(w, runId, { artifactIds: ids }, who);
const read = (w: World, who: string, path: string) => (w.inst === L ? lc("GET", path) : as(who, "GET", path));
const gallery = (w: World, query = "", who = "lead.one") => read(w, who, `/projects/${w.project}/artifacts${query}`);

// ---------------------------------------------------------------- seeding

/** A finished run with one result per entry; a flaky result is a passed one with `flaky` set. `at` is the run's created_at. */
function mkRun(w: World, results: Array<"failed" | "passed" | "flaky"> = ["failed"], options: { at?: string; final?: "failed" | "passed" | "running"; suiteId?: string | null; worktree?: string | null; testCommit?: string } = {}): Run {
  const run = createRun(w.inst.db, {
    projectId: w.project,
    suiteId: options.suiteId ?? null,
    label: uniq("QA run "),
    ...(options.at ? { createdAt: options.at } : {}),
    ...(options.worktree ? { worktree: options.worktree } : {}),
    record: { environment: null, appVersion: null, testCommit: options.testCommit ? { sha: options.testCommit, dirty: false } : null, notFound: [] },
  });
  updateRunStatus(w.inst.db, run.id, "running");
  saveResults(
    w.inst.db,
    run.id,
    results.map((status, index) => ({ caseId: `V${index}`, title: `visual ${index}`, file: null, status: status === "failed" ? "failed" : "passed", durationMs: 1, retries: 0, flaky: status === "flaky", errorCode: null, message: null })),
  );
  if ((options.final ?? "failed") !== "running") updateRunStatus(w.inst.db, run.id, options.final ?? "failed");
  return run;
}

interface Seed {
  id: string;
  path: string;
  bytes: Buffer;
  file: string;
  name: string;
}
/** An `actual` row of a visual-diff group with its real file, size and hash; `path: null` leaves the baseline path unrecorded. */
async function actual(w: World, run: Run, options: { seq?: number; attempt?: number; path?: string | null; bytes?: Buffer; testCommit?: string; caseKey?: string } = {}): Promise<Seed> {
  const stem = uniq("shot");
  const bytes = options.bytes ?? image(stem);
  const name = `${stem}-actual.png`;
  const file = join(w.inst.dir, "artifacts", run.id, name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, bytes);
  const path = options.path === undefined ? `tests/visual.check.mjs-snapshots/${stem}.png` : options.path;
  const row = addArtifact(w.inst.db, {
    projectId: w.project,
    source: "run",
    kind: "visual-diff",
    runId: run.id,
    resultSeq: options.seq ?? 0,
    attempt: options.attempt ?? 1,
    caseKey: options.caseKey ?? null,
    testTitle: `visual ${options.seq ?? 0}`,
    ...(options.testCommit ? { testCommit: options.testCommit } : {}),
    group: stem,
    variant: "actual",
    name,
    type: "image/png",
    size: bytes.length,
    path: `artifacts/${run.id}/${name}`,
    sha256: sha(bytes),
    baselinePath: path,
  });
  return { id: row.id, path: path as string, bytes, file, name };
}
/** A finished run of one failed result with one acceptable image: failed result, valid path, real file, its hash. */
async function acceptable(w: World, options: Parameters<typeof actual>[2] & { at?: string } = {}) {
  const run = mkRun(w, ["failed"], { at: options.at, testCommit: options.testCommit });
  return { run, a: await actual(w, run, options) };
}

const audits = (w: World) => listAudit(w.inst.db, 500).filter((entry) => entry.action === "artifact.baseline");
const auditsOf = (w: World, id: string) => audits(w).filter((entry) => entry.target === id);
const accepted = (w: World, id: string) => getArtifact(w.inst.db, id).baselineAccepted;
const pendingIds = async (w: World, who = "lead.one") => ((parse(await gallery(w, "?review=pending&limit=100", who)).items as Json[]) ?? []).map((item) => item.id);
const acceptedIds = async (w: World, who = "lead.one") => ((parse(await gallery(w, "?review=accepted&limit=100", who)).items as Json[]) ?? []).map((item) => item.id);

/** Nothing recorded for these rows, and no audit row anywhere in the instance beyond `before`. */
function assertNothing(w: World, ids: string[], before: number, label: string) {
  for (const id of ids) {
    assert.equal(accepted(w, id), null, label + ": not accepted");
    assert.equal(auditsOf(w, id).length, 0, label + ": no audit row");
  }
  assert.equal(audits(w).length, before, label + ": no audit row at all");
}

// ---------------------------------------------------------------- setup

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-059c-"));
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
    { username: "viewer.u", password: PASSWORD },
    { username: "baseliner", password: PASSWORD },
    { username: "outsider", password: PASSWORD },
    { username: "client.qa", password: PASSWORD, kind: "external", expiresAt: week },
  ])
    assert.equal((await api("POST", "/users", body)).status, 201, body.username);
  H.db.exec("UPDATE users SET must_change_password = 0");
  const baselinerRole = parse(await api("POST", "/roles", { name: "Baseliner", permissions: ["suites.manage"] })).id;
  hostedProject = parse(await api("POST", "/projects", { name: "Shop59c", lead: "lead.one" })).id;
  otherProject = parse(await api("POST", "/projects", { name: "Other59c", lead: "outsider" })).id;
  for (const [username, roleId] of [["member.u", "member"], ["viewer.u", "viewer"], ["client.qa", "viewer"], ["baseliner", baselinerRole]] as const) setMember(H.db, hostedProject, { username, roleId });
  for (const username of ["lead.one", "member.u", "viewer.u", "baseliner", "outsider", "client.qa"]) cookies[username] = await login(username);
}, { timeout: 60_000 });

after(async () => {
  for (const instance of instances) await instance.close();
  await rm(base, { recursive: true, force: true });
});

// ================================================================ AC57: the baseline path a run records

/** A local suite with a repository folder (never read by the server); the registration needs both. */
function suiteOf(w: World, workingDir: string, repository = true) {
  const repositoryId = repository ? createRepository(w.inst.db, w.project, { name: uniq("repo"), location: join(base, "repo-" + uniq("")) }).id : undefined;
  return createSuite(w.inst.db, w.project, { name: uniq("suite"), kind: "playwright", ...(repositoryId ? { repositoryId } : {}), ...(workingDir ? { workingDir } : {}) });
}
/** A run registered as a finished one is: the group's three files in `folder`, the reporter's `baselines`. */
async function registered(w: World, options: { suiteId: string | null; path: string; worktree?: string; stem?: string; testCommit?: string; nested?: boolean }) {
  const stem = options.stem ?? uniq("home");
  // nested: a screenshot named by an array (`["sub", "home.png"]`), which Windows reports with a backslash.
  const folder = `visual.check.mjs-VIS-${stem}-chromium` + (options.nested ? "/sub" : "");
  const run = mkRun(w, ["failed"], { suiteId: options.suiteId, worktree: options.worktree, final: "running", testCommit: options.testCommit });
  for (const variant of ["expected", "actual", "diff"]) {
    const file = join(w.inst.dir, "artifacts", run.id, folder, `${stem}-${variant}.png`);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, image(variant));
  }
  await registerRun(
    { db: w.inst.db, dataDir: w.inst.dir },
    run.id,
    {
      logs: { stdout: "", stderr: "" },
      artifactsReadable: true,
      results: [
        {
          caseId: "V0",
          title: "visual 0",
          attempts: [
            {
              attempt: 1,
              status: "failed",
              attachments: ["expected", "actual", "diff"].map((variant) => ({ name: `${stem}-${variant}.png`, contentType: "image/png", path: `${folder}/${stem}-${variant}.png` })),
              baselines: [{ name: (options.nested ? "sub\\" : "") + `${stem}-expected.png`, path: options.path }],
            },
          ],
        },
      ],
    } as Parameters<typeof registerRun>[2],
    [],
  );
  updateRunStatus(w.inst.db, run.id, "failed");
  return { run, rows: listRunArtifacts(w.inst.db, run.id).items.filter((row) => row.kind === "visual-diff") };
}
const pathsOf = (rows: Array<{ variant: string | null; baselinePath: string | null }>) => rows.map((row) => [row.variant, row.baselinePath]).sort();

test("AC57: a run of a suite with a repository records the baseline path on the expected, actual and diff rows: the suite's folder joined to the reporter's path, a root suite with no leading ./ or /", async () => {
  const w = localWorld();
  const inFolder = await registered(w, { suiteId: suiteOf(w, "tests/e2e").id, path: "visual.check.mjs-snapshots/home.png" });
  const stored = "tests/e2e/visual.check.mjs-snapshots/home.png";
  assert.deepEqual(pathsOf(inFolder.rows), [["actual", stored], ["diff", stored], ["expected", stored]], "every row of the group");
  const root = await registered(w, { suiteId: suiteOf(w, "").id, path: "visual.check.mjs-snapshots/home.png" });
  assert.deepEqual(new Set(root.rows.map((row) => row.baselinePath)), new Set(["visual.check.mjs-snapshots/home.png"]));
  // The run list and the gallery carry the same path, as does the case-less list; the accepted field is null.
  const list = parse(await lc("GET", `/runs/${inFolder.run.id}/artifacts`)).items as Json[];
  assert.deepEqual(pathsOf(list.filter((item) => item.kind === "visual-diff")), pathsOf(inFolder.rows));
  assert.ok(list.every((item) => "baselinePath" in item && item.baselineAccepted === null), "both new fields are on every artifact of the run list");
  assert.equal(list.find((item) => item.kind === "log")?.baselinePath ?? null, null, "a row that is not a visual diff has no path");
  const galleryItems = parse(await gallery(w, "?kind=visual-diff")).items as Json[];
  assert.deepEqual(new Set(galleryItems.map((item) => item.baselinePath)), new Set([stored, "visual.check.mjs-snapshots/home.png"]));
});

test("AC60, AC57: a path that leaves the repository, is no -snapshots PNG, or comes from a suite with no repository or from an AI verification run is not recorded", async () => {
  const w = localWorld();
  const suite = suiteOf(w, "tests/e2e").id;
  const none = async (path: string, suiteId: string | null = suite, worktree?: string) => (await registered(w, { suiteId, path, worktree })).rows.map((row) => row.baselinePath);
  const only = (rows: Array<string | null>) => assert.deepEqual(new Set(rows), new Set([null]));
  only(await none("../../../up/x-snapshots/home.png"));
  only(await none("shots/home.png"));
  only(await none("x-snapshots/home.jpg"));
  only(await none("../.git/x-snapshots/home.png"));
  only(await none("x-snapshots\\home.png"));
  only(await none("x-snapshots/home.png", suiteOf(w, "tests/e2e", false).id));
  // The positive control of the same path: a worktree run is the only difference.
  const control = await registered(w, { suiteId: suite, path: "x-snapshots/home.png" });
  assert.deepEqual(new Set(control.rows.map((row) => row.baselinePath)), new Set(["tests/e2e/x-snapshots/home.png"]));
  only(await none("x-snapshots/home.png", suite, join(base, "worktree")));
});

test("AC57, TB-063: a Lead reads the baseline path and the run's commit on a visual-diff row; a Viewer reads the path and no commit", async () => {
  const w = hostedWorld();
  const { a } = await acceptable(w, { testCommit: COMMIT });
  const find = async (who: string) => (parse(await gallery(w, "?kind=visual-diff&limit=100", who)).items as Json[]).find((item) => item.id === a.id);
  assert.deepEqual([(await find("lead.one"))?.baselinePath, (await find("lead.one"))?.testCommit], [a.path, COMMIT]);
  assert.deepEqual([(await find("viewer.u"))?.baselinePath, (await find("viewer.u"))?.testCommit], [a.path, null], "a repository-relative test path is not withheld; the commit is");
  assert.equal(outcome(await gallery(w, "?kind=visual-diff", "client.qa"))[0], 403, "an external account reads nothing");
});

// ================================================================ AC59, AC58 (replaced): the zip, no repository write

for (const [mode, make] of BOTH)
  test(`AC59 (${mode}): accept answers a chunked zip of one entry named by the baseline path whose bytes are the actual image`, async () => {
    const w = make();
    const { run, a } = await acceptable(w);
    const reply = await accept(w, run.id, [a.id]);
    assert.equal(reply.status, 200, reply.body.toString().slice(0, 200));
    assert.equal(reply.headers["content-type"], "application/zip");
    assert.equal(reply.headers["content-disposition"], `attachment; filename="baselines-${run.id}.zip"`);
    assert.equal(reply.headers["content-length"], undefined, "streamed, not sized up front");
    assert.equal(reply.headers["transfer-encoding"], "chunked");
    const entries = await unzip(reply.body);
    assert.deepEqual(entries.map((entry) => entry.name), [a.path]);
    assert.deepEqual(entries[0]!.data, a.bytes);
    assert.equal(entries[0]!.crc, crc32(a.bytes));
    assert.equal(accepted(w, a.id) !== null, true, "the decision is recorded");
  });

test("AC59: up to 20 images in one accept come back in body order, one entry each; 20 is the largest accept", async () => {
  const w = localWorld();
  const run = mkRun(w, Array(21).fill("failed"));
  const seeds: Seed[] = [];
  for (let seq = 0; seq < 21; seq++) seeds.push(await actual(w, run, { seq }));
  const ok = await accept(w, run.id, seeds.slice(0, 20).map((seed) => seed.id));
  assert.equal(ok.status, 200);
  const entries = await unzip(ok.body);
  assert.deepEqual(entries.map((entry) => entry.name), seeds.slice(0, 20).map((seed) => seed.path));
  entries.forEach((entry, at) => assert.deepEqual(entry.data, seeds[at]!.bytes));
  const before = audits(w).length;
  assert.deepEqual(outcome(await accept(w, run.id, seeds.map((seed) => seed.id))), [400, "invalid", "artifactIds"], "21 ids");
  assert.equal(audits(w).length, before);
  assert.equal(accepted(w, seeds[20]!.id), null);
});

test("AC58 (replaced by the EM decision), AC59: local mode answers a zip too and no file of the repository folder or the data folder's evidence changes", async () => {
  const w = localWorld();
  const repo = await mkdtemp(join(base, "repo-fixture-"));
  const snapshots = join(repo, "tests", "e2e", "visual.check.mjs-snapshots");
  await mkdir(snapshots, { recursive: true });
  await writeFile(join(snapshots, "home.png"), image("committed baseline"));
  await writeFile(join(repo, "README.md"), "fixture\n");
  const suite = createSuite(L.db, w.project, { name: uniq("suite"), kind: "playwright", repositoryId: createRepository(L.db, w.project, { name: uniq("repo"), location: repo }).id, workingDir: "tests/e2e" });
  const { run, rows } = await registered(w, { suiteId: suite.id, path: "visual.check.mjs-snapshots/home.png" });
  const target = rows.find((row) => row.variant === "actual")!;
  assert.equal(target.baselinePath, "tests/e2e/visual.check.mjs-snapshots/home.png", "a real suite and repository gave the path");
  const evidenceBefore = await tree(join(L.dir, "artifacts"));
  const repoBefore = await tree(repo);
  const reply = await accept(w, run.id, [target.id]);
  assert.equal(reply.status, 200);
  const entries = await unzip(reply.body);
  assert.deepEqual(entries.map((entry) => entry.name), ["tests/e2e/visual.check.mjs-snapshots/home.png"]);
  assert.notDeepEqual(entries[0]!.data, await readFile(join(snapshots, "home.png")), "the zip holds the new image, not the committed one");
  assert.deepEqual(await tree(repo), repoBefore, "the repository folder is byte for byte, name for name and mtime for mtime the same");
  assert.deepEqual(await tree(join(L.dir, "artifacts")), evidenceBefore, "no evidence file was added, rewritten or removed");
  assert.deepEqual(await tree(repo), repoBefore, "still the same once the zip has been read");
});

test("AC59 (hosted): accept changes no file in the instance's data folder (the checkout and the evidence stay as they are)", async () => {
  const w = hostedWorld();
  const { run, a } = await acceptable(w);
  const skip = (name: string) => /(^|[\\/])bench\.db/.test(name) || /(^|[\\/])(backups|logs)([\\/]|$)/.test(name);
  const before = await tree(H.dir, skip);
  assert.equal((await accept(w, run.id, [a.id])).status, 200);
  assert.deepEqual(await tree(H.dir, skip), before);
});

// ================================================================ AC60: path rule at accept

for (const [mode, make] of BOTH)
  test(`AC60 (${mode}): a stored path that leaves the repository, is absolute, is no -snapshots file, holds .git or is missing answers 400 baseline-path-invalid and records nothing`, async () => {
    const w = make();
    for (const path of ["../x-snapshots/a.png", "/abs/a-snapshots/b.png", "tests/a.png", ".git/x-snapshots/a.png", ".GIT/x-snapshots/a.png", "a\\b-snapshots\\c.png", "C:/x-snapshots/a.png", "a/./b-snapshots/c.png", null]) {
      const { run, a } = await acceptable(w, { path: null });
      if (path !== null) w.inst.db.prepare("UPDATE artifacts SET baseline_path = ? WHERE id = ?").run(path, a.id);
      const before = audits(w).length;
      assert.deepEqual(outcome(await accept(w, run.id, [a.id])), [400, "baseline-path-invalid", "artifactIds"], String(path));
      assertNothing(w, [a.id], before, String(path));
    }
  });

// ================================================================ AC61: the audit row, the result stays

for (const [mode, make] of BOTH)
  test(`AC61 (${mode}): an accept writes one artifact.baseline audit row with project, run, result, case key, test, path and SHA-256, the actor from the session; the result, the run and the gate do not change`, async () => {
    const w = make();
    const { run, a } = await acceptable(w, { caseKey: "VIS-1" });
    const view = async () => [await read(w, "lead.one", `/runs/${run.id}`), await read(w, "lead.one", `/runs/${run.id}/results`), await read(w, "lead.one", `/runs/${run.id}/gate`)].map((reply) => ({ status: reply.status, body: JSON.parse(reply.body.toString("utf8").replace(/"evaluatedAt":"[^"]*"/, '"evaluatedAt":null')) }));
    const before = await view();
    assert.deepEqual(before.map((entry) => entry.status), [200, 200, 200]);
    assert.equal(before[1]!.body.items?.[0]?.status ?? before[1]!.body[0]?.status, "failed");
    assert.equal((await accept(w, run.id, [a.id])).status, 200);
    const rows = auditsOf(w, a.id);
    assert.equal(rows.length, 1, "one row for one newly accepted image");
    assert.deepEqual(rows[0]!.detail, { projectId: w.project, runId: run.id, seq: 0, caseKey: "VIS-1", test: "visual 0", path: a.path, sha256: sha(a.bytes) });
    assert.equal(rows[0]!.projectId, w.project);
    if (w.inst === H) assert.deepEqual([rows[0]!.actor?.kind, rows[0]!.actor?.name], ["account", "lead.one"], "the actor is the account, not the body");
    else assert.equal(rows[0]!.actor?.kind, "local");
    assert.deepEqual(accepted(w, a.id), { at: accepted(w, a.id)!.at, by: rows[0]!.actor?.name ?? "" });
    assert.deepEqual(await view(), before, "the run, its results and the gate read exactly as before");
    assert.equal(getArtifact(w.inst.db, a.id).sha256, sha(a.bytes), "the stored hash is not changed by the accept");
  });

test("AC61: the audit detail holds no image content and no body field", async () => {
  const w = localWorld();
  const { run, a } = await acceptable(w);
  const reply = await post(w, run.id, { artifactIds: [a.id], actor: "someone.else", path: "../../etc/passwd" });
  assert.equal(reply.status, 200);
  const row = auditsOf(w, a.id)[0]!;
  assert.deepEqual(Object.keys(row.detail).sort(), ["caseKey", "path", "projectId", "runId", "seq", "sha256", "test"]);
  assert.ok(!JSON.stringify(row).includes("someone.else") && !JSON.stringify(row).includes("etc/passwd"));
  assert.equal((await unzip(reply.body))[0]!.name, a.path, "a body path never names an entry");
});

// ================================================================ AC62: who may accept

test("AC62: a Lead and a custom role with suites.manage get the zip; a Member, a Viewer and an external account get 403; a non-member 404; no session 401; nothing recorded on a refusal", async () => {
  const w = hostedWorld();
  const { run, a } = await acceptable(w);
  const before = audits(w).length;
  for (const [who, expected] of [["member.u", [403, "forbidden", null]], ["viewer.u", [403, "forbidden", null]], ["client.qa", [403, "forbidden", null]], ["outsider", [404, "not-found", null]], [null, [401, "login-required", null]]] as const) {
    assert.deepEqual(outcome(await accept(w, run.id, [a.id], who as string)), expected, String(who));
    assertNothing(w, [a.id], before, String(who));
  }
  for (const who of ["lead.one", "baseliner"]) {
    const fresh = await acceptable(w);
    const reply = await accept(w, fresh.run.id, [fresh.a.id], who);
    assert.equal(reply.status, 200, who);
    assert.equal((await unzip(reply.body))[0]!.name, fresh.a.path, who);
    assert.equal(accepted(w, fresh.a.id)?.by, who, "the accepted-by name is the account that accepted");
  }
  const admin = await acceptable(w);
  assert.equal((await as("admin", "POST", `/runs/${admin.run.id}/baselines`, { artifactIds: [admin.a.id] })).status, 200, "an administrator");
});

test("AC62: the run belongs to another project, so a Lead of that other project is refused as a non-member would be", async () => {
  const w = hostedWorld();
  const { run, a } = await acceptable(w);
  const before = audits(w).length;
  assert.deepEqual(outcome(await as("outsider", "POST", `/runs/${run.id}/baselines`, { artifactIds: [a.id] })), [404, "not-found", null]);
  // The lead of the other project is not even a member of this one, so a name of another project's run is no way in either.
  assert.ok(otherProject !== hostedProject);
  assertNothing(w, [a.id], before, "outsider");
});

// ================================================================ the contract's errors and their order

test("the body is checked first: not an array, missing, empty, 21 entries, a non-UUID entry and a repeat answer 400 invalid on artifactIds", async () => {
  const w = localWorld();
  const { run, a } = await acceptable(w);
  const before = audits(w).length;
  const twenty = Array.from({ length: 20 }, () => UNKNOWN);
  for (const [label, body] of [["a string", { artifactIds: a.id }], ["missing", {}], ["empty", { artifactIds: [] }], ["21 ids", { artifactIds: [...twenty, a.id] }], ["not a UUID", { artifactIds: [a.id, "x"] }], ["a number", { artifactIds: [1] }], ["a repeat", { artifactIds: [a.id, a.id] }]] as const)
    assert.deepEqual(outcome(await post(w, run.id, body)), [400, "invalid", "artifactIds"], label);
  assertNothing(w, [a.id], before, "invalid bodies");
});

test("an unknown run, a run still queued or running and an id that is no visual-diff actual row of this run answer 404; nothing is recorded", async () => {
  const w = localWorld();
  const { run, a } = await acceptable(w);
  const before = audits(w).length;
  assert.equal((await lc("POST", "/runs/RUN-20260101T000000Z-ABCDEF12/baselines", { artifactIds: [a.id] })).status, 404, "unknown run");
  assert.equal((await lc("POST", "/runs/RUN-20260101T000000Z-ABCDEF12/baselines", { artifactIds: "x" })).status, 404, "an unknown run wins over a bad body");
  const running = mkRun(w, ["failed"], { final: "running" });
  const inProgress = await actual(w, running);
  assert.deepEqual(outcome(await accept(w, running.id, [inProgress.id])), [404, "not-found", null], "running");
  const queued = createRun(L.db, { projectId: w.project, suiteId: null, label: "queued" });
  assert.equal((await accept(w, queued.id, [a.id])).status, 404, "queued");
  assert.deepEqual(outcome(await accept(w, run.id, [UNKNOWN])), [404, "not-found", null], "no such row");
  // Rows of the same run that are not the actual image of a visual-diff group.
  const row = (extra: object) => addArtifact(L.db, { projectId: w.project, source: "run", kind: "visual-diff", runId: run.id, resultSeq: 0, attempt: 1, group: "g", name: "g-x.png", type: "image/png", size: 8, path: `artifacts/${run.id}/g-x.png`, sha256: "ab".repeat(32), baselinePath: "x-snapshots/g.png", ...extra }).id;
  const others = [row({ variant: "expected" }), row({ variant: "diff" }), row({ kind: "screenshot", group: null, variant: null, baselinePath: null })];
  for (const id of others) assert.deepEqual(outcome(await accept(w, run.id, [id])), [404, "not-found", null], "expected, diff and screenshot rows are not offered");
  // The same image id sent with another run's id.
  const stranger = mkRun(w, ["failed"]);
  assert.deepEqual(outcome(await accept(w, stranger.id, [a.id])), [404, "not-found", null], "another run's image");
  assertNothing(w, [a.id, inProgress.id, ...others], before, "404s");
});

test("409 result-not-failed: the image of a flaky or a passed result is not a baseline; a failed one is", async () => {
  for (const [, make] of BOTH) {
    const w = make();
    const before = audits(w).length;
    const run = mkRun(w, ["flaky", "passed", "failed"]);
    const [flaky, passed, failed] = [await actual(w, run, { seq: 0 }), await actual(w, run, { seq: 1 }), await actual(w, run, { seq: 2 })];
    assert.deepEqual(outcome(await accept(w, run.id, [flaky.id])), [409, "result-not-failed", null], "flaky");
    assert.deepEqual(outcome(await accept(w, run.id, [passed.id])), [409, "result-not-failed", null], "passed");
    assert.deepEqual(outcome(await accept(w, run.id, [failed.id, flaky.id])), [409, "result-not-failed", null], "one bad id refuses the whole accept");
    assertNothing(w, [flaky.id, passed.id, failed.id], before, "result-not-failed");
    assert.equal((await accept(w, run.id, [failed.id])).status, 200);
  }
});

test("409 image-changed: a truncated, rewritten or missing file, or a row with no hash, is refused and nothing is recorded", async () => {
  const w = localWorld();
  const before = audits(w).length;
  const cases: Array<[string, (seed: Seed) => Promise<unknown>]> = [
    ["truncated", (seed) => truncate(seed.file, 6)],
    ["rewritten at the same size", (seed) => writeFile(seed.file, Buffer.concat([seed.bytes.subarray(0, 8), Buffer.alloc(seed.bytes.length - 8, 0x41)]))],
    ["deleted", (seed) => unlink(seed.file)],
    ["hash null", async (seed) => void L.db.prepare("UPDATE artifacts SET sha256 = NULL WHERE id = ?").run(seed.id)],
  ];
  for (const [label, change] of cases) {
    const { run, a } = await acceptable(w);
    await change(a);
    assert.deepEqual(outcome(await accept(w, run.id, [a.id])), [409, "image-changed", null], label);
    assertNothing(w, [a.id], before, label);
  }
});

test("the checks run in the contract's order: not found, result, path, repeated path, image, newer baseline", async () => {
  const w = localWorld();
  const before = audits(w).length;
  // 400 invalid (a bad id) comes before 404 (an unknown row) in the same body.
  const first = await acceptable(w);
  assert.deepEqual(outcome(await accept(w, first.run.id, [UNKNOWN, "x"])), [400, "invalid", "artifactIds"]);
  // 404 before 409: an id of another run and a flaky one.
  const flakyRun = mkRun(w, ["flaky"]);
  const flaky = await actual(w, flakyRun, { path: null });
  assert.deepEqual(outcome(await accept(w, flakyRun.id, [flaky.id, UNKNOWN])), [404, "not-found", null]);
  // result-not-failed before baseline-path-invalid (the flaky row has no path).
  assert.deepEqual(outcome(await accept(w, flakyRun.id, [flaky.id])), [409, "result-not-failed", null]);
  // baseline-path-invalid before image-changed.
  const bad = await acceptable(w, { path: null });
  L.db.prepare("UPDATE artifacts SET sha256 = NULL WHERE id = ?").run(bad.a.id);
  assert.deepEqual(outcome(await accept(w, bad.run.id, [bad.a.id])), [400, "baseline-path-invalid", "artifactIds"]);
  // The repeated-path 400 comes before image-changed: two rows of one path, one with a changed file.
  const twin = mkRun(w, ["failed", "failed"]);
  const [one, two] = [await actual(w, twin, { seq: 0 }), await actual(w, twin, { seq: 1, path: null })];
  L.db.prepare("UPDATE artifacts SET baseline_path = ? WHERE id = ?").run(one.path, two.id);
  await truncate(two.file, 4);
  assert.deepEqual(outcome(await accept(w, twin.id, [one.id, two.id])), [400, "invalid", "artifactIds"], "two ids with one path");
  // image-changed before baseline-changed: an older run's image whose file changed, with a newer accepted image of the path.
  const older = await acceptable(w, { at: day(1), path: "tests/order.check.mjs-snapshots/o.png" });
  const newer = await acceptable(w, { at: day(2), path: "tests/order.check.mjs-snapshots/o.png" });
  assert.equal((await accept(w, newer.run.id, [newer.a.id])).status, 200);
  await truncate(older.a.file, 5);
  assert.deepEqual(outcome(await accept(w, older.run.id, [older.a.id])), [409, "image-changed", null]);
  assert.equal(accepted(w, older.a.id), null);
  assertNothing(w, [first.a.id, flaky.id, bad.a.id, one.id, two.id, older.a.id], before + 1, "ordered refusals");
});

// ================================================================ first wins, idempotence, concurrency

test("a repeat accept of the same image, by the same or another account, answers the zip again and records nothing more", async () => {
  const w = hostedWorld();
  const { run, a } = await acceptable(w);
  const first = await accept(w, run.id, [a.id], "lead.one");
  assert.equal(first.status, 200);
  const at = accepted(w, a.id)!;
  assert.equal(at.by, "lead.one");
  for (const who of ["baseliner", "lead.one"]) {
    const again = await accept(w, run.id, [a.id], who);
    assert.equal(again.status, 200, who);
    assert.deepEqual((await unzip(again.body)).map((entry) => [entry.name, sha(entry.data)]), [[a.path, sha(a.bytes)]], who);
  }
  assert.deepEqual(accepted(w, a.id), at, "the first acceptance (time and name) stays");
  assert.equal(auditsOf(w, a.id).length, 1, "one audit row");
});

test("two accepts of one image started together, by two accounts, both get the zip; one acceptance and one audit row remain", async () => {
  const w = hostedWorld();
  const { run, a } = await acceptable(w);
  const both = await Promise.all([accept(w, run.id, [a.id], "lead.one"), accept(w, run.id, [a.id], "baseliner")]);
  assert.deepEqual(both.map((reply) => reply.status), [200, 200]);
  for (const reply of both) assert.deepEqual((await unzip(reply.body)).map((entry) => entry.data), [a.bytes]);
  assert.equal(auditsOf(w, a.id).length, 1);
  assert.deepEqual([accepted(w, a.id)?.by], [auditsOf(w, a.id)[0]!.actor?.name], "the one named is the one the audit row names");
  assert.ok(["lead.one", "baseliner"].includes(accepted(w, a.id)!.by));
  const local = localWorld();
  const mine = await acceptable(local);
  assert.deepEqual((await Promise.all([accept(local, mine.run.id, [mine.a.id]), accept(local, mine.run.id, [mine.a.id])])).map((reply) => reply.status), [200, 200]);
  assert.equal(auditsOf(local, mine.a.id).length, 1);
});

test("two different images of one result and one path accepted together: exactly one is accepted, the other gets 409 baseline-changed", async () => {
  const w = localWorld();
  const run = mkRun(w);
  const path = "tests/race.check.mjs-snapshots/r.png";
  const [one, two] = [await actual(w, run, { attempt: 1, path }), await actual(w, run, { attempt: 2, path })];
  const statuses = (await Promise.all([accept(w, run.id, [one.id]), accept(w, run.id, [two.id])])).map(outcome);
  assert.deepEqual(statuses.map((entry) => entry[0]).sort(), [200, 409], JSON.stringify(statuses));
  assert.equal(statuses.find((entry) => entry[0] === 409)![1], "baseline-changed");
  assert.equal([one, two].filter((seed) => accepted(w, seed.id)).length, 1);
  assert.equal(audits(w).filter((entry) => entry.target === one.id || entry.target === two.id).length, 1);
});

test("run A older, run B newer, one path, different images: accept B then A gives 409 baseline-changed; accept A then B succeeds; neither is pending afterwards", async () => {
  for (const [, make] of BOTH) {
    const w = make();
    const path = `tests/order.check.mjs-snapshots/${uniq("p")}.png`;
    // B first: the newer image blocks the older one.
    const [a1, b1] = [await acceptable(w, { at: day(1), path }), await acceptable(w, { at: day(2), path })];
    assert.deepEqual(new Set(await pendingIds(w)).has(a1.a.id) && new Set(await pendingIds(w)).has(b1.a.id), true, "both are pending before any decision");
    assert.equal((await accept(w, b1.run.id, [b1.a.id])).status, 200);
    const before = audits(w).length;
    assert.deepEqual(outcome(await accept(w, a1.run.id, [a1.a.id])), [409, "baseline-changed", null]);
    assertNothing(w, [a1.a.id], before, "older after newer");
    assert.deepEqual([await pendingIds(w), await acceptedIds(w)].map((ids) => [ids.includes(a1.a.id), ids.includes(b1.a.id)]), [[false, false], [false, true]], "the superseded image leaves the queue; the accepted one is listed as accepted");
    // A first: an older accepted image does not block the newer one.
    const path2 = `tests/order.check.mjs-snapshots/${uniq("p")}.png`;
    const [a2, b2] = [await acceptable(w, { at: day(1), path: path2 }), await acceptable(w, { at: day(2), path: path2 })];
    assert.equal((await accept(w, a2.run.id, [a2.a.id])).status, 200);
    assert.equal((await accept(w, b2.run.id, [b2.a.id])).status, 200);
    assert.deepEqual([await pendingIds(w), await acceptedIds(w)].map((ids) => [ids.includes(a2.a.id), ids.includes(b2.a.id)]), [[false, false], [true, true]]);
  }
});

test("an accepted image of the same hash does not block another run's identical image", async () => {
  const w = localWorld();
  const path = "tests/same.check.mjs-snapshots/s.png";
  const bytes = image("same");
  const [a, b] = [await acceptable(w, { at: day(1), path, bytes }), await acceptable(w, { at: day(2), path, bytes })];
  assert.equal((await accept(w, b.run.id, [b.a.id])).status, 200);
  assert.equal((await accept(w, a.run.id, [a.a.id])).status, 200, "the same bytes decide nothing new");
});

test("an image of another project with the same path is no obstacle", async () => {
  const [one, two] = [localWorld(), localWorld()];
  const path = "tests/cross.check.mjs-snapshots/c.png";
  const newer = await acceptable(two, { at: day(5), path });
  assert.equal((await accept(two, newer.run.id, [newer.a.id])).status, 200);
  const older = await acceptable(one, { at: day(1), path });
  assert.equal((await accept(one, older.run.id, [older.a.id])).status, 200);
});

// ================================================================ retries

test("retries: attempts 1 and 2 of one failed result left different images for one path: two cards in the queue; accepting one refuses the other with 409 baseline-changed and drops it", async () => {
  for (const [, make] of BOTH) {
    const w = make();
    const run = mkRun(w);
    const path = `tests/retry.check.mjs-snapshots/${uniq("r")}.png`;
    const [first, second] = [await actual(w, run, { attempt: 1, path }), await actual(w, run, { attempt: 2, path })];
    assert.deepEqual([(await pendingIds(w)).includes(first.id), (await pendingIds(w)).includes(second.id)], [true, true], "one card per attempt");
    assert.equal((await accept(w, run.id, [second.id])).status, 200);
    const before = audits(w).length;
    assert.deepEqual(outcome(await accept(w, run.id, [first.id])), [409, "baseline-changed", null]);
    assertNothing(w, [first.id], before, "the other attempt");
    assert.deepEqual([(await pendingIds(w)).includes(first.id), (await pendingIds(w)).includes(second.id)], [false, false], "both leave the queue: one refused, one accepted");
    assert.deepEqual([(await acceptedIds(w)).includes(first.id), (await acceptedIds(w)).includes(second.id)], [false, true]);
  }
});

test("retries: both attempts of one result in one accept with one path answer 400 invalid (two ids, one path)", async () => {
  const w = localWorld();
  const run = mkRun(w);
  const path = "tests/retry.check.mjs-snapshots/twice.png";
  const [first, second] = [await actual(w, run, { attempt: 1, path }), await actual(w, run, { attempt: 2, path })];
  const before = audits(w).length;
  assert.deepEqual(outcome(await accept(w, run.id, [first.id, second.id])), [400, "invalid", "artifactIds"]);
  assertNothing(w, [first.id, second.id], before, "two ids with one path");
});

// ================================================================ the review queue

test("review queue: pending lists only a failed result's actual rows with a path and no decision; accepted lists the accepted ones; other filters still combine", async () => {
  for (const [, make] of BOTH) {
    const w = make();
    const run = mkRun(w, ["failed", "failed", "failed", "flaky", "passed"]);
    const [open, decided, nopath, flaky, passed] = [await actual(w, run, { seq: 0 }), await actual(w, run, { seq: 1 }), await actual(w, run, { seq: 2, path: null }), await actual(w, run, { seq: 3 }), await actual(w, run, { seq: 4 })];
    assert.equal((await accept(w, run.id, [decided.id])).status, 200);
    const pending = await pendingIds(w);
    assert.deepEqual([open, decided, nopath, flaky, passed].map((seed) => pending.includes(seed.id)), [true, false, false, false, false]);
    const acceptedNow = await acceptedIds(w);
    assert.deepEqual([open, decided, nopath, flaky, passed].map((seed) => acceptedNow.includes(seed.id)), [false, true, false, false, false]);
    const item = (parse(await gallery(w, "?review=accepted&limit=100")).items as Json[]).find((entry) => entry.id === decided.id);
    assert.deepEqual([item.baselinePath, item.baselineAccepted.by !== undefined, typeof item.baselineAccepted.at], [decided.path, true, "string"]);
    const combined = parse(await gallery(w, "?review=pending&kind=screenshot&limit=100")).items as Json[];
    assert.equal(combined.length, 0, "review combines with kind: visual-diff rows are not screenshots");
    assert.ok((parse(await gallery(w, "?review=pending&kind=visual-diff&failed=1&limit=100")).items as Json[]).some((entry) => entry.id === open.id));
  }
});

test("review queue: review=x and an empty review answer 400 invalid on review; an external account is refused 403 and a Viewer reads", async () => {
  const w = hostedWorld();
  const { a } = await acceptable(w);
  for (const query of ["?review=x", "?review=", "?review=Pending"]) assert.deepEqual(outcome(await gallery(w, query)), [400, "invalid", "review"], query);
  assert.deepEqual(outcome(await gallery(w, "?review=pending", "client.qa")).slice(0, 2), [403, "forbidden"]);
  const viewer = await gallery(w, "?review=pending&limit=100", "viewer.u");
  assert.equal(viewer.status, 200);
  assert.ok((parse(viewer).items as Json[]).some((item) => item.id === a.id && item.baselinePath === a.path), "a Viewer reads the queue and the path");
  assert.equal(outcome(await gallery(w, "?review=pending", "outsider"))[0], 404, "a non-member");
  assert.equal(outcome(await as(null, "GET", `/projects/${w.project}/artifacts?review=pending`))[0], 401);
});

// ================================================================ the new fields on every artifact JSON

test("AC57, AC61: baselinePath and baselineAccepted are on every artifact JSON: the run list, the gallery, the case list, a result bundle's summary", async () => {
  const w = localWorld();
  const { run, a } = await acceptable(w, { caseKey: "VIS-9" });
  assert.equal((await accept(w, run.id, [a.id])).status, 200);
  const has = (item: Json) => item.id === a.id && item.baselinePath === a.path && typeof item.baselineAccepted?.at === "string" && typeof item.baselineAccepted?.by === "string";
  assert.ok((parse(await lc("GET", `/runs/${run.id}/artifacts`)).items as Json[]).some(has), "run list");
  assert.ok((parse(await gallery(w, "?kind=visual-diff")).items as Json[]).some(has), "gallery");
  const bundle = await lc("GET", `/runs/${run.id}/results/0/bundle`);
  assert.equal(bundle.status, 200);
  const summary = JSON.parse((await unzip(bundle.body)).find((entry) => entry.name === "summary.json")!.data.toString("utf8"));
  assert.ok(summary.artifacts.every((entry: Json) => "baselinePath" in entry && "baselineAccepted" in entry), "bundle summary");
  assert.ok(summary.artifacts.some((entry: Json) => entry.baselinePath === a.path && entry.baselineAccepted), "the accepted row in the summary");
  assert.ok(!JSON.stringify(summary).includes(L.dir), "no data-folder path leaks");
});

// ================================================================ fix round

test("fix round: the same snapshot path in two repositories of one project: an image accepted in one blocks nothing in the other; inside one repository the newer run still wins", async () => {
  const w = localWorld();
  const path = "tests/two.check.mjs-snapshots/t.png";
  const [web, api] = [suiteOf(w, "").id, suiteOf(w, "").id];
  // A second suite on the first suite's repository.
  const repositoryId = (L.db.prepare("SELECT repository_id AS id FROM suites WHERE id = ?").get(web) as { id: string }).id;
  const sameRepo = createSuite(L.db, w.project, { name: uniq("suite"), kind: "playwright", repositoryId }).id;
  const runIn = (suiteId: string, at: string) => mkRun(w, ["failed"], { at, suiteId });
  const [olderApi, newerWeb] = [runIn(api, day(1)), runIn(web, day(2))];
  const [apiImage, webImage] = [await actual(w, olderApi, { path }), await actual(w, newerWeb, { path })];
  assert.equal((await accept(w, newerWeb.id, [webImage.id])).status, 200);
  assert.ok((await pendingIds(w)).includes(apiImage.id), "the other repository's image is still in the queue");
  assert.equal((await accept(w, olderApi.id, [apiImage.id])).status, 200, "and it is not blocked by the newer image of the other repository");
  const olderWeb = runIn(sameRepo, day(1));
  const stale = await actual(w, olderWeb, { path });
  assert.deepEqual(outcome(await accept(w, olderWeb.id, [stale.id])), [409, "baseline-changed", null], "the same repository: the newer image wins");
  assert.equal(accepted(w, stale.id), null);
});

test("fix round: a screenshot named by an array reports its name with a backslash on Windows; the group is still found and the path recorded", async () => {
  const w = localWorld();
  const suite = suiteOf(w, "tests/e2e").id;
  const nested = await registered(w, { suiteId: suite, path: "visual.check.mjs-snapshots/sub/home.png", nested: true });
  assert.deepEqual(new Set(nested.rows.map((row) => row.baselinePath)), new Set(["tests/e2e/visual.check.mjs-snapshots/sub/home.png"]), "the sub\home stem matches the group under sub/");
  assert.equal(nested.rows.length, 3);
});

/** One run whose attempt names `groups` real comparisons and `junk` more baselines that match none; the rows it left. */
async function manyBaselines(w: World, groups: number, junk: number) {
  const run = mkRun(w, ["failed"], { suiteId: suiteOf(w, "tests").id, final: "running" });
  const attachments: Array<{ name: string; contentType: string; path: string }> = [];
  const baselines: Array<{ name: string; path: string }> = [];
  for (let at = 0; at < groups; at++) {
    for (const variant of ["expected", "actual", "diff"]) {
      const file = join(w.inst.dir, "artifacts", run.id, `g${at}`, `s${at}-${variant}.png`);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, PNG);
      // The expected copy is not attached, as Playwright leaves it: the folder scan finds it.
      if (variant !== "expected") attachments.push({ name: `s${at}-${variant}.png`, contentType: "image/png", path: `g${at}/s${at}-${variant}.png` });
    }
    baselines.push({ name: `s${at}-expected.png`, path: `s${at}.check.mjs-snapshots/s${at}.png` });
  }
  for (let at = 0; at < junk; at++) baselines.push({ name: `junk${at}-expected.png`, path: `j${at}.check.mjs-snapshots/j.png` });
  const files = { logs: { stdout: "", stderr: "" }, artifactsReadable: true, results: [{ caseId: "V0", title: "visual 0", attempts: [{ attempt: 1, status: "failed", attachments, baselines }] }] } as Parameters<typeof registerRun>[2];
  const before = process.cpuUsage();
  await registerRun({ db: w.inst.db, dataDir: w.inst.dir }, run.id, files, []);
  const cpuMs = (process.cpuUsage(before).user + process.cpuUsage(before).system) / 1000;
  updateRunStatus(w.inst.db, run.id, "failed");
  return { rows: listRunArtifacts(w.inst.db, run.id, { limit: 1000 }).items.filter((row) => row.kind === "visual-diff"), cpuMs };
}

test("fix round: many baselines in one attempt: each group gets its own path and the baselines that name no group record nothing (the behaviour twin of the lookup bound)", async () => {
  const w = localWorld();
  const { rows } = await manyBaselines(w, 40, 400);
  assert.equal(rows.length, 40 * 3, "every group has its expected copy, actual and diff");
  for (const row of rows) {
    const stem = /(s\d+)$/.exec(row.group ?? "")![1];
    assert.equal(row.baselinePath, `tests/${stem}.check.mjs-snapshots/${stem}.png`, row.name);
  }
});

// The lookup alone, on fake rows (no files): 20,000 baselines over 2,001 rows. Alone: 190-270 ms of CPU with the Map index (mostly the
// 20,000 path joins); a scan of the rows per baseline took 1.7-4.3 s on the same fixture. The bound is about 8x the quiet time.
test("PERF: 20,000 baselines over 2,000 rows are matched without a scan per baseline", async () => {
  const w = localWorld();
  const run = createRun(w.inst.db, { projectId: w.project, suiteId: suiteOf(w, "tests").id, label: "perf" });
  const rows = Array.from({ length: 2000 }, (_, at) => ({ kind: "visual-diff", resultSeq: 0, attempt: 1, group: `g${Math.floor(at / 3)}/s${Math.floor(at / 3)}`, variant: ["expected", "actual", "diff"][at % 3] })) as unknown as Parameters<typeof setBaselines>[3];
  const baselines = Array.from({ length: 20_000 }, (_, at) => ({ name: at < 600 ? `s${at}-expected.png` : `junk${at}-expected.png`, path: `s${at}.check.mjs-snapshots/s${at}.png` }));
  const before = process.cpuUsage();
  setBaselines(w.inst.db, run, [{ caseId: "V0", title: "visual 0", attempts: [{ attempt: 1, status: "failed", attachments: [], baselines }] }] as unknown as Parameters<typeof setBaselines>[2], rows);
  const used = process.cpuUsage(before);
  const cpuMs = (used.user + used.system) / 1000;
  assert.equal(rows.filter((row) => (row as { baselinePath?: string }).baselinePath).length, 600 * 3, "the matching groups got their path");
  assert.ok(cpuMs < 2000, `the lookup used ${Math.round(cpuMs)} ms of CPU`);
});

test("fix round: a same-size rewrite of the file between the hash check and the zip stream errors the stream; the bytes read are never different ones", async () => {
  const w = localWorld();
  const { run, a } = await acceptable(w);
  const store = { db: w.inst.db, dataDir: w.inst.dir };
  const collect = async (stream: NodeJS.ReadableStream) => {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  };
  // Control: nothing changed, the zip holds the bytes.
  const control = await baselineZip(store, run.id, [a.id]);
  assert.deepEqual((await unzip(await collect(control.stream)))[0]!.data, a.bytes);
  // The file is replaced by another of the same size after the hash was checked and the acceptance recorded.
  const second = await acceptable(w);
  const { stream } = await baselineZip(store, second.run.id, [second.a.id]);
  const swapped = Buffer.from(second.a.bytes);
  swapped[swapped.length - 1] = swapped[swapped.length - 1]! ^ 0xff;
  await writeFile(second.a.file, swapped);
  const delivered: Buffer[] = [];
  const failure = await collect(stream).then((bytes) => (delivered.push(bytes), null), (error: unknown) => error);
  assert.ok(failure instanceof Error, "the stream errors");
  assert.ok(delivered.every((bytes) => !bytes.includes(swapped)), "no archive that holds the swapped bytes was delivered whole");
  assert.equal(second.a.bytes.equals(swapped), false);
});
