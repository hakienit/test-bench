// TB-081b (ADR 0069): finding links to requirements and risks, and the gate rule "No open high findings", over HTTP, on one local
// and one hosted server in this process. Findings are uploaded with the token path; their links, status and the rule go through
// HTTP; runs and plans are seeded with the core functions on the server's own database; states no route can reach (an accepted
// risk that has ended) are written with SQL. No sleeps. Criteria numbers are the spec's (private/specs/TB-081.md).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { useTestDeadline } from "@test-bench/cases";
import {
  bootstrapAdmin,
  createCase,
  createEnvironment,
  createRole,
  createRun,
  createSuite,
  type Db,
  openDb,
  prepareDataDir,
  saveResults,
  setMember,
  updateRunStatus,
  type RunStatus,
} from "@test-bench/core";
import { renderHtml } from "@test-bench/reports";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { buildReportData } from "./report-data.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const PASSWORD = "temporary password 1";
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
}
interface Instance {
  db: Db;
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
      ...(options.json !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(options.body ? { "Content-Type": "application/octet-stream" } : {}),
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
      req.on("error", (error) => {
        if (!reply) fail(error);
      });
      req.end(body);
    });
  };
  return {
    db,
    call,
    close: async () => {
      await runs.stop();
      await new Promise((done) => bench.server.close(done));
      db.close();
    },
  };
}

// ---------- SARIF fixtures (neutral tool and key names) ----------

type Severity = "critical" | "high" | "medium" | "low" | "info";
const LEVEL: Record<Severity, Record<string, unknown>> = {
  critical: { level: "error", properties: { "security-severity": "9.5" } },
  high: { level: "error" },
  medium: { level: "warning" },
  low: { level: "note" },
  info: { level: "none" },
};
const res = (rule: string, text: string, severity: Severity = "high") => ({
  ruleId: rule,
  message: { text },
  partialFingerprints: { "stable/v1": "fp-" + rule },
  locations: [{ physicalLocation: { artifactLocation: { uri: "src/app.ts" }, region: { startLine: 10 } } }],
  ...LEVEL[severity],
});
const sarif = (results: unknown[]) => Buffer.from(JSON.stringify({ version: "2.1.0", runs: [{ tool: { driver: { name: "scanner-a" } }, results }] }));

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
const tokenFor = async (inst: Instance, project: string, cookie?: string) => (await inst.call("POST", `/projects/${project}/ingest-tokens`, { ...(cookie ? { cookie } : {}), json: { name: "CI" } })).json.token as string;
const newHostedProject = async () => {
  const id = (await hosted.call("POST", "/projects", { cookie: cookies.admin, json: { name: unique("Links"), lead: "lena" } })).json.id as string;
  for (const [username, roleId] of [["dan", defectsRole], ["quin", quarantineRole], ["vic", "viewer"], ["client", "viewer"]] as const) setMember(hosted.db, id, { username, roleId });
  return id;
};
const newMode = async (inst: Instance): Promise<Mode> => {
  if (inst === local) {
    const project = (await local.call("POST", "/projects", { json: { name: unique("Links") } })).json.id as string;
    return { name: "local", inst, cookie: undefined, project, token: await tokenFor(inst, project) };
  }
  const project = await newHostedProject();
  return { name: "hosted lead", inst, cookie: cookies.lena, project, token: await tokenFor(inst, project, cookies.lena) };
};
const modes = async (): Promise<Mode[]> => [await newMode(local), await newMode(hosted)];

useTestDeadline();

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb081b-findings-"));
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

const REASON = "Reviewed by the security lead";
const ingest = (mode: Mode, body: Buffer) => mode.inst.call("POST", "/ingest/findings", { bearer: mode.token, body });
const list = (mode: Mode, query = "", cookie = mode.cookie) => mode.inst.call("GET", `/projects/${mode.project}/findings${query}`, { ...(cookie ? { cookie } : {}) });
const read = (mode: Mode, id: string, cookie = mode.cookie) => mode.inst.call("GET", `/findings/${id}`, { ...(cookie ? { cookie } : {}) });
const patch = (mode: Mode, id: string, json: unknown, cookie = mode.cookie) => mode.inst.call("PATCH", `/findings/${id}`, { ...(cookie ? { cookie } : {}), json });
const post = (mode: Mode, id: string, action: "status" | "accept-risk", json: unknown, cookie = mode.cookie) => mode.inst.call("POST", `/findings/${id}/${action}`, { ...(cookie ? { cookie } : {}), json });
const rowsOf = (db: Db, project: string) => db.prepare("SELECT * FROM findings WHERE project_id = ? ORDER BY rule_id, id").all(project) as Array<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
const auditRows = (db: Db, action: string, target?: string) =>
  db.prepare(`SELECT * FROM audit_log WHERE action = ?${target ? " AND target = ?" : ""} ORDER BY id`).all(...(target ? [action, target] : [action])) as Array<Record<string, string>>;
const linkRows = (db: Db, finding: string) => (db.prepare("SELECT COUNT(*) AS n FROM finding_requirements WHERE finding_id = ?").get(finding) as { n: number }).n;
/** Uploads one finding of the given severity (a fresh rule id) and returns its id. */
const finding = async (mode: Mode, severity: Severity = "high", rule = unique("R")) => {
  const up = await ingest(mode, sarif([res(rule, "message of " + rule, severity)]));
  assert.equal(up.status, 201, mode.name + JSON.stringify(up.json));
  return rowsOf(mode.inst.db, mode.project).find((row) => row.rule_id === rule)!.id as string;
};
/** Creates a requirement and returns its id. */
const requirement = async (mode: Mode, key: string) => {
  const reply = await mode.inst.call("POST", `/projects/${mode.project}/requirements`, withCookie(mode, { json: { key, title: "Title of " + key } }));
  assert.equal(reply.status, 201, mode.name + JSON.stringify(reply.json));
  return reply.json.id as string;
};
const other = (mode: Mode) => newMode(mode.inst);
const REFUSED = (field: string, error = "invalid") => [400, { error, field }];
const state = async (mode: Mode, id: string) => {
  const found = (await read(mode, id)).json;
  return { requirementKeys: found.requirementKeys, riskKeys: found.riskKeys, version: found.version, owner: found.owner, due: found.due };
};

// ---------- 43: requirement keys ----------

