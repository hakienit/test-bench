import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  claimOccurrence,
  ConflictError,
  createEnvironment,
  createProject,
  createRun,
  createSuite,
  deleteSuite,
  dueAt,
  getSchedule,
  InputError,
  localDate,
  NotFoundError,
  openDb,
  pendingOccurrences,
  prepareDataDir,
  recordOccurrence,
  saveSchedule,
  settleOccurrence,
  scheduleConfirmation,
  updateEnvironment,
  updateSuite,
} from "./index.ts";

// TB-078 (ADR 0065): local time math, save and read, the stored production confirmation and its void triggers, which
// dates are due or missed, and the record of each date.

const BERLIN = "Europe/Berlin";
const at = (iso: string) => new Date(iso);

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-schedules-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  const project = createProject(db, { name: "Shop" });
  const live = createEnvironment(db, project.id, { name: "Live", baseUrl: "https://shop.example", production: true });
  const staging = createEnvironment(db, project.id, { name: "Staging", baseUrl: "https://staging.shop.example" });
  const targets = [
    { id: "all", label: "All", args: [] },
    { id: "smoke", label: "Smoke", args: ["--grep", "smoke"] },
  ];
  const suite = (name: string, environmentId: string | null = staging.id) => createSuite(db, project.id, { name, kind: "playwright", environmentId, targets });
  const column = (suiteId: string) =>
    (db.prepare("SELECT confirmed_environment_id AS id FROM schedules WHERE suite_id = ?").get(suiteId) as { id: string | null }).id;
  const rows = () => (db.prepare("SELECT count(*) AS n FROM schedules").get() as { n: number }).n;
  return { db, project, live, staging, suite, column, rows, close: () => (db.close(), rm(base, { recursive: true, force: true })) };
}

test("dueAt: a normal day, the skipped hour and the repeated hour (Europe/Berlin)", () => {
  assert.equal(dueAt("2026-11-30", "02:00", BERLIN).toISOString(), "2026-11-30T01:00:00.000Z");
  // 02:00 to 03:00 does not exist: due when the clock first reads 03:00.
  assert.equal(dueAt("2026-03-29", "02:30", BERLIN).toISOString(), "2026-03-29T01:00:00.000Z");
  assert.equal(dueAt("2026-03-29", "02:00", BERLIN).toISOString(), "2026-03-29T01:00:00.000Z");
  assert.equal(dueAt("2026-03-29", "03:00", BERLIN).toISOString(), "2026-03-29T01:00:00.000Z");
  // 02:30 happens twice: the first one.
  assert.equal(dueAt("2026-10-25", "02:30", BERLIN).toISOString(), "2026-10-25T00:30:00.000Z");
  assert.equal(dueAt("2026-06-01", "00:00", BERLIN).toISOString(), "2026-05-31T22:00:00.000Z");
});

test("dueAt: a zone without summer time and a zone far from UTC", () => {
  assert.equal(dueAt("2026-11-30", "02:00", "Asia/Ho_Chi_Minh").toISOString(), "2026-11-29T19:00:00.000Z");
  assert.equal(dueAt("2026-11-30", "23:59", "Asia/Ho_Chi_Minh").toISOString(), "2026-11-30T16:59:00.000Z");
  // Auckland skips 02:00 to 03:00 (+12 to +13) on 2026-09-27; the offset is past 12 hours.
  assert.equal(dueAt("2026-09-27", "02:30", "Pacific/Auckland").toISOString(), "2026-09-26T14:00:00.000Z");
  assert.equal(dueAt("2026-09-28", "02:30", "Pacific/Auckland").toISOString(), "2026-09-27T13:30:00.000Z");
  assert.equal(dueAt("2026-11-30", "07:15", "UTC").toISOString(), "2026-11-30T07:15:00.000Z");
});

test("localDate: the local calendar date around midnight", () => {
  assert.equal(localDate(at("2026-11-29T22:59:59.999Z"), BERLIN), "2026-11-29");
  assert.equal(localDate(at("2026-11-29T23:00:00.000Z"), BERLIN), "2026-11-30");
  assert.equal(localDate(at("2026-11-29T16:59:59.000Z"), "Asia/Ho_Chi_Minh"), "2026-11-29");
  assert.equal(localDate(at("2026-11-29T17:00:00.000Z"), "Asia/Ho_Chi_Minh"), "2026-11-30");
});

