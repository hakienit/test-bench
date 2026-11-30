// TB-078a (ADR 0065): scheduled runs while the app is open. Criteria numbers are the spec's (1-27 and 39-45; notices and the
// Overview, 28-38, are slice b). Time is injected: every core call takes `now` and an explicit zone (Europe/Berlin), and the
// `Scheduler` gets `{ now, timeZone }`, so nothing sleeps and no test but the spawned-`main.ts` one reads the real clock. Runs wait in the real
// `RunManager` queue while a repository job holds the one launcher slot (as tb068-limits.test.ts); only the tests that must see
// `run.start` execute a real vitest run of the sample project. HTTP tests use one local and one hosted server in this process
// (as tb046-notifications.test.ts); the hosted "no timer" check spawns the real `main.ts`, because the wiring is in main.ts.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  bootstrapAdmin,
  createEnvironment,
  createProject,
  createRepository,
  createRun,
  createSuite,
  createUser,
  type Db,
  dueAt,
  getEnvironment,
  getRun,
  getSchedule,
  InputError,
  insertRepositoryClone,
  listAudit,
  localDate,
  localZone,
  MISSED_REASONS,
  openDb,
  prepareDataDir,
  recordOccurrence,
  saveSchedule,
  scheduleConfirmation,
  setMember,
  updateEnvironment,
  updateRepositoryClone,
  updateSuite,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { HttpError } from "./http.ts";
import { RunManager } from "./runs.ts";
import { Scheduler } from "./scheduler.ts";
import { createBenchServer } from "./server.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SAMPLE = resolve(HERE, "../../../examples/sample-project");
const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
// A URL, not a path: `--import` reads `D:\...` as a URL scheme on Windows.
const HOOK = new URL("./workspace-resolve.mjs", import.meta.url).href;
const PASSWORD = "temporary password 1";
const TZ = "Europe/Berlin";
// A winter night in Berlin (UTC+1): 02:00 local on 2026-11-30 is 01:00Z. SAVED is 21:00 local the evening before.
const SAVED = "2026-11-29T20:00:00Z";
const DUE = "2026-11-30T01:00:00Z";
const DATE = "2026-11-30";
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const at = (iso: string) => new Date(iso);
const plus = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();

// ---------------------------------------------------------------- one database, a real RunManager and an injected clock

interface Bench {
  db: Db;
  dir: string;
  runs: RunManager;
  project: string;
  repo: string;
  slot: string;
  release: () => void;
}

let base = "";
let counter = 0;
/** The key provider of each data directory: a restart opens the same vault key again. */
const providers = new Map<string, MemoryProvider>();

function hold(bench: Bench) {
  const held = new Promise<void>((done) => (bench.release = done));
  bench.runs.enqueueRepositoryJob(bench.slot, () => held, () => {});
}

/**
 * A fresh database. While `hold` is on (the default) a repository job holds the launcher slot, so runs only wait in the queue;
 * the folders are never read. `repoLocation` is the folder of the suites' repository.
 */
async function bench(options: { hold?: boolean; repoLocation?: string } = {}): Promise<Bench> {
  const dir = await prepareDataDir(join(base, "b" + counter++));
  const db = openDb(dir);
  const provider = new MemoryProvider();
  providers.set(dir, provider);
  const runs = new RunManager(db, Vault.open(db, provider), dir);
  const project = createProject(db, { name: "Shop" }).id;
  const repo = createRepository(db, project, { name: "web", location: options.repoLocation ?? base }).id;
  const slot = createRepository(db, project, { name: "slot", location: base }).id;
  const made: Bench = { db, dir, runs, project, repo, slot, release: () => {} };
  if (options.hold !== false) hold(made);
  return made;
}

async function close(made: Bench) {
  for (const id of made.runs.queued()) made.runs.cancel(id);
  made.release();
  await made.runs.stop();
  if (made.db.isOpen) made.db.close();
}

/** Runs `body` on a fresh bench and always closes it. */
async function scenario(options: Parameters<typeof bench>[0], body: (made: Bench) => Promise<void> | void) {
  const made = await bench(options);
  try {
    await body(made);
  } finally {
    await close(made);
  }
}

/** A restart: the queue is dropped (queued runs end `server-restarted`), the database is opened again, a new RunManager is built. */
async function restart(made: Bench, options: { hold?: boolean } = {}) {
  made.release();
  await made.runs.stop();
  made.db.close();
  made.db = openDb(made.dir);
  made.runs = new RunManager(made.db, Vault.open(made.db, providers.get(made.dir)!), made.dir);
  if (options.hold !== false) hold(made);
}

/** A clock the test moves by hand. */
function clock(start: string) {
  let now = start;
  return { now: () => at(now), timeZone: TZ, set: (iso: string) => void (now = iso) };
}

const suite = (made: Bench, name: string, extra: Record<string, unknown> = {}) => createSuite(made.db, made.project, { name, kind: "vitest", repositoryId: made.repo, ...extra }).id;
const live = (made: Bench, name = "live", extra: Record<string, unknown> = {}) =>
  createEnvironment(made.db, made.project, { name, baseUrl: `https://${name}.example.test/`, production: true, ...extra });
const save = (made: Bench, suiteId: string, input: Record<string, unknown>, when = SAVED) => saveSchedule(made.db, suiteId, input, at(when), TZ);
const view = (made: Bench, suiteId: string, when: string) => getSchedule(made.db, suiteId, at(when), TZ)!;
/** A suite with a 02:00 schedule saved at SAVED. */
const armed = (made: Bench, name: string, extra: Record<string, unknown> = {}, input: Record<string, unknown> = {}) => {
  const id = suite(made, name, extra);
  save(made, id, { enabled: true, time: "02:00", ...input });
  return id;
};
const rowsOf = (made: Bench, suiteId: string) =>
  made.db.prepare("SELECT date, run_id AS runId, missed FROM schedule_occurrences WHERE suite_id = ? ORDER BY date").all(suiteId).map((row) => ({ ...row })) as Array<{ date: string; runId: string | null; missed: string | null }>;
const runsOf = (made: Bench, suiteId: string) =>
  made.db.prepare("SELECT id, status, label, target, error_code AS errorCode FROM runs WHERE suite_id = ? ORDER BY created_at, rowid").all(suiteId).map((row) => ({ ...row })) as Array<{ id: string; status: string; label: string; target: string; errorCode: string | null }>;
const missed = (made: Bench, suiteId: string, when: string) => view(made, suiteId, when).missed.map((night) => [night.date, night.reason]);
const column = (made: Bench, suiteId: string) => (made.db.prepare("SELECT confirmed_environment_id AS id FROM schedules WHERE suite_id = ?").get(suiteId) as { id: string | null } | undefined)?.id;


// ---------------------------------------------------------------- save, read, validation (core, injected clock)

test("AC1, AC39: a saved schedule reads back after a restart (the database closed and opened again), a confirmation too", async () => {
  await scenario({}, async (made) => {
    const plain = suite(made, "Plain");
    assert.equal(getSchedule(made.db, plain, at(SAVED), TZ), null, "a suite that never had a schedule reads null");
    const saved = save(made, plain, { enabled: true, time: "02:00" });
    assert.deepEqual(
      { ...saved, savedAt: undefined },
      { suiteId: plain, enabled: true, time: "02:00", target: "all", confirmed: false, savedAt: undefined, nextRunAt: "2026-11-30T01:00:00.000Z", missed: [] },
    );
    assert.equal(saved.savedAt, at(SAVED).toISOString());
    const prod = live(made);
    const shop = suite(made, "Shop", { environmentId: prod.id });
    assert.equal(save(made, shop, { enabled: true, time: "03:15", confirmProduction: prod.id }).confirmed, true);
    assert.equal(scheduleConfirmation(made.db, shop), prod.id);

    await restart(made);
    assert.deepEqual(view(made, plain, SAVED), saved, "02:00 enabled after the restart, and nothing else changed");
    assert.equal(view(made, shop, SAVED).confirmed, true, "AC39: confirmed after the restart");
    assert.equal(view(made, shop, SAVED).time, "03:15");
    assert.equal(scheduleConfirmation(made.db, shop), prod.id);
  });
});

test("AC3: saving 03:00 over 02:00 leaves one schedule, 03:00", async () => {
  await scenario({}, (made) => {
    const id = suite(made, "Plain");
    save(made, id, { enabled: true, time: "02:00" });
    assert.equal(save(made, id, { enabled: true, time: "03:00" }).time, "03:00");
    assert.equal((made.db.prepare("SELECT COUNT(*) AS n FROM schedules WHERE suite_id = ?").get(id) as { n: number }).n, 1);
    assert.equal(view(made, id, SAVED).time, "03:00");
  });
});

test("AC2 (core): a bad time, enabled or target is refused with its field and nothing is stored; 00:00 and 23:59 are accepted", async () => {
  await scenario({}, (made) => {
    const id = suite(made, "Two", { targets: [{ id: "a", label: "A", args: [] }, { id: "b", label: "B", args: [] }] });
    for (const time of ["", "24:00", "7:5", "02:60", "2:00", "02:0", " 02:00", "02:00 ", "02-00", "ab:cd"])
      assert.throws(() => save(made, id, { enabled: true, time }), (error) => error instanceof InputError && error.field === "time", JSON.stringify(time));
    assert.throws(() => save(made, id, { enabled: "yes", time: "02:00" }), (error) => error instanceof InputError && error.field === "enabled");
    assert.throws(() => save(made, id, { enabled: true, time: "02:00", target: "nope" }), (error) => error instanceof InputError && error.field === "target");
    assert.throws(() => save(made, id, { enabled: true, time: "02:00", target: 5 }), (error) => error instanceof InputError && error.field === "target");
    assert.equal(getSchedule(made.db, id, at(SAVED), TZ), null, "nothing was stored");
    assert.equal(save(made, id, { enabled: true, time: "00:00" }).time, "00:00");
    assert.equal(save(made, id, { enabled: true, time: "23:59" }).time, "23:59");
  });
});