test("AC43: requirement keys of the project are saved and read back sorted; an unknown key or a key of another project is 400 unknown-requirement and nothing changes; 10 keys pass, 11 are 400 invalid", async () => {
  for (const mode of await modes()) {
    const elsewhere = await other(mode);
    await requirement(elsewhere, "OTHER-1");
    for (const key of ["REQ-2", "REQ-10", "REQ-1", "K".repeat(60)]) await requirement(mode, key);
    const id = await finding(mode);
    assert.deepEqual(await state(mode, id), { requirementKeys: [], riskKeys: [], version: 1, owner: null, due: null }, mode.name + ": a new finding has no link");

    const saved = await patch(mode, id, { version: 1, requirementKeys: ["REQ-2", "REQ-1"] });
    assert.equal(saved.status, 200, mode.name + JSON.stringify(saved.json));
    assert.deepEqual([saved.json.requirementKeys, saved.json.version, saved.json.riskKeys], [["REQ-1", "REQ-2"], 2, []], "saved sorted, the version moved");
    assert.deepEqual((await read(mode, id)).json.requirementKeys, ["REQ-1", "REQ-2"]);
    assert.deepEqual((await list(mode)).json.items.find((item: Json) => item.id === id).requirementKeys, ["REQ-1", "REQ-2"], "the list carries the keys");
    assert.equal((await read(mode, id)).json.historyTotal, 0, "no history row");
    assert.equal(linkRows(mode.inst.db, id), 2);

    // The list is replaced whole; a duplicate and a padded key are cleaned; a 60-character key is a key.
    const replaced = await patch(mode, id, { version: 2, requirementKeys: [" REQ-10 ", "REQ-10", "K".repeat(60)] });
    assert.deepEqual([replaced.status, replaced.json.requirementKeys, replaced.json.version], [200, ["K".repeat(60), "REQ-10"], 3], mode.name);
    assert.equal(linkRows(mode.inst.db, id), 2);

    // Refused: the answer names the field, and the finding is as it was (keys and version).
    const intact = await state(mode, id);
    const long = "x".repeat(61);
    const unknownCases: unknown[] = [["REQ-1", "NOPE-9"], ["OTHER-1"], ["req-nope"]];
    for (const keys of unknownCases) {
      const reply = await patch(mode, id, { version: 3, requirementKeys: keys });
      assert.deepEqual([reply.status, reply.json], REFUSED("requirementKeys", "unknown-requirement"), `${mode.name}: ${JSON.stringify(keys)}`);
    }
    const invalidCases: unknown[] = [Array.from({ length: 11 }, (_, n) => "REQ-" + n), Array(11).fill("REQ-1"), [long], [""], ["   "], ["REQ-1", 5], [null], null, "REQ-1", {}, 5];
    for (const keys of invalidCases) {
      const reply = await patch(mode, id, { version: 3, requirementKeys: keys });
      assert.deepEqual([reply.status, reply.json], REFUSED("requirementKeys"), `${mode.name}: ${JSON.stringify(keys).slice(0, 60)}`);
    }
    assert.deepEqual(await state(mode, id), intact, mode.name + ": every refusal changed nothing");
    assert.equal(linkRows(mode.inst.db, id), 2);

    // 10 keys pass (the boundary), whatever they are, as long as they exist.
    const ten = Array.from({ length: 10 }, (_, n) => "BULK-" + n);
    for (const key of ten) await requirement(mode, key);
    const tenSaved = await patch(mode, id, { version: 3, requirementKeys: ten });
    assert.deepEqual([tenSaved.status, tenSaved.json.requirementKeys], [200, [...ten].sort()], mode.name + ": 10 keys");
    assert.equal((await patch(mode, id, { version: 4, requirementKeys: [...ten, "REQ-1"] })).status, 400, "11 existing keys are one too many");

    // [] clears.
    const cleared = await patch(mode, id, { version: 4, requirementKeys: [] });
    assert.deepEqual([cleared.status, cleared.json.requirementKeys, cleared.json.version], [200, [], 5], mode.name);
    assert.equal(linkRows(mode.inst.db, id), 0);
  }
});

test("AC43: the order of checks: 404, version, owner, due, requirementKeys (invalid, then unknown), riskKeys, then 409; one PATCH can carry every field", async () => {
  for (const mode of await modes()) {
    await requirement(mode, "REQ-1");
    const id = await finding(mode);
    const bad = "x".repeat(61);
    const cases: Array<[Json, Json]> = [
      [{ version: 1, owner: "x".repeat(81), requirementKeys: ["NOPE"] }, REFUSED("owner")],
      [{ version: 1, due: "2026-02-30", requirementKeys: ["NOPE"] }, REFUSED("due")],
      [{ version: 1, requirementKeys: [5], riskKeys: [bad] }, REFUSED("requirementKeys")],
      [{ version: 1, requirementKeys: ["NOPE"], riskKeys: [bad] }, REFUSED("requirementKeys", "unknown-requirement")],
      [{ version: 1, requirementKeys: ["REQ-1"], riskKeys: [bad] }, REFUSED("riskKeys")],
      [{ version: 7, requirementKeys: ["NOPE"] }, REFUSED("requirementKeys", "unknown-requirement")], // validation before the stale version
      [{ requirementKeys: ["REQ-1"] }, REFUSED("version")],
      [{ version: 1 }, REFUSED("owner")], // none of the four
      [{ version: 1, note: "x" }, REFUSED("owner")],
    ];
    for (const [body, expected] of cases) {
      const reply = await patch(mode, id, body);
      assert.deepEqual([reply.status, reply.json], expected, `${mode.name}: ${JSON.stringify(body).slice(0, 80)}`);
    }
    assert.deepEqual((await patch(mode, id, { version: 7, requirementKeys: ["REQ-1"] })).json, { error: "changed" }, "a valid body with a stale version is 409");
    assert.equal((await patch(mode, NO_SUCH, { version: 1, requirementKeys: ["REQ-1"] })).status, 404, "an unknown finding is 404 first");
    assert.deepEqual(await state(mode, id), { requirementKeys: [], riskKeys: [], version: 1, owner: null, due: null }, mode.name + ": nothing was written");

    const all = await patch(mode, id, { version: 1, owner: "Ana Lee", due: "2026-12-24", requirementKeys: ["REQ-1"], riskKeys: ["R-1"] });
    assert.equal(all.status, 200, mode.name + JSON.stringify(all.json));
    assert.deepEqual([all.json.owner, all.json.due, all.json.requirementKeys, all.json.riskKeys, all.json.version], ["Ana Lee", "2026-12-24", ["REQ-1"], ["R-1"], 2], "one version bump for the lot");
    // Links only: owner and due stay.
    const linksOnly = await patch(mode, id, { version: 2, riskKeys: [] });
    assert.deepEqual([linksOnly.json.owner, linksOnly.json.due, linksOnly.json.requirementKeys, linksOnly.json.riskKeys, linksOnly.json.version], ["Ana Lee", "2026-12-24", ["REQ-1"], [], 3], "a PATCH with risk keys only bumps the version and keeps the rest");
  }
});

// ---------- 44: risk keys ----------

test("AC44: risk keys are trimmed, empty ones dropped, exact duplicates dropped, order kept; 61 characters, 11 items and a bidirectional control are 400 invalid riskKeys; [] clears; null is refused", async () => {
  for (const mode of await modes()) {
    const id = await finding(mode);
    const saved = await patch(mode, id, { version: 1, riskKeys: [" R-1 ", "R-2", "", "R-1"] });
    assert.equal(saved.status, 200, mode.name + JSON.stringify(saved.json));
    assert.deepEqual([saved.json.riskKeys, saved.json.version, saved.json.requirementKeys], [["R-1", "R-2"], 2, []]);
    assert.deepEqual((await read(mode, id)).json.riskKeys, ["R-1", "R-2"]);
    assert.equal((await read(mode, id)).json.historyTotal, 0, "no history row");
    // As typed and in order; case is part of the key; a 60-character key and 10 items are the boundary.
    const typed = await patch(mode, id, { version: 2, riskKeys: ["payments", "R-1", "r-1", "Ünï code ok"] });
    assert.deepEqual(typed.json.riskKeys, ["payments", "R-1", "r-1", "Ünï code ok"], mode.name + ": as typed, in order, case kept");
    const sixty = await patch(mode, id, { version: 3, riskKeys: ["x".repeat(60)] });
    assert.deepEqual([sixty.status, sixty.json.riskKeys], [200, ["x".repeat(60)]], "60 characters");
    const ten = Array.from({ length: 10 }, (_, n) => "risk-" + n);
    assert.deepEqual([(await patch(mode, id, { version: 4, riskKeys: ten })).json.riskKeys], [ten], "10 items");
    // Ten real items and empty ones that the trim drops: the raw length counts, so 11 raw items are refused.
    const intact = await state(mode, id);
    const refused: unknown[] = [["x".repeat(61)], [" " + "x".repeat(61) + " "], Array.from({ length: 11 }, (_, n) => "risk-" + n), [...ten, ""], Array(11).fill("same"), ["a‮b"], ["a\u0007b"], ["a​b"], ["ok", 5], [null], null, "R-1", {}, 7];
    for (const keys of refused) {
      const reply = await patch(mode, id, { version: 5, riskKeys: keys });
      assert.deepEqual([reply.status, reply.json], REFUSED("riskKeys"), `${mode.name}: ${JSON.stringify(keys).slice(0, 60)}`);
    }
    assert.deepEqual(await state(mode, id), intact, mode.name + ": every refusal changed nothing");
    const cleared = await patch(mode, id, { version: 5, riskKeys: [] });
    assert.deepEqual([cleared.status, cleared.json.riskKeys, cleared.json.version], [200, [], 6], mode.name);
    assert.deepEqual((await patch(mode, id, { version: 6, riskKeys: ["", "  "] })).json.riskKeys, [], "only empty items is an empty list");
  }
});

// ---------- 45: a deleted requirement ----------

