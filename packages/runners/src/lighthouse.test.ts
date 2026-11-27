import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { executeRun, metricUrl, readLighthouseMetrics, redactor, reportMetrics, urlSecretForms } from "./index.ts";

let base: string;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-lh-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

/** A report in Lighthouse's layout with the given LCP and performance score. */
const report = (lcp: unknown, score: unknown = 0.9, extra: Record<string, unknown> = {}) => ({
  audits: {
    "largest-contentful-paint": { numericValue: lcp },
    "first-contentful-paint": { numericValue: 1000 },
    "total-blocking-time": { numericValue: 50 },
    "speed-index": { numericValue: 1500 },
    "cumulative-layout-shift": { numericValue: 0.0123 },
  },
  categories: { performance: { score }, accessibility: { score: 1 }, "best-practices": { score: 0.5 }, seo: { score: 0 } },
  ...extra,
});

test("reportMetrics reads the named own values, rounds them, and nulls a bad value only", () => {
  assert.deepEqual(reportMetrics(report(2431.6, 0.93)), {
    lcpMs: 2432, fcpMs: 1000, tbtMs: 50, speedIndexMs: 1500, cls: 0.012, performance: 93, accessibility: 100, bestPractices: 50, seo: 0,
  });
  for (const bad of [-1, Number.NaN, Infinity, "2000", 3_600_001, null]) assert.equal(reportMetrics(report(bad))!.lcpMs, null, String(bad));
  assert.equal(reportMetrics(report(10, 1.01))!.performance, null);
  assert.equal(reportMetrics({ audits: {} })!.performance, null, "no categories: null scores");
  for (const other of [null, [], "x", { audits: [] }, { audits: null }, { data: 1 }, JSON.parse('{"__proto__":{"audits":{}}}')])
    assert.equal(reportMetrics(other), null);
  // Inherited values are not read.
  const audits = Object.create({ "largest-contentful-paint": { numericValue: 5 } });
  assert.equal(reportMetrics({ audits })!.lcpMs, null);
});

test("metricUrl keeps http(s) only, drops userinfo and fragment, and masks sensitive query values", () => {
  assert.equal(metricUrl("https://user:pw@example.test/a?token=abc&q=1#frag"), "https://example.test/a?token=[redacted]&q=1");
  assert.equal(metricUrl("ftp://example.test/"), null);
  assert.equal(metricUrl("javascript:alert(1)"), null);
  assert.equal(metricUrl("not a url"), null);
  assert.equal(metricUrl(42), null);
  assert.equal(metricUrl("https://e.test/" + "a".repeat(1985)), "https://e.test/" + "a".repeat(1985), "2,000 characters");
  assert.equal(metricUrl("https://e.test/" + "a".repeat(1986)), null, "2,001 characters");
  // The URL serializer keeps these characters; the token after them is masked all the same.
  assert.equal(metricUrl("https://e.test/?a=`&token=abc"), "https://e.test/?a=%60&token=[redacted]");
  assert.equal(metricUrl("https://e.test/p'x?token=abc"), "https://e.test/p%27x?token=[redacted]");
});

test("urlSecretForms: a secret the URL serializer half-encodes is still found in the stored URL", () => {
  for (const value of ["p@ss word", "it's me1", "ab|cd^e", "a`b{c}d"]) {
    const redact = redactor(urlSecretForms(value), "[redacted]");
    assert.equal(redact(metricUrl(`https://e.test/${value}/x`)!), "https://e.test/[redacted]/x", value);
    assert.equal(redact(metricUrl(`https://e.test/?q=${value}`)!), "https://e.test/?q=[redacted]", value);
  }
});

/** A working directory with `.lighthouseci` holding the given report files. */
async function folder(name: string, files: Record<string, unknown>): Promise<string> {
  const cwd = join(base, name);
  await mkdir(join(cwd, ".lighthouseci"), { recursive: true });
  for (const [file, content] of Object.entries(files)) await writeFile(join(cwd, ".lighthouseci", file), typeof content === "string" ? content : JSON.stringify(content));
  return cwd;
}

