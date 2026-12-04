// TB-080b (ADR 0071): the accessibility criterion matrix, its criterion evidence and the conformance report over HTTP, on one
// local and one hosted server in this process. Projects are made through the API; roles and members with the core functions;
// everything under test goes through HTTP. Criteria numbers are the spec's (B1-B26). The catalogue's own numbers are read
// from the shipped catalogue, never typed. No sleeps. Fixture text holds none of the words the report must not say.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { inflateRawSync } from "node:zlib";
import { useTestDeadline } from "@test-bench/cases";
import { A11Y_STATEMENT, A11Y_TARGETS, bootstrapAdmin, createRole, type Db, openDb, prepareDataDir, setMember } from "@test-bench/core";
import { findBrowser } from "@test-bench/reports";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const PASSWORD = "temporary password 1";
const MiB = 1024 * 1024;
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  json: Json;
}
interface Options {
  cookie?: string;
  json?: unknown;
  body?: Buffer;
  /** Content-Type of `body`; octet-stream by default. */
  type?: string;
  /** No Content-Length: the body is sent in pieces. */
  chunked?: boolean;
}
interface Instance {
  db: Db;
  dir: string;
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
      ...(session ? { Cookie: session } : {}),
      ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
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
          const buffer = Buffer.concat(chunks);
          reply = { status: res.statusCode ?? 0, headers: res.headers, body: buffer, json: buffer.length && String(res.headers["content-type"] ?? "").includes("json") ? JSON.parse(buffer.toString("utf8")) : null };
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
    dir,
    call,
    close: async () => {
      await runs.stop();
      await new Promise((done) => bench.server.close(done));
      db.close();
    },
  };
}

// ---------- fixtures ----------

const ids = A11Y_TARGETS.map((item) => item.id) as string[];
const T21 = "wcag-2.1-aa";
const T22 = "wcag-2.2-aa";
const EN3 = "en-301-549-3.2.1";
const EN4 = "en-301-549-4.1.1";
const target = (id: string) => A11Y_TARGETS.find((item) => item.id === id)!;
/** Criteria only the 2.2 list holds, and the one only 2.1 holds: read from the catalogue's own lists. */
const ONLY_22 = target(T22).criteria.map((row) => row.criterion).filter((number) => !target(T21).criteria.some((row) => row.criterion === number))[0]!;
const ONLY_21 = target(T21).criteria.map((row) => row.criterion).filter((number) => !target(T22).criteria.some((row) => row.criterion === number))[0]!;
const C1 = target(T22).criteria[0]!.criterion;
const C2 = target(T22).criteria[1]!.criterion;
const VALUES = ["supports", "partially supports", "does not support", "not applicable", "not evaluated"];
const FORBIDDEN = /\b(compliant|compliance|certified|certification|legal)\b/i;
const FIVE = Object.fromEntries(VALUES.map((value) => [value, 0]));

const bytes = (head: number[] | string, size = 64) => {
  const start = typeof head === "string" ? Buffer.from(head, "latin1") : Buffer.from(head);
  return Buffer.concat([start, Buffer.alloc(Math.max(0, size - start.length), 0x20)]);
};
const PNG = (size = 64) => bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], size);
const JPEG = () => bytes([0xff, 0xd8, 0xff, 0xe0]);
const GIF = () => bytes("GIF89a");
const WEBP = () => Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x20, 0, 0, 0]), Buffer.from("WEBPVP8 "), Buffer.alloc(32)]);
const PDF = () => bytes("%PDF-1.4\n");
const EXE = () => Buffer.concat([Buffer.from("MZ"), Buffer.alloc(64, 0x90)]);

let base = "";
let local: Instance;
let hosted: Instance;
let counter = 0;
const cookies: Record<string, string> = {};
const unique = (label: string) => `${label} ${++counter}`;

interface Mode {
  name: string;
  inst: Instance;
  cookie: string | undefined;
  project: string;
}
const withCookie = (mode: { cookie: string | undefined }, extra: Options = {}): Options => ({ ...(mode.cookie ? { cookie: mode.cookie } : {}), ...extra });
let settingsRole = "";
let executorRole = "";
const newHostedProject = async () => {
  const id = (await hosted.call("POST", "/projects", { cookie: cookies.admin, json: { name: unique("Matrix"), lead: "admin" } })).json.id as string;
  for (const [username, roleId] of [["zlead", "lead"], ["zset", settingsRole], ["zexec", executorRole], ["zview", "viewer"], ["zclient", "viewer"]] as const) setMember(hosted.db, id, { username, roleId });
  return id;
};
const modes = async (): Promise<Mode[]> => [
  { name: "local", inst: local, cookie: undefined, project: (await local.call("POST", "/projects", { json: { name: unique("Matrix") } })).json.id },
  { name: "hosted lead", inst: hosted, cookie: cookies.zlead, project: await newHostedProject() },
];
const hostedMode = async (): Promise<Mode> => (await modes())[1]!;

