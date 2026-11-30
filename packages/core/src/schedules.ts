import { audit } from "./audit.ts";
import { transaction, type Db } from "./db.ts";
import { getSuite } from "./suites.ts";
import { ConflictError, InputError } from "./validate.ts";

// Scheduled runs (TB-078, ADR 0065): one daily time per suite in the computer's local time, one occurrence row per suite
// and local date. The scheduler (apps/server) starts or records each due date; this module holds the data and time rules.

export type MissedReason =
  | "app-not-running"
  | "queue-full"
  | "suite-busy"
  | "repository-not-ready"
  | "production-confirmation-needed"
  | "target-missing"
  | "start-failed";

export const MISSED_REASONS: readonly MissedReason[] = [
  "app-not-running",
  "queue-full",
  "suite-busy",
  "repository-not-ready",
  "production-confirmation-needed",
  "target-missing",
  "start-failed",
];

export interface SuiteSchedule {
  suiteId: string;
  enabled: boolean;
  /** "HH:MM", 24-hour, the computer's local time. */
  time: string;
  /** A target id of the suite; it may have been removed from the suite since the save. */
  target: string;
  /** A valid stored production confirmation now (`scheduleConfirmation`). */
  confirmed: boolean;
  savedAt: string;
  /** The next due instant after max(now, savedAt) whose date has no occurrence yet; null when disabled. */
  nextRunAt: string | null;
  /** The 7 latest missed dates, newest first. */
  missed: Array<{ date: string; dueAt: string; reason: MissedReason }>;
}

export interface PendingOccurrence {
  suiteId: string;
  projectId: string;
  date: string;
  dueAt: string;
  /** Seen within 2 minutes of its due instant: start it; otherwise record it missed `app-not-running`. */
  onTime: boolean;
  target: string;
}

/** TB-078b: what the Overview shows of the schedules of one project (local mode only). */
export interface ScheduleSignals {
  /** The earliest next run among the enabled schedules (a tie: the older suite); null when none has a next date. */
  next: { suiteId: string; suiteName: string; at: string; date: string; time: string; day: "today" | "tomorrow" | null } | null;
  items: ScheduleAttention[];
}

export type ScheduleAttention =
  | { kind: "missed"; suiteId: string; suiteName: string; date: string; time: string; reason: MissedReason }
  | { kind: "stale"; suiteId: string; suiteName: string; days: number; since: string };

const TIME = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const DAY = 86_400_000;
const ON_TIME_MS = 120_000;
const WINDOW = 7;
const KEEP_DAYS = 30;

const formats = new Map<string, Intl.DateTimeFormat>();

/** The wall-clock time of `at` in `timeZone`, as if that wall time were UTC (second precision). */
function wall(at: number, timeZone: string): number {
  let format = formats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-CA", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    formats.set(timeZone, format);
  }
  const part = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!, part.second!);
}

const shiftDate = (date: string, days: number) => new Date(Date.parse(date + "T00:00:00Z") + days * DAY).toISOString().slice(0, 10);

export function localZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** The local calendar date ("YYYY-MM-DD") of `at` in `timeZone`. */
export function localDate(at: Date, timeZone: string): string {
  return new Date(wall(at.getTime(), timeZone)).toISOString().slice(0, 10);
}

/**
 * The earliest instant whose wall time in `timeZone` is on `date` at or after `time`: exactly `time` on a normal day, the
 * first of two on a repeated hour, the end of the gap when the clock skips `time`.
 */
export function dueAt(date: string, time: string, timeZone: string): Date {
  const target = Date.parse(date + "T" + time + ":00Z");
  // The zone's offsets a day before and after: at most one change lies between them.
  const candidates = [-DAY, DAY].map((shift) => target - (wall(target + shift, timeZone) - (target + shift))).sort((a, b) => a - b);
  const exact = candidates.find((candidate) => wall(candidate, timeZone) === target);
  if (exact !== undefined) return new Date(exact);
  // The clock skips `time`: the earliest instant whose wall time is past it, found to the second.
  let [low, high] = candidates as [number, number];
  while (high - low > 1000) {
    const middle = low + Math.floor((high - low) / 2000) * 1000;
    if (wall(middle, timeZone) >= target) high = middle;
    else low = middle;
  }
  return new Date(high);
}

