// TB-081a (ADR 0068): the security findings register over HTTP, on one local and one hosted server in this process.
// Imports go through the token path and the browser route; reads, triage and refusals go through HTTP; rows are read (and,
// where a state cannot be reached over HTTP, written) with SQL on the server's own database, so this file imports no
// findings symbol from core. SARIF bodies are built inline. No sleeps. Criteria numbers are the spec's (private/specs/TB-081.md).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { useTestDeadline } from "@test-bench/cases";
import { bootstrapAdmin, createEnvironment, createRole, type Db, openDb, prepareDataDir, setMember } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const PASSWORD = "temporary password 1";
const MAX = 20 * 1024 * 1024;
const NO_SUCH = "00000000-0000-4000-8000-000000000000";
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Reply {
  status: number;
  json: Json;
  cookie: string;
}
interface Options {
  cookie?: string;
  bearer?: string;
  json?: unknown;
  body?: Buffer;
  /** Content-Type of `body`; octet-stream by default. */
  type?: string;
  origin?: string;
  /** No Content-Length: the body is sent in pieces. */
  chunked?: boolean;
}
interface Instance {
  db: Db;
  vault: Vault;
  call(method: string, path: string, options?: Options): Promise<Reply>;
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
    const body = options.body ?? (options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json)));
    const session = options.cookie ?? (hosted ? "" : "test_bench_session=" + bench.token);
    const headers: Record<string, string> = {
      Host: `127.0.0.1:${port}`,
      ...(options.bearer ? { Authorization: "Bearer " + options.bearer } : session ? { Cookie: session } : {}),
      ...(method !== "GET" && !options.bearer ? { Origin: `http://127.0.0.1:${port}` } : {}),
      ...(options.origin ? { Origin: options.origin } : {}),
      ...(options.json !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(options.body ? { "Content-Type": options.type ?? "application/octet-stream" } : {}),
    };
    return new Promise((done, fail) => {
      let reply: Reply | undefined;
      // agent: false, as idle keep-alive sockets close after 5 s and a slow step would reuse a dead one.
      const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          reply = { status: res.statusCode ?? 0, json: text && String(res.headers["content-type"] ?? "").includes("json") ? JSON.parse(text) : null, cookie: String(res.headers["set-cookie"] ?? "").split(";")[0]! };
          done(reply);
        });
      });
      // The server may close the socket on an oversized body once it has answered.
      req.on("error", (error) => {
        if (!reply) fail(error);
      });
      if (options.chunked && body) {
        for (let at = 0; at < body.length; at += 65_536) req.write(body.subarray(at, at + 65_536));
        req.end();
      } else req.end(body);
    });
  };
  return {
    db,
    vault,
    call,
    close: async () => {
      await runs.stop();
      await new Promise((done) => bench.server.close(done));
      db.close();
    },
  };
}

// ---------- SARIF fixtures (neutral tool and key names) ----------

const loc = (uri: string, line?: number) => ({ physicalLocation: { artifactLocation: { uri }, ...(line === undefined ? {} : { region: { startLine: line } }) } });
/** A result with its own stable fingerprint, so its identity does not move with the text or the line. */
const res = (rule: string, text: string, extra: Record<string, unknown> = {}) => ({
  ruleId: rule,
  message: { text },
  level: "error",
  partialFingerprints: { "stable/v1": "fp-" + rule },
  locations: [loc("src/app.ts", 10)],
  ...extra,
});
const sarifRun = (results: unknown[], tool = "scanner-a", driver: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({ tool: { driver: { name: tool, ...driver } }, results, ...extra });
const doc = (runs: unknown[], extra: Record<string, unknown> = {}) => Buffer.from(JSON.stringify({ version: "2.1.0", runs, ...extra }));
const sarif = (results: unknown[], tool?: string, driver?: Record<string, unknown>) => doc([sarifRun(results, tool, driver)]);
/** A body of exactly `size` bytes: the document, then spaces. */
const padded = (size: number, body = sarif([res("R-pad", "pad")])) => {
  const bytes = Buffer.alloc(size, 0x20);
  body.copy(bytes);
  return bytes;
};
const COUNTS = (added: number, seen = 0, reopened = 0, skipped = 0) => ({ added, seen, reopened, skipped });

// ---------- instances, accounts, projects ----------

let base = "";
let local: Instance;
let hosted: Instance;
let counter = 0;
const cookies: Record<string, string> = {};
const unique = (label: string) => `${label} ${++counter}`;
let defectsRole = "";
let quarantineRole = "";

interface Mode {
  name: string;
  inst: Instance;
  cookie: string | undefined;
  project: string;
  token: string;
}
const withCookie = (mode: { cookie: string | undefined }, extra: Options = {}): Options => ({ ...(mode.cookie ? { cookie: mode.cookie } : {}), ...extra });
const tokenFor = async (inst: Instance, project: string, cookie?: string) =>
  (await inst.call("POST", `/projects/${project}/ingest-tokens`, { ...(cookie ? { cookie } : {}), json: { name: "CI" } })).json.token as string;
const newHostedProject = async () => {
  const id = (await hosted.call("POST", "/projects", { cookie: cookies.admin, json: { name: unique("Findings"), lead: "lena" } })).json.id as string;
  for (const [username, roleId] of [["dan", defectsRole], ["quin", quarantineRole], ["vic", "viewer"], ["client", "viewer"]] as const) setMember(hosted.db, id, { username, roleId });
  return id;
};
const newMode = async (inst: Instance): Promise<Mode> => {
  if (inst === local) {
    const project = (await local.call("POST", "/projects", { json: { name: unique("Findings") } })).json.id as string;
    return { name: "local", inst, cookie: undefined, project, token: await tokenFor(inst, project) };
  }
  const project = await newHostedProject();
  return { name: "hosted lead", inst, cookie: cookies.lena, project, token: await tokenFor(inst, project, cookies.lena) };
};
const modes = async (): Promise<Mode[]> => [await newMode(local), await newMode(hosted)];

useTestDeadline();

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb081a-findings-"));
  local = await start(base, "local", false);
  hosted = await start(base, "hosted", true);
  bootstrapAdmin(hosted.db, "admin", PASSWORD);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  defectsRole = createRole(hosted.db, { name: "Defects only", permissions: ["defects.write"] }).id;
  quarantineRole = createRole(hosted.db, { name: "Quarantine only", permissions: ["quarantine.manage"] }).id;
  const login = async (username: string) => {
    const reply = await hosted.call("POST", "/auth/login", { json: { username, password: PASSWORD } });
    assert.equal(reply.status, 200, username + ": " + JSON.stringify(reply.json));
    return reply.cookie;
  };
  cookies.admin = await login("admin");
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const body of [
    { username: "lena", name: "Lena Display", password: PASSWORD },
    { username: "dan", name: "Dan Display", password: PASSWORD },
    { username: "quin", name: "Quin Display", password: PASSWORD },
    { username: "nora", name: "Nora Display", password: PASSWORD },
    { username: "vic", name: "Vic Display", password: PASSWORD },
    { username: "client", password: PASSWORD, kind: "external", expiresAt: week },
  ]) assert.equal((await hosted.call("POST", "/users", { cookie: cookies.admin, json: body })).status, 201, body.username);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  for (const username of ["lena", "dan", "quin", "nora", "vic", "client"]) cookies[username] = await login(username);
});

after(async () => {
  await local.close();
  await hosted.close();
  await rm(base, { recursive: true, force: true });
});

// ---------- calls and reads ----------

const ingest = (mode: Mode, body: Buffer, extra: Options = {}, query = "") => mode.inst.call("POST", "/ingest/findings" + query, { bearer: mode.token, body, ...extra });
const browser = (mode: Mode, body: Buffer, extra: Options = {}, cookie = mode.cookie) =>
  mode.inst.call("POST", `/projects/${mode.project}/findings/import`, { ...(cookie ? { cookie } : {}), body, ...extra });
const list = (mode: Mode, query = "", cookie = mode.cookie) => mode.inst.call("GET", `/projects/${mode.project}/findings${query}`, { ...(cookie ? { cookie } : {}) });
const read = (mode: Mode, id: string, cookie = mode.cookie) => mode.inst.call("GET", `/findings/${id}`, { ...(cookie ? { cookie } : {}) });
const post = (mode: Mode, id: string, action: "status" | "accept-risk", json: unknown, cookie = mode.cookie) => mode.inst.call("POST", `/findings/${id}/${action}`, { ...(cookie ? { cookie } : {}), json });
const patch = (mode: Mode, id: string, json: unknown, cookie = mode.cookie) => mode.inst.call("PATCH", `/findings/${id}`, { ...(cookie ? { cookie } : {}), json });
const REASON = "Reviewed by the security lead";
const rowsOf = (db: Db, project: string) => db.prepare("SELECT * FROM findings WHERE project_id = ? ORDER BY rule_id, id").all(project) as Array<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
const countOf = (db: Db, project: string) => (db.prepare("SELECT COUNT(*) AS n FROM findings WHERE project_id = ?").get(project) as { n: number }).n;
const auditRows = (db: Db, action: string, target?: string) =>
  db.prepare(`SELECT * FROM audit_log WHERE action = ?${target ? " AND target = ?" : ""} ORDER BY id`).all(...(target ? [action, target] : [action])) as Array<Record<string, string>>;
/** Every stored text of the project's register, history and audit rows, as one string, for "nothing of this is stored". */
const everything = (db: Db, project: string) =>
  JSON.stringify([
    db.prepare("SELECT * FROM findings WHERE project_id = ?").all(project),
    db.prepare("SELECT h.* FROM finding_history h JOIN findings f ON f.id = h.finding_id WHERE f.project_id = ?").all(project),
    db.prepare("SELECT * FROM audit_log").all(),
  ]);
/** Uploads `results` and returns the id of the finding whose rule id is `rule` (the first one by default). */
const seed = async (mode: Mode, results: unknown[] = [res("R-1", "first finding")], rule = "R-1") => {
  const up = await ingest(mode, sarif(results));
  assert.equal(up.status, 201, mode.name + JSON.stringify(up.json));
  return rowsOf(mode.inst.db, mode.project).find((row) => row.rule_id === rule)!.id as string;
};

// ---------- 1, 2: import and import again ----------

test("AC1, AC2: two results are 201 {added:2}; the same file again is {added:0,seen:2}; the register holds 2 open findings, and the list reads them", async () => {
  for (const mode of await modes()) {
    const body = sarif([res("R-1", "first"), res("R-2", "second", { level: "warning" })]);
    const first = await ingest(mode, body);
    assert.deepEqual([first.status, first.json], [201, COUNTS(2)], mode.name);
    assert.equal(countOf(mode.inst.db, mode.project), 2);
    const again = await ingest(mode, body);
    assert.deepEqual([again.status, again.json], [201, COUNTS(0, 2)], mode.name);
    assert.equal(countOf(mode.inst.db, mode.project), 2, mode.name + ": still 2");
    const read = (await list(mode)).json;
    assert.equal(read.total, 2);
    assert.deepEqual(read.items.map((item: Json) => item.status), ["open", "open"]);
    assert.deepEqual(read.items.map((item: Json) => item.version), [1, 1], "a second upload does not bump the version");
  }
});

// ---------- 3: the same finding on another line ----------

