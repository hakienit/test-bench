// TB-051 slice b, hosted half beyond tb051b-results.test.ts: bulk saves, the 2000-item response, typed defects in the
// traceability matrix, the report's testers and per-case executor/evidence, and external accounts in every report format.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { inflateRawSync } from "node:zlib";
import { addArtifact, bootstrapAdmin, createCase, createCycle, type Db, openDb, prepareDataDir, recordResults, setMember } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { buildReportData } from "./report-data.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

const PASSWORD = "temporary password 1";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

let base: string;
let db: Db;
let port: number;
let close: () => Promise<void>;
const cookies: Record<string, string> = {};
let project: string;
const alice = { executedBy: "alice", executedByName: "Alice B", mayLinkDefects: true };
const bob = { executedBy: "bob", executedByName: "Bob K", mayLinkDefects: true };

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address() as { port: number };
      probe.close(() => done(free));
    }),
  );
}

function raw(method: string, path: string, headers: Record<string, string>, body?: Buffer): Promise<{ status: number; type: string; cookie: string; bytes: Buffer }> {
  return new Promise((done, fail) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers: { Host: `127.0.0.1:${port}`, ...headers }, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => done({ status: res.statusCode ?? 0, type: String(res.headers["content-type"] ?? ""), cookie: String(res.headers["set-cookie"] ?? "").split(";")[0]!, bytes: Buffer.concat(chunks) }));
    });
    req.on("error", fail);
    req.end(body);
  });
}

async function send(method: string, path: string, who: string | null, json?: unknown): Promise<{ status: number; json: Json; bytes: Buffer }> {
  const headers: Record<string, string> = {
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(json !== undefined ? { "Content-Type": "application/json" } : {}),
    ...(who ? { Cookie: cookies[who]! } : {}),
  };
  const res = await raw(method, path, headers, json === undefined ? undefined : Buffer.from(JSON.stringify(json)));
  return { status: res.status, json: res.type.includes("json") ? JSON.parse(res.bytes.toString("utf8")) : null, bytes: res.bytes };
}

async function login(username: string): Promise<string> {
  const body = Buffer.from(JSON.stringify({ username, password: PASSWORD }));
  return (await raw("POST", "/auth/login", { Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json" }, body)).cookie;
}

/** One file of a zip (DOCX, XLSX), through the central directory. */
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
      const data = zip.subarray(start, start + size);
      return (method === 8 ? inflateRawSync(data) : data).toString("utf8");
    }
    at += 46 + skip;
  }
  throw new Error("not in zip: " + name);
}

const evidence = (cycleId: string, caseId: string, name: string) =>
  addArtifact(db, { projectId: project, source: "manual", kind: "file", cycleId, caseId, name, type: "text/plain; charset=utf-8", size: 10, path: `evidence/cycles/${cycleId}/${name}` });

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-051b-hosted-"));
  const dir = await prepareDataDir(join(base, "data"));
  db = openDb(dir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dir);
  port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dir), dataDir: dir, version: "test", port, publicOrigin: "https://bench.example.test" });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  close = async () => {
    await new Promise((done) => bench.server.close(done));
    await runs.stop();
    db.close();
  };
  bootstrapAdmin(db, "admin", PASSWORD);
  db.exec("UPDATE users SET must_change_password = 0");
  cookies.admin = await login("admin");
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const body of [
    { username: "alice", name: "Alice B", password: PASSWORD },
    { username: "bob", name: "Bob K", password: PASSWORD },
    { username: "viewer", password: PASSWORD },
    { username: "client", password: PASSWORD, kind: "external", expiresAt: week },
  ])
    assert.equal((await send("POST", "/users", "admin", body)).status, 201, body.username);
  db.exec("UPDATE users SET must_change_password = 0");
  project = (await send("POST", "/projects", "admin", { name: "Reports", lead: "admin" })).json.id;
  for (const [username, roleId] of [["alice", "member"], ["bob", "member"], ["viewer", "viewer"], ["client", "viewer"]] as const) setMember(db, project, { username, roleId });
  for (const username of ["alice", "bob", "viewer", "client"]) cookies[username] = await login(username);
});

after(async () => {
  await close();
  await rm(base, { recursive: true, force: true });
});

