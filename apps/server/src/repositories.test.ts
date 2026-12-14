import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { type FakeLauncher, full, resultLine, startFakeLauncher } from "../../web/e2e/fake-launcher.ts";

// TB-004 adds update tests at the end of this file (Update now, a run's own update, branch change); the TB-003 test
// of `branch-change-not-supported` is gone because the ticket lifts that rule.
// TB-003: connect, clone and install on a hosted instance, through the real server process (main.ts) and a fake
// `runner` service on a Unix socket, a named pipe on Windows (apps/web/e2e/fake-launcher.ts). Criterion numbers are those of the spec.
// The token and its user name are canaries: they must reach only the clone job's run.env, sealed in the vault.
// Not covered here (needs a real container or a 10-minute wait): criteria 11 (timeout, partial files), 22 and 23
// (git side), 27, 32 and 33 (process list of other containers), 34, 35 (checkout files), 36 and 37 (a suite run's
// environment: the test host has no /data/repos, so no run reaches the launcher), 47 (browsers folder).

const execFileAsync = promisify(execFile);
const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
const TOKEN = ["glpat", "canary-9f3a71c2e0b84d56-do-not-leak"].join("-");
const USER = "gitlab+deploy-token-canary-4471";
const NEW_TOKEN = ["glpat", "canary-2b6c90d1a7e35f48-new-token"].join("-");
const NEW_USER = "gitlab+deploy-token-canary-9902";
const SECRET = "suite-secret-canary-7c1d44aa";
const ADDRESS = "https://gitlab.example.com/group/";
const PASSPHRASE = "test passphrase 0123456789";
const TEMPORARY = "temporary password 1";
const OWN = "the account's own password";
const b64 = (text: string) => Buffer.from(text).toString("base64");
const ENCODED = [TOKEN, USER, NEW_TOKEN, NEW_USER, encodeURIComponent(USER), encodeURIComponent(NEW_USER), `${USER}:${TOKEN}`, encodeURIComponent(`${USER}:${TOKEN}`), `oauth2:${TOKEN}`, `${NEW_USER}:${NEW_TOKEN}`, `oauth2:${NEW_TOKEN}`]
  .flatMap((text) => [text, b64(text)])
  .concat([SECRET]);

/**
 * The command lines of every process on the host. Windows has no `ps -axww` (Git Bash's `ps` rejects it) and
 * PowerShell takes about 8 s: asynchronous, so the event loop drops the server's idle keep-alive connections meanwhile.
 */
const processList = async () => {
  const { stdout } = process.platform === "win32"
    ? await execFileAsync("powershell.exe", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    : await execFileAsync("ps", ["-axww", "-o", "command"], { encoding: "utf8" });
  // Every caller has a server running: a list without it is empty or cut, and a needle search on it would pass for nothing.
  assert.ok(stdout.includes(MAIN), "the process list shows the running server (" + stdout.length + " characters)");
  return stdout;
};

interface Reply {
  status: number;
  text: string;
  json: any;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

async function until<T>(what: string, read: () => Promise<T | false | undefined | null> | T | false | undefined | null, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > end) assert.fail("timed out waiting for " + what);
    await new Promise((done) => setTimeout(done, 25));
  }
}

/** One server process on its own data directory, with its fake launcher; every response text is kept in `seen`. */
class Instance {
  port = 0;
  base = "";
  dataDir = "";
  fake!: FakeLauncher;
  child: ChildProcess | null = null;
  output = "";
  readonly seen: string[] = [];
  /** `gitHosts` may change before a restart (`start()`), to shrink --git-hosts. */
  readonly options: { local?: boolean; gitHosts?: string | null };
  private cookies = new Map<string, string>();

  constructor(options: { local?: boolean; gitHosts?: string | null } = {}) {
    this.options = options;
  }

  async open(): Promise<this> {
    this.base = await mkdtemp(join(tmpdir(), "tb-repo-"));
    this.dataDir = join(this.base, "data");
    this.port = await freePort();
    this.fake = await startFakeLauncher(this.dataDir);
    await writeFile(join(this.base, "admin_password"), TEMPORARY + "\n");
    await this.start();
    return this;
  }