test("AC3: a later file with the same fingerprint on another line is the same finding; its line and last seen move, first seen does not", async () => {
  for (const mode of await modes()) {
    const at = (line: number) => sarif([res("R-1", "moved", { locations: [loc("src/app.ts", line)] })]);
    assert.equal((await ingest(mode, at(10))).status, 201);
    const old = "2026-01-01T00:00:00.000Z";
    mode.inst.db.prepare("UPDATE findings SET first_seen = ?, last_seen = ? WHERE project_id = ?").run(old, old, mode.project);
    const again = await ingest(mode, at(40));
    assert.deepEqual([again.status, again.json], [201, COUNTS(0, 1)], mode.name);
    const rows = rowsOf(mode.inst.db, mode.project);
    assert.equal(rows.length, 1, mode.name + ": one finding");
    assert.equal(rows[0]!.line, 40);
    assert.equal(rows[0]!.first_seen, old);
    assert.ok(String(rows[0]!.last_seen) > old, "last seen moved: " + rows[0]!.last_seen);
  }
});

// ---------- 4, 5, 6: identity ----------

test("AC4: two results of one file with the same identity are one finding, counted once, the last one wins", async () => {
  for (const mode of await modes()) {
    const reply = await ingest(mode, sarif([res("R-dup", "earlier text"), res("R-dup", "later text")]));
    assert.equal(reply.status, 201, mode.name);
    assert.equal(reply.json.added + reply.json.seen, 1, mode.name + ": counted once");
    assert.equal(reply.json.added, 1);
    const rows = rowsOf(mode.inst.db, mode.project);
    assert.deepEqual(rows.map((row) => row.message), ["later text"], mode.name);
  }
});

test("AC5: two tools with the same rule id and fingerprint are two findings", async () => {
  for (const mode of await modes()) {
    const body = doc([sarifRun([res("R-1", "same")], "scanner-a"), sarifRun([res("R-1", "same")], "scanner-b")]);
    const reply = await ingest(mode, body);
    assert.deepEqual([reply.status, reply.json], [201, COUNTS(2)], mode.name);
    assert.deepEqual(rowsOf(mode.inst.db, mode.project).map((row) => row.tool).sort(), ["scanner-a", "scanner-b"]);
    assert.deepEqual((await ingest(mode, body)).json, COUNTS(0, 2));
  }
});

test("AC6: a result with no fingerprint field is one finding after two uploads", async () => {
  for (const mode of await modes()) {
    const body = sarif([{ ruleId: "R-bare", message: { text: "no fingerprint" }, level: "warning", locations: [loc("src/bare.ts", 7)] }]);
    assert.deepEqual([(await ingest(mode, body)).status, (await ingest(mode, body)).json], [201, COUNTS(0, 1)], mode.name);
    assert.equal(countOf(mode.inst.db, mode.project), 1);
  }
});

test("AC4, AC6: the identity is never stored raw nor returned: no route answers a fingerprint or an identity", async () => {
  const mode = (await modes())[0]!;
  const id = await seed(mode, [res("R-1", "x", { partialFingerprints: { "stable/v1": "RAW-FINGERPRINT-VALUE" } })]);
  const identity = rowsOf(mode.inst.db, mode.project)[0]!.identity as string;
  assert.match(identity, /^[0-9a-f]{64}$/, "sha256 hex");
  assert.ok(!JSON.stringify(rowsOf(mode.inst.db, mode.project)).includes("RAW-FINGERPRINT-VALUE"), "the raw fingerprint is not stored");
  for (const text of [JSON.stringify((await list(mode)).json), JSON.stringify((await read(mode, id)).json)]) {
    assert.ok(!text.includes("RAW-FINGERPRINT-VALUE") && !text.includes(identity), "neither the fingerprint nor the identity is returned");
    assert.ok(!/"identity"/.test(text));
  }
});

// ---------- 7, 8: refused documents ----------

test("AC7: a version other than 2.1.0 is 400 unsupported-version (field version) and nothing is stored", async () => {
  for (const mode of await modes()) {
    for (const version of ["2.0.0", "2.1", "2.1.0 ", 2.1, null, "3.0.0"]) {
      const reply = await ingest(mode, doc([sarifRun([res("R-1", "x")])], { version }));
      assert.deepEqual([reply.status, reply.json], [400, { error: "unsupported-version", field: "version" }], `${mode.name} ${JSON.stringify(version)}`);
    }
    assert.equal(countOf(mode.inst.db, mode.project), 0, mode.name);
  }
});

test("AC8: an empty body, text that is not JSON, JSON without a runs array, a root that is not an object and a results that is not an array are 400 report-invalid (field file); nothing is stored and no secret is resolved", async () => {
  for (const mode of await modes()) {
    mode.inst.vault.set({ projectId: mode.project, name: "SOME_SECRET", value: "very-secret-value" });
    const resolves = auditRows(mode.inst.db, "secret.resolve").length;
    const bodies: Array<[string, Buffer]> = [
      ["empty", Buffer.alloc(0)],
      ["not JSON", Buffer.from("not json")],
      ["no runs", Buffer.from('{"version":"2.1.0"}')],
      ["runs is an object", Buffer.from('{"version":"2.1.0","runs":{}}')],
      ["runs is text", Buffer.from('{"version":"2.1.0","runs":"x"}')],
      ["array root", Buffer.from("[]")],
      ["string root", Buffer.from('"x"')],
      ["null root", Buffer.from("null")],
      ["invalid UTF-8", Buffer.concat([Buffer.from('{"version":"2.1.0","runs":[],"x":"a'), Buffer.from([0xff]), Buffer.from('"}')])],
      ["results is an object", Buffer.from('{"version":"2.1.0","runs":[{"tool":{"driver":{"name":"t"}},"results":{}}]}')],
      ["results is text", Buffer.from('{"version":"2.1.0","runs":[{"tool":{"driver":{"name":"t"}},"results":"x"}]}')],
    ];
    for (const [why, body] of bodies) {
      const reply = await ingest(mode, body);
      assert.deepEqual([reply.status, reply.json], [400, { error: "report-invalid", field: "file" }], `${mode.name}: ${why}`);
    }
    assert.equal(countOf(mode.inst.db, mode.project), 0, mode.name);
    assert.equal(auditRows(mode.inst.db, "finding.import", mode.project).length, 0, mode.name + ": a refusal leaves no import row");
    assert.equal(auditRows(mode.inst.db, "secret.resolve").length, resolves, mode.name + ": a refused body decrypts nothing");
  }
});

// ---------- 9: size ----------

test("AC9: a body of 20 MiB plus 1 byte is 413 body-too-large with a Content-Length and chunked, on the token path and the browser route; exactly 20 MiB is taken; nothing is stored on a refusal; a JSON content type is 415", async () => {
  const mode = await newMode(local);
  const refused = async (call: () => Promise<Reply>, label: string) => {
    const reply = await call().catch((failure: NodeJS.ErrnoException) => failure);
    // The server may answer before it has read the whole body; a reset after the answer is the same refusal.
    if (reply instanceof Error) assert.match(String(reply.code), /ECONNRESET|EPIPE/, label);
    else assert.deepEqual([reply.status, reply.json], [413, { error: "body-too-large" }], label);
  };
  await refused(() => ingest(mode, padded(MAX + 1)), "token, content-length");
  await refused(() => ingest(mode, padded(MAX + 1), { chunked: true }), "token, chunked");
  await refused(() => browser(mode, padded(MAX + 1)), "browser, content-length");
  await refused(() => browser(mode, padded(MAX + 1), { chunked: true }), "browser, chunked");
  assert.equal(countOf(mode.inst.db, mode.project), 0);
  for (const type of ["application/json", "text/plain"]) {
    const reply = await ingest(mode, sarif([res("R-1", "x")]), { type });
    assert.deepEqual([reply.status, reply.json], [415, { error: "binary-required" }], type);
  }
  assert.equal(countOf(mode.inst.db, mode.project), 0);
  const exact = await ingest(mode, padded(MAX), { chunked: true });
  assert.deepEqual([exact.status, exact.json], [201, COUNTS(1)], "exactly 20 MiB is taken");
  const hostedMode = await newMode(hosted);
  await refused(() => ingest(hostedMode, padded(MAX + 1)), "hosted token, content-length");
  assert.equal(countOf(hosted.db, hostedMode.project), 0);
});

// ---------- 10: counts ----------

test("AC10: 5,001 results, 21 runs, and two runs summing to 5,001 are 400 too-many-findings (field file) with nothing stored; 5,000 results and 20 runs are taken", async () => {
  const mode = await newMode(local);
  const many = (count: number, tag: string) => Array.from({ length: count }, (_, i) => res(`R-${tag}-${i}`, "m " + i, { level: "note" }));
  const refuse = async (body: Buffer, label: string) => {
    const reply = await ingest(mode, body);
    assert.deepEqual([reply.status, reply.json], [400, { error: "too-many-findings", field: "file" }], label);
    assert.equal(countOf(mode.inst.db, mode.project), 0, label + ": all or nothing");
  };
  await refuse(sarif(many(5001, "a")), "5,001 results");
  await refuse(doc([sarifRun(many(2500, "b")), sarifRun(many(2501, "c"), "scanner-b")]), "2,500 + 2,501 over 2 runs");
  await refuse(doc(Array.from({ length: 21 }, (_, i) => sarifRun([res("R-" + i, "x")], "scanner-" + i))), "21 runs");
  const twenty = await ingest(mode, doc(Array.from({ length: 20 }, (_, i) => sarifRun([res("R-" + i, "x")], "scanner-" + i))));
  assert.deepEqual([twenty.status, twenty.json], [201, COUNTS(20)], "20 runs are taken");
  const full = await ingest(mode, sarif(many(5000, "d")));
  assert.deepEqual([full.status, full.json], [201, COUNTS(5000)], "5,000 results are taken");
  assert.equal(countOf(mode.inst.db, mode.project), 5020);
});

// ---------- 11: skipped ----------

test("AC11: a result with no rule id, one with no message text and one with only a message id are skipped and counted; the valid one is stored", async () => {
  for (const mode of await modes()) {
    const reply = await ingest(mode, sarif([
      res("R-ok", "a valid one"),
      { message: { text: "no rule id" }, level: "error", locations: [loc("src/a.ts", 1)] },
      { ruleId: "R-id-only", message: { id: "default", arguments: ["x"] }, level: "error", locations: [loc("src/b.ts", 2)] },
    ]));
    assert.deepEqual([reply.status, reply.json], [201, COUNTS(1, 0, 0, 2)], mode.name);
    assert.deepEqual(rowsOf(mode.inst.db, mode.project).map((row) => row.rule_id), ["R-ok"]);
    const empty = await ingest(mode, sarif([{ ruleId: "R-empty", message: { text: "  \u0007 " }, level: "error" }, "text", null, 7, res("R-ok2", "also valid")]));
    assert.deepEqual([empty.status, empty.json], [201, COUNTS(1, 0, 0, 4)], mode.name + ": a text empty after cleaning, and results that are not objects");
  }
});

// ---------- 12: hostile JSON ----------

