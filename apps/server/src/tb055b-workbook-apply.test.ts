// TB-055b (ADR 0073): apply of a workbook preview over HTTP, on one local and one hosted server in this process. The cases
// are seeded and read with the core functions, edited through PATCH, and everything under test goes through HTTP. Workbooks are
// written with write-excel-file into a scratch folder outside the data directory. Criteria numbers are the spec's (TB-055,
// slice b). A control case that must read `unchanged` or `key-exists` proves that a fixture is read, so that a setup miss is
// not taken for a product answer. The lock of criterion 42 is `workbookLocked` of routes-workbook.ts: the server runs in this
// process, so holding it here is holding it there. No sleeps.
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { useTestDeadline } from "@test-bench/cases";
import { bootstrapAdmin, caseVersions, createCase, type Db, listCases, openDb, prepareDataDir, searchAudit, setMember } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { workbookLocked } from "./routes-workbook.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

useTestDeadline();

const PASSWORD = "temporary password 1";
const GONE = "00000000-0000-4000-8000-000000000000";
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  json: Json;
}
interface Instance {
  db: Db;
  dir: string;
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
    const session = options.cookie ?? (hosted ? "" : "test_bench_session=" + bench.token);
    const headers: Record<string, string> = {
      Host: `127.0.0.1:${port}`,
      ...(session ? { Cookie: session } : {}),
      ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    };
    return new Promise((done, fail) => {
      // agent: false, as idle keep-alive sockets close after 5 s and a slow step would reuse a dead one.
      const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const buffer = Buffer.concat(chunks);
          done({ status: res.statusCode ?? 0, headers: res.headers, json: buffer.length && String(res.headers["content-type"] ?? "").includes("json") ? JSON.parse(buffer.toString("utf8")) : null });
        });
      });
      req.on("error", fail);
      req.end(body);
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

// ---------- harness ----------

const SHEET = "Cases";
const HEAD = ["Case ID", "Title", "Priority", "Owner"];
const MAP = { key: "Case ID", title: "Title", priority: "Priority" };
/** key, title, priority (default medium), owner (default "o"; a column the mapping leaves alone). */
type Line = [string, string, string?, string?];
const cells = (lines: Line[]) => [HEAD, ...lines.map(([key, title, priority = "medium", owner = "o"]) => [key, title, priority, owner])];

let base = "";
let files = "";
let local: Instance;
let hosted: Instance;
let writeExcelFile: (sheets: never) => { toBuffer(): Promise<Buffer> };
let counter = 0;
const unique = (label: string) => `${label} ${++counter}`;
const cookies: Record<string, string> = {};
const api = (method: string, path: string, json?: unknown) => local.call(method, path, { json });
const posix = process.platform !== "win32";
const code = (reply: Reply): [number, string | undefined, string | undefined] => [reply.status, reply.json?.error, reply.json?.field];
const book = (lines: Line[]) => writeExcelFile([{ sheet: SHEET, data: cells(lines) }] as never).toBuffer();

interface Prepared {
  id: string;
  path: string;
  folder: string;
}
/** A project with a source on `lines` (file `name` in its own folder) and the mapping for key, title and priority. */
async function ready(lines: Line[], name = "team.xlsx", map: Record<string, string> = MAP): Promise<Prepared> {
  const id = (await local.call("POST", "/projects", { json: { name: unique("Apply") } })).json.id as string;
  const folder = join(files, String(++counter));
  await mkdir(folder, { recursive: true });
  const path = join(folder, name);
  await writeFile(path, await book(lines));
  const set = await api("PUT", `/projects/${id}/workbook`, { path });
  assert.equal(set.status, 200, "setup source: " + JSON.stringify(set.json));
  const saved = await api("PUT", `/projects/${id}/workbook/mapping`, { sheet: SHEET, mapping: map });
  assert.equal(saved.status, 200, "setup mapping: " + JSON.stringify(saved.json));
  return { id, path, folder };
}
const rewrite = async (path: string, lines: Line[]) => writeFile(path, await book(lines));
const check = (id: string) => api("POST", `/projects/${id}/workbook/preview`);
const send = (id: string, body: unknown) => api("POST", `/projects/${id}/workbook/apply`, body);
async function preview(id: string): Promise<Json> {
  const reply = await check(id);
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  return reply.json;
}
async function applied(id: string, shown?: Json): Promise<Json> {
  const view = shown ?? (await preview(id));
  const reply = await send(id, { previewId: view.previewId });
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  return reply.json;
}
const classes = (view: Json) => Object.fromEntries(view.rows.map((item: Json) => [item.key, item.class]));
const counts = (view: Json, ...names: string[]) => Object.fromEntries(names.map((name) => [name, view.counts[name]]));
const seed = (id: string, input: Record<string, unknown>, source: "manual" | "import" | "ai" = "manual") => createCase(local.db, id, input, source);
const found = (id: string, key: string) => listCases(local.db, id).find((item) => item.key === key)!;
const versions = (id: string) => Object.fromEntries(listCases(local.db, id).map((item) => [item.key, item.version]));
const edit = async (id: string, key: string, body: Record<string, unknown>) => assert.equal((await api("PATCH", `/cases/${found(id, key).id}`, body)).status, 200, "edit " + key);
const all = (db: Db, sql: string, ...args: string[]) => (db.prepare(sql).all(...args) as Array<Record<string, unknown>>).map((item) => ({ ...item }));
const links = (id: string) => all(local.db, "SELECT case_id, hash, version FROM workbook_links WHERE project_id = ? ORDER BY case_id", id);
const audits = (id: string, action: string) => searchAudit(local.db, { action, projectId: id, limit: 500 });
const snapshot = (id: string) =>
  JSON.stringify([
    all(local.db, "SELECT * FROM cases WHERE project_id = ? ORDER BY id", id),
    all(local.db, "SELECT v.* FROM case_versions v JOIN cases c ON c.id = v.case_id WHERE c.project_id = ? ORDER BY v.case_id, v.version", id),
    all(local.db, "SELECT * FROM workbook_links WHERE project_id = ? ORDER BY case_id", id),
    all(local.db, "SELECT action, target, detail FROM audit_log ORDER BY id"),
  ]);