test("saveSchedule: refuses each bad field in order and stores nothing", async () => {
  const t = await setup();
  try {
    const { id } = t.suite("Nightly");
    const now = at("2026-11-30T09:00:00Z");
    const refused = (input: unknown, field: string) =>
      assert.throws(() => saveSchedule(t.db, id, input, now, BERLIN), (error: unknown) => error instanceof InputError && error.field === field && error.code === "invalid");
    for (const time of ["", "24:00", "7:5", "02:60", "2:00", "02:00:00", " 02:00", 200]) refused({ enabled: true, time }, "time");
    refused(null, "enabled");
    refused({ enabled: "true", time: "02:00" }, "enabled");
    refused({ enabled: true, time: "24:00", target: "nope" }, "time");
    refused({ enabled: true, time: "02:00", target: "nope" }, "target");
    refused({ enabled: true, time: "02:00", target: 1 }, "target");
    for (const confirmProduction of ["", "x".repeat(101), 5, null]) refused({ enabled: true, time: "02:00", confirmProduction }, "confirmProduction");
    assert.equal(t.rows(), 0);
    assert.throws(() => saveSchedule(t.db, "missing", { enabled: true, time: "02:00" }, now, BERLIN), NotFoundError);
    assert.throws(() => getSchedule(t.db, "missing", now, BERLIN), NotFoundError);
    assert.equal(getSchedule(t.db, id, now, BERLIN), null);
  } finally {
    await t.close();
  }
});

test("saveSchedule: one row per suite, the default scope, the next run after the save and the audit row", async () => {
  const t = await setup();
  try {
    const { id } = t.suite("Nightly");
    const ten = at("2026-11-30T09:00:00Z"); // 10:00 in Berlin
    const first = saveSchedule(t.db, id, { enabled: true, time: "02:00" }, ten, BERLIN);
    assert.deepEqual(first, { suiteId: id, enabled: true, time: "02:00", target: "all", confirmed: false, savedAt: ten.toISOString(), nextRunAt: "2026-12-01T01:00:00.000Z", missed: [] });
    saveSchedule(t.db, id, { enabled: true, time: "03:00", target: "smoke" }, ten, BERLIN);
    // Absent target keeps the current one.
    const second = saveSchedule(t.db, id, { enabled: true, time: "09:00" }, ten, BERLIN);
    assert.equal(t.rows(), 1);
    assert.equal(second.target, "smoke");
    // 09:00 today is before the save: tomorrow.
    assert.equal(second.nextRunAt, "2026-12-01T08:00:00.000Z");
    assert.equal(saveSchedule(t.db, id, { enabled: true, time: "11:00" }, ten, BERLIN).nextRunAt, "2026-11-30T10:00:00.000Z");
    // The scope removed from the suite: an absent target falls back to the first one.
    updateSuite(t.db, id, { targets: [{ id: "all", label: "All", args: [] }] });
    assert.equal(saveSchedule(t.db, id, { enabled: true, time: "11:00" }, ten, BERLIN).target, "all");
    const off = saveSchedule(t.db, id, { enabled: false, time: "11:00" }, ten, BERLIN);
    assert.equal(off.nextRunAt, null);
    assert.equal(off.time, "11:00");
    // A date with a row is skipped by the next run.
    saveSchedule(t.db, id, { enabled: true, time: "11:00" }, ten, BERLIN);
    recordOccurrence(t.db, { suiteId: id, date: "2026-11-30", dueAt: "2026-11-30T10:00:00.000Z", missed: "suite-busy" }, ten);
    assert.equal(getSchedule(t.db, id, ten, BERLIN)!.nextRunAt, "2026-12-01T10:00:00.000Z");
    const audits = t.db.prepare("SELECT target, detail FROM audit_log WHERE action = 'schedule.update' ORDER BY id").all() as Array<{ target: string; detail: string }>;
    assert.equal(audits.length, 7);
    assert.equal(audits[0]!.target, id);
    assert.deepEqual(JSON.parse(audits[0]!.detail), { projectId: t.project.id, suite: "Nightly", time: "02:00", enabled: true, target: "all", confirmed: false });
  } finally {
    await t.close();
  }
});

