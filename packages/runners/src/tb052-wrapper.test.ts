import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { executeRun, type ProgressEvent, type RunOutcome, type RunSpec } from "./index.ts";

// TB-052 slice a, acceptance tests of the wrapper config over real Playwright runs of web/e2e/fixtures/tb052 (criteria 1, 12,
// 13, 14, 18, 19, 21, 25, 27). The unit tests of the wrapper's parts are in wrapper.test.ts.

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, "../../../apps/web/e2e/fixtures/tb052");
const WEB = resolve(HERE, "../../../apps/web");
const SECRET = "canary-52-wrapper-do-not-leak";
const playwright = createRequire(createRequire(join(WEB, "package.json")).resolve("@playwright/test"))("playwright");
const pwBrowser: boolean = await playwright.chromium.launch().then((browser: { close(): Promise<void> }) => browser.close().then(() => true), () => false);

let base: string;
let server: Server;
let origin: string;
before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "tb-052-wrapper-")));
  server = createServer((request, response) => {
    if (request.url === "/json") return response.end(JSON.stringify({ version: "2.4.0", commit: "9f8e7d6" }));
    if (request.url === "/text") return response.end("v9.9-beta\nsecond line");
    if (request.url === "/big") return response.end(JSON.stringify({ version: "huge", pad: "x".repeat(70 * 1024) }));
    if (request.url === "/slow") return void setTimeout(() => response.end(JSON.stringify({ version: "late" })), 6500).unref();
    if (request.url === "/redirect") return response.writeHead(302, { location: "/json" }).end();
    response.writeHead(404).end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  server.closeAllConnections();
  server.close();
  await rm(base, { recursive: true, force: true });
});

/** The fixture's files and their bytes, without dependencies: a run must leave the project as it was. */
async function files(dir = FIXTURE, prefix = ""): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    if (entry.isDirectory()) Object.assign(out, await files(join(dir, entry.name), prefix + entry.name + "/"));
    else out[prefix + entry.name] = (await readFile(join(dir, entry.name))).toString("base64");
  }
  return out;
}

let count = 0;
/** One real run of the fixture; `versionPath` is read from the local server when given. */
async function run(args: string[], options: { versionPath?: string; name?: string; env?: Record<string, string> } = {}): Promise<RunOutcome & { events: ProgressEvent[] }> {
  const events: ProgressEvent[] = [];
  const id = "run-" + ++count;
  const spec: RunSpec = {
    kind: "playwright",
    cwd: FIXTURE,
    args,
    env: { TEST_BENCH_BASE_URL: "http://staging.invalid", ...options.env },
    secrets: [{ name: "TB052_TOKEN", kind: "env", value: SECRET }],
    artifactsDir: join(base, id, "artifacts"),
    scratchDir: join(base, id, "scratch"),
    timeoutMs: 280_000, // a browser launch under a loaded gate takes minutes
    signal: new AbortController().signal,
    onEvent: (event) => events.push(event),
    environment: { name: options.name ?? "staging", baseUrl: "http://staging.invalid", versionUrl: options.versionPath ? origin + options.versionPath : null },
  };
  await mkdir(spec.scratchDir, { recursive: true });
  const outcome = await executeRun(spec);
  return { ...outcome, events };
}
const key = (caseId: string) => caseId.replace(/-[A-F0-9]{6}$/, "");
const result = (outcome: RunOutcome, prefix: string) => outcome.results.find((item) => key(item.caseId) === prefix)!;

test("AC1, AC12, AC13: baseURL and TEST_BENCH_BASE_URL are the environment's, one project is named after it, evidence values win over the config's own, the project's own setup runs and its files are unchanged", { timeout: 180_000 }, async () => {
  const before = await files();
  const outcome = await run(["values\\.check"]);
  assert.deepEqual([outcome.status, outcome.errorCode, outcome.results.map((item) => [key(item.caseId), item.status])], ["passed", null, [["VAL01", "passed"]]], outcome.logs.stdout + outcome.logs.stderr);
  assert.deepEqual(await files(), before, "nothing edited, nothing written beside it");
});

