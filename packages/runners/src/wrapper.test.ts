import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { argv, splitConfig } from "./execute.ts";
import { executeRun, parseCtrf, type ProgressEvent, type RunSpec, sanitizeEvent } from "./index.ts";

// TB-052 slice a, runner side: the wrapper config (ADR 0035), numbered steps, the new progress events.

const HERE = dirname(fileURLToPath(import.meta.url));
const REPORTERS = resolve(HERE, "../reporters");
const SAMPLE = resolve(HERE, "../../../examples/sample-project");
const SECRET = "canary-wrapper-77d1-do-not-leak";
let base: string;
let server: Server;
let origin: string;

before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "tb-wrapper-")));
  server = createServer((request, response) => {
    if (request.url === "/json") return response.end(JSON.stringify({ version: "2.4.0", commit: "9f8e7d6", extra: "x".repeat(200) }));
    if (request.url === "/text") return response.end("\n  v9.9 \u0007build\nsecond line");
    if (request.url === "/big") return response.end("x".repeat(70 * 1024));
    if (request.url === "/empty") return response.end("{}");
    if (request.url === "/redirect") return response.writeHead(302, { location: "/json" }).end();
    response.writeHead(500).end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  server.close();
  await rm(base, { recursive: true, force: true });
});

const WRAPPER_VARIABLES = ["TEST_BENCH_BASE_CONFIG", "TEST_BENCH_BASE_URL", "TEST_BENCH_ENVIRONMENT", "TEST_BENCH_VERSION_URL"] as const;
let imports = 0;
const progress = (lines: string[]) => lines.flatMap((line) => (line.startsWith("TEST_BENCH_PROGRESS:") ? [JSON.parse(line.slice(20))] : []));

/** Imports the wrapper in this process with the given variables; returns its config and the progress lines it printed. */
async function wrapper(cwd: string, variables: Partial<Record<(typeof WRAPPER_VARIABLES)[number], string>>, lines: string[] = []) {
  const saved = { cwd: process.cwd(), env: Object.fromEntries(WRAPPER_VARIABLES.map((name) => [name, process.env[name]])) };
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => (lines.push(String(chunk)), true)) as typeof process.stderr.write;
  for (const name of WRAPPER_VARIABLES) delete process.env[name];
  Object.assign(process.env, variables);
  process.chdir(cwd);
  try {
    // A fresh module each time: the wrapper reads its variables when it is evaluated.
    const url = pathToFileURL(join(REPORTERS, "config.mjs")).href + "?n=" + ++imports;
    const config = ((await import(url)) as { default: Record<string, unknown> }).default;
    return { config, events: progress(lines) };
  } finally {
    process.stderr.write = write;
    process.chdir(saved.cwd);
    for (const [name, value] of Object.entries(saved.env)) value === undefined ? delete process.env[name] : (process.env[name] = value);
  }
}

test("splitConfig takes -c X, --config X and --config=X out of the target's arguments; argv passes the wrapper", () => {
  assert.deepEqual(splitConfig(["--project", "a", "-c", "qa/pw.config.ts", "x.spec.ts"]), { config: "qa/pw.config.ts", rest: ["--project", "a", "x.spec.ts"] });
  assert.deepEqual(splitConfig(["--config", "pw.ts", "--workers=2"]), { config: "pw.ts", rest: ["--workers=2"] });
  assert.deepEqual(splitConfig(["--config=sub/pw.ts"]), { config: "sub/pw.ts", rest: [] });
  assert.deepEqual(splitConfig(["--grep", "A1"]), { config: null, rest: ["--grep", "A1"] });
  assert.deepEqual(splitConfig(["-c", "a.ts", "--config=b.ts"]).config, "b.ts", "the last one wins, as in Playwright");
  assert.deepEqual(splitConfig(["-c"]), { config: null, rest: [] }, "a flag without its value is dropped");

  const spec = { kind: "playwright", args: ["-c", "qa/pw.config.ts", "--project", "a"], artifactsDir: join(base, "a") } as RunSpec;
  const line = argv(spec, "cli.js");
  assert.deepEqual(line.slice(1, 5), ["cli.js", "test", "--config", join(REPORTERS, "config.mjs")]);
  assert.ok(!line.includes("qa/pw.config.ts") && !line.includes("-c"));
  assert.deepEqual(line.slice(-2), ["--project", "a"]);
  assert.ok(!argv({ ...spec, kind: "vitest" }, "vitest.mjs").includes("--config"), "Vitest gets no wrapper");
});

