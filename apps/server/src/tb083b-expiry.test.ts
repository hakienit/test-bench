// TB-083b (ADR 0065, ADR 0023): the quarantine expiry notice. Criteria numbers are the spec's (23-37; 38-39 are the web unit tests
// and the e2e spec). Time is injected: core calls take `now` and an explicit zone (Europe/Berlin) and the `Scheduler` gets
// `{ now, timeZone }`, so nothing sleeps. `setQuarantine` and the notification table stamp the real clock, so tests that use the
// route derive `now` from the stored `expiresAt` / `createdAt`; the rest seed the quarantine row by SQL with exact times.
// 32 is a real server process (the spawn helper is the one of tb047-ipc.test.ts, which this file does not edit).
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  bootstrapAdmin,
  createProject,
  createRun,
  type Db,
  enableNotifications,
  listNotifications,
  localDate,
  localZone,
  notificationSettings,
  notifyQuarantineExpiring,
  notifyShare,
  openDb,
  prepareDataDir,
  removeQuarantine,
  saveResults,
  setNotificationSettings,
  setQuarantine,
  updateRunStatus,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { Scheduler } from "./scheduler.ts";
import { createBenchServer } from "./server.ts";

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
// A URL, not a path: `--import` reads `D:\...` as a URL scheme on Windows.
const HOOK = new URL("./workspace-resolve.mjs", import.meta.url).href;
const PASSWORD = "temporary password 1";
const TZ = "Europe/Berlin";
const HOUR = 3_600_000;
const DAY = 86_400_000;
// 23:30Z is 00:30 the next day in Berlin (winter, UTC+1): the notice names the LOCAL date, 2030-01-11.
const EXPIRES = Date.parse("2030-01-10T23:30:00.000Z");
const LOCAL_DAY = "2030-01-11";
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

let base = "";
let counter = 0;
const opened: Db[] = [];
const stoppers: Array<() => Promise<void> | void> = [];
const children = new Set<ChildProcess>();

const iso = (ms: number) => new Date(ms).toISOString();

// ---------------------------------------------------------------- a database per test, notifications on or off

interface Bench {
  db: Db;
  project: string;
  /** What the server would push to the shell for each notification created. */
  changes: Array<{ id: number; kind: string; link: string | null } | null>;
  /** An entry by SQL: `days` is its length (expiry minus set time), `expiresAt` its expiry. */
  entry(caseKey: string, days: number, expiresAt?: number, project?: string, who?: { owner?: string; reason?: string }): void;
  check(now: number, zone?: string): void;
  rows(): Row[];
}
type Row = { id: number; kind: string; text: string; project_id: string; object_type: string; object_id: string; event_key: string; read_at: string | null };

async function bench(options: { notify?: boolean } = {}): Promise<Bench> {
  const dir = await prepareDataDir(join(base, "b" + counter++));
  const db = openDb(dir);
  opened.push(db);
  const changes: Bench["changes"] = [];
  if (options.notify !== false) enableNotifications(db, { changed: (created) => changes.push(created) });
  const project = createProject(db, { name: "Shop" }).id;
  return {
    db,
    project,
    changes,
    entry: (caseKey, days, expiresAt = EXPIRES, target = project, who = {}) => {
      db.prepare("INSERT INTO quarantine (project_id, case_key, reason, owner, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
        target,
        caseKey,
        who.reason ?? "flaky",
        who.owner ?? "ike",
        iso(expiresAt),
        iso(expiresAt - days * DAY),
      );
    },
    check: (now, zone = TZ) => notifyQuarantineExpiring(db, new Date(now), zone),
    rows: () => (db.prepare("SELECT id, kind, text, project_id, object_type, object_id, event_key, read_at FROM notifications WHERE kind = 'quarantine.expiring' ORDER BY id").all() as Row[]).map((row) => ({ ...row })),
  };
}

const total = (made: Bench) => (made.db.prepare("SELECT count(*) AS n FROM notifications").get() as { n: number }).n;