  async start(): Promise<void> {
    const local = this.options.local;
    const args = [MAIN, "--port", String(this.port), "--data-dir", this.dataDir];
    if (local) args.push("--insecure-memory-key", "--insecure-token", "local-token-0123456789");
    else
      args.push(
        "--passphrase-stdin", "--public-origin", "https://bench.example.test", "--bootstrap-admin", "admin",
        "--bootstrap-password-file", join(this.base, "admin_password"), "--run-socket", this.fake.socket,
      );
    if (!local && this.options.gitHosts !== null) args.push("--git-hosts", this.options.gitHosts ?? "gitlab.example.com,gitlab2.example.com");
    const child = spawn(process.execPath, args, { stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    child.stdout!.on("data", (chunk) => (this.output += chunk));
    child.stderr!.on("data", (chunk) => (this.output += chunk));
    if (!local) child.stdin!.write(PASSPHRASE + "\n");
    await until("the server to answer /healthz", () => fetch(`http://127.0.0.1:${this.port}/healthz`).then((r) => r.status === 200, () => false), 20_000);
  }

  /** SIGKILL, as a crash: nothing gets to tidy up. */
  async kill(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = null;
    const ended = new Promise((done) => child.once("exit", done));
    child.kill("SIGKILL");
    await ended;
  }

  async close(): Promise<void> {
    await this.kill();
    await this.fake.close();
    await rm(this.base, { recursive: true, force: true });
  }

  async call(cookie: string, method: string, path: string, body?: unknown): Promise<Reply> {
    const origin = `http://127.0.0.1:${this.port}`;
    const response = await fetch(origin + "/api/v1" + path, {
      method,
      headers: { Origin: origin, ...(cookie ? { Cookie: cookie } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    this.seen.push(text);
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, text, json };
  }

  /** Signs in (changing a temporary password first) and returns the session cookie. */
  async login(username: string): Promise<string> {
    const cached = this.cookies.get(username);
    if (cached) return cached;
    if (this.options.local) return "test_bench_session=local-token-0123456789";
    let password = TEMPORARY;
    let reply = await this.rawLogin(username, password);
    if (reply.status !== 200) {
      password = OWN;
      reply = await this.rawLogin(username, password);
    }
    assert.equal(reply.status, 200, "sign in " + username);
    const cookie = reply.cookie;
    if (password === TEMPORARY) assert.equal((await this.call(cookie, "PUT", "/me/password", { current: TEMPORARY, password: OWN })).status, 204);
    this.cookies.set(username, cookie);
    return cookie;
  }

  private async rawLogin(username: string, password: string): Promise<{ status: number; cookie: string }> {
    const origin = `http://127.0.0.1:${this.port}`;
    const response = await fetch(origin + "/api/v1/auth/login", {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    await response.text();
    return { status: response.status, cookie: (response.headers.get("set-cookie") ?? "").split(";")[0]! };
  }

  sqlite<T>(work: (db: DatabaseSync) => T, readOnly = true): T {
    const db = new DatabaseSync(join(this.dataDir, "bench.db"), { readOnly });
    db.exec("PRAGMA busy_timeout = 5000");
    try {
      return work(db);
    } finally {
      db.close();
    }
  }
}

interface World {
  ids: { A: string; B: string };
  /** Cookie of each account. */
  who: Record<string, string>;
}

const ACCOUNTS = ["lead.one", "member.one", "viewer.one", "starter.one", "settings.one", "cases.one", "outsider", "lead.two", "client.qa"];

/** Accounts and two projects: A with every kind of member, B for another project's lead. */
async function populate(h: Instance): Promise<World> {
  const admin = await h.login("admin");
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const username of ACCOUNTS) {
    const body = username === "client.qa" ? { username, password: TEMPORARY, kind: "external", expiresAt: week } : { username, password: TEMPORARY };
    assert.equal((await h.call(admin, "POST", "/users", body)).status, 201, username);
  }
  const role = async (name: string, permissions: string[]) => (await h.call(admin, "POST", "/roles", { name, permissions })).json.id as string;
  const starter = await role("Starter", ["runs.start"]);
  const settings = await role("Settings", ["settings.manage"]);
  const cases = await role("Cases", ["cases.write"]);
  const A = (await h.call(admin, "POST", "/projects", { name: "Shop", lead: "lead.one" })).json.id as string;
  const B = (await h.call(admin, "POST", "/projects", { name: "Other", lead: "lead.two" })).json.id as string;
  for (const [username, roleId] of [["member.one", "member"], ["viewer.one", "viewer"], ["starter.one", starter], ["settings.one", settings], ["cases.one", cases], ["client.qa", "viewer"]] as const)
    assert.equal((await h.call(admin, "PUT", `/projects/${A}/members`, { username, roleId })).status, 200, username);
  const who: Record<string, string> = { admin };
  for (const username of ACCOUNTS) who[username] = await h.login(username);
  return { ids: { A, B }, who };
}

const forbiddenKey = /"(token|tokenUsername|token_username|tokenSealed|token_sealed)"\s*:/;

/** No secret in the text, in any encoding, and no token or user name key. */
function clean(label: string, text: string) {
  for (const needle of ENCODED) assert.ok(!text.includes(needle), label + " holds a secret: " + needle.slice(0, 12) + "...");
  assert.ok(!forbiddenKey.test(text), label + " has a token or user name key: " + text.slice(0, 300));
}

let hosted: Instance;
let world: World;

before(async () => {
  hosted = await new Instance().open();
  world = await populate(hosted);
});

after(async () => {
  await hosted.close();
});

const fake = () => hosted.fake;
const as = (account: string) => world.who[account]!;
const P = () => world.ids.A;

let seq = 0;
/** A connect body with its own name and folder. */
function spec(extra: Record<string, unknown> = {}) {
  const n = ++seq;
  return { name: "repo-" + n, folder: "web-" + n, url: `${ADDRESS}web-${n}.git`, token: TOKEN, ...extra };
}

const list = async (account = "admin", project = P()): Promise<any[]> => (await hosted.call(as(account), "GET", `/projects/${project}/repositories`)).json;
const one = async (name: string, account = "admin"): Promise<any> => (await list(account)).find((item) => item.name === name);
const busy = (item: any) => ["waiting", "cloning", "updating"].includes(item.git?.state) || ["waiting", "installing"].includes(item.git?.dependencies);
// Idle on two reads in a row: the install sequence follows a clone in the same slot.
const idle = async (name: string, account = "admin") =>
  until(name + " to be idle", async () => {
    const first = await one(name, account);
    if (!first || busy(first)) return false;
    await new Promise((done) => setTimeout(done, 40));
    const second = await one(name, account);
    return second && !busy(second) && second;
  });
/** Waits for a run to end, so it does not hold the slot of the next test. */
const runEnds = (id: string) =>
  until("run " + id + " to end", async () => {
    const run = (await hosted.call(as("admin"), "GET", `/runs/${id}`)).json;
    return ["error", "failed", "passed", "cancelled"].includes(run?.status) && run;
  });
const connect = (body: Record<string, unknown>, account = "lead.one", project = P()) => hosted.call(as(account), "POST", `/projects/${project}/repositories/connect`, body);

/** A clean slate: every held answer opened, every job finished, the fake emptied. */
async function fresh() {
  fake().openAll();
  await until("every job to end", async () => (await list()).every((item) => !busy(item)));
  fake().reset();
}

test("AC1, AC2: an admin and a Lead who is no admin connect a repository: 201, address, location, state cloning, no token or user name field", async () => {
  await fresh();
  for (const account of ["admin", "lead.one"]) {
    const gate = fake().gate();
    fake().script("clone", { lines: [resultLine("main", full("aaaaaaaaaaaa"))], hold: gate });
    const body = spec({ tokenUsername: USER });
    const reply = await connect(body, account);
    assert.equal(reply.status, 201, account + ": " + reply.text);
    assert.equal(reply.json.name, body.name);
    assert.equal(reply.json.location, "/data/repos/" + body.folder);
    assert.equal(reply.json.git.state, "cloning");
    assert.equal(reply.json.git.url, body.url);
    assert.equal(reply.json.git.ready, false);
    clean("201 body", reply.text);
    await gate.reached;
    gate.open();
    await idle(body.name);
  }
});

test("AC3: a finished clone leaves up-to-date with the branch, the short commit id and updatedAt", async () => {
  await fresh();
  const gate = fake().gate();
  fake().script("clone", { lines: [resultLine("master", full("9f8e7d6c5b4a"))], hold: gate });
  const body = spec();
  assert.equal((await connect(body)).status, 201);
  await gate.reached;
  assert.equal((await one(body.name)).git.state, "cloning");
  gate.open();
  const done = await idle(body.name);
  assert.equal(done.git.state, "up-to-date");
  assert.equal(done.git.reason, null);
  assert.equal(done.git.ready, true);
  assert.equal(done.git.checkedOutBranch, "master");
  assert.equal(done.git.commit, "9f8e7d6c5b4a");
  assert.ok(!Number.isNaN(Date.parse(done.git.updatedAt)), "updatedAt is a time: " + done.git.updatedAt);
  assert.equal(done.presence, "on-vm");
});

test("AC4, AC5, AC31, AC33: the clone job body holds no token or user name; the pair reaches only its run.env, oauth2 when no user name is given", async () => {
  await fresh();
  for (const [extra, username, token] of [
    [{ tokenUsername: USER }, USER, TOKEN],
    [{}, "oauth2", TOKEN],
    [{ tokenUsername: "" }, "oauth2", TOKEN],
    [{ tokenUsername: null }, "oauth2", TOKEN],
  ] as const) {
    fake().requests.length = 0;
    const body = spec(extra);
    assert.equal((await connect({ ...body, token })).status, 201);
    await idle(body.name);
    const [job] = fake().jobs("clone");
    assert.ok(job, "a clone job was sent");
    assert.deepEqual(Object.keys(job.body!).sort(), ["branch", "fresh", "jobId", "op", "repository", "url"]);
    assert.equal(job.env?.TB_GIT_TOKEN, token);
    assert.equal(job.env?.TB_GIT_USERNAME, username);
    for (const request of fake().requests) clean("launcher request " + request.path, request.raw);
  }
});

test("AC6 to AC10, AC11 (too-large), AC12: each launcher outcome maps to its state and reason; a failed first clone is not ready", async () => {
  await fresh();
  const cases: Array<[import("../../web/e2e/fake-launcher.ts").Reply, string]> = [
    [{ exit: 10 }, "authentication-failed"],
    [{ exit: 11 }, "repository-not-found"],
    [{ exit: 12 }, "branch-not-found"],
    [{ exit: 13 }, "network-failed"],
    [{ exit: 14 }, "too-large"],
    [{ exit: 19 }, "clone-failed"],
    [{ exit: 20 }, "clone-failed"],
    [{ confinementFailed: true }, "confinement-failed"],
    [{ refuse: { status: 409, error: "folder-in-use" } }, "folder-in-use"],
    [{ refuse: { status: 503, error: "runner-unavailable" } }, "runner-unavailable"],
  ];
  for (const [reply, reason] of cases) {
    fake().script("clone", reply);
    const body = spec({ tokenUsername: USER });
    assert.equal((await connect(body)).status, 201);
    const done = await idle(body.name);
    assert.equal(done.git.state, "failed", reason);
    assert.equal(done.git.reason, reason);
    assert.equal(done.git.ready, false, reason + ": no half checkout counts as the code being on the VM");
    assert.equal(done.git.commit ?? null, null);
    assert.equal(done.git.dependencies, "none", "no install after a failed clone");
    assert.deepEqual(fake().jobs("install"), [], "no install job after a failed clone");
    fake().requests.length = 0;
  }
});

test("AC12, AC40: a failed first clone: Try again starts a new fresh clone and succeeds", async () => {
  await fresh();
  fake().script("clone", { exit: 13 });
  const body = spec();
  assert.equal((await connect(body)).status, 201);
  const failed = await idle(body.name);
  assert.equal(failed.git.reason, "network-failed");
  assert.equal(fake().jobs("clone")[0]!.body!.fresh, true, "a first clone is fresh");
  const again = await hosted.call(as("lead.one"), "POST", `/repositories/${failed.id}/git/jobs`, { kind: "clone" });
  assert.equal(again.status, 202, again.text);
  const done = await idle(body.name);
  assert.equal(done.git.state, "up-to-date");
  const clones = fake().jobs("clone");
  assert.equal(clones.length, 2);
  assert.equal(clones[1]!.body!.fresh, true, "still no good commit: fresh again");
  // After a success a later clone is not fresh: the folder is Test Bench's own.
  assert.equal((await hosted.call(as("lead.one"), "POST", `/repositories/${failed.id}/git/jobs`, { kind: "clone" })).status, 202);
  await idle(body.name);
  assert.equal(fake().jobs("clone")[2]!.body!.fresh, false);
});

test("AC13: the server stops during a clone or an install and waits: after the restart the state is failed, reason interrupted", async () => {
  const h = await new Instance().open();
  try {
    const w = await populate(h);
    const admin = w.who.admin!;
    const lead = w.who["lead.one"]!;
    // First repository: clone done, install held; second: waits behind it.
    const install = h.fake.gate();
    h.fake.script("install", { hold: install });
    const first = spec();
    assert.equal((await h.call(lead, "POST", `/projects/${w.ids.A}/repositories/connect`, first)).status, 201);
    await install.reached;
    const second = spec();
    const waiting = await h.call(lead, "POST", `/projects/${w.ids.A}/repositories/connect`, second);
    assert.equal(waiting.status, 201);
    assert.equal(waiting.json.git.state, "waiting");
    await h.kill();
    await h.start();
    const rows = (await h.call(admin, "GET", `/projects/${w.ids.A}/repositories`)).json as any[];
    const a = rows.find((row) => row.name === first.name);
    const b = rows.find((row) => row.name === second.name);
    assert.equal(a.git.state, "up-to-date");
    assert.equal(a.git.dependencies, "failed");
    assert.equal(a.git.dependenciesReason, "interrupted");
    assert.equal(b.git.state, "failed");
    assert.equal(b.git.reason, "interrupted");
    assert.equal(b.git.ready, false);

    // A clone in progress.
    h.fake.reset();
    const clone = h.fake.gate();
    h.fake.script("clone", { hold: clone });
    const third = spec();
    assert.equal((await h.call(lead, "POST", `/projects/${w.ids.A}/repositories/connect`, third)).status, 201);
    await clone.reached;
    await h.kill();
    await h.start();
    const row = ((await h.call(admin, "GET", `/projects/${w.ids.A}/repositories`)).json as any[]).find((item) => item.name === third.name);
    assert.equal(row.git.state, "failed");
    assert.equal(row.git.reason, "interrupted");
    // Try again after an interruption starts a new clone.
    assert.equal((await h.call(lead, "POST", `/repositories/${row.id}/git/jobs`, { kind: "clone" })).status, 202);
    await until("the clone to end", async () => ((await h.call(admin, "GET", `/projects/${w.ids.A}/repositories`)).json as any[]).find((item) => item.name === third.name)?.git.state === "up-to-date");
  } finally {
    await h.close();
  }
});

test("AC14: two connects for the same folder at the same moment: exactly one 201, the other 409 folder-in-use", async () => {
  await fresh();
  const body = spec();
  const replies = await Promise.all([connect({ ...body, name: "twin-a" }), connect({ ...body, name: "twin-b" })]);
  assert.deepEqual(replies.map((reply) => reply.status).sort(), [201, 409]);
  assert.equal(replies.find((reply) => reply.status === 409)!.json.error, "folder-in-use");
  await idle(replies.find((reply) => reply.status === 201)!.json.name);
  assert.equal((await list()).filter((item) => item.location === "/data/repos/" + body.folder).length, 1);
  assert.equal(fake().jobs("clone").length, 1);
});

test("AC15: every malformed address answers 400 invalid-address on url; nothing is stored or cloned", async () => {
  await fresh();
  const before = (await list()).length;
  for (const url of [
    "http://gitlab.example.com/group/p.git",
    "ssh://git@gitlab.example.com/group/p.git",
    "git@gitlab.example.com:group/p.git",
    "file:///srv/repos/p.git",
    "ext::sh -c touch% /tmp/x",
    "https://user:password@gitlab.example.com/group/p.git",
    "https://gitlab.example.com/group/p with space.git",
    "--upload-pack=touch /tmp/x",
    "-https://gitlab.example.com/group/p.git",
    "https://gitlab.example.com/" + "a".repeat(1010),
    "https://gitlab.example.com",
    "https://gitlab.example.com/",
    "",
    42,
    null,
  ]) {
    const reply = await connect(spec({ url }));
    assert.deepEqual([reply.status, reply.json.error, reply.json.field], [400, "invalid-address", "url"], String(url).slice(0, 40));
  }
  assert.equal((await list()).length, before);
  assert.deepEqual(fake().jobs(), []);
  // Boundary: 1024 characters is accepted, 1025 is not.
  const long = (length: number) => "https://gitlab.example.com/g/" + "a".repeat(length - 29);
  assert.equal(long(1024).length, 1024);
  const ok = await connect(spec({ url: long(1024) }));
  assert.equal(ok.status, 201, ok.text);
  assert.equal((await connect(spec({ url: long(1025) }))).json.error, "invalid-address");
});

test("AC16: a host outside --git-hosts answers 400 host-not-allowed; so does every host when the list is empty", async () => {
  await fresh();
  const reply = await connect(spec({ url: "https://evil.example.org/group/p.git" }));
  assert.deepEqual([reply.status, reply.json.error, reply.json.field], [400, "host-not-allowed", "url"]);
  assert.equal((await connect(spec({ url: "https://gitlab.example.com.evil.example.org/g/p.git" }))).json.error, "host-not-allowed");
  const upper = await connect(spec({ url: "https://GITLAB.example.com/group/upper.git" }));
  assert.equal(upper.status, 201, "host names compare in lower case");
  await idle(upper.json.name);
  assert.equal(fake().jobs("clone").length, 1);
  const empty = await new Instance({ gitHosts: "" }).open();
  try {
    const w = await populate(empty);
    const none = await empty.call(w.who["lead.one"]!, "POST", `/projects/${w.ids.A}/repositories/connect`, spec());
    assert.deepEqual([none.status, none.json.error], [400, "host-not-allowed"]);
    assert.deepEqual(empty.fake.jobs(), []);
  } finally {
    await empty.close();
  }
});

test("AC17: an empty, blank, control-character or over-512-character token answers 400 invalid-token; 512 is accepted", async () => {
  await fresh();
  for (const token of ["", "   ", "has space", "tab\there", "nul\u0000x", "bell\u0007", "a".repeat(513), 12, null]) {
    const reply = await connect(spec({ token }));
    assert.deepEqual([reply.status, reply.json.error, reply.json.field], [400, "invalid-token", "token"], JSON.stringify(token)?.slice(0, 20));
  }
  assert.equal((await connect({ ...spec(), token: undefined })).json.error, "invalid-token");
  assert.deepEqual(fake().jobs(), []);
  const ok = await connect(spec({ token: "a".repeat(512) }));
  assert.equal(ok.status, 201, ok.text);
  await idle(ok.json.name);
});

test("AC18: a user name with a space, a control character, :, @ or / or over 255 characters answers 400 invalid-username on tokenUsername; nothing is stored", async () => {
  await fresh();
  const before = (await list()).length;
  for (const tokenUsername of ["a b", "tab\tx", "a\u0001b", "a:b", "a@b", "a/b", "x".repeat(256), "é", 7]) {
    const reply = await connect(spec({ tokenUsername }));
    assert.deepEqual([reply.status, reply.json.error, reply.json.field], [400, "invalid-username", "tokenUsername"], JSON.stringify(tokenUsername).slice(0, 20));
    clean("error body", reply.text);
  }
  assert.equal((await list()).length, before);
  assert.deepEqual(fake().jobs(), []);
  for (const tokenUsername of ["gitlab+deploy-token-12", "x".repeat(255), "oauth2"]) {
    const ok = await connect(spec({ tokenUsername }));
    assert.equal(ok.status, 201, tokenUsername.slice(0, 20) + ": " + ok.text);
    await idle(ok.json.name);
  }
});

test("AC19, AC40: an invalid user name on a token change answers 400 invalid-username and the stored token and user name stay; Try again then uses them", async () => {
  await fresh();
  fake().script("clone", { exit: 10 });
  const body = spec({ tokenUsername: USER });
  assert.equal((await connect(body)).status, 201);
  const failed = await idle(body.name);
  fake().requests.length = 0;
  const bad = await hosted.call(as("lead.one"), "PUT", `/repositories/${failed.id}/git`, { token: NEW_TOKEN, tokenUsername: "bad name" });
  assert.deepEqual([bad.status, bad.json.error, bad.json.field], [400, "invalid-username", "tokenUsername"]);
  clean("error body", bad.text);
  assert.equal((await hosted.call(as("lead.one"), "POST", `/repositories/${failed.id}/git/jobs`, { kind: "clone" })).status, 202);
  await idle(body.name);
  const job = fake().jobs("clone")[0]!;
  assert.equal(job.env?.TB_GIT_TOKEN, TOKEN);
  assert.equal(job.env?.TB_GIT_USERNAME, USER);
});

test("AC20: a folder outside letters, digits, . _ - answers 400 invalid-name on folder", async () => {
  await fresh();
  for (const folder of ["a b", "a/b", "a\\b", ".", "..", "-x", "", "é", "x".repeat(101), "a;b", 5, null]) {
    const reply = await connect(spec({ folder }));
    assert.deepEqual([reply.status, reply.json.error, reply.json.field], [400, "invalid-name", "folder"], JSON.stringify(folder)?.slice(0, 20));
  }
  assert.deepEqual(fake().jobs(), []);
  const ok = await connect(spec({ folder: "a.b_c-" + "9".repeat(94) }));
  assert.equal(ok.status, 201, ok.text);
  await idle(ok.json.name);
});

test("AC21: a folder used by any repository of any project answers 409 folder-in-use, in the same project and in another", async () => {
  await fresh();
  const body = spec();
  assert.equal((await connect(body, "lead.two", world.ids.B)).status, 201);
  await until("the clone in B to end", async () => (await list("admin", world.ids.B)).every((item) => !busy(item)));
  fake().requests.length = 0;
  const other = await connect({ ...body, name: "second" });
  assert.deepEqual([other.status, other.json.error], [409, "folder-in-use"]);
  const same = await connect({ ...body, name: "third" }, "lead.two", world.ids.B);
  assert.deepEqual([same.status, same.json.error], [409, "folder-in-use"]);
  assert.deepEqual(fake().jobs(), []);
  // A hand-cloned row of another project counts too.
  hosted.sqlite((db) => db.prepare("INSERT INTO repositories (id, project_id, name, location, default_branch, protected_branches, created_at) VALUES (?, ?, ?, ?, 'main', '[]', ?)")
    .run(crypto.randomUUID(), world.ids.B, "hand-b", "/data/repos/hand-shared", new Date().toISOString()), false);
  assert.equal((await connect(spec({ folder: "hand-shared" }))).json.error, "folder-in-use");
  await until("the clone in B to end", async () => (await list("admin", world.ids.B)).every((item) => !busy(item)));
});

test("AC22, AC23, AC24: an empty branch is sent as null and the real branch name is shown; a named branch is sent as given; bad names answer 400 invalid-branch", async () => {
  await fresh();
  fake().script("clone", { lines: [resultLine("trunk", full("111111111111"))] });
  const empty = spec({ branch: "" });
  assert.equal((await connect(empty)).status, 201);
  const done = await idle(empty.name);
  assert.equal(done.git.branch ?? null, null, "the configured branch stays empty");
  assert.equal(done.git.checkedOutBranch, "trunk", "the real branch name, not a stored guess");
  assert.equal(fake().jobs("clone")[0]!.body!.branch, null);

  fake().script("clone", { lines: [resultLine("release/1.2", full("222222222222"))] });
  const named = spec({ branch: "release/1.2" });
  assert.equal((await connect(named)).status, 201);
  const second = await idle(named.name);
  assert.equal(second.git.branch, "release/1.2");
  assert.equal(second.git.checkedOutBranch, "release/1.2");
  assert.equal(fake().jobs("clone")[1]!.body!.branch, "release/1.2");

  fake().requests.length = 0;
  const count = (await list()).length;
  for (const branch of ["-x", "--upload-pack=x", "a b", "a\tb", "a\u0001b", "a..b", "x".repeat(256), 5]) {
    const reply = await connect(spec({ branch }));
    assert.deepEqual([reply.status, reply.json.error, reply.json.field], [400, "invalid-branch", "branch"], JSON.stringify(branch).slice(0, 20));
  }
  assert.equal((await list()).length, count);
  assert.deepEqual(fake().jobs(), []);
  const longest = await connect(spec({ branch: "b".repeat(255) }));
  assert.equal(longest.status, 201, longest.text);
  await idle(longest.json.name);
});

test("AC25: a folder with the same origin is adopted: 201, state adopted, an adopt job with the plain address, no clone", async () => {
  await fresh();
  for (const origin of [(url: string) => url, (url: string) => url.replace("gitlab.example.com", "GitLab.Example.com").replace(/\.git$/, "")]) {
    fake().requests.length = 0;
    const body = spec({ tokenUsername: USER });
    fake().repositories.set(body.folder, { origin: origin(body.url), managed: false });
    const reply = await connect(body);
    assert.equal(reply.status, 201, reply.text);
    assert.equal(reply.json.git.state, "adopted");
    assert.equal(reply.json.git.adopted, true);
    clean("adopt response", reply.text);
    const done = await idle(body.name);
    assert.equal(done.git.state, "adopted", "an adopted folder stays adopted after its job");
    assert.equal(done.git.ready, true);
    assert.deepEqual(fake().jobs("clone"), [], "an existing folder is never cloned over");
    const [job] = fake().jobs("adopt");
    assert.deepEqual(Object.keys(job!.body!).sort(), ["jobId", "op", "repository", "url"]);
    assert.equal(job!.body!.url, body.url);
    assert.equal(job!.env?.TB_GIT_TOKEN, undefined, "the adopt job needs no token");
    clean("adopt request", job!.raw);
  }
});

test("AC26: a folder with another origin, or none, answers 409 folder-in-use; nothing is stored and no job is sent", async () => {
  await fresh();
  const count = (await list()).length;
  for (const origin of ["https://gitlab.example.com/group/other.git", null, "https://gitlab2.example.com/group/x.git"]) {
    const body = spec();
    fake().repositories.set(body.folder, { origin, managed: false });
    const reply = await connect(body);
    assert.deepEqual([reply.status, reply.json.error], [409, "folder-in-use"], String(origin));
  }
  assert.equal((await list()).length, count);
  assert.deepEqual(fake().jobs(), []);
});

test("AC25: a folder Test Bench already manages with the same origin is connected by a non-fresh clone", async () => {
  await fresh();
  const body = spec();
  fake().repositories.set(body.folder, { origin: body.url, managed: true });
  assert.equal((await connect(body)).status, 201);
  const done = await idle(body.name);
  assert.equal(done.git.state, "up-to-date");
  assert.equal(fake().jobs("clone")[0]!.body!.fresh, false);
});

test("AC28, AC29: no response, error body, audit entry or /me holds the token or the user name, even when the output echoes them", async () => {
  await fresh();
  fake().script("clone", {
    lines: [
      ["stderr", `fatal: unable to access 'https://${USER}:${TOKEN}@gitlab.example.com/group/x.git/'\n`],
      ["stderr", `token ${TOKEN} pair ${USER}:${TOKEN} basic ${b64(USER + ":" + TOKEN)} urlenc ${encodeURIComponent(USER + ":" + TOKEN)}\n`],
      ["stderr", "fatal: Authentication failed for 'https://gitlab.example.com/group/x.git/'\n"],
    ],
    exit: 10,
  });
  const body = spec({ tokenUsername: USER });
  assert.equal((await connect(body)).status, 201);
  const failed = await idle(body.name);
  const texts: Array<[string, string]> = [["list", JSON.stringify(await list())]];
  for (const account of ["lead.one", "member.one", "viewer.one", "admin"]) texts.push(["list as " + account, JSON.stringify(await list(account))]);
  texts.push(["secrets", (await hosted.call(as("lead.one"), "GET", `/projects/${P()}/secrets`)).text]);
  for (const account of ["lead.one", "admin", "client.qa"]) texts.push(["/me " + account, (await hosted.call(as(account), "GET", "/me")).text]);
  texts.push(["runs", (await hosted.call(as("admin"), "GET", "/runs")).text]);
  texts.push(["audit", (await hosted.call(as("admin"), "GET", "/audit?limit=500")).text]);
  texts.push(["export", (await hosted.call(as("lead.one"), "GET", `/projects/${P()}/export`)).text]);
  texts.push(["states", (await hosted.call(as("client.qa"), "GET", `/projects/${P()}/repository-states`)).text]);
  for (const [label, text] of texts) clean(label, text);
  // Errors that could quote their input.
  for (const reply of [
    await hosted.call(as("lead.one"), "PUT", `/repositories/${failed.id}/git`, { url: `${ADDRESS}moved.git`, token: TOKEN + " x", tokenUsername: USER }),
    await hosted.call(as("lead.one"), "PUT", `/repositories/${failed.id}/git`, { tokenUsername: USER }),
    await hosted.call(as("viewer.one"), "PUT", `/repositories/${failed.id}/git`, { token: TOKEN }),
    await hosted.call(as("outsider"), "PUT", `/repositories/${failed.id}/git`, { token: TOKEN, tokenUsername: USER }),
    await connect(spec({ url: `https://${USER}:${TOKEN}@gitlab.example.com/g/p.git` })),
    await connect(spec({ tokenUsername: USER + " x" })),
  ])
    clean("error " + reply.status, reply.text);
});

test("AC30, AC31, AC32, AC33: the token and the user name appear in no file of the data directory, no process list, no server output", async () => {
  await fresh();
  const gate = fake().gate();
  fake().script("clone", { lines: [resultLine("main", full("333333333333"))], hold: gate });
  const body = spec({ tokenUsername: USER });
  assert.equal((await connect(body)).status, 201);
  await gate.reached;
  // While the clone runs: the process list of the host.
  const processes = await processList();
  for (const needle of [TOKEN, USER, b64(`${USER}:${TOKEN}`)]) assert.ok(!processes.includes(needle), "process list holds " + needle.slice(0, 12));
  const job = fake().jobs("clone")[0]!;
  assert.ok(job.env, "the clone's run.env exists while the job runs");
  gate.open();
  await idle(body.name);
  // After it: no sealed copy aside, nothing in the scratch folder, nothing in any file.
  const files: string[] = [];
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) await walk(join(dir, entry.name));
      else files.push(join(dir, entry.name));
    }
  };
  await walk(hosted.dataDir);
  assert.ok(files.some((file) => file.endsWith("bench.db")));
  for (const file of files) {
    const bytes = await readFile(file);
    for (const needle of ENCODED) assert.ok(!bytes.includes(Buffer.from(needle)), file + " holds " + needle.slice(0, 12));
  }
  assert.deepEqual(await readdir(join(hosted.dataDir, "tmp")).then((names) => names.filter((name) => name === job.body!.jobId), () => []), [], "the job's scratch folder is removed");
  for (const needle of ENCODED) assert.ok(!hosted.output.includes(needle), "server output holds " + needle.slice(0, 12));
  const columns = hosted.sqlite((db) => (db.prepare("PRAGMA table_info(repository_git)").all() as Array<{ name: string }>).map((column) => column.name));
  assert.ok(columns.length > 0, "repository_git exists");
  assert.deepEqual(columns.filter((name) => /token_username|username|user_name/i.test(name)), [], "the user name has no plain column: " + columns.join(","));
  assert.deepEqual(columns.filter((name) => /^token$|token_plain/i.test(name)), []);
});

test("AC36: the connection token is not a suite secret: it is not in the secrets list and a suite cannot name it", async () => {
  await fresh();
  const body = spec({ tokenUsername: USER });
  assert.equal((await connect(body)).status, 201);
  const done = await idle(body.name);
  const secrets = await hosted.call(as("lead.one"), "GET", `/projects/${P()}/secrets`);
  assert.equal(secrets.status, 200);
  assert.deepEqual((secrets.json as unknown[]).filter((item: any) => /git|token|repo/i.test(item.name)), []);
  for (const name of ["TB_GIT_TOKEN", "TB_GIT_USERNAME", "GITLAB_TOKEN"]) {
    const suite = await hosted.call(as("lead.one"), "POST", `/projects/${P()}/suites`, { name: "needs-" + name, kind: "vitest", repositoryId: done.id, secretNames: [name] });
    assert.equal(suite.status, 201, suite.text);
    const run = await hosted.call(as("lead.one"), "POST", `/suites/${suite.json.id}/runs`, {});
    assert.equal(run.status, 201, run.text);
    const ended = await runEnds(run.json.id);
    assert.equal(ended.errorCode, "secret-missing", name + ": the token is not offered as a suite secret");
  }
  assert.deepEqual(fake().runs(), [], "no run reached the launcher with a token");
});

test("AC38, AC45: after a clone the install runs as its own job without the token: install, then browsers; dependencies installing then installed", async () => {
  await fresh();
  const gate = fake().gate();
  fake().script("install", { hold: gate });
  const body = spec({ tokenUsername: USER });
  assert.equal((await connect(body)).status, 201);
  await gate.reached;
  const during = await one(body.name);
  assert.equal(during.git.state, "up-to-date");
  assert.equal(during.git.dependencies, "installing");
  gate.open();
  const done = await idle(body.name);
  assert.equal(done.git.dependencies, "installed");
  assert.equal(done.git.dependenciesReason, null);
  assert.deepEqual(fake().jobs().map((job) => job.body!.op), ["clone", "install", "browsers"]);
  for (const job of fake().jobs().slice(1)) {
    assert.equal(job.env?.TB_GIT_TOKEN, undefined, job.body!.op + ": no token in its environment");
    assert.equal(job.env?.TB_GIT_USERNAME, undefined);
    assert.deepEqual(Object.keys(job.body!).sort(), ["jobId", "op", "repository"]);
    assert.equal(job.body!.repository, "/data/repos/" + body.folder);
    clean(String(job.body!.op), job.raw);
  }
});

test("AC39, AC41: a token change answers 200 without a token and starts no job; the next clone uses the new token and oauth2 when no user name comes", async () => {
  await fresh();
  fake().script("clone", { exit: 10 });
  const body = spec({ tokenUsername: USER });
  assert.equal((await connect(body)).status, 201);
  const failed = await idle(body.name);
  for (const username of [{}, { tokenUsername: "" }, { tokenUsername: null }]) {
    fake().requests.length = 0;
    const reply = await hosted.call(as("lead.one"), "PUT", `/repositories/${failed.id}/git`, { token: NEW_TOKEN, ...username });
    assert.equal(reply.status, 200, reply.text);
    clean("token change", reply.text);
    assert.deepEqual(fake().jobs(), [], "a token change alone starts no job");
    fake().script("clone", { exit: 10 });
    assert.equal((await hosted.call(as("lead.one"), "POST", `/repositories/${failed.id}/git/jobs`, { kind: "clone" })).status, 202);
    await idle(body.name);
    const job = fake().jobs("clone").at(-1)!;
    assert.equal(job.env?.TB_GIT_TOKEN, NEW_TOKEN, "the old token is no longer used");
    assert.equal(job.env?.TB_GIT_USERNAME, "oauth2", "an empty user name means the default, not the old one");
  }
});

test("AC40: a token change with a new user name: Try again authenticates with the new token and the new user name", async () => {
  await fresh();
  fake().script("clone", { exit: 10 });
  const body = spec({ tokenUsername: USER });
  assert.equal((await connect(body)).status, 201);
  const failed = await idle(body.name);
  assert.equal((await hosted.call(as("lead.one"), "PUT", `/repositories/${failed.id}/git`, { token: NEW_TOKEN, tokenUsername: NEW_USER })).status, 200);
  assert.equal((await hosted.call(as("lead.one"), "POST", `/repositories/${failed.id}/git/jobs`, { kind: "clone" })).status, 202);
  await idle(body.name);
  const job = fake().jobs("clone").at(-1)!;
  assert.deepEqual([job.env?.TB_GIT_TOKEN, job.env?.TB_GIT_USERNAME], [NEW_TOKEN, NEW_USER]);
});

test("AC42: a user name without a token, or a new address without a token, answers 400 token-required and sends nothing", async () => {
  await fresh();
  const body = spec({ tokenUsername: USER });
  assert.equal((await connect(body)).status, 201);
  const done = await idle(body.name);
  fake().requests.length = 0;
  for (const change of [{ url: `${ADDRESS}elsewhere.git` }, { url: `${ADDRESS}elsewhere.git`, tokenUsername: "x" }, { tokenUsername: NEW_USER }]) {
    const reply = await hosted.call(as("lead.one"), "PUT", `/repositories/${done.id}/git`, change);
    assert.deepEqual([reply.status, reply.json.error, reply.json.field], [400, "token-required", "token"], JSON.stringify(change));
    clean("error", reply.text);
  }
  assert.deepEqual(fake().jobs(), []);
  assert.equal((await one(body.name)).git.url, body.url, "the address did not change");
});

test("AC43, AC44: a new address with a new token and no user name clones as oauth2, not fresh, and ends up-to-date with the new commit", async () => {
  await fresh();
  const body = spec({ tokenUsername: USER });
  assert.equal((await connect(body)).status, 201);
  const done = await idle(body.name);
  fake().requests.length = 0;
  fake().script("clone", { lines: [resultLine("main", full("444444444444"))] });
  const moved = `${ADDRESS}moved-${seq}.git`;
  const reply = await hosted.call(as("lead.one"), "PUT", `/repositories/${done.id}/git`, { url: moved, token: NEW_TOKEN });
  assert.equal(reply.status, 200, reply.text);
  assert.ok(["waiting", "cloning"].includes(reply.json.git.state), reply.json.git.state);
  clean("address change", reply.text);
  const after = await idle(body.name);
  assert.equal(after.git.state, "up-to-date");
  assert.equal(after.git.url, moved);
  assert.equal(after.git.commit, "444444444444");
  const job = fake().jobs("clone")[0]!;
  assert.equal(job.body!.url, moved);
  assert.equal(job.body!.fresh, false, "the folder is reused");
  assert.equal(job.env?.TB_GIT_TOKEN, NEW_TOKEN);
  assert.equal(job.env?.TB_GIT_USERNAME, "oauth2", "never the earlier user name");
  // The same host list applies to a new address.
  const refused = await hosted.call(as("lead.one"), "PUT", `/repositories/${done.id}/git`, { url: "https://evil.example.org/g/p.git", token: NEW_TOKEN });
  assert.deepEqual([refused.status, refused.json.error], [400, "host-not-allowed"]);
});

test("AC46, AC47, AC48, AC49: no lockfile gives manual, no Playwright still installed, a failing install gives install-failed; Install again works from failed and manual", async () => {
  await fresh();
  // No lockfile.
  fake().script("install", { refuse: { status: 400, error: "no-lockfile" } });
  const manual = spec();
  assert.equal((await connect(manual)).status, 201);
  let row = await idle(manual.name);
  assert.deepEqual([row.git.state, row.git.dependencies, row.git.dependenciesReason], ["up-to-date", "manual", "no-lockfile"]);
  assert.deepEqual(fake().jobs("browsers"), [], "no browsers step without an install");
  // No Playwright in the checkout: the install is still installed.
  fake().script("browsers", { refuse: { status: 400, error: "tool-not-installed" } });
  const plain = spec();
  assert.equal((await connect(plain)).status, 201);
  row = await idle(plain.name);
  assert.deepEqual([row.git.dependencies, row.git.dependenciesReason], ["installed", null]);
  // A failing install.
  fake().script("install", { exit: 1, lines: [["stderr", "ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE\n"]] });
  const failing = spec();
  assert.equal((await connect(failing)).status, 201);
  row = await idle(failing.name);
  assert.deepEqual([row.git.state, row.git.dependencies, row.git.dependenciesReason], ["up-to-date", "failed", "install-failed"]);
  assert.equal(row.git.ready, true, "a failed install leaves the code ready");
  // Install again, from failed and from manual.
  for (const name of [failing.name, manual.name]) {
    const target = await one(name);
    fake().requests.length = 0;
    const reply = await hosted.call(as("starter.one"), "POST", `/repositories/${target.id}/git/jobs`, { kind: "install" });
    assert.equal(reply.status, 202, reply.text);
    assert.ok(["waiting", "installing"].includes(reply.json.git.dependencies), reply.json.git.dependencies);
    const after = await idle(name);
    assert.equal(after.git.dependencies, "installed", name);
    assert.deepEqual(fake().jobs().map((job) => job.body!.op), ["install", "browsers"]);
  }
  // Install on a repository with no checkout is refused.
  fake().script("clone", { exit: 10 });
  const none = spec();
  assert.equal((await connect(none)).status, 201);
  const empty = await idle(none.name);
  const refused = await hosted.call(as("lead.one"), "POST", `/repositories/${empty.id}/git/jobs`, { kind: "install" });
  assert.deepEqual([refused.status, refused.json.error], [409, "repository-not-ready"]);
  assert.equal((await hosted.call(as("lead.one"), "POST", `/repositories/${empty.id}/git/jobs`, { kind: "bogus" })).json.error, "invalid");
});

test("AC50: while a clone or install runs, another job, a change, a disconnect and a delete answer 409 repository-busy", async () => {
  await fresh();
  const gate = fake().gate();
  fake().script("clone", { hold: gate, lines: [resultLine("main", full("555555555555"))] });
  const body = spec();
  const created = await connect(body);
  assert.equal(created.status, 201);
  await gate.reached;
  const id = created.json.id;
  const lead = as("lead.one");
  for (const [method, path, payload] of [
    ["POST", `/repositories/${id}/git/jobs`, { kind: "clone" }],
    ["POST", `/repositories/${id}/git/jobs`, { kind: "install" }],
    ["PUT", `/repositories/${id}/git`, { token: NEW_TOKEN }],
    ["DELETE", `/repositories/${id}/git`, undefined],
    ["DELETE", `/repositories/${id}`, undefined],
  ] as const) {
    const reply = await hosted.call(lead, method, path, payload);
    assert.deepEqual([reply.status, reply.json?.error], [409, "repository-busy"], method + " " + path);
  }
  gate.open();
  await idle(body.name);
  // The same while the install runs.
  const install = fake().gate();
  fake().script("install", { hold: install });
  assert.equal((await hosted.call(lead, "POST", `/repositories/${id}/git/jobs`, { kind: "install" })).status, 202);
  await install.reached;
  assert.equal((await hosted.call(lead, "POST", `/repositories/${id}/git/jobs`, { kind: "install" })).json.error, "repository-busy");
  install.open();
  await idle(body.name);
});

test("AC51: another job holds the one slot: the second is waiting, starts when the first ends, and the first is not disturbed", async () => {
  await fresh();
  const gate = fake().gate();
  fake().script("clone", { hold: gate, lines: [resultLine("main", full("666666666666"))] });
  const first = spec();
  const second = spec();
  assert.equal((await connect(first)).json.git.state, "cloning");
  await gate.reached;
  const waiting = await connect(second);
  assert.equal(waiting.status, 201);
  assert.equal(waiting.json.git.state, "waiting");
  assert.equal(waiting.json.git.dependencies, "none");
  assert.equal(fake().jobs("clone").length, 1, "only one container at a time");
  gate.open();
  await idle(first.name);
  const done = await idle(second.name);
  assert.equal(done.git.state, "up-to-date");
  const ops = fake().jobs().map((job) => job.body!.op + ":" + String(job.body!.repository).split("/").pop());
  assert.deepEqual(ops, [`clone:${first.folder}`, `install:${first.folder}`, `browsers:${first.folder}`, `clone:${second.folder}`, `install:${second.folder}`, `browsers:${second.folder}`], "a job holds the slot for its whole sequence");
});

test("AC52, AC53: members see the last 50 redacted output lines of a failed clone; a Viewer and an external account see the state and the reason only", async () => {
  await fresh();
  assert.equal((await hosted.call(as("lead.one"), "PUT", `/projects/${P()}/secrets`, { name: "API_TOKEN", value: SECRET })).status, 200);
  const lines: Array<["stderr", string]> = [];
  for (let n = 1; n <= 60; n++) lines.push(["stderr", `progress ${n}\n`]);
  lines.push(["stderr", "x".repeat(2000) + "\n"]);
  lines.push(["stderr", `leak token ${TOKEN}\n`], ["stderr", `leak pair ${USER}:${TOKEN}\n`]);
  lines.push(["stderr", `leak basic ${b64(USER + ":" + TOKEN)}\n`], ["stderr", `leak secret ${SECRET}\n`]);
  for (let n = 61; n <= 80; n++) lines.push(["stderr", `progress ${n}\n`]);
  lines.push(["stderr", "fatal: Authentication failed for 'https://gitlab.example.com/group/x.git/'\n"]);
  fake().script("clone", { lines, exit: 10 });
  const body = spec({ tokenUsername: USER });
  assert.equal((await connect(body)).status, 201);
  await idle(body.name);
  const roleLessOne = async (account: string) => (await one(body.name, account)).git;
  for (const account of ["lead.one", "member.one", "starter.one", "settings.one", "cases.one", "admin"]) {
    const git = await roleLessOne(account);
    assert.ok(Array.isArray(git.output), account + " sees output");
    assert.equal(git.output.length, 50, account);
    assert.equal(git.output.at(-1), "fatal: Authentication failed for 'https://gitlab.example.com/group/x.git/'");
    assert.ok(git.output.every((line: string) => line.length <= 500), account + ": each line is cut to 500 characters");
    const text = git.output.join("\n");
    for (const needle of ENCODED) assert.ok(!text.includes(needle), account + " output holds " + needle.slice(0, 12));
    assert.ok(text.includes("[secret]"), "redaction leaves a marker");
    assert.equal(git.reason, "authentication-failed");
  }
  const viewer = await roleLessOne("viewer.one");
  assert.equal(viewer.state, "failed");
  assert.equal(viewer.reason, "authentication-failed");
  for (const key of ["output", "url", "branch", "checkedOutBranch", "commit", "tokenUsername"]) assert.ok(!(key in viewer), "a Viewer's git has no " + key);
  const states = (await hosted.call(as("client.qa"), "GET", `/projects/${P()}/repository-states`)).json as any[];
  const external = states.at(-1);
  assert.equal(external.reason, "authentication-failed");
  assert.deepEqual(Object.keys(external).sort(), ["dependencies", "dependenciesReason", "presence", "reason", "state"]);
  assert.equal((await hosted.call(as("client.qa"), "GET", `/projects/${P()}/repositories`)).status, 403);
});

test("AC54, AC55, AC57: presence is on-vm, missing, not-runnable, or unknown when the runner is down (never missing); POST repositories refuses another location", async () => {
  await fresh();
  const body = spec();
  assert.equal((await connect(body)).status, 201);
  await idle(body.name);
  const hand = "hand-ok-" + ++seq;
  const old = "old-" + seq;
  const legacy = await hosted.call(as("lead.one"), "POST", `/projects/${P()}/repositories`, { name: hand, location: "/data/repos/" + hand });
  assert.equal(legacy.status, 201, legacy.text);
  for (const location of ["/srv/x", "https://gitlab.example.com/g/p.git", "/data/repos/a/b", "/data/repos/", "/data/repos/../etc", "/data/repos/-x", "/data/repos/a b", "relative/path", ""]) {
    const reply = await hosted.call(as("lead.one"), "POST", `/projects/${P()}/repositories`, { name: "bad-" + ++seq, location });
    assert.deepEqual([reply.status, reply.json.error, reply.json.field], [400, "invalid-location", "location"], location);
  }
  hosted.sqlite((db) => db.prepare("INSERT INTO repositories (id, project_id, name, location, default_branch, protected_branches, created_at) VALUES (?, ?, ?, ?, 'main', '[]', ?)")
    .run(crypto.randomUUID(), P(), old, "/srv/old", new Date().toISOString()), false);
  fake().repositories.set(hand, { origin: null, managed: false });
  const presence = async () => Object.fromEntries((await list()).map((item) => [item.name, item.presence]));
  const found = await presence();
  assert.equal(found[body.name], "on-vm");
  assert.equal(found[hand], "on-vm");
  assert.equal(found[old], "not-runnable");
  fake().repositories.delete(body.folder);
  assert.equal((await presence())[body.name], "missing");
  fake().down = true;
  const unknown = await presence();
  assert.equal(unknown[body.name], "unknown");
  assert.equal(unknown[hand], "unknown");
  assert.equal(unknown[old], "not-runnable", "a location the runner cannot serve is not a question for it");
  assert.ok(Object.values(unknown).every((value) => value !== "missing"), "never missing while the runner is down");
  const states = (await hosted.call(as("client.qa"), "GET", `/projects/${P()}/repository-states`)).json as any[];
  assert.ok(states.every((item) => item.presence !== "missing"));
  fake().down = false;
});

test("AC56: a hand-cloned repository shows git null and on-vm, and a run on it is accepted as before", async () => {
  await fresh();
  const name = "hand-" + ++seq;
  const created = await hosted.call(as("lead.one"), "POST", `/projects/${P()}/repositories`, { name, location: "/data/repos/" + name });
  assert.equal(created.status, 201);
  assert.ok(created.json.git === null || created.json.git === undefined, "not connected: no git state");
  fake().repositories.set(name, { origin: null, managed: false });
  const row = await one(name);
  assert.equal(row.git, null);
  assert.equal(row.presence, "on-vm");
  const states = (await hosted.call(as("client.qa"), "GET", `/projects/${P()}/repository-states`)).json as any[];
  assert.deepEqual(states.at(-1), { presence: "on-vm", state: null, reason: null, dependencies: null, dependenciesReason: null });
  const suite = await hosted.call(as("lead.one"), "POST", `/projects/${P()}/suites`, { name: "hand-suite-" + seq, kind: "vitest", repositoryId: row.id });
  const run = await hosted.call(as("lead.one"), "POST", `/suites/${suite.json.id}/runs`, {});
  assert.equal(run.status, 201, "no repository-not-ready for a hand clone: " + run.text);
  await runEnds(run.json.id);
});

test("AC25, AC56: connecting a hand-cloned row with the same address adopts it; a different origin answers 409", async () => {
  await fresh();
  const name = "hand-" + ++seq;
  const created = await hosted.call(as("lead.one"), "POST", `/projects/${P()}/repositories`, { name, location: "/data/repos/" + name });
  const url = `${ADDRESS}${name}.git`;
  fake().repositories.set(name, { origin: "https://gitlab.example.com/group/else.git", managed: false });
  const refused = await hosted.call(as("lead.one"), "PUT", `/repositories/${created.json.id}/git`, { url, token: TOKEN });
  assert.deepEqual([refused.status, refused.json.error], [409, "folder-in-use"]);
  assert.deepEqual(fake().jobs(), []);
  const missing = await hosted.call(as("lead.one"), "PUT", `/repositories/${created.json.id}/git`, { url });
  assert.deepEqual([missing.status, missing.json.error], [400, "required"], "a hand row needs a token to connect");
  fake().repositories.set(name, { origin: url, managed: false });
  const ok = await hosted.call(as("lead.one"), "PUT", `/repositories/${created.json.id}/git`, { url, token: TOKEN, tokenUsername: USER });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.git.state, "adopted");
  clean("connect existing", ok.text);
  await idle(name);
  // A hand row with another location than /data/repos/<name> cannot be connected.
  hosted.sqlite((db) => db.prepare("INSERT INTO repositories (id, project_id, name, location, default_branch, protected_branches, created_at) VALUES ('77777777-7777-4777-8777-777777777777', ?, ?, '/srv/legacy', 'main', '[]', ?)")
    .run(P(), "legacy-" + seq, new Date().toISOString()), false);
  const legacy = await hosted.call(as("lead.one"), "PUT", `/repositories/77777777-7777-4777-8777-777777777777/git`, { url, token: TOKEN });
  assert.deepEqual([legacy.status, legacy.json.error], [400, "invalid-location"]);
});

test("AC58: a run on a connected repository that is cloning, waiting or failed answers 409 repository-not-ready at start; ready, it is accepted", async () => {
  await fresh();
  const gate = fake().gate();
  fake().script("clone", { hold: gate, lines: [resultLine("main", full("777777777777"))] });
  const body = spec();
  const created = await connect(body);
  const suite = await hosted.call(as("lead.one"), "POST", `/projects/${P()}/suites`, { name: "suite-" + seq, kind: "vitest", repositoryId: created.json.id });
  assert.equal(suite.status, 201, suite.text);
  await gate.reached;
  const second = spec();
  const waiting = await connect(second);
  const suiteTwo = await hosted.call(as("lead.one"), "POST", `/projects/${P()}/suites`, { name: "suite-two-" + seq, kind: "vitest", repositoryId: waiting.json.id });
  for (const target of [suite, suiteTwo]) {
    const reply = await hosted.call(as("lead.one"), "POST", `/suites/${target.json.id}/runs`, {});
    assert.deepEqual([reply.status, reply.json.error], [409, "repository-not-ready"], "cloning or waiting");
  }
  gate.open();
  await idle(second.name);
  fake().script("clone", { exit: 11 });
  const failing = spec();
  const failedRow = await connect(failing);
  const suiteThree = await hosted.call(as("lead.one"), "POST", `/projects/${P()}/suites`, { name: "suite-three-" + seq, kind: "vitest", repositoryId: failedRow.json.id });
  await idle(failing.name);
  assert.equal((await hosted.call(as("lead.one"), "POST", `/suites/${suiteThree.json.id}/runs`, {})).json.error, "repository-not-ready");
  const accepted = await hosted.call(as("lead.one"), "POST", `/suites/${suite.json.id}/runs`, {});
  assert.equal(accepted.status, 201, accepted.text);
  await runEnds(accepted.json.id);
});

test("AC59, AC60: disconnect and delete remove the stored credentials, leave the checkout alone and send nothing to the launcher", async () => {
  await fresh();
  const count = (id: string) => hosted.sqlite((db) => (db.prepare("SELECT count(*) AS n FROM repository_git WHERE repository_id = ?").get(id) as { n: number }).n);
  const body = spec({ tokenUsername: USER });
  const created = await connect(body);
  const row = await idle(body.name);
  assert.equal(count(row.id), 1);
  fake().requests.length = 0;
  const disconnect = await hosted.call(as("lead.one"), "DELETE", `/repositories/${row.id}/git`);
  assert.equal(disconnect.status, 204);
  assert.equal(count(row.id), 0, "the token row, sealed token included, is gone");
  const after = await one(body.name);
  assert.equal(after.git, null, "the repository stays, not connected");
  assert.equal(after.presence, "on-vm", "the checkout stays on the VM");
  assert.deepEqual(fake().requests.filter((request) => request.method === "POST"), []);
  assert.equal((await hosted.call(as("lead.one"), "POST", `/repositories/${row.id}/git/jobs`, { kind: "install" })).status, 404);
  assert.equal((await hosted.call(as("lead.one"), "DELETE", `/repositories/${row.id}/git`)).status, 404, "not connected any more");
  assert.equal((await hosted.call(as("lead.one"), "PUT", `/repositories/${row.id}/git`, { token: NEW_TOKEN })).status, 400);

  const second = spec({ tokenUsername: USER });
  const other = await connect(second);
  const row2 = await idle(second.name);
  fake().requests.length = 0;
  assert.equal((await hosted.call(as("lead.one"), "DELETE", `/repositories/${row2.id}`)).status, 204);
  assert.equal(count(row2.id), 0, "delete takes the credentials with it");
  assert.deepEqual(fake().requests.filter((request) => request.method === "POST"), []);
  assert.equal(other.status, 201);
  assert.equal(created.status, 201);
});

test("AC61, AC62, AC64: Viewer, Member and a role without settings.manage answer 403 on connect, change and disconnect; neither permission: 403 on jobs; external: 403 on every write", async () => {
  await fresh();
  const body = spec();
  assert.equal((await connect(body)).status, 201);
  const row = await idle(body.name);
  fake().requests.length = 0;
  for (const account of ["viewer.one", "member.one", "starter.one", "cases.one", "client.qa"]) {
    for (const [method, path, payload] of [
      ["POST", `/projects/${P()}/repositories/connect`, spec()],
      ["PUT", `/repositories/${row.id}/git`, { token: NEW_TOKEN }],
      ["PUT", `/repositories/${row.id}/git`, { url: `${ADDRESS}x.git`, token: NEW_TOKEN }],
      ["DELETE", `/repositories/${row.id}/git`, undefined],
    ] as const) {
      const reply = await hosted.call(as(account), method, path, payload);
      assert.deepEqual([reply.status, reply.json?.error], [403, "forbidden"], account + " " + method + " " + path);
    }
  }
  for (const account of ["viewer.one", "cases.one", "client.qa"])
    for (const kind of ["install", "clone"]) {
      const reply = await hosted.call(as(account), "POST", `/repositories/${row.id}/git/jobs`, { kind });
      assert.deepEqual([reply.status, reply.json?.error], [403, "forbidden"], account + " " + kind);
    }
  assert.deepEqual(fake().jobs(), [], "refused calls start nothing");
  assert.equal((await one(body.name)).git.url, body.url);
  // A role with runs.start, and one with settings.manage, may install again; the second may also connect.
  for (const account of ["starter.one", "settings.one", "member.one"]) {
    const reply = await hosted.call(as(account), "POST", `/repositories/${row.id}/git/jobs`, { kind: "install" });
    assert.equal(reply.status, 202, account + ": " + reply.text);
    await idle(body.name);
  }
  const custom = await connect(spec(), "settings.one");
  assert.equal(custom.status, 201, "a custom role with settings.manage may connect: " + custom.text);
  await idle(custom.json.name);
});

test("AC63: an account that is no member of the project gets 404 on every route of this ticket", async () => {
  await fresh();
  const body = spec();
  assert.equal((await connect(body)).status, 201);
  const row = await idle(body.name);
  fake().requests.length = 0;
  for (const [method, path, payload] of [
    ["POST", `/projects/${P()}/repositories/connect`, spec()],
    ["PUT", `/repositories/${row.id}/git`, { token: NEW_TOKEN }],
    ["DELETE", `/repositories/${row.id}/git`, undefined],
    ["POST", `/repositories/${row.id}/git/jobs`, { kind: "install" }],
    ["GET", `/projects/${P()}/repository-states`, undefined],
  ] as const)
    for (const account of ["outsider", "lead.two"]) {
      const reply = await hosted.call(as(account), method, path, payload);
      assert.equal(reply.status, 404, account + " " + method + " " + path);
    }
  assert.deepEqual(fake().jobs(), []);
});

test("AC65: an external account reads each repository's state and reason only: five fields, creation order, nothing else", async () => {
  await fresh();
  const names: string[] = [];
  for (const exit of [10, 0, 11]) {
    fake().script("clone", exit === 0 ? { lines: [resultLine("main", full("888888888888"))] } : { exit });
    const body = spec({ branch: "secret-branch", tokenUsername: USER });
    assert.equal((await connect(body)).status, 201);
    await idle(body.name);
    names.push(body.name);
  }
  const reply = await hosted.call(as("client.qa"), "GET", `/projects/${P()}/repository-states`);
  assert.equal(reply.status, 200);
  const states = reply.json as Array<Record<string, unknown>>;
  const all = await list();
  assert.equal(states.length, all.length);
  for (const item of states) assert.deepEqual(Object.keys(item).sort(), ["dependencies", "dependenciesReason", "presence", "reason", "state"]);
  const tail = states.slice(-3);
  assert.deepEqual(tail.map((item) => item.reason), ["authentication-failed", null, "repository-not-found"], "creation order, not by name");
  assert.equal(tail[1]!.state, "up-to-date");
  assert.equal(tail[1]!.dependencies, "installed");
  for (const text of [reply.text])
    for (const secret of ["secret-branch", "gitlab.example.com", "/data/repos", "web-", "repo-", "888888888888", "main"]) assert.ok(!text.includes(secret), "state route leaks " + secret);
  assert.equal((await hosted.call(as("client.qa"), "GET", `/projects/${P()}/repositories`)).status, 403);
  for (const [method, path, payload] of [
    ["POST", `/projects/${P()}/repositories/connect`, spec()],
    ["PUT", `/repositories/${all[0].id}/git`, { token: NEW_TOKEN }],
    ["DELETE", `/repositories/${all[0].id}/git`, undefined],
    ["POST", `/repositories/${all[0].id}/git/jobs`, { kind: "install" }],
  ] as const)
    assert.equal((await hosted.call(as("client.qa"), method, path, payload)).status, 403, method + " " + path);
});

test("AC66: an admin who is no member of the project connects, changes, installs and disconnects", async () => {
  await fresh();
  const body = spec();
  const outsiderProject = (await hosted.call(as("admin"), "POST", "/projects", { name: "Admin-less " + seq, lead: "lead.two" })).json.id as string;
  const created = await hosted.call(as("admin"), "POST", `/projects/${outsiderProject}/repositories/connect`, body);
  assert.equal(created.status, 201, created.text);
  const find = async () => ((await hosted.call(as("admin"), "GET", `/projects/${outsiderProject}/repositories`)).json as any[])[0];
  await until("idle", async () => !busy(await find()));
  const id = created.json.id;
  assert.equal((await hosted.call(as("admin"), "PUT", `/repositories/${id}/git`, { token: NEW_TOKEN })).status, 200);
  assert.equal((await hosted.call(as("admin"), "POST", `/repositories/${id}/git/jobs`, { kind: "install" })).status, 202);
  await until("idle", async () => !busy(await find()));
  assert.equal((await hosted.call(as("admin"), "GET", `/projects/${outsiderProject}/repository-states`)).status, 200);
  assert.equal((await hosted.call(as("admin"), "DELETE", `/repositories/${id}/git`)).status, 204);
});

test("AC67: connect, token change, address change, disconnect and each install and clone leave one audit entry with project, repository, user and outcome, and no token or user name", async () => {
  await fresh();
  const body = spec({ tokenUsername: USER });
  assert.equal((await connect(body)).status, 201);
  const row = await idle(body.name);
  const lead = as("lead.one");
  assert.equal((await hosted.call(lead, "PUT", `/repositories/${row.id}/git`, { token: NEW_TOKEN, tokenUsername: NEW_USER })).status, 200);
  assert.equal((await hosted.call(as("starter.one"), "POST", `/repositories/${row.id}/git/jobs`, { kind: "install" })).status, 202);
  await idle(body.name);
  assert.equal((await hosted.call(lead, "PUT", `/repositories/${row.id}/git`, { url: `${ADDRESS}audit-${seq}.git`, token: NEW_TOKEN })).status, 200);
  await idle(body.name);
  assert.equal((await hosted.call(lead, "DELETE", `/repositories/${row.id}/git`)).status, 204);
  const audit = await hosted.call(as("admin"), "GET", "/audit?limit=500");
  clean("audit", audit.text);
  const mine = (audit.json as Array<{ action: string; detail: Record<string, unknown> }>).filter((entry) => entry.detail.repository === body.name);
  const count = (action: string) => mine.filter((entry) => entry.action === action);
  assert.equal(count("repository.connect").length, 1);
  assert.equal(count("repository.token-change").length, 1);
  assert.equal(count("repository.address-change").length, 1);
  assert.equal(count("repository.disconnect").length, 1);
  assert.equal(count("repository.clone").length, 2, "the first clone and the one after the address change");
  assert.equal(count("repository.install").length, 3, "after each clone and the manual install again");
  for (const entry of mine) {
    assert.equal(entry.detail.projectId, P(), entry.action);
    assert.equal(typeof entry.detail.outcome, "string", entry.action + " has an outcome");
    assert.ok(String(entry.detail.outcome).length > 0, entry.action);
    assert.ok(["lead.one", "starter.one"].includes(String(entry.detail.user)), entry.action + " names the acting account: " + entry.detail.user);
  }
  assert.equal(count("repository.connect")[0]!.detail.user, "lead.one");
  assert.equal(count("repository.install").some((entry) => entry.detail.user === "starter.one"), true, "the account that asked for the install");
});

test("AC75: local mode: the new routes answer 404, the list and POST repositories are as before, nothing is stored or cloned", async () => {
  const local = await new Instance({ local: true }).open();
  try {
    const cookie = await local.login("local");
    const project = (await local.call(cookie, "POST", "/projects", { name: "Local" })).json.id as string;
    const created = await local.call(cookie, "POST", `/projects/${project}/repositories`, { name: "sample", location: "/srv/anywhere/sample" });
    assert.equal(created.status, 201, created.text);
    // TB-095: a local repository with an absolute folder also carries its `setup` view; hosted keeps the old shape (the tests above).
    assert.deepEqual(Object.keys(created.json).sort(), ["defaultBranch", "id", "location", "name", "projectId", "protectedBranches"]);
    const listed = (await local.call(cookie, "GET", `/projects/${project}/repositories`)).json;
    assert.deepEqual(Object.keys(listed[0]).sort(), ["defaultBranch", "id", "location", "name", "projectId", "protectedBranches", "setup"], "no new field in local responses but setup (TB-095)");
    for (const [method, path, payload] of [
      ["POST", `/projects/${project}/repositories/connect`, spec()],
      ["PUT", `/repositories/${created.json.id}/git`, { token: TOKEN }],
      ["DELETE", `/repositories/${created.json.id}/git`, undefined],
      ["POST", `/repositories/${created.json.id}/git/jobs`, { kind: "clone" }],
      ["GET", `/projects/${project}/repository-states`, undefined],
    ] as const) {
      const reply = await local.call(cookie, method, path, payload);
      assert.deepEqual([reply.status, reply.json?.error], [404, "not-found"], method + " " + path);
    }
    assert.deepEqual(local.fake.requests, []);
    assert.equal(local.sqlite((db) => (db.prepare("SELECT count(*) AS n FROM repository_git").get() as { n: number }).n), 0);
    assert.equal((await local.call(cookie, "DELETE", `/repositories/${created.json.id}`)).status, 204);
  } finally {
    await local.close();
  }
});

const sealedOf = (id: string) => hosted.sqlite((db) => (db.prepare("SELECT token_sealed AS sealed FROM repository_git WHERE repository_id = ?").get(id) as { sealed: Uint8Array | string } | undefined)?.sealed ?? null);
const cloneJobs = () => fake().jobs("clone");

test("TB-003 fix 1: a managed checkout from an earlier connection is never cloned fresh: Try again after a rejected token, and an address change, send fresh:false", async () => {
  await fresh();
  // Rejected token over an existing managed checkout.
  const body = spec();
  fake().repositories.set(body.folder, { origin: body.url, managed: true });
  fake().script("clone", { exit: 10 });
  assert.equal((await connect(body)).status, 201);
  const failed = await idle(body.name);
  assert.deepEqual([failed.git.state, failed.git.reason, failed.git.commit ?? null], ["failed", "authentication-failed", null]);
  assert.equal(cloneJobs()[0]!.body!.fresh, false, "connect over a managed folder");
  assert.equal((await hosted.call(as("lead.one"), "POST", `/repositories/${failed.id}/git/jobs`, { kind: "clone" })).status, 202);
  await idle(body.name);
  assert.equal(cloneJobs().length, 2);
  assert.equal(cloneJobs()[1]!.body!.fresh, false, "Try again with the folder on the VM");
  assert.ok(fake().repositories.get(body.folder)?.managed, "the folder is still there");
  // An address change with a new token, still no good commit.
  fake().script("clone", { exit: 10 });
  const moved = `${ADDRESS}moved-${seq}.git`;
  const change = await hosted.call(as("lead.one"), "PUT", `/repositories/${failed.id}/git`, { url: moved, token: NEW_TOKEN });
  assert.equal(change.status, 200, change.text);
  await idle(body.name);
  assert.equal(cloneJobs().length, 3);
  assert.equal(cloneJobs()[2]!.body!.url, moved);
  assert.equal(cloneJobs()[2]!.body!.fresh, false, "address change with the folder on the VM");
});

test("TB-003 fix 1: a clone into an absent folder is fresh, also on Try again; with presence unreadable at job time it is never fresh", async () => {
  await fresh();
  fake().script("clone", { exit: 13 });
  const body = spec();
  assert.equal((await connect(body)).status, 201);
  const failed = await idle(body.name);
  assert.equal(cloneJobs()[0]!.body!.fresh, true, "absent folder: first clone");
  assert.equal(fake().repositories.has(body.folder), false);
  fake().script("clone", { exit: 13 });
  assert.equal((await hosted.call(as("lead.one"), "POST", `/repositories/${failed.id}/git/jobs`, { kind: "clone" })).status, 202);
  await idle(body.name);
  assert.equal(cloneJobs()[1]!.body!.fresh, true, "absent folder: Try again");
  // The launcher answers jobs but cannot say what is in the folder: no fresh clone may be sent.
  fake().requests.length = 0;
  fake().presenceDown = true;
  const unsure = await hosted.call(as("lead.one"), "POST", `/repositories/${failed.id}/git/jobs`, { kind: "clone" });
  assert.ok([202, 503].includes(unsure.status), "Try again with presence unknown: " + unsure.status + " " + unsure.text);
  await until("no job to be waiting", async () => !busy(await one(body.name)));
  for (const job of cloneJobs()) assert.notEqual(job.body!.fresh, true, "fresh:true while presence is unknown");
  const moved = await hosted.call(as("lead.one"), "PUT", `/repositories/${failed.id}/git`, { url: `${ADDRESS}elsewhere-${seq}.git`, token: NEW_TOKEN });
  assert.ok([200, 503].includes(moved.status), "address change with presence unknown: " + moved.status + " " + moved.text);
  await until("no job to be waiting", async () => !busy(await one(body.name)));
  for (const job of cloneJobs()) assert.notEqual(job.body!.fresh, true, "fresh:true while presence is unknown (address change)");
  fake().presenceDown = false;
});

test("TB-003 fix 2: a folder of a deleted repository of another project is not taken by a second project; the first project may reconnect it", async () => {
  await fresh();
  const body = spec();
  assert.equal((await connect(body)).status, 201);
  const row = await idle(body.name);
  assert.equal((await hosted.call(as("lead.one"), "DELETE", `/repositories/${row.id}`)).status, 204);
  assert.equal(fake().repositories.get(body.folder)?.managed, true, "the folder stays on the VM");
  const otherLead = as("lead.two");
  const inB = async (extra: Record<string, unknown>) => {
    fake().requests.length = 0;
    const reply = await connect({ ...body, name: "taken-" + ++seq, ...extra }, "lead.two", world.ids.B);
    assert.deepEqual([reply.status, reply.json.error], [409, "folder-in-use"], JSON.stringify(extra) + " " + reply.text);
    assert.deepEqual(fake().requests.filter((request) => request.method === "POST"), [], "nothing sent to the launcher");
  };
  // Managed clone path: the folder is Test Bench's own with the same origin.
  await inB({});
  // Adopt path: a hand clone with a matching origin.
  fake().repositories.set(body.folder, { origin: body.url, managed: false });
  await inB({});
  // A hand row of project B at that location, connected afterwards.
  const hand = await hosted.call(otherLead, "POST", `/projects/${world.ids.B}/repositories`, { name: "hand-b-" + ++seq, location: "/data/repos/" + body.folder });
  if (hand.status === 201) {
    fake().requests.length = 0;
    const put = await hosted.call(otherLead, "PUT", `/repositories/${hand.json.id}/git`, { url: body.url, token: TOKEN });
    assert.deepEqual([put.status, put.json.error], [409, "folder-in-use"], put.text);
    assert.deepEqual(fake().requests.filter((request) => request.method === "POST"), []);
    assert.equal((await hosted.call(otherLead, "DELETE", `/repositories/${hand.json.id}`)).status, 204, "B's hand row would block A's own reconnect");
  }
  assert.equal((await list("admin", world.ids.B)).filter((item) => item.location === "/data/repos/" + body.folder && item.git).length, 0, "nothing stored for B");
  // Project A itself reconnects its own folder.
  fake().repositories.set(body.folder, { origin: body.url, managed: true });
  const again = await connect({ ...body, name: "again-" + ++seq });
  assert.equal(again.status, 201, again.text);
  const done = await idle(again.json.name);
  assert.equal(done.git.state, "up-to-date");
  assert.equal(cloneJobs().at(-1)!.body!.fresh, false);
});

test("TB-003 fix 3: a token of fewer than 8 characters answers 400 invalid-token on connect, connect-existing, token change and address change; nothing stored or sent; 8 is accepted", async () => {
  await fresh();
  const count = (await list()).length;
  for (const token of ["a", "short", "1234567", "oauth2"]) {
    const reply = await connect(spec({ token }));
    assert.deepEqual([reply.status, reply.json.error, reply.json.field], [400, "invalid-token", "token"], token);
  }
  assert.equal((await list()).length, count);
  assert.deepEqual(fake().jobs(), []);
  // A hand row.
  const name = "hand-short-" + ++seq;
  const hand = await hosted.call(as("lead.one"), "POST", `/projects/${P()}/repositories`, { name, location: "/data/repos/" + name });
  const connectHand = await hosted.call(as("lead.one"), "PUT", `/repositories/${hand.json.id}/git`, { url: `${ADDRESS}${name}.git`, token: "1234567" });
  assert.deepEqual([connectHand.status, connectHand.json.error, connectHand.json.field], [400, "invalid-token", "token"]);
  assert.equal(sealedOf(hand.json.id), null, "nothing stored for the hand row");
  assert.deepEqual(fake().jobs(), []);
  // A connected row: the token change and the address change.
  const body = spec();
  assert.equal((await connect(body)).status, 201);
  const row = await idle(body.name);
  const sealed = sealedOf(row.id);
  assert.ok(sealed, "the first token is stored");
  fake().requests.length = 0;
  for (const change of [{ token: "1234567" }, { token: "short", tokenUsername: NEW_USER }, { url: `${ADDRESS}short-${seq}.git`, token: "1234567" }]) {
    const reply = await hosted.call(as("lead.one"), "PUT", `/repositories/${row.id}/git`, change);
    assert.deepEqual([reply.status, reply.json.error, reply.json.field], [400, "invalid-token", "token"], JSON.stringify(change));
  }
  assert.deepEqual(sealedOf(row.id), sealed, "the stored token is unchanged");
  assert.equal((await one(body.name)).git.url, body.url, "the address is unchanged");
  assert.deepEqual(fake().requests.filter((request) => request.method === "POST"), []);
  // The boundary: 8 characters pass.
  const ok = await connect(spec({ token: "12345678" }));
  assert.equal(ok.status, 201, ok.text);
  await idle(ok.json.name);
  assert.equal((await hosted.call(as("lead.one"), "PUT", `/repositories/${row.id}/git`, { token: "abcdefgh" })).status, 200);
});

test("TB-003 fix 4: stored output keeps a bare user name (and words that contain it) and still redacts the token, user:token and their base64 and URL forms", async () => {
  await fresh();
  const token = "glpat/with+special=chars-90817263";
  for (const user of ["ci", "deployer"]) {
    const pair = `${user}:${token}`;
    fake().script("clone", {
      lines: [
        ["stderr", "circle ci runs for the ci user and the deployer role\n"],
        ["stderr", `token ${token} urlenc ${encodeURIComponent(token)} b64 ${b64(token)}\n`],
        ["stderr", `pair ${pair} urlenc ${encodeURIComponent(pair)} b64 ${b64(pair)}\n`],
        ["stderr", `fatal: unable to access 'https://${pair}@gitlab.example.com/group/x.git/'\n`],
      ],
      exit: 10,
    });
    const body = spec({ token, tokenUsername: user });
    assert.equal((await connect(body)).status, 201);
    const failed = await idle(body.name);
    const output: string[] = failed.git.output;
    assert.equal(output[0], "circle ci runs for the ci user and the deployer role", user + ": a bare user name is not redacted");
    const text = output.join("\n");
    for (const needle of [token, encodeURIComponent(token), b64(token), pair, encodeURIComponent(pair), b64(pair)]) assert.ok(!text.includes(needle), user + ": output holds " + needle);
    assert.ok(output[1]!.includes("[secret]") && output[2]!.includes("[secret]") && output[3]!.includes("[secret]"), user + ": redaction leaves a marker");
  }
});

test("TB-003 fix 5: an empty branch connect shows the checked-out branch as the repository's default branch; a named branch stays", async () => {
  await fresh();
  fake().script("clone", { lines: [resultLine("master", full("abcdef012345"))] });
  const empty = spec({ branch: "" });
  assert.equal((await connect(empty)).status, 201);
  const done = await idle(empty.name);
  assert.equal(done.git.checkedOutBranch, "master");
  assert.equal(done.defaultBranch, "master", "the list shows the real default branch");
  fake().script("clone", { lines: [resultLine("release/1.2", full("abcdef012346"))] });
  const named = spec({ branch: "release/1.2" });
  assert.equal((await connect(named)).status, 201);
  assert.equal((await idle(named.name)).defaultBranch, "release/1.2");
});

test("TB-003 fix 6: --git-hosts gitlab.example.com:443 lets a connect to https://gitlab.example.com through; another port is refused", async () => {
  const withPort = await new Instance({ gitHosts: "gitlab.example.com:443" }).open();
  try {
    const w = await populate(withPort);
    const lead = w.who["lead.one"]!;
    const path = `/projects/${w.ids.A}/repositories/connect`;
    const ok = await withPort.call(lead, "POST", path, spec());
    assert.equal(ok.status, 201, ok.text);
    await until("the clone to be sent", () => withPort.fake.jobs("clone").length > 0);
    const other = await withPort.call(lead, "POST", path, spec({ url: "https://gitlab.example.com:8443/group/p.git" }));
    assert.deepEqual([other.status, other.json.error], [400, "host-not-allowed"]);
    const elsewhere = await withPort.call(lead, "POST", path, spec({ url: "https://evil.example.org/group/p.git" }));
    assert.deepEqual([elsewhere.status, elsewhere.json.error], [400, "host-not-allowed"]);
  } finally {
    await withPort.close();
  }
});

test("TB-003 fix 7: deleting a project while an adopt job of its repository is running or queued is refused as busy; after the job it works", async () => {
  await fresh();
  const project = (await hosted.call(as("admin"), "POST", "/projects", { name: "Doomed " + ++seq, lead: "lead.two" })).json.id as string;
  const running = spec();
  const queued = spec();
  for (const body of [running, queued]) fake().repositories.set(body.folder, { origin: body.url, managed: false });
  const gate = fake().gate();
  fake().script("adopt", { hold: gate });
  const first = await connect(running, "admin", project);
  assert.equal(first.status, 201, first.text);
  assert.equal(first.json.git.state, "adopted");
  await gate.reached;
  const second = await connect(queued, "admin", project);
  assert.equal(second.status, 201, second.text);
  assert.equal(fake().jobs("adopt").length, 1, "the second adopt job waits for the slot");
  const refused = await hosted.call(as("admin"), "DELETE", `/projects/${project}`);
  assert.deepEqual([refused.status, refused.json?.error, refused.json?.field], [400, "project-busy", "project"], "running and queued, as for queued runs");
  assert.equal((await hosted.call(as("admin"), "GET", `/projects/${project}/repositories`)).status, 200, "the project is still there");
  gate.open();
  const gone = await until("the project to be deletable", async () => {
    const reply = await hosted.call(as("admin"), "DELETE", `/projects/${project}`);
    return reply.json?.error === "project-busy" ? false : reply;
  });
  assert.equal(gone.status, 204, gone.text);
});

test("TB-003 fix 8: a clone job finds a hand clone in the folder after a failed first clone: Try again ends failed folder-in-use and sends no clone job", async () => {
  await fresh();
  fake().script("clone", { exit: 13 });
  const body = spec();
  assert.equal((await connect(body)).status, 201);
  const failed = await idle(body.name);
  assert.equal(failed.git.reason, "network-failed");
  assert.equal(cloneJobs().length, 1);
  // Someone clones by hand into the folder in the meantime.
  fake().repositories.set(body.folder, { origin: body.url, managed: false });
  const again = await hosted.call(as("lead.one"), "POST", `/repositories/${failed.id}/git/jobs`, { kind: "clone" });
  assert.equal(again.status, 202, again.text);
  const done = await idle(body.name);
  assert.deepEqual([done.git.state, done.git.reason], ["failed", "folder-in-use"]);
  assert.equal(cloneJobs().length, 1, "no new clone job was sent");
  assert.deepEqual(fake().repositories.get(body.folder), { origin: body.url, managed: false }, "the hand clone is untouched");
});

// ---------------------------------------------------------------------------------------------------------------------
// TB-004 (ADR 0008): update GitLab code before each run, "Update now" and branch change. Criterion numbers are the
// ticket's. Runs reach the fake runner only up to their update and install: the test host has no /data/repos, so
// the suite step ends `tool-not-installed` after the run's code phase is `ready`; that is how "the suite started" is read.
// Not covered here (needs a real checkout or a 10-minute wait): 15-20 and 56 (git side, in repo-job.test.ts and
// launcher-job.test.ts), 29 timeout (a 10-minute wait), 48 (the suite step itself), 52 and 53 (other containers' process
// lists and the checkout's folders, manual trial).
// ---------------------------------------------------------------------------------------------------------------------

const A1 = "a1a1a1a1a1a1";
const B2 = "b2b2b2b2b2b2";
const C3 = "c3c3c3c3c3c3";
const D4 = "d4d4d4d4d4d4";
const jobsOf = (id: string) => `/repositories/${id}/git/jobs`;
const press = (account: string, id: string, kind = "update") => hosted.call(as(account), "POST", jobsOf(id), { kind });
/**
 * Update now right after the repository read ready or failed: the state is written before the server frees the repository
 * (its job slot clears a moment later), so a press in that gap is answered 409 repository-busy. Press again until it is
 * not that refusal; any other answer, a 202 included, is returned as it came. The busy refusals of AC27 use `press`.
 */
const pressFree = (account: string, id: string) =>
  until("Update now to be accepted, not repository-busy", async () => {
    const reply = await press(account, id);
    return !(reply.status === 409 && reply.json?.error === "repository-busy") && reply;
  });
const updateJobs = () => fake().jobs("update");
const opsOf = () => fake().jobs().map((job) => `${job.body!.op}:${String(job.body!.repository).split("/").pop()}`);

/** A connected repository whose clone and install ended at `commit`; the fake's record is emptied afterwards. */
async function connected(commit = A1, extra: Record<string, unknown> = {}) {
  fake().script("clone", { lines: [resultLine("main", full(commit))] });
  const body = spec({ tokenUsername: USER, ...extra });
  assert.equal((await connect(body)).status, 201);
  const row = await idle(body.name);
  assert.equal(row.git.commit, commit);
  assert.equal(row.git.dependencies, "installed");
  fake().requests.length = 0;
  return { body, row, id: row.id as string };
}

const suiteOn = async (repositoryId: string, account = "lead.one") => {
  const made = await hosted.call(as(account), "POST", `/projects/${P()}/suites`, { name: "suite-" + ++seq, kind: "vitest", repositoryId });
  assert.equal(made.status, 201, made.text);
  return made.json.id as string;
};
const startRun = (suiteId: string, account = "lead.one") => hosted.call(as(account), "POST", `/suites/${suiteId}/runs`, {});
const runOf = async (id: string, account = "admin"): Promise<any> => (await hosted.call(as(account), "GET", `/runs/${id}`)).json;
const runList = async (account = "admin"): Promise<any[]> => {
  const json = (await hosted.call(as(account), "GET", `/runs?projectId=${P()}&limit=200`)).json;
  return Array.isArray(json) ? json : json.items;
};
/** The run's code phase, read until it is `ready` (the suite step was reached) or the run has ended. */
const codeReady = (id: string) =>
  until("run " + id + " to reach its suite step or end", async () => {
    const run = await runOf(id);
    return (run?.code?.phase === "ready" || ["error", "failed", "passed", "cancelled"].includes(run?.status)) && run;
  });
const audit = async () => ((await hosted.call(as("admin"), "GET", "/audit?limit=500")).json as Array<{ action: string; detail: Record<string, any> }>);

test("AC23, AC42, AC52: Update now by a Lead: 202 updating, then up-to-date with the new commit and updatedAt; the body holds base, never a secret; dependencies stay and no install runs", async () => {
  await fresh();
  const { body, id, row } = await connected();
  const gate = fake().gate();
  fake().script("update", { lines: [resultLine("main", full(B2), false)], hold: gate });
  const reply = await press("lead.one", id);
  assert.equal(reply.status, 202, reply.text);
  assert.equal(reply.json.git.state, "updating");
  assert.equal(reply.json.git.reason, null);
  assert.equal(reply.json.git.ready, true, "AC47: ready during an update");
  clean("update answer", reply.text);
  await gate.reached;
  const during = await one(body.name);
  assert.deepEqual([during.git.state, during.git.commit, during.git.ready], ["updating", A1, true], "the previous commit stays shown while it updates");
  const processes = await processList();
  for (const needle of [TOKEN, USER, b64(`${USER}:${TOKEN}`)]) assert.ok(!processes.includes(needle), "process list holds " + needle.slice(0, 12));
  gate.open();
  const done = await idle(body.name);
  assert.deepEqual([done.git.state, done.git.reason, done.git.commit, done.git.checkedOutBranch, done.git.dependencies], ["up-to-date", null, B2, "main", "installed"]);
  assert.ok(Date.parse(done.git.updatedAt) > Date.parse(row.git.updatedAt), "updatedAt moved: " + row.git.updatedAt + " then " + done.git.updatedAt);
  assert.equal(done.git.ready, true);
  const [job] = updateJobs();
  assert.deepEqual(Object.keys(job!.body!).sort(), ["base", "branch", "jobId", "op", "repository", "url"]);
  assert.equal(job!.body!.base, full(A1), "the last good commit is the base");
  assert.equal(job!.body!.branch, null);
  assert.equal(job!.body!.url, body.url);
  assert.equal(job!.body!.repository, "/data/repos/" + body.folder);
  assert.equal(job!.env?.TB_GIT_TOKEN, TOKEN);
  assert.equal(job!.env?.TB_GIT_USERNAME, USER);
  clean("update request", job!.raw);
  assert.deepEqual(opsOf(), ["update:" + body.folder], "AC42: nothing else ran");
});

test("AC24: an adopted repository ends up-to-date with branch and commit after Update now; the update has no base", async () => {
  await fresh();
  const body = spec({ tokenUsername: USER });
  fake().repositories.set(body.folder, { origin: body.url, managed: false });
  const created = await connect(body);
  assert.equal(created.json.git.state, "adopted");
  const adopted = await idle(body.name);
  assert.equal(adopted.git.commit ?? null, null);
  fake().requests.length = 0;
  fake().script("update", { lines: [resultLine("trunk", full(B2), false)] });
  const reply = await press("member.one", adopted.id);
  assert.equal(reply.status, 202, reply.text);
  const done = await idle(body.name);
  assert.deepEqual([done.git.state, done.git.checkedOutBranch, done.git.commit, done.git.ready], ["up-to-date", "trunk", B2, true]);
  assert.equal(updateJobs()[0]!.body!.base, null, "no last good commit: no base");
  assert.deepEqual(fake().jobs("clone"), [], "an update never clones");
});

test("AC25, AC12, AC29 to AC33: every outcome of an update keeps the commit, branch and updatedAt and ready; Update now works again from failed", async () => {
  await fresh();
  const { body, id, row } = await connected();
  const cases: Array<[import("../../web/e2e/fake-launcher.ts").Reply, string]> = [
    [{ exit: 10 }, "authentication-failed"],
    [{ exit: 11 }, "repository-not-found"],
    [{ exit: 12 }, "branch-not-found"],
    [{ exit: 13 }, "network-failed"],
    [{ exit: 14 }, "too-large"],
    [{ exit: 20 }, "update-failed"],
    [{ exit: 19 }, "update-failed"],
    [{ exit: 0 }, "update-failed"],
    [{ confinementFailed: true }, "confinement-failed"],
    [{ refuse: { status: 503, error: "runner-unavailable" } }, "runner-unavailable"],
    [{ refuse: { status: 409, error: "folder-in-use" } }, "folder-in-use"],
  ];
  for (const [reply, reason] of cases) {
    fake().requests.length = 0;
    fake().script("update", reply);
    assert.equal((await pressFree("lead.one", id)).status, 202, reason);
    const failed = await idle(body.name);
    assert.deepEqual([failed.git.state, failed.git.reason], ["failed", reason]);
    assert.deepEqual([failed.git.commit, failed.git.checkedOutBranch, failed.git.updatedAt, failed.git.ready], [A1, "main", row.git.updatedAt, true], reason + ": the last good code stays shown");
    assert.equal(failed.git.dependencies, "installed", reason + ": no install after a failed update");
    assert.deepEqual(opsOf(), ["update:" + body.folder], reason);
  }
  // From failed, with a commit, Update now updates (AC25).
  fake().requests.length = 0;
  fake().script("update", { lines: [resultLine("main", full(B2), false)] });
  assert.equal((await pressFree("lead.one", id)).status, 202);
  const done = await idle(body.name);
  assert.deepEqual([done.git.state, done.git.reason, done.git.commit], ["up-to-date", null, B2]);
  assert.equal(updateJobs()[0]!.body!.base, full(A1), "the base is still the last good commit after failures");
});

test("AC64, AC55: a failed update keeps the last 50 redacted output lines for members; a Viewer and an external account read state and reason only", async () => {
  await fresh();
  const { body, id } = await connected();
  const lines: Array<["stderr", string]> = [];
  for (let n = 1; n <= 70; n++) lines.push(["stderr", `progress ${n}\n`]);
  lines.push(["stderr", `leak token ${TOKEN}\n`], ["stderr", `leak pair ${USER}:${TOKEN}\n`]);
  lines.push(["stderr", `leak basic ${b64(USER + ":" + TOKEN)} urlenc ${encodeURIComponent(USER + ":" + TOKEN)} ${encodeURIComponent(TOKEN)}\n`]);
  lines.push(["stderr", `fatal: unable to access 'https://${USER}:${TOKEN}@gitlab.example.com/group/x.git/'\n`]);
  lines.push(["stderr", "fatal: Authentication failed for 'https://gitlab.example.com/group/x.git/'\n"]);
  fake().script("update", { lines, exit: 10 });
  assert.equal((await press("lead.one", id)).status, 202);
  await idle(body.name);
  for (const account of ["lead.one", "member.one", "starter.one", "settings.one", "cases.one", "admin"]) {
    const git = (await one(body.name, account)).git;
    assert.equal(git.reason, "authentication-failed", account);
    assert.equal(git.output.length, 50, account);
    assert.equal(git.output.at(-1), "fatal: Authentication failed for 'https://gitlab.example.com/group/x.git/'");
    const text = git.output.join("\n");
    for (const needle of ENCODED) assert.ok(!text.includes(needle), account + " output holds " + needle.slice(0, 12));
    assert.ok(text.includes("[secret]"));
    assert.ok(text.includes("fatal: unable to access"), "the rest of the line stays");
  }
  const viewer = (await one(body.name, "viewer.one")).git;
  assert.deepEqual([viewer.state, viewer.reason], ["failed", "authentication-failed"]);
  for (const key of ["output", "url", "branch", "checkedOutBranch", "commit"]) assert.ok(!(key in viewer), "a Viewer's git has no " + key);
  assert.equal(typeof viewer.updatedAt, "string", "a Viewer reads the age");
  const states = (await hosted.call(as("client.qa"), "GET", `/projects/${P()}/repository-states`)).json as any[];
  const external = states.at(-1);
  assert.deepEqual(Object.keys(external).sort(), ["dependencies", "dependenciesReason", "presence", "reason", "state"]);
  assert.equal(external.reason, "authentication-failed");
  assert.equal(states.every((item) => !("ready" in item) && !("commit" in item)), true);
});

test("AC26: Update now on a repository with no finished first clone answers 409 repository-not-ready and sends nothing", async () => {
  await fresh();
  fake().script("clone", { exit: 13 });
  const body = spec();
  assert.equal((await connect(body)).status, 201);
  const failed = await idle(body.name);
  assert.deepEqual([failed.git.state, failed.git.ready, failed.git.commit ?? null], ["failed", false, null]);
  fake().requests.length = 0;
  for (const account of ["lead.one", "member.one", "admin"]) {
    const reply = await press(account, failed.id);
    assert.deepEqual([reply.status, reply.json.error], [409, "repository-not-ready"], account);
  }
  assert.deepEqual(fake().jobs(), []);
  assert.equal((await one(body.name)).git.reason, "network-failed", "the state is unchanged");
  assert.equal((await press("lead.one", failed.id, "bogus")).json.error, "invalid", "an unknown kind is still refused");
});

test("AC27, AC40: while a clone, install or update of the repository runs or waits, Update now, a branch save and the other writes answer 409 repository-busy; two simultaneous requests: one 202", async () => {
  await fresh();
  const { body, id } = await connected();
  // Two at once on an idle repository.
  fake().script("update", { lines: [resultLine("main", full(B2), false)] });
  const both = await Promise.all([press("lead.one", id), press("member.one", id)]);
  assert.deepEqual(both.map((reply) => reply.status).sort(), [202, 409]);
  assert.equal(both.find((reply) => reply.status === 409)!.json.error, "repository-busy");
  await idle(body.name);
  assert.equal(updateJobs().length, 1, "exactly one update was accepted");
  // While an update runs.
  const gate = fake().gate();
  fake().script("update", { lines: [resultLine("main", full(C3), false)], hold: gate });
  assert.equal((await press("lead.one", id)).status, 202);
  await gate.reached;
  const lead = as("lead.one");
  for (const [method, path, payload] of [
    ["POST", jobsOf(id), { kind: "update" }],
    ["POST", jobsOf(id), { kind: "install" }],
    ["POST", jobsOf(id), { kind: "clone" }],
    ["PUT", `/repositories/${id}/git`, { branch: "other" }],
    ["PUT", `/repositories/${id}/git`, { token: NEW_TOKEN }],
    ["DELETE", `/repositories/${id}/git`, undefined],
  ] as const) {
    const reply = await hosted.call(lead, method, path, payload);
    assert.deepEqual([reply.status, reply.json?.error], [409, "repository-busy"], method + " " + path + " " + JSON.stringify(payload));
  }
  assert.equal((await one(body.name)).git.branch ?? null, null, "AC40: the branch is unchanged");
  gate.open();
  await idle(body.name);
  // While the install after a changed lockfile runs, and while a clone runs.
  const install = fake().gate();
  fake().script("update", { lines: [resultLine("main", full(D4), true)] });
  fake().script("install", { hold: install });
  assert.equal((await press("lead.one", id)).status, 202);
  await install.reached;
  assert.equal((await press("lead.one", id)).json.error, "repository-busy");
  assert.equal((await hosted.call(lead, "PUT", `/repositories/${id}/git`, { branch: "other" })).json.error, "repository-busy");
  install.open();
  await idle(body.name);
  const clone = fake().gate();
  fake().script("clone", { hold: clone, lines: [resultLine("main", full(A1))] });
  assert.equal((await press("lead.one", id, "clone")).status, 202);
  await clone.reached;
  assert.equal((await press("lead.one", id)).json.error, "repository-busy");
  assert.equal((await one(body.name)).git.ready, false, "AC47: during a clone ready stays false");
  clone.open();
  await idle(body.name);
});

test("AC28, AC51: the server stops while an update is waiting or running: after the restart the state is failed, reason interrupted, the previous commit stays; the next update starts from it", async () => {
  const h = await new Instance().open();
  try {
    const w = await populate(h);
    const lead = w.who["lead.one"]!;
    const rows = async () => (await h.call(w.who.admin!, "GET", `/projects/${w.ids.A}/repositories`)).json as any[];
    const make = async (commit: string) => {
      h.fake.script("clone", { lines: [resultLine("main", full(commit))] });
      const body = spec();
      assert.equal((await h.call(lead, "POST", `/projects/${w.ids.A}/repositories/connect`, body)).status, 201);
      await until(body.name + " to be installed", async () => (await rows()).find((row) => row.name === body.name)?.git.dependencies === "installed");
      return (await rows()).find((row) => row.name === body.name)!;
    };
    const running = await make(A1);
    const waiting = await make(B2);
    h.fake.requests.length = 0;
    const gate = h.fake.gate();
    h.fake.script("update", { lines: [resultLine("main", full(C3), false)], hold: gate });
    assert.equal((await h.call(lead, "POST", jobsOf(running.id), { kind: "update" })).status, 202);
    await gate.reached;
    const queued = await h.call(lead, "POST", jobsOf(waiting.id), { kind: "update" });
    assert.equal(queued.status, 202);
    assert.equal(queued.json.git.state, "waiting");
    await h.kill();
    await h.start();
    const after = await rows();
    for (const [name, commit] of [[running.name, A1], [waiting.name, B2]] as const) {
      const git = after.find((row) => row.name === name).git;
      assert.deepEqual([git.state, git.reason, git.commit, git.ready], ["failed", "interrupted", commit, true], name);
    }
    // The next update starts from the last good commit, not from anything the stop left.
    h.fake.reset();
    h.fake.repositories.set(running.location.split("/").pop(), { origin: running.git.url, managed: true });
    h.fake.script("update", { lines: [resultLine("main", full(D4), false)] });
    assert.equal((await h.call(lead, "POST", jobsOf(running.id), { kind: "update" })).status, 202);
    await until("the update to end", async () => (await rows()).find((row) => row.id === running.id)?.git.state === "up-to-date");
    assert.equal(h.fake.jobs("update")[0]!.body!.base, full(A1));
    assert.equal((await rows()).find((row) => row.id === running.id).git.commit, D4);
  } finally {
    await h.close();
  }
});

test("AC33: the runner is down: Update now ends failed, reason runner-unavailable, the commit stays", async () => {
  await fresh();
  const { body, id } = await connected();
  fake().down = true;
  try {
    const reply = await press("lead.one", id);
    assert.equal(reply.status, 202, reply.text);
    await until("the update to fail", async () => {
      const git = (await hosted.call(as("admin"), "GET", `/projects/${P()}/repositories`)).json.find((item: any) => item.name === body.name)?.git;
      return git?.state === "failed" && git;
    });
  } finally {
    fake().down = false;
  }
  const done = await idle(body.name);
  assert.deepEqual([done.git.state, done.git.reason, done.git.commit, done.git.ready], ["failed", "runner-unavailable", A1, true]);
});

test("AC21, AC22: a missing folder fails folder-missing and Try again clones fresh; another origin or another project's folder fails folder-in-use; no job is sent and nothing changes", async () => {
  await fresh();
  const { body, id } = await connected();
  // Missing.
  fake().repositories.delete(body.folder);
  assert.equal((await press("lead.one", id)).status, 202);
  let failed = await idle(body.name);
  assert.deepEqual([failed.git.state, failed.git.reason, failed.git.commit, failed.git.ready, failed.presence], ["failed", "folder-missing", A1, true, "missing"]);
  assert.deepEqual(fake().jobs(), [], "no update, no clone");
  fake().script("clone", { lines: [resultLine("main", full(B2))] });
  assert.equal((await press("lead.one", id, "clone")).status, 202, "Try again is offered and works");
  failed = await idle(body.name);
  assert.deepEqual([failed.git.state, failed.git.commit], ["up-to-date", B2]);
  assert.equal(fake().jobs("clone")[0]!.body!.fresh, true, "a fresh clone into the absent folder");
  // Another origin in a folder Test Bench does not manage.
  fake().requests.length = 0;
  const other = { origin: "https://gitlab.example.com/group/other.git", managed: false };
  fake().repositories.set(body.folder, other);
  assert.equal((await press("lead.one", id)).status, 202);
  failed = await idle(body.name);
  assert.deepEqual([failed.git.state, failed.git.reason, failed.git.commit], ["failed", "folder-in-use", B2]);
  assert.deepEqual(fake().jobs(), []);
  assert.deepEqual(fake().repositories.get(body.folder), other, "the folder is untouched");
  // A managed folder that another project owns.
  fake().repositories.set(body.folder, { origin: body.url, managed: true });
  hosted.sqlite((db) => db.prepare("UPDATE repository_folders SET project_id = ? WHERE location = ?").run(world.ids.B, "/data/repos/" + body.folder), false);
  try {
    assert.equal((await press("lead.one", id)).status, 202);
    failed = await idle(body.name);
    assert.deepEqual([failed.git.state, failed.git.reason], ["failed", "folder-in-use"]);
    assert.deepEqual(fake().jobs(), []);
  } finally {
    hosted.sqlite((db) => db.prepare("UPDATE repository_folders SET project_id = ? WHERE location = ?").run(P(), "/data/repos/" + body.folder), false);
  }
});

test("AC14, AC34, AC39: a host that left --git-hosts: Update now and a branch save answer 400 host-not-allowed and change nothing; a run's update sends nothing, fails host-not-allowed and the run goes on with the warning", async () => {
  const h = await new Instance({ gitHosts: "gitlab.example.com" }).open();
  try {
    const w = await populate(h);
    const lead = w.who["lead.one"]!;
    const rows = async () => (await h.call(w.who.admin!, "GET", `/projects/${w.ids.A}/repositories`)).json as any[];
    h.fake.script("clone", { lines: [resultLine("main", full(A1))] });
    const body = spec();
    assert.equal((await h.call(lead, "POST", `/projects/${w.ids.A}/repositories/connect`, body)).status, 201);
    const row = await until("the install", async () => (await rows()).find((item) => item.git?.dependencies === "installed"));
    const suite = (await h.call(lead, "POST", `/projects/${w.ids.A}/suites`, { name: "host-suite", kind: "vitest", repositoryId: row.id })).json.id;
    await h.kill();
    h.options.gitHosts = "other.example.org";
    await h.start();
    h.fake.requests.length = 0;
    const refused = await h.call(lead, "POST", jobsOf(row.id), { kind: "update" });
    assert.deepEqual([refused.status, refused.json.error], [400, "host-not-allowed"]);
    const branch = await h.call(lead, "PUT", `/repositories/${row.id}/git`, { branch: "staging" });
    assert.deepEqual([branch.status, branch.json.error], [400, "host-not-allowed"]);
    const same = (await rows()).find((item) => item.id === row.id).git;
    assert.deepEqual([same.state, same.commit, same.branch ?? null], ["up-to-date", A1, null], "the state and the branch are unchanged");
    assert.deepEqual(h.fake.jobs(), []);
    // A run: its update never reaches the launcher; the run goes on with the warning.
    const started = await h.call(lead, "POST", `/suites/${suite}/runs`, {});
    assert.equal(started.status, 201, started.text);
    const ended = await until("the run to reach its suite step", async () => {
      const run = (await h.call(w.who.admin!, "GET", `/runs/${started.json.id}`)).json;
      return (run.code?.phase === "ready" || ["error", "failed", "passed", "cancelled"].includes(run.status)) && run;
    });
    assert.deepEqual([ended.code.phase, ended.code.updateReason, ended.code.commit], ["ready", "host-not-allowed", A1]);
    assert.notEqual(ended.errorCode, "runner-unavailable");
    assert.deepEqual(h.fake.jobs("update"), [], "nothing was sent");
    const git = (await rows()).find((item) => item.id === row.id).git;
    assert.deepEqual([git.state, git.reason, git.commit, git.ready], ["failed", "host-not-allowed", A1, true]);
    const entries = ((await h.call(w.who.admin!, "GET", "/audit?limit=500")).json as Array<{ action: string; detail: Record<string, any> }>).filter((entry) => entry.action === "repository.update");
    assert.deepEqual(entries.map((entry) => [entry.detail.trigger, entry.detail.outcome]), [["run", "host-not-allowed"]]);
  } finally {
    await h.close();
  }
});

test("AC41, AC42: an update that changes a lockfile (or says nothing about it) is followed by install and browsers without the token; an unchanged lockfile runs no install; a failed install keeps the code ready", async () => {
  await fresh();
  const { body, id } = await connected();
  const gate = fake().gate();
  const cases: Array<[ReturnType<typeof resultLine>, boolean]> = [
    [resultLine("main", full(B2), true), true],
    [resultLine("main", full(C3), false), false],
    [resultLine("main", full(D4)), true],
  ];
  for (const [line, installs] of cases) {
    fake().requests.length = 0;
    fake().script("update", { lines: [line] });
    assert.equal((await press("lead.one", id)).status, 202);
    const done = await idle(body.name);
    assert.deepEqual([done.git.state, done.git.dependencies, done.git.dependenciesReason], ["up-to-date", "installed", null]);
    assert.deepEqual(opsOf(), installs ? ["update", "install", "browsers"].map((op) => op + ":" + body.folder) : ["update:" + body.folder], line[1]);
    for (const job of fake().jobs().slice(1)) {
      assert.equal(job.env?.TB_GIT_TOKEN, undefined, job.body!.op + ": no token");
      assert.equal(job.env?.TB_GIT_USERNAME, undefined);
      assert.deepEqual(Object.keys(job.body!).sort(), ["jobId", "op", "repository"]);
    }
  }
  // Dependencies read installing while the install holds the slot; the code is ready all the time.
  fake().requests.length = 0;
  fake().script("update", { lines: [resultLine("main", full(A1), true)] });
  fake().script("install", { hold: gate });
  assert.equal((await press("lead.one", id)).status, 202);
  await gate.reached;
  const during = await one(body.name);
  assert.deepEqual([during.git.state, during.git.dependencies, during.git.ready], ["up-to-date", "installing", true]);
  gate.open();
  await idle(body.name);
  // A failing install after an update.
  fake().script("update", { lines: [resultLine("main", full(B2), true)] });
  fake().script("install", { exit: 1, lines: [["stderr", "ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE\n"]] });
  assert.equal((await press("lead.one", id)).status, 202);
  const failed = await idle(body.name);
  assert.deepEqual([failed.git.state, failed.git.dependencies, failed.git.dependenciesReason, failed.git.ready], ["up-to-date", "failed", "install-failed", true]);
});

test("AC44, AC45, AC27: another job holds the one slot: Update now answers waiting, a second request is busy, and the update starts when the slot is free", async () => {
  await fresh();
  const target = await connected();
  const gate = fake().gate();
  fake().script("clone", { hold: gate, lines: [resultLine("main", full(B2))] });
  const first = spec();
  assert.equal((await connect(first)).json.git.state, "cloning");
  await gate.reached;
  fake().script("update", { lines: [resultLine("main", full(C3), false)] });
  const reply = await press("lead.one", target.id);
  assert.equal(reply.status, 202, reply.text);
  assert.deepEqual([reply.json.git.state, reply.json.git.ready], ["waiting", true], "waiting, and still ready (AC46, AC47)");
  assert.equal((await press("member.one", target.id)).json.error, "repository-busy");
  assert.deepEqual(updateJobs(), [], "nothing is sent while the other job holds the slot");
  gate.open();
  await idle(first.name);
  const done = await idle(target.body.name);
  assert.deepEqual([done.git.state, done.git.commit], ["up-to-date", C3]);
  assert.deepEqual(opsOf(), [`clone:${first.folder}`, `install:${first.folder}`, `browsers:${first.folder}`, `update:${target.body.folder}`]);
});

test("AC35 to AC38: a branch saved alone updates the code to it; empty follows GitLab's default branch; a missing branch is kept and fails branch-not-found; an invalid one answers 400; the same branch does nothing", async () => {
  await fresh();
  const { body, id } = await connected(A1, { branch: "main" });
  const put = (payload: Record<string, unknown>, account = "lead.one") => hosted.call(as(account), "PUT", `/repositories/${id}/git`, payload);
  // AC35.
  fake().script("update", { lines: [resultLine("staging", full(B2), false)] });
  const reply = await put({ branch: "staging" });
  assert.equal(reply.status, 200, reply.text);
  assert.ok(["waiting", "updating"].includes(reply.json.git.state), reply.json.git.state);
  clean("branch change answer", reply.text);
  let done = await idle(body.name);
  assert.deepEqual([done.git.state, done.git.branch, done.git.checkedOutBranch, done.git.commit], ["up-to-date", "staging", "staging", B2]);
  let job = updateJobs()[0]!;
  assert.deepEqual([job.body!.branch, job.body!.base, job.body!.op], ["staging", full(A1), "update"]);
  assert.equal(job.env?.TB_GIT_TOKEN, TOKEN, "the stored token is used");
  // AC36: an empty branch follows the default branch and shows its real name.
  fake().script("update", { lines: [resultLine("trunk", full(C3), false)] });
  assert.equal((await put({ branch: "" })).status, 200);
  done = await idle(body.name);
  assert.equal(updateJobs()[1]!.body!.branch, null);
  assert.deepEqual([done.git.branch ?? null, done.git.checkedOutBranch, done.git.commit], [null, "trunk", C3]);
  assert.equal(done.defaultBranch, "trunk", "the repository's default branch follows, as a clone does");
  // AC37: a branch that does not exist is kept; the update fails; the page keeps the previous branch and commit.
  fake().script("update", { exit: 12 });
  assert.equal((await put({ branch: "nope" })).status, 200);
  done = await idle(body.name);
  assert.deepEqual([done.git.state, done.git.reason, done.git.branch, done.git.checkedOutBranch, done.git.commit, done.git.ready], ["failed", "branch-not-found", "nope", "trunk", C3, true]);
  // The same branch again: nothing happens.
  const before = fake().jobs().length;
  assert.equal((await put({ branch: "nope" })).status, 200);
  assert.equal(fake().jobs().length, before);
  assert.equal((await one(body.name)).git.state, "failed");
  // AC38: invalid names.
  for (const branch of ["-x", "a b", "a..b", "x".repeat(256), 5]) {
    const refused = await put({ branch });
    assert.deepEqual([refused.status, refused.json.error, refused.json.field], [400, "invalid-branch", "branch"], JSON.stringify(branch).slice(0, 20));
  }
  assert.equal((await one(body.name)).git.branch, "nope", "nothing changed");
  assert.equal(fake().jobs().length, before);
  // A new token in the same body is stored first: the update uses it.
  fake().script("update", { lines: [resultLine("staging", full(D4), false)] });
  const both = await put({ branch: "staging", token: NEW_TOKEN, tokenUsername: NEW_USER });
  assert.equal(both.status, 200, both.text);
  clean("branch and token answer", both.text);
  await idle(body.name);
  job = updateJobs().at(-1)!;
  assert.deepEqual([job.env?.TB_GIT_TOKEN, job.env?.TB_GIT_USERNAME], [NEW_TOKEN, NEW_USER]);
  clean("update request", job.raw);
});

test("AC35: a branch saved on a repository without code starts a clone (Try again's path), not an update", async () => {
  await fresh();
  fake().script("clone", { exit: 13 });
  const body = spec();
  assert.equal((await connect(body)).status, 201);
  const failed = await idle(body.name);
  fake().script("clone", { lines: [resultLine("dev", full(B2))] });
  assert.equal((await hosted.call(as("lead.one"), "PUT", `/repositories/${failed.id}/git`, { branch: "dev" })).status, 200);
  const done = await idle(body.name);
  assert.deepEqual([done.git.state, done.git.checkedOutBranch, done.git.commit], ["up-to-date", "dev", B2]);
  assert.equal(fake().jobs("clone").at(-1)!.body!.branch, "dev");
  assert.deepEqual(updateJobs(), []);
});

test("AC57 to AC61: Update now needs runs.start or settings.manage, a branch save needs settings.manage; a non-member gets 404, an external account 403, an admin who is no member may do both", async () => {
  await fresh();
  const { body, id } = await connected();
  fake().requests.length = 0;
  for (const account of ["viewer.one", "cases.one", "client.qa"]) {
    const reply = await press(account, id);
    assert.deepEqual([reply.status, reply.json?.error], [403, "forbidden"], account);
  }
  for (const account of ["viewer.one", "cases.one", "client.qa", "member.one", "starter.one"]) {
    const reply = await hosted.call(as(account), "PUT", `/repositories/${id}/git`, { branch: "staging" });
    assert.deepEqual([reply.status, reply.json?.error], [403, "forbidden"], account + " saves a branch");
  }
  for (const account of ["outsider", "lead.two"]) {
    assert.equal((await press(account, id)).status, 404, account);
    assert.equal((await hosted.call(as(account), "PUT", `/repositories/${id}/git`, { branch: "staging" })).status, 404, account + " saves a branch");
  }
  assert.deepEqual(fake().jobs(), [], "refused calls start nothing");
  assert.equal((await one(body.name)).git.branch ?? null, null);
  // Allowed: Lead, Member (runs.start), a role with only runs.start, a role with only settings.manage, admin.
  for (const account of ["lead.one", "member.one", "starter.one", "settings.one", "admin"]) {
    fake().script("update", { lines: [resultLine("main", full(B2), false)] });
    const reply = await press(account, id);
    assert.equal(reply.status, 202, account + ": " + reply.text);
    await idle(body.name);
  }
  for (const [account, branch] of [["lead.one", "b-lead"], ["settings.one", "b-settings"], ["admin", "b-admin"]] as const) {
    fake().script("update", { lines: [resultLine(branch, full(C3), false)] });
    const reply = await hosted.call(as(account), "PUT", `/repositories/${id}/git`, { branch });
    assert.equal(reply.status, 200, account + ": " + reply.text);
    assert.equal((await idle(body.name)).git.branch, branch);
  }
  // An admin who is no member of the project.
  const project = (await hosted.call(as("admin"), "POST", "/projects", { name: "Admin-less update " + seq, lead: "lead.two" })).json.id as string;
  fake().script("clone", { lines: [resultLine("main", full(A1))] });
  const created = await hosted.call(as("admin"), "POST", `/projects/${project}/repositories/connect`, spec());
  assert.equal(created.status, 201, created.text);
  const find = async () => ((await hosted.call(as("admin"), "GET", `/projects/${project}/repositories`)).json as any[])[0];
  await until("idle", async () => (await find()).git.dependencies === "installed");
  fake().script("update", { lines: [resultLine("main", full(B2), false)] });
  assert.equal((await hosted.call(as("admin"), "POST", jobsOf(created.json.id), { kind: "update" })).status, 202);
  await until("idle", async () => (await find()).git.commit === B2 && !busy(await find()));
  fake().script("update", { lines: [resultLine("other", full(C3), false)] });
  assert.equal((await hosted.call(as("admin"), "PUT", `/repositories/${created.json.id}/git`, { branch: "other" })).status, 200);
  await until("idle", async () => (await find()).git.commit === C3 && !busy(await find()));
});

test("AC62, AC54: each update leaves one audit entry with trigger, outcome and the user or the run; no secret in it", async () => {
  await fresh();
  const { body, id } = await connected();
  const suite = await suiteOn(id);
  fake().script("update", { lines: [resultLine("main", full(B2), false)] });
  assert.equal((await press("starter.one", id)).status, 202);
  await idle(body.name);
  fake().script("update", { exit: 10 });
  assert.equal((await press("lead.one", id)).status, 202);
  await idle(body.name);
  fake().script("update", { lines: [resultLine("staging", full(C3), false)] });
  assert.equal((await hosted.call(as("lead.one"), "PUT", `/repositories/${id}/git`, { branch: "staging" })).status, 200);
  await idle(body.name);
  fake().script("update", { exit: 13 });
  const run = await startRun(suite);
  assert.equal(run.status, 201, run.text);
  await codeReady(run.json.id);
  await runEnds(run.json.id);
  const text = (await hosted.call(as("admin"), "GET", "/audit?limit=500")).text;
  clean("audit", text);
  // /audit lists the newest first: oldest first here.
  const mine = (JSON.parse(text) as Array<{ action: string; detail: Record<string, any>; actor: { kind: string; id: string | null; name: string } | null }>).filter((entry) => entry.detail.repository === body.name).reverse();
  const updates = mine.filter((entry) => entry.action === "repository.update");
  assert.deepEqual(
    updates.map((entry) => [entry.detail.trigger, entry.detail.outcome]),
    [["manual", "up-to-date"], ["manual", "authentication-failed"], ["branch-change", "up-to-date"], ["run", "network-failed"]],
  );
  // TB-072 AC3: the acting account is the actor of each row; a run's own update names the account that queued the run.
  assert.deepEqual(updates.map((entry) => [entry.actor?.kind, entry.actor?.name]), [["account", "starter.one"], ["account", "lead.one"], ["account", "lead.one"], ["account", "lead.one"]]);
  // TB-072: each update opens the repository's token; that row carries the project, so a project filter finds it.
  const resolves = (JSON.parse(text) as Array<{ action: string; projectId: string | null }>).filter((entry) => entry.action === "repository.token-resolve");
  assert.ok(resolves.every((entry) => entry.projectId !== null), "no token-resolve row lacks its project");
  assert.ok(resolves.filter((entry) => entry.projectId === P()).length >= 3, "the updates of this test left token-resolve rows with this project");
  for (const entry of updates) assert.equal(entry.detail.projectId, P());
  assert.deepEqual(updates.map((entry) => entry.detail.user ?? null), ["starter.one", "lead.one", "lead.one", null], "the acting account; none for a run's own update");
  assert.equal(updates[3]!.detail.runId, run.json.id);
  assert.ok(updates.slice(0, 3).every((entry) => entry.detail.runId === undefined || entry.detail.runId === null));
  assert.equal(mine.filter((entry) => entry.action === "repository.branch-change").length, 1);
  assert.equal(mine.find((entry) => entry.action === "repository.branch-change")!.detail.user, "lead.one");
});

test("AC1, AC2, AC4, AC10, AC11: a run updates first and shows the commit it used; a second run does its own update; an unchanged commit shows no warning", async () => {
  await fresh();
  const { body, id } = await connected();
  const suite = await suiteOn(id);
  fake().script("update", { lines: [resultLine("main", full(B2), false)] }, { lines: [resultLine("main", full(B2), false)] });
  const first = await startRun(suite);
  assert.equal(first.status, 201, first.text);
  const one1 = await codeReady(first.json.id);
  assert.deepEqual(one1.code, { phase: "ready", commit: B2, updateReason: null, dependenciesReason: null });
  await runEnds(first.json.id);
  const second = await startRun(suite);
  const two = await codeReady(second.json.id);
  assert.deepEqual(two.code, { phase: "ready", commit: B2, updateReason: null, dependenciesReason: null });
  await runEnds(second.json.id);
  const updates = updateJobs();
  assert.equal(updates.length, 2, "each run did its own update");
  assert.deepEqual(updates.map((job) => job.body!.base), [full(A1), full(B2)]);
  // The update came first: nothing else was sent before it.
  assert.equal(fake().jobs()[0]!.body!.op, "update");
  assert.equal(fake().jobs().filter((job) => job.body!.op !== "update").length, 0, "no install: the lockfile did not change");
  for (const job of updates) {
    assert.equal(job.env?.TB_GIT_TOKEN, TOKEN);
    clean("run's update request", job.raw);
  }
  const git = (await one(body.name)).git;
  assert.deepEqual([git.state, git.commit], ["up-to-date", B2]);
  // The list carries the same.
  const listed = (await runList()).filter((item) => [first.json.id, second.json.id].includes(item.id));
  assert.equal(listed.length, 2);
  for (const item of listed) assert.deepEqual(item.code, { phase: "ready", commit: B2, updateReason: null, dependenciesReason: null });
  // A run of chosen cases is a run too: it updates first (AC1).
  const playwright = await hosted.call(as("lead.one"), "POST", `/projects/${P()}/suites`, { name: "pw-" + ++seq, kind: "playwright", repositoryId: id });
  assert.equal(playwright.status, 201, playwright.text);
  fake().script("update", { lines: [resultLine("main", full(C3), false)] });
  const chosen = await hosted.call(as("lead.one"), "POST", `/suites/${playwright.json.id}/runs`, { caseIds: ["TC1"] });
  assert.equal(chosen.status, 201, chosen.text);
  assert.equal((await codeReady(chosen.json.id)).code.commit, C3);
  await runEnds(chosen.json.id);
});

test("AC6, AC49, AC27: a run's turn goes waiting, updating, installing, ready; the repository is busy through the update and install; the suite starts only after the install", async () => {
  await fresh();
  const target = await connected();
  const suite = await suiteOn(target.id);
  const slot = fake().gate();
  fake().script("clone", { hold: slot, lines: [resultLine("main", full(B2))] });
  assert.equal((await connect(spec())).status, 201);
  await slot.reached;
  const started = await startRun(suite);
  assert.equal(started.status, 201, started.text);
  const queued = await runOf(started.json.id);
  assert.deepEqual([queued.status, queued.code.phase, queued.code.updateReason, queued.code.commit ?? null], ["queued", "waiting", null, null]);
  const updating = fake().gate();
  const installing = fake().gate();
  fake().script("update", { lines: [resultLine("main", full(C3), true)], hold: updating });
  // The first install is the other repository's (its lane job runs before the run); the second is the run's.
  fake().script("install", {}, { hold: installing });
  slot.open();
  await updating.reached;
  let run = await until("phase updating", async () => {
    const read = await runOf(started.json.id);
    return read.status === "running" && read.code.phase === "updating" && read;
  });
  assert.equal(run.code.commit ?? null, null);
  for (const kind of ["update", "install", "clone"]) assert.equal((await press("lead.one", target.id, kind)).json.error, "repository-busy", kind + " during the run's update");
  assert.equal((await hosted.call(as("lead.one"), "PUT", `/repositories/${target.id}/git`, { branch: "x" })).json.error, "repository-busy");
  updating.open();
  await installing.reached;
  run = await until("phase installing", async () => {
    const read = await runOf(started.json.id);
    return read.code.phase === "installing" && read;
  });
  assert.equal(run.status, "running");
  assert.equal((await press("lead.one", target.id, "install")).json.error, "repository-busy", "busy through the install");
  assert.deepEqual(opsOf().filter((op) => op.endsWith(":" + target.body.folder) && op.startsWith("browsers")), [], "the browsers step and the suite wait for the install");
  installing.open();
  run = await codeReady(started.json.id);
  assert.deepEqual(run.code, { phase: "ready", commit: C3, updateReason: null, dependenciesReason: null });
  await runEnds(started.json.id);
  assert.deepEqual(opsOf().filter((op) => op.endsWith(":" + target.body.folder)), ["update", "install", "browsers"].map((op) => op + ":" + target.body.folder));
  await idle(target.body.name);
  assert.equal((await press("lead.one", target.id)).status, 202, "busy no more once the run's turn is over");
  await idle(target.body.name);
});

test("AC7 to AC12: a failed update does not stop the run: it uses the last good commit, carries the reason, a later success shows no warning and leaves the earlier run's warning", async () => {
  await fresh();
  const { body, id } = await connected();
  const suite = await suiteOn(id);
  fake().script("update", { exit: 13 });
  const first = await startRun(suite);
  assert.equal(first.status, 201, first.text);
  const failedRun = await codeReady(first.json.id);
  assert.deepEqual(failedRun.code, { phase: "ready", commit: A1, updateReason: "network-failed", dependenciesReason: null });
  const ended = await runEnds(first.json.id);
  assert.ok(!["runner-unavailable", "repository-not-ready", "update-failed", "network-failed"].includes(ended.errorCode), "the run does not end in error because of the update: " + ended.errorCode);
  const state = (await one(body.name)).git;
  assert.deepEqual([state.state, state.reason, state.commit, state.checkedOutBranch, state.ready], ["failed", "network-failed", A1, "main", true], "AC12");
  assert.ok(((await runList()).find((item) => item.id === first.json.id)).code.updateReason === "network-failed", "AC9: the list carries it");
  fake().script("update", { lines: [resultLine("main", full(B2), false)] });
  const second = await startRun(suite);
  const good = await codeReady(second.json.id);
  assert.deepEqual(good.code, { phase: "ready", commit: B2, updateReason: null, dependenciesReason: null }, "AC10");
  await runEnds(second.json.id);
  assert.equal((await runOf(first.json.id)).code.updateReason, "network-failed", "AC11: the earlier run keeps its warning");
  const list = await runList();
  assert.equal(list.find((item) => item.id === first.json.id).code.updateReason, "network-failed");
  assert.equal(list.find((item) => item.id === second.json.id).code.updateReason, null);
  // Every failure reason except runner-unavailable behaves the same.
  for (const [reply, reason] of [[{ exit: 10 }, "authentication-failed"], [{ exit: 12 }, "branch-not-found"], [{ exit: 20 }, "update-failed"], [{ exit: 14 }, "too-large"]] as const) {
    fake().script("update", reply);
    const run = await startRun(suite);
    assert.equal((await codeReady(run.json.id)).code.updateReason, reason);
    await runEnds(run.json.id);
  }
});

test("AC13: the launcher refuses or is down at the run's update: the run ends error runner-unavailable with no update warning", async () => {
  await fresh();
  const { id } = await connected();
  const suite = await suiteOn(id);
  fake().script("update", { refuse: { status: 503, error: "runner-unavailable" } });
  const refused = await startRun(suite);
  const first = await runEnds(refused.json.id);
  assert.deepEqual([first.status, first.errorCode], ["error", "runner-unavailable"]);
  assert.equal(first.code?.updateReason ?? null, null);
  fake().down = true;
  try {
    const down = await startRun(suite);
    const second = await runEnds(down.json.id);
    assert.deepEqual([second.status, second.errorCode], ["error", "runner-unavailable"]);
    assert.equal(second.code?.updateReason ?? null, null);
  } finally {
    fake().down = false;
  }
});

test("AC43, AC6: dependencies that fail to install after a run's update do not stop the run: dependenciesReason is set and the update is not blamed", async () => {
  await fresh();
  const { id } = await connected();
  const suite = await suiteOn(id);
  fake().script("update", { lines: [resultLine("main", full(B2), true)] });
  fake().script("install", { exit: 1, lines: [["stderr", "ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE\n"]] });
  const run = await startRun(suite);
  const ready = await codeReady(run.json.id);
  assert.deepEqual(ready.code, { phase: "ready", commit: B2, updateReason: null, dependenciesReason: "install-failed" });
  await runEnds(run.json.id);
  assert.deepEqual(opsOf().map((op) => op.split(":")[0]), ["update", "install"], "no browsers step after a failed install");
  // A run that starts while dependencies stay failed (no lockfile change) warns too.
  fake().script("update", { lines: [resultLine("main", full(C3), false)] });
  const next = await startRun(suite);
  const again = await codeReady(next.json.id);
  assert.deepEqual([again.code.updateReason, again.code.dependenciesReason], [null, "install-failed"]);
  await runEnds(next.json.id);
});

test("AC50, AC51, AC20: cancelling a run while its update runs stops the update; the run ends cancelled, the repository failed interrupted on its previous commit, no suite starts; the next update works", async () => {
  await fresh();
  const { body, id } = await connected();
  const suite = await suiteOn(id);
  const gate = fake().gate();
  fake().script("update", { lines: [resultLine("main", full(B2), false)], hold: gate });
  const started = await startRun(suite);
  await gate.reached;
  const cancel = await hosted.call(as("lead.one"), "POST", `/runs/${started.json.id}/cancel`);
  assert.equal(cancel.status, 204, cancel.text);
  const ended = await runEnds(started.json.id);
  assert.deepEqual([ended.status, ended.errorCode], ["cancelled", "cancelled"]);
  assert.notEqual(ended.code?.phase, "ready", "the suite never started");
  const git = await until("the update to be marked interrupted", async () => {
    const current = (await one(body.name)).git;
    return current.state === "failed" && current;
  });
  assert.deepEqual([git.reason, git.commit, git.checkedOutBranch, git.ready], ["interrupted", A1, "main", true]);
  assert.deepEqual(fake().runs(), [], "no run was sent to the launcher");
  await idle(body.name);
  fake().script("update", { lines: [resultLine("main", full(C3), false)] });
  assert.equal((await press("lead.one", id)).status, 202);
  const done = await idle(body.name);
  assert.deepEqual([done.git.state, done.git.commit], ["up-to-date", C3]);
  assert.equal(updateJobs().at(-1)!.body!.base, full(A1), "the next update starts from the last good commit");
});

test("AC46, AC47, AC4: a run queued while an update waits, or while an address change waits on a repository with code, is accepted (not repository-not-ready) and updates after the lane jobs", async () => {
  await fresh();
  const target = await connected();
  const suite = await suiteOn(target.id);
  const slot = fake().gate();
  fake().script("clone", { hold: slot, lines: [resultLine("main", full(B2))] });
  const holder = spec();
  assert.equal((await connect(holder)).status, 201);
  await slot.reached;
  fake().script("update", { lines: [resultLine("main", full(C3), false)] });
  const manual = await press("lead.one", target.id);
  assert.deepEqual([manual.status, manual.json.git.state, manual.json.git.ready], [202, "waiting", true]);
  const queued = await startRun(suite);
  assert.equal(queued.status, 201, "queued, not repository-not-ready: " + queued.text);
  fake().script("update", { lines: [resultLine("main", full(D4), false)] });
  slot.open();
  const ready = await codeReady(queued.json.id);
  assert.equal(ready.code.commit, D4);
  await runEnds(queued.json.id);
  const targetOps = opsOf().filter((op) => op.endsWith(":" + target.body.folder));
  assert.deepEqual(targetOps, ["update:" + target.body.folder, "update:" + target.body.folder], "the update in the lane, then the run's own");
  assert.equal(opsOf().findIndex((op) => op === "clone:" + holder.folder) < opsOf().findIndex((op) => op === "update:" + target.body.folder), true);
  await idle(holder.name);
  // A pending address change on a repository that has code still counts as ready.
  const second = fake().gate();
  fake().script("clone", { hold: second, lines: [resultLine("main", full(B2))] });
  const other = spec();
  assert.equal((await connect(other)).status, 201);
  await second.reached;
  const moved = await hosted.call(as("lead.one"), "PUT", `/repositories/${target.id}/git`, { url: `${ADDRESS}moved-update-${seq}.git`, token: NEW_TOKEN });
  assert.equal(moved.status, 200, moved.text);
  assert.deepEqual([moved.json.git.state, moved.json.git.ready], ["waiting", true]);
  second.open();
  await idle(other.name);
  await idle(target.body.name);
});

test("AC3, AC5, AC70: no update and no code key for a hand clone, a disconnected repository or a repository whose first clone failed", async () => {
  await fresh();
  // Hand clone.
  const hand = "hand-update-" + ++seq;
  const created = await hosted.call(as("lead.one"), "POST", `/projects/${P()}/repositories`, { name: hand, location: "/data/repos/" + hand });
  fake().repositories.set(hand, { origin: null, managed: false });
  const handRun = await startRun(await suiteOn(created.json.id));
  assert.equal(handRun.status, 201, handRun.text);
  const ended = await runEnds(handRun.json.id);
  assert.ok(!("code" in ended), "the run page holds no update commit id or warning");
  assert.ok(!("code" in (await runList()).find((item) => item.id === handRun.json.id)));
  // Disconnected.
  const { id, body } = await connected();
  const suite = await suiteOn(id);
  assert.equal((await hosted.call(as("lead.one"), "DELETE", `/repositories/${id}/git`)).status, 204);
  const gone = await startRun(suite);
  assert.equal(gone.status, 201, gone.text);
  assert.ok(!("code" in (await runEnds(gone.json.id))));
  // A first clone that failed: refused at start, and nothing is updated.
  fake().script("clone", { exit: 13 });
  const bad = spec();
  assert.equal((await connect(bad)).status, 201);
  const failed = await idle(bad.name);
  const refused = await startRun(await suiteOn(failed.id));
  assert.deepEqual([refused.status, refused.json.error], [409, "repository-not-ready"]);
  assert.deepEqual(updateJobs(), []);
  assert.deepEqual(fake().jobs().filter((job) => String(job.body!.repository).endsWith(body.folder)), []);
});

test("AC8, AC9: a Viewer reads a run's update warning but not its commit; a member reads both; an external account never reads the commit", async () => {
  await fresh();
  const { id } = await connected();
  const suite = await suiteOn(id);
  fake().script("update", { exit: 11 });
  const run = await startRun(suite);
  await codeReady(run.json.id);
  await runEnds(run.json.id);
  for (const account of ["lead.one", "member.one", "admin"]) {
    const read = await runOf(run.json.id, account);
    assert.deepEqual(read.code, { phase: "ready", commit: A1, updateReason: "repository-not-found", dependenciesReason: null }, account);
    assert.equal((await runList(account)).find((item) => item.id === run.json.id).code.commit, A1, account + " list");
  }
  const viewer = await runOf(run.json.id, "viewer.one");
  assert.deepEqual(viewer.code, { phase: "ready", updateReason: "repository-not-found", dependenciesReason: null }, "no commit key");
  assert.ok(!("commit" in (await runList("viewer.one")).find((item) => item.id === run.json.id).code));
  const external = await hosted.call(as("client.qa"), "GET", `/runs/${run.json.id}`);
  assert.ok([200, 403, 404].includes(external.status), String(external.status));
  assert.ok(!external.text.includes(A1), "an external account never reads the commit");
  assert.ok(!(await hosted.call(as("viewer.one"), "GET", `/runs/${run.json.id}`)).text.includes(A1));
});

test("AC71: local mode: the jobs route answers 404 for update, and runs carry no code key", async () => {
  const local = await new Instance({ local: true }).open();
  try {
    const cookie = await local.login("local");
    const project = (await local.call(cookie, "POST", "/projects", { name: "Local update" })).json.id as string;
    const repository = (await local.call(cookie, "POST", `/projects/${project}/repositories`, { name: "sample", location: "/srv/anywhere/sample" })).json;
    for (const kind of ["update", "clone", "install"]) {
      const reply = await local.call(cookie, "POST", `/repositories/${repository.id}/git/jobs`, { kind });
      assert.deepEqual([reply.status, reply.json?.error], [404, "not-found"], kind);
    }
    const put = await local.call(cookie, "PUT", `/repositories/${repository.id}/git`, { branch: "dev" });
    assert.equal(put.status, 404);
    const suite = await local.call(cookie, "POST", `/projects/${project}/suites`, { name: "local suite", kind: "vitest", repositoryId: repository.id });
    assert.equal(suite.status, 201, suite.text);
    const run = await local.call(cookie, "POST", `/suites/${suite.json.id}/runs`, {});
    assert.equal(run.status, 201, run.text);
    assert.ok(!("code" in run.json));
    const ended = await until("the local run to end", async () => {
      const read = (await local.call(cookie, "GET", `/runs/${run.json.id}`)).json;
      return ["error", "failed", "passed", "cancelled"].includes(read.status) && read;
    });
    assert.ok(!("code" in ended));
    const listed = (await local.call(cookie, "GET", `/runs?projectId=${project}`)).json;
    for (const item of Array.isArray(listed) ? listed : listed.items) assert.ok(!("code" in item));
    assert.deepEqual(local.fake.requests, [], "no update, no job, nothing for the launcher");
  } finally {
    await local.close();
  }
});

test("AC54, AC53: after updates of every kind the data directory and the server output hold neither the token nor the user name", async () => {
  await fresh();
  const { body, id } = await connected();
  const suite = await suiteOn(id);
  fake().script("update", { lines: [["stderr", `https://${USER}:${TOKEN}@gitlab.example.com/x\n`]], exit: 10 });
  assert.equal((await press("lead.one", id)).status, 202);
  await idle(body.name);
  fake().script("update", { lines: [resultLine("main", full(B2), false)] });
  assert.equal((await press("lead.one", id)).status, 202);
  await idle(body.name);
  fake().script("update", { lines: [resultLine("staging", full(C3), false)] });
  assert.equal((await hosted.call(as("lead.one"), "PUT", `/repositories/${id}/git`, { branch: "staging" })).status, 200);
  await idle(body.name);
  await runEnds((await startRun(suite)).json.id);
  const files: string[] = [];
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) await walk(join(dir, entry.name));
      else files.push(join(dir, entry.name));
    }
  };
  await walk(hosted.dataDir);
  for (const file of files) {
    const bytes = await readFile(file);
    for (const needle of ENCODED) assert.ok(!bytes.includes(Buffer.from(needle)), file + " holds " + needle.slice(0, 12));
  }
  for (const job of fake().jobs("update")) {
    assert.deepEqual(await readdir(join(hosted.dataDir, "tmp")).then((names) => names.filter((name) => name === job.body!.jobId), () => []), [], "the update's scratch folder is removed");
    clean("update request", job.raw);
  }
  for (const needle of ENCODED) assert.ok(!hosted.output.includes(needle), "server output holds " + needle.slice(0, 12));
  const runRows = hosted.sqlite((db) => db.prepare("SELECT code FROM runs WHERE code IS NOT NULL").all() as Array<{ code: string }>);
  assert.ok(runRows.length > 0, "runs.code is written");
  for (const row of runRows) clean("runs.code", row.code);
});