const setTester = async (name: string | null) => {
  if (name === null) local.db.prepare("DELETE FROM meta WHERE key = 'tester_name'").run();
  else assert.equal((await api("PUT", "/tester", { name })).status, 200);
};

before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "tb055b-apply-")));
  files = join(base, "files");
  await mkdir(files);
  writeExcelFile = (await import(createRequire(fileURLToPath(import.meta.resolve("@test-bench/cases"))).resolve("write-excel-file/node"))).default;
  local = await start(base, "local", false);
  hosted = await start(base, "hosted", true);
  bootstrapAdmin(hosted.db, "admin", PASSWORD);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  const login = async (username: string) => {
    const reply = await hosted.call("POST", "/auth/login", { json: { username, password: PASSWORD } });
    assert.equal(reply.status, 200, username + ": " + JSON.stringify(reply.json));
    return String(reply.headers["set-cookie"] ?? "").split(";")[0]!;
  };
  cookies.admin = await login("admin");
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const body of [
    { username: "zlead", name: "Zed Lead", password: PASSWORD },
    { username: "zmember", name: "Zed Member", password: PASSWORD },
    { username: "zview", name: "Zed Viewer", password: PASSWORD },
    { username: "zclient", password: PASSWORD, kind: "external", expiresAt: week },
  ]) assert.equal((await hosted.call("POST", "/users", { cookie: cookies.admin, json: body })).status, 201, body.username);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  for (const username of ["zlead", "zmember", "zview", "zclient"]) cookies[username] = await login(username);
});

