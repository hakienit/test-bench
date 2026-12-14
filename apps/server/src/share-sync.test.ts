import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { after, before, test } from "node:test";
import {
  bootstrapAdmin,
  connectShareFolder,
  createCase,
  createProject,
  MIGRATIONS,
  openDb,
  prepareDataDir,
  setTesterName,
  SHARE_LIMITS,
  shareStatus,
  syncProject,
  transaction,
  updateCase,
  type Db,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";
import { syncAllShared } from "./share.ts";

// TB-032: sharing cases and requirements between installs through a folder. One test per acceptance criterion (AC1..AC32),
// named with its number. Two installs (Alice, Bob) have their own data directory; a teammate's file can also be written by hand.

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
const HOOK = new URL("./workspace-resolve.mjs", import.meta.url).href;
const FORMAT_CASE = "test-bench.case.v1";
const FORMAT_REQUIREMENT = "test-bench.requirement.v1";
const FORMAT_PROJECT = "test-bench.share.v1";
const PASSWORD = "temporary password 1";

let base = "";
let counter = 0;
const closers: Array<() => Promise<void>> = [];
const children = new Set<ChildProcess>();

// ---------------------------------------------------------------- servers and calls

interface Target {
  port: number;
  cookie: string;
}
interface Install extends Target {
  dataDir: string;
  db: Db;
  token: string;
  hosted: boolean;
  api: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<Reply>;
  stop: () => Promise<void>;
}
interface Reply {
  status: number;
  body: any;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

function call(target: Target, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const origin = `http://127.0.0.1:${target.port}`;
  const data = body === undefined ? undefined : JSON.stringify(body);
  const all: Record<string, string> = {
    Host: `127.0.0.1:${target.port}`,
    ...(method !== "GET" ? { Origin: origin } : {}),
    ...(data ? { "Content-Type": "application/json" } : {}),
    Cookie: target.cookie,
    ...headers,
  };
  return new Promise((resolve, reject) => {
    // agent: false, as the idle keep-alive sockets close after 5 s and a slow seed would reuse a dead one.
    const req = httpRequest({ host: "127.0.0.1", port: target.port, method, path, headers: all, agent: false }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => {
        let parsed: unknown = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          parsed = text;
        }
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    req.on("error", reject);
    req.end(data);
  });
}

/** A server with its own data directory; `seed` may prepare the directory (an old schema) before the server opens it. */
async function install(label: string, options: { hosted?: boolean; seed?: (dataDir: string) => Promise<void> } = {}): Promise<Install> {
  const dataDir = await prepareDataDir(join(base, label + "-" + counter++, "data"));
  await options.seed?.(dataDir);
  const db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const agent = new AgentManager(db, vault, runs, dataDir);
  const port = await freePort();
  const bench = createBenchServer({
    db, vault, runs, agent, dataDir, version: "test", port,
    ...(options.hosted ? { publicOrigin: "https://bench.example.test" } : {}),
  });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  let cookie = "test_bench_session=" + bench.token;
  if (options.hosted) {
    bootstrapAdmin(db, "admin", PASSWORD);
    db.exec("UPDATE users SET must_change_password = 0");
    cookie = await new Promise<string>((resolve, reject) => {
      const req = httpRequest(
        { host: "127.0.0.1", port, method: "POST", path: "/api/v1/auth/login", agent: false, headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json" } },
        (res) => {
          res.resume();
          assert.equal(res.statusCode, 200);
          resolve(String(res.headers["set-cookie"]).split(";")[0]!);
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ username: "admin", password: PASSWORD }));
    });
  }
  const self: Install = {
    dataDir, db, port, cookie, token: bench.token, hosted: options.hosted === true,
    api: (method, path, body, headers) => call(self, method, path, body, headers),
    stop: () => new Promise((done) => bench.server.close(() => done())),
  };
  closers.push(async () => {
    await self.stop();
    db.close();
  });
  return self;
}

let alice: Install;
let bob: Install;

before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "tb-share-")));
  alice = await install("alice");
  bob = await install("bob");
  assert.equal((await alice.api("PUT", "/api/v1/tester", { name: "Alice" })).status, 200);
  assert.equal((await bob.api("PUT", "/api/v1/tester", { name: "Bob" })).status, 200);
});

after(async () => {
  for (const child of children) child.kill("SIGKILL");
  for (const close of closers) await close().catch(() => undefined);
  await new Promise((done) => setTimeout(done, 200));
  await rm(base, { recursive: true, force: true });
});

// ---------------------------------------------------------------- helpers

const share = (projectId: string) => `/api/v1/projects/${projectId}/share`;
const P = (projectId: string) => `/api/v1/projects/${projectId}`;

function ok(reply: Reply, status = 200): any {
  assert.equal(reply.status, status, JSON.stringify(reply.body));
  return reply.body;
}

async function newFolder(label: string): Promise<string> {
  const folder = join(base, "shared", label + "-" + counter++);
  await mkdir(folder, { recursive: true });
  return folder;
}

async function project(i: Install, name: string): Promise<string> {
  return ok(await i.api("POST", "/api/v1/projects", { name: name + " " + counter++ }), 201).id;
}

const CONTENT = {
  title: "Sign in with SSO",
  folder: "Auth",
  category: "authentication",
  priority: "high",
  owner: "Dana",
  preconditions: ["The account exists"],
  steps: [
    { action: "Open the app", expected: "The sign-in page shows" },
    { action: "Press SSO", expected: "The identity provider opens" },
  ],
  tags: ["smoke", "sso"],
  status: "ready",
};

async function mkCase(i: Install, projectId: string, key: string, extra: Record<string, unknown> = {}): Promise<any> {
  return ok(await i.api("POST", P(projectId) + "/cases", { key, ...CONTENT, ...extra }), 201);
}

const listCases = async (i: Install, projectId: string): Promise<any[]> => ok(await i.api("GET", P(projectId) + "/cases"));
const byKey = async (i: Install, projectId: string, key: string) => (await listCases(i, projectId)).find((item) => item.key === key);
const versionsOf = async (i: Install, caseId: string): Promise<any[]> => ok(await i.api("GET", `/api/v1/cases/${caseId}/versions`));
const status = async (i: Install, projectId: string): Promise<any> => ok(await i.api("GET", share(projectId)));
const sync = async (i: Install, projectId: string): Promise<any> => ok(await i.api("POST", share(projectId) + "/sync", {}));
const resolve = (i: Install, projectId: string, body: unknown) => i.api("POST", share(projectId) + "/resolve", body);

/** Alice's project with these cases and a folder; Bob joins it. Both are in step. */
async function pair(tag: string, keys: string[] = ["P-01"]) {
  const name = "Team " + tag + " " + counter++;
  const a = ok(await alice.api("POST", "/api/v1/projects", { name }), 201).id as string;
  for (const key of keys) await mkCase(alice, a, key, { title: "Original " + key });
  const folder = await newFolder(tag);
  ok(await alice.api("PUT", share(a), { path: folder }));
  const joined = ok(await bob.api("POST", "/api/v1/share/join", { path: folder }), 201);
  return { a, b: joined.project.id as string, folder, name };
}

const readJson = async (path: string): Promise<any> => JSON.parse(await readFile(path, "utf8"));
const writeAtomic = (path: string, value: unknown) => writeFile(path, JSON.stringify(value, null, 2) + "\n");

/** Relative path (forward slashes) to modified time of every file under a folder. */
async function snapshot(folder: string): Promise<Map<string, number>> {
  const found = new Map<string, number>();
  async function walk(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else found.set(relative(folder, path).replaceAll("\\", "/"), (await stat(path)).mtimeMs);
    }
  }
  await walk(folder);
  return found;
}

const caseNames = async (folder: string) => (await readdir(join(folder, "cases")).catch(() => [] as string[])).sort();

/** The case file of a key, live or not. */
async function caseFile(folder: string, key: string): Promise<{ name: string; json: any } | undefined> {
  for (const name of await caseNames(folder)) {
    const json = await readJson(join(folder, "cases", name));
    if (json.key === key) return { name, json };
  }
  return undefined;
}

function teammateCase(over: Record<string, unknown> & { id: string; key: string }): any {
  const updatedAt = (over.updatedAt as string | undefined) ?? new Date().toISOString();
  const updatedBy = (over.updatedBy as string | undefined) ?? "Bob";
  const data = {
    title: "Teammate case", folder: "Team", category: "functional", priority: "medium", owner: "",
    preconditions: [], steps: [{ action: "Open", expected: "Opens" }], tags: [], status: "ready", requirementKeys: [],
    ...Object.fromEntries(Object.entries(over).filter(([key]) => !["id", "updatedBy", "updatedAt", "history", "format"].includes(key))),
  } as Record<string, unknown>;
  const { key, title, folder, category, priority, owner, preconditions, steps, tags, status: state, requirementKeys } = data;
  return {
    format: FORMAT_CASE, id: over.id, key, title, folder, category, priority, owner, preconditions, steps, tags, status: state, requirementKeys,
    updatedBy, updatedAt,
    history: over.history ?? [{ version: 1, at: updatedAt, author: updatedBy, data: { key, title, folder, category, priority, owner, preconditions, steps, tags, status: state, requirementKeys } }],
  };
}

const putTeammate = async (folder: string, item: any, name = item.id + ".json") => {
  await mkdir(join(folder, "cases"), { recursive: true });
  await writeAtomic(join(folder, "cases", name), item);
};

async function projectFile(folder: string, name: string, projectId: string = randomUUID()) {
  await mkdir(join(folder, "cases"), { recursive: true });
  await mkdir(join(folder, "requirements"), { recursive: true });
  await writeAtomic(join(folder, "test-bench.json"), { format: FORMAT_PROJECT, projectId, name });
  return projectId;
}

const requirementName = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 32) + ".json";

async function until<T>(read: () => Promise<T | undefined | false>, what: string, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read().catch(() => undefined);
    if (value) return value;
    if (Date.now() > end) assert.fail("timed out waiting for " + what);
    await new Promise((done) => setTimeout(done, 100));
  }
}

/** The real server entry, as the desktop shell starts it; stops with the shutdown message. */
async function spawnServer(dataDir: string): Promise<{ target: Target; stop: () => Promise<void> }> {
  const child = spawn(process.execPath, ["--import", HOOK, MAIN, "--port", String(await freePort()), "--data-dir", dataDir, "--passphrase-stdin"], {
    stdio: ["pipe", "ignore", "pipe", "ipc"],
  });
  // The same passphrase on every start: a memory key would be lost between the two starts of one data directory.
  child.stdin!.end("share-sync-test-passphrase\n");
  children.add(child);
  let stderr = "";
  child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk));
  const exited = once(child, "exit");
  const ready = await new Promise<{ origin: string; token: string }>((done, failed) => {
    const timer = setTimeout(() => failed(new Error("no ready message; stderr: " + stderr)), 30_000);
    child.on("message", (message: any) => {
      if (message?.type !== "ready") return;
      clearTimeout(timer);
      done(message);
    });
    void exited.then(() => failed(new Error("exited early; stderr: " + stderr)));
  });
  return {
    target: { port: Number(new URL(ready.origin).port), cookie: "test_bench_session=" + ready.token },
    stop: async () => {
      if (child.connected) child.send({ type: "shutdown" });
      await exited;
      children.delete(child);
    },
  };
}

// ---------------------------------------------------------------- tester name (contract)

