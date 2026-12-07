// TB-055c: the cases export as a new workbook (`layout=workbook`), criteria 24-29 of TB-055, over HTTP on one local and one hosted
// server in this process. A file is read back with the 055a reader (`readWorkbook`, sheet "Cases", header row 1, columns = the 23
// headers), so a cell is found by its header and its text is what a person sees; the sheet XML is read raw only to prove that no
// cell is a formula (27). The 23 headers are written out here, not imported, so a change of the product's list fails a test.
// Criterion 29 is pinned two ways: CSV, JSON and the XLSX cells against text written by hand from `rowsFromCases` at base 30fb346,
// and the uncompressed zip entries against a fresh `exportCases` (zip entries carry the current time, so the zipped bytes differ
// from one export to the next, today as well). The round trip sets the exported file as the project's workbook source and maps every
// header back (055a). Files are written to a scratch folder outside the data directory. No sleeps.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { inflateRawSync } from "node:zlib";
import { CASE_HEADERS, exportCases, readWorkbook, useTestDeadline } from "@test-bench/cases";
import { bootstrapAdmin, canonicalCases, type Db, listAudit, listCases, openDb, prepareDataDir, setMember, setTesterName } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

useTestDeadline();

const PASSWORD = "temporary password 1";
const GONE = "00000000-0000-4000-8000-000000000000";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const HEADERS = [
  "Key", "Title", "Folder", "Category", "Priority", "Status", "Owner", "Preconditions", "Steps", "Expected results", "Objective", "Test data",
  "Postconditions", "Tags", "Requirements", "Risks", "Execution type", "Estimate (min)", "Result", "Executed on", "Executed by", "Defect", "Note",
];
const RESULT = ["Result", "Executed on", "Executed by", "Defect", "Note"];
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  bytes: Buffer;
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
          const bytes = Buffer.concat(chunks);
          done({ status: res.statusCode ?? 0, headers: res.headers, bytes, json: bytes.length && String(res.headers["content-type"] ?? "").includes("json") ? JSON.parse(bytes.toString("utf8")) : null });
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

/** Every file of a zip (XLSX), uncompressed, through the central directory (as `unzip` of tb051b-hosted.test.ts, for all entries). */
function entries(zip: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let at = zip.readUInt32LE(end + 16);
  for (let i = zip.readUInt16LE(end + 10); i > 0; i--) {
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const skip = nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + size);
    out.set(zip.toString("utf8", at + 46, at + 46 + nameLength), method === 8 ? inflateRawSync(data) : data);
    at += 46 + skip;
  }
  return out;
}

// ---------- harness ----------

let base = "";
let files = "";
let local: Instance;
let hosted: Instance;
let counter = 0;
const unique = (label: string) => `${label} ${++counter}`;
const api = (method: string, path: string, json?: unknown) => local.call(method, path, { json });
const body = (reply: Reply) => reply.bytes.toString("utf8");
const code = (reply: Reply): [number, string | undefined, string | undefined] => [reply.status, reply.json?.error, reply.json?.field];
const exportOf = (project: string, query: string, instance = local, cookie?: string) => instance.call("GET", `/projects/${project}/cases/export?${query}`, { cookie });
const workbookOf = (project: string, cycle?: string, extra = "") => exportOf(project, `format=xlsx&layout=workbook${cycle === undefined ? "" : "&cycleId=" + cycle}${extra}`);

async function project(name: string) {
  const reply = await api("POST", "/projects", { name: unique(name) });
  assert.equal(reply.status, 201, JSON.stringify(reply.json));
  return reply.json.id as string;
}
async function make(id: string, input: Record<string, unknown>): Promise<string> {
  const reply = await api("POST", `/projects/${id}/cases`, input);
  assert.equal(reply.status, 201, `case ${input.key}: ${body(reply)}`);
  return reply.json.id as string;
}
async function cycle(id: string, caseIds: string[], tester = "Ana"): Promise<string> {
  const reply = await api("POST", `/projects/${id}/cycles`, { name: unique("Cycle"), tester, caseIds, includeDrafts: true });
  assert.equal(reply.status, 201, JSON.stringify(reply.json));
  return reply.json.id as string;
}
async function save(cycleId: string, results: Array<Record<string, unknown>>) {
  const reply = await api("POST", `/cycles/${cycleId}/results`, { results });
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
}
const itemOf = async (cycleId: string, caseId: string): Promise<Json> => (await api("GET", `/cycles/${cycleId}`)).json.items.find((item: Json) => item.caseId === caseId);

