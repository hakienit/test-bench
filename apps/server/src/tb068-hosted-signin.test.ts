// TB-068 step 2: TS-HOST-02 over HTTP on a hosted instance (publicOrigin set), in this process. The clock is node's own
// mock of `Date` (`t.mock.timers`, the only clock the sign-in code reads: `new Date()` in core `accounts.ts`), so the
// 15-minute lock and the 12-hour session are crossed by ticks, never by waiting. "In about the same time" is shown by
// behaviour: the answer is identical and an unknown name costs the same one scrypt hash as a wrong password.
// Alone: 12 s for the file, 0.8 to 3.8 s a test on a quiet laptop (every sign-in is one 32 MiB scrypt hash); no test timeout is set.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { bootstrapAdmin, type Db, listAudit, openDb, prepareDataDir } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const PASSWORD = "temporary password 1";
const NEW_PASSWORD = "the user's own password";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Json;
  cookie: string;
}

let base = "";
let db: Db;
let port = 0;
let close: () => Promise<void> = async () => {};
let adminCookie = "";

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address() as { port: number };
      probe.close(() => done(free));
    }),
  );
}

/** `cookie` is the whole Cookie header value ("" sends none); `agent: false` as idle keep-alive sockets close after 5 s. */
function call(method: string, path: string, cookie: string, json?: unknown): Promise<Reply> {
  const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
    ...(cookie ? { Cookie: cookie } : {}),
  };
  return new Promise((done, fail) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body: text ? JSON.parse(text) : null, cookie: String(res.headers["set-cookie"] ?? "").split(";")[0]! }));
    });
    req.on("error", fail);
    req.end(body);
  });
}
// Every session token the tests were given, for the audit reading at the end.
const tokens = new Set<string>();
const login = async (username: string, password: string) => {
  const reply = await call("POST", "/auth/login", "", { username, password });
  if (reply.cookie) tokens.add(reply.cookie.split("=")[1]!);
  return reply;
};

let users = 0;
/** A fresh account (one per test, as lockout state belongs to the account); returns its name and id. */
async function account(): Promise<{ username: string; id: string }> {
  const username = "person." + ++users;
  const created = await call("POST", "/users", adminCookie, { username, password: PASSWORD });
  assert.equal(created.status, 201);
  db.exec("UPDATE users SET must_change_password = 0 WHERE username = '" + username + "'");
  return { username, id: created.body.id };
}

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-068-signin-"));
  const dir = await prepareDataDir(join(base, "data"));
  db = openDb(dir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dir);
  port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dir), dataDir: dir, version: "test", port, publicOrigin: "https://bench.example.test" });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  close = async () => {
    await runs.stop();
    await new Promise((done) => bench.server.close(done));
    db.close();
  };
  bootstrapAdmin(db, "admin", PASSWORD);
  db.exec("UPDATE users SET must_change_password = 0");
  adminCookie = (await login("admin", PASSWORD)).cookie;
  assert.match(adminCookie, /^test_bench_session=.+/);
});

after(async () => {
  await close();
  await rm(base, { recursive: true, force: true });
});

test("TS-HOST-02 step 1: five wrong passwords answer invalid-credentials and lock the account; the correct one is refused for 15 minutes and works after", async (t) => {
  const { username } = await account();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (let attempt = 1; attempt <= 5; attempt++) {
    const reply = await login(username, "wrong password!!");
    assert.deepEqual([reply.status, reply.body.error, reply.cookie], [400, "invalid-credentials", ""], "attempt " + attempt);
  }
  assert.ok(listAudit(db, 50).some((entry) => entry.action === "user.locked"), "the lock is audited");
  // Locked: the right password is refused and opens no session. The refusal answers like any failure (the next test).
  const locked = await login(username, PASSWORD);
  assert.deepEqual([locked.status, locked.cookie], [400, ""]);
  t.mock.timers.tick(15 * MINUTE - 1);
  assert.equal((await login(username, PASSWORD)).status, 400, "one millisecond before the end it is still locked");
  t.mock.timers.tick(1);
  const open = await login(username, PASSWORD);
  assert.equal(open.status, 200, "15 minutes after the fifth failure the correct password signs in");
  assert.ok(open.cookie.startsWith("test_bench_session="));
  // A success clears the count: four more wrong passwords do not lock again.
  for (let attempt = 1; attempt <= 4; attempt++) assert.equal((await login(username, "wrong password!!")).body.error, "invalid-credentials");
  assert.equal((await login(username, PASSWORD)).status, 200, "four failures after a success are not a lock");
});

