// TB-077a (ADR 0061): performance metrics read from the reports Lighthouse CI wrote. Criteria numbers are the spec's.
// The parser and the reader are called directly on fixture folders; executeRun runs a stand-in for @lhci/cli (copies a
// prepared folder into .lighthouseci, as the real tool writes it: absolute jsonPath, lhr-<time>.json) for the criteria that
// belong to the run (stale manifest, cancel, the four category cases, other runners). Reports are in Lighthouse's own layout:
// audits[id].numericValue and categories[id].score. The real tool is AC54-style and gated on TB074_LHCI_DIR (last test).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { executeRun, MAX_REPORT_BYTES, redactor, type RunSpec, starterFiles } from "./index.ts";
import { lighthouseMetrics, metricUrl, readLighthouseMetrics, reportMetrics, urlSecretForms } from "./lighthouse.ts";

const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
const MIB = 1024 * 1024;
const METRIC_KEYS = ["accessibility", "bestPractices", "cls", "fcpMs", "lcpMs", "performance", "seo", "speedIndexMs", "tbtMs"];
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
let base = "";
let count = 0;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tbq077-run-"));
});
after(() => rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

// ---------------------------------------------------------------- fixtures

interface Values {
  lcp?: unknown;
  fcp?: unknown;
  tbt?: unknown;
  si?: unknown;
  cls?: unknown;
  perf?: unknown;
  a11y?: unknown;
  bp?: unknown;
  seo?: unknown;
}
const AUDITS = { lcp: "largest-contentful-paint", fcp: "first-contentful-paint", tbt: "total-blocking-time", si: "speed-index", cls: "cumulative-layout-shift" } as const;
const CATEGORIES = { perf: "performance", a11y: "accessibility", bp: "best-practices", seo: "seo" } as const;

/** A report in Lighthouse's layout; a key left out of `values` is a missing audit or category. */
function report(values: Values, extra: Record<string, unknown> = {}): Json {
  const audits: Json = {};
  const categories: Json = {};
  for (const [key, id] of Object.entries(AUDITS)) if (key in values) audits[id] = { id, title: "Title of " + id, numericValue: values[key as keyof Values] };
  for (const [key, id] of Object.entries(CATEGORIES)) if (key in values) categories[id] = { id, title: id, score: values[key as keyof Values] };
  return { lighthouseVersion: "12.0.0", finalUrl: "https://secret-marker.example.test/final", audits, categories, ...extra };
}
const FULL: Values = { lcp: 2431.6, fcp: 1200.4, tbt: 150.2, si: 3000.2, cls: 0.1234, perf: 0.93, a11y: 0.87, bp: 0.92, seo: 1 };
const FULL_METRICS = { lcpMs: 2432, fcpMs: 1200, tbtMs: 150, speedIndexMs: 3000, cls: 0.123, performance: 93, accessibility: 87, bestPractices: 92, seo: 100 };
const NULLS = { lcpMs: null, fcpMs: null, tbtMs: null, speedIndexMs: null, cls: null, performance: null, accessibility: null, bestPractices: null, seo: null };

/** A run folder with its .lighthouseci. */
async function folder(): Promise<{ cwd: string; dir: string }> {
  const cwd = join(base, "f" + count++);
  await mkdir(join(cwd, ".lighthouseci"), { recursive: true });
  return { cwd, dir: join(cwd, ".lighthouseci") };
}
/** Writes a report file (an object is stringified) and returns its absolute path. */
async function put(path: string, content: unknown): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof content === "string" || Buffer.isBuffer(content) ? content : JSON.stringify(content));
  return path;
}
const entry = (url: unknown, jsonPath: unknown): Json => ({ url, jsonPath, summary: { performance: 0.9 } });
const read = (f: { cwd: string }, manifest: unknown) => readLighthouseMetrics(manifest, { cwd: f.cwd, root: f.cwd });
const rowsOf = async (f: { cwd: string }, manifest: unknown): Promise<Json[]> => (await read(f, manifest)).rows;

/** A valid report of exactly `size` bytes: padded inside a string the parser never reads. */
function sized(values: Values, size: number): Buffer {
  const head = JSON.stringify(report(values)).slice(0, -1) + ',"pad":"';
  const tail = '"}';
  return Buffer.concat([Buffer.from(head), Buffer.alloc(size - head.length - tail.length, "a"), Buffer.from(tail)]);
}

// ---------------------------------------------------------------- 1 to 4: the parser

test("AC1: a valid report gives the five metrics and four scores as numbers (0.93 is 93, LCP 2431.6 is 2432)", () => {
  assert.deepEqual(reportMetrics(report(FULL)), FULL_METRICS);
  assert.deepEqual(reportMetrics(report({ ...FULL, lcp: 0.4, tbt: 0.5, perf: 0, seo: 0.004 })), { ...FULL_METRICS, lcpMs: 0, tbtMs: 1, performance: 0, seo: 0 }, "rounding: ms half up, score to a whole number");
});

test("AC1: a run's row holds the numbers and runs = 1", async () => {
  const f = await folder();
  const path = await put(join(f.dir, "lhr-1.json"), report(FULL));
  const { rows, truncated } = await read(f, [entry("https://shop.example.test/", path)]);
  assert.equal(truncated, false);
  assert.deepEqual(rows, [{ url: "https://shop.example.test/", runs: 1, ...FULL_METRICS }]);
});

test("AC2: three reports of one URL give the median of each metric and runs = 3", async () => {
  const f = await folder();
  const values = [
    { lcp: 1000, fcp: 900, tbt: 300, si: 2000, cls: 0.3, perf: 0.5, a11y: 0.9, bp: 0.9, seo: 0.9 },
    { lcp: 3000, fcp: 100, tbt: 100, si: 4000, cls: 0.1, perf: 0.7, a11y: 0.8, bp: 1, seo: 0.7 },
    { lcp: 2000, fcp: 500, tbt: 200, si: 3000, cls: 0.2, perf: 0.6, a11y: 1, bp: 0.8, seo: 0.8 },
  ];
  const manifest = [];
  for (const [index, v] of values.entries()) manifest.push(entry("https://a.example.test/", await put(join(f.dir, `lhr-${index}.json`), report(v))));
  assert.deepEqual(await rowsOf(f, manifest), [{ url: "https://a.example.test/", runs: 3, lcpMs: 2000, fcpMs: 500, tbtMs: 200, speedIndexMs: 3000, cls: 0.2, performance: 60, accessibility: 90, bestPractices: 90, seo: 80 }]);
});

