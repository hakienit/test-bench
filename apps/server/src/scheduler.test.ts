// TB-078 (ADR 0065): the Scheduler's start rules (decision 6), its catch-all, and the run's scheduled flag and turn
// re-check (decision 9). Acceptance tests over HTTP are in tb078-schedule.test.ts.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createEnvironment,
  createProject,
  createRepository,
  createRun,
  claimOccurrence,
  createSuite,
  type Db,
  enableNotifications,
  getRun,
  InputError,
  listAudit,
  openDb,
  prepareDataDir,
  saveSchedule,
  updateEnvironment,
  withActor,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { HttpError } from "./http.ts";
import { RunManager } from "./runs.ts";
import { Scheduler } from "./scheduler.ts";

const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
const ZONE = "Europe/Berlin";
// 01:00 in Berlin on 2026-11-30 (UTC+1); a schedule at 02:00 is due at 01:00Z.
const SAVED = new Date("2026-11-30T00:00:00.000Z");
const DUE = new Date("2026-11-30T01:00:00.000Z");
const TARGETS = [
  { id: "a", label: "Alpha", args: [] },
  { id: "b", label: "Beta", args: [] },
];

let base: string;
let dataDir: string;
let db: Db;
let vault: Vault;
let projectId: string;
let counter = 0;
const pushed: Array<{ kind: string; link: string | null } | null> = [];

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb078-scheduler-"));
  dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  enableNotifications(db, { changed: (created) => pushed.push(created && { kind: created.kind, link: created.link }) });
  vault = Vault.open(db, new MemoryProvider());
  projectId = createProject(db, { name: "Scheduler" }).id;
});

after(async () => {
  db.close();
  await rm(base, { recursive: true, force: true });
});

/** A suite with a schedule at 02:00 saved at SAVED; created in the order of the calls. */
function scheduled(extra: Record<string, unknown> = {}, schedule: Record<string, unknown> = {}) {
  const suite = createSuite(db, projectId, { name: "Suite " + ++counter, kind: "vitest", targets: TARGETS, ...extra });
  saveSchedule(db, suite.id, { enabled: true, time: "02:00", target: "a", ...schedule }, SAVED, ZONE);
  return suite;
}

const occurrence = (suiteId: string) => {
  const row = db.prepare("SELECT run_id AS runId, missed FROM schedule_occurrences WHERE suite_id = ?").get(suiteId) as { runId: string | null; missed: string | null } | undefined;
  return row && { ...row };
};

/** A stand-in queue: records each call, creates a real run row (the occurrence references it) or throws `fail(suiteId)`. */
function standIn(fail: (suiteId: string) => unknown = () => undefined) {
  const calls: Array<Record<string, unknown>> = [];
  const runs = {
    enqueue(input: Parameters<RunManager["enqueue"]>[0]) {
      calls.push({ ...input });
      const error = fail(input.suiteId);
      if (error) throw error;
      return createRun(db, { projectId, suiteId: input.suiteId, label: input.label ?? "", status: "cancelled" });
    },
  };
  return { runs, calls };
}

/** Runs `work` with only these suites' schedules on: the others are switched off meanwhile. */
async function only<T>(suiteIds: string[], work: () => T): Promise<Awaited<T>> {
  const others = db.prepare("SELECT suite_id AS id FROM schedules WHERE enabled = 1").all() as Array<{ id: string }>;
  const off = others.filter((row) => !suiteIds.includes(row.id)).map((row) => row.id);
  for (const id of off) db.prepare("UPDATE schedules SET enabled = 0 WHERE suite_id = ?").run(id);
  try {
    return await work();
  } finally {
    for (const id of off) db.prepare("UPDATE schedules SET enabled = 1 WHERE suite_id = ?").run(id);
  }
}

/** One check of only these suites. */
const checkOnly = (runs: Pick<RunManager, "enqueue">, suiteIds: string[], at = DUE) =>
  only(suiteIds, () => new Scheduler(db, runs, { now: () => at, timeZone: ZONE }).check());