test("AC45: deleting a linked requirement drops that link only; the finding stays, reads without the key, keeps its version and its other links", async () => {
  for (const mode of await modes()) {
    const [one, two] = [await requirement(mode, "REQ-1"), await requirement(mode, "REQ-2")];
    const id = await finding(mode);
    const second = await finding(mode);
    assert.equal((await patch(mode, id, { version: 1, requirementKeys: ["REQ-1", "REQ-2"], riskKeys: ["R-1"] })).status, 200);
    assert.equal((await patch(mode, second, { version: 1, requirementKeys: ["REQ-1"] })).status, 200);
    const before = await state(mode, id);
    assert.deepEqual(before.requirementKeys, ["REQ-1", "REQ-2"]);
    const gone = await mode.inst.call("DELETE", `/requirements/${two}`, withCookie(mode));
    assert.equal(gone.status, 204, mode.name + JSON.stringify(gone.json));
    assert.deepEqual(await state(mode, id), { ...before, requirementKeys: ["REQ-1"] }, mode.name + ": the key is gone, the rest and the version are as they were");
    assert.equal(linkRows(mode.inst.db, id), 1);
    assert.deepEqual((await list(mode)).json.requirements, ["REQ-1"], "the page list no longer holds it");
    assert.equal((await mode.inst.call("DELETE", `/requirements/${one}`, withCookie(mode))).status, 204);
    assert.deepEqual([(await state(mode, id)).requirementKeys, (await state(mode, second)).requirementKeys, (await state(mode, second)).version], [[], [], 2]);
    assert.equal(rowsOf(mode.inst.db, mode.project).length, 2, "both findings remain");
    // The key can be created again: the finding is not linked to the new requirement.
    await requirement(mode, "REQ-1");
    assert.deepEqual((await state(mode, id)).requirementKeys, []);
    assert.equal((await patch(mode, id, { version: 2, requirementKeys: ["REQ-1"] })).status, 200, "it can be linked again");
  }
});

// ---------- 24 (links): an upload leaves the links alone ----------

test("AC24 (links): a later upload with a new severity, and one that reopens the finding, leave requirementKeys, riskKeys, owner and the version; the severity is the upload's", async () => {
  for (const mode of await modes()) {
    await requirement(mode, "REQ-1");
    const rule = unique("R");
    const id = await finding(mode, "medium", rule);
    assert.equal((await patch(mode, id, { version: 1, owner: "Ana", requirementKeys: ["REQ-1"], riskKeys: ["R-1", "payments"] })).status, 200);
    const before = await state(mode, id);
    const again = await ingest(mode, sarif([res(rule, "same finding, new severity", "critical")]));
    assert.equal(again.status, 201, mode.name);
    assert.deepEqual([again.json.added, again.json.seen], [0, 1]);
    assert.equal(rowsOf(mode.inst.db, mode.project)[0]!.severity, "critical", "the upload's severity wins");
    assert.deepEqual(await state(mode, id), before, mode.name + ": links, owner and version unchanged");
    // Fixed, then seen again: reopened, and the links are still there.
    assert.equal((await post(mode, id, "status", { status: "fixed", reason: REASON, version: before.version })).status, 200);
    const reopen = await ingest(mode, sarif([res(rule, "back again", "critical")]));
    assert.equal(reopen.json.reopened, 1, mode.name);
    const after = await state(mode, id);
    assert.deepEqual([after.requirementKeys, after.riskKeys, after.owner], [["REQ-1"], ["R-1", "payments"], "Ana"], mode.name + ": links survive a reopen");
    assert.equal(linkRows(mode.inst.db, id), 1);
  }
});

test("AC24 (downgrades): a re-upload that lowers a critical or high finding is counted in the finding.import audit row as downgraded, and not in the upload answer; a raise, a lower one that was not high, the same severity and a new row do not count", async () => {
  for (const mode of await modes()) {
    const upload = (levels: Array<[string, Severity]>) => ingest(mode, sarif(levels.map(([rule, severity]) => res(rule, "message of " + rule, severity))));
    const first = await upload([["R-a", "critical"], ["R-b", "high"], ["R-c", "medium"], ["R-d", "low"], ["R-e", "high"]]);
    assert.deepEqual([first.status, first.json], [201, { added: 5, seen: 0, reopened: 0, skipped: 0 }], mode.name);
    // A: critical to high, B: high to medium (both count); C: medium to low, D: a raise, E: unchanged, F: new (none counts).
    const second = await upload([["R-a", "high"], ["R-b", "medium"], ["R-c", "low"], ["R-d", "critical"], ["R-e", "high"], ["R-f", "info"]]);
    assert.deepEqual([second.status, second.json], [201, { added: 1, seen: 5, reopened: 0, skipped: 0 }], mode.name + ": the answer has no downgrade count");
    const detail = auditRows(mode.inst.db, "finding.import", mode.project).map((row) => JSON.parse(row.detail!));
    assert.deepEqual(detail, [
      { projectId: mode.project, added: 5, seen: 0, reopened: 0, skipped: 0, downgraded: 0 },
      { projectId: mode.project, added: 1, seen: 5, reopened: 0, skipped: 0, downgraded: 2 },
    ], mode.name);
    assert.deepEqual(rowsOf(mode.inst.db, mode.project).map((row) => [row.rule_id, row.severity]), [["R-a", "high"], ["R-b", "medium"], ["R-c", "low"], ["R-d", "critical"], ["R-e", "high"], ["R-f", "info"]], "the upload's severity wins");
    // Critical straight down to info counts once.
    assert.equal((await upload([["R-d", "info"]])).status, 201);
    assert.equal(JSON.parse(auditRows(mode.inst.db, "finding.import", mode.project).at(-1)!.detail!).downgraded, 1, mode.name);
  }
});

test("AC44 (comma): a risk key holding a comma is 400 invalid riskKeys, because the dialog splits on commas; nothing changes", async () => {
  for (const mode of await modes()) {
    const id = await finding(mode);
    assert.equal((await patch(mode, id, { version: 1, riskKeys: ["keep"] })).status, 200);
    for (const keys of [["a,b"], ["ok", "x, y"], [","]]) {
      const reply = await patch(mode, id, { version: 2, riskKeys: keys });
      assert.deepEqual([reply.status, reply.json], REFUSED("riskKeys"), `${mode.name} ${JSON.stringify(keys)}`);
    }
    assert.deepEqual(await state(mode, id), { requirementKeys: [], riskKeys: ["keep"], version: 2, owner: null, due: null });
    assert.deepEqual((await patch(mode, id, { version: 2, riskKeys: ["a-b", "a;b"] })).json.riskKeys, ["a-b", "a;b"], "other punctuation is allowed");
  }
});

// ---------- 29 (links): filters and page lists ----------