// A wait on an observable condition, bounded and naming what it waited for.
async function until<T>(what: string, read: () => T | undefined | Promise<T | undefined>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const found = await read();
    if (found !== undefined) return found;
    if (Date.now() > end) assert.fail(`no ${what} in ${ms} ms`);
    await new Promise((done) => setTimeout(done, 25));
  }
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-083b-"));
});
after(async () => {
  for (const child of children) child.kill("SIGKILL");
  for (const stop of stoppers) await stop();
  for (const db of opened) if (db.isOpen) db.close();
  await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

// ---------------------------------------------------------------- 23: the notice, its text, link and the push

test("AC23: a 10-day entry 2 d 23 h from expiry gives one quarantine.expiring row naming the case key and the local expiry date; changed gets the kind and the link", async () => {
  const made = await bench();
  made.entry("login-flow", 10, EXPIRES, made.project, { owner: "Dana Secret", reason: "flaky because of vendor X" });
  made.check(EXPIRES - (2 * DAY + 23 * HOUR));
  const rows = made.rows();
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0]!.object_type, rows[0]!.object_id, rows[0]!.project_id, rows[0]!.read_at], ["quarantine", "login-flow", made.project, null]);
  assert.equal(rows[0]!.text, "login-flow: quarantine ends on " + LOCAL_DAY, "the case key and the date in the computer's zone, not the UTC date 2030-01-10");
  assert.equal(rows[0]!.event_key, `quarantine:${made.project}:login-flow:${iso(EXPIRES)}`);
  assert.doesNotMatch(rows[0]!.text, /Dana|Secret|vendor|flaky|days?/, "no owner, no reason, no days-left count");
  assert.equal(total(made), 1, "no other kind");
  const link = `projects/${made.project}?tab=integrations`;
  assert.deepEqual(made.changes.map((created) => [created?.kind, created?.link]), [["quarantine.expiring", link]]);
  assert.deepEqual(listNotifications(made.db).items.map((item) => [item.kind, item.link, item.projectName, item.read, item.text]), [["quarantine.expiring", link, "Shop", false, "login-flow: quarantine ends on " + LOCAL_DAY]]);
});

test("AC23: the date follows the zone given: the same expiry in UTC reads the UTC date", async () => {
  const made = await bench();
  made.entry("zone-case", 10);
  made.check(EXPIRES - 2 * DAY, "UTC");
  assert.deepEqual(made.rows().map((row) => row.text), ["zone-case: quarantine ends on 2030-01-10"]);
});

test("AC23: the text is cut at 300 characters by the store, the notice is still written and never repeats", async () => {
  const made = await bench();
  const key = "k".repeat(400); // a key setQuarantine would refuse (60); a row from an old version or an import may carry it
  made.entry(key, 10);
  made.check(EXPIRES - 2 * DAY);
  const rows = made.rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.text.length, 300);
  assert.equal(rows[0]!.text, key.slice(0, 300));
  made.check(EXPIRES - 2 * DAY + HOUR);
  assert.equal(made.rows().length, 1, "the event key holds the whole case key: a second check adds nothing");
  const longest = "j".repeat(60); // the longest key the route accepts: the whole sentence fits
  made.entry(longest, 10);
  made.check(EXPIRES - 2 * DAY);
  assert.equal(made.rows().at(-1)!.text, longest + ": quarantine ends on " + LOCAL_DAY);
});

// ---------------------------------------------------------------- 25, 30: the window edges

test("AC25: 3 d 1 h from expiry gives none; 3 d 1 ms none; exactly 3 d is inside; 2 d 23 h is inside", async () => {
  const made = await bench();
  made.entry("edge", 10);
  made.check(EXPIRES - (3 * DAY + HOUR));
  assert.equal(made.rows().length, 0, "3 d 1 h");
  made.check(EXPIRES - (3 * DAY + 1));
  assert.equal(made.rows().length, 0, "3 d and 1 ms: outside");
  assert.equal(total(made), 0);
  made.check(EXPIRES - 3 * DAY);
  assert.equal(made.rows().length, 1, "exactly 3 d: the boundary is inside");
});

test("AC25: 2 d 23 h from expiry is inside", async () => {
  const made = await bench();
  made.entry("inside", 10);
  made.check(EXPIRES - (3 * DAY - HOUR));
  assert.equal(made.rows().length, 1);
});

test("AC30: an expired entry gives none: 1 ms before the expiry is inside, the expiry instant and later are not", async () => {
  const made = await bench();
  made.entry("gone", 10);
  made.check(EXPIRES);
  made.check(EXPIRES + 1);
  made.check(EXPIRES + HOUR);
  made.check(EXPIRES + 40 * DAY);
  assert.equal(total(made), 0, "expired at or before now: none");
  made.check(EXPIRES - 1);
  assert.equal(made.rows().length, 1, "1 ms left: still active, still inside");
});

test("AC30: a long-expired entry in the table does not stop the live one from being noticed", async () => {
  const made = await bench();
  made.entry("old", 10, EXPIRES - 20 * DAY);
  made.entry("live", 10);
  made.check(EXPIRES - 2 * DAY);
  assert.deepEqual(made.rows().map((row) => row.object_id), ["live"]);
});

