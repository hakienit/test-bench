// TB-078b (ADR 0065, ADR 0023): the missed-night notice and the Overview signals. Criteria numbers are the spec's (28-38; 30 is
// the desktop unit test in apps/desktop/src/tb047-notices.test.ts, 38 the web e2e and unit tests). Time is injected: core calls take
// `now` and an explicit zone (Europe/Berlin), the `Scheduler` gets `{ now, timeZone }`, so nothing sleeps. The notification table
// stamps `created_at` from the real clock and the route reads the real clock; those tests derive their data from `Date.now()`.
// Runs get `finished_at` by SQL relative to the injected `now` (the core writes the real clock, also through `ingestResults`).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  bootstrapAdmin,
  claimOccurrence,
  createProject,
  createRepository,
  createRun,
  createSuite,
  deleteProject,
  type Db,
  enableNotifications,
  ingestResults,
  listNotifications,
  localZone,
  notificationSettings,
  notifyScheduleMissed,
  openDb,
  prepareDataDir,
  saveResults,
  saveSchedule,
  scheduleSignals,
  setNotificationSettings,
  updateRunStatus,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { Scheduler } from "./scheduler.ts";
import { createBenchServer } from "./server.ts";

const PASSWORD = "temporary password 1";
const TZ = "Europe/Berlin";
const HOUR = 3_600_000;
const DAY = 86_400_000;
// A winter night in Berlin (UTC+1): 02:00 local on 2026-11-30 is 01:00Z. SAVED is 21:00 local the evening before.
const SAVED = "2026-11-29T20:00:00Z";
const DUE = "2026-11-30T01:00:00Z";
const MORNING = "2026-11-30T08:00:00Z"; // 09:00 local
const DATE = "2026-11-30";
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const at = (iso: string) => new Date(iso);
const plus = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();
const ago = (now: string, ms: number) => new Date(Date.parse(now) - ms).toISOString();

let base = "";
let counter = 0;
const opened: Db[] = [];
const stoppers: Array<() => Promise<void>> = [];

// ---------------------------------------------------------------- a database per test, with notifications on or off

interface Bench {
  db: Db;
  project: string;
  repo: string;
  /** What the server would push to the shell for each notification created. */
  changes: Array<{ id: number; kind: string; link: string | null } | null>;
  runs: RunManager;
  release: () => void;
}

/**
 * A fresh database. `notify` enables notifications on the handle before the managers (as main.ts does). While the slot is held
 * (the default) a repository job keeps the one launcher busy, so a run the scheduler queues only waits and nothing executes.
 */
async function bench(options: { notify?: boolean; hook?: () => void } = {}): Promise<Bench> {
  const dir = await prepareDataDir(join(base, "b" + counter++));
  const db = openDb(dir);
  opened.push(db);
  const changes: Bench["changes"] = [];
  if (options.notify !== false) enableNotifications(db, { changed: (created) => (options.hook?.(), changes.push(created)) });
  const runs = new RunManager(db, Vault.open(db, new MemoryProvider()), dir);
  const project = createProject(db, { name: "Shop" }).id;
  const repo = createRepository(db, project, { name: "web", location: base }).id;
  const slot = createRepository(db, project, { name: "slot", location: base }).id;
  const made: Bench = { db, project, repo, changes, runs, release: () => {} };
  const held = new Promise<void>((done) => (made.release = done));
  runs.enqueueRepositoryJob(slot, () => held, () => {});
  stoppers.push(async () => {
    for (const id of runs.queued()) runs.cancel(id);
    made.release();
    await runs.stop();
  });
  return made;
}

const clock = (start: string) => ({ now: () => at(start), timeZone: TZ });
const suite = (made: Bench, name: string, project = made.project) => createSuite(made.db, project, { name, kind: "vitest", repositoryId: made.repo }).id;
const save = (made: Bench, suiteId: string, input: Record<string, unknown>, when = SAVED) => saveSchedule(made.db, suiteId, input, at(when), TZ);
/** An enabled 02:00 schedule saved at `when`. */
const armed = (made: Bench, name: string, when = SAVED, time = "02:00") => {
  const id = suite(made, name);
  save(made, id, { enabled: true, time }, when);
  return id;
};
const signals = (made: Bench, now: string, project = made.project) => scheduleSignals(made.db, project, at(now), TZ);
const items = (made: Bench, now: string) => signals(made, now)?.items;

type Row = { id: number; kind: string; text: string; object_type: string; object_id: string; event_key: string; read_at: string | null };
const notices = (made: Bench, kind?: string): Row[] =>
  (made.db.prepare("SELECT id, kind, text, object_type, object_id, event_key, read_at FROM notifications ORDER BY id").all() as Row[]).filter((row) => !kind || row.kind === kind);
const occurrences = (made: Bench, suiteId: string) =>
  made.db.prepare("SELECT date, run_id AS runId, missed FROM schedule_occurrences WHERE suite_id = ? ORDER BY date").all(suiteId).map((row) => ({ ...row })) as Array<{ date: string; runId: string | null; missed: string | null }>;
