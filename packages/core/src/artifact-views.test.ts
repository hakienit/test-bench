import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  addArtifact,
  attachArtifacts,
  createCase,
  createCycle,
  createEnvironment,
  createProject,
  createRun,
  deleteArtifactRow,
  deleteDefect,
  getArtifact,
  InputError,
  LIMITS,
  linkDefect,
  listAudit,
  listCaseArtifacts,
  listDefectArtifacts,
  listProjectArtifacts,
  NotFoundError,
  openDb,
  prepareDataDir,
  recordResults,
  replaceAutoArtifact,
  resultEvidence,
  saveResults,
  updateRunStatus,
  type Db,
  type NewArtifact,
} from "./index.ts";

// TB-059b: case evidence, the project gallery, defect links, the result bundle's rows and the artifact hash.

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-artifact-views-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  const project = createProject(db, { name: "P" });
  const environment = createEnvironment(db, project.id, { name: "Staging", baseUrl: "https://staging.example.test" });
  const steps = [1, 2, 3].map((n) => ({ action: "a" + n, expected: "b" + n }));
  const item = createCase(db, project.id, { key: "L01", title: "Sign in", steps });
  const other = createCase(db, project.id, { key: "L02", title: "Sign out" });
  const cycle = createCycle(db, project.id, { name: "Cycle 1", environmentId: environment.id, caseIds: [item.id, other.id] });
  const run = createRun(db, { projectId: project.id, suiteId: null, label: "R" });
  const result = { title: "t", file: null, durationMs: 1, errorCode: null, message: "boom" };
  saveResults(db, run.id, [
    { ...result, caseId: "L01", caseKey: "L01", caseVersion: 1, status: "failed", retries: 1, flaky: false },
    { ...result, caseId: "L01", caseKey: "L01", status: "passed", retries: 1, flaky: true },
    { ...result, caseId: "L01", caseKey: "L01", status: "passed", retries: 0, flaky: false },
  ]);
  updateRunStatus(db, run.id, "failed");
  const close = async () => {
    db.close();
    await rm(base, { recursive: true, force: true });
  };
  return { db, project, item, other, cycle, run, close };
}

type Setup = Awaited<ReturnType<typeof setup>>;

const PNG = "image/png";
const refused = (field: string, code: string) => (error: unknown) => error instanceof InputError && error.field === field && error.code === code;
/** Sets a row's time so the newest-first order and the day range are exact. */
const at = (db: Db, id: string, iso: string) => db.prepare("UPDATE artifacts SET created_at = ? WHERE id = ?").run(iso, id);

function adders({ db, project, item, cycle, run }: Setup) {
  const runRow = (input: Partial<NewArtifact> = {}, runId = run.id) =>
    addArtifact(db, { projectId: project.id, source: "run", runId, kind: "screenshot", caseKey: "L01", resultSeq: 0, attempt: 1, environment: "Staging", name: "s.png", type: PNG, size: 1, path: "artifacts/x", ...input });
  const manual = (input: Partial<NewArtifact> = {}) =>
    addArtifact(db, { projectId: project.id, source: "manual", kind: "screenshot", cycleId: cycle.id, caseId: item.id, name: "m.png", type: PNG, size: 1, path: "evidence/x", ...input });
  return { runRow, manual };
}