test("tester name: suggested name, validation and storage per install", async () => {
  const fresh = await install("tester");
  const empty = ok(await fresh.api("GET", "/api/v1/tester"));
  assert.equal(empty.name, null);
  assert.equal(typeof empty.suggested, "string");
  for (const [name, code] of [["", "required"], ["   ", "required"], ["x".repeat(81), "too-long"], ["bad\u0007name", "invalid"]] as const) {
    const reply = await fresh.api("PUT", "/api/v1/tester", { name });
    assert.deepEqual([reply.status, reply.body.error, reply.body.field], [400, code, "name"], JSON.stringify(name));
  }
  assert.equal((await fresh.api("PUT", "/api/v1/tester", {})).status, 400);
  assert.deepEqual(ok(await fresh.api("PUT", "/api/v1/tester", { name: "x".repeat(80) })), { name: "x".repeat(80) });
  assert.equal(ok(await fresh.api("GET", "/api/v1/tester")).name, "x".repeat(80));
  assert.equal(ok(await alice.api("GET", "/api/v1/tester")).name, "Alice", "another install keeps its own name");
});

// ---------------------------------------------------------------- setup and safety

test("AC1: setting a valid folder writes the project file, one file per case and one per requirement", async () => {
  const pid = await project(alice, "ac1");
  for (const key of ["FRD-1", "FRD-2"]) ok(await alice.api("POST", P(pid) + "/requirements", { key, title: "Requirement " + key, url: key === "FRD-1" ? "https://example.test/frd-1" : "" }), 201);
  await mkCase(alice, pid, "AC1-01", { requirementKeys: ["FRD-1", "FRD-2"] });
  await mkCase(alice, pid, "AC1-02");
  const folder = await newFolder("ac1");
  const result = ok(await alice.api("PUT", share(pid), { path: folder }));
  assert.equal(result.folder, folder);
  assert.equal(result.lastSync.ok, true);
  assert.ok(result.lastSync.written >= 4, "two cases and two requirements at least: " + result.lastSync.written);
  assert.deepEqual(result.items, []);

  const meta = await readJson(join(folder, "test-bench.json"));
  assert.deepEqual(Object.keys(meta), ["format", "projectId", "name"]);
  assert.equal(meta.format, FORMAT_PROJECT);
  assert.equal(meta.projectId, pid);
  assert.equal(meta.name, (await alice.api("GET", P(pid))).body.name);

  const names = await caseNames(folder);
  assert.equal(names.length, 2);
  for (const name of names) assert.match(name, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/);
  assert.deepEqual((await readdir(join(folder, "requirements"))).sort(), ["FRD-1", "FRD-2"].map(requirementName).sort());
  const requirement = await readJson(join(folder, "requirements", requirementName("FRD-1")));
  assert.deepEqual(Object.keys(requirement), ["format", "key", "title", "url", "updatedBy", "updatedAt"]);
  assert.deepEqual({ ...requirement, updatedAt: undefined }, {
    format: FORMAT_REQUIREMENT, key: "FRD-1", title: "Requirement FRD-1", url: "https://example.test/frd-1", updatedBy: "Alice", updatedAt: undefined,
  });
  assert.equal((await readJson(join(folder, "requirements", requirementName("FRD-2")))).url, null);
  const all = [...(await snapshot(folder)).keys()];
  assert.ok(all.every((name) => !name.split("/").some((part) => part.startsWith("."))), "no temporary file is left: " + all.join(", "));
  assert.deepEqual((await readdir(folder)).sort(), ["cases", "requirements", "test-bench.json"]);
});

test("AC2: a missing path and a file are refused with share-folder-unavailable, the settings and files stay; an empty and a too long path are validation errors", async () => {
  const pid = await project(alice, "ac2");
  await mkCase(alice, pid, "AC2-01");
  const good = await newFolder("ac2-good");
  ok(await alice.api("PUT", share(pid), { path: good }));
  const before = await snapshot(good);
  const attempts: string[] = [join(base, "does-not-exist"), join(base, "ac2-a-file.txt")];
  await writeFile(attempts[1]!, "not a directory");
  for (const path of attempts) {
    const reply = await alice.api("PUT", share(pid), { path });
    assert.deepEqual([reply.status, reply.body.error, reply.body.field], [400, "share-folder-unavailable", "path"], path);
    assert.equal((await status(alice, pid)).folder, good, "the earlier folder is kept");
  }
  assert.deepEqual(await snapshot(good), before);
  assert.deepEqual(await readdir(base).then((list) => list.filter((name) => name === "does-not-exist")), [], "a missing folder is not created");
  // A project with no folder yet stays without one.
  const other = await project(alice, "ac2-other");
  assert.equal((await alice.api("PUT", share(other), { path: join(base, "missing-too") })).body.error, "share-folder-unavailable");
  assert.equal((await status(alice, other)).folder, null);
  assert.equal((await alice.api("PUT", share(other), { path: "" })).body.error, "required");
  assert.deepEqual([(await alice.api("PUT", share(other), { path: "x".repeat(1025) })).body.error], ["too-long"]);
});

test("AC2: a read-only folder is refused with share-folder-unavailable", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const folder = await newFolder("ac2-readonly");
  const { chmod } = await import("node:fs/promises");
  await chmod(folder, 0o500);
  try {
    const pid = await project(alice, "ac2ro");
    const reply = await alice.api("PUT", share(pid), { path: folder });
    assert.deepEqual([reply.status, reply.body.error, reply.body.field], [400, "share-folder-unavailable", "path"]);
  } finally {
    await chmod(folder, 0o700);
  }
});

test("AC2: a folder denied to the tester on Windows is refused with share-folder-unavailable and the settings stay", { skip: process.platform !== "win32" }, async () => {
  const pid = await project(alice, "ac2deny");
  const good = await newFolder("ac2deny-good");
  ok(await alice.api("PUT", share(pid), { path: good }));
  const denied = await newFolder("ac2deny-locked");
  const user = process.env.USERNAME!;
  const icacls = (...args: string[]) => promisify(execFile)("icacls", [denied, ...args]);
  // Add file and add subfolder, for this folder and what it holds.
  await icacls("/deny", `${user}:(OI)(CI)(WD,AD)`);
  try {
    await assert.rejects(writeFile(join(denied, "probe.txt"), "x"), "the setup denies writes");
    const reply = await alice.api("PUT", share(pid), { path: denied });
    assert.deepEqual([reply.status, reply.body.error, reply.body.field], [400, "share-folder-unavailable", "path"]);
    assert.equal((await status(alice, pid)).folder, good, "the earlier folder is kept");
    const join_ = await bob.api("POST", "/api/v1/share/join", { path: denied });
    assert.equal(join_.status, 400);
  } finally {
    await icacls("/remove:d", user);
  }
  assert.deepEqual(await readdir(denied), [], "nothing was written while it was denied");
  assert.equal(ok(await alice.api("PUT", share(pid), { path: denied })).folder, denied, "the same folder is fine once it is writable");
});

test("AC3: the data directory, a parent, a child, a link to it, a relative path, a used folder and a broken project file are share-folder-invalid", async () => {
  const pid = await project(alice, "ac3");
  const inside = join(alice.dataDir, "inside");
  await mkdir(inside, { recursive: true });
  const attempts = [alice.dataDir, join(alice.dataDir, ".."), inside, "relative/folder", "."];
  const link = join(base, "link-to-data-" + counter++);
  const linked = await symlink(alice.dataDir, link, "junction").then(() => true, () => false);
  if (linked) attempts.push(link);
  for (const path of attempts) {
    const reply = await alice.api("PUT", share(pid), { path });
    assert.deepEqual([reply.status, reply.body.error, reply.body.field], [400, "share-folder-invalid", "path"], path);
  }
  assert.equal((await status(alice, pid)).folder, null);
  assert.deepEqual((await readdir(inside)), [], "nothing was written into the data directory");

  // The same real folder for a second project, and a folder whose project file belongs to another local project.
  const folder = await newFolder("ac3-used");
  ok(await alice.api("PUT", share(pid), { path: folder }));
  const second = await project(alice, "ac3b");
  const used = await alice.api("PUT", share(second), { path: folder });
  assert.deepEqual([used.status, used.body.error, used.body.field], [400, "share-folder-invalid", "path"], "used by another project");
  const copy = await newFolder("ac3-copy");
  await projectFile(copy, "Copy", pid);
  assert.equal((await alice.api("PUT", share(second), { path: copy })).body.error, "share-folder-invalid", "its project ID is linked to another local project");
  const broken = await newFolder("ac3-broken");
  await writeFile(join(broken, "test-bench.json"), "{ not json");
  assert.equal((await alice.api("PUT", share(second), { path: broken })).body.error, "share-folder-invalid");
  await writeAtomic(join(broken, "test-bench.json"), { format: "other.v9", projectId: randomUUID(), name: "x" });
  assert.equal((await alice.api("PUT", share(second), { path: broken })).body.error, "share-folder-invalid");
  assert.equal((await status(alice, second)).folder, null);
  // join: the project file must exist and be valid.
  const empty = await newFolder("ac3-empty");
  assert.deepEqual([(await bob.api("POST", "/api/v1/share/join", { path: empty })).body.error], ["share-folder-invalid"]);
  assert.deepEqual([(await bob.api("POST", "/api/v1/share/join", { path: broken })).body.error], ["share-folder-invalid"]);
  assert.deepEqual([(await bob.api("POST", "/api/v1/share/join", { path: join(base, "nowhere") })).body.error], ["share-folder-unavailable"]);
});

for (const dir of ["cases", "requirements"] as const)
  test(`AC3: ${dir} replaced by a link in a connected folder is share-folder-invalid and no save writes through it`, async (t) => {
    const pid = await project(alice, "ac3link");
    const kept = await mkCase(alice, pid, "LNK-01");
    ok(await alice.api("POST", P(pid) + "/requirements", { key: "LNK-REQ", title: "Linked" }), 201);
    const folder = await newFolder("ac3link-" + dir);
    ok(await alice.api("PUT", share(pid), { path: folder }));
    // Something to write on the next sync, in both directories.
    ok(await alice.api("POST", P(pid) + "/requirements", { key: "LNK-REQ-2", title: "Second" }), 201);
    const target = await newFolder("ac3link-target-" + dir);
    const real = join(folder, dir);
    await rename(real, real + "-orig");
    if (!(await symlink(target, real, "junction").then(() => true, () => false))) {
      await rename(real + "-orig", real);
      return t.skip("no link can be created here");
    }
    try {
      const result = await sync(alice, pid);
      assert.deepEqual([result.ok, result.error, result.written, result.applied], [false, "share-folder-invalid", 0, 0]);
      const patched = ok(await alice.api("PATCH", `/api/v1/cases/${kept.id}`, { title: "Saved with a link in the way" }));
      assert.equal(patched.title, "Saved with a link in the way", "the save succeeds locally");
      const created = await mkCase(alice, pid, "LNK-02");
      ok(await alice.api("DELETE", `/api/v1/cases/${created.id}`), 204);
      assert.deepEqual((await status(alice, pid)).items.map((i: any) => [i.key, i.state]), [["LNK-01", "pending"]], "the edit waits for the next sync");
      assert.equal((await sync(alice, pid)).error, "share-folder-invalid");
      assert.deepEqual(await readdir(target), [], "nothing was written through the link");
    } finally {
      await rm(real, { recursive: true, force: true });
      await rename(real + "-orig", real);
    }
    // The same folder with its real directory back is fine and gets the waiting edit.
    assert.equal((await sync(alice, pid)).ok, true);
    assert.equal((await caseFile(folder, "LNK-01"))!.json.title, "Saved with a link in the way");
    assert.deepEqual(await readdir(target), []);
  });

