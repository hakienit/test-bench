// TB-072 (ADR 0056): the audit log names the acting account, is append-only, and exports. One local and one hosted server
// in this process. Hosted holds three accounts (two members and an external one) plus the admin; runs use the sample
// project with SAMPLE_SLOW=1 so run 1 stays active while run 2 queues (no sleeps: waits poll an observable row).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { audit, bootstrapAdmin, createCase, createCycle, createProject, createRepository, createSuite, type Db, insertRepositoryClone, openDb, prepareDataDir, setMember, updateRepositoryClone, withActor } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
const PASSWORD = "temporary password 1";
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  json: Json;
  cookie: string;
}
interface Instance {
  db: Db;
  runs: RunManager;
  port: number;
  /** Session token of the local server. */
  token: string;
  call(method: string, path: string, options?: { cookie?: string; json?: unknown; binary?: Buffer; bearer?: string }): Promise<Reply>;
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

async function until<T>(what: string, read: () => T | false | undefined | null, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > end) assert.fail("timed out after " + ms + " ms waiting for " + what);
    await new Promise((done) => setTimeout(done, 40));
  }
}

async function start(base: string, name: string, hosted: boolean): Promise<Instance> {
  const dir = await prepareDataDir(join(base, name));
  const db = openDb(dir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dir);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dir), dataDir: dir, version: "test", port, ...(hosted ? { publicOrigin: "https://bench.example.test" } : {}) });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  const call: Instance["call"] = (method, path, options = {}) => {
    const body = options.binary ?? (options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json)));
    const cookie = options.cookie ?? (hosted ? "" : "test_bench_session=" + bench.token);
    const headers: Record<string, string> = {
      Host: `127.0.0.1:${port}`,
      ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
      ...(options.json !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(options.binary ? { "Content-Type": "application/octet-stream" } : {}),
      ...(options.bearer ? { Authorization: "Bearer " + options.bearer } : cookie ? { Cookie: cookie } : {}),
    };
    return new Promise((done, fail) => {
      // agent: false, as idle keep-alive sockets close after 5 s and a slow step would reuse a dead one.
      const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          done({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text,
            json: text && String(res.headers["content-type"] ?? "").includes("json") && !String(res.headers["content-type"]).includes("ndjson") ? JSON.parse(text) : null,
            cookie: String(res.headers["set-cookie"] ?? "").split(";")[0]!,
          });
        });
      });
      req.on("error", fail);
      req.end(body);
    });
  };
  return {
    db,
    runs,
    port,
    token: bench.token,
    call,
    close: async () => {
      await runs.stop();
      await new Promise((done) => bench.server.close(done));
      db.close();
    },
  };
}

interface Row {
  id: number;
  at: string;
  action: string;
  target: string;
  detail: Record<string, unknown>;
  projectId: string | null;
  actor: { kind: string; id: string | null; name: string } | null;
}
const rows = (db: Db, where = "1 = 1", ...values: Array<string | number>) =>
  (db.prepare(`SELECT id, at, action, target, detail, project_id, actor_kind, actor_id, actor_name FROM audit_log WHERE ${where} ORDER BY id`).all(...values) as Array<Record<string, string | number | null>>).map(
    (row): Row => ({ id: row.id as number, at: row.at as string, action: row.action as string, target: row.target as string, detail: JSON.parse(row.detail as string), projectId: row.project_id as string | null, actor: row.actor_kind ? { kind: row.actor_kind as string, id: row.actor_id as string | null, name: row.actor_name as string } : null }),
  );
const lastOf = (db: Db, action: string, target?: string) => rows(db, "action = ?" + (target ? " AND target = ?" : ""), ...(target ? [action, target] : [action])).at(-1);

/** Every cell of a CSV whose cells are all quoted. */
function parseCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") (row.push(cell), (cell = ""));
    else if (ch === "\n") (row.push(cell), out.push(row), (row = []), (cell = ""));
    else if (ch !== "\r") cell += ch;
  }
  if (cell || row.length) (row.push(cell), out.push(row));
  return out;
}

