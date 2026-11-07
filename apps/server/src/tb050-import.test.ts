// TB-050 slice b, acceptance tests over HTTP: export and import of case files (criteria 35-45) and the external account's
// export without the automation link (ADR 0029, 0030). The file shapes have their own tests in packages/cases/src/
// tb050-formats.test.ts; here the case rules, counts and errors. Each test names its criterion.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { caseTemplate, CASE_HEADERS, useTestDeadline } from "@test-bench/cases";
import { bootstrapAdmin, type Db, getCase, listAudit, listCases, openDb, prepareDataDir } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

interface Reply {
  status: number;
  body: any;
  text: string;
  raw: Buffer;
}

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    }),
  );
}

/** One HTTP call; `cookie` is the whole Cookie header, `binary` an upload sent as application/octet-stream. */
function send(port: number, method: string, path: string, options: { cookie?: string; json?: unknown; binary?: Buffer } = {}): Promise<Reply> {
  const body = options.binary ?? (options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json)));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(options.binary ? { "Content-Type": "application/octet-stream" } : body ? { "Content-Type": "application/json" } : {}),
    ...(options.cookie ? { Cookie: options.cookie } : {}),
  };
  return new Promise((done, fail) => {
    // agent: false, as the idle keep-alive sockets close after 5 s and a slow seed would reuse a dead one.
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const raw = Buffer.concat(chunks);
        const text = raw.toString("utf8");
        let parsed: unknown = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          parsed = null;
        }
        done({ status: res.statusCode ?? 0, body: parsed, text, raw });
      });
    });
    req.on("error", fail);
    req.end(body);
  });
}

const V2_HEADERS = [
  "id", "module", "title", "category", "priority", "preconditions_json", "steps_json", "tags_json",
  "owner", "status", "requirement_keys_json", "risk_keys_json", "objective", "test_data_json", "postconditions_json",
  "execution_type", "estimate_minutes", "automation_json",
];
const V2_KEYS = [
  "id", "module", "title", "category", "priority", "preconditions", "steps", "tags",
  "owner", "status", "requirementKeys", "riskKeys", "objective", "testData", "postconditions", "executionType", "estimateMinutes", "automation",
];
const step = { action: "Open the page", expected: "It loads" };
const link = { specFile: "e2e/login.spec.ts", testTitle: "LOGIN-01 signs in", commit: "abc1234", forVersion: 1 };
const csvOf = (rows: string[][]) => rows.map((row) => row.map((cell) => '"' + cell.replaceAll('"', '""') + '"').join(",")).join("\n") + "\n";
/** A v2 table row for case `id`, other cells as given. */
const v2Row = (id: string, cells: Partial<Record<(typeof V2_HEADERS)[number], string>> = {}) =>
  V2_HEADERS.map((name) => ({ id, module: "Auth", title: "A case", category: "functional", priority: "medium", preconditions_json: "[]", steps_json: JSON.stringify([step]), tags_json: "[]", requirement_keys_json: "[]", risk_keys_json: "[]", test_data_json: "[]", postconditions_json: "[]", execution_type: "manual", ...cells })[name as "id"] ?? "");
const v2Case = (id: string, extra: Record<string, unknown> = {}) => ({
  id, module: "Auth", title: "A case", category: "functional", priority: "medium", preconditions: [], steps: [step], tags: [], owner: "", status: "", requirementKeys: [], riskKeys: [], objective: "", testData: [], postconditions: [], executionType: "manual", estimateMinutes: null, automation: null, ...extra,
});

useTestDeadline();

// ---------------------------------------------------------------- local server

let base: string;
let db: Db;
let port: number;
let token: string;
let server: Server;