test("AC30: marking 10 untested items in one save gives each an executor, a time and one history entry", async () => {
  const cases = Array.from({ length: 10 }, (_, n) => createCase(db, project, { key: `BULK-${n}`, title: `Bulk ${n}` }).id);
  const cycle = createCycle(db, project, { name: "Bulk", caseIds: cases }).id;
  const saved = await send("POST", `/cycles/${cycle}/results`, "alice", { results: cases.map((caseId) => ({ caseId, status: "passed" })) });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.saved.length, 10);
  for (const item of saved.json.saved) {
    assert.deepEqual([item.executedBy, item.executedByName, item.history.length, item.revision], ["alice", "Alice B", 1, 1]);
    assert.ok(item.executedAt);
  }
  const detail = (await send("GET", `/cycles/${cycle}`, "bob")).json;
  assert.ok(detail.items.every((item: Json) => item.executedBy === "alice" && item.executedAt && item.revision === 1));
  assert.equal((await send("GET", `/cycles/${cycle}/items/${cases[7]}`, "bob")).json.history.length, 1);
});

test("AC34: a cycle of 2000 items answers one save with the saved item and the counts, never the item list", async () => {
  const cases = Array.from({ length: 2000 }, (_, n) => createCase(db, project, { key: `BIG-${n}`, title: `Big ${n}` }).id);
  const cycle = createCycle(db, project, { name: "Big", caseIds: cases }).id;
  const saved = await send("POST", `/cycles/${cycle}/results`, "alice", { results: [{ caseId: cases[1999], status: "failed" }] });
  assert.equal(saved.status, 200);
  assert.ok(!("items" in saved.json));
  assert.equal(saved.json.saved.length, 1);
  assert.deepEqual([saved.json.counts.failed, saved.json.counts.untested], [1, 1999]);
  assert.ok(saved.bytes.length < 5000, `the answer is small, got ${saved.bytes.length} bytes`);
});

test("AC36-AC38, AC40: a typed key is a defect on that case, shown in the traceability matrix; a 61-character key stores nothing", async () => {
  const caseId = createCase(db, project, { key: "TRC-1", title: "Traced" }).id;
  const cycle = createCycle(db, project, { name: "Trace", caseIds: [caseId] }).id;
  for (let again = 0; again < 2; again++) {
    const saved = await send("POST", `/cycles/${cycle}/results`, "bob", { results: [{ caseId, status: "failed", defectKey: "BUG-12" }] });
    assert.equal(saved.status, 200, "save " + again);
  }
  const defects = (await send("GET", `/projects/${project}/defects`, "bob")).json;
  assert.deepEqual(defects.filter((defect: Json) => defect.key === "BUG-12").map((defect: Json) => defect.caseKey), ["TRC-1"], "one row for the key and case");
  const matrix = (await send("GET", `/projects/${project}/traceability`, "bob")).json;
  const row = [...matrix.requirements.flatMap((requirement: Json) => requirement.cases), ...matrix.unlinkedCases].find((item: Json) => item.key === "TRC-1");
  assert.deepEqual(row.defects.map((defect: Json) => defect.key), ["BUG-12"]);
  const long = await send("POST", `/cycles/${cycle}/results`, "bob", { results: [{ caseId, status: "passed", defectKey: "X".repeat(61) }] });
  assert.equal(long.status, 400);
  const item = (await send("GET", `/cycles/${cycle}/items/${caseId}`, "bob")).json;
  assert.deepEqual([item.status, item.defectKey, item.revision], ["failed", "BUG-12", 2]);
});

/** A closed-form cycle of 10 results: Alice B 6 (2 failed), Bob K 4 (1 failed), one of Alice's with proof, one case untested. */
function reportCycle(name: string, freeTextTester: string) {
  const cases = Array.from({ length: 11 }, (_, n) => createCase(db, project, { key: `${name.toUpperCase()}-${n}`, title: `${name} ${n}` }).id);
  const cycle = createCycle(db, project, { name, tester: freeTextTester, caseIds: cases }).id;
  const by = (actor: typeof alice, ids: string[], failed: number) =>
    recordResults(db, cycle, ids.map((caseId, n) => ({ caseId, status: n < failed ? "failed" : "passed" })), actor);
  by(alice, cases.slice(0, 6), 2);
  by(bob, cases.slice(6, 10), 1);
  return { cycle, cases };
}