let base = "";
let local: Instance;
let hosted: Instance;
const cookies: Record<string, string> = {};
const ids: Record<string, string> = {};
let hostedProject = "";

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-072-audit-"));
  local = await start(base, "local", false);
  hosted = await start(base, "hosted", true);
  bootstrapAdmin(hosted.db, "admin", PASSWORD);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  const login = async (username: string) => {
    const reply = await hosted.call("POST", "/auth/login", { json: { username, password: PASSWORD } });
    assert.equal(reply.status, 200, username + ": " + reply.text);
    return reply.cookie;
  };
  cookies.admin = await login("admin");
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const body of [
    { username: "carol", name: "Carol Display", password: PASSWORD },
    { username: "dave", name: "Dave Display", password: PASSWORD },
    { username: "client", password: PASSWORD, kind: "external", expiresAt: week },
  ]) {
    const made = await hosted.call("POST", "/users", { cookie: cookies.admin, json: body });
    assert.equal(made.status, 201, body.username + ": " + made.text);
    ids[body.username] = made.json.id;
  }
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  hostedProject = (await hosted.call("POST", "/projects", { cookie: cookies.admin, json: { name: "Audited", lead: "admin" } })).json.id;
  for (const [username, roleId] of [["carol", "member"], ["dave", "member"], ["client", "viewer"]] as const) setMember(hosted.db, hostedProject, { username, roleId });
  for (const username of ["carol", "dave", "client"]) cookies[username] = await login(username);
});

after(async () => {
  await local.close();
  await hosted.close();
  await rm(base, { recursive: true, force: true });
});

// ---------- hosted ----------

test("AC1: an account edits a case; the audit row names the account (id and username, not the display name) and the project of the case", async () => {
  const made = await hosted.call("POST", `/projects/${hostedProject}/cases`, { cookie: cookies.carol, json: { key: "ACT-01", title: "One" } });
  assert.equal(made.status, 201, made.text);
  const edited = await hosted.call("PATCH", `/cases/${made.json.id}`, { cookie: cookies.carol, json: { title: "One, edited" } });
  assert.equal(edited.status, 200, edited.text);
  assert.deepEqual(lastOf(hosted.db, "case.create", made.json.id)!.actor, { kind: "account", id: ids.carol, name: "carol" });
  const row = lastOf(hosted.db, "case.update", made.json.id)!;
  assert.deepEqual(row.actor, { kind: "account", id: ids.carol, name: "carol" });
  assert.equal(row.projectId, hostedProject);
  // Another account editing the same case is named in its own row.
  await hosted.call("PATCH", `/cases/${made.json.id}`, { cookie: cookies.dave, json: { title: "One, again" } });
  assert.deepEqual(lastOf(hosted.db, "case.update", made.json.id)!.actor, { kind: "account", id: ids.dave, name: "dave" });
  // The API shows the same.
  const shown = (await hosted.call("GET", `/audit?projectId=${hostedProject}&action=case.update`, { cookie: cookies.admin })).json as Row[];
  assert.deepEqual(shown[0]!.actor, { kind: "account", id: ids.dave, name: "dave" });
  assert.equal(shown[0]!.projectId, hostedProject);
});

test("AC3: A queues run 1, B queues run 2 while run 1 is active; the run.start rows name A for run 1 and B for run 2", async () => {
  const repository = createRepository(hosted.db, hostedProject, { name: "sample", location: SAMPLE });
  const suite = createSuite(hosted.db, hostedProject, { name: "Slow", kind: "vitest", repositoryId: repository.id, env: { SAMPLE_SLOW: "1" } });
  const first = await hosted.call("POST", `/suites/${suite.id}/runs`, { cookie: cookies.carol, json: {} });
  assert.equal(first.status, 201, first.text);
  const startRow = (run: string) => rows(hosted.db, "action = 'run.start' AND target = ?", run)[0];
  await until("the run.start row of run 1", () => startRow(first.json.id));
  const second = await hosted.call("POST", `/suites/${suite.id}/runs`, { cookie: cookies.dave, json: {} });
  assert.equal(second.status, 201, second.text);
  assert.deepEqual(hosted.runs.queued(), [second.json.id], "run 2 waits behind the active run 1");
  assert.equal(startRow(second.json.id), undefined, "run 2 has not started");
  // The admin ends run 1; run 2 then starts from inside run 1's chain, and must still name its own queuer.
  assert.equal((await hosted.call("POST", `/runs/${first.json.id}/cancel`, { cookie: cookies.admin, json: {} })).status, 204);
  await until("the run.start row of run 2", () => startRow(second.json.id));
  assert.equal((await hosted.call("POST", `/runs/${second.json.id}/cancel`, { cookie: cookies.admin, json: {} })).status, 204);
  await hosted.runs.whenIdle();
  assert.deepEqual(startRow(first.json.id)!.actor, { kind: "account", id: ids.carol, name: "carol" });
  assert.deepEqual(startRow(second.json.id)!.actor, { kind: "account", id: ids.dave, name: "dave" });
  assert.equal(startRow(second.json.id)!.projectId, hostedProject);
});