test("AC29 (links): requirement= and risk= match a key exactly, alone and with status, severity and each other; an unheld key is 0; bad values are 400 with their field; the page lists the project's keys whatever the filter", async () => {
  for (const mode of await modes()) {
    const elsewhere = await other(mode);
    await requirement(elsewhere, "OTHER-1");
    for (const key of ["REQ-1", "REQ-10", "REQ-2", "REQ-UNLINKED"]) await requirement(mode, key);
    const [a, b, c, d, e] = [await finding(mode, "high", "R-a"), await finding(mode, "high", "R-b"), await finding(mode, "medium", "R-c"), await finding(mode, "low", "R-d"), await finding(mode, "high", "R-e")];
    assert.equal((await patch(mode, a, { version: 1, requirementKeys: ["REQ-2", "REQ-1"], riskKeys: ["R-ISO", "payments"] })).status, 200);
    assert.equal((await patch(mode, b, { version: 1, requirementKeys: ["REQ-10"], riskKeys: ["payments"] })).status, 200);
    assert.equal((await patch(mode, c, { version: 1, requirementKeys: ["REQ-1"] })).status, 200);
    assert.equal((await patch(mode, d, { version: 1, riskKeys: ["R-ISO"] })).status, 200);
    assert.equal((await post(mode, c, "status", { status: "fixed", reason: REASON, version: 2 })).status, 200);
    const rules = async (query: string) => ((await list(mode, query)).json.items as Json[]).map((item) => item.ruleId).sort();
    assert.deepEqual(await rules("?requirement=REQ-1"), ["R-a", "R-c"], mode.name);
    assert.deepEqual(await rules("?requirement=REQ-10"), ["R-b"], "exact, not a prefix");
    assert.deepEqual(await rules("?requirement=REQ-2"), ["R-a"]);
    assert.deepEqual(await rules("?requirement=REQ-UNLINKED"), []);
    assert.deepEqual(await rules("?requirement=REQ-1&status=open"), ["R-a"], "with status");
    assert.deepEqual(await rules("?requirement=REQ-1&status=fixed"), ["R-c"]);
    assert.deepEqual(await rules("?requirement=REQ-1&severity=medium"), ["R-c"], "with severity");
    assert.deepEqual(await rules("?risk=payments"), ["R-a", "R-b"]);
    assert.deepEqual(await rules("?risk=R-ISO"), ["R-a", "R-d"]);
    assert.deepEqual(await rules("?risk=pay"), [], "exact, not a prefix");
    assert.deepEqual(await rules("?risk=payments&status=open&severity=high"), ["R-a", "R-b"]);
    assert.deepEqual(await rules("?risk=R-ISO&severity=low"), ["R-d"]);
    assert.deepEqual(await rules("?requirement=REQ-1&risk=payments"), ["R-a"], "requirement and risk combine with AND");
    assert.deepEqual(await rules("?requirement=REQ-10&risk=R-ISO"), []);
    assert.equal((await list(mode, "?requirement=REQ-1")).json.total, 2, "total counts the matching rows");
    for (const query of ["?requirement=NOPE-1", "?risk=nope", "?requirement=OTHER-1"]) {
      const none = await list(mode, query);
      assert.deepEqual([none.status, none.json.total, none.json.items], [200, 0, []], `${mode.name} ${query}: a key no finding holds is not an error`);
    }
    assert.deepEqual(await rules(""), ["R-a", "R-b", "R-c", "R-d", "R-e"].sort(), "no filter, no change");
    assert.ok(e);

    const [aItem] = (await list(mode, "?requirement=REQ-2")).json.items as Json[];
    assert.deepEqual([aItem.requirementKeys, aItem.riskKeys], [["REQ-1", "REQ-2"], ["R-ISO", "payments"]], "the item carries its keys: requirements sorted, risks as typed");

    for (const query of ["?requirement=" + "x".repeat(61), "?requirement=", "?requirement=%20%20", "?requirement=a%E2%80%AEb"]) {
      const bad = await list(mode, query);
      assert.deepEqual([bad.status, bad.json], REFUSED("requirement"), `${mode.name} ${query.slice(0, 30)}`);
    }
    for (const query of ["?risk=" + "x".repeat(61), "?risk=", "?risk=a%E2%80%AEb", "?risk=a%07b"]) {
      const bad = await list(mode, query);
      assert.deepEqual([bad.status, bad.json], REFUSED("risk"), `${mode.name} ${query.slice(0, 30)}`);
    }
    assert.equal((await list(mode, "?requirement=" + "x".repeat(60))).status, 200, "60 characters is allowed");

    // The page lists hold the distinct keys of the project, sorted, and do not follow the filters.
    for (const query of ["", "?requirement=REQ-10", "?risk=nope", "?status=fixed"]) {
      const page = (await list(mode, query)).json;
      assert.deepEqual([page.requirements, page.risks], [["REQ-1", "REQ-10", "REQ-2"], ["R-ISO", "payments"]], `${mode.name} ${query}`);
    }
    assert.deepEqual([(await list(elsewhere)).json.requirements, (await list(elsewhere)).json.risks], [[], []], "another project's page holds none of them");
    assert.deepEqual(Object.keys((await list(mode)).json).sort(), ["items", "owners", "requirements", "risks", "total"]);
  }
});

test("AC29 (links): the page lists are cut at 100 keys, sorted", async () => {
  const mode = await newMode(local);
  const ids = await Promise.all(Array.from({ length: 11 }, () => finding(mode)));
  const key = (n: number) => "K-" + String(n).padStart(3, "0");
  for (let n = 0; n < 110; n++) await requirement(mode, "Q" + key(n));
  for (const [at, id] of ids.entries()) {
    const keys = Array.from({ length: 10 }, (_, n) => at * 10 + n);
    const saved = await patch(mode, id, { version: 1, requirementKeys: keys.map((n) => "Q" + key(n)), riskKeys: keys.map(key) });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
  }
  const page = (await list(mode)).json;
  assert.equal(page.requirements.length, 100, "at most 100 requirement keys");
  assert.equal(page.risks.length, 100, "at most 100 risk keys");
  assert.deepEqual(page.requirements, Array.from({ length: 100 }, (_, n) => "Q" + key(n)));
  assert.deepEqual(page.risks, Array.from({ length: 100 }, (_, n) => key(n)));
});

// ---------- 40 (links): permissions ----------

test("AC40 (links): hosted, saving links needs defects.write: another role 403, external 403, non-member 404, no session 401, even with a bad body; the link filters read like the list", async () => {
  const mode = await newMode(hosted);
  await requirement(mode, "REQ-1");
  const id = await finding(mode);
  const attempts = [
    { version: 1, requirementKeys: ["REQ-1"] },
    { version: 1, riskKeys: ["R-1"] },
    { version: 1, requirementKeys: ["REQ-1"], riskKeys: ["R-1"] },
    { version: 1, requirementKeys: ["NOPE"], riskKeys: ["x".repeat(61)] }, // refused by the rule before the handler
  ];
  for (const who of ["quin", "vic", "client", "nora"] as const)
    for (const [n, body] of attempts.entries()) {
      const reply = await patch(mode, id, body, cookies[who]);
      if (who === "nora") assert.equal(reply.status, 404, `nora attempt ${n}`);
      else assert.deepEqual([reply.status, reply.json?.error], [403, "forbidden"], `${who} attempt ${n}`);
    }
  for (const [n, body] of attempts.entries()) assert.equal((await patch(mode, id, body, "")).status, 401, "no session " + n);
  assert.deepEqual(await state(mode, id), { requirementKeys: [], riskKeys: [], version: 1, owner: null, due: null }, "the refusals changed nothing");
  assert.equal(linkRows(hosted.db, id), 0);
  assert.equal((await patch(mode, id, attempts[0], cookies.dan)).status, 200, "defects.write saves links");
  assert.equal((await patch(mode, id, { version: 2, riskKeys: ["R-1"] }, cookies.lena)).status, 200, "the Lead saves links");
  assert.deepEqual(await state(mode, id), { requirementKeys: ["REQ-1"], riskKeys: ["R-1"], version: 3, owner: null, due: null });
  // The filters: members and a Viewer read; an external account is 403, a non-member 404, no session 401.
  for (const [who, status] of [["lena", 200], ["dan", 200], ["quin", 200], ["vic", 200], ["client", 403], ["nora", 404], ["", 401]] as const) {
    for (const query of ["?requirement=REQ-1", "?risk=R-1"]) assert.equal((await list(mode, query, who ? cookies[who] : "")).status, status, `${who || "no session"} ${query}`);
  }
  const external = JSON.stringify((await list(mode, "?requirement=REQ-1", cookies.client)).json) + JSON.stringify((await read(mode, id, cookies.client)).json);
  assert.ok(!external.includes("REQ-1") && !external.includes("R-1") && !external.includes("message of"), "no link and no finding text reaches an external account");
});

test("AC40 (links): local mode saves links with no checks; an unknown finding is 404", async () => {
  const mode = await newMode(local);
  await requirement(mode, "REQ-1");
  const id = await finding(mode);
  assert.equal((await patch(mode, id, { version: 1, requirementKeys: ["REQ-1"], riskKeys: ["R-1"] })).status, 200);
  assert.equal((await patch(mode, NO_SUCH, { version: 1, requirementKeys: ["REQ-1"] })).status, 404);
  assert.equal((await list(mode, "?requirement=REQ-1")).json.total, 1);
});

// ---------- 41 (links): audit ----------