test("AC2: an even count gives the mean of the two middle values, rounded", async () => {
  const f = await folder();
  const values = [
    { lcp: 100, fcp: 1000, tbt: 10, si: 5, cls: 0.1, perf: 0.9, a11y: 1, bp: 1, seo: 1 },
    { lcp: 400, fcp: 1001, tbt: 20, si: 6, cls: 0.2, perf: 0.94, a11y: 1, bp: 1, seo: 1 },
    { lcp: 300, fcp: 9000, tbt: 40, si: 7, cls: 0.5, perf: 0.1, a11y: 1, bp: 1, seo: 1 },
    { lcp: 200, fcp: 20, tbt: 30, si: 8, cls: 0.9, perf: 0.2, a11y: 1, bp: 1, seo: 1 },
  ];
  const manifest = [];
  for (const [index, v] of values.entries()) manifest.push(entry("https://a.example.test/", await put(join(f.dir, `lhr-${index}.json`), report(v))));
  const [row] = await rowsOf(f, manifest);
  assert.equal(row.runs, 4);
  assert.equal(row.lcpMs, 250, "sorted 100 200 300 400");
  assert.equal(row.fcpMs, 1001, "sorted 20 1000 1001 9000: mean 1000.5 rounds up");
  assert.equal(row.tbtMs, 25);
  assert.equal(row.speedIndexMs, 7, "6.5 rounds up");
  assert.equal(row.cls, 0.35, "0.2 and 0.5");
  assert.equal(row.performance, 55, "sorted 0.1 0.2 0.9 0.94: mean of 0.2 and 0.9");
});

test("AC3: one of three reports lacks CLS: cls is the median of the other two and runs is still 3", async () => {
  const f = await folder();
  const without = { ...FULL };
  delete without.cls;
  const reports = [report({ ...FULL, cls: 0.1 }), report(without), report({ ...FULL, cls: 0.3 })];
  const manifest = [];
  for (const [index, r] of reports.entries()) manifest.push(entry("https://a.example.test/", await put(join(f.dir, `lhr-${index}.json`), r)));
  const [row] = await rowsOf(f, manifest);
  assert.equal(row.runs, 3);
  assert.equal(row.cls, 0.2);
  assert.equal(row.lcpMs, 2432);
});

test("AC3a: three reports that all lack CLS give cls null and the other metrics stored", async () => {
  const f = await folder();
  const without = { ...FULL };
  delete without.cls;
  const manifest = [];
  for (let index = 0; index < 3; index++) manifest.push(entry("https://a.example.test/", await put(join(f.dir, `lhr-${index}.json`), report(without))));
  assert.deepEqual(await rowsOf(f, manifest), [{ url: "https://a.example.test/", runs: 3, ...FULL_METRICS, cls: null }]);
});

test("AC3: a report with no categories gives null scores and keeps the audits; no audit at all gives all null metrics", () => {
  const audits = report(FULL).audits;
  assert.deepEqual(reportMetrics({ audits }), { ...FULL_METRICS, performance: null, accessibility: null, bestPractices: null, seo: null });
  assert.deepEqual(reportMetrics({ audits: {} }), NULLS);
});

test("AC4: a negative, NaN, Infinity, string, or out-of-range value is null for that metric only", () => {
  const bad: Array<[string, unknown[]]> = [
    ["lcp", [-1, NaN, Infinity, -Infinity, "2000", 3_600_001, null, true, {}, []]],
    ["fcp", [-0.5, NaN, Infinity, "1", 3_600_001, undefined]],
    ["tbt", [-1, NaN, Infinity, "100", 3_600_001]],
    ["si", [-1, NaN, Infinity, "100", 3_600_001]],
    ["cls", [-0.001, NaN, Infinity, "0.1", 100.001, 1e9]],
    ["perf", [-0.01, NaN, Infinity, "0.9", 1.01, 93]],
    ["a11y", [-0.01, NaN, Infinity, "0.9", 1.01]],
    ["bp", [-0.01, NaN, Infinity, "0.9", 1.01]],
    ["seo", [-0.01, NaN, Infinity, "0.9", 1.01]],
  ];
  const field: Record<string, keyof typeof FULL_METRICS> = { lcp: "lcpMs", fcp: "fcpMs", tbt: "tbtMs", si: "speedIndexMs", cls: "cls", perf: "performance", a11y: "accessibility", bp: "bestPractices", seo: "seo" };
  for (const [key, values] of bad)
    for (const value of values) {
      const got = reportMetrics(report({ ...FULL, [key]: value }));
      assert.deepEqual(got, { ...FULL_METRICS, [field[key]!]: null }, `${key} = ${String(value)}`);
    }
});

test("AC4: the ends of each range are valid values", () => {
  assert.deepEqual(reportMetrics(report({ ...FULL, lcp: 3_600_000, fcp: 0, cls: 100, perf: 1, seo: 0 })), { ...FULL_METRICS, lcpMs: 3_600_000, fcpMs: 0, cls: 100, performance: 100, seo: 0 });
  assert.equal(reportMetrics(report({ ...FULL, cls: 0 }))!.cls, 0, "zero is a value, not null");
});

// ---------------------------------------------------------------- 5 to 7: what is read

test("AC5: a missing, empty, non-JSON, 20 MB + 1 or other-tool file is skipped; the good report beside them is kept", async () => {
  const f = await folder();
  const good = await put(join(f.dir, "good.json"), report(FULL));
  const entries = [
    entry("https://a.example.test/missing", join(f.dir, "missing.json")),
    entry("https://a.example.test/empty", await put(join(f.dir, "empty.json"), "")),
    entry("https://a.example.test/text", await put(join(f.dir, "text.json"), "not json at all {")),
    entry("https://a.example.test/big", await put(join(f.dir, "big.json"), sized(FULL, MAX_REPORT_BYTES + 1))),
    entry("https://a.example.test/other", await put(join(f.dir, "other.json"), { tool: "something else", audits: "no", results: [1, 2] })),
    entry("https://a.example.test/list", await put(join(f.dir, "list.json"), [{ audits: {} }])),
    entry("https://a.example.test/null", await put(join(f.dir, "null.json"), "null")),
    entry("https://a.example.test/good", good),
  ];
  assert.deepEqual((await rowsOf(f, entries)).map((row) => [row.url, row.runs]), [["https://a.example.test/good", 1]]);
});