test("AC3: two repository jobs share the slot; each job runs as the account that queued it, not as the one that ended before it", async () => {
  const one = createRepository(hosted.db, hostedProject, { name: "job-one", location: SAMPLE });
  const two = createRepository(hosted.db, hostedProject, { name: "job-two", location: SAMPLE });
  let release!: () => void;
  const gate = new Promise<void>((done) => (release = done));
  const accountOf = (name: string): { kind: "account"; id: string; name: string } => ({ kind: "account", id: ids[name]!, name });
  const jobs: string[] = [];
  withActor(accountOf("carol"), () =>
    hosted.runs.enqueueRepositoryJob(one.id, async () => {
      jobs.push("one");
      audit(hosted.db, "repository.test-job", one.id, { projectId: hostedProject });
      await gate;
    }, () => {}),
  );
  await until("job one active", () => jobs.includes("one"));
  withActor(accountOf("dave"), () =>
    hosted.runs.enqueueRepositoryJob(two.id, async () => {
      jobs.push("two");
      audit(hosted.db, "repository.test-job", two.id, { projectId: hostedProject });
    }, () => {}),
  );
  assert.deepEqual(jobs, ["one"], "job two waits for the slot");
  release();
  await hosted.runs.whenIdle();
  assert.deepEqual(lastOf(hosted.db, "repository.test-job", one.id)!.actor, accountOf("carol"));
  assert.deepEqual(lastOf(hosted.db, "repository.test-job", two.id)!.actor, accountOf("dave"));
});

test("AC3: local git work: an update queued from a request names the tester who queued it even when it starts behind someone else's clone; a run's own update names the run's queuer", async () => {
  // A folder without .git ends every update at once as update-failed, with its repository.update row and no git process.
  const folder = await mkdtemp(join(base, "plain-"));
  const project = createProject(local.db, { name: "Local queue" }).id;
  const repository = createRepository(local.db, project, { name: "plain", location: folder }).id;
  const suite = createSuite(local.db, project, { name: "Plain", kind: "vitest", repositoryId: repository });
  insertRepositoryClone(local.db, repository, { url: "git@gitlab.example.com:g/p.git", branch: null });
  updateRepositoryClone(local.db, repository, { state: "cloned", commit: "0123456789abcdef0123456789abcdef01234567" });
  const tester = (name: string) => ({ kind: "local" as const, id: null, name });
  let release!: () => void;
  const gate = new Promise<void>((done) => (release = done));
  let started = false;
  withActor(tester("Tester A"), () => local.runs.startClone(repository, async () => { started = true; await gate; }));
  assert.ok(started, "the clone of A holds the repository");
  // B's update waits behind A's clone; A's run waits behind B's update and then updates the code itself.
  const update = withActor(tester("Tester B"), () => local.runs.updateClone(repository));
  withActor(tester("Tester A"), () => local.runs.enqueue({ suiteId: suite.id }));
  assert.equal(rows(local.db, "action = 'repository.update' AND target = ?", repository).length, 0, "nothing updated yet");
  release();
  await update;
  await local.runs.whenIdle();
  const updates = rows(local.db, "action = 'repository.update' AND target = ?", repository);
  assert.deepEqual(updates.map((row) => row.actor), [tester("Tester B"), tester("Tester A")], "B's update first, then the update inside A's run");
});

