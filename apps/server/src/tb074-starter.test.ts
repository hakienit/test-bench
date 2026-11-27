// TB-074 (ADR 0059): starter tests from a URL, the server action. One local and one hosted server in this process (as
// tb072-audit.test.ts): the route runs in-process, so child_process can be watched and a SQLite trigger can fail the
// record step. Criteria numbers are the spec's; AC55 (a run-level environment) is here and not in packages/runners because
// RunManager is the server's. Chrome and Lighthouse are not needed: the generated files are only written here.
// Windows: the "not writable" parent (AC25) cannot be made with chmod, and the case-folded data-directory check (AC22)
// is meaningful only off Linux; each is skipped with its reason where it does not apply.
import assert from "node:assert/strict";
import cp, { execFileSync } from "node:child_process";
import fsp, { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { after, before, test } from "node:test";
import { bootstrapAdmin, createRepository, createSuite, type Db, getRun, openDb, prepareDataDir, setMember } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { HttpError } from "./http.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";
import { writeStarterFiles } from "./starter-tests.ts";

const PASSWORD = "temporary password 1";
const POSIX = process.platform !== "win32";
const FILES = ["lighthouserc.js", "package.json", "playwright.config.ts", "tests"];
const FOUR = ["lighthouserc.js", "package.json", "playwright.config.ts", "tests/smoke.spec.ts"];
const dirLink = POSIX ? "dir" : "junction";
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Reply {
  status: number;
  text: string;
  json: Json;
  cookie: string;
}
interface Instance {
  db: Db;
  runs: RunManager;
  dataDir: string;
  call(method: string, path: string, options?: { cookie?: string; json?: unknown }): Promise<Reply>;
  close(): Promise<void>;
}

const freePort = () => {
  const probe = createServer();
  return new Promise<number>((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    }),
  );
};

async function start(base: string, name: string, hosted: boolean): Promise<Instance> {
  const dir = await prepareDataDir(join(base, name));
  const db = openDb(dir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dir);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dir), dataDir: dir, version: "test", port, ...(hosted ? { publicOrigin: "https://bench.example.test" } : {}) });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  const call: Instance["call"] = (method, path, options = {}) => {
    const body = options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json));
    const cookie = options.cookie ?? (hosted ? "" : "test_bench_session=" + bench.token);
    const headers: Record<string, string> = {
      Host: `127.0.0.1:${port}`,
      ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    };
    return new Promise((done, fail) => {
      // agent: false, as idle keep-alive sockets close after 5 s and a slow step would reuse a dead one.
      const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          done({ status: res.statusCode ?? 0, text, json: text && String(res.headers["content-type"] ?? "").includes("json") ? JSON.parse(text) : null, cookie: String(res.headers["set-cookie"] ?? "").split(";")[0]! });
        });
      });
      req.on("error", fail);
      req.end(body);
    });
  };
  return {
    db,
    runs,
    dataDir: dir,
    call,
    close: async () => {
      await runs.stop();
      await new Promise((done) => bench.server.close(done));
      db.close();
    },
  };
}

let base = "";
let local: Instance;
let hosted: Instance;
let counter = 0;