test("case evidence: newest first across runs and cycles; step N, none and extra; unfinished runs and other projects left out", async () => {
  const setupResult = await setup();
  const { db, project, item, close } = setupResult;
  try {
    const { runRow, manual } = adders(setupResult);
    const shot = runRow({ step: 2, name: "shot.png" });
    const error = runRow({ step: 2, kind: "error", name: "error.txt", type: "text/plain; charset=utf-8" });
    const trace = runRow({ kind: "trace", name: "trace.zip", type: "application/zip" });
    const first = manual({ step: 1, name: "first.png" });
    const extra = manual({ step: 9, name: "extra.png" });
    const whole = manual({ name: "whole.png" });
    [shot, error, trace, first, extra, whole].forEach((row, index) => at(db, row.id, `2026-03-0${index + 1}T10:00:00.000Z`));
    // A run still queued, and a case of the same key in another project, are not this case's evidence.
    const queued = createRun(db, { projectId: project.id, suiteId: null, label: "Q" });
    const hidden = runRow({ name: "queued.png" }, queued.id);
    const elsewhere = createProject(db, { name: "Other" });
    const otherRun = createRun(db, { projectId: elsewhere.id, suiteId: null, label: "O" });
    updateRunStatus(db, otherRun.id, "passed");
    addArtifact(db, { projectId: elsewhere.id, source: "run", runId: otherRun.id, kind: "log", caseKey: "L01", name: "o.log", type: "text/plain", size: 1, path: "p" });

    const names = (q: Parameters<typeof listCaseArtifacts>[2] = {}) => listCaseArtifacts(db, item.id, q).items.map((row) => row.name);
    const all = listCaseArtifacts(db, item.id);
    assert.equal(all.total, 6);
    assert.deepEqual(all.items.map((row) => row.name), ["whole.png", "extra.png", "first.png", "trace.zip", "error.txt", "shot.png"]);
    const listedShot = all.items.find((row) => row.id === shot.id)!;
    assert.equal(listedShot.resultStatus, "failed");
    assert.equal(listedShot.cycleName, null);
    assert.deepEqual(listedShot.defects, []);
    assert.ok(!("path" in listedShot), "the path never leaves the server");
    assert.equal(all.items.find((row) => row.id === first.id)!.cycleName, "Cycle 1");

    assert.deepEqual(names({ step: "2" }), ["error.txt", "shot.png"]);
    assert.deepEqual(names({ step: "1" }), ["first.png"]);
    assert.deepEqual(names({ step: "none" }), ["whole.png", "trace.zip"]);
    assert.deepEqual(names({ step: "extra" }), ["extra.png"], "step 9 of a 3-step case");
    assert.deepEqual(names({ step: "9" }), ["extra.png"]);
    for (const step of ["0", "x", "501", "", "1.5", "01", "-1"]) assert.throws(() => listCaseArtifacts(db, item.id, { step }), refused("step", "invalid"), step);
    assert.throws(() => listCaseArtifacts(db, randomUUID()), (thrown) => thrown instanceof NotFoundError);

    // Paging: 1-100 per page.
    const page = listCaseArtifacts(db, item.id, { limit: 2, offset: 1 });
    assert.equal(page.total, 6);
    assert.deepEqual(page.items.map((row) => row.name), ["extra.png", "first.png"]);
    assert.equal(listCaseArtifacts(db, item.id, { limit: 0 }).items.length, 1);
    assert.equal(listCaseArtifacts(db, item.id, { offset: -5 }).items.length, 6);

    // The queued run's row shows once the run finished.
    updateRunStatus(db, queued.id, "running");
    assert.ok(!names().includes("queued.png"), "running");
    updateRunStatus(db, queued.id, "passed");
    assert.equal(names()[0], "queued.png");
    assert.equal(listCaseArtifacts(db, item.id).total, 7);
    deleteArtifactRow(db, hidden.id);
  } finally {
    await close();
  }
});