// TB-017 (ADR 0009): the update base is the full commit id; screens keep 12 characters. Criterion numbers are TB-017's.
const storedCommit = (id: string) => hosted.sqlite((db) => (db.prepare("SELECT commit_id AS sha FROM repository_git WHERE repository_id = ?").get(id) as { sha: string | null }).sha);
const setStoredCommit = (id: string, commit: string) => hosted.sqlite((db) => db.prepare("UPDATE repository_git SET commit_id = ? WHERE repository_id = ?").run(commit, id), false);
const SHA256 = (seed: string) => seed.repeat(64).slice(0, 64);

test("AC1, AC2, AC5, AC10: a clone stores the full 40-hex id and the API shows its first 12; an update sends the full id as base and stores the new tip's", async () => {
  await fresh();
  const { body, id, row } = await connected("0123456789ab");
  assert.equal(storedCommit(id), full("0123456789ab"), "AC1: the stored last good commit is the full id");
  assert.match(storedCommit(id)!, /^[0-9a-f]{40}$/);
  assert.equal(row.git.commit, "0123456789ab", "AC10: 12 characters in the API");
  fake().script("update", { lines: [resultLine("main", full("fedcba987654"), false)] });
  assert.equal((await press("lead.one", id)).status, 202);
  const done = await idle(body.name);
  assert.equal(updateJobs()[0]!.body!.base, full("0123456789ab"), "AC5: the launcher gets the full id");
  assert.equal(storedCommit(id), full("fedcba987654"), "AC2: the new tip's full id is stored");
  assert.equal(done.git.commit, "fedcba987654", "AC10");
  for (const account of ["lead.one", "member.one", "admin"]) assert.equal((await one(body.name, account)).git.commit, "fedcba987654", account);
});