test("AC6 (core): the target defaults to the suite's first, then to the schedule's current one", async () => {
  await scenario({}, (made) => {
    const id = suite(made, "Two", { targets: [{ id: "a", label: "A", args: [] }, { id: "b", label: "B", args: [] }] });
    assert.equal(save(made, id, { enabled: true, time: "02:00" }).target, "a");
    assert.equal(save(made, id, { enabled: true, time: "02:00", target: "b" }).target, "b");
    assert.equal(save(made, id, { enabled: false, time: "03:00" }).target, "b", "absent keeps the current target");
  });
});

test("AC7 (core): on a production environment, a missing or wrong id is refused and nothing is stored; off needs no id and stores none; the right id is stored", async () => {
  await scenario({}, (made) => {
    const prod = live(made);
    const other = live(made, "second");
    const id = suite(made, "Shop", { environmentId: prod.id });
    for (const confirmProduction of [undefined, "x", other.id, prod.name])
      assert.throws(() => save(made, id, { enabled: true, time: "02:00", ...(confirmProduction === undefined ? {} : { confirmProduction }) }), (error) => /production-confirmation-required/.test(String((error as { code?: string }).code ?? (error as Error).message)), String(confirmProduction));
    assert.equal(getSchedule(made.db, id, at(SAVED), TZ), null, "nothing was stored");
    const off = save(made, id, { enabled: false, time: "02:00" });
    assert.deepEqual([off.enabled, off.confirmed, column(made, id)], [false, false, null], "switching off needs no typing and stores no confirmation");
    const wrongOff = save(made, id, { enabled: false, time: "02:00", confirmProduction: other.id });
    assert.deepEqual([wrongOff.confirmed, column(made, id)], [false, null], "a wrong id on a save that is off is not stored");
    assert.deepEqual([save(made, id, { enabled: true, time: "02:00", confirmProduction: prod.id }).confirmed, column(made, id)], [true, prod.id]);
    assert.deepEqual([save(made, id, { enabled: false, time: "02:00" }).confirmed, column(made, id)], [false, null], "off again clears it: it only stays when the right id is given");
  });
});

test("AC44: on a non-production or absent environment, a confirmation is never stored", async () => {
  await scenario({}, (made) => {
    const staging = createEnvironment(made.db, made.project, { name: "staging", baseUrl: "https://staging.example.test/" });
    const on = suite(made, "On staging", { environmentId: staging.id });
    const none = suite(made, "No environment");
    for (const id of [on, none]) {
      const saved = save(made, id, { enabled: true, time: "02:00", confirmProduction: staging.id });
      assert.deepEqual([saved.confirmed, column(made, id), scheduleConfirmation(made.db, id)], [false, null, null], id);
    }
  });
});

test("AC8: deleting the suite removes its schedule and its occurrences", async () => {
  await scenario({}, async (made) => {
    const id = armed(made, "Gone");
    const stays = armed(made, "Stays");
    const scheduler = new Scheduler(made.db, made.runs, clock("2026-11-30T08:00:00Z"));
    scheduler.check();
    assert.equal(rowsOf(made, id).length, 1);
    made.db.prepare("DELETE FROM suites WHERE id = ?").run(id);
    assert.equal((made.db.prepare("SELECT COUNT(*) AS n FROM schedules WHERE suite_id = ?").get(id) as { n: number }).n, 0);
    assert.deepEqual(rowsOf(made, id), []);
    assert.equal(rowsOf(made, stays).length, 1, "another suite keeps its own");
  });
});

test("the missed reasons are the seven of the contract", () => {
  assert.deepEqual([...MISSED_REASONS].sort(), ["app-not-running", "production-confirmation-needed", "queue-full", "repository-not-ready", "start-failed", "suite-busy", "target-missing"]);
});

// ---------------------------------------------------------------- the next run, save time and switching off

test("AC4: at 10:00, saving 09:00 reads tomorrow 09:00 and no check at 10:00 or 10:01 writes a row or starts a run", async () => {
  await scenario({}, (made) => {
    const ten = "2026-11-29T09:00:00Z"; // 10:00 in Berlin
    const id = suite(made, "Nightly");
    const saved = save(made, id, { enabled: true, time: "09:00" }, ten);
    assert.equal(saved.nextRunAt, "2026-11-30T08:00:00.000Z", "tomorrow 09:00 local");
    const scheduler = new Scheduler(made.db, made.runs, clock(ten));
    scheduler.check();
    const later = new Scheduler(made.db, made.runs, clock(plus(ten, 60_000)));
    later.check();
    assert.deepEqual(rowsOf(made, id), [], "no run and no missed entry for today");
    assert.deepEqual(runsOf(made, id), []);
    assert.deepEqual(view(made, id, plus(ten, 60_000)).missed, []);
  });
});

test("AC5: switched off nothing starts at its time and the time is kept; switched on again at 10:00 the rule of AC4 applies", async () => {
  await scenario({}, (made) => {
    const ten = "2026-11-29T09:00:00Z";
    const id = suite(made, "Nightly");
    const off = save(made, id, { enabled: false, time: "09:00" }, ten);
    assert.deepEqual([off.enabled, off.time, off.nextRunAt], [false, "09:00", null]);
    const scheduler = new Scheduler(made.db, made.runs, clock("2026-11-30T08:00:30Z")); // 09:00:30 local, tomorrow
    scheduler.check();
    assert.deepEqual([rowsOf(made, id), runsOf(made, id)], [[], []], "nothing starts while it is off, and nothing is missed");
    assert.deepEqual([view(made, id, "2026-11-30T08:00:30Z").time, view(made, id, "2026-11-30T08:00:30Z").enabled], ["09:00", false], "the time is kept");

    const tenNext = "2026-11-30T09:00:00Z"; // 10:00, after today's 09:00
    const on = save(made, id, { enabled: true, time: "09:00" }, tenNext);
    assert.equal(on.nextRunAt, "2026-12-01T08:00:00.000Z");
    new Scheduler(made.db, made.runs, clock(tenNext)).check();
    new Scheduler(made.db, made.runs, clock(plus(tenNext, 60_000))).check();
    assert.deepEqual([rowsOf(made, id), runsOf(made, id)], [[], []], "no run and no missed entry for the day it was switched on");
  });
});

// ---------------------------------------------------------------- start

test("AC12: at 02:00 one run is queued for the suite and scope and its label ends ' · scheduled'; the next run reads tomorrow", async () => {
  await scenario({}, (made) => {
    const single = armed(made, "Nightly");
    const multi = armed(made, "Checkout", { targets: [{ id: "a", label: "Alpha", args: [] }, { id: "b", label: "Beta", args: [] }] }, { target: "b" });
    new Scheduler(made.db, made.runs, clock(DUE)).check();
    assert.equal(made.runs.queued().length, 2);
    assert.deepEqual(runsOf(made, single).map((run) => [run.status, run.label, run.target]), [["queued", "Nightly · scheduled", "all"]]);
    assert.deepEqual(runsOf(made, multi).map((run) => [run.status, run.label, run.target]), [["queued", "Checkout · Beta · scheduled", "b"]]);
    assert.deepEqual(rowsOf(made, single), [{ date: DATE, runId: runsOf(made, single)[0]!.id, missed: null }]);
    assert.equal(view(made, single, DUE).nextRunAt, "2026-12-01T01:00:00.000Z", "today's date has a row, so the next is tomorrow");
  });
});

test("AC14: the check at 02:01, a restart at 02:00 and a clock set back and forward again never queue a second run", async () => {
  await scenario({}, async (made) => {
    const id = armed(made, "Nightly");
    const clk = clock(DUE);
    new Scheduler(made.db, made.runs, clk).check();
    assert.equal(runsOf(made, id).length, 1);
    clk.set(plus(DUE, 60_000));
    new Scheduler(made.db, made.runs, clk).check();
    assert.equal(runsOf(made, id).length, 1, "02:01: double tick");

    await restart(made);
    assert.deepEqual(runsOf(made, id).map((run) => run.status), ["cancelled"], "the queued run did not survive the restart (the date's row did)");
    new Scheduler(made.db, made.runs, clk).check();
    assert.equal(runsOf(made, id).length, 1, "a new Scheduler and RunManager on the same database queue nothing more");
    assert.equal(rowsOf(made, id).length, 1);

    clk.set("2026-11-30T00:58:00Z"); // 01:58 local: the clock set back from 02:05
    new Scheduler(made.db, made.runs, clk).check();
    clk.set("2026-11-30T01:05:00Z");
    new Scheduler(made.db, made.runs, clk).check();
    assert.equal(runsOf(made, id).length, 1, "set back and forward again");
    assert.equal(rowsOf(made, id).length, 1);
  });
});

test("AC14: a date that has a row (missed) is never started later, even if the clock reads on time again", async () => {
  await scenario({}, (made) => {
    const id = armed(made, "Nightly");
    const clk = clock("2026-11-30T01:30:00Z"); // 02:30 local: late, so missed
    new Scheduler(made.db, made.runs, clk).check();
    assert.deepEqual(missed(made, id, "2026-11-30T01:30:00Z"), [[DATE, "app-not-running"]]);
    clk.set(plus(DUE, 30_000));
    new Scheduler(made.db, made.runs, clk).check();
    assert.deepEqual(runsOf(made, id), [], "never run late");
  });
});

