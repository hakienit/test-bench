import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { executeRun, type ProgressEvent, type RunOutcome, type RunSpec } from "./index.ts";

// TB-052 slice b, acceptance tests of the live channel over real Playwright runs of web/e2e/fixtures/tb052b (criteria 29-32,
// 36's channel). The unit tests (frame checks, rates, sanitising, the reporter on stubs, the headed argv, criteria 34 and 39)
// are in live.test.ts and are not repeated.

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(HERE, "../../../apps/web/e2e/fixtures/tb052b");
const WEB = resolve(HERE, "../../../apps/web");
const SECRET = "canary-52b-typed-do-not-leak";
const playwright = createRequire(createRequire(join(WEB, "package.json")).resolve("@playwright/test"))("playwright");
const pwBrowser: boolean = await playwright.chromium.launch().then((browser: { close(): Promise<void> }) => browser.close().then(() => true), () => false);

const PAGE = `<!doctype html><title>live</title><body><h1 id="tick">tick 0</h1><input id="field" aria-label="Field">
<script>let n = 0; setInterval(() => { document.getElementById("tick").textContent = "tick " + ++n; document.body.style.background = "hsl(" + ((n * 7) % 360) + ",70%,80%)"; }, 100);</script>`;

let base: string;
let server: Server;
let origin: string;
before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "tb-052b-live-")));
  server = createServer((_request, response) => response.writeHead(200, { "content-type": "text/html" }).end(PAGE));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  server.closeAllConnections();
  server.close();
  await rm(base, { recursive: true, force: true });
});

interface Seen {
  outcome: RunOutcome;
  events: Array<{ at: number; event: ProgressEvent }>;
  frames: Array<{ at: number; caseId: string | null; jpeg: Buffer }>;
  endedAt: number;
}
let count = 0;
/** One real run of the fixture; every event and frame carries the time it reached the caller. */
async function run(args: string[]): Promise<Seen> {
  const events: Seen["events"] = [];
  const frames: Seen["frames"] = [];
  const id = "run-" + ++count;
  const spec: RunSpec = {
    kind: "playwright",
    cwd: FIXTURE,
    args,
    env: { TEST_BENCH_BASE_URL: origin, TB052B_WAIT: "4000" },
    secrets: [{ name: "TB052B_SECRET", kind: "env", value: SECRET }],
    artifactsDir: join(base, id, "artifacts"),
    scratchDir: join(base, id, "scratch"),
    timeoutMs: 280_000, // a browser launch under a loaded gate takes minutes
    signal: new AbortController().signal,
    environment: { name: "local-app", baseUrl: origin, versionUrl: null },
    onEvent: (event) => events.push({ at: Date.now(), event }),
    onFrame: (frame) => frames.push({ at: Date.now(), ...frame }),
  };
  await mkdir(spec.scratchDir, { recursive: true });
  const outcome = await executeRun(spec);
  return { outcome, events, frames, endedAt: Date.now() };
}
const steps = (seen: Seen) => seen.events.filter((item) => item.event.code === "step");

/** The width in the JPEG's start-of-frame marker. */
function widthOf(jpeg: Buffer): number {
  for (let at = 2; at + 9 < jpeg.length; ) {
    const marker = jpeg[at + 1]!;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return jpeg.readUInt16BE(at + 7);
    at += 2 + jpeg.readUInt16BE(at + 2);
  }
  throw new Error("no start of frame");
}

let slow: Promise<Seen> | undefined;
/** The slow test, run once for the tests that read it. */
const slowRun = () => (slow ??= run(["live\\.check"]));