test("AC3: a 64-hex (SHA-256) result is stored whole by a clone and an update, sent as base, and shown as 12 characters", async () => {
  await fresh();
  const first = SHA256("1a2b3c4d");
  fake().script("clone", { lines: [resultLine("main", first)] });
  const body = spec({ tokenUsername: USER });
  assert.equal((await connect(body)).status, 201);
  const cloned = await idle(body.name);
  assert.equal(storedCommit(cloned.id), first);
  assert.equal(cloned.git.commit, first.slice(0, 12));
  fake().requests.length = 0;
  const second = SHA256("9e8d7c6b");
  fake().script("update", { lines: [resultLine("main", second, false)] });
  assert.equal((await press("lead.one", cloned.id)).status, 202);
  const done = await idle(body.name);
  assert.equal(updateJobs()[0]!.body!.base, first, "the 64-hex base reaches the launcher");
  assert.equal(storedCommit(cloned.id), second);
  assert.equal(done.git.commit, second.slice(0, 12));
});

test("AC1, AC4: a result whose commit is not 40 or 64 lowercase hex is refused: a clone ends clone-failed with no commit, an update ends update-failed and keeps the last good commit", async () => {
  await fresh();
  const bad = ["abcdef012345", "a".repeat(39), "a".repeat(41), "a".repeat(63), "a".repeat(65), "A".repeat(40), "g".repeat(40), ""];
  for (const commit of bad) {
    fake().script("clone", { lines: [resultLine("main", commit)] });
    const body = spec({ tokenUsername: USER });
    assert.equal((await connect(body)).status, 201);
    const failed = await idle(body.name);
    assert.deepEqual([failed.git.state, failed.git.reason, failed.git.commit ?? null, failed.git.ready], ["failed", "clone-failed", null, false], "clone: " + commit);
    assert.equal(storedCommit(failed.id), null, "clone: nothing stored for " + commit);
  }
  const { body, id } = await connected("0123456789ab");
  for (const commit of bad) {
    fake().script("update", { lines: [resultLine("main", commit, false)] });
    assert.equal((await press("lead.one", id)).status, 202);
    const failed = await idle(body.name);
    assert.deepEqual([failed.git.state, failed.git.reason, failed.git.commit, failed.git.ready], ["failed", "update-failed", "0123456789ab", true], "update: " + commit);
    assert.equal(storedCommit(id), full("0123456789ab"), "update: the stored commit is unchanged after " + commit);
  }
});