test("AC15: two suites due at 02:00 are queued in the order they were created, not by name", async () => {
  await scenario({}, (made) => {
    const zeta = armed(made, "Zeta");
    const alpha = armed(made, "Alpha");
    new Scheduler(made.db, made.runs, clock(DUE)).check();
    const queued = made.runs.queued();
    assert.equal(queued.length, 2);
    assert.deepEqual(queued, [runsOf(made, zeta)[0]!.id, runsOf(made, alpha)[0]!.id], "Zeta was created first");
  });
});

test("AC16: the scheduled run has no options and no worktree, on a plain and on a production environment with a valid confirmation", async () => {
  await scenario({}, (made) => {
    const plain = armed(made, "Plain");
    const prod = live(made);
    const shop = armed(made, "Shop", { environmentId: prod.id }, { confirmProduction: prod.id });
    new Scheduler(made.db, made.runs, clock(DUE)).check();
    for (const id of [plain, shop]) {
      const [run] = runsOf(made, id);
      assert.ok(run, "queued");
      const stored = getRun(made.db, run.id);
      assert.deepEqual(stored.options, {}, "no workers, retries or headed");
      assert.equal(stored.worktree, null);
      assert.equal(stored.caseFilter, null);
    }
    assert.equal(getRun(made.db, runsOf(made, shop)[0]!.id).environmentId, prod.id, "the suite's own environment");
  });
});

// ---------------------------------------------------------------- reasons a due night is missed

test("AC17: a suite whose environment turned production after the save has no run and one missed production-confirmation-needed", async () => {
  await scenario({}, (made) => {
    const env = createEnvironment(made.db, made.project, { name: "site", baseUrl: "https://site.example.test/" });
    const id = armed(made, "Shop", { environmentId: env.id });
    updateEnvironment(made.db, env.id, { production: true });
    new Scheduler(made.db, made.runs, clock(DUE)).check();
    assert.deepEqual(runsOf(made, id), []);
    assert.deepEqual(missed(made, id, DUE), [[DATE, "production-confirmation-needed"]]);
  });
});

test("AC18: with 20 runs queued the due one is missed queue-full; with 19 it is queued", async () => {
  await scenario({}, (made) => {
    const other = suite(made, "Other");
    const id = armed(made, "Due");
    for (let n = 0; n < 19; n++) made.runs.enqueue({ suiteId: other });
    new Scheduler(made.db, made.runs, clock(DUE)).check();
    assert.equal(runsOf(made, id).length, 1, "19 waiting: it takes the 20th place");
    assert.equal(made.runs.queued().length, 20);
  });
  await scenario({}, (made) => {
    const other = suite(made, "Other");
    const id = armed(made, "Due");
    for (let n = 0; n < 20; n++) made.runs.enqueue({ suiteId: other }); // the slot is held, so all 20 wait: other suites, so suite-busy does not apply
    new Scheduler(made.db, made.runs, clock(DUE)).check();
    assert.deepEqual(runsOf(made, id), []);
    assert.deepEqual(missed(made, id, DUE), [[DATE, "queue-full"]]);
    assert.equal(made.runs.queued().length, 20);
  });
});

test("AC19: a queued or a running run of the suite makes the due night missed suite-busy, and no second run is queued", async () => {
  await scenario({}, (made) => {
    const waiting = armed(made, "Waiting");
    const active = armed(made, "Active");
    const free = armed(made, "Free");
    made.runs.enqueue({ suiteId: waiting });
    createRun(made.db, { projectId: made.project, suiteId: active, label: "Active", status: "running" });
    new Scheduler(made.db, made.runs, clock(DUE)).check();
    assert.deepEqual(missed(made, waiting, DUE), [[DATE, "suite-busy"]]);
    assert.deepEqual(missed(made, active, DUE), [[DATE, "suite-busy"]]);
    assert.equal(runsOf(made, waiting).length, 1, "only the manual one");
    assert.equal(runsOf(made, active).length, 1, "only the seeded one");
    assert.deepEqual(missed(made, free, DUE), [], "a suite with no active run is not affected");
    assert.equal(runsOf(made, free).length, 1);
  });
});

test("AC20: a repository that is not ready (a clone with no commit, or one that is cloning) gives missed repository-not-ready and no run", async () => {
  await scenario({}, (made) => {
    const fresh = createRepository(made.db, made.project, { name: "fresh", location: base }).id;
    const later = createRepository(made.db, made.project, { name: "later", location: base }).id;
    insertRepositoryClone(made.db, fresh, { url: "git@gitlab.example.test:g/fresh.git", branch: null });
    insertRepositoryClone(made.db, later, { url: "git@gitlab.example.test:g/later.git", branch: null });
    updateRepositoryClone(made.db, later, { state: "cloning", commit: "0123456789abcdef0123456789abcdef01234567" });
    const ready = createRepository(made.db, made.project, { name: "ready", location: base }).id;
    insertRepositoryClone(made.db, ready, { url: "git@gitlab.example.test:g/ready.git", branch: null });
    updateRepositoryClone(made.db, ready, { state: "up-to-date", commit: "0123456789abcdef0123456789abcdef01234567" });
    const noCommit = armed(made, "No commit", { repositoryId: fresh });
    const cloning = armed(made, "Cloning", { repositoryId: later });
    const fine = armed(made, "Fine", { repositoryId: ready });
    new Scheduler(made.db, made.runs, clock(DUE)).check();
    for (const id of [noCommit, cloning]) {
      assert.deepEqual(missed(made, id, DUE), [[DATE, "repository-not-ready"]]);
      assert.deepEqual(runsOf(made, id), []);
    }
    assert.equal(runsOf(made, fine).length, 1);
  });
});

test("AC21: a scope removed from the suite after the save gives missed target-missing, which wins over suite-busy", async () => {
  await scenario({}, (made) => {
    const targets = [{ id: "a", label: "A", args: [] }, { id: "b", label: "B", args: [] }];
    const lone = armed(made, "Lone", { targets }, { target: "b" });
    const busy = armed(made, "Busy", { targets }, { target: "b" });
    for (const id of [lone, busy]) updateSuite(made.db, id, { targets: [targets[0]] });
    made.runs.enqueue({ suiteId: busy });
    new Scheduler(made.db, made.runs, clock(DUE)).check();
    assert.deepEqual(missed(made, lone, DUE), [[DATE, "target-missing"]]);
    assert.deepEqual(runsOf(made, lone), []);
    assert.deepEqual(missed(made, busy, DUE), [[DATE, "target-missing"]], "the first reason that applies is recorded");
  });
});

test("AC17, AC18, AC20, AC21 (mapping): what enqueue throws becomes a reason; any other throw is start-failed with no message in the output; one bad suite never stops the next; check never throws", async (t) => {
  await scenario({}, (made) => {
    const ids = ["One", "Two", "Three", "Four", "Five", "Six"].map((name) => armed(made, name));
    const calls: Json[] = [];
    const plan: Array<Error | undefined> = [
      new InputError("queue", "queue-full"),
      new HttpError(409, "repository-not-ready"),
      new HttpError(409, "production-confirmation-required"),
      new InputError("target", "invalid"),
      new Error("boom-message-must-not-be-printed"),
      undefined,
    ];
    const errors: string[] = [];
    t.mock.method(process.stderr, "write", ((chunk: unknown) => (errors.push(String(chunk)), true)) as never);
    t.mock.method(console, "error", ((...parts: unknown[]) => void errors.push(parts.join(" "))) as never);
    const stand = {
      enqueue(input: Json) {
        calls.push(input);
        const failure = plan.shift();
        if (failure) throw failure;
        return createRun(made.db, { projectId: made.project, suiteId: input.suiteId, label: input.label ?? "stand-in", target: input.target });
      },
    };
    assert.doesNotThrow(() => new Scheduler(made.db, stand, clock(DUE)).check());
    assert.deepEqual(
      ids.map((id) => missed(made, id, DUE)[0]?.[1] ?? "started"),
      ["queue-full", "repository-not-ready", "production-confirmation-needed", "target-missing", "start-failed", "started"],
    );
    assert.equal(calls.length, 6, "every suite was tried, in creation order");
    assert.deepEqual(calls.map((call) => call.suiteId), ids);
    // The contract of the call: the suite, its scope and a label; never options, a worktree, an environment or a case filter.
    for (const call of calls) {
      assert.equal(call.scheduled, true);
      assert.ok(Object.keys(call).every((key) => ["suiteId", "target", "label", "scheduled", "confirmProduction"].includes(key)), Object.keys(call).join());
      assert.equal(call.confirmProduction, undefined, "a plain environment");
    }
    const output = errors.join("\n");
    assert.match(output, /scheduler: start-failed/);
    assert.ok(!output.includes("boom-message-must-not-be-printed"), "the code only, never the message");
  });
});