test("decision 6: enqueue's refusals map to their reasons; an unknown throw is start-failed (code only on stderr) and the next suite still starts", async (t) => {
  const throws: Record<string, unknown> = {};
  const suites = [
    ["queue-full", new InputError("queue", "queue-full")],
    ["repository-not-ready", new HttpError(409, "repository-not-ready")],
    ["production-confirmation-needed", new HttpError(409, "production-confirmation-required")],
    ["target-missing", new InputError("target", "invalid")],
    ["start-failed", new Error("secret detail /home/someone")],
  ].map(([reason, error]) => {
    const suite = scheduled();
    throws[suite.id] = error;
    return { reason, id: suite.id };
  });
  const last = scheduled();
  const { runs, calls } = standIn((id) => throws[id]);
  const written: string[] = [];
  t.mock.method(process.stderr, "write", (line: string) => (written.push(line), true));
  await checkOnly(runs, [...suites.map((suite) => suite.id), last.id]);
  t.mock.restoreAll();
  for (const suite of suites) assert.deepEqual(occurrence(suite.id), { runId: null, missed: suite.reason }, suite.reason);
  assert.equal(calls.length, 6, "each due suite reached enqueue once, in creation order");
  assert.ok(occurrence(last.id)?.runId, "the suite after the unknown throw was started");
  assert.deepEqual(written, ["scheduler: start-failed\n"], "one line, the code only");
});

test("decision 6: target-missing wins over suite-busy, and suite-busy is checked before enqueue", async () => {
  const gone = scheduled();
  db.prepare("UPDATE suites SET targets = ? WHERE id = ?").run(JSON.stringify([{ id: "c", label: "C", args: [] }]), gone.id);
  createRun(db, { projectId, suiteId: gone.id, label: "busy", status: "queued" });
  const busy = scheduled();
  createRun(db, { projectId, suiteId: busy.id, label: "busy", status: "running" });
  const { runs, calls } = standIn();
  await checkOnly(runs, [gone.id, busy.id]);
  assert.deepEqual(occurrence(gone.id), { runId: null, missed: "target-missing" });
  assert.deepEqual(occurrence(busy.id), { runId: null, missed: "suite-busy" });
  assert.equal(calls.length, 0);
});

test("decision 6: the call has the scheduled flag and no label (enqueue builds it), options or worktree; confirmProduction only from a valid stored confirmation", async () => {
  const plain = scheduled({}, { target: "b" });
  const prod = createEnvironment(db, projectId, { name: "prod " + counter, baseUrl: "https://prod.example.test", production: true });
  const confirmed = scheduled({ environmentId: prod.id }, { confirmProduction: prod.id });
  const voidProd = createEnvironment(db, projectId, { name: "void " + counter, baseUrl: "https://void.example.test", production: true });
  const voided = scheduled({ environmentId: voidProd.id }, { confirmProduction: voidProd.id });
  // Off and on again: the trigger voided it, and the mark coming back does not revive it.
  updateEnvironment(db, voidProd.id, { production: false });
  updateEnvironment(db, voidProd.id, { production: true });
  const { runs, calls } = standIn();
  await checkOnly(runs, [plain.id, confirmed.id, voided.id]);
  assert.deepEqual(calls, [
    { suiteId: plain.id, target: "b", scheduled: true, confirmProduction: undefined },
    { suiteId: confirmed.id, target: "a", scheduled: true, confirmProduction: prod.id },
  ]);
  assert.deepEqual(occurrence(voided.id), { runId: null, missed: "production-confirmation-needed" });
});

test("decision 5: a late occurrence is missed app-not-running and never started; a stopped Scheduler checks nothing", async () => {
  const late = scheduled();
  const { runs, calls } = standIn();
  await checkOnly(runs, [late.id], new Date(DUE.getTime() + 121_000));
  assert.deepEqual(occurrence(late.id), { runId: null, missed: "app-not-running" });
  const later = scheduled();
  const stopped = new Scheduler(db, runs, { now: () => DUE, timeZone: ZONE });
  stopped.stop();
  stopped.start(60_000);
  stopped.check();
  assert.equal(occurrence(later.id), undefined);
  assert.equal(calls.length, 0);
});