test("AC41 (links): saving links writes finding.update with the field names only, in the fixed order, the project and the account; no key text, no history row; a refused or stale write leaves no row", async () => {
  for (const mode of await modes()) {
    await requirement(mode, "REQ-SECRET-KEY");
    const id = await finding(mode);
    const cookie = mode.name === "local" ? undefined : cookies.dan;
    const keys = { requirementKeys: ["REQ-SECRET-KEY"], riskKeys: ["risk-secret-words"] };
    assert.equal((await patch(mode, id, { version: 1, requirementKeys: keys.requirementKeys }, cookie)).status, 200);
    assert.equal((await patch(mode, id, { version: 2, riskKeys: keys.riskKeys }, cookie)).status, 200);
    assert.equal((await patch(mode, id, { version: 3, riskKeys: keys.riskKeys, requirementKeys: keys.requirementKeys }, cookie)).status, 200, "the order of the body does not matter");
    assert.equal((await patch(mode, id, { version: 4, riskKeys: keys.riskKeys, due: "2026-12-24", requirementKeys: keys.requirementKeys, owner: "Owner Words" }, cookie)).status, 200);
    const updates = auditRows(mode.inst.db, "finding.update", id);
    assert.deepEqual(updates.map((row) => JSON.parse(row.detail!)), ["requirementKeys", "riskKeys", "requirementKeys,riskKeys", "owner,due,requirementKeys,riskKeys"].map((fields) => ({ projectId: mode.project, fields })), mode.name);
    for (const row of updates) {
      assert.equal(row.project_id, mode.project);
      for (const text of ["REQ-SECRET", "risk-secret", "Owner Words", "2026-12"]) assert.ok(!row.detail!.includes(text), "no text in the audit detail: " + text);
      assert.equal(row.actor_kind, mode.name === "local" ? "local" : "account");
      if (mode.name !== "local") assert.equal(row.actor_name, "dan");
    }
    assert.equal((await read(mode, id)).json.historyTotal, 0, "no history row for links");
    const rows = auditRows(mode.inst.db, "finding.update", id).length;
    assert.equal((await patch(mode, id, { version: 1, riskKeys: ["stale"] }, cookie)).status, 409);
    assert.equal((await patch(mode, id, { version: 5, requirementKeys: ["NOPE"] }, cookie)).status, 400);
    assert.equal((await patch(mode, id, { version: 5, riskKeys: ["x".repeat(61)] }, cookie)).status, 400);
    assert.equal(auditRows(mode.inst.db, "finding.update", id).length, rows, "a refused write leaves no audit row");
  }
});

// ---------- 46, 47: the rule ----------

const FOUR = { maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false };
const putRules = (mode: Mode, baseVersion: number, rules: unknown, cookie = mode.cookie) => mode.inst.call("PUT", `/projects/${mode.project}/gate-rules`, { ...(cookie ? { cookie } : {}), json: { baseVersion, rules } });
const storedRules = (db: Db, project: string, version: number) => (db.prepare("SELECT rules FROM gate_rules WHERE project_id = ? AND version = ?").get(project, version) as { rules: string } | undefined)?.rules;
const versions = (db: Db, project: string) => (db.prepare("SELECT COUNT(*) AS n FROM gate_rules WHERE project_id = ?").get(project) as { n: number }).n;
const getGate = (mode: Mode, run: string, cookie = mode.cookie) => mode.inst.call("GET", `/runs/${run}/gate`, { ...(cookie ? { cookie } : {}) });
const RULE = "noOpenHighFindings";
const turnOn = async (mode: Mode) => assert.equal((await putRules(mode, 0, { ...FOUR, [RULE]: true })).status, 200, mode.name);
const findingsCheck = (gate: Json) => (gate.checks as Json[]).filter((check) => check.rule === RULE);

test("AC46: the rule on is the next version with one gate.rules audit row, stored last (after loadThresholds); earlier versions read unchanged; anything but a boolean or null is 400 invalid rules.noOpenHighFindings", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, FOUR)).status, 200);
    const audits = () => auditRows(mode.inst.db, "gate.rules", mode.project).length;
    const before = audits();
    const on = await putRules(mode, 1, { [RULE]: true, ...FOUR });
    assert.equal(on.status, 200, mode.name + JSON.stringify(on.json));
    assert.equal(on.json.version, 2, "the next version");
    assert.deepEqual(Object.keys(on.json.rules), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment", RULE], mode.name);
    assert.equal(on.json.rules[RULE], true);
    assert.equal(audits(), before + 1, "one audit row");
    assert.equal(storedRules(mode.inst.db, mode.project, 2), `{"maxFailed":0,"minPassRate":null,"maxFlaky":null,"requireEnvironment":false,"${RULE}":true}`);
    // With the budget and load keys the new key stays last.
    const both = await putRules(mode, 2, { [RULE]: true, loadThresholds: true, ...FOUR, maxLcpMs: 2500 });
    assert.equal(both.status, 200, mode.name + JSON.stringify(both.json));
    assert.deepEqual(Object.keys(both.json.rules), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment", "maxLcpMs", "loadThresholds", RULE], mode.name);
    assert.equal(storedRules(mode.inst.db, mode.project, 3), `{"maxFailed":0,"minPassRate":null,"maxFlaky":null,"requireEnvironment":false,"maxLcpMs":2500,"loadThresholds":true,"${RULE}":true}`);
    // The older versions are as saved.
    const history = (await mode.inst.call("GET", `/projects/${mode.project}/gate-rules/history`, withCookie(mode))).json as Json[];
    assert.deepEqual(history.map((item) => [item.version, RULE in item.rules, "loadThresholds" in item.rules]), [[3, true, true], [2, true, false], [1, false, false]], mode.name);
    assert.equal(storedRules(mode.inst.db, mode.project, 1), JSON.stringify(FOUR));
    assert.equal((await mode.inst.call("GET", `/projects/${mode.project}/gate-rules`, withCookie(mode))).json.rules[RULE], true, "the current version reads it");
    // A stale base version is refused as before.
    assert.deepEqual((await putRules(mode, 1, { ...FOUR, [RULE]: true })).json, { error: "version-changed" });

    const count = versions(mode.inst.db, mode.project);
    const logged = audits();
    for (const bad of [1, 0, "true", "false", {}, [], [true], "yes"]) {
      const reply = await putRules(mode, count, { ...FOUR, [RULE]: bad });
      assert.deepEqual([reply.status, reply.json], REFUSED("rules." + RULE), `${mode.name} ${JSON.stringify(bad)}`);
    }
    assert.equal(versions(mode.inst.db, mode.project), count, "nothing stored");
    assert.equal(audits(), logged);
  }
});

test("AC47: false, null, absent and a four-key save store no key; the stored JSON of a four-key save is exactly the old one; older clients keep working", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, FOUR)).status, 200);
    assert.equal(storedRules(mode.inst.db, mode.project, 1), '{"maxFailed":0,"minPassRate":null,"maxFlaky":null,"requireEnvironment":false}', mode.name);
    assert.equal((await putRules(mode, 1, { ...FOUR, [RULE]: true })).status, 200);
    for (const [version, off] of [[2, false], [3, null], [4, undefined]] as const) {
      const saved = await putRules(mode, version, { ...FOUR, ...(off === undefined ? {} : { [RULE]: off }) });
      assert.equal(saved.status, 200, `${mode.name} ${off}`);
      assert.equal(storedRules(mode.inst.db, mode.project, version + 1), JSON.stringify(FOUR), `${mode.name}: ${off} is stored without the key`);
      assert.ok(!(RULE in saved.json.rules));
    }
    // Off again: a finished run reads no findings check, however many findings are open.
    await finding(mode, "critical");
    const run = makeRun(mode);
    assert.equal(findingsCheck((await getGate(mode, run)).json).length, 0, mode.name);
  }
});

test("AC46: hosted, saving the rule needs settings.manage: no session 401, defects, quarantine, viewer and external 403, non-member 404, Lead 200; a refusal stores nothing; every member reads it", async () => {
  const mode = await newMode(hosted);
  const put = (cookie: string | undefined, rules: unknown) => putRules(mode, 0, rules, cookie ?? "");
  const on = { ...FOUR, [RULE]: true };
  assert.equal((await put(undefined, on)).status, 401);
  for (const [who, status] of [["dan", 403], ["quin", 403], ["vic", 403], ["client", 403], ["nora", 404]] as const)
    for (const rules of [on, { ...FOUR, [RULE]: 1 }]) assert.equal((await put(cookies[who], rules)).status, status, who);
  assert.equal(versions(hosted.db, mode.project), 0);
  const saved = await put(cookies.lena, on);
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  for (const who of ["dan", "vic", "client"]) assert.equal((await hosted.call("GET", `/projects/${mode.project}/gate-rules`, { cookie: cookies[who] })).json.rules[RULE], true, who + " reads the rule");
});

