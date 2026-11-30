export type CaseStatus = "passed" | "failed" | "skipped";

export interface CaseResult {
  caseId: string;
  title: string;
  file: string | null;
  status: CaseStatus;
  durationMs: number;
  retries: number;
  flaky: boolean;
  errorCode: string | null;
  message: string | null;
  /** Every attempt of a Playwright test (TB-059); left out by the other tools. */
  attempts?: Attempt[];
  /** Numbered test.steps of the last attempt (TB-052, ADR 0036): [] for a Playwright test without them; left out by the other tools. */
  steps?: ResultStep[];
}

/** A test.step titled "N. ...": the case's step N. */
export interface ResultStep {
  number: number;
  title: string;
  status: CaseStatus;
  durationMs: number;
  /** Failed steps only: the redacted error message, at most 2000 characters. */
  error?: string;
}

/** One try of a test. Attachment paths are relative to the run's artifacts folder; the server still checks every one. */
export interface Attempt {
  attempt: number;
  status: CaseStatus;
  /** Failed attempts: message and stack, newlines kept. */
  error?: string;
  /** The number (1-500) of the first numbered step that failed in this attempt (TB-059b); left out when there is none. */
  failedStep?: number;
  attachments: Array<{ name: string; contentType: string; path: string }>;
  /** Snapshot files of failed screenshot comparisons (TB-059c): `-expected.png` names, paths relative to the run's working folder; left out when none. */
  baselines?: Array<{ name: string; path: string }>;
}

export interface ProgressEvent {
  code: string;
  caseId?: string;
  title?: string;
  status?: string;
  errorCode?: string | null;
  durationMs?: number;
  completed?: number;
  total?: number | null;
  attempt?: number;
  retrying?: boolean;
  /** app-version (ADR 0035): what the version URL reported, or unknown. */
  version?: string;
  commit?: string;
  unknown?: boolean;
  /** step (ADR 0045): one Playwright step of the followed test; `failed` only on a failed end. */
  stepId?: number;
  kind?: "pw:api" | "expect" | "step";
  state?: "begin" | "end";
  failed?: true;
  /** live-picture: always false, sent once by a Playwright older than 1.59. */
  available?: false;
}

const EVENT_CODES = new Set(["runner-started", "tests-collected", "test-started", "test-finished", "config-invalid", "app-version", "step", "live-picture"]);
const STEP_KINDS = new Set(["pw:api", "expect", "step"]);
// Playwright's titles for calls with typed text: the reporter already shows the text as `…`; anything else is cut to that form.
const INPUT_STEP = /^(Fill|Type|Press sequentially|Insert text|Insert|Set input files)\b/;
// A press of one character, alone or with modifiers ("a", "Shift+A"), is typed text too; named keys ("Enter") stay.
const CHARACTER_PRESS = /^Press "(?:[A-Za-z]+\+)*[^]"/u;
export const CASE_ID = /^(?:[A-Z]{1,8}\d{2}[a-z]?|[A-Z][A-Z0-9]{0,9}(?:-[A-Z0-9]{1,12}){1,2}|CASE-[A-F0-9]{12})(?:-[A-F0-9]{6})?$/;
export const ERROR_CODES = new Set(["assertion-failed", "test-timeout", "test-interrupted"]);

const text = (value: unknown, max: number) =>
  typeof value === "string" && value.trim() ? value.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max) : undefined;
const count = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