/** The suite's schedule.missed notices, oldest first. */
const missedNotices = (suiteId: string) =>
  (db.prepare("SELECT text, project_id AS projectId FROM notifications WHERE kind = 'schedule.missed' AND object_id = ? ORDER BY id").all(suiteId) as Array<{ text: string; projectId: string }>).map((row) => ({ ...row }));

/** A suite whose 02:00 schedule was saved at `saved`. */
function savedAt(saved: string) {
  const suite = createSuite(db, projectId, { name: "Notice " + ++counter, kind: "vitest", targets: TARGETS });
  saveSchedule(db, suite.id, { enabled: true, time: "02:00", target: "a" }, new Date(saved), ZONE);
  return suite;
}

// 10:00 in Berlin on 2026-11-30: the 02:00 night of that date is late, so it is missed, not started.
const MORNING = new Date("2026-11-30T09:00:00.000Z");

test("TB-078b decision 2: one notice per suite per check with that suite's count, in suite order; a second check adds none", async () => {
  const three = savedAt("2026-11-27T12:00:00.000Z"); // nights of 28, 29 and 30 Nov
  const one = savedAt("2026-11-29T12:00:00.000Z"); // the night of 30 Nov
  const { runs, calls } = standIn();
  pushed.length = 0;
  await checkOnly(runs, [three.id, one.id], MORNING);
  assert.deepEqual(missedNotices(three.id), [{ text: `${three.name}: 3 scheduled runs missed`, projectId }]);
  assert.deepEqual(missedNotices(one.id), [{ text: `${one.name}: 1 scheduled run missed`, projectId }]);
  assert.deepEqual(pushed, [
    { kind: "schedule.missed", link: "overview?project=" + projectId },
    { kind: "schedule.missed", link: "overview?project=" + projectId },
  ]);
  assert.equal(calls.length, 0, "nothing started");
  await checkOnly(runs, [three.id, one.id], new Date(MORNING.getTime() + 30_000));
  assert.equal(missedNotices(three.id).length, 1);
  assert.equal(missedNotices(one.id).length, 1);
});

test("TB-078b decision 2: an on-time refusal counts as one, a started run counts none, and a date that already has a row is not pending, so not counted", async () => {
  const busy = savedAt("2026-11-29T12:00:00.000Z");
  createRun(db, { projectId, suiteId: busy.id, label: "busy", status: "running" });
  const started = savedAt("2026-11-29T12:00:00.000Z");
  const claimed = savedAt("2026-11-28T12:00:00.000Z"); // nights of 29 and 30 Nov
  assert.ok(claimOccurrence(db, { suiteId: claimed.id, date: "2026-11-29", dueAt: "2026-11-29T01:00:00.000Z" }, DUE));
  const { runs } = standIn();
  await checkOnly(runs, [busy.id, started.id], DUE);
  assert.deepEqual(missedNotices(busy.id).map((row) => row.text), [`${busy.name}: 1 scheduled run missed`]);
  assert.deepEqual(missedNotices(started.id), []);
  await checkOnly(runs, [claimed.id], MORNING);
  assert.deepEqual(missedNotices(claimed.id).map((row) => row.text), [`${claimed.name}: 1 scheduled run missed`]);
});