before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "tbq074-srv-")));
  local = await start(base, "local-data", false);
  hosted = await start(base, "hosted-data", true);
});
after(async () => {
  await local.close();
  await hosted.close();
  await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

// ---------------------------------------------------------------- fixtures and readers

const exists = (path: string) => lstat(path).then(() => true, () => false);
const listing = (path: string) => readdir(path, { recursive: true }).then((list) => list.map((entry) => entry.replaceAll("\\", "/")).sort());
/** Everything under a folder, files only, as relative paths. */
async function filesOf(path: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(path, { withFileTypes: true, recursive: true })) if (entry.isFile()) out.push(join(entry.parentPath, entry.name).slice(path.length + 1).replaceAll("\\", "/"));
  return out.sort();
}

/** A fresh, empty parent folder of its own: checks read the repository rows of every project, so nothing is shared. */
async function parentFolder(): Promise<string> {
  const parent = join(base, "parents", String(counter++));
  await mkdir(parent, { recursive: true });
  return parent;
}

interface Fixture {
  pid: string;
  env: { id: string; name: string; baseUrl: string; production: boolean };
  parent: string;
  target: string;
}

async function fixture(over: { baseUrl?: string; production?: boolean; instance?: Instance; cookie?: string } = {}): Promise<Fixture> {
  const n = counter++;
  const instance = over.instance ?? local;
  const pid = (await instance.call("POST", "/projects", { cookie: over.cookie, json: { name: "Starter " + n } })).json.id as string;
  const made = await instance.call("POST", `/projects/${pid}/environments`, { cookie: over.cookie, json: { name: "env-" + n, baseUrl: over.baseUrl ?? "https://example.com/app/", allowedOrigins: [], production: over.production ?? false } });
  assert.equal(made.status, 201, made.text);
  const parent = await parentFolder();
  return { pid, env: made.json, parent, target: join(parent, "starter") };
}

const create = (f: Fixture, body: unknown = { folder: f.target }, instance = local, cookie?: string) => instance.call("POST", `/environments/${f.env.id}/starter-tests`, { json: body, cookie });

interface Rows {
  repositories: number;
  suites: number;
  audit: number;
}
/** Counts that must not move when an action is refused. */
const rowsOf = (db: Db): Rows => ({
  repositories: (db.prepare("SELECT COUNT(*) AS n FROM repositories").get() as { n: number }).n,
  suites: (db.prepare("SELECT COUNT(*) AS n FROM suites").get() as { n: number }).n,
  audit: (db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'starter-tests.create'").get() as { n: number }).n,
});

/** Calls the action expecting a refusal; nothing is added to the database. */
async function refused(f: Fixture, body: unknown, status: number, error: string, field?: string, instance = local) {
  const before = rowsOf(instance.db);
  const reply = await create(f, body, instance);
  assert.deepEqual([reply.status, reply.json], [status, field ? { error, field } : { error }], JSON.stringify(body) + " " + reply.text);
  assert.deepEqual(rowsOf(instance.db), before, "no repository, suite or audit row added");
  return reply;
}

interface AuditRow {
  action: string;
  target: string;
  detail: Json;
  actor: { kind: string; id: string | null; name: string } | null;
}
const audits = (db: Db, action: string, target?: string): AuditRow[] =>
  (db.prepare("SELECT action, target, detail, actor_kind, actor_id, actor_name FROM audit_log WHERE action = ?" + (target ? " AND target = ?" : "") + " ORDER BY id").all(...(target ? [action, target] : [action])) as Array<Record<string, string | null>>).map((row) => ({
    action: row.action!,
    target: row.target!,
    detail: JSON.parse(row.detail!),
    actor: row.actor_kind ? { kind: row.actor_kind, id: row.actor_id ?? null, name: row.actor_name! } : null,
  }));

// ---------------------------------------------------------------- the action succeeds

test("AC11: a path that does not exist inside an existing parent gets exactly the four files and the answer names folder, files, repository, suites and the install command", async () => {
  const f = await fixture();
  const reply = await create(f);
  assert.equal(reply.status, 201, reply.text);
  assert.deepEqual(await filesOf(f.target), FOUR);
  assert.deepEqual(await listing(f.target), ["lighthouserc.js", "package.json", "playwright.config.ts", "tests", "tests/smoke.spec.ts"]);
  const body = reply.json;
  assert.equal(body.folder, f.target);
  assert.deepEqual(body.files, ["package.json", "playwright.config.ts", "tests/smoke.spec.ts", "lighthouserc.js"]);
  assert.deepEqual([body.repository.name, body.repository.location], ["Starter tests · " + f.env.name, f.target]);
  assert.ok(body.repository.id);
  assert.deepEqual(body.suites.map((s: Json) => [s.name, s.kind]), [["Smoke · " + f.env.name, "playwright"], ["Lighthouse · " + f.env.name, "lighthouse"]]);
  assert.equal(body.installCommand, "npm install");
  assert.equal(body.production, false);
  // The generated files hold the stored URL (the generator's own tests prove the shape).
  assert.ok((await readFile(join(f.target, "playwright.config.ts"), "utf8")).includes(JSON.stringify("https://example.com/app/")));
});

test("AC12: an existing empty folder of the person's gets exactly the four files and stays", async () => {
  const f = await fixture();
  await mkdir(f.target);
  const reply = await create(f);
  assert.equal(reply.status, 201, reply.text);
  assert.deepEqual(await filesOf(f.target), FOUR);
  assert.equal(reply.json.folder, f.target);
});

test("AC13: the project's suites are bound to the environment and the new repository, working directory empty; the repository's location is the folder", async () => {
  const f = await fixture();
  const { json: made } = await create(f);
  const suites = (await local.call("GET", `/projects/${f.pid}/suites`)).json as Json[];
  assert.equal(suites.length, 2);
  for (const [name, kind] of [["Smoke · " + f.env.name, "playwright"], ["Lighthouse · " + f.env.name, "lighthouse"]]) {
    const suite = suites.find((item) => item.name === name)!;
    assert.deepEqual([suite.kind, suite.environmentId, suite.repositoryId, suite.workingDir], [kind, f.env.id, made.repository.id, ""], name);
    assert.equal(suite.targets.length, 1, "one default target");
  }
  const repositories = (await local.call("GET", `/projects/${f.pid}/repositories`)).json as Json[];
  assert.deepEqual(repositories.map((r) => [r.id, r.location]), [[made.repository.id, f.target]]);
});

test("AC14: no child process is started, and the folder has no node_modules and no lock file", async () => {
  const f = await fixture();
  const names = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const;
  const calls: string[] = [];
  const originals = Object.fromEntries(names.map((name) => [name, cp[name]]));
  // The server's named imports only see a patched export after syncBuiltinESMExports().
  for (const name of names) (cp as Json)[name] = (...args: unknown[]) => (calls.push(name + " " + String(args[0])), (originals[name] as Json)(...args));
  syncBuiltinESMExports();
  // Control: a named import made before the patch is replaced too, so the server's imports would be seen.
  execFileSync(process.execPath, ["-v"]);
  const patchSeen = calls.length === 1;
  calls.length = 0;
  let reply: Reply;
  try {
    reply = await create(f);
  } finally {
    for (const name of names) (cp as Json)[name] = originals[name];
    syncBuiltinESMExports();
  }
  assert.equal(reply.status, 201, reply.text);
  assert.deepEqual(calls, [], "no process was started");
  assert.ok(patchSeen, "control: the patch reaches a module that imports the names");
  const present = await listing(f.target);
  for (const forbidden of ["node_modules", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "npm-shrinkwrap.json", ".git"]) assert.ok(!present.includes(forbidden), forbidden);
});

test("AC15 and AC34: a base URL served by a counting local server gets 0 requests, also for a Production environment, which answers production: true", async () => {
  let hits = 0;
  const counting = createServer((_, response) => (hits++, response.end("x")));
  await new Promise<void>((done) => counting.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(counting.address() as { port: number }).port}/`;
  try {
    for (const production of [false, true]) {
      const f = await fixture({ baseUrl: url, production });
      const reply = await create(f);
      assert.equal(reply.status, 201, reply.text);
      assert.equal(reply.json.production, production);
    }
    assert.equal(hits, 0, "the site received no request");
  } finally {
    await new Promise((done) => counting.close(done));
  }
});

// ---------------------------------------------------------------- folder refusals

test("AC16: a folder holding a file, a folder, a hidden file or a .git answers 409 folder-not-empty; the folder is unchanged and no row is added", async () => {
  const f = await fixture();
  const holds: Array<[string, (folder: string) => Promise<void>]> = [
    ["a file", (folder) => writeFile(join(folder, "notes.txt"), "mine")],
    ["a folder", (folder) => mkdir(join(folder, "inner"))],
    ["a hidden file", (folder) => writeFile(join(folder, ".env"), "SECRET=1")],
    ["a .git", (folder) => mkdir(join(folder, ".git"))],
  ];
  for (const [label, fill] of holds) {
    const folder = join(f.parent, "full-" + label.replace(/\W/g, ""));
    await mkdir(folder);
    await fill(folder);
    const before = await listing(folder);
    await refused(f, { folder }, 409, "folder-not-empty");
    assert.deepEqual(await listing(folder), before, label + ": unchanged");
  }
});

test("AC17: a folder that is a link to an empty folder answers 409 folder-not-empty and nothing is written", async () => {
  const f = await fixture();
  const real = join(f.parent, "real-empty");
  await mkdir(real);
  const link = join(f.parent, "link");
  await symlink(real, link, dirLink);
  await refused(f, { folder: link }, 409, "folder-not-empty");
  assert.deepEqual(await readdir(real), [], "the link's target stays empty");
});

test("AC18: a folder that equals the location of a repository (any project, or made by an earlier run of this action) answers 409 folder-in-use", async () => {
  const f = await fixture();
  assert.equal((await create(f)).status, 201);
  await refused(f, { folder: f.target }, 409, "folder-in-use");
  const other = await fixture();
  const own = join(other.parent, "mine");
  await mkdir(own);
  createRepository(local.db, f.pid, { name: "elsewhere", location: own });
  const before = await listing(own);
  await refused(other, { folder: own }, 409, "folder-in-use");
  assert.deepEqual(await listing(own), before, "nothing written");
});

test("AC19: a folder inside the location of a repository answers 409 inside-repository and nothing is written", async () => {
  const f = await fixture();
  const code = join(f.parent, "code");
  await mkdir(code);
  createRepository(local.db, f.pid, { name: "code", location: code });
  const inside = join(code, "starter");
  await refused(f, { folder: inside }, 409, "inside-repository");
  assert.ok(!(await exists(inside)), "nothing created");
  // A deeper path under an existing sub-folder too.
  await mkdir(join(code, "deep"));
  await refused(f, { folder: join(code, "deep", "starter") }, 409, "inside-repository");
  assert.deepEqual(await readdir(join(code, "deep")), []);
});

test("AC20: a folder that contains the location of a repository answers 409 inside-repository and nothing is written", async () => {
  const f = await fixture();
  const outer = join(f.parent, "outer");
  await mkdir(join(outer, "inner"), { recursive: true });
  createRepository(local.db, f.pid, { name: "inner", location: join(outer, "inner") });
  await refused(f, { folder: outer }, 409, "inside-repository");
  assert.deepEqual(await listing(outer), ["inner"]);
});

test("AC21: a missing folder whose parent, or a higher folder, holds a .git (folder or file) answers 409 inside-repository and nothing is written", async () => {
  for (const kind of ["folder", "file"]) {
    const f = await fixture();
    const work = join(f.parent, "work-" + kind);
    await mkdir(join(work, "sub"), { recursive: true });
    if (kind === "folder") await mkdir(join(work, ".git"));
    else await writeFile(join(work, ".git"), "gitdir: ../elsewhere\n");
    await refused(f, { folder: join(work, "starter") }, 409, "inside-repository");
    await refused(f, { folder: join(work, "sub", "starter") }, 409, "inside-repository");
    assert.ok(!(await exists(join(work, "starter"))) && !(await exists(join(work, "sub", "starter"))), "nothing created");
  }
});

test("AC22: a folder that equals or is inside the data directory answers 400 inside-data-dir on folder, by real path; nothing is written", async () => {
  const f = await fixture();
  const reply = async (folder: string) => refused(f, { folder }, 400, "inside-data-dir", "folder");
  await reply(local.dataDir);
  await reply(join(local.dataDir, "starter"));
  const before = await listing(local.dataDir);
  // A link that leads into the data directory.
  const link = join(f.parent, "into-data");
  await symlink(local.dataDir, link, dirLink);
  await reply(join(link, "starter"));
  assert.deepEqual(await listing(local.dataDir), before, "the data directory is unchanged");
});

test("AC22: the data directory is compared without case on Windows and macOS", async (t) => {
  if (process.platform === "linux") return t.skip("a Linux file system is case-sensitive: an upper-cased path is another folder");
  const f = await fixture();
  await refused(f, { folder: join(local.dataDir.toUpperCase(), "starter") }, 400, "inside-data-dir", "folder");
});

test("AC23: a parent that is a file answers 400 parent-not-folder; AC24: a missing parent answers 400 parent-not-found", async () => {
  const f = await fixture();
  const file = join(f.parent, "a-file");
  await writeFile(file, "x");
  await refused(f, { folder: join(file, "starter") }, 400, "parent-not-folder", "folder");
  await refused(f, { folder: join(f.parent, "missing", "starter") }, 400, "parent-not-found", "folder");
  assert.deepEqual(await listing(f.parent), ["a-file"]);
});

test("AC25: a parent that is not writable answers 400 parent-not-writable", async (t) => {
  if (!POSIX || process.getuid?.() === 0) return t.skip("a folder nobody can write needs POSIX modes and a non-root account (chmod means nothing on Windows)");
  const f = await fixture();
  const locked = join(f.parent, "locked");
  await mkdir(locked);
  await chmod(locked, 0o555);
  try {
    await refused(f, { folder: join(locked, "starter") }, 400, "parent-not-writable", "folder");
  } finally {
    await chmod(locked, 0o755);
  }
});

test("AC26: a folder that is missing, empty, blank or not a string answers 400 required on folder", async () => {
  const f = await fixture();
  for (const body of [{}, { folder: "" }, { folder: "   " }, { folder: 7 }, { folder: null }, { folder: ["/x"] }]) await refused(f, body, 400, "required", "folder");
});

test("AC27: a relative folder answers 400 not-absolute on folder", async () => {
  const f = await fixture();
  for (const folder of ["relative/folder", "./here", "../up", "~/starter", "starter"]) await refused(f, { folder }, 400, "not-absolute", "folder");
});

test("AC28: a control character or a path over 1024 characters answers 400 invalid on folder; 1024 characters pass this check", async () => {
  const f = await fixture();
  for (const bad of ["\u0001", "\n", "\u007f", "\u0000"]) await refused(f, { folder: join(f.parent, "x" + bad + "y") }, 400, "invalid", "folder");
  // Exactly 1025 and 1024 characters, made of short folders so no single name is too long for the file system.
  const ofLength = (length: number) => {
    let path = f.parent;
    while (path.length < length) path += sep + "a".repeat(Math.min(100, length - path.length - 1));
    return path;
  };
  assert.equal(ofLength(1025).length, 1025);
  await refused(f, { folder: ofLength(1025) }, 400, "invalid", "folder");
  const edge = await create(f, { folder: ofLength(1024) });
  assert.equal(edge.status, 400);
  assert.equal(edge.json.field, "folder");
  assert.equal(edge.json.error, "parent-not-found", "1024 characters are past the length rule");
});

test("first refusal wins: unknown environment 404 comes after the folder check and before the parent check; a bad stored URL before the parent; sample is covered below", async () => {
  const f = await fixture();
  const unknown = { ...f, env: { ...f.env, id: "00000000-0000-4000-8000-000000000000" } };
  await refused(unknown, { folder: "relative" }, 400, "not-absolute", "folder");
  await refused(unknown, { folder: join(f.parent, "missing", "starter") }, 404, "not-found");
  local.db.prepare("UPDATE environments SET base_url = ? WHERE id = ?").run("ftp://h/", f.env.id);
  await refused(f, { folder: join(f.parent, "missing", "starter") }, 400, "invalid-url", "baseUrl");
});

// ---------------------------------------------------------------- stored URL, names, races

test("AC9 and AC10 through the route: a stored base URL that is not http(s) or holds credentials answers 400 on baseUrl and nothing is written", async () => {
  const f = await fixture();
  for (const [url, error] of [["file:///etc/passwd", "invalid-url"], ["javascript:alert(1)", "invalid-url"], ["ftp://h/", "invalid-url"], ["data:text/html,x", "invalid-url"], ["//h/", "invalid-url"], ["https://user:pw@example.com/", "credentials-in-url"]] as const) {
    local.db.prepare("UPDATE environments SET base_url = ? WHERE id = ?").run(url, f.env.id);
    await refused(f, { folder: f.target }, 400, error, "baseUrl");
    assert.ok(!(await exists(f.target)), url + ": nothing written");
  }
});

test("AC29: two requests for one folder at the same moment: exactly one answers 201, the other 409, and the folder holds one set of files", async () => {
  for (let round = 0; round < 3; round++) {
    const f = await fixture();
    const replies = await Promise.all([create(f), create(f)]);
    const statuses = replies.map((reply) => reply.status).sort();
    assert.deepEqual(statuses, [201, 409], JSON.stringify(replies.map((r) => r.text)));
    const loser = replies.find((reply) => reply.status === 409)!;
    assert.ok(["folder-in-use", "folder-not-empty"].includes(loser.json.error), loser.text);
    assert.deepEqual(await filesOf(f.target), FOUR);
    assert.equal(((await local.call("GET", `/projects/${f.pid}/repositories`)).json as Json[]).length, 1);
    assert.equal(((await local.call("GET", `/projects/${f.pid}/suites`)).json as Json[]).length, 2);
  }
});

test("AC29: two requests for one environment into two different folders: one wins; the loser's new folder is removed and the person's own empty folder stays; one repository, two suites, one audit row", async () => {
  for (const own of [false, true]) {
    const f = await fixture();
    const [one, two] = [join(f.parent, "one"), join(f.parent, "two")];
    if (own) await Promise.all([mkdir(one), mkdir(two)]);
    const replies = await Promise.all([create(f, { folder: one }), create(f, { folder: two })]);
    assert.deepEqual(replies.map((r) => r.status).sort(), [201, 409], JSON.stringify(replies.map((r) => r.text)));
    const [winner, loser] = replies[0]!.status === 201 ? [one, two] : [two, one];
    assert.deepEqual(await filesOf(winner), FOUR);
    if (own) assert.deepEqual(await readdir(loser), [], "the person's empty folder stays, empty");
    else assert.ok(!(await exists(loser)), "the loser's created folder is removed");
    assert.equal(((await local.call("GET", `/projects/${f.pid}/repositories`)).json as Json[]).length, 1);
    assert.equal(((await local.call("GET", `/projects/${f.pid}/suites`)).json as Json[]).length, 2);
    assert.equal(audits(local.db, "starter-tests.create", f.env.id).length, 1);
  }
});

test("a linked parent: the files go to the real folder behind it and the repository location is the path given; a .git above the real parent still refuses", async () => {
  const f = await fixture();
  const real = join(f.parent, "real");
  await mkdir(real);
  const link = join(f.parent, "link");
  await symlink(real, link, dirLink);
  const target = join(link, "starter");
  const reply = await create(f, { folder: target });
  assert.equal(reply.status, 201, reply.text);
  assert.deepEqual(await filesOf(join(real, "starter")), FOUR);
  assert.equal(reply.json.repository.location, target);
  const g = await fixture();
  const work = join(g.parent, "work");
  await mkdir(join(work, ".git"), { recursive: true });
  const viaLink = join(g.parent, "via-link");
  await symlink(work, viaLink, dirLink);
  await refused(g, { folder: join(viaLink, "starter") }, 409, "inside-repository");
  assert.deepEqual(await readdir(work), [".git"]);
});

test("AC30: a suite 'Smoke · <env>', a suite 'Lighthouse · <env>' or a repository 'Starter tests · <env>' already in the project answers 409 name-taken before any file is written", async () => {
  for (const taken of ["smoke", "lighthouse", "repository"]) {
    const f = await fixture();
    const elsewhere = join(f.parent, "other");
    await mkdir(elsewhere);
    const repo = createRepository(local.db, f.pid, { name: taken === "repository" ? "Starter tests · " + f.env.name : "unrelated", location: elsewhere });
    if (taken !== "repository") createSuite(local.db, f.pid, { name: (taken === "smoke" ? "Smoke · " : "Lighthouse · ") + f.env.name, kind: "playwright", repositoryId: repo.id });
    await refused(f, { folder: f.target }, 409, "name-taken");
    assert.ok(!(await exists(f.target)), taken + ": nothing written");
  }
  // The same names in another project are free.
  const a = await fixture();
  const b = await fixture();
  local.db.prepare("UPDATE environments SET name = ? WHERE id = ?").run(a.env.name, b.env.id);
  assert.equal((await create(a)).status, 201);
  assert.equal((await create(b)).status, 201);
});

// ---------------------------------------------------------------- rollback

test("AC31: a write that fails after the first file removes the files it wrote and a folder it created, keeps an empty folder that was the person's; the answer is 500 write-failed", async () => {
  const files = [{ path: "package.json", content: "{}" }, { path: "tests/smoke.spec.ts", content: "x" }, { path: "lighthouserc.js", content: "y" }];
  const failing = async (path: string, content: string) => {
    if (path.endsWith("smoke.spec.ts")) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    await writeFile(path, content, { flag: "wx" });
  };
  const isWriteFailed = (error: unknown) => error instanceof HttpError && error.status === 500 && error.message === "write-failed";
  const parent = await parentFolder();
  // A folder the action created.
  await assert.rejects(writeStarterFiles(join(parent, "new"), files, failing), isWriteFailed);
  assert.ok(!(await exists(join(parent, "new"))), "the created folder is gone");
  // The person's empty folder stays, empty.
  await mkdir(join(parent, "mine"));
  await assert.rejects(writeStarterFiles(join(parent, "mine"), files, failing), isWriteFailed);
  assert.deepEqual(await readdir(join(parent, "mine")), []);
  // A partly written file (the write threw after creating it) is removed too.
  const partial = async (path: string, content: string) => {
    await writeFile(path, content.slice(0, 1), { flag: "wx" });
    if (path.endsWith("smoke.spec.ts")) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
  };
  await assert.rejects(writeStarterFiles(join(parent, "partial"), files, partial), isWriteFailed);
  assert.ok(!(await exists(join(parent, "partial"))));
  // Something put there first is never removed: 409, the other file stays.
  await mkdir(join(parent, "raced"));
  const racing = async (path: string, content: string) => {
    if (path.endsWith("smoke.spec.ts")) await writeFile(path, "theirs");
    await writeFile(path, content, { flag: "wx" });
  };
  await assert.rejects(writeStarterFiles(join(parent, "raced"), files, racing), (error: unknown) => error instanceof HttpError && error.status === 409 && error.message === "folder-not-empty");
  assert.deepEqual(await filesOf(join(parent, "raced")), ["tests/smoke.spec.ts"], "only the other party's file is left");
  assert.equal(await readFile(join(parent, "raced", "tests", "smoke.spec.ts"), "utf8"), "theirs", "their file is untouched");
});

test("AC31 through the route: when recording fails nothing stays: no files, no created folder, no repository, no suite and no audit row", async () => {
  for (const mine of [false, true]) {
    const f = await fixture();
    if (mine) await mkdir(f.target);
    const before = rowsOf(local.db);
    const auditBefore = (local.db.prepare("SELECT COUNT(*) AS n FROM audit_log").get() as { n: number }).n;
    const suite = "Lighthouse · " + f.env.name;
    local.db.exec(`CREATE TRIGGER tb074_fail BEFORE INSERT ON suites WHEN NEW.name = '${suite.replaceAll("'", "''")}' BEGIN SELECT RAISE(ABORT, 'injected'); END`);
    let reply: Reply;
    try {
      reply = await create(f);
    } finally {
      local.db.exec("DROP TRIGGER tb074_fail");
    }
    assert.equal(reply.status, 500, reply.text);
    assert.ok(!reply.text.includes(f.target) && !reply.text.includes("injected"), "no internals in the answer");
    if (mine) assert.deepEqual(await readdir(f.target), [], "the person's empty folder stays, empty");
    else assert.ok(!(await exists(f.target)), "the created folder is removed");
    assert.deepEqual(rowsOf(local.db), before);
    assert.equal((local.db.prepare("SELECT COUNT(*) AS n FROM audit_log").get() as { n: number }).n, auditBefore, "no audit row of the partial work");
    // The same request works once the fault is gone.
    assert.equal((await create(f)).status, 201);
  }
});

// ---------------------------------------------------------------- other refusals and what stays

test("AC32: an environment id that does not exist answers 404 not-found", async () => {
  const f = await fixture();
  await refused({ ...f, env: { ...f.env, id: "00000000-0000-4000-8000-000000000000" } }, { folder: f.target }, 404, "not-found");
  assert.ok(!(await exists(f.target)));
});

test("AC33: the project's other repositories, suites and cases are unchanged when the action succeeds", async () => {
  const f = await fixture();
  const other = join(f.parent, "other");
  await mkdir(other);
  const repo = createRepository(local.db, f.pid, { name: "mine", location: other });
  createSuite(local.db, f.pid, { name: "My suite", kind: "vitest", repositoryId: repo.id });
  assert.equal((await local.call("POST", `/projects/${f.pid}/cases`, { json: { key: "K-01", title: "Mine" } })).status, 201);
  const read = async () => ({
    repositories: (await local.call("GET", `/projects/${f.pid}/repositories`)).json as Json[],
    suites: (await local.call("GET", `/projects/${f.pid}/suites`)).json as Json[],
    cases: (await local.call("GET", `/projects/${f.pid}/cases`)).json,
  });
  const before = await read();
  assert.equal((await create(f, { folder: join(f.parent, "starter-new") })).status, 201);
  const after = await read();
  assert.deepEqual(after.cases, before.cases);
  for (const key of ["repositories", "suites"] as const) {
    assert.equal(after[key].length, before[key].length + (key === "repositories" ? 1 : 2));
    for (const row of before[key]) assert.deepEqual(after[key].find((item) => item.id === row.id), row, key + " row unchanged");
  }
});

test("AC35: a suite made from a Production environment, started without confirmation, answers 409 production-confirmation-required", async () => {
  const f = await fixture({ production: true });
  const { json } = await create(f);
  for (const suite of json.suites) {
    const reply = await local.call("POST", `/suites/${suite.id}/runs`, { json: {} });
    assert.deepEqual([reply.status, reply.json.error], [409, "production-confirmation-required"], suite.name);
  }
});

test("AC49: before npm install the Playwright suite's run ends error tool-not-installed", async () => {
  const f = await fixture();
  const { json } = await create(f);
  const smoke = json.suites.find((s: Json) => s.kind === "playwright");
  const started = await local.call("POST", `/suites/${smoke.id}/runs`, { json: {} });
  assert.equal(started.status, 201, started.text);
  await local.runs.whenIdle();
  const run = getRun(local.db, started.json.id);
  assert.deepEqual([run.status, run.errorCode], ["error", "tool-not-installed"]);
});

// ---------------------------------------------------------------- audit

test("AC36: one starter-tests.create row names the environment as target and holds project id, environment name, folder, file count and production, and no URL", async () => {
  const f = await fixture({ baseUrl: "https://secret-host.example.net/private/", production: true });
  assert.equal((await create(f)).status, 201);
  const rows = audits(local.db, "starter-tests.create", f.env.id);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0]!.detail, { projectId: f.pid, environment: f.env.name, folder: f.target, files: 4, production: true });
  assert.ok(!JSON.stringify(rows[0]).includes("secret-host"), "no URL");
});