test("AC4: without a tester name the first sync is refused and nothing is written; after storing a name it runs", async () => {
  const fresh = await install("ac4");
  const pid = await project(fresh, "ac4");
  await mkCase(fresh, pid, "AC4-01");
  const folder = await newFolder("ac4");
  const refused = await fresh.api("PUT", share(pid), { path: folder });
  assert.deepEqual([refused.status, refused.body.error, refused.body.field], [400, "tester-name-required", "tester"]);
  assert.deepEqual(await readdir(folder), []);
  assert.equal((await status(fresh, pid)).folder, null);
  const join_ = await fresh.api("POST", "/api/v1/share/join", { path: folder });
  assert.equal(join_.body.error, "tester-name-required");

  ok(await fresh.api("PUT", "/api/v1/tester", { name: "Carol" }));
  const result = ok(await fresh.api("PUT", share(pid), { path: folder }));
  assert.equal(result.lastSync.ok, true);
  assert.equal((await caseFile(folder, "AC4-01"))?.json.updatedBy, "Carol");

  // The name is gone again (as on a restored database): the sync refuses and leaves the files as they are.
  const before = await snapshot(folder);
  fresh.db.exec("DELETE FROM meta WHERE key = 'tester_name'");
  const again = await fresh.api("POST", share(pid) + "/sync", {});
  assert.deepEqual([again.status, again.body.error, again.body.field], [400, "tester-name-required", "tester"]);
  assert.deepEqual(await snapshot(folder), before);
});

test("AC5: no secret, token, run, result, cycle note, defect or quarantine reason reaches the folder", async () => {
  const pid = await project(alice, "ac5");
  await alice.api("POST", P(pid) + "/requirements", { key: "FRD-9", title: "Req nine" });
  const item = await mkCase(alice, pid, "AC5-01", { requirementKeys: ["FRD-9"] });
  const canaries = {
    secretValue: "canary-secret-value-7f3a91",
    secretName: "CANARY_SECRET_NAME",
    trackerHost: "canary-tracker.example.test",
    trackerKey: "canary/tracker-project",
    ingestName: "canary-ingest-token-name",
    runLabel: "canary-run-label",
    result: "canary-failure-message",
    cycleName: "canary-cycle-name",
    cycleNote: "canary-cycle-note",
    cycleDefect: "CANARY-CYCLE-77",
    defect: "CANARY-DEFECT-9",
    defectTitle: "canary-defect-title",
    quarantine: "canary-quarantine-reason",
    quarantineOwner: "canary-quarantine-owner",
    environment: "canary-environment",
  } as Record<string, string>;
  ok(await alice.api("PUT", P(pid) + "/secrets", { name: canaries.secretName, value: canaries.secretValue }));
  ok(await alice.api("PUT", P(pid) + "/tracker", { kind: "gitlab", baseUrl: "https://" + canaries.trackerHost, projectKey: canaries.trackerKey, tokenSecret: canaries.secretName }));
  const token = ok(await alice.api("POST", P(pid) + "/ingest-tokens", { name: canaries.ingestName }), 201).token as string;
  canaries.ingestToken = token;
  const upload = await fetch(`http://127.0.0.1:${alice.port}/api/v1/ingest?label=${canaries.runLabel}`, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" },
    body: `<testsuite><testcase name="AC5-01 sign in"><failure message="${canaries.result}"/></testcase></testsuite>`,
  });
  assert.equal(upload.status, 201);
  ok(await alice.api("POST", P(pid) + "/environments", { name: canaries.environment, baseUrl: "https://staging.example.test", allowedOrigins: [] }), 201);
  const cycle = ok(await alice.api("POST", P(pid) + "/cycles", { name: canaries.cycleName, caseIds: [item.id] }), 201);
  ok(await alice.api("POST", `/api/v1/cycles/${cycle.id}/results`, { results: [{ caseId: item.id, status: "failed", note: canaries.cycleNote, defectKey: canaries.cycleDefect }] }));
  ok(await alice.api("POST", P(pid) + "/defects", { key: canaries.defect, title: canaries.defectTitle, caseKey: "AC5-01" }), 201);
  ok(await alice.api("PUT", P(pid) + "/quarantine", { caseKey: "AC5-01", reason: canaries.quarantine, owner: canaries.quarantineOwner, days: 7 }));

  const folder = await newFolder("ac5");
  const result = ok(await alice.api("PUT", share(pid), { path: folder }));
  assert.equal(result.lastSync.ok, true);
  await mkCase(alice, pid, "AC5-02"); // a later save goes through the same writer
  assert.deepEqual((await readdir(folder)).sort(), ["cases", "requirements", "test-bench.json"]);
  const files = [...(await snapshot(folder)).keys()];
  assert.ok(files.length >= 4);
  for (const file of files) {
    const text = await readFile(join(folder, file), "utf8");
    for (const [name, value] of Object.entries(canaries)) {
      assert.ok(!text.includes(value), `${name} found in ${file}`);
      assert.ok(!file.includes(value), `${name} found in the name of ${file}`);
    }
    assert.ok(!/"(secrets?|tracker|token|runs?|results?|cycles?|defects?|quarantine|auditLog|source)"/i.test(text), "no such key in " + file);
  }
});

test("AC6: a hosted instance answers 404 on every share route and the folder stays untouched", async () => {
  const hosted = await install("hosted", { hosted: true });
  const pid = ok(await hosted.api("POST", "/api/v1/projects", { name: "Hosted shop" }), 201).id as string;
  const item = ok(await hosted.api("POST", P(pid) + "/cases", { key: "H-01", ...CONTENT }), 201);
  assert.equal(item.updatedBy, "", "no tester name on a hosted instance");
  ok(await hosted.api("PATCH", `/api/v1/cases/${item.id}`, { title: "Changed" }));
  for (const version of await versionsOf(hosted, item.id)) assert.equal(version.author, "");

  const folder = await newFolder("hosted");
  await projectFile(folder, "Hosted folder");
  await putTeammate(folder, teammateCase({ id: randomUUID(), key: "H-02" }));
  const before = await snapshot(folder);
  const projectsBefore = ok(await hosted.api("GET", "/api/v1/projects")).length;
  const routes: Array<[string, string, unknown]> = [
    ["GET", "/api/v1/tester", undefined],
    ["PUT", "/api/v1/tester", { name: "Mallory" }],
    ["PUT", "/api/v1/tester", { name: "" }],
    ["GET", share(pid), undefined],
    ["PUT", share(pid), { path: folder }],
    ["PUT", share(pid), { path: join(base, "nowhere") }],
    ["PUT", share(pid), {}],
    ["DELETE", share(pid), undefined],
    ["POST", share(pid) + "/sync", {}],
    ["POST", share(pid) + "/resolve", { shareId: randomUUID(), choice: "mine" }],
    ["POST", "/api/v1/share/join", { path: folder }],
    ["POST", "/api/v1/share/join", {}],
  ];
  for (const [method, path, body] of routes) {
    const reply = await hosted.api(method, path, body);
    assert.deepEqual([reply.status, reply.body], [404, { error: "not-found" }], method + " " + path);
  }
  assert.deepEqual(await snapshot(folder), before, "no file written");
  assert.equal(ok(await hosted.api("GET", "/api/v1/projects")).length, projectsBefore, "join created no project");
  assert.deepEqual((await listCases(hosted, pid)).map((c) => c.key), ["H-01"], "no file was read");
});

test("AC6: a local project without a folder writes nothing on a case save, and nothing after sharing stopped", async () => {
  const pid = await project(alice, "ac6local");
  const watched = await newFolder("ac6-unused");
  const first = await mkCase(alice, pid, "AC6-01");
  ok(await alice.api("PATCH", `/api/v1/cases/${first.id}`, { title: "Edited" }));
  ok(await alice.api("DELETE", `/api/v1/cases/${first.id}`), 204);
  assert.deepEqual(await readdir(watched), []);
  assert.equal((await status(alice, pid)).folder, null);
  assert.equal((await status(alice, pid)).lastSync, null);

  const folder = await newFolder("ac6-stopped");
  ok(await alice.api("PUT", share(pid), { path: folder }));
  await mkCase(alice, pid, "AC6-02");
  const before = await snapshot(folder);
  assert.equal((await alice.api("DELETE", share(pid))).status, 204);
  assert.equal((await alice.api("DELETE", share(pid))).status, 204, "stopping twice is fine");
  assert.deepEqual(await status(alice, pid), { folder: null, lastSync: null, running: false, items: [] });
  const later = await mkCase(alice, pid, "AC6-03");
  ok(await alice.api("PATCH", `/api/v1/cases/${later.id}`, { title: "Edited again" }));
  assert.deepEqual(await snapshot(folder), before, "stopping never touches files and later saves write none");
  assert.equal((await alice.api("POST", share(pid) + "/sync", {})).body.error, "share-folder-not-set");
  assert.equal((await alice.api("GET", share(randomUUID()))).status, 404);
});

// ---------------------------------------------------------------- what a file holds

