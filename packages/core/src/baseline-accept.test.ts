import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  acceptBaselines,
  addArtifact,
  checkBaselinePath,
  createProject,
  createRepository,
  createSuite,
  createRun,
  getArtifact,
  getRun,
  InputError,
  listProjectArtifacts,
  listResults,
  NotFoundError,
  openDb,
  prepareDataDir,
  saveResults,
  searchAudit,
  updateRunStatus,
  withActor,
  type Db,
} from "./index.ts";

// TB-059c: the baseline path rule, the first-wins acceptance with its audit row, the stale rule and the review filter.

const PATH = "tests/home.check.mjs-snapshots/home.png";
const HASH = { one: "aa".repeat(32), two: "bb".repeat(32), three: "cc".repeat(32) };
const LEAD = { kind: "account" as const, id: "u-lead", name: "Lena Lead" };
const OTHER = { kind: "account" as const, id: "u-other", name: "Otto Other" };

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-baseline-accept-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  const project = createProject(db, { name: "P" });
  const close = async () => {
    db.close();
    await rm(base, { recursive: true, force: true });
  };
  return { db, project, close };
}

const result = { title: "home looks right", file: "tests/home.check.mjs", durationMs: 1, errorCode: null, message: "differs", caseId: "V01", caseKey: "V01" };

/** A finished run created at `createdAt` with one result of `status` (flaky: passed on a retry). */
function finishedRun(db: Db, projectId: string, createdAt: string, status: "failed" | "passed" | "flaky" = "failed") {
  const run = createRun(db, { projectId, suiteId: null, label: "R " + createdAt, createdAt });
  saveResults(db, run.id, [{ ...result, status: status === "flaky" ? "passed" : status, retries: status === "flaky" ? 1 : 0, flaky: status === "flaky" }]);
  updateRunStatus(db, run.id, status === "failed" ? "failed" : "passed");
  return run;
}

/** One visual-diff group (expected, actual, diff) of attempt `attempt`; returns the actual row. */
function group(db: Db, projectId: string, runId: string, sha256: string, attempt = 1, baselinePath: string | null = PATH) {
  const add = (variant: "expected" | "actual" | "diff") =>
    addArtifact(db, {
      projectId, source: "run", kind: "visual-diff", runId, resultSeq: 0, attempt, caseKey: "V01", testTitle: result.title, group: "home", variant,
      name: `home-${variant}.png`, type: "image/png", size: 8, path: `artifacts/${runId}/${attempt}/home-${variant}.png`, sha256: variant === "actual" ? sha256 : HASH.three, baselinePath,
    });
  add("expected");
  const actual = add("actual");
  add("diff");
  return actual;
}

const refused = (field: string, code: string) => (error: unknown) => error instanceof InputError && error.field === field && error.code === code;
const baselineAudits = (db: Db) => searchAudit(db, { action: "artifact.baseline" });
const pending = (db: Db, projectId: string) => listProjectArtifacts(db, projectId, { review: "pending" }).items.map((item) => item.id);