test("AC37: starter-tests.create, repository.create and the two suite.create rows carry the local tester as actor, with the tester's name when one is set", async () => {
  for (const name of ["", "Lee Tester"]) {
    if (name) assert.equal((await local.call("PUT", "/tester", { json: { name } })).status, 200);
    const f = await fixture();
    const { json } = await create(f);
    const actor = { kind: "local", id: null, name };
    assert.deepEqual(audits(local.db, "starter-tests.create", f.env.id).map((r) => r.actor), [actor]);
    assert.deepEqual(audits(local.db, "repository.create", json.repository.id).map((r) => r.actor), [actor]);
    for (const suite of json.suites) assert.deepEqual(audits(local.db, "suite.create", suite.id).map((r) => r.actor), [actor], suite.name);
  }
});

// ---------------------------------------------------------------- hosted

test("AC38: on a hosted instance every account kind gets 404 not-found, also for a body that would be refused; no file, row or audit row is made; a request with no session gets 401", async () => {
  bootstrapAdmin(hosted.db, "admin", PASSWORD);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  const login = async (username: string) => {
    const reply = await hosted.call("POST", "/auth/login", { json: { username, password: PASSWORD } });
    assert.equal(reply.status, 200, username + ": " + reply.text);
    return reply.cookie;
  };
  const admin = await login("admin");
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const body of [{ username: "lead", password: PASSWORD }, { username: "member", password: PASSWORD }, { username: "viewer", password: PASSWORD }, { username: "custom", password: PASSWORD }, { username: "client", password: PASSWORD, kind: "external", expiresAt: week }])
    assert.equal((await hosted.call("POST", "/users", { cookie: admin, json: body })).status, 201, body.username);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  const role = await hosted.call("POST", "/roles", { cookie: admin, json: { name: "Writers", permissions: ["cases.write"] } });
  assert.equal(role.status, 201, role.text);
  const f = await fixture({ instance: hosted, cookie: admin });
  for (const [username, roleId] of [["lead", "lead"], ["member", "member"], ["viewer", "viewer"], ["custom", role.json.id], ["client", "viewer"]] as const) setMember(hosted.db, f.pid, { username, roleId });
  const cookies: Record<string, string> = { admin };
  for (const username of ["lead", "member", "viewer", "custom", "client"]) cookies[username] = await login(username);

  const before = rowsOf(hosted.db);
  const noBody = await hosted.call("POST", `/environments/${f.env.id}/starter-tests`, { cookie: admin });
  assert.equal(noBody.status, 404, "no body at all: 404, the body is never read");
  for (const [who, cookie] of Object.entries(cookies))
    for (const body of [{ folder: f.target }, {}, { folder: "relative" }, { folder: 7 }]) {
      const reply = await create(f, body, hosted, cookie);
      assert.deepEqual([reply.status, reply.json], [404, { error: "not-found" }], `${who} ${JSON.stringify(body)}`);
    }
  const unknown = await hosted.call("POST", "/environments/00000000-0000-4000-8000-000000000000/starter-tests", { cookie: admin, json: { folder: f.target } });
  assert.deepEqual([unknown.status, unknown.json], [404, { error: "not-found" }]);
  assert.ok(!(await exists(f.target)) && (await listing(f.parent)).length === 0, "nothing on disk");
  assert.deepEqual(rowsOf(hosted.db), before, "no repository, suite or audit row");
  const anonymous = await hosted.call("POST", `/environments/${f.env.id}/starter-tests`, { cookie: "", json: { folder: f.target } });
  assert.deepEqual([anonymous.status, anonymous.json.error], [401, "login-required"]);
});

