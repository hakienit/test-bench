import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  acceptFindingRisk,
  ConflictError,
  countOpenHighFindings,
  createProject,
  createRequirement,
  createRun,
  cutFinding,
  deleteRequirement,
  evaluateGate,
  FINDING_LIMITS,
  gateView,
  getFinding,
  importFindings,
  importLoadSummary,
  InputError,
  listFindings,
  NotFoundError,
  openDb,
  overrideGate,
  parseGateRules,
  parseSarif,
  prepareDataDir,
  saveGateRules,
  setFindingStatus,
  updateFinding,
  withActor,
  type Db,
  type FindingSeverity,
  type ParsedFinding,
  type RunStatus,
} from "./index.ts";

// TB-081a B1 (ADR 0068): the SARIF parser, identity, cleaning and cut, the upsert and the person writes. QA's
// tb081a-findings.test.ts covers the acceptance criteria over HTTP.

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-findings-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  return { base, db, project: createProject(db, { name: "P" }) };
}
async function withDb(work: (db: Db, projectId: string) => void | Promise<void>) {
  const { base, db, project } = await setup();
  try {
    await withActor({ kind: "local", id: null, name: "Tess" }, () => work(db, project.id));
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
}

const encode = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const result = (over: Record<string, unknown> = {}) => ({
  ruleId: "R1",
  message: { text: "Bad thing" },
  locations: [{ physicalLocation: { artifactLocation: { uri: "src/a.ts" }, region: { startLine: 10 } } }],
  ...over,
});
const run = (results: unknown, tool = "Scanner", rules: unknown[] = []) => ({ tool: { driver: { name: tool, rules } }, results });
const sarif = (...runs: unknown[]) => encode({ version: "2.1.0", runs });
const parse = (results: unknown[], rules: unknown[] = []) => parseSarif(sarif(run(results, "Scanner", rules)));
const one = (over: Record<string, unknown> = {}, rules: unknown[] = []) => {
  const { findings } = parse([result(over)], rules);
  assert.equal(findings.length, 1);
  return findings[0]!;
};
const refused = (bytes: Uint8Array, field: string, code: string) =>
  assert.throws(() => parseSarif(bytes), (e: unknown) => e instanceof InputError && e.field === field && e.code === code);
const invalidField = (field: string) => (e: unknown) => e instanceof InputError && e.field === field && e.code === "invalid";
const changed = (e: unknown) => e instanceof ConflictError && e.message === "changed";
const sha = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const nested = (open: string, close: string, n: number, inner = "1") => open.repeat(n) + inner + close.repeat(n);
/** A root object (depth 1) with a field nested n more levels. */
const deep = (open: string, close: string, n: number) => encode(`{"version":"2.1.0","runs":[],"x":${nested(open, close, n)}}`);

test("depth: 64 levels pass and 65 are report-invalid, for arrays and objects", () => {
  assert.equal(parseSarif(deep("[", "]", 63)).findings.length, 0);
  refused(deep("[", "]", 64), "file", "report-invalid");
  assert.equal(parseSarif(deep('{"a":', "}", 63)).findings.length, 0);
  refused(deep('{"a":', "}", 64), "file", "report-invalid");
});

test("depth: brackets inside strings never count, and a string ending in an escaped backslash closes", () => {
  // 200 brackets inside a string (and an escaped quote before them) are text.
  assert.equal(parseSarif(encode(`{"version":"2.1.0","runs":[],"s":"\\"${"[".repeat(200)}"}`)).findings.length, 0);
  // "C:\\" ends the string: the 64 arrays after it are counted and refused.
  refused(encode(`{"version":"2.1.0","runs":[],"p":"C:\\\\","x":${nested("[", "]", 64)}}`), "file", "report-invalid");
  assert.equal(parseSarif(encode(`{"version":"2.1.0","runs":[],"p":"C:\\\\","x":${nested("[", "]", 63)}}`)).findings.length, 0);
});

test("shape: empty, not UTF-8, not JSON, not an object, no runs array or a results that is not an array are report-invalid", () => {
  for (const bytes of [new Uint8Array(), new Uint8Array([0x7b, 0xff, 0x7d]), encode("not json"), encode("[]"), encode({ version: "2.1.0" }), encode({ version: "2.1.0", runs: {} })])
    refused(bytes, "file", "report-invalid");
  refused(sarif(run("x")), "file", "report-invalid");
  refused(sarif(5), "file", "report-invalid");
  for (const version of ["2.1", "2.1.0 ", 2.1, "2.0.0", null]) refused(encode({ version, runs: [] }), "version", "unsupported-version");
  // results absent or null: nothing known, nothing skipped.
  assert.deepEqual(parseSarif(sarif(run(null), { tool: { driver: { name: "S" } } })), { findings: [], skipped: 0 });
});

test("limits: 21 runs or 5,001 results over two runs are too-many-findings; 20 runs and 5,000 results pass", () => {
  refused(sarif(...Array.from({ length: 21 }, () => run([]))), "file", "too-many-findings");
  const results = (n: number, from: number) => Array.from({ length: n }, (_, i) => result({ message: { text: "m" + (from + i) } }));
  refused(sarif(run(results(2500, 0)), run(results(2501, 2500))), "file", "too-many-findings");
  assert.equal(parseSarif(sarif(run(results(2500, 0)), run(results(2500, 2500)))).findings.length, 5000);
  assert.equal(parseSarif(sarif(...Array.from({ length: 20 }, () => run([]))))!.skipped, 0);
});

test("__proto__ and constructor at the root, in a result and as fingerprint keys read as plain own keys", () => {
  const bytes = encode(
    `{"__proto__":{"polluted":1},"constructor":{"prototype":{"polluted":1}},"version":"2.1.0","runs":[{"tool":{"driver":{"name":"S"}},"results":[` +
      `{"__proto__":{"ruleId":"X","message":{"text":"inherited"}},"constructor":1},` +
      `{"ruleId":"R1","message":{"text":"m"},"partialFingerprints":{"__proto__":"abc","constructor":"def"}}]}]}`,
  );
  const parsed = parseSarif(bytes);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  assert.equal(parsed.skipped, 1);
  assert.equal(parsed.findings.length, 1);
  assert.equal(parsed.findings[0]!.identity, sha(["fp", "S", "R1", "__proto__", "abc"]));
  assert.equal(Object.getPrototypeOf(parsed.findings[0]), Object.prototype);
});

test("identity: partialFingerprints by key order, then fingerprints, a 257-character value skipped, tool in the key", () => {
  const id = (over: Record<string, unknown>, tool = "Scanner") => parseSarif(sarif(run([result(over)], tool))).findings[0]!.identity;
  assert.equal(id({ partialFingerprints: { b: "2", a: "1" } }), sha(["fp", "Scanner", "R1", "a", "1"]));
  assert.equal(id({ partialFingerprints: { a: "x".repeat(257), b: "2" } }), sha(["fp", "Scanner", "R1", "b", "2"]));
  assert.equal(id({ partialFingerprints: { a: "" }, fingerprints: { z: "9" } }), sha(["fp", "Scanner", "R1", "z", "9"]));
  assert.notEqual(id({ partialFingerprints: { a: "1" } }), id({ partialFingerprints: { a: "1" } }, "Other"));
  // A fingerprint keeps the finding when the line moves.
  const moved = result({ partialFingerprints: { a: "1" }, locations: [{ physicalLocation: { artifactLocation: { uri: "src/b.ts" }, region: { startLine: 40 } } }] });
  assert.equal(parseSarif(sarif(run([moved]))).findings[0]!.identity, id({ partialFingerprints: { a: "1" } }));
});

test("identity without a fingerprint: tool, rule, path and message; the line is left out", () => {
  const line = (n: number, text = "Bad thing") => one({ message: { text }, locations: [{ physicalLocation: { artifactLocation: { uri: "src/a.ts" }, region: { startLine: n } } }] });
  assert.equal(line(10).identity, sha(["loc", "Scanner", "R1", "src/a.ts", "Bad thing"]));
  assert.equal(line(10).identity, line(11).identity);
  assert.notEqual(line(10).identity, line(10, "Other thing").identity);
  assert.equal(line(10).line, 10);
  // Cleaned values: a bidi mark in the message does not split the finding.
  assert.equal(line(10, "Bad\u202E thing").identity, line(10, "Bad thing").identity);
});

test("one file: the same identity twice collapses to the last, counted once", () => {
  const parsed = parse([result({ message: { text: "first" } }), result({ partialFingerprints: { a: "1" } }), result({ partialFingerprints: { a: "1" }, message: { text: "last" } })]);
  assert.equal(parsed.findings.length, 2);
  assert.equal(parsed.skipped, 0);
  assert.equal(parsed.findings.find((f) => f.message !== "first")!.message, "last");
});

test("fields: rule descriptor by index or id, title fallbacks, artifact index, line bounds; skips counted", () => {
  const rules = [{ id: "R0", name: "Zero" }, { id: "R1", shortDescription: { text: "Rule one" }, name: "One" }, { id: "R2", name: "Two" }];
  assert.equal(one({}, rules).title, "Rule one");
  assert.equal(one({ ruleId: "R2" }, rules).title, "Two");
  assert.equal(one({ ruleId: undefined, ruleIndex: 2 }, rules).ruleId, "R2");
  assert.equal(one({ ruleId: "R1", ruleIndex: 0 }, rules).title, "Rule one"); // the index names another id: found by id
  assert.equal(one({ ruleId: "R9", ruleIndex: -1 }, rules).title, "R9");
  const viaArtifact = parseSarif(sarif({ ...run([result({ locations: [{ physicalLocation: { artifactLocation: { index: 1 }, region: { startLine: 0 } } }] })]), artifacts: [{}, { location: { uri: "file:///etc/passwd" } }] }));
  assert.deepEqual([viaArtifact.findings[0]!.path, viaArtifact.findings[0]!.line], ["file:///etc/passwd", null]);
  assert.equal(one({ locations: [{ physicalLocation: { region: { startLine: 10_000_001 } } }] }).path, null);
  const parsed = parse([
    result({ ruleId: undefined }),
    result({ message: { id: "default" } }),
    result({ message: { text: " \u200B " } }),
    result({ kind: "pass" }),
    result({ kind: "notApplicable" }),
    result({ baselineState: "absent" }),
    result({ ruleId: "R1", rule: { id: "R2" } }),
    result({ ruleIndex: 1, rule: { index: 2 } }),
    "not an object",
    result({ kind: "review", message: { text: "kept" } }),
  ]);
  assert.deepEqual([parsed.findings.length, parsed.skipped], [1, 9]);
  // A run without a tool name skips all its results.
  assert.deepEqual(parseSarif(sarif({ tool: { driver: { name: " " } }, results: [result()] })), { findings: [], skipped: 1 });
});

test("severity: security-severity bands (result first, then rule), else the level, the rule default, then warning", () => {
  const bands: Array<[unknown, string]> = [[0.1, "low"], [3.9, "low"], [4.0, "medium"], [6.9, "medium"], [7.0, "high"], [8.9, "high"], [9.0, "critical"], [10, "critical"], ["9.8", "critical"]];
  for (const [value, severity] of bands) assert.equal(one({ level: "note", properties: { "security-severity": value } }).severity, severity, String(value));
  // 0, out of range and not a number: the level decides.
  for (const value of [0, "0", "abc", 11, -1, "", null, ["9.8"], true, "1e1", " 9.8", "0x9", "+5", "9.", Infinity, NaN]) assert.equal(one({ level: "error", properties: { "security-severity": value } }).severity, "high", String(value));
  const rules = [{ id: "R1", properties: { "security-severity": "7.5" }, defaultConfiguration: { level: "error" } }];
  assert.equal(one({}, rules).severity, "high");
  assert.equal(one({ properties: { "security-severity": 2 } }, rules).severity, "low");
  assert.equal(one({}, [{ id: "R1", defaultConfiguration: { level: "error" } }]).severity, "high");
  for (const [level, severity] of [["error", "high"], ["warning", "medium"], ["note", "low"], ["none", "info"], ["bogus", "medium"], [undefined, "medium"]])
    assert.equal(one({ level }).severity, severity, String(level));
  // A kind other than fail means level none (SARIF 3.27.9), even with a level of its own.
  assert.equal(one({ kind: "review", level: "error" }).severity, "info");
  assert.equal(one({ kind: "fail", level: "error" }).severity, "high");
});

test("shared values: a huge tool name, rule text, artifact uri or rule list is not multiplied by 5,000 results", () => {
  const huge = "x".repeat(4 * 1024 * 1024);
  const results = Array.from({ length: 5000 }, (_, i) => ({ ruleId: "missing", ruleIndex: 0, message: { text: "m" + i }, locations: [{ physicalLocation: { artifactLocation: { index: 0 } } }] }));
  const files = [
    sarif({ tool: { driver: { name: huge } }, results }),
    sarif({ tool: { driver: { name: "S", rules: [{ id: "missing", shortDescription: { text: huge }, properties: { "security-severity": huge } }] } }, results }),
    sarif({ tool: { driver: { name: "S" } }, artifacts: [{ location: { uri: huge } }], results }),
    sarif({ tool: { driver: { name: "S", rules: Array.from({ length: 300_000 }, (_, i) => ({ id: "r" + i })) } }, results }),
  ];
  const redact = (text: string) => text.replaceAll("SECRET99", "[redacted]");
  for (const [index, bytes] of files.entries()) {
    const started = Date.now();
    const parsed = parseSarif(bytes);
    parsed.findings.forEach((f) => cutFinding(f, redact));
    assert.ok(Date.now() - started < 5000, `file ${index}: ${Date.now() - started} ms`);
    if (index === 0) assert.equal(parsed.skipped, 5000); // a tool name over the bound is no tool name
    else assert.ok(parsed.findings.every((f) => f.title === "missing" && f.path === null && f.severity === "medium"), `file ${index}`);
  }
});

test("a result whose own rule id, message or uri is over 256 Ki characters is skipped", () => {
  const long = "x".repeat(256 * 1024 + 1);
  const at256 = "x".repeat(256 * 1024);
  const parsed = parse([
    result({ ruleId: long }),
    result({ message: { text: long } }),
    result({ locations: [{ physicalLocation: { artifactLocation: { uri: long } } }] }),
    result({ message: { text: at256 } }),
  ]);
  assert.deepEqual([parsed.findings.length, parsed.skipped], [1, 3]);
});

test("cutFinding: cleaned, redacted before and after cleaning, cut on code points", () => {
  const redact = (text: string) => ["AB\nCD12", "SECRET99", "TOPSECRET"].reduce((t, value) => t.replaceAll(value, "[redacted]"), text);
  const raw: ParsedFinding = {
    identity: "x",
    tool: "Scan\u0000ner",
    ruleId: "R1",
    title: "token AB\nCD12 here",
    message: " line1\r\nline2\tSEC\u200BRET99\u202E\u0007 ",
    path: "src/\u0000a\u202E.ts\u0007",
    line: 3,
    severity: "low",
  };
  const cleaned = cutFinding(raw, redact);
  assert.deepEqual(
    { tool: cleaned.tool, title: cleaned.title, message: cleaned.message, path: cleaned.path, line: cleaned.line },
    { tool: "Scanner", title: "token [redacted] here", message: "line1\nline2\t[redacted]", path: "src/a.ts", line: 3 },
  );
  const across = cutFinding({ ...raw, message: "x".repeat(995) + "TOPSECRET" }, redact).message;
  assert.equal(across, "x".repeat(995) + "[reda");
  assert.ok(!across.includes("TOP"));
  const emoji = cutFinding({ ...raw, title: "\u{1F600}".repeat(1001), message: "a".repeat(999) + "\u{1F600}b" }, redact);
  assert.equal([...emoji.title].length, FINDING_LIMITS.title);
  assert.ok(!/\p{Cs}/u.test(emoji.title));
  assert.equal(emoji.message, "a".repeat(999) + "\u{1F600}");
});

const finding = (identity: string, over: Partial<ParsedFinding> = {}): ParsedFinding => ({
  identity,
  tool: "Scanner",
  ruleId: "R1",
  title: "T",
  message: "M",
  path: "src/a.ts",
  line: 1,
  severity: "medium",
  ...over,
});
const store = (db: Db, projectId: string, findings: ParsedFinding[], skipped = 0) => importFindings(db, projectId, { findings, skipped });
const rowOf = (db: Db, projectId: string, identity: string) =>
  db.prepare("SELECT * FROM findings WHERE project_id = ? AND identity = ?").get(projectId, identity) as Record<string, string | number | null>;
const reason = "Fixed in the release";

test("import: added, seen and skipped; seen rows take new text but keep owner, due, status and version; audit counts only", () =>
  withDb((db, projectId) => {
    assert.deepEqual(store(db, projectId, [finding("a"), finding("b")], 1), { added: 2, seen: 0, reopened: 0, skipped: 1 });
    const a = rowOf(db, projectId, "a");
    updateFinding(db, a.id as string, { version: 1, owner: "Ann", due: "2026-12-31" });
    assert.deepEqual(store(db, projectId, [finding("a", { severity: "critical", line: 40, title: "New" })]), { added: 0, seen: 1, reopened: 0, skipped: 0 });
    const after = rowOf(db, projectId, "a");
    assert.deepEqual(
      [after.severity, after.line, after.title, after.owner, after.due, after.status, after.version, after.first_seen],
      ["critical", 40, "New", "Ann", "2026-12-31", "open", 2, a.first_seen],
    );
    assert.ok((after.last_seen as string) >= (a.last_seen as string));
    const audits = db.prepare("SELECT detail, actor_kind, actor_name, project_id FROM audit_log WHERE action = 'finding.import' ORDER BY id").all() as Array<Record<string, string>>;
    assert.deepEqual(JSON.parse(audits[1]!.detail!), { projectId, added: 0, seen: 1, reopened: 0, skipped: 0, downgraded: 0 });
    assert.deepEqual([audits[1]!.actor_kind, audits[1]!.actor_name, audits[1]!.project_id], ["local", "Tess", projectId]);
    assert.throws(() => store(db, randomUUID(), [finding("c")]), NotFoundError);
  }));

test("import: a fixed finding reopens with a history row and a new version; false positive and accepted risk stay", () =>
  withDb((db, projectId) => {
    store(db, projectId, [finding("a"), finding("b"), finding("c")]);
    const [a, b, c] = ["a", "b", "c"].map((identity) => rowOf(db, projectId, identity).id as string);
    setFindingStatus(db, a!, { status: "fixed", reason, version: 1 });
    setFindingStatus(db, b!, { status: "false-positive", reason, version: 1 });
    acceptFindingRisk(db, c!, { reason, days: 30, version: 1 });
    assert.deepEqual(store(db, projectId, [finding("a"), finding("b"), finding("c")]), { added: 0, seen: 3, reopened: 1, skipped: 0 });
    const reopened = getFinding(db, a!);
    assert.deepEqual([reopened.status, reopened.version], ["open", 3]);
    assert.deepEqual(reopened.history[0], { at: reopened.history[0]!.at, event: "reopened", from: "fixed", to: "open", reason: null, acceptedUntil: null, actor: { kind: "local", name: "Tess" } });
    assert.equal(reopened.historyTotal, 2);
    assert.deepEqual([getFinding(db, b!).status, getFinding(db, b!).version], ["false-positive", 2]);
    assert.deepEqual([getFinding(db, c!).status, getFinding(db, c!).version], ["accepted-risk", 2]);
  }));

test("import: 20,000 findings per project; one more new is register-full with nothing written, seen ones still pass", () =>
  withDb((db, projectId) => {
    const insert = db.prepare(
      "INSERT INTO findings (id, project_id, identity, tool, rule_id, title, message, severity, status, first_seen, last_seen, version) VALUES (?, ?, ?, 'S', 'R', 'T', 'M', 'low', 'open', 'x', 'x', 1)",
    );
    db.exec("BEGIN");
    for (let i = 0; i < FINDING_LIMITS.perProject - 1; i++) insert.run(randomUUID(), projectId, "seed" + i);
    db.exec("COMMIT");
    assert.equal(store(db, projectId, [finding("seed0"), finding("new1")]).added, 1);
    assert.throws(() => store(db, projectId, [finding("seed1"), finding("new2")]), (e: unknown) => e instanceof ConflictError && e.message === "register-full");
    assert.equal(rowOf(db, projectId, "seed1").last_seen, "x");
    assert.deepEqual(store(db, projectId, [finding("seed1"), finding("new1")]), { added: 0, seen: 2, reopened: 0, skipped: 0 });
  }));

test("status and accept-risk: history and audit rows, transitions, version conflicts and validation order", () =>
  withDb((db, projectId) => {
    store(db, projectId, [finding("a")]);
    const id = rowOf(db, projectId, "a").id as string;
    assert.throws(() => setFindingStatus(db, randomUUID(), { status: "fixed", reason, version: 1 }), NotFoundError);
    assert.throws(() => setFindingStatus(db, id, { status: "nope", reason: "x", version: "1" }), invalidField("version"));
    assert.throws(() => setFindingStatus(db, id, { status: "open", reason, version: 1 }), invalidField("status"));
    assert.throws(() => setFindingStatus(db, id, { status: "accepted-risk", reason, version: 1 }), invalidField("status"));
    for (const bad of [undefined, 5, "x".repeat(9), "x".repeat(501), "  short   ", "ten chars\u0000!"])
      assert.throws(() => setFindingStatus(db, id, { status: "fixed", reason: bad, version: 1 }), invalidField("reason"), String(bad));
    assert.throws(() => setFindingStatus(db, id, { status: "fixed", reason, version: 2 }), changed);
    const fixed = setFindingStatus(db, id, { status: "fixed", reason: "  " + reason + "  ", version: 1 });
    assert.deepEqual([fixed.status, fixed.version], ["fixed", 2]);
    assert.throws(() => setFindingStatus(db, id, { status: "false-positive", reason, version: 1 }), changed);
    assert.throws(() => setFindingStatus(db, id, { status: "fixed", reason, version: 1 }), changed); // a double submit: 409 before "already fixed"
    assert.throws(() => setFindingStatus(db, id, { status: "fixed", reason, version: 2 }), invalidField("status"));
    for (const days of [undefined, 0, 366, 2.5, "30"]) assert.throws(() => acceptFindingRisk(db, id, { reason, days, version: 2 }), invalidField("days"), String(days));
    assert.throws(() => acceptFindingRisk(db, id, { days: 30, version: 2 }), invalidField("reason"));
    const before = Date.now();
    const accepted = acceptFindingRisk(db, id, { reason, days: 30, version: 2 });
    const end = Date.parse(accepted.acceptedUntil!);
    assert.ok(end >= before + 30 * 86_400_000 && end <= Date.now() + 30 * 86_400_000);
    assert.deepEqual([accepted.status, accepted.expired, accepted.version], ["accepted-risk", false, 3]);
    // An active risk can be renewed or ended early; ending it clears its end.
    const reopened = setFindingStatus(db, id, { status: "open", reason, version: 3 });
    assert.deepEqual([reopened.status, reopened.acceptedUntil], ["open", null]);
    const history = getFinding(db, id).history;
    assert.deepEqual(
      history.map((h) => [h.event, h.from, h.to, h.reason, h.acceptedUntil === null, h.actor.name]),
      [["status", "accepted-risk", "open", reason, true, "Tess"], ["status", "fixed", "accepted-risk", reason, false, "Tess"], ["status", "open", "fixed", reason, true, "Tess"]],
    );
    const audits = db.prepare("SELECT target, detail FROM audit_log WHERE action = 'finding.status' ORDER BY id").all() as Array<Record<string, string>>;
    assert.deepEqual(audits.map((a) => [a.target, JSON.parse(a.detail!)]), [
      [id, { projectId, from: "open", to: "fixed" }],
      [id, { projectId, from: "fixed", to: "accepted-risk", days: 30 }],
      [id, { projectId, from: "accepted-risk", to: "open" }],
    ]);
  }));

test("owner and due: saved, cleared, validated in order, no history row, audit names the fields only", () =>
  withDb((db, projectId) => {
    store(db, projectId, [finding("a")]);
    const id = rowOf(db, projectId, "a").id as string;
    assert.throws(() => updateFinding(db, id, { version: 1 }), invalidField("owner"));
    for (const owner of ["x".repeat(81), "   ", "a\u202Eb", 5]) assert.throws(() => updateFinding(db, id, { version: 1, owner }), invalidField("owner"), String(owner));
    for (const due of ["2026-02-30", "2026/01/01", "2026-1-01", "0050-01-01", 20260101]) assert.throws(() => updateFinding(db, id, { version: 1, due }), invalidField("due"), String(due));
    assert.throws(() => updateFinding(db, id, { version: 1, owner: "x".repeat(81), due: "bad" }), invalidField("owner"));
    const saved = updateFinding(db, id, { version: 1, owner: " Ann ", due: "2028-02-29" });
    assert.deepEqual([saved.owner, saved.due, saved.version], ["Ann", "2028-02-29", 2]);
    const cleared = updateFinding(db, id, { version: 2, owner: "", due: null });
    assert.deepEqual([cleared.owner, cleared.due], [null, null]);
    assert.equal(updateFinding(db, id, { version: 3, due: "2027-01-01" }).owner, null);
    assert.throws(() => updateFinding(db, id, { version: 3, owner: "Bob" }), changed);
    assert.equal(getFinding(db, id).historyTotal, 0);
    const details = (db.prepare("SELECT detail FROM audit_log WHERE action = 'finding.update' ORDER BY id").all() as Array<{ detail: string }>).map((a) => JSON.parse(a.detail).fields);
    assert.deepEqual(details, ["owner,due", "owner,due", "due"]);
  }));

test("list: severity then last seen order, paging, total, owners, filters on the effective status; an expired risk reads open", () =>
  withDb((db, projectId) => {
    const severities = ["low", "critical", "medium", "info", "high"] as const;
    store(db, projectId, Array.from({ length: 120 }, (_, i) => finding("f" + i, { severity: severities[i % 5]! })));
    db.prepare("UPDATE findings SET last_seen = '2026-01-01T00:00:00.' || printf('%03d', CAST(substr(identity, 2) AS INTEGER)) || 'Z' WHERE project_id = ?").run(projectId);
    const page = listFindings(db, projectId);
    assert.deepEqual([page.total, page.items.length], [120, 50]);
    assert.deepEqual(page.items.slice(0, 2).map((f) => [f.severity, f.lastSeen]), [["critical", "2026-01-01T00:00:00.116Z"], ["critical", "2026-01-01T00:00:00.111Z"]]);
    assert.equal(page.items[24]!.severity, "high");
    const next = listFindings(db, projectId, { offset: 50 });
    assert.deepEqual([next.total, next.items.length, next.items[0]!.severity], [120, 50, "medium"]);
    assert.deepEqual([listFindings(db, projectId, { offset: 500 }).total, listFindings(db, projectId, { offset: 500 }).items.length], [120, 0]);
    assert.equal(listFindings(db, projectId, { limit: 1000 }).items.length, 100);
    const [a, b] = ["f0", "f1"].map((identity) => rowOf(db, projectId, identity).id as string);
    updateFinding(db, a!, { version: 1, owner: "ann" });
    updateFinding(db, b!, { version: 1, owner: "Bob" });
    acceptFindingRisk(db, a!, { reason, days: 1, version: 2 });
    acceptFindingRisk(db, b!, { reason, days: 1, version: 2 });
    db.prepare("UPDATE findings SET accepted_until = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(a!);
    assert.deepEqual(listFindings(db, projectId, { owner: "ANN" }).items.map((f) => [f.status, f.expired, f.acceptedUntil]), [["open", true, "2020-01-01T00:00:00.000Z"]]);
    assert.deepEqual(listFindings(db, projectId, { status: "accepted-risk" }).items.map((f) => f.id), [b]);
    assert.equal(listFindings(db, projectId, { status: "open" }).total, 119);
    assert.equal(listFindings(db, projectId, { status: "open", severity: "low" }).total, 24);
    assert.deepEqual(listFindings(db, projectId).owners, ["ann", "Bob"]);
    for (const [field, q] of [["status", { status: "closed" }], ["severity", { severity: "HIGH" }], ["owner", { owner: "" }], ["owner", { owner: "x".repeat(81) }]] as const)
      assert.throws(() => listFindings(db, projectId, q), invalidField(field));
    assert.throws(() => listFindings(db, randomUUID()), NotFoundError);
  }));

test("the identity lookup and the list read through the unique index", () =>
  withDb((db) => {
    const plan = (sql: string) => (db.prepare("EXPLAIN QUERY PLAN " + sql).all("p", "[]") as Array<{ detail: string }>).map((row) => row.detail).join("; ");
    assert.match(plan("SELECT id FROM findings WHERE project_id = ? AND identity IN (SELECT value FROM json_each(?))"), /SEARCH findings USING INDEX sqlite_autoindex_findings_\d \(project_id=\? AND identity=\?\)/);
    assert.match(plan("SELECT COUNT(*) FROM findings WHERE project_id = ? AND ? IS NOT NULL"), /SEARCH findings USING COVERING INDEX sqlite_autoindex_findings_\d \(project_id=\?\)/);
  }));

// TB-081b B1 (ADR 0069): finding links, link filters, the gate rule noOpenHighFindings and the per-rule override reading.

const code = (field: string, value: string) => (e: unknown) => e instanceof InputError && e.field === field && e.code === value;
const FOUR = { maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false };
const runOf = (db: Db, projectId: string, status: RunStatus = "passed") => createRun(db, { projectId, suiteId: null, label: "r", status }).id;
const breached = { scenarios: [{ name: "a", requests: null, errorRate: null, avgMs: null, p95Ms: 100, p99Ms: null, requestsPerSecond: null, thresholds: [{ name: "t", ok: false }] }] };
const strip = ({ evaluatedAt, ...rest }: ReturnType<typeof evaluateGate>) => rest;
const high = (identity: string, severity: FindingSeverity = "high") => finding(identity, { severity });

test("links: requirement and risk keys validated in order, deduped, replaced whole, version + 1, kept by uploads, audit names fields only", () =>
  withDb((db, projectId) => {
    store(db, projectId, [finding("a")]);
    const id = rowOf(db, projectId, "a").id as string;
    const keys = Array.from({ length: 11 }, (_, i) => "REQ-" + i);
    for (const key of keys) createRequirement(db, projectId, { key, title: key });
    const long = "R" + "x".repeat(59);
    const longId = createRequirement(db, projectId, { key: long, title: "long" }).id;
    createRequirement(db, createProject(db, { name: "Other" }).id, { key: "OTHER-1", title: "o" });
    for (const bad of [null, "REQ-1", {}, keys, [5], ["REQ-1", 5], [""], ["  "], [long + "y"]])
      assert.throws(() => updateFinding(db, id, { version: 1, requirementKeys: bad }), invalidField("requirementKeys"), JSON.stringify(bad));
    for (const bad of [["NOPE"], ["REQ-1", "OTHER-1"], ["req-1"]]) assert.throws(() => updateFinding(db, id, { version: 1, requirementKeys: bad }), code("requirementKeys", "unknown-requirement"));
    for (const bad of [null, "R", Array(11).fill("r"), [5], ["x".repeat(61)], ["a‮b"], ["ok", null], ["a,b"], [" , "]])
      assert.throws(() => updateFinding(db, id, { version: 1, riskKeys: bad }), invalidField("riskKeys"), JSON.stringify(bad));
    // Order: version, owner, due, requirementKeys (invalid, then unknown), riskKeys, then 409 changed.
    assert.throws(() => updateFinding(db, id, { version: 0, owner: 5, requirementKeys: null }), invalidField("version"));
    assert.throws(() => updateFinding(db, id, { version: 1, owner: 5, requirementKeys: null }), invalidField("owner"));
    assert.throws(() => updateFinding(db, id, { version: 1, due: "bad", requirementKeys: null }), invalidField("due"));
    assert.throws(() => updateFinding(db, id, { version: 1, requirementKeys: [5, "NOPE"] }), invalidField("requirementKeys"));
    assert.throws(() => updateFinding(db, id, { version: 1, requirementKeys: ["NOPE"], riskKeys: null }), code("requirementKeys", "unknown-requirement"));
    assert.throws(() => updateFinding(db, id, { version: 1, requirementKeys: ["REQ-1"], riskKeys: null }), invalidField("riskKeys"));
    assert.throws(() => updateFinding(db, id, { version: 2, requirementKeys: ["NOPE"] }), code("requirementKeys", "unknown-requirement"));
    assert.throws(() => updateFinding(db, id, { version: 2, requirementKeys: ["REQ-1"] }), changed);
    assert.deepEqual([getFinding(db, id).version, getFinding(db, id).requirementKeys, getFinding(db, id).riskKeys], [1, [], []]);

    // 10 raw items at 60 characters pass; duplicates dropped, read back sorted; only requirementKeys: an empty SET, version + 1.
    const linked = updateFinding(db, id, { version: 1, requirementKeys: [" REQ-9 ", long, "REQ-1", "REQ-9", ...keys.slice(2, 8)] });
    assert.deepEqual([linked.version, linked.requirementKeys, linked.riskKeys], [2, ["REQ-1", "REQ-2", "REQ-3", "REQ-4", "REQ-5", "REQ-6", "REQ-7", "REQ-9", long], []]);
    const risked = updateFinding(db, id, { version: 2, riskKeys: [" R-1 ", "R-2", "", "R-1", "x".repeat(60), "r-2"] });
    assert.deepEqual([risked.version, risked.riskKeys, risked.requirementKeys.length], [3, ["R-1", "R-2", "x".repeat(60), "r-2"], 9]);
    // A stale version with valid links: 409 and the link rows unchanged.
    assert.throws(() => updateFinding(db, id, { version: 2, requirementKeys: ["REQ-1"] }), changed);
    assert.equal(getFinding(db, id).requirementKeys.length, 9);
    const cleared = updateFinding(db, id, { version: 3, requirementKeys: [], riskKeys: [] });
    assert.deepEqual([cleared.version, cleared.requirementKeys, cleared.riskKeys], [4, [], []]);
    const all = updateFinding(db, id, { version: 4, owner: "Ann", due: "2027-01-01", requirementKeys: ["REQ-1", long], riskKeys: ["Pay"] });
    assert.deepEqual([all.version, all.owner, all.requirementKeys, all.riskKeys], [5, "Ann", ["REQ-1", long], ["Pay"]]);
    assert.equal(getFinding(db, id).historyTotal, 0);

    // An upload with a new severity keeps the links and the version (criterion 24).
    store(db, projectId, [finding("a", { severity: "critical" })]);
    assert.deepEqual(((f) => [f.severity, f.version, f.requirementKeys, f.riskKeys])(getFinding(db, id)), ["critical", 5, ["REQ-1", long], ["Pay"]]);
    // A deleted requirement drops its link; the finding stays, with its version (criterion 45).
    deleteRequirement(db, longId);
    assert.deepEqual(((f) => [f.version, f.requirementKeys])(getFinding(db, id)), [5, ["REQ-1"]]);
    // Status writes read the links too.
    assert.deepEqual(((f) => [f.status, f.requirementKeys, f.riskKeys])(setFindingStatus(db, id, { status: "fixed", reason, version: 5 })), ["fixed", ["REQ-1"], ["Pay"]]);

    const details = (db.prepare("SELECT detail FROM audit_log WHERE action = 'finding.update' ORDER BY id").all() as Array<{ detail: string }>).map((a) => a.detail);
    assert.deepEqual(details.map((d) => JSON.parse(d).fields), ["requirementKeys", "riskKeys", "requirementKeys,riskKeys", "owner,due,requirementKeys,riskKeys"]);
    assert.ok(details.every((d) => !/REQ|R-1|Pay|Ann/.test(d)), "no key or owner text in the audit");
  }));

test("link filters: requirement and risk exact, combined with status; page lists ignore the filters; bad values refused", () =>
  withDb((db, projectId) => {
    store(db, projectId, [finding("a"), finding("b"), finding("c")]);
    const [a, b, c] = ["a", "b", "c"].map((identity) => rowOf(db, projectId, identity).id as string);
    for (const key of ["REQ-1", "REQ-2", "REQ-3"]) createRequirement(db, projectId, { key, title: key });
    updateFinding(db, a!, { version: 1, requirementKeys: ["REQ-2", "REQ-1"], riskKeys: ["Pay", "Login"] });
    updateFinding(db, b!, { version: 1, requirementKeys: ["REQ-1"], riskKeys: ["Pay"] });
    setFindingStatus(db, b!, { status: "fixed", reason, version: 2 });
    // Another project's links never show here.
    const other = createProject(db, { name: "Other" }).id;
    store(db, other, [finding("x")]);
    createRequirement(db, other, { key: "REQ-9", title: "o" });
    updateFinding(db, rowOf(db, other, "x").id as string, { version: 1, requirementKeys: ["REQ-9"], riskKeys: ["Elsewhere"] });
    const ids = (q: Parameters<typeof listFindings>[2]) => listFindings(db, projectId, q).items.map((f) => f.id).sort();
    assert.deepEqual(ids({ requirement: "REQ-1" }), [a, b].sort());
    assert.deepEqual(ids({ requirement: " REQ-1 ", status: "open" }), [a]);
    assert.deepEqual(ids({ risk: "Pay" }), [a, b].sort());
    assert.deepEqual(ids({ risk: "Pay", status: "fixed" }), [b]);
    assert.deepEqual(ids({ requirement: "REQ-2", risk: "Pay", severity: "medium" }), [a]);
    for (const q of [{ requirement: "REQ-3" }, { requirement: "REQ-9" }, { risk: "pay" }, { risk: "Elsewhere" }]) assert.equal(listFindings(db, projectId, q).total, 0, JSON.stringify(q));
    const page = listFindings(db, projectId, { risk: "Login" });
    assert.deepEqual([page.total, page.requirements, page.risks], [1, ["REQ-1", "REQ-2"], ["Login", "Pay"]]);
    assert.deepEqual(((f) => [f.requirementKeys, f.riskKeys])(page.items[0]!), [["REQ-1", "REQ-2"], ["Pay", "Login"]]);
    assert.deepEqual(listFindings(db, projectId).items.map((f) => [f.id, f.requirementKeys.length]).sort(), [[a, 2], [b, 1], [c, 0]].sort());
    for (const field of ["requirement", "risk"] as const)
      for (const bad of ["", "   ", "x".repeat(61), "a‮b"]) assert.throws(() => listFindings(db, projectId, { [field]: bad }), invalidField(field), field + JSON.stringify(bad));
    assert.equal(listFindings(db, projectId, { risk: "x".repeat(60) }).total, 0);
  }));

test("import audit: downgraded counts high and critical rows the file lowered; the answer keeps its shape", () =>
  withDb((db, projectId) => {
    store(db, projectId, [high("c1", "critical"), high("c2", "critical"), high("h1"), high("h2"), high("m1", "medium"), high("l1", "low")]);
    const answer = store(db, projectId, [high("c1", "high"), high("c2", "critical"), high("h1", "info"), high("h2", "critical"), high("m1", "low"), high("l1", "info"), high("new", "info")]);
    assert.deepEqual(answer, { added: 1, seen: 6, reopened: 0, skipped: 0 });
    const rows = db.prepare("SELECT detail FROM audit_log WHERE action = 'finding.import' ORDER BY id").all() as Array<{ detail: string }>;
    // critical to high and high to info count; a raise, the same severity, medium to low and a new row do not.
    assert.deepEqual(rows.map((row) => JSON.parse(row.detail)), [
      { projectId, added: 6, seen: 0, reopened: 0, skipped: 0, downgraded: 0 },
      { projectId, added: 1, seen: 6, reopened: 0, skipped: 0, downgraded: 2 },
    ]);
  }));

test("countOpenHighFindings: high and critical whose effective status is open; an expired accepted risk counts; per project", () =>
  withDb((db, projectId) => {
    assert.equal(countOpenHighFindings(db, projectId), 0);
    const severities: FindingSeverity[] = ["critical", "high", "medium", "low", "info"];
    store(db, projectId, [...severities.map((s) => high("o-" + s, s)), high("fixed"), high("fp", "critical"), high("accepted"), high("expired", "critical")]);
    const idOf = (identity: string) => rowOf(db, projectId, identity).id as string;
    setFindingStatus(db, idOf("fixed"), { status: "fixed", reason, version: 1 });
    setFindingStatus(db, idOf("fp"), { status: "false-positive", reason, version: 1 });
    acceptFindingRisk(db, idOf("accepted"), { reason, days: 30, version: 1 });
    acceptFindingRisk(db, idOf("expired"), { reason, days: 30, version: 1 });
    assert.equal(countOpenHighFindings(db, projectId), 2);
    db.prepare("UPDATE findings SET accepted_until = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(idOf("expired"));
    assert.equal(countOpenHighFindings(db, projectId), 3);
    const other = createProject(db, { name: "Other" }).id;
    store(db, other, [high("x", "critical")]);
    assert.deepEqual([countOpenHighFindings(db, projectId), countOpenHighFindings(db, other)], [3, 1]);
  }));

test("rules: noOpenHighFindings stored last and only when true; any other value is invalid", () =>
  withDb((db, projectId) => {
    for (const off of [false, null, undefined]) assert.deepEqual(parseGateRules({ ...FOUR, noOpenHighFindings: off }), FOUR);
    for (const bad of [1, 0, "true", {}, []]) assert.throws(() => parseGateRules({ ...FOUR, noOpenHighFindings: bad }), invalidField("rules.noOpenHighFindings"), JSON.stringify(bad));
    saveGateRules(db, projectId, { baseVersion: 0, rules: { noOpenHighFindings: true, loadThresholds: true, maxLcpMs: 2500, ...FOUR } });
    saveGateRules(db, projectId, { baseVersion: 1, rules: { ...FOUR, noOpenHighFindings: false } });
    saveGateRules(db, projectId, { baseVersion: 2, rules: { noOpenHighFindings: true, ...FOUR } });
    assert.deepEqual((db.prepare("SELECT rules FROM gate_rules WHERE project_id = ? ORDER BY version").all(projectId) as Array<{ rules: string }>).map((r) => r.rules), [
      '{"maxFailed":0,"minPassRate":null,"maxFlaky":null,"requireEnvironment":false,"maxLcpMs":2500,"loadThresholds":true,"noOpenHighFindings":true}',
      '{"maxFailed":0,"minPassRate":null,"maxFlaky":null,"requireEnvironment":false}',
      '{"maxFailed":0,"minPassRate":null,"maxFlaky":null,"requireEnvironment":false,"noOpenHighFindings":true}',
    ]);
  }));

test("gate: the findings check follows the load check on finished runs only; with the rule off nothing changes", () =>
  withDb((db, projectId) => {
    const run = runOf(db, projectId);
    saveGateRules(db, projectId, { baseVersion: 0, rules: { ...FOUR, loadThresholds: true } });
    importLoadSummary(db, run, breached);
    const empty = strip(evaluateGate(db, run));
    store(db, projectId, [high("h"), high("c", "critical")]);
    assert.deepEqual(strip(evaluateGate(db, run)), empty, "rule off: checks, passed and fingerprint as with an empty register");
    saveGateRules(db, projectId, { baseVersion: 1, rules: { ...FOUR, loadThresholds: true, noOpenHighFindings: true } });
    const on = evaluateGate(db, run);
    assert.deepEqual(on.checks.map((c) => c.rule).slice(-2), ["loadThresholds", "noOpenHighFindings"]);
    assert.deepEqual([on.checks.at(-1), on.passed], [{ rule: "noOpenHighFindings", limit: 0, actual: 2, met: false }, false]);
    assert.notEqual(on.fingerprint, empty.fingerprint);
    assert.deepEqual(strip(evaluateGate(db, run, 1)), empty, "pinned to the version without the rule");
    for (const status of ["queued", "running", "cancelled", "error"] as const) assert.deepEqual(evaluateGate(db, runOf(db, projectId, status)).checks.map((c) => c.rule), ["completed"], status);
    for (const identity of ["h", "c"]) setFindingStatus(db, rowOf(db, projectId, identity).id as string, { status: "fixed", reason, version: 1 });
    assert.deepEqual(evaluateGate(db, run).checks.at(-1), { rule: "noOpenHighFindings", limit: 0, actual: 0, met: true });
    // Only the findings check: an empty register passes.
    const clean = createProject(db, { name: "Clean" }).id;
    saveGateRules(db, clean, { baseVersion: 0, rules: { ...FOUR, noOpenHighFindings: true } });
    const gate = evaluateGate(db, runOf(db, clean));
    assert.deepEqual([gate.passed, gate.checks.at(-1)], [true, { rule: "noOpenHighFindings", limit: 0, actual: 0, met: true }]);
  }));

test("override: covers open high findings up to the count it froze, per rule; the stored evaluation never changes", () =>
  withDb((db, projectId) => {
    saveGateRules(db, projectId, { baseVersion: 0, rules: { ...FOUR, noOpenHighFindings: true } });
    store(db, projectId, [high("h1")]);
    const run = runOf(db, projectId);
    assert.equal(overrideGate(db, run, { reason }).decision, "overridden");
    const stored = () => (db.prepare("SELECT evaluation FROM gate_overrides WHERE run_id = ?").get(run) as { evaluation: string }).evaluation;
    const frozen = stored();
    assert.deepEqual(JSON.parse(frozen).checks.at(-1), { rule: "noOpenHighFindings", limit: 0, actual: 1, met: false });
    setFindingStatus(db, rowOf(db, projectId, "h1").id as string, { status: "fixed", reason, version: 1 });
    assert.equal(gateView(db, run).decision, "passed");
    // By count, not by finding: another one opens, still 1.
    store(db, projectId, [high("h2")]);
    assert.equal(gateView(db, run).decision, "overridden");
    store(db, projectId, [high("h3", "critical")]);
    assert.equal(gateView(db, run).decision, "failed");
    assert.throws(() => overrideGate(db, run, { reason }), (e: unknown) => e instanceof ConflictError && e.message === "already-overridden");
    assert.equal(stored(), frozen);

    // Made with the rule off (another rule failing), then the rule on with one open: failed.
    const off = createProject(db, { name: "Off" }).id;
    saveGateRules(db, off, { baseVersion: 0, rules: { ...FOUR, requireEnvironment: true } });
    const offRun = runOf(db, off);
    store(db, off, [high("x")]);
    assert.equal(overrideGate(db, offRun, { reason }).decision, "overridden");
    saveGateRules(db, off, { baseVersion: 1, rules: { ...FOUR, requireEnvironment: true, noOpenHighFindings: true } });
    assert.equal(gateView(db, offRun).decision, "failed");

    // Per rule: an override that froze only a failing load check keeps that reading, and never covers a failing findings check.
    const load = createProject(db, { name: "Load" }).id;
    saveGateRules(db, load, { baseVersion: 0, rules: { ...FOUR, loadThresholds: true, noOpenHighFindings: true } });
    const loadRun = runOf(db, load);
    importLoadSummary(db, loadRun, breached);
    assert.equal(overrideGate(db, loadRun, { reason }).decision, "overridden");
    assert.equal(gateView(db, loadRun).decision, "overridden");
    store(db, load, [high("y")]);
    assert.equal(gateView(db, loadRun).decision, "failed");
    // Load only: a failing load check the override never saw reads failed, as before (TB-082).
    const unseen = createProject(db, { name: "Unseen" }).id;
    saveGateRules(db, unseen, { baseVersion: 0, rules: { ...FOUR, requireEnvironment: true, loadThresholds: true } });
    const unseenRun = runOf(db, unseen);
    assert.equal(overrideGate(db, unseenRun, { reason }).decision, "overridden");
    importLoadSummary(db, unseenRun, breached);
    assert.equal(gateView(db, unseenRun).decision, "failed");
  }));

test("the link reads, filters, page lists and the gate count search through indexes", () =>
  withDb((db) => {
    const plan = (sql: string, ...args: string[]) => (db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args) as Array<{ detail: string }>).map((row) => row.detail).join("; ");
    const effective = "CASE WHEN f.status = 'accepted-risk' AND f.accepted_until <= ? THEN 'open' ELSE f.status END";
    assert.match(plan(`SELECT COUNT(*) FROM findings f WHERE f.project_id = ? AND f.severity IN ('high', 'critical') AND ${effective} = 'open'`, "p", "n"), /SEARCH f USING INDEX sqlite_autoindex_findings_\d \(project_id=\?\)/);
    assert.match(
      plan("SELECT fr.finding_id, r.key FROM finding_requirements fr JOIN requirements r ON r.id = fr.requirement_id WHERE fr.finding_id IN (SELECT value FROM json_each(?)) ORDER BY r.key", "[]"),
      /SEARCH fr USING COVERING INDEX sqlite_autoindex_finding_requirements_1 \(finding_id=\?\).*SEARCH r USING INDEX sqlite_autoindex_requirements_1 \(id=\?\)/,
    );
    assert.match(
      plan("SELECT r.key FROM requirements r WHERE r.project_id = ? AND EXISTS (SELECT 1 FROM finding_requirements fr WHERE fr.requirement_id = r.id) ORDER BY r.key LIMIT 100", "p"),
      /SEARCH r USING INDEX sqlite_autoindex_requirements_\d \(project_id=\?\); SEARCH fr EXISTS USING COVERING INDEX finding_requirements_requirement \(requirement_id=\?\)/,
    );
  }));