test("AC13, AC14: a row stored before TB-017 (12 characters) is shown as it is, sent as base as it is, and a successful update stores the full id", async () => {
  await fresh();
  const { body, id } = await connected();
  setStoredCommit(id, "a1b2c3d4e5f6");
  for (const account of ["lead.one", "member.one", "admin"]) assert.equal((await one(body.name, account)).git.commit, "a1b2c3d4e5f6", account + ": shown as before");
  assert.equal(storedCommit(id), "a1b2c3d4e5f6", "AC13: nothing rewritten");
  fake().script("update", { lines: [resultLine("main", full("b2c3d4e5f6a1"), false)] });
  assert.equal((await press("lead.one", id)).status, 202);
  const done = await idle(body.name);
  assert.equal(updateJobs()[0]!.body!.base, "a1b2c3d4e5f6", "the 12-character base is sent as it is");
  assert.equal(storedCommit(id), full("b2c3d4e5f6a1"), "AC14: the full id replaces it");
  assert.equal(done.git.commit, "b2c3d4e5f6a1");
});

test("AC15: a failed update of a 12-character row keeps it, and the next update sends it again", async () => {
  await fresh();
  const { body, id } = await connected();
  setStoredCommit(id, "a1b2c3d4e5f6");
  fake().script("update", { exit: 13 });
  fake().script("update", { exit: 13 });
  for (let round = 0; round < 2; round++) {
    assert.equal((await press("lead.one", id)).status, 202);
    const failed = await idle(body.name);
    assert.deepEqual([failed.git.state, failed.git.commit], ["failed", "a1b2c3d4e5f6"], "round " + round);
    assert.equal(storedCommit(id), "a1b2c3d4e5f6");
  }
  assert.deepEqual(updateJobs().map((job) => job.body!.base), ["a1b2c3d4e5f6", "a1b2c3d4e5f6"]);
});