test("the wrapper makes a subfolder config's paths absolute and its evidence and baseURL win at the top and in every project", async () => {
  const project = join(base, "paths");
  const qa = join(project, "qa");
  await mkdir(join(qa, "specs"), { recursive: true });
  await writeFile(join(qa, "setup.mjs"), "export default () => {};\n");
  await writeFile(
    join(qa, "pw.config.mjs"),
    `export default {
  testDir: "specs", globalSetup: "./setup.mjs", globalTeardown: ["./setup.mjs", "./gone.mjs"], tsconfig: "./tsconfig.json",
  snapshotPathTemplate: "__shots__/{testFilePath}/{arg}{ext}", workers: 1,
  webServer: [{ command: "serve", cwd: "app" }, { command: "other" }],
  use: { baseURL: "http://project.invalid", trace: "off", video: "on", screenshot: "off", locale: "vi" },
  projects: [{ name: "one", snapshotDir: "shots", use: { trace: { mode: "on" } } }, { name: "two", testDir: "../other", snapshotPathTemplate: "{testDir}/x{ext}" }],
};\n`,
  );
  const { config, events } = await wrapper(project, { TEST_BENCH_BASE_CONFIG: join(qa, "pw.config.mjs"), TEST_BENCH_BASE_URL: "http://staging.invalid", TEST_BENCH_ENVIRONMENT: "staging" });
  assert.deepEqual(events, [], "no version URL, no request");
  const evidence = { trace: "retain-on-failure", screenshot: "only-on-failure", video: "retain-on-failure", baseURL: "http://staging.invalid" };
  assert.equal(config.testDir, join(qa, "specs"));
  assert.equal(config.globalSetup, join(qa, "setup.mjs"));
  assert.deepEqual(config.globalTeardown, [join(qa, "setup.mjs"), "./gone.mjs"], "a script that is neither a file nor a package stays for Playwright to report");
  assert.equal(config.tsconfig, join(qa, "tsconfig.json"));
  assert.equal(config.snapshotPathTemplate, join(qa, "__shots__/{testFilePath}/{arg}{ext}"));
  assert.deepEqual(config.webServer, [{ command: "serve", cwd: join(qa, "app") }, { command: "other", cwd: qa }]);
  assert.deepEqual(config.use, { locale: "vi", ...evidence });
  assert.deepEqual(config.projects, [
    { name: "one", snapshotDir: join(qa, "shots"), use: evidence },
    { name: "two", testDir: resolve(qa, "../other"), snapshotPathTemplate: "{testDir}/x{ext}", use: evidence },
  ]);
  assert.equal(config.workers, 1);
  assert.match(await readFile(join(qa, "pw.config.mjs"), "utf8"), /trace: "off"/, "the project's file is unchanged");
});

test("without a config the wrapper uses the working folder; without projects it adds one named after the environment", async () => {
  const project = join(base, "plain");
  await mkdir(project, { recursive: true });
  const none = await wrapper(project, { TEST_BENCH_ENVIRONMENT: "dev" });
  assert.deepEqual(none.config, { testDir: project, use: { trace: "retain-on-failure", screenshot: "only-on-failure", video: "retain-on-failure" }, projects: [{ name: "dev" }] });
  await writeFile(join(project, "playwright.config.mjs"), `export default { testDir: "e2e" };\n`);
  const found = await wrapper(project, {});
  assert.equal(found.config.testDir, join(project, "e2e"), "the first playwright.config.* of the working folder");
  assert.equal("projects" in found.config, false, "no environment: no project added");
  const folder = await wrapper(base, { TEST_BENCH_BASE_CONFIG: project });
  assert.equal(folder.config.testDir, join(project, "e2e"), "a folder given with -c is searched like the working folder");
});