type ScheduleRow = { suite_id: string; enabled: number; time: string; target: string; saved_at: string };

/** The suite's environment id when the stored confirmation is valid now (same environment, still production); else null. */
export function scheduleConfirmation(db: Db, suiteId: string): string | null {
  const row = db
    .prepare(
      "SELECT sc.confirmed_environment_id AS id FROM schedules sc JOIN suites s ON s.id = sc.suite_id JOIN environments e ON e.id = s.environment_id WHERE sc.suite_id = ? AND sc.confirmed_environment_id = s.environment_id AND e.production = 1",
    )
    .get(suiteId) as { id: string } | undefined;
  return row?.id ?? null;
}

export function getSchedule(db: Db, suiteId: string, now = new Date(), timeZone = localZone()): SuiteSchedule | null {
  getSuite(db, suiteId);
  const row = db.prepare("SELECT * FROM schedules WHERE suite_id = ?").get(suiteId) as ScheduleRow | undefined;
  if (!row) return null;
  let nextRunAt: string | null = null;
  if (row.enabled) {
    const today = localDate(now, timeZone);
    const from = Math.max(now.getTime(), Date.parse(row.saved_at));
    const taken = new Set(
      (db.prepare("SELECT date FROM schedule_occurrences WHERE suite_id = ? AND date >= ?").all(suiteId, today) as Array<{ date: string }>).map(
        ({ date }) => date,
      ),
    );
    for (let days = 0; days <= 8 && !nextRunAt; days++) {
      const date = shiftDate(today, days);
      const at = dueAt(date, row.time, timeZone);
      if (at.getTime() > from && !taken.has(date)) nextRunAt = at.toISOString();
    }
  }
  const missed = db
    .prepare("SELECT date, due_at, missed FROM schedule_occurrences WHERE suite_id = ? AND missed IS NOT NULL ORDER BY date DESC LIMIT ?")
    .all(suiteId, WINDOW) as Array<{ date: string; due_at: string; missed: MissedReason }>;
  return {
    suiteId,
    enabled: row.enabled === 1,
    time: row.time,
    target: row.target,
    confirmed: scheduleConfirmation(db, suiteId) !== null,
    savedAt: row.saved_at,
    nextRunAt,
    missed: missed.map((item) => ({ date: item.date, dueAt: item.due_at, reason: item.missed })),
  };
}

const STALE_MS = 2 * DAY;

/** "HH:MM" of `at` in `timeZone`. */
const localTime = (at: number, timeZone: string) => new Date(wall(at, timeZone)).toISOString().slice(11, 16);

/**
 * The Overview's schedule lines for a project: the next run, a suite whose latest date was missed and a suite with no
 * passed or failed run for 48 hours since the later of that run and its save. Only enabled schedules count; null when none.
 */