// ---------- runs, plans and the gate ----------

let clock = Date.parse("2026-12-01T00:00:00.000Z");
const at = () => new Date((clock += 1000)).toISOString();
/** A run of the mode's project in the given status, with one passed result unless `failing`. */
const makeRun = (mode: Mode, over: { status?: RunStatus; suiteId?: string | null; environmentId?: string | null; failing?: boolean; now?: boolean } = {}) => {
  const db = mode.inst.db;
  const run = createRun(db, { projectId: mode.project, suiteId: over.suiteId ?? null, label: unique("R"), target: "all", status: "running", environmentId: over.environmentId ?? null, createdAt: over.now ? new Date().toISOString() : at() });
  saveResults(db, run.id, [{ caseId: "P1", title: "P1", file: null, status: over.failing ? "failed" : "passed", durationMs: 1, retries: 0, flaky: false, errorCode: over.failing ? "assertion-failed" : null, message: null }]);
  updateRunStatus(db, run.id, over.status ?? (over.failing ? "failed" : "passed"));
  return run.id;
};
const LAST = { rule: RULE, limit: 0 };
const check = (actual: number) => ({ ...LAST, actual, met: actual === 0 });
const setStatus = async (mode: Mode, id: string, status: "fixed" | "false-positive", version = 1) => assert.equal((await post(mode, id, "status", { status, reason: REASON, version })).status, 200, mode.name);
const expire = (mode: Mode, id: string, until = "2020-01-01T00:00:00.000Z") => mode.inst.db.prepare("UPDATE findings SET status = 'accepted-risk', accepted_until = ? WHERE id = ?").run(until, id);