test("AC12: nesting of 64 levels is taken, 65 levels and a megabyte of brackets are 400 report-invalid; the server keeps answering", async () => {
  const mode = await newMode(local);
  const deep = (levels: number) => Buffer.from(`{"version":"2.1.0","runs":[${JSON.stringify(sarifRun([res("R-deep", "deep")]))}],"junk":${"[".repeat(levels - 1)}${"]".repeat(levels - 1)}}`);
  const at64 = await ingest(mode, deep(64));
  assert.deepEqual([at64.status, at64.json], [201, COUNTS(1)], "64 levels");
  for (const levels of [65, 1_000_000]) {
    const reply = await ingest(mode, deep(levels));
    assert.deepEqual([reply.status, reply.json], [400, { error: "report-invalid", field: "file" }], levels + " levels");
  }
  // Objects nest the same way as arrays.
  const objects = (levels: number) => Buffer.from(`{"version":"2.1.0","runs":[],"junk":${'{"k":'.repeat(levels - 1)}1${"}".repeat(levels - 1)}}`);
  assert.equal((await ingest(mode, objects(64))).status, 201, "64 object levels");
  assert.equal((await ingest(mode, objects(65))).json.error, "report-invalid", "65 object levels");
  // The text ends in an escaped backslash (`"C:\\"`); the fields after it hold 70 opening brackets and braces in strings, one
  // after an escaped quote. A scan that judges a quote by the previous character desyncs here and refuses a valid file.
  const text = JSON.stringify({ version: "2.1.0", runs: [sarifRun([res("R-str", "C:\\", { junk: "[".repeat(70) + "{".repeat(70), other: "\"" + "[".repeat(70), more: ["a\\", "[".repeat(70)] })])] });
  const strings = await ingest(mode, Buffer.from(text));
  assert.deepEqual([strings.status, strings.json], [201, COUNTS(1)], "brackets inside strings");
  assert.equal(rowsOf(mode.inst.db, mode.project).find((row) => row.rule_id === "R-str")!.message, "C:\\");
  assert.equal(countOf(mode.inst.db, mode.project), 2);
  assert.equal((await list(mode)).status, 200, "the server still answers");
});

test("AC12: keys __proto__ and constructor at the root, in a run, a result, a message and the fingerprints change nothing outside the listed fields", async () => {
  const before = Object.getOwnPropertyNames(Object.prototype).sort();
  for (const mode of await modes()) {
    const text =
      '{"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":2}},"version":"2.1.0","runs":[{"__proto__":{"polluted":3},' +
      '"tool":{"driver":{"name":"scanner-a","__proto__":{"name":"evil-tool"}}},"results":[{"__proto__":{"polluted":4,"ruleId":"inherited-rule","message":{"text":"inherited message"}},"constructor":"x",' +
      '"ruleId":"R-proto","message":{"text":"proto message","__proto__":{"text":"evil-text"}},"level":"warning",' +
      '"partialFingerprints":{"__proto__":"fp-proto-key","constructor":"fp-ctor"},"locations":[{"physicalLocation":{"artifactLocation":{"uri":"src/p.ts"},"region":{"startLine":3}}}]},' +
      '{"__proto__":{"ruleId":"inherited-only","message":{"text":"inherited only"}}}]}]}';
    const reply = await ingest(mode, Buffer.from(text));
    assert.deepEqual([reply.status, reply.json], [201, COUNTS(1, 0, 0, 1)], mode.name + ": the result with only inherited fields is skipped");
    const rows = rowsOf(mode.inst.db, mode.project);
    assert.deepEqual(rows.map((row) => [row.tool, row.rule_id, row.message, row.path, row.line]), [["scanner-a", "R-proto", "proto message", "src/p.ts", 3]], mode.name);
    for (const word of ["evil", "inherited", "polluted", "fp-proto-key", "fp-ctor"]) assert.ok(!JSON.stringify(rows).includes(word), mode.name + ": " + word);
    assert.deepEqual((await ingest(mode, Buffer.from(text))).json, COUNTS(0, 1, 0, 1), mode.name + ": the same identity again");
  }
  assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).sort(), before);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

// ---------- 13: plain text ----------

test("AC13: markup in a message is stored and returned literally; control, bidi and zero-width characters leave the path, tool, rule id and title; CRLF becomes LF", async () => {
  for (const mode of await modes()) {
    const html = "<img src=x onerror=alert(1)>";
    const id = await seed(mode, [
      res("R-\u200Bxss\u0000", html + "\r\nsecond\tline", {
        locations: [loc("src/\u0000a\u202E\u0007.ts", 5)],
      }),
    ], "R-xss");
    const found = (await read(mode, id)).json;
    assert.equal(found.message, html + "\nsecond\tline", mode.name);
    assert.equal(found.path, "src/a.ts", mode.name + ": control and bidi characters removed");
    assert.equal(found.ruleId, "R-xss");
    for (const row of rowsOf(mode.inst.db, mode.project))
      for (const value of Object.values(row)) assert.ok(typeof value !== "string" || !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e]/.test(value), mode.name + ": no control, bidi or zero-width character is stored");
    const item = (await list(mode)).json.items[0];
    assert.equal(item.message, found.message, "the list carries the same text");
    // A title and a tool name come cleaned too.
    const titled = await ingest(mode, sarif([res("R-title", "m", { level: "note" })], "scan\u202Ener\u200B-t", { rules: [{ id: "R-title", shortDescription: { text: "Ti\u0007tle\u2028 here" } }] }));
    assert.equal(titled.status, 201);
    const row = rowsOf(mode.inst.db, mode.project).find((r) => r.rule_id === "R-title")!;
    assert.deepEqual([row.tool, row.title], ["scanner-t", "Title here"], mode.name);
  }
});

// ---------- 14: only the listed fields ----------

test("AC14: snippets, contextRegion, code flows, fixes, attachments, markdown, help and other properties are not stored anywhere", async () => {
  for (const mode of await modes()) {
    const marks = ["SNIPPET-MARK", "CONTEXT-MARK", "FLOW-MARK", "FIX-MARK", "ATTACH-MARK", "PROP-MARK", "MD-MARK", "HELP-MARK", "FULL-MARK", "RELATED-MARK", "GUID-MARK", "INVOCATION-MARK"];
    const result = res("R-all", "kept message", {
      message: { text: "kept message", markdown: "**MD-MARK**" },
      guid: "GUID-MARK",
      properties: { "security-severity": "5.0", extra: "PROP-MARK" },
      locations: [{ physicalLocation: { artifactLocation: { uri: "src/all.ts", uriBaseId: "ROOT" }, region: { startLine: 9, snippet: { text: "SNIPPET-MARK" }, endLine: 11 }, contextRegion: { startLine: 8, snippet: { text: "CONTEXT-MARK" } } } }],
      codeFlows: [{ threadFlows: [{ locations: [{ location: { message: { text: "FLOW-MARK" } } }] }] }],
      fixes: [{ description: { text: "FIX-MARK" } }],
      attachments: [{ description: { text: "ATTACH-MARK" } }],
      relatedLocations: [{ message: { text: "RELATED-MARK" } }],
    });
    const body = doc([sarifRun([result], "scanner-a", { rules: [{ id: "R-all", shortDescription: { text: "Kept title" }, fullDescription: { text: "FULL-MARK" }, help: { text: "HELP-MARK" } }] }, { invocations: [{ commandLine: "INVOCATION-MARK" }] })]);
    const reply = await ingest(mode, body);
    assert.deepEqual([reply.status, reply.json], [201, COUNTS(1)], mode.name);
    const stash = everything(mode.inst.db, mode.project) + JSON.stringify((await list(mode)).json) + JSON.stringify((await read(mode, rowsOf(mode.inst.db, mode.project)[0]!.id)).json);
    for (const mark of marks) assert.ok(!stash.includes(mark), mode.name + ": " + mark);
    const row = rowsOf(mode.inst.db, mode.project)[0]!;
    assert.deepEqual([row.title, row.message, row.path, row.line, row.severity], ["Kept title", "kept message", "src/all.ts", 9, "medium"]);
  }
});

// ---------- 15: redaction ----------

test("AC15: a project secret and an environment secret inside the message, title, rule id and path are stored as [redacted]; a 3-character secret stays; no value is stored anywhere; one secret.resolve row per scope", async () => {
  for (const mode of await modes()) {
    const environment = createEnvironment(mode.inst.db, mode.project, { name: "Staging", baseUrl: "https://staging.example.test" });
    mode.inst.vault.set({ projectId: mode.project, name: "PROJ", value: "proj-secret-4821" });
    mode.inst.vault.set({ projectId: mode.project, environmentId: environment.id, name: "ENV", value: "env-secret-7390" });
    mode.inst.vault.set({ projectId: mode.project, name: "SHORT", value: "xyz" });
    const resolves = auditRows(mode.inst.db, "secret.resolve").length;
    const body = sarif([
      res("R-proj-secret-4821", "leak proj-secret-4821 and env-secret-7390 and xyz end", { locations: [loc("src/env-secret-7390/x.ts", 4)] }),
      res("R-split", "split proj-sec\u200Bret-4821 here"),
      res("R-long", "x".repeat(995) + "proj-secret-4821"),
    ], "scanner-a", { rules: [{ id: "R-proj-secret-4821", shortDescription: { text: "Title env-secret-7390" } }] });
    for (const [label, send] of [["token", () => ingest(mode, body)], ["browser", () => browser(mode, body)]] as const) {
      mode.inst.db.prepare("DELETE FROM findings WHERE project_id = ?").run(mode.project);
      const reply = await send();
      assert.equal(reply.status, 201, `${mode.name} ${label}: ${JSON.stringify(reply.json)}`);
      const rows = rowsOf(mode.inst.db, mode.project);
      const first = rows.find((row) => row.rule_id.startsWith("R-") && row.message.startsWith("leak"))!;
      assert.equal(first.message, "leak [redacted] and [redacted] and xyz end", `${mode.name} ${label}`);
      assert.equal(first.path, "src/[redacted]/x.ts");
      assert.equal(first.title, "Title [redacted]");
      assert.equal(first.rule_id, "R-[redacted]");
      assert.equal(rows.find((row) => row.message.startsWith("split"))!.message, "split [redacted] here", "a secret split by a zero-width character");
      const long = rows.find((row) => row.message.startsWith("xxxx"))!.message as string;
      assert.equal(long.length, 1000, "cut to 1000");
      assert.ok(!long.includes("proj-"), "the cut leaves no prefix of the secret: redaction comes before the cut");
      const stash = everything(mode.inst.db, mode.project);
      for (const value of ["proj-secret-4821", "env-secret-7390"]) assert.ok(!stash.includes(value), `${mode.name} ${label}: ${value} is stored nowhere`);
    }
    assert.equal(auditRows(mode.inst.db, "secret.resolve").length - resolves, 4, mode.name + ": two scopes with a secret, two uploads");
  }
});