test("checkBaselinePath: a repository-relative -snapshots PNG passes; anything that could leave the root, break an unpack or touch .git fails", () => {
  for (const good of [PATH, "a-snapshots/b.png", "e2e/visual/x.spec.ts-snapshots/Home Page-1.PNG", "a/b-snapshots/c/d.png"]) assert.equal(checkBaselinePath(good), true, good);
  const bad: unknown[] = [
    "../x-snapshots/a.png",
    "tests/../../x-snapshots/a.png",
    "/abs/a-snapshots/b.png",
    "C:/x-snapshots/a.png",
    "a\\b-snapshots\\c.png",
    "a/./b-snapshots/c.png",
    "a//b-snapshots/c.png",
    ".git/x-snapshots/a.png",
    "x/.GIT/y-snapshots/a.png",
    "tests/a.png",
    "tests/home-snapshots.png",
    "tests/x-snapshots/a.jpg",
    "tests/x-snapshots/a.png\u0000",
    "tests/x-snapshots/\u0007a.png",
    "a:b/x-snapshots/a.png",
    "x-snapshots /a.png",
    "x-snapshots./a.png",
    "x-snapshots/a?.png",
    "x-snapshots/",
    "x-snapshots/a.png/",
    "",
    null,
    undefined,
    42,
    "x-snapshots/" + "a".repeat(256 - "x-snapshots/".length - ".png".length) + ".png",
  ];
  assert.equal(Buffer.byteLength(bad.at(-1) as string), 256);
  for (const value of bad) assert.equal(checkBaselinePath(value), false, JSON.stringify(value));
  // Fix round: invisible and bidi code points, a path that is not NFC, 8.3 aliases of .git and Windows device names.
  const refusedLater = [
    "x-snapshots/a‮.png", // right-to-left override: the name reads backwards in a listing
    "x-snapshots/a‌b.png", // zero-width non-joiner
    "x-snapshots/a​b.png", // zero-width space
    "x-snapshots/a⁠b.png", // word joiner
    "x-snapshots/﻿a.png", // byte order mark
    "x-snapshots/é.png", // not NFC: "e" and a combining acute
    "git~1/x-snapshots/a.png",
    "x/GIT~2/y-snapshots/a.png",
    "x-snapshots/git~12/a.png",
    "con/x-snapshots/a.png",
    "x-snapshots/PRN.png",
    "x-snapshots/aux.png",
    "x-snapshots/Nul.png",
    "x-snapshots/com1.png",
    "x-snapshots/COM9.png",
    "x-snapshots/com0.png",
    "x-snapshots/com¹.png",
    "x-snapshots/com².png",
    "x-snapshots/com³.png",
    "x-snapshots/lpt1.png",
    "x-snapshots/LPT9.png",
    "x-snapshots/lpt¹.png",
    "x-snapshots/lpt³.png",
    "con.d/x-snapshots/a.png", // a device name stays one with an extension
    "x-snapshots/nul.tar.png",
    "x-snapshots/aux.a.b.png",
    "x-snapshots/con .png", // Windows drops the trailing space before the dot
    "x-snapshots/a\ud800.png", // a lone surrogate cannot be written as UTF-8
  ];
  for (const value of refusedLater) assert.equal(checkBaselinePath(value), false, JSON.stringify(value));
  // Names that only look like those stay valid, and an NFC accented name is fine.
  for (const good of ["x-snapshots/console.png", "x-snapshots/comet.png", "x-snapshots/com10.png", "x-snapshots/lpt10.png", "x-snapshots/git.png", "x-snapshots/nullable.png", "x-snapshots/é.png"])
    assert.equal(checkBaselinePath(good), true, JSON.stringify(good));
  const fits = "x-snapshots/" + "a".repeat(255 - "x-snapshots/".length - ".png".length) + ".png";
  assert.equal(checkBaselinePath(fits), true, "255 bytes fit");
  assert.equal(checkBaselinePath("x-snapshots/" + "é".repeat(120) + ".png"), false, "the limit counts UTF-8 bytes, not characters");
});

test("addArtifact stores a valid baseline path, refuses a bad one, and every artifact reads baselinePath and baselineAccepted", async () => {
  const { db, project, close } = await setup();
  try {
    const run = finishedRun(db, project.id, "2026-11-01T00:00:00.000Z");
    const actual = group(db, project.id, run.id, HASH.one);
    assert.equal(actual.baselinePath, PATH);
    assert.equal(actual.baselineAccepted, null);
    const plain = addArtifact(db, { projectId: project.id, source: "run", kind: "screenshot", runId: run.id, name: "s.png", type: "image/png", size: 1, path: "x" });
    assert.equal(plain.baselinePath, null);
    assert.equal(plain.baselineAccepted, null);
    assert.throws(
      () => addArtifact(db, { projectId: project.id, source: "run", kind: "visual-diff", runId: run.id, name: "a.png", type: "image/png", size: 1, path: "y", baselinePath: "../x-snapshots/a.png" }),
      refused("baselinePath", "invalid"),
    );
  } finally {
    await close();
  }
});