test("failed: a failed run result (not flaky), a failed manual step, or a failed item for a row without a step", async () => {
  const setupResult = await setup();
  const { db, project, item, other, cycle, close } = setupResult;
  try {
    const { runRow, manual } = adders(setupResult);
    const failedRun = runRow({ resultSeq: 0, name: "failed-run.png" });
    const flakyRun = runRow({ resultSeq: 1, name: "flaky-run.png" });
    const passedRun = runRow({ resultSeq: 2, name: "passed-run.png" });
    const wholeRun = runRow({ resultSeq: null, kind: "log", name: "stdout.log", type: "text/plain" });
    recordResults(db, cycle.id, [
      { caseId: item.id, status: "failed", steps: [{ status: "passed" }, { status: "failed" }, { status: "passed" }] },
      { caseId: other.id, status: "passed" },
    ]);
    const failedStep = manual({ step: 2, name: "failed-step.png" });
    const passedStep = manual({ step: 1, name: "passed-step.png" });
    const unknownStep = manual({ step: 7, name: "no-such-step.png" });
    const failedItem = manual({ name: "failed-item.png" });
    const passedItem = manual({ caseId: other.id, name: "passed-item.png" });
    const auto = addArtifact(db, { projectId: project.id, source: "auto", kind: "console-log", cycleId: cycle.id, caseId: item.id, step: 2, name: "console.log", type: "text/plain; charset=utf-8", size: 1, path: "p" });

    const listed = new Map(listProjectArtifacts(db, project.id).items.map((row) => [row.id, row]));
    const expect: Array<[{ id: string }, boolean, string | null]> = [
      [failedRun, true, "failed"],
      [flakyRun, false, "flaky"],
      [passedRun, false, "passed"],
      [wholeRun, false, null],
      [failedStep, true, null],
      [passedStep, false, null],
      [unknownStep, false, null],
      [failedItem, true, null],
      [passedItem, false, null],
      [auto, true, null],
    ];
    for (const [row, failed, status] of expect) {
      assert.equal(listed.get(row.id)!.failed, failed, getArtifact(db, row.id).name);
      assert.equal(listed.get(row.id)!.resultStatus, status, getArtifact(db, row.id).name);
    }
    const onlyFailed = listProjectArtifacts(db, project.id, { failed: "1" });
    assert.equal(onlyFailed.total, 4);
    assert.deepEqual(new Set(onlyFailed.items.map((row) => row.id)), new Set([failedRun.id, failedStep.id, failedItem.id, auto.id]));
    for (const failed of ["0", "true", ""]) assert.throws(() => listProjectArtifacts(db, project.id, { failed }), refused("failed", "invalid"), failed);
  } finally {
    await close();
  }
});

test("gallery: kind, environment and day range filters at their edges; environments; unknown project", async () => {
  const setupResult = await setup();
  const { db, project, close } = setupResult;
  try {
    const { runRow, manual } = adders(setupResult);
    const before = runRow({ name: "before.png", environment: "QA" });
    const start = runRow({ name: "start.png", kind: "video", type: "video/webm" });
    const end = manual({ name: "end.png" });
    const after = runRow({ name: "after.png", environment: null });
    at(db, before.id, "2026-02-28T23:59:59.999Z");
    at(db, start.id, "2026-03-01T00:00:00.000Z");
    at(db, end.id, "2026-03-01T23:59:59.999Z");
    at(db, after.id, "2026-03-02T00:00:00.000Z");
    const names = (q: Parameters<typeof listProjectArtifacts>[2]) => listProjectArtifacts(db, project.id, q).items.map((row) => row.name);

    assert.deepEqual(names({}), ["after.png", "end.png", "start.png", "before.png"]);
    assert.deepEqual(names({ from: "2026-03-01", to: "2026-03-01" }), ["end.png", "start.png"], "one day, both edges");
    assert.deepEqual(names({ from: "2026-03-01" }), ["after.png", "end.png", "start.png"]);
    assert.deepEqual(names({ to: "2026-03-01" }), ["end.png", "start.png", "before.png"]);
    for (const range of [{ from: "2026-03-02", to: "2026-03-01" }, { from: "2026-13-01" }, { to: "2026-02-30" }, { from: "2026-3-01" }, { to: "" }, { from: "2026-03-01T00:00:00Z" }])
      assert.throws(() => listProjectArtifacts(db, project.id, range), refused("range", "invalid"), JSON.stringify(range));

    assert.deepEqual(names({ kind: "video" }), ["start.png"]);
    for (const kind of ["screenshot", "video", "trace", "visual-diff", "console-log", "network-log", "log", "error", "file"]) listProjectArtifacts(db, project.id, { kind });
    for (const kind of ["pdf", "", "Video"]) assert.throws(() => listProjectArtifacts(db, project.id, { kind }), refused("kind", "invalid"), kind);

    assert.deepEqual(names({ environment: "QA" }), ["before.png"]);
    assert.deepEqual(names({ environment: "Staging" }), ["end.png", "start.png"], "manual rows take the cycle's environment");
    assert.deepEqual(names({ environment: "é".repeat(100) }), []);
    for (const environment of ["", "é".repeat(101)]) assert.throws(() => listProjectArtifacts(db, project.id, { environment }), refused("environment", "invalid"));
    assert.deepEqual(listProjectArtifacts(db, project.id, { environment: "QA" }).environments, ["QA", "Staging"], "choices ignore the other filters");
    assert.deepEqual(listProjectArtifacts(db, project.id, { offset: 1 }).environments, [], "choices come with the first page only");

    const page = listProjectArtifacts(db, project.id, { limit: 1, offset: 1 });
    assert.equal(page.total, 4);
    assert.deepEqual(page.items.map((row) => row.name), ["end.png"]);
    assert.throws(() => listProjectArtifacts(db, randomUUID()), (thrown) => thrown instanceof NotFoundError);

    // A queued run's rows stay out of the gallery and its count.
    const queued = createRun(db, { projectId: project.id, suiteId: null, label: "Q" });
    runRow({ name: "queued.png" }, queued.id);
    assert.equal(listProjectArtifacts(db, project.id).total, 4);
  } finally {
    await close();
  }
});