/** A schedule_occurrences row written by SQL: the shape the scheduler leaves (a missed night, a queued run, an unsettled claim). */
const occurrence = (made: Bench, suiteId: string, date: string, extra: { missed?: string; runId?: string; due?: string } = {}) =>
  made.db
    .prepare("INSERT INTO schedule_occurrences (suite_id, date, due_at, run_id, missed, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(suiteId, date, extra.due ?? date + "T01:00:00.000Z", extra.runId ?? null, extra.missed ?? null, date + "T08:00:00.000Z");

/** A finished run of `suiteId`, its `finished_at` (and `created_at`) set by SQL relative to the test's clock. */
function finished(made: Bench, suiteId: string, status: "passed" | "failed" | "error" | "cancelled", finishedAt: string | null, extra: { createdAt?: string; caseFilter?: string[]; project?: string } = {}) {
  const created = extra.createdAt ?? finishedAt ?? "2026-01-01T00:00:00.000Z";
  const run = createRun(made.db, { projectId: extra.project ?? made.project, suiteId, label: "Seed " + status, status, createdAt: created, caseFilter: extra.caseFilter ?? null });
  made.db.prepare("UPDATE runs SET finished_at = ? WHERE id = ?").run(finishedAt, run.id);
  return run.id;
}
const result = (status: string) => ({ caseId: "X", title: "X " + status, file: null, status, durationMs: 1, retries: 0, flaky: false, errorCode: null, message: null }) as never;

after(async () => {
  for (const stop of stoppers) await stop();
  for (const db of opened) if (db.isOpen) db.close();
  await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

// ---------------------------------------------------------------- 28: one notice per suite per check

test("AC28: two suites missed 3 and 1 nights in one check give two schedule.missed rows with the counts and the project Overview link; a second check adds none; changed gets the kind and link", async () => {
  const made = await bench();
  const alpha = armed(made, "Alpha", "2026-11-27T20:00:00Z"); // nights of 28, 29 and 30 November
  const beta = armed(made, "Beta"); // the night of 30 November
  new Scheduler(made.db, made.runs, clock(MORNING)).check();
  assert.equal(occurrences(made, alpha).length, 3, "the three nights are recorded");
  assert.equal(occurrences(made, beta).length, 1);
  const rows = notices(made, "schedule.missed");
  assert.deepEqual(rows.map((row) => row.text), ["Alpha: 3 scheduled runs missed", "Beta: 1 scheduled run missed"], "one per suite, in suite order, singular for 1");
  assert.deepEqual(rows.map((row) => [row.object_type, row.object_id]), [["suite", alpha], ["suite", beta]]);
  assert.equal(notices(made).length, 2, "no other kind");
  const link = "overview?project=" + made.project;
  assert.deepEqual(listNotifications(made.db).items.map((item) => [item.kind, item.link, item.projectName, item.read]), [["schedule.missed", link, "Shop", false], ["schedule.missed", link, "Shop", false]]);
  assert.deepEqual(made.changes.map((created) => [created?.kind, created?.link]), [["schedule.missed", link], ["schedule.missed", link]]);

  new Scheduler(made.db, made.runs, clock(plus(MORNING, 30_000))).check();
  new Scheduler(made.db, made.runs, clock(MORNING)).check();
  assert.equal(notices(made).length, 2, "a second check finds no pending date and writes nothing");
  assert.equal(made.changes.length, 2);
});

test("AC28: an on-time night refused as suite-busy gives 'Alpha: 1 scheduled run missed'; an on-time start gives no notice", async () => {
  const made = await bench();
  const busy = armed(made, "Alpha");
  const free = armed(made, "Free");
  createRun(made.db, { projectId: made.project, suiteId: busy, label: "Active", status: "running" });
  new Scheduler(made.db, made.runs, clock(DUE)).check();
  assert.deepEqual(occurrences(made, busy).map((row) => row.missed), ["suite-busy"]);
  assert.equal(occurrences(made, free)[0]!.runId !== null, true, "the other suite was queued");
  assert.deepEqual(notices(made).map((row) => [row.kind, row.text]), [["schedule.missed", "Alpha: 1 scheduled run missed"]]);
});

test("AC28: every reason counts, not only app-not-running: a night refused as target-missing is in the count", async () => {
  const made = await bench();
  const id = suite(made, "Alpha");
  save(made, id, { enabled: true, time: "02:00" });
  made.db.prepare("UPDATE schedules SET target = 'gone' WHERE suite_id = ?").run(id); // the scope was removed after the save
  new Scheduler(made.db, made.runs, clock(DUE)).check();
  assert.deepEqual(occurrences(made, id).map((row) => row.missed), ["target-missing"]);
  assert.deepEqual(notices(made).map((row) => row.text), ["Alpha: 1 scheduled run missed"]);
});

test("AC28: a date that was already claimed is not counted: a check that finds only claimed dates writes no notice", async () => {
  const made = await bench();
  const id = armed(made, "Alpha");
  assert.equal(claimOccurrence(made.db, { suiteId: id, date: DATE, dueAt: "2026-11-30T01:00:00.000Z" }, at(DUE)), true, "the date is taken, never settled");
  new Scheduler(made.db, made.runs, clock(MORNING)).check();
  assert.deepEqual(notices(made), []);
  assert.deepEqual(occurrences(made, id).map((row) => [row.runId, row.missed]), [[null, null]], "the claim stays as it was");
});

test("AC28: notifyScheduleMissed writes nothing for a count below 1 or an unknown suite, and the text is cut at 300 characters", async () => {
  const made = await bench();
  const id = suite(made, "Alpha");
  notifyScheduleMissed(made.db, id, 0, at(MORNING));
  notifyScheduleMissed(made.db, id, -2, at(MORNING));
  notifyScheduleMissed(made.db, id, Number.NaN, at(MORNING));
  notifyScheduleMissed(made.db, "00000000-0000-4000-8000-000000000000", 2, at(MORNING));
  assert.deepEqual(notices(made), []);
  notifyScheduleMissed(made.db, id, 2, at(MORNING));
  notifyScheduleMissed(made.db, id, 2, at(MORNING));
  assert.deepEqual(notices(made).map((row) => row.text), ["Alpha: 2 scheduled runs missed"], "the same suite and instant is one row (event_key)");
  assert.equal(notices(made)[0]!.event_key, "schedule:" + id + ":" + at(MORNING).toISOString());
  const long = suite(made, "Long");
  made.db.prepare("UPDATE suites SET name = ? WHERE id = ?").run("N".repeat(400), long);
  notifyScheduleMissed(made.db, long, 1, at(MORNING));
  assert.equal(notices(made).at(-1)!.text.length, 300);
});

test("AC28: a throwing hook, or a notifications table that is gone, never changes the recorded nights or stops the next suite", async (t) => {
  const made = await bench({ hook: () => { throw new Error("hook failed"); } });
  const first = armed(made, "Alpha");
  const second = armed(made, "Beta");
  const errors: string[] = [];
  t.mock.method(process.stderr, "write", ((chunk: unknown) => (errors.push(String(chunk)), true)) as never);
  assert.doesNotThrow(() => new Scheduler(made.db, made.runs, clock(MORNING)).check());
  assert.deepEqual([occurrences(made, first)[0]!.missed, occurrences(made, second)[0]!.missed], ["app-not-running", "app-not-running"]);
  assert.match(errors.join(""), /notifications: write-failed/, "the failure is swallowed with its code only");
  // The table gone altogether: still recorded, nothing thrown.
  const other = await bench();
  const lone = armed(other, "Alpha");
  other.db.exec("DROP TABLE notifications");
  assert.doesNotThrow(() => new Scheduler(other.db, other.runs, clock(MORNING)).check());
  assert.deepEqual(occurrences(other, lone).map((row) => row.missed), ["app-not-running"]);
});

test("AC28: the link stays valid when the suite is deleted, and the rows go with the project", async () => {
  const made = await bench();
  const id = armed(made, "Alpha");
  new Scheduler(made.db, made.runs, clock(MORNING)).check();
  made.db.prepare("DELETE FROM suites WHERE id = ?").run(id);
  assert.deepEqual(listNotifications(made.db).items.map((item) => item.link), ["overview?project=" + made.project], "the Overview still exists");
  deleteProject(made.db, made.project);
  assert.deepEqual(listNotifications(made.db), { items: [], unread: 0 });
});

test("AC28: on a handle that never enabled notifications, nothing is written (hosted and the CLI stay silent) and the nights are still recorded", async () => {
  const made = await bench({ notify: false });
  const id = armed(made, "Alpha");
  new Scheduler(made.db, made.runs, clock(MORNING)).check();
  assert.deepEqual(notices(made), []);
  assert.deepEqual(occurrences(made, id).map((row) => row.missed), ["app-not-running"]);
});

// ---------------------------------------------------------------- 29: muted

test("AC29: unmuted a missed night gives one row; muted the next gives none, its occurrence row still exists, and a run end still gives its run.* row", async () => {
  const made = await bench();
  const alpha = armed(made, "Alpha");
  new Scheduler(made.db, made.runs, clock(MORNING)).check();
  assert.equal(notices(made, "schedule.missed").length, 1, "unmuted");

  setNotificationSettings(made.db, { kinds: { "schedule.missed": false } });
  assert.equal(notificationSettings(made.db).kinds["schedule.missed"], false);
  new Scheduler(made.db, made.runs, clock("2026-12-01T08:00:00Z")).check(); // the night of 1 December
  assert.equal(notices(made, "schedule.missed").length, 1, "muted: no new row");
  assert.deepEqual(occurrences(made, alpha).map((row) => [row.date, row.missed]), [[DATE, "app-not-running"], ["2026-12-01", "app-not-running"]], "the occurrence is recorded all the same");
  assert.deepEqual(
    made.changes.map((created) => created?.kind ?? null),
    ["schedule.missed", null],
    "the shell is told of no new notice: the only other call is the settings change recounting the badge (null)",
  );

  const run = createRun(made.db, { projectId: made.project, suiteId: null, label: "Smoke", status: "running" });
  saveResults(made.db, run.id, [result("failed")]);
  updateRunStatus(made.db, run.id, "failed", null);
  assert.deepEqual(notices(made).map((row) => row.kind), ["schedule.missed", "run.failed"], "no other kind is affected");

  setNotificationSettings(made.db, { kinds: { "schedule.missed": true } });
  new Scheduler(made.db, made.runs, clock("2026-12-02T08:00:00Z")).check();
  assert.equal(notices(made, "schedule.missed").length, 2, "unmuted again: the next missed night gives a row");
});

// ---------------------------------------------------------------- 31: a scheduled run's end keeps TB-046's notice

test("AC31: scheduled runs that end passed, failed and error give one run.* row each and no schedule.missed row", async () => {
  const made = await bench();
  const names = ["Alpha", "Beta", "Gamma"];
  const ids = names.map((name) => armed(made, name));
  const queued: string[] = [];
  // The runs the scheduler would queue, made as running so their end can be written by the core (the queue is held).
  const stand = {
    enqueue: (input: Json) => {
      const run = createRun(made.db, { projectId: made.project, suiteId: input.suiteId, label: names[ids.indexOf(input.suiteId)] + " · scheduled", status: "running" });
      queued.push(run.id);
      return run;
    },
  };
  new Scheduler(made.db, stand, clock(DUE)).check();
  assert.equal(queued.length, 3, "all three started on time");
  assert.deepEqual(notices(made), [], "a start gives no notice, of any kind");
  updateRunStatus(made.db, queued[0]!, "passed", null);
  saveResults(made.db, queued[1]!, [result("failed"), result("failed")]);
  updateRunStatus(made.db, queued[1]!, "failed", null);
  updateRunStatus(made.db, queued[2]!, "error", "runner-unavailable");
  assert.deepEqual(
    notices(made).map((row) => [row.kind, row.text, row.object_id]),
    [["run.passed", "Alpha · scheduled passed", queued[0]], ["run.failed", "Beta · scheduled: 2 failed", queued[1]], ["run.error", "Gamma · scheduled stopped: runner-unavailable", queued[2]]],
  );
  assert.equal(notices(made, "schedule.missed").length, 0);
  // The same end again changes nothing.
  updateRunStatus(made.db, queued[0]!, "passed", null);
  assert.equal(notices(made).length, 3);
});

// ---------------------------------------------------------------- 32: the next run

test("AC32: Smoke 02:00 and Checkout 06:00: at 23:00 the next run is Smoke tomorrow at 02:00; at 01:00 the same night it is today", async () => {
  const made = await bench({ notify: false });
  armed(made, "Smoke");
  armed(made, "Checkout", SAVED, "06:00");
  const evening = signals(made, "2026-11-29T22:00:00Z")!; // 23:00 local on the 29th
  assert.deepEqual(evening.next, { suiteId: evening.next!.suiteId, suiteName: "Smoke", at: "2026-11-30T01:00:00.000Z", date: "2026-11-30", time: "02:00", day: "tomorrow" });
  const small = signals(made, "2026-11-30T00:00:00Z")!; // 01:00 local on the 30th
  assert.deepEqual([small.next!.suiteName, small.next!.day, small.next!.time, small.next!.date], ["Smoke", "today", "02:00", "2026-11-30"]);
  // At 02:30 Smoke's 02:00 is past (tomorrow's is later than today's 06:00): the earliest is Checkout today.
  const late = signals(made, "2026-11-30T01:30:00Z")!;
  assert.deepEqual([late.next!.suiteName, late.next!.day, late.next!.time], ["Checkout", "today", "06:00"]);
});

test("AC32: equal times go to the suite created first, not to the first name; a day further than tomorrow gives day null and its date", async () => {
  const made = await bench({ notify: false });
  armed(made, "Zeta");
  armed(made, "Alpha");
  const tie = signals(made, "2026-11-29T22:00:00Z")!;
  assert.equal(tie.next!.suiteName, "Zeta", "creation order, not name order");

  const far = await bench({ notify: false });
  const id = armed(far, "Smoke");
  occurrence(far, id, DATE, { runId: createRun(far.db, { projectId: far.project, suiteId: id, label: "x", status: "passed" }).id });
  occurrence(far, id, "2026-12-01", { runId: createRun(far.db, { projectId: far.project, suiteId: id, label: "y", status: "passed" }).id });
  const next = signals(far, MORNING)!.next!;
  assert.deepEqual([next.day, next.date, next.time, next.at], [null, "2026-12-02", "02:00", "2026-12-02T01:00:00.000Z"]);
});

test("AC32: the time is the zone's wall time, also across a time change (09:30 reads 09:30 before and after 29 March)", async () => {
  const made = await bench({ notify: false });
  const id = suite(made, "Smoke");
  save(made, id, { enabled: true, time: "09:30" }, "2026-03-27T20:00:00Z");
  assert.equal(signals(made, "2026-03-28T20:00:00Z")!.next!.time, "09:30", "UTC+1 the evening before the change");
  assert.equal(signals(made, "2026-03-29T08:00:00Z")!.next!.at, "2026-03-30T07:30:00.000Z", "UTC+2 after the change: 09:30 local is 07:30Z");
  assert.equal(signals(made, "2026-03-29T08:00:00Z")!.next!.time, "09:30");
});

// ---------------------------------------------------------------- 33: nothing without an enabled schedule

test("AC33: a project with no schedule, only a disabled one, or another project's schedule gets null", async () => {
  const made = await bench({ notify: false });
  const none = suite(made, "Plain");
  assert.equal(signals(made, MORNING), null, "no schedule");
  save(made, none, { enabled: false, time: "02:00" });
  assert.equal(signals(made, MORNING), null, "only a disabled schedule");
  const other = createProject(made.db, { name: "Other" }).id;
  armed(made, "Elsewhere");
  assert.equal(signals(made, MORNING, other), null, "a schedule of another project does not count");
  assert.equal(signals(made, MORNING)!.next!.suiteName, "Elsewhere");
  save(made, none, { enabled: true, time: "03:00" });
  save(made, none, { enabled: false, time: "03:00" });
  assert.deepEqual(signals(made, MORNING)!.items, [], "switching one off only removes its own lines");
});

test("AC33: switching the only schedule off removes its missed and stale lines at once", async () => {
  const made = await bench({ notify: false });
  const id = armed(made, "Smoke", "2026-11-20T20:00:00Z");
  occurrence(made, id, "2026-11-29", { missed: "app-not-running" });
  assert.deepEqual(items(made, MORNING)!.map((item) => item.kind), ["missed", "stale"]);
  save(made, id, { enabled: false, time: "02:00" }, "2026-11-20T20:00:00Z");
  assert.equal(signals(made, MORNING), null);
});

// ---------------------------------------------------------------- 34: the missed item

test("AC34: a missed app-not-running night for 29 November at 02:00 is an item; a later row with a run, a later claim or a deleted run takes it away; a later missed night replaces it", async () => {
  const made = await bench({ notify: false });
  const id = armed(made, "Smoke");
  occurrence(made, id, "2026-11-29", { missed: "app-not-running" });
  assert.deepEqual(items(made, MORNING), [{ kind: "missed", suiteId: id, suiteName: "Smoke", date: "2026-11-29", time: "02:00", reason: "app-not-running" }]);

  // 1. a later scheduled run was queued: the item is gone
  const run = createRun(made.db, { projectId: made.project, suiteId: id, label: "Smoke · scheduled", status: "queued" });
  occurrence(made, id, DATE, { runId: run.id });
  assert.deepEqual(items(made, MORNING), [], "a later queued run hides the older missed night");

  // 2. the run was deleted afterwards (run_id set null): a start was attempted, still no item
  made.db.prepare("DELETE FROM runs WHERE id = ?").run(run.id);
  assert.deepEqual(occurrences(made, id).map((row) => row.runId), [null, null], "ON DELETE SET NULL left the row");
  assert.deepEqual(items(made, MORNING), [], "a run deleted since is still a later attempt");

  // 3. a later missed night is the item
  occurrence(made, id, "2026-12-01", { missed: "suite-busy", due: "2026-12-01T01:00:00.000Z" });
  assert.deepEqual(items(made, "2026-12-01T08:00:00Z"), [{ kind: "missed", suiteId: id, suiteName: "Smoke", date: "2026-12-01", time: "02:00", reason: "suite-busy" }]);
});

test("AC34: an unsettled claim as the latest row is no item (a start was attempted); the reason is passed through whatever it is", async () => {
  const made = await bench({ notify: false });
  const id = armed(made, "Smoke");
  occurrence(made, id, "2026-11-29", { missed: "app-not-running" });
  occurrence(made, id, DATE); // claimed, not settled
  assert.deepEqual(items(made, MORNING), []);
  for (const reason of ["queue-full", "suite-busy", "repository-not-ready", "production-confirmation-needed", "target-missing", "start-failed"]) {
    const other = armed(made, "Other " + reason);
    occurrence(made, other, "2026-11-29", { missed: reason });
    assert.equal((items(made, MORNING)!.find((item) => item.suiteId === other) as Json).reason, reason);
  }
});

test("AC34: the time is the local time of the due instant: after a time change the old time shows, and in a spring gap 02:30 shows 03:00", async () => {
  const made = await bench({ notify: false });
  const id = suite(made, "Smoke");
  save(made, id, { enabled: true, time: "02:30" }, "2026-03-27T20:00:00Z");
  // The gap night: 02:30 does not exist on 29 March, the due instant is 03:00 local (01:00Z).
  occurrence(made, id, "2026-03-29", { missed: "app-not-running", due: "2026-03-29T01:00:00.000Z" });
  assert.deepEqual(items(made, "2026-03-29T08:00:00Z"), [{ kind: "missed", suiteId: id, suiteName: "Smoke", date: "2026-03-29", time: "03:00", reason: "app-not-running" }]);
  // A normal summer night: 02:30 local is 00:30Z.
  const other = suite(made, "Summer");
  save(made, other, { enabled: true, time: "02:30" }, "2026-03-30T20:00:00Z");
  occurrence(made, other, "2026-04-01", { missed: "queue-full", due: "2026-04-01T00:30:00.000Z" });
  assert.equal((items(made, "2026-04-01T08:00:00Z")!.find((item) => item.suiteId === other) as Json).time, "02:30");
  // The schedule time changed after the miss: the item keeps the time of the night that was missed.
  save(made, other, { enabled: true, time: "05:00" }, "2026-04-01T06:00:00Z");
  assert.equal((items(made, "2026-04-01T08:00:00Z")!.find((item) => item.suiteId === other) as Json).time, "02:30");
});

test("AC34: a missed night through the real scheduler shows as an item, and the next night's on-time start takes it away", async () => {
  const made = await bench({ notify: false });
  armed(made, "Smoke");
  new Scheduler(made.db, made.runs, clock(MORNING)).check();
  assert.deepEqual(items(made, MORNING)!.map((item) => [item.kind, (item as Json).date, (item as Json).reason]), [["missed", DATE, "app-not-running"]]);
  new Scheduler(made.db, made.runs, clock("2026-12-01T01:00:00Z")).check(); // 02:00 the next night, on time: a run is queued
  assert.equal(made.runs.queued().length, 1);
  assert.deepEqual(items(made, "2026-12-01T01:00:30Z"), [], "a later scheduled run was queued");
});

// ---------------------------------------------------------------- 35-37: the stale item

test("AC35: last passed run 47 h ago: no stale item; 48 h (inclusive) and 49 h: 'days: 2'", async () => {
  const now = MORNING;
  for (const [hours, days] of [[47, null], [47.99, null], [48, 2], [49, 2], [72, 3], [24 * 5 + 1, 5]] as const) {
    const made = await bench({ notify: false });
    const id = armed(made, "Smoke", "2026-11-10T20:00:00Z");
    finished(made, id, "passed", ago(now, hours * HOUR));
    const found = items(made, now)!;
    if (days === null) assert.deepEqual(found, [], hours + " h");
    else assert.deepEqual(found, [{ kind: "stale", suiteId: id, suiteName: "Smoke", days, since: ago(now, hours * HOUR) }], hours + " h");
  }
});

test("AC35: a failed run counts as a result; the newest of several decides; a legacy row with no finished_at counts from its creation", async () => {
  const made = await bench({ notify: false });
  const failed = armed(made, "Failed", "2026-11-10T20:00:00Z");
  finished(made, failed, "failed", ago(MORNING, 10 * DAY));
  finished(made, failed, "failed", ago(MORNING, 1 * DAY));
  const legacy = armed(made, "Legacy", "2026-11-10T20:00:00Z");
  finished(made, legacy, "passed", null, { createdAt: ago(MORNING, 49 * HOUR) });
  const recent = armed(made, "Recent", "2026-11-10T20:00:00Z");
  finished(made, recent, "passed", null, { createdAt: ago(MORNING, 47 * HOUR) });
  assert.deepEqual(items(made, MORNING)!.map((item) => [item.suiteName, item.kind]), [["Legacy", "stale"]]);
});

test("AC35: a rerun of failed cases (a case filter) counts as a result", async () => {
  const made = await bench({ notify: false });
  const id = armed(made, "Smoke", "2026-11-10T20:00:00Z");
  finished(made, id, "failed", ago(MORNING, 5 * DAY));
  finished(made, id, "passed", ago(MORNING, 1 * HOUR), { caseFilter: ["TC01"] });
  assert.deepEqual(items(made, MORNING), []);
});

test("AC35: the age counts from the later of the last result and the save: a save after the last result restarts it", async () => {
  const made = await bench({ notify: false });
  const saved = armed(made, "Saved", ago(MORNING, 47 * HOUR)); // last result 5 days ago, saved 47 h ago
  finished(made, saved, "passed", ago(MORNING, 5 * DAY));
  armed(made, "Never", ago(MORNING, 3 * DAY)); // no run at all: counted from the save
  const older = armed(made, "Older", ago(MORNING, 3 * DAY));
  finished(made, older, "passed", ago(MORNING, 6 * DAY));
  assert.deepEqual(
    items(made, MORNING)!.map((item) => [item.suiteName, item.kind, (item as Json).days, (item as Json).since]),
    [["Never", "stale", 3, ago(MORNING, 3 * DAY)], ["Older", "stale", 3, ago(MORNING, 3 * DAY)]],
  );
});

test("AC36: only error and cancelled runs (and queued or running ones) do not count: a schedule saved 3 days ago is stale for 3 days; a CI-ingested passed run 1 day ago takes it away", async () => {
  const made = await bench({ notify: false });
  const id = armed(made, "Smoke", ago(MORNING, 3 * DAY));
  finished(made, id, "error", ago(MORNING, 1 * HOUR));
  finished(made, id, "cancelled", ago(MORNING, 2 * HOUR));
  createRun(made.db, { projectId: made.project, suiteId: id, label: "Waiting", status: "queued" });
  createRun(made.db, { projectId: made.project, suiteId: id, label: "Active", status: "running" });
  assert.deepEqual(items(made, MORNING), [{ kind: "stale", suiteId: id, suiteName: "Smoke", days: 3, since: ago(MORNING, 3 * DAY) }]);

  const upload = ingestResults(made.db, made.project, { label: "Pipeline", suiteId: id, results: [result("passed")] });
  assert.equal(upload.status, "passed");
  assert.equal(upload.suiteId, id, "the upload is tied to the suite");
  made.db.prepare("UPDATE runs SET finished_at = ?, created_at = ? WHERE id = ?").run(ago(MORNING, DAY), ago(MORNING, DAY), upload.id);
  assert.deepEqual(items(made, MORNING), [], "an ingested passed run of any source counts");
});

test("AC36: a CI upload that failed counts as a result too, and an upload for a different suite does not", async () => {
  const made = await bench({ notify: false });
  const id = armed(made, "Smoke", "2026-11-10T20:00:00Z");
  const other = suite(made, "Other");
  const elsewhere = ingestResults(made.db, made.project, { label: "Pipeline", suiteId: other, results: [result("passed")] });
  made.db.prepare("UPDATE runs SET finished_at = ?, created_at = ? WHERE id = ?").run(ago(MORNING, HOUR), ago(MORNING, HOUR), elsewhere.id);
  assert.deepEqual(items(made, MORNING)!.map((item) => [item.suiteName, item.kind]), [["Smoke", "stale"]], "another suite's run does not help");
  const mine = ingestResults(made.db, made.project, { label: "Pipeline", suiteId: id, results: [result("failed")] });
  made.db.prepare("UPDATE runs SET finished_at = ?, created_at = ? WHERE id = ?").run(ago(MORNING, HOUR), ago(MORNING, HOUR), mine.id);
  assert.deepEqual(items(made, MORNING), []);
});

test("AC37: a suite with no schedule, or a disabled one, and a last run 5 days ago gets no item, next to an enabled one with items of its own", async () => {
  const made = await bench({ notify: false });
  const plain = suite(made, "Plain");
  finished(made, plain, "passed", ago(MORNING, 5 * DAY));
  const off = suite(made, "Off");
  save(made, off, { enabled: false, time: "02:00" }, "2026-11-10T20:00:00Z");
  occurrence(made, off, "2026-11-29", { missed: "app-not-running" });
  finished(made, off, "passed", ago(MORNING, 5 * DAY));
  const on = armed(made, "On", ago(MORNING, 3 * DAY));
  assert.deepEqual(items(made, MORNING), [{ kind: "stale", suiteId: on, suiteName: "On", days: 3, since: ago(MORNING, 3 * DAY) }]);
  assert.deepEqual(items(made, MORNING)!.filter((item) => item.suiteId === plain || item.suiteId === off), []);
});

test("AC34, AC35: items come in suite creation order and, per suite, the missed item before the stale one", async () => {
  const made = await bench({ notify: false });
  const zeta = armed(made, "Zeta", "2026-11-20T20:00:00Z");
  const alpha = armed(made, "Alpha", "2026-11-20T20:00:00Z");
  for (const id of [zeta, alpha]) occurrence(made, id, "2026-11-29", { missed: "app-not-running" });
  assert.deepEqual(
    items(made, MORNING)!.map((item) => [item.suiteId, item.kind]),
    [[zeta, "missed"], [zeta, "stale"], [alpha, "missed"], [alpha, "stale"]],
  );
});

// ---------------------------------------------------------------- the route: local and hosted

interface Reply {
  status: number;
  json: Json;
  cookie: string;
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

/** One HTTP call; `agent: false`, as idle keep-alive sockets close after 5 s and a slow step would reuse a dead one. */
function http(port: number, method: string, path: string, options: { cookie?: string; json?: unknown } = {}): Promise<Reply> {
  const body = options.json !== undefined ? Buffer.from(JSON.stringify(options.json)) : undefined;
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
    ...(options.cookie ? { Cookie: options.cookie } : {}),
  };
  return new Promise((done, fail) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        done({ status: res.statusCode ?? 0, json: text && String(res.headers["content-type"] ?? "").includes("json") ? JSON.parse(text) : null, cookie: String(res.headers["set-cookie"] ?? "").split(";")[0]! });
      });
    });
    req.on("error", fail);
    req.end(body);
  });
}