test("AC7: a case file holds every field, the stable ID, the last author and time, and the history with author per version", async () => {
  const pid = await project(alice, "ac7");
  ok(await alice.api("POST", P(pid) + "/requirements", { key: "FRD-7", title: "Seven" }), 201);
  const item = await mkCase(alice, pid, "AC7-01", { requirementKeys: ["FRD-7"] });
  ok(await alice.api("PATCH", `/api/v1/cases/${item.id}`, { title: "Second title", tags: ["smoke", "sso", "two"] }));
  const folder = await newFolder("ac7");
  ok(await alice.api("PUT", share(pid), { path: folder }));
  ok(await alice.api("PATCH", `/api/v1/cases/${item.id}`, { priority: "low" }));
  const { name, json } = (await caseFile(folder, "AC7-01"))!;
  assert.deepEqual(Object.keys(json), [
    "format", "id", "key", "title", "folder", "category", "priority", "owner", "preconditions", "steps", "tags", "status", "requirementKeys", "updatedBy", "updatedAt", "history",
  ]);
  assert.equal(json.format, FORMAT_CASE);
  assert.equal(name, json.id + ".json");
  assert.match(json.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.deepEqual(
    { ...json, id: undefined, updatedAt: undefined, history: undefined },
    { ...CONTENT, format: FORMAT_CASE, id: undefined, key: "AC7-01", title: "Second title", priority: "low", tags: ["smoke", "sso", "two"], requirementKeys: ["FRD-7"], updatedBy: "Alice", updatedAt: undefined, history: undefined },
  );
  assert.ok(!Number.isNaN(Date.parse(json.updatedAt)));
  assert.equal(json.history.length, 3);
  for (const entry of json.history) {
    assert.deepEqual(Object.keys(entry), ["version", "at", "author", "data"]);
    assert.equal(entry.author, "Alice");
    assert.deepEqual(Object.keys(entry.data), ["key", "title", "folder", "category", "priority", "owner", "preconditions", "steps", "tags", "status", "requirementKeys"]);
  }
  assert.deepEqual(json.history.map((entry: any) => entry.version), [1, 2, 3]);
  assert.deepEqual(json.history.map((entry: any) => entry.at), [...json.history.map((entry: any) => entry.at)].sort());
  assert.equal(json.history[0].data.title, CONTENT.title);
  assert.equal(json.history[2].data.priority, "low");
  // Deterministic text: two-space indent, LF, trailing newline.
  const raw = await readFile(join(folder, "cases", name), "utf8");
  assert.equal(raw, JSON.stringify(json, null, 2) + "\n");
  assert.ok(!raw.includes("\r"));
  assert.equal((await alice.api("GET", `/api/v1/cases/${item.id}`)).body.updatedBy, "Alice");
});

test("AC8: a second sync without changes rewrites no file", async () => {
  const pid = await project(alice, "ac8");
  ok(await alice.api("POST", P(pid) + "/requirements", { key: "FRD-8", title: "Eight" }), 201);
  await mkCase(alice, pid, "AC8-01", { requirementKeys: ["FRD-8"] });
  await mkCase(alice, pid, "AC8-02");
  const folder = await newFolder("ac8");
  ok(await alice.api("PUT", share(pid), { path: folder }));
  // Move every modified time into the past: a rewrite would bring the present back.
  const old = new Date("2020-01-01T00:00:00Z");
  const files = [...(await snapshot(folder)).keys()];
  for (const file of files) await utimes(join(folder, file), old, old);
  const second = await sync(alice, pid);
  assert.equal(second.ok, true);
  assert.equal(second.written, 0);
  assert.equal(second.applied, 0);
  assert.equal(second.conflicts, 0);
  for (const [file, mtime] of await snapshot(folder)) assert.equal(mtime, old.getTime(), file + " was rewritten");
  assert.deepEqual([...(await snapshot(folder)).keys()].sort(), files.sort());
});

test("AC9: a database built at migration 10 keeps version numbers and history when it first syncs", async () => {
  assert.ok(MIGRATIONS.length >= 11, "migration 11 exists");
  const seeded: Record<string, { id: string; version: number }> = {};
  const old = await install("ac9", {
    seed: async (dataDir) => {
      const db = openDb(dataDir);
      const p = createProject(db, { name: "Old project" });
      const one = createCase(db, p.id, { key: "OLD-01", title: "First", steps: [{ action: "a", expected: "b" }] });
      updateCase(db, one.id, { title: "First v2" });
      updateCase(db, one.id, { title: "First v3" });
      const two = createCase(db, p.id, { key: "OLD-02", title: "Second" });
      seeded["OLD-01"] = { id: one.id, version: 3 };
      seeded["OLD-02"] = { id: two.id, version: 1 };
      for (const sql of [
        // TB-095: the repository setup table of the last step (it refers to repositories, nothing refers to it) goes first.
        "DROP TABLE IF EXISTS repository_setups",
        // TB-054a: the void trigger sits on environments, so it goes first, then the two tables (nothing refers to them).
        "DROP TRIGGER IF EXISTS environment_test_accounts_void", "DROP TABLE IF EXISTS environment_test_accounts", "DROP TABLE IF EXISTS project_ai_budgets",
        // TB-055b: the workbook link table (it refers to cases and to the source, nothing refers to it).
        "DROP TABLE IF EXISTS workbook_links",
        // TB-055a: the workbook source table (it refers to projects, nothing refers to it).
        "DROP TABLE IF EXISTS workbook_sources",
        // TB-080b: the accessibility matrix tables and the target column (nothing refers to them).
        "DROP TABLE IF EXISTS a11y_evidence", "DROP TABLE IF EXISTS a11y_results", "ALTER TABLE projects DROP COLUMN a11y_target",
        // TB-080a: the accessibility scan table (it refers to runs, nothing refers to it).
        "DROP TABLE IF EXISTS accessibility_scans",
        // TB-081: the findings tables (nothing refers to them).
        "DROP INDEX IF EXISTS finding_requirements_requirement", "DROP TABLE IF EXISTS finding_requirements", "DROP INDEX IF EXISTS finding_history_finding", "DROP TABLE IF EXISTS finding_history", "DROP TABLE IF EXISTS findings",
        // TB-083c: the run key table (nothing refers to it).
        "DROP INDEX IF EXISTS results_run_title", "DROP TABLE IF EXISTS run_keys",
        // TB-078: the schedule triggers sit on suites and environments, so they and their tables go first.
        "DROP TRIGGER IF EXISTS schedules_void_on_environment", "DROP TRIGGER IF EXISTS schedules_void_on_suite_environment",
        "DROP TABLE IF EXISTS schedule_occurrences", "DROP TABLE IF EXISTS schedules",
        // TB-082: the load scenario table (its indexes go with it) and the partial audit index.
        "DROP INDEX IF EXISTS audit_log_load_import",
        "DROP TABLE IF EXISTS load_scenarios",
        // TB-061b: the flow tables of the flow migration (indexes go with them); the mapping and requirement rows go before the flow.
        "DROP TABLE IF EXISTS case_flow_links",
        "DROP TABLE IF EXISTS flow_requirements",
        "DROP TABLE IF EXISTS flows",
        // TB-046: the notifications table (its index goes with it).
        "DROP TABLE IF EXISTS notifications",
        // TB-059b: the defect links of migration 29 (its column and index go with the artifacts table below).
        "DROP TABLE IF EXISTS artifact_defects",
        // TB-077: the run metrics table of migration 28 (its index goes with it).
        "DROP TABLE IF EXISTS run_metrics",
        // TB-075c: the decision table of migration 27.
        "DROP TABLE IF EXISTS plan_decisions",
        // TB-075: the baseline tables and the revision column of migration 26 (the items refer to the header, so they go first).
        "DROP TABLE IF EXISTS plan_baseline_items", "DROP TABLE IF EXISTS plan_baselines", "ALTER TABLE plans DROP COLUMN revision_of",
        // TB-075: the plan columns of migration 25.
        ...["scope", "environment_id", "environment_name", "start_date", "end_date", "exit_rule_version", "edit_count"].map((name) => `ALTER TABLE plans DROP COLUMN ${name}`),
        // TB-073: the gate rule and override tables of migration 24 (their triggers go with them).
        "DROP TABLE IF EXISTS gate_overrides", "DROP TABLE IF EXISTS gate_rules",
        // TB-072: the audit guards, index and columns and the history columns of migration 23, before any table or column they sit on.
        "DROP TRIGGER IF EXISTS audit_log_no_update", "DROP TRIGGER IF EXISTS audit_log_no_delete", "DROP TRIGGER IF EXISTS cycle_item_history_no_update", "DROP INDEX IF EXISTS audit_log_project",
        ...["actor_kind", "actor_id", "actor_name", "project_id"].map((name) => `ALTER TABLE audit_log DROP COLUMN ${name}`),
        ...["note", "defect_key", "step_results", "revision"].map((name) => `ALTER TABLE cycle_item_history DROP COLUMN ${name}`),
        "DROP TABLE IF EXISTS repository_clones", "DROP TABLE IF EXISTS share_state", "DROP TABLE IF EXISTS share_folders", "DROP INDEX IF EXISTS cases_share",
        "ALTER TABLE cases DROP COLUMN share_id", "ALTER TABLE cases DROP COLUMN updated_by", "ALTER TABLE case_versions DROP COLUMN author", "DROP TABLE IF EXISTS artifacts", "ALTER TABLE runs DROP COLUMN evidence",
        // TB-050: the seven template columns of migration 15.
        ...["objective", "test_data", "postconditions", "risk_keys", "execution_type", "estimate_minutes", "automation"].map((name) => `ALTER TABLE cases DROP COLUMN ${name}`),
        // TB-052: the environment, run and result columns of migration 16 (the index before its column).
        "DROP INDEX IF EXISTS results_case_key", "ALTER TABLE results DROP COLUMN steps", "ALTER TABLE results DROP COLUMN case_version", "ALTER TABLE results DROP COLUMN case_key",
        "ALTER TABLE runs DROP COLUMN record", "ALTER TABLE environments DROP COLUMN version_url", "ALTER TABLE environments DROP COLUMN production",
        // TB-051: the history table and the item columns of migration 17.
        "DROP TABLE IF EXISTS cycle_item_history", "ALTER TABLE cycle_items DROP COLUMN revision", "ALTER TABLE cycle_items DROP COLUMN executed_by_name", "ALTER TABLE cycle_items DROP COLUMN executed_by",
        // TB-058d: the version tables and requirement columns of migration 22 (the tables first, as they point at requirements and cases).
        "DROP TABLE IF EXISTS case_review_flags", "DROP TABLE IF EXISTS requirement_revisions", "ALTER TABLE requirements DROP COLUMN removed_at", "ALTER TABLE requirements DROP COLUMN document_version", "ALTER TABLE requirements DROP COLUMN section",
        // TB-058b: the case proposals of migration 21, before the requirement columns of migration 20.
        "DROP TABLE IF EXISTS case_proposals",
        // TB-058: the documents table and the requirement columns of migration 20 (the index goes first).
        "DROP INDEX requirements_document", "ALTER TABLE requirements DROP COLUMN body", "ALTER TABLE requirements DROP COLUMN anchor", "ALTER TABLE requirements DROP COLUMN document_id", "DROP TABLE documents",
        // TB-051d: the assignee column of migration 19; TB-053: the manual browser switch of migration 18.
        "ALTER TABLE cycle_items DROP COLUMN assignee_id",
        // TB-053: the manual browser switch of migration 18.
        "ALTER TABLE environments DROP COLUMN manual_browser",
      ])
        try {
          db.exec(sql);
        } catch {
          // already absent: the schema is older than migration 11
        }
      db.exec("PRAGMA user_version = 10");
      db.close();
    },
  });
  assert.equal((old.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
  await old.api("PUT", "/api/v1/tester", { name: "Eve" });
  const pid = ok(await old.api("GET", "/api/v1/projects"))[0].id as string;
  const folder = await newFolder("ac9");
  const result = ok(await old.api("PUT", share(pid), { path: folder }));
  assert.equal(result.lastSync.ok, true);
  const cases = await listCases(old, pid);
  assert.deepEqual(cases.map((c) => [c.key, c.version]), [["OLD-01", 3], ["OLD-02", 1]], "no new version");
  assert.deepEqual((await versionsOf(old, seeded["OLD-01"]!.id)).map((v) => v.version), [3, 2, 1]);
  assert.deepEqual((await versionsOf(old, seeded["OLD-02"]!.id)).map((v) => v.version), [1]);
  const file = (await caseFile(folder, "OLD-01"))!;
  assert.equal(file.json.id, seeded["OLD-01"]!.id, "the stable ID is the old case ID");
  assert.equal(file.json.history.length, 3);
  assert.deepEqual(file.json.history.map((entry: any) => entry.version), [1, 2, 3]);
  assert.equal((await caseFile(folder, "OLD-02"))!.json.id, seeded["OLD-02"]!.id);
});

// ---------------------------------------------------------------- pull

test("AC10: a teammate's new case file appears in the cases list with the teammate as last author", async () => {
  const { b, folder } = await pair("ac10");
  const id = randomUUID();
  await putTeammate(folder, teammateCase({ id, key: "NEW-01", title: "From Dana", updatedBy: "Dana" }));
  const result = await sync(bob, b);
  assert.equal(result.ok, true);
  assert.equal(result.applied, 1);
  assert.deepEqual([result.conflicts, result.skipped, result.attention], [0, [], []]);
  const item = await byKey(bob, b, "NEW-01");
  assert.equal(item.title, "From Dana");
  assert.equal(item.updatedBy, "Dana");
  assert.equal((await versionsOf(bob, item.id))[0].author, "Dana");
  assert.equal((await status(bob, b)).items.length, 0);
  assert.equal((await sync(bob, b)).applied, 0, "applied once");
});

test("AC11: a teammate's change arrives as a new version whose history entry names the teammate", async () => {
  const { a, b, folder } = await pair("ac11");
  const before = await byKey(bob, b, "P-01");
  ok(await alice.api("PATCH", `/api/v1/cases/${(await byKey(alice, a, "P-01")).id}`, { title: "Alice changed it", steps: [{ action: "New step", expected: "New result" }] }));
  assert.equal((await caseFile(folder, "P-01"))!.json.title, "Alice changed it");
  const result = await sync(bob, b);
  assert.equal(result.applied, 1);
  assert.equal(result.conflicts, 0);
  const item = await byKey(bob, b, "P-01");
  assert.equal(item.id, before.id);
  assert.equal(item.title, "Alice changed it");
  assert.deepEqual(item.steps, [{ number: 1, action: "New step", expected: "New result", data: "" }]); // TB-050: steps are read numbered, with data
  assert.equal(item.version, before.version + 1);
  assert.equal(item.updatedBy, "Alice");
  const versions = await versionsOf(bob, item.id);
  assert.equal(versions.length, 2);
  assert.deepEqual([versions[0].title, versions[0].author], ["Alice changed it", "Alice"]);
  assert.ok(!Number.isNaN(Date.parse(versions[0].createdAt)));
  assert.equal(versions[1].title, "Original P-01");
});

test("AC12: a file with an invalid field is skipped with the cases API's field and code; the other files are applied", async () => {
  const { b, folder } = await pair("ac12");
  const bad: Array<[string, Record<string, unknown>]> = [
    ["empty title", { title: "" }],
    ["title too long", { title: "x".repeat(301) }],
    ["unknown category", { category: "nonsense" }],
    ["unknown priority", { priority: "urgent" }],
    ["101 steps", { steps: Array.from({ length: 101 }, () => ({ action: "a", expected: "b" })) }],
    ["key not matching the rule", { key: "not a key" }],
    ["unknown requirement", { requirementKeys: ["NOPE-9"] }],
  ];
  const expected = new Map<string, { field: string; error: string }>();
  for (const [label, patch] of bad) {
    // What POST cases says about the same input.
    const api = await bob.api("POST", P(b) + "/cases", { ...CONTENT, key: "API-" + (expected.size + 1).toString().padStart(2, "0"), ...patch });
    assert.equal(api.status, 400, label);
    const id = randomUUID();
    await putTeammate(folder, teammateCase({ id, key: "BAD-" + (expected.size + 1).toString().padStart(2, "0"), ...CONTENT, ...patch }));
    expected.set(`cases/${id}.json`, { field: api.body.field, error: api.body.error });
  }
  const good = randomUUID();
  await putTeammate(folder, teammateCase({ id: good, key: "GOOD-01", title: "Fine" }));
  const result = await sync(bob, b);
  assert.equal(result.ok, true);
  assert.equal(result.applied, 1);
  assert.equal(result.skipped.length, bad.length);
  for (const [file, want] of expected) {
    const got = result.skipped.find((entry: any) => entry.file === file);
    assert.deepEqual(got && { field: got.field, error: got.error }, want, file);
  }
  assert.deepEqual((await listCases(bob, b)).map((c) => c.key).sort(), ["GOOD-01", "P-01"]);
  assert.deepEqual(result.attention, []);
});

test("AC13: invalid JSON, git conflict markers and a conflicted copy are listed with their file names and not imported", async () => {
  const { b, folder } = await pair("ac13");
  const broken = randomUUID();
  const marked = randomUUID();
  const copy = randomUUID();
  await writeFile(join(folder, "cases", broken + ".json"), '{ "format": "test-bench.case.v1", ');
  const live = teammateCase({ id: marked, key: "MARK-01" });
  await writeFile(join(folder, "cases", marked + ".json"), `<<<<<<< HEAD\n${JSON.stringify(live, null, 2)}\n=======\n${JSON.stringify(live, null, 2)}\n>>>>>>> branch\n`);
  await putTeammate(folder, teammateCase({ id: copy, key: "COPY-01" }), `${copy}-LAPTOP.json`);
  const good = randomUUID();
  await putTeammate(folder, teammateCase({ id: good, key: "GOOD-02" }));
  const result = await sync(bob, b);
  assert.equal(result.ok, true);
  assert.equal(result.applied, 1);
  const attention = Object.fromEntries(result.attention.map((entry: any) => [entry.file, entry.reason]));
  assert.deepEqual(attention, {
    [`cases/${broken}.json`]: "invalid-json",
    [`cases/${marked}.json`]: "conflict-markers",
    [`cases/${copy}-LAPTOP.json`]: "conflicted-copy",
  });
  assert.deepEqual((await listCases(bob, b)).map((c) => c.key).sort(), ["GOOD-02", "P-01"]);
  assert.deepEqual(result.skipped, []);
  // Fixed files are picked up by the next sync.
  await writeAtomic(join(folder, "cases", broken + ".json"), teammateCase({ id: broken, key: "FIXED-01" }));
  const next = await sync(bob, b);
  assert.equal(next.applied, 1);
  assert.equal(next.attention.length, 2);
  assert.ok((await byKey(bob, b, "FIXED-01")));
});

test("AC13: unknown files, a wrong format, a mismatched ID, a large file are listed; dot files, other types and links are ignored", async () => {
  const { b, folder } = await pair("ac13b");
  await writeAtomic(join(folder, "cases", "notes.json"), { hello: "world" });
  const wrongFormat = randomUUID();
  await writeAtomic(join(folder, "cases", wrongFormat + ".json"), { ...teammateCase({ id: wrongFormat, key: "WF-01" }), format: "other.v1" });
  const mismatched = randomUUID();
  await writeAtomic(join(folder, "cases", mismatched + ".json"), teammateCase({ id: randomUUID(), key: "MM-01" }));
  const huge = randomUUID();
  await writeFile(join(folder, "cases", huge + ".json"), Buffer.alloc(8 * 1024 * 1024 + 1, 0x20));
  await writeAtomic(join(folder, "cases", ".hidden.json"), teammateCase({ id: randomUUID(), key: "HID-01" }));
  await writeFile(join(folder, "cases", "readme.txt"), "ignored");
  const target = randomUUID();
  await putTeammate(folder, teammateCase({ id: target, key: "LINK-01" }), "target-" + target + ".tmp");
  await symlink(join(folder, "cases", "target-" + target + ".tmp"), join(folder, "cases", randomUUID() + ".json")).catch(() => undefined);
  const result = await sync(bob, b);
  const attention = Object.fromEntries(result.attention.map((entry: any) => [entry.file, entry.reason]));
  assert.equal(attention["cases/notes.json"], "unknown-file");
  assert.equal(attention[`cases/${wrongFormat}.json`], "unknown-file");
  assert.equal(attention[`cases/${mismatched}.json`], "unknown-file");
  assert.equal(attention[`cases/${huge}.json`], "too-large");
  assert.ok(!Object.keys(attention).some((file) => file.includes(".hidden") || file.endsWith(".txt") || file.endsWith(".tmp")), JSON.stringify(attention));
  assert.deepEqual((await listCases(bob, b)).map((c) => c.key), ["P-01"], "nothing from these files was imported, links included");
});

// ---------------------------------------------------------------- conflicts

/** Alice and Bob both change the case since the last sync; Bob syncs and sees the conflict. */
async function conflict(tag: string) {
  const world = await pair(tag);
  const aliceCase = await byKey(alice, world.a, "P-01");
  const bobCase = await byKey(bob, world.b, "P-01");
  ok(await alice.api("PATCH", `/api/v1/cases/${aliceCase.id}`, { title: "Alice title" }));
  ok(await bob.api("PATCH", `/api/v1/cases/${bobCase.id}`, { title: "Bob title" }));
  const result = await sync(bob, world.b);
  return { ...world, aliceCase, bobCase, result };
}

test("AC14: the same case changed on both sides is a conflict; neither side is overwritten and the count is reported", async () => {
  const { b, folder, bobCase, result } = await conflict("ac14");
  assert.equal(result.ok, true);
  assert.equal(result.conflicts, 1);
  assert.equal((await caseFile(folder, "P-01"))!.json.title, "Alice title", "the folder keeps the teammate's content");
  const local = await byKey(bob, b, "P-01");
  assert.equal(local.title, "Bob title", "the local case keeps the tester's content");
  assert.equal(local.id, bobCase.id);
  const items = (await status(bob, b)).items;
  assert.equal(items.length, 1);
  assert.deepEqual([items[0].caseId, items[0].key, items[0].state, items[0].reason, items[0].by], [bobCase.id, "P-01", "conflict", "changed-both", "Alice"]);
  assert.match(items[0].shareId, /^[0-9a-f-]{36}$/);
  assert.ok(!Number.isNaN(Date.parse(items[0].at)));
  assert.equal((await status(bob, b)).lastSync.conflicts, 1);
  assert.equal((await sync(bob, b)).conflicts, 1, "still a conflict on the next sync");
  assert.equal((await byKey(bob, b, "P-01")).title, "Bob title");
});

test("AC15: keep mine writes the local content to the folder and keeps the teammate's version in history with their name", async () => {
  const { a, b, folder } = await conflict("ac15");
  const item = (await status(bob, b)).items[0];
  const resolved = ok(await resolve(bob, b, { shareId: item.shareId, choice: "mine" }));
  assert.deepEqual(resolved.items, []);
  const file = (await caseFile(folder, "P-01"))!.json;
  assert.equal(file.title, "Bob title");
  assert.equal(file.updatedBy, "Bob");
  const local = await byKey(bob, b, "P-01");
  const versions = await versionsOf(bob, local.id);
  assert.ok(versions.some((v) => v.title === "Alice title" && v.author === "Alice"), "the teammate's version is readable with their name");
  assert.deepEqual([versions[0].title, versions[0].author], ["Bob title", "Bob"], "then a new local version");
  const dates = versions.map((v) => v.createdAt);
  assert.deepEqual(dates, [...dates].sort().reverse(), "ordered by time, newest first");
  assert.ok(file.history.some((entry: any) => entry.author === "Alice" && entry.data.title === "Alice title"));
  assert.equal((await sync(bob, b)).conflicts, 0);
  // The teammate takes Bob's content on the next sync, without a conflict.
  const theirs = await sync(alice, a);
  assert.equal(theirs.conflicts, 0);
  assert.equal((await byKey(alice, a, "P-01")).title, "Bob title");
  assert.ok((await versionsOf(alice, (await byKey(alice, a, "P-01")).id)).some((v) => v.author === "Bob" && v.title === "Bob title"));
});

test("AC16: take theirs gives the local case the folder content and keeps the tester's version in history with their name", async () => {
  const { b, folder } = await conflict("ac16");
  const item = (await status(bob, b)).items[0];
  const resolved = ok(await resolve(bob, b, { shareId: item.shareId, choice: "theirs" }));
  assert.deepEqual(resolved.items, []);
  const local = await byKey(bob, b, "P-01");
  assert.equal(local.title, "Alice title");
  assert.equal(local.updatedBy, "Alice");
  const versions = await versionsOf(bob, local.id);
  assert.equal(versions[0].title, "Alice title");
  assert.ok(versions.some((v) => v.title === "Bob title" && v.author === "Bob"), "the tester's version stays readable with the tester's name");
  assert.equal((await caseFile(folder, "P-01"))!.json.title, "Alice title", "the folder file is not changed");
  const next = await sync(bob, b);
  assert.deepEqual([next.conflicts, next.applied], [0, 0]);
});

test("AC14: resolve refuses a choice that does not fit, an unknown item and a missing folder", async () => {
  const { a, b, folder } = await conflict("ac14r");
  const item = (await status(bob, b)).items[0];
  for (const body of [{ shareId: item.shareId, choice: "rename", key: "RN-01" }, { shareId: item.shareId, choice: "nonsense" }]) {
    const reply = await resolve(bob, b, body);
    assert.deepEqual([reply.status, reply.body.error, reply.body.field], [400, "invalid", "choice"], JSON.stringify(body));
  }
  assert.equal((await resolve(bob, b, { shareId: randomUUID(), choice: "mine" })).status, 404);
  assert.equal((await status(bob, b)).items.length, 1, "nothing changed");
  // Folder unreachable: nothing changes and the conflict stays.
  await rename(folder, folder + "-away");
  const reply = await resolve(bob, b, { shareId: item.shareId, choice: "mine" });
  assert.deepEqual([reply.status, reply.body.error, reply.body.field], [400, "share-folder-unavailable", "path"]);
  await rename(folder + "-away", folder);
  assert.equal((await byKey(bob, b, "P-01")).title, "Bob title");
  assert.equal((await status(bob, b)).items.length, 1);
  const none = await project(bob, "no-folder");
  assert.equal((await resolve(bob, none, { shareId: item.shareId, choice: "mine" })).body.error, "share-folder-not-set");
  void a;
});

test("AC17: two different cases with the same key are both kept; the incoming one is key-clash until its key is changed", async () => {
  const { a, folder } = await pair("ac17", ["KC-01"]);
  const incoming = randomUUID();
  await putTeammate(folder, teammateCase({ id: incoming, key: "KC-01", title: "Bob's other case", steps: [{ action: "Other", expected: "Other" }], updatedBy: "Bob" }));
  const result = await sync(alice, a);
  assert.equal(result.ok, true);
  const mine = await listCases(alice, a);
  assert.deepEqual(mine.map((c) => [c.key, c.title]), [["KC-01", "Original KC-01"]], "the local case is untouched and the incoming one is not stored yet");
  const items = (await status(alice, a)).items;
  assert.deepEqual(items.map((i: any) => [i.shareId, i.caseId, i.key, i.state, i.reason, i.by]), [[incoming, null, "KC-01", "key-clash", null, "Bob"]]);
  await sync(alice, a);
  assert.deepEqual((await status(alice, a)).items.map((i: any) => i.state), ["key-clash"], "the next sync keeps it waiting");

  for (const [key, code] of [["KC-01", "taken"], ["not a key", "invalid-case-key"], ["", "required"]] as const) {
    const reply = await resolve(alice, a, { shareId: incoming, choice: "rename", key });
    assert.deepEqual([reply.status, reply.body.error, reply.body.field], [400, code, "key"], JSON.stringify(key));
  }
  const missing = await resolve(alice, a, { shareId: incoming, choice: "rename" });
  assert.deepEqual([missing.status, missing.body.field], [400, "key"]);
  const renamed = ok(await resolve(alice, a, { shareId: incoming, choice: "rename", key: "KC-02" }));
  assert.deepEqual(renamed.items, []);
  const both = await listCases(alice, a);
  assert.deepEqual(both.map((c) => [c.key, c.title]), [["KC-01", "Original KC-01"], ["KC-02", "Bob's other case"]]);
  const normal = both.find((c) => c.key === "KC-02");
  const versions = await versionsOf(alice, normal.id);
  assert.ok(versions.some((v) => v.author === "Bob"), "the incoming history keeps its author");
  assert.equal(versions[0].key, "KC-02", "plus a version with the new key");
  const file = await readJson(join(folder, "cases", incoming + ".json"));
  assert.equal(file.key, "KC-02", "the file takes the new key");
  assert.equal((await sync(alice, a)).conflicts, 0);
  assert.equal((await caseFile(folder, "KC-01"))!.json.title, "Original KC-01");
});

test("AC18: a key change reaches a teammate as the same case under the new key, with its history", async () => {
  const { a, b } = await pair("ac18", ["REN-01"]);
  const before = await byKey(bob, b, "REN-01");
  ok(await alice.api("PATCH", `/api/v1/cases/${(await byKey(alice, a, "REN-01")).id}`, { key: "REN-02" }));
  const result = await sync(bob, b);
  assert.equal(result.applied, 1);
  assert.equal(result.conflicts, 0);
  const cases = await listCases(bob, b);
  assert.deepEqual(cases.map((c) => c.key), ["REN-02"], "no duplicate, no delete plus create");
  assert.equal(cases[0].id, before.id);
  const versions = await versionsOf(bob, before.id);
  assert.equal(versions.length, 2);
  assert.deepEqual(versions.map((v) => v.key), ["REN-02", "REN-01"]);
});

test("AC19: the same text saved by two testers is no conflict and no new version", async () => {
  const { a, b } = await pair("ac19");
  const mine = await byKey(alice, a, "P-01");
  const theirs = await byKey(bob, b, "P-01");
  ok(await alice.api("PATCH", `/api/v1/cases/${mine.id}`, { title: "Same text", tags: ["x"] }));
  ok(await bob.api("PATCH", `/api/v1/cases/${theirs.id}`, { title: "Same text", tags: ["x"] }));
  const result = await sync(bob, b);
  assert.equal(result.conflicts, 0);
  assert.deepEqual((await status(bob, b)).items, []);
  const local = await byKey(bob, b, "P-01");
  assert.equal(local.version, 2, "only the tester's own save made a version");
  assert.equal((await versionsOf(bob, local.id)).length, 2);
  const back = await sync(alice, a);
  assert.deepEqual([back.conflicts, (await byKey(alice, a, "P-01")).version], [0, 2]);
});

// ---------------------------------------------------------------- deletes

test("AC20: a case the tester deleted, unchanged by teammates, is gone from the teammate's list after sync", async () => {
  const { a, b, folder } = await pair("ac20", ["DEL-01", "DEL-02"]);
  const gone = await byKey(alice, a, "DEL-01");
  ok(await alice.api("DELETE", `/api/v1/cases/${gone.id}`), 204);
  const tomb = (await caseFile(folder, "DEL-01"))!.json;
  assert.deepEqual(Object.keys(tomb), ["format", "id", "key", "deleted", "updatedBy", "updatedAt"]);
  assert.deepEqual({ ...tomb, id: undefined, updatedAt: undefined }, { format: FORMAT_CASE, id: undefined, key: "DEL-01", deleted: true, updatedBy: "Alice", updatedAt: undefined });
  const result = await sync(bob, b);
  assert.equal(result.applied, 1);
  assert.equal(result.conflicts, 0);
  assert.deepEqual((await listCases(bob, b)).map((c) => c.key), ["DEL-02"]);
  assert.equal((await sync(bob, b)).applied, 0);
  assert.equal((await caseFile(folder, "DEL-01"))!.json.deleted, true, "the tombstone stays");
});

test("AC20: a deleted requirement is a tombstone and is removed on the teammate's install", async () => {
  const { a, b, folder } = await pair("ac20r");
  const requirement = ok(await alice.api("POST", P(a) + "/requirements", { key: "REQ-D", title: "To delete" }), 201);
  await sync(alice, a);
  assert.equal((await sync(bob, b)).applied, 1);
  assert.deepEqual(ok(await bob.api("GET", P(b) + "/requirements")).map((r: any) => r.key), ["REQ-D"]);
  ok(await alice.api("DELETE", `/api/v1/requirements/${requirement.id}`), 204);
  await sync(alice, a);
  const tomb = await readJson(join(folder, "requirements", requirementName("REQ-D")));
  assert.deepEqual({ ...tomb, updatedAt: undefined }, { format: FORMAT_REQUIREMENT, key: "REQ-D", deleted: true, updatedBy: "Alice", updatedAt: undefined });
  await sync(bob, b);
  assert.deepEqual(ok(await bob.api("GET", P(b) + "/requirements")), []);
});

test("AC21: a case a teammate deleted and the tester edited is a conflict; keeping it writes the case back, taking theirs deletes it", async () => {
  for (const choice of ["mine", "theirs"] as const) {
    const { a, b, folder } = await pair("ac21" + choice);
    const bobCase = await byKey(bob, b, "P-01");
    ok(await bob.api("DELETE", `/api/v1/cases/${bobCase.id}`), 204);
    assert.equal((await caseFile(folder, "P-01"))!.json.deleted, true);
    const aliceCase = await byKey(alice, a, "P-01");
    ok(await alice.api("PATCH", `/api/v1/cases/${aliceCase.id}`, { title: "Edited by Alice" }));
    const result = await sync(alice, a);
    assert.equal(result.conflicts, 1);
    const items = (await status(alice, a)).items;
    assert.deepEqual(items.map((i: any) => [i.key, i.state, i.reason, i.by, i.caseId]), [["P-01", "conflict", "deleted-remote", "Bob", aliceCase.id]]);
    assert.equal((await byKey(alice, a, "P-01")).title, "Edited by Alice", "not deleted before the choice");
    const bad = await resolve(alice, a, { shareId: items[0].shareId, choice: "rename", key: "X-01" });
    assert.equal(bad.status, 400);
    ok(await resolve(alice, a, { shareId: items[0].shareId, choice }));
    assert.deepEqual((await status(alice, a)).items, []);
    if (choice === "mine") {
      assert.equal((await byKey(alice, a, "P-01")).title, "Edited by Alice");
      const file = (await caseFile(folder, "P-01"))!.json;
      assert.equal(file.deleted, undefined, "the case is written back");
      assert.equal(file.title, "Edited by Alice");
    } else {
      assert.equal(await byKey(alice, a, "P-01"), undefined);
      assert.equal((await caseFile(folder, "P-01"))!.json.deleted, true);
    }
  }
});

test("AC22: a case a teammate deleted that has manual results here is kept and reported as has-results", async () => {
  const { a, b, folder } = await pair("ac22", ["RES-01", "RES-02"]);
  const mine = await byKey(alice, a, "RES-01");
  const cycle = ok(await alice.api("POST", P(a) + "/cycles", { name: "Sprint", caseIds: [mine.id] }), 201);
  ok(await alice.api("POST", `/api/v1/cycles/${cycle.id}/results`, { results: [{ caseId: mine.id, status: "passed", note: "worked" }] }));
  ok(await bob.api("DELETE", `/api/v1/cases/${(await byKey(bob, b, "RES-01")).id}`), 204);
  ok(await bob.api("DELETE", `/api/v1/cases/${(await byKey(bob, b, "RES-02")).id}`), 204);
  const result = await sync(alice, a);
  assert.equal(result.ok, true);
  assert.deepEqual((await listCases(alice, a)).map((c) => c.key), ["RES-01"], "the case without results is deleted, the one with results stays");
  const items = (await status(alice, a)).items;
  assert.deepEqual(items.map((i: any) => [i.key, i.caseId, i.state, i.reason, i.by]), [["RES-01", mine.id, "kept", "has-results", "Bob"]]);
  const items2 = ok(await alice.api("GET", `/api/v1/cycles/${cycle.id}`)).items;
  assert.equal(items2.length, 1);
  assert.equal(items2[0].status, "passed", "the result is still there");
  assert.equal((await sync(alice, a)).ok, true);
  assert.equal((await status(alice, a)).items[0]?.reason, "has-results", "still reported on the next sync");
  assert.equal((await byKey(alice, a, "RES-01")).id, mine.id);
  assert.equal((await caseFile(folder, "RES-01"))!.json.deleted, true, "the folder is not changed by keeping it");
});

/** Alice freezes a baseline of the given cases in her project (local mode, through the API). */
async function freezeBaseline(i: Install, projectId: string, keys: string[]) {
  const plan = ok(await i.api("POST", P(projectId) + "/plans", { name: "Release " + counter++, scope: { caseKeys: keys, folders: [] } }), 201);
  ok(await i.api("POST", `/api/v1/plans/${plan.id}/baseline`, {}), 201);
  return plan;
}

test("TB-075b AC24b: a case a teammate deleted that sits in a frozen baseline here is kept and reported as in-baseline; the baseline row stays", async () => {
  const { a, b, folder } = await pair("ac24b", ["BASE-01", "BASE-02"]);
  const mine = await byKey(alice, a, "BASE-01");
  const plan = await freezeBaseline(alice, a, ["BASE-01"]);
  ok(await bob.api("DELETE", `/api/v1/cases/${(await byKey(bob, b, "BASE-01")).id}`), 204);
  ok(await bob.api("DELETE", `/api/v1/cases/${(await byKey(bob, b, "BASE-02")).id}`), 204);
  const result = await sync(alice, a);
  assert.equal(result.ok, true);
  assert.deepEqual((await listCases(alice, a)).map((c) => c.key), ["BASE-01"], "the case outside the baseline is deleted, the one in it stays");
  const items = (await status(alice, a)).items;
  assert.deepEqual(items.map((i: any) => [i.key, i.caseId, i.state, i.reason, i.by]), [["BASE-01", mine.id, "kept", "in-baseline", "Bob"]]);
  const baseline = ok(await alice.api("GET", `/api/v1/plans/${plan.id}/baseline`));
  assert.deepEqual([baseline.frozen, baseline.count, baseline.items.map((item: any) => [item.key, item.frozenVersion])], [true, 1, [["BASE-01", 1]]], "the baseline is untouched");
  assert.equal((await sync(alice, a)).ok, true);
  assert.equal((await status(alice, a)).items[0]?.reason, "in-baseline", "still reported on the next sync");
  assert.equal((await caseFile(folder, "BASE-01"))!.json.deleted, true, "the folder is not changed by keeping it");
  // The baseline is named before a cycle: a case in both reports in-baseline.
  const both = await mkCase(alice, a, "BASE-03");
  const plan2 = await freezeBaseline(alice, a, ["BASE-03"]);
  ok(await alice.api("POST", P(a) + "/cycles", { name: "Holds it", caseIds: [both.id], planId: plan2.id }), 201);
  await sync(alice, a);
  ok(await bob.api("POST", share(b) + "/sync", {}));
  ok(await bob.api("DELETE", `/api/v1/cases/${(await byKey(bob, b, "BASE-03")).id}`), 204);
  await sync(alice, a);
  assert.deepEqual((await status(alice, a)).items.filter((i: any) => i.key === "BASE-03").map((i: any) => [i.state, i.reason]), [["kept", "in-baseline"]]);
});

test("TB-075b AC24b: take theirs on a case a teammate deleted and the tester edited is refused with case-in-baseline when a baseline holds it; the case stays", async () => {
  const { a, b } = await pair("ac24bres");
  const bobCase = await byKey(bob, b, "P-01");
  ok(await bob.api("DELETE", `/api/v1/cases/${bobCase.id}`), 204);
  const aliceCase = await byKey(alice, a, "P-01");
  await freezeBaseline(alice, a, ["P-01"]);
  ok(await alice.api("PATCH", `/api/v1/cases/${aliceCase.id}`, { title: "Edited by Alice" }));
  const result = await sync(alice, a);
  assert.equal(result.conflicts, 1);
  const item = (await status(alice, a)).items[0];
  assert.deepEqual([item.key, item.state, item.reason], ["P-01", "conflict", "deleted-remote"]);
  const reply = await resolve(alice, a, { shareId: item.shareId, choice: "theirs" });
  assert.deepEqual([reply.status, reply.body], [409, { error: "case-in-baseline" }]);
  assert.equal((await byKey(alice, a, "P-01")).title, "Edited by Alice", "the case stays");
  assert.equal((await status(alice, a)).items.length, 1, "the conflict is still open");
});

// ---------------------------------------------------------------- when sync runs

test("AC23: the project's last sync carries time, written, applied and conflicts; a server start syncs by itself", async () => {
  const pid = await project(alice, "ac23");
  await mkCase(alice, pid, "AC23-01");
  const folder = await newFolder("ac23");
  const first = (ok(await alice.api("PUT", share(pid), { path: folder })).lastSync);
  assert.deepEqual(Object.keys(first).sort().filter((key) => key !== "error"), ["applied", "at", "attention", "conflicts", "ok", "skipped", "written"]);
  assert.ok(first.written >= 1 && first.applied === 0 && first.conflicts === 0);
  const second = await sync(alice, pid);
  assert.deepEqual((await status(alice, pid)).lastSync, second, "the result is stored as lastSync");
  assert.ok(Date.parse(second.at) >= Date.parse(first.at));

  // A server start: its own data directory, a real server process, a teammate's file added while it was stopped.
  const dataDir = await prepareDataDir(join(base, "restart-" + counter++, "data"));
  let run = await spawnServer(dataDir);
  try {
    ok(await call(run.target, "PUT", "/api/v1/tester", { name: "Frank" }));
    const local = ok(await call(run.target, "POST", "/api/v1/projects", { name: "Restart" }), 201).id as string;
    const shared = await newFolder("ac23-restart");
    ok(await call(run.target, "PUT", share(local), { path: shared }));
    const stamp = (await call(run.target, "GET", share(local))).body.lastSync.at as string;
    await run.stop();
    await putTeammate(shared, teammateCase({ id: randomUUID(), key: "START-01", title: "Added while stopped", updatedBy: "Gina" }));
    run = await spawnServer(dataDir);
    const synced = await until(async () => {
      const reply = (await call(run.target, "GET", share(local))).body;
      return reply.lastSync.at !== stamp && reply;
    }, "the start-up sync");
    assert.equal(synced.lastSync.ok, true);
    assert.equal(synced.lastSync.applied, 1);
    const cases = ok(await call(run.target, "GET", P(local) + "/cases"));
    assert.deepEqual(cases.map((c: any) => [c.key, c.updatedBy]), [["START-01", "Gina"]]);
  } finally {
    await run.stop().catch(() => undefined);
  }
});

test("AC24: the case file is written before a save returns success", async () => {
  const { a, folder } = await pair("ac24");
  const created = await mkCase(alice, a, "SAVE-01");
  assert.equal((await caseFile(folder, "SAVE-01"))?.json.title, CONTENT.title, "create");
  ok(await alice.api("PATCH", `/api/v1/cases/${created.id}`, { title: "Saved now" }));
  assert.equal((await caseFile(folder, "SAVE-01"))?.json.title, "Saved now", "update");
  assert.equal((await caseFile(folder, "SAVE-01"))?.json.history.length, 2);
  assert.equal((await caseFile(folder, "P-01"))?.json.title, "Original P-01", "only that case is written");
  ok(await alice.api("DELETE", `/api/v1/cases/${created.id}`), 204);
  assert.equal((await caseFile(folder, "SAVE-01"))?.json.deleted, true, "delete");
  assert.deepEqual((await status(alice, a)).items, []);
});

test("AC25: with the folder unreachable a save succeeds locally, the case is pending, and the next sync writes it", async () => {
  const { a, folder } = await pair("ac25", ["P-01", "P-02"]);
  const mine = await byKey(alice, a, "P-01");
  const doomed = await byKey(alice, a, "P-02");
  await rename(folder, folder + "-away");
  let created: any;
  try {
    const patched = ok(await alice.api("PATCH", `/api/v1/cases/${mine.id}`, { title: "Offline edit" }));
    assert.equal(patched.title, "Offline edit");
    created = await mkCase(alice, a, "OFF-01");
    assert.equal((await byKey(alice, a, "P-01")).title, "Offline edit");
    ok(await alice.api("DELETE", `/api/v1/cases/${doomed.id}`), 204);
    const items = (await status(alice, a)).items as any[];
    const byCase = (key: string) => items.find((i) => i.key === key);
    for (const [key, id] of [["P-01", mine.id], ["OFF-01", created.id]] as const)
      assert.deepEqual([byCase(key)?.state, byCase(key)?.reason, byCase(key)?.by, byCase(key)?.at, byCase(key)?.caseId], ["pending", null, null, null, id], key);
  } finally {
    await rename(folder + "-away", folder);
  }
  const result = await sync(alice, a);
  assert.equal(result.ok, true);
  assert.ok(result.written >= 3, "the edit, the new case and the tombstone: " + result.written);
  assert.equal((await caseFile(folder, "P-01"))!.json.title, "Offline edit");
  assert.equal((await caseFile(folder, "OFF-01"))!.json.id !== undefined, true);
  assert.equal((await caseFile(folder, "P-02"))!.json.deleted, true);
  assert.deepEqual((await status(alice, a)).items, []);
});

test("AC26: an unreachable folder at the first sync gives ok:false and changes no local data; a server start reports it too", async () => {
  const { a, b, folder } = await pair("ac26");
  const before = await listCases(bob, b);
  await rename(folder, folder + "-away");
  try {
    const reply = await bob.api("POST", share(b) + "/sync", {});
    assert.equal(reply.status, 200);
    assert.equal(reply.body.ok, false);
    assert.equal(reply.body.error, "share-folder-unavailable");
    assert.deepEqual([reply.body.written, reply.body.applied], [0, 0]);
    assert.deepEqual(await listCases(bob, b), before);
    assert.equal((await status(bob, b)).lastSync.ok, false);
    assert.equal((await status(bob, b)).folder, folder, "the setting stays");
  } finally {
    await rename(folder + "-away", folder);
  }
  assert.equal((await sync(bob, b)).ok, true);
  void a;

  const dataDir = await prepareDataDir(join(base, "offline-" + counter++, "data"));
  let run = await spawnServer(dataDir);
  try {
    ok(await call(run.target, "PUT", "/api/v1/tester", { name: "Hank" }));
    const local = ok(await call(run.target, "POST", "/api/v1/projects", { name: "Offline start" }), 201).id as string;
    ok(await call(run.target, "POST", P(local) + "/cases", { key: "OFFS-01", ...CONTENT }), 201);
    const shared = await newFolder("ac26-start");
    ok(await call(run.target, "PUT", share(local), { path: shared }));
    const stamp = (await call(run.target, "GET", share(local))).body.lastSync.at as string;
    const cases = ok(await call(run.target, "GET", P(local) + "/cases"));
    await run.stop();
    await rename(shared, shared + "-away");
    run = await spawnServer(dataDir);
    const synced = await until(async () => {
      const reply = (await call(run.target, "GET", share(local))).body;
      return reply.lastSync.at !== stamp && reply;
    }, "the start-up sync");
    assert.equal(synced.lastSync.ok, false);
    assert.equal(synced.lastSync.error, "share-folder-unavailable");
    assert.deepEqual(ok(await call(run.target, "GET", P(local) + "/cases")), cases, "local data unchanged, the app answers");
    assert.equal(ok(await call(run.target, "GET", "/api/v1/projects")).length, 1);
  } finally {
    await run.stop().catch(() => undefined);
  }
});

/** Many files to read, so the sync is still running while the caller makes more requests; resolves once it is seen running. */
async function startLongSync(projectId: string, folder: string, files: number): Promise<{ done: Promise<Reply> }> {
  for (let start = 0; start < files; start += 100)
    await Promise.all(Array.from({ length: Math.min(100, files - start) }, (_, index) => putTeammate(folder, teammateCase({ id: randomUUID(), key: "BULK-" + (start + index), title: "Bulk case " + (start + index) }))));
  const first = alice.api("POST", share(projectId) + "/sync", {});
  let running = false;
  for (let attempt = 0; attempt < 2000 && !running; attempt++) running = (await status(alice, projectId)).running;
  assert.ok(running, "the first sync was seen running");
  return { done: first };
}

test("AC27: a case save and a delete while a sync of the project runs succeed; the save is pending and the next sync writes both", async () => {
  const pid = await project(alice, "ac27save");
  const edited = await mkCase(alice, pid, "RUN-01");
  const doomed = await mkCase(alice, pid, "RUN-02");
  const folder = await newFolder("ac27save");
  ok(await alice.api("PUT", share(pid), { path: folder }));
  const { done: first } = await startLongSync(pid, folder, 2000);
  const patched = ok(await alice.api("PATCH", `/api/v1/cases/${edited.id}`, { title: "Edited during the sync" }));
  assert.equal(patched.title, "Edited during the sync");
  ok(await alice.api("DELETE", `/api/v1/cases/${doomed.id}`), 204);
  const during = await status(alice, pid);
  assert.equal(during.running, true, "the sync was still running for both calls");
  assert.deepEqual(during.items.filter((i: any) => i.key === "RUN-01").map((i: any) => [i.state, i.caseId]), [["pending", edited.id]]);
  assert.equal((await byKey(alice, pid, "RUN-01")).title, "Edited during the sync");
  assert.equal(await byKey(alice, pid, "RUN-02"), undefined, "deleted here at once");

  const done = await first;
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.ok, true);
  const next = await sync(alice, pid);
  assert.equal(next.ok, true);
  assert.equal((await caseFile(folder, "RUN-01"))!.json.title, "Edited during the sync", "the edited case's file holds the new content");
  assert.equal((await caseFile(folder, "RUN-02"))!.json.deleted, true, "the deleted case has a tombstone");
  assert.deepEqual((await status(alice, pid)).items, []);
  assert.equal((await byKey(alice, pid, "RUN-01")).title, "Edited during the sync");
});

test("AC27: a second sync while one runs answers 409 sync-running", async () => {
  const pid = await project(alice, "ac27");
  const folder = await newFolder("ac27");
  ok(await alice.api("PUT", share(pid), { path: folder }));
  const { done: first } = await startLongSync(pid, folder, 3000);
  const second = await alice.api("POST", share(pid) + "/sync", {});
  assert.deepEqual([second.status, second.body], [409, { error: "sync-running" }]);
  const put = await alice.api("PUT", share(pid), { path: folder });
  assert.deepEqual([put.status, put.body.error], [409, "sync-running"], "setting the folder is refused while one runs");
  const done = await first;
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.ok(done.body.applied >= 3000, "the first one finished its work: " + done.body.applied);
  assert.equal((await status(alice, pid)).running, false);
  assert.equal((await alice.api("POST", share(pid) + "/sync", {})).status, 200, "a later sync is fine");
});

test("AC28: 1,000 unchanged cases: a second sync writes no file, finishes in time, and listing cases is not slower", { timeout: 300_000 }, async () => {
  const pid = await project(alice, "ac28");
  // One commit: 10,000 on a CI disk with slow fsync took longer than the job, and the test timeout cannot stop a synchronous loop.
  transaction(alice.db, () => {
    for (let index = 0; index < 1000; index++)
      createCase(alice.db, pid, { key: "BIG-" + index, title: "Big case " + index, folder: "Bulk", steps: [{ action: "Do " + index, expected: "Done " + index }], tags: ["bulk"] });
  });
  const timeList = async () => {
    const times: number[] = [];
    for (let run = 0; run < 3; run++) {
      const start = performance.now();
      const reply = await alice.api("GET", P(pid) + "/cases");
      times.push(performance.now() - start);
      assert.equal(reply.body.length, 1000);
    }
    return Math.min(...times);
  };
  const listBefore = await timeList();
  const folder = await newFolder("ac28");
  const firstStart = performance.now();
  const first = ok(await alice.api("PUT", share(pid), { path: folder }));
  const firstElapsed = performance.now() - firstStart;
  assert.equal(first.lastSync.ok, true);
  assert.equal((await caseNames(folder)).length, 1000);
  const files = await snapshot(folder);
  const old = new Date("2020-01-01T00:00:00Z");
  for (const file of files.keys()) await utimes(join(folder, file), old, old);
  // The fastest of three unchanged syncs, after one untimed warm-up: one sample on a shared runner is noise (2,006 ms against a first sync of 1,488 ms).
  let elapsed = Infinity;
  let second = await sync(alice, pid);
  for (let run = 0; run < 3; run++) {
    const start = performance.now();
    second = await sync(alice, pid);
    elapsed = Math.min(elapsed, performance.now() - start);
    assert.equal(second.ok, true);
  }
  assert.equal(second.ok, true);
  assert.deepEqual([second.written, second.applied, second.conflicts], [0, 0, 0]);
  for (const [file, mtime] of await snapshot(folder)) if (mtime !== old.getTime()) assert.fail(file + " was rewritten");
  // Relative, not a wall-clock limit: the first sync wrote 1,000 files, so a second one that does per-case work is not faster than it (about 0.3 of it on an idle laptop).
  assert.ok(elapsed < firstElapsed, `the second sync took ${Math.round(elapsed)} ms, the first one (1,000 files written) ${Math.round(firstElapsed)} ms`);
  const listAfter = await timeList();
  assert.ok(listAfter <= listBefore * 1.5 + 250, `listing cases: ${Math.round(listBefore)} ms before the sync, ${Math.round(listAfter)} ms after`);
});

// ---------------------------------------------------------------- joining

test("AC29: a new install joins a folder: the project is created with the shared name and every case and requirement is imported", async () => {
  const fresh = await install("ac29");
  ok(await fresh.api("PUT", "/api/v1/tester", { name: "Newcomer" }));
  assert.deepEqual(ok(await fresh.api("GET", "/api/v1/projects")), []);
  const pid = await project(alice, "ac29");
  for (const key of ["FRD-1", "FRD-2"]) ok(await alice.api("POST", P(pid) + "/requirements", { key, title: "Requirement " + key }), 201);
  for (const key of ["JOIN-01", "JOIN-02", "JOIN-03"]) await mkCase(alice, pid, key, { requirementKeys: ["FRD-1"] });
  const folder = await newFolder("ac29");
  ok(await alice.api("PUT", share(pid), { path: folder }));
  const name = (await alice.api("GET", P(pid))).body.name as string;

  const joined = ok(await fresh.api("POST", "/api/v1/share/join", { path: folder }), 201);
  assert.equal(joined.project.name, name);
  assert.deepEqual(joined.imported, { cases: 3, requirements: 2 });
  assert.equal(joined.status.folder, folder);
  assert.equal(joined.status.lastSync.ok, true);
  assert.deepEqual(joined.status.items, []);
  const local = joined.project.id as string;
  assert.notEqual(local, pid);
  const cases = await listCases(fresh, local);
  assert.deepEqual(cases.map((c) => c.key), ["JOIN-01", "JOIN-02", "JOIN-03"]);
  assert.ok(cases.every((c) => c.updatedBy === "Alice" && c.requirementKeys.join() === "FRD-1"));
  assert.deepEqual(ok(await fresh.api("GET", P(local) + "/requirements")).map((r: any) => r.key), ["FRD-1", "FRD-2"]);
  assert.equal((await caseFile(folder, "JOIN-01"))!.json.updatedBy, "Alice", "the file is not rewritten by the joiner");
  assert.equal((await status(fresh, local)).folder, folder);
  // The name is taken now: connect the folder from that project instead.
  const again = await fresh.api("POST", "/api/v1/share/join", { path: folder });
  assert.deepEqual([again.status, again.body.error, again.body.field], [400, "taken", "name"]);
  assert.equal(ok(await fresh.api("GET", "/api/v1/projects")).length, 1);
  assert.equal((await fresh.api("POST", "/api/v1/share/join", { path: "" })).status, 400);
});

test("AC30: connecting a folder to a project of the same name links equal cases without a version and makes different ones conflicts", async () => {
  const name = "Same name " + counter++;
  const a = ok(await alice.api("POST", "/api/v1/projects", { name }), 201).id as string;
  await mkCase(alice, a, "LNK-01");
  await mkCase(alice, a, "LNK-02", { title: "Alice's wording" });
  await mkCase(alice, a, "LNK-03");
  const folder = await newFolder("ac30");
  ok(await alice.api("PUT", share(a), { path: folder }));
  const sharedId = (await readJson(join(folder, "test-bench.json"))).projectId;

  const b = ok(await bob.api("POST", "/api/v1/projects", { name }), 201).id as string;
  const same = await mkCase(bob, b, "LNK-01");
  const different = await mkCase(bob, b, "LNK-02", { title: "Bob's wording" });
  await mkCase(bob, b, "ONLY-BOB");
  const linked = ok(await bob.api("PUT", share(b), { path: folder }));
  assert.equal(linked.lastSync.ok, true);
  assert.equal(linked.lastSync.conflicts, 1);
  assert.deepEqual(linked.items.map((i: any) => [i.key, i.state, i.reason, i.caseId]), [["LNK-02", "conflict", "changed-both", different.id]]);
  assert.equal((await readJson(join(folder, "test-bench.json"))).projectId, sharedId, "the folder's project file is not changed");
  const cases = await listCases(bob, b);
  assert.deepEqual(cases.map((c) => c.key), ["LNK-01", "LNK-02", "LNK-03", "ONLY-BOB"], "the case only in the folder is imported");
  assert.equal(cases.find((c) => c.key === "LNK-01").id, same.id, "linked, not replaced");
  assert.equal(cases.find((c) => c.key === "LNK-01").version, 1, "linked without a new version");
  assert.equal((await versionsOf(bob, same.id)).length, 1);
  assert.equal(cases.find((c) => c.key === "LNK-02").title, "Bob's wording");
  assert.equal((await caseFile(folder, "LNK-02"))!.json.title, "Alice's wording", "the folder is not overwritten");
  assert.ok(await caseFile(folder, "ONLY-BOB"), "a case only here is written to the folder");
  let files = 0;
  for (const name of await caseNames(folder)) if ((await readJson(join(folder, "cases", name))).key === "LNK-01") files += 1;
  assert.equal(files, 1, "the linked case is one case on both sides, not two files");
  ok(await bob.api("PATCH", `/api/v1/cases/${same.id}`, { title: "Linked and edited" }));
  assert.equal((await sync(alice, a)).conflicts, 0);
  assert.equal((await byKey(alice, a, "LNK-01")).title, "Linked and edited");
});

// ---------------------------------------------------------------- authorship

test("AC31: with a tester name stored an edit's new version shows the name and the time", async () => {
  const fresh = await install("ac31");
  ok(await fresh.api("PUT", "/api/v1/tester", { name: "Ivy" }));
  const pid = await project(fresh, "ac31");
  const created = await mkCase(fresh, pid, "AUTH-01");
  assert.equal(created.updatedBy, "Ivy");
  const edited = ok(await fresh.api("PATCH", `/api/v1/cases/${created.id}`, { title: "Edited by Ivy" }));
  assert.equal(edited.updatedBy, "Ivy");
  const versions = await versionsOf(fresh, created.id);
  assert.deepEqual(versions.map((v) => [v.version, v.author, v.title]), [[2, "Ivy", "Edited by Ivy"], [1, "Ivy", CONTENT.title]]);
  assert.ok(!Number.isNaN(Date.parse(versions[0].createdAt)));
  assert.deepEqual(versions.map((v) => v.createdAt), [...versions.map((v) => v.createdAt)].sort().reverse(), "createdAt, newest first");
  assert.equal((await byKey(fresh, pid, "AUTH-01")).updatedBy, "Ivy");
  // A save without a change makes no version.
  ok(await fresh.api("PATCH", `/api/v1/cases/${created.id}`, { title: "Edited by Ivy" }));
  assert.equal((await versionsOf(fresh, created.id)).length, 2);
});

test("AC32: after the tester name changes new versions use the new name and old versions keep theirs", async () => {
  const fresh = await install("ac32");
  ok(await fresh.api("PUT", "/api/v1/tester", { name: "Jon" }));
  const pid = await project(fresh, "ac32");
  const created = await mkCase(fresh, pid, "AUTH-02");
  ok(await fresh.api("PATCH", `/api/v1/cases/${created.id}`, { title: "Jon's edit" }));
  ok(await fresh.api("PUT", "/api/v1/tester", { name: "Jonathan" }));
  const edited = ok(await fresh.api("PATCH", `/api/v1/cases/${created.id}`, { title: "Jonathan's edit" }));
  assert.equal(edited.updatedBy, "Jonathan");
  assert.deepEqual((await versionsOf(fresh, created.id)).map((v) => [v.version, v.author]), [[3, "Jonathan"], [2, "Jon"], [1, "Jon"]]);
  assert.equal(ok(await fresh.api("GET", "/api/v1/tester")).name, "Jonathan");
});

test("TB-034: the start-up sync skips a folder refused for its size; other shared projects still sync", async () => {
  const dataDir = await prepareDataDir(join(base, "startup-limit-" + counter++, "data"));
  const db = openDb(dataDir);
  try {
    setTesterName(db, "Ivy");
    const [big, small] = [createProject(db, { name: "Big" }).id, createProject(db, { name: "Small" }).id];
    const [bigFolder, smallFolder] = [await newFolder("limit-big"), await newFolder("limit-small")];
    await connectShareFolder(db, dataDir, big!, bigFolder);
    await connectShareFolder(db, dataDir, small!, smallFolder);
    await putTeammate(bigFolder, teammateCase({ id: randomUUID(), key: "BIG-01" }));
    await putTeammate(smallFolder, teammateCase({ id: randomUUID(), key: "SMALL-01" }));
    const limits = { ...SHARE_LIMITS };
    let refused;
    try {
      SHARE_LIMITS.bytes = 1;
      refused = await syncProject(db, big!);
    } finally {
      Object.assign(SHARE_LIMITS, limits);
    }
    assert.deepEqual(refused.attention, [{ file: "cases", reason: "folder-too-large" }]);
    await syncAllShared(db);
    assert.deepEqual(shareStatus(db, big!).lastSync, refused, "not read again");
    assert.equal(shareStatus(db, small!).lastSync?.applied, 1);
    assert.equal((await syncProject(db, big!)).applied, 1, "Sync now still tries it");
  } finally {
    db.close();
  }
});