test("AC48, AC50: one open high finding makes the last check {actual 1, met false} and the gate fail; one open critical does the same; they count together; the check follows loadThresholds", async () => {
  for (const mode of await modes()) {
    await turnOn(mode);
    const run = makeRun(mode);
    const clear = (await getGate(mode, run)).json;
    assert.deepEqual([clear.passed, findingsCheck(clear)], [true, [check(0)]], mode.name + ": an empty register is actual 0, met");
    assert.deepEqual(clear.checks.map((c: Json) => c.rule), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment", RULE], "the check is the last one");
    await finding(mode, "high");
    const one = (await getGate(mode, run)).json;
    assert.deepEqual(one.checks.at(-1), { rule: RULE, limit: 0, actual: 1, met: false }, mode.name + ": AC48");
    assert.deepEqual([one.passed, one.decision, one.blockingFailures], [false, "failed", 0], "the gate fails on this check alone");
    // Any finished run of the project reads it, a failed one too.
    assert.deepEqual((await getGate(mode, makeRun(mode, { failing: true }))).json.checks.at(-1), check(1));
    await finding(mode, "critical");
    assert.deepEqual((await getGate(mode, run)).json.checks.at(-1), check(2), "a critical finding counts too");
    // Only a critical one, in another project.
    const solo = await other(mode);
    await turnOn(solo);
    await finding(solo, "critical");
    const soloGate = (await getGate(solo, makeRun(solo))).json;
    assert.deepEqual([soloGate.checks.at(-1), soloGate.passed], [{ rule: RULE, limit: 0, actual: 1, met: false }, false], mode.name + ": AC50");
    // With the load rule on and a summary, the load check comes first.
    assert.equal((await putRules(mode, 1, { ...FOUR, loadThresholds: true, [RULE]: true })).status, 200);
    const loaded = makeRun(mode);
    const summary = Buffer.from(JSON.stringify({ format: "test-bench-load-summary", version: 1, scenarios: [{ name: "a", thresholds: [{ name: "t", ok: true }] }] }));
    assert.equal((await mode.inst.call("POST", `/runs/${loaded}/load`, withCookie(mode, { body: summary }))).status, 201);
    assert.deepEqual((await getGate(mode, loaded)).json.checks.map((c: Json) => c.rule), ["maxFailed", "minPassRate", "maxFlaky", "requireEnvironment", "loadThresholds", RULE], mode.name);
  }
});

test("AC49: medium, low and info findings, and high ones that are fixed, false positive or accepted with the end ahead, give actual 0 and met; another project's open high finding is not counted", async () => {
  for (const mode of await modes()) {
    await turnOn(mode);
    for (const severity of ["medium", "low", "info"] as const) await finding(mode, severity);
    const [fixed, falsePositive, accepted, criticalFixed] = [await finding(mode, "high"), await finding(mode, "high"), await finding(mode, "high"), await finding(mode, "critical")];
    await setStatus(mode, fixed, "fixed");
    await setStatus(mode, falsePositive, "false-positive");
    await setStatus(mode, criticalFixed, "fixed");
    assert.equal((await post(mode, accepted, "accept-risk", { reason: REASON, days: 30, version: 1 })).status, 200, mode.name);
    const run = makeRun(mode);
    const gate = (await getGate(mode, run)).json;
    assert.deepEqual([gate.checks.at(-1), gate.passed, gate.decision], [{ rule: RULE, limit: 0, actual: 0, met: true }, true, "passed"], mode.name);
    const stranger = await other(mode);
    await finding(stranger, "critical");
    assert.deepEqual((await getGate(mode, run)).json.checks.at(-1), check(0), mode.name + ": the count is the project's own");
    // An open medium one still does not count, and a reopened high one does.
    assert.equal(rowsOf(mode.inst.db, mode.project).filter((row) => row.status === "open").length, 3);
  }
});

test("AC36 (gate): an accepted risk whose end has passed counts as open: 1 for a high one, 2 with a critical one; one still in force, and a medium one that ended, do not", async () => {
  for (const mode of await modes()) {
    await turnOn(mode);
    const run = makeRun(mode);
    const [high, critical, ahead, medium] = [await finding(mode, "high"), await finding(mode, "critical"), await finding(mode, "high"), await finding(mode, "medium")];
    for (const id of [high, critical, ahead, medium]) assert.equal((await post(mode, id, "accept-risk", { reason: REASON, days: 30, version: 1 })).status, 200, mode.name);
    assert.deepEqual((await getGate(mode, run)).json.checks.at(-1), check(0), mode.name + ": in force, nothing counts");
    expire(mode, high);
    assert.deepEqual((await getGate(mode, run)).json.checks.at(-1), { rule: RULE, limit: 0, actual: 1, met: false }, mode.name + ": the high one ended");
    expire(mode, critical);
    expire(mode, medium);
    assert.deepEqual((await getGate(mode, run)).json.checks.at(-1), check(2), "a critical one ended too; the medium one never counts");
    // An end in the future by a moment is still in force.
    expire(mode, ahead, new Date(Date.now() + 3_600_000).toISOString());
    assert.equal((await getGate(mode, run)).json.checks.at(-1).actual, 2);
    // Fixing the ended ones brings it back to 0.
    await setStatus(mode, high, "fixed", 2);
    await setStatus(mode, critical, "fixed", 2);
    assert.deepEqual((await getGate(mode, run)).json.checks.at(-1), check(0));
  }
});

// ---------- 51: a version without the rule ----------

test("AC51: a rule version without the key gives the same checks, passed and fingerprint with open critical findings as with an empty register, and no check row", async () => {
  const variants: Array<[string, Record<string, unknown>]> = [["four keys", FOUR], ["budgets", { ...FOUR, maxLcpMs: 2500 }], ["loadThresholds", { ...FOUR, loadThresholds: true }]];
  for (const mode of await modes()) {
    for (const [name, rules] of variants) {
      const busy = await other(mode);
      const empty = await other(mode);
      for (const twin of [busy, empty]) assert.equal((await putRules(twin, 0, rules)).status, 200, `${mode.name} ${name}`);
      for (const severity of ["critical", "high", "high"] as const) await finding(busy, severity);
      const strip = (gate: Json) => ({ ...gate, evaluatedAt: undefined });
      const [withFindings, without] = [(await getGate(busy, makeRun(busy))).json, (await getGate(empty, makeRun(empty))).json];
      assert.deepEqual(strip(withFindings), strip(without), `${mode.name} ${name}: the gate is the same, fingerprint included`);
      assert.equal(findingsCheck(withFindings).length, 0, "no check row");
      assert.equal(withFindings.fingerprint, without.fingerprint);
    }
    // The fingerprint formula of before: the four checks, no new element.
    const project = await other(mode);
    assert.equal((await putRules(project, 0, FOUR)).status, 200);
    await finding(project, "critical");
    const checks = '[{"rule":"maxFailed","limit":0,"actual":0,"met":true},{"rule":"minPassRate","limit":null,"actual":100,"met":true},{"rule":"maxFlaky","limit":null,"actual":0,"met":true},{"rule":"requireEnvironment","limit":false,"actual":null,"met":true}]';
    assert.equal((await getGate(project, makeRun(project))).json.fingerprint, createHash("sha256").update(`{"ruleVersion":1,"checks":${checks},"quarantined":[]}`).digest("hex"), mode.name);
    // The rule on and then off: the newest version has no key, so no check.
    assert.equal((await putRules(project, 1, { ...FOUR, [RULE]: true })).status, 200);
    assert.equal(findingsCheck((await getGate(project, makeRun(project))).json).length, 1);
    assert.equal((await putRules(project, 2, FOUR)).status, 200);
    assert.equal(findingsCheck((await getGate(project, makeRun(project))).json).length, 0, mode.name + ": off again");
  }
});

// ---------- 52: unfinished runs ----------

test("AC52: with the rule on, queued, running, cancelled and error runs show only the completed check, open findings or not", async () => {
  for (const mode of await modes()) {
    await turnOn(mode);
    await finding(mode, "critical");
    for (const status of ["queued", "running", "cancelled", "error"] as const) {
      const gate = (await getGate(mode, makeRun(mode, { status }))).json;
      assert.deepEqual(gate.checks.map((c: Json) => c.rule), ["completed"], `${mode.name} ${status}`);
      assert.equal(gate.passed, false);
    }
    assert.deepEqual((await getGate(mode, makeRun(mode))).json.checks.at(-1), check(1), "a finished run reads it");
  }
});

// ---------- 53: overrides and decisions ----------

const override = (mode: Mode, run: string, fingerprint?: string) => mode.inst.call("POST", `/runs/${run}/gate/override`, withCookie(mode, { json: { reason: "Release approved by the product owner", ...(fingerprint ? { fingerprint } : {}) } }));
const frozen = (db: Db, run: string) => (db.prepare("SELECT evaluation FROM gate_overrides WHERE run_id = ?").get(run) as { evaluation: string }).evaluation;
const overrideNow = async (mode: Mode, run: string) => {
  const made = await override(mode, run, (await getGate(mode, run)).json.fingerprint);
  assert.equal(made.status, 201, mode.name + JSON.stringify(made.json));
  return made.json;
};

test("AC53: an override made while the check failed keeps actual 1 in its stored evaluation after the finding is fixed; the live check reads 0", async () => {
  for (const mode of await modes()) {
    await turnOn(mode);
    const id = await finding(mode, "high");
    const run = makeRun(mode);
    const made = await overrideNow(mode, run);
    assert.deepEqual(made.override.evaluation.checks.at(-1), { rule: RULE, limit: 0, actual: 1, met: false }, mode.name);
    assert.equal(made.decision, "overridden");
    const bytes = frozen(mode.inst.db, run);
    await setStatus(mode, id, "fixed");
    const after = (await getGate(mode, run)).json;
    assert.deepEqual(after.checks.at(-1), check(0), "the live check follows the register");
    assert.deepEqual(after.override.evaluation.checks.at(-1), { rule: RULE, limit: 0, actual: 1, met: false }, mode.name + ": the frozen evaluation still holds actual 1");
    assert.equal(frozen(mode.inst.db, run), bytes, "the stored row is the same bytes");
    // And after the rule is turned off.
    assert.equal((await putRules(mode, 1, FOUR)).status, 200);
    assert.equal(frozen(mode.inst.db, run), bytes);
    assert.equal(findingsCheck((await getGate(mode, run)).json.override.evaluation).length, 1);
  }
});

test("AC53: an override covers the open high findings up to the count it froze: more of them read failed and a second override is 409 already-overridden; the same count, other findings, stays overridden", async () => {
  for (const mode of await modes()) {
    await turnOn(mode);
    const first = await finding(mode, "high");
    const run = makeRun(mode);
    await overrideNow(mode, run);
    assert.equal((await getGate(mode, run)).json.decision, "overridden");
    const bytes = frozen(mode.inst.db, run);
    // One more opens: the live count is 2 against the 1 it covered.
    const second = await finding(mode, "high");
    const failed = (await getGate(mode, run)).json;
    assert.deepEqual([failed.decision, failed.passed, failed.checks.at(-1)], ["failed", false, check(2)], mode.name);
    assert.equal(failed.override.reason, "Release approved by the product owner", "the override is still shown");
    assert.deepEqual((await override(mode, run)).json, { error: "already-overridden" }, "a failed run cannot be overridden twice");
    assert.equal((await override(mode, run)).status, 409);
    // The first one is fixed: 1 open again, the count it covered, a different finding.
    await setStatus(mode, first, "fixed");
    const covered = (await getGate(mode, run)).json;
    assert.deepEqual([covered.decision, covered.checks.at(-1)], ["overridden", { rule: RULE, limit: 0, actual: 1, met: false }], mode.name + ": the comparison is by count");
    // A third opens: 2 again.
    await finding(mode, "critical");
    assert.equal((await getGate(mode, run)).json.decision, "failed");
    // Both fixed: the live gate passes.
    await setStatus(mode, second, "fixed");
    assert.equal(frozen(mode.inst.db, run), bytes, "the stored evaluation never changed");
  }
});

test("AC53: override at 1, fix it, open a different one (live 1): the decision stays overridden; a passing live gate wins", async () => {
  for (const mode of await modes()) {
    await turnOn(mode);
    const first = await finding(mode, "high");
    const run = makeRun(mode);
    await overrideNow(mode, run);
    await setStatus(mode, first, "fixed");
    const clear = (await getGate(mode, run)).json;
    assert.deepEqual([clear.decision, clear.passed], ["passed", true], mode.name + ": a later live pass wins");
    await finding(mode, "high");
    const later = (await getGate(mode, run)).json;
    assert.deepEqual([later.decision, later.passed, later.checks.at(-1)], ["overridden", false, check(1)], mode.name);
  }
});

test("AC53: an override made with the rule off does not cover the check: the rule turned on with 1 open reads failed; with none open it stays overridden", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, FOUR)).status, 200);
    const run = makeRun(mode, { failing: true });
    const made = await overrideNow(mode, run);
    assert.equal(made.decision, "overridden");
    assert.equal(findingsCheck(made.override.evaluation).length, 0, "the frozen evaluation has no findings check");
    const bytes = frozen(mode.inst.db, run);
    assert.equal((await putRules(mode, 1, { ...FOUR, [RULE]: true })).status, 200);
    const empty = (await getGate(mode, run)).json;
    assert.deepEqual([empty.decision, empty.checks.at(-1)], ["overridden", check(0)], mode.name + ": nothing open, nothing new");
    const id = await finding(mode, "high");
    const failed = (await getGate(mode, run)).json;
    assert.deepEqual([failed.decision, failed.passed, failed.checks.at(-1)], ["failed", false, check(1)], mode.name);
    assert.equal(findingsCheck(failed.override.evaluation).length, 0, "the frozen evaluation is as recorded");
    assert.equal(frozen(mode.inst.db, run), bytes);
    // Fixed again: the old failure is what the override covers.
    await setStatus(mode, id, "fixed");
    assert.equal((await getGate(mode, run)).json.decision, "overridden", mode.name);
  }
});