test("AC5: a report of exactly the 20 MB cap is read", { timeout: 30_000 }, async () => {
  // About 0.15 s alone.
  const f = await folder();
  const path = await put(join(f.dir, "cap.json"), sized(FULL, MAX_REPORT_BYTES));
  assert.deepEqual(await rowsOf(f, [entry("https://a.example.test/", path)]), [{ url: "https://a.example.test/", runs: 1, ...FULL_METRICS }]);
});

test("AC6: a path outside .lighthouseci, outside the repository, or with another extension is not read", async () => {
  const f = await folder();
  const outside = await folder();
  const elsewhere = await put(join(outside.cwd, "elsewhere.json"), report(FULL));
  const inRoot = await put(join(f.cwd, "x.json"), report(FULL));
  await put(join(f.dir, "report.txt"), report(FULL));
  await put(join(f.dir, "report.json.bak"), report(FULL));
  await mkdir(join(f.dir, "dir.json"));
  const entries = [
    entry("https://a.example.test/1", "../x.json"),
    entry("https://a.example.test/2", inRoot),
    entry("https://a.example.test/3", elsewhere),
    entry("https://a.example.test/4", join(f.dir, "..", "x.json")),
    entry("https://a.example.test/5", join(f.dir, "report.txt")),
    entry("https://a.example.test/6", "report.txt"),
    entry("https://a.example.test/7", join(f.dir, "report.json.bak")),
    entry("https://a.example.test/8", join(f.dir, "dir.json")),
    entry("https://a.example.test/9", "dir.json"),
    entry("https://a.example.test/10", 42),
    entry("https://a.example.test/11", undefined),
    entry("https://a.example.test/12", null),
    entry("https://a.example.test/13", ["report.json"]),
  ];
  assert.deepEqual(await rowsOf(f, entries), []);
  // Non-vacuous: the same files, under the folder with a .json name, are read.
  const ok = await put(join(f.dir, "ok.json"), report(FULL));
  assert.equal((await rowsOf(f, [entry("https://a.example.test/ok", ok)])).length, 1);
});

test("AC6: a file link is not followed (skipped where the platform refuses links)", async (t) => {
  const f = await folder();
  const target = await put(join(f.cwd, "target-report.json"), report(FULL));
  const link = join(f.dir, "linked.json");
  if (!(await symlink(target, link, "file").then(() => true, () => false))) return t.skip("this platform refuses file links without privileges");
  assert.deepEqual(await rowsOf(f, [entry("https://a.example.test/", link)]), []);
});