// ---------------------------------------------------------------- 26: once per entry and expiry

test("AC26: a second check, and one later inside the window, leave one row and push nothing more; a read row stays read", async () => {
  const made = await bench();
  made.entry("once", 10);
  made.check(EXPIRES - 2 * DAY);
  assert.equal(made.rows().length, 1);
  const id = made.rows()[0]!.id;
  made.db.prepare("UPDATE notifications SET read_at = ? WHERE id = ?").run(iso(EXPIRES - 2 * DAY), id);
  made.check(EXPIRES - 2 * DAY);
  made.check(EXPIRES - 2 * DAY + 30_000);
  made.check(EXPIRES - HOUR);
  assert.deepEqual(made.rows().map((row) => [row.id, row.read_at !== null]), [[id, true]], "still the one row, still read");
  assert.equal(made.changes.length, 1, "changed was called once: a check that finds nothing new writes nothing");
});

test("AC26: the same case key in two projects is two entries and two notices, each with its own project link", async () => {
  const made = await bench();
  const other = createProject(made.db, { name: "Other" }).id;
  made.entry("shared-key", 10);
  made.entry("shared-key", 10, EXPIRES, other);
  made.check(EXPIRES - 2 * DAY);
  made.check(EXPIRES - 2 * DAY);
  assert.deepEqual(made.rows().map((row) => row.project_id).sort(), [made.project, other].sort());
  assert.deepEqual(made.changes.map((created) => created?.link).sort(), [`projects/${made.project}?tab=integrations`, `projects/${other}?tab=integrations`].sort());
});

// ---------------------------------------------------------------- 26: the 200-row cap must not bring a pruned notice back

/** `count` read-or-unread run.passed rows by SQL, the newest 200 being all the store keeps: created from `since` on, one second apart. */
function fill(made: Bench, count: number, since: number) {
  const insert = made.db.prepare("INSERT INTO notifications (kind, project_id, object_type, object_id, event_key, text, created_at) VALUES ('run.passed', ?, 'run', ?, ?, 'Filler passed', ?)");
  made.db.exec("BEGIN");
  for (let index = 0; index < count; index++) insert.run(made.project, "RUN-FILL-" + index, "fill:" + counter + ":" + index, iso(since + index * 1000));
  made.db.exec("COMMIT");
}
const quarantineRows = (made: Bench) => made.rows().length;
const maxId = (made: Bench) => (made.db.prepare("SELECT max(id) AS id FROM notifications").get() as { id: number }).id;

test("AC26 (cap): a full table of 200 notices and entries inside the window whose notices were pruned: repeated checks write no row, and a mark-all-read stays read", async () => {
  const dir = await prepareDataDir(join(base, "cap-full-" + counter++));
  const server = await serve(dir, false);
  const made = server.made;
  const now = Date.now(); // the real clock: the filler rows and the store stamp it
  fill(made, 200, now - HOUR); // newer than the moment the entries' windows opened (now - 1 day)
  for (const key of ["cap-a", "cap-b", "cap-c"]) made.entry(key, 10, now + 2 * DAY);
  const ceiling = maxId(made);
  for (let tick = 0; tick < 3; tick++) made.check(now + tick * 30_000);
  assert.equal(total(made), 200, "the table is still full of the fillers");
  assert.equal(quarantineRows(made), 0, "their notices were pruned long ago: not written again");
  assert.equal(maxId(made), ceiling, "no row written at all");
  assert.deepEqual(made.changes.filter((created) => created !== null), [], "nothing pushed to the shell");

  const read = await server.call("POST", "/notifications/read-all");
  assert.equal(read.status < 300, true, JSON.stringify(read.json));
  for (let tick = 3; tick < 6; tick++) made.check(now + tick * 30_000);
  const list = await server.call("GET", "/notifications");
  assert.equal(list.json.unread, 0, "mark-all-read stays read: no unread notice came back");
  assert.equal(list.json.items.some((item: Json) => item.kind === "quarantine.expiring"), false);
});

test("AC26 (cap): 250 entries inside the window at once: the first check writes up to the cap, every later check writes nothing", async () => {
  const made = await bench();
  const now = Date.now();
  made.db.exec("BEGIN");
  for (let index = 0; index < 250; index++) made.entry("many-" + String(index).padStart(3, "0"), 10, now + 2 * DAY);
  made.db.exec("COMMIT");
  made.check(now);
  assert.equal(total(made), 200, "the store keeps its newest 200: the first check wrote them up to the cap");
  const ceiling = maxId(made);
  const pushed = made.changes.length;
  for (let tick = 1; tick <= 5; tick++) made.check(now + tick * 30_000);
  assert.equal(maxId(made), ceiling, "no later check writes a row: the 50 pruned ones do not loop");
  assert.equal(total(made), 200);
  assert.equal(made.changes.length, pushed, "and the shell is told nothing more");
});