test("AC5a: sign-in and the lock write anonymous rows (no id, no name, never local); the account is the target; sign-out writes none under another actor", async () => {
  const made = await hosted.call("POST", "/users", { cookie: cookies.admin, json: { username: "frank", password: PASSWORD } });
  ids.frank = made.json.id;
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  const good = await hosted.call("POST", "/auth/login", { json: { username: "frank", password: PASSWORD } });
  assert.equal(good.status, 200);
  const signIn = lastOf(hosted.db, "user.sign-in", ids.frank)!;
  assert.deepEqual(signIn.actor, { kind: "anonymous", id: null, name: "" });
  const out = await hosted.call("POST", "/auth/logout", { cookie: good.cookie, json: {} });
  assert.equal(out.status, 204);
  await hosted.call("POST", "/users", { cookie: cookies.admin, json: { username: "grace", password: PASSWORD } });
  const grace = rows(hosted.db, "action = 'user.create' AND detail LIKE '%grace%'")[0]!.target;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const bad = await hosted.call("POST", "/auth/login", { json: { username: "grace", password: "wrong password!!" } });
    assert.equal(bad.status, 400, "attempt " + attempt);
  }
  const locked = lastOf(hosted.db, "user.locked", grace)!;
  assert.deepEqual(locked.actor, { kind: "anonymous", id: null, name: "" });
  assert.equal(rows(hosted.db, "actor_kind = 'local'").length, 0, "a hosted instance never writes a local actor");
  assert.ok(rows(hosted.db, "action IN ('user.sign-in', 'user.locked')").every((row) => row.actor?.kind === "anonymous"));
});

test("AC10: only admins read the audit log: members, external accounts and anonymous callers are refused, exports included", async () => {
  assert.equal((await hosted.call("GET", "/audit", { cookie: cookies.admin })).status, 200);
  for (const suffix of ["", "?format=csv", "?format=jsonl"]) {
    assert.equal((await hosted.call("GET", "/audit" + suffix, { cookie: cookies.admin })).status, 200, "admin " + suffix);
    for (const who of ["carol", "client"]) {
      const reply = await hosted.call("GET", "/audit" + suffix, { cookie: cookies[who]! });
      assert.equal(reply.status, 403, `${who} ${suffix}`);
      assert.equal(reply.json?.error, "forbidden");
      assert.ok(!reply.text.includes("case.update"), "nothing of the log in the refusal");
    }
    const anonymous = await hosted.call("GET", "/audit" + suffix);
    assert.equal(anonymous.status, 401, "anonymous " + suffix);
    assert.equal(anonymous.json?.error, "login-required");
  }
});

test("AC11: an external account reads an item's history with status, time, note and defect key, but no executor name; a member sees the names", async () => {
  const item = createCase(hosted.db, hostedProject, { key: "HIS-01", title: "History" });
  const cycle = createCycle(hosted.db, hostedProject, { name: "History cycle", caseIds: [item.id] });
  const saved = await hosted.call("POST", `/cycles/${cycle.id}/results`, { cookie: cookies.carol, json: { results: [{ caseId: item.id, status: "failed", note: "seen broken", defectKey: "BUG-72", steps: [{ status: "failed", actual: "500" }] }] } });
  assert.equal(saved.status, 200, saved.text);
  // The save's own answer keeps a bulk save small: history rows without note and step results; the item read has them whole.
  const answered = saved.json.saved[0].history[0];
  assert.deepEqual([answered.status, answered.defectKey, answered.revision, "note" in answered, "stepResults" in answered], ["failed", "BUG-72", 1, false, false]);
  const member =(await hosted.call("GET", `/cycles/${cycle.id}/items/${item.id}`, { cookie: cookies.dave })).json;
  assert.deepEqual([member.history[0].executedBy, member.history[0].executedByName, member.history[0].note, member.history[0].defectKey, member.history[0].revision], ["carol", "Carol Display", "seen broken", "BUG-72", 1]);
  assert.deepEqual(member.history[0].stepResults, [{ status: "failed", actual: "500" }]);
  const external = await hosted.call("GET", `/cycles/${cycle.id}/items/${item.id}`, { cookie: cookies.client });
  assert.equal(external.status, 200, external.text);
  const entry = external.json.history[0];
  assert.deepEqual([entry.status, entry.executedBy, entry.executedByName, entry.note, entry.defectKey, entry.revision], ["failed", null, null, "seen broken", "BUG-72", 1]);
  assert.ok(entry.at);
  assert.equal(external.json.executedBy, null);
  assert.ok(!external.text.includes("carol") && !external.text.includes("Carol"), "no executor name anywhere in the answer");
});