// ---------------------------------------------------------------- sample project and the run path

test("Q6: the sample project's environments answer 409 sample-project and nothing is written or recorded", async () => {
  const sample = await local.call("POST", "/sample-project", { json: {} });
  assert.ok(sample.status === 200 || sample.status === 201, sample.text);
  const environments = (await local.call("GET", `/projects/${sample.json.id ?? sample.json.projectId}/environments`)).json as Json[];
  assert.ok(environments.length >= 1);
  const parent = await parentFolder();
  const target = join(parent, "starter");
  const before = rowsOf(local.db);
  const reply = await local.call("POST", `/environments/${environments[0].id}/starter-tests`, { json: { folder: target } });
  assert.deepEqual([reply.status, reply.json], [409, { error: "sample-project" }], reply.text);
  assert.ok(!(await exists(target)));
  assert.deepEqual(rowsOf(local.db), before);
  // The folder rules still come first for a bad folder: a relative path is a 400 even here.
  const relative = await local.call("POST", `/environments/${environments[0].id}/starter-tests`, { json: { folder: "rel" } });
  assert.deepEqual([relative.status, relative.json.error], [400, "not-absolute"]);
});

test("AC55: a Lighthouse suite run with a run-level environment B measures B's base URL, and the run record names B; without one it measures the suite's own environment", async () => {
  const a = await fixture({ baseUrl: "https://a.example.test/app/" });
  const b = (await local.call("POST", `/projects/${a.pid}/environments`, { json: { name: "env-b-" + counter++, baseUrl: "http://b.example.test:8080/other", allowedOrigins: [] } })).json as Json;
  const { json } = await create(a);
  // A stand-in for @lhci/cli: it loads the generated lighthouserc.js, records the URL it was told to collect and writes a manifest.
  const tool = join(a.target, "node_modules", "@lhci", "cli", "src");
  await mkdir(tool, { recursive: true });
  await writeFile(
    join(tool, "cli.js"),
    `const fs = require("node:fs"), path = require("node:path");
const config = require(path.join(process.cwd(), "lighthouserc.js"));
const url = config.ci.collect.url[0];
fs.mkdirSync(path.join(process.cwd(), config.ci.upload.outputDir), { recursive: true });
fs.writeFileSync(path.join(process.cwd(), "seen-url.txt"), url);
fs.writeFileSync(path.join(process.cwd(), config.ci.upload.outputDir, "manifest.json"), JSON.stringify([{ url, summary: { performance: 0.9, accessibility: 0.9, "best-practices": 0.9, seo: 0.9 } }]));
`,
  );
  const lighthouse = json.suites.find((s: Json) => s.kind === "lighthouse");
  const seen = () => readFile(join(a.target, "seen-url.txt"), "utf8");
  const started = await local.call("POST", `/suites/${lighthouse.id}/runs`, { json: { environmentId: b.id } });
  assert.equal(started.status, 201, started.text);
  await local.runs.whenIdle();
  const run = getRun(local.db, started.json.id);
  assert.deepEqual([run.status, run.errorCode], ["passed", null], JSON.stringify(run));
  assert.equal(await seen(), b.baseUrl, "Lighthouse measured B");
  assert.equal(run.record?.environment?.id, b.id, "the run record names B");
  const results = (await local.call("GET", `/runs/${started.json.id}/results`)).json;
  const ids = (results.items as Json[]).map((r) => r.caseId).sort();
  assert.deepEqual(ids, ["LH-ACCESSIBILITY", "LH-BESTPRACTICES", "LH-PERFORMANCE", "LH-SEO"]);
  // No run-level environment: the suite's own environment A.
  const again = await local.call("POST", `/suites/${lighthouse.id}/runs`, { json: {} });
  assert.equal(again.status, 201, again.text);
  await local.runs.whenIdle();
  assert.equal(await seen(), a.env.baseUrl);
  assert.equal(getRun(local.db, again.json.id).record?.environment?.id, a.env.id);
});