const cookie = () => `test_bench_session=${token}`;
const local = (method: string, path: string, json?: unknown) => send(port, method, path, { cookie: cookie(), json });
const upload = (project: string, format: string, content: string | Buffer) => send(port, "POST", `/api/v1/projects/${project}/cases/import?format=${format}`, { cookie: cookie(), binary: Buffer.isBuffer(content) ? content : Buffer.from(content) });
const download = (project: string, format: string) => send(port, "GET", `/api/v1/projects/${project}/cases/export?format=${format}`, { cookie: cookie() });
let counter = 0;
/** A project of its own, so no test depends on another's cases. */
const fresh = async () => (await local("POST", "/api/v1/projects", { name: "Formats " + ++counter })).body.id as string;
const make = (project: string, input: Record<string, unknown>) => local("POST", `/api/v1/projects/${project}/cases`, input);

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-tb050-import-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dataDir), dataDir, version: "test", port });
  token = bench.token;
  server = bench.server;
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
}, { timeout: 60_000 });

after(async () => {
  await new Promise((done) => server.close(done));
  db.close();
  await rm(base, { recursive: true, force: true });
});

/** A project with three cases: all fields, a bare one, and one with no folder and no steps. */
async function seeded() {
  const project = await fresh();
  await local("POST", `/api/v1/projects/${project}/requirements`, { key: "REQ-1", title: "Sign in" });
  const cases = [
    { key: "FULL-01", title: "Everything", folder: "Auth", category: "security", priority: "high", owner: "QA", status: "draft", tags: ["smoke"], preconditions: ["An account"], steps: [{ ...step, data: "locked.user" }, step], requirementKeys: ["REQ-1"], riskKeys: ["RISK-1"], objective: "Prove it.", testData: ["user: a"], postconditions: ["Clean"], executionType: "automated", estimateMinutes: 9, automation: link },
    { key: "BARE-01", title: "Bare", folder: "Auth", steps: [step] },
    { key: "NONE-01", title: "No folder and no steps" },
  ];
  for (const input of cases) assert.equal((await make(project, input)).status, 201, input.key);
  return project;
}
const versionsOf = (project: string) => listCases(db, project).map((item) => [item.key, item.version]);

test("AC35: a JSON export has schemaVersion 2 and each case the new fields plus owner, status and requirementKeys; step data only when not empty", async () => {
  const project = await seeded();
  const reply = await download(project, "json");
  assert.equal(reply.status, 200);
  assert.equal(reply.body.schemaVersion, 2);
  const byId = Object.fromEntries(reply.body.cases.map((item: { id: string }) => [item.id, item]));
  for (const item of reply.body.cases) assert.deepEqual(Object.keys(item), V2_KEYS);
  assert.deepEqual(byId["FULL-01"], { id: "FULL-01", module: "Auth", title: "Everything", category: "security", priority: "high", preconditions: ["An account"], steps: [{ action: step.action, expected: step.expected, data: "locked.user" }, { ...step }], tags: ["smoke"], owner: "QA", status: "draft", requirementKeys: ["REQ-1"], riskKeys: ["RISK-1"], objective: "Prove it.", testData: ["user: a"], postconditions: ["Clean"], executionType: "automated", estimateMinutes: 9, automation: link });
  assert.ok(!("data" in byId["BARE-01"].steps[0]), "an empty step data is not written");
  assert.deepEqual([byId["BARE-01"].objective, byId["BARE-01"].estimateMinutes, byId["BARE-01"].automation, byId["BARE-01"].executionType], ["", null, null, "manual"]);
  assert.deepEqual([byId["NONE-01"].module, byId["NONE-01"].steps], ["", []], "no folder and no steps are kept as they are");
});