/** Keeps only known fields with bounded values; anything else a reporter printed is dropped. */
export function sanitizeEvent(raw: unknown): ProgressEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const event = raw as Record<string, unknown>;
  if (typeof event.code !== "string" || !EVENT_CODES.has(event.code)) return null;
  // Never a message: the reason stays in the redacted log.
  if (event.code === "config-invalid") return { code: event.code };
  if (event.code === "app-version") {
    // The wrapper cuts values to 100 characters; a longer one did not come from it and is dropped.
    const value = (raw: unknown) => (typeof raw === "string" && raw.length <= 100 ? text(raw, 100)?.trim() || undefined : undefined);
    const [version, commit] = [value(event.version), value(event.commit)];
    return version || commit ? { code: event.code, ...(version ? { version } : {}), ...(commit ? { commit } : {}) } : { code: event.code, unknown: true };
  }
  if (event.code === "live-picture") return { code: event.code, available: false };
  const caseId = typeof event.caseId === "string" && CASE_ID.test(event.caseId) ? event.caseId : undefined;
  if (event.code === "step") {
    const { attempt, stepId, kind, state } = event;
    const whole = (value: unknown, max: number) => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max;
    let title = text(event.title, 240)?.trim();
    if (!caseId || !whole(attempt, 20) || !whole(stepId, 1e9) || !STEP_KINDS.has(kind as string) || (state !== "begin" && state !== "end") || !title) return null;
    const verb = INPUT_STEP.exec(title)?.[1];
    if (verb && !title.startsWith(`${verb} "…"`)) title = `${verb} "…"`;
    if (CHARACTER_PRESS.test(title)) title = 'Press "…"';
    const durationMs = state === "end" ? count(event.durationMs) : undefined;
    return {
      code: event.code,
      caseId,
      attempt: attempt as number,
      stepId: stepId as number,
      kind: kind as ProgressEvent["kind"],
      title,
      state,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(state === "end" && event.failed === true ? { failed: true as const } : {}),
    };
  }
  return {
    code: event.code,
    caseId,
    title: text(event.title, 240),
    status: ["passed", "failed", "skipped"].includes(event.status as string) ? (event.status as string) : undefined,
    errorCode: ERROR_CODES.has(event.errorCode as string) ? (event.errorCode as string) : null,
    durationMs: count(event.durationMs),
    completed: count(event.completed),
    total: event.total === null ? null : count(event.total),
    attempt: count(event.attempt),
    retrying: event.retrying === true,
  };
}

const CONTENT_TYPE = /^[a-z]+\/[a-z0-9.+-]+$/;
const MAX_ERROR = 16 * 1024;