// ---------------------------------------------------------------- round 2: swapped folders, network paths, case, modes

/** Replaces `folder` by a link to `to`; what was there is moved aside, so nothing is deleted. */
async function swapForLink(folder: string, to: string) {
  await rename(folder, folder + "-moved");
  await symlink(to, folder, dirLink);
}

/** A folder with one file of its own, which no starter-tests write may touch. */
async function otherFolder(parent: string) {
  const other = join(parent, "other");
  await mkdir(other);
  await writeFile(join(other, "theirs.txt"), "theirs");
  return other;
}
const untouched = async (other: string) => {
  assert.deepEqual(await listing(other), ["theirs.txt"], "nothing added to or removed from the other folder");
  assert.equal(await readFile(join(other, "theirs.txt"), "utf8"), "theirs");
};

test("round 2, swap: after the first file the target is replaced by a link to a folder with its own file: 409 folder-not-empty, that file is untouched and nothing is removed from it", async () => {
  for (const mine of [false, true]) {
    const parent = await parentFolder();
    const other = await otherFolder(parent);
    const target = join(parent, "starter");
    if (mine) await mkdir(target);
    let writes = 0;
    const swapping = async (path: string, content: string) => {
      await writeFile(path, content, { flag: "wx" });
      if (++writes === 1) await swapForLink(target, other);
    };
    const files = [{ path: "package.json", content: "{}" }, { path: "tests/smoke.spec.ts", content: "x" }, { path: "lighthouserc.js", content: "y" }];
    await assert.rejects(writeStarterFiles(target, files, swapping), (error: unknown) => error instanceof HttpError && error.status === 409 && error.message === "folder-not-empty");
    assert.equal(writes, 1, "no write after the swap");
    await untouched(other);
  }
});