// Architecture section 6: every failure answers `invalid-credentials`, a locked account too, so an unknown name cannot be told apart (TB-069).
test("TS-HOST-02 step 1: the answer while locked is the same as for any failure, and the same as for an unknown name", async (t) => {
  const { username } = await account();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (let attempt = 1; attempt <= 5; attempt++) await login(username, "wrong password!!");
  const locked = await login(username, PASSWORD);
  const unknown = await login("nobody.here", PASSWORD);
  assert.deepEqual([locked.status, locked.body.error, locked.cookie], [unknown.status, unknown.body.error, unknown.cookie]);
});

test("TS-HOST-02 step 1: failures that are not consecutive do not lock, and a wrong password on a locked account does not extend the lock", async (t) => {
  const { username } = await account();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (let attempt = 1; attempt <= 4; attempt++) await login(username, "wrong password!!");
  assert.equal((await login(username, PASSWORD)).status, 200, "the fifth try is the right one: no lock");
  for (let attempt = 1; attempt <= 5; attempt++) await login(username, "wrong password!!");
  t.mock.timers.tick(10 * MINUTE);
  assert.equal((await login(username, "wrong password!!")).status, 400, "a wrong password on a locked account");
  t.mock.timers.tick(5 * MINUTE);
  assert.equal((await login(username, PASSWORD)).status, 200, "the lock ended 15 minutes after the fifth failure, not after the later attempt");
});