test("TB-078b decision 2: a date claimed by someone else between the pending read and the claim is not counted", async () => {
  const raced = savedAt("2026-11-29T12:00:00.000Z"); // only the night of 30 Nov is due at MORNING
  const other = savedAt("2026-11-29T12:00:00.000Z");
  // The pending query reads taken dates with `due_at >= ?`: right after it answers, another writer takes the raced suite's date.
  const rival = () => claimOccurrence(db, { suiteId: raced.id, date: "2026-11-30", dueAt: "2026-11-30T01:00:00.000Z" }, MORNING);
  const spy = new Proxy(db, {
    get(target, name) {
      const value = Reflect.get(target, name);
      if (typeof value !== "function") return value;
      if (name !== "prepare") return value.bind(target);
      return (sql: string) => {
        const statement = target.prepare(sql);
        if (!sql.includes("due_at >= ?")) return statement;
        return new Proxy(statement, {
          get(inner, method) {
            const member = Reflect.get(inner, method);
            if (typeof member !== "function") return member;
            return (...args: unknown[]) => {
              const answer = member.apply(inner, args);
              if (method === "all") assert.ok(rival(), "the rival claim took the date");
              return answer;
            };
          },
        });
      };
    },
  }) as Db;
  enableNotifications(spy); // notifications are enabled per handle, and the proxy is another one
  const { runs } = standIn();
  await only([raced.id, other.id], () => new Scheduler(spy, runs, { now: () => MORNING, timeZone: ZONE }).check());
  assert.deepEqual(occurrence(raced.id), { runId: null, missed: null }, "the rival's claim is untouched: this check did not settle it");
  assert.deepEqual(missedNotices(raced.id), [], "counting before the claim would have written a notice for a night it did not record");
  assert.deepEqual(missedNotices(other.id).map((row) => row.text), [`${other.name}: 1 scheduled run missed`], "the next suite is still counted");
});

test("TB-078b decision 2: a failing notice write changes no recorded night and stops no other suite", async (t) => {
  const first = savedAt("2026-11-29T12:00:00.000Z");
  const second = savedAt("2026-11-29T12:00:00.000Z");
  const { runs } = standIn();
  const written: string[] = [];
  t.mock.method(process.stderr, "write", (line: string) => (written.push(line), true));
  db.exec("CREATE TEMP TRIGGER fail_notice BEFORE INSERT ON main.notifications BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  try {
    await checkOnly(runs, [first.id, second.id], MORNING);
  } finally {
    db.exec("DROP TRIGGER temp.fail_notice");
  }
  t.mock.restoreAll();
  assert.deepEqual(occurrence(first.id), { runId: null, missed: "app-not-running" });
  assert.deepEqual(occurrence(second.id), { runId: null, missed: "app-not-running" });
  assert.deepEqual(written, ["notifications: write-failed\n", "notifications: write-failed\n"]);
  assert.deepEqual(missedNotices(first.id), []);
});

