import {
  type Db,
  getEnvironment,
  getSuite,
  InputError,
  localZone,
  type MissedReason,
  claimOccurrence,
  notifyQuarantineExpiring,
  notifyScheduleMissed,
  pendingOccurrences,
  scheduleConfirmation,
  settleOccurrence,
  withActor,
} from "@test-bench/core";
import { HttpError } from "./http.ts";
import type { RunManager } from "./runs.ts";

// enqueue's refusals by code; anything else is start-failed.
const REFUSALS: Record<string, MissedReason> = {
  "queue-full": "queue-full",
  "repository-not-ready": "repository-not-ready",
  "production-confirmation-required": "production-confirmation-needed",
};

/**
 * Scheduled runs (TB-078, ADR 0065), local servers only: each check queues the on-time occurrences through
 * `RunManager.enqueue` (every ADR 0034 check stays) and records late ones missed. A check is synchronous and never
 * throws; one bad suite never stops the others. The (suite, local date) row keeps a date from starting twice.
 * The same tick has a second duty (TB-083b): the notice for a quarantine entry that ends within 3 days.
 */
export class Scheduler {
  private readonly db: Db;
  private readonly runs: Pick<RunManager, "enqueue">;
  /** Tests inject both; by default the system clock and time zone, read at each check. */
  private readonly clock: { now?: () => Date; timeZone?: string };
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(db: Db, runs: Pick<RunManager, "enqueue">, clock: { now?: () => Date; timeZone?: string } = {}) {
    this.db = db;
    this.runs = runs;
    this.clock = clock;
  }

  check(): void {
    if (this.stopped) return;
    // Nobody is present: the start and its audit rows are the system's, whatever context the call came from.
    withActor({ kind: "system", id: null, name: "" }, () => {
      const now = this.clock.now?.() ?? new Date();
      // TB-083b: first, so a failed schedule read cannot skip it; it swallows its own failure.
      const zone = this.clock.timeZone ?? localZone();
      notifyQuarantineExpiring(this.db, now, zone);
      let due: ReturnType<typeof pendingOccurrences>;
      try {
        due = pendingOccurrences(this.db, now, zone);
      } catch {
        process.stderr.write("scheduler: check-failed\n");
        return;
      }
      const missedBySuite = new Map<string, number>();
      for (const item of due) {
        // The date is claimed before anything starts: a row, even one never settled, means it never starts again.
        try {
          if (!claimOccurrence(this.db, { suiteId: item.suiteId, date: item.date, dueAt: item.dueAt }, now)) continue;
        } catch {
          process.stderr.write("scheduler: record-failed\n");
          continue;
        }
        let outcome: { runId: string } | { missed: MissedReason };
        try {
          outcome = item.onTime ? this.launch(item.suiteId, item.target) : { missed: "app-not-running" };
        } catch (error) {
          const code = error instanceof InputError ? (error.field === "target" ? "target" : error.code) : error instanceof HttpError ? error.message : "";
          const missed = code === "target" ? "target-missing" : REFUSALS[code];
          if (!missed) process.stderr.write("scheduler: start-failed\n");
          outcome = { missed: missed ?? "start-failed" };
        }
        // Apart from the start: a failed write must not record a queued night as start-failed. Unsettled, the claim stays.
        try {
          settleOccurrence(this.db, item.suiteId, item.date, outcome);
          if ("missed" in outcome) missedBySuite.set(item.suiteId, (missedBySuite.get(item.suiteId) ?? 0) + 1);
        } catch {
          process.stderr.write("scheduler: record-failed\n");
        }
      }
      // One notice per suite per check (TB-078b); it swallows its own failure, so it cannot touch a recorded night.
      for (const [suiteId, nights] of missedBySuite) notifyScheduleMissed(this.db, suiteId, nights, now);
    });
  }

  /** The first check at once, then one every `everyMs`; the timer never keeps the process alive. */
  start(everyMs = 30_000): void {
    if (this.stopped || this.timer) return;
    this.check();
    this.timer = setInterval(() => this.check(), everyMs);
    this.timer.unref();
  }

  /** Final: a shutdown may come before the start, and nothing may be queued after the runs stopped. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Decision 6 in order; throws enqueue's refusal, mapped by check(). */
  private launch(suiteId: string, targetId: string): { runId: string } | { missed: MissedReason } {
    const suite = getSuite(this.db, suiteId);
    const target = suite.targets.find((item) => item.id === targetId);
    if (!target) return { missed: "target-missing" };
    const environment = suite.environmentId ? getEnvironment(this.db, suite.environmentId) : null;
    // Only a confirmation valid now, never one from a request; enqueue checks it again, and the run's turn once more.
    const confirmed = scheduleConfirmation(this.db, suiteId);
    if (environment?.production && confirmed !== environment.id) return { missed: "production-confirmation-needed" };
    if (this.db.prepare("SELECT 1 FROM runs WHERE suite_id = ? AND status IN ('queued', 'running') LIMIT 1").get(suiteId)) return { missed: "suite-busy" };
    // No label: enqueue builds the default one, with " · scheduled", so the two cannot drift.
    const run = this.runs.enqueue({
      suiteId,
      target: target.id,
      scheduled: true,
      confirmProduction: environment?.production && confirmed ? confirmed : undefined,
    });
    return { runId: run.id };
  }
}