test("defect links: 20 at most, same project only, repeats are no-ops, refusals attach nothing, audited once per change", async () => {
  const setupResult = await setup();
  const { db, project, item, close } = setupResult;
  try {
    const { runRow } = adders(setupResult);
    const rows = Array.from({ length: 22 }, (_, index) => runRow({ name: `s${String(index).padStart(2, "0")}.png` }));
    const ids = rows.map((row) => row.id);
    const defect = linkDefect(db, project.id, { key: "BUG-1", url: "https://tracker.example.test/BUG-1" });
    const elsewhere = createProject(db, { name: "Other" });
    const otherRun = createRun(db, { projectId: elsewhere.id, suiteId: null, label: "O" });
    const foreign = addArtifact(db, { projectId: elsewhere.id, source: "run", runId: otherRun.id, kind: "log", name: "o.log", type: "text/plain", size: 1, path: "p" });
    const attached = () => listDefectArtifacts(db, defect.id).items.map((row) => row.id);
    const audits = () => listAudit(db, 500).filter((entry) => entry.action === "defect.attach");

    assert.throws(() => attachArtifacts(db, randomUUID(), [ids[0]]), (thrown) => thrown instanceof NotFoundError, "unknown defect first");
    assert.throws(() => listDefectArtifacts(db, randomUUID()), (thrown) => thrown instanceof NotFoundError);
    for (const body of [null, "x", {}, [], ["not-a-uuid"], [42], [ids[0], ids[0]], [randomUUID()], [ids[0], foreign.id]])
      assert.throws(() => attachArtifacts(db, defect.id, body), refused("artifactIds", "invalid"), JSON.stringify(body));
    assert.throws(() => attachArtifacts(db, defect.id, ids.slice(0, 21)), refused("artifactIds", "too-many-attachments"), "21 in one body");
    assert.deepEqual(attached(), [], "nothing attached on a refusal");
    assert.equal(audits().length, 0);

    const firstCall = attachArtifacts(db, defect.id, ids.slice(0, 15));
    assert.equal(firstCall.items.length, 15);
    await sleep(5);
    // Five more and one already attached: 20, the repeat is a no-op.
    const second = attachArtifacts(db, defect.id, [ids[0]!, ...ids.slice(15, 20)]);
    assert.equal(second.items.length, LIMITS.defectLinks);
    const sorted = (list: string[]) => [...list].sort();
    assert.deepEqual(sorted(second.items.slice(0, 15).map((row) => row.id)), sorted(ids.slice(0, 15)), "attach order: the first call first");
    assert.deepEqual(second.items[0]!.defects, [{ id: defect.id, key: "BUG-1", url: "https://tracker.example.test/BUG-1" }]);
    const entries = audits();
    assert.equal(entries.length, 2);
    const latest = entries.find((entry) => entry.detail.added === 5)!;
    assert.deepEqual(latest.detail, { projectId: project.id, key: "BUG-1", added: 5, artifactIds: ids.slice(15, 20).join(",") });
    assert.equal(latest.target, defect.id);
    assert.equal(latest.projectId, project.id);

    // The 21st in a later call is refused whole; a call that adds nothing writes no audit row.
    assert.throws(() => attachArtifacts(db, defect.id, [ids[20]!]), refused("artifactIds", "too-many-attachments"));
    assert.throws(() => attachArtifacts(db, defect.id, [ids[1]!, ids[21]!]), refused("artifactIds", "too-many-attachments"));
    assert.equal(attached().length, 20);
    assert.ok(!attached().includes(ids[21]!));
    assert.equal(attachArtifacts(db, defect.id, [ids[3]!]).items.length, 20);
    assert.equal(audits().length, 2);

    // The case and gallery lists carry the defect; a second defect is listed after it on the same row.
    const later = linkDefect(db, project.id, { key: "BUG-2" });
    await sleep(5);
    attachArtifacts(db, later.id, [ids[0]!]);
    const onCase = listCaseArtifacts(db, item.id, { limit: 100 }).items.find((row) => row.id === ids[0])!;
    assert.deepEqual(onCase.defects.map((link) => link.key), ["BUG-1", "BUG-2"]);
    assert.deepEqual(listProjectArtifacts(db, project.id, { limit: 100 }).items.find((row) => row.id === ids[0])!.defects.map((link) => link.key), ["BUG-1", "BUG-2"]);

    // Deleting an artifact or the defect removes its links.
    deleteArtifactRow(db, ids[1]!);
    assert.equal(attached().length, 19);
    deleteDefect(db, defect.id);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM artifact_defects WHERE defect_id = ?").get(defect.id) as { n: number }).n, 0);
    assert.deepEqual(listDefectArtifacts(db, later.id).items.map((row) => row.id), [ids[0]]);
  } finally {
    await close();
  }
});

