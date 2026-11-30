import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseCtrf } from "./index.ts";

// TB-059c (ADR 0064): the Playwright reporter sends each attempt's `-expected.png` snapshot paths from outside the
// artifacts folder, relative to its working folder; the parser keeps bounded relative `.png` paths only.

const REPORTERS = resolve(dirname(fileURLToPath(import.meta.url)), "../reporters");

test("the Playwright reporter sends -expected.png attachments outside the artifacts folder as baselines", async () => {
  const { default: Reporter } = (await import(pathToFileURL(join(REPORTERS, "playwright.mjs")).href)) as { default: new () => Record<string, (...args: unknown[]) => void> };
  const base = await realpath(await mkdtemp(join(tmpdir(), "tb-baselines-reporter-")));
  const artifacts = join(base, "artifacts");
  const ctrf = join(base, "report.json");
  const saved = { ctrf: process.env.TEST_BENCH_CTRF, artifacts: process.env.TEST_BENCH_ARTIFACTS };
  process.env.TEST_BENCH_CTRF = ctrf;
  process.env.TEST_BENCH_ARTIFACTS = artifacts;
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    const spec = { id: "t1", title: "UI01 home", retries: 1, location: { file: join(process.cwd(), "a.spec.ts") }, titlePath: () => ["", "dev", "a.spec.ts", "UI01 home"] };
    const reporter = new Reporter();
    reporter.onBegin!({}, { allTests: () => [spec] });
    const snapshot = join(process.cwd(), "tests", "a.spec.ts-snapshots", "home.png");
    const many = Array.from({ length: 25 }, (_, n) => ({ name: `s${n}-expected.png`, contentType: "image/png", path: join(process.cwd(), `s${n}.png`) }));
    reporter.onTestEnd!(spec, {
      retry: 0,
      status: "failed",
      duration: 1,
      attachments: [
        { name: "home-expected.png", contentType: "image/png", path: snapshot },
        { name: "home-expected.png", contentType: "image/png", path: join(artifacts, "a-chromium", "home-expected.png") },
        { name: "home-actual.png", contentType: "image/png", path: join(base, "elsewhere", "home-actual.png") },
        { name: "Other-EXPECTED.PNG", contentType: "image/png", path: join(process.cwd(), "b-snapshots", "other.png") },
      ],
    });
    reporter.onTestEnd!(spec, { retry: 1, status: "failed", duration: 1, attachments: many });
    reporter.onEnd!();
    const attempts = JSON.parse(await readFile(ctrf, "utf8")).results.tests[0].extra.attempts;
    assert.deepEqual(attempts[0].baselines, [
      { name: "home-expected.png", path: "tests/a.spec.ts-snapshots/home.png" },
      { name: "Other-EXPECTED.PNG", path: "b-snapshots/other.png" },
    ]);
    assert.equal(attempts[1].baselines.length, 20, "at most 20 per attempt");

    // No baseline: the key is left out.
    const reporter2 = new Reporter();
    reporter2.onBegin!({}, { allTests: () => [spec] });
    reporter2.onTestEnd!(spec, { retry: 0, status: "failed", duration: 1, attachments: [{ name: "home-expected.png", contentType: "image/png", path: join(artifacts, "x", "home-expected.png") }] });
    reporter2.onEnd!();
    const only = JSON.parse(await readFile(ctrf, "utf8")).results.tests[0].extra.attempts[0];
    assert.equal("baselines" in only, false);
  } finally {
    process.stderr.write = write;
    for (const [key, value] of [["TEST_BENCH_CTRF", saved.ctrf], ["TEST_BENCH_ARTIFACTS", saved.artifacts]] as const)
      value === undefined ? delete process.env[key] : (process.env[key] = value);
    await rm(base, { recursive: true, force: true });
  }
});

test("parseCtrf keeps a baseline only with an -expected.png name and a bounded relative .png path", () => {
  const parse = (baselines: unknown) =>
    parseCtrf({
      reportFormat: "CTRF",
      results: { tests: [{ name: "t", status: "failed", extra: { attempts: [{ attempt: 1, status: "failed", baselines }] } }] },
    })[0]!.attempts![0]!;
  const good = { name: "home-expected.png", path: "tests/a.spec.ts-snapshots/home.png" };
  assert.deepEqual(parse([good]).baselines, [good]);
  assert.deepEqual(parse([{ name: "Home-Expected.PNG", path: "../x-snapshots/a.PNG" }]).baselines, [{ name: "Home-Expected.PNG", path: "../x-snapshots/a.PNG" }], "`..` is the server's check");
  const bad = [
    { ...good, path: "/abs/a-snapshots/home.png" },
    { ...good, path: "C:\\x\\a-snapshots\\home.png" },
    { ...good, path: "C:/x-snapshots/home.png" },
    { ...good, path: "\\\\server\\share\\home.png" },
    { ...good, path: "a-snapshots/ho\u0000me.png" },
    { ...good, path: "a-snapshots/home.jpg" },
    { ...good, path: "a-snapshots/" + "x".repeat(485) + ".png" }, // 501 characters
    { ...good, path: "" },
    { ...good, path: 5 },
    { ...good, name: "home.png" },
    { ...good, name: "home-actual.png" },
    { ...good, name: "x".repeat(188) + "-expected.png" },
    { ...good, name: "ho\u0085me-expected.png" },
    { path: good.path },
    null,
    "home-expected.png",
  ];
  for (const item of bad) assert.equal("baselines" in parse([item]), false, `dropped: ${JSON.stringify(item)}`);
  assert.equal(parse([{ ...good, path: "a-snapshots/" + "x".repeat(484) + ".png" }]).baselines!.length, 1, "500 characters pass");
  assert.equal("baselines" in parse("x"), false);
  assert.equal(parse(Array.from({ length: 25 }, () => good)).baselines!.length, 20);
  assert.equal(parse([good]).attachments.length, 0, "attachments unchanged");
});