after(async () => {
  await local.close();
  await hosted.close();
  await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// ---------- 33, 34: new and changed rows, the tester name ----------

test("TB-055b AC33, AC34: with tester name Ana a first apply creates the new rows (source import, version 1, author Ana); the next apply writes the changed row as version + 1 under the new name, links the equal hand-made case, and leaves every other case and the invalid and key-exists rows", async () => {
  await setTester("Ana");
  try {
    const { id, path } = await ready([["C01", "First"], ["C02", "Second"], ["C03", "Third"]]);
    const first = await applied(id);
    assert.deepEqual(first, { created: 3, updated: 0, linked: 0, skipped: 0, rows: [] });
    for (const key of ["C01", "C02", "C03"]) {
      const made = found(id, key);
      assert.deepEqual([made.source, made.version, made.updatedBy], ["import", 1, "Ana"], key);
      assert.equal(caseVersions(local.db, made.id)[0]!.author, "Ana", key + " author");
    }
    await setTester("Bob");
    seed(id, { key: "U01", title: "Equal", priority: "medium" });
    seed(id, { key: "K01", title: "Mine" });
    seed(id, { key: "Z01", title: "Not in the sheet" });
    await rewrite(path, [["C01", "First renamed", "high"], ["C02", "Second"], ["C03", "Third"], ["N01", "New one"], ["U01", "Equal"], ["K01", "Theirs"], ["I01", "Bad priority", "nonsense"]]);
    const view = await preview(id);
    assert.deepEqual(classes(view), { C01: "changed", C02: "unchanged", C03: "unchanged", N01: "new", U01: "unchanged", K01: "key-exists", I01: "invalid" });
    const before = versions(id);
    const second = await applied(id, view);
    assert.deepEqual(second, { created: 1, updated: 1, linked: 1, skipped: 0, rows: [] });
    const changed = found(id, "C01");
    assert.deepEqual([changed.version, changed.title, changed.priority, changed.updatedBy, changed.source], [2, "First renamed", "high", "Bob", "import"]);
    assert.equal(caseVersions(local.db, changed.id)[0]!.author, "Bob");
    assert.deepEqual([found(id, "N01").version, found(id, "N01").source, found(id, "N01").updatedBy], [1, "import", "Bob"]);
    assert.deepEqual(versions(id), { ...before, C01: 2, N01: 1 }, "no other case's version moves");
    assert.deepEqual([found(id, "K01").title, found(id, "Z01").title, found(id, "U01").source], ["Mine", "Not in the sheet", "manual"]);
    assert.equal(listCases(local.db, id).some((item) => item.key === "I01"), false, "an invalid row creates nothing");
    assert.equal(links(id).length, 5, "C01-C03, N01 and the linked U01; not K01, I01 or Z01");
  } finally {
    await setTester("Bench Tester");
  }
});

test("TB-055b AC34 (Q13): with no tester name set the apply goes through and the author is empty", async () => {
  await setTester(null);
  try {
    const { id } = await ready([["C01", "First"]]);
    assert.equal((await applied(id)).created, 1);
    const made = found(id, "C01");
    assert.deepEqual([made.updatedBy, caseVersions(local.db, made.id)[0]!.author, made.source], ["", "", "import"]);
  } finally {
    await setTester("Bench Tester");
  }
});

// ---------- 35: nothing left to do ----------

test("TB-055b AC35: after an apply the check shows no new or changed row, and applying that check creates no version", async () => {
  const { id } = await ready([["C01", "First"], ["C02", "Second"]]);
  seed(id, { key: "H01", title: "Hand" });
  await applied(id);
  const before = versions(id);
  const again = await preview(id);
  assert.deepEqual(counts(again, "new", "changed", "unchanged"), { new: 0, changed: 0, unchanged: 2 });
  const result = await applied(id, again);
  assert.deepEqual(result, { created: 0, updated: 0, linked: 0, skipped: 0, rows: [] });
  assert.deepEqual(versions(id), before);
  assert.equal(all(local.db, "SELECT 1 FROM case_versions v JOIN cases c ON c.id = v.case_id WHERE c.project_id = ?", id).length, 3, "one version per case");
});

// ---------- 36, 37: edits made in Test Bench ----------

test("TB-055b AC36: a case edited here whose row also changed is edited-here, apply leaves it, it stays listed on later checks, and it is unchanged again when the case matches the row; a later row change is changed", async () => {
  const { id, path } = await ready([["C01", "First"], ["C02", "Control"]]);
  await applied(id);
  await edit(id, "C01", { title: "Edited here" });
  await rewrite(path, [["C01", "Changed in file"], ["C02", "Control"]]);
  const view = await preview(id);
  assert.deepEqual(classes(view), { C01: "edited-here", C02: "unchanged" });
  assert.deepEqual(view.rows.find((item: Json) => item.key === "C01").differs, ["title"]);
  assert.equal(view.counts["edited-here"], 1);
  const result = await applied(id, view);
  assert.deepEqual(result, { created: 0, updated: 0, linked: 0, skipped: 0, rows: [] });
  assert.deepEqual([found(id, "C01").title, found(id, "C01").version], ["Edited here", 2], "the case and its version are as they were");
  assert.equal(classes(await preview(id)).C01, "edited-here", "still listed on the next check");
  assert.equal(classes(await preview(id)).C01, "edited-here");
  // The tester edits the case to match the row: unchanged, and the link follows, so the next file change is `changed`.
  await edit(id, "C01", { title: "Changed in file" });
  const matching = await preview(id);
  assert.equal(classes(matching).C01, "unchanged");
  assert.equal((await applied(id, matching)).linked, 1);
  assert.equal(found(id, "C01").version, 3, "no version made by the relink");
  await rewrite(path, [["C01", "Changed again"], ["C02", "Control"]]);
  assert.equal(classes(await preview(id)).C01, "changed");
});

test("TB-055b AC36: edited-here also ends when the workbook row goes back to the last applied content (unchanged) and the tester's edit stays", async () => {
  const { id, path } = await ready([["C01", "First"]]);
  await applied(id);
  await edit(id, "C01", { title: "Edited here" });
  await rewrite(path, [["C01", "Changed in file"]]);
  assert.equal(classes(await preview(id)).C01, "edited-here");
  await rewrite(path, [["C01", "First"]]);
  const back = await preview(id);
  assert.equal(classes(back).C01, "unchanged");
  assert.deepEqual(await applied(id, back), { created: 0, updated: 0, linked: 0, skipped: 0, rows: [] });
  assert.deepEqual([found(id, "C01").title, found(id, "C01").version], ["Edited here", 2]);
});

test("TB-055b AC37 then AC36 (the rebase trap): an edit of a mapped field here, an apply with the row as before, then a row change is edited-here and never changed", async () => {
  const { id, path } = await ready([["C01", "First"]]);
  await applied(id);
  await edit(id, "C01", { priority: "low" });
  const quiet = await preview(id);
  assert.equal(classes(quiet).C01, "unchanged", "criterion 37: the row is as at the last apply");
  await applied(id, quiet);
  assert.equal(found(id, "C01").priority, "low");
  await rewrite(path, [["C01", "Changed in file"]]);
  const later = await preview(id);
  assert.equal(classes(later).C01, "edited-here");
  assert.deepEqual(await applied(id, later), { created: 0, updated: 0, linked: 0, skipped: 0, rows: [] });
  assert.deepEqual([found(id, "C01").title, found(id, "C01").priority, found(id, "C01").version], ["First", "low", 2], "the tester's work survives");
});

test("TB-055b section 3 (unmapped edit): an edit of an unmapped field is unchanged and refreshes the link on apply; a later row change is changed, the mapped fields take the row and the unmapped edit stays", async () => {
  const { id, path } = await ready([["C01", "First"]]);
  await applied(id);
  await edit(id, "C01", { owner: "zed", folder: "Auth" });
  const quiet = await preview(id);
  assert.equal(classes(quiet).C01, "unchanged");
  assert.deepEqual(await applied(id, quiet), { created: 0, updated: 0, linked: 1, skipped: 0, rows: [] });
  await rewrite(path, [["C01", "From file", "high"]]);
  const view = await preview(id);
  assert.equal(classes(view).C01, "changed");
  assert.deepEqual(view.rows[0].differs, ["title", "priority"]);
  assert.equal((await applied(id, view)).updated, 1);
  const after = found(id, "C01");
  assert.deepEqual([after.title, after.priority, after.owner, after.folder, after.version], ["From file", "high", "zed", "Auth", 3]);
});

// ---------- 38, 39, 40: first apply onto existing cases, missing ----------

test("TB-055b AC38: a hand-made case equal to the row is unchanged and linked by apply; one that differs is key-exists and apply leaves it", async () => {
  const { id, path } = await ready([["H01", "Equal"], ["H02", "Theirs"]]);
  seed(id, { key: "H01", title: "Equal", priority: "medium" });
  seed(id, { key: "H02", title: "Mine" });
  const view = await preview(id);
  assert.deepEqual(classes(view), { H01: "unchanged", H02: "key-exists" });
  assert.deepEqual(view.rows.find((item: Json) => item.key === "H02").differs, ["title"]);
  assert.deepEqual(await applied(id, view), { created: 0, updated: 0, linked: 1, skipped: 0, rows: [] });
  assert.deepEqual(versions(id), { H01: 1, H02: 1 });
  assert.equal(found(id, "H02").title, "Mine");
  assert.deepEqual(links(id).map((item) => item.case_id), [found(id, "H01").id]);
  await rewrite(path, [["H02", "Theirs"]]);
  assert.deepEqual(classes(await preview(id)), { H02: "key-exists", H01: "missing" }, "linked by the first apply, so now missing");
});

test("TB-055b AC39, AC40: only a linked case is missing (row null, after the sheet rows, ordered by key, counted); a hand-made, a file-imported and an AI case are never missing; apply deletes and changes nothing", async () => {
  const { id, path } = await ready([["L02", "Two"], ["L01", "One"], ["L03", "Three"]]);
  seed(id, { key: "M01", title: "By hand" });
  seed(id, { key: "F01", title: "By file" }, "import");
  seed(id, { key: "A01", title: "By AI" }, "ai");
  await applied(id);
  await rewrite(path, [["L02", "Two"], ["N01", "New"]]);
  const view = await preview(id);
  assert.deepEqual(view.rows.map((item: Json) => [item.key, item.class]), [["L02", "unchanged"], ["N01", "new"], ["L01", "missing"], ["L03", "missing"]]);
  assert.deepEqual(view.rows.slice(2).map((item: Json) => [item.row, item.title, item.differs, item.errors, item.warnings]), [
    [null, "One", [], [], []],
    [null, "Three", [], [], []],
  ]);
  assert.equal(view.counts.missing, 2);
  const before = versions(id);
  const result = await applied(id, view);
  assert.deepEqual([result.created, result.updated, result.skipped], [1, 0, 0]);
  assert.deepEqual(versions(id), { ...before, N01: 1 });
  assert.equal(links(id).length, 4, "a missing case keeps its link: L01, L02, L03 and N01");
  await rewrite(path, []);
  assert.deepEqual(Object.keys(classes(await preview(id))).sort(), ["L01", "L02", "L03", "N01"], "an empty sheet: every linked case, no other");
});

test("TB-055b AC31: a check of a linked project writes no case, version, link or audit entry", async () => {
  const { id, path } = await ready([["C01", "First"], ["C02", "Second"]]);
  await applied(id);
  await edit(id, "C02", { title: "Edited here" });
  await rewrite(path, [["C01", "Renamed"], ["C02", "Renamed too"], ["C03", "New"]]);
  const before = snapshot(id);
  assert.deepEqual(classes(await preview(id)), { C01: "changed", C02: "edited-here", C03: "new" });
  assert.equal(snapshot(id), before);
});

// ---------- 41: a case saved between the check and the apply ----------

test("TB-055b AC41: a changed case saved after the check is reported edited-here, left as it is, and the other rows apply", async () => {
  const { id, path } = await ready([["C01", "First"], ["C02", "Second"]]);
  await applied(id);
  await rewrite(path, [["C01", "File 1"], ["C02", "File 2"], ["C03", "Third"]]);
  const view = await preview(id);
  assert.deepEqual(classes(view), { C01: "changed", C02: "changed", C03: "new" });
  await edit(id, "C01", { title: "Saved here after the check" });
  const result = await applied(id, view);
  assert.deepEqual(result, { created: 1, updated: 1, linked: 0, skipped: 1, rows: [{ row: 2, key: "C01", class: "edited-here" }] });
  assert.deepEqual([found(id, "C01").title, found(id, "C01").version], ["Saved here after the check", 2]);
  assert.deepEqual([found(id, "C02").title, found(id, "C02").version, found(id, "C03").version], ["File 2", 2, 1]);
  assert.deepEqual((await audits(id, "workbook.apply"))[0]!.detail, { projectId: id, fileName: "team.xlsx", created: 1, updated: 1, linked: 0, skipped: 1 });
});

test("TB-055b AC41: a new row whose key was taken by hand after the check is reported key-exists and not overwritten", async () => {
  const { id } = await ready([["C01", "File"], ["C02", "Second"]]);
  const view = await preview(id);
  const mine = seed(id, { key: "C01", title: "Made by hand" });
  const result = await applied(id, view);
  assert.deepEqual(result, { created: 1, updated: 0, linked: 0, skipped: 1, rows: [{ row: 2, key: "C01", class: "key-exists" }] });
  assert.deepEqual([found(id, "C01").id, found(id, "C01").title, found(id, "C01").source], [mine.id, "Made by hand", "manual"]);
  assert.equal(links(id).length, 1);
});

test("TB-055b AC41: a requirement deleted after the check makes the new row invalid with unknown-requirement, and the other rows apply", async () => {
  const id = (await local.call("POST", "/projects", { json: { name: unique("Apply requirements") } })).json.id as string;
  const gone = (await api("POST", `/projects/${id}/requirements`, { key: "REQ-1", title: "Gone" })).json.id as string;
  assert.equal((await api("POST", `/projects/${id}/requirements`, { key: "REQ-2", title: "Stays" })).status, 201);
  const path = join(files, String(++counter), "team.xlsx");
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, await writeExcelFile([{ sheet: SHEET, data: [["Case ID", "Title", "Reqs"], ["R01", "Linked to gone", "REQ-1"], ["R02", "Linked to stays", "REQ-2"], ["R03", "No link", "REQ-2"]] }] as never).toBuffer());
  assert.equal((await api("PUT", `/projects/${id}/workbook`, { path })).status, 200);
  assert.equal((await api("PUT", `/projects/${id}/workbook/mapping`, { sheet: SHEET, mapping: { key: "Case ID", title: "Title", requirementKeys: "Reqs" } })).status, 200);
  const view = await preview(id);
  assert.deepEqual(classes(view), { R01: "new", R02: "new", R03: "new" }, "control: the requirements exist at check time");
  assert.equal((await api("DELETE", `/requirements/${gone}`)).status, 204);
  const result = await applied(id, view);
  assert.deepEqual(result, { created: 2, updated: 0, linked: 0, skipped: 1, rows: [{ row: 2, key: "R01", class: "invalid", code: "unknown-requirement" }] });
  assert.equal(listCases(local.db, id).some((item) => item.key === "R01"), false);
  assert.deepEqual(found(id, "R02").requirementKeys, ["REQ-2"]);
});

// ---------- 42: one read or apply at a time ----------

test("TB-055b AC42: while a read or apply of the project holds the lock, apply and check answer 409 workbook-busy and write nothing; after the release the same preview id still applies", async () => {
  const { id } = await ready([["C01", "First"]]);
  const view = await preview(id);
  const before = snapshot(id);
  let release!: () => void;
  const held = workbookLocked(id, () => new Promise<void>((done) => (release = done)));
  try {
    const busy = await send(id, { previewId: view.previewId });
    assert.deepEqual([busy.status, busy.json], [409, { error: "workbook-busy" }]);
    assert.deepEqual([(await check(id)).status, (await check(id)).json], [409, { error: "workbook-busy" }]);
    assert.equal(snapshot(id), before, "nothing written");
    assert.deepEqual(code(await send(id, {})), [400, "required", "previewId"], "a bad body is answered before the lock is looked at");
    // another project is not blocked
    const other = await ready([["O01", "Other"]]);
    assert.equal((await check(other.id)).status, 200);
  } finally {
    release();
    await held;
  }
  assert.deepEqual(await applied(id, view), { created: 1, updated: 0, linked: 0, skipped: 0, rows: [] });
  assert.equal(found(id, "C01").version, 1);
});

// ---------- 43: a preview id is used once ----------

test("TB-055b AC43: the same preview id applied twice answers 404 preview-missing the second time, with no new version", async () => {
  const { id, path } = await ready([["C01", "First"]]);
  await applied(id);
  await rewrite(path, [["C01", "Renamed"]]);
  const view = await preview(id);
  assert.equal((await send(id, { previewId: view.previewId })).status, 200);
  const before = snapshot(id);
  const again = await send(id, { previewId: view.previewId });
  assert.deepEqual([again.status, again.json], [404, { error: "preview-missing" }]);
  assert.equal(snapshot(id), before);
  assert.equal(found(id, "C01").version, 2);
});

test("TB-055b AC43: a replaced id, an id after a mapping change, after a path change, after the source is removed, an id of another project and an unknown id answer 404 preview-missing", async () => {
  const { id, path } = await ready([["C01", "First"]]);
  const first = await preview(id);
  const second = await preview(id);
  assert.notEqual(first.previewId, second.previewId);
  const replaced = await send(id, { previewId: first.previewId });
  assert.deepEqual([replaced.status, replaced.json], [404, { error: "preview-missing" }], "replaced by a newer check");
  const other = await ready([["C01", "Other"]]);
  assert.equal((await send(other.id, { previewId: second.previewId })).status, 404, "another project's apply with this project's id");
  assert.equal((await send(id, { previewId: GONE })).status, 404, "an id that never existed");
  assert.equal((await api("PUT", `/projects/${id}/workbook/mapping`, { sheet: SHEET, mapping: { ...MAP, owner: "Owner" } })).status, 200);
  assert.deepEqual(code(await send(id, { previewId: second.previewId })), [404, "preview-missing", undefined], "after a mapping change");
  const third = await preview(id);
  assert.equal((await api("PUT", `/projects/${id}/workbook`, { path })).status, 200);
  assert.deepEqual(code(await send(id, { previewId: third.previewId })), [404, "preview-missing", undefined], "after a path change");
  const fourth = await preview(id);
  assert.equal((await api("DELETE", `/projects/${id}/workbook`)).status, 204);
  assert.deepEqual(code(await send(id, { previewId: fourth.previewId })), [404, "preview-missing", undefined], "after the source is removed");
  assert.deepEqual(code(await send(id, { previewId: "x".repeat(64) })), [404, "preview-missing", undefined], "64 characters is the longest id asked for");
  assert.equal(listCases(local.db, id).length, 0, "nothing was written by any of them");
  assert.equal(listCases(local.db, other.id).length, 0);
});

test("TB-055b AC43: a project with no source answers a well-formed apply with 404 preview-missing", async () => {
  const id = (await local.call("POST", "/projects", { json: { name: unique("No source") } })).json.id as string;
  assert.deepEqual(code(await send(id, { previewId: GONE })), [404, "preview-missing", undefined]);
});

// ---------- 58-style input checks of the new route ----------

test("TB-055b: a body with no previewId, a number, an empty string, null, a list or a 65-character id answers 400 required for previewId, and writes nothing", async () => {
  const { id } = await ready([["C01", "First"]]);
  const view = await preview(id);
  const before = snapshot(id);
  for (const body of [{}, { previewId: 5 }, { previewId: "" }, { previewId: null }, { previewId: [view.previewId] }, { previewId: "x".repeat(65) }, { id: view.previewId }])
    assert.deepEqual(code(await send(id, body)), [400, "required", "previewId"], JSON.stringify(body).slice(0, 60));
  assert.equal(snapshot(id), before);
  assert.equal((await send(id, { previewId: view.previewId })).status, 200, "control: the preview is still there, a refusal does not consume it");
  const none = (await local.call("POST", "/projects", { json: { name: unique("No source body") } })).json.id as string;
  assert.deepEqual(code(await send(none, {})), [400, "required", "previewId"], "the body is checked before the source");
});

test("TB-055b: in local mode an unknown project answers 404 on apply, whatever the body", async () => {
  for (const body of [undefined, {}, { previewId: GONE }, { previewId: 5 }]) assert.equal((await send(GONE, body)).status, 404, JSON.stringify(body));
});

// ---------- 55, 56: conflict copies and file time ----------

test("TB-055b AC55: the check lists name-DESKTOP-ABC.xlsx and name (1).xlsx with their modified times and the chosen file's own time; a listed file that cannot be opened is still listed", async () => {
  const { id, path, folder } = await ready([["C01", "First"]]);
  const stamp = (name: string, iso: string) => utimes(join(folder, name), new Date(iso), new Date(iso));
  await writeFile(join(folder, "team-DESKTOP-ABC.xlsx"), "not a workbook");
  await writeFile(join(folder, "team (1).xlsx"), "not a workbook");
  await stamp("team-DESKTOP-ABC.xlsx", "2026-02-03T04:05:06.000Z");
  await stamp("team (1).xlsx", "2026-02-04T05:06:07.000Z");
  await stamp("team.xlsx", "2026-01-02T03:04:05.000Z");
  if (posix && process.getuid?.() !== 0) await chmod(join(folder, "team-DESKTOP-ABC.xlsx"), 0o000);
  const view = await preview(id);
  assert.equal(view.modifiedAt, (await lstat(path)).mtime.toISOString());
  assert.equal(view.modifiedAt, "2026-01-02T03:04:05.000Z");
  assert.deepEqual(view.conflictCopies, [
    { name: "team (1).xlsx", modifiedAt: "2026-02-04T05:06:07.000Z" },
    { name: "team-DESKTOP-ABC.xlsx", modifiedAt: "2026-02-03T04:05:06.000Z" },
  ]);
  assert.deepEqual(classes(view), { C01: "new" }, "the copies' content is not read");
});

test("TB-055b AC55: a folder with no copy answers an empty list, and the file time is a valid ISO time", async () => {
  const { id } = await ready([["C01", "First"]]);
  const view = await preview(id);
  assert.deepEqual(view.conflictCopies, []);
  assert.match(view.modifiedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
});

test("TB-055b AC56: the lock file, a csv, a file of another name, a folder and a symbolic link are never listed", async () => {
  const { id, folder } = await ready([["C01", "First"]]);
  for (const name of ["~$team.xlsx", "team.csv", "other.xlsx", "teamwork.xlsx"]) await writeFile(join(folder, name), "x");
  await mkdir(join(folder, "team (2).xlsx"));
  if (posix) {
    await writeFile(join(folder, "target.xlsx"), "x");
    await symlink(join(folder, "target.xlsx"), join(folder, "team-link.xlsx"));
  }
  await writeFile(join(folder, "team-real.xlsx"), "x");
  const view = await preview(id);
  assert.deepEqual(view.conflictCopies.map((item: Json) => item.name), ["team-real.xlsx"], "only the control file is listed");
});

// ---------- 60, 61: audit ----------

test("TB-055b AC60: an apply writes exactly one workbook.apply entry with the project id, the base name and the counts, and no key, title or folder path", async () => {
  const { id, path, folder } = await ready([["SECRET-KEY-1", "Distinctive title one"]]);
  const first = await audits(id, "workbook.apply");
  assert.equal(first.length, 0);
  await applied(id);
  await rewrite(path, [["SECRET-KEY-1", "Distinctive title two"], ["SECRET-KEY-2", "Distinctive title three"]]);
  const view = await preview(id);
  const result = await applied(id, view);
  const entries = await audits(id, "workbook.apply");
  assert.equal(entries.length, 2, "one entry for each apply");
  assert.deepEqual(entries[0]!.detail, { projectId: id, fileName: "team.xlsx", created: result.created, updated: result.updated, linked: result.linked, skipped: result.skipped });
  assert.deepEqual([result.created, result.updated], [1, 1]);
  const text = JSON.stringify(entries.map((entry) => entry.detail));
  for (const leak of ["SECRET-KEY", "Distinctive", folder, "/"]) assert.equal(text.includes(leak), false, "the entry holds no " + leak);
  assert.equal((await send(id, { previewId: view.previewId })).status, 404);
  assert.equal((await audits(id, "workbook.apply")).length, 2, "a refused apply writes none");
});

test("TB-055b AC61: setting the path writes one workbook.connect entry and removing the source one workbook.disconnect, each with the project id and the base name; removing with no source writes none", async () => {
  const { id, folder } = await ready([["C01", "First"]]);
  assert.deepEqual((await audits(id, "workbook.connect")).map((entry) => entry.detail), [{ projectId: id, fileName: "team.xlsx" }], "the setup's PUT");
  const second = join(folder, "second.xlsx");
  await writeFile(second, await book([["C01", "First"]]));
  assert.equal((await api("PUT", `/projects/${id}/workbook`, { path: second })).status, 200);
  assert.deepEqual((await audits(id, "workbook.connect")).map((entry) => entry.detail), [{ projectId: id, fileName: "second.xlsx" }, { projectId: id, fileName: "team.xlsx" }]);
  assert.equal((await api("PUT", `/projects/${id}/workbook`, { path: join(folder, "nowhere.xlsx") })).status, 400);
  assert.equal((await audits(id, "workbook.connect")).length, 2, "a refused path writes none");
  assert.equal((await api("DELETE", `/projects/${id}/workbook`)).status, 204);
  assert.deepEqual((await audits(id, "workbook.disconnect")).map((entry) => entry.detail), [{ projectId: id, fileName: "second.xlsx" }]);
  assert.equal((await api("DELETE", `/projects/${id}/workbook`)).status, 204);
  assert.equal((await audits(id, "workbook.disconnect")).length, 1, "no source, no entry");
  assert.equal(JSON.stringify([...(await audits(id, "workbook.")) ].map((entry) => entry.detail)).includes(folder), false, "no folder path");
});

// ---------- 59 with links ----------

test("TB-055b AC59: removing the source removes the project's links and leaves every case; a new path keeps the links", async () => {
  const { id, path, folder } = await ready([["C01", "First"], ["C02", "Second"]]);
  await applied(id);
  assert.equal(links(id).length, 2);
  const moved = join(folder, "moved.xlsx");
  await writeFile(moved, await book([["C01", "First renamed"], ["C02", "Second"]]));
  assert.equal((await api("PUT", `/projects/${id}/workbook`, { path: moved })).status, 200);
  assert.equal(links(id).length, 2, "the links survive a change of path");
  assert.deepEqual(classes(await preview(id)), { C01: "changed", C02: "unchanged" }, "and keep their meaning");
  const before = versions(id);
  assert.equal((await api("DELETE", `/projects/${id}/workbook`)).status, 204);
  assert.equal(links(id).length, 0);
  assert.deepEqual(versions(id), before, "every case is unchanged");
  assert.equal(listCases(local.db, id).length, 2);
  // Reconnect: a case that differs from its row is key-exists until it matches, as the plan says.
  assert.equal((await api("PUT", `/projects/${id}/workbook`, { path })).status, 200);
  assert.equal((await api("PUT", `/projects/${id}/workbook/mapping`, { sheet: SHEET, mapping: MAP })).status, 200);
  await rewrite(path, [["C01", "Differs"], ["C02", "Second"]]);
  assert.deepEqual(classes(await preview(id)), { C01: "key-exists", C02: "unchanged" });
});

// ---------- 57: hosted ----------

test("TB-055b AC57: on a hosted instance every account (admin, Lead, Member, Viewer, external) gets 404 on apply, a bad body included; the accounts read the project, and no link is written", async () => {
  const id = (await hosted.call("POST", "/projects", { cookie: cookies.admin, json: { name: unique("Hosted apply"), lead: "admin" } })).json.id as string;
  for (const [username, roleId] of [["zlead", "lead"], ["zmember", "member"], ["zview", "viewer"], ["zclient", "viewer"]] as const) setMember(hosted.db, id, { username, roleId });
  for (const account of ["admin", "zlead", "zmember", "zview", "zclient"]) {
    const control = await hosted.call("GET", `/projects/${id}`, { cookie: cookies[account]! });
    assert.equal(control.status, 200, account + " can read the project, so a 404 below is the route's");
    for (const body of [{ previewId: GONE }, {}, { previewId: 5 }, undefined]) {
      const reply = await hosted.call("POST", `/projects/${id}/workbook/apply`, { cookie: cookies[account]!, json: body });
      assert.equal(reply.status, 404, `${account} ${JSON.stringify(body)}`);
    }
  }
  assert.equal(all(hosted.db, "SELECT * FROM workbook_links").length, 0, "no link row on a hosted instance");
  assert.equal(all(hosted.db, "SELECT * FROM workbook_sources").length, 0);
  assert.equal(all(hosted.db, "SELECT * FROM audit_log WHERE action LIKE 'workbook.%'").length, 0, "no workbook audit entry");
});