test("a re-capture of a step keeps an auto row that is attached to a defect", async () => {
  const { db, project, item, cycle, close } = await setup();
  try {
    const capture = () =>
      replaceAutoArtifact(db, { projectId: project.id, source: "auto", kind: "screenshot", cycleId: cycle.id, caseId: item.id, step: 1, name: "c.png", type: PNG, size: 1, path: "evidence/" + randomUUID() });
    const first = capture();
    const defect = linkDefect(db, project.id, { key: "BUG-9" });
    attachArtifacts(db, defect.id, [first.artifact.id]);
    const second = capture();
    assert.deepEqual(second.removed, [], "the attached row is not replaced");
    assert.equal(getArtifact(db, first.artifact.id).id, first.artifact.id);
    const secondPath = getArtifact(db, second.artifact.id).path;
    const third = capture();
    assert.deepEqual(third.removed, [secondPath], "the unattached capture is replaced");
    assert.throws(() => getArtifact(db, second.artifact.id), (thrown) => thrown instanceof NotFoundError);
    assert.deepEqual(listDefectArtifacts(db, defect.id).items.map((row) => row.id), [first.artifact.id]);
  } finally {
    await close();
  }
});

test("sha256: stored when lower-case hex of 64, null when absent, refused otherwise", async () => {
  const setupResult = await setup();
  const { db, close } = setupResult;
  try {
    const { runRow, manual } = adders(setupResult);
    const hash = "0123456789abcdef".repeat(4);
    assert.equal(runRow({ sha256: hash }).sha256, hash);
    assert.equal(manual({ sha256: hash }).sha256, hash);
    assert.equal(runRow().sha256, null);
    assert.equal(runRow({ sha256: null }).sha256, null);
    for (const sha256 of [hash.toUpperCase(), hash.slice(1), hash + "0", "g".repeat(64), "", 42 as unknown as string])
      assert.throws(() => runRow({ sha256 }), refused("sha256", "invalid"), String(sha256));
    assert.equal(listProjectArtifacts(db, setupResult.project.id).items.filter((row) => row.sha256 === hash).length, 2);
  } finally {
    await close();
  }
});