/** Makes every write of this kind to schedule_occurrences fail until the returned function is called. */
function failing(kind: "INSERT" | "UPDATE") {
  db.exec(`CREATE TEMP TRIGGER fail_occurrence BEFORE ${kind} ON main.schedule_occurrences BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  return () => db.exec("DROP TRIGGER temp.fail_occurrence");
}

test("claim before enqueue: a failed settle leaves the claim, logs record-failed, and a check 30 s later never starts the date again", async (t) => {
  const suite = scheduled();
  const { runs, calls } = standIn();
  const written: string[] = [];
  t.mock.method(process.stderr, "write", (line: string) => (written.push(line), true));
  const restore = failing("UPDATE");
  try {
    await checkOnly(runs, [suite.id]);
  } finally {
    restore();
  }
  await checkOnly(runs, [suite.id], new Date(DUE.getTime() + 30_000));
  t.mock.restoreAll();
  assert.equal(calls.length, 1, "one enqueue");
  assert.deepEqual(occurrence(suite.id), { runId: null, missed: null }, "the claim stays unsettled");
  assert.deepEqual(written, ["scheduler: record-failed\n"]);
});

test("a failed claim starts nothing (record-failed); a failed read of the schedules is check-failed; check never throws", async (t) => {
  const suite = scheduled();
  const { runs, calls } = standIn();
  const written: string[] = [];
  t.mock.method(process.stderr, "write", (line: string) => (written.push(line), true));
  const restore = failing("INSERT");
  try {
    await checkOnly(runs, [suite.id]);
  } finally {
    restore();
  }
  // An unknown zone makes the time math throw inside pendingOccurrences.
  await only([suite.id], () => new Scheduler(db, runs, { now: () => DUE, timeZone: "Not/A_Zone" }).check());
  t.mock.restoreAll();
  assert.equal(calls.length, 0);
  assert.equal(occurrence(suite.id), undefined);
  assert.deepEqual(written, ["scheduler: record-failed\n", "scheduler: check-failed\n"]);
});

test("decision 1: start() checks at once, then on each tick of its timer; nothing after stop()", async () => {
  const first = scheduled();
  const second = scheduled({}, { time: "02:01" });
  const third = scheduled({}, { time: "02:02" });
  let now = DUE;
  const { runs } = standIn();
  const scheduler = new Scheduler(db, runs, { now: () => now, timeZone: ZONE });
  await only([first.id, second.id, third.id], async () => {
    try {
      scheduler.start(10);
      assert.ok(occurrence(first.id)?.runId, "the first check runs before start() returns");
      assert.equal(occurrence(second.id), undefined);
      now = new Date(DUE.getTime() + 60_000);
      const end = Date.now() + 5_000;
      while (!occurrence(second.id) && Date.now() < end) await new Promise((done) => setTimeout(done, 10));
      assert.ok(occurrence(second.id)?.runId, "a later tick started the next one");
      scheduler.stop();
      now = new Date(DUE.getTime() + 120_000);
      await new Promise((done) => setTimeout(done, 60));
      assert.equal(occurrence(third.id), undefined, "no check after stop()");
    } finally {
      scheduler.stop();
    }
  });
});

test("decision 9: at its turn a scheduled production run needs a valid stored confirmation; a person's confirmed run does not", async () => {
  const manager = new RunManager(db, vault, dataDir);
  try {
    const prod = createEnvironment(db, projectId, { name: "turn " + counter, baseUrl: "https://turn.example.test", production: true });
    // No repository: a run that passes the turn's environment check ends repository-required right after it.
    const none = createSuite(db, projectId, { name: "Turn none " + counter, kind: "vitest", environmentId: prod.id });
    const kept = createSuite(db, projectId, { name: "Turn kept " + counter, kind: "vitest", environmentId: prod.id, targets: TARGETS });
    saveSchedule(db, kept.id, { enabled: true, time: "02:00", confirmProduction: prod.id }, SAVED, ZONE);
    const ended = async (suiteId: string, scheduled?: true) => {
      const run = manager.enqueue({ suiteId, confirmProduction: prod.id, ...(scheduled ? { scheduled } : {}) });
      await manager.whenIdle();
      return getRun(db, run.id);
    };
    assert.equal((await ended(none.id, true)).errorCode, "production-confirmation-required", "no stored confirmation");
    const person = await ended(none.id);
    assert.equal(person.errorCode, "repository-required", "a person's run keeps ADR 0034 as it was");
    assert.equal(person.label, none.name, "no suffix on a person's run");
    const kept1 = await ended(kept.id, true);
    assert.equal(kept1.errorCode, "repository-required", "a valid stored confirmation passes");
    assert.equal(kept1.label, kept.name + " · Alpha · scheduled", "enqueue's default label, with the scope and the suffix");
  } finally {
    await manager.stop();
  }
});

test("decisions 6, 9, 11: a scheduled run really starts as the system, and run.start says scheduled", async () => {
  const manager = new RunManager(db, vault, dataDir);
  try {
    const repositoryId = createRepository(db, projectId, { name: "sample " + counter, location: SAMPLE }).id;
    const suite = scheduled({ repositoryId, targets: [{ id: "all", label: "All", args: [] }] }, { target: "all" });
    // Called from a person's context: the start is still the system's.
    await withActor({ kind: "local", id: null, name: "Tester" }, () => checkOnly(manager, [suite.id]));
    const runId = occurrence(suite.id)?.runId;
    assert.ok(runId, "queued");
    assert.equal(getRun(db, runId).label, suite.name + " · scheduled");
    await manager.whenIdle();
    const start = listAudit(db, 500).find((entry) => entry.action === "run.start" && entry.target === runId);
    assert.equal(start?.detail.scheduled, true);
    assert.deepEqual(start?.actor, { kind: "system", id: null, name: "" });
    assert.deepEqual(getRun(db, runId).options, {});
    assert.equal(getRun(db, runId).worktree, null);
  } finally {
    await manager.stop();
  }
});
