// TB-047 (ADR 0024): the server's side of the notification channel to the desktop shell, over a real IPC channel. Criteria
// numbers are the spec's. The server is the real `main.ts`, spawned as the shell spawns it (the spawn helper is copied from
// main-desktop.test.ts, which this file does not edit). An event that is "not sent" is proved by a `status` round trip: the
// child answers messages in order, so everything it sent before its answer has arrived when the answer does.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createProject, createRun, enableNotifications, listNotifications, openDb, prepareDataDir, saveResults, updateRunStatus } from "@test-bench/core";

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
// A URL, not a path: `--import` reads `D:\...` as a URL scheme on Windows.
const HOOK = new URL("./workspace-resolve.mjs", import.meta.url).href;
const PASSPHRASE = "correct horse battery";
const XML = '<testsuite><testcase name="L01 sign in" time="2"/><testcase name="L02 sign out"><failure message="Timeout 5000ms"/></testcase></testsuite>';
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Message {
  type: string;
  [key: string]: Json;
}

let base = "";
let counter = 0;
const children = new Set<ChildProcess>();

interface Started {
  child: ChildProcess;
  messages: Message[];
  stderr: () => string;
  exit: Promise<number | null>;
  /** The first message at or after index `from` that `match` accepts; polls, and says what it waited for. */
  wait(what: string, match: (message: Message) => boolean, from?: number): Promise<Message>;
  /** Round trip: every message the server sent before this call has arrived when it returns; the messages since `from`. */
  settle(from: number): Promise<Message[]>;
  ready: Message;
  origin: string;
  cookie: string;
}

/** Starts the server with an IPC channel (the shell's way) or without; waits for `ready` when there is a channel. */
async function start(dir: string, args: string[] = [], options: { ipc?: boolean } = {}): Promise<Started> {
  const port = await freePort();
  // A passphrase key, not the memory key: a restart on the same data directory must open the same vault.
  const child = spawn(process.execPath, ["--import", HOOK, MAIN, "--port", String(port), "--data-dir", dir, "--passphrase-stdin", ...args], {
    stdio: ["pipe", "ignore", "pipe", ...(options.ipc === false ? [] : ["ipc" as const])],
  });
  child.stdin!.end(PASSPHRASE + "\n");
  children.add(child);
  let stderr = "";
  child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk));
  const messages: Message[] = [];
  child.on("message", (message: Message) => messages.push(message));
  let exited = false;
  const exit = new Promise<number | null>((done) =>
    child.once("exit", (code) => {
      exited = true;
      children.delete(child);
      done(code);
    }),
  );
  const wait = async (what: string, match: (message: Message) => boolean, from = 0) => {
    const end = Date.now() + 30_000;
    for (;;) {
      const found = messages.slice(from).find(match);
      if (found) return found;
      if (exited) assert.fail(`the server exited while waiting for ${what}; stderr: ${stderr}`);
      if (Date.now() > end) assert.fail(`no ${what} in 30 s; stderr: ${stderr}`);
      await new Promise((done) => setTimeout(done, 25));
    }
  };
  const settle = async (from: number) => {
    const mark = messages.length;
    child.send({ type: "status" });
    await wait("the status answer", (message) => message.type === "status", mark);
    return messages.slice(from);
  };
  const started = { child, messages, stderr: () => stderr, exit, wait, settle, ready: { type: "" } as Message, origin: `http://127.0.0.1:${port}`, cookie: "" };
  if (options.ipc !== false) {
    started.ready = await wait("ready", (message) => message.type === "ready");
    started.origin = String(started.ready.origin);
    started.cookie = "test_bench_session=" + started.ready.token;
  } else {
    started.cookie = "test_bench_session=plain-token-0123456789abcdef";
    await waitUp(started.origin, () => (exited ? stderr : ""));
  }
  return started;
}

async function waitUp(origin: string, failure: () => string) {
  const end = Date.now() + 30_000;
  for (;;) {
    if (await fetch(origin + "/healthz").then((reply) => reply.status < 500, () => false)) return;
    assert.ok(Date.now() < end && !failure(), "the plain server did not come up: " + failure());
    await new Promise((done) => setTimeout(done, 50));
  }
}