test("AC26 (cap): 10 noticed entries, a full table and a share notice at each of 10 ticks: no quarantine notice comes back", async () => {
  const made = await bench();
  const now = Date.now();
  for (let index = 0; index < 10; index++) made.entry("tick-" + index, 10, now + 2 * DAY);
  made.check(now);
  assert.equal(quarantineRows(made), 10, "written once, ids 1-10: the oldest rows");
  fill(made, 190, now - HOUR); // the table is full: the next notice prunes the oldest
  assert.equal(total(made), 200);
  let last = quarantineRows(made);
  for (let tick = 1; tick <= 10; tick++) {
    notifyShare(made.db, made.project, 1, "tick-" + tick); // a new row: the oldest one is pruned
    made.check(now + tick * 30_000);
    const nowRows = quarantineRows(made);
    assert.ok(nowRows <= last, `tick ${tick}: ${nowRows} quarantine rows after ${last}: a pruned notice came back`);
    last = nowRows;
  }
  assert.equal(quarantineRows(made), 0, "all ten were pruned by the ten share notices and none was written again");
  assert.equal(total(made), 200);
});

// ---------------------------------------------------------------- 27, 28: renewal

test("AC27, AC28: PUT quarantine with 30 days after a notice gives no new row; when the new expiry is under 3 days away one new row with a new key", async () => {
  const dir = await prepareDataDir(join(base, "renew-" + counter++));
  const server = await serve(dir, false);
  const made = server.made;
  const set = async (days: number) => {
    const reply = await server.call("PUT", `/projects/${made.project}/quarantine`, { caseKey: "renewed", reason: "flaky", owner: "ike", days });
    assert.equal(reply.status, 200, JSON.stringify(reply.json));
    return { expires: Date.parse(reply.json.expiresAt), created: Date.parse(reply.json.createdAt) };
  };
  const first = await set(10);
  assert.equal(first.expires - first.created, 10 * DAY, "createdAt is when the entry was set: the length is exactly the days");
  made.check(first.expires - (2 * DAY + 23 * HOUR));
  assert.equal(made.rows().length, 1, "23: the first notice");

  const renewed = await set(30);
  assert.ok(renewed.expires > first.expires);
  assert.equal(renewed.expires - renewed.created, 30 * DAY, "createdAt moved with the renewal");
  made.check(first.expires - (2 * DAY + 23 * HOUR));
  made.check(first.expires - HOUR);
  assert.equal(made.rows().length, 1, "27: the old expiry is no longer the entry's; none for the renewed one");

  made.check(renewed.expires - 2 * DAY);
  const rows = made.rows();
  assert.equal(rows.length, 2, "28: a new notice for the new expiry");
  assert.equal(new Set(rows.map((row) => row.event_key)).size, 2, "a new key");
  assert.equal(rows[1]!.event_key, `quarantine:${made.project}:renewed:${new Date(renewed.expires).toISOString()}`);
  made.check(renewed.expires - 2 * DAY + HOUR);
  assert.equal(made.rows().length, 2, "and still once per expiry");
});

test("AC27, AC31: renewing a 10-day entry with 3 days is a short entry now: its set time moved, so no notice for the new expiry", async () => {
  const dir = await prepareDataDir(join(base, "renew-short-" + counter++));
  const server = await serve(dir, false);
  const made = server.made;
  const set = async (days: number) => {
    const reply = await server.call("PUT", `/projects/${made.project}/quarantine`, { caseKey: "shortened", reason: "flaky", owner: "ike", days });
    assert.equal(reply.status, 200, JSON.stringify(reply.json));
    return Date.parse(reply.json.expiresAt);
  };
  await set(10);
  // The first entry was set long ago (SQL), then renewed for 3 days: without the refreshed created_at it would read as long.
  made.db.prepare("UPDATE quarantine SET created_at = ? WHERE project_id = ? AND case_key = 'shortened'").run("2020-01-01T00:00:00.000Z", made.project);
  const expires = await set(3);
  for (const at of [expires - 3 * DAY, expires - 2 * DAY, expires - HOUR, expires - 1]) made.check(at);
  assert.equal(total(made), 0);
});