test("round 2, swap: the same for target/tests replaced by a link: 409 folder-not-empty and the other folder is untouched", async () => {
  const parent = await parentFolder();
  const other = await otherFolder(parent);
  const target = join(parent, "starter");
  let writes = 0;
  const swapping = async (path: string, content: string) => {
    await writeFile(path, content, { flag: "wx" });
    if (++writes === 1) await swapForLink(join(target, "tests"), other);
  };
  const files = [{ path: "package.json", content: "{}" }, { path: "playwright.config.ts", content: "c" }, { path: "tests/smoke.spec.ts", content: "x" }];
  await assert.rejects(writeStarterFiles(target, files, swapping), (error: unknown) => error instanceof HttpError && error.status === 409 && error.message === "folder-not-empty");
  await untouched(other);
});

test("round 2, swap: a swap during the last write and a failing record step: the undo deletes nothing of the other folder (one file of ours may remain there)", async () => {
  const f = await fixture();
  const other = await otherFolder(f.parent);
  // writeFile is looked up when the server module calls it; the patch is undone in finally.
  const original = fsp.writeFile;
  let swapped = false;
  (fsp as Json).writeFile = async (path: string, ...rest: unknown[]) => {
    if (String(path).endsWith("lighthouserc.js") && !swapped) {
      swapped = true;
      await swapForLink(f.target, other);
    }
    return (original as Json)(path, ...rest);
  };
  syncBuiltinESMExports();
  const suite = "Lighthouse · " + f.env.name;
  local.db.exec(`CREATE TRIGGER tb074_swap_fail BEFORE INSERT ON suites WHEN NEW.name = '${suite.replaceAll("'", "''")}' BEGIN SELECT RAISE(ABORT, 'injected'); END`);
  const before = rowsOf(local.db);
  let reply: Reply;
  try {
    reply = await create(f);
  } finally {
    local.db.exec("DROP TRIGGER tb074_swap_fail");
    (fsp as Json).writeFile = original;
    syncBuiltinESMExports();
  }
  assert.ok(swapped, "control: the patch reached the server module");
  assert.ok([409, 500].includes(reply.status), reply.text);
  assert.deepEqual(rowsOf(local.db), before, "no row");
  // Limit: our lighthouserc.js may remain in the other folder; its own file must be there, unchanged.
  const left = (await listing(other)).filter((name) => name !== "lighthouserc.js");
  assert.deepEqual(left, ["theirs.txt"]);
  assert.equal(await readFile(join(other, "theirs.txt"), "utf8"), "theirs");
});