test("AC36: a CSV export has the v2 header row, one row per case, JSON cells for lists and the link", async () => {
  const project = await seeded();
  const reply = await download(project, "csv");
  assert.equal(reply.status, 200);
  const lines = reply.text.trim().split("\n");
  assert.equal(lines[0], V2_HEADERS.map((name) => '"' + name + '"').join(","));
  const rows = parseCsv(reply.text);
  assert.equal(rows.length, 3);
  const full = rows.find((row) => row.id === "FULL-01")!;
  assert.deepEqual(JSON.parse(full.steps_json)[0], { action: step.action, expected: step.expected, data: "locked.user" });
  assert.deepEqual([JSON.parse(full.requirement_keys_json), JSON.parse(full.risk_keys_json), JSON.parse(full.test_data_json), JSON.parse(full.automation_json)], [["REQ-1"], ["RISK-1"], ["user: a"], link]);
  assert.deepEqual([full.owner, full.status, full.execution_type, full.estimate_minutes, full.objective], ["QA", "draft", "automated", "9", "Prove it."]);
  const bare = rows.find((row) => row.id === "BARE-01")!;
  assert.deepEqual([bare.estimate_minutes, bare.automation_json, bare.objective], ["", "", ""]);
});

test("AC37: an export imported into the same project, unchanged, makes 0 created, 0 updated and all unchanged, in JSON, CSV and XLSX", async () => {
  const project = await seeded();
  const before = versionsOf(project);
  const snapshot = JSON.stringify(listCases(db, project));
  for (const format of ["json", "csv", "xlsx"]) {
    const file = await download(project, format);
    assert.equal(file.status, 200, format);
    const reply = await upload(project, format, file.raw);
    assert.deepEqual([reply.status, reply.body], [200, { created: 0, updated: 0, unchanged: 3 }], format + " " + reply.text);
  }
  assert.deepEqual(versionsOf(project), before, "no version made");
  assert.equal(JSON.stringify(listCases(db, project)), snapshot, "nothing changed, step data and the link included");
});

test("AC38: a schemaVersion 1 file and a CSV with exactly the 8 old columns are accepted; new cases get the defaults", async () => {
  const project = await fresh();
  const json = { schemaVersion: 1, cases: [{ id: "OLD-01", module: "Auth", title: "Old", category: "functional", priority: "high", preconditions: [], steps: [step], tags: [] }] };
  assert.deepEqual((await upload(project, "json", JSON.stringify(json))).body, { created: 1, updated: 0, unchanged: 0 });
  const csv = csvOf([V2_HEADERS.slice(0, 8), ["OLD-02", "Auth", "Old two", "functional", "high", "[]", JSON.stringify([step]), "[]"]]);
  assert.deepEqual((await upload(project, "csv", csv)).body, { created: 1, updated: 0, unchanged: 0 });
  for (const item of listCases(db, project)) assert.deepEqual([item.objective, item.testData, item.postconditions, item.riskKeys, item.executionType, item.estimateMinutes, item.automation, item.status, item.version], ["", [], [], [], "manual", null, null, "ready", 1], item.key);
});

test("AC39: an old-format file with the key of an existing case leaves its objective, test data and version", async () => {
  const project = await seeded();
  const same = { schemaVersion: 1, cases: [{ id: "FULL-01", module: "Auth", title: "Everything", category: "security", priority: "high", preconditions: ["An account"], steps: [step, step], tags: ["smoke"] }] };
  // Steps differ (the old file carries no step data), so this is a real change: a new version, the other new fields stay.
  const reply = await upload(project, "json", JSON.stringify(same));
  assert.equal(reply.status, 200);
  const after = listCases(db, project).find((item) => item.key === "FULL-01")!;
  assert.deepEqual([after.objective, after.testData, after.postconditions, after.riskKeys, after.executionType, after.estimateMinutes, after.owner, after.status, after.requirementKeys], ["Prove it.", ["user: a"], ["Clean"], ["RISK-1"], "automated", 9, "QA", "draft", ["REQ-1"]]);
  assert.deepEqual(after.automation, link);
  // The same case as the old file says it, unchanged: version stays.
  const bare = { schemaVersion: 1, cases: [{ id: "BARE-01", module: "Auth", title: "Bare", category: "functional", priority: "medium", preconditions: [], steps: [step], tags: [] }] };
  assert.deepEqual((await upload(project, "json", JSON.stringify(bare))).body, { created: 0, updated: 0, unchanged: 1 });
  assert.equal(listCases(db, project).find((item) => item.key === "BARE-01")!.version, 1);
  // A CSV with the old 8 columns behaves the same.
  const csv = csvOf([V2_HEADERS.slice(0, 8), ["FULL-01", "Auth", "Everything", "security", "high", '["An account"]', JSON.stringify([step, step]), '["smoke"]']]);
  assert.deepEqual((await upload(project, "csv", csv)).body, { created: 0, updated: 0, unchanged: 1 });
  assert.equal(getCase(db, after.id).objective, "Prove it.");
});