test("TB-083b decision 3: setQuarantine called twice leaves createdAt of the second call, and expiresAt minus createdAt is exactly its days", async () => {
  const made = await bench();
  const first = setQuarantine(made.db, made.project, { caseKey: "stamp", reason: "r", owner: "o", days: 10 });
  made.db.prepare("UPDATE quarantine SET created_at = ? WHERE project_id = ? AND case_key = 'stamp'").run("2020-01-01T00:00:00.000Z", made.project);
  const before = Date.now();
  const second = setQuarantine(made.db, made.project, { caseKey: "stamp", reason: "r2", owner: "o2", days: 5 });
  assert.ok(Date.parse(second.createdAt) >= before - 1, second.createdAt + " is the renewal time, not 2020 and not the first set");
  assert.notEqual(second.createdAt, "2020-01-01T00:00:00.000Z");
  assert.equal(Date.parse(second.expiresAt) - Date.parse(second.createdAt), 5 * DAY);
  assert.equal(Date.parse(first.expiresAt) - Date.parse(first.createdAt), 10 * DAY);
});

// ---------------------------------------------------------------- 29: released

test("AC29: DELETE quarantine/<key> before the check: none; the release after a notice leaves the old row and adds none", async () => {
  const dir = await prepareDataDir(join(base, "release-" + counter++));
  const server = await serve(dir, false);
  const made = server.made;
  const put = await server.call("PUT", `/projects/${made.project}/quarantine`, { caseKey: "released", reason: "flaky", owner: "ike", days: 10 });
  assert.equal(put.status, 200);
  const expires = Date.parse(put.json.expiresAt);
  const del = await server.call("DELETE", `/projects/${made.project}/quarantine/released`);
  assert.equal(del.status, 204);
  made.check(expires - 2 * DAY);
  assert.equal(total(made), 0, "a released entry has no row to read");

  made.entry("released-after", 10);
  made.check(EXPIRES - 2 * DAY);
  assert.equal(made.rows().length, 1);
  removeQuarantine(made.db, made.project, "released-after");
  made.check(EXPIRES - 2 * DAY + HOUR);
  assert.equal(made.rows().length, 1, "nothing more");
});

// ---------------------------------------------------------------- 31: short entries

test("AC31: an entry set for 3 days or 1 day gives none at any instant of its life; set for 4 days it does", async () => {
  const made = await bench();
  const lengths = new Map<number, string>([[1, "one-day"], [3, "three-days"]]);
  for (const [days, key] of lengths) {
    const reply = setQuarantine(made.db, made.project, { caseKey: key, reason: "r", owner: "o", days });
    const created = Date.parse(reply.createdAt);
    const expires = Date.parse(reply.expiresAt);
    assert.equal(expires - created, days * DAY);
    for (const at of [created, created + 1, expires - 3 * DAY, expires - 2 * DAY, expires - HOUR, expires - 1]) made.check(at);
  }
  assert.equal(total(made), 0, "short entries are never noticed");
  made.entry("four-days", 4);
  made.check(EXPIRES - 3 * DAY);
  assert.deepEqual(made.rows().map((row) => row.object_id), ["four-days"], "4 days is more than 3: the first moment of the window notices it");
});

test("AC31: an entry set for exactly 3 days (SQL) is never noticed; 3 days and 1 ms is", async () => {
  const made = await bench();
  made.entry("exact", 3);
  made.db.prepare("INSERT INTO quarantine (project_id, case_key, reason, owner, expires_at, created_at) VALUES (?, 'plus-ms', 'r', 'o', ?, ?)").run(made.project, iso(EXPIRES), iso(EXPIRES - 3 * DAY - 1));
  made.check(EXPIRES - 2 * DAY);
  assert.deepEqual(made.rows().map((row) => row.object_id), ["plus-ms"]);
});

// ---------------------------------------------------------------- 36: first start inside the window

test("AC36: two entries 2 days from expiry when the version first starts (the first check of a fresh Scheduler) give two rows, one each", async () => {
  const made = await bench();
  made.entry("first", 10);
  made.entry("second", 20);
  const scheduler = new Scheduler(made.db, { enqueue: () => assert.fail("no schedule") }, { now: () => new Date(EXPIRES - 2 * DAY), timeZone: TZ });
  scheduler.check();
  assert.deepEqual(made.rows().map((row) => row.object_id).sort(), ["first", "second"]);
  scheduler.check();
  assert.equal(made.rows().length, 2, "and not again");
  assert.equal(made.changes.length, 2);
});

// ---------------------------------------------------------------- 34: mute