const path = (mode: Mode, rest = "") => `/projects/${mode.project}/accessibility${rest}`;
const read = (mode: Mode, rest = "", cookie = mode.cookie) => mode.inst.call("GET", path(mode, rest), { ...(cookie ? { cookie } : {}) });
const pin = (mode: Mode, id: unknown, cookie = mode.cookie) => mode.inst.call("PUT", path(mode, "/target"), { ...(cookie ? { cookie } : {}), json: { target: id } });
const save = (mode: Mode, body: Json, cookie = mode.cookie) => mode.inst.call("POST", path(mode, "/results"), { ...(cookie ? { cookie } : {}), json: body });
const record = (mode: Mode, criterion: string, value: string, note = "", id = T22) => save(mode, { target: id, criterion, value, note });
const query = (params: Record<string, string | undefined>) =>
  "?" + Object.entries(params).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${encodeURIComponent(value!)}`).join("&");
const upload = (mode: Mode, params: Record<string, string | undefined>, body: Buffer = PNG(), extra: Options = {}, cookie = mode.cookie) =>
  mode.inst.call("POST", path(mode, "/evidence" + query(params)), { ...(cookie ? { cookie } : {}), body, ...extra });
const attach = (mode: Mode, name = "shot.png", body: Buffer = PNG(), criterion = C1, id = T22) => upload(mode, { target: id, criterion, name }, body);
const detail = (mode: Mode, criterion: string, cookie = mode.cookie) => read(mode, "/detail" + query({ criterion }), cookie);
const code = (reply: Reply): [number, string | undefined, string | undefined] => [reply.status, reply.json?.error, reply.json?.field];
/** A request whose body the server may refuse before reading it all: a reset after the answer is the same refusal. */
const tolerant = (pending: Promise<Reply>) => pending.catch((failure: NodeJS.ErrnoException) => failure);

const folder = (mode: Mode, project = mode.project) => join(mode.inst.dir, "evidence", "a11y", project);
const files = async (mode: Mode, project = mode.project) => (existsSync(folder(mode, project)) ? (await readdir(folder(mode, project))).sort() : []);
const n = (db: Db, sql: string, ...args: string[]) => (db.prepare(sql).get(...args) as { n: number }).n;
const resultRows = (mode: Mode) => n(mode.inst.db, "SELECT COUNT(*) AS n FROM a11y_results WHERE project_id = ?", mode.project);
const evidenceRows = (mode: Mode) => n(mode.inst.db, "SELECT COUNT(*) AS n FROM a11y_evidence WHERE project_id = ?", mode.project);
const auditRows = (db: Db, action: string, project: string) =>
  (db.prepare("SELECT * FROM audit_log WHERE action = ? ORDER BY id").all(action) as Array<Record<string, string>>).filter((row) => JSON.parse(row.detail!).projectId === project);
const storedTarget = (mode: Mode) => (mode.inst.db.prepare("SELECT a11y_target AS t FROM projects WHERE id = ?").get(mode.project) as { t: string | null }).t;
/** Rows that fill a criterion without writing files: the cap counts rows. */
const seed = (mode: Mode, count: number, criterion = C1, id = T22, size = 1) => {
  for (let i = 0; i < count; i++)
    mode.inst.db
      .prepare("INSERT INTO a11y_evidence (id, project_id, target, criterion, name, type, size, sha256, path, created_at, created_by) VALUES (?, ?, ?, ?, 'seed.png', 'image/png', ?, ?, ?, ?, NULL)")
      .run(`00000000-0000-4000-8000-${String(1000 + i + counter * 100).padStart(12, "0")}`, mode.project, id, criterion, size, "a".repeat(64), `evidence/a11y/${mode.project}/seed-${i}.png`, "2026-12-01T00:00:00.000Z");
  counter += 1;
};

function unzip(zip: Buffer, name: string): string {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let at = zip.readUInt32LE(end + 16);
  for (let i = zip.readUInt16LE(end + 10); i > 0; i--) {
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const skip = nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    if (zip.toString("utf8", at + 46, at + 46 + nameLength) === name) {
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const part = zip.subarray(start, start + size);
      return (method === 8 ? inflateRawSync(part) : part).toString("utf8");
    }
    at += 46 + skip;
  }
  throw new Error("no " + name);
}
const decode = (text: string) => text.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code))).replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16))).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const visible = (html: string) => decode(html.replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
const wordLines = (xml: string) => xml.split("</w:p>").map((paragraph) => decode([...paragraph.matchAll(/<w:t(?: [^>]*)?>([\s\S]*?)<\/w:t>/g)].map((match) => match[1]).join(""))).filter(Boolean);
const report = (mode: Mode, format: string | undefined, cookie = mode.cookie) => read(mode, "/report" + (format === undefined ? "" : "?format=" + encodeURIComponent(format)), cookie);
const reportText = async (mode: Mode, format: "html" | "docx", cookie = mode.cookie) => {
  const reply = await report(mode, format, cookie);
  assert.equal(reply.status, 200, `${mode.name} ${format}: ${reply.body.toString("utf8").slice(0, 200)}`);
  return format === "html" ? visible(reply.body.toString("utf8")) : wordLines(unzip(reply.body, "word/document.xml")).join("\n");
};

useTestDeadline();

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb080b-a11y-matrix-"));
  local = await start(base, "local", false);
  hosted = await start(base, "hosted", true);
  bootstrapAdmin(hosted.db, "admin", PASSWORD);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  settingsRole = createRole(hosted.db, { name: "Settings only", permissions: ["settings.manage"] }).id;
  executorRole = createRole(hosted.db, { name: "Executor only", permissions: ["manual.execute"] }).id;
  const login = async (username: string) => {
    const reply = await hosted.call("POST", "/auth/login", { json: { username, password: PASSWORD } });
    assert.equal(reply.status, 200, username + ": " + JSON.stringify(reply.json));
    return String(reply.headers["set-cookie"] ?? "").split(";")[0]!;
  };
  cookies.admin = await login("admin");
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const body of [
    { username: "zlead", name: "Zed Lead", password: PASSWORD },
    { username: "zset", name: "Zed Settings", password: PASSWORD },
    { username: "zexec", name: "Zed Executor", password: PASSWORD },
    { username: "zview", name: "Zed Viewer", password: PASSWORD },
    { username: "zout", name: "Zed Outsider", password: PASSWORD },
    { username: "zclient", password: PASSWORD, kind: "external", expiresAt: week },
  ]) assert.equal((await hosted.call("POST", "/users", { cookie: cookies.admin, json: body })).status, 201, body.username);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  for (const username of ["zlead", "zset", "zexec", "zview", "zout", "zclient"]) cookies[username] = await login(username);
});

after(async () => {
  await local.close();
  await hosted.close();
  await rm(base, { recursive: true, force: true });
});

// ---------- B1, B2, B3, B4, B5: the target ----------

test("B1, B18: a project with no target reads target null, no rows, five zero counts and the whole catalogue, in local mode without an account and in hosted mode; the project itself is unchanged", async () => {
  for (const mode of await modes()) {
    const reply = await read(mode);
    assert.equal(reply.status, 200, mode.name);
    assert.deepEqual(reply.json.target, null, mode.name);
    assert.deepEqual([reply.json.rows, reply.json.counts, reply.json.statement], [[], FIVE, A11Y_STATEMENT], mode.name);
    assert.deepEqual(reply.json.targets, A11Y_TARGETS.map((item) => ({ id: item.id, name: item.name, version: item.version, criteria: item.criteria.length })), mode.name + ": every catalogue target, in order, with its row count");
    assert.deepEqual(ids, [T21, T22, EN3, EN4]);
    // B18: nothing else about a project changes: no new field on the project, no target stored.
    const project = (await mode.inst.call("GET", `/projects/${mode.project}`, withCookie(mode))).json;
    assert.ok(!Object.keys(project).some((key) => /a11y|accessib/i.test(key)), mode.name + ": the Project JSON keeps its shape: " + Object.keys(project).join());
    assert.equal(storedTarget(mode), null, mode.name);
  }
});

test("B18: a stored target id the catalogue does not know reads as no target; a null column reads as no target; a save then answers 409 target-not-set", async () => {
  for (const mode of await modes()) {
    mode.inst.db.prepare("UPDATE projects SET a11y_target = 'wcag-9.9-aaa' WHERE id = ?").run(mode.project);
    const reply = await read(mode);
    assert.deepEqual([reply.status, reply.json.target, reply.json.rows], [200, null, []], mode.name);
    assert.deepEqual(code(await record(mode, C1, "supports")), [409, "target-not-set", undefined], mode.name);
    assert.equal(resultRows(mode), 0);
  }
});

test("B2: pinning each catalogue target lists every criterion of it, all not evaluated, with the target's name, version and attribution; the audit log gets a11y.target with project and target, once per change", async () => {
  for (const mode of await modes()) {
    for (const item of A11Y_TARGETS) {
      const reply = await pin(mode, item.id);
      assert.equal(reply.status, 200, `${mode.name} ${item.id}: ${JSON.stringify(reply.json)}`);
      assert.deepEqual(reply.json.target, { id: item.id, name: item.name, version: item.version, attribution: item.attribution });
      assert.deepEqual(reply.json.rows.map((row: Json) => [row.criterion, row.level, row.title]), item.criteria.map((row) => [row.criterion, row.level, row.title]), `${mode.name} ${item.id}: every criterion in catalogue order`);
      assert.ok(reply.json.rows.every((row: Json) => row.value === "not evaluated" && row.note === "" && row.by === null && row.at === null && row.evidence === 0), `${mode.name} ${item.id}: all not evaluated`);
      assert.deepEqual(reply.json.counts, { ...FIVE, "not evaluated": item.criteria.length });
      assert.deepEqual((await read(mode)).json, reply.json, "GET equals the pin answer");
      assert.equal(storedTarget(mode), item.id);
    }
    const rows = auditRows(mode.inst.db, "a11y.target", mode.project);
    assert.deepEqual(rows.map((row) => JSON.parse(row.detail!)), A11Y_TARGETS.map((item) => ({ projectId: mode.project, target: item.id })), mode.name + ": one entry per change, project and target only");
    // Pinning the target that is pinned answers 200 and writes nothing.
    assert.equal((await pin(mode, EN4)).status, 200);
    assert.equal(auditRows(mode.inst.db, "a11y.target", mode.project).length, 4, mode.name + ": no entry for a repeat");
    if (mode.name !== "local") assert.equal(rows[0]!.actor_name, "zlead", "the account is the actor");
  }
});

test("B3: a target outside the catalogue, a missing one or a wrong type answers 400 invalid with field target; nothing is stored and nothing audited", async () => {
  for (const mode of await modes()) {
    assert.equal((await pin(mode, T22)).status, 200);
    const audited = auditRows(mode.inst.db, "a11y.target", mode.project).length;
    for (const bad of ["wcag-9.9-aa", "WCAG-2.2-AA", " wcag-2.2-aa", "wcag-2.2-aa ", "", "en-301-549-9.9.9", 5, null, true, {}, ["wcag-2.2-aa"]]) assert.deepEqual(code(await pin(mode, bad)), [400, "invalid", "target"], `${mode.name}: ${JSON.stringify(bad)}`);
    assert.deepEqual(code(await mode.inst.call("PUT", path(mode, "/target"), { ...(mode.cookie ? { cookie: mode.cookie } : {}), json: {} })), [400, "invalid", "target"], mode.name + ": missing");
    assert.equal(storedTarget(mode), T22, mode.name + ": the pinned target is unchanged");
    assert.equal(auditRows(mode.inst.db, "a11y.target", mode.project).length, audited);
    const fresh = (await modes())[mode.name === "local" ? 0 : 1]!;
    assert.deepEqual(code(await pin(fresh, "wcag-9.9-aa")), [400, "invalid", "target"]);
    assert.equal(storedTarget(fresh), null, "nothing stored on a project that had no target");
  }
});

test("B4: pinning needs settings.manage: a lead may; a viewer, a role without it and an external account get 403; a non-member gets 404; nothing is stored", async () => {
  const mode = await hostedMode();
  for (const user of ["zview", "zexec", "zclient"]) assert.deepEqual(code(await pin(mode, T22, cookies[user])), [403, "forbidden", undefined], user);
  assert.equal((await pin(mode, T22, cookies.zout)).status, 404, "a non-member");
  assert.equal((await mode.inst.call("PUT", `/projects/00000000-0000-4000-8000-000000000000/accessibility/target`, { cookie: cookies.zlead, json: { target: T22 } })).status, 404, "an unknown project");
  assert.equal(storedTarget(mode), null);
  assert.equal(auditRows(mode.inst.db, "a11y.target", mode.project).length, 0);
  assert.equal((await pin(mode, T22, cookies.zset)).status, 200, "settings.manage alone is enough");
  assert.equal((await pin(mode, T21, cookies.zlead)).status, 200);
  // The hosted server demands a session.
  assert.equal((await mode.inst.call("PUT", path(mode, "/target"), { cookie: "", json: { target: T22 } })).status, 401);
});

test("B5: results recorded for one target stay stored and are not shown after a re-pin; the new target starts all not evaluated; pinning the first again shows them", async () => {
  for (const mode of await modes()) {
    assert.equal((await pin(mode, T22)).status, 200);
    assert.equal((await record(mode, C1, "partially supports", "Seen on one page")).status, 201);
    assert.equal((await record(mode, C2, "supports")).status, 201);
    assert.equal((await attach(mode, "first.png")).status, 201);
    assert.equal(resultRows(mode), 2);
    const other = await pin(mode, T21);
    assert.equal(other.status, 200);
    assert.ok(other.json.rows.every((row: Json) => row.value === "not evaluated" && row.by === null && row.evidence === 0), mode.name + ": the new target starts empty");
    assert.deepEqual(other.json.counts, { ...FIVE, "not evaluated": 50 });
    assert.equal(resultRows(mode), 2, mode.name + ": the records of the first target stay stored");
    assert.equal(evidenceRows(mode), 1);
    assert.equal((await files(mode)).length, 1, "and the file stays on disk");
    assert.deepEqual((await detail(mode, C1)).json.evidence, [], "the old target's evidence is not shown");
    assert.deepEqual((await detail(mode, C1)).json.history, [], "nor its history");
    const back = await pin(mode, T22);
    const row = back.json.rows.find((item: Json) => item.criterion === C1);
    assert.deepEqual([row.value, row.note, row.evidence], ["partially supports", "Seen on one page", 1], mode.name + ": pinning the first again shows them");
    assert.deepEqual(back.json.counts, { ...FIVE, "partially supports": 1, supports: 1, "not evaluated": 53 });
  }
});

// ---------- B6, B7, B8, B9, B10: results ----------

test("B6: saving partially supports with a note answers 201 with the new record, and the matrix row shows value, note, who and when", async () => {
  for (const mode of await modes()) {
    await pin(mode, T22);
    const reply = await record(mode, C1, "partially supports", "Seen on the checkout page");
    assert.equal(reply.status, 201, mode.name + JSON.stringify(reply.json));
    assert.deepEqual(Object.keys(reply.json).sort(), ["at", "by", "criterion", "note", "value"]);
    assert.deepEqual([reply.json.criterion, reply.json.value, reply.json.note], [C1, "partially supports", "Seen on the checkout page"]);
    assert.match(reply.json.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
    const row = (await read(mode)).json.rows.find((item: Json) => item.criterion === C1);
    assert.deepEqual([row.value, row.note, row.by, row.at], ["partially supports", "Seen on the checkout page", reply.json.by, reply.json.at], mode.name);
    assert.notEqual(row.by, null, "who: a string, which may be empty for an unnamed local tester");
    if (mode.name !== "local") assert.equal(row.by, "zlead");
    const stored = mode.inst.db.prepare("SELECT actor_kind, actor_name FROM a11y_results WHERE project_id = ?").get(mode.project) as Record<string, string>;
    assert.equal(stored.actor_name, row.by);
    assert.equal(stored.actor_kind, mode.name === "local" ? "local" : "account");
    assert.deepEqual((await read(mode)).json.counts, { ...FIVE, "partially supports": 1, "not evaluated": 54 });
  }
});

test("B7: two saves of one criterion: the latest is current, both stay in the criterion's history newest first, and no record is overwritten", async () => {
  for (const mode of await modes()) {
    await pin(mode, T22);
    const first = await record(mode, C1, "does not support", "No keyboard focus");
    const second = await record(mode, C1, "supports", "Fixed in the last release");
    assert.deepEqual([first.status, second.status], [201, 201]);
    const row = (await read(mode)).json.rows.find((item: Json) => item.criterion === C1);
    assert.deepEqual([row.value, row.note], ["supports", "Fixed in the last release"], mode.name + ": the latest is current");
    const history = (await detail(mode, C1)).json.history;
    assert.deepEqual(history.map((item: Json) => [item.value, item.note]), [["supports", "Fixed in the last release"], ["does not support", "No keyboard focus"]], mode.name + ": newest first");
    assert.deepEqual(history.map((item: Json) => item.at), [second.json.at, first.json.at]);
    assert.ok(history.every((item: Json) => typeof item.by === "string"), "every record has its recorder");
    assert.equal(resultRows(mode), 2, "two rows stored");
    // Saving the same value again is a new record, not a no-op.
    assert.equal((await record(mode, C1, "supports", "Fixed in the last release")).status, 201);
    assert.equal(resultRows(mode), 3);
    assert.equal((await detail(mode, C1)).json.history.length, 3);
    // The matrix counts only the current value of a criterion.
    assert.deepEqual((await read(mode)).json.counts, { ...FIVE, supports: 1, "not evaluated": 54 });
    assert.throws(() => mode.inst.db.prepare("UPDATE a11y_results SET value = 'does not support'").run(), /append-only/, "the table refuses an update");
  }
});

test("B8: partially supports or does not support with an empty or blank note answers 400 note-required; a note over 2,000 characters, a value outside the five and a bad note answer 400 invalid; nothing is stored", async () => {
  for (const mode of await modes()) {
    await pin(mode, T22);
    for (const value of ["partially supports", "does not support"])
      for (const note of ["", "   ", "\n\t \r\n", undefined]) assert.deepEqual(code(await save(mode, { target: T22, criterion: C1, value, ...(note === undefined ? {} : { note }) })), [400, "note-required", "note"], `${mode.name}: ${value} with ${JSON.stringify(note)}`);
    assert.equal(resultRows(mode), 0);
    // The boundary: 2,000 characters are kept, 2,001 are refused; CRLF counts as one character and the ends are trimmed.
    assert.equal((await record(mode, C1, "supports", "x".repeat(2000))).status, 201, mode.name + ": 2,000");
    assert.deepEqual(code(await record(mode, C1, "supports", "x".repeat(2001))), [400, "invalid", "note"], mode.name + ": 2,001");
    assert.equal((await record(mode, C1, "supports", "a".repeat(999) + "\r\n" + "a".repeat(1000))).status, 201, "2,000 after CRLF normalising (2,001 raw)");
    assert.deepEqual(code(await record(mode, C1, "supports", ("a".repeat(999) + "\r\n").repeat(2) + "a")), [400, "invalid", "note"], "2,001 after CRLF normalising");
    assert.equal((await record(mode, C1, "supports", "  " + "y".repeat(2000) + "  ")).status, 201, "trimmed before counting");
    assert.equal((await record(mode, C1, "supports", "line one\nline two\twith a tab")).status, 201, "line breaks and tabs are allowed");
    for (const bad of ["bell\u0007here", "nul\u0000here", "esc\u001bhere", 5, true, {}, ["x"]]) assert.deepEqual(code(await record(mode, C1, "supports", bad as string)), [400, "invalid", "note"], `${mode.name}: note ${JSON.stringify(bad)}`);
    const kept = resultRows(mode);
    for (const value of ["Supports", "supports ", "SUPPORTS", "partial", "maybe", "", 5, null, undefined]) assert.deepEqual(code(await save(mode, { target: T22, criterion: C1, ...(value === undefined ? {} : { value }) })), [400, "invalid", "value"], `${mode.name}: value ${JSON.stringify(value)}`);
    assert.equal(resultRows(mode), kept, mode.name + ": nothing stored by any refusal");
    // Every one of the five is accepted; the two that need no note take an empty one.
    for (const value of VALUES) assert.equal((await record(mode, C2, value, value === "supports" || value === "not applicable" || value === "not evaluated" ? "" : "Needs a note")).status, 201, `${mode.name}: ${value}`);
    assert.equal(resultRows(mode), kept + 5);
  }
});

test("B9: a criterion that is not in the pinned target answers 400 invalid with field criterion; it is accepted once its target is pinned; nothing is stored", async () => {
  for (const mode of await modes()) {
    await pin(mode, T21);
    for (const bad of ["9.9.9", "", " " + C1, C1 + " ", "1.1", "1.1.1.1", 111, null, undefined]) {
      const body = { target: T21, value: "supports", ...(bad === undefined ? {} : { criterion: bad }) };
      assert.deepEqual(code(await save(mode, body)), [400, "invalid", "criterion"], `${mode.name}: ${JSON.stringify(bad)}`);
    }
    assert.deepEqual(code(await save(mode, { target: T21, criterion: ONLY_22, value: "supports" })), [400, "invalid", "criterion"], `${mode.name}: ${ONLY_22} is only in 2.2`);
    assert.equal(resultRows(mode), 0);
    assert.equal((await save(mode, { target: T21, criterion: ONLY_21, value: "supports" })).status, 201, `${ONLY_21} is in 2.1`);
    await pin(mode, T22);
    assert.equal((await record(mode, ONLY_22, "supports")).status, 201, `${mode.name}: accepted under 2.2`);
    assert.deepEqual(code(await record(mode, ONLY_21, "supports")), [400, "invalid", "criterion"], `${ONLY_21} is not in 2.2`);
    // The European targets number their criteria with the clause.
    await pin(mode, EN4);
    assert.deepEqual(code(await record(mode, C1, "supports", "", EN4)), [400, "invalid", "criterion"], "the bare WCAG number is not a clause number");
    assert.equal((await record(mode, "9." + C1, "supports", "", EN4)).status, 201);
  }
});

test("B10: saving a result or evidence needs manual.execute: a viewer, a role without it and an external account get 403; a non-member gets 404; nothing is stored; the matrix stays readable to an internal viewer", async () => {
  const mode = await hostedMode();
  assert.equal((await pin(mode, T22, cookies.zlead)).status, 200);
  for (const user of ["zview", "zset", "zclient"]) {
    assert.deepEqual(code(await record({ ...mode, cookie: cookies[user] }, C1, "supports")), [403, "forbidden", undefined], user + " result");
    assert.deepEqual(code(await upload(mode, { target: T22, criterion: C1, name: "a.png" }, PNG(), {}, cookies[user])), [403, "forbidden", undefined], user + " evidence");
  }
  assert.equal((await record({ ...mode, cookie: cookies.zout }, C1, "supports")).status, 404, "a non-member");
  assert.equal((await upload(mode, { target: T22, criterion: C1, name: "a.png" }, PNG(), {}, cookies.zout)).status, 404, "a non-member");
  assert.deepEqual([resultRows(mode), evidenceRows(mode), (await files(mode)).length], [0, 0, 0]);
  assert.equal((await record({ ...mode, cookie: cookies.zexec }, C1, "supports")).status, 201, "manual.execute alone is enough");
  assert.equal((await upload(mode, { target: T22, criterion: C1, name: "a.png" }, PNG(), {}, cookies.zexec)).status, 201);
  // Internal members read, whatever they may write.
  for (const user of ["zview", "zset", "zexec", "zlead"]) assert.equal((await read(mode, "", cookies[user])).status, 200, user + " reads the matrix");
});

// ---------- B11, B12, B13, B14, B15: evidence ----------

test("B11: a 1 MB PNG attached to a criterion is listed with name, size and date, counts on the matrix row, and is served inline with nosniff; the stored name is cleaned and the file sits under the project's folder named by id", async () => {
  for (const mode of await modes()) {
    await pin(mode, T22);
    const png = PNG(1_000_000);
    const reply = await attach(mode, "../../etc/shot one.png", png);
    assert.equal(reply.status, 201, mode.name + reply.body.toString().slice(0, 200));
    assert.deepEqual(Object.keys(reply.json).sort(), ["createdAt", "createdBy", "id", "name", "size", "type"], "the stored path never leaves the server");
    assert.deepEqual([reply.json.name, reply.json.type, reply.json.size], ["shot one.png", "image/png", 1_000_000], "cleaned name, sniffed type, size");
    assert.match(reply.json.createdAt, /^\d{4}-\d{2}-\d{2}T/);
    const listed = (await detail(mode, C1)).json;
    assert.deepEqual(listed.evidence, [reply.json], mode.name + ": listed with name, size and date");
    assert.equal((await read(mode)).json.rows.find((row: Json) => row.criterion === C1).evidence, 1, "counted on the row");
    assert.deepEqual((await files(mode)), [`${reply.json.id}.png`], "named by id, with the sniffed extension, under evidence/a11y/<project>");
    const served = await read(mode, `/evidence/${reply.json.id}`);
    assert.equal(served.status, 200);
    assert.ok(served.body.equals(png), "the bytes");
    assert.equal(served.headers["content-type"], "image/png");
    assert.match(String(served.headers["content-disposition"]), /^inline/);
    assert.equal(served.headers["x-content-type-options"], "nosniff");
    const rows = auditRows(mode.inst.db, "a11y.evidence", mode.project);
    assert.deepEqual(rows.map((row) => JSON.parse(row.detail!)), [{ projectId: mode.project, target: T22, criterion: C1, name: "shot one.png", size: 1_000_000 }], mode.name + ": audit holds metadata only");
    const dropped = await attach(mode, "a\u0000b\u0007c\n.png");
    assert.equal(dropped.json.name, "abc.png", "control characters are removed");
    assert.equal([...(await attach(mode, "n".repeat(130) + ".png")).json.name].length, 120, "at most 120 characters");
    assert.equal((await attach(mode, "///")).json.name, "file", "nothing left: a plain name");
    const uploaded = (await files(mode)).every((file) => /^[0-9a-f-]{36}\.png$/.test(file));
    assert.ok(uploaded, "no name reaches the disk");
  }
});

test("B11: every allowed type is stored with its sniffed type; images are served inline and PDF and text as an attachment; text needs a .txt or .log name", async () => {
  for (const mode of await modes()) {
    await pin(mode, T22);
    const cases: Array<[string, Buffer, string, boolean]> = [
      ["a.jpg", JPEG(), "image/jpeg", true],
      ["a.gif", GIF(), "image/gif", true],
      ["a.webp", WEBP(), "image/webp", true],
      ["a.pdf", PDF(), "application/pdf", false],
      ["notes.txt", Buffer.from("plain notes, ünïcode ok\n"), "text/plain; charset=utf-8", false],
      ["out.log", Buffer.from("line 1\nline 2\n"), "text/plain; charset=utf-8", false],
    ];
    for (const [name, body, type, inline] of cases) {
      const reply = await attach(mode, name, body);
      assert.equal(reply.status, 201, `${mode.name} ${name}: ${reply.body.toString().slice(0, 200)}`);
      assert.equal(reply.json.type, type, name);
      const served = await read(mode, `/evidence/${reply.json.id}`);
      assert.deepEqual([served.status, served.headers["content-type"], /^inline/.test(String(served.headers["content-disposition"])), served.headers["x-content-type-options"]], [200, type, inline, "nosniff"], `${mode.name} ${name}`);
      assert.ok(served.body.equals(body), name + " bytes");
    }
    assert.deepEqual(code(await attach(mode, "notes.md", Buffer.from("plain text under another name"))), [415, "unsupported-type", undefined], "text with another name");
    assert.equal(evidenceRows(mode), cases.length);
  }
});

test("B12: an executable renamed x.png, a zip, an HTML page, a video and text with a NUL answer 415 unsupported-type; an empty file answers 400 empty-file; nothing is stored", async () => {
  for (const mode of await modes()) {
    await pin(mode, T22);
    const refused: Array<[string, Buffer]> = [
      ["x.png", EXE()],
      ["x.zip", bytes([0x50, 0x4b, 0x03, 0x04])],
      ["x.html", Buffer.from("<script>1</script>")],
      ["x.txt", Buffer.from("a\u0000b")],
      ["x.webm", bytes([0x1a, 0x45, 0xdf, 0xa3])],
      ["x.png", Buffer.from("not an image at all")],
      ["x", Buffer.from("no name, no magic bytes")],
    ];
    for (const [name, body] of refused) assert.deepEqual(code(await attach(mode, name, body)), [415, "unsupported-type", undefined], `${mode.name} ${name}`);
    assert.deepEqual(code(await attach(mode, "x.png", Buffer.alloc(0))), [400, "empty-file", "file"], mode.name + ": empty");
    assert.deepEqual([evidenceRows(mode), (await files(mode)).length], [0, 0], mode.name + ": no row, no file");
    assert.equal(auditRows(mode.inst.db, "a11y.evidence", mode.project).length, 0, "no audit entry");
  }
});

test("B13: a file of exactly 10 MiB is stored; one byte more answers 413 body-too-large, announced or streamed; the 21st file of a criterion answers 400 too-many-files and a neighbour criterion still takes one", async () => {
  for (const mode of await modes()) {
    await pin(mode, T22);
    const exact = PNG(10 * MiB);
    assert.equal((await attach(mode, "exact.png", exact)).status, 201, mode.name + ": exactly 10 MiB");
    const over = PNG(10 * MiB + 1);
    for (const chunked of [false, true]) {
      const reply = await tolerant(upload(mode, { target: T22, criterion: C1, name: "over.png" }, over, { chunked }));
      // The server may answer before it has read the whole body; a reset after the answer is the same refusal.
      if (reply instanceof Error) assert.match(String((reply as NodeJS.ErrnoException).code), /ECONNRESET|EPIPE/);
      else assert.deepEqual(code(reply), [413, "body-too-large", undefined], `${mode.name} ${chunked ? "streamed" : "announced"}`);
    }
    assert.deepEqual([evidenceRows(mode), (await files(mode)).length], [1, 1], mode.name + ": the large one was not stored");
  }
  for (const mode of await modes()) {
    await pin(mode, T22);
    seed(mode, 19);
    assert.equal((await attach(mode, "twentieth.png")).status, 201, mode.name + ": the 20th is accepted");
    assert.deepEqual(code(await attach(mode, "twenty-first.png")), [400, "too-many-files", "file"], mode.name + ": the 21st");
    assert.equal(evidenceRows(mode), 20);
    assert.equal((await files(mode)).length, 1, "the refused file is not on disk");
    assert.equal((await attach(mode, "other.png", PNG(), C2)).status, 201, "another criterion has its own count of 20");
    // The count is per target: the same criterion under another pinned target starts at zero.
    await pin(mode, T21);
    assert.equal((await attach(mode, "other-target.png", PNG(), C1, T21)).status, 201, mode.name + ": another target");
  }
});

test("B14: deleting a file answers 204; it is gone from the list and from disk, and the audit log gets project, target, criterion, name and size, never content; a second delete is 404", async () => {
  for (const mode of await modes()) {
    await pin(mode, T22);
    const reply = await attach(mode, "gone.png", PNG(321));
    const keep = await attach(mode, "keep.png");
    assert.equal((await files(mode)).length, 2);
    const removed = await mode.inst.call("DELETE", path(mode, `/evidence/${reply.json.id}`), withCookie(mode));
    assert.equal(removed.status, 204, mode.name);
    assert.deepEqual((await detail(mode, C1)).json.evidence.map((item: Json) => item.name), ["keep.png"], mode.name + ": gone from the list");
    assert.deepEqual(await files(mode), [`${keep.json.id}.png`], mode.name + ": gone from disk");
    assert.equal((await read(mode)).json.rows.find((row: Json) => row.criterion === C1).evidence, 1);
    assert.equal((await read(mode, `/evidence/${reply.json.id}`)).status, 404, "the file is no longer served");
    const rows = auditRows(mode.inst.db, "a11y.evidence-delete", mode.project);
    assert.deepEqual(rows.map((row) => JSON.parse(row.detail!)), [{ projectId: mode.project, target: T22, criterion: C1, name: "gone.png", size: 321 }], mode.name + ": metadata only");
    assert.equal((await mode.inst.call("DELETE", path(mode, `/evidence/${reply.json.id}`), withCookie(mode))).status, 404, "again");
    assert.equal((await mode.inst.call("DELETE", path(mode, `/evidence/00000000-0000-4000-8000-000000000000`), withCookie(mode))).status, 404, "no such id");
    assert.equal(evidenceRows(mode), 1);
  }
});

test("B14, B15: deleting needs manual.execute (viewer, other roles and external accounts get 403, a non-member 404); reading is for internal members only (an external account gets 403 on the matrix, the detail and the file, a non-member 404)", async () => {
  const mode = await hostedMode();
  await pin(mode, T22);
  const shown = (await attach(mode, "shown.png")).json;
  const png = PNG();
  for (const user of ["zview", "zset", "zclient"]) assert.deepEqual(code(await mode.inst.call("DELETE", path(mode, `/evidence/${shown.id}`), { cookie: cookies[user] })), [403, "forbidden", undefined], user + " delete");
  assert.equal((await mode.inst.call("DELETE", path(mode, `/evidence/${shown.id}`), { cookie: cookies.zout })).status, 404, "a non-member");
  assert.equal(evidenceRows(mode), 1);
  assert.equal((await files(mode)).length, 1, "the file is still on disk");
  // B15: internal members read the file; external accounts and non-members do not.
  for (const user of ["zlead", "zview", "zset", "zexec"]) {
    const served = await read(mode, `/evidence/${shown.id}`, cookies[user]);
    assert.equal(served.status, 200, user);
    assert.ok(served.body.equals(png));
  }
  for (const rest of ["", "/detail" + query({ criterion: C1 }), `/evidence/${shown.id}`]) {
    assert.deepEqual(code(await read(mode, rest, cookies.zclient)), [403, "forbidden", undefined], "external " + (rest || "matrix"));
    assert.equal((await read(mode, rest, cookies.zout)).status, 404, "non-member " + (rest || "matrix"));
    assert.equal((await read(mode, rest, "")).status, 401, "no session " + (rest || "matrix"));
  }
  assert.equal((await read(mode, "/evidence/00000000-0000-4000-8000-000000000000")).status, 404, "unknown id");
  assert.equal((await mode.inst.call("DELETE", path(mode, `/evidence/${shown.id}`), { cookie: cookies.zexec })).status, 204, "manual.execute alone may delete");
});

test("B15: an evidence id of project B read or deleted through project A's path answers 404 and leaves the row and the file", async () => {
  const a = await hostedMode();
  const b = await hostedMode();
  await pin(a, T22);
  await pin(b, T22);
  const inB = (await attach(b, "belongs-to-b.png", PNG(111))).json;
  // zlead leads both projects, so the access rule passes and only the handler's own project check can refuse.
  const through = (method: string, id: string) => a.inst.call(method, `/projects/${a.project}/accessibility/evidence/${id}`, { cookie: cookies.zlead });
  assert.equal((await through("GET", inB.id)).status, 404, "read through A");
  assert.equal((await through("DELETE", inB.id)).status, 404, "delete through A");
  assert.equal(evidenceRows(b), 1, "B keeps its row");
  assert.deepEqual(await files(b), [`${inB.id}.png`], "and its file");
  assert.deepEqual(await files(a), [], "A holds no file");
  assert.equal(auditRows(b.inst.db, "a11y.evidence-delete", b.project).length + auditRows(a.inst.db, "a11y.evidence-delete", a.project).length, 0, "no audit entry for a refused delete");
  assert.equal((await b.inst.call("GET", path(b, `/evidence/${inB.id}`), { cookie: cookies.zlead })).status, 200, "B's own path still serves it");
  // The same holds for a row that points at a file of another project's folder: never served.
  const mine = (await attach(a, "belongs-to-a.png")).json;
  assert.equal((await b.inst.call("GET", path(b, `/evidence/${mine.id}`), { cookie: cookies.zlead })).status, 404, "A's file through B");
});

// ---------- B21, B22, B23, B24, B25, B26: the report ----------

test("B24: with no target the report answers 409 target-not-set (an unknown format is checked first); the detail, a save and an upload answer it too; nothing is audited", async () => {
  for (const mode of await modes()) {
    for (const format of ["html", "pdf", "docx"]) assert.deepEqual(code(await report(mode, format)), [409, "target-not-set", undefined], `${mode.name} ${format}`);
    assert.deepEqual(code(await report(mode, "xlsx")), [400, "format-invalid", "format"], "the format is checked first");
    assert.deepEqual(code(await detail(mode, C1)), [409, "target-not-set", undefined], mode.name + " detail");
    assert.deepEqual(code(await record(mode, C1, "supports")), [409, "target-not-set", undefined]);
    assert.deepEqual(code(await attach(mode, "a.png", EXE())), [409, "target-not-set", undefined], "before the file is looked at");
    assert.deepEqual([resultRows(mode), evidenceRows(mode), auditRows(mode.inst.db, "a11y.report", mode.project).length], [0, 0, 0]);
  }
});

test("B21, B26: html, pdf and docx each answer 200 with their content type and an attachment name with the target and the date; any other format answers 400 format-invalid; the audit log gets a11y.report with project, target and format only, once per success", async () => {
  const browser = await findBrowser();
  for (const mode of await modes()) {
    await pin(mode, T22);
    await record(mode, C1, "supports");
    const html = await report(mode, "html");
    assert.deepEqual([html.status, html.headers["content-type"]], [200, "text/html; charset=utf-8"], mode.name);
    assert.match(String(html.headers["content-disposition"]), /^attachment; filename="[^"]*-accessibility-wcag-2\.2-aa-\d{4}-\d{2}-\d{2}\.html"$/);
    assert.match(html.body.toString("utf8"), /^<!doctype html>/i);
    assert.doesNotMatch(html.body.toString("utf8"), /<script/i);
    const docx = await report(mode, "docx");
    assert.deepEqual([docx.status, docx.headers["content-type"]], [200, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"]);
    assert.match(String(docx.headers["content-disposition"]), /^attachment; filename="[^"]*-accessibility-wcag-2\.2-aa-\d{4}-\d{2}-\d{2}\.docx"$/);
    assert.equal(docx.body.subarray(0, 2).toString(), "PK");
    const pdf = await report(mode, "pdf");
    if (browser) {
      assert.deepEqual([pdf.status, pdf.headers["content-type"]], [200, "application/pdf"], pdf.body.toString("utf8").slice(0, 200));
      assert.equal(pdf.body.subarray(0, 5).toString(), "%PDF-");
      assert.match(String(pdf.headers["content-disposition"]), /\.pdf"$/);
    } else assert.deepEqual([pdf.status, pdf.json.error], [503, "pdf-browser-missing"]);
    const before = auditRows(mode.inst.db, "a11y.report", mode.project).length;
    assert.equal(before, browser ? 3 : 2, mode.name + ": one entry per success");
    const formats = auditRows(mode.inst.db, "a11y.report", mode.project).map((row) => JSON.parse(row.detail!));
    assert.deepEqual(formats, ["html", "docx", ...(browser ? ["pdf"] : [])].map((format) => ({ projectId: mode.project, target: T22, format })), "project, target and format only");
    for (const bad of [undefined, "", "xlsx", "HTML", "md", "html,pdf", "docx "]) assert.deepEqual(code(await report(mode, bad)), [400, "format-invalid", "format"], `${mode.name}: ${JSON.stringify(bad)}`);
    assert.equal(auditRows(mode.inst.db, "a11y.report", mode.project).length, before, mode.name + ": no entry for an error");
    if (mode.name !== "local") assert.equal(auditRows(mode.inst.db, "a11y.report", mode.project)[0]!.actor_name, "zlead");
  }
});

test("B20: the HTML and DOCX the server returns hold the project, target name and version, a count per value, the statement, and one row per criterion with value, note, recorder, time and evidence file names", async () => {
  for (const mode of await modes()) {
    await pin(mode, T22);
    await record(mode, C1, "partially supports", "Seen on the checkout page");
    await attach(mode, "checkout-evidence.png", PNG(), C1);
    const name = (await mode.inst.call("GET", `/projects/${mode.project}`, withCookie(mode))).json.name as string;
    const by = (await read(mode)).json.rows.find((row: Json) => row.criterion === C1).by as string;
    for (const format of ["html", "docx"] as const) {
      const text = await reportText(mode, format);
      // The Word file carries the project name in its page footer, not in the body.
      if (format === "docx") assert.ok(unzip((await report(mode, "docx")).body, "word/footer1.xml").includes(name), `${mode.name}: the project name in the Word footer`);
      for (const part of [...(format === "html" ? [name] : []), "WCAG 2.2 level AA", "2.2", A11Y_STATEMENT, "Seen on the checkout page", "checkout-evidence.png", "Partially supports", "Not evaluated", ...(by ? [by] : []), target(T22).criteria[1]!.title, target(T22).attribution])
        assert.ok(text.replace(/\s+/g, " ").includes(part.replace(/\s+/g, " ")), `${mode.name} ${format}: ${part}`);
      assert.equal(text.replace(/\s+/g, " ").split(A11Y_STATEMENT).length - 1, 1, `${mode.name} ${format}: the statement once`);
      assert.equal(target(T22).criteria.filter((row) => text.includes(row.title)).length, 55, `${mode.name} ${format}: a row per criterion`);
    }
  }
});

// The two exemptions of the word scan (EM decision, TB-080b): the fixed statement and the official criterion titles, which quote the standard.
// Longest first, so a short title never cuts a longer one that contains it. The five-word scan has the two exemptions only (the statement and
// the official titles); the verdict scan also ignores the phrase "W3C Recommendation", the document status in the credit line.
const OFFICIAL_TITLES = [...new Set(A11Y_TARGETS.flatMap((item) => item.criteria.map((row) => row.title)))].sort((a, b) => b.length - a.length);
const elseText = (text: string) => OFFICIAL_TITLES.reduce((rest, title) => rest.replaceAll(title, " "), text.replace(A11Y_STATEMENT, " "));
const noStatus = (text: string) => text.replaceAll("W3C Recommendation", " ");

test("B22: with the statement and the official criterion titles removed, none of the five words occurs in the HTML or the DOCX of a report built from each catalogue target, and no verdict, recommendation or score line exists", async () => {
  for (const mode of await modes()) {
    for (const id of ids) {
      await pin(mode, id);
      await record(mode, id.startsWith("en") ? "9." + C1 : C1, "supports", "", id);
      for (const format of ["html", "docx"] as const) {
        const whole = await reportText(mode, format);
        const text = elseText(whole);
        const hits = [...text.matchAll(new RegExp(FORBIDDEN, "gi"))].map((match) => text.slice(Math.max(0, match.index! - 40), match.index! + 40).replace(/\s+/g, " "));
        assert.deepEqual(hits, [], `${mode.name} ${id} ${format}: a listed word outside the statement and the official titles`);
        for (const line of noStatus(text).split(/\n| {2,}/)) assert.doesNotMatch(line, /^\s*(verdict|recommendation|overall|score|sign-off)\b/i, `${id} ${format}: ${line}`);
        assert.doesNotMatch(noStatus(text), /\b(verdict|recommendation|overall result|score|conformant)\b|\d\s?%/i, `${mode.name} ${id} ${format}`);
        // Control: the exemptions are used (the statement holds the words; 3.3.4 is in every target).
        assert.match(whole, /\blegal\b/i, `${id} ${format}`);
      }
    }
  }
});

test("B22: a listed word anywhere but the statement and an official title still fails the scan: a note and a file name", async () => {
  const mode = await hostedMode();
  await pin(mode, T22);
  await record(mode, C1, "partially supports", "Certified by the vendor");
  await upload(mode, { target: T22, criterion: C1, name: "compliance-notes.png" }, PNG());
  for (const format of ["html", "docx"] as const) {
    const text = elseText(await reportText(mode, format));
    assert.deepEqual([...text.matchAll(new RegExp(FORBIDDEN, "gi"))].map((match) => match[0].toLowerCase()).sort(), ["certified", "compliance"], format + ": the note and the file name are not filtered, so the scan sees them");
  }
});

test("B23: with 12 criteria never recorded the top of the report says `12 criteria not evaluated` and lists them as Not evaluated; a criterion never recorded is never printed as Supports", async () => {
  for (const mode of await modes()) {
    await pin(mode, T22);
    const text0 = await reportText(mode, "html");
    assert.match(text0, /55 criteria not evaluated/, mode.name + ": all open");
    const all = target(T22).criteria;
    const recorded = all.slice(0, 43);
    const never = all.slice(43);
    assert.equal(never.length, 12);
    for (const row of recorded) assert.equal((await record(mode, row.criterion, "supports")).status, 201);
    const matrix = (await read(mode)).json;
    assert.deepEqual(matrix.counts, { ...FIVE, supports: 43, "not evaluated": 12 });
    for (const format of ["html", "docx"] as const) {
      const text = await reportText(mode, format);
      assert.match(text, /12 criteria not evaluated/, `${mode.name} ${format}`);
      assert.ok(text.indexOf("12 criteria not evaluated") < text.indexOf(A11Y_STATEMENT.slice(0, 30)), "the callout is the top of the summary");
    }
    const html = (await report(mode, "html")).body.toString("utf8");
    const rows = [...html.matchAll(/<tr><td>([^<]*)<\/td><td>(A|AA)<\/td><td>[^<]*<\/td><td>([^<]*)<\/td>/g)].map((match) => [match[1], decode(match[3]!)]);
    assert.equal(rows.length, 55);
    for (const row of never) assert.deepEqual(rows.find((item) => item[0] === row.criterion), [row.criterion, "Not evaluated"], `${mode.name} ${row.criterion}`);
    for (const row of recorded) assert.deepEqual(rows.find((item) => item[0] === row.criterion), [row.criterion, "Supports"], `${mode.name} ${row.criterion}`);
  }
});

test("B25: an external account gets the report with the recorder and every evidence file name withheld, in HTML and DOCX, and still sees the values and the notes; internal members see the names; a non-member gets 404", async () => {
  const mode = await hostedMode();
  await pin(mode, T22);
  const note = "Visible note for the client";
  await record({ ...mode, cookie: cookies.zexec }, C1, "partially supports", note);
  await record(mode, C2, "supports", "", T22);
  const secret = "internal-evidence-name.png";
  await upload(mode, { target: T22, criterion: C1, name: secret }, PNG(), {}, cookies.zexec);
  const recorders = ["zexec", "zlead", "Zed Executor", "Zed Lead"];
  const lead = { html: await reportText(mode, "html", cookies.zlead), docx: await reportText(mode, "docx", cookies.zlead) };
  for (const format of ["html", "docx"] as const) {
    assert.ok(lead[format].includes(secret), format + ": a member sees the file name");
    assert.ok(lead[format].includes("zexec"), format + ": and who recorded");
  }
  assert.equal((await report(mode, "html", cookies.zview)).status, 200, "an internal viewer");
  for (const format of ["html", "docx"] as const) {
    const reply = await report(mode, format, cookies.zclient);
    assert.equal(reply.status, 200, "external " + format);
    const raw = format === "html" ? reply.body.toString("utf8") : unzip(reply.body, "word/document.xml");
    const text = await reportText(mode, format, cookies.zclient);
    assert.ok(!raw.includes(secret) && !text.includes(secret), format + ": no evidence name");
    for (const who of recorders) assert.ok(!raw.includes(who), `${format}: ${who} is withheld`);
    assert.ok(text.includes(note), format + ": member text such as a note goes out");
    assert.ok(text.includes("Partially supports") && text.includes("Supports"), format + ": the values stay");
  }
  assert.equal((await report(mode, "html", cookies.zout)).status, 404, "a non-member");
  assert.equal((await report(mode, "docx", cookies.zout)).status, 404);
  assert.equal((await report(mode, "html", "")).status, 401);
  // The report is the one matrix read an external account has; the audit log records who asked.
  const audited = auditRows(mode.inst.db, "a11y.report", mode.project).filter((row) => row.actor_name === "zclient");
  assert.equal(audited.length, 4, "an external export is audited like any other (two fetches of each format above)");
  assert.ok(audited.every((row) => !JSON.parse(row.detail!).by && !row.detail!.includes(secret)));
});

// ---------- the contract's check orders ----------

test("order of the checks of a save: project, target-not-set, target type, target-changed, criterion, value, note, note-required; the first failure answers and nothing is stored", async () => {
  const mode = await hostedMode();
  const unknown = "00000000-0000-4000-8000-000000000000";
  const bad = { target: 5, criterion: "nope", value: "nope", note: 5 };
  assert.equal((await mode.inst.call("POST", `/projects/${unknown}/accessibility/results`, { cookie: cookies.zlead, json: bad })).status, 404, "project first");
  assert.deepEqual(code(await save(mode, bad)), [409, "target-not-set", undefined], "no target before the body is looked at");
  await pin(mode, T22);
  assert.deepEqual(code(await save(mode, bad)), [400, "invalid", "target"], "target type before the rest");
  assert.deepEqual(code(await save(mode, { ...bad, target: undefined })), [400, "invalid", "target"], "a missing target");
  assert.deepEqual(code(await save(mode, { ...bad, target: T21 })), [409, "target-changed", undefined], "target-changed before criterion");
  assert.deepEqual(code(await save(mode, { ...bad, target: "wcag-9.9-aa" })), [409, "target-changed", undefined], "an unknown target string is not the pinned one");
  assert.deepEqual(code(await save(mode, { ...bad, target: T22 })), [400, "invalid", "criterion"], "criterion before value");
  assert.deepEqual(code(await save(mode, { ...bad, target: T22, criterion: C1 })), [400, "invalid", "value"], "value before note");
  assert.deepEqual(code(await save(mode, { target: T22, criterion: C1, value: "does not support", note: 5 })), [400, "invalid", "note"], "note invalid before note-required");
  assert.deepEqual(code(await save(mode, { target: T22, criterion: C1, value: "does not support", note: "x".repeat(2001) })), [400, "invalid", "note"], "too long before note-required");
  assert.deepEqual(code(await save(mode, { target: T22, criterion: C1, value: "does not support", note: "" })), [400, "note-required", "note"]);
  assert.equal(resultRows(mode), 0, "nothing stored by any of them");
});

test("order of the checks of an upload: project, target-not-set, target parameter, target-changed, criterion, too-many-files, then the content type, the size, an empty body and the type; target-changed after a re-pin", async () => {
  const mode = await hostedMode();
  const unknown = "00000000-0000-4000-8000-000000000000";
  const ok = { target: T22, criterion: C1, name: "a.png" };
  assert.equal((await mode.inst.call("POST", `/projects/${unknown}/accessibility/evidence${query(ok)}`, { cookie: cookies.zlead, body: EXE() })).status, 404, "project first");
  assert.deepEqual(code(await upload(mode, { criterion: "nope" }, EXE(), { type: "text/plain" })), [409, "target-not-set", undefined], "no target before every other check");
  await pin(mode, T22);
  assert.deepEqual(code(await upload(mode, { criterion: "nope" }, EXE(), { type: "text/plain" })), [400, "invalid", "target"], "a missing target parameter first");
  assert.deepEqual(code(await upload(mode, { target: T21, criterion: "nope" }, EXE(), { type: "text/plain" })), [409, "target-changed", undefined], "target-changed before criterion");
  assert.deepEqual(code(await upload(mode, { target: T22, criterion: "nope" }, EXE(), { type: "text/plain" })), [400, "invalid", "criterion"], "criterion before the type");
  assert.deepEqual(code(await upload(mode, { target: T22 }, EXE())), [400, "invalid", "criterion"], "a missing criterion");
  seed(mode, 20);
  assert.deepEqual(code(await upload(mode, ok, EXE(), { type: "text/plain" })), [400, "too-many-files", "file"], "too-many-files before the content type");
  assert.deepEqual(code(await upload(mode, { ...ok, criterion: C2 }, EXE(), { type: "text/plain" })), [415, "binary-required", undefined], "another criterion: the content type");
  const big = PNG(10 * MiB + 1);
  const huge = await tolerant(upload(mode, { ...ok, criterion: C2 }, big, { type: "text/plain" }));
  if (!(huge instanceof Error)) assert.deepEqual(code(huge), [415, "binary-required", undefined], "content type before the size");
  const tooBig = await tolerant(upload(mode, { ...ok, criterion: C2 }, big));
  if (!(tooBig instanceof Error)) assert.deepEqual(code(tooBig), [413, "body-too-large", undefined], "size");
  assert.deepEqual(code(await upload(mode, { ...ok, criterion: C2 }, Buffer.alloc(0))), [400, "empty-file", "file"], "empty before type");
  assert.deepEqual(code(await upload(mode, { ...ok, criterion: C2 }, EXE())), [415, "unsupported-type", undefined]);
  assert.deepEqual([(await files(mode)).length, evidenceRows(mode)], [0, 20], "nothing stored by any of them (20 seeded rows)");
  // A re-pin makes the old target's save and upload fail with target-changed, and store nothing.
  const fresh = await hostedMode();
  await pin(fresh, T22);
  await pin(fresh, T21);
  assert.deepEqual(code(await record(fresh, C1, "supports", "", T22)), [409, "target-changed", undefined], "save after a re-pin");
  assert.deepEqual(code(await attach(fresh, "late.png", PNG(), C1, T22)), [409, "target-changed", undefined], "upload after a re-pin");
  assert.deepEqual([resultRows(fresh), evidenceRows(fresh), (await files(fresh)).length], [0, 0, 0]);
  assert.equal((await record(fresh, C1, "supports", "", T21)).status, 201, "the current target is accepted");
});

test("order of the checks of the detail: project, target-not-set, criterion; it lists the pinned target's history newest first and its evidence oldest first", async () => {
  const mode = await hostedMode();
  assert.deepEqual(code(await read(mode, "/detail")), [409, "target-not-set", undefined]);
  await pin(mode, T22);
  for (const criterion of [undefined, "", "nope", ONLY_21, " " + C1]) assert.deepEqual(code(await read(mode, "/detail" + query({ criterion }))), [400, "invalid", "criterion"], JSON.stringify(criterion));
  assert.equal((await mode.inst.call("GET", `/projects/00000000-0000-4000-8000-000000000000/accessibility/detail${query({ criterion: C1 })}`, { cookie: cookies.zlead })).status, 404);
  const one = (await attach(mode, "first.png")).json;
  const two = (await attach(mode, "second.png")).json;
  const reply = await detail(mode, C1);
  assert.deepEqual(Object.keys(reply.json).sort(), ["criterion", "evidence", "history", "level", "title"]);
  assert.deepEqual([reply.json.criterion, reply.json.level, reply.json.title], [C1, target(T22).criteria[0]!.level, target(T22).criteria[0]!.title]);
  assert.deepEqual(reply.json.evidence.map((item: Json) => item.id), [one.id, two.id], "oldest first");
  assert.deepEqual(reply.json.history, [], "a criterion never recorded has no history");
});

// ---------- B19: deleting a project ----------

test("B19: deleting a project removes its target, results, evidence rows and evidence folder, and keeps another project's evidence", async () => {
  for (const mode of await modes()) {
    const keeper = (await modes())[mode.name === "local" ? 0 : 1]!;
    for (const item of [mode, keeper]) {
      await pin(item, T22);
      await record(item, C1, "supports");
      await attach(item, "doomed.png");
    }
    assert.ok(existsSync(folder(mode)), mode.name + ": the folder exists");
    assert.equal((await mode.inst.call("DELETE", `/projects/${mode.project}`, { cookie: mode.name === "local" ? undefined : cookies.admin })).status, 204, mode.name);
    assert.equal(n(mode.inst.db, "SELECT COUNT(*) AS n FROM a11y_results WHERE project_id = ?", mode.project), 0, "no result rows");
    assert.equal(n(mode.inst.db, "SELECT COUNT(*) AS n FROM a11y_evidence WHERE project_id = ?", mode.project), 0, "no evidence rows");
    assert.equal(existsSync(folder(mode)), false, mode.name + ": the evidence folder is gone");
    assert.deepEqual([resultRows(keeper), evidenceRows(keeper), (await files(keeper)).length], [1, 1, 1], "the other project keeps everything");
    const bytesLeft = await readFile(join(folder(keeper), (await files(keeper))[0]!));
    assert.ok(bytesLeft.equals(PNG()), "and its file is intact");
  }
});

test("B13: two uploads at once with 19 files stored: exactly one is stored (201) and one is refused 400 too-many-files; the files on disk are the rows' files and the refused one leaves none", async () => {
  for (const mode of await modes()) {
    await pin(mode, T22);
    seed(mode, 19);
    const [one, two] = await Promise.all([attach(mode, "race-one.png", PNG(300_000)), attach(mode, "race-two.png", PNG(300_000))]);
    assert.deepEqual([one.status, two.status].sort(), [201, 400], `${mode.name}: ${JSON.stringify([one.json, two.json])}`);
    const refused = one.status === 400 ? one : two;
    assert.deepEqual(code(refused), [400, "too-many-files", "file"], mode.name);
    const stored = one.status === 201 ? one.json : two.json;
    assert.equal(evidenceRows(mode), 20, mode.name + ": the cap holds");
    // The seeded rows have no file; the one real row has its file, and nothing else is on disk.
    assert.deepEqual(await files(mode), [`${stored.id}.png`], mode.name + ": the refused upload's file was removed");
    assert.equal(auditRows(mode.inst.db, "a11y.evidence", mode.project).length, 1, "one audit entry, for the stored file");
  }
});

test("B13: two uploads racing a re-pin: whatever the order, each is stored under the target it named or refused 409 target-changed, and no file stays on disk without its row", async () => {
  const mode = await hostedMode();
  await pin(mode, T22);
  const big = PNG(5 * MiB);
  const [up, repin] = await Promise.all([attach(mode, "late.png", big, C1, T22), pin(mode, T21)]);
  assert.equal(repin.status, 200);
  assert.ok(up.status === 201 || up.status === 409, "upload answered " + up.status);
  if (up.status === 409) assert.deepEqual(code(up), [409, "target-changed", undefined]);
  const rows = (mode.inst.db.prepare("SELECT id, target FROM a11y_evidence WHERE project_id = ?").all(mode.project) as Array<{ id: string; target: string }>);
  assert.deepEqual(rows.map((row) => row.target), up.status === 201 ? [T22] : [], "a stored file belongs to the target it was sent for");
  assert.deepEqual(await files(mode), rows.map((row) => `${row.id}.png`).sort(), "files on disk match the rows");
});

test("B13: 50 MiB of files in one criterion is the cap: the file that fits is accepted, one byte more answers 413 item-quota-exceeded and leaves nothing on disk; another criterion and another target still accept", async () => {
  for (const mode of await modes()) {
    await pin(mode, T22);
    seed(mode, 4, C1, T22, 10 * MiB);
    const fits = await attach(mode, "fits.png", PNG(10 * MiB));
    assert.equal(fits.status, 201, mode.name + ": 50 MiB exactly is allowed");
    const over = await tolerant(attach(mode, "one-more.png", PNG(100)));
    if (over instanceof Error) assert.fail(String(over));
    assert.deepEqual([over.status, over.json?.error], [413, "item-quota-exceeded"], mode.name + ": 413 item-quota-exceeded");
    assert.deepEqual(await files(mode), [`${fits.json.id}.png`], mode.name + ": the refused file is not on disk");
    assert.equal(evidenceRows(mode), 5);
    assert.equal((await attach(mode, "other.png", PNG(), C2)).status, 201, mode.name + ": another criterion still accepts");
    await pin(mode, T21);
    assert.equal((await attach(mode, "other-target.png", PNG(), C1, T21)).status, 201, mode.name + ": another target still accepts");
    // Deleting a file frees its bytes.
    await pin(mode, T22);
    assert.equal((await mode.inst.call("DELETE", path(mode, `/evidence/${fits.json.id}`), withCookie(mode))).status, 204);
    assert.equal((await attach(mode, "after-delete.png", PNG(1000))).status, 201, mode.name + ": room again after a delete");
  }
});