export function scheduleSignals(db: Db, projectId: string, now = new Date(), timeZone = localZone()): ScheduleSignals | null {
  const suites = db
    .prepare("SELECT s.id, s.name, sc.saved_at FROM schedules sc JOIN suites s ON s.id = sc.suite_id WHERE s.project_id = ? AND sc.enabled = 1 ORDER BY s.created_at, s.rowid")
    .all(projectId) as Array<{ id: string; name: string; saved_at: string }>;
  if (suites.length === 0) return null;
  const today = localDate(now, timeZone);
  const signals: ScheduleSignals = { next: null, items: [] };
  for (const suite of suites) {
    const nextRunAt = getSchedule(db, suite.id, now, timeZone)!.nextRunAt;
    // Strictly earlier only, so a tie keeps the older suite.
    if (nextRunAt && (!signals.next || nextRunAt < signals.next.at)) {
      const date = localDate(new Date(nextRunAt), timeZone);
      signals.next = {
        suiteId: suite.id,
        suiteName: suite.name,
        at: nextRunAt,
        date,
        time: localTime(Date.parse(nextRunAt), timeZone),
        day: date === today ? "today" : date === shiftDate(today, 1) ? "tomorrow" : null,
      };
    }
    // Any later row (a run, an unsettled claim, a run since deleted) shows a start was attempted after a missed night.
    const latest = db.prepare("SELECT date, due_at, missed FROM schedule_occurrences WHERE suite_id = ? ORDER BY date DESC LIMIT 1").get(suite.id) as
      | { date: string; due_at: string; missed: MissedReason | null }
      | undefined;
    if (latest?.missed)
      signals.items.push({ kind: "missed", suiteId: suite.id, suiteName: suite.name, date: latest.date, time: localTime(Date.parse(latest.due_at), timeZone), reason: latest.missed });
    const last = db.prepare("SELECT MAX(COALESCE(finished_at, created_at)) AS at FROM runs WHERE suite_id = ? AND status IN ('passed', 'failed')").get(suite.id) as { at: string | null };
    const since = Math.max(Date.parse(suite.saved_at), last.at ? Date.parse(last.at) : 0);
    if (now.getTime() - since >= STALE_MS)
      signals.items.push({ kind: "stale", suiteId: suite.id, suiteName: suite.name, days: Math.floor((now.getTime() - since) / DAY), since: new Date(since).toISOString() });
  }
  return signals;
}

/**
 * Inserts or replaces the suite's schedule. Every save restarts the count: nothing due before it is run or missed. On a
 * production environment, switching on needs `confirmProduction` equal to the environment id (ADR 0034), or no id and a
 * stored confirmation that is still valid (kept); a confirmation is stored only then, so switching off never needs it.
 */
export function saveSchedule(db: Db, suiteId: string, input: unknown, now = new Date(), timeZone = localZone()): SuiteSchedule {
  // Reads and write in one transaction: a change to the suite or environment by another process cannot slip between them.
  transaction(db, () => save(db, suiteId, input, now));
  return getSchedule(db, suiteId, now, timeZone)!;
}

function save(db: Db, suiteId: string, input: unknown, now: Date) {
  const suite = getSuite(db, suiteId);
  const body = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  if (typeof body.enabled !== "boolean") throw new InputError("enabled", "invalid");
  if (typeof body.time !== "string" || !TIME.test(body.time)) throw new InputError("time", "invalid");
  const current = db.prepare("SELECT target FROM schedules WHERE suite_id = ?").get(suiteId) as { target: string } | undefined;
  const ids = suite.targets.map((target) => target.id);
  // Absent: the current scope while the suite still has it, else the suite's first.
  const target = body.target === undefined ? (current && ids.includes(current.target) ? current.target : ids[0]) : body.target;
  if (typeof target !== "string" || !ids.includes(target)) throw new InputError("target", "invalid");
  const confirm = body.confirmProduction;
  if (confirm !== undefined && (typeof confirm !== "string" || confirm.length < 1 || confirm.length > 100))
    throw new InputError("confirmProduction", "invalid");
  const production =
    suite.environmentId !== null &&
    (db.prepare("SELECT production FROM environments WHERE id = ?").get(suite.environmentId) as { production: number } | undefined)?.production === 1;
  // Switching on without an id keeps a stored confirmation that is still valid (the dialog sends the id only when typed).
  const kept = production && body.enabled && confirm === undefined ? scheduleConfirmation(db, suiteId) : null;
  if (production && body.enabled && confirm !== suite.environmentId && !kept) throw new ConflictError("production-confirmation-required");
  const confirmed = production && (confirm === suite.environmentId || kept) ? suite.environmentId : null;
  db.prepare(
    "INSERT INTO schedules (suite_id, enabled, time, target, confirmed_environment_id, saved_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (suite_id) DO UPDATE SET enabled = excluded.enabled, time = excluded.time, target = excluded.target, confirmed_environment_id = excluded.confirmed_environment_id, saved_at = excluded.saved_at",
  ).run(suiteId, body.enabled ? 1 : 0, body.time, target, confirmed, now.toISOString());
  audit(db, "schedule.update", suiteId, { projectId: suite.projectId, suite: suite.name, time: body.time, enabled: body.enabled, target, confirmed: confirmed !== null });
}

