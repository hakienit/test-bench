import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import type { Metrics, RunMetrics, UrlMetrics } from "@test-bench/core";
import { readContained } from "./contained.ts";
import { MAX_REPORT_BYTES } from "./junit.ts";
import { redactQuery } from "./redact.ts";

/** Caps per run (TB-077, ADR 0061): URLs kept, report reads and bytes read. */
const MAX_URLS = 50;
const MAX_READS = 200;
const MAX_RUN_BYTES = 100 * 1024 * 1024;
const MAX_URL_LENGTH = 2000;
const MAX_JSON_PATH = 4096;
const MAX_ENTRIES = 10_000;
/** The worker's limits (TB-077 security review): its own heap and a wall-clock time per run. */
const WORKER_HEAP_MB = 256;
const WORKER_TIMEOUT_MS = 10_000;

const MS = { lcpMs: "largest-contentful-paint", fcpMs: "first-contentful-paint", tbtMs: "total-blocking-time", speedIndexMs: "speed-index" } as const;
const SCORES = { performance: "performance", accessibility: "accessibility", bestPractices: "best-practices", seo: "seo" } as const;
const KEYS = [...Object.keys(MS), "cls", ...Object.keys(SCORES)] as Array<keyof Metrics>;

type Plain = Record<string, unknown>;
const plain = (value: unknown): value is Plain => typeof value === "object" && value !== null && !Array.isArray(value);
/** An own property only: a report's `__proto__` or `constructor` key is data, never the prototype. */
const own = (value: unknown, key: string): unknown => (plain(value) && Object.hasOwn(value, key) ? value[key] : undefined);
const inRange = (value: unknown, max: number): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max ? value : null);

/** One report's values as read, before rounding: ms, cls and scores 0-1; null when not a Lighthouse report. */
function rawMetrics(report: unknown): Metrics | null {
  const audits = own(report, "audits");
  if (!plain(audits)) return null;
  const categories = own(report, "categories");
  const metrics = { cls: inRange(own(own(audits, "cumulative-layout-shift"), "numericValue"), 100) } as Metrics;
  for (const [key, id] of Object.entries(MS)) metrics[key as keyof typeof MS] = inRange(own(own(audits, id), "numericValue"), 3_600_000);
  for (const [key, id] of Object.entries(SCORES)) metrics[key as keyof typeof SCORES] = inRange(own(own(categories, id), "score"), 1);
  return metrics;
}