test("acceptBaselines: the first accept wins and audits once; a repeat (another person too) records nothing; result and run stay as they were", async () => {
  const { db, project, close } = await setup();
  try {
    const run = finishedRun(db, project.id, "2026-11-01T00:00:00.000Z");
    const actual = group(db, project.id, run.id, HASH.one);
    const before = { run: getRun(db, run.id), results: listResults(db, run.id) };

    const [first] = withActor(LEAD, () => acceptBaselines(db, run.id, [actual.id]));
    assert.equal(first!.id, actual.id);
    assert.equal(first!.path, `artifacts/${run.id}/1/home-actual.png`, "the server gets the stored file path to zip");
    assert.equal(first!.baselineAccepted?.by, "Lena Lead");
    assert.ok(first!.baselineAccepted?.at);
    const audits = baselineAudits(db);
    assert.equal(audits.length, 1);
    assert.equal(audits[0]!.target, actual.id);
    assert.equal(audits[0]!.projectId, project.id);
    assert.deepEqual(audits[0]!.actor, { kind: "account", id: "u-lead", name: "Lena Lead" });
    assert.deepEqual(audits[0]!.detail, { projectId: project.id, runId: run.id, seq: 0, caseKey: "V01", test: result.title, path: PATH, sha256: HASH.one });

    const [again] = withActor(OTHER, () => acceptBaselines(db, run.id, [actual.id]));
    assert.deepEqual(again!.baselineAccepted, first!.baselineAccepted, "the first person stays named");
    assert.equal(baselineAudits(db).length, 1, "a repeat writes no audit row");
    assert.deepEqual({ run: getRun(db, run.id), results: listResults(db, run.id) }, before, "the result and the run are not touched");
    assert.equal(getArtifact(db, actual.id).baselineAccepted?.by, "Lena Lead");
  } finally {
    await close();
  }
});

test("acceptBaselines refuses a row that is not this run's visual-diff actual, or has no valid path, and records nothing", async () => {
  const { db, project, close } = await setup();
  try {
    const run = finishedRun(db, project.id, "2026-11-01T00:00:00.000Z");
    const other = finishedRun(db, project.id, "2026-11-02T00:00:00.000Z");
    const actual = group(db, project.id, run.id, HASH.one);
    const unrecorded = group(db, project.id, other.id, HASH.two, 1, null);
    const expected = listProjectArtifacts(db, project.id).items.find((item) => item.runId === run.id && item.variant === "expected")!;
    assert.throws(() => acceptBaselines(db, other.id, [actual.id]), NotFoundError, "another run's row");
    assert.throws(() => acceptBaselines(db, run.id, [expected.id]), NotFoundError, "not the actual image");
    assert.throws(() => acceptBaselines(db, run.id, ["00000000-0000-0000-0000-000000000000"]), NotFoundError);
    assert.throws(() => acceptBaselines(db, other.id, [unrecorded.id]), refused("artifactIds", "baseline-path-invalid"));
    db.prepare("UPDATE artifacts SET baseline_path = ? WHERE id = ?").run("../x-snapshots/a.png", actual.id);
    assert.throws(() => acceptBaselines(db, run.id, [actual.id]), refused("artifactIds", "baseline-path-invalid"), "the path is checked again at accept");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM artifacts WHERE accepted_at IS NOT NULL").get()!.n, 0);
    assert.equal(baselineAudits(db).length, 0);
  } finally {
    await close();
  }
});

test("acceptBaselines stale rule: a newer run's accepted image blocks an older one; an older accepted one does not block; the same hash does not block", async () => {
  const { db, project, close } = await setup();
  try {
    const older = finishedRun(db, project.id, "2026-11-01T00:00:00.000Z");
    const newer = finishedRun(db, project.id, "2026-11-02T00:00:00.000Z");
    const a = group(db, project.id, older.id, HASH.one);
    const b = group(db, project.id, newer.id, HASH.two);
    acceptBaselines(db, newer.id, [b.id]);
    assert.deepEqual(pending(db, project.id), [], "the older image is superseded in the queue");
    assert.throws(() => acceptBaselines(db, older.id, [a.id]), refused("artifactIds", "baseline-changed"));
    assert.equal(getArtifact(db, a.id).baselineAccepted, null, "the refused image is not marked");
    assert.equal(baselineAudits(db).length, 1);

    // Older first, then newer: the newer supersedes it.
    const { db: db2, project: p2, close: close2 } = await setup();
    try {
      const o = finishedRun(db2, p2.id, "2026-11-01T00:00:00.000Z");
      const n = finishedRun(db2, p2.id, "2026-11-02T00:00:00.000Z");
      const oa = group(db2, p2.id, o.id, HASH.one);
      const na = group(db2, p2.id, n.id, HASH.two);
      acceptBaselines(db2, o.id, [oa.id]);
      assert.deepEqual(pending(db2, p2.id), [na.id], "an older accepted image does not hide the newer one");
      assert.ok(acceptBaselines(db2, n.id, [na.id])[0]!.baselineAccepted);
      assert.deepEqual(pending(db2, p2.id), [], "neither is pending");
      assert.deepEqual(listProjectArtifacts(db2, p2.id, { review: "accepted" }).items.map((item) => item.id).sort(), [oa.id, na.id].sort());
    } finally {
      await close2();
    }

    // The same bytes from an older run: no conflict.
    const same = finishedRun(db, project.id, "2026-10-01T00:00:00.000Z");
    const s = group(db, project.id, same.id, HASH.two);
    assert.ok(acceptBaselines(db, same.id, [s.id])[0]!.baselineAccepted);
  } finally {
    await close();
  }
});

