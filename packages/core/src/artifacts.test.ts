import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  addArtifact,
  ARTIFACT_KINDS,
  caseAtRunStart,
  cleanName,
  closeCycle,
  createCase,
  createCycle,
  createEnvironment,
  createProject,
  createRun,
  deleteArtifactRow,
  getArtifact,
  InputError,
  LIMITS,
  listRunArtifacts,
  NotFoundError,
  openDb,
  prepareDataDir,
  runEvidence,
  saveResults,
  setRunEvidence,
  sniffType,
  textArtifact,
  updateCase,
} from "./index.ts";

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-artifacts-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  const project = createProject(db, { name: "P" });
  const environment = createEnvironment(db, project.id, { name: "Staging", baseUrl: "https://staging.example.test" });
  const item = createCase(db, project.id, { key: "L01", title: "Sign in", steps: [{ action: "a", expected: "b" }] });
  const cycle = createCycle(db, project.id, { name: "C", environmentId: environment.id, caseIds: [item.id] });
  return { base, db, project, item, cycle };
}

const code = (expected: string) => (error: unknown) => error instanceof InputError && error.code === expected;
const PNG = "image/png";

test("kinds are the nine of the spec, in order", () => {
  assert.deepEqual(ARTIFACT_KINDS, ["screenshot", "video", "trace", "visual-diff", "console-log", "network-log", "log", "error", "file"]);
});

test("cleanName keeps the last segment, drops control characters and cuts at 120", () => {
  assert.equal(cleanName("../../x.png"), "x.png");
  assert.equal(cleanName("..\\..\\x.png"), "x.png");
  assert.equal(cleanName("a\u0000b\u001b[31m\u009fc.txt"), "ab[31mc.txt");
  assert.equal(cleanName("  spaced.log  "), "spaced.log");
  assert.equal(cleanName("é".repeat(121)), "é".repeat(120));
  assert.equal(cleanName("dir/"), "file");
  assert.equal(cleanName("x/.."), "file");
  assert.equal(cleanName("\u0001\u0002"), "file");
});