// ---------- local ----------

test("AC2: locally the edit writes {kind: local, id: null, name: <tester name>}; with no tester name the name is empty", async () => {
  const project = (await local.call("POST", "/projects", { json: { name: "Local audit" } })).json.id as string;
  const made = (await local.call("POST", `/projects/${project}/cases`, { json: { key: "L-01", title: "One" } })).json;
  assert.equal((await local.call("PATCH", `/cases/${made.id}`, { json: { title: "No name" } })).status, 200);
  assert.deepEqual(lastOf(local.db, "case.update", made.id)!.actor, { kind: "local", id: null, name: "" });
  assert.equal((await local.call("PUT", "/tester", { json: { name: "Lee Tester" } })).status, 200);
  assert.equal((await local.call("PATCH", `/cases/${made.id}`, { json: { title: "Named" } })).status, 200);
  const row = lastOf(local.db, "case.update", made.id)!;
  assert.deepEqual(row.actor, { kind: "local", id: null, name: "Lee Tester" });
  assert.equal(row.projectId, project);
});

test("AC4: an ingest writes run.ingest with the token as actor: its id and name", async () => {
  const project = (await local.call("POST", "/projects", { json: { name: "Ingest audit" } })).json.id as string;
  const token = (await local.call("POST", `/projects/${project}/ingest-tokens`, { json: { name: "Nightly CI" } })).json;
  const report = Buffer.from('<testsuite><testcase name="A01 title" time="1"/></testsuite>');
  const sent = await local.call("POST", "/ingest?label=Nightly", { binary: report, bearer: token.token });
  assert.equal(sent.status, 201, sent.text);
  const row = lastOf(local.db, "run.ingest", sent.json.id)!;
  assert.deepEqual(row.actor, { kind: "token", id: token.id, name: "Nightly CI" });
  assert.equal(row.projectId, project);
  assert.ok(!JSON.stringify(rows(local.db)).includes(token.token), "the token value is in no row");
});

test("AC5: a row written outside any request (start-up, sweeps) names the system; nesting names the inner actor", () => {
  audit(local.db, "test.outside-request", "none");
  assert.deepEqual(lastOf(local.db, "test.outside-request")!.actor, { kind: "system", id: null, name: "" });
  withActor({ kind: "cli", id: null, name: "" }, () => withActor({ kind: "token", id: "t1", name: "inner" }, () => audit(local.db, "test.nested", "none")));
  assert.deepEqual(lastOf(local.db, "test.nested")!.actor, { kind: "token", id: "t1", name: "inner" });
  audit(local.db, "test.after-nesting", "none");
  assert.equal(lastOf(local.db, "test.after-nesting")!.actor!.kind, "system", "the context does not leak past withActor");
});

test("AC6: through the API a row from before the migration reads actor null and projectId null with its other values", async () => {
  local.db.prepare("INSERT INTO audit_log (at, action, target, detail) VALUES (?, ?, ?, ?)").run("2026-01-01T00:00:00.000Z", "old.action", "old-target", JSON.stringify({ name: "kept" }));
  const shown = ((await local.call("GET", "/audit?action=old.action")).json as Row[])[0]!;
  assert.deepEqual([shown.actor, shown.projectId, shown.target, shown.detail, shown.at], [null, null, "old-target", { name: "kept" }, "2026-01-01T00:00:00.000Z"]);
});