test("AC12: a Viewer and an external account read no commit of a repository that holds a full id, a 64-hex id or a legacy 12", async () => {
  await fresh();
  const { body, id } = await connected();
  for (const commit of [full("abcdef012345"), SHA256("cafe"), "abcdef012345"]) {
    setStoredCommit(id, commit);
    const viewer = (await one(body.name, "viewer.one")).git;
    assert.ok(!("commit" in viewer), "Viewer, " + commit.length);
    const external = ((await hosted.call(as("client.qa"), "GET", `/projects/${P()}/repository-states`)).json as any[]).at(-1);
    assert.ok(!("commit" in external), "external, " + commit.length);
    for (const text of [JSON.stringify(viewer), JSON.stringify(external)]) assert.ok(!text.includes(commit.slice(0, 12)), "no part of the id: " + commit.length);
    assert.equal((await one(body.name, "lead.one")).git.commit, commit.slice(0, 12));
  }
});

test("AC11: a run on a repository holding a full id records its first 12 characters, in the run and in the list", async () => {
  await fresh();
  const { id } = await connected("0123456789ab");
  const suite = await suiteOn(id);
  fake().script("update", { lines: [resultLine("main", full("beadfeed1234"), false)] });
  const run = await startRun(suite);
  assert.equal(run.status, 201, run.text);
  const ready = await codeReady(run.json.id);
  assert.equal(ready.code.commit, "beadfeed1234");
  assert.equal(updateJobs()[0]!.body!.base, full("0123456789ab"));
  assert.equal(storedCommit(id), full("beadfeed1234"));
  assert.equal((await runList()).find((item) => item.id === run.json.id).code.commit, "beadfeed1234");
  await runEnds(run.json.id);
});

