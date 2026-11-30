import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  acceptFindingRisk,
  ConflictError,
  createProject,
  cutFinding,
  FINDING_LIMITS,
  getFinding,
  importFindings,
  InputError,
  listFindings,
  NotFoundError,
  openDb,
  parseSarif,
  prepareDataDir,
  setFindingStatus,
  updateFinding,
  withActor,
  type Db,
  type ParsedFinding,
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
    assert.deepEqual(JSON.parse(audits[1]!.detail!), { projectId, added: 0, seen: 1, reopened: 0, skipped: 0 });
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