test("AC40: a v2 file with an empty cell for an existing case clears that field and raises the version; an empty status keeps the current one", async () => {
  const project = await seeded();
  const full = listCases(db, project).find((item) => item.key === "FULL-01")!;
  const reply = await upload(project, "csv", csvOf([V2_HEADERS, v2Row("FULL-01", { title: "Everything", category: "security", priority: "high", owner: "QA", status: "", objective: "", test_data_json: "[]", postconditions_json: "[]", estimate_minutes: "", execution_type: "automation_candidate", automation_json: JSON.stringify(link), requirement_keys_json: '["REQ-1"]', risk_keys_json: '["RISK-1"]', preconditions_json: '["An account"]', tags_json: '["smoke"]', steps_json: JSON.stringify([{ ...step, data: "locked.user" }, step]) })]));
  assert.deepEqual([reply.status, reply.body], [200, { created: 0, updated: 1, unchanged: 0 }], reply.text);
  const after = getCase(db, full.id);
  assert.deepEqual([after.objective, after.testData, after.postconditions, after.estimateMinutes], ["", [], [], null]);
  assert.deepEqual([after.version, after.status, after.executionType], [full.version + 1, "draft", "automation_candidate"]);
  // The same in JSON: an empty list clears.
  const again = await upload(project, "json", JSON.stringify({ schemaVersion: 2, cases: [v2Case("BARE-01", { module: "Auth", title: "Bare", priority: "medium", objective: "Set", riskKeys: ["R-1"] })] }));
  assert.deepEqual(again.body, { created: 0, updated: 1, unchanged: 0 });
  const cleared = await upload(project, "json", JSON.stringify({ schemaVersion: 2, cases: [v2Case("BARE-01", { module: "Auth", title: "Bare", priority: "medium" })] }));
  assert.deepEqual(cleared.body, { created: 0, updated: 1, unchanged: 0 });
  const bare = listCases(db, project).find((item) => item.key === "BARE-01")!;
  assert.deepEqual([bare.objective, bare.riskKeys, bare.version], ["", [], 3]);
});

test("AC40: a v2 file changing only the automation link is an update without a version and audits case.automation", async () => {
  const project = await seeded();
  const bare = listCases(db, project).find((item) => item.key === "BARE-01")!;
  const reply = await upload(project, "json", JSON.stringify({ schemaVersion: 2, cases: [v2Case("BARE-01", { title: "Bare", priority: "medium", automation: { specFile: "e2e/b.spec.ts", testTitle: "BARE-01 b", commit: null, forVersion: 1 } })] }));
  assert.deepEqual(reply.body, { created: 0, updated: 1, unchanged: 0 });
  const after = getCase(db, bare.id);
  assert.deepEqual([after.version, after.updatedAt], [1, bare.updatedAt]);
  assert.equal(after.automation!.specFile, "e2e/b.spec.ts");
  assert.ok(listAudit(db, 50).some((entry) => entry.action === "case.automation" && entry.target === bare.id));
});

test("AC41: a header row that is neither the old 8 nor the full v2 list is refused with import-template-invalid and nothing is imported", async () => {
  const project = await fresh();
  for (const headers of [V2_HEADERS.slice(0, 9), V2_HEADERS.slice(0, 17), [...V2_HEADERS, "extra"]]) {
    const reply = await upload(project, "csv", csvOf([headers, headers.map(() => "x")]));
    assert.deepEqual([reply.status, reply.body.error], [400, "import-template-invalid"], headers.length + " columns");
  }
  assert.equal(listCases(db, project).length, 0);
});