test("AC17, AC41 (call): enqueue gets confirmProduction only from a valid stored confirmation; a void one never reaches it", async () => {
  await scenario({}, (made) => {
    const prod = live(made);
    const other = live(made, "second");
    const valid = armed(made, "Valid", { environmentId: prod.id }, { confirmProduction: prod.id });
    const voided = armed(made, "Voided", { environmentId: prod.id }, { confirmProduction: prod.id });
    updateSuite(made.db, voided, { environmentId: other.id });
    updateSuite(made.db, voided, { environmentId: prod.id });
    const calls: Json[] = [];
    const stand = { enqueue: (input: Json) => (calls.push(input), createRun(made.db, { projectId: made.project, suiteId: input.suiteId, label: input.label ?? "stand-in", target: input.target })) };
    new Scheduler(made.db, stand, clock(DUE)).check();
    assert.deepEqual(calls.map((call) => [call.suiteId, call.confirmProduction]), [[valid, prod.id]], "the void one is never offered to the queue");
    assert.deepEqual(missed(made, voided, DUE), [[DATE, "production-confirmation-needed"]]);
  });
});

// ---------------------------------------------------------------- summer time (Europe/Berlin)

test("AC22: on the spring day 02:30 does not exist: nothing at 00:59Z, one run at 01:00Z (03:00 local); the next run is that instant", async () => {
  await scenario({}, (made) => {
    const eve = "2026-03-28T20:00:00Z";
    const id = suite(made, "Nightly");
    assert.equal(save(made, id, { enabled: true, time: "02:30" }, eve).nextRunAt, "2026-03-29T01:00:00.000Z");
    new Scheduler(made.db, made.runs, clock("2026-03-29T00:59:00Z")).check();
    assert.deepEqual([rowsOf(made, id), runsOf(made, id)], [[], []], "01:59 local: not yet");
    new Scheduler(made.db, made.runs, clock("2026-03-29T01:00:00Z")).check();
    assert.equal(runsOf(made, id).length, 1);
    new Scheduler(made.db, made.runs, clock("2026-03-29T01:01:00Z")).check();
    assert.equal(runsOf(made, id).length, 1, "and no second one");
  });
});

test("AC22: on the autumn day 02:30 happens twice: one run at the first (00:30Z), none at the second (01:30Z)", async () => {
  await scenario({}, (made) => {
    const eve = "2026-10-24T20:00:00Z";
    const id = suite(made, "Nightly");
    assert.equal(save(made, id, { enabled: true, time: "02:30" }, eve).nextRunAt, "2026-10-25T00:30:00.000Z");
    new Scheduler(made.db, made.runs, clock("2026-10-25T00:30:00Z")).check();
    assert.equal(runsOf(made, id).length, 1);
    new Scheduler(made.db, made.runs, clock("2026-10-25T01:30:00Z")).check();
    assert.equal(runsOf(made, id).length, 1, "the second 02:30 finds the date's row");
    assert.equal(rowsOf(made, id).length, 1);
  });
});

test("AC22: the day boundary is the local one, in a zone with no summer time too (Asia/Ho_Chi_Minh, UTC+7)", async () => {
  assert.equal(localDate(at("2026-11-29T23:30:00Z"), TZ), "2026-11-30", "00:30 in Berlin is already the next date");
  assert.equal(localDate(at("2026-11-29T22:59:00Z"), TZ), "2026-11-29");
  assert.equal(localDate(at("2026-11-29T17:00:00Z"), "Asia/Ho_Chi_Minh"), "2026-11-30");
  assert.equal(typeof localZone(), "string");
  await scenario({}, (made) => {
    const id = suite(made, "Nightly");
    const zone = "Asia/Ho_Chi_Minh";
    saveSchedule(made.db, id, { enabled: true, time: "02:00" }, at("2026-11-29T10:00:00Z"), zone); // 17:00 local
    const scheduler = new Scheduler(made.db, made.runs, { now: () => at("2026-11-29T18:59:00Z"), timeZone: zone });
    scheduler.check();
    assert.deepEqual(runsOf(made, id), [], "01:59 local");
    new Scheduler(made.db, made.runs, { now: () => at("2026-11-29T19:00:00Z"), timeZone: zone }).check();
    assert.equal(runsOf(made, id).length, 1, "02:00 local is 19:00Z the evening before");
    assert.equal(rowsOf(made, id)[0]!.date, "2026-11-30");
  });
});

// ---------------------------------------------------------------- missed nights

test("AC23: closed from 23:00 to 09:00, the first check records one app-not-running for that night and starts no run", async () => {
  await scenario({}, (made) => {
    const id = armed(made, "Nightly");
    new Scheduler(made.db, made.runs, clock("2026-11-30T08:00:00Z")).check(); // 09:00 local
    assert.deepEqual(view(made, id, "2026-11-30T08:00:00Z").missed, [{ date: DATE, dueAt: "2026-11-30T01:00:00.000Z", reason: "app-not-running" }]);
    assert.deepEqual(runsOf(made, id), []);
    assert.equal(view(made, id, "2026-11-30T08:00:00Z").nextRunAt, "2026-12-01T01:00:00.000Z");
  });
});

test("AC24: a check at 02:30 (the computer slept through 02:00) is missed app-not-running; the on-time window is 120 s, inclusive", async () => {
  for (const [offset, expected] of [[1_800_000, "missed"], [120_001, "missed"], [120_000, "started"], [0, "started"]] as const)
    await scenario({}, (made) => {
      const id = armed(made, "Nightly");
      new Scheduler(made.db, made.runs, clock(plus(DUE, offset))).check();
      if (expected === "missed") {
        assert.deepEqual(missed(made, id, plus(DUE, offset)), [[DATE, "app-not-running"]], "+" + offset + " ms");
        assert.deepEqual(runsOf(made, id), []);
      } else {
        assert.equal(runsOf(made, id).length, 1, "+" + offset + " ms");
        assert.deepEqual(missed(made, id, plus(DUE, offset)), []);
      }
    });
});

test("AC25: 3 nights closed give 3 entries, one per night; 10 nights give the 7 latest", async () => {
  await scenario({}, (made) => {
    const id = suite(made, "Nightly");
    save(made, id, { enabled: true, time: "02:00" }, "2026-11-20T20:00:00Z");
    new Scheduler(made.db, made.runs, clock("2026-11-23T08:00:00Z")).check();
    assert.deepEqual(missed(made, id, "2026-11-23T08:00:00Z"), [["2026-11-23", "app-not-running"], ["2026-11-22", "app-not-running"], ["2026-11-21", "app-not-running"]], "newest first");
    assert.deepEqual(runsOf(made, id), []);
  });
  await scenario({}, (made) => {
    const id = suite(made, "Nightly");
    save(made, id, { enabled: true, time: "02:00" }, "2026-11-01T20:00:00Z");
    new Scheduler(made.db, made.runs, clock("2026-11-11T08:00:00Z")).check(); // nights of 2 to 11 November: ten of them
    const shown = missed(made, id, "2026-11-11T08:00:00Z");
    assert.deepEqual(shown.map((night) => night[0]), ["2026-11-11", "2026-11-10", "2026-11-09", "2026-11-08", "2026-11-07", "2026-11-06", "2026-11-05"], "the 7 latest");
    assert.equal(rowsOf(made, id).length, 7);
  });
});

test("AC26: saved at 10:00 and the app closed from 10:05, the next day's first check misses only that night", async () => {
  await scenario({}, (made) => {
    const id = suite(made, "Nightly");
    save(made, id, { enabled: true, time: "02:00" }, "2026-11-29T09:00:00Z"); // 10:00 local; today's 02:00 is before it
    new Scheduler(made.db, made.runs, clock("2026-11-30T08:00:00Z")).check();
    assert.deepEqual(missed(made, id, "2026-11-30T08:00:00Z"), [[DATE, "app-not-running"]], "nothing before the save counts");
    assert.deepEqual(rowsOf(made, id).map((row) => row.date), [DATE]);
  });
});

test("AC27: any new entry deletes entries older than 30 days and keeps one of 29; a repeated date is refused", async () => {
  await scenario({}, (made) => {
    const id = armed(made, "Nightly");
    const now = "2026-11-30T08:00:00Z";
    const seed = (date: string, dueAt: string) => made.db.prepare("INSERT INTO schedule_occurrences (suite_id, date, due_at, missed, created_at) VALUES (?, ?, ?, 'app-not-running', ?)").run(id, date, dueAt, dueAt);
    seed("2026-10-30", "2026-10-30T01:00:00.000Z"); // 31 days and 7 hours before `now`
    seed("2026-11-01", "2026-11-01T01:00:00.000Z"); // 29 days and 7 hours
    new Scheduler(made.db, made.runs, clock(now)).check(); // writes the night of 30 November
    assert.deepEqual(rowsOf(made, id).map((row) => row.date), ["2026-11-01", DATE], "31 days old: gone; 29 days old: stays");

    // The core call on its own: false for a date that has a row, true for a new one (which prunes).
    seed("2026-10-01", "2026-10-01T01:00:00.000Z");
    assert.equal(recordOccurrence(made.db, { suiteId: id, date: DATE, dueAt: "2026-11-30T01:00:00.000Z", missed: "suite-busy" }, at(now)), false);
    assert.equal(rowsOf(made, id).find((row) => row.date === DATE)!.missed, "app-not-running", "the first outcome stays");
    assert.equal(recordOccurrence(made.db, { suiteId: id, date: "2026-11-29", dueAt: "2026-11-29T01:00:00.000Z", missed: "queue-full" }, at(now)), true);
    assert.deepEqual(rowsOf(made, id).map((row) => row.date), ["2026-11-01", "2026-11-29", DATE], "a new row pruned the old one");
  });
});

// ---------------------------------------------------------------- production confirmation