interface Sheet {
  path: string;
  /** Visible sheet names of the file. */
  sheets: string[];
  header: string[] | null;
  warnings: Json[];
  rows: Array<Record<string, string>>;
}
/** The file, written outside the data directory and read back with the 055a reader by `headers` (default the 23). */
async function read(bytes: Buffer, headers: string[] = HEADERS): Promise<Sheet> {
  const path = join(files, `${++counter}.xlsx`);
  await writeFile(path, bytes);
  const result = await readWorkbook(path, { sheet: "Cases", headerRow: 1, columns: headers }, { dataDir: local.dir });
  assert.ok(result.ok, "the reader opens the export: " + JSON.stringify(result));
  const { read: found } = result;
  assert.equal(found.columns.length, headers.length, "every header is a column of the sheet: " + JSON.stringify(found.header));
  return { path, sheets: found.sheets, header: found.header, warnings: found.warnings, rows: found.rows.map((item) => Object.fromEntries(headers.map((name, index) => [name, item.cells[index]!]))) };
}

const A01 = {
  key: "A-01", title: "Sign in with a saved card", folder: "Mid", category: "security", priority: "high", status: "draft", owner: "Olu",
  preconditions: ["An account exists", "The card is saved"],
  steps: [{ action: "Open the page", expected: "The page loads" }, { action: "Press Pay", expected: "A receipt shows" }],
  objective: "Prove the pay path", testData: ["card: 4111", "user: ana"], postconditions: ["Receipt is stored", "Cart is empty"], tags: ["smoke", "pay"],
  requirementKeys: ["REQ-1", "REQ-2"], riskKeys: ["RISK-1", "RISK-2"], executionType: "automation_candidate", estimateMinutes: 30,
};
const B02 = { key: "B-02", title: "Refund a payment", folder: "Zeta" };
const A10 = { key: "A-10", title: "Print a receipt", folder: "Alpha" };

interface Fixture {
  id: string;
  cycle: string;
  other: string;
  otherCycle: string;
  ids: { a01: string; a10: string; b02: string };
  executedAt: string;
}
let fx: Fixture;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-055c-"));
  files = join(base, "files");
  await mkdir(files, { recursive: true });
  local = await start(base, "local", false);
  hosted = await start(base, "hosted", true);
  // Local mode names the executor of a saved result from the install's tester name.
  setTesterName(local.db, "Ana");

  // Folder order (Alpha, Mid, Zeta) is A-10, A-01, B-02; key order is A-01, A-10, B-02.
  const id = await project("Export");
  for (const key of ["REQ-1", "REQ-2"]) assert.equal((await api("POST", `/projects/${id}/requirements`, { key, title: "Req " + key })).status, 201);
  const ids = { b02: await make(id, B02), a01: await make(id, A01), a10: await make(id, A10) };
  const cycleId = await cycle(id, [ids.a01, ids.b02]);
  await save(cycleId, [{ caseId: ids.a01, status: "failed", note: "Broke at step 2", defectKey: "BUG-7" }]);
  const item = await itemOf(cycleId, ids.a01);
  assert.equal(item.status, "failed", "setup: the result is saved");
  assert.equal(item.executedByName, "Ana", "setup: the tester is the executor");
  const other = await project("Other");
  const otherCase = await make(other, { key: "O-01", title: "Other case" });
  fx = { id, cycle: cycleId, other, otherCycle: await cycle(other, [otherCase]), ids, executedAt: item.executedAt };
}, { timeout: 60_000 });

after(async () => {
  await local?.close();
  await hosted?.close();
  await rm(base, { recursive: true, force: true });
});

// ---------- criteria 24, 25 ----------