test("TS-HOST-02 step 2: an unknown username gets the same answer as a wrong password and costs the same one password hash; it is never locked", async (t) => {
  const { username } = await account();
  const hashes: unknown[][] = [];
  const original = crypto.scryptSync;
  t.mock.method(crypto, "scryptSync", (...args: unknown[]) => (hashes.push(args), (original as (...a: unknown[]) => unknown)(...args)));
  syncBuiltinESMExports();
  try {
    // The first unknown name also makes the stand-in hash it compares with; the count starts after it.
    await login("nobody.here", "wrong password!!");
    hashes.length = 0;
    const unknown = await login("nobody.here", "wrong password!!");
    const unknownHashes = hashes.splice(0);
    const known = await login(username, "wrong password!!");
    const knownHashes = hashes.splice(0);
    assert.equal(unknownHashes.length, 1, "an unknown name is hashed once");
    assert.equal(knownHashes.length, 1, "a wrong password for a real name is hashed once");
    // Same cost class: the same key length and scrypt parameters (the argument after the salt and the key length).
    assert.deepEqual([unknownHashes[0]![2], unknownHashes[0]![3]], [knownHashes[0]![2], knownHashes[0]![3]]);
    // The caller sees no difference: status, body, headers that vary by content, and no cookie.
    assert.deepEqual([unknown.status, unknown.body, unknown.cookie], [known.status, known.body, known.cookie]);
    assert.deepEqual([unknown.status, unknown.body.error], [400, "invalid-credentials"]);
    assert.equal(unknown.headers["content-length"], known.headers["content-length"]);
    assert.equal(unknown.headers["set-cookie"], undefined);
    // Any number of tries on an unknown name stays invalid-credentials: nothing to lock, and the same one hash each time.
    for (let attempt = 1; attempt <= 7; attempt++) assert.equal((await login("nobody.here", "wrong password!!")).body.error, "invalid-credentials");
    assert.equal(hashes.length, 7);
    // Known account, wrong case and padding of the name: the name is normalised, so it is the same account.
    assert.equal((await login("  " + username.toUpperCase() + " ", PASSWORD)).status, 200);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("TS-HOST-02 step 3: the session cookie is HttpOnly, Secure, SameSite=Strict, lasts 12 hours, and a copy of it stops working after sign-out", async (t) => {
  const { username } = await account();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const signed = await login(username, PASSWORD);
  assert.equal(signed.status, 200);
  assert.match(String(signed.headers["set-cookie"]), /^test_bench_session=[A-Za-z0-9_-]{43}; HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=43200$/);
  assert.equal(JSON.stringify(signed.body).includes("password"), false, "the sign-in answer carries no password or hash field");
  const copy = signed.cookie;
  assert.equal((await call("GET", "/projects", copy)).status, 200);
  assert.equal((await call("GET", "/projects", "")).status, 401, "no cookie, no session");
  assert.equal((await call("GET", "/projects", "test_bench_session=" + "A".repeat(43))).body.error, "login-required", "a guessed token");
  // Sign out; the cleared cookie has the same flags and Max-Age=0; the copy no longer works on any route.
  const out = await call("POST", "/auth/logout", copy);
  assert.equal(out.status, 204);
  assert.match(String(out.headers["set-cookie"]), /^test_bench_session=; HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=0$/);
  for (const path of ["/projects", "/me", "/overview"]) assert.deepEqual([path, (await call("GET", path, copy)).status], [path, 401], "the replayed cookie on " + path);
  assert.equal((await call("POST", "/auth/logout", copy)).status, 204, "a second sign-out with the old cookie is harmless");
  // A second session of the same account is separate: signing one out leaves the other.
  const one = (await login(username, PASSWORD)).cookie;
  const two = (await login(username, PASSWORD)).cookie;
  await call("POST", "/auth/logout", one);
  assert.equal((await call("GET", "/projects", one)).status, 401);
  assert.equal((await call("GET", "/projects", two)).status, 200);
  // The 12 hours are absolute: still valid one second before, gone one second after.
  t.mock.timers.tick(12 * HOUR - 1000);
  assert.equal((await call("GET", "/projects", two)).status, 200);
  t.mock.timers.tick(2000);
  assert.deepEqual([(await call("GET", "/projects", two)).status, (await call("GET", "/projects", two)).body.error], [401, "login-required"]);
});

test("TS-HOST-02 step 4: an admin's reset ends the account's sessions and the temporary password must be changed before anything else works", async () => {
  const { username, id } = await account();
  const before = (await login(username, PASSWORD)).cookie;
  assert.equal((await call("GET", "/projects", before)).status, 200);
  const reset = await call("PUT", `/users/${id}/password`, adminCookie, { password: "another temporary 2" });
  assert.equal(reset.status, 204);
  assert.equal((await call("GET", "/projects", before)).status, 401, "the old session ended");
  assert.equal((await login(username, PASSWORD)).body.error, "invalid-credentials", "the old password no longer works");
  const fresh = await login(username, "another temporary 2");
  assert.equal(fresh.status, 200);
  assert.equal(fresh.body.user.mustChangePassword, true);
  for (const path of ["/projects", "/overview", "/users"]) assert.deepEqual([path, (await call("GET", path, fresh.cookie)).body.error], [path, "password-change-required"]);
  assert.equal((await call("GET", "/me", fresh.cookie)).status, 200, "who am I still answers");
  const changed = await call("PUT", "/me/password", fresh.cookie, { current: "another temporary 2", password: NEW_PASSWORD });
  assert.equal(changed.status, 204);
  assert.equal((await call("GET", "/projects", fresh.cookie)).status, 200, "after the change the same session works");
  assert.ok(listAudit(db, 100).some((entry) => entry.action === "user.password-reset"));
});

test("TS-HOST-02: a reset also unlocks a locked account", async (t) => {
  const { username, id } = await account();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (let attempt = 1; attempt <= 5; attempt++) await login(username, "wrong password!!");
  assert.equal((await login(username, PASSWORD)).status, 400, "locked");
  assert.equal((await call("PUT", `/users/${id}/password`, adminCookie, { password: "another temporary 2" })).status, 204);
  assert.equal((await login(username, "another temporary 2")).status, 200);
});

// Declared last on purpose: node runs a file's tests in order, and this reads what all of them did.
test("TS-SEC-10 (accounts): the audit entries of sign-ins, lockouts, resets and password changes hold no password, hash or session token", async () => {
  const rows = db.prepare("SELECT action, target, detail FROM audit_log").all() as Array<{ action: string; target: string; detail: string }>;
  const actions = new Set(rows.map((row) => row.action));
  for (const action of ["user.create", "user.sign-in", "user.locked", "user.password-reset", "user.password-change"]) assert.ok(actions.has(action), action + " is in the log");
  assert.ok(tokens.size >= 5, "the tests held session tokens to look for: " + tokens.size);
  const text = JSON.stringify(rows);
  for (const secret of [PASSWORD, NEW_PASSWORD, "another temporary 2", "wrong password!!", "scrypt$", ...tokens]) assert.ok(!text.includes(secret), "an audit entry holds " + secret.slice(0, 12));
  for (const row of rows.filter((item) => item.action.startsWith("user."))) assert.deepEqual(Object.keys(JSON.parse(row.detail)).filter((key) => /pass|hash|token|secret/i.test(key)), [], row.action + " has a credential field");
});