test("a config that cannot be loaded prints config-invalid without a message and rethrows", async () => {
  const project = join(base, "broken");
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "playwright.config.mjs"), `throw new Error("boom " + ${JSON.stringify(SECRET)});\n`);
  await writeFile(join(project, "function.config.mjs"), `export default () => ({});\n`);
  for (const variables of [{}, { TEST_BENCH_BASE_CONFIG: join(project, "function.config.mjs") }, { TEST_BENCH_BASE_CONFIG: join(project, "missing.mjs") }]) {
    const lines: string[] = [];
    await assert.rejects(wrapper(project, { ...variables, TEST_BENCH_VERSION_URL: origin + "/json" }, lines), JSON.stringify(variables));
    assert.deepEqual(progress(lines), [{ code: "config-invalid" }], "no message and no version request");
  }
});

test("the version URL is read once in the main process: JSON, first text line, and unknown for failures", async () => {
  const project = join(base, "version");
  await mkdir(project, { recursive: true });
  const read = async (path: string, extra: Record<string, string> = {}) => (await wrapper(project, { TEST_BENCH_VERSION_URL: origin + path, ...extra })).events;
  assert.deepEqual(await read("/json"), [{ code: "app-version", version: "2.4.0", commit: "9f8e7d6" }]);
  assert.deepEqual(await read("/text"), [{ code: "app-version", version: "v9.9  build" }]);
  for (const path of ["/big", "/empty", "/redirect", "/missing"]) assert.deepEqual(await read(path), [{ code: "app-version", unknown: true }], path);
  assert.deepEqual(await wrapper(project, { TEST_BENCH_VERSION_URL: "http://127.0.0.1:1/" }).then((result) => result.events), [{ code: "app-version", unknown: true }]);
  process.env.TEST_WORKER_INDEX = "0";
  try {
    assert.deepEqual(await read("/json"), [], "a worker never requests it");
  } finally {
    delete process.env.TEST_WORKER_INDEX;
  }
});

test("sanitizeEvent keeps config-invalid bare and bounds app-version; an oversized value is dropped", () => {
  assert.deepEqual(sanitizeEvent({ code: "config-invalid", message: SECRET, title: "x" }), { code: "config-invalid" });
  assert.deepEqual(sanitizeEvent({ code: "app-version", version: "1.0\u0000", commit: "abc", other: 1 }), { code: "app-version", version: "1.0", commit: "abc" });
  assert.deepEqual(sanitizeEvent({ code: "app-version", version: "v".repeat(100) }), { code: "app-version", version: "v".repeat(100) });
  assert.deepEqual(sanitizeEvent({ code: "app-version", version: "v".repeat(101), commit: 5 }), { code: "app-version", unknown: true });
  assert.deepEqual(sanitizeEvent({ code: "app-version", version: "1", commit: "c".repeat(101) }), { code: "app-version", version: "1" });
  assert.deepEqual(sanitizeEvent({ code: "app-version", unknown: true }), { code: "app-version", unknown: true });
  assert.deepEqual(sanitizeEvent({ code: "app-version", version: "   " }), { code: "app-version", unknown: true });
});

test("parseCtrf keeps valid numbered steps: bounded number, count, title and error", () => {
  const parse = (steps: unknown) => parseCtrf({ reportFormat: "CTRF", results: { tests: [{ name: "t", status: "failed", extra: { steps } }] } })[0]!.steps;
  assert.deepEqual(
    parse([
      { number: 1, title: "Open\u0007 the page", status: "passed", durationMs: 12.4 },
      { number: 2, title: "Save", status: "failed", durationMs: -1, error: "E\r\n" + "e".repeat(3000) },
      { number: 3, title: "Later", status: "skipped", durationMs: 0, error: "ignored when not failed" },
      { number: 0, title: "zero", status: "passed" },
      { number: 501, title: "too high", status: "passed" },
      { number: 1.5, title: "fraction", status: "passed" },
      { number: 4, title: "", status: "passed" },
      { number: 5, title: "bad status", status: "timedOut" },
      null,
    ]),
    [
      { number: 1, title: "Open  the page", status: "passed", durationMs: 12 },
      { number: 2, title: "Save", status: "failed", durationMs: 0, error: ("E\n" + "e".repeat(3000)).slice(0, 2000) },
      { number: 3, title: "Later", status: "skipped", durationMs: 0 },
    ],
  );
  assert.equal(parse(Array.from({ length: 101 }, (_, n) => ({ number: (n % 500) + 1, title: "s", status: "passed" })))!.length, 100);
  assert.equal(parse([{ number: 1, title: "t".repeat(300), status: "passed" }])![0]!.title.length, 240);
  assert.deepEqual(parse([]), [], "a Playwright test without numbered steps");
  assert.equal(parse("x"), undefined);
  assert.equal("steps" in parseCtrf({ reportFormat: "CTRF", results: { tests: [{ name: "t", status: "passed" }] } })[0]!, false, "other tools leave steps out");
});