test("AC42: a JSON case with an unknown key is refused with import-case-invalid and nothing is imported", async () => {
  const project = await fresh();
  const reply = await upload(project, "json", JSON.stringify({ schemaVersion: 2, cases: [v2Case("OK-01"), { ...v2Case("BAD-01"), surprise: true }] }));
  assert.deepEqual([reply.status, reply.body.error], [400, "import-case-invalid"]);
  assert.equal(listCases(db, project).length, 0);
});

test("AC43: automated with an empty automation_json refuses the whole file and names the case key and field, never a value", async () => {
  const project = await fresh();
  const canary = "canary-50-objective-do-not-leak";
  const reply = await upload(project, "csv", csvOf([V2_HEADERS, v2Row("GOOD-01"), v2Row("LOGIN-01", { execution_type: "automated", automation_json: "", objective: canary })]));
  assert.deepEqual([reply.status, reply.body], [400, { error: "automation-link-required", field: "LOGIN-01.automation" }]);
  assert.ok(!reply.text.includes(canary));
  assert.equal(listCases(db, project).length, 0, "GOOD-01 was not imported either");
});

test("AC43: an unknown requirement key names the case key and field; so do estimate and execution type errors", async () => {
  const project = await fresh();
  const refuse = async (cells: Parameters<typeof v2Row>[1], field: string, error: string) => {
    const reply = await upload(project, "csv", csvOf([V2_HEADERS, v2Row("GOOD-01"), v2Row("LOGIN-01", cells)]));
    assert.deepEqual([reply.status, reply.body], [400, { error, field: "LOGIN-01." + field }], JSON.stringify(cells));
    assert.equal(listCases(db, project).length, 0);
  };
  await refuse({ requirement_keys_json: '["NOPE-9"]' }, "requirementKeys", "unknown-requirement");
  await refuse({ estimate_minutes: "abc" }, "estimateMinutes", "invalid");
  await refuse({ estimate_minutes: "0" }, "estimateMinutes", "invalid");
  await refuse({ estimate_minutes: "1441" }, "estimateMinutes", "invalid");
  await refuse({ execution_type: "sometimes" }, "executionType", "invalid");
  await refuse({ execution_type: "automated", automation_json: JSON.stringify({ specFile: "a.spec.ts", testTitle: "t", commit: "xyz", forVersion: 1 }) }, "automation", "invalid");
  await refuse({ objective: "o".repeat(1001) }, "objective", "too-long");
});

test("AC43: a JSON file refused for one case imports none of its cases, and the failed case's existing data is untouched", async () => {
  const project = await seeded();
  const before = JSON.stringify(listCases(db, project));
  const reply = await upload(project, "json", JSON.stringify({ schemaVersion: 2, cases: [v2Case("BARE-01", { title: "Changed title" }), v2Case("FULL-01", { executionType: "automated", automation: null })] }));
  assert.deepEqual([reply.status, reply.body], [400, { error: "automation-link-required", field: "FULL-01.automation" }]);
  assert.equal(JSON.stringify(listCases(db, project)), before);
});