/** Rounding after the median: ms to whole ms, cls to 0.001, scores to whole points. */
function rounded(key: keyof Metrics, value: number | null): number | null {
  if (value === null) return null;
  if (key === "cls") return Math.round(value * 1000) / 1000;
  return key in SCORES ? Math.round(value * 100) : Math.round(value);
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** The metrics of one Lighthouse report (decision 077a-3): only the named own values; null when it has no own plain `audits`. */
export function reportMetrics(report: unknown): Metrics | null {
  const raw = rawMetrics(report);
  return raw && (Object.fromEntries(KEYS.map((key) => [key, rounded(key, raw[key])])) as unknown as Metrics);
}

/** The URL without userinfo and fragment (the grouping key) and its stored form; null when not http(s) or too long. */
function urlForms(raw: unknown): { key: string; stored: string } | null {
  if (typeof raw !== "string" || raw.length > MAX_URL_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.username = "";
  url.password = "";
  url.hash = "";
  return { key: url.href, stored: redactQuery(escaped(url.href)) };
}

// The URL serializer leaves ' (path) and ` (query) as they are, and redactQuery's URL ends at either: a token after one would stay.
const escaped = (text: string) => text.replaceAll("'", "%27").replaceAll("`", "%60");

/**
 * How a secret value can appear in a stored metric URL, for the server's redactor: as written, and as the URL serializer
 * writes it in a path and in a query (it encodes a space but not `@` or `|`, so neither the plain nor the fully encoded
 * form matches).
 */
export function urlSecretForms(value: string): string[] {
  // As the redactor: shorter values would mangle ordinary text.
  if (value.length < 4) return [];
  const forms: string[] = [];
  for (const form of new Set([value, value.normalize("NFC"), value.normalize("NFD")])) {
    const probe = new URL("http://x/");
    probe.pathname = "/" + form;
    const path = probe.pathname.slice(1);
    probe.search = "?" + form;
    forms.push(form, path, probe.search.slice(1), encodeURIComponent(form), new URLSearchParams([["", form]]).toString().slice(1));
    // The URL parser lower-cases a host: a value that could be a host label is found in one too.
    if (/^[a-z0-9-]{1,63}$/i.test(form)) forms.push(form.toLowerCase());
  }
  return [...new Set(forms.map(escaped))];
}

/** A manifest URL as stored (decision 077a-4, runner part): http(s), at most 2,000 characters, no userinfo or fragment, sensitive query values `[redacted]`. */
export function metricUrl(raw: unknown): string | null {
  return urlForms(raw)?.stored ?? null;
}

/**
 * The report file of a manifest entry: a `.json` path that resolves inside `<cwd>/.lighthouseci`, as written or as its
 * real path (`real`; a checkout under a link such as macOS /tmp gets real absolute paths from the tool); null otherwise.
 * readContained still checks the file's real path against the repository.
 */
function reportFile(jsonPath: unknown, cwd: string, real: string | null): string | null {
  if (typeof jsonPath !== "string" || jsonPath.length > MAX_JSON_PATH || !jsonPath.endsWith(".json")) return null;
  const dir = join(cwd, ".lighthouseci");
  const candidates = [resolve(cwd, jsonPath), ...(isAbsolute(jsonPath) ? [] : [resolve(dir, jsonPath)])];
  // relative(), not startsWith: a drive letter in another case is still the same folder on Windows.
  const inside = (folder: string, file: string) => {
    const rel = relative(folder, file);
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  };
  return candidates.find((file) => inside(dir, file) || (real !== null && inside(real, file))) ?? null;
}

/**
 * Per-URL medians of the reports a fresh Lighthouse CI manifest names (decision 077a-2). Reports are read with
 * readContained under `root` (the repository), at most 200 reads and 100 MB per run; the first 50 distinct URLs are
 * kept in manifest order, and at most 10,000 manifest entries are looked at. A report that cannot be read or parsed is
 * skipped; nothing of it is logged. Runs in the server through lighthouseMetrics (a worker), never on the main thread.
 */
export async function readLighthouseMetrics(manifest: unknown, options: { cwd: string; root: string }): Promise<RunMetrics> {
  const groups = new Map<string, { url: string; reports: Metrics[] }>();
  const real = await realpath(join(options.cwd, ".lighthouseci")).catch(() => null);
  let truncated = false;
  let reads = 0;
  let bytes = 0;
  // After a cap the walk goes on without reading, only to learn whether the manifest names more than 50 URLs.
  let reading = true;
  for (const entry of Array.isArray(manifest) ? manifest.slice(0, MAX_ENTRIES) : []) {
    const forms = urlForms(own(entry, "url"));
    if (!forms) continue;
    let group = groups.get(forms.key);
    if (!group) {
      if (groups.size >= MAX_URLS) {
        truncated = true;
        if (!reading) break;
        continue;
      }
      groups.set(forms.key, (group = { url: forms.stored, reports: [] }));
    }
    const file = reading ? reportFile(own(entry, "jsonPath"), options.cwd, real) : null;
    if (!file) continue;
    if (reads++ >= MAX_READS) {
      reading = false;
      continue;
    }
    try {
      const raw = await readContained(file, options.root, MAX_REPORT_BYTES);
      if (!raw) continue;
      bytes += raw.length;
      if (bytes > MAX_RUN_BYTES) {
        reading = false;
        continue;
      }
      const metrics = rawMetrics(JSON.parse(raw.toString("utf8")));
      if (metrics) group.reports.push(metrics);
    } catch {
      // Not JSON, too deep, or not readable: skipped.
    }
  }
  const rows: UrlMetrics[] = [];
  for (const { url, reports } of groups.values()) {
    if (!reports.length) continue;
    const row = { url, runs: reports.length } as UrlMetrics;
    for (const key of KEYS) row[key] = rounded(key, median(reports.map((report) => report[key]).filter((value) => value !== null)));
    rows.push(row);
  }
  return { rows, truncated };
}

/**
 * readLighthouseMetrics on the raw manifest text in a worker thread (lighthouse-worker.ts), so project-written JSON is
 * walked and parsed off the server's main thread, with its own heap limit and a wall-clock limit. Never rejects: a
 * worker that fails, runs out of heap or passes `timeoutMs` gives null. Only the RunMetrics come back.
 */
export function lighthouseMetrics(manifest: string, options: { cwd: string; root: string }, timeoutMs = WORKER_TIMEOUT_MS): Promise<RunMetrics | null> {
  return new Promise((done) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL("./lighthouse-worker.ts", import.meta.url), { workerData: { manifest, ...options }, resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB } });
    } catch {
      return done(null);
    }
    const finish = (metrics: RunMetrics | null) => {
      clearTimeout(timer);
      void worker.terminate();
      done(metrics);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    worker.once("message", (metrics: RunMetrics) => finish(metrics));
    worker.once("error", () => finish(null));
    worker.once("exit", () => finish(null));
  });
}