interface Instance {
  db: Db;
  call(method: string, path: string, json?: unknown): Promise<Reply>;
  /** A project of its own, so a test never sees another test's schedules. */
  project(name: string): string;
  suite(project: string, name: string): string;
}

async function serve(name: string, hosted: boolean): Promise<Instance> {
  const dir = await prepareDataDir(join(base, name));
  const db = openDb(dir);
  opened.push(db);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dir);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dir), dataDir: dir, version: "test", port, ...(hosted ? { publicOrigin: "https://bench.example.test" } : {}) });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  stoppers.push(async () => {
    await runs.stop();
    await new Promise((done) => bench.server.close(done));
  });
  let cookie = "test_bench_session=" + bench.token;
  if (hosted) {
    bootstrapAdmin(db, "admin", PASSWORD);
    db.exec("UPDATE users SET must_change_password = 0");
    cookie = (await http(port, "POST", "/auth/login", { json: { username: "admin", password: PASSWORD } })).cookie;
    assert.match(cookie, /^test_bench_session=.+/);
  }
  const repos = new Map<string, string>();
  return {
    db,
    call: (method, path, json) => http(port, method, path, { cookie, json }),
    project: (title) => {
      const id = createProject(db, { name: title }).id;
      repos.set(id, createRepository(db, id, { name: "web", location: base }).id);
      return id;
    },
    suite: (project, title) => createSuite(db, project, { name: title, kind: "vitest", repositoryId: repos.get(project)! }).id,
  };
}