test("AC34: with the kind muted no row is written and a run.failed in the same bench still is; switched on again, the next check notices the entry", async () => {
  const made = await bench();
  setNotificationSettings(made.db, { kinds: { "quarantine.expiring": false } });
  made.entry("muted", 10);
  made.check(EXPIRES - 2 * DAY);
  assert.equal(made.rows().length, 0, "muted: nothing stored");
  assert.deepEqual(made.changes.filter((created) => created !== null), [], "and nothing pushed (the settings change itself pushes only the count, null)");

  const run = createRun(made.db, { projectId: made.project, suiteId: null, label: "Nightly", status: "running" });
  saveResults(made.db, run.id, [{ caseId: "X", title: "X", file: null, status: "failed", durationMs: 1, retries: 0, flaky: false, errorCode: "assertion-failed", message: null }] as never);
  updateRunStatus(made.db, run.id, "failed");
  made.check(EXPIRES - 2 * DAY + 30_000);
  assert.deepEqual(listNotifications(made.db).items.map((item) => item.kind), ["run.failed"], "no other kind is affected");

  setNotificationSettings(made.db, { kinds: { "quarantine.expiring": true } });
  assert.equal(notificationSettings(made.db).kinds["quarantine.expiring"], true);
  made.check(EXPIRES - 2 * DAY + 60_000);
  assert.deepEqual(made.rows().map((row) => row.object_id), ["muted"], "decision 4: switching it on again tells the tester now");
});

// ---------------------------------------------------------------- 37: hosted (no enabled handle)

test("AC37: a handle that never enabled notifications (the hosted wiring) writes no row, from the core call and from a Scheduler check; the quarantine table is untouched", async () => {
  const made = await bench({ notify: false });
  made.entry("hosted", 10);
  const before = JSON.stringify(made.db.prepare("SELECT * FROM quarantine").all());
  made.check(EXPIRES - 2 * DAY);
  new Scheduler(made.db, { enqueue: () => assert.fail("no schedule") }, { now: () => new Date(EXPIRES - 2 * DAY), timeZone: TZ }).check();
  assert.equal(total(made), 0, "no notification row");
  assert.equal(JSON.stringify(made.db.prepare("SELECT * FROM quarantine").all()), before, "no row written elsewhere");
  assert.deepEqual(made.changes, []);
});