test("saveSchedule: production needs the environment id to switch on, and only a production id is stored", async () => {
  const t = await setup();
  try {
    const { id } = t.suite("Live checks", t.live.id);
    const now = at("2026-11-30T09:00:00Z");
    for (const confirmProduction of [undefined, t.staging.id, "Live"])
      assert.throws(
        () => saveSchedule(t.db, id, { enabled: true, time: "02:00", confirmProduction }, now, BERLIN),
        (error: unknown) => error instanceof ConflictError && error.message === "production-confirmation-required",
      );
    assert.equal(t.rows(), 0);
    // Switching off needs no confirmation and stores none.
    assert.equal(saveSchedule(t.db, id, { enabled: false, time: "02:00", confirmProduction: "wrong" }, now, BERLIN).confirmed, false);
    assert.equal(t.column(id), null);
    const saved = saveSchedule(t.db, id, { enabled: true, time: "02:00", confirmProduction: t.live.id }, now, BERLIN);
    assert.equal(saved.confirmed, true);
    assert.equal(scheduleConfirmation(t.db, id), t.live.id);
    const audit = t.db.prepare("SELECT detail FROM audit_log WHERE action = 'schedule.update' ORDER BY id DESC").get() as { detail: string };
    assert.equal(JSON.parse(audit.detail).confirmed, true);
    // Switched on again without an id: a stored confirmation that is still valid is kept; a wrong id is still refused.
    const again = saveSchedule(t.db, id, { enabled: true, time: "03:00" }, now, BERLIN);
    assert.deepEqual([again.confirmed, again.time, t.column(id)], [true, "03:00", t.live.id]);
    assert.throws(() => saveSchedule(t.db, id, { enabled: true, time: "03:00", confirmProduction: t.staging.id }, now, BERLIN), ConflictError);
    assert.equal(getSchedule(t.db, id, now, BERLIN)!.time, "03:00");
    // Voided (re-pointed away and back): no id is refused again, and the row is untouched.
    updateSuite(t.db, id, { environmentId: t.staging.id });
    updateSuite(t.db, id, { environmentId: t.live.id });
    assert.throws(() => saveSchedule(t.db, id, { enabled: true, time: "04:00" }, now, BERLIN), ConflictError);
    assert.equal(getSchedule(t.db, id, now, BERLIN)!.time, "03:00");
    // Off without an id clears it.
    saveSchedule(t.db, id, { enabled: true, time: "03:00", confirmProduction: t.live.id }, now, BERLIN);
    assert.deepEqual([saveSchedule(t.db, id, { enabled: false, time: "03:00" }, now, BERLIN).confirmed, t.column(id)], [false, null]);
    // A non-production environment never stores a confirmation.
    const other = t.suite("Staging checks");
    assert.equal(saveSchedule(t.db, other.id, { enabled: true, time: "02:00", confirmProduction: t.staging.id }, now, BERLIN).confirmed, false);
    assert.equal(t.column(other.id), null);
    const none = t.suite("No environment", null);
    assert.equal(saveSchedule(t.db, none.id, { enabled: true, time: "02:00" }, now, BERLIN).confirmed, false);
  } finally {
    await t.close();
  }
});

test("triggers: re-pointing the suite, dropping the production mark or changing the base URL voids the confirmation", async () => {
  const t = await setup();
  try {
    const now = at("2026-11-30T09:00:00Z");
    const triggers = t.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'schedules_void_%' ORDER BY name").all() as Array<{ name: string }>;
    assert.deepEqual(triggers.map((row) => row.name), ["schedules_void_on_environment", "schedules_void_on_suite_environment"]);
    const { id } = t.suite("Live checks", t.live.id);
    const confirm = () => saveSchedule(t.db, id, { enabled: true, time: "02:00", confirmProduction: t.live.id }, now, BERLIN);
    confirm();
    // Saves that do not change the environment keep it.
    updateSuite(t.db, id, { name: "Live smoke" });
    updateSuite(t.db, id, { environmentId: t.live.id });
    updateEnvironment(t.db, t.live.id, { name: "Production" });
    updateEnvironment(t.db, t.live.id, { production: true });
    assert.equal(t.column(id), t.live.id);
    // Re-pointed away and back: void, and not revived.
    updateSuite(t.db, id, { environmentId: t.staging.id });
    updateSuite(t.db, id, { environmentId: t.live.id });
    assert.equal(t.column(id), null);
    assert.equal(getSchedule(t.db, id, now, BERLIN)!.confirmed, false);
    // Production mark off then on: void, and not revived.
    confirm();
    updateEnvironment(t.db, t.live.id, { production: false });
    updateEnvironment(t.db, t.live.id, { production: true });
    assert.equal(t.column(id), null);
    // 0 to 1 on another environment touches nothing.
    confirm();
    updateEnvironment(t.db, t.staging.id, { production: true });
    assert.equal(t.column(id), t.live.id);
    // Allowed origins widened, base URL unchanged: void.
    updateEnvironment(t.db, t.live.id, { allowedOrigins: ["https://cdn.shop.example"] });
    assert.equal(t.column(id), null);
    // Base URL change: void (raw SQL, so the origins stay the same and only the base URL clause can fire).
    confirm();
    t.db.prepare("UPDATE environments SET base_url = ? WHERE id = ?").run("https://new.shop.example/", t.live.id);
    assert.equal(t.column(id), null);
    // Deleting the environment clears it through the foreign key.
    confirm();
    t.db.prepare("DELETE FROM environments WHERE id = ?").run(t.live.id);
    assert.equal(t.column(id), null);
    assert.equal(scheduleConfirmation(t.db, id), null);
  } finally {
    await t.close();
  }
});

