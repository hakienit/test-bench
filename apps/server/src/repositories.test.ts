import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type FakeLauncher, resultLine, startFakeLauncher } from "../../web/e2e/fake-launcher.ts";

// TB-003: connect, clone and install on a hosted instance, through the real server process (main.ts) and a fake
// `runner` service on a Unix socket (apps/web/e2e/fake-launcher.ts). Criterion numbers are those of the spec.
// The token and its user name are canaries: they must reach only the clone job's run.env, sealed in the vault.
// Not covered here (needs a real container or a 10-minute wait): criteria 11 (timeout, partial files), 22 and 23
// (git side), 27, 32 and 33 (process list of other containers), 34, 35 (checkout files), 36 and 37 (a suite run's
// environment: the test host has no /data/repos, so no run reaches the launcher), 47 (browsers folder).

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
const TOKEN = "glpat-canary-9f3a71c2e0b84d56-do-not-leak";
const USER = "gitlab+deploy-token-canary-4471";
const NEW_TOKEN = "glpat-canary-2b6c90d1a7e35f48-new-token";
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

async function until<T>(what: string, read: () => Promise<T | false | undefined | null> | T | false | undefined | null, ms = 15_000): Promise<T> {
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
  private readonly options: { local?: boolean; gitHosts?: string | null };
  private cookies = new Map<string, string>();

  constructor(options: { local?: boolean; gitHosts?: string | null } = {}) {
    this.options = options;
  }

  async open(): Promise<this> {
    this.base = await mkdtemp(join(tmpdir(), "tb-repo-"));
    this.dataDir = join(this.base, "data");
    this.port = await freePort();
    this.fake = await startFakeLauncher(join(this.base, "r.sock"), this.dataDir);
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
const busy = (item: any) => ["waiting", "cloning"].includes(item.git?.state) || ["waiting", "installing"].includes(item.git?.dependencies);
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
    fake().script("clone", { lines: [resultLine("main", "aaaaaaaaaaaa")], hold: gate });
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
  fake().script("clone", { lines: [resultLine("master", "9f8e7d6c5b4a")], hold: gate });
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
  fake().script("clone", { lines: [resultLine("trunk", "111111111111")] });
  const empty = spec({ branch: "" });
  assert.equal((await connect(empty)).status, 201);
  const done = await idle(empty.name);
  assert.equal(done.git.branch ?? null, null, "the configured branch stays empty");
  assert.equal(done.git.checkedOutBranch, "trunk", "the real branch name, not a stored guess");
  assert.equal(fake().jobs("clone")[0]!.body!.branch, null);

  fake().script("clone", { lines: [resultLine("release/1.2", "222222222222")] });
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
  fake().script("clone", { lines: [resultLine("main", "333333333333")], hold: gate });
  const body = spec({ tokenUsername: USER });
  assert.equal((await connect(body)).status, 201);
  await gate.reached;
  // While the clone runs: the process list of the host.
  const processes = execFileSync("ps", ["-axww", "-o", "command"], { encoding: "utf8" });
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
  fake().script("clone", { lines: [resultLine("main", "444444444444")] });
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

test("AC44: a branch change alone answers 400 branch-change-not-supported", async () => {
  await fresh();
  const body = spec({ branch: "main" });
  assert.equal((await connect(body)).status, 201);
  const done = await idle(body.name);
  const reply = await hosted.call(as("lead.one"), "PUT", `/repositories/${done.id}/git`, { branch: "develop" });
  assert.deepEqual([reply.status, reply.json.error, reply.json.field], [400, "branch-change-not-supported", "branch"]);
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
  assert.equal((await hosted.call(as("lead.one"), "POST", `/repositories/${empty.id}/git/jobs`, { kind: "update" })).json.error, "invalid");
});

test("AC50: while a clone or install runs, another job, a change, a disconnect and a delete answer 409 repository-busy", async () => {
  await fresh();
  const gate = fake().gate();
  fake().script("clone", { hold: gate, lines: [resultLine("main", "555555555555")] });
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
  fake().script("clone", { hold: gate, lines: [resultLine("main", "666666666666")] });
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
  fake().script("clone", { hold: gate, lines: [resultLine("main", "777777777777")] });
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
    fake().script("clone", exit === 0 ? { lines: [resultLine("main", "888888888888")] } : { exit });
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
    assert.deepEqual(Object.keys(created.json).sort(), ["defaultBranch", "id", "location", "name", "projectId", "protectedBranches"]);
    const listed = (await local.call(cookie, "GET", `/projects/${project}/repositories`)).json;
    assert.deepEqual(Object.keys(listed[0]).sort(), ["defaultBranch", "id", "location", "name", "projectId", "protectedBranches"], "no new field in local responses");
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
  fake().script("clone", { lines: [resultLine("master", "abcdef012345")] });
  const empty = spec({ branch: "" });
  assert.equal((await connect(empty)).status, 201);
  const done = await idle(empty.name);
  assert.equal(done.git.checkedOutBranch, "master");
  assert.equal(done.defaultBranch, "master", "the list shows the real default branch");
  fake().script("clone", { lines: [resultLine("release/1.2", "abcdef012346")] });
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

test("every response of the whole file held no token, user name or encoded pair (AC28, AC29)", () => {
  assert.ok(hosted.seen.length > 100, "responses were collected: " + hosted.seen.length);
  for (const [index, text] of hosted.seen.entries()) {
    for (const needle of ENCODED) assert.ok(!text.includes(needle), "response " + index + " holds " + needle.slice(0, 12) + ": " + text.slice(0, 200));
    assert.ok(!forbiddenKey.test(text), "response " + index + " has a token or user name key: " + text.slice(0, 200));
  }
});
