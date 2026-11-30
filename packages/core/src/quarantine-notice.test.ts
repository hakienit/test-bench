import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createProject,
  enableNotifications,
  listNotifications,
  markAllNotificationsRead,
  notifyQuarantineExpiring,
  notifyShare,
  openDb,
  prepareDataDir,
  setNotificationSettings,
  setQuarantine,
  unreadCount,
  type Db,
} from "./index.ts";

// TB-083b: one notice per quarantine entry and expiry inside 3 days; the rule is read from the rows at each check.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const EXPIRES = Date.parse("2030-01-10T23:30:00.000Z");

async function setup(enable = true) {
  const base = await mkdtemp(join(tmpdir(), "tb-quarantine-notice-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  const project = createProject(db, { name: "Shop" });
  const calls: Array<{ id: number; kind: string; link: string | null } | null> = [];
  if (enable) enableNotifications(db, { changed: (created) => calls.push(created) });
  /** An entry by SQL, so its length and expiry are exact. */
  const entry = (caseKey: string, days: number, expiresAt = EXPIRES) =>
    db
      .prepare("INSERT INTO quarantine (project_id, case_key, reason, owner, expires_at, created_at) VALUES (?, ?, 'flaky', 'ike', ?, ?)")
      .run(project.id, caseKey, new Date(expiresAt).toISOString(), new Date(expiresAt - days * DAY).toISOString());
  const check = (now: number, zone = "UTC") => notifyQuarantineExpiring(db, new Date(now), zone);
  const rows = () => listNotifications(db).items.filter((item) => item.kind === "quarantine.expiring");
  return { base, db, project, calls, entry, check, rows, close: () => (db.close(), rm(base, { recursive: true, force: true })) };
}

test("window: 2 d 23 h and exactly 3 d inside, 3 d 1 h and expired outside", async () => {
  const t = await setup();
  try {
    t.entry("a", 10);
    t.check(EXPIRES - (3 * DAY + HOUR));
    assert.equal(t.rows().length, 0);
    t.check(EXPIRES + 1);
    assert.equal(t.rows().length, 0);
    t.check(EXPIRES);
    assert.equal(t.rows().length, 0, "expires_at must be after now");
    t.check(EXPIRES - 3 * DAY);
    assert.equal(t.rows().length, 1);
  } finally {
    await t.close();
  }
});

test("window: 2 d 23 h gives the notice with its text and link", async () => {
  const t = await setup();
  try {
    t.entry("login", 10);
    t.check(EXPIRES - (2 * DAY + 23 * HOUR));
    const row = t.rows()[0]!;
    assert.equal(row.text, "login: quarantine ends on 2030-01-10");
    assert.equal(row.link, "projects/" + t.project.id + "?tab=integrations");
    assert.equal(row.projectId, t.project.id);
    assert.deepEqual(t.calls.map((call) => call?.kind), ["quarantine.expiring"]);
  } finally {
    await t.close();
  }
});

test("the date is the local one of the given zone", async () => {
  const t = await setup();
  try {
    t.entry("login", 10);
    t.check(EXPIRES - DAY, "Europe/Berlin");
    assert.equal(t.rows()[0]?.text, "login: quarantine ends on 2030-01-11");
  } finally {
    await t.close();
  }
});

test("an entry set for 3 days or fewer never gets a notice; 4 days does", async () => {
  const t = await setup();
  try {
    t.entry("three", 3);
    t.entry("one", 1);
    for (const at of [EXPIRES - 3 * DAY, EXPIRES - DAY, EXPIRES - HOUR]) t.check(at);
    assert.equal(t.rows().length, 0);
    t.entry("four", 4);
    t.check(EXPIRES - DAY);
    assert.deepEqual(t.rows().map((row) => row.text.split(":")[0]), ["four"]);
  } finally {
    await t.close();
  }
});

test("a second check writes nothing and does not call changed", async () => {
  const t = await setup();
  try {
    t.entry("a", 10);
    t.check(EXPIRES - DAY);
    t.check(EXPIRES - DAY + HOUR);
    assert.equal(t.rows().length, 1);
    assert.equal(t.calls.length, 1);
  } finally {
    await t.close();
  }
});

test("a renewal is read at its own length and notifies again at its new expiry", async () => {
  const t = await setup();
  try {
    setQuarantine(t.db, t.project.id, { caseKey: "login", reason: "flaky", owner: "ike", days: 10 });
    const first = Date.parse((t.db.prepare("SELECT expires_at FROM quarantine").get() as { expires_at: string }).expires_at);
    t.check(first - 2 * DAY);
    assert.equal(t.rows().length, 1);
    const renewed = setQuarantine(t.db, t.project.id, { caseKey: "login", reason: "flaky", owner: "ike", days: 30 });
    const second = Date.parse(renewed.expiresAt);
    t.check(first - 2 * DAY);
    assert.equal(t.rows().length, 1, "the old instant is now far from the new expiry");
    t.check(second - 2 * DAY);
    assert.equal(t.rows().length, 2);
    t.check(second - 2 * DAY);
    assert.equal(t.rows().length, 2);
  } finally {
    await t.close();
  }
});

test("setQuarantine sets createdAt again on a renewal", async () => {
  const t = await setup();
  try {
    const input = { caseKey: "login", reason: "flaky", owner: "ike" };
    const first = setQuarantine(t.db, t.project.id, { ...input, days: 5 });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = setQuarantine(t.db, t.project.id, { ...input, days: 20 });
    assert.ok(second.createdAt > first.createdAt);
    assert.equal(Date.parse(second.expiresAt) - Date.parse(second.createdAt), 20 * DAY);
  } finally {
    await t.close();
  }
});

test("a muted kind stores nothing and leaves the other kinds alone; on again, the next check writes it", async () => {
  const t = await setup();
  try {
    setNotificationSettings(t.db, { kinds: { "quarantine.expiring": false } });
    t.entry("a", 10);
    t.check(EXPIRES - DAY);
    notifyShare(t.db, t.project.id, 2, "2030-01-01T00:00:00.000Z");
    assert.equal(t.rows().length, 0);
    assert.equal(listNotifications(t.db).items.length, 1);
    setNotificationSettings(t.db, { kinds: { "quarantine.expiring": true } });
    t.check(EXPIRES - DAY);
    assert.equal(t.rows().length, 1);
  } finally {
    await t.close();
  }
});

/** `count` plain rows, ids rising, all created `ago` ms before the real now: the table is at its 200-row cap when count is 200. */
function fill(db: Db, projectId: string, count: number, ago: number) {
  const insert = db.prepare("INSERT INTO notifications (kind, project_id, object_type, object_id, event_key, text, created_at) VALUES ('run.passed', ?, 'project', ?, ?, 'Seed', ?)");
  for (let n = 1; n <= count; n++) insert.run(projectId, projectId, "seed:" + n, new Date(Date.now() - ago).toISOString());
}

test("a full table: entries whose notice was pruned do not come back, and mark-all-read stays read", async () => {
  const t = await setup();
  try {
    const expires = Date.now() + DAY;
    for (let n = 0; n < 5; n++) t.entry("old" + n, 10, expires);
    fill(t.db, t.project.id, 200, HOUR);
    for (let n = 0; n < 3; n++) t.check(Date.now());
    assert.equal(t.rows().length, 0);
    assert.equal(t.calls.length, 0);
    markAllNotificationsRead(t.db);
    t.check(Date.now());
    assert.equal(unreadCount(t.db), 0);
    // An entry whose window opened after the oldest row survives is new and still gets its notice.
    t.entry("fresh", 10, Date.now() + 3 * DAY - HOUR / 2);
    t.check(Date.now());
    assert.deepEqual(t.rows().map((row) => row.text.split(":")[0]), ["fresh"]);
  } finally {
    await t.close();
  }
});

test("250 entries inside the window do not loop: later checks add no unread row", async () => {
  const t = await setup();
  try {
    const expires = Date.now() + DAY;
    for (let n = 0; n < 250; n++) t.entry("case-" + n, 10, expires);
    t.check(Date.now());
    const last = () => (t.db.prepare("SELECT max(id) AS id FROM notifications").get() as { id: number }).id;
    const after = last();
    for (let n = 0; n < 3; n++) t.check(Date.now());
    assert.equal(last(), after);
    assert.equal(unreadCount(t.db), 200);
  } finally {
    await t.close();
  }
});

test("a handle that is not enabled writes nothing", async () => {
  const t = await setup(false);
  try {
    t.entry("a", 10);
    t.check(EXPIRES - DAY);
    assert.equal((t.db.prepare("SELECT count(*) AS n FROM notifications").get() as { n: number }).n, 0);
  } finally {
    await t.close();
  }
});