test("retries: two attempts of one result with one path; accepting attempt 2 refuses attempt 1 and drops it from review=pending", async () => {
  const { db, project, close } = await setup();
  try {
    const run = finishedRun(db, project.id, "2026-11-01T00:00:00.000Z");
    const first = group(db, project.id, run.id, HASH.one, 1);
    const second = group(db, project.id, run.id, HASH.two, 2);
    assert.deepEqual(pending(db, project.id).sort(), [first.id, second.id].sort(), "one card per attempt");
    acceptBaselines(db, run.id, [second.id]);
    assert.throws(() => acceptBaselines(db, run.id, [first.id]), refused("artifactIds", "baseline-changed"));
    assert.deepEqual(pending(db, project.id), []);
    // Both ids in one call: the second refusal rolls the first back.
    const again = finishedRun(db, project.id, "2026-11-05T00:00:00.000Z");
    const x = group(db, project.id, again.id, HASH.one, 1);
    const y = group(db, project.id, again.id, HASH.three, 2);
    assert.throws(() => acceptBaselines(db, again.id, [x.id, y.id]), refused("artifactIds", "baseline-changed"));
    assert.equal(getArtifact(db, x.id).baselineAccepted, null, "nothing is recorded on a refusal");
    assert.equal(baselineAudits(db).length, 1);
  } finally {
    await close();
  }
});

test("review filter: pending lists failed results' actual rows with a path and no acceptance; accepted the accepted ones; anything else is invalid", async () => {
  const { db, project, close } = await setup();
  try {
    const failed = finishedRun(db, project.id, "2026-11-01T00:00:00.000Z");
    const flaky = finishedRun(db, project.id, "2026-11-02T00:00:00.000Z", "flaky");
    const passed = finishedRun(db, project.id, "2026-11-03T00:00:00.000Z", "passed");
    const queued = createRun(db, { projectId: project.id, suiteId: null, label: "Q", createdAt: "2026-11-04T00:00:00.000Z" });
    saveResults(db, queued.id, [{ ...result, status: "failed", retries: 0, flaky: false }]);
    const wanted = group(db, project.id, failed.id, HASH.one);
    group(db, project.id, failed.id, HASH.two, 2, null);
    group(db, project.id, flaky.id, HASH.two);
    group(db, project.id, passed.id, HASH.two);
    group(db, project.id, queued.id, HASH.two);
    const otherProject = createProject(db, { name: "Other" });
    const elsewhere = finishedRun(db, otherProject.id, "2026-11-01T00:00:00.000Z");
    group(db, otherProject.id, elsewhere.id, HASH.two);

    assert.deepEqual(pending(db, project.id), [wanted.id]);
    assert.deepEqual(listProjectArtifacts(db, project.id, { review: "accepted" }).items, []);
    assert.equal(listProjectArtifacts(db, project.id, { review: "pending", kind: "screenshot" }).total, 0, "other filters still combine");
    withActor(LEAD, () => acceptBaselines(db, failed.id, [wanted.id]));
    assert.deepEqual(pending(db, project.id), []);
    const accepted = listProjectArtifacts(db, project.id, { review: "accepted" });
    assert.deepEqual(accepted.items.map((item) => [item.id, item.baselinePath, item.baselineAccepted?.by]), [[wanted.id, PATH, "Lena Lead"]]);
    assert.equal(pending(db, otherProject.id).length, 1, "another project's image is not superseded");
    for (const review of ["x", "", "PENDING"]) assert.throws(() => listProjectArtifacts(db, project.id, { review }), refused("review", "invalid"), review);
  } finally {
    await close();
  }
});