test("scheduleConfirmation: a stored id counts only while it is the suite's environment and production", async () => {
  const t = await setup();
  try {
    const now = at("2026-11-30T09:00:00Z");
    const { id } = t.suite("Live checks", t.live.id);
    assert.equal(scheduleConfirmation(t.db, id), null);
    saveSchedule(t.db, id, { enabled: true, time: "02:00", confirmProduction: t.live.id }, now, BERLIN);
    // Written around the triggers (raw SQL with the triggers gone) to prove the read checks both conditions itself.
    t.db.exec("DROP TRIGGER schedules_void_on_environment; DROP TRIGGER schedules_void_on_suite_environment");
    t.db.prepare("UPDATE environments SET production = 0 WHERE id = ?").run(t.live.id);
    assert.equal(scheduleConfirmation(t.db, id), null);
    t.db.prepare("UPDATE environments SET production = 1 WHERE id = ?").run(t.live.id);
    assert.equal(scheduleConfirmation(t.db, id), t.live.id);
    t.db.prepare("UPDATE suites SET environment_id = ? WHERE id = ?").run(t.staging.id, id);
    assert.equal(scheduleConfirmation(t.db, id), null);
  } finally {
    await t.close();
  }
});

test("pendingOccurrences: dates after the save and by now, the 7 latest, on time within 2 minutes, recorded dates skipped", async () => {
  const t = await setup();
  try {
    const zeta = t.suite("Zeta");
    const alpha = t.suite("Alpha");
    const saved = at("2026-11-20T09:00:00Z"); // 10:00 Berlin, after 02:00 that day
    saveSchedule(t.db, zeta.id, { enabled: true, time: "02:00" }, saved, BERLIN);
    saveSchedule(t.db, alpha.id, { enabled: true, time: "02:00", target: "smoke" }, saved, BERLIN);
    const dates = (now: Date, suiteId = zeta.id) => pendingOccurrences(t.db, now, BERLIN).filter((item) => item.suiteId === suiteId).map((item) => item.date);
    // Nothing before the save counts.
    assert.deepEqual(pendingOccurrences(t.db, at("2026-11-20T23:00:00Z"), BERLIN), []);
    // Three nights closed: three dates, oldest first, none on time.
    const three = pendingOccurrences(t.db, at("2026-11-23T08:00:00Z"), BERLIN);
    assert.deepEqual(three.filter((item) => item.suiteId === zeta.id).map((item) => [item.date, item.dueAt, item.onTime]), [
      ["2026-11-21", "2026-11-21T01:00:00.000Z", false],
      ["2026-11-22", "2026-11-22T01:00:00.000Z", false],
      ["2026-11-23", "2026-11-23T01:00:00.000Z", false],
    ]);
    // Suite creation order, not name order; each item carries its project and scope.
    assert.deepEqual(three.slice(0, 4).map((item) => item.suiteId), [zeta.id, zeta.id, zeta.id, alpha.id]);
    assert.deepEqual([three[3]!.projectId, three[3]!.target], [t.project.id, "smoke"]);
    // Ten nights: the 7 latest.
    assert.deepEqual(dates(at("2026-11-30T08:00:00Z")), ["2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30"]);
    // On time up to 2 minutes after the due instant.
    const onTime = (iso: string) => pendingOccurrences(t.db, at(iso), BERLIN).find((item) => item.suiteId === zeta.id && item.date === "2026-11-30")!.onTime;
    assert.equal(onTime("2026-11-30T01:00:00Z"), true);
    assert.equal(onTime("2026-11-30T01:02:00Z"), true);
    assert.equal(onTime("2026-11-30T01:02:01Z"), false);
    assert.deepEqual(dates(at("2026-11-30T00:59:59Z")).at(-1), "2026-11-29");
    // A recorded date is never offered again, also with the clock set back.
    assert.equal(recordOccurrence(t.db, { suiteId: zeta.id, date: "2026-11-30", dueAt: "2026-11-30T01:00:00.000Z", missed: "queue-full" }, at("2026-11-30T01:00:00Z")), true);
    assert.equal(dates(at("2026-11-30T01:01:00Z")).includes("2026-11-30"), false);
    assert.equal(dates(at("2026-11-30T01:00:30Z")).includes("2026-11-30"), false);
    assert.equal(dates(at("2026-11-30T01:01:00Z"), alpha.id).includes("2026-11-30"), true);
    // Disabled schedules have nothing pending; a save restarts the count.
    saveSchedule(t.db, alpha.id, { enabled: false, time: "02:00" }, at("2026-11-30T01:00:30Z"), BERLIN);
    assert.deepEqual(dates(at("2026-12-02T08:00:00Z"), alpha.id), []);
    saveSchedule(t.db, alpha.id, { enabled: true, time: "02:00" }, at("2026-12-01T01:00:00Z"), BERLIN);
    // Due exactly at the save: not after it.
    assert.deepEqual(dates(at("2026-12-02T08:00:00Z"), alpha.id), ["2026-12-02"]);
  } finally {
    await t.close();
  }
});