// TB-018 (ADR 0010): the fetch's cleanup lines and size marker. Criterion numbers are TB-018's.
const CLEANED = "Cleaned up git data: 1.4 GB to 610 MB";
const PRUNE_MARKER = "TEST_BENCH_PRUNE " + JSON.stringify({ before: 1_503_238_554, after: 639_631_360 });
const cleanup: Array<["stdout", string]> = [["stdout", CLEANED + "\n"], ["stdout", PRUNE_MARKER + "\n"]];
/** The repository.update entries of one repository, newest first. */
const updateEntries = async (name: string) => (await audit()).filter((entry) => entry.action === "repository.update" && entry.detail.repository === name);
const roles = ["lead.one", "member.one", "starter.one", "settings.one", "cases.one", "admin"];

test("TB-018 AC8, AC9, AC10, AC20: a prune keeps the state updating then up-to-date with no reason; members read the cleanup line as output, a Viewer and an external account read no output or size; the audit holds the sizes", async () => {
  await fresh();
  const { body, id } = await connected();
  const gate = fake().gate();
  fake().script("update", { lines: [...cleanup, resultLine("main", full(B2), false)], hold: gate });
  assert.equal((await press("lead.one", id)).status, 202);
  await gate.reached;
  const during = (await one(body.name)).git;
  assert.deepEqual([during.state, during.reason, during.ready], ["updating", null, true], "no new state while it prunes");
  gate.open();
  const done = await idle(body.name);
  assert.deepEqual([done.git.state, done.git.reason, done.git.commit], ["up-to-date", null, B2]);
  for (const account of roles) assert.deepEqual((await one(body.name, account)).git.output, [CLEANED], account + ": the line, not the marker");
  const viewer = (await one(body.name, "viewer.one")).git;
  assert.ok(!("output" in viewer), "a Viewer's git has no output");
  const states = (await hosted.call(as("client.qa"), "GET", `/projects/${P()}/repository-states`)).text;
  for (const text of [JSON.stringify(viewer), states]) assert.ok(!/Cleaned up|610|1\.4 GB|TEST_BENCH_PRUNE|1503238554|639631360/.test(text), "no size for a Viewer or an external account");
  const [entry] = await updateEntries(body.name);
  assert.deepEqual([entry!.detail.pruned, entry!.detail.sizeBefore, entry!.detail.sizeAfter, entry!.detail.outcome], [true, 1_503_238_554, 639_631_360, "up-to-date"]);

  // A later update without a prune clears the line and audits pruned false, with no sizes.
  fake().script("update", { lines: [resultLine("main", full(C3), false)] });
  assert.equal((await press("lead.one", id)).status, 202);
  assert.deepEqual((await idle(body.name)).git.output, []);
  const [next] = await updateEntries(body.name);
  assert.equal(next!.detail.pruned, false);
  assert.ok(!("sizeBefore" in next!.detail) && !("sizeAfter" in next!.detail));
});

test("TB-018 AC10, AC8: a prune with a changed lockfile still ends up-to-date and keeps the line through the install: success, no lockfile, and a failing install (the line first)", async () => {
  await fresh();
  const { body, id } = await connected();
  fake().script("update", { lines: [...cleanup, resultLine("main", full(B2), true)] });
  assert.equal((await press("lead.one", id)).status, 202);
  let done = await idle(body.name);
  assert.deepEqual([done.git.state, done.git.dependencies, done.git.output], ["up-to-date", "installed", [CLEANED]]);
  assert.deepEqual(opsOf(), ["update", "install", "browsers"].map((op) => op + ":" + body.folder));

  fake().script("update", { lines: [...cleanup, resultLine("main", full(C3), true)] });
  fake().script("install", { refuse: { status: 400, error: "no-lockfile" } });
  assert.equal((await press("lead.one", id)).status, 202);
  done = await idle(body.name);
  assert.deepEqual([done.git.state, done.git.dependencies, done.git.dependenciesReason, done.git.output], ["up-to-date", "manual", "no-lockfile", [CLEANED]]);

  fake().script("update", { lines: [...cleanup, resultLine("main", full(D4), true)] });
  fake().script("install", { exit: 1, lines: [["stderr", "ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE\n"]] });
  assert.equal((await press("lead.one", id)).status, 202);
  done = await idle(body.name);
  assert.deepEqual([done.git.state, done.git.dependencies, done.git.dependenciesReason], ["up-to-date", "failed", "install-failed"]);
  assert.deepEqual(done.git.output, [CLEANED, "ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE"], "the cleanup line, then the install's lines");
});

test("TB-018 AC12, AC20: an update still too large after its cleanup (exit 14) fails too-large, keeps commit and code ready; the output holds the cleanup line and never the marker; the audit has the sizes", async () => {
  await fresh();
  const { body, id } = await connected();
  fake().script("update", { lines: cleanup, exit: 14 });
  assert.equal((await press("lead.one", id)).status, 202);
  const failed = await idle(body.name);
  assert.deepEqual([failed.git.state, failed.git.reason, failed.git.commit, failed.git.ready, failed.git.dependencies], ["failed", "too-large", A1, true, "installed"]);
  assert.ok(failed.git.output.includes(CLEANED), JSON.stringify(failed.git.output));
  assert.ok(!failed.git.output.some((line: string) => line.includes("TEST_BENCH_PRUNE")), "the marker is not stored output");
  const viewer = (await one(body.name, "viewer.one")).git;
  assert.deepEqual([viewer.state, viewer.reason], ["failed", "too-large"]);
  assert.ok(!("output" in viewer));
  const [entry] = await updateEntries(body.name);
  assert.deepEqual([entry!.detail.outcome, entry!.detail.pruned, entry!.detail.sizeBefore, entry!.detail.sizeAfter], ["too-large", true, 1_503_238_554, 639_631_360]);
  // Update now works again from there.
  fake().script("update", { lines: [resultLine("main", full(B2), false)] });
  assert.equal((await press("lead.one", id)).status, 202);
  const ok = await idle(body.name);
  assert.deepEqual([ok.git.state, ok.git.reason, ok.git.commit], ["up-to-date", null, B2]);
});

test("TB-018 AC14: a failed cleanup does not fail the update: the Cleanup failed line is kept as output, state up-to-date, reason null, pruned false", async () => {
  await fresh();
  const { body, id } = await connected();
  fake().script("update", { lines: [["stdout", "Cleanup failed: took too long\n"], resultLine("main", full(B2), false)] });
  assert.equal((await press("lead.one", id)).status, 202);
  const done = await idle(body.name);
  assert.deepEqual([done.git.state, done.git.reason, done.git.commit, done.git.output], ["up-to-date", null, B2, ["Cleanup failed: took too long"]]);
  const [entry] = await updateEntries(body.name);
  assert.equal(entry!.detail.pruned, false, "no marker, no prune");
  assert.ok(!("sizeBefore" in entry!.detail));
  assert.ok(!("output" in (await one(body.name, "viewer.one")).git));
});

test("TB-018 AC10, AC20: only stdout counts: a marker or cleanup line on stderr is ignored, and a marker that is not two non-negative safe integers never makes pruned true or reaches the output", async () => {
  await fresh();
  const { body, id } = await connected();
  const bad = ['{"before":-1,"after":5}', '{"before":1.5,"after":2}', '{"before":"1","after":2}', '{"before":9007199254740993,"after":1}', '{"before":1}', "[1,2]", "not json", ""];
  const lines: Array<["stdout" | "stderr", string]> = [
    ["stderr", PRUNE_MARKER + "\n"],
    ["stderr", "Cleaned up git data: forged\n"],
    ["stderr", "Cleanup failed: forged\n"],
    ...bad.map((text): ["stdout", string] => ["stdout", `TEST_BENCH_PRUNE ${text}\n`]),
    resultLine("main", full(B2), false),
  ];
  fake().script("update", { lines });
  assert.equal((await press("lead.one", id)).status, 202);
  const done = await idle(body.name);
  assert.deepEqual([done.git.state, done.git.reason, done.git.output], ["up-to-date", null, []]);
  const [entry] = await updateEntries(body.name);
  assert.equal(entry!.detail.pruned, false);
  assert.ok(!("sizeBefore" in entry!.detail) && !("sizeAfter" in entry!.detail));
});

test("TB-018 AC20: a refusal by the launcher and a runner that is down audit pruned false, no sizes; a clone audits pruned too", async () => {
  await fresh();
  const { body, id } = await connected();
  fake().script("update", { refuse: { status: 409, error: "folder-in-use" } });
  assert.equal((await press("lead.one", id)).status, 202);
  await idle(body.name);
  fake().down = true;
  try {
    assert.equal((await press("lead.one", id)).status, 202);
    await until("the update to fail", async () => ((await one(body.name)).git.reason === "runner-unavailable") && true);
  } finally {
    fake().down = false;
  }
  await idle(body.name);
  const entries = await updateEntries(body.name);
  assert.deepEqual(entries.slice(0, 2).map((entry) => [entry.detail.outcome, entry.detail.pruned, "sizeBefore" in entry.detail]), [["runner-unavailable", false, false], ["folder-in-use", false, false]]);

  // The clone's own entry carries the same fields.
  fake().script("clone", { lines: [...cleanup, resultLine("main", full(B2))] });
  const second = spec({ tokenUsername: USER });
  assert.equal((await connect(second)).status, 201);
  const cloned = await idle(second.name);
  assert.deepEqual(cloned.git.output, [CLEANED]);
  const entry = (await audit()).find((item) => item.action === "repository.clone" && item.detail.repository === second.name)!;
  assert.deepEqual([entry.detail.pruned, entry.detail.sizeBefore, entry.detail.sizeAfter], [true, 1_503_238_554, 639_631_360]);
});

test("TB-018 AC18, AC20: a token in a cleanup line or a marker is redacted in the output and never reaches the audit entry or any response", async () => {
  await fresh();
  const { body, id } = await connected();
  fake().script("update", {
    lines: [
      ["stdout", `Cleanup failed: ${TOKEN} and ${USER}:${TOKEN} and ${b64(`${USER}:${TOKEN}`)}\n`],
      ["stdout", `TEST_BENCH_PRUNE ${JSON.stringify({ before: 10, after: 5, token: TOKEN, user: USER })}\n`],
      resultLine("main", full(B2), false),
    ],
  });
  assert.equal((await press("lead.one", id)).status, 202);
  const done = await idle(body.name);
  assert.equal(done.git.output.length, 1);
  assert.match(done.git.output[0], /^Cleanup failed: /);
  assert.ok(done.git.output[0].includes("[secret]"), done.git.output[0]);
  for (const needle of ENCODED) assert.ok(!done.git.output.join("\n").includes(needle), "output holds " + needle.slice(0, 12));
  const [entry] = await updateEntries(body.name);
  assert.deepEqual([entry!.detail.pruned, entry!.detail.sizeBefore, entry!.detail.sizeAfter], [true, 10, 5]);
  assert.deepEqual(Object.keys(entry!.detail).sort(), ["outcome", "projectId", "pruned", "repository", "sizeAfter", "sizeBefore", "trigger", "user"]);
  clean("audit", JSON.stringify(await audit()));
});

test("TB-018 AC20: the update's audit entry is there as soon as the repository shows the update ended", async () => {
  await fresh();
  const { body, id } = await connected();
  // A scratch folder of a few hundred files takes a moment to remove after the job ends: the end state must not show before the entry.
  fake().script("update", (job) => {
    for (let i = 0; i < 300; i++) writeFileSync(join(hosted.dataDir, "tmp", String(job.jobId), "f" + i), "");
    return { lines: [resultLine("main", full(B2), false)] };
  });
  assert.equal((await press("lead.one", id)).status, 202);
  await until("the new commit", async () => (await one(body.name)).git.commit === B2);
  assert.equal((await updateEntries(body.name)).length, 1);
});

// ---------------------------------------------------------------------------------------------------------------------
// TB-020 (ADR 0011): a job container killed for memory ends `out-of-memory`; the fake's `outOfMemory` is the launcher's
// last line {"error":"out-of-memory"}. Criterion numbers are the spec's. 10 and 11 (timeout, cancel) are in
// launcher-job.test.ts and confined.test.ts (the 10-minute timeout cannot be waited for here) and, for a cancel during
// an update, in "TB-004 AC50, AC51, AC20" of this file.
// ---------------------------------------------------------------------------------------------------------------------
const KILLED: Array<["stderr", string]> = [["stderr", "npm ERR! Killed MEMCANARY-out-of-memory-line\n"]];
const OOM_LINE = "MEMCANARY-out-of-memory-line";

test("TB-020 AC5, AC13: a clone killed for memory ends failed with reason out-of-memory, not clone-failed; not ready, no install; a Viewer and an external account read the same keys as for any failed clone; Try again works", async () => {
  await fresh();
  fake().script("clone", { lines: KILLED, outOfMemory: true }, { exit: 19, lines: KILLED });
  const killed = spec({ tokenUsername: USER });
  assert.equal((await connect(killed)).status, 201);
  const done = await idle(killed.name);
  assert.deepEqual([done.git.state, done.git.reason, done.git.ready, done.git.dependencies], ["failed", "out-of-memory", false, "none"]);
  assert.equal(done.git.commit ?? null, null);
  assert.deepEqual(fake().jobs("install"), [], "no install after a killed clone");
  assert.ok(done.git.output.some((line: string) => line.includes(OOM_LINE)), "members read the output before the kill");
  // The same answer shapes as another failed clone (exit 19).
  const plain = spec({ tokenUsername: USER });
  assert.equal((await connect(plain)).status, 201);
  const other = await idle(plain.name);
  assert.equal(other.git.reason, "clone-failed");
  for (const account of roles) assert.deepEqual(Object.keys((await one(killed.name, account)).git).sort(), Object.keys((await one(plain.name, account)).git).sort(), account);
  const viewer = (await one(killed.name, "viewer.one")).git;
  assert.deepEqual([viewer.state, viewer.reason], ["failed", "out-of-memory"]);
  assert.deepEqual(Object.keys(viewer).sort(), Object.keys((await one(plain.name, "viewer.one")).git).sort());
  for (const key of ["output", "url", "branch", "checkedOutBranch", "commit"]) assert.ok(!(key in viewer), "a Viewer's git has no " + key);
  assert.ok(!JSON.stringify(viewer).includes(OOM_LINE));
  const states = (await hosted.call(as("client.qa"), "GET", `/projects/${P()}/repository-states`)).json as any[];
  const killedRow = states.find((item) => item.reason === "out-of-memory");
  const plainRow = states.find((item) => item.reason === "clone-failed");
  assert.deepEqual(Object.keys(killedRow).sort(), ["dependencies", "dependenciesReason", "presence", "reason", "state"]);
  assert.deepEqual(Object.keys(killedRow).sort(), Object.keys(plainRow).sort(), "an external account reads no more than for any failed job");
  assert.ok(!JSON.stringify(states).includes(OOM_LINE));
  assert.equal((await hosted.call(as("client.qa"), "GET", `/projects/${P()}/repositories`)).status, 403);
  // Try again, now with room: a fresh clone and an install.
  const again = await hosted.call(as("lead.one"), "POST", `/repositories/${done.id}/git/jobs`, { kind: "clone" });
  assert.equal(again.status, 202, again.text);
  const ok = await idle(killed.name);
  assert.deepEqual([ok.git.state, ok.git.reason, ok.git.dependencies], ["up-to-date", null, "installed"]);
  const entry = (await audit()).find((item) => item.action === "repository.clone" && item.detail.repository === killed.name && item.detail.outcome === "out-of-memory");
  assert.ok(entry, "the clone's audit entry holds the outcome");
  assert.ok(!JSON.stringify(entry).includes(OOM_LINE), "and no output line");
  clean("audit", JSON.stringify(await audit()));
});