test("query plan: the stale check and the pending queue (its count and its page) find a path's accepted images through artifacts_baseline, not a walk of the project", async () => {
  const { db, project, close } = await setup();
  try {
    const run = finishedRun(db, project.id, "2026-11-01T00:00:00.000Z");
    const actual = group(db, project.id, run.id, HASH.one);
    // Record the SQL the functions really prepare, then read each plan.
    const shipped: string[] = [];
    const prepare = db.prepare.bind(db);
    Object.assign(db, { prepare: (sql: string) => (shipped.push(sql), prepare(sql)) });
    try {
      listProjectArtifacts(db, project.id, { review: "pending" });
      acceptBaselines(db, run.id, [actual.id]);
    } finally {
      Reflect.deleteProperty(db, "prepare");
    }
    const lookups = shipped.filter((sql) => sql.includes("artifacts b"));
    assert.equal(lookups.length, 3, "the pending count, the pending page and the stale check");
    for (const sql of lookups) {
      const steps = (db.prepare("EXPLAIN QUERY PLAN " + sql).all() as Array<{ detail: string }>).map((row) => row.detail);
      assert.ok(steps.includes("SEARCH b USING INDEX artifacts_baseline (project_id=? AND baseline_path=?)"), steps.join(" | "));
      assert.ok(!steps.some((step) => /^(SCAN|SEARCH) b\b/.test(step) && !step.includes("artifacts_baseline")), steps.join(" | "));
    }
  } finally {
    await close();
  }
});

test("the local tester without a name is recorded as an empty name", async () => {
  const { db, project, close } = await setup();
  try {
    const run = finishedRun(db, project.id, "2026-11-01T00:00:00.000Z");
    const actual = group(db, project.id, run.id, HASH.one);
    const [row] = withActor({ kind: "local", id: null, name: "" }, () => acceptBaselines(db, run.id, [actual.id]));
    assert.equal(row!.baselineAccepted?.by, "");
    assert.equal(baselineAudits(db)[0]!.actor?.kind, "local");
  } finally {
    await close();
  }
});

test("fix round: the stale and queue rules are per repository: another repository's accepted image for the same path blocks nothing; the same repository's still does", async () => {
  const { db, project, close } = await setup();
  try {
    const suiteIn = (repositoryName: string, name = repositoryName) => {
      const repository = createRepository(db, project.id, { name: repositoryName, location: join(tmpdir(), "tb-repo-" + repositoryName) });
      return createSuite(db, project.id, { name, kind: "playwright", repositoryId: repository.id });
    };
    const runIn = (suiteId: string, createdAt: string) => {
      const run = createRun(db, { projectId: project.id, suiteId, label: "R " + createdAt, createdAt });
      saveResults(db, run.id, [{ ...result, status: "failed", retries: 0, flaky: false }]);
      updateRunStatus(db, run.id, "failed");
      return run;
    };
    const [web, api] = [suiteIn("web"), suiteIn("api")];
    // One path in two repositories: the newer run's image is accepted in `web`, the older run belongs to `api`.
    const olderApi = runIn(api.id, "2026-11-01T00:00:00.000Z");
    const newerWeb = runIn(web.id, "2026-11-02T00:00:00.000Z");
    const [apiImage, webImage] = [group(db, project.id, olderApi.id, HASH.one), group(db, project.id, newerWeb.id, HASH.two)];
    acceptBaselines(db, newerWeb.id, [webImage.id]);
    assert.deepEqual(pending(db, project.id), [apiImage.id], "the other repository's image is still to review");
    assert.ok(acceptBaselines(db, olderApi.id, [apiImage.id])[0]!.baselineAccepted, "and it can be accepted");
    assert.equal(baselineAudits(db).length, 2);
    // The same repository (a second suite of `web`) is still ordered by run time.
    const second = createSuite(db, project.id, { name: "web 2", kind: "playwright", repositoryId: web.repositoryId });
    const olderWeb = runIn(second.id, "2026-10-01T00:00:00.000Z");
    const staleImage = group(db, project.id, olderWeb.id, HASH.three);
    assert.deepEqual(pending(db, project.id), [], "superseded by the newer image accepted in the same repository");
    assert.throws(() => acceptBaselines(db, olderWeb.id, [staleImage.id]), refused("artifactIds", "baseline-changed"));
  } finally {
    await close();
  }
});
