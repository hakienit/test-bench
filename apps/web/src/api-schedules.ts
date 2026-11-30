import { request } from "./api";

export type MissedReason =
  | "app-not-running"
  | "queue-full"
  | "suite-busy"
  | "repository-not-ready"
  | "production-confirmation-needed"
  | "target-missing"
  | "start-failed";

/** One daily schedule per suite (TB-078). Local mode only: a hosted instance answers 404 `not-found` and the web shows no section. */
export interface SuiteSchedule {
  suiteId: string;
  enabled: boolean;
  /** "HH:MM", 24-hour, the computer's local time. */
  time: string;
  /** A target id of the suite; it may no longer exist. */
  target: string;
  /** A valid stored production confirmation exists now. */
  confirmed: boolean;
  savedAt: string;
  /** Null when the schedule is off. */
  nextRunAt: string | null;
  /** The 7 latest missed nights, newest first. `date` is a local YYYY-MM-DD. */
  missed: Array<{ date: string; dueAt: string; reason: MissedReason }>;
}

export interface ScheduleBody {
  enabled: boolean;
  time: string;
  target?: string;
  /** The production environment's ID, sent only after the person typed its name (or the schedule is already confirmed for it). */
  confirmProduction?: string;
}

/** Why a night did not run, to finish "Missed <date> at <time>: …". */
export const MISSED_WORDS: Record<MissedReason, string> = {
  "app-not-running": "app was not running",
  "queue-full": "the run queue was full",
  "suite-busy": "a run of this suite was still queued or running",
  "repository-not-ready": "the repository was not ready",
  "production-confirmation-needed": "production needs your confirmation",
  "target-missing": "the scope no longer exists",
  "start-failed": "the run could not be queued",
};

export const schedulesApi = {
  /** Null when the suite never had a schedule. */
  get: (suiteId: string) => request<{ schedule: SuiteSchedule | null }>("GET", `/suites/${suiteId}/schedule`).then((body) => body.schedule ?? null),
  save: (suiteId: string, body: ScheduleBody) => request<{ schedule: SuiteSchedule }>("PUT", `/suites/${suiteId}/schedule`, body).then((reply) => reply.schedule),
};