test("TB-055c AC24: the file is one sheet \"Cases\" with the 23 headers, one row per case in key order, and the last five columns hold the cycle's item", async () => {
  const audits = listAudit(local.db, 500).length;
  const reply = await workbookOf(fx.id, fx.cycle);
  assert.equal(reply.status, 200, body(reply).slice(0, 200));
  assert.equal(reply.headers["content-type"], XLSX);
  assert.match(String(reply.headers["content-disposition"]), /-cases-\d{4}-\d{2}-\d{2}\.xlsx"/);
  const sheet = await read(reply.bytes);
  assert.deepEqual(sheet.sheets, ["Cases"], "one sheet");
  assert.deepEqual(sheet.header, HEADERS, "the header row, exactly and in order");
  assert.deepEqual(sheet.rows.map((row) => row.Key), ["A-01", "A-10", "B-02"], "key order, not folder order");
  const [a01, a10, b02] = sheet.rows;
  assert.deepEqual(a01, {
    Key: "A-01", Title: A01.title, Folder: "Mid", Category: "security", Priority: "high", Status: "draft", Owner: "Olu",
    Preconditions: "An account exists\nThe card is saved", Steps: "1. Open the page\n2. Press Pay", "Expected results": "1. The page loads\n2. A receipt shows",
    Objective: "Prove the pay path", "Test data": "card: 4111\nuser: ana", Postconditions: "Receipt is stored\nCart is empty", Tags: "smoke\npay",
    Requirements: "REQ-1\nREQ-2", Risks: "RISK-1\nRISK-2", "Execution type": "automation_candidate", "Estimate (min)": "30",
    Result: "failed", "Executed on": fx.executedAt, "Executed by": "Ana", Defect: "BUG-7", Note: "Broke at step 2",
  });
  // A case in the cycle and left untested: its status and nothing else; a case outside the cycle: five blank cells.
  assert.deepEqual(RESULT.map((name) => b02![name]), ["untested", "", "", "", ""]);
  assert.deepEqual(RESULT.map((name) => a10![name]), ["", "", "", "", ""]);
  // The cases without steps, lists or an estimate give empty cells, not "[]" or "null".
  assert.deepEqual([b02!.Steps, b02!["Expected results"], b02!.Preconditions, b02!.Tags, b02!["Estimate (min)"], b02!["Execution type"], b02!.Category, b02!.Status], ["", "", "", "", "", "manual", "functional", "ready"]);
  assert.equal(listAudit(local.db, 500).length, audits, "the export writes no audit entry");
});

test("TB-055c AC24: Result is passed, failed, blocked, skipped or untested, as saved", async () => {
  const id = await project("Statuses");
  const statuses = ["passed", "failed", "blocked", "skipped", "untested"];
  const cases = new Map<string, string>();
  for (const [index, status] of statuses.entries()) cases.set(status, await make(id, { key: `S-0${index + 1}`, title: "Status " + status }));
  const cycleId = await cycle(id, [...cases.values()]);
  await save(cycleId, statuses.filter((status) => status !== "untested").map((status) => ({ caseId: cases.get(status), status })));
  const sheet = await read((await workbookOf(id, cycleId)).bytes);
  assert.deepEqual(sheet.rows.map((row) => [row.Key, row.Result]), statuses.map((status, index) => [`S-0${index + 1}`, status]));
  const executed = sheet.rows.map((row) => row["Executed on"] !== "");
  assert.deepEqual(executed, [true, true, true, true, false], "a saved item has its time, an untested one none");
});

test("TB-055c AC25: without cycleId, and with an empty cycleId, the five result columns exist and every cell in them is empty", async () => {
  const withCycle = await read((await workbookOf(fx.id, fx.cycle)).bytes);
  assert.equal(withCycle.rows.find((row) => row.Key === "A-01")!.Result, "failed", "control: the same project gives a result when a cycle is named");
  for (const query of [undefined, ""]) {
    const reply = await workbookOf(fx.id, query);
    assert.equal(reply.status, 200, `cycleId=${JSON.stringify(query)}: ${body(reply).slice(0, 200)}`);
    const sheet = await read(reply.bytes);
    assert.deepEqual(sheet.header, HEADERS);
    assert.deepEqual(sheet.rows.map((row) => row.Key), ["A-01", "A-10", "B-02"]);
    for (const row of sheet.rows) assert.deepEqual(RESULT.map((name) => row[name]), ["", "", "", "", ""], `${row.Key} with cycleId=${JSON.stringify(query)}`);
  }
});

// ---------- criterion 26 ----------

test("TB-055c AC26: a cycle that does not exist, is not an id, or belongs to another project is refused with 400 cycleId / invalid and no file", async () => {
  const control = await workbookOf(fx.other, fx.otherCycle);
  assert.equal(control.status, 200, "control: that cycle exports from its own project");
  assert.equal(control.headers["content-type"], XLSX);
  for (const [label, id] of [["a random UUID", GONE], ["not an id", "not-a-uuid"], ["another project's cycle", fx.otherCycle], ["a space", "%20"]] as const) {
    const reply = await workbookOf(fx.id, id);
    assert.deepEqual(code(reply), [400, "invalid", "cycleId"], label + ": " + body(reply).slice(0, 200));
    assert.match(String(reply.headers["content-type"]), /json/, label + ": a JSON error, not a file");
    assert.ok(!body(reply).startsWith("PK"), label + ": no xlsx bytes");
  }
  // The same error for an unknown and a foreign id: the reply does not say which ids exist.
  assert.deepEqual((await workbookOf(fx.id, GONE)).json, (await workbookOf(fx.id, fx.otherCycle)).json);
});

// ---------- criterion 27 ----------

test("TB-055c AC27: text that starts with = + - or @ is a text cell with exactly that text, never a formula", async () => {
  const id = await project("Formulas");
  const triggers = ["=1+1", "+cmd", "-2+3", "@SUM(A1)"];
  const ids = [];
  for (const [index, text] of triggers.entries()) {
    const steps = index === 0 ? [{ action: "@SUM(A1)", expected: "+cmd" }] : [];
    ids.push(await make(id, { key: `F-0${index + 1}`, title: text, owner: text, objective: text, steps }));
  }
  const cycleId = await cycle(id, ids);
  // The criterion's case saves the note -2+3; the others save a different trigger each.
  const notes = ["-2+3", "=1+1", "@SUM(A1)", "+cmd"];
  await save(cycleId, ids.map((caseId, index) => ({ caseId, status: "failed", note: notes[index] })));
  const reply = await workbookOf(id, cycleId);
  assert.equal(reply.status, 200, body(reply).slice(0, 200));
  const sheet = await read(reply.bytes);
  const first = sheet.rows.find((row) => row.Key === "F-01")!;
  assert.equal(first.Title, "=1+1");
  assert.equal(first.Note, "-2+3");
  assert.equal(first.Steps, "1. @SUM(A1)");
  assert.equal(first["Expected results"], "1. +cmd");
  // Every trigger character at the start of a plain cell (Title, Owner, Objective) comes back exactly, with no ' prefix.
  for (const [index, text] of triggers.entries()) {
    const row = sheet.rows.find((item) => item.Key === `F-0${index + 1}`)!;
    assert.deepEqual([row.Title, row.Owner, row.Objective, row.Note], [text, text, text, notes[index]], `F-0${index + 1}`);
  }
  // A formula with no cached value reads as empty and with a warning; there is none.
  assert.deepEqual(sheet.warnings, [], "no cell is a formula without a cached value");
  const parts = entries(reply.bytes);
  const xml = parts.get("xl/worksheets/sheet1.xml")?.toString("utf8") ?? "";
  assert.ok(xml.includes("<sheetData>"), "the sheet XML was found");
  assert.ok(!/<f[\s>/]/.test(xml), "no <f> element in the sheet XML");
  for (const [name, data] of parts) assert.ok(!/<f[\s>/]/.test(data.toString("utf8")) || name.includes("Content_Types"), `no formula element in ${name}`);
});

// ---------- criterion 28 and the local refusals ----------

test("TB-055c AC28: on a hosted instance an admin, a Lead, a Viewer and an external account are refused layout=workbook with 400 layout / invalid, and still get the unchanged export without it", async () => {
  const cookies: Record<string, string> = {};
  const login = async (username: string) => {
    const reply = await hosted.call("POST", "/auth/login", { json: { username, password: PASSWORD } });
    assert.equal(reply.status, 200, `login ${username}: ${body(reply)}`);
    return String(reply.headers["set-cookie"] ?? "").split(";")[0]!;
  };
  bootstrapAdmin(hosted.db, "admin", PASSWORD);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  cookies.admin = await login("admin");
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const input of [
    { username: "lead.u", password: PASSWORD },
    { username: "viewer.u", password: PASSWORD },
    { username: "client.u", password: PASSWORD, kind: "external", expiresAt: week },
  ]) assert.equal((await hosted.call("POST", "/users", { cookie: cookies.admin, json: input })).status, 201, input.username);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  const created = await hosted.call("POST", "/projects", { cookie: cookies.admin, json: { name: "Hosted export", lead: "lead.u" } });
  assert.equal(created.status, 201, body(created));
  const id = created.json.id as string;
  for (const [username, roleId] of [["viewer.u", "viewer"], ["client.u", "viewer"]] as const) {
    setMember(hosted.db, id, { username, roleId });
  }
  for (const username of ["lead.u", "viewer.u", "client.u"]) cookies[username] = await login(username);
  const made = await hosted.call("POST", `/projects/${id}/cases`, { cookie: cookies.admin, json: { key: "H-01", title: "Hosted case" } });
  assert.equal(made.status, 201, body(made));
  const cycleId = (await hosted.call("POST", `/projects/${id}/cycles`, { cookie: cookies.admin, json: { name: "Hosted cycle", caseIds: [made.json.id] } })).json?.id as string;
  assert.ok(cycleId, "setup: a cycle on the hosted project");

  for (const [who, cookie] of Object.entries(cookies)) {
    const without = await exportOf(id, "format=xlsx", hosted, cookie);
    assert.equal(without.status, 200, `${who} without layout: ${body(without).slice(0, 200)}`);
    assert.equal(without.headers["content-type"], XLSX);
    assert.deepEqual(entries(without.bytes).get("xl/sharedStrings.xml")?.toString("utf8").includes("id"), true, `${who}: the import-format file`);
    for (const query of ["format=xlsx&layout=workbook", `format=xlsx&layout=workbook&cycleId=${cycleId}`, "format=xlsx&layout=", "format=xlsx&layout=other"]) {
      const reply = await exportOf(id, query, hosted, cookie);
      assert.deepEqual(code(reply), [400, "invalid", "layout"], `${who} ${query}: ${body(reply).slice(0, 200)}`);
      assert.ok(!body(reply).startsWith("PK"), `${who} ${query}: no file`);
    }
    // The refusal comes before any cycle lookup: an unknown cycle id answers `layout` too, so no id is learned.
    assert.deepEqual(code(await exportOf(id, `format=xlsx&layout=workbook&cycleId=${GONE}`, hosted, cookie)), [400, "invalid", "layout"], `${who} unknown cycle`);
  }
  assert.equal((await exportOf(id, "format=xlsx&layout=workbook", hosted)).status, 401, "no session: signed out, before the layout is looked at");
});