/** A reporter attachment kept only with a bounded name and type and a relative path that cannot leave its folder. */
function attachment(raw: unknown): Attempt["attachments"] {
  const { name, contentType, path } = (raw ?? {}) as Record<string, unknown>;
  if (typeof name !== "string" || !name || name.length > 200 || /[\u0000-\u001f\u007f]/.test(name)) return [];
  if (typeof contentType !== "string" || contentType.length > 100 || !CONTENT_TYPE.test(contentType)) return [];
  if (typeof path !== "string" || !path || path.length > 500 || /[\u0000-\u001f\u007f]/.test(path)) return [];
  // Absolute (POSIX, UNC, drive letter) or with a `..` segment under either separator: refused.
  if (/^(?:[/\\]|[A-Za-z]:)/.test(path) || path.split(/[/\\]/).includes("..")) return [];
  return [{ name, contentType, path }];
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** A reporter's baseline kept only with an `-expected.png` name and a bounded relative `.png` path; the server checks the path again (`..` too). */
function baseline(raw: unknown): NonNullable<Attempt["baselines"]> {
  const { name, path } = (raw ?? {}) as Record<string, unknown>;
  if (typeof name !== "string" || !name || name.length > 200 || CONTROL.test(name) || !name.toLowerCase().endsWith("-expected.png")) return [];
  if (typeof path !== "string" || !path || path.length > 500 || CONTROL.test(path) || /^(?:[/\\]|[A-Za-z]:)/.test(path) || !path.toLowerCase().endsWith(".png")) return [];
  return [{ name, path }];
}

function attempts(value: unknown): Attempt[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.slice(0, 20).flatMap((raw): Attempt[] => {
    const item = (raw ?? {}) as Record<string, unknown>;
    const number = item.attempt;
    if (typeof number !== "number" || !Number.isInteger(number) || number < 1 || number > 20) return [];
    if (item.status !== "passed" && item.status !== "failed" && item.status !== "skipped") return [];
    const attempt: Attempt = {
      attempt: number,
      status: item.status,
      attachments: Array.isArray(item.attachments) ? item.attachments.slice(0, 20).flatMap(attachment) : [],
    };
    const error =
      item.status === "failed" && typeof item.error === "string"
        ? item.error.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
        : "";
    if (error.trim() && error.length <= MAX_ERROR) attempt.error = error;
    const failed = item.failedStep;
    if (typeof failed === "number" && Number.isInteger(failed) && failed >= 1 && failed <= 500) attempt.failedStep = failed;
    const snapshots = Array.isArray(item.baselines) ? item.baselines.slice(0, 20).flatMap(baseline) : [];
    if (snapshots.length) attempt.baselines = snapshots;
    return [attempt];
  });
}

const MAX_STEP_ERROR = 2000;

/** Numbered steps as the Playwright reporter wrote them; the report was redacted before this cut. */
function steps(value: unknown): ResultStep[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.slice(0, 100).flatMap((raw): ResultStep[] => {
    const item = (raw ?? {}) as Record<string, unknown>;
    const { number, status } = item;
    if (typeof number !== "number" || !Number.isInteger(number) || number < 1 || number > 500) return [];
    if (status !== "passed" && status !== "failed" && status !== "skipped") return [];
    const title = text(item.title, 240);
    if (!title) return [];
    const step: ResultStep = { number, title, status, durationMs: count(item.durationMs) ?? 0 };
    const error =
      status === "failed" && typeof item.error === "string"
        ? item.error.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").slice(0, MAX_STEP_ERROR)
        : "";
    if (error.trim()) step.error = error;
    return [step];
  });
}

/** Reads a CTRF report (ours or any tool's) into case results. Unknown statuses count as skipped. */
export function parseCtrf(source: unknown): CaseResult[] {
  const tests = (source as { results?: { tests?: unknown } })?.results?.tests;
  if ((source as { reportFormat?: unknown })?.reportFormat !== "CTRF" || !Array.isArray(tests))
    throw new Error("invalid-ctrf");
  return tests.slice(0, 20_000).map((raw: Record<string, unknown>, index) => {
    const extra = (raw.extra ?? {}) as Record<string, unknown>;
    const status: CaseStatus = raw.status === "passed" || raw.status === "failed" ? raw.status : "skipped";
    const errorCode = ERROR_CODES.has(extra.errorCode as string) ? (extra.errorCode as string) : status === "failed" ? "assertion-failed" : null;
    const tries = attempts(extra.attempts);
    const numbered = steps(extra.steps);
    return {
      ...(tries ? { attempts: tries } : {}),
      ...(numbered ? { steps: numbered } : {}),
      caseId: typeof extra.caseId === "string" && CASE_ID.test(extra.caseId) ? extra.caseId : "CASE-" + String(index).padStart(12, "0"),
      title: text(raw.name, 240) ?? "unknown",
      file: text(raw.filePath, 500) ?? null,
      status,
      durationMs: count(raw.duration) ?? 0,
      retries: count(raw.retries) ?? 0,
      flaky: raw.flaky === true,
      errorCode,
      message: status === "failed" ? (text(raw.message, 500) ?? null) : null,
    };
  });
}

/** Lighthouse CI manifest: one result per category with the average score across URLs. */
export function parseLighthouseManifest(source: unknown, passed: boolean): CaseResult[] {
  const categories = { performance: "Performance", accessibility: "Accessibility", "best-practices": "Best practices", seo: "SEO" };
  const scores = new Map<string, number[]>();
  for (const item of Array.isArray(source) ? source : []) {
    const summary = (item as { summary?: Record<string, unknown> })?.summary ?? {};
    for (const key of Object.keys(categories)) {
      const value = summary[key];
      if (typeof value === "number" && value >= 0 && value <= 1) scores.set(key, [...(scores.get(key) ?? []), value]);
    }
  }
  return [...scores].map(([key, values]) => {
    const score = Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 100);
    return {
      caseId: "LH-" + key.toUpperCase().replace(/[^A-Z]/g, ""),
      title: categories[key as keyof typeof categories] + " score " + score,
      file: null,
      status: passed ? "passed" : "failed",
      durationMs: 0,
      retries: 0,
      flaky: false,
      errorCode: passed ? null : "assertion-failed",
      message: passed ? null : "Lighthouse CI budgets failed; see the project's lighthouserc.",
    } satisfies CaseResult;
  });
}