async function stop(server: Started) {
  if (!server.child.connected) {
    server.child.kill("SIGKILL");
    await server.exit;
    return;
  }
  server.child.send({ type: "shutdown" });
  assert.equal(await server.exit, 0, server.stderr());
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

async function call(server: Started, method: string, path: string, init: { json?: unknown; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; json: Json }> {
  const headers: Record<string, string> = { ...(init.headers?.Authorization ? {} : { Cookie: server.cookie, Origin: server.origin }), ...(init.json !== undefined ? { "Content-Type": "application/json" } : {}), ...init.headers };
  const reply = await fetch(`${server.origin}/api/v1${path}`, { method, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
  const text = await reply.text();
  return { status: reply.status, json: text ? JSON.parse(text) : null };
}

/** A failed run made by an upload with a project's ingest token: the way an end happens while the server is up. */
async function failedUpload(server: Started, projectId: string): Promise<string> {
  const token = await call(server, "POST", `/projects/${projectId}/ingest-tokens`, { json: { name: "CI" } });
  assert.equal(token.status, 201, JSON.stringify(token.json));
  const upload = await call(server, "POST", `/ingest?label=Pipeline${counter++}`, { headers: { Authorization: "Bearer " + token.json.token, "Content-Type": "application/octet-stream" }, body: XML });
  assert.equal(upload.status, 201, JSON.stringify(upload.json));
  return upload.json.id;
}

/** A data directory with one project, one unread run.failed from an earlier session and a run that was running when it stopped. */
async function seeded(name: string): Promise<{ dir: string; project: string; restarted: string }> {
  const dir = await prepareDataDir(join(base, name + "-" + counter++));
  const db = openDb(dir);
  try {
    enableNotifications(db);
    const project = createProject(db, { name: "Shop" }).id;
    const old = createRun(db, { projectId: project, suiteId: null, label: "Earlier", status: "running" });
    saveResults(db, old.id, [{ caseId: "X", title: "X", file: null, status: "failed", durationMs: 1, retries: 0, flaky: false, errorCode: "assertion-failed", message: null }] as never);
    updateRunStatus(db, old.id, "failed");
    const cut = createRun(db, { projectId: project, suiteId: null, label: "Cut off", status: "running" });
    return { dir, project, restarted: cut.id };
  } finally {
    db.close();
  }
}

const notices = (messages: Message[]) => messages.filter((message) => message.type === "notifications");

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tbq047-"));
});
after(async () => {
  for (const child of children) child.kill("SIGKILL");
  await new Promise((done) => setTimeout(done, 200));
  await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

test("AC6: no notifications message before ready; exactly one right after it, with the count and no created, although entries from an earlier session and from the restart recovery exist", { timeout: 120_000 }, async () => {
  const { dir, restarted } = await seeded("ac6");
  const server = await start(dir);
  try {
    const readyAt = server.messages.findIndex((message) => message.type === "ready");
    assert.deepEqual(notices(server.messages.slice(0, readyAt)), [], "nothing before ready, although the recovery wrote an entry");
    const all = await server.settle(readyAt + 1);
    assert.deepEqual(
      notices(all).map((message) => ({ ...message })),
      [{ type: "notifications", unread: 2, desktop: true }],
      "one message: the earlier failed run and the recovered run, no `created`",
    );
    const list = await call(server, "GET", "/notifications");
    assert.deepEqual(list.json.items.map((item: Json) => item.kind).sort(), ["run.error", "run.failed"]);
    assert.ok(list.json.items.some((item: Json) => item.link === "runs/" + restarted), "the recovered run has its entry");
    // A later settle shows no second message: the recovery never raised one.
    assert.deepEqual(notices(await server.settle(readyAt + 1)).length, 1);
  } finally {
    await stop(server);
  }
});

test("AC5: a run that ends while the shell is connected sends created with the kind and the link, and the new count", { timeout: 120_000 }, async () => {
  const { dir, project } = await seeded("ac5");
  const server = await start(dir);
  try {
    const mark = (await server.settle(0)).length;
    const runId = await failedUpload(server, project);
    const sent = notices(await server.settle(mark));
    assert.equal(sent.length, 1, "one message for the one end");
    assert.deepEqual(sent[0], { type: "notifications", unread: 3, desktop: true, created: { id: sent[0]!.created.id, kind: "run.failed", link: "runs/" + runId } });
    assert.ok(Number.isSafeInteger(sent[0]!.created.id) && sent[0]!.created.id >= 1);
    const item = (await call(server, "GET", "/notifications")).json.items.find((entry: Json) => entry.id === sent[0]!.created.id);
    assert.equal(item.link, "runs/" + runId, "the id in the message is the entry's id");
    assert.doesNotMatch(JSON.stringify(sent[0]), /Pipeline|Timeout|text/, "no label, message or text in the message");
  } finally {
    await stop(server);
  }
});

test("AC19: notification-read with a valid id marks the entry and sends the new count without created", { timeout: 120_000 }, async () => {
  const { dir } = await seeded("ac19");
  const server = await start(dir);
  try {
    const mark = (await server.settle(0)).length;
    const id = ((await call(server, "GET", "/notifications")).json.items as Json[]).find((item) => item.kind === "run.failed").id as number;
    server.child.send({ type: "notification-read", id });
    const sent = notices(await server.settle(mark));
    assert.deepEqual(sent, [{ type: "notifications", unread: 1, desktop: true }]);
    const list = (await call(server, "GET", "/notifications")).json;
    assert.deepEqual([list.unread, list.items.find((item: Json) => item.id === id).read], [1, true]);
    // The same id again: still read, the count stays.
    const again = server.messages.length;
    server.child.send({ type: "notification-read", id });
    assert.equal((await call(server, "GET", "/notifications")).json.unread, 1);
    await server.settle(again);
  } finally {
    await stop(server);
  }
});

test("AC19: notification-read with \"1\", -1, 0, 1.5, a huge number, null, an object or an unknown id changes nothing and sends nothing", { timeout: 120_000 }, async () => {
  const { dir } = await seeded("ac19-bad");
  const server = await start(dir);
  try {
    const mark = (await server.settle(0)).length;
    const before = (await call(server, "GET", "/notifications")).json;
    assert.equal(before.unread, 2);
    for (const id of ["1", -1, 0, 1.5, 2 ** 53, null, { id: 1 }, [1], true, 999_999]) server.child.send({ type: "notification-read", id });
    server.child.send({ type: "notification-read" });
    const after = await server.settle(mark);
    assert.deepEqual(notices(after), [], "no count message: nothing changed");
    assert.deepEqual((await call(server, "GET", "/notifications")).json, before);
    assert.doesNotMatch(server.stderr(), /Error|Unhandled|at .*\.ts:/, "the server logged no error");
  } finally {
    await stop(server);
  }
});

test("AC32: a PUT of desktop false makes the next message carry desktop false, also for the next created; turning it on again follows; the value survives a restart (AC31)", { timeout: 180_000 }, async () => {
  const { dir, project } = await seeded("ac32");
  let server = await start(dir);
  try {
    let mark = (await server.settle(0)).length;
    const off = await call(server, "PUT", "/notifications/settings", { json: { desktop: false } });
    assert.equal(off.status, 200);
    assert.deepEqual(off.json.desktop, { available: true, on: false });
    assert.deepEqual(notices(await server.settle(mark)), [{ type: "notifications", unread: 2, desktop: false }], "the change itself is announced, so the badge goes at once");

    mark = server.messages.length;
    await failedUpload(server, project);
    const created = notices(await server.settle(mark));
    assert.deepEqual([created.length, created[0]!.desktop, created[0]!.created.kind], [1, false, "run.failed"], "the shell still hears the end, and decides by `desktop`");
  } finally {
    await stop(server);
  }
  // AC31: restart; the first message already says off.
  server = await start(dir);
  try {
    const readyAt = server.messages.findIndex((message) => message.type === "ready");
    assert.deepEqual(notices(await server.settle(readyAt + 1)), [{ type: "notifications", unread: 3, desktop: false }]);
    assert.deepEqual((await call(server, "GET", "/notifications/settings")).json.desktop, { available: true, on: false });
    const mark = server.messages.length;
    assert.deepEqual((await call(server, "PUT", "/notifications/settings", { json: { desktop: true } })).json.desktop, { available: true, on: true });
    assert.deepEqual(notices(await server.settle(mark)), [{ type: "notifications", unread: 3, desktop: true }]);
  } finally {
    await stop(server);
  }
});

test("AC32: a PUT with an invalid desktop value is 400 invalid on desktop, changes nothing and sends nothing; kinds still save beside it", { timeout: 120_000 }, async () => {
  const { dir } = await seeded("ac32-bad");
  const server = await start(dir);
  try {
    const mark = (await server.settle(0)).length;
    for (const desktop of ["false", 0, null, {}]) {
      const reply = await call(server, "PUT", "/notifications/settings", { json: { desktop } });
      assert.deepEqual([reply.status, reply.json.error, reply.json.field], [400, "invalid", "desktop"], JSON.stringify(desktop));
    }
    const empty = await call(server, "PUT", "/notifications/settings", { json: {} });
    assert.deepEqual([empty.status, empty.json.error, empty.json.field], [400, "invalid", "kinds"], "a body with neither key");
    assert.deepEqual(notices(await server.settle(mark)), []);
    assert.equal((await call(server, "GET", "/notifications/settings")).json.desktop.on, true);
    const both = await call(server, "PUT", "/notifications/settings", { json: { kinds: { "run.passed": false }, desktop: false } });
    assert.deepEqual([both.json.kinds["run.passed"], both.json.desktop.on], [false, false]);
    const one = await call(server, "PUT", "/notifications/settings", { json: { kinds: { "run.passed": true } } });
    assert.equal(one.json.desktop.on, false, "a kinds-only body leaves the switch alone");
  } finally {
    await stop(server);
  }
});

test("AC3: a muted kind stores no row and sends no created; an unmuted kind still does", { timeout: 120_000 }, async () => {
  const { dir, project } = await seeded("ac3");
  const server = await start(dir);
  try {
    let mark = (await server.settle(0)).length;
    assert.equal((await call(server, "PUT", "/notifications/settings", { json: { kinds: { "run.failed": false } } })).status, 200);
    await server.settle(mark); // the settings change itself is announced (no created)
    mark = server.messages.length;
    const before = (await call(server, "GET", "/notifications")).json.items.length;
    await failedUpload(server, project);
    assert.deepEqual(notices(await server.settle(mark)), [], "muted: nothing sent");
    assert.equal((await call(server, "GET", "/notifications")).json.items.length, before, "muted: no row");
    await call(server, "PUT", "/notifications/settings", { json: { kinds: { "run.failed": true } } });
    mark = server.messages.length;
    await failedUpload(server, project);
    const sent = notices(await server.settle(mark));
    assert.deepEqual([sent.length, sent[0]!.created.kind], [1, "run.failed"], "unmuted: sent again");
  } finally {
    await stop(server);
  }
});

test("AC29, AC30: the settings say desktop.available true under the shell (an IPC channel) and false on a plain start", { timeout: 120_000 }, async () => {
  const { dir } = await seeded("ac29");
  const shell = await start(dir);
  try {
    const reply = await call(shell, "GET", "/notifications/settings");
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.json.desktop, { available: true, on: true });
    assert.deepEqual(Object.keys(reply.json.kinds).length, 10);
  } finally {
    await stop(shell);
  }
  const plain = await start(dir, ["--insecure-token", "plain-token-0123456789abcdef"], { ipc: false });
  try {
    const reply = await call(plain, "GET", "/notifications/settings");
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.json.desktop, { available: false, on: true });
    // The setting is stored and read there too; only the shell turns it into something visible.
    assert.deepEqual((await call(plain, "PUT", "/notifications/settings", { json: { desktop: false } })).json.desktop, { available: false, on: false });
  } finally {
    await stop(plain);
  }
});

test("AC30: a hosted server with an IPC channel sends no notifications message, and its settings route is 404", { timeout: 120_000 }, async () => {
  const dir = join(base, "ac30-hosted");
  const passwordFile = join(base, "ac30-password");
  await writeFile(passwordFile, "temporary password 1\n");
  const server = await start(dir, ["--public-origin", "https://bench.example.test", "--bootstrap-admin", "admin", "--bootstrap-password-file", passwordFile]);
  try {
    const readyAt = server.messages.findIndex((message) => message.type === "ready");
    assert.deepEqual(notices(await server.settle(readyAt + 1)), []);
    const login = await fetch(`${server.origin}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.origin }, body: JSON.stringify({ username: "admin", password: "temporary password 1" }) });
    assert.equal(login.status, 200);
    // The bootstrap password must be changed before any other route is open to the account.
    const first = String(login.headers.get("set-cookie")).split(";")[0]!;
    const changed = await fetch(`${server.origin}/api/v1/me/password`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Origin: server.origin, Cookie: first },
      body: JSON.stringify({ current: "temporary password 1", password: "the user's own password" }),
    });
    assert.equal(changed.status, 204);
    const again = await fetch(`${server.origin}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.origin }, body: JSON.stringify({ username: "admin", password: "the user's own password" }) });
    const cookie = String(again.headers.get("set-cookie")).split(";")[0]!;
    const settings = await fetch(`${server.origin}/api/v1/notifications/settings`, { headers: { Cookie: cookie } });
    assert.equal(settings.status, 404);
    // A message from a confused shell does not start anything either.
    server.child.send({ type: "notification-read", id: 1 });
    assert.deepEqual(notices(await server.settle(readyAt + 1)), []);
  } finally {
    await stop(server);
  }
});

test("AC6: the entries a server finds in its database are never sent as created, however many restarts: only the count", { timeout: 180_000 }, async () => {
  const { dir } = await seeded("ac6-twice");
  for (let round = 0; round < 2; round++) {
    const server = await start(dir);
    try {
      const readyAt = server.messages.findIndex((message) => message.type === "ready");
      const sent = notices(await server.settle(readyAt + 1));
      assert.equal(sent.length, 1);
      assert.equal("created" in sent[0]!, false, "round " + round);
    } finally {
      await stop(server);
    }
  }
  const db = openDb(dir);
  try {
    assert.equal(listNotifications(db).items.length, 2, "the second restart found nothing more to recover");
  } finally {
    db.close();
  }
});