test("AC44: the templates download in json, csv and xlsx with the v2 columns, and import as they are", async () => {
  const project = await fresh();
  const json = await send(port, "GET", "/api/v1/case-template?format=json", { cookie: cookie() });
  assert.equal(json.body.schemaVersion, 2);
  assert.deepEqual(Object.keys(json.body.cases[0]), V2_KEYS);
  const csv = await send(port, "GET", "/api/v1/case-template?format=csv", { cookie: cookie() });
  assert.equal(csv.text.split("\n")[0], V2_HEADERS.map((name) => '"' + name + '"').join(","));
  assert.deepEqual([...CASE_HEADERS], V2_HEADERS);
  const xlsx = await send(port, "GET", "/api/v1/case-template?format=xlsx", { cookie: cookie() });
  assert.deepEqual((await caseTemplate("xlsx")).buffer.subarray(0, 2), xlsx.raw.subarray(0, 2));
  // The xlsx template imports (it holds the sample LOGIN-01 with its automation link); the same file again changes nothing.
  assert.deepEqual((await upload(project, "xlsx", xlsx.raw)).body, { created: 1, updated: 0, unchanged: 0 });
  assert.deepEqual((await upload(project, "xlsx", xlsx.raw)).body, { created: 0, updated: 0, unchanged: 1 });
  const [sample] = listCases(db, project);
  assert.deepEqual([sample!.executionType, sample!.automation?.testTitle, sample!.estimateMinutes], ["automated", "LOGIN-01 signs in", 5]);
});

test("AC45: the limits are as before: 501 cases, 101 steps and 65 columns are refused with their codes; 500 cases and 100 steps are accepted", async () => {
  const project = await fresh();
  const cases = (n: number) => Array.from({ length: n }, (_, at) => v2Case("CASE-" + at));
  const code = async (content: unknown, format = "json") => (await upload(project, format, typeof content === "string" ? content : JSON.stringify(content))).body?.error;
  assert.equal(await code({ schemaVersion: 2, cases: cases(501) }), "import-case-count");
  assert.equal(await code({ schemaVersion: 2, cases: [v2Case("STEP-01", { steps: Array.from({ length: 101 }, () => step) })] }), "import-case-invalid");
  const wide = Array.from({ length: 65 }, (_, at) => "c" + at);
  assert.equal(await code(csvOf([wide, wide]), "csv"), "import-column-count");
  assert.equal(listCases(db, project).length, 0);
  assert.deepEqual((await upload(project, "json", JSON.stringify({ schemaVersion: 2, cases: [v2Case("STEP-02", { steps: Array.from({ length: 100 }, () => step) })] }))).body, { created: 1, updated: 0, unchanged: 0 });
  assert.deepEqual((await upload(project, "json", JSON.stringify({ schemaVersion: 2, cases: cases(500) }))).body, { created: 500, updated: 0, unchanged: 0 });
});

test("TB-050b crit 37: step data survives an export and import of the same project, and an old-format file does not clear it", async () => {
  const project = await fresh();
  const made = (await make(project, { key: "RT-2", title: "Round trip", folder: "Auth", steps: [{ ...step, data: "d" }, step] })).body;
  for (const format of ["json", "csv", "xlsx"]) {
    const reply = await upload(project, format, (await download(project, format)).raw);
    assert.deepEqual(reply.body, { created: 0, updated: 0, unchanged: 1 }, format);
  }
  assert.equal(getCase(db, made.id).steps[0]!.data, "d");
  assert.equal(getCase(db, made.id).version, 1);
});

test("TB-050b: the formula guard holds over HTTP: a hostile objective and owner export as text and import back unchanged", async () => {
  const project = await fresh();
  const made = (await make(project, { key: "FX-01", title: "Hostile", folder: "Auth", steps: [step], owner: "@boss", objective: "=HYPERLINK(\"http://example.test\")", testData: ["-5+5"] })).body;
  const csv = await download(project, "csv");
  assert.ok(csv.text.includes("\"'=HYPERLINK("), "the objective cell is guarded");
  assert.ok(csv.text.includes("\"'@boss\""), "the owner cell is guarded");
  assert.deepEqual((await upload(project, "csv", csv.raw)).body, { created: 0, updated: 0, unchanged: 1 });
  assert.equal(getCase(db, made.id).objective, '=HYPERLINK("http://example.test")', "the guard quote is not saved");
  assert.equal(getCase(db, made.id).owner, "@boss");
});

// ---------------------------------------------------------------- hosted server: the external account's export