test("AC41: re-pointing the suite voids the confirmation, setting it back does not revive it, and a save that changes nothing keeps it", async () => {
  await scenario({}, (made) => {
    const prod = live(made);
    const other = live(made, "second");
    const staging = createEnvironment(made.db, made.project, { name: "staging", baseUrl: "https://staging.example.test/" });
    const id = armed(made, "Shop", { environmentId: prod.id }, { confirmProduction: prod.id });
    updateSuite(made.db, id, { name: "Shop" });
    assert.deepEqual([view(made, id, SAVED).confirmed, column(made, id)], [true, prod.id], "the same environment again does not void it");
    updateSuite(made.db, id, { environmentId: staging.id });
    assert.deepEqual([view(made, id, SAVED).confirmed, column(made, id), scheduleConfirmation(made.db, id)], [false, null, null], "re-pointed to a non-production environment");
    updateSuite(made.db, id, { environmentId: prod.id });
    assert.deepEqual([view(made, id, SAVED).confirmed, column(made, id)], [false, null], "back again: not revived");

    const confirmed = armed(made, "Second shop", { environmentId: prod.id }, { confirmProduction: prod.id });
    updateSuite(made.db, confirmed, { environmentId: other.id }); // another production environment
    assert.equal(view(made, confirmed, SAVED).confirmed, false);
    new Scheduler(made.db, made.runs, clock(DUE)).check();
    assert.deepEqual(runsOf(made, confirmed), []);
    assert.deepEqual(missed(made, confirmed, DUE), [[DATE, "production-confirmation-needed"]], "no run until the person saves with that environment's id");
  });
});

test("AC42: the production mark off then on voids the confirmation; so does a changed base URL; a renamed environment does not", async () => {
  await scenario({}, (made) => {
    const mark = live(made, "marked");
    const url = live(made, "moved");
    const name = live(made, "renamed");
    const marked = armed(made, "Marked", { environmentId: mark.id }, { confirmProduction: mark.id });
    const moved = armed(made, "Moved", { environmentId: url.id }, { confirmProduction: url.id });
    const renamed = armed(made, "Renamed", { environmentId: name.id }, { confirmProduction: name.id });
    updateEnvironment(made.db, mark.id, { production: false });
    assert.equal(view(made, marked, SAVED).confirmed, false, "mark removed");
    updateEnvironment(made.db, mark.id, { production: true });
    assert.deepEqual([view(made, marked, SAVED).confirmed, column(made, marked)], [false, null], "set again: not revived");
    updateEnvironment(made.db, url.id, { baseUrl: "https://elsewhere.example.test/" });
    assert.equal(view(made, moved, SAVED).confirmed, false, "base URL changed");
    updateEnvironment(made.db, name.id, { name: "renamed again" });
    updateEnvironment(made.db, name.id, { versionUrl: null });
    assert.equal(view(made, renamed, SAVED).confirmed, true, "a name change voids nothing");

    new Scheduler(made.db, made.runs, clock(DUE)).check();
    assert.deepEqual(missed(made, marked, DUE), [[DATE, "production-confirmation-needed"]]);
    assert.deepEqual(missed(made, moved, DUE), [[DATE, "production-confirmation-needed"]]);
    assert.deepEqual(runsOf(made, marked).concat(runsOf(made, moved)), []);
    assert.equal(runsOf(made, renamed).length, 1, "the unchanged confirmation still runs");
  });
});

test("AC42: deleting the confirmed environment clears the confirmation (the schedule stays)", async () => {
  await scenario({}, (made) => {
    const prod = live(made);
    const id = armed(made, "Shop", { environmentId: prod.id }, { confirmProduction: prod.id });
    made.db.prepare("DELETE FROM environments WHERE id = ?").run(prod.id);
    assert.deepEqual([column(made, id), view(made, id, SAVED).confirmed, view(made, id, SAVED).enabled], [null, false, true]);
  });
});

test("AC43: after a missed production-confirmation-needed, saving with the right id runs the next night and gives the missed night no run", async () => {
  await scenario({}, (made) => {
    const prod = live(made);
    const id = armed(made, "Shop", { environmentId: prod.id }, { confirmProduction: prod.id });
    updateEnvironment(made.db, prod.id, { production: false });
    updateEnvironment(made.db, prod.id, { production: true });
    new Scheduler(made.db, made.runs, clock(DUE)).check();
    assert.deepEqual(missed(made, id, DUE), [[DATE, "production-confirmation-needed"]]);

    const morning = "2026-11-30T09:00:00Z"; // 10:00 local, the same day
    assert.equal(save(made, id, { enabled: true, time: "02:00", confirmProduction: prod.id }, morning).confirmed, true);
    new Scheduler(made.db, made.runs, clock(morning)).check();
    assert.deepEqual(runsOf(made, id), [], "the missed night is not caught up");
    assert.deepEqual(missed(made, id, morning), [[DATE, "production-confirmation-needed"]], "and stays on the list");

    new Scheduler(made.db, made.runs, clock("2026-12-01T01:00:00Z")).check();
    assert.equal(runsOf(made, id).length, 1, "the next night runs");
    assert.equal(getRun(made.db, runsOf(made, id)[0]!.id).environmentId, prod.id);
  });
});

test("AC40, AC13, AC12 (executed): a scheduled run executes; run.start carries scheduled: true and actor system, and production: true on production; a manual run's run.start has no scheduled key", async () => {
  await scenario({ hold: false, repoLocation: SAMPLE }, async (made) => {
    const prod = live(made, "live", { baseUrl: "https://app.example.test/" });
    const plain = armed(made, "Plain");
    const shop = armed(made, "Shop", { environmentId: prod.id }, { confirmProduction: prod.id });
    const manual = suite(made, "Manual");
    new Scheduler(made.db, made.runs, clock(DUE)).check();
    made.runs.enqueue({ suiteId: manual });
    await made.runs.whenIdle();
    const starts = (id: string) => listAudit(made.db, 500).filter((entry) => entry.action === "run.start" && entry.target === runsOf(made, id)[0]!.id);
    for (const id of [plain, shop]) {
      assert.equal(runsOf(made, id).length, 1, id);
      assert.match(runsOf(made, id)[0]!.label, / · scheduled$/);
      assert.equal(starts(id).length, 1, "the run started");
      assert.equal(starts(id)[0]!.detail.scheduled, true, "AC13");
      assert.equal(starts(id)[0]!.actor?.kind, "system");
    }
    assert.equal(starts(shop)[0]!.detail.production, true, "AC40");
    assert.equal(starts(plain)[0]!.detail.production, undefined);
    assert.equal(starts(manual)[0]!.detail.scheduled, undefined, "scheduled: true is on scheduled runs only");
    assert.deepEqual(runsOf(made, shop).map((run) => run.status).filter((status) => status === "error"), [], "the production run was not refused");
  });
});

test("turn re-check (decision 9): a scheduled production run waiting behind another run ends error / production-confirmation-required when the mark is toggled off and on before its turn", async () => {
  await scenario({}, async (made) => {
    const prod = live(made);
    const id = armed(made, "Shop", { environmentId: prod.id }, { confirmProduction: prod.id });
    new Scheduler(made.db, made.runs, clock(DUE)).check();
    const [queued] = runsOf(made, id);
    assert.equal(queued?.status, "queued", "queued with a valid confirmation");
    updateEnvironment(made.db, prod.id, { production: false });
    updateEnvironment(made.db, prod.id, { production: true });
    made.release(); // the slot is free: the run reaches its turn
    await made.runs.whenIdle();
    const run = getRun(made.db, queued!.id);
    assert.deepEqual([run.status, run.errorCode], ["error", "production-confirmation-required"]);
    assert.ok(!listAudit(made.db, 500).some((entry) => entry.action === "run.start" && entry.target === queued!.id), "it never started");
  });
});

// ---------------------------------------------------------------- fix round: stored confirmation, claim before enqueue, clock, zones

/** The 409 of an unconfirmed production save (the error carries the code as its message). */
const refusal = (error: unknown) => error instanceof Error && /production-confirmation-required/.test(error.message);

test("fix (a): the environment changes after the schedule was read: a save with no id is 409 and stores nothing, a save with the typed id stores it (base URL change, production mark off and on)", async () => {
  await scenario({}, (made) => {
    const moved = live(made, "moved");
    const marked = live(made, "marked");
    const a = armed(made, "Moved", { environmentId: moved.id }, { confirmProduction: moved.id });
    const b = armed(made, "Marked", { environmentId: marked.id }, { confirmProduction: marked.id });
    assert.equal(view(made, a, SAVED).confirmed, true, "the read says confirmed");
    assert.equal(view(made, b, SAVED).confirmed, true);
    updateEnvironment(made.db, moved.id, { baseUrl: "https://elsewhere.example.test/" });
    updateEnvironment(made.db, marked.id, { production: false });
    updateEnvironment(made.db, marked.id, { production: true });
    for (const [id, env] of [[a, moved], [b, marked]] as const) {
      assert.throws(() => save(made, id, { enabled: true, time: "03:00" }), refusal, "no id: refused");
      assert.equal(view(made, id, SAVED).time, "02:00", "nothing was stored");
      assert.equal(view(made, id, SAVED).confirmed, false);
      const typed = save(made, id, { enabled: true, time: "03:00", confirmProduction: env.id });
      assert.deepEqual([typed.confirmed, typed.time, column(made, id)], [true, "03:00", env.id], "the typed name stores it");
    }
  });
});

