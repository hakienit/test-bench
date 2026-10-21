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
}

const EVENT_CODES = new Set(["runner-started", "tests-collected", "test-started", "test-finished"]);
const CASE_ID = /^(?:[A-Z]{1,8}\d{2}[a-z]?|[A-Z][A-Z0-9]{0,9}(?:-[A-Z0-9]{1,12}){1,2}|CASE-[A-F0-9]{12})(?:-[A-F0-9]{6})?$/;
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
  const caseId = typeof event.caseId === "string" && CASE_ID.test(event.caseId) ? event.caseId : undefined;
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

/** Reads a CTRF report (ours or any tool's) into case results. Unknown statuses count as skipped. */
export function parseCtrf(source: unknown): CaseResult[] {
  const tests = (source as { results?: { tests?: unknown } })?.results?.tests;
  if ((source as { reportFormat?: unknown })?.reportFormat !== "CTRF" || !Array.isArray(tests))
    throw new Error("invalid-ctrf");
  return tests.slice(0, 20_000).map((raw: Record<string, unknown>, index) => {
    const extra = (raw.extra ?? {}) as Record<string, unknown>;
    const status: CaseStatus = raw.status === "passed" || raw.status === "failed" ? raw.status : "skipped";
    const errorCode = ERROR_CODES.has(extra.errorCode as string) ? (extra.errorCode as string) : status === "failed" ? "assertion-failed" : null;
    return {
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