test("AC6: a .lighthouseci that is a link to a folder outside the repository is not followed", async () => {
  const f = { cwd: join(base, "f" + count++) };
  const outside = join(base, "outside" + count++);
  await mkdir(f.cwd, { recursive: true });
  await put(join(outside, "lhr.json"), report(FULL));
  await symlink(outside, join(f.cwd, ".lighthouseci"), process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(await rowsOf(f, [entry("https://a.example.test/", join(f.cwd, ".lighthouseci", "lhr.json")), entry("https://a.example.test/rel", "lhr.json")]), []);
});

test("AC6a: a valid .json file in .lighthouseci is read under any name, by an absolute, a cwd-relative or a folder-relative jsonPath", async () => {
  const f = await folder();
  const names = ["lhr-1700000000000.json", "my report (final) v2.json", "über Bericht.json", "a.b.c.json", ".hidden.json", "x.JSON.json"];
  const entries: Json[] = [];
  for (const [index, name] of names.entries()) entries.push(entry(`https://a.example.test/abs${index}`, await put(join(f.dir, name), report({ ...FULL, lcp: 1000 + index }))));
  await put(join(f.dir, "sub", "nested.json"), report({ ...FULL, lcp: 5000 }));
  entries.push(entry("https://a.example.test/cwd", join(".lighthouseci", "lhr-1700000000000.json")));
  entries.push(entry("https://a.example.test/folder", "my report (final) v2.json"));
  entries.push(entry("https://a.example.test/nested", "sub/nested.json"));
  const rows = await rowsOf(f, entries);
  assert.deepEqual(rows.map((row) => row.url), entries.map((e) => e.url), "one row per entry, in manifest order");
  assert.deepEqual(rows.map((row) => row.lcpMs), [1000, 1001, 1002, 1003, 1004, 1005, 1000, 1001, 5000]);
});

test("AC6a: a jsonPath written with a different drive-letter or folder-name case still reads (Windows)", async (t) => {
  if (process.platform !== "win32") return t.skip("case-insensitive paths are a Windows matter");
  const f = await folder();
  const path = await put(join(f.dir, "lhr.json"), report(FULL));
  const flipped = path[0] === path[0]!.toLowerCase() ? path[0]!.toUpperCase() + path.slice(1) : path[0]!.toLowerCase() + path.slice(1);
  assert.equal((await rowsOf(f, [entry("https://a.example.test/", flipped)])).length, 1);
});

// ---------------------------------------------------------------- 8: untrusted report content

test("AC8: __proto__, constructor and an inherited audits are not read; an audits array is not a report", () => {
  assert.equal(reportMetrics({ audits: [] }), null);
  assert.equal(reportMetrics({ audits: null }), null);
  assert.equal(reportMetrics({ audits: "x" }), null);
  assert.equal(reportMetrics(null), null);
  assert.equal(reportMetrics([]), null);
  assert.equal(reportMetrics("audits"), null);
  assert.equal(reportMetrics({}), null);
  // Inherited, not own: no value comes through the prototype.
  assert.equal(reportMetrics(Object.create({ audits: report(FULL).audits })), null, "audits on the prototype");
  const inheritedAudit = Object.create({ numericValue: 9999 });
  const inheritedScore = Object.create({ score: 0.5 });
  const got = reportMetrics({ audits: { "largest-contentful-paint": inheritedAudit, "first-contentful-paint": { numericValue: 5 } }, categories: { performance: inheritedScore } });
  assert.deepEqual(got, { ...NULLS, fcpMs: 5 });
  const protoAudits = Object.create({ "largest-contentful-paint": { numericValue: 7777 } });
  assert.deepEqual(reportMetrics({ audits: protoAudits }), NULLS, "audit ids on the prototype of audits");
  // Keys the report sets by JSON: own `__proto__` and `constructor` change nothing.
  const parsed = JSON.parse(`{"__proto__":{"audits":{"speed-index":{"numericValue":1}}},"constructor":{"prototype":{"polluted":true}},"audits":{"__proto__":{"numericValue":2},"constructor":{"numericValue":3},"speed-index":{"numericValue":4000.4}},"categories":{"__proto__":{"score":0.5},"seo":{"score":0.5}}}`);
  assert.deepEqual(reportMetrics(parsed), { ...NULLS, speedIndexMs: 4000, seo: 50 });
  assert.equal(({} as Json).polluted, undefined, "Object.prototype is untouched");
  assert.equal(({} as Json).numericValue, undefined);
});

test("AC8: nothing of a report but the listed numbers is stored; no text of it, and a 10,000-deep nest does not stop the reader", async () => {
  const f = await folder();
  const nest = "[".repeat(10_000) + "]".repeat(10_000);
  const text =
    JSON.stringify(report(FULL, { configSettings: { secret: "SECRET-MARKER-1" }, requestedUrl: "https://marker2.example.test/" }))
      .slice(0, -1) + `,"deep":${nest},"__proto__":{"audits":1},"constructor":"SECRET-MARKER-3"}`;
  const path = await put(join(f.dir, "deep.json"), text);
  const other = await put(join(f.dir, "ok.json"), report(FULL));
  const result = await read(f, [entry("https://a.example.test/deep", path), entry("https://a.example.test/ok", other)]);
  const stored = JSON.stringify(result);
  for (const marker of ["SECRET-MARKER", "marker2", "secret-marker", "Title of", "lighthouseVersion"]) assert.ok(!stored.includes(marker), "stored text holds " + marker);
  for (const row of result.rows) assert.deepEqual(Object.keys(row).sort(), ["runs", "url", ...METRIC_KEYS].sort());
  assert.deepEqual(result.rows.at(-1), { url: "https://a.example.test/ok", runs: 1, ...FULL_METRICS }, "the next report is still read");
  assert.ok(result.rows.length === 2 || result.rows[0]!.url === "https://a.example.test/ok", "the deep report is a row of its own values or skipped");
});

// ---------------------------------------------------------------- 9, 9a, 9b: the caps

test("AC9: the first 50 distinct URLs in manifest order are kept; a 51st sets truncated and is not read", async () => {
  const f = await folder();
  const manifest: Json[] = [];
  for (let n = 0; n < 51; n++) manifest.push(entry(`https://a.example.test/p${n}`, await put(join(f.dir, `lhr-${n}.json`), report({ ...FULL, lcp: 1000 + n }))));
  const { rows, truncated } = await read(f, manifest);
  assert.equal(truncated, true);
  assert.deepEqual(rows.map((row) => row.url), manifest.slice(0, 50).map((e) => e.url));
  assert.equal(rows[49]!.lcpMs, 1049);
  // Exactly 50 distinct URLs (two reports for one of them) is not truncated; skipped entries do not count.
  const fifty = manifest.slice(0, 50);
  fifty.push(entry("https://a.example.test/p0", manifest[0].jsonPath), entry("ftp://not-http.example.test/", manifest[0].jsonPath), entry(7, manifest[0].jsonPath));
  const exact = await read(f, fifty);
  assert.equal(exact.truncated, false);
  assert.equal(exact.rows.length, 50);
  assert.equal(exact.rows[0]!.runs, 2);
});

test("AC9a: more than 200 reports in one run: only the first 200 are read", { timeout: 30_000 }, async () => {
  // About 2.5 s alone (205 small files).
  const f = await folder();
  const manifest: Json[] = [];
  for (let n = 0; n < 205; n++) manifest.push(entry("https://a.example.test/", await put(join(f.dir, `lhr-${n}.json`), report({ ...FULL, lcp: 1000 + n }))));
  const [row] = await rowsOf(f, manifest);
  assert.equal(row.runs, 200);
  assert.equal(row.lcpMs, 1100, "median of 1000..1199 is 1099.5, rounded: report 201 on is not in it");
});

test("AC9b: reports adding up to more than 100 MB: reading stops at that total and the rest are ignored", { timeout: 60_000 }, async () => {
  // Seven reports of 18 MiB: five are 90 MiB (under 100 MB in any unit), the sixth takes the total past it. About 0.5 s alone.
  const f = await folder();
  const manifest: Json[] = [];
  for (let n = 0; n < 7; n++) manifest.push(entry(`https://a.example.test/p${n}`, await put(join(f.dir, `big-${n}.json`), sized({ ...FULL, lcp: 1000 + n }, 18 * MIB))));
  const { rows } = await read(f, manifest);
  assert.deepEqual(rows.map((row) => row.url), manifest.slice(0, 5).map((e) => e.url), "the first five; the sixth is discarded and nothing after it is read");
  assert.deepEqual(rows.map((row) => row.lcpMs), [1000, 1001, 1002, 1003, 1004]);
});

// ---------------------------------------------------------------- 10: the URL

test("AC10: metricUrl clears userinfo and fragment, hides query secrets, and refuses non-http, long and non-string values", () => {
  assert.equal(metricUrl("https://user:pw@host.example.test/a?token=abc#frag"), "https://host.example.test/a?token=[redacted]");
  assert.equal(metricUrl("http://user@host.example.test/"), "http://host.example.test/");
  assert.equal(metricUrl("https://host.example.test/p?page=2&api_key=k1&q=x#access_token=t"), "https://host.example.test/p?page=2&api_key=[redacted]&q=x");
  assert.equal(metricUrl("https://host.example.test/a?token=abc"), "https://host.example.test/a?token=[redacted]");
  assert.equal(metricUrl("HTTP://Host.Example.Test:8080/Path"), "http://host.example.test:8080/Path", "normalised by URL");
  for (const bad of ["ftp://host.example.test/", "file:///etc/passwd", "javascript:alert(1)", "data:text/html,x", "//host.example.test/", "host.example.test", "", "not a url", "wss://host.example.test/", 42, null, undefined, {}, ["https://a.test/"]])
    assert.equal(metricUrl(bad), null, String(bad));
  const exact = "https://h.example.test/" + "a".repeat(2000 - "https://h.example.test/".length);
  assert.equal(exact.length, 2000);
  assert.equal(metricUrl(exact), exact);
  assert.equal(metricUrl(exact + "a"), null, "2001 characters");
});

test("AC10: the reader stores only the cleaned URL; two pages equal after hiding keep a row each", async () => {
  const f = await folder();
  const one = await put(join(f.dir, "1.json"), report({ ...FULL, lcp: 1000 }));
  const two = await put(join(f.dir, "2.json"), report({ ...FULL, lcp: 3000 }));
  const rows = await rowsOf(f, [entry("https://u:p@host.example.test/a?token=aaa#x", one), entry("https://host.example.test/a?token=bbb", two), entry("ftp://host.example.test/", one), entry("https://host.example.test/" + "a".repeat(2001), one)]);
  assert.deepEqual(rows.map((row) => [row.url, row.runs, row.lcpMs]), [["https://host.example.test/a?token=[redacted]", 1, 1000], ["https://host.example.test/a?token=[redacted]", 1, 3000]], "no shared median, both kept");
  const stored = JSON.stringify(rows);
  for (const secret of ["aaa", "bbb", "u:p", "#x"]) assert.ok(!stored.includes(secret), secret);
});

test("AC10: a quote in the path or a backtick in the query does not end the URL for the redactor: the token after it is hidden and the characters are stored encoded", () => {
  const cases = ["https://e.test/?a=`&token=abc", "https://e.test/it's/x?token=abc", "https://e.test/it's?a=`b`&api_key=abc&c=1", "https://e.test/a`b?session=abc#frag"];
  for (const raw of cases) {
    const stored = metricUrl(raw)!;
    assert.ok(stored, raw);
    assert.ok(!stored.includes("abc"), raw + " -> " + stored);
    assert.ok(!stored.includes("'") && !stored.includes("`"), "encoded: " + stored);
    assert.match(stored, /(token|api_key|session)=\[redacted\]/, stored);
  }
  assert.equal(metricUrl(cases[0]!), "https://e.test/?a=%60&token=[redacted]");
  assert.equal(metricUrl(cases[1]!), "https://e.test/it%27s/x?token=[redacted]");
});

test("AC10: the secret forms of a value the URL serializer half-encodes (space, @, |) cover how it sits in a path and in a query", () => {
  const value = "pa@ss wor|d";
  const forms = urlSecretForms(value);
  assert.ok(forms.includes(value), "as written");
  const stored = metricUrl(`https://e.test/a/${value}/x?q=${value}`)!;
  // Used as the server does it: every form is masked, whatever way the serializer wrote it.
  assert.equal(redactor(forms, "[redacted]")(stored), "https://e.test/a/[redacted]/x?q=[redacted]", stored);
});

test("manifest shapes: a manifest that is not a list, and entries that are not objects or lack a URL or path, are skipped without losing the good entries", async () => {
  const f = await folder();
  const good = entry("https://a.example.test/ok", await put(join(f.dir, "ok.json"), report(FULL)));
  for (const manifest of [null, undefined, "manifest", 42, {}, { 0: good, length: 1 }, [] as unknown[]]) assert.deepEqual(await read(f, manifest), { rows: [], truncated: false }, JSON.stringify(manifest));
  const rows = await rowsOf(f, [null, 5, "x", [], undefined, { url: 5 }, { jsonPath: "ok.json" }, { url: "https://a.example.test/nopath" }, { url: "https://a.example.test/badpath", jsonPath: { toString: () => "ok.json" } }, good]);
  assert.deepEqual(rows.map((row) => row.url), ["https://a.example.test/ok"]);
});

test("AC9, AC9a: truncated stays right when the 200-read cap is reached before the 51st URL; exactly 50 URLs is not truncated", async () => {
  const f = await folder();
  const first = await put(join(f.dir, "first.json"), report(FULL));
  const many = Array.from({ length: 200 }, () => entry("https://a.example.test/p0", first));
  const later = (from: number, to: number) => Array.from({ length: to - from }, (_, n) => entry(`https://a.example.test/p${from + n}`, first));
  // 200 reads on p0, then 50 more URLs (51 in all): the walk goes on without reading and finds the 51st.
  const over = await read(f, [...many, ...later(1, 51)]);
  assert.equal(over.truncated, true);
  assert.deepEqual(over.rows.map((row) => [row.url, row.runs]), [["https://a.example.test/p0", 200]], "reads stopped at 200: later URLs have no report");
  // 50 in all: not truncated.
  const exact = await read(f, [...many, ...later(1, 50)]);
  assert.equal(exact.truncated, false);
  assert.deepEqual(exact.rows.map((row) => row.runs), [200]);
});

test("AC9, AC9b: truncated stays right when the 100 MB cap is reached before the 51st URL", { timeout: 30_000 }, async () => {
  // Seven reports of 18 MiB, then URLs that are not read. About 0.5 s alone.
  const f = await folder();
  const manifest: Json[] = [];
  for (let n = 0; n < 7; n++) manifest.push(entry(`https://a.example.test/p${n}`, await put(join(f.dir, `big-${n}.json`), sized({ ...FULL, lcp: 1000 + n }, 18 * MIB))));
  const small = await put(join(f.dir, "small.json"), report(FULL));
  for (let n = 7; n < 50; n++) manifest.push(entry(`https://a.example.test/p${n}`, small));
  const fifty = await read(f, manifest);
  assert.equal(fifty.truncated, false, "50 URLs");
  assert.equal(fifty.rows.length, 5);
  manifest.push(entry("https://a.example.test/p50", small));
  const fiftyOne = await read(f, manifest);
  assert.equal(fiftyOne.truncated, true, "51 URLs");
  assert.equal(fiftyOne.rows.length, 5);
});

test("AC9: a URL with no counted report takes one of the 50 places and gets no row; the 200-read cap counts attempts, not good reads", async () => {
  const f = await folder();
  const ok = await put(join(f.dir, "ok.json"), report(FULL));
  const missing = join(f.dir, "missing.json");
  const manifest = [entry("https://a.example.test/p0", missing), ...Array.from({ length: 50 }, (_, n) => entry(`https://a.example.test/p${n + 1}`, ok))];
  const result = await read(f, manifest);
  assert.equal(result.truncated, true, "51 URLs listed");
  assert.deepEqual(result.rows.map((row) => row.url), Array.from({ length: 49 }, (_, n) => `https://a.example.test/p${n + 1}`), "p0 has no row and p50 did not fit");
  // 200 attempts on a missing file, then a good report: not read. With 199 attempts it is.
  const attempts = (count: number) => [...Array.from({ length: count }, () => entry("https://a.example.test/missing", missing)), entry("https://a.example.test/good", ok)];
  assert.deepEqual(await rowsOf(f, attempts(200)), []);
  assert.deepEqual((await rowsOf(f, attempts(199))).map((row) => row.url), ["https://a.example.test/good"]);
});

test("AC2: the median is taken on the raw values and rounded after: 100.6 and 101.6 give 101, not 102", async () => {
  const f = await folder();
  const manifest = [];
  for (const [index, v] of [{ lcp: 100.6, perf: 0.896, cls: 0.0004 }, { lcp: 101.6, perf: 0.905, cls: 0.0014 }].entries()) manifest.push(entry("https://a.example.test/", await put(join(f.dir, `r${index}.json`), report({ ...FULL, ...v }))));
  const [row] = await rowsOf(f, manifest);
  assert.equal(row.lcpMs, 101, "mean 101.1 (rounding each first would give 102)");
  assert.equal(row.performance, 90, "mean 0.9005 (each first: 90 and 91 give 91)");
  assert.equal(row.cls, 0.001, "mean 0.0009");
});

// ---------------------------------------------------------------- round 2: secret forms, links, the worker, the walk cap

test("AC10: a secret value shorter than 4 characters gives no form, so it never masks ordinary text; 4 characters do", () => {
  for (const short of ["", "a", "é", "ab", "abc", "é@ "]) assert.deepEqual(urlSecretForms(short), [], JSON.stringify(short));
  assert.notDeepEqual(urlSecretForms("ab@c"), []);
  assert.equal(redactor(urlSecretForms("é"), "[redacted]")("https://e.test/caf%C3%A9 café"), "https://e.test/caf%C3%A9 café");
});

test("AC10: encodeURIComponent, form-encoded, lower-case host and NFC/NFD forms of a secret are hidden in the stored URL", () => {
  const hide = (value: string, raw: string) => redactor(urlSecretForms(value), "[redacted]")(metricUrl(raw)!);
  const value = "p@ss'wörd (1)!~";
  assert.equal(hide(value, `https://e.test/a/${encodeURIComponent(value)}/x`), "https://e.test/a/[redacted]/x", "encodeURIComponent in a path");
  assert.equal(hide(value, `https://e.test/a?q=${encodeURIComponent(value)}&p=2`), "https://e.test/a?q=[redacted]&p=2", "encodeURIComponent in a query");
  assert.equal(hide(value, `https://e.test/a?q=${new URLSearchParams({ q: value }).toString().slice(2)}&p=2`), "https://e.test/a?q=[redacted]&p=2", "form-encoded (space as +)");
  assert.equal(hide("p@ss'word", `https://e.test/a/${encodeURIComponent("p@ss'word")}/x`), "https://e.test/a/[redacted]/x", "p@ss'word written with encodeURIComponent");
  assert.equal(hide("My-Secret-Host", "https://My-Secret-Host.example.test/p"), "https://[redacted].example.test/p", "the serializer lower-cases a host label");
  const nfc = "café-secret";
  const nfd = nfc.normalize("NFD");
  assert.notEqual(nfc, nfd);
  assert.equal(hide(nfc, `https://e.test/a/${nfd}/x`), "https://e.test/a/[redacted]/x", "stored as NFD, secret is NFC");
  assert.equal(hide(nfd, `https://e.test/a/${nfc}/x`), "https://e.test/a/[redacted]/x", "stored as NFC, secret is NFD");
  assert.equal(hide(nfc, `https://e.test/a/${nfc}/x`), "https://e.test/a/[redacted]/x");
});

test("AC6a: an absolute jsonPath inside the real .lighthouseci is read when the run's folder is reached through a link (a junction on Windows)", async () => {
  const real = join(base, "real" + count++);
  await mkdir(join(real, ".lighthouseci"), { recursive: true });
  const path = await put(join(real, ".lighthouseci", "lhr.json"), report(FULL));
  const linked = join(base, "linked" + count++);
  await symlink(real, linked, process.platform === "win32" ? "junction" : "dir");
  const f = { cwd: linked };
  // Lighthouse CI writes the real path; the run's cwd is the link.
  assert.deepEqual((await rowsOf(f, [entry("https://a.example.test/abs", path), entry("https://a.example.test/rel", ".lighthouseci/lhr.json"), entry("https://a.example.test/folder", "lhr.json")])).map((row) => row.url), ["https://a.example.test/abs", "https://a.example.test/rel", "https://a.example.test/folder"]);
  // Still refused: a real path outside the repository, and one inside it but outside .lighthouseci.
  const outside = await put(join(base, "outside" + count++, ".lighthouseci", "lhr.json"), report(FULL));
  const sibling = await put(join(real, "lhr.json"), report(FULL));
  assert.deepEqual(await rowsOf(f, [entry("https://a.example.test/o", outside), entry("https://a.example.test/s", sibling)]), []);
});

// The server reads through lighthouseMetrics: the manifest text, the folders and a wall clock (10 s; a short one for the test).
const workerRead = (f: { cwd: string }, manifest: unknown, timeoutMs?: number) => lighthouseMetrics(JSON.stringify(manifest), { cwd: f.cwd, root: f.cwd }, timeoutMs);

test("worker: the reports are read in a worker and give the same rows as the in-thread reader", async () => {
  const f = await folder();
  const manifest = [entry("https://a.example.test/", await put(join(f.dir, "a.json"), report(FULL))), entry("https://a.example.test/other", await put(join(f.dir, "b.json"), report({ ...FULL, lcp: 3000 })))];
  assert.deepEqual(await workerRead(f, manifest), await read(f, manifest));
  assert.equal((await workerRead(f, manifest))!.rows.length, 2);
  assert.equal(await lighthouseMetrics("not json", { cwd: f.cwd, root: f.cwd }), null, "a manifest text that is not JSON gives null");
});

test("worker: a read that outlives its wall clock gives null, not rows and not a hang; the same read with the real clock gives its rows", { timeout: 30_000 }, async () => {
  // Five reports of 18 MiB, read with a 1 ms clock: the worker cannot finish. About 0.5 s alone.
  const f = await folder();
  const manifest: Json[] = [];
  for (let n = 0; n < 5; n++) manifest.push(entry(`https://a.example.test/p${n}`, await put(join(f.dir, `big-${n}.json`), sized({ ...FULL, lcp: 1000 + n }, 18 * MIB))));
  assert.equal(await workerRead(f, manifest, 1), null);
  assert.equal((await workerRead(f, manifest))!.rows.length, 5);
});

test("worker: reading large reports does not parse them on the calling thread, and the event loop keeps running", { timeout: 30_000 }, async (t) => {
  // Five reports of 18 MiB. A read on the main thread would call JSON.parse on 18 MiB strings here. About 0.5 s alone.
  const f = await folder();
  const manifest: Json[] = [];
  for (let n = 0; n < 5; n++) manifest.push(entry(`https://a.example.test/p${n}`, await put(join(f.dir, `big-${n}.json`), sized({ ...FULL, lcp: 1000 + n }, 18 * MIB))));
  const parsedHere: number[] = [];
  const original = JSON.parse;
  t.mock.method(JSON, "parse", (text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
    if (typeof text === "string" && text.length > MIB) parsedHere.push(text.length);
    return original(text, reviver);
  });
  let ticks = 0;
  const timer = setInterval(() => ticks++, 5);
  try {
    assert.equal((await workerRead(f, manifest))!.rows.length, 5);
  } finally {
    clearInterval(timer);
  }
  assert.deepEqual(parsedHere, [], "no report was parsed by the main thread");
  assert.ok(ticks > 0, "the loop ticked while the reports were read");
});

test("AC9: at most 10,000 manifest entries are walked: an entry after them is not seen", async () => {
  const f = await folder();
  const good = await put(join(f.dir, "ok.json"), report(FULL));
  const filler = (n: number) => Array.from({ length: n }, () => ({ url: "https://a.example.test/filler" }));
  assert.deepEqual((await rowsOf(f, [...filler(9_999), entry("https://a.example.test/seen", good)])).map((row) => row.url), ["https://a.example.test/seen"]);
  assert.deepEqual(await rowsOf(f, [...filler(10_000), entry("https://a.example.test/unseen", good)]), []);
});

// ---------------------------------------------------------------- the run: a stand-in lighthouse tool

const FAKE_TOOL = `const fs = require("node:fs"), path = require("node:path");
const cwd = process.cwd();
const mode = process.env.FAKE_MODE || "copy";
if (mode !== "none") {
  const dest = path.join(cwd, ".lighthouseci");
  fs.mkdirSync(dest, { recursive: true });
  for (const name of fs.readdirSync(path.join(cwd, "fixture"))) {
    let data = fs.readFileSync(path.join(cwd, "fixture", name));
    if (name === "manifest.json") data = Buffer.from(data.toString().replaceAll("$CWD", JSON.stringify(cwd).slice(1, -1)));
    fs.writeFileSync(path.join(dest, name), data);
  }
}
if (mode === "hang") {
  fs.writeFileSync(path.join(cwd, "written.txt"), "1");
  setInterval(() => {}, 1000);
} else process.exit(Number(process.env.FAKE_EXIT || 0));
`;
// getBuiltinModule: the same text runs as the CommonJS cli.js and the ES module vitest.mjs.
const FAKE_TEST_TOOL = `const fs = process.getBuiltinModule("node:fs"), path = process.getBuiltinModule("node:path");
fs.mkdirSync(path.join(process.cwd(), ".lighthouseci"), { recursive: true });
for (const name of ["manifest.json", "lhr-1.json"]) fs.copyFileSync(path.join(process.cwd(), "fixture", name), path.join(process.cwd(), ".lighthouseci", name));
`;
const SUMMARY = { performance: 0.93, accessibility: 0.87, "best-practices": 0.92, seo: 1 };

/** A project folder whose stand-in tool copies `fixture/` into .lighthouseci; the manifest's "$CWD" becomes the folder. */
async function project(kind: RunSpec["kind"], files: Record<string, unknown>): Promise<string> {
  const cwd = join(base, "p" + count++);
  const tool = { lighthouse: ["@lhci", "cli", "src", "cli.js"], vitest: ["vitest", "vitest.mjs"], playwright: ["@playwright", "test", "cli.js"] }[kind];
  await put(join(cwd, "node_modules", ...tool), kind === "lighthouse" ? FAKE_TOOL : FAKE_TEST_TOOL);
  for (const [name, content] of Object.entries(files)) await put(join(cwd, "fixture", name), content);
  return cwd;
}
const lighthouseManifest = (urls: Array<[string, string]>) => urls.map(([url, file]) => ({ url, isRepresentativeRun: true, htmlPath: "$CWD/.lighthouseci/x.html", jsonPath: file.startsWith("/") || file.includes(":") ? file : "$CWD/.lighthouseci/" + file, summary: SUMMARY }));

function runSpec(cwd: string, kind: RunSpec["kind"], env: Record<string, string> = {}, signal = new AbortController().signal): RunSpec {
  const name = "r" + count++;
  return { kind, cwd, args: [], env, secrets: [], artifactsDir: join(base, name + "-artifacts"), scratchDir: join(base, name + "-scratch"), timeoutMs: 110_000, signal, onEvent: () => {} };
}
const metricRows = (outcome: Json): Json[] => outcome.metrics?.rows ?? [];

test("AC1: a run through the tool's own layout (absolute jsonPath, lhr-<time>.json) ends with its metric row; the four category cases are as before", { timeout: 30_000 }, async () => {
  const cwd = await project("lighthouse", { "manifest.json": lighthouseManifest([["https://shop.example.test/", "lhr-1700000000001.json"]]), "lhr-1700000000001.json": report(FULL) });
  const outcome = await executeRun(runSpec(cwd, "lighthouse"));
  assert.equal(outcome.status, "passed", JSON.stringify(outcome));
  assert.deepEqual(outcome.metrics, { rows: [{ url: "https://shop.example.test/", runs: 1, ...FULL_METRICS }], truncated: false });
  assert.deepEqual(outcome.results.map((r) => r.caseId).sort(), ["LH-ACCESSIBILITY", "LH-BESTPRACTICES", "LH-PERFORMANCE", "LH-SEO"]);
});

test("AC5, AC12: skipped reports change neither the status nor the four category cases nor the error code", { timeout: 30_000 }, async () => {
  const urls: Array<[string, string]> = [["https://a.example.test/missing", "missing.json"], ["https://a.example.test/text", "text.json"], ["https://a.example.test/other", "other.json"]];
  const withBad = await project("lighthouse", { "manifest.json": lighthouseManifest(urls), "text.json": "{ not json", "other.json": { hello: "world" } });
  const without = await project("lighthouse", { "manifest.json": lighthouseManifest(urls) });
  const a = await executeRun(runSpec(withBad, "lighthouse"));
  const b = await executeRun(runSpec(without, "lighthouse"));
  assert.equal(a.status, "passed");
  assert.deepEqual(metricRows(a), []);
  assert.deepEqual([a.status, a.errorCode, a.exitCode, a.results], [b.status, b.errorCode, b.exitCode, b.results]);
  assert.equal(a.results.length, 4);
  // A failing run (non-zero exit) keeps the same cases, now failed, and still carries its metrics.
  const cwd = await project("lighthouse", { "manifest.json": lighthouseManifest([["https://a.example.test/", "lhr.json"]]), "lhr.json": report(FULL) });
  const failed = await executeRun(runSpec(cwd, "lighthouse", { FAKE_EXIT: "1" }));
  assert.deepEqual([failed.status, failed.errorCode], ["failed", "suite-failed"]);
  assert.deepEqual(metricRows(failed).map((row) => row.lcpMs), [2432]);
});

test("AC7: a manifest older than the run's start gives no rows", { timeout: 30_000 }, async () => {
  const cwd = await project("lighthouse", {});
  const old = new Date(Date.now() - 3_600_000);
  const manifest = join(cwd, ".lighthouseci", "manifest.json");
  const lhr = await put(join(cwd, ".lighthouseci", "lhr-old.json"), report(FULL));
  await put(manifest, lighthouseManifest([["https://a.example.test/", lhr]]));
  for (const path of [manifest, lhr]) await utimes(path, old, old);
  const stale = await executeRun(runSpec(cwd, "lighthouse", { FAKE_MODE: "none" }));
  assert.deepEqual(metricRows(stale), [], "the tool wrote nothing: the old files are not read");
  assert.deepEqual(stale.results, []);
  // Non-vacuous: the same files with a manifest dated after the run started (an hour ahead) are read.
  const ahead = new Date(Date.now() + 3_600_000);
  await utimes(manifest, ahead, ahead);
  const fresh = await executeRun(runSpec(cwd, "lighthouse", { FAKE_MODE: "none" }));
  assert.equal(metricRows(fresh).length, 1, "a fresh manifest is read");
});

test("AC11: a cancelled run reads no reports", { timeout: 30_000 }, async () => {
  const cwd = await project("lighthouse", { "manifest.json": lighthouseManifest([["https://a.example.test/", "lhr.json"]]), "lhr.json": report(FULL) });
  const controller = new AbortController();
  const running = executeRun(runSpec(cwd, "lighthouse", { FAKE_MODE: "hang" }, controller.signal));
  const deadline = Date.now() + 60_000;
  while (!existsSync(join(cwd, "written.txt"))) {
    assert.ok(Date.now() < deadline, "the stand-in tool wrote its files");
    await new Promise((done) => setTimeout(done, 50));
  }
  controller.abort();
  const outcome = await running;
  assert.equal(outcome.status, "cancelled");
  assert.deepEqual(metricRows(outcome), []);
});

test("AC15: a Vitest or Playwright run carries no metrics, even with a .lighthouseci next to it", { timeout: 30_000 }, async () => {
  for (const kind of ["vitest", "playwright"] as const) {
    const cwd = await project(kind, { "manifest.json": lighthouseManifest([["https://a.example.test/", "lhr-1.json"]]), "lhr-1.json": report(FULL) });
    const outcome = await executeRun(runSpec(cwd, kind));
    assert.ok(existsSync(join(cwd, ".lighthouseci", "lhr-1.json")), "the trap is in place: " + kind);
    assert.ok(!outcome.metrics, kind + ": " + JSON.stringify(outcome.metrics));
    assert.ok(!("metrics" in outcome) || outcome.metrics === null || outcome.metrics === undefined);
  }
});

// ---------------------------------------------------------------- the real tool (not in pnpm check)


test("AC54-style: the starter Lighthouse suite run by Test Bench stores a metric row with LCP and a performance score (needs TB074_LHCI_DIR)", { timeout: 300_000 }, async (t) => {
  const installed = process.env.TB074_LHCI_DIR;
  if (!installed) return t.skip("TB074_LHCI_DIR is not set: no @lhci/cli install to run (the EM runs this once by hand for Gate 2)");
  const sampleRequire = createRequire(join(SAMPLE, "package.json"));
  const playwright = sampleRequire(sampleRequire.resolve("playwright", { paths: [dirname(sampleRequire.resolve("@playwright/test"))] }));
  const chrome: boolean = await playwright.chromium.launch({ channel: "chrome" }).then((browser: { close(): Promise<void> }) => browser.close().then(() => true), () => false);
  if (!chrome) return t.skip("Google Chrome is not installed on this computer (channel chrome)");
  if (!existsSync(join(installed, "node_modules", "@lhci", "cli", "src", "cli.js"))) return t.skip("TB074_LHCI_DIR holds no node_modules/@lhci/cli");
  const html = `<!doctype html><html lang="en"><head><title>Shop</title><meta name="viewport" content="width=device-width"></head><body><main><h1>Shop</h1></main></body></html>`;
  const server: Server = createServer((_request, response) => response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const dir = join(base, "real" + count++);
    await mkdir(dir, { recursive: true });
    for (const { path, content } of starterFiles("https://example.com/app/")) await put(join(dir, path), content);
    await symlink(join(installed, "node_modules"), join(dir, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/app/`;
    const outcome = await executeRun(runSpec(dir, "lighthouse", { TEST_BENCH_BASE_URL: url }));
    assert.equal(outcome.status, "passed", JSON.stringify(outcome) + outcome.logs.stderr);
    const rows = metricRows(outcome);
    assert.ok(rows.length >= 1, "at least one metric row: " + JSON.stringify(outcome.metrics));
    assert.ok(rows.some((row) => row.lcpMs !== null && row.performance !== null), "a row with LCP and a performance score: " + JSON.stringify(rows));
    assert.ok(rows.every((row) => !row.url.includes("#") && !row.url.includes("@")));
  } finally {
    await new Promise((done) => server.close(done));
  }
});