test("sniffType reads magic bytes and allows text only for .txt and .log", () => {
  const bytes = (...values: number[]) => Buffer.from(values);
  assert.equal(sniffType(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d), "x.bin"), "image/png");
  assert.equal(sniffType(bytes(0xff, 0xd8, 0xff, 0xe0), "x"), "image/jpeg");
  assert.equal(sniffType(Buffer.from("GIF89a"), "x"), "image/gif");
  assert.equal(sniffType(Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPVP8 "), "x"), "image/webp");
  assert.equal(sniffType(Buffer.from("RIFF\u0000\u0000\u0000\u0000WAVE"), "x"), null);
  assert.equal(sniffType(Buffer.from("%PDF-1.7"), "x"), "application/pdf");
  assert.equal(sniffType(bytes(0x1a, 0x45, 0xdf, 0xa3, 0x01), "video.webm"), "video/webm");
  assert.equal(sniffType(bytes(0x50, 0x4b, 0x03, 0x04, 0x14), "trace.zip"), "application/zip");
  // An executable renamed x.png, an empty file, HTML and SVG are not a type the store serves.
  assert.equal(sniffType(Buffer.from("MZ\u0090\u0000\u0003"), "x.png"), null);
  assert.equal(sniffType(bytes(0x7f, 0x45, 0x4c, 0x46), "x.png"), null);
  assert.equal(sniffType(Buffer.alloc(0), "x.txt"), null);
  assert.equal(sniffType(Buffer.from("<html><script>"), "x.html"), null);
  assert.equal(sniffType(Buffer.from("<svg onload=x>"), "x.svg"), null);
  assert.equal(sniffType(Buffer.from("line 1\nline 2 é"), "run.LOG"), "text/plain; charset=utf-8");
  assert.equal(sniffType(Buffer.from("plain"), "notes.txt"), "text/plain; charset=utf-8");
  assert.equal(sniffType(Buffer.from("plain"), "notes.csv"), null);
  assert.equal(sniffType(Buffer.from("a\u0000b"), "x.txt"), null, "NUL");
  assert.equal(sniffType(bytes(0x61, 0xff, 0xfe, 0x62), "x.txt"), null, "not UTF-8");
  // A head cut inside a character is still text.
  assert.equal(sniffType(Buffer.from("ab€").subarray(0, 4), "x.log"), "text/plain; charset=utf-8");
});

test("textArtifact keeps short text and cuts long text at a line break with a last line [truncated]", () => {
  assert.equal(textArtifact("short\n"), "short\n");
  const exact = "x".repeat(LIMITS.text);
  assert.equal(textArtifact(exact), exact);
  const line = "é€ line of output with multi-byte text 😀\n";
  const big = line.repeat(Math.ceil((3 * 1024 * 1024) / Buffer.byteLength(line)));
  const cut = textArtifact(big);
  assert.ok(Buffer.byteLength(cut) <= LIMITS.text);
  assert.ok(Buffer.byteLength(cut) > LIMITS.text - Buffer.byteLength(line) - 20);
  const lines = cut.split("\n");
  assert.equal(lines.at(-1), "[truncated]");
  assert.ok(lines.slice(0, -1).every((item) => item === line.slice(0, -1)), "only whole lines kept");
  assert.ok(!cut.includes("�"));
  // One long line: cut at a character boundary.
  const long = textArtifact("€".repeat(1000), 100);
  assert.ok(Buffer.byteLength(long) <= 100);
  assert.match(long, /^€+\n\[truncated\]$/);
});

test("manual uploads: item, kind, step, size, type and caps at their edges", async () => {
  const { base, db, project, item, cycle } = await setup();
  try {
    const upload = (input: Partial<Parameters<typeof addArtifact>[1]> = {}) =>
      addArtifact(db, { projectId: project.id, source: "manual", kind: "screenshot", cycleId: cycle.id, caseId: item.id, name: "../../x.png", type: PNG, size: 10, path: "evidence/cycles/x/y.png", ...input });

    const stored = upload({ step: 1, createdBy: "ana" });
    assert.equal(stored.name, "x.png");
    assert.equal(stored.caseKey, "L01");
    assert.equal(stored.caseVersion, 1);
    assert.equal(stored.environment, "Staging");
    assert.equal(stored.createdBy, "ana");
    assert.equal(stored.runId, null);
    assert.equal("path" in stored, true, "getArtifact keeps the path for the server");
    assert.equal(getArtifact(db, stored.id).path, "evidence/cycles/x/y.png");

    assert.throws(() => upload({ cycleId: "nope" }), (error) => error instanceof NotFoundError);
    assert.throws(() => upload({ caseId: "nope" }), (error) => error instanceof NotFoundError);
    const other = createProject(db, { name: "Other" });
    assert.throws(() => upload({ projectId: other.id }), (error) => error instanceof NotFoundError, "item of another project");
    assert.throws(() => upload({ kind: "video" }), code("kind-invalid"));
    assert.throws(() => upload({ kind: "nonsense" }), code("kind-invalid"));
    assert.throws(() => upload({ step: 0 }), code("invalid"));
    assert.throws(() => upload({ step: 501 }), code("invalid"));
    assert.throws(() => upload({ step: 1.5 }), code("invalid"));
    assert.throws(() => upload({ size: LIMITS.manualFile + 1 }), code("body-too-large"));
    assert.throws(() => upload({ size: 0 }), code("empty-file"));
    assert.throws(() => upload({ type: "application/pdf" }), code("unsupported-type"), "screenshot takes images only");
    assert.throws(() => upload({ kind: "file", type: "application/zip" }), code("unsupported-type"));
    upload({ kind: "file", type: "application/pdf", name: "spec.pdf" });

    // 20 manual files per item: the 21st is refused.
    for (let n = 3; n <= 20; n++) upload();
    assert.throws(() => upload(), code("too-many-files"));
    // Auto captures do not count against the 20 files.
    addArtifact(db, { projectId: project.id, source: "auto", kind: "console-log", cycleId: cycle.id, caseId: item.id, name: "console.log", type: "text/plain; charset=utf-8", size: 10, path: "p" });
    assert.throws(() => addArtifact(db, { projectId: project.id, source: "auto", kind: "screenshot", cycleId: cycle.id, caseId: item.id, name: "s.jpg", type: "image/jpeg", size: LIMITS.autoScreenshot + 1, path: "p" }), code("body-too-large"));
    assert.throws(() => addArtifact(db, { projectId: project.id, source: "auto", kind: "file", cycleId: cycle.id, caseId: item.id, name: "f", type: PNG, size: 1, path: "p" }), code("kind-invalid"));

    closeCycle(db, cycle.id);
    assert.throws(() => upload({ kind: "nonsense" }), code("cycle-closed"), "closed is checked before the kind");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("item cap counts every source at 50 MiB; cycle cap counts manual and auto at 100 MiB", async () => {
  const { base, db, project } = await setup();
  try {
    const cases = ["A01", "A02", "A03"].map((key) => createCase(db, project.id, { key, title: key }));
    const cycle = createCycle(db, project.id, { name: "Caps", caseIds: cases.map((item) => item.id) });
    const add = (caseId: string, size: number, source: "manual" | "auto" = "manual") =>
      addArtifact(db, { projectId: project.id, source, kind: "screenshot", cycleId: cycle.id, caseId, name: "x.png", type: PNG, size, path: "p" });
    const MiB = 1024 * 1024;

    // Item A01: 5 manual files of 9 MiB and 5 MiB of auto = exactly 50 MiB; one more byte is refused.
    for (let n = 0; n < 5; n++) add(cases[0]!.id, 9 * MiB);
    for (let n = 0; n < 5; n++) add(cases[0]!.id, MiB, "auto");
    assert.throws(() => add(cases[0]!.id, 1), code("item-quota-exceeded"));
    assert.throws(() => add(cases[0]!.id, 1, "auto"), code("item-quota-exceeded"));

    // Cycle: A01 holds 50 MiB, A02 takes 45 MiB + 5 MiB = 100 MiB exactly; one more byte anywhere is refused.
    for (let n = 0; n < 5; n++) add(cases[1]!.id, 9 * MiB);
    add(cases[1]!.id, 5 * MiB);
    assert.throws(() => add(cases[2]!.id, 1), code("cycle-quota-exceeded"));
    // A run artifact of the same project does not count against the cycle.
    const run = createRun(db, { projectId: project.id, suiteId: null, label: "R" });
    addArtifact(db, { projectId: project.id, source: "run", kind: "video", runId: run.id, name: "video.webm", type: "video/webm", size: 40 * MiB, path: "artifacts/r/video.webm" });
    // Freeing space makes room again.
    const one = db.prepare("SELECT id FROM artifacts WHERE cycle_id = ? AND case_id = ? LIMIT 1").get(cycle.id, cases[1]!.id) as { id: string };
    deleteArtifactRow(db, one.id);
    assert.throws(() => getArtifact(db, one.id), (error) => error instanceof NotFoundError);
    add(cases[2]!.id, 1);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("run artifacts: listed by result and attempt with the result status, whole-run last, paged; evidence set once", async () => {
  const { base, db, project } = await setup();
  try {
    const run = createRun(db, { projectId: project.id, suiteId: null, label: "R" });
    const result = { title: "t", file: null, durationMs: 1, errorCode: null, message: null };
    saveResults(db, run.id, [
      { ...result, caseId: "L01", status: "failed", retries: 1, flaky: false },
      { ...result, caseId: "L02", status: "passed", retries: 1, flaky: true },
    ]);
    const add = (input: { kind: string; resultSeq?: number | null; attempt?: number | null; name: string }) =>
      addArtifact(db, { projectId: project.id, source: "run", runId: run.id, type: PNG, size: 1, path: "artifacts/" + input.name, ...input });
    add({ kind: "log", resultSeq: null, name: "stdout.log" });
    add({ kind: "trace", resultSeq: 0, attempt: 2, name: "trace.zip" });
    add({ kind: "screenshot", resultSeq: 1, attempt: 1, name: "b.png" });
    add({ kind: "screenshot", resultSeq: 0, attempt: 1, name: "a.png" });
    add({ kind: "error", resultSeq: 0, attempt: 1, name: "error.txt" });
    assert.throws(() => add({ kind: "nonsense", name: "x" }), code("kind-invalid"));
    assert.throws(() => addArtifact(db, { projectId: project.id, source: "run", kind: "log", name: "x", type: PNG, size: 1, path: "p" }), code("required"));

    const listed = listRunArtifacts(db, run.id);
    assert.equal(listed.total, 5);
    assert.deepEqual(
      listed.items.map((item) => [item.name, item.resultStatus, item.attempt]),
      [
        ["error.txt", "failed", 1],
        ["a.png", "failed", 1],
        ["trace.zip", "failed", 2],
        ["b.png", "flaky", 1],
        ["stdout.log", null, null],
      ],
    );
    assert.ok(!("path" in listed.items[0]!), "the path never leaves the server");
    assert.deepEqual(listRunArtifacts(db, run.id, { limit: 2, offset: 3 }).items.map((item) => item.name), ["b.png", "stdout.log"]);
    assert.equal(listRunArtifacts(db, run.id, { limit: 0 }).items.length, 1, "limit clamped to at least 1");

    assert.equal(runEvidence(db, run.id), null);
    assert.equal(setRunEvidence(db, run.id, { notStored: ["size"] }), true);
    assert.equal(setRunEvidence(db, run.id, { notStored: [] }), false, "the first registration wins");
    assert.deepEqual(runEvidence(db, run.id), { notStored: ["size"] });
    assert.equal(runEvidence(db, "RUN-nope"), null);

    // The run lookup uses the index, not a scan of every artifact.
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT * FROM artifacts WHERE run_id = ?").all("x") as Array<{ detail: string }>;
    assert.match(plan.map((row) => row.detail).join("\n"), /USING INDEX artifacts_run/);
    const cyclePlan = db.prepare("EXPLAIN QUERY PLAN SELECT SUM(size) FROM artifacts WHERE cycle_id = ? AND case_id = ?").all("x", "y") as Array<{ detail: string }>;
    assert.match(cyclePlan.map((row) => row.detail).join("\n"), /USING INDEX artifacts_cycle/);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("caseAtRunStart: key from the project or the test's own ID, version as it was when the run started", async () => {
  const { base, db, project, item } = await setup();
  try {
    await sleep(5);
    const startedAt = new Date().toISOString();
    await sleep(5);
    assert.equal(updateCase(db, item.id, { title: "Sign in with SSO" }).version, 2);

    assert.deepEqual(caseAtRunStart(db, project.id, "L01", startedAt), { caseKey: "L01", caseVersion: 1 }, "edit after the start");
    assert.deepEqual(caseAtRunStart(db, project.id, "L01", new Date().toISOString()), { caseKey: "L01", caseVersion: 2 });
    assert.deepEqual(caseAtRunStart(db, project.id, "L01-A1B2C3", startedAt), { caseKey: "L01", caseVersion: 1 }, "scope suffix dropped");
    assert.deepEqual(caseAtRunStart(db, project.id, "L01", null), { caseKey: "L01", caseVersion: null });
    assert.deepEqual(caseAtRunStart(db, project.id, "LOGIN-OK", startedAt), { caseKey: "LOGIN-OK", caseVersion: null }, "a key with no case yet");
    assert.deepEqual(caseAtRunStart(db, project.id, "CASE-0123456789AB", startedAt), { caseKey: null, caseVersion: null });
    assert.deepEqual(caseAtRunStart(db, project.id, "CASE-0123456789AB-A1B2C3", startedAt), { caseKey: null, caseVersion: null });
    // A case of another project is never matched.
    const other = createProject(db, { name: "Other" });
    assert.deepEqual(caseAtRunStart(db, other.id, "L01", startedAt), { caseKey: "L01", caseVersion: null });
    // A key that merely ends like a suffix is matched whole first.
    const hex = createCase(db, project.id, { key: "LOGIN-ABCDEF", title: "x" });
    assert.equal(hex.key, "LOGIN-ABCDEF");
    assert.equal(caseAtRunStart(db, project.id, "LOGIN-ABCDEF", new Date().toISOString()).caseKey, "LOGIN-ABCDEF");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