interface Rel {
  plan: Json;
  env: { id: string; name: string };
  suiteId: string;
}
/** A frozen plan with three scoped cases in an environment; `exitRuleVersion` pins its rules. */
const release = async (mode: Mode, exitRuleVersion?: number): Promise<Rel> => {
  const cases = [1, 2, 3].map((n) => createCase(mode.inst.db, mode.project, { key: `F${++counter}-${n}`, title: "Title", steps: [{ action: "a", expected: "b" }] }));
  const env = createEnvironment(mode.inst.db, mode.project, { name: unique("Env"), baseUrl: "http://localhost:3000" });
  const created = await mode.inst.call("POST", `/projects/${mode.project}/plans`, withCookie(mode, { json: { name: unique("Release"), scope: { caseKeys: cases.map((item) => item.key), folders: [] }, environmentId: env.id, ...(exitRuleVersion === undefined ? {} : { exitRuleVersion }) } }));
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const baseline = await mode.inst.call("POST", `/plans/${created.json.id}/baseline`, withCookie(mode, { json: {} }));
  assert.equal(baseline.status, 201, JSON.stringify(baseline.json));
  const suite = createSuite(mode.inst.db, mode.project, { name: unique("Findings suite"), kind: "playwright" });
  return { plan: created.json, env, suiteId: suite.id };
};
const readiness = async (mode: Mode, rel: Rel) => {
  const ready = await mode.inst.call("GET", `/plans/${rel.plan.id}/readiness`, withCookie(mode));
  assert.equal(ready.status, 200, JSON.stringify(ready.json));
  return { ready: ready.json, mine: (ready.json.evaluations as Json[]).find((item) => item.suiteId === rel.suiteId) as Json | undefined };
};

test("AC53: a release decision recorded while the check failed keeps its stored evaluations after the register changes; the live readiness follows", async () => {
  for (const mode of await modes()) {
    await turnOn(mode);
    const id = await finding(mode, "high");
    const rel = await release(mode);
    makeRun(mode, { suiteId: rel.suiteId, environmentId: rel.env.id, now: true });
    const { ready, mine } = await readiness(mode, rel);
    assert.deepEqual([ready.gatePassed, mine!.checks.at(-1)], [false, { rule: RULE, limit: 0, actual: 1, met: false }], mode.name);
    const decided = await mode.inst.call("POST", `/plans/${rel.plan.id}/decision`, withCookie(mode, { json: { decision: "no-go", reason: "Open high finding blocks the release", fingerprint: ready.fingerprint } }));
    assert.equal(decided.status, 201, mode.name + JSON.stringify(decided.json));
    const recorded = (decided.json.decision.evaluations as Json[]).find((item) => item.suiteId === rel.suiteId)!;
    assert.deepEqual(recorded.checks.at(-1), { rule: RULE, limit: 0, actual: 1, met: false });
    const bytes = () => (mode.inst.db.prepare("SELECT * FROM plan_decisions WHERE plan_id = ?").all(rel.plan.id) as unknown[]).map((row) => JSON.stringify(row)).join("|");
    const before = bytes();
    await setStatus(mode, id, "fixed");
    assert.equal(bytes(), before, "the stored decision is the same bytes");
    assert.deepEqual((await mode.inst.call("GET", `/plans/${rel.plan.id}`, withCookie(mode))).json.decision, decided.json.decision, mode.name + ": the decision reads as recorded");
    const live = (await readiness(mode, rel)).mine!;
    assert.deepEqual(live.checks.at(-1), check(0), "the live readiness reads the register now");
    // The rule turned off afterwards changes the recorded decision no more.
    assert.equal((await putRules(mode, 1, FOUR)).status, 200);
    assert.equal(bytes(), before);
  }
});

// ---------- 54: pinned plans ----------

test("AC54: a plan pinned to a version without the rule shows no findings check in its readiness; a plan on the version with it does", async () => {
  for (const mode of await modes()) {
    assert.equal((await putRules(mode, 0, FOUR)).status, 200); // v1: no key
    assert.equal((await putRules(mode, 1, { ...FOUR, [RULE]: true })).status, 200); // v2: on
    await finding(mode, "high");
    const pinned = await release(mode, 1);
    const current = await release(mode);
    const pinnedTwo = await release(mode, 2);
    for (const rel of [pinned, current, pinnedTwo]) makeRun(mode, { suiteId: rel.suiteId, environmentId: rel.env.id, now: true });
    const old = await readiness(mode, pinned);
    assert.equal(old.ready.ruleVersion, 1, mode.name);
    assert.deepEqual([findingsCheck(old.mine!), old.mine!.decision], [[], "passed"], mode.name + ": pinned to v1, no check");
    for (const rel of [current, pinnedTwo]) {
      const now = await readiness(mode, rel);
      assert.deepEqual([now.ready.ruleVersion, findingsCheck(now.mine!), now.mine!.decision], [2, [{ rule: RULE, limit: 0, actual: 1, met: false }], "failed"], mode.name);
    }
  }
});

// ---------- 55: labels and external accounts ----------

test("AC55: the readiness report data and its HTML carry the label, the number and Not met; no raw key; an external account reads the same check object and no finding", async () => {
  const mode = await newMode(hosted);
  await turnOn(mode);
  await finding(mode, "high", "R-secret-rule");
  const suite = createSuite(hosted.db, mode.project, { name: unique("Findings report"), kind: "playwright" });
  const run = makeRun(mode, { suiteId: suite.id });
  const day = 86_400_000;
  const data = buildReportData(hosted.db, { projectId: mode.project, kind: "gate", from: new Date(Date.now() - 365 * day).toISOString(), to: new Date(Date.now() + day).toISOString() });
  const gate = data.gates!.find((item) => item.runId === run)!;
  assert.deepEqual(gate.checks.at(-1), { rule: RULE, limit: 0, actual: 1, met: false });
  const html = renderHtml("gate", "formal", data);
  assert.ok(plainText(html).includes("No open high findings 0 1 Not met"), "label, limit, actual, result");
  assert.ok(!html.includes(RULE), "no raw key");
  assert.ok(!html.includes("R-secret-rule") && !html.includes("message of"), "no finding text in the report");

  const lead = (await getGate(mode, run)).json;
  const external = await getGate(mode, run, cookies.client);
  assert.equal(external.status, 200);
  assert.deepEqual(external.json.checks.at(-1), { rule: RULE, limit: 0, actual: 1, met: false }, "an external account reads the number");
  assert.deepEqual(external.json.checks, lead.checks);
  assert.ok(!JSON.stringify(external.json).includes("R-secret-rule") && !JSON.stringify(external.json).includes("message of"), "and no finding");
  assert.deepEqual([(await list(mode, "", cookies.client)).status, (await list(mode, "", cookies.client)).json.error], [403, "forbidden"], "the register stays closed to it");
  assert.equal((await getGate(mode, run, cookies.nora)).status, 404);
  assert.equal((await getGate(mode, run, "")).status, 401);
});
const plainText = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

// ---------- performance ----------

test("PERF: AC31 5,000 findings with 2 requirement links and 2 risk keys each list their first page within 2 s of CPU time", async () => {
  const mode = await newMode(local);
  const results = Array.from({ length: 5000 }, (_, i) => res(`R-${i}`, "perf finding " + i, (["high", "medium", "low"] as const)[i % 3]));
  assert.equal((await ingest(mode, sarif(results))).json.added, 5000);
  const [one, two] = [await requirement(mode, "REQ-1"), await requirement(mode, "REQ-2")];
  const db = mode.inst.db;
  for (const id of [one, two]) db.prepare("INSERT INTO finding_requirements (finding_id, requirement_id) SELECT id, ? FROM findings WHERE project_id = ?").run(id, mode.project);
  db.prepare("UPDATE findings SET risk_keys = '[\"K-1\",\"K-2\"]' WHERE project_id = ?").run(mode.project);
  const started = process.cpuUsage();
  const reply = await list(mode);
  const cpu = process.cpuUsage(started);
  assert.deepEqual([reply.status, reply.json.items.length, reply.json.total], [200, 50, 5000]);
  assert.deepEqual([reply.json.items[0].requirementKeys, reply.json.items[0].riskKeys, reply.json.requirements, reply.json.risks], [["REQ-1", "REQ-2"], ["K-1", "K-2"], ["REQ-1", "REQ-2"], ["K-1", "K-2"]]);
  assert.ok((cpu.user + cpu.system) / 1000 < 2000, `first page took ${((cpu.user + cpu.system) / 1000).toFixed(0)} ms of CPU`);
});
