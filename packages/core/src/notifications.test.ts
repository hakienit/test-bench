import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  connectShareFolder,
  createCase,
  createJob,
  createProject,
  createRepository,
  createRun,
  deleteProject,
  enableNotifications,
  getMeta,
  ingestResults,
  insertRepositoryClone,
  joinShareFolder,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  NOTIFICATION_KINDS,
  type NewResult,
  notificationSettings,
  notificationsChanged,
  NotFoundError,
  notifyRun,
  notifyShare,
  openDb,
  prepareDataDir,
  resolveShare,
  saveResults,
  setNotificationSettings,
  setTesterName,
  syncCase,
  syncProject,
  unreadCount,
  updateCase,
  updateJob,
  updateRepositoryClone,
  updateRunStatus,
  type Db,
} from "./index.ts";

// TB-046 (ADR 0023): the end hooks, the stored list, mute, retention and the rule that a notice never breaks the end write.

async function setup(enable = true) {
  const base = await mkdtemp(join(tmpdir(), "tb-notifications-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  const project = createProject(db, { name: "Shop" });
  const calls: Array<{ id: number; kind: string; link: string | null } | null> = [];
  if (enable) enableNotifications(db, { changed: (created) => calls.push(created) });
  const run = (label = "Nightly") => createRun(db, { projectId: project.id, suiteId: null, label, status: "running" }).id;
  return { base, db, project, calls, run, close: () => (db.close(), rm(base, { recursive: true, force: true })) };
}

const texts = (db: Db) => listNotifications(db).items.map((item) => item.text);
const kinds = (db: Db) => listNotifications(db).items.map((item) => item.kind);
const total = (db: Db) => (db.prepare("SELECT count(*) AS n FROM notifications").get() as { n: number }).n;
const failedResult = (title: string): NewResult => ({ caseId: "c-" + title, title, file: "a.spec.ts", status: "failed", durationMs: 1, retries: 0, flaky: false, errorCode: null, message: "boom" });

/** Seeds `count` plain rows directly; their ids rise from 1. */
function seed(db: Db, projectId: string, count: number, createdAt = new Date().toISOString()) {
  const insert = db.prepare("INSERT INTO notifications (kind, project_id, object_type, object_id, event_key, text, created_at) VALUES ('run.passed', ?, 'project', ?, ?, ?, ?)");
  for (let n = 1; n <= count; n++) insert.run(projectId, projectId, "seed:" + n + ":" + createdAt, "Seed " + n, createdAt);
}

test("runs: passed, failed with the count and error with its code give one notice each, with a link to the run", async () => {
  const t = await setup();
  try {
    const passed = t.run("Smoke");
    updateRunStatus(t.db, passed, "passed");
    const failed = t.run("Regression");
    saveResults(t.db, failed, [failedResult("a"), failedResult("b"), failedResult("c")]);
    updateRunStatus(t.db, failed, "failed");
    const error = t.run("Checkout");
    updateRunStatus(t.db, error, "error", "secret-missing");
    const items = listNotifications(t.db).items;
    assert.deepEqual(items.map((item) => [item.kind, item.text, item.link, item.projectName, item.read]), [
      ["run.error", "Checkout stopped: secret-missing", "runs/" + error, "Shop", false],
      ["run.failed", "Regression: 3 failed", "runs/" + failed, "Shop", false],
      ["run.passed", "Smoke passed", "runs/" + passed, "Shop", false],
    ]);
    assert.deepEqual(t.calls.map((call) => call?.kind), ["run.passed", "run.failed", "run.error"]);
    assert.deepEqual(t.calls[0], { id: items[2]!.id, kind: "run.passed", link: "runs/" + passed });
  } finally {
    await t.close();
  }
});

test("runs: cancelled, queued and running write nothing; the same end twice gives one row and one call", async () => {
  const t = await setup();
  try {
    const id = t.run();
    updateRunStatus(t.db, id, "running");
    updateRunStatus(t.db, id, "cancelled", "cancelled");
    assert.equal(total(t.db), 0);
    const other = t.run();
    updateRunStatus(t.db, other, "passed");
    updateRunStatus(t.db, other, "passed");
    notifyRun(t.db, other);
    assert.equal(total(t.db), 1);
    assert.equal(t.calls.length, 1);
  } finally {
    await t.close();
  }
});

test("codes: a valid code is kept; one with a space or over 40 characters is left out of the text", async () => {
  const t = await setup();
  try {
    for (const [code, expected] of [
      ["secret-missing", "R stopped: secret-missing"],
      ["has a space", "R stopped with an error"],
      ["a".repeat(40), "R stopped: " + "a".repeat(40)],
      ["a".repeat(41), "R stopped with an error"],
      ["Upper", "R stopped with an error"],
      [null, "R stopped with an error"],
    ] as const) {
      updateRunStatus(t.db, t.run("R"), "error", code);
      assert.equal(listNotifications(t.db).items[0]!.text, expected, String(code));
    }
  } finally {
    await t.close();
  }
});

test("text is cut to 300 characters", async () => {
  const t = await setup();
  try {
    const id = t.run("x".repeat(500));
    updateRunStatus(t.db, id, "passed");
    assert.equal(listNotifications(t.db).items[0]!.text.length, 300);
  } finally {
    await t.close();
  }
});

test("a handle that was never enabled writes nothing and calls nothing; enabling turns it on", async () => {
  const t = await setup(false);
  try {
    updateRunStatus(t.db, t.run(), "failed");
    notifyShare(t.db, t.project.id, 2, new Date().toISOString());
    notificationsChanged(t.db);
    assert.equal(total(t.db), 0);
    enableNotifications(t.db, { changed: (created) => t.calls.push(created) });
    updateRunStatus(t.db, t.run(), "failed");
    assert.equal(total(t.db), 1);
    assert.equal(t.calls.length, 1);
  } finally {
    await t.close();
  }
});

test("a throwing changed and a missing notifications table do not escape the end write", async () => {
  const t = await setup(false);
  try {
    enableNotifications(t.db, {
      changed: () => {
        throw new Error("hook failed");
      },
    });
    const id = t.run();
    assert.doesNotThrow(() => updateRunStatus(t.db, id, "passed"));
    assert.equal(total(t.db), 1, "the row stays; only the hook failed");
    assert.equal((t.db.prepare("SELECT status FROM runs WHERE id = ?").get(id) as { status: string }).status, "passed");
    assert.doesNotThrow(() => notificationsChanged(t.db));

    t.db.exec("DROP TABLE notifications");
    const other = t.run();
    assert.doesNotThrow(() => updateRunStatus(t.db, other, "failed"));
    assert.equal((t.db.prepare("SELECT status FROM runs WHERE id = ?").get(other) as { status: string }).status, "failed");
  } finally {
    await t.close();
  }
});

test("mute: a muted kind stores nothing and calls nothing, the others still work; unmuting restores it", async () => {
  const t = await setup();
  try {
    assert.deepEqual(setNotificationSettings(t.db, { kinds: { "run.failed": false } }).kinds["run.failed"], false);
    assert.deepEqual(t.calls, [null], "the settings change called the hook");
    updateRunStatus(t.db, t.run(), "failed");
    assert.equal(total(t.db), 0);
    assert.deepEqual(t.calls, [null], "the muted end called nothing");
    updateRunStatus(t.db, t.run(), "passed");
    assert.deepEqual(kinds(t.db), ["run.passed"]);
    setNotificationSettings(t.db, { kinds: { "run.failed": true } });
    updateRunStatus(t.db, t.run(), "failed");
    assert.deepEqual(kinds(t.db), ["run.failed", "run.passed"]);
  } finally {
    await t.close();
  }
});

test("settings: all kinds on by default, a partial body keeps the others, an unknown entry in storage is ignored", async () => {
  const t = await setup();
  try {
    assert.deepEqual(Object.keys(notificationSettings(t.db).kinds), [...NOTIFICATION_KINDS]);
    assert.ok(Object.values(notificationSettings(t.db).kinds).every((on) => on));
    setNotificationSettings(t.db, { kinds: { "ai.failed": false } });
    setNotificationSettings(t.db, { kinds: { "share.conflict": false } });
    const kindsNow = notificationSettings(t.db).kinds;
    assert.deepEqual(NOTIFICATION_KINDS.filter((kind) => !kindsNow[kind]), ["ai.failed", "share.conflict"]);
    t.db.prepare("UPDATE meta SET value = ? WHERE key = 'notifications.muted'").run(JSON.stringify(["ai.failed", "run.nope", 7]));
    assert.deepEqual(NOTIFICATION_KINDS.filter((kind) => !notificationSettings(t.db).kinds[kind]), ["ai.failed"]);
    t.db.prepare("UPDATE meta SET value = 'not json' WHERE key = 'notifications.muted'").run();
    assert.ok(Object.values(notificationSettings(t.db).kinds).every((on) => on), "a damaged value reads as nothing muted");
  } finally {
    await t.close();
  }
});

test("settings: unknown-kind and invalid store nothing, not even the valid part of the body", async () => {
  const t = await setup();
  try {
    setNotificationSettings(t.db, { kinds: { "run.passed": false } });
    const before = getMeta(t.db, "notifications.muted");
    const calls = t.calls.length;
    const refused = (input: unknown): [string, string] => {
      try {
        setNotificationSettings(t.db, input);
      } catch (error) {
        const { field, code } = error as { field: string; code: string };
        return [field, code];
      }
      assert.fail("accepted");
    };
    assert.deepEqual(refused({ kinds: { "run.nope": false } }), ["kinds", "unknown-kind"]);
    assert.deepEqual(refused({ kinds: { "run.failed": false, "run.nope": false } }), ["kinds", "unknown-kind"]);
    assert.deepEqual(refused(JSON.parse('{ "kinds": { "__proto__": false } }')), ["kinds", "unknown-kind"]);
    for (const input of [undefined, null, "x", {}, { kinds: null }, { kinds: [] }, { kinds: "run.failed" }, { kinds: { "run.failed": "no" } }, { kinds: { "run.failed": false, "run.passed": 1 } }])
      assert.deepEqual(refused(input), ["kinds", "invalid"], JSON.stringify(input));
    assert.equal(getMeta(t.db, "notifications.muted"), before);
    assert.equal(t.calls.length, calls, "no hook call for a refused change");
  } finally {
    await t.close();
  }
});

test("desktop (TB-047): on by default, off only when stored as false, stored alone or with kinds, followed by the hook", async () => {
  const t = await setup();
  try {
    assert.equal(notificationSettings(t.db).desktop, true);
    assert.equal(setNotificationSettings(t.db, { desktop: false }).desktop, false);
    assert.equal(getMeta(t.db, "notifications.desktop"), "false");
    assert.deepEqual(t.calls, [null], "the change called the hook");
    assert.ok(Object.values(notificationSettings(t.db).kinds).every((on) => on), "kinds untouched by a desktop-only body");
    const both = setNotificationSettings(t.db, { desktop: true, kinds: { "ai.failed": false } });
    assert.deepEqual([both.desktop, both.kinds["ai.failed"]], [true, false]);
    setNotificationSettings(t.db, { kinds: { "ai.failed": true } });
    assert.equal(notificationSettings(t.db).desktop, true, "a kinds-only body keeps desktop");
    t.db.prepare("UPDATE meta SET value = 'garbage' WHERE key = 'notifications.desktop'").run();
    assert.equal(notificationSettings(t.db).desktop, true, "any value but false reads as on");
  } finally {
    await t.close();
  }
});

test("desktop (TB-047): a non-boolean desktop is invalid and stores nothing, not even the valid kinds beside it", async () => {
  const t = await setup();
  try {
    setNotificationSettings(t.db, { desktop: false });
    const calls = t.calls.length;
    for (const desktop of [null, "false", 0, 1, [], {}]) {
      assert.throws(() => setNotificationSettings(t.db, { desktop }), { field: "desktop", code: "invalid" }, JSON.stringify(desktop));
      assert.throws(() => setNotificationSettings(t.db, { kinds: { "run.failed": false }, desktop }), { field: "desktop", code: "invalid" });
    }
    assert.equal(notificationSettings(t.db).desktop, false);
    assert.equal(notificationSettings(t.db).kinds["run.failed"], true);
    assert.equal(t.calls.length, calls, "no hook call for a refused change");
  } finally {
    await t.close();
  }
});

test("retention: 200 rows stay (never 201) and the oldest goes; a row older than 30 days goes on the next insert", async () => {
  const t = await setup();
  try {
    seed(t.db, t.project.id, 200);
    assert.equal(total(t.db), 200);
    updateRunStatus(t.db, t.run("Newest"), "passed");
    assert.equal(total(t.db), 200);
    const ids = (t.db.prepare("SELECT id FROM notifications ORDER BY id").all() as Array<{ id: number }>).map((row) => row.id);
    assert.equal(ids[0], 2, "the oldest is gone");
    assert.equal(ids[199], 201);
    assert.equal(texts(t.db)[0], "Newest passed");

    t.db.exec("DELETE FROM notifications");
    seed(t.db, t.project.id, 1, new Date(Date.now() - 31 * 86_400_000).toISOString());
    seed(t.db, t.project.id, 1, new Date(Date.now() - 29 * 86_400_000).toISOString());
    assert.equal(total(t.db), 2);
    updateRunStatus(t.db, t.run(), "passed");
    assert.equal(total(t.db), 2, "the 31 day old row went, the 29 day old stayed");
    assert.equal((t.db.prepare("SELECT count(*) AS n FROM notifications WHERE created_at < ?").get(new Date(Date.now() - 30 * 86_400_000).toISOString()) as { n: number }).n, 0);
  } finally {
    await t.close();
  }
});

test("ids keep rising after deletes, so a client's highest id stays valid", async () => {
  const t = await setup();
  try {
    updateRunStatus(t.db, t.run(), "passed");
    const first = listNotifications(t.db).items[0]!.id;
    t.db.exec("DELETE FROM notifications");
    updateRunStatus(t.db, t.run(), "passed");
    assert.ok(listNotifications(t.db).items[0]!.id > first);
  } finally {
    await t.close();
  }
});

test("list: newest first and at most 50; with after, only newer ones, oldest first and at most 50", async () => {
  const t = await setup();
  try {
    seed(t.db, t.project.id, 60);
    const all = listNotifications(t.db);
    assert.equal(all.items.length, 50);
    assert.deepEqual([all.items[0]!.id, all.items[49]!.id], [60, 11]);
    assert.equal(all.unread, 60, "the count covers rows beyond the 50 shown");
    const newer = listNotifications(t.db, { after: 5 }).items.map((item) => item.id);
    assert.equal(newer.length, 50);
    assert.deepEqual([newer[0], newer[49]], [6, 55]);
    assert.deepEqual(listNotifications(t.db, { after: 58 }).items.map((item) => item.id), [59, 60]);
    assert.deepEqual(listNotifications(t.db, { after: 60 }).items, []);
  } finally {
    await t.close();
  }
});

test("read: one, again (same answer), unknown id, all; each read calls the hook", async () => {
  const t = await setup();
  try {
    for (let n = 0; n < 3; n++) updateRunStatus(t.db, t.run("R" + n), "passed");
    const [newest, middle] = listNotifications(t.db).items;
    t.calls.length = 0;
    assert.equal(markNotificationRead(t.db, newest!.id), 2);
    assert.equal(markNotificationRead(t.db, newest!.id), 2, "again: no error, same answer");
    assert.throws(() => markNotificationRead(t.db, 9999), (error: unknown) => error instanceof NotFoundError && error.message === "notification");
    assert.deepEqual(t.calls, [null, null]);
    assert.deepEqual(listNotifications(t.db).items.map((item) => item.read), [true, false, false]);
    assert.equal(listNotifications(t.db).unread, 2);
    assert.equal(middle!.read, false);
    assert.equal(markAllNotificationsRead(t.db), 0);
    assert.equal(unreadCount(t.db), 0);
    assert.ok(listNotifications(t.db).items.every((item) => item.read));
  } finally {
    await t.close();
  }
});

test("links: null when the run, job or repository is gone; a deleted project removes its rows and calls the hook", async () => {
  const t = await setup();
  try {
    const run = t.run();
    updateRunStatus(t.db, run, "passed");
    const repository = createRepository(t.db, t.project.id, { name: "web", location: "/home/t/web" });
    insertRepositoryClone(t.db, repository.id, { url: "git@host:org/web.git", branch: null });
    updateRepositoryClone(t.db, repository.id, { state: "cloned", reason: null });
    const job = createJob(t.db, { projectId: t.project.id, scenario: "triage-failures", title: "Triage", provider: "p", agent: "a", input: {} });
    updateJob(t.db, job.id, { status: "review" });
    const links = () => Object.fromEntries(listNotifications(t.db).items.map((item) => [item.kind, item.link]));
    assert.deepEqual(links(), {
      "run.passed": "runs/" + run,
      "repository.cloned": "projects/" + t.project.id + "?tab=repositories",
      "ai.review": "ai/jobs/" + job.id,
    });
    t.db.prepare("DELETE FROM runs WHERE id = ?").run(run);
    t.db.prepare("DELETE FROM agent_jobs WHERE id = ?").run(job.id);
    assert.deepEqual(links(), { "run.passed": null, "repository.cloned": "projects/" + t.project.id + "?tab=repositories", "ai.review": null });
    t.db.prepare("DELETE FROM repositories WHERE id = ?").run(repository.id);
    assert.equal(links()["repository.cloned"], null);
    assert.equal(total(t.db), 3, "deleting the objects keeps the notices");

    t.calls.length = 0;
    deleteProject(t.db, t.project.id);
    assert.equal(total(t.db), 0);
    assert.deepEqual(t.calls, [null]);
  } finally {
    await t.close();
  }
});

test("clones: cloned, failed and update-failed notify with a name and a code only; the rest and every interrupted end do not", async () => {
  const t = await setup();
  try {
    const repository = createRepository(t.db, t.project.id, { name: "web", location: "/home/t/web" });
    insertRepositoryClone(t.db, repository.id, { url: "ssh://git@secret.example/org/web.git", branch: null });
    const end = (patch: Parameters<typeof updateRepositoryClone>[2]) => updateRepositoryClone(t.db, repository.id, patch);
    end({ state: "cloning" });
    end({ state: "cancelled", reason: null });
    end({ state: "up-to-date", reason: null });
    end({ state: "update-skipped", reason: "dirty-tree" });
    end({ state: "failed", reason: "interrupted" });
    end({ state: "update-failed", reason: "interrupted" });
    end({ commit: "abc" });
    assert.equal(total(t.db), 0);

    end({ state: "cloned", reason: null });
    end({ state: "failed", reason: "network-failed" });
    end({ state: "failed", reason: "fatal: could not read from remote" });
    end({ state: "update-failed", reason: "network-failed" });
    end({ state: "update-failed", reason: null });
    assert.deepEqual(kinds(t.db).reverse(), ["repository.cloned", "repository.failed", "repository.failed", "repository.failed", "repository.failed"]);
    assert.deepEqual(texts(t.db).reverse(), [
      "web cloned",
      "web: clone failed (network-failed)",
      "web: clone failed",
      "web: update failed (network-failed)",
      "web: update failed",
    ]);
    for (const text of texts(t.db)) assert.doesNotMatch(text, /git@|ssh:|secret\.example|\/|fatal/);
  } finally {
    await t.close();
  }
});

test("jobs: review and failed notify; a cancelled rework, other statuses and a repeat of the same end do not; a rework back to review is a new end", async () => {
  const t = await setup();
  try {
    const job = createJob(t.db, { projectId: t.project.id, scenario: "triage-failures", title: "Triage", provider: "p", agent: "a", input: {} });
    updateJob(t.db, job.id, { status: "running" });
    updateJob(t.db, job.id, { status: "cancelled", errorCode: "cancelled" });
    assert.equal(total(t.db), 0);
    updateJob(t.db, job.id, { status: "review", errorCode: "cancelled" });
    assert.equal(total(t.db), 0, "a cancelled rework");
    updateJob(t.db, job.id, { status: "review", errorCode: null });
    assert.deepEqual(texts(t.db), ["Triage finished"]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    updateJob(t.db, job.id, { status: "review", errorCode: null });
    assert.equal(total(t.db), 2, "a second end of the same kind is a new notice");
    updateJob(t.db, job.id, { status: "accepted" });
    assert.equal(total(t.db), 2);

    const failed = createJob(t.db, { projectId: t.project.id, scenario: "fix-tests", title: "Fix", provider: "p", agent: "a", input: {} });
    updateJob(t.db, failed.id, { status: "failed", errorCode: "agent-failed" });
    const bare = createJob(t.db, { projectId: t.project.id, scenario: "fix-tests", title: "Fix 2", provider: "p", agent: "a", input: {} });
    updateJob(t.db, bare.id, { status: "failed", errorCode: "not a code!" });
    assert.deepEqual(texts(t.db).slice(0, 2), ["Fix 2 failed", "Fix failed (agent-failed)"]);
    assert.deepEqual(listNotifications(t.db).items[1]!.link, "ai/jobs/" + failed.id);
  } finally {
    await t.close();
  }
});

test("share: a sync that ends with more conflicts than it began with notifies; the same count does not; resolving then a new conflict does", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-notifications-share-"));
  const dbs: Db[] = [];
  try {
    const folder = join(base, "shared");
    await mkdir(folder);
    const aDir = await prepareDataDir(join(base, "a"));
    const a = openDb(aDir);
    dbs.push(a);
    setTesterName(a, "Alice");
    const project = createProject(a, { name: "Team" }).id;
    const one = createCase(a, project, { key: "TC01", title: "Base 1" });
    const two = createCase(a, project, { key: "TC02", title: "Base 2" });
    await connectShareFolder(a, aDir, project, folder);

    const bDir = await prepareDataDir(join(base, "b"));
    const b = openDb(bDir);
    dbs.push(b);
    setTesterName(b, "Bob");
    b.prepare("DELETE FROM projects WHERE id = ?").run(createProject(b, { name: "Team" }).id);
    const joined = (await joinShareFolder(b, bDir, folder)).project.id;
    const calls: unknown[] = [];
    enableNotifications(b, { changed: (created) => calls.push(created) });

    const local = (key: string) => (b.prepare("SELECT id FROM cases WHERE project_id = ? AND key = ?").get(joined, key) as { id: string }).id;
    const clash = async (item: { id: string }, key: string) => {
      updateCase(a, item.id, { title: "Alice " + Math.random() });
      await syncCase(a, item.id);
      updateCase(b, local(key), { title: "Bob " + Math.random() });
      await syncCase(b, local(key));
    };
    const conflicts = () => listNotifications(b).items.filter((item) => item.kind === "share.conflict");

    assert.equal((await syncProject(b, joined)).conflicts, 0);
    assert.equal(total(b), 0, "no conflict: nothing");
    await clash(one, "TC01");
    assert.equal((await syncProject(b, joined)).conflicts, 1);
    assert.deepEqual(conflicts().map((item) => [item.text, item.link]), [["1 conflict in the shared folder", "projects/" + joined + "?tab=share"]]);
    await clash(two, "TC02");
    assert.equal((await syncProject(b, joined)).conflicts, 2);
    assert.equal(conflicts()[0]!.text, "2 conflicts in the shared folder");
    assert.equal(conflicts().length, 2);
    const before = calls.length;
    assert.equal((await syncProject(b, joined)).conflicts, 2);
    assert.equal(conflicts().length, 2, "2 -> 2: no new notice");
    assert.equal(calls.length, before);

    // The stored count is not the baseline: a resolve changes rows without a sync, and the next sync starts from the rows.
    await resolveShare(b, joined, { shareId: one.id, choice: "theirs" });
    assert.equal((await syncProject(b, joined)).conflicts, 1);
    assert.equal(conflicts().length, 2, "2 -> 1: nothing");
    await clash(one, "TC01");
    assert.equal((await syncProject(b, joined)).conflicts, 2);
    assert.equal(conflicts().length, 3, "1 -> 2: one notice");
    assert.equal(conflicts()[0]!.text, "2 conflicts in the shared folder");
  } finally {
    for (const db of dbs) db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("share: the tester-name refusal never notifies", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-notifications-share-"));
  let db: Db | undefined;
  try {
    const dir = await prepareDataDir(join(base, "a"));
    db = openDb(dir);
    setTesterName(db, "Alice");
    const project = createProject(db, { name: "Team" }).id;
    const folder = join(base, "shared");
    await mkdir(folder);
    await connectShareFolder(db, dir, project, folder);
    enableNotifications(db);
    db.prepare("DELETE FROM meta WHERE key = 'tester_name'").run();
    db.prepare("INSERT INTO share_state (project_id, kind, share_id, state) VALUES (?, 'case', 'x', 'conflict')").run(project);
    await assert.rejects(syncProject(db, project));
    assert.equal(total(db), 0);
  } finally {
    db?.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("clones: the same failure as the repository's newest notice adds nothing; another end, or a notice after it, does", async () => {
  const t = await setup();
  try {
    const repository = createRepository(t.db, t.project.id, { name: "web", location: "/home/t/web" });
    insertRepositoryClone(t.db, repository.id, { url: "git@host:org/web.git", branch: null });
    const end = (patch: Parameters<typeof updateRepositoryClone>[2]) => updateRepositoryClone(t.db, repository.id, patch);
    for (let n = 0; n < 3; n++) end({ state: "update-failed", reason: "network-failed" });
    assert.deepEqual(texts(t.db), ["web: update failed (network-failed)"], "a failure repeated at every run and start is one notice");
    assert.equal(t.calls.length, 1);
    end({ state: "update-failed", reason: "auth-failed" });
    end({ state: "update-failed", reason: "network-failed" });
    assert.equal(total(t.db), 3, "another reason is new; the first reason again is new once the newest differs");
    end({ state: "cloned", reason: null });
    end({ state: "update-failed", reason: "network-failed" });
    assert.equal(total(t.db), 5);
    const other = createRepository(t.db, t.project.id, { name: "api", location: "/home/t/api" });
    insertRepositoryClone(t.db, other.id, { url: "git@host:org/api.git", branch: null });
    updateRepositoryClone(t.db, other.id, { state: "update-failed", reason: "network-failed" });
    assert.equal(total(t.db), 6, "another repository has its own newest notice");
  } finally {
    await t.close();
  }
});

test("a lost notice leaves one line with a code and no value on stderr", async () => {
  const t = await setup(false);
  const write = process.stderr.write;
  const lines: string[] = [];
  try {
    enableNotifications(t.db, {
      changed: () => {
        throw new Error("secret detail /home/t/x");
      },
    });
    process.stderr.write = ((chunk: string) => (lines.push(String(chunk)), true)) as typeof process.stderr.write;
    updateRunStatus(t.db, t.run(), "passed");
  } finally {
    process.stderr.write = write;
    await t.close();
  }
  assert.deepEqual(lines, ["notifications: write-failed\n"]);
});

test("ingestResults: a failing notice (hook throws, or the table is gone) still commits the run and its results as failed", async () => {
  const t = await setup(false);
  try {
    enableNotifications(t.db, {
      changed: () => {
        throw new Error("hook failed");
      },
    });
    const silence = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      const upload = (label: string) => ingestResults(t.db, t.project.id, { label, results: [failedResult("a")] });
      const hooked = upload("Hook");
      t.db.exec("DROP TABLE notifications");
      const dropped = upload("Dropped");
      for (const run of [hooked, dropped]) {
        const stored = t.db.prepare("SELECT status, failed, total FROM runs WHERE id = ?").get(run.id) as { status: string; failed: number; total: number };
        assert.deepEqual({ ...stored }, { status: "failed", failed: 1, total: 1 }, run.label);
        assert.equal((t.db.prepare("SELECT count(*) AS n FROM results WHERE run_id = ?").get(run.id) as { n: number }).n, 1, run.label);
      }
    } finally {
      process.stderr.write = silence;
    }
  } finally {
    await t.close();
  }
});