test("pendingOccurrences: a skipped hour is due at its end and a repeated hour gives one date", async () => {
  const t = await setup();
  try {
    const { id } = t.suite("Nightly");
    saveSchedule(t.db, id, { enabled: true, time: "02:30" }, at("2026-03-28T12:00:00Z"), BERLIN);
    assert.deepEqual(pendingOccurrences(t.db, at("2026-03-29T00:59:00Z"), BERLIN), []);
    assert.deepEqual(pendingOccurrences(t.db, at("2026-03-29T01:00:00Z"), BERLIN).map((item) => [item.date, item.onTime]), [["2026-03-29", true]]);
    saveSchedule(t.db, id, { enabled: true, time: "02:30" }, at("2026-10-24T12:00:00Z"), BERLIN);
    const first = pendingOccurrences(t.db, at("2026-10-25T00:30:00Z"), BERLIN);
    assert.deepEqual(first.map((item) => [item.date, item.onTime]), [["2026-10-25", true]]);
    recordOccurrence(t.db, { suiteId: id, date: first[0]!.date, dueAt: first[0]!.dueAt, missed: "start-failed" }, at("2026-10-25T00:30:00Z"));
    // The second 02:30 finds the date's row.
    assert.deepEqual(pendingOccurrences(t.db, at("2026-10-25T01:30:00Z"), BERLIN), []);
  } finally {
    await t.close();
  }
});