/**
 * The dates to start or record now, schedules in suite creation order, dates oldest first: per enabled schedule the 7
 * latest local dates (today back 7 days) due after its save and by `now` that have no occurrence row yet.
 */
export function pendingOccurrences(db: Db, now: Date, timeZone: string): PendingOccurrence[] {
  const schedules = db
    .prepare(
      "SELECT sc.suite_id, sc.time, sc.target, sc.saved_at, s.project_id FROM schedules sc JOIN suites s ON s.id = sc.suite_id WHERE sc.enabled = 1 ORDER BY s.created_at, s.rowid",
    )
    .all() as Array<ScheduleRow & { project_id: string }>;
  if (schedules.length === 0) return [];
  const today = localDate(now, timeZone);
  const dates = Array.from({ length: WINDOW + 1 }, (_, days) => shiftDate(today, -days));
  // Every date in the window is due within the last 9 days; the bound only lets the due_at index skip older rows.
  const taken = new Set(
    (db.prepare("SELECT suite_id, date FROM schedule_occurrences WHERE due_at >= ?").all(new Date(now.getTime() - 9 * DAY).toISOString()) as Array<{ suite_id: string; date: string }>).map(
      (row) => row.suite_id + " " + row.date,
    ),
  );
  const pending: PendingOccurrence[] = [];
  for (const schedule of schedules) {
    const savedAt = Date.parse(schedule.saved_at);
    const due = dates
      .map((date) => ({ date, at: dueAt(date, schedule.time, timeZone).getTime() }))
      .filter(({ at }) => at > savedAt && at <= now.getTime())
      .slice(0, WINDOW)
      .filter(({ date }) => !taken.has(schedule.suite_id + " " + date))
      .reverse();
    for (const { date, at } of due)
      pending.push({
        suiteId: schedule.suite_id,
        projectId: schedule.project_id,
        date,
        dueAt: new Date(at).toISOString(),
        onTime: now.getTime() - at <= ON_TIME_MS,
        target: schedule.target,
      });
  }
  return pending;
}

/**
 * Writes a date's row once; false when the date already had one. A written row prunes rows due over 30 days ago, and
 * missed rows due over a day ahead (left by a clock that jumped forward).
 */
export function recordOccurrence(
  db: Db,
  occurrence: { suiteId: string; date: string; dueAt: string; runId?: string; missed?: MissedReason },
  now: Date,
): boolean {
  return transaction(db, () => {
    const { changes } = db
      .prepare("INSERT OR IGNORE INTO schedule_occurrences (suite_id, date, due_at, run_id, missed, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(occurrence.suiteId, occurrence.date, occurrence.dueAt, occurrence.runId ?? null, occurrence.missed ?? null, now.toISOString());
    if (changes === 0) return false;
    // Ahead: missed rows only; a row with a run or a claim keeps protecting its date from a second start.
    db.prepare("DELETE FROM schedule_occurrences WHERE due_at < ? OR (due_at > ? AND run_id IS NULL AND missed IS NOT NULL)").run(
      new Date(now.getTime() - KEEP_DAYS * DAY).toISOString(),
      new Date(now.getTime() + DAY).toISOString(),
    );
    return true;
  });
}

/** Takes a date before its start (no outcome yet: not missed, still "has a row"); false when the date already had a row. */
export function claimOccurrence(db: Db, occurrence: { suiteId: string; date: string; dueAt: string }, now: Date): boolean {
  return recordOccurrence(db, { suiteId: occurrence.suiteId, date: occurrence.date, dueAt: occurrence.dueAt }, now);
}

/** Writes the outcome of a claimed date; a date that already has an outcome keeps it. */
export function settleOccurrence(db: Db, suiteId: string, date: string, outcome: { runId?: string; missed?: MissedReason }) {
  db.prepare("UPDATE schedule_occurrences SET run_id = ?, missed = ? WHERE suite_id = ? AND date = ? AND run_id IS NULL AND missed IS NULL").run(
    outcome.runId ?? null,
    outcome.missed ?? null,
    suiteId,
    date,
  );
}