test("readLighthouseMetrics: medians per URL in manifest order, path containment and skipped files", async () => {
  const cwd = await folder("read", {
    "a1.json": report(1000, 0.8),
    "a2.json": report(2001, 0.9),
    "b.json": report(3000),
    "bad.json": "{not json",
    "other.json": { results: [] },
  });
  await writeFile(join(base, "outside.json"), JSON.stringify(report(1)));
  await mkdir(join(cwd, ".lighthouseci", "dir.json"));
  // Windows without the symlink privilege: no link, and the entry is skipped all the same.
  await symlink(join(base, "outside.json"), join(cwd, ".lighthouseci", "link.json")).catch(() => {});
  const a = "https://e.test/a";
  const metrics = await readLighthouseMetrics(
    [
      { url: "https://e.test/b", jsonPath: join(cwd, ".lighthouseci", "b.json") },
      { url: a, jsonPath: ".lighthouseci/a1.json" },
      { url: a + "#x", jsonPath: "a2.json" },
      { url: a, jsonPath: "bad.json" },
      { url: a, jsonPath: "other.json" },
      { url: a, jsonPath: "../outside.json" },
      { url: a, jsonPath: join(base, "outside.json") },
      { url: a, jsonPath: "dir.json" },
      { url: a, jsonPath: "link.json" },
      { url: a, jsonPath: "a1.txt" },
      { url: "ftp://e.test/", jsonPath: "b.json" },
      { url: "https://e.test/none", jsonPath: "missing.json" },
    ],
    { cwd, root: cwd },
  );
  assert.equal(metrics.truncated, false);
  assert.deepEqual(metrics.rows.map((row) => [row.url, row.runs, row.lcpMs, row.performance]), [
    ["https://e.test/b", 1, 3000, 90],
    // Even count: the mean of the two middle values, rounded after (1500.5 to 1501; 0.85 to 85).
    [a, 2, 1501, 85],
  ]);
  assert.deepEqual(await readLighthouseMetrics({ not: "an array" }, { cwd, root: cwd }), { rows: [], truncated: false });
});

test("readLighthouseMetrics keeps the first 50 URLs, reads at most 200 reports and stops past 100 MB", async () => {
  const cwd = await folder("caps", { "r.json": report(1000) });
  const many = Array.from({ length: 52 }, (_, index) => ({ url: `https://e.test/${index}`, jsonPath: "r.json" }));
  const capped = await readLighthouseMetrics(many, { cwd, root: cwd });
  assert.equal(capped.rows.length, 50);
  assert.equal(capped.truncated, true);
  const reads = await readLighthouseMetrics(Array.from({ length: 250 }, () => ({ url: "https://e.test/", jsonPath: "r.json" })), { cwd, root: cwd });
  assert.equal(reads.rows[0]!.runs, 200);
  // 51 URLs of 4 reports each: the read cap comes first, the 51st URL still marks the run truncated.
  const both = await readLighthouseMetrics(
    Array.from({ length: 51 * 4 }, (_, index) => ({ url: `https://e.test/${index >> 2}`, jsonPath: "r.json" })),
    { cwd, root: cwd },
  );
  assert.deepEqual([both.rows.length, both.truncated], [50, true]);
  // 19 MB reports: the sixth read passes 100 MB, so five count.
  const big = JSON.stringify(report(1000, 0.9, { pad: "x".repeat(19 * 1024 * 1024) }));
  const heavy = await folder("heavy", { "big.json": big });
  const bytes = await readLighthouseMetrics(Array.from({ length: 8 }, () => ({ url: "https://e.test/", jsonPath: "big.json" })), { cwd: heavy, root: heavy });
  assert.equal(bytes.rows[0]!.runs, 5);
});

/** A stand-in for @lhci/cli that writes a manifest and one report, then waits `WAIT_MS`. */
async function fakeLighthouse(name: string): Promise<string> {
  const cwd = join(base, name);
  const tool = join(cwd, "node_modules", "@lhci", "cli", "src");
  await mkdir(tool, { recursive: true });
  await writeFile(
    join(tool, "cli.js"),
    `const { mkdirSync, writeFileSync } = require("node:fs");
mkdirSync(".lighthouseci", { recursive: true });
writeFileSync(".lighthouseci/r.json", JSON.stringify({ audits: { "largest-contentful-paint": { numericValue: 1234 } }, categories: { performance: { score: 0.5 } } }));
writeFileSync(".lighthouseci/manifest.json", JSON.stringify([{ url: "https://e.test/", jsonPath: require("node:path").resolve(".lighthouseci/r.json"), summary: { performance: 0.5 } }]));
setTimeout(() => {}, Number(process.env.WAIT_MS || 0));
`,
  );
  return cwd;
}

test("executeRun gives a Lighthouse run its metrics; a cancelled one has none", async () => {
  const cwd = await fakeLighthouse("lh-run");
  const spec = (name: string, signal: AbortSignal, env: Record<string, string> = {}) => ({
    kind: "lighthouse" as const, cwd, args: [], env, secrets: [], artifactsDir: join(base, name, "a"), scratchDir: join(base, name, "s"),
    timeoutMs: 60_000, signal, onEvent: () => {},
  });
  const outcome = await executeRun(spec("lh-ok", new AbortController().signal));
  assert.equal(outcome.status, "passed");
  assert.deepEqual(outcome.metrics?.rows.map((row) => [row.url, row.lcpMs, row.performance, row.runs]), [["https://e.test/", 1234, 50, 1]]);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 1500);
  const cancelled = await executeRun(spec("lh-cancel", controller.signal, { WAIT_MS: "20000" }));
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.metrics, null);
});