test("resultEvidence: the result and its own rows in attempt order with paths; whole-run rows and other results left out", async () => {
  const setupResult = await setup();
  const { db, run, close } = setupResult;
  try {
    const { runRow } = adders(setupResult);
    runRow({ attempt: 2, name: "b.png", path: "artifacts/r/2/b.png" });
    runRow({ attempt: 1, name: "a.png", path: "artifacts/r/1/a.png" });
    runRow({ resultSeq: null, kind: "log", name: "stdout.log", type: "text/plain" });
    runRow({ resultSeq: 1, name: "other.png" });
    const evidence = resultEvidence(db, run.id, 0);
    assert.deepEqual(evidence.result, { seq: 0, caseKey: "L01", caseVersion: 1, title: "t", status: "failed", message: "boom" });
    assert.deepEqual(evidence.artifacts.map((row) => [row.name, row.attempt, row.path]), [["a.png", 1, "artifacts/r/1/a.png"], ["b.png", 2, "artifacts/r/2/b.png"]]);
    assert.equal(resultEvidence(db, run.id, 1).result.status, "flaky");
    assert.equal(LIMITS.bundle, 200 * 1024 * 1024, "the bundle's file budget");
    assert.throws(() => resultEvidence(db, run.id, 3), (thrown) => thrown instanceof NotFoundError);
    assert.throws(() => resultEvidence(db, randomUUID(), 0), (thrown) => thrown instanceof NotFoundError);
  } finally {
    await close();
  }
});

test("the case list reads artifacts_case and the gallery artifacts_project (EXPLAIN of the queries run)", async () => {
  const setupResult = await setup();
  const { db, project, item, close } = setupResult;
  try {
    adders(setupResult).runRow({ step: 2 });
    // Records each statement the list functions run, to explain exactly those.
    const seen: Array<{ sql: string; values: unknown[] }> = [];
    const prepare = (sql: string) => {
      const statement = db.prepare(sql);
      const record = (method: "get" | "all") => (...values: never[]) => (seen.push({ sql, values }), statement[method](...values));
      return { get: record("get"), all: record("all"), run: statement.run.bind(statement) };
    };
    const spy = new Proxy(db, { get: (target, key) => (key === "prepare" ? prepare : typeof target[key as keyof Db] === "function" ? (target[key as keyof Db] as Function).bind(target) : target[key as keyof Db]) });
    const plan = (marker: string) => {
      const query = seen.find((entry) => entry.sql.includes(marker))!;
      assert.ok(query, marker);
      return (db.prepare("EXPLAIN QUERY PLAN " + query.sql).all(...(query.values as never[])) as Array<{ detail: string }>).map((row) => row.detail).join("\n");
    };

    listCaseArtifacts(spy, item.id, { step: "2" });
    const casePage = plan("ORDER BY a.created_at DESC");
    assert.match(casePage, /SEARCH a USING INDEX artifacts_case/);
    assert.match(plan("SELECT COUNT(*)"), /SEARCH a USING INDEX artifacts_case/);
    assert.match(plan("artifact_defects l"), /SEARCH l USING (COVERING )?INDEX artifact_defects_artifact/, "defects of the page by artifact");

    // The default page (criterion 42) and a fully filtered one: the project index gives the order.
    for (const q of [{}, { failed: "1", kind: "screenshot", environment: "Staging", from: "2026-01-01", to: "2026-12-31" }]) {
      seen.length = 0;
      listProjectArtifacts(spy, project.id, q);
      const galleryPage = plan("ORDER BY a.created_at DESC");
      assert.match(galleryPage, /SEARCH a USING INDEX artifacts_project/, JSON.stringify(q));
      assert.doesNotMatch(galleryPage, /USE TEMP B-TREE FOR ORDER BY/, JSON.stringify(q));
      assert.match(plan("SELECT COUNT(*)"), /SEARCH a USING (COVERING )?INDEX artifacts_project/, JSON.stringify(q));
    }

    // Attach checks the ids by primary key, not by walking the project's artifacts.
    seen.length = 0;
    const defect = linkDefect(db, project.id, { key: "BUG-1" });
    attachArtifacts(spy, defect.id, [listProjectArtifacts(db, project.id).items[0]!.id]);
    assert.match(plan("CROSS JOIN artifacts"), /SEARCH a USING INDEX sqlite_autoindex_artifacts_1 \(id=\?\)/);
  } finally {
    await close();
  }
});