test("TB-020 AC6, AC12: an update killed for memory ends failed out-of-memory, keeps the last good commit and the code ready, installs nothing; the audit holds the outcome and no output or secret; Update now works again", async () => {
  await fresh();
  const { body, id, row } = await connected();
  fake().script("update", { lines: KILLED, outOfMemory: true });
  assert.equal((await press("lead.one", id)).status, 202);
  const failed = await idle(body.name);
  assert.deepEqual([failed.git.state, failed.git.reason], ["failed", "out-of-memory"]);
  assert.deepEqual([failed.git.commit, failed.git.checkedOutBranch, failed.git.updatedAt, failed.git.ready, failed.git.dependencies], [A1, "main", row.git.updatedAt, true, "installed"], "the last good code stays and is runnable");
  assert.deepEqual(opsOf(), ["update:" + body.folder], "no install and no browsers after a killed update");
  assert.ok(failed.git.output.some((line: string) => line.includes(OOM_LINE)));
  const [entry] = await updateEntries(body.name);
  assert.equal(entry!.detail.outcome, "out-of-memory");
  assert.deepEqual(Object.keys(entry!.detail).sort(), ["outcome", "projectId", "pruned", "repository", "trigger", "user"], "no output key, no token key");
  assert.equal(entry!.detail.trigger, "manual");
  const text = JSON.stringify(await audit());
  assert.ok(!text.includes(OOM_LINE), "no output line in the audit");
  clean("audit", text);
  // A Viewer reads the reason, no output.
  const viewer = (await one(body.name, "viewer.one")).git;
  assert.deepEqual([viewer.state, viewer.reason], ["failed", "out-of-memory"]);
  assert.ok(!("output" in viewer) && !("commit" in viewer));
  fake().requests.length = 0;
  fake().script("update", { lines: [resultLine("main", full(B2), false)] });
  assert.equal((await press("lead.one", id)).status, 202);
  const ok = await idle(body.name);
  assert.deepEqual([ok.git.state, ok.git.reason, ok.git.commit], ["up-to-date", null, B2]);
  assert.equal(updateJobs()[0]!.body!.base, full(A1), "the base is still the last good commit");
});

test("TB-020 AC7, AC12: an install or browsers step killed for memory ends the dependencies failed out-of-memory, not install-failed; the code stays up-to-date and ready; no browsers step after a killed install; the audit holds the outcome", async () => {
  await fresh();
  // After a clone: the install is killed.
  fake().script("install", { lines: KILLED, outOfMemory: true });
  const cloned = spec({ tokenUsername: USER });
  assert.equal((await connect(cloned)).status, 201);
  let row = await idle(cloned.name);
  assert.deepEqual([row.git.state, row.git.reason, row.git.dependencies, row.git.dependenciesReason, row.git.ready], ["up-to-date", null, "failed", "out-of-memory", true]);
  assert.deepEqual(fake().jobs().map((job) => job.body!.op), ["clone", "install"], "no browsers step after a killed install");
  assert.ok(row.git.output.some((line: string) => line.includes(OOM_LINE)));
  // Install again, the browsers step is killed.
  fake().requests.length = 0;
  fake().script("browsers", { outOfMemory: true });
  assert.equal((await press("starter.one", row.id, "install")).status, 202);
  row = await idle(cloned.name);
  assert.deepEqual([row.git.dependencies, row.git.dependenciesReason, row.git.state], ["failed", "out-of-memory", "up-to-date"]);
  assert.deepEqual(fake().jobs().map((job) => job.body!.op), ["install", "browsers"]);
  // An update that changes the lockfile, then a killed install.
  const { body, id } = await connected();
  fake().script("update", { lines: [resultLine("main", full(B2), true)] });
  fake().script("install", { outOfMemory: true });
  assert.equal((await press("lead.one", id)).status, 202);
  const updated = await idle(body.name);
  assert.deepEqual([updated.git.state, updated.git.commit, updated.git.dependencies, updated.git.dependenciesReason, updated.git.ready], ["up-to-date", B2, "failed", "out-of-memory", true]);
  const viewer = (await one(body.name, "viewer.one")).git;
  assert.equal(viewer.dependenciesReason ?? "out-of-memory", "out-of-memory", "a Viewer reads at most the same reason");
  const installs = (await audit()).filter((item) => item.action === "repository.install" && item.detail.outcome === "out-of-memory");
  assert.ok(installs.length >= 3, "each killed install sequence has its audit entry: " + installs.length);
  assert.ok(!JSON.stringify(installs).includes(OOM_LINE), "no output line in the audit");
  // Then it recovers.
  fake().requests.length = 0;
  assert.equal((await press("lead.one", id, "install")).status, 202);
  assert.equal((await idle(body.name)).git.dependencies, "installed");
});

test("TB-020 AC5: an adopt step killed for memory ends the repository failed with reason out-of-memory", async () => {
  await fresh();
  fake().script("adopt", { outOfMemory: true });
  const body = spec({ tokenUsername: USER });
  fake().repositories.set(body.folder, { origin: body.url, managed: false });
  assert.equal((await connect(body)).status, 201);
  const done = await idle(body.name);
  assert.deepEqual([done.git.state, done.git.reason], ["failed", "out-of-memory"]);
});

test("TB-020 AC14: a local instance ignores TB_JOB_MEMORY (even an invalid one): it starts and the repository routes still answer 404", async () => {
  const saved = process.env.TB_JOB_MEMORY;
  process.env.TB_JOB_MEMORY = "lots";
  const local = await new Instance({ local: true }).open();
  try {
    const cookie = await local.login("local");
    const project = (await local.call(cookie, "POST", "/projects", { name: "Local memory" })).json.id as string;
    assert.equal((await local.call(cookie, "POST", `/projects/${project}/repositories`, { name: "sample", location: "/srv/anywhere/sample" })).status, 201);
    const reply = await local.call(cookie, "POST", `/projects/${project}/repositories/connect`, spec());
    assert.deepEqual([reply.status, reply.json?.error], [404, "not-found"]);
    assert.deepEqual(local.fake.requests, []);
    assert.ok(!local.output.includes("invalid-job-memory"), local.output);
  } finally {
    if (saved === undefined) delete process.env.TB_JOB_MEMORY;
    else process.env.TB_JOB_MEMORY = saved;
    await local.close();
  }
});

// TB-021: one owner per hosted folder, also for a plain repository added with "Already on the VM". Criterion numbers (AC) are
// those of the spec. AC12 is the existing TB-008 test in runs.test.ts ("a confined run of a repository another project also
// points at is refused"), a path this ticket does not touch. AC16 (the form text) is in apps/web/src/pages.
const plain = (body: Record<string, unknown>, account = "lead.one", project = P()) => hosted.call(as(account), "POST", `/projects/${project}/repositories`, body);
const newFolder = () => "tb21-" + ++seq;
/** A plain add body with its own name; `folder` is the folder name under /data/repos. */
const hand = (folder: string) => ({ name: "hand-" + ++seq, location: "/data/repos/" + folder });
const ownerOf = (folder: string) => (hosted.sqlite((db) => db.prepare("SELECT project_id FROM repository_folders WHERE location = ?").get("/data/repos/" + folder)) as { project_id: string } | undefined)?.project_id ?? null;
const rowsAt = async (folder: string, project = P()) => (await list("admin", project)).filter((item) => item.location === "/data/repos/" + folder);
const refused = (reply: Reply, status: number, error: string, label: string) => assert.deepEqual([reply.status, reply.json?.error], [status, error], label + ": " + reply.text);
/** A adds a plain row at a new folder and deletes it again: A still owns the folder. */
async function releasedByA() {
  const folder = newFolder();
  const added = await plain(hand(folder));
  assert.equal(added.status, 201, added.text);
  assert.equal((await hosted.call(as("lead.one"), "DELETE", `/repositories/${added.json.id}`)).status, 204);
  assert.equal(ownerOf(folder), world.ids.A, "A keeps the folder after the delete");
  return folder;
}

test("TB-021 AC1: another project's plain add at a folder a plain or a connected row of A uses answers 409 folder-in-use and stores nothing", async () => {
  await fresh();
  const folder = newFolder();
  assert.equal((await plain(hand(folder))).status, 201);
  refused(await plain(hand(folder), "lead.two", world.ids.B), 409, "folder-in-use", "plain row of A");
  assert.deepEqual(await rowsAt(folder, world.ids.B), [], "nothing stored for B");
  const body = spec();
  assert.equal((await connect(body)).status, 201);
  await idle(body.name);
  refused(await plain(hand(body.folder), "lead.two", world.ids.B), 409, "folder-in-use", "connected row of A");
  assert.deepEqual(await rowsAt(body.folder, world.ids.B), [], "nothing stored for B");
  assert.equal(ownerOf(body.folder), world.ids.A);
});

test("TB-021 AC2, AC9: a folder A owns after deleting its row, still on the VM, is refused to B's plain add with 409 folder-in-use", async () => {
  await fresh();
  const folder = await releasedByA();
  fake().repositories.set(folder, { origin: null, managed: false });
  refused(await plain(hand(folder), "lead.two", world.ids.B), 409, "folder-in-use", "folder on the VM");
  assert.deepEqual(await rowsAt(folder, world.ids.B), []);
  assert.equal(ownerOf(folder), world.ids.A);
});

test("TB-021 AC3: a folder A owns, gone from the VM, goes to B's plain add (201, B owns it); after that A's add is refused", async () => {
  await fresh();
  const folder = await releasedByA();
  fake().repositories.delete(folder);
  const added = await plain(hand(folder), "lead.two", world.ids.B);
  assert.equal(added.status, 201, added.text);
  assert.equal(ownerOf(folder), world.ids.B, "the owner moved to B");
  // The folder is back on the VM, B deletes: B keeps the folder, A is the other project now.
  assert.equal((await hosted.call(as("lead.two"), "DELETE", `/repositories/${added.json.id}`)).status, 204);
  fake().repositories.set(folder, { origin: null, managed: false });
  refused(await plain(hand(folder)), 409, "folder-in-use", "A after the takeover");
  assert.deepEqual(await rowsAt(folder), []);
});

test("TB-021 AC4: with the runner unable to answer, B's add at A's folder answers 503 runner-unavailable and stores nothing; free folders and the owner's own folder still work", async () => {
  await fresh();
  const folder = await releasedByA();
  fake().presenceDown = true;
  try {
    refused(await plain(hand(folder), "lead.two", world.ids.B), 503, "runner-unavailable", "another project's folder");
    assert.deepEqual(await rowsAt(folder, world.ids.B), []);
    assert.equal(ownerOf(folder), world.ids.A, "the owner is unchanged");
    const free = newFolder();
    const added = await plain(hand(free), "lead.two", world.ids.B);
    assert.equal(added.status, 201, "a free folder never asks the runner: " + added.text);
    assert.equal(ownerOf(free), world.ids.B);
    const own = await plain(hand(folder));
    assert.equal(own.status, 201, "the owner re-adds its folder without the runner: " + own.text);
  } finally {
    fake().presenceDown = false;
  }
});

test("TB-021 AC5: a second plain add at a folder a plain or a connected row of the same project uses answers 409 folder-in-use; one row stays", async () => {
  await fresh();
  const folder = newFolder();
  assert.equal((await plain(hand(folder))).status, 201);
  refused(await plain(hand(folder)), 409, "folder-in-use", "plain twin");
  assert.equal((await rowsAt(folder)).length, 1);
  const body = spec();
  assert.equal((await connect(body)).status, 201);
  await idle(body.name);
  refused(await plain(hand(body.folder)), 409, "folder-in-use", "twin of a connected row");
  assert.equal((await rowsAt(body.folder)).length, 1);
});

test("TB-021 AC6: A re-adds its own deleted folder (201), also with the folder still on the VM", async () => {
  await fresh();
  const folder = await releasedByA();
  fake().repositories.set(folder, { origin: null, managed: false });
  const again = await plain(hand(folder));
  assert.equal(again.status, 201, again.text);
  assert.equal(ownerOf(folder), world.ids.A);
});

test("TB-021 AC7: a free folder is owned by the project that adds it (201); another project's add is then refused", async () => {
  await fresh();
  const folder = newFolder();
  assert.equal(ownerOf(folder), null);
  const added = await plain(hand(folder));
  assert.equal(added.status, 201, added.text);
  assert.equal(ownerOf(folder), world.ids.A);
  refused(await plain(hand(folder), "lead.two", world.ids.B), 409, "folder-in-use", "B");
  assert.equal(ownerOf(folder), world.ids.A);
});

test("TB-021 AC8: a disconnected row stays, its folder stays used and owned, and another project's plain add is still refused", async () => {
  await fresh();
  const body = spec();
  assert.equal((await connect(body)).status, 201);
  const row = await idle(body.name);
  assert.equal((await hosted.call(as("lead.one"), "DELETE", `/repositories/${row.id}/git`)).status, 204);
  assert.equal((await one(body.name)).git, null, "the row stays, not connected");
  assert.equal(ownerOf(body.folder), world.ids.A);
  refused(await plain(hand(body.folder), "lead.two", world.ids.B), 409, "folder-in-use", "B after the disconnect");
  refused(await plain(hand(body.folder)), 409, "folder-in-use", "A's own twin after the disconnect");
  assert.equal((await rowsAt(body.folder)).length, 1);
  assert.equal(ownerOf(body.folder), world.ids.A);
});

test("TB-021 AC10: two plain adds for one folder at the same moment: exactly one 201 and one 409 folder-in-use, one row", async () => {
  await fresh();
  // A free folder: two names in A, then one add from each project.
  for (const second of [["lead.one", P()], ["lead.two", world.ids.B]] as const) {
    const folder = newFolder();
    const replies = await Promise.all([plain(hand(folder)), plain(hand(folder), second[0], second[1])]);
    assert.deepEqual(replies.map((reply) => reply.status).sort(), [201, 409], second[0] + ": " + replies.map((reply) => reply.text).join(" "));
    assert.equal(replies.find((reply) => reply.status === 409)!.json.error, "folder-in-use");
    assert.equal((await rowsAt(folder)).length + (await rowsAt(folder, world.ids.B)).length, 1, "one row in all");
  }
  // A folder A owns and that is gone from the VM: both adds wait for the runner, one takes the folder over.
  const folder = await releasedByA();
  fake().repositories.delete(folder);
  const replies = await Promise.all([plain(hand(folder), "lead.two", world.ids.B), plain(hand(folder), "lead.two", world.ids.B)]);
  assert.deepEqual(replies.map((reply) => reply.status).sort(), [201, 409], replies.map((reply) => reply.text).join(" "));
  assert.equal(replies.find((reply) => reply.status === 409)!.json.error, "folder-in-use");
  assert.equal((await rowsAt(folder, world.ids.B)).length, 1);
  assert.equal(ownerOf(folder), world.ids.B);
});

test("TB-021 AC11, AC13: rows that already share a folder survive a restart untouched, delete works and connect answers 409 folder-in-use", async () => {
  const h = await new Instance().open();
  try {
    const w = await populate(h);
    const lead = (account: string) => w.who[account]!;
    const folder = "/data/repos/legacy-pair";
    const first = await h.call(lead("lead.one"), "POST", `/projects/${w.ids.A}/repositories`, { name: "first", location: folder });
    assert.equal(first.status, 201, first.text);
    // Rows an earlier version could create: another project, and a second name in the same project, at the same folder.
    const idB = crypto.randomUUID();
    h.sqlite((db) => {
      const insert = db.prepare("INSERT INTO repositories (id, project_id, name, location, default_branch, protected_branches, created_at) VALUES (?, ?, ?, ?, 'main', '[]', ?)");
      insert.run(idB, w.ids.B, "twin-b", folder, new Date().toISOString());
      insert.run(crypto.randomUUID(), w.ids.A, "twin-a", folder, new Date().toISOString());
    }, false);
    const snapshot = () =>
      h.sqlite((db) => ({
        repositories: db.prepare("SELECT * FROM repositories ORDER BY id").all(),
        folders: db.prepare("SELECT * FROM repository_folders ORDER BY location").all(),
        git: db.prepare("SELECT * FROM repository_git ORDER BY repository_id").all(),
      }));
    const names = async (project: string) => ((await h.call(w.who.admin!, "GET", `/projects/${project}/repositories`)).json as any[]).map((item) => item.name).sort();
    const before = JSON.parse(JSON.stringify(snapshot()));
    assert.equal(before.repositories.length, 3);
    await h.kill();
    await h.start();
    assert.deepEqual(JSON.parse(JSON.stringify(snapshot())), before, "no row, owner or state changed by the start");
    assert.deepEqual(await names(w.ids.A), ["first", "twin-a"]);
    assert.deepEqual(await names(w.ids.B), ["twin-b"]);
    // Connect on a row of a pair: refused as today. Delete of one row of a pair: 204 as today.
    const put = await h.call(lead("lead.one"), "PUT", `/repositories/${first.json.id}/git`, { url: `${ADDRESS}legacy.git`, token: TOKEN });
    assert.deepEqual([put.status, put.json?.error], [409, "folder-in-use"], put.text);
    assert.equal((await h.call(lead("lead.two"), "DELETE", `/repositories/${idB}`)).status, 204);
    assert.deepEqual(await names(w.ids.B), []);
    assert.deepEqual(await names(w.ids.A), ["first", "twin-a"], "the other rows stay");
  } finally {
    await h.close();
  }
});

test("TB-021 AC14: a location outside /data/repos/<name> answers 400 invalid-location, also at a used folder, never 409", async () => {
  await fresh();
  const folder = newFolder();
  assert.equal((await plain(hand(folder))).status, 201);
  for (const location of ["/srv/web", "/data/repos/a/b", `/data/repos/${folder}/`, `/data/repos/${folder}/../${folder}`, "https://example.com/x.git"]) {
    refused(await plain({ name: "bad-" + ++seq, location }, "lead.two", world.ids.B), 400, "invalid-location", location);
    refused(await plain({ name: "bad-" + ++seq, location }), 400, "invalid-location", location + " in A");
  }
});

test("TB-021 AC15: Viewer, Member, a role without settings.manage and an external account answer 403 forbidden; a non-member 404; an admin and settings.manage may add", async () => {
  await fresh();
  const used = newFolder();
  assert.equal((await plain(hand(used))).status, 201);
  for (const account of ["viewer.one", "member.one", "cases.one", "starter.one", "client.qa"]) {
    const reply = await plain(hand(newFolder()), account);
    refused(reply, 403, "forbidden", account);
    refused(await plain(hand(used), account), 403, "forbidden", account + " at a used folder");
  }
  refused(await plain(hand(newFolder()), "outsider"), 404, "not-found", "outsider");
  // An admin who is no member of B: the refusal and the success of the rules above apply.
  refused(await plain(hand(used), "admin", world.ids.B), 409, "folder-in-use", "admin at A's folder");
  const free = newFolder();
  assert.equal((await plain(hand(free), "admin", world.ids.B)).status, 201);
  assert.equal(ownerOf(free), world.ids.B);
  const settings = newFolder();
  assert.equal((await plain(hand(settings), "settings.one")).status, 201, "a role with settings.manage");
  refused(await plain(hand(settings), "settings.one"), 409, "folder-in-use", "the same role at a used folder");
});

test("TB-021 AC17: a local instance takes two repositories at one location, in one project and in two, and stores no folder owner", async () => {
  const local = await new Instance({ local: true }).open();
  try {
    const cookie = await local.login("local");
    const projects = [] as string[];
    for (const name of ["Local one", "Local two"]) projects.push((await local.call(cookie, "POST", "/projects", { name })).json.id as string);
    const location = "/srv/anywhere/shared";
    let count = 0;
    for (const project of [projects[0]!, projects[0]!, projects[1]!, projects[1]!]) {
      const reply = await local.call(cookie, "POST", `/projects/${project}/repositories`, { name: "twin-" + ++count, location });
      assert.equal(reply.status, 201, reply.text);
    }
    assert.equal(local.sqlite((db) => (db.prepare("SELECT count(*) AS n FROM repository_folders").get() as { n: number }).n), 0);
    assert.deepEqual(local.fake.requests, []);
  } finally {
    await local.close();
  }
});

/** An owner row spelled as migration 9 could leave it, with no canonical row and no repository: A owns the folder. */
const aliasOwnedByA = (alias: (folder: string) => string) => {
  const folder = newFolder();
  hosted.sqlite((db) => db.prepare("INSERT INTO repository_folders (location, project_id) VALUES (?, ?)").run(alias(folder), world.ids.A), false);
  return folder;
};
const ownerRowsOf = (folder: string) => hosted.sqlite((db) => db.prepare("SELECT location, project_id FROM repository_folders WHERE location LIKE ?").all("/data/repos/%" + folder + "%").map((row) => ({ ...row })));
const ALIASES: Array<[string, (folder: string) => string]> = [
  ["trailing slash", (folder) => `/data/repos/${folder}/`],
  ["double slash", (folder) => `/data/repos//${folder}`],
  ["dot dot", (folder) => `/data/repos/x/../${folder}`],
];

test("TB-021 alias owner rows: a plain add by B at a folder A owns under another spelling answers 409 when it is on the VM, 503 with the runner down, and takes it over when it is gone", async () => {
  await fresh();
  for (const [label, alias] of ALIASES) {
    const folder = aliasOwnedByA(alias);
    fake().repositories.set(folder, { origin: null, managed: false });
    refused(await plain(hand(folder), "lead.two", world.ids.B), 409, "folder-in-use", label + ": on the VM");
    fake().presenceDown = true;
    try {
      refused(await plain(hand(folder), "lead.two", world.ids.B), 503, "runner-unavailable", label + ": runner down");
    } finally {
      fake().presenceDown = false;
    }
    assert.deepEqual(await rowsAt(folder, world.ids.B), [], label + ": nothing stored");
    assert.deepEqual(ownerRowsOf(folder), [{ location: alias(folder), project_id: world.ids.A }], label + ": owner rows unchanged");
    fake().repositories.delete(folder);
    const added = await plain(hand(folder), "lead.two", world.ids.B);
    assert.equal(added.status, 201, label + ": gone from the VM: " + added.text);
    assert.deepEqual(ownerRowsOf(folder), [{ location: "/data/repos/" + folder, project_id: world.ids.B }], label + ": only the canonical row, owned by B");
  }
});

test("TB-021 alias owner rows: A adding at its own aliased folder answers 201 without the runner and ends with one canonical row", async () => {
  await fresh();
  const folder = aliasOwnedByA(ALIASES[0]![1]);
  fake().presenceDown = true;
  try {
    const added = await plain(hand(folder));
    assert.equal(added.status, 201, added.text);
  } finally {
    fake().presenceDown = false;
  }
  assert.deepEqual(ownerRowsOf(folder), [{ location: "/data/repos/" + folder, project_id: world.ids.A }]);
});

test("TB-021 alias owner rows: a connect by B of a folder A owns under another spelling, present on the VM, answers 409 folder-in-use and sends nothing", async () => {
  await fresh();
  for (const [label, alias] of ALIASES) {
    const folder = aliasOwnedByA(alias);
    const body = spec({ folder });
    fake().repositories.set(folder, { origin: body.url, managed: true });
    fake().requests.length = 0;
    refused(await connect(body, "lead.two", world.ids.B), 409, "folder-in-use", label);
    assert.deepEqual(fake().requests.filter((request) => request.method === "POST"), [], label + ": nothing sent to the launcher");
    assert.deepEqual(await rowsAt(folder, world.ids.B), [], label + ": nothing stored");
    assert.deepEqual(ownerRowsOf(folder), [{ location: alias(folder), project_id: world.ids.A }], label + ": owner rows unchanged");
  }
});

test("every response of the whole file held no token, user name or encoded pair (AC28, AC29)", () => {
  assert.ok(hosted.seen.length > 100, "responses were collected: " + hosted.seen.length);
  for (const [index, text] of hosted.seen.entries()) {
    for (const needle of ENCODED) assert.ok(!text.includes(needle), "response " + index + " holds " + needle.slice(0, 12) + ": " + text.slice(0, 200));
    assert.ok(!forbiddenKey.test(text), "response " + index + " has a token or user name key: " + text.slice(0, 200));
  }
});