test("recordOccurrence: once per date, the run link, 30-day retention, missed rows read newest first, gone with the suite", async () => {
  const t = await setup();
  try {
    const { id } = t.suite("Nightly");
    const now = at("2026-11-30T09:00:00Z");
    saveSchedule(t.db, id, { enabled: true, time: "02:00" }, at("2026-10-01T09:00:00Z"), BERLIN);
    const run = createRun(t.db, { projectId: t.project.id, suiteId: id, label: "Nightly · scheduled" });
    const old = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
    t.db.prepare("INSERT INTO schedule_occurrences (suite_id, date, due_at, missed, created_at) VALUES (?, ?, ?, 'app-not-running', ?)").run(id, "2026-10-30", old(31), old(31));
    t.db.prepare("INSERT INTO schedule_occurrences (suite_id, date, due_at, missed, created_at) VALUES (?, ?, ?, 'app-not-running', ?)").run(id, "2026-11-01", old(29), old(29));
    // Left by a clock that ran ahead: a missed row over a day ahead goes, within a day stays; a run or a claim always stays.
    t.db.prepare("INSERT INTO schedule_occurrences (suite_id, date, due_at, missed, created_at) VALUES (?, ?, ?, 'app-not-running', ?)").run(id, "2026-12-02", old(-2), old(-2));
    t.db.prepare("INSERT INTO schedule_occurrences (suite_id, date, due_at, missed, created_at) VALUES (?, ?, ?, 'app-not-running', ?)").run(id, "2026-12-01", old(-0.5), old(-0.5));
    t.db.prepare("INSERT INTO schedule_occurrences (suite_id, date, due_at, run_id, created_at) VALUES (?, ?, ?, ?, ?)").run(id, "2026-12-03", old(-3), run.id, old(-3));
    t.db.prepare("INSERT INTO schedule_occurrences (suite_id, date, due_at, created_at) VALUES (?, ?, ?, ?)").run(id, "2026-12-04", old(-4), old(-4));
    assert.equal(recordOccurrence(t.db, { suiteId: id, date: "2026-11-30", dueAt: "2026-11-30T01:00:00.000Z", runId: run.id }, now), true);
    assert.equal(recordOccurrence(t.db, { suiteId: id, date: "2026-11-30", dueAt: "2026-11-30T01:00:00.000Z", missed: "queue-full" }, now), false);
    const stored = t.db.prepare("SELECT date, run_id, missed FROM schedule_occurrences WHERE suite_id = ? ORDER BY date").all(id) as Array<Record<string, unknown>>;
    assert.deepEqual(stored.map((row) => ({ ...row })), [
      { date: "2026-11-01", run_id: null, missed: "app-not-running" },
      { date: "2026-11-30", run_id: run.id, missed: null },
      { date: "2026-12-01", run_id: null, missed: "app-not-running" },
      { date: "2026-12-03", run_id: run.id, missed: null },
      { date: "2026-12-04", run_id: null, missed: null },
    ]);
    t.db.prepare("DELETE FROM schedule_occurrences WHERE date > '2026-11-30'").run();
    for (let day = 20; day <= 28; day++)
      recordOccurrence(t.db, { suiteId: id, date: `2026-11-${day}`, dueAt: `2026-11-${day}T01:00:00.000Z`, missed: "app-not-running" }, now);
    const missed = getSchedule(t.db, id, now, BERLIN)!.missed;
    assert.deepEqual(missed.map((item) => item.date), ["2026-11-28", "2026-11-27", "2026-11-26", "2026-11-25", "2026-11-24", "2026-11-23", "2026-11-22"]);
    assert.deepEqual(missed[0], { date: "2026-11-28", dueAt: "2026-11-28T01:00:00.000Z", reason: "app-not-running" });
    deleteSuite(t.db, id);
    assert.deepEqual({ ...t.db.prepare("SELECT (SELECT count(*) FROM schedules) AS s, (SELECT count(*) FROM schedule_occurrences) AS o").get() }, { s: 0, o: 0 });
  } finally {
    await t.close();
  }
});

test("claimOccurrence and settleOccurrence: a claimed date has a row but is not missed until settled, and settles once", async () => {
  const t = await setup();
  try {
    const { id } = t.suite("Nightly");
    saveSchedule(t.db, id, { enabled: true, time: "02:00" }, at("2026-11-29T09:00:00Z"), BERLIN);
    const now = at("2026-11-30T01:00:30Z");
    const due = { suiteId: id, date: "2026-11-30", dueAt: "2026-11-30T01:00:00.000Z" };
    assert.deepEqual(pendingOccurrences(t.db, now, BERLIN).map((item) => item.date), ["2026-11-30"]);
    assert.equal(claimOccurrence(t.db, due, now), true);
    assert.equal(claimOccurrence(t.db, due, now), false);
    assert.equal(recordOccurrence(t.db, { ...due, missed: "queue-full" }, now), false);
    assert.deepEqual(pendingOccurrences(t.db, now, BERLIN), []);
    const claimed = getSchedule(t.db, id, at("2026-11-30T00:30:00Z"), BERLIN)!;
    assert.deepEqual([claimed.missed, claimed.nextRunAt], [[], "2026-12-01T01:00:00.000Z"]);
    settleOccurrence(t.db, id, "2026-11-30", { missed: "suite-busy" });
    settleOccurrence(t.db, id, "2026-11-30", { missed: "queue-full" });
    assert.deepEqual(getSchedule(t.db, id, now, BERLIN)!.missed, [{ date: "2026-11-30", dueAt: "2026-11-30T01:00:00.000Z", reason: "suite-busy" }]);
    const run = createRun(t.db, { projectId: t.project.id, suiteId: id, label: "Nightly · scheduled" });
    const next = { suiteId: id, date: "2026-12-01", dueAt: "2026-12-01T01:00:00.000Z" };
    assert.equal(claimOccurrence(t.db, next, at("2026-12-01T01:00:00Z")), true);
    settleOccurrence(t.db, id, "2026-12-01", { runId: run.id });
    assert.deepEqual({ ...t.db.prepare("SELECT run_id, missed FROM schedule_occurrences WHERE date = '2026-12-01'").get() }, { run_id: run.id, missed: null });
  } finally {
    await t.close();
  }
});