interface Hosted {
  port: number;
  db: Db;
  cookies: Record<string, string>;
  shop: string;
  close(): Promise<void>;
}
const PASSWORD = "temporary password 1";
const CANARY = "canary-50b-spec-do-not-leak";
let hostedBase: string;
let hosted: Hosted;

function rawLogin(hport: number, username: string): Promise<string> {
  return new Promise((done, fail) => {
    const req = httpRequest(
      { host: "127.0.0.1", port: hport, method: "POST", path: "/api/v1/auth/login", agent: false, headers: { Host: `127.0.0.1:${hport}`, Origin: `http://127.0.0.1:${hport}`, "Content-Type": "application/json" } },
      (res) => {
        res.resume();
        res.on("end", () => {
          assert.equal(res.statusCode, 200, username);
          done(String(res.headers["set-cookie"] ?? "").split(";")[0]!);
        });
      },
    );
    req.on("error", fail);
    req.end(JSON.stringify({ username, password: PASSWORD }));
  });
}

async function startHosted(): Promise<Hosted> {
  hostedBase = await mkdtemp(join(tmpdir(), "tb-tb050-import-hosted-"));
  const dir = await prepareDataDir(join(hostedBase, "data"));
  const hdb = openDb(dir);
  const vault = Vault.open(hdb, new MemoryProvider());
  const runs = new RunManager(hdb, vault, dir);
  const hport = await freePort();
  const bench = createBenchServer({ db: hdb, vault, runs, agent: new AgentManager(hdb, vault, runs, dir), dataDir: dir, version: "test", port: hport, publicOrigin: "https://bench.example.test" });
  await new Promise<void>((done) => bench.server.listen(hport, "127.0.0.1", done));
  bootstrapAdmin(hdb, "admin", PASSWORD);
  hdb.exec("UPDATE users SET must_change_password = 0");
  const cookies: Record<string, string> = { admin: await rawLogin(hport, "admin") };
  const api = (method: string, path: string, json?: unknown) => send(hport, method, path, { cookie: cookies.admin, json });
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const body of [
    { username: "lead.one", password: PASSWORD },
    { username: "viewer.u", password: PASSWORD },
    { username: "client.qa", password: PASSWORD, kind: "external", expiresAt: week },
  ])
    assert.equal((await api("POST", "/api/v1/users", body)).status, 201, body.username);
  hdb.exec("UPDATE users SET must_change_password = 0");
  const shop = (await api("POST", "/api/v1/projects", { name: "Shop", lead: "lead.one" })).body.id as string;
  cookies["lead.one"] = await rawLogin(hport, "lead.one");
  for (const [username, roleId] of [["viewer.u", "viewer"], ["client.qa", "viewer"]] as const)
    assert.equal((await send(hport, "PUT", `/api/v1/projects/${shop}/members`, { cookie: cookies["lead.one"], json: { username, roleId } })).status, 200, username);
  for (const username of ["viewer.u", "client.qa"]) cookies[username] = await rawLogin(hport, username);
  const made = await send(hport, "POST", `/api/v1/projects/${shop}/cases`, {
    cookie: cookies["lead.one"],
    json: { key: "H-1", title: "Hosted case", folder: "Auth", steps: [step], executionType: "automation_candidate", automation: { ...link, specFile: CANARY + ".spec.ts" } },
  });
  assert.equal(made.status, 201, made.text);
  return {
    port: hport,
    db: hdb,
    cookies,
    shop,
    close: async () => {
      await new Promise((done) => bench.server.close(done));
      await runs.stop();
      hdb.close();
    },
  };
}

before(async () => {
  hosted = await startHosted();
}, { timeout: 60_000 });
after(async () => {
  await hosted.close();
  await rm(hostedBase, { recursive: true, force: true });
});

const as = (who: string, path: string) => send(hosted.port, "GET", path, { cookie: hosted.cookies[who] });