test("AC77: the testers list is the executors with their counts, not the cycle's free-text tester", () => {
  const { cycle } = reportCycle("Testers", "Free Text Tester");
  const data = buildReportData(db, { projectId: project, kind: "cycle", cycleId: cycle });
  assert.deepEqual([...data.manual!.testers].sort((a, b) => a.name.localeCompare(b.name)), [
    { name: "Alice B", executed: 6, failed: 2 },
    { name: "Bob K", executed: 4, failed: 1 },
  ]);
});

test("AC78, AC79: each case row carries executor, time, defect key and evidence names; an old result reads not recorded", () => {
  const { cycle, cases } = reportCycle("Rows", "x");
  recordResults(db, cycle, [{ caseId: cases[0]!, status: "failed", defectKey: "BUG-9", revision: 1 }], alice);
  evidence(cycle, cases[0]!, "proof-a.txt");
  evidence(cycle, cases[0]!, "proof-b.txt");
  db.prepare("UPDATE cycle_items SET executed_by = NULL, executed_by_name = NULL WHERE cycle_id = ? AND case_id = ?").run(cycle, cases[8]!);
  const rows = new Map(buildReportData(db, { projectId: project, kind: "cycle", cycleId: cycle }).cycle!.items.map((item) => [item.key, item]));
  const first = rows.get("ROWS-0")!;
  assert.deepEqual([first.executedBy, first.defectKey, first.evidence.sort()], ["Alice B", "BUG-9", ["proof-a.txt", "proof-b.txt"]]);
  assert.ok(first.executedAt);
  assert.deepEqual(rows.get("ROWS-1")!.evidence, []);
  assert.deepEqual([rows.get("ROWS-8")!.executedBy, rows.get("ROWS-8")!.status], [null, "passed"], "an old result has no executor");
  assert.equal(rows.get("ROWS-10")!.executedBy, null, "a case not run has none");
  assert.equal(buildReportData(db, { projectId: project, kind: "cycle", cycleId: cycle }).manual!.testers.some((tester) => tester.name === "not recorded"), true);
});

/** The exported report in every format the cycle offers, as readable text. */
async function exports(who: string, cycle: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const style of ["executive", "formal", "analysis"]) {
    const res = await send("GET", `/cycles/${cycle}/report?format=html&style=${style}`, who);
    assert.equal(res.status, 200, `html ${style} for ${who}`);
    out["html/" + style] = res.bytes.toString("utf8");
  }
  const docx = await send("GET", `/cycles/${cycle}/report?format=docx`, who);
  assert.equal(docx.status, 200);
  out.docx = unzip(docx.bytes, "word/document.xml");
  const xlsx = await send("GET", `/cycles/${cycle}/report?format=xlsx`, who);
  assert.equal(xlsx.status, 200);
  out.xlsx = unzip(xlsx.bytes, "xl/sharedStrings.xml");
  return out;
}

test("AC82: a Viewer exports the report as before (200 in every format) and reads the executors", async () => {
  const { cycle, cases } = reportCycle("Viewer", "x");
  evidence(cycle, cases[1]!, "viewer-proof.txt");
  const files = await exports("viewer", cycle);
  for (const [format, text] of Object.entries(files)) assert.ok(text.includes("Alice B") && text.includes("Bob K"), `${format} names the executors`);
  assert.ok(files["html/formal"]!.includes("viewer-proof.txt"));
});

test("external account: no executor name and no evidence name in any report format; the report still builds", async () => {
  const { cycle, cases } = reportCycle("Client", "Free Text Tester");
  evidence(cycle, cases[0]!, "secret-proof.txt");
  for (const [format, text] of Object.entries(await exports("client", cycle))) {
    for (const hidden of ["Alice B", "Bob K", "secret-proof.txt"]) assert.ok(!text.includes(hidden), `${format} shows ${hidden}`);
    assert.doesNotMatch(text, /\balice\b|\bbob\b/, format + " shows a username");
  }
  const html = (await exports("client", cycle))["html/formal"]!;
  assert.match(html, /not recorded/, "the result rows still say who is unknown");
  assert.ok(html.includes("CLIENT-0"), "and the cases are there");
});