test("AC7: no audit row can be changed or removed; deleting a project succeeds and its rows stay", async () => {
  const project = (await local.call("POST", "/projects", { json: { name: "Doomed" } })).json.id as string;
  await local.call("POST", `/projects/${project}/cases`, { json: { key: "D-01", title: "Doomed case" } });
  const mine = () => rows(local.db, "project_id = ?", project);
  const before = mine();
  assert.ok(before.length >= 2);
  const total = () => (local.db.prepare("SELECT COUNT(*) AS n FROM audit_log").get() as { n: number }).n;
  const count = total();
  for (const sql of ["UPDATE audit_log SET action = 'x' WHERE id = ?", "UPDATE audit_log SET actor_name = 'x' WHERE id = ?", "UPDATE audit_log SET detail = '{}' WHERE id = ?", "DELETE FROM audit_log WHERE id = ?"])
    assert.throws(() => local.db.prepare(sql).run(before[0]!.id), /audit-append-only/, sql);
  assert.equal(total(), count);
  assert.equal((await local.call("DELETE", `/projects/${project}`)).status, 204);
  const after = mine();
  assert.deepEqual(after.slice(0, before.length), before, "every earlier row is unchanged");
  assert.ok(after.some((row) => row.action === "project.delete"), "the delete is in the log");
  assert.ok(total() > count);
});

test("AC9: filters by project, action prefix and actor name; paging with before; limit and input errors", async () => {
  await local.call("PUT", "/tester", { json: { name: "Filter Fay" } });
  const one = (await local.call("POST", "/projects", { json: { name: "Filter one" } })).json.id as string;
  const two = (await local.call("POST", "/projects", { json: { name: "Filter two" } })).json.id as string;
  for (let n = 0; n < 4; n++) await local.call("POST", `/projects/${one}/cases`, { json: { key: "F-0" + n, title: "Case " + n } });
  await local.call("POST", `/projects/${two}/cases`, { json: { key: "G-01", title: "Other" } });
  await local.call("PUT", "/tester", { json: { name: "Filter Gus" } });
  await local.call("POST", `/projects/${two}/cases`, { json: { key: "G-02", title: "Other 2" } });
  const get = async (query: string) => {
    const reply = await local.call("GET", "/audit" + query);
    assert.equal(reply.status, 200, query + ": " + reply.text);
    return reply.json as Row[];
  };
  const forOne = await get(`?projectId=${one}&limit=500`);
  assert.deepEqual(forOne.map((row) => row.id), rows(local.db, "project_id = ?", one).map((row) => row.id).reverse());
  assert.ok(forOne.length >= 5 && forOne.every((row) => row.projectId === one));
  const cases = await get(`?projectId=${one}&action=case.`);
  assert.equal(cases.length, 4);
  assert.ok(cases.every((row) => row.action.startsWith("case.")));
  assert.equal((await get(`?projectId=${one}&action=case.create`)).length, 4);
  assert.equal((await get(`?projectId=${one}&action=case.cre`)).length, 4, "a prefix, not a whole action");
  assert.equal((await get(`?projectId=${one}&action=project`)).length, 1);
  const gus = await get("?actor=Filter%20Gus&limit=500");
  assert.ok(gus.length >= 1 && gus.every((row) => row.actor?.name === "Filter Gus"));
  assert.ok((await get("?actor=Filter%20Fay&limit=500")).every((row) => row.actor?.name === "Filter Fay"));
  assert.deepEqual(await get("?actor=Nobody%20Here"), []);
  assert.deepEqual((await get(`?projectId=${two}&actor=Filter%20Gus&action=case.`)).map((row) => row.detail.key), ["G-02"]);

  // Paging: newest first, `before` continues after the last id of the page, no row twice, none missed.
  const everything = await get("?limit=500");
  const page1 = await get("?limit=5");
  const page2 = await get(`?limit=5&before=${page1.at(-1)!.id}`);
  assert.deepEqual(page1.map((row) => row.id), everything.slice(0, 5).map((row) => row.id));
  assert.deepEqual(page2.map((row) => row.id), everything.slice(5, 10).map((row) => row.id));
  assert.ok(page2.every((row) => row.id < page1.at(-1)!.id));
  assert.equal((await get("?limit=1")).length, 1);
  assert.equal((await get("?limit=500")).length > 0, true);

  // Errors: the exact boundary and the code.
  const bad = async (query: string) => {
    const reply = await local.call("GET", "/audit" + query);
    assert.equal(reply.status, 400, query + ": " + reply.text);
    assert.equal(reply.json.error, "invalid", query);
    return reply.json;
  };
  for (const query of ["?limit=0", "?limit=501", "?limit=abc", "?before=0", "?before=abc", "?projectId=not-a-uuid", "?action=CASE", "?action=" + "a".repeat(41), "?action=case%25", "?actor=" + "x".repeat(81), "?from=yesterday", "?to=2026-13-45", "?format=xml"]) await bad(query);
  assert.equal((await local.call("GET", "/audit?action=" + "a".repeat(40))).status, 200, "40 characters pass");
  assert.equal((await local.call("GET", "/audit?actor=" + "x".repeat(80))).status, 200, "80 characters pass");
  assert.equal((await local.call("GET", "/audit?limit=500")).status, 200);
});