test("AC37: main.ts builds the Scheduler and enables notifications only without --public-origin (the hosted wiring is unchanged)", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(MAIN, "utf8");
  assert.match(source, /if \(publicOrigin === undefined\) enableNotifications\(/);
  assert.match(source, /const scheduler = publicOrigin === undefined \? new Scheduler\(/);
});

// ---------------------------------------------------------------- 32, 33: the Scheduler start

test("AC32, AC33: start() checks at once (a notice exists before any tick), then every 30 s by default", async (t) => {
  const made = await bench();
  made.entry("at-start", 10);
  const intervals: number[] = [];
  t.mock.method(globalThis, "setInterval", (_run: () => void, ms: number) => (intervals.push(ms), { unref() {} }));
  const scheduler = new Scheduler(made.db, { enqueue: () => assert.fail("no schedule") }, { now: () => new Date(EXPIRES - 2 * DAY), timeZone: TZ });
  scheduler.start();
  t.mock.restoreAll();
  scheduler.stop();
  assert.deepEqual(intervals, [30_000], "the default interval: well inside the hour of criterion 33");
  assert.deepEqual(made.rows().map((row) => row.object_id), ["at-start"], "the first check ran at start, not at the first tick");
});

test("AC33: a running Scheduler notices an entry that crosses the 3-day mark between two ticks; an entry still outside gets none", async () => {
  const made = await bench();
  made.entry("crossing", 10);
  made.entry("far", 10, EXPIRES + 5 * DAY);
  let now = EXPIRES - (3 * DAY + HOUR);
  const scheduler = new Scheduler(made.db, { enqueue: () => assert.fail("no schedule") }, { now: () => new Date(now), timeZone: TZ });
  stoppers.push(() => scheduler.stop());
  scheduler.start(20);
  // The first check (at start) found nothing: both entries are outside the window.
  assert.equal(made.rows().length, 0);
  now = EXPIRES - (3 * DAY - 30_000); // the next tick sees 2 d 23 h 59 min 30 s
  const rows = await until("the notice after the next tick", () => (made.rows().length ? made.rows() : undefined));
  scheduler.stop();
  assert.deepEqual(rows.map((row) => row.object_id), ["crossing"]);
});

test("TB-083b decision 1: a failing read of the schedules does not skip the quarantine check (it runs first in check)", async (t) => {
  const made = await bench();
  made.entry("ahead-of-schedules", 10);
  made.db.exec("ALTER TABLE schedules RENAME TO schedules_gone"); // pendingOccurrences throws: no such table
  const written: string[] = [];
  t.mock.method(process.stderr, "write", (line: string) => (written.push(line), true));
  new Scheduler(made.db, { enqueue: () => assert.fail("no schedule") }, { now: () => new Date(EXPIRES - 2 * DAY), timeZone: TZ }).check();
  t.mock.restoreAll();
  assert.ok(written.includes("scheduler: check-failed\n"), "the schedule read failed: " + written.join());
  assert.deepEqual(made.rows().map((row) => row.object_id), ["ahead-of-schedules"]);
});

test("AC32: a real server process started on a data directory with a 10-day entry 2 days from expiry creates the notice by itself within 60 s, with the link", { timeout: 150_000 }, async () => {
  const dir = await prepareDataDir(join(base, "process-" + counter++));
  const db = openDb(dir);
  const now = Date.now();
  let project = "";
  try {
    project = createProject(db, { name: "Shop" }).id;
    db.prepare("INSERT INTO quarantine (project_id, case_key, reason, owner, expires_at, created_at) VALUES (?, 'stopped-while-crossing', 'flaky', 'ike', ?, ?)").run(project, iso(now + 2 * DAY), iso(now - 8 * DAY));
  } finally {
    db.close();
  }
  const server = await startProcess(dir);
  try {
    const found = await until(
      "the quarantine.expiring notice from a started server",
      async () => ((await call(server, "GET", "/notifications")).json.items as Json[]).find((item) => item.kind === "quarantine.expiring"),
      60_000,
    );
    assert.equal(found.link, `projects/${project}?tab=integrations`);
    assert.equal(found.text, "stopped-while-crossing: quarantine ends on " + localDate(new Date(now + 2 * DAY), localZone()));
    assert.equal(found.read, false);
    const again = (await call(server, "GET", "/notifications")).json.items.filter((item: Json) => item.kind === "quarantine.expiring");
    assert.equal(again.length, 1);
  } finally {
    await stopProcess(server);
  }
});

// ---------------------------------------------------------------- 24, 35: routes

test("AC24: GET notifications returns the row with the link projects/<id>?tab=integrations and the project name", async () => {
  const dir = await prepareDataDir(join(base, "route-" + counter++));
  const server = await serve(dir, false);
  const made = server.made;
  made.entry("route-case", 10);
  made.check(EXPIRES - 2 * DAY);
  const reply = await server.call("GET", "/notifications");
  assert.equal(reply.status, 200);
  const item = reply.json.items.find((entry: Json) => entry.kind === "quarantine.expiring");
  assert.deepEqual([item.link, item.projectName, item.read, item.text], [`projects/${made.project}?tab=integrations`, "Shop", false, "route-case: quarantine ends on " + LOCAL_DAY]);
  assert.equal(reply.json.unread, 1);
});

test("AC35: the settings list quarantine.expiring last and on; a PUT switches it off and on, a PUT with the kind is accepted and nothing else moves", async () => {
  const dir = await prepareDataDir(join(base, "settings-" + counter++));
  const server = await serve(dir, false);
  const initial = await server.call("GET", "/notifications/settings");
  assert.equal(initial.status, 200);
  const kinds = Object.keys(initial.json.kinds);
  assert.equal(kinds.length, 10);
  assert.equal(kinds.at(-1), "quarantine.expiring");
  assert.equal(initial.json.kinds["quarantine.expiring"], true);
  const off = await server.call("PUT", "/notifications/settings", { kinds: { "quarantine.expiring": false } });
  assert.equal(off.status, 200, JSON.stringify(off.json));
  assert.deepEqual(off.json.kinds, { ...initial.json.kinds, "quarantine.expiring": false });
  const on = await server.call("PUT", "/notifications/settings", { kinds: { "quarantine.expiring": true } });
  assert.deepEqual(on.json.kinds, initial.json.kinds);
  const bad = await server.call("PUT", "/notifications/settings", { kinds: { "quarantine.expired": false } });
  assert.deepEqual([bad.status, bad.json.error], [400, "unknown-kind"], "a near name is not a kind");
});

test("AC37 (route): a hosted instance answers 404 for the notification routes, and PUT quarantine writes no notification", async () => {
  const dir = await prepareDataDir(join(base, "hosted-" + counter++));
  const server = await serve(dir, true);
  for (const path of ["/notifications", "/notifications/settings"]) {
    const reply = await server.call("GET", path);
    assert.deepEqual([reply.status, reply.json.error], [404, "not-found"], path);
  }
  const project = createProject(server.made.db, { name: "Hosted shop" }).id;
  const put = await server.call("PUT", `/projects/${project}/quarantine`, { caseKey: "h", reason: "r", owner: "o", days: 10 });
  assert.equal(put.status, 200, JSON.stringify(put.json));
  assert.equal(total(server.made), 0);
});

// ---------------------------------------------------------------- an in-process server over the bench

interface Instance {
  made: Bench;
  call(method: string, path: string, json?: unknown): Promise<{ status: number; json: Json }>;
}

async function serve(dir: string, hosted: boolean): Promise<Instance> {
  const db = openDb(dir);
  opened.push(db);
  const changes: Bench["changes"] = [];
  if (!hosted) enableNotifications(db, { changed: (created) => changes.push(created) });
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dir);
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const app = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dir), dataDir: dir, version: "test", port, ...(hosted ? { publicOrigin: "https://bench.example.test" } : {}) });
  await new Promise<void>((done) => app.server.listen(port, "127.0.0.1", done));
  stoppers.push(async () => {
    await runs.stop();
    await new Promise((done) => app.server.close(done));
  });
  const send = async (method: string, path: string, cookie: string, json?: unknown) => {
    const reply = await fetch(origin + "/api/v1" + path, {
      method,
      headers: { Cookie: cookie, Origin: origin, ...(json !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: json !== undefined ? JSON.stringify(json) : undefined,
    });
    const text = await reply.text();
    return { status: reply.status, json: text ? JSON.parse(text) : null, headers: reply.headers };
  };
  let cookie = "test_bench_session=" + app.token;
  if (hosted) {
    bootstrapAdmin(db, "admin", PASSWORD);
    db.exec("UPDATE users SET must_change_password = 0");
    const login = await send("POST", "/auth/login", "", { username: "admin", password: PASSWORD });
    assert.equal(login.status, 200, JSON.stringify(login.json));
    cookie = String(login.headers.get("set-cookie")).split(";")[0]!;
  }
  const project = createProject(db, { name: "Shop" }).id;
  const made: Bench = {
    db,
    project,
    changes,
    entry: (caseKey, days, expiresAt = EXPIRES, target = project) =>
      void db.prepare("INSERT INTO quarantine (project_id, case_key, reason, owner, expires_at, created_at) VALUES (?, ?, 'flaky', 'ike', ?, ?)").run(target, caseKey, iso(expiresAt), iso(expiresAt - days * DAY)),
    check: (now, zone = TZ) => notifyQuarantineExpiring(db, new Date(now), zone),
    rows: () => (db.prepare("SELECT id, kind, text, project_id, object_type, object_id, event_key, read_at FROM notifications WHERE kind = 'quarantine.expiring' ORDER BY id").all() as Row[]).map((row) => ({ ...row })),
  };
  return { made, call: async (method, path, json) => ((reply) => ({ status: reply.status, json: reply.json }))(await send(method, path, cookie, json)) };
}

// ---------------------------------------------------------------- a real server process (the shell's way, with an IPC channel)

interface Started {
  child: ChildProcess;
  stderr: () => string;
  exit: Promise<number | null>;
  origin: string;
  cookie: string;
}

async function startProcess(dir: string): Promise<Started> {
  const port = await freePort();
  // A passphrase key, not the memory key, as the shell does.
  const child = spawn(process.execPath, ["--import", HOOK, MAIN, "--port", String(port), "--data-dir", dir, "--passphrase-stdin"], { stdio: ["pipe", "ignore", "pipe", "ipc"] });
  child.stdin!.end("correct horse battery\n");
  children.add(child);
  let stderr = "";
  child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk));
  let exited = false;
  const exit = new Promise<number | null>((done) =>
    child.once("exit", (code) => {
      exited = true;
      children.delete(child);
      done(code);
    }),
  );
  const ready = await new Promise<Json>((done, fail) => {
    child.on("message", (message: Json) => message?.type === "ready" && done(message));
    child.once("exit", () => fail(new Error("the server exited before ready; stderr: " + stderr)));
    setTimeout(() => !exited && fail(new Error("no ready in 30 s; stderr: " + stderr)), 30_000).unref();
  });
  return { child, stderr: () => stderr, exit, origin: String(ready.origin), cookie: "test_bench_session=" + ready.token };
}

async function stopProcess(server: Started) {
  server.child.send({ type: "shutdown" });
  assert.equal(await server.exit, 0, server.stderr());
}

async function call(server: Started, method: string, path: string): Promise<{ status: number; json: Json }> {
  const reply = await fetch(`${server.origin}/api/v1${path}`, { method, headers: { Cookie: server.cookie, Origin: server.origin } });
  const text = await reply.text();
  return { status: reply.status, json: text ? JSON.parse(text) : null };
}