test("the Playwright reporter writes the last attempt's outermost numbered test.steps", async () => {
  const { default: Reporter } = (await import(pathToFileURL(join(REPORTERS, "playwright.mjs")).href)) as { default: new () => Record<string, (...args: unknown[]) => void> };
  const ctrf = join(base, "steps-report.json");
  const saved = process.env.TEST_BENCH_CTRF;
  process.env.TEST_BENCH_CTRF = ctrf;
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    const spec = { id: "t1", title: "UI01 save", retries: 1, location: { file: join(base, "a.spec.ts") }, titlePath: () => ["", "dev", "a.spec.ts", "UI01 save"] };
    const reporter = new Reporter();
    reporter.onBegin!({}, { allTests: () => [spec] });
    const step = (title: string, category = "test.step", parent?: object, extra: object = {}) => ({ title, category, parent, duration: 7, annotations: [], ...extra });
    const run = (result: object, steps: Array<[ReturnType<typeof step>, boolean?]>) => {
      for (const [item, endIt = true] of steps) {
        reporter.onStepBegin!(spec, result, item);
        if (endIt) reporter.onStepEnd!(spec, result, item);
      }
    };
    const first = { retry: 0, status: "failed", duration: 5, attachments: [] };
    run(first, [[step("1. First try")]]);
    reporter.onTestEnd!(spec, first);
    const last = { retry: 1, status: "failed", duration: 5, attachments: [] };
    const open = step("1. Open https://app.invalid/?token=abc");
    run(last, [
      [open],
      [step("2. nested, not a case step", "test.step", open)],
      [step("3. page.goto", "pw:api")],
      [step("4. hook step", "test.step", step("beforeEach", "hook"))],
      [step("unnumbered")],
      [step("600. out of range")],
      [step("5. Skip me", "test.step", undefined, { annotations: [{ type: "skip" }] })],
      [step("2. Save", "test.step", undefined, { error: { message: "\u001b[31mexpected 2\u001b[39m" } })],
      [step("6. Left open"), false],
      ...Array.from({ length: 120 }, (_, n): [ReturnType<typeof step>] => [step(`${(n % 400) + 7}. Many`)]),
    ]);
    reporter.onTestEnd!(spec, last);
    reporter.onEnd!();
    const steps = JSON.parse(await readFile(ctrf, "utf8")).results.tests[0].extra.steps;
    assert.deepEqual(steps.slice(0, 5), [
      { number: 1, title: "Open [url]", status: "passed", durationMs: 7 },
      { number: 4, title: "hook step", status: "passed", durationMs: 7 },
      { number: 5, title: "Skip me", status: "skipped", durationMs: 7 },
      { number: 2, title: "Save", status: "failed", durationMs: 7, error: "expected 2" },
      { number: 6, title: "Left open", status: "failed", durationMs: 0 },
    ]);
    assert.equal(steps.length, 100, "at most 100 per test");
  } finally {
    process.stderr.write = write;
    saved === undefined ? delete process.env.TEST_BENCH_CTRF : (process.env.TEST_BENCH_CTRF = saved);
  }
});

/** A project in the temp folder that uses the sample project's Playwright through a linked node_modules. */
async function project(name: string, files: Record<string, string>): Promise<string> {
  const root = join(base, name);
  await mkdir(root, { recursive: true });
  await symlink(join(SAMPLE, "node_modules"), join(root, "node_modules"), "junction");
  for (const [file, body] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), body);
  }
  return root;
}