let local: Instance;
let hosted: Instance;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-078b-"));
  local = await serve("local-http", false);
  hosted = await serve("hosted-http", true);
});

/** "HH:MM" of `at` in the computer's zone: what the route reports. */
const hhmm = (instant: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: localZone(), hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(instant);

test("AC32 (route): the local dashboard answer carries schedule.next with the earliest suite; a tie goes to the suite created first", async () => {
  const project = local.project("Route next " + counter++);
  const smoke = local.suite(project, "Smoke");
  const checkout = local.suite(project, "Checkout");
  const time = hhmm(new Date(Date.now() + 3 * HOUR)); // at least 2 h 59 min ahead, so it is today or, after midnight, tomorrow
  for (const id of [smoke, checkout]) assert.equal((await local.call("PUT", `/suites/${id}/schedule`, { enabled: true, time })).status, 200);
  const reply = await local.call("GET", `/projects/${project}/dashboard`);
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  assert.deepEqual(Object.keys(reply.json.schedule).sort(), ["items", "next"]);
  assert.deepEqual([reply.json.schedule.next.suiteName, reply.json.schedule.next.suiteId, reply.json.schedule.next.time], ["Smoke", smoke, time]);
  assert.ok(["today", "tomorrow"].includes(reply.json.schedule.next.day), String(reply.json.schedule.next.day));
  assert.match(reply.json.schedule.next.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(reply.json.schedule.items, []);
});

test("AC33 (route): no schedule, only a disabled one, and an unknown project: no schedule key; the rest of the body is unchanged", async () => {
  const project = local.project("Route none " + counter++);
  const id = local.suite(project, "Off");
  const plain = await local.call("GET", `/projects/${project}/dashboard`);
  assert.equal(plain.status, 200);
  assert.ok(!("schedule" in plain.json), "no schedule key without an enabled schedule");
  assert.equal((await local.call("PUT", `/suites/${id}/schedule`, { enabled: false, time: "02:00" })).status, 200);
  const off = await local.call("GET", `/projects/${project}/dashboard`);
  assert.deepEqual(off.json, plain.json, "a disabled schedule changes nothing");
  assert.equal((await local.call("PUT", `/suites/${id}/schedule`, { enabled: true, time: "02:00" })).status, 200);
  const on = await local.call("GET", `/projects/${project}/dashboard`);
  const { schedule, ...rest } = on.json;
  assert.ok(schedule);
  assert.deepEqual(rest, plain.json, "only the key is added");
  const missing = await local.call("GET", "/projects/00000000-0000-4000-8000-000000000000/dashboard");
  assert.deepEqual([missing.status, missing.json.error], [404, "not-found"]);
});

test("AC33 (route): a hosted admin's dashboard answer has no schedule key even with an enabled schedule in the database", async () => {
  const project = hosted.project("Hosted board " + counter++);
  const id = hosted.suite(project, "Smoke");
  saveSchedule(hosted.db, id, { enabled: true, time: "02:00" }, new Date(Date.now() - 3 * DAY)); // stale and with a next run: all that could show
  hosted.db.prepare("INSERT INTO schedule_occurrences (suite_id, date, due_at, missed, created_at) VALUES (?, '2026-11-29', '2026-11-29T01:00:00.000Z', 'app-not-running', '2026-11-29T08:00:00.000Z')").run(id);
  const reply = await hosted.call("GET", `/projects/${project}/dashboard`);
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  assert.ok(!("schedule" in reply.json), Object.keys(reply.json).join());
});

test("AC34, AC35 (route): the missed night and the stale suite come in schedule.items, missed first", async () => {
  const project = local.project("Route items " + counter++);
  const id = local.suite(project, "Smoke");
  saveSchedule(local.db, id, { enabled: true, time: "02:00" }, new Date(Date.now() - 3 * DAY - HOUR));
  const due = "2026-11-29T01:00:00.000Z";
  local.db.prepare("INSERT INTO schedule_occurrences (suite_id, date, due_at, missed, created_at) VALUES (?, '2026-11-29', ?, 'queue-full', ?)").run(id, due, due);
  const reply = await local.call("GET", `/projects/${project}/dashboard`);
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  assert.deepEqual(reply.json.schedule.items.map((item: Json) => item.kind), ["missed", "stale"]);
  assert.deepEqual(reply.json.schedule.items[0], { kind: "missed", suiteId: id, suiteName: "Smoke", date: "2026-11-29", time: hhmm(new Date(due)), reason: "queue-full" });
  assert.deepEqual([reply.json.schedule.items[1].suiteName, reply.json.schedule.items[1].days], ["Smoke", 3]);
  // CI uploads a passed run for the suite: the stale item goes, the missed one stays (no later row).
  ingestResults(local.db, project, { label: "Pipeline", suiteId: id, results: [result("passed")] });
  const uploaded = await local.call("GET", `/projects/${project}/dashboard`);
  assert.deepEqual(uploaded.json.schedule.items.map((item: Json) => item.kind), ["missed"]);
});

test("AC28, AC29 (settings): the settings answer lists schedule.missed second to last (TB-083b: quarantine.expiring is last) and on, a PUT switches it off and on again, and nothing else moves", async () => {
  const initial = await local.call("GET", "/notifications/settings");
  assert.equal(initial.status, 200);
  assert.equal(Object.keys(initial.json.kinds).at(-2), "schedule.missed");
  assert.equal(Object.keys(initial.json.kinds).at(-1), "quarantine.expiring");
  assert.equal(initial.json.kinds["schedule.missed"], true);
  const off = await local.call("PUT", "/notifications/settings", { kinds: { "schedule.missed": false } });
  assert.deepEqual(off.json.kinds, { ...initial.json.kinds, "schedule.missed": false });
  const on = await local.call("PUT", "/notifications/settings", { kinds: { "schedule.missed": true } });
  assert.deepEqual(on.json.kinds, initial.json.kinds);
  const hostedSettings = await hosted.call("GET", "/notifications/settings");
  assert.deepEqual([hostedSettings.status, hostedSettings.json.error], [404, "not-found"], "hosted has no notifications at all");
});