test("AC15: the stored cut is on code points: no lone surrogate, and the limits are tool 80, rule id 200, title 1,000, message 1,000, path 500", async () => {
  for (const mode of await modes()) {
    const emoji = "\u{1F600}";
    const reply = await ingest(mode, sarif([
      res("r".repeat(300), "m".repeat(1000) + emoji + "tail", { locations: [loc("p".repeat(499) + emoji + emoji, 5)] }),
    ], "t".repeat(100), { rules: [{ id: "r".repeat(300), shortDescription: { text: "h".repeat(999) + emoji + emoji } }] }));
    assert.equal(reply.status, 201, mode.name + JSON.stringify(reply.json));
    const row = rowsOf(mode.inst.db, mode.project)[0]!;
    assert.deepEqual([[...row.tool].length, [...row.rule_id].length, [...row.title].length, [...row.message].length, [...row.path].length], [80, 200, 1000, 1000, 500], mode.name);
    assert.equal(row.title.endsWith(emoji), true, "the title keeps a whole emoji at its end");
    for (const field of ["tool", "rule_id", "title", "message", "path"]) assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(row[field] as string), field + " has no lone surrogate");
  }
});

// ---------- 16: no fetch, no link ----------

test("AC16: $schema, helpUri and an artifact URI that point at a local listener or a local file cause no request; the path is stored as text", async () => {
  const seen: string[] = [];
  const listener: Server = createServer((request, response) => {
    seen.push(request.url ?? "");
    response.end("{}");
  });
  await new Promise<void>((done) => listener.listen(0, "127.0.0.1", done));
  const port = (listener.address() as { port: number }).port;
  try {
    for (const mode of await modes()) {
      const url = `http://127.0.0.1:${port}/never`;
      const body = doc([sarifRun([
        res("R-url", "points away", { locations: [loc(url, 1)], hostedViewerUri: url }),
        res("R-file", "points at a file", { locations: [loc("file:///etc/passwd", 2)] }),
        res("R-index", "points by index", { locations: [{ physicalLocation: { artifactLocation: { index: 0 } } }] }),
      ], "scanner-a", { rules: [{ id: "R-url", helpUri: url, shortDescription: { text: "Help" } }], informationUri: url }, { artifacts: [{ location: { uri: "file:///etc/shadow" } }] })], { $schema: url });
      const reply = await ingest(mode, body);
      assert.deepEqual([reply.status, reply.json], [201, COUNTS(3)], mode.name);
      const rows = rowsOf(mode.inst.db, mode.project);
      assert.equal(rows.find((row) => row.rule_id === "R-url")!.path, url, "stored as text");
      assert.equal(rows.find((row) => row.rule_id === "R-file")!.path, "file:///etc/passwd", "a file URI is text; nothing is read");
      const indexed = rows.find((row) => row.rule_id === "R-index")!.path;
      assert.ok(indexed === null || indexed === "file:///etc/shadow", "an index into the artifacts is text or absent, got " + indexed);
      assert.ok(!JSON.stringify(rows).includes("root:"), "no file content");
    }
    // A request after the uploads reaches the listener: anything the server had sent would be in front of it.
    await new Promise<void>((done) => httpRequest({ host: "127.0.0.1", port, path: "/self", agent: false }, (answer) => answer.resume().on("end", done)).end());
    assert.deepEqual(seen, ["/self"], "the listener saw no request from the server");
  } finally {
    await new Promise((done) => listener.close(done));
  }
});

// ---------- 17: the token ----------

test("AC17: no token, a malformed one and an unknown one are 401 token-invalid before the body is judged; a valid token changes only its own project, whatever the query says; another Origin is refused", async () => {
  for (const inst of [local, hosted]) {
    const a = await newMode(inst);
    const b = await newMode(inst);
    const body = sarif([res("R-1", "x")]);
    for (const [label, bearer] of [["none", undefined], ["malformed", "nope"], ["unknown", "tbi_" + "x".repeat(32)]] as const) {
      for (const send of [body, Buffer.from("not json")]) {
        const reply = await inst.call("POST", "/ingest/findings", { body: send, ...(bearer ? { bearer } : {}) });
        assert.deepEqual([reply.status, reply.json?.error], [401, "token-invalid"], `${a.name} ${label}`);
      }
    }
    const json = await inst.call("POST", "/ingest/findings", { bearer: "tbi_" + "x".repeat(32), body, type: "application/json" });
    assert.equal(json.status, 401, "the token is judged before the content type");
    assert.equal((await ingest(a, body, { type: "application/json" })).json.error, "binary-required");
    const foreign = await ingest(a, body, { origin: "https://evil.example" });
    assert.deepEqual([foreign.status, foreign.json], [403, { error: "same-origin-required" }]);
    assert.equal(countOf(inst.db, a.project) + countOf(inst.db, b.project), 0, "nothing stored by a refusal");
    const ok = await ingest(a, body, {}, `?projectId=${b.project}&project=${b.project}`);
    assert.deepEqual([ok.status, ok.json], [201, COUNTS(1)]);
    assert.deepEqual([countOf(inst.db, a.project), countOf(inst.db, b.project)], [1, 0], "only the token's project changed, the query is ignored");
    // A session cookie is not a token: the path takes a bearer only.
    const session = await inst.call("POST", "/ingest/findings", { ...(a.cookie ? { cookie: a.cookie } : {}), body });
    assert.equal(session.status, 401, "a session alone is refused");
    assert.equal(countOf(inst.db, a.project), 1);
  }
});

// ---------- 18: two at once ----------

test("AC18: the same file sent twice at once is never a 500 and each identity exists once", async () => {
  for (const mode of await modes()) {
    for (let round = 1; round <= 3; round++) {
      const body = sarif([res(`R-${round}-a`, "a"), res(`R-${round}-b`, "b")]);
      const both = await Promise.all([ingest(mode, body), ingest(mode, body)]);
      for (const reply of both) assert.ok(reply.status === 201 || reply.status === 409, `${mode.name}: ${reply.status} ${JSON.stringify(reply.json)}`);
      assert.ok(both.some((reply) => reply.status === 201));
      const added = both.filter((reply) => reply.status === 201).reduce((sum, reply) => sum + reply.json.added, 0);
      assert.equal(added, 2, mode.name + ": each identity was added by exactly one of them");
      assert.equal(countOf(mode.inst.db, mode.project), round * 2);
      const duplicate = mode.inst.db.prepare("SELECT identity FROM findings WHERE project_id = ? GROUP BY identity HAVING COUNT(*) > 1").all(mode.project);
      assert.deepEqual(duplicate, []);
    }
  }
});

// ---------- 19: the register cap ----------

test("AC19: at 20,000 findings one new result is 409 register-full and nothing changes; a file of only seen identities still passes", async () => {
  const mode = await newMode(local);
  const db = mode.inst.db;
  await seed(mode, [res("R-1", "one"), res("R-2", "two")]);
  const pad = db.prepare("INSERT INTO findings (id, project_id, identity, tool, rule_id, title, message, severity, status, first_seen, last_seen, version) VALUES (?, ?, ?, 'pad', 'R-pad', 'pad', 'pad', 'low', 'open', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1)");
  db.exec("BEGIN");
  for (let i = 0; i < 19_998; i++) pad.run(`pad-${i}`, mode.project, `pad-identity-${i}`);
  db.exec("COMMIT");
  assert.equal(countOf(db, mode.project), 20_000);
  const snapshot = () => JSON.stringify(db.prepare("SELECT id, message, last_seen, version FROM findings WHERE project_id = ? ORDER BY id").all(mode.project));
  const seenOnly = await ingest(mode, sarif([res("R-1", "one"), res("R-2", "two")]));
  assert.deepEqual([seenOnly.status, seenOnly.json], [201, COUNTS(0, 2)], "seen identities need no room");
  const before = snapshot();
  const fresh = await ingest(mode, sarif([res("R-new", "new")]));
  assert.deepEqual([fresh.status, fresh.json], [409, { error: "register-full" }]);
  const mixed = await ingest(mode, sarif([res("R-1", "one changed"), res("R-new", "new")]));
  assert.deepEqual([mixed.status, mixed.json], [409, { error: "register-full" }], "a file that adds one more is refused whole");
  assert.equal(countOf(db, mode.project), 20_000);
  assert.equal(snapshot(), before, "the refused files changed nothing, not even a last seen");
  assert.equal((await browser(mode, sarif([res("R-new2", "new")]))).json.error, "register-full", "the browser route answers the same");
});

// ---------- 20: the browser route ----------

test("AC20: local, the browser import is 201 with the token path's body", async () => {
  const mode = await newMode(local);
  const reply = await browser(mode, sarif([res("R-1", "x"), res("R-2", "y")]));
  assert.deepEqual([reply.status, reply.json], [201, COUNTS(2)]);
  assert.deepEqual((await ingest(mode, sarif([res("R-1", "x")]))).json, COUNTS(0, 1));
  for (const [body, type, error] of [[Buffer.from("not json"), undefined, "report-invalid"], [sarif([res("R-3", "z")]), "application/json", "binary-required"]] as const) {
    const refused = await browser(mode, body, type ? { type } : {});
    assert.equal(refused.json.error, error);
  }
  assert.equal((await mode.inst.call("POST", `/projects/${NO_SUCH}/findings/import`, { body: sarif([res("R-4", "q")]) })).status, 404, "an unknown project is 404");
});

test("AC20: hosted, defects.write imports (Lead, a defects-only role); a Viewer 403, an external account 403, a non-member 404, no session 401; a refusal comes before the body and stores nothing; an unknown project is 404 before the body", async () => {
  const mode = await newMode(hosted);
  const body = sarif([res("R-1", "x"), res("R-2", "y")]);
  const anonymous = await browser(mode, body, {}, "");
  assert.deepEqual([anonymous.status, anonymous.json?.error], [401, "login-required"]);
  for (const [who, status, error] of [["vic", 403, "forbidden"], ["client", 403, "forbidden"], ["quin", 403, "forbidden"], ["nora", 404, "not-found"]] as const) {
    for (const [send, type] of [[body, undefined], [Buffer.from("not json"), undefined], [body, "application/json"]] as const) {
      const refused = await browser(mode, send, type ? { type } : {}, cookies[who]);
      assert.deepEqual([refused.status, refused.json?.error], [status, error], who);
    }
  }
  assert.equal(countOf(hosted.db, mode.project), 0, "nothing stored by a refusal");
  const dan = await browser(mode, body, {}, cookies.dan);
  assert.deepEqual([dan.status, dan.json], [201, COUNTS(2)], "a defects-only role imports");
  assert.deepEqual((await browser(mode, body, {}, cookies.lena)).json, COUNTS(0, 2), "the Lead imports with the same answer");
  const unknown = await hosted.call("POST", `/projects/${NO_SUCH}/findings/import`, { cookie: cookies.lena, body: Buffer.from("not json") });
  assert.deepEqual([unknown.status, unknown.json?.error], [404, "not-found"], "checked before the body is read");
});

// ---------- 21: audit ----------