test("AC35 external: an external account's JSON export has automation null, an internal member's has the link", async () => {
  const outside = await as("client.qa", `/api/v1/projects/${hosted.shop}/cases/export?format=json`);
  assert.equal(outside.status, 200);
  assert.ok(!outside.text.includes(CANARY), "the spec file name is nowhere in the file");
  assert.equal(outside.body.cases[0].automation, null);
  assert.equal(outside.body.cases[0].title, "Hosted case", "the rest of the case is exported");
  assert.deepEqual(Object.keys(outside.body.cases[0]), V2_KEYS);
  const inside = await as("viewer.u", `/api/v1/projects/${hosted.shop}/cases/export?format=json`);
  assert.equal(inside.body.cases[0].automation.specFile, CANARY + ".spec.ts");
});

test("AC36 external: an external account's CSV export has an empty automation_json cell", async () => {
  const outside = await as("client.qa", `/api/v1/projects/${hosted.shop}/cases/export?format=csv`);
  assert.equal(outside.status, 200);
  assert.ok(!outside.text.includes(CANARY));
  const [row] = parseCsv(outside.text);
  assert.equal(row!.automation_json, "");
  assert.equal(row!.execution_type, "automation_candidate", "the type is not secret; only the link is dropped");
  const inside = await as("viewer.u", `/api/v1/projects/${hosted.shop}/cases/export?format=csv`);
  assert.ok(inside.text.includes(CANARY));
});

test("AC35 external: an external account's XLSX export carries no link, and the specification export (HTML) names none", async () => {
  const outside = await as("client.qa", `/api/v1/projects/${hosted.shop}/cases/export?format=xlsx`);
  assert.equal(outside.status, 200);
  // Read the file the way the app does: import it (as the admin) into a project of its own and look at the case.
  const target = (await send(hosted.port, "POST", "/api/v1/projects", { cookie: hosted.cookies.admin, json: { name: "Target" } })).body.id as string;
  const imported = await send(hosted.port, "POST", `/api/v1/projects/${target}/cases/import?format=xlsx`, { cookie: hosted.cookies.admin, binary: outside.raw });
  assert.deepEqual([imported.status, imported.body], [200, { created: 1, updated: 0, unchanged: 0 }], imported.text);
  const [copy] = listCases(hosted.db, target);
  assert.equal(copy!.automation, null);
  assert.equal(copy!.executionType, "automation_candidate", "the case itself came through; its link did not");
  const html = await as("client.qa", `/api/v1/projects/${hosted.shop}/cases/export?format=html&style=formal`);
  assert.ok(!html.text.includes(CANARY), "the HTML specification has no link either");
});

test("AC35 external: an external account is refused the import (403) and the internal export is unchanged by it", async () => {
  const reply = await send(hosted.port, "POST", `/api/v1/projects/${hosted.shop}/cases/import?format=json`, { cookie: hosted.cookies["client.qa"], binary: Buffer.from(JSON.stringify({ schemaVersion: 2, cases: [v2Case("EVIL-1")] })) });
  assert.deepEqual([reply.status, reply.body.error], [403, "forbidden"]);
  assert.equal(listCases(hosted.db, hosted.shop).length, 1);
  assert.equal(listCases(hosted.db, hosted.shop)[0]!.automation!.specFile, CANARY + ".spec.ts");
});


/** A CSV file with every cell quoted (as the export writes it), as one object per row keyed by the header row. */
function parseCsv(textValue: string): Array<Record<string, any>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let at = 0; at < textValue.length; at++) {
    const char = textValue[at]!;
    if (quoted) {
      if (char === '"' && textValue[at + 1] === '"') (cell += '"', at++);
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") (row.push(cell), (cell = ""));
    else if (char === "\n") (row.push(cell), rows.push(row), (row = []), (cell = ""));
    else cell += char;
  }
  const [header, ...data] = rows;
  return data.map((values) => Object.fromEntries(header!.map((name, index) => [name, values[index] ?? ""])));
}