test("TB-055c: locally, layout= (empty), layout=Workbook and layout=workbook with csv, json, html, docx or pdf are refused with 400 layout / invalid", async () => {
  const queries = [
    "format=xlsx&layout=", "format=xlsx&layout=Workbook", "format=xlsx&layout=workbook%20", "format=xlsx&layout=import",
    ...["csv", "json", "html", "docx", "pdf"].map((format) => `format=${format}&layout=workbook&cycleId=${fx.cycle}`),
  ];
  for (const query of queries) {
    const reply = await exportOf(fx.id, query);
    assert.deepEqual(code(reply), [400, "invalid", "layout"], `${query}: ${body(reply).slice(0, 200)}`);
  }
  // Check order of the contract: the format and the style come before the layout.
  assert.deepEqual(code(await exportOf(fx.id, "format=bogus&layout=workbook")), [400, "invalid", "format"]);
  assert.deepEqual(code(await exportOf(fx.id, "format=xlsx&layout=workbook&style=bogus")), [400, "invalid", "style"]);
  assert.equal((await api("GET", `/projects/${GONE}/cases/export?format=xlsx&layout=workbook`)).status, 404);
  // A control: the same project, cycle and format with the exact value is a file.
  assert.equal((await workbookOf(fx.id, fx.cycle)).status, 200);
  // Other report kinds keep ignoring the layout.
  const report = await api("GET", `/cycles/${fx.cycle}/report?format=html&layout=workbook`);
  assert.equal(report.status, 200);
  assert.match(String(report.headers["content-type"]), /html/);
});