test("AC21: one finding.import audit row per import with the project and the counts; the actor is the token, the account or the local tester; no finding text is in it", async () => {
  for (const mode of await modes()) {
    const body = sarif([res("R-1", "Sensitive Message Text", { locations: [loc("src/secret-path.ts", 3)] }), res("R-2", "other")], "scanner-name-x", { rules: [{ id: "R-1", shortDescription: { text: "Sensitive Title" } }] });
    assert.equal((await ingest(mode, body)).status, 201);
    assert.equal((await browser(mode, body)).status, 201);
    const rows = auditRows(mode.inst.db, "finding.import", mode.project);
    assert.equal(rows.length, 2, mode.name);
    assert.deepEqual(JSON.parse(rows[0]!.detail!), { projectId: mode.project, ...COUNTS(2), downgraded: 0 });
    assert.deepEqual(JSON.parse(rows[1]!.detail!), { projectId: mode.project, ...COUNTS(0, 2), downgraded: 0 });
    assert.deepEqual([rows[0]!.actor_kind, rows[0]!.actor_name], ["token", "CI"], "the token path: the token");
    assert.equal(rows[1]!.actor_kind, mode.name === "local" ? "local" : "account", mode.name + ": the browser route");
    if (mode.name !== "local") assert.equal(rows[1]!.actor_name, "lena");
    for (const row of rows) for (const text of ["Sensitive", "secret-path", "scanner-name-x", "R-1"]) assert.ok(!row.detail!.includes(text), "no finding text in the audit detail: " + text);
  }
  // A member (not the Lead) is named too.
  const mode = await newMode(hosted);
  assert.equal((await browser(mode, sarif([res("R-1", "x")]), {}, cookies.dan)).status, 201);
  assert.equal(auditRows(hosted.db, "finding.import", mode.project)[0]!.actor_name, "dan");
});

// ---------- 22, 23: severity ----------

test("AC22, AC23: a score decides by band (the result's before the rule's); no valid score falls to the level; absent level is medium", async () => {
  const rule = (id: string, score?: unknown, level?: string) => ({ id, ...(score === undefined ? {} : { properties: { "security-severity": score } }), ...(level ? { defaultConfiguration: { level } } : {}) });
  const cases: Array<{ message: string; result: Record<string, unknown>; rule?: ReturnType<typeof rule>; expect: string }> = [
    { message: "9.8 string, level note", result: { level: "note", properties: { "security-severity": "9.8" } }, expect: "critical" },
    { message: "10 number", result: { level: "note", properties: { "security-severity": 10 } }, expect: "critical" },
    { message: "9.0", result: { level: "note", properties: { "security-severity": "9.0" } }, expect: "critical" },
    { message: "8.9", result: { level: "note", properties: { "security-severity": "8.9" } }, expect: "high" },
    { message: "7.0", result: { level: "note", properties: { "security-severity": 7 } }, expect: "high" },
    { message: "6.9", result: { level: "error", properties: { "security-severity": "6.9" } }, expect: "medium" },
    { message: "4.0", result: { level: "error", properties: { "security-severity": "4.0" } }, expect: "medium" },
    { message: "3.9", result: { level: "error", properties: { "security-severity": "3.9" } }, expect: "low" },
    { message: "0.1", result: { level: "error", properties: { "security-severity": 0.1 } }, expect: "low" },
    { message: "score on the rule", result: { level: "note" }, rule: rule("R-rule", "9.5"), expect: "critical" },
    { message: "result wins over rule", result: { level: "error", properties: { "security-severity": "2.0" } }, rule: rule("R-win", "9.8"), expect: "low" },
    { message: "abc then error", result: { level: "error", properties: { "security-severity": "abc" } }, expect: "high" },
    { message: "11 then warning", result: { level: "warning", properties: { "security-severity": 11 } }, expect: "medium" },
    { message: "-1 then note", result: { level: "note", properties: { "security-severity": -1 } }, expect: "low" },
    { message: "absent then none", result: { level: "none" }, expect: "info" },
    { message: "absent then absent", result: { level: undefined }, expect: "medium" },
    { message: "unknown level", result: { level: "loud" }, expect: "medium" },
    { message: "level error", result: { level: "error" }, expect: "high" },
    { message: "level warning", result: { level: "warning" }, expect: "medium" },
    { message: "level note", result: { level: "note" }, expect: "low" },
    // Q-a1 (architect default): with no level of its own the result takes the rule's declared default level.
    { message: "rule default level error", result: { level: undefined }, rule: rule("R-dflt", undefined, "error"), expect: "high" },
  ];
  for (const mode of await modes()) {
    const results = cases.map((item, i) => res(item.rule?.id ?? `R-sev-${i}`, item.message, item.result));
    const rules = cases.flatMap((item) => (item.rule ? [item.rule] : []));
    const reply = await ingest(mode, sarif(results, "scanner-a", { rules }));
    assert.deepEqual([reply.status, reply.json], [201, COUNTS(cases.length)], mode.name);
    const bySeverity = new Map(rowsOf(mode.inst.db, mode.project).map((row) => [row.message as string, row.severity as string]));
    for (const item of cases) assert.equal(bySeverity.get(item.message), item.expect, `${mode.name}: ${item.message}`);
  }
});

// ---------- 24 to 27: seen again ----------

test("AC24: a seen open finding takes the new severity and text; its owner, due date, status and version do not change", async () => {
  for (const mode of await modes()) {
    const id = await seed(mode, [res("R-1", "before", { level: "error" })]);
    assert.equal((await patch(mode, id, { version: 1, owner: "Ana", due: "2026-12-24" })).status, 200);
    const before = (await read(mode, id)).json;
    assert.equal(before.version, 2);
    const again = await ingest(mode, sarif([res("R-1", "after the scan", { level: "note", locations: [loc("src/moved.ts", 99)] })]));
    assert.deepEqual(again.json, COUNTS(0, 1), mode.name);
    const after = (await read(mode, id)).json;
    assert.deepEqual([after.severity, after.message, after.path, after.line], ["low", "after the scan", "src/moved.ts", 99], mode.name);
    assert.deepEqual([after.owner, after.due, after.status, after.version], ["Ana", "2026-12-24", "open", 2], mode.name + ": triage is untouched, no version bump");
    assert.equal(after.historyTotal, 0, "a seen finding writes no history");
  }
});

test("AC25: a fixed finding seen again is open, counted in reopened, with a Reopened history row and a version bump", async () => {
  for (const mode of await modes()) {
    const id = await seed(mode);
    const fixed = await post(mode, id, "status", { status: "fixed", reason: REASON, version: 1 });
    assert.equal(fixed.status, 200, mode.name + JSON.stringify(fixed.json));
    const again = await ingest(mode, sarif([res("R-1", "first finding")]));
    assert.deepEqual([again.status, again.json], [201, COUNTS(0, 1, 1)], mode.name);
    const found = (await read(mode, id)).json;
    assert.deepEqual([found.status, found.version], ["open", 3], mode.name);
    assert.deepEqual(found.history.map((event: Json) => [event.event, event.from, event.to, event.reason]), [["reopened", "fixed", "open", null], ["status", "open", "fixed", REASON]], "newest first");
    assert.equal(found.historyTotal, 2);
    assert.equal(found.history[0].actor.kind === "token" || found.history[0].actor.kind === "local" || found.history[0].actor.kind === "account", true);
    // Fixed again after a reopen: it is a second pair, never merged into the first.
    assert.equal((await post(mode, id, "status", { status: "fixed", reason: REASON, version: 3 })).status, 200);
    assert.equal((await ingest(mode, sarif([res("R-1", "first finding")]))).json.reopened, 1);
    assert.equal((await read(mode, id)).json.historyTotal, 4);
  }
});

test("AC26, AC27: a false positive stays when seen again; an open finding that a later file no longer lists is unchanged", async () => {
  for (const mode of await modes()) {
    const id = await seed(mode, [res("R-fp", "fp one"), res("R-keep", "keep one")], "R-fp");
    assert.equal((await post(mode, id, "status", { status: "false-positive", reason: REASON, version: 1 })).status, 200);
    const again = await ingest(mode, sarif([res("R-fp", "fp one")]));
    assert.deepEqual(again.json, COUNTS(0, 1, 0), mode.name);
    assert.equal((await read(mode, id)).json.status, "false-positive");
    // R-keep is open and absent from the last file: nothing changes.
    const keep = rowsOf(mode.inst.db, mode.project).find((row) => row.rule_id === "R-keep")!;
    assert.deepEqual([keep.status, keep.version], ["open", 1], mode.name + ": absence closes nothing");
    const old = "2026-01-01T00:00:00.000Z";
    mode.inst.db.prepare("UPDATE findings SET last_seen = ? WHERE id = ?").run(old, keep.id);
    assert.equal((await ingest(mode, sarif([res("R-other", "other")]))).status, 201);
    const unchanged = (await read(mode, keep.id)).json;
    assert.deepEqual([unchanged.status, unchanged.lastSeen, unchanged.version], ["open", old, 1]);
  }
});

// ---------- 28, 29: the list ----------

test("AC28: 120 findings show 50 first, critical first then last seen newest, with the total; offset pages on; limit and offset are clamped", async () => {
  const mode = await newMode(local);
  const levels = ["error", "warning", "note", "none"];
  const scores: unknown[] = ["9.5", undefined, undefined, undefined];
  const results = Array.from({ length: 120 }, (_, i) => res(`R-${String(i).padStart(3, "0")}`, "m " + i, { level: levels[i % 4], ...(scores[i % 4] ? { properties: { "security-severity": scores[i % 4] } } : {}) }));
  assert.deepEqual((await ingest(mode, sarif(results))).json, COUNTS(120));
  const db = mode.inst.db;
  // A distinct last seen per finding, the later the higher the rule number.
  const stamp = db.prepare("UPDATE findings SET last_seen = ? WHERE project_id = ? AND rule_id = ?");
  for (let i = 0; i < 120; i++) stamp.run(new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(), mode.project, `R-${String(i).padStart(3, "0")}`);
  const rank: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
  const expected = rowsOf(db, mode.project).sort((a, b) => rank[a.severity]! - rank[b.severity]! || (a.last_seen < b.last_seen ? 1 : a.last_seen > b.last_seen ? -1 : 0) || (a.id < b.id ? -1 : 1)).map((row) => row.id as string);
  const first = (await list(mode)).json;
  assert.deepEqual([first.items.length, first.total], [50, 120]);
  assert.deepEqual(first.items.map((item: Json) => item.id), expected.slice(0, 50));
  assert.deepEqual(first.items.slice(0, 30).map((item: Json) => item.severity), Array(30).fill("critical"), "critical first");
  const second = (await list(mode, "?offset=50")).json;
  assert.deepEqual(second.items.map((item: Json) => item.id), expected.slice(50, 100));
  assert.deepEqual((await list(mode, "?offset=100")).json.items.map((item: Json) => item.id), expected.slice(100));
  assert.equal((await list(mode, "?offset=120")).json.items.length, 0);
  assert.equal((await list(mode, "?limit=1000")).json.items.length, 100, "limit is clamped to 100");
  assert.deepEqual((await list(mode, "?offset=-5&limit=10")).json.items.map((item: Json) => item.id), expected.slice(0, 10), "a negative offset is clamped to 0");
  assert.equal((await list(mode, "?limit=7")).json.items.length, 7);
  const item = first.items[0];
  assert.deepEqual(Object.keys(item).sort(), ["acceptedUntil", "due", "expired", "firstSeen", "id", "lastSeen", "line", "message", "owner", "path", "projectId", "requirementKeys", "riskKeys", "ruleId", "severity", "status", "title", "tool", "version"]);
});