test("AC9: from and to select the rows written between two instants", async () => {
  const insert = local.db.prepare("INSERT INTO audit_log (at, action, target, detail, actor_kind, actor_id, actor_name) VALUES (?, 'time.test', ?, '{}', 'system', NULL, 'Timed')");
  for (const day of ["01", "02", "03", "04"]) insert.run(`2031-01-${day}T00:00:00.000Z`, "day-" + day);
  const days = async (query: string) => (((await local.call("GET", "/audit?actor=Timed" + query)).json as Row[]).map((row) => row.target)).sort();
  assert.deepEqual(await days(""), ["day-01", "day-02", "day-03", "day-04"]);
  assert.deepEqual(await days("&from=2031-01-01T12:00:00.000Z&to=2031-01-03T12:00:00.000Z"), ["day-02", "day-03"]);
  assert.deepEqual(await days("&from=2031-01-03T12:00:00.000Z"), ["day-04"]);
  assert.deepEqual(await days("&to=2031-01-01T12:00:00.000Z"), ["day-01"]);
  assert.deepEqual(await days("&from=2032-01-01T00:00:00.000Z"), []);
});

test("AC9: actorKind selects rows by the kind of actor; an unknown kind is refused with invalid", async () => {
  const insert = local.db.prepare("INSERT INTO audit_log (at, action, target, detail, actor_kind, actor_id, actor_name) VALUES ('2033-01-01T00:00:00.000Z', 'kind.test', ?, '{}', ?, NULL, 'KindName')");
  for (const kind of ["system", "cli", "token", "anonymous"]) insert.run("kind-" + kind, kind);
  await local.call("PUT", "/tester", { json: { name: "KindName" } });
  const made = (await local.call("POST", "/projects", { json: { name: "Kind project" } })).json;
  assert.ok(made.id);
  const kinds = async (query: string) => ((await local.call("GET", "/audit?limit=500&actor=KindName" + query)).json as Row[]).map((row) => row.actor!.kind);
  assert.deepEqual([...new Set(await kinds("&actorKind=local"))], ["local"]);
  assert.deepEqual(await kinds("&actorKind=system&action=kind."), ["system"]);
  for (const kind of ["cli", "token", "anonymous"]) assert.deepEqual(await kinds(`&actorKind=${kind}`), [kind]);
  assert.deepEqual(await kinds("&actorKind=account"), []);
  const refused = await local.call("GET", "/audit?actorKind=robot");
  assert.deepEqual([refused.status, refused.json.error, refused.json.field], [400, "invalid", "actorKind"]);
  // A row from before the migration has no kind: it matches none.
  local.db.prepare("INSERT INTO audit_log (at, action, target, detail) VALUES ('2033-01-02T00:00:00.000Z', 'kind.old', 'old', '{}')").run();
  for (const kind of ["account", "local", "anonymous", "token", "cli", "system"]) {
    const found = (await local.call("GET", `/audit?limit=500&actorKind=${kind}&action=kind.old`)).json as Row[];
    assert.deepEqual(found, [], "kind " + kind + " does not match a row with no actor");
  }
  assert.equal(((await local.call("GET", "/audit?action=kind.old")).json as Row[]).length, 1, "the unfiltered log still shows it");
  assert.equal((await local.call("GET", "/audit?actorKind=")).status, 400, "an empty kind is not 'any'");
});