// ---------- criterion 29 ----------

// The expected text is written by hand from rowsFromCases (packages/cases/import/case-model.mjs) at base 30fb346: 18 headers, JSON
// cells for lists and steps, the estimate as a number text, and an empty automation cell that the CSV writer leaves unquoted.
const PIN = {
  key: "PIN-01", title: "Pin case", folder: "Pins", category: "functional", priority: "high", owner: "QA", status: "ready",
  preconditions: ["Logged out"], steps: [{ action: "Open page", expected: "Page opens" }], tags: ["pin"], requirementKeys: [] as string[],
  riskKeys: ["RISK-9"], objective: "Keep the format", testData: ["user: a"], postconditions: ["Clean"], executionType: "manual", estimateMinutes: 7,
};
const PIN_CSV =
  '"id","module","title","category","priority","preconditions_json","steps_json","tags_json","owner","status","requirement_keys_json","risk_keys_json","objective","test_data_json","postconditions_json","execution_type","estimate_minutes","automation_json"\n' +
  '"PIN-01","Pins","Pin case","functional","high","[""Logged out""]","[{""action"":""Open page"",""expected"":""Page opens""}]","[""pin""]","QA","ready","[]","[""RISK-9""]","Keep the format","[""user: a""]","[""Clean""]","manual","7",\n';