test("AC12: with its own projects, each keeps its name and gets the environment's base URL; a config given with -c, --config or --config= is the one extended", { timeout: 180_000 }, async () => {
  for (const args of [["-c", "projects.config.mjs"], ["--config", "projects.config.mjs"], ["--config=projects.config.mjs"]]) {
    const outcome = await run(args);
    assert.deepEqual([outcome.status, outcome.results.map((item) => item.status)], ["passed", ["passed", "passed"]], args.join(" ") + "\n" + outcome.logs.stdout + outcome.logs.stderr);
  }
});

test("AC14: a config that cannot be loaded ends error / config-invalid with no secret in the outcome or the events; the log holds the redacted text", { timeout: 180_000 }, async () => {
  const outcome = await run(["--config=broken.config.mjs"], { versionPath: "/json" });
  assert.deepEqual([outcome.status, outcome.errorCode, outcome.results], ["error", "config-invalid", []]);
  assert.deepEqual(outcome.events, [{ code: "config-invalid" }], "no message, and no version was read");
  assert.ok(!JSON.stringify(outcome).includes(SECRET) && !JSON.stringify(outcome.events).includes(SECRET));
  assert.match(outcome.logs.stdout + outcome.logs.stderr, /cannot load the config for \[secret\]/);
});

test("AC21: the version URL is read once before the tests: JSON gives version and commit, text its first line; a failure, a 302, 70 KB, or an answer after 5 s gives unknown and the run still passes; no URL, no request", { timeout: 240_000 }, async () => {
  const seen = await Promise.all(["/json", "/text", "/big", "/redirect", "/slow", "/missing", undefined].map((path) => run(["values\\.check"], { versionPath: path })));
  const versions = seen.map((outcome) => outcome.events.filter((event) => event.code === "app-version"));
  assert.deepEqual(versions[0], [{ code: "app-version", version: "2.4.0", commit: "9f8e7d6" }]);
  assert.deepEqual(versions[1], [{ code: "app-version", version: "v9.9-beta" }]);
  for (const index of [2, 3, 4, 5]) assert.deepEqual(versions[index], [{ code: "app-version", unknown: true }], "case " + index);
  assert.deepEqual(versions[6], [], "no URL, no event");
  for (const outcome of seen) assert.deepEqual([outcome.status, outcome.results.map((item) => item.status)], ["passed", ["passed"]], "the run passes whatever the version says");
});

test("AC25, AC27, AC14: numbered steps come in order with the failed step's error; a test without N. steps has an empty list; a secret in a step error is redacted", { timeout: 180_000 }, async () => {
  const outcome = await run(["steps\\.check", "--retries=2"]);
  assert.equal(outcome.results.length, 5);
  const steps = (prefix: string) => result(outcome, prefix).steps;
  assert.deepEqual(steps("STP01")!.map((step) => [step.number, step.title, step.status]), [[1, "Open the page", "passed"], [2, "Save", "failed"]], "step 3 was never reached: not listed");
  assert.match(steps("STP01")![1]!.error!, /not saved/);
  assert.deepEqual(steps("STP02")!.map((step) => step.number), [1, 2, 3]);
  assert.deepEqual([result(outcome, "STP03").status, steps("STP03")], ["passed", []]);
  assert.deepEqual([result(outcome, "STP04").status, result(outcome, "STP04").flaky, result(outcome, "STP04").retries, steps("STP04")![0]!.status], ["passed", true, 2, "passed"], "the last attempt's step");
  assert.match(steps("STP05")![0]!.error!, /sign-in rejected for \[secret\]/);
  assert.ok(!JSON.stringify(outcome.results).includes(SECRET), "no secret in any result");
  for (const item of outcome.results) for (const step of item.steps ?? []) assert.ok(Number.isInteger(step.durationMs) && step.durationMs >= 0 && step.number >= 1 && step.number <= 500);
});

test("AC18, AC19, AC13: a failed test keeps trace, screenshot and video though the project's config says off; a test that passed first try keeps none", { timeout: 300_000 }, async (t) => {
  if (!pwBrowser) return t.skip("no Playwright Chromium on this computer");
  const outcome = await run(["browser\\.check"]);
  assert.equal(outcome.results.length, 2, outcome.logs.stdout + outcome.logs.stderr);
  const kept = (prefix: string) => (result(outcome, prefix).attempts ?? []).flatMap((attempt) => attempt.attachments.map((item) => item.name)).sort();
  for (const name of ["screenshot", "trace", "video"]) assert.ok(kept("BRW01").includes(name), name + " of the failed test");
  assert.deepEqual(kept("BRW02"), []);
});