test("AC29: filters on effective status, severity and owner (ignoring case) combine with AND; status=open includes an expired accepted risk; owners lists every owner; a bad value is 400 invalid with its field", async () => {
  for (const mode of await modes()) {
    await seed(mode, [res("R-1", "one", { level: "error" }), res("R-2", "two", { level: "error" }), res("R-3", "three", { level: "note" }), res("R-4", "four", { level: "warning" }), res("R-5", "five", { level: "error" })]);
    const id = (rule: string) => rowsOf(mode.inst.db, mode.project).find((row) => row.rule_id === rule)!.id as string;
    assert.equal((await patch(mode, id("R-1"), { version: 1, owner: "Ana Lee" })).status, 200);
    assert.equal((await patch(mode, id("R-3"), { version: 1, owner: "bob" })).status, 200);
    assert.equal((await post(mode, id("R-2"), "status", { status: "fixed", reason: REASON, version: 1 })).status, 200);
    assert.equal((await post(mode, id("R-4"), "accept-risk", { reason: REASON, days: 30, version: 1 })).status, 200);
    // R-5 is an accepted risk whose end has passed.
    mode.inst.db.prepare("UPDATE findings SET status = 'accepted-risk', accepted_until = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(id("R-5"));
    const rules = async (query: string) => ((await list(mode, query)).json.items as Json[]).map((item) => item.ruleId).sort();
    assert.deepEqual(await rules("?status=open"), ["R-1", "R-3", "R-5"], mode.name + ": open includes the expired accepted risk");
    assert.deepEqual(await rules("?status=accepted-risk"), ["R-4"], "only an active accepted risk");
    assert.deepEqual(await rules("?status=fixed"), ["R-2"]);
    assert.deepEqual(await rules("?status=false-positive"), []);
    assert.deepEqual(await rules("?severity=high"), ["R-1", "R-2", "R-5"]);
    assert.deepEqual(await rules("?severity=low"), ["R-3"]);
    assert.deepEqual(await rules("?owner=ANA%20lee"), ["R-1"], "owner is exact, ignoring case");
    assert.deepEqual(await rules("?owner=ana"), [], "not a prefix match");
    assert.deepEqual(await rules("?status=open&severity=high"), ["R-1", "R-5"], "AND");
    assert.deepEqual(await rules("?status=open&severity=high&owner=ana%20lee"), ["R-1"]);
    const filtered = (await list(mode, "?status=fixed")).json;
    assert.equal(filtered.total, 1, "total counts the matching rows");
    assert.deepEqual(filtered.owners, ["Ana Lee", "bob"], "owners are independent of the filters and sorted ignoring case");
    for (const [query, field] of [["?status=nope", "status"], ["?severity=urgent", "severity"], ["?owner=", "owner"], [`?owner=${"x".repeat(81)}`, "owner"]] as const) {
      const bad = await list(mode, query);
      assert.deepEqual([bad.status, bad.json], [400, { error: "invalid", field }], mode.name + " " + query);
    }
  }
});

// ---------- 31: performance ----------

test("PERF: AC31 5,000 findings list their first page within 2 s of CPU time", async () => {
  const mode = await newMode(local);
  const results = Array.from({ length: 5000 }, (_, i) => res(`R-${i}`, "perf finding " + i, { level: ["error", "warning", "note"][i % 3] }));
  assert.deepEqual((await ingest(mode, sarif(results))).json, COUNTS(5000));
  const started = process.cpuUsage();
  const reply = await list(mode);
  const cpu = process.cpuUsage(started);
  assert.deepEqual([reply.status, reply.json.items.length, reply.json.total], [200, 50, 5000]);
  assert.ok((cpu.user + cpu.system) / 1000 < 2000, `first page took ${((cpu.user + cpu.system) / 1000).toFixed(0)} ms of CPU`);
});

// ---------- 32, 33: status ----------

test("AC32: fixed and false-positive with a reason of 10 to 500 characters are saved; the history holds who, when, from, to and the reason; the version moves", async () => {
  for (const mode of await modes()) {
    const id = await seed(mode, [res("R-1", "a"), res("R-2", "b")]);
    const second = rowsOf(mode.inst.db, mode.project).find((row) => row.rule_id === "R-2")!.id as string;
    const before = Date.now();
    const fixed = await post(mode, id, "status", { status: "fixed", reason: "x".repeat(10), version: 1 });
    assert.equal(fixed.status, 200, mode.name + JSON.stringify(fixed.json));
    assert.deepEqual([fixed.json.status, fixed.json.version, fixed.json.expired], ["fixed", 2, false]);
    const long = await post(mode, second, "status", { status: "false-positive", reason: "  " + "y".repeat(500) + "\n", version: 1 });
    assert.equal(long.status, 200, "500 characters after the trim: " + JSON.stringify(long.json));
    const found = (await read(mode, id)).json;
    assert.equal(found.history.length, 1);
    const event = found.history[0];
    assert.deepEqual([event.event, event.from, event.to, event.reason, event.acceptedUntil], ["status", "open", "fixed", "x".repeat(10), null]);
    assert.ok(Date.parse(event.at) >= before - 1000 && Date.parse(event.at) <= Date.now() + 1000, "when");
    assert.deepEqual(Object.keys(event.actor).sort(), ["kind", "name"], "who: never the account id");
    assert.deepEqual([event.actor.kind, event.actor.name], mode.name === "local" ? ["local", event.actor.name] : ["account", "lena"], mode.name);
    assert.equal(rowsOf(mode.inst.db, mode.project).find((row) => row.id === second)!.status, "false-positive");
    // Back to open: a person can reopen; the history grows.
    assert.equal((await post(mode, id, "status", { status: "open", reason: REASON, version: 2 })).json.status, "open");
    assert.equal((await read(mode, id)).json.historyTotal, 2);
  }
});

test("AC33: a missing, short, long, non-text or control-character reason is 400 invalid with field reason and nothing changes; errors come in the contract's order", async () => {
  for (const mode of await modes()) {
    const id = await seed(mode);
    const unchanged = async () => {
      const found = (await read(mode, id)).json;
      assert.deepEqual([found.status, found.version, found.historyTotal], ["open", 1, 0], mode.name);
    };
    for (const reason of [undefined, "", "123456789", " 123456789 ", "x".repeat(501), 1234567890123, ["a".repeat(12)], null, "bad\u0007control char"]) {
      const reply = await post(mode, id, "status", { status: "fixed", version: 1, ...(reason === undefined ? {} : { reason }) });
      assert.deepEqual([reply.status, reply.json], [400, { error: "invalid", field: "reason" }], `${mode.name}: ${JSON.stringify(reason)}`);
    }
    await unchanged();
    // Order: not-found, then version, then status, then reason, then a stale version.
    assert.equal((await post(mode, NO_SUCH, "status", { status: "bogus", reason: "", version: "x" })).status, 404);
    assert.equal((await post(mode, id, "status", { status: "bogus", reason: "", version: "x" })).json.field, "version");
    for (const version of [0, -1, 1.5, "1", null, undefined]) assert.equal((await post(mode, id, "status", { status: "fixed", reason: REASON, ...(version === undefined ? {} : { version }) })).json.field, "version", String(version));
    for (const status of ["bogus", "accepted-risk", "open", 5, undefined]) assert.deepEqual((await post(mode, id, "status", { status, reason: "", version: 1 })).json, { error: "invalid", field: "status" }, String(status) + ": the status before the reason; open equals the current status");
    assert.deepEqual((await post(mode, id, "status", { status: "fixed", reason: "short", version: 7 })).json, { error: "invalid", field: "reason" }, "validation before the stale version");
    assert.deepEqual((await post(mode, id, "status", { status: "fixed", reason: REASON, version: 7 })).json, { error: "changed" });
    await unchanged();
  }
});

// ---------- 34, 35: accept risk ----------

test("AC34: accepting with days 30 gives accepted-risk with an end 30 days ahead and a history row with the end; 1 and 365 days are taken, from any status", async () => {
  for (const mode of await modes()) {
    const id = await seed(mode);
    const at = Date.now();
    const accepted = await post(mode, id, "accept-risk", { reason: REASON, days: 30, version: 1 });
    assert.equal(accepted.status, 200, mode.name + JSON.stringify(accepted.json));
    assert.deepEqual([accepted.json.status, accepted.json.expired, accepted.json.version], ["accepted-risk", false, 2]);
    const end = Date.parse(accepted.json.acceptedUntil);
    assert.ok(Math.abs(end - (at + 30 * 86_400_000)) < 60_000, "30 days ahead: " + accepted.json.acceptedUntil);
    const found = (await read(mode, id)).json;
    assert.deepEqual([found.history[0].event, found.history[0].from, found.history[0].to, found.history[0].reason, found.history[0].acceptedUntil], ["status", "open", "accepted-risk", REASON, accepted.json.acceptedUntil]);
    // A renewal of an active accepted risk, the shortest and the longest period.
    const one = await post(mode, id, "accept-risk", { reason: REASON, days: 1, version: 2 });
    assert.equal(one.status, 200);
    assert.ok(Math.abs(Date.parse(one.json.acceptedUntil) - (Date.now() + 86_400_000)) < 60_000);
    const max = await post(mode, id, "accept-risk", { reason: REASON, days: 365, version: 3 });
    assert.equal(max.status, 200, JSON.stringify(max.json));
    assert.ok(Math.abs(Date.parse(max.json.acceptedUntil) - (Date.now() + 365 * 86_400_000)) < 60_000);
    // From fixed too.
    const other = await seed(mode, [res("R-2", "two")], "R-2");
    assert.equal((await post(mode, other, "status", { status: "fixed", reason: REASON, version: 1 })).status, 200);
    assert.equal((await post(mode, other, "accept-risk", { reason: REASON, days: 5, version: 2 })).json.status, "accepted-risk");
  }
});

test("AC35: days missing, 0, 366, 2.5, text, a numeric string, null or a negative number are 400 invalid with field days; the reason is judged after; nothing changes", async () => {
  for (const mode of await modes()) {
    const id = await seed(mode);
    for (const days of [undefined, 0, 366, 2.5, "30", "abc", null, -3, 1e9, [30], true]) {
      const reply = await post(mode, id, "accept-risk", { reason: REASON, version: 1, ...(days === undefined ? {} : { days }) });
      assert.deepEqual([reply.status, reply.json], [400, { error: "invalid", field: "days" }], `${mode.name}: ${JSON.stringify(days)}`);
    }
    assert.deepEqual((await post(mode, id, "accept-risk", { reason: "short", days: 30, version: 1 })).json, { error: "invalid", field: "reason" });
    assert.deepEqual((await post(mode, id, "accept-risk", { reason: "short", days: 0, version: 1 })).json, { error: "invalid", field: "days" }, "days before reason");
    assert.deepEqual((await post(mode, id, "accept-risk", { reason: REASON, days: 30, version: "1" })).json, { error: "invalid", field: "version" }, "version before days");
    assert.deepEqual((await post(mode, id, "accept-risk", { reason: REASON, days: 30, version: 9 })).json, { error: "changed" });
    assert.equal((await post(mode, NO_SUCH, "accept-risk", { reason: REASON, days: 30, version: 1 })).status, 404);
    const found = (await read(mode, id)).json;
    assert.deepEqual([found.status, found.acceptedUntil, found.version, found.historyTotal], ["open", null, 1, 0]);
  }
});

// ---------- 36: expiry ----------

test("AC36: an accepted risk whose end has passed reads open with expired true, in the list, the detail and the filters; the stored status is not rewritten; a person can then move it", async () => {
  for (const mode of await modes()) {
    const id = await seed(mode);
    assert.equal((await post(mode, id, "accept-risk", { reason: REASON, days: 10, version: 1 })).status, 200);
    const past = "2020-01-01T00:00:00.000Z";
    mode.inst.db.prepare("UPDATE findings SET accepted_until = ? WHERE id = ?").run(past, id);
    const found = (await read(mode, id)).json;
    assert.deepEqual([found.status, found.expired, found.acceptedUntil], ["open", true, past], mode.name);
    const item = (await list(mode)).json.items[0];
    assert.deepEqual([item.status, item.expired], ["open", true]);
    assert.equal((await list(mode, "?status=open")).json.total, 1);
    assert.equal((await list(mode, "?status=accepted-risk")).json.total, 0);
    assert.equal(rowsOf(mode.inst.db, mode.project)[0]!.status, "accepted-risk", "nothing writes the expiry back");
    // An active accepted risk is not expired.
    mode.inst.db.prepare("UPDATE findings SET accepted_until = ? WHERE id = ?").run(new Date(Date.now() + 86_400_000).toISOString(), id);
    assert.deepEqual([(await read(mode, id)).json.status, (await read(mode, id)).json.expired], ["accepted-risk", false]);
    mode.inst.db.prepare("UPDATE findings SET accepted_until = ? WHERE id = ?").run(past, id);
    // The effective status is open: marking it open is refused, fixed is taken, and the history records from open.
    assert.deepEqual((await post(mode, id, "status", { status: "open", reason: REASON, version: 2 })).json, { error: "invalid", field: "status" }, mode.name);
    const fixed = await post(mode, id, "status", { status: "fixed", reason: REASON, version: 2 });
    assert.equal(fixed.status, 200, JSON.stringify(fixed.json));
    assert.deepEqual([fixed.json.status, fixed.json.acceptedUntil], ["fixed", null], "the accepted end is cleared on a later status");
    assert.equal((await read(mode, id)).json.history[0].from, "open", "from is the effective status");
  }
});

// ---------- 37: owner and due ----------

test("AC37: owner and due are saved and trimmed, an empty value or null clears, bad values are 400 invalid with their field; neither field is 400 owner; no history row; the version moves", async () => {
  for (const mode of await modes()) {
    const id = await seed(mode);
    const saved = await patch(mode, id, { version: 1, owner: "  Ana Lee  ", due: "2026-12-24" });
    assert.equal(saved.status, 200, mode.name + JSON.stringify(saved.json));
    assert.deepEqual([saved.json.owner, saved.json.due, saved.json.version], ["Ana Lee", "2026-12-24", 2]);
    assert.equal((await read(mode, id)).json.historyTotal, 0, "no history row for owner or due");
    const owner80 = await patch(mode, id, { version: 2, owner: "o".repeat(80) });
    assert.equal(owner80.status, 200, "80 characters");
    for (const [body, field] of [
      [{ owner: "o".repeat(81) }, "owner"], [{ owner: "bad\u0007name" }, "owner"], [{ owner: "bad\u202Ename" }, "owner"], [{ owner: 5 }, "owner"],
      [{ due: "2026-02-30" }, "due"], [{ due: "2026/01/01" }, "due"], [{ due: "2026-1-1" }, "due"], [{ due: "2025-02-29" }, "due"], [{ due: 20261224 }, "due"], [{ due: "2026-12-24T00:00:00Z" }, "due"],
      [{}, "owner"], [{ note: "x" }, "owner"],
    ] as const) {
      const reply = await patch(mode, id, { version: 3, ...body });
      assert.deepEqual([reply.status, reply.json], [400, { error: "invalid", field }], `${mode.name}: ${JSON.stringify(body)}`);
    }
    assert.equal((await patch(mode, id, { version: 3, due: "2028-02-29" })).json.due, "2028-02-29", "a real leap day");
    const cleared = await patch(mode, id, { version: 4, owner: "", due: null });
    assert.deepEqual([cleared.status, cleared.json.owner, cleared.json.due], [200, null, null]);
    assert.equal((await patch(mode, id, { version: 5, owner: null })).status, 200, "null clears the owner");
    assert.deepEqual((await patch(mode, id, { owner: "x" })).json, { error: "invalid", field: "version" });
    assert.deepEqual((await patch(mode, id, { version: 1, owner: "x" })).json, { error: "changed" });
    assert.deepEqual((await patch(mode, id, { version: 2, owner: "o".repeat(81) })).json, { error: "invalid", field: "owner" }, "validation before the stale version");
    assert.equal((await patch(mode, NO_SUCH, { version: 1, owner: "x" })).status, 404);
  }
});

// ---------- 39: versions ----------

test("AC39: a double submit of the same status change is 409 changed for the second, with one history row (the spec's second case)", async () => {
  for (const mode of await modes()) {
    const id = await seed(mode);
    const body = { status: "fixed", reason: REASON, version: 1 };
    const double = await Promise.all([post(mode, id, "status", body), post(mode, id, "status", body)]);
    assert.deepEqual(double.map((reply) => [reply.status, reply.json?.error]).sort(), [[200, undefined], [409, "changed"]], mode.name + ": " + JSON.stringify(double.map((reply) => reply.json)));
    assert.equal((await read(mode, id)).json.historyTotal, 1, "one history row only");
    const accept = { reason: REASON, days: 3, version: 2 };
    const twice = await Promise.all([post(mode, id, "accept-risk", accept), post(mode, id, "accept-risk", accept)]);
    assert.deepEqual(twice.map((reply) => reply.status).sort(), [200, 409], mode.name + ": a double accept");
  }
});

test("AC39: two writes from the same version: one wins and one is 409 changed, for an owner, and for a status against an accept", async () => {
  for (const mode of await modes()) {
    const id = await seed(mode, [res("R-1", "a"), res("R-3", "c")]);
    const three = rowsOf(mode.inst.db, mode.project).find((row) => row.rule_id === "R-3")!.id as string;
    const owners = await Promise.all([patch(mode, id, { version: 1, owner: "Ana" }), patch(mode, id, { version: 1, owner: "Bob" })]);
    assert.deepEqual(owners.map((reply) => reply.status).sort(), [200, 409], mode.name);
    assert.deepEqual(owners.find((reply) => reply.status === 409)!.json, { error: "changed" });
    const winner = owners.find((reply) => reply.status === 200)!.json.owner;
    assert.equal((await read(mode, id)).json.owner, winner);
    const mixed = await Promise.all([post(mode, three, "status", { status: "false-positive", reason: REASON, version: 1 }), post(mode, three, "accept-risk", { reason: REASON, days: 5, version: 1 })]);
    assert.deepEqual(mixed.map((reply) => reply.status).sort(), [200, 409], "a status and an accept");
    assert.equal((await read(mode, three)).json.version, 2);
  }
});

// ---------- 40: permissions ----------

test("AC40: hosted reads: an internal member and a Viewer read the list and a finding; an external account is 403; a non-member 404; no session 401; an unknown id 404", async () => {
  const mode = await newMode(hosted);
  const id = await seed(mode);
  for (const [who, status] of [["lena", 200], ["dan", 200], ["quin", 200], ["vic", 200], ["client", 403]] as const) {
    assert.equal((await list(mode, "", cookies[who])).status, status, who + " list");
    assert.equal((await read(mode, id, cookies[who])).status, status, who + " one");
  }
  assert.deepEqual([(await list(mode, "", cookies.client)).json.error, (await read(mode, id, cookies.client)).json.error], ["forbidden", "forbidden"]);
  assert.deepEqual([(await list(mode, "", cookies.nora)).status, (await read(mode, id, cookies.nora)).status], [404, 404]);
  assert.deepEqual([(await list(mode, "", "")).status, (await read(mode, id, "")).status], [401, 401]);
  assert.equal((await read(mode, NO_SUCH, cookies.lena)).status, 404);
  assert.equal((await mode.inst.call("GET", `/projects/${NO_SUCH}/findings`, { cookie: cookies.lena })).status, 404);
  const body = JSON.stringify((await list(mode, "", cookies.client)).json) + JSON.stringify((await read(mode, id, cookies.client)).json);
  assert.ok(!body.includes("first finding"), "no finding text reaches an external account");
});

test("AC40: hosted writes: status, owner and due need defects.write; accepting a risk needs quarantine.manage; a role with one does not pass for the other; external 403; non-member 404; a refusal changes nothing, even with a bad body", async () => {
  const mode = await newMode(hosted);
  const id = await seed(mode);
  const intact = async (version: number) => assert.deepEqual([(await read(mode, id, cookies.lena)).json.version, rowsOf(hosted.db, mode.project)[0]!.status], [version, "open"]);
  const attempts = [
    (cookie: string) => post(mode, id, "status", { status: "fixed", reason: REASON, version: 1 }, cookie),
    (cookie: string) => post(mode, id, "status", { status: "nonsense" }, cookie),
    (cookie: string) => patch(mode, id, { version: 1, owner: "Ana" }, cookie),
    (cookie: string) => patch(mode, id, {}, cookie),
    (cookie: string) => post(mode, id, "accept-risk", { reason: REASON, days: 30, version: 1 }, cookie),
    (cookie: string) => post(mode, id, "accept-risk", { reason: "x", days: 0 }, cookie),
  ];
  const needs = ["defects.write", "defects.write", "defects.write", "defects.write", "quarantine.manage", "quarantine.manage"];
  const holds: Record<string, string[]> = { dan: ["defects.write"], quin: ["quarantine.manage"], vic: [], client: [] };
  // Every attempt a role is not allowed is refused before the handler (403, or 404 for a non-member), even with a bad body.
  for (const who of ["dan", "quin", "vic", "client", "nora"] as const) {
    for (const [n, attempt] of attempts.entries()) {
      if (who !== "nora" && holds[who]!.includes(needs[n]!)) continue;
      const reply = await attempt(cookies[who]!);
      if (who === "nora") assert.equal(reply.status, 404, `nora attempt ${n}`);
      else assert.deepEqual([reply.status, reply.json?.error], [403, "forbidden"], `${who} attempt ${n}`);
    }
  }
  // The refusals changed nothing, and no session is 401 on every write.
  await intact(1);
  for (const [n, attempt] of attempts.entries()) assert.equal((await attempt("")).status, 401, "no session " + n);
  // Passing the rule: a defects-only role triages, a quarantine-only role accepts, the Lead does both.
  assert.equal((await patch(mode, id, { version: 1, owner: "Ana" }, cookies.dan)).status, 200, "defects.write sets an owner");
  assert.equal((await post(mode, id, "accept-risk", { reason: REASON, days: 30, version: 2 }, cookies.dan)).status, 403, "defects.write cannot accept a risk");
  assert.equal((await post(mode, id, "accept-risk", { reason: REASON, days: 30, version: 2 }, cookies.quin)).status, 200, "quarantine.manage accepts");
  assert.equal((await patch(mode, id, { version: 3, due: "2026-12-30" }, cookies.quin)).status, 403, "quarantine.manage cannot triage");
  assert.equal((await post(mode, id, "status", { status: "fixed", reason: REASON, version: 3 }, cookies.dan)).status, 200, "defects.write ends an accepted risk early");
  assert.equal((await post(mode, id, "accept-risk", { reason: REASON, days: 30, version: 4 }, cookies.lena)).status, 200, "the Lead accepts");
  assert.equal((await post(mode, NO_SUCH, "status", { status: "fixed", reason: REASON, version: 1 }, cookies.lena)).status, 404, "an unknown id is 404");
});

test("AC40: local mode has no checks on reads or writes; an unknown id is 404", async () => {
  const mode = await newMode(local);
  const id = await seed(mode);
  assert.equal((await list(mode)).status, 200);
  assert.equal((await post(mode, id, "accept-risk", { reason: REASON, days: 30, version: 1 })).status, 200);
  assert.equal((await read(mode, NO_SUCH)).status, 404);
  assert.equal((await patch(mode, NO_SUCH, { version: 1, owner: "x" })).status, 404);
  assert.equal((await mode.inst.call("GET", `/projects/${NO_SUCH}/findings`)).status, 404);
});

// ---------- 41: audit of changes ----------

test("AC41: a status, accept and owner or due change writes finding.status or finding.update with the project, the finding id and the account; no reason, owner or message text", async () => {
  for (const mode of await modes()) {
    const id = await seed(mode, [res("R-1", "Confidential Message Words")]);
    const cookie = mode.name === "local" ? undefined : cookies.dan;
    const reason = "Unique reason words 4711";
    assert.equal((await patch(mode, id, { version: 1, owner: "Owner Name Unique" }, cookie)).status, 200);
    assert.equal((await patch(mode, id, { version: 2, due: "2026-12-24" }, cookie)).status, 200);
    assert.equal((await patch(mode, id, { version: 3, owner: "Another", due: "2026-12-25" }, cookie)).status, 200);
    assert.equal((await post(mode, id, "status", { status: "fixed", reason, version: 4 }, cookie)).status, 200);
    const acceptCookie = mode.name === "local" ? undefined : cookies.quin;
    assert.equal((await post(mode, id, "accept-risk", { reason, days: 14, version: 5 }, acceptCookie)).status, 200);
    const updates = auditRows(mode.inst.db, "finding.update", id);
    assert.deepEqual(updates.map((row) => JSON.parse(row.detail!)), [{ projectId: mode.project, fields: "owner" }, { projectId: mode.project, fields: "due" }, { projectId: mode.project, fields: "owner,due" }], mode.name);
    const statuses = auditRows(mode.inst.db, "finding.status", id);
    assert.deepEqual(statuses.map((row) => JSON.parse(row.detail!)), [{ projectId: mode.project, from: "open", to: "fixed" }, { projectId: mode.project, from: "fixed", to: "accepted-risk", days: 14 }], mode.name);
    const all = [...updates, ...statuses];
    for (const row of all) {
      assert.equal(row.project_id, mode.project);
      for (const text of ["Unique reason", "Owner Name", "Another", "Confidential", "2026-12"]) assert.ok(!row.detail!.includes(text), "no text in the audit detail: " + text);
    }
    if (mode.name === "local") assert.ok(all.every((row) => row.actor_kind === "local"));
    else assert.deepEqual([...new Set(updates.map((row) => row.actor_name))].concat(statuses.map((row) => row.actor_name)), ["dan", "dan", "quin"], "the acting account");
    assert.ok(all.every((row) => row.actor_kind === (mode.name === "local" ? "local" : "account")));
    // A refused or stale write leaves no audit row.
    const rows = auditRows(mode.inst.db, "finding.update", id).length;
    assert.equal((await patch(mode, id, { version: 1, owner: "stale" }, cookie)).status, 409);
    assert.equal((await patch(mode, id, { version: 6, owner: "x".repeat(81) }, cookie)).status, 400);
    assert.equal(auditRows(mode.inst.db, "finding.update", id).length, rows);
  }
});

// ---------- 57: the project's deletion ----------

test("AC57: deleting a project removes its findings and their history, and only theirs", async () => {
  const mode = await newMode(local);
  const other = await newMode(local);
  const id = await seed(mode, [res("R-1", "a"), res("R-2", "b")]);
  await seed(other, [res("R-1", "keep")]);
  assert.equal((await post(mode, id, "status", { status: "fixed", reason: REASON, version: 1 })).status, 200);
  const history = (project: string) => (mode.inst.db.prepare("SELECT COUNT(*) AS n FROM finding_history h JOIN findings f ON f.id = h.finding_id WHERE f.project_id = ?").get(project) as { n: number }).n;
  assert.deepEqual([countOf(mode.inst.db, mode.project), history(mode.project)], [2, 1]);
  const gone = await mode.inst.call("DELETE", `/projects/${mode.project}`);
  assert.equal(gone.status, 204, JSON.stringify(gone.json));
  assert.deepEqual([countOf(mode.inst.db, mode.project), (mode.inst.db.prepare("SELECT COUNT(*) AS n FROM finding_history WHERE finding_id = ?").get(id) as { n: number }).n], [0, 0]);
  assert.equal(countOf(mode.inst.db, other.project), 1, "another project's register stays");
  assert.equal((await read(mode, id)).status, 404, "the finding is gone");
});

// ---------- fix round: shared limits, line-break secrets, empty imports, big messages, score syntax ----------

test("FIX1: a driver name of 4,097 characters skips every result of that run (4,096 is taken); a rule title text of 4,097 characters falls back to the rule name, then the rule id", async () => {
  for (const mode of await modes()) {
    const body = doc([
      sarifRun([res("R-a", "a"), res("R-b", "b")], "d".repeat(4097)),
      sarifRun([res("R-c", "c")], "d".repeat(4096)),
      sarifRun([res("R-n", "named"), res("R-i", "id only"), res("R-ok", "fits")], "scanner-t", {
        rules: [
          { id: "R-n", name: "Rule Name", shortDescription: { text: "x".repeat(4097) } },
          { id: "R-i", shortDescription: { text: "y".repeat(4097) } },
          { id: "R-ok", shortDescription: { text: "z".repeat(4096) } },
        ],
      }),
    ]);
    const reply = await ingest(mode, body);
    assert.deepEqual([reply.status, reply.json], [201, COUNTS(4, 0, 0, 2)], mode.name + ": two results of the long-named run are skipped");
    const rows = rowsOf(mode.inst.db, mode.project);
    assert.deepEqual(rows.map((row) => row.rule_id).sort(), ["R-c", "R-i", "R-n", "R-ok"], mode.name);
    const title = (rule: string) => rows.find((row) => row.rule_id === rule)!.title as string;
    assert.equal(title("R-n"), "Rule Name");
    assert.equal(title("R-i"), "R-i");
    assert.deepEqual([[...title("R-ok")].length, title("R-ok")[0]], [1000, "z"], "4,096 characters are taken and cut to 1,000");
  }
});

test("FIX2: a vault secret with a line break is masked in a CRLF title and in a path split by a zero-width character; no part of it is stored", async () => {
  for (const mode of await modes()) {
    mode.inst.vault.set({ projectId: mode.project, name: "MULTI", value: "line-one-SECRET\nline-two-SECRET" });
    const body = sarif(
      [res("R-ml", "plain message", { locations: [loc("src/line-one-SECRET​\nline-two-SECRET/x.ts", 2)] })],
      "scanner-a",
      { rules: [{ id: "R-ml", shortDescription: { text: "Title line-one-SECRET\r\nline-two-SECRET end" } }] },
    );
    for (const [label, send] of [["token", () => ingest(mode, body)], ["browser", () => browser(mode, body)]] as const) {
      mode.inst.db.prepare("DELETE FROM findings WHERE project_id = ?").run(mode.project);
      const reply = await send();
      assert.equal(reply.status, 201, `${mode.name} ${label}: ${JSON.stringify(reply.json)}`);
      const row = rowsOf(mode.inst.db, mode.project)[0]!;
      assert.ok(String(row.title).includes("[redacted]"), `${mode.name} ${label} title: ${row.title}`);
      assert.ok(String(row.path).includes("[redacted]"), `${mode.name} ${label} path: ${row.path}`);
      const stash = everything(mode.inst.db, mode.project);
      // (Other tests leave secret names such as SOME_SECRET in the audit log, so the check is on the value's two lines and on the rows.)
      for (const part of ["line-one-SECRET", "line-two-SECRET"]) assert.ok(!stash.includes(part), `${mode.name} ${label}: ${part} is stored`);
      assert.ok(!/SECRET/.test(JSON.stringify(rowsOf(mode.inst.db, mode.project))), `${mode.name} ${label}: no part of the secret is in the rows`);
    }
  }
});

test("FIX3: a file whose every result is skipped writes no secret.resolve row, and still a finding.import row with its counts", async () => {
  for (const mode of await modes()) {
    mode.inst.vault.set({ projectId: mode.project, name: "SOME", value: "some-secret-value" });
    const resolves = auditRows(mode.inst.db, "secret.resolve").length;
    const reply = await ingest(mode, sarif([{ message: { text: "no rule id" } }, { ruleId: "R-no-text", message: { id: "x" } }]));
    assert.deepEqual([reply.status, reply.json], [201, COUNTS(0, 0, 0, 2)], mode.name);
    assert.equal(countOf(mode.inst.db, mode.project), 0);
    assert.equal(auditRows(mode.inst.db, "secret.resolve").length, resolves, mode.name + ": nothing to mask, nothing decrypted");
    const imports = auditRows(mode.inst.db, "finding.import", mode.project);
    assert.equal(imports.length, 1, mode.name);
    assert.deepEqual(JSON.parse(imports[0]!.detail!), { projectId: mode.project, ...COUNTS(0, 0, 0, 2), downgraded: 0 });
  }
});

test("FIX4: a result whose message is over 256 KiB is skipped and counted; one of exactly 256 KiB is taken and cut", async () => {
  for (const mode of await modes()) {
    const reply = await ingest(mode, sarif([res("R-big", "m".repeat(262_145)), res("R-edge", "e".repeat(262_144)), res("R-ok", "fine")]));
    assert.deepEqual([reply.status, reply.json], [201, COUNTS(2, 0, 0, 1)], mode.name);
    const rows = rowsOf(mode.inst.db, mode.project);
    assert.deepEqual(rows.map((row) => row.rule_id).sort(), ["R-edge", "R-ok"], mode.name);
    assert.equal([...rows.find((row) => row.rule_id === "R-edge")!.message].length, 1000);
  }
});

test("FIX5: a score written as 0x9, 9e0 or with spaces is no score (the level decides); 9.8 is critical", async () => {
  for (const mode of await modes()) {
    const score = (text: string, rule: string, level: string) => res(rule, "score " + JSON.stringify(text), { level, properties: { "security-severity": text } });
    const reply = await ingest(mode, sarif([score("0x9", "R-hex", "warning"), score("9e0", "R-exp", "warning"), score(" 9 ", "R-pad", "warning"), score("9.8", "R-ok", "note"), score("9", "R-nine", "note")]));
    assert.equal(reply.status, 201, mode.name);
    const severity = (rule: string) => rowsOf(mode.inst.db, mode.project).find((row) => row.rule_id === rule)!.severity;
    assert.deepEqual(["R-hex", "R-exp", "R-pad", "R-ok", "R-nine"].map(severity), ["medium", "medium", "medium", "critical", "critical"], mode.name);
  }
});