const PIN_JSON = `{
  "schemaVersion": 2,
  "cases": [
    {
      "id": "PIN-01",
      "module": "Pins",
      "title": "Pin case",
      "category": "functional",
      "priority": "high",
      "preconditions": [
        "Logged out"
      ],
      "steps": [
        {
          "action": "Open page",
          "expected": "Page opens"
        }
      ],
      "tags": [
        "pin"
      ],
      "owner": "QA",
      "status": "ready",
      "requirementKeys": [],
      "riskKeys": [
        "RISK-9"
      ],
      "objective": "Keep the format",
      "testData": [
        "user: a"
      ],
      "postconditions": [
        "Clean"
      ],
      "executionType": "manual",
      "estimateMinutes": 7,
      "automation": null
    }
  ]
}`;
const PIN_CELLS = ["PIN-01", "Pins", "Pin case", "functional", "high", '["Logged out"]', '[{"action":"Open page","expected":"Page opens"}]', '["pin"]', "QA", "ready", "[]", '["RISK-9"]', "Keep the format", '["user: a"]', '["Clean"]', "manual", "7", ""];

/** The three formats of a project's export without layout: CSV and JSON text, and the XLSX entries. */
async function plain(id: string, query = "") {
  const csv = await exportOf(id, "format=csv" + query);
  const json = await exportOf(id, "format=json" + query);
  const xlsx = await exportOf(id, "format=xlsx" + query);
  for (const reply of [csv, json, xlsx]) assert.equal(reply.status, 200, body(reply).slice(0, 200));
  return { csv: body(csv), json: body(json), xlsx: xlsx.bytes, entries: entries(xlsx.bytes), types: [csv, json, xlsx].map((reply) => reply.headers["content-type"]) };
}
const sameEntries = (left: Map<string, Buffer>, right: Map<string, Buffer>, label: string) => {
  assert.deepEqual([...left.keys()], [...right.keys()], label + ": same entries in the same order");
  for (const [name, data] of left) assert.ok(data.equals(right.get(name)!), `${label}: ${name} is the same`);
};

test("TB-055c AC29: without layout the CSV and the JSON equal the text written by hand, and the XLSX holds the 18 headers and the case's cells", async () => {
  const id = await project("Pin");
  await make(id, PIN);
  const { csv, json, xlsx, entries: parts, types } = await plain(id);
  assert.equal(csv, PIN_CSV);
  assert.equal(json, PIN_JSON);
  assert.deepEqual(types, ["text/csv; charset=utf-8", "application/json; charset=utf-8", XLSX]);
  const sheet = await read(xlsx, [...CASE_HEADERS]);
  assert.deepEqual(sheet.header, [...CASE_HEADERS], "the first row holds the 18 template names");
  assert.equal(CASE_HEADERS.length, 18);
  assert.deepEqual(sheet.sheets, ["Cases"]);
  assert.deepEqual(Object.values(sheet.rows[0]!), PIN_CELLS);
  // The zipped bytes carry the time of the export; the uncompressed files are what must not change.
  const fresh = await exportCases("xlsx", canonicalCases(listCases(local.db, id)));
  sameEntries(parts, entries(fresh.buffer), "a fresh exportCases");
});