test("fix (b): a save with no id keeps a still-valid stored confirmation (a time-only change); an unconfirmed schedule still needs the id", async () => {
  await scenario({}, (made) => {
    const prod = live(made);
    const id = armed(made, "Shop", { environmentId: prod.id }, { confirmProduction: prod.id });
    const changed = save(made, id, { enabled: true, time: "03:00" });
    assert.deepEqual([changed.confirmed, changed.time, column(made, id), scheduleConfirmation(made.db, id)], [true, "03:00", prod.id, prod.id]);
    const other = armed(made, "Never confirmed", { environmentId: prod.id }, { enabled: false });
    assert.equal(column(made, other), null);
    assert.throws(() => save(made, other, { enabled: true, time: "03:00" }), refusal, "no stored confirmation to keep");
  });
});

test("fix (c): changing allowed_origins of a confirmed production environment voids the confirmation; saving the same list does not", async () => {
  await scenario({}, (made) => {
    const prod = live(made);
    const id = armed(made, "Shop", { environmentId: prod.id }, { confirmProduction: prod.id });
    updateEnvironment(made.db, prod.id, { allowedOrigins: getEnvironment(made.db, prod.id).allowedOrigins });
    assert.equal(view(made, id, SAVED).confirmed, true, "the same origins again");
    updateEnvironment(made.db, prod.id, { allowedOrigins: [...getEnvironment(made.db, prod.id).allowedOrigins, "https://cdn.example.test"] });
    assert.deepEqual([view(made, id, SAVED).confirmed, column(made, id)], [false, null]);
    new Scheduler(made.db, made.runs, clock(DUE)).check();
    assert.deepEqual(runsOf(made, id), []);
    assert.deepEqual(missed(made, id, DUE), [[DATE, "production-confirmation-needed"]]);
  });
});

test("fix (d): a clock jumped 31+ days ahead and back leaves no future night on the missed list", async () => {
  await scenario({}, (made) => {
    const id = armed(made, "Nightly");
    const ahead = plus(DUE, 40 * 86_400_000 + 1_800_000); // 02:30 local, 40 days on: every night in the window is late
    new Scheduler(made.db, made.runs, clock(ahead)).check();
    assert.equal(rowsOf(made, id).length, 7, "the jump recorded the 7 latest nights as missed");
    const back = "2026-11-30T08:00:00Z";
    new Scheduler(made.db, made.runs, clock(back)).check();
    assert.deepEqual(rowsOf(made, id).map((row) => row.date), [DATE], "the first write after the jump back removed the rows from the future");
    assert.deepEqual(missed(made, id, back), [[DATE, "app-not-running"]]);
    assert.equal(view(made, id, back).nextRunAt, "2026-12-01T01:00:00.000Z");
  });
});

test("fix (e): the date is claimed before enqueue: a settle that fails once, then a check 30 s later, enqueues exactly once; the unsettled row is not a missed night and counts as a row", async (t) => {
  await scenario({}, (made) => {
    const id = armed(made, "Nightly");
    let enqueued = 0;
    const block = ["INSERT", "UPDATE", "DELETE"].map((op) => `CREATE TRIGGER tb078_block_${op.toLowerCase()} BEFORE ${op} ON schedule_occurrences BEGIN SELECT RAISE(ABORT, 'blocked'); END;`).join(" ");
    const unblock = ["insert", "update", "delete"].map((op) => `DROP TRIGGER tb078_block_${op};`).join(" ");
    const stand = {
      enqueue(input: Json) {
        enqueued++;
        made.db.exec(block); // from here on every write of the occurrence row fails: the settle after the start
        // A run that ended at once, so "a run of the suite is queued" cannot hide a second start.
        return createRun(made.db, { projectId: made.project, suiteId: input.suiteId, label: input.label ?? "stand-in", target: input.target, status: "passed" });
      },
    };
    const errors: string[] = [];
    t.mock.method(process.stderr, "write", ((chunk: unknown) => (errors.push(String(chunk)), true)) as never);
    const clk = clock(DUE);
    assert.doesNotThrow(() => new Scheduler(made.db, stand, clk).check());
    made.db.exec(unblock);
    assert.equal(enqueued, 1);
    assert.match(errors.join(""), /scheduler: record-failed/);
    clk.set(plus(DUE, 30_000));
    new Scheduler(made.db, stand, clk).check();
    assert.equal(enqueued, 1, "the claimed date is not started again");
    assert.equal(runsOf(made, id).length, 1);
    assert.equal(rowsOf(made, id).length, 1, "one row for the date");
    assert.deepEqual(view(made, id, plus(DUE, 30_000)).missed, [], "claimed but unsettled is not a missed night");
    assert.equal(view(made, id, plus(DUE, 30_000)).nextRunAt, "2026-12-01T01:00:00.000Z", "and it counts as the date's row");
  });
});

test("fix (f): a check whose query fails writes scheduler: check-failed and never throws", async (t) => {
  await scenario({}, (made) => {
    armed(made, "Nightly");
    made.db.exec("DROP TABLE schedule_occurrences");
    const errors: string[] = [];
    t.mock.method(process.stderr, "write", ((chunk: unknown) => (errors.push(String(chunk)), true)) as never);
    assert.doesNotThrow(() => new Scheduler(made.db, made.runs, clock(DUE)).check());
    assert.match(errors.join(""), /scheduler: check-failed/);
    assert.equal(made.runs.queued().length, 0);
  });
});

test("fix (f): a time changed after the date already ran starts no second run that day, and the next run reads tomorrow", async () => {
  await scenario({}, (made) => {
    const id = armed(made, "Nightly");
    const clk = clock(DUE);
    new Scheduler(made.db, made.runs, clk).check();
    assert.equal(runsOf(made, id).length, 1);
    const later = "2026-11-30T01:30:00Z"; // 02:30 local
    const saved = save(made, id, { enabled: true, time: "03:00" }, later);
    assert.equal(saved.nextRunAt, "2026-12-01T02:00:00.000Z", "today's date has its row: tomorrow 03:00 local");
    clk.set("2026-11-30T02:00:00Z"); // 03:00 local, the new time
    new Scheduler(made.db, made.runs, clk).check();
    assert.equal(runsOf(made, id).length, 1, "no second run that day");
    assert.equal(rowsOf(made, id).length, 1);
  });
});

test("fix (f): dueAt over a midnight gap (America/Santiago) and half-hour shifts (Australia/Lord_Howe)", () => {
  const due = (date: string, time: string, zone: string) => dueAt(date, time, zone).toISOString();
  // Santiago, 2026-09-06: at 00:00 the clocks go to 01:00 (UTC-4 to UTC-3); 04:00Z is that instant.
  for (const time of ["00:00", "00:30", "00:59", "01:00"]) assert.equal(due("2026-09-06", time, "America/Santiago"), "2026-09-06T04:00:00.000Z", time);
  assert.equal(due("2026-09-05", "23:59", "America/Santiago"), "2026-09-06T03:59:00.000Z");
  assert.equal(due("2026-09-07", "00:30", "America/Santiago"), "2026-09-07T03:30:00.000Z");
  // Lord Howe, spring: 2026-10-04 at 02:00 (UTC+10:30) the clocks go to 02:30 (UTC+11): a gap of half an hour.
  assert.equal(due("2026-10-04", "01:59", "Australia/Lord_Howe"), "2026-10-03T15:29:00.000Z");
  for (const time of ["02:00", "02:15", "02:30"]) assert.equal(due("2026-10-04", time, "Australia/Lord_Howe"), "2026-10-03T15:30:00.000Z", time);
  assert.equal(localDate(at("2026-10-03T13:30:00Z"), "Australia/Lord_Howe"), "2026-10-04");
  // Lord Howe, autumn: 2026-04-05 at 02:00 (UTC+11) the clocks go back to 01:30 (UTC+10:30): 01:30 to 02:00 happens twice; the first is due.
  assert.equal(due("2026-04-05", "01:45", "Australia/Lord_Howe"), "2026-04-04T14:45:00.000Z");
  assert.equal(due("2026-07-01", "12:00", "Australia/Lord_Howe"), "2026-07-01T01:30:00.000Z", "a normal day in UTC+10:30");
});

test("fix (f): the scheduler starts a midnight-gap night when the clock first reads past the gap (America/Santiago, 00:30)", async () => {
  await scenario({}, (made) => {
    const zone = "America/Santiago";
    const id = suite(made, "Nightly");
    saveSchedule(made.db, id, { enabled: true, time: "00:30" }, at("2026-09-05T20:00:00Z"), zone);
    new Scheduler(made.db, made.runs, { now: () => at("2026-09-06T03:59:00Z"), timeZone: zone }).check();
    assert.deepEqual(runsOf(made, id), [], "23:59 on the 5th");
    new Scheduler(made.db, made.runs, { now: () => at("2026-09-06T04:00:00Z"), timeZone: zone }).check();
    assert.equal(runsOf(made, id).length, 1, "01:00, the end of the gap");
  });
});

// ---------------------------------------------------------------- HTTP: local routes and the hosted 404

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
  runs: RunManager;
  port: number;
  project: string;
  repo: string;
  call(method: string, path: string, json?: unknown): Promise<Reply>;
  as(user: string): (method: string, path: string, json?: unknown) => Promise<Reply>;
  close(): Promise<void>;
}