function spec(name: string, cwd: string, overrides: Partial<RunSpec>): RunSpec & { events: ProgressEvent[] } {
  const events: ProgressEvent[] = [];
  return {
    kind: "playwright",
    cwd,
    args: [],
    env: {},
    secrets: [{ name: "WRAPPER_SECRET", kind: "env", value: SECRET }],
    artifactsDir: join(base, name, "artifacts"),
    scratchDir: join(base, name, "scratch"),
    timeoutMs: 120_000,
    signal: new AbortController().signal,
    onEvent: (event) => events.push(event),
    events,
    ...overrides,
  };
}

// No browser: the tests read only fixtures and their own config, so this runs where Chromium is missing too.
test("a Playwright run of a TypeScript config in a subfolder sees the environment, the evidence values and its steps", async () => {
  const config = `import { defineConfig } from "@playwright/test";
const options: { retries: number } = { retries: 0 };
export default defineConfig({ ...options, testDir: "specs", globalSetup: "./setup.ts", workers: 1, use: { baseURL: "http://project.invalid", trace: "off", video: "off" } });
`;
  const probe = `import { expect, test } from "@playwright/test";
test("WR01 sees the run's values", async ({ baseURL }, info) => {
  await test.step("1. Read the values", async () => {
    expect([baseURL, process.env.TEST_BENCH_BASE_URL, info.project.name, process.env.SETUP_RAN]).toEqual(["http://staging.invalid", "http://staging.invalid", "staging", "yes"]);
    expect([info.project.use.trace, info.project.use.screenshot, info.project.use.video]).toEqual(["retain-on-failure", "only-on-failure", "retain-on-failure"]);
  });
  await test.step("2. Fail on purpose", async () => expect(1).toBe(2));
});
`;
  const root = await project("real", {
    "package.json": `{"name":"real","private":true}\n`,
    "qa/playwright.config.ts": config,
    "qa/setup.ts": `export default async function (): Promise<void> { process.env.SETUP_RAN = "yes"; }\n`,
    "qa/specs/probe.spec.ts": probe,
  });
  const run = spec("real", root, {
    args: ["--config=qa/playwright.config.ts"],
    env: { TEST_BENCH_BASE_URL: "http://staging.invalid", TEST_BENCH_VERSION_URL: "http://suite.invalid/" },
    environment: { name: "staging", baseUrl: "http://staging.invalid", versionUrl: origin + "/json" },
  });
  const outcome = await executeRun(run);
  assert.equal(outcome.errorCode, "suite-failed", JSON.stringify(outcome));
  const [result] = outcome.results;
  assert.equal(result?.caseId, "WR01");
  assert.deepEqual(
    result?.steps?.map(({ number, status }) => [number, status]),
    [
      [1, "passed"],
      [2, "failed"],
    ],
    "step 1 passing proves the values; step 2 is the failure",
  );
  assert.match(result!.steps![1]!.error!, /toBe/);
  assert.deepEqual(run.events.filter((event) => event.code === "app-version"), [{ code: "app-version", version: "2.4.0", commit: "9f8e7d6" }], "one request, from the server's URL, not the suite's");
  assert.equal(config, await readFile(join(root, "qa", "playwright.config.ts"), "utf8"), "the project's config is unchanged");
});

test("a Playwright config that throws ends config-invalid, with the secret only redacted in the log", async () => {
  const root = await project("throws", {
    "package.json": `{"name":"throws","private":true,"type":"module"}\n`,
    "playwright.config.ts": `const value: string = process.env.WRAPPER_SECRET ?? "";\nthrow new Error("cannot load " + value);\n`,
  });
  const run = spec("throws", root, { environment: { name: "dev", baseUrl: "http://dev.invalid", versionUrl: origin + "/json" } });
  const outcome = await executeRun(run);
  assert.deepEqual([outcome.status, outcome.errorCode, outcome.results], ["error", "config-invalid", []]);
  assert.deepEqual(run.events, [{ code: "config-invalid" }], "no version request when the config did not load");
  assert.match(outcome.logs.stdout + outcome.logs.stderr, /cannot load \[secret\]/);
  assert.ok(!JSON.stringify([outcome, run.events]).includes(SECRET));
});