test("AC9: CSV and JSON Lines downloads carry the filters, the actor and the project; formula cells are neutralised; filenames are audit-<date>", async () => {
  const formula = '=HYPERLINK("http://evil.example/x","click")';
  const named = await local.call("PUT", "/tester", { json: { name: formula } });
  assert.equal(named.status, 200, named.text);
  const project = (await local.call("POST", "/projects", { json: { name: "=Export project" } })).json.id as string;
  await local.call("PUT", "/tester", { json: { name: "Export Eve" } });
  const csv = await local.call("GET", `/audit?format=csv&projectId=${project}`);
  assert.equal(csv.status, 200);
  assert.match(String(csv.headers["content-type"]), /^text\/csv/);
  assert.match(String(csv.headers["content-disposition"]), /^attachment; filename="audit-\d{8}\.csv"$/);
  const table = parseCsv(csv.text);
  assert.deepEqual(table[0], ["id", "at", "action", "target", "project_id", "actor_kind", "actor_name", "detail"]);
  assert.ok(table.length >= 2);
  assert.ok(table.slice(1).every((cells) => cells.length === 8 && cells[4] === project), "only the project's rows, eight cells each");
  const created = table.find((cells) => cells[2] === "project.create")!;
  assert.deepEqual([created[5], created[6]], ["local", "'" + formula], "the actor name is a text cell, not a formula");
  for (const cells of table.slice(1)) for (const cell of cells) assert.ok(!/^[\t\r\n ]*[=+\-@]/.test(cell), "no cell starts like a formula: " + cell);

  const lines = await local.call("GET", `/audit?format=jsonl&projectId=${project}`);
  assert.equal(lines.status, 200);
  assert.match(String(lines.headers["content-disposition"]), /^attachment; filename="audit-\d{8}\.jsonl"$/);
  const entries = lines.text.trimEnd().split("\n").map((line) => JSON.parse(line) as Row);
  const listed = (await local.call("GET", `/audit?projectId=${project}&limit=500`)).json as Row[];
  assert.deepEqual(entries, listed, "one entry per line, the same entries and order as the list");
  assert.ok(entries.every((entry) => entry.projectId === project && entry.actor !== null));
  assert.equal(table.length - 1, entries.length, "CSV and JSON Lines hold the same rows");
  assert.equal((await local.call("GET", `/audit?format=jsonl&actor=No%20Such%20Name`)).text, "", "no match: an empty download");
});

test("AC9: an export holds at most 10,000 rows, newest first, and `before` pages through the rest", async () => {
  const insert = local.db.prepare("INSERT INTO audit_log (at, action, target, detail, actor_kind, actor_id, actor_name) VALUES (?, 'bulk.test', ?, '{}', 'system', NULL, 'Bulk')");
  local.db.exec("BEGIN");
  for (let n = 0; n < 10_005; n++) insert.run("2032-01-01T00:00:00.000Z", "row-" + n);
  local.db.exec("COMMIT");
  const jsonl = (await local.call("GET", "/audit?format=jsonl&actor=Bulk")).text.trimEnd().split("\n").map((line) => JSON.parse(line) as Row);
  assert.equal(jsonl.length, 10_000);
  assert.ok(jsonl.every((entry, at) => at === 0 || entry.id < jsonl[at - 1]!.id), "newest first");
  assert.equal(jsonl[0]!.target, "row-10004");
  const rest = (await local.call("GET", `/audit?format=jsonl&actor=Bulk&before=${jsonl.at(-1)!.id}`)).text.trimEnd().split("\n");
  assert.deepEqual(rest.map((line) => (JSON.parse(line) as Row).target), ["row-4", "row-3", "row-2", "row-1", "row-0"]);
  const csv = parseCsv((await local.call("GET", "/audit?format=csv&actor=Bulk")).text);
  assert.equal(csv.length, 10_001, "the header and 10,000 rows");
});