async function serve(name: string, hosted: boolean): Promise<Instance> {
  const dir = await prepareDataDir(join(base, name));
  const db = openDb(dir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dir);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dir), dataDir: dir, version: "test", port, ...(hosted ? { publicOrigin: "https://bench.example.test" } : {}) });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  const project = createProject(db, { name: "Http" }).id;
  const repo = createRepository(db, project, { name: "web", location: base }).id;
  const cookies: Record<string, string> = {};
  if (hosted) {
    bootstrapAdmin(db, "admin", PASSWORD);
    const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    createUser(db, { username: "lead.one", password: PASSWORD });
    createUser(db, { username: "viewer.u", password: PASSWORD });
    createUser(db, { username: "client.qa", password: PASSWORD, kind: "external", expiresAt: week });
    db.exec("UPDATE users SET must_change_password = 0");
    setMember(db, project, { username: "lead.one", roleId: "lead" });
    setMember(db, project, { username: "viewer.u", roleId: "viewer" });
    setMember(db, project, { username: "client.qa", roleId: "viewer" });
    for (const user of ["admin", "lead.one", "viewer.u", "client.qa"]) {
      cookies[user] = (await http(port, "POST", "/auth/login", { json: { username: user, password: PASSWORD } })).cookie;
      assert.match(cookies[user]!, /^test_bench_session=.+/, user);
    }
  } else cookies.local = "test_bench_session=" + bench.token;
  const as = (user: string) => (method: string, path: string, json?: unknown) => http(port, method, path, { cookie: cookies[user], json });
  return {
    db,
    runs,
    port,
    project,
    repo,
    as,
    call: as(hosted ? "admin" : "local"),
    close: async () => {
      await runs.stop();
      await new Promise((done) => bench.server.close(done));
      db.close();
    },
  };
}