test("round 2, win32: UNC, device and extended paths answer 400 invalid on folder and add no row", { timeout: 30_000 }, async (t) => {
  if (process.platform !== "win32") return t.skip("UNC, extended (\\\\?\\) and device (\\\\.\\) paths exist only on Windows");
  const f = await fixture();
  for (const folder of ["\\\\host\\share\\x", "\\\\?\\C:\\x", "\\\\.\\C:\\x", "//host/share/x", "\\\\localhost\\C$\\x"]) await refused(f, { folder }, 400, "invalid", "folder");
});

test("round 2, case: where case is ignored, a repository at X/Starter and a request for X/starter answers 409 folder-in-use, whether or not the folder exists; folders inside or holding it still answer inside-repository", async (t) => {
  if (process.platform === "linux") return t.skip("a Linux file system is case-sensitive: starter and Starter are two folders");
  for (const present of [true, false]) {
    const f = await fixture();
    const x = join(f.parent, present ? "present" : "absent");
    await mkdir(x);
    if (present) await mkdir(join(x, "Starter"));
    createRepository(local.db, f.pid, { name: "cased", location: join(x, "Starter") });
    await refused(f, { folder: join(x, "starter") }, 409, "folder-in-use");
    await refused(f, { folder: join(x, "STARTER") }, 409, "folder-in-use");
  }
  const g = await fixture();
  const code = join(g.parent, "Code");
  await mkdir(join(code, "Inner"), { recursive: true });
  createRepository(local.db, g.pid, { name: "code-repo", location: code });
  await refused(g, { folder: join(code.toUpperCase(), "sub") }, 409, "inside-repository");
  const outer = join(g.parent, "Outer");
  await mkdir(join(outer, "Inner"), { recursive: true });
  createRepository(local.db, g.pid, { name: "inner-repo", location: join(outer, "Inner") });
  await refused(g, { folder: outer.toLowerCase() }, 409, "inside-repository");
});

test("round 2, mode: an empty folder that other accounts can write to (0o777, 0o775, 0o757) answers 409 folder-not-empty and stays empty; 0o755 passes", async (t) => {
  if (!POSIX) return t.skip("file modes mean nothing on Windows (the check there is the access list, not the mode)");
  for (const mode of [0o777, 0o775, 0o757]) {
    const f = await fixture();
    await mkdir(f.target);
    await chmod(f.target, mode);
    await refused(f, { folder: f.target }, 409, "folder-not-empty");
    assert.deepEqual(await readdir(f.target), []);
  }
  const ok = await fixture();
  await mkdir(ok.target);
  await chmod(ok.target, 0o755);
  assert.equal((await create(ok)).status, 201);
});