test("TB-055c AC29: a cycleId without layout is ignored, also an unknown one; a workbook source on the project changes nothing", async () => {
  const id = await project("Pin source");
  await make(id, PIN);
  const plainRun = await plain(id);
  const withCycle = await plain(id, `&cycleId=${fx.cycle}`);
  const withGone = await plain(id, `&cycleId=${GONE}`);
  for (const run of [withCycle, withGone]) {
    assert.equal(run.csv, plainRun.csv);
    assert.equal(run.json, plainRun.json);
    sameEntries(run.entries, plainRun.entries, "xlsx with cycleId");
  }
  // A source and its mapping set on the project (the exported workbook of another project serves as the team file).
  const team = join(files, `team-${++counter}.xlsx`);
  await writeFile(team, (await workbookOf(fx.id, fx.cycle)).bytes);
  assert.equal((await api("PUT", `/projects/${id}/workbook`, { path: team })).status, 200);
  assert.equal((await api("PUT", `/projects/${id}/workbook/mapping`, { sheet: "Cases", mapping: { key: "Key", title: "Title" } })).status, 200);
  assert.equal((await api("GET", `/projects/${id}/workbook`)).json.source.mapping.key, "Key", "control: the source is set");
  const after = await plain(id);
  assert.equal(after.csv, PIN_CSV);
  assert.equal(after.json, PIN_JSON);
  assert.deepEqual(after.types, plainRun.types);
  sameEntries(after.entries, plainRun.entries, "xlsx with a source");
  // And the layout still works on that project.
  assert.equal((await workbookOf(id)).status, 200);
});

// ---------- round trip ----------

test("TB-055c: the exported workbook is read back by the 055a reader, header by header, and every row is unchanged", async () => {
  const id = await project("Round trip");
  for (const key of ["REQ-1", "REQ-2"]) assert.equal((await api("POST", `/projects/${id}/requirements`, { key, title: "Req " + key })).status, 201);
  const ids = [];
  for (const input of [A01, B02, A10]) ids.push(await make(id, input));
  const cycleId = await cycle(id, ids.slice(0, 2));
  await save(cycleId, [{ caseId: ids[0], status: "failed", note: "Broke", defectKey: "BUG-1" }]);
  const reply = await workbookOf(id, cycleId);
  assert.equal(reply.status, 200, body(reply).slice(0, 200));
  const path = join(files, `round-${++counter}.xlsx`);
  await writeFile(path, reply.bytes);
  assert.equal((await api("PUT", `/projects/${id}/workbook`, { path })).status, 200);
  const mapping = {
    key: "Key", title: "Title", folder: "Folder", category: "Category", priority: "Priority", status: "Status", owner: "Owner", preconditions: "Preconditions",
    stepAction: "Steps", stepExpected: "Expected results", objective: "Objective", testData: "Test data", postconditions: "Postconditions", tags: "Tags",
    requirementKeys: "Requirements", riskKeys: "Risks", executionType: "Execution type", estimateMinutes: "Estimate (min)",
  };
  const saved = await api("PUT", `/projects/${id}/workbook/mapping`, { sheet: "Cases", headerRow: 1, layout: "one-cell", mapping });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  const preview = await api("POST", `/projects/${id}/workbook/preview`);
  assert.equal(preview.status, 200, JSON.stringify(preview.json));
  const rows = preview.json.rows.map((item: Json) => [item.key, item.class, item.differs ?? null, (item.errors ?? []).map((error: Json) => `${error.field}:${error.code}`)]);
  assert.deepEqual(rows.map(([key, rowClass]: [string, string]) => [key, rowClass]), [["A-01", "unchanged"], ["A-10", "unchanged"], ["B-02", "unchanged"]], JSON.stringify(rows));
  assert.deepEqual([preview.json.counts.unchanged, preview.json.counts.invalid, preview.json.counts.new, preview.json.counts.changed], [3, 0, 0, 0]);
});