let local: Instance;
let hosted: Instance;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-078-"));
  local = await serve("local-http", false);
  hosted = await serve("hosted-http", true);
});
after(async () => {
  await local.close();
  await hosted.close();
  await rm(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

const httpSuite = (server: Instance, name: string, extra: Record<string, unknown> = {}) =>
  createSuite(server.db, server.project, { name, kind: "vitest", repositoryId: server.repo, ...extra }).id;
const scheduleOf = async (id: string) => (await local.call("GET", `/suites/${id}/schedule`)).json.schedule;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

test("AC1 (HTTP): PUT stores the schedule and answers its shape; GET reads the same; a suite with none reads null", async () => {
  const id = httpSuite(local, "Http one");
  assert.deepEqual((await local.call("GET", `/suites/${id}/schedule`)).json, { schedule: null });
  const put = await local.call("PUT", `/suites/${id}/schedule`, { enabled: true, time: "02:00" });
  assert.equal(put.status, 200, JSON.stringify(put.json));
  const schedule = put.json.schedule;
  assert.deepEqual(Object.keys(schedule).sort(), ["confirmed", "enabled", "missed", "nextRunAt", "savedAt", "suiteId", "target", "time"]);
  assert.deepEqual([schedule.suiteId, schedule.enabled, schedule.time, schedule.target, schedule.confirmed, schedule.missed], [id, true, "02:00", "all", false, []]);
  assert.match(schedule.savedAt, ISO);
  assert.match(schedule.nextRunAt, ISO);
  assert.deepEqual((await local.call("GET", `/suites/${id}/schedule`)).json, { schedule });
  const off = await local.call("PUT", `/suites/${id}/schedule`, { enabled: false, time: "03:30" });
  assert.deepEqual([off.json.schedule.enabled, off.json.schedule.time, off.json.schedule.nextRunAt], [false, "03:30", null]);
});

test("AC2, AC3 (HTTP): a bad time is 400 invalid naming time and nothing is stored; 03:00 over 02:00 leaves one schedule", async () => {
  const id = httpSuite(local, "Http two");
  for (const time of ["", "24:00", "7:5", "02:60"]) {
    const reply = await local.call("PUT", `/suites/${id}/schedule`, { enabled: true, time });
    assert.deepEqual([reply.status, reply.json], [400, { error: "invalid", field: "time" }], JSON.stringify(time));
  }
  assert.equal(await scheduleOf(id), null, "nothing stored");
  assert.equal((await local.call("PUT", `/suites/${id}/schedule`, { enabled: true, time: "02:00" })).status, 200);
  assert.equal((await local.call("PUT", `/suites/${id}/schedule`, { enabled: true, time: "03:00" })).status, 200);
  assert.equal((local.db.prepare("SELECT COUNT(*) AS n FROM schedules WHERE suite_id = ?").get(id) as { n: number }).n, 1);
  assert.equal((await scheduleOf(id)).time, "03:00");
});

test("AC6 (HTTP): a scope the suite does not have is 400 invalid naming target and nothing is stored; the validation order is enabled, time, target, confirmProduction", async () => {
  const id = httpSuite(local, "Http six", { targets: [{ id: "a", label: "A", args: [] }, { id: "b", label: "B", args: [] }] });
  const put = (json: unknown) => local.call("PUT", `/suites/${id}/schedule`, json);
  const refused = async (json: unknown) => {
    const reply = await put(json);
    return [reply.status, reply.json.error, reply.json.field];
  };
  assert.deepEqual(await refused({ enabled: true, time: "02:00", target: "nope" }), [400, "invalid", "target"]);
  assert.deepEqual(await refused({ enabled: true, time: "02:00", target: 5 }), [400, "invalid", "target"]);
  assert.deepEqual(await refused({ enabled: "yes", time: "bad", target: "nope", confirmProduction: "" }), [400, "invalid", "enabled"]);
  assert.deepEqual(await refused({ enabled: true, time: "bad", target: "nope" }), [400, "invalid", "time"]);
  assert.deepEqual(await refused({ enabled: true, time: "02:00", target: "nope", confirmProduction: 5 }), [400, "invalid", "target"]);
  assert.deepEqual(await refused({ enabled: true, time: "02:00", confirmProduction: 5 }), [400, "invalid", "confirmProduction"]);
  assert.deepEqual(await refused({ enabled: true, time: "02:00", confirmProduction: "" }), [400, "invalid", "confirmProduction"]);
  assert.deepEqual(await refused({ enabled: true, time: "02:00", confirmProduction: "x".repeat(101) }), [400, "invalid", "confirmProduction"]);
  assert.equal(await scheduleOf(id), null, "nothing stored by any refusal");
  const longest = await put({ enabled: true, time: "02:00", target: "b", confirmProduction: "x".repeat(100) });
  assert.deepEqual([longest.status, longest.json.schedule.target, longest.json.schedule.confirmed], [200, "b", false], "100 characters pass the shape check; the environment is not production, so nothing is stored");
});

test("AC7 (HTTP): on a production environment, no id or a wrong id is 409 production-confirmation-required and nothing is stored; off is 200; the right id is 200 and confirmed", async () => {
  const prod = createEnvironment(local.db, local.project, { name: "http live", baseUrl: "https://http-live.example.test/", production: true });
  const other = createEnvironment(local.db, local.project, { name: "http other", baseUrl: "https://http-other.example.test/", production: true });
  const id = httpSuite(local, "Http seven", { environmentId: prod.id });
  for (const body of [{ enabled: true, time: "02:00" }, { enabled: true, time: "02:00", confirmProduction: other.id }, { enabled: true, time: "02:00", confirmProduction: prod.name }]) {
    const reply = await local.call("PUT", `/suites/${id}/schedule`, body);
    assert.deepEqual([reply.status, reply.json.error], [409, "production-confirmation-required"], JSON.stringify(body));
  }
  assert.equal(await scheduleOf(id), null, "nothing stored");
  const off = await local.call("PUT", `/suites/${id}/schedule`, { enabled: false, time: "02:00" });
  assert.deepEqual([off.status, off.json.schedule.enabled, off.json.schedule.confirmed], [200, false, false]);
  const on = await local.call("PUT", `/suites/${id}/schedule`, { enabled: true, time: "02:00", confirmProduction: prod.id });
  assert.deepEqual([on.status, on.json.schedule.confirmed], [200, true]);
  assert.equal((await scheduleOf(id)).confirmed, true);
});

test("AC41, AC44 (HTTP): pointing the suite at another environment by PATCH reads as not confirmed; a confirmation on a plain environment is not stored", async () => {
  const prod = createEnvironment(local.db, local.project, { name: "patch live", baseUrl: "https://patch-live.example.test/", production: true });
  const plain = createEnvironment(local.db, local.project, { name: "patch plain", baseUrl: "https://patch-plain.example.test/" });
  const id = httpSuite(local, "Http patch", { environmentId: prod.id });
  assert.equal((await local.call("PUT", `/suites/${id}/schedule`, { enabled: true, time: "02:00", confirmProduction: prod.id })).json.schedule.confirmed, true);
  assert.equal((await local.call("PATCH", `/suites/${id}`, { environmentId: plain.id })).status, 200);
  assert.equal((await scheduleOf(id)).confirmed, false);
  assert.equal((await local.call("PATCH", `/suites/${id}`, { environmentId: prod.id })).status, 200);
  assert.equal((await scheduleOf(id)).confirmed, false, "pointed back: not revived");
  assert.equal((await local.call("PATCH", `/suites/${id}`, { environmentId: plain.id })).status, 200);
  const saved = await local.call("PUT", `/suites/${id}/schedule`, { enabled: true, time: "02:00", confirmProduction: plain.id });
  assert.deepEqual([saved.status, saved.json.schedule.confirmed], [200, false]);
  assert.equal((local.db.prepare("SELECT confirmed_environment_id AS id FROM schedules WHERE suite_id = ?").get(id) as { id: string | null }).id, null);
});

test("fix (a), (b) (HTTP): a time-only PUT with no id keeps a valid confirmation; after the base URL changed the same PUT is 409 and stores nothing, and the typed id stores it", async () => {
  const prod = createEnvironment(local.db, local.project, { name: "keep live", baseUrl: "https://keep-live.example.test/", production: true });
  const id = httpSuite(local, "Http keep", { environmentId: prod.id });
  assert.equal((await local.call("PUT", `/suites/${id}/schedule`, { enabled: true, time: "02:00", confirmProduction: prod.id })).json.schedule.confirmed, true);
  const kept = await local.call("PUT", `/suites/${id}/schedule`, { enabled: true, time: "03:00" });
  assert.deepEqual([kept.status, kept.json.schedule.confirmed, kept.json.schedule.time], [200, true, "03:00"]);
  updateEnvironment(local.db, prod.id, { baseUrl: "https://keep-moved.example.test/" });
  assert.equal((await scheduleOf(id)).confirmed, false, "void since the read");
  const refused = await local.call("PUT", `/suites/${id}/schedule`, { enabled: true, time: "04:00" });
  assert.deepEqual([refused.status, refused.json.error], [409, "production-confirmation-required"]);
  assert.equal((await scheduleOf(id)).time, "03:00", "nothing stored");
  const typed = await local.call("PUT", `/suites/${id}/schedule`, { enabled: true, time: "04:00", confirmProduction: prod.id });
  assert.deepEqual([typed.status, typed.json.schedule.confirmed, typed.json.schedule.time], [200, true, "04:00"]);
});

test("an unknown suite is 404 not-found on GET and PUT, before the body is read", async () => {
  const missing = "00000000-0000-4000-8000-000000000000";
  assert.deepEqual([(await local.call("GET", `/suites/${missing}/schedule`)).status, (await local.call("GET", `/suites/${missing}/schedule`)).json.error], [404, "not-found"]);
  const put = await local.call("PUT", `/suites/${missing}/schedule`, { enabled: "bad", time: "bad" });
  assert.deepEqual([put.status, put.json.error], [404, "not-found"]);
});

test("AC8 (HTTP): deleting the suite by the API removes its schedule and its occurrences", async () => {
  const id = httpSuite(local, "Http eight");
  assert.equal((await local.call("PUT", `/suites/${id}/schedule`, { enabled: true, time: "02:00" })).status, 200);
  local.db.prepare("INSERT INTO schedule_occurrences (suite_id, date, due_at, missed, created_at) VALUES (?, '2026-11-30', '2026-11-30T01:00:00.000Z', 'app-not-running', '2026-11-30T08:00:00.000Z')").run(id);
  assert.equal((await local.call("DELETE", `/suites/${id}`)).status, 204);
  const count = (table: string) => (local.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE suite_id = ?`).get(id) as { n: number }).n;
  assert.deepEqual([count("schedules"), count("schedule_occurrences")], [0, 0]);
});

test("AC45: one schedule.update audit row per save with projectId, suite, time, enabled, target and confirmed and no other key; no URL, no secret; a refused save writes none", async () => {
  const prod = createEnvironment(local.db, local.project, { name: "audit live", baseUrl: "https://audit-live.example.test/", production: true });
  const id = httpSuite(local, "Http audit", { environmentId: prod.id });
  const rows = () => listAudit(local.db, 500).filter((entry) => entry.action === "schedule.update" && entry.target === id);
  await local.call("PUT", `/suites/${id}/schedule`, { enabled: true, time: "04:05" }); // 409
  assert.equal(rows().length, 0, "a refused save is not audited");
  assert.equal((await local.call("PUT", `/suites/${id}/schedule`, { enabled: true, time: "04:05", confirmProduction: prod.id })).status, 200);
  assert.equal(rows().length, 1);
  const [row] = rows();
  assert.deepEqual(Object.keys(row!.detail).sort(), ["confirmed", "enabled", "projectId", "suite", "target", "time"]);
  assert.deepEqual(row!.detail, { projectId: local.project, suite: "Http audit", time: "04:05", enabled: true, target: "all", confirmed: true });
  assert.equal(row!.actor?.kind, "local");
  assert.ok(!JSON.stringify(row).includes("audit-live.example.test"), "no environment URL");
  await local.call("PUT", `/suites/${id}/schedule`, { enabled: false, time: "04:05" });
  assert.equal(rows().length, 2);
  assert.equal(rows()[0]!.detail.confirmed, false, "newest first: the off save is not confirmed");
});

test("AC10: on a hosted instance an admin, a Lead, a Viewer and an external account all get 404 not-found on GET and PUT, and nothing is stored; signed out is 401", async () => {
  const id = httpSuite(hosted, "Hosted suite");
  for (const user of ["admin", "lead.one", "viewer.u", "client.qa"]) {
    const call = hosted.as(user);
    const read = await call("GET", `/suites/${id}/schedule`);
    assert.deepEqual([read.status, read.json?.error], [404, "not-found"], user + " GET");
    const write = await call("PUT", `/suites/${id}/schedule`, { enabled: true, time: "02:00" });
    assert.deepEqual([write.status, write.json?.error], [404, "not-found"], user + " PUT");
    const unknown = await call("GET", `/suites/00000000-0000-4000-8000-000000000000/schedule`);
    assert.equal(unknown.status, 404, user + " unknown suite");
  }
  const anonymous = await http(hosted.port, "GET", `/suites/${id}/schedule`);
  assert.deepEqual([anonymous.status, anonymous.json?.error], [401, "login-required"]);
  assert.equal((hosted.db.prepare("SELECT COUNT(*) AS n FROM schedules").get() as { n: number }).n, 0);
  assert.ok(!listAudit(hosted.db, 500).some((entry) => entry.action === "schedule.update"), "no audit either");
});

// ---------------------------------------------------------------- the wiring in main.ts, spawned

interface Child {
  child: ChildProcess;
  ready: Promise<Json>;
  exit: Promise<number | null>;
  stderr: () => string;
}

function spawnServer(args: string[]): Child {
  const child = spawn(process.execPath, ["--import", HOOK, MAIN, ...args], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let stderr = "";
  child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk));
  const exit = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
  const ready = new Promise<Json>((done, fail) => {
    const timer = setTimeout(() => fail(new Error("no ready message in 60 s; stderr: " + stderr)), 60_000);
    child.on("message", (message: Json) => {
      if (message?.type === "ready") (clearTimeout(timer), done(message));
    });
    void exit.then(() => (clearTimeout(timer), fail(new Error("exited before ready; stderr: " + stderr))));
  });
  return { child, ready, exit, stderr: () => stderr };
}

/** The server stops itself on `shutdown` (a hard kill on Windows could leave the database file open and unflushed). */
async function stop(server: Child) {
  server.child.send({ type: "shutdown" });
  const code = await Promise.race([server.exit, new Promise<"timeout">((done) => setTimeout(() => done("timeout"), 30_000).unref())]);
  if (code === "timeout") (server.child.kill("SIGKILL"), assert.fail("the server did not stop in 30 s; stderr: " + server.stderr()));
}

/** A data directory with one suite whose daily time is this minute and whose schedule was saved three days ago. */
async function seedDue(dir: string): Promise<string> {
  await prepareDataDir(dir);
  const db = openDb(dir);
  try {
    const project = createProject(db, { name: "Wired" }).id;
    const repository = createRepository(db, project, { name: "web", location: base }).id;
    const id = createSuite(db, project, { name: "Wired suite", kind: "vitest", repositoryId: repository }).id;
    // 12 hours from now: the nights since the save are all late, whatever the boot time, so the first check records them
    // missed and never starts a run (no run is queued from this test's real clock).
    const minute = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(Date.now() + 12 * 3_600_000));
    saveSchedule(db, id, { enabled: true, time: minute }, new Date(Date.now() - 3 * 86_400_000));
    return id;
  } finally {
    db.close();
  }
}

test("AC10 (wiring): a local server checks the schedules as it starts and records the missed nights; a server started with --public-origin never does", { timeout: 240_000 }, async () => {
  const outcome = (dir: string) => {
    const db = openDb(dir);
    try {
      return {
        occurrences: (db.prepare("SELECT COUNT(*) AS n FROM schedule_occurrences").get() as { n: number }).n,
        queued: (db.prepare("SELECT COUNT(*) AS n FROM schedule_occurrences WHERE run_id IS NOT NULL").get() as { n: number }).n,
        runs: (db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n,
      };
    } finally {
      db.close();
    }
  };
  // Local first: the control that shows the setup can schedule at all.
  const localDir = join(base, "wired-local");
  await seedDue(localDir);
  const localServer = spawnServer(["--port", String(await freePort()), "--data-dir", localDir, "--insecure-memory-key"]);
  try {
    await localServer.ready;
  } finally {
    await stop(localServer);
  }
  const control = outcome(localDir);
  assert.ok(control.occurrences >= 2 && control.queued === 0 && control.runs === 0, "the local server recorded the late nights and started nothing: " + JSON.stringify(control) + "; stderr: " + localServer.stderr());

  // Hosted: the same data, no timer. The first check would run before the server answers anything.
  const hostedDir = join(base, "wired-hosted");
  await seedDue(hostedDir);
  const passwordFile = join(base, "wired-admin-password");
  await writeFile(passwordFile, PASSWORD + "\n");
  const hostedServer = spawnServer([
    "--port", String(await freePort()), "--data-dir", hostedDir, "--insecure-memory-key",
    "--public-origin", "https://bench.example.test", "--bootstrap-admin", "admin", "--bootstrap-password-file", passwordFile,
  ]);
  try {
    await hostedServer.ready;
  } finally {
    await stop(hostedServer);
  }
  assert.deepEqual(outcome(hostedDir), { occurrences: 0, queued: 0, runs: 0 }, "a hosted instance has no scheduler");
});