test("AC29: a running test's goto, expect and test.step reach the caller as begin and end step events, while it runs", { timeout: 300_000 }, async (t) => {
  if (!pwBrowser) return t.skip("no Playwright Chromium on this computer");
  const seen = await slowRun();
  assert.deepEqual([seen.outcome.status, seen.outcome.results.map((item) => item.status)], ["passed", ["passed"]], seen.outcome.logs.stdout + seen.outcome.logs.stderr);
  const all = steps(seen).map((item) => item.event);
  assert.deepEqual([...new Set(all.map((event) => event.kind))].sort(), ["expect", "pw:api", "step"]);
  for (const event of all) assert.equal(event.caseId, "LV01");
  assert.ok(all.some((event) => event.kind === "pw:api" && /Navigate/.test(event.title ?? "")), "page.goto");
  assert.ok(all.some((event) => event.kind === "expect"), "expect");
  const begin = steps(seen).find((item) => item.event.title === "1. Open" && item.event.state === "begin");
  const end = steps(seen).find((item) => item.event.title === "1. Open" && item.event.state === "end");
  assert.ok(begin && end && begin.event.stepId === end.event.stepId, "begin and end of the numbered step");
  assert.ok(end.event.durationMs! >= 3800, "the end carries the duration: " + end.event.durationMs);
  assert.ok(seen.endedAt - begin.at >= 3000, `the begin arrived while the 4 s wait ran, not after the run: ${seen.endedAt - begin.at} ms before the end`);
  for (const item of steps(seen).filter((entry) => entry.event.state === "end")) assert.ok(steps(seen).some((other) => other.event.stepId === item.event.stepId && other.event.state === "begin" && other.at <= item.at), "every end has its begin before it");
});

test("AC32: frames arrive while the test runs: JPEG, at most 800 px (960 allowed) wide and 200 KB, at most 2 per second, never in the logs", { timeout: 300_000 }, async (t) => {
  if (!pwBrowser) return t.skip("no Playwright Chromium on this computer");
  const seen = await slowRun();
  const frames = seen.frames;
  assert.ok(frames.length >= 3, "a 4 s test gives several frames: " + frames.length);
  assert.ok(seen.endedAt - frames[0]!.at >= 2000, "the first frame came while the test was still running");
  for (const frame of frames) {
    assert.deepEqual([...frame.jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff], "JPEG");
    assert.ok(frame.jpeg.length <= 204_800, "size " + frame.jpeg.length);
    assert.ok(widthOf(frame.jpeg) <= 960, "width " + widthOf(frame.jpeg));
    assert.equal(frame.caseId, "LV01");
  }
  // 2 per second is a gap of 500 ms; 450 leaves room for the delay between the gate and this callback.
  for (let n = 1; n < frames.length; n++) assert.ok(frames[n]!.at - frames[n - 1]!.at >= 450, `frames ${n - 1} and ${n} came ${frames[n]!.at - frames[n - 1]!.at} ms apart`);
  assert.ok(new Set(frames.map((frame) => frame.jpeg.toString("base64"))).size >= 2, "the page changes, so the pictures do");
  assert.ok(!seen.events.some((item) => item.event.code === "frame"), "a frame is not a progress event");
  const logs = seen.outcome.logs.stdout + seen.outcome.logs.stderr;
  assert.ok(!logs.includes("TEST_BENCH_PROGRESS") && !logs.includes("/9j/"), "no frame or step line in the logs");
});

test("AC30: a typed secret and a secret in a step title never reach an event; typed text shows as an ellipsis, the title's secret as [secret]", { timeout: 300_000 }, async (t) => {
  if (!pwBrowser) return t.skip("no Playwright Chromium on this computer");
  const seen = await run(["secret\\.check"]);
  assert.deepEqual([seen.outcome.status, seen.outcome.results.map((item) => item.status)], ["passed", ["passed"]], seen.outcome.logs.stdout + seen.outcome.logs.stderr);
  const titles = steps(seen).map((item) => item.event.title!);
  assert.ok(titles.length > 5, "steps flowed: " + titles.join(" | "));
  assert.ok(!JSON.stringify(seen.events).includes(SECRET), "no secret in any event");
  assert.ok(!JSON.stringify(seen.outcome).includes(SECRET), "nor in the outcome or logs");
  assert.ok(titles.some((title) => title === 'Fill "…"'), "fill: " + titles.join(" | "));
  assert.ok(titles.some((title) => title === 'Type "…"'), "pressSequentially (Playwright calls it Type): " + titles.join(" | "));
  assert.ok(titles.includes("1. Sign in as [secret]"), "the secret in the title: " + titles.join(" | "));
});

test("AC31: two thousand steps in one test pass through the channel without ending the run; the result is kept", { timeout: 120_000 }, async () => {
  const seen = await run(["many\\.check"]);
  assert.deepEqual([seen.outcome.status, seen.outcome.errorCode, seen.outcome.results.map((item) => item.status)], ["passed", null, ["passed"]], seen.outcome.logs.stdout + seen.outcome.logs.stderr);
  assert.ok(steps(seen).length >= 1000, "step events arrived: " + steps(seen).length);
  assert.ok(steps(seen).every((item) => item.event.caseId === "LV03"));
});
