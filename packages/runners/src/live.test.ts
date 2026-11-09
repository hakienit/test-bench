// TB-052 slice b (ADR 0045): the runner side of the live view. Frame checks, the output-limit exemption and its rates, step
// events, the headed argv and environment, frame routing in executeRun, and the reporter's followed test, steps and frames.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { argv, executeRun, liveGate, type RunSpec } from "./execute.ts";
import { jpegFrame, MAX_FRAME_BYTES } from "./frame.ts";
import { lineReader } from "./process.ts";
import { type ProgressEvent, sanitizeEvent } from "./results.ts";

const REPORTERS = resolve(dirname(fileURLToPath(import.meta.url)), "../reporters");
const PREFIX = "TEST_BENCH_PROGRESS:";

let base: string;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-052-live-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

/** A minimal baseline JPEG header: SOI, APP0, SOF0 with the given width, `pad` bytes, then EOI unless `end` is false. */
function jpeg(width: number, pad = 0, end = true): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...Buffer.from("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const sof0 = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xc2, width >> 8, width & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof0, Buffer.alloc(pad), end ? Buffer.from([0xff, 0xd9]) : Buffer.alloc(0)]);
}
const HEADER = jpeg(800).length;

test("jpegFrame keeps canonical base64 of one JPEG of at most 204,800 bytes and 960 px wide, and nothing else", () => {
  // 142 bytes: its base64 ends in "==".
  const good = jpeg(800, 101);
  assert.deepEqual(jpegFrame(good.toString("base64")), good);
  assert.ok(jpegFrame(jpeg(960).toString("base64")), "960 px is the limit");
  assert.equal(jpegFrame(jpeg(961).toString("base64")), null, "961 px wide");
  assert.ok(jpegFrame(jpeg(800, MAX_FRAME_BYTES - HEADER).toString("base64")), "exactly 204,800 bytes");
  assert.equal(jpegFrame(jpeg(800, MAX_FRAME_BYTES - HEADER + 1).toString("base64")), null, "204,801 bytes");
  assert.equal(jpegFrame(jpeg(800, 100, false).toString("base64")), null, "half written: no end marker");
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), good.subarray(4)]);
  assert.equal(jpegFrame(png.toString("base64")), null, "wrong magic");
  const noFrame = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02]), Buffer.alloc(10), Buffer.from([0xff, 0xd9])]);
  assert.equal(jpegFrame(noFrame.toString("base64")), null, "a scan before any start-of-frame");
  const text = good.toString("base64");
  for (const bad of [text + "\n", text.slice(0, 10) + "!" + text.slice(10), text.replace(/=+$/, ""), " " + text, "", 42, null])
    assert.equal(jpegFrame(bad), null, `not canonical base64: ${JSON.stringify(String(bad).slice(0, 12))}`);
});

test("lineReader: exempt lines do not count toward the limit, the pending partial line does, onLine gets the answer", () => {
  const seen: Array<[string, boolean]> = [];
  let limited = 0;
  const reader = lineReader(100, (line, _stream, free) => seen.push([line.slice(0, 2), free]), () => limited++, false, (line) => line.startsWith("X"));
  for (let n = 0; n < 50; n++) reader.push("stderr", "X".repeat(60) + "\n");
  assert.equal(limited, 0, "3000 bytes of exempt lines under a 100 byte limit");
  reader.push("stderr", "ab\n");
  assert.deepEqual(seen.slice(-2), [["XX", true], ["ab", false]]);
  reader.push("stderr", "X".repeat(60));
  reader.push("stderr", "X".repeat(60));
  assert.equal(limited, 1, "an endless exempt-looking line still reaches the limit");

  let other = 0;
  const counted = lineReader(100, () => {}, () => other++);
  for (let n = 0; n < 2; n++) counted.push("stderr", "X".repeat(60) + "\n");
  assert.equal(other, 1, "without the callback every line counts, as before");
});

test("liveGate: stderr frame lines at most one per 500 ms and 300 KB, step lines at most 1000 per second and 2 KB", () => {
  let now = 10_000;
  const gate = liveGate(() => now);
  const frame = `${PREFIX}{"code":"frame","caseId":"L01","data":"AAAA"}`;
  const handled: number[] = [];
  for (let n = 0; n < 20; n++, now += 100) if (gate(frame, "stderr")) handled.push(now);
  assert.deepEqual(handled, [10_000, 10_500, 11_000, 11_500], "10 per second: 2 per second exempt");
  now += 1000;
  assert.equal(gate(frame, "stdout"), false, "stdout never");
  assert.equal(gate(PREFIX + '{"code":"frame","data":"' + "A".repeat(300 * 1024) + '"}', "stderr"), false, "over 300 KB");
  assert.equal(gate(frame, "stderr"), true, "an oversized line does not use the slot");
  assert.equal(gate(` ${frame}`, "stderr"), false, "the prefix must start the line");
  assert.equal(gate(PREFIX + '{"caseId":"L01","code":"frame"}', "stderr"), false, "exact prefix only");

  const step = `${PREFIX}{"code":"step","caseId":"L01","attempt":1,"stepId":1,"kind":"pw:api","title":"Click","state":"begin"}`;
  let exempt = 0;
  for (let n = 0; n < 1001; n++) if (gate(step, "stderr")) exempt++;
  assert.equal(exempt, 1000, "the 1001st step line in one second counts");
  now += 999;
  assert.equal(gate(step, "stderr"), false, "still inside the second");
  now += 1;
  assert.equal(gate(step, "stderr"), true, "the window rolls");
  assert.equal(gate(PREFIX + '{"code":"step","title":"' + "x".repeat(2048) + '"}', "stderr"), false, "over 2 KB");
  assert.equal(gate(PREFIX + '{"code":"test-started"}', "stderr"), false, "other progress lines count");
});

test("sanitizeEvent: step events are bounded, typed text is always shown as …, live-picture carries nothing else", () => {
  const step = { code: "step", caseId: "L01", attempt: 1, stepId: 7, kind: "pw:api", title: 'Fill "hunter2"', state: "begin" };
  assert.deepEqual(sanitizeEvent({ ...step, params: { value: "hunter2" }, extra: "x" }), { code: "step", caseId: "L01", attempt: 1, stepId: 7, kind: "pw:api", title: 'Fill "…"', state: "begin" });
  for (const [title, shown] of [
    ['Fill "…" in #password', 'Fill "…" in #password'],
    ["Type hunter2", 'Type "…"'],
    ['Insert "hunter2"', 'Insert "…"'],
    ['Insert text "hunter2"', 'Insert text "…"'],
    ["Press sequentially hunter2", 'Press sequentially "…"'],
    ["Set input files /home/me/id.pdf", 'Set input files "…"'],
    ['Press "Enter"', 'Press "Enter"'],
    ["Typed note", "Typed note"],
  ])
    assert.equal(sanitizeEvent({ ...step, title })?.title, shown, title);
  assert.equal(sanitizeEvent({ ...step, title: "t".repeat(241) })?.title, "t".repeat(240));
  const end = sanitizeEvent({ ...step, state: "end", durationMs: 12.4, failed: true });
  assert.deepEqual([end?.durationMs, end?.failed], [12, true]);
  const begin = sanitizeEvent({ ...step, durationMs: 5, failed: true });
  assert.ok(begin && !("durationMs" in begin) && !("failed" in begin), "begin has no duration or outcome");
  assert.equal("failed" in sanitizeEvent({ ...step, state: "end", failed: "yes" })!, false);
  for (const bad of [{ kind: "fixture" }, { kind: "hook" }, { state: "done" }, { caseId: "bad id" }, { attempt: 21 }, { attempt: 0 }, { stepId: 0 }, { stepId: 1.5 }, { stepId: 1e9 + 1 }, { title: " " }, { title: 7 }])
    assert.equal(sanitizeEvent({ ...step, ...bad }), null, JSON.stringify(bad));
  assert.deepEqual(sanitizeEvent({ code: "live-picture", available: true, note: "x" }), { code: "live-picture", available: false });
  assert.equal(sanitizeEvent({ code: "frame", caseId: "L01", data: "AAAA" }), null, "frames never pass as events");
});

test("argv: headed adds --headed --workers=1 after the run's own arguments, for local Playwright runs only", () => {
  const spec = { kind: "playwright", args: ["--workers=4"], artifactsDir: join(base, "a"), headed: true } as RunSpec;
  assert.deepEqual(argv(spec, "cli.js").slice(-3), ["--workers=4", "--headed", "--workers=1"]);
  assert.ok(!argv({ ...spec, headed: false }, "cli.js").includes("--headed"));
  assert.ok(!argv({ ...spec, confinement: { socket: "s", runId: "r", repository: "/data/repos/x" } }, "cli.js").includes("--headed"), "never in a run container");
  assert.ok(!argv({ ...spec, kind: "vitest" }, "vitest.mjs").includes("--headed"));
});

test("executeRun: one checked frame per 500 ms reaches onFrame and nowhere else; headed runs get no TEST_BENCH_LIVE and no frames", async () => {
  const project = join(base, "project");
  const cli = join(project, "node_modules", "@playwright", "test");
  await mkdir(cli, { recursive: true });
  await writeFile(join(cli, "package.json"), '{"type":"module"}');
  await writeFile(
    join(cli, "cli.js"),
    `import { writeFileSync } from "node:fs";
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const line = (text) => process.stderr.write(text + "\\n");
const frame = (fields) => line("${PREFIX}" + JSON.stringify({ code: "frame", ...fields }));
const data = process.env.FRAME;
console.log("live=" + process.env.TEST_BENCH_LIVE);
frame({ caseId: "L01", data });
frame({ caseId: "L02", data });
await sleep(700);
line('${PREFIX}{"code":"frame","caseId":"bad id","data":"' + data + '","note":"hunter2-x"}');
await sleep(700);
frame({ caseId: "L03", data: Buffer.from("hunter2-x not a jpeg").toString("base64") });
line("[chromium] ${PREFIX}" + JSON.stringify({ code: "frame", caseId: "L04", data }));
line("${PREFIX}" + JSON.stringify({ code: "step", caseId: "L01", attempt: 1, stepId: 1, kind: "pw:api", title: "Navigate to hunter2-x", state: "begin", params: { url: "hunter2-x" } }));
writeFileSync(process.env.TEST_BENCH_CTRF, JSON.stringify({ reportFormat: "CTRF", results: { tests: [] } }));
`,
  );
  const picture = jpeg(800, 50);
  const run = async (name: string, headed: boolean) => {
    const frames: Array<{ caseId: string | null; jpeg: Buffer }> = [];
    const events: ProgressEvent[] = [];
    const outcome = await executeRun({
      kind: "playwright",
      cwd: project,
      args: [],
      env: { FRAME: picture.toString("base64"), TEST_BENCH_LIVE: "0" },
      secrets: [{ name: "TEST_BENCH_LIVE", kind: "env", value: "planted-live" }, { name: "PW", kind: "env", value: "hunter2-x" }],
      artifactsDir: join(base, name, "artifacts"),
      scratchDir: join(base, name, "scratch"),
      timeoutMs: 60_000,
      signal: new AbortController().signal,
      headed,
      onEvent: (event) => events.push(event),
      onFrame: (frame) => frames.push(frame),
    });
    return { outcome, frames, events };
  };

  const live = await run("live", false);
  assert.equal(live.outcome.logs.stdout, "live=1\n", "set by Test Bench over the suite variable and the secret");
  assert.deepEqual(live.frames, [{ caseId: "L01", jpeg: picture }, { caseId: null, jpeg: picture }], "the second line came too soon; an unchecked caseId is null");
  assert.deepEqual(live.events.map((event) => [event.code, event.title]), [["step", "Navigate to [secret]"]], "frames never reach onEvent; steps are redacted");
  assert.equal(live.outcome.logs.stderr, "", "no frame line, echoed or not, reaches the logs");

  const headed = await run("headed", true);
  assert.equal(headed.outcome.logs.stdout, "live=undefined\n");
  assert.deepEqual(headed.frames, []);
});

test("the Playwright reporter follows the earliest running test: its steps (titles only), and its newest complete frame once", async () => {
  const { default: Reporter } = (await import(pathToFileURL(join(REPORTERS, "playwright.mjs")).href)) as { default: new () => Record<string, (...args: unknown[]) => void> };
  const lines: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  const saved = process.env.TEST_BENCH_LIVE;
  process.stderr.write = ((chunk: string) => (lines.push(...String(chunk).split("\n").filter(Boolean)), true)) as typeof process.stderr.write;
  const events = () => lines.splice(0).map((line) => JSON.parse(line.slice(PREFIX.length)) as Record<string, unknown>);
  try {
    const outputDir = join(base, "pw-output");
    const since = Date.now() - 60_000;
    const spec = (id: string, title: string) => ({ id, title, location: { file: join(base, "a.spec.ts") }, titlePath: () => ["", "dev", "a.spec.ts", title], parent: { project: () => ({ outputDir }) } });
    const [first, second] = [spec("t1", "UI01 log in"), spec("t2", "UI02 search")];
    const step = (title: string, category = "pw:api", extra: object = {}) => ({ title, category, duration: 7.6, annotations: [], ...extra });

    // No TEST_BENCH_LIVE (headed): steps flow, no frame polling, no live-picture line.
    delete process.env.TEST_BENCH_LIVE;
    let reporter = new Reporter();
    reporter.onBegin!({ version: "1.40.0" }, { allTests: () => [first] });
    assert.equal(reporter.timer, null);
    const a = { retry: 0, workerIndex: 0, startTime: new Date(since) };
    reporter.onTestBegin!(first, a);
    const fill = step('Fill "hunter2"', "pw:api", { params: { value: "hunter2", locator: "#password" } });
    reporter.onStepBegin!(first, a, fill);
    reporter.onStepEnd!(first, a, { ...fill, error: undefined });
    reporter.onStepEnd!(first, a, fill);
    assert.deepEqual(events().slice(1), [
      { code: "test-started", caseId: "UI01", title: "UI01 log in", attempt: 1 },
      { code: "step", caseId: "UI01", attempt: 1, stepId: 1, kind: "pw:api", title: 'Fill "…"', state: "begin" },
      { code: "step", caseId: "UI01", attempt: 1, stepId: 1, kind: "pw:api", title: 'Fill "…"', state: "end", durationMs: 8 },
    ], "an end of a step that never began is not sent");

    // Live, Playwright 1.63: the second test runs beside the first and is not followed until the first ends.
    process.env.TEST_BENCH_LIVE = "1";
    reporter = new Reporter();
    reporter.onBegin!({ version: "1.63.0" }, { allTests: () => [first, second] });
    assert.ok(reporter.timer, "polls frames");
    const b = { retry: 1, workerIndex: 3, startTime: new Date(since) };
    reporter.onTestBegin!(first, a);
    reporter.onTestBegin!(second, b);
    events();
    const select = step("Select hunter2-option", "pw:api", { params: { value: "hunter2-option" } });
    for (const item of [select, step("beforeEach", "hook"), step("page", "fixture"), step("Attach", "test.attach"), step("1. Log in", "test.step"), step('Expect "toBeVisible"', "expect", { error: { message: "no" } })]) {
      reporter.onStepBegin!(first, a, item);
      reporter.onStepEnd!(first, a, item);
    }
    reporter.onStepBegin!(second, b, step("Click"));
    assert.deepEqual(
      events().map((event) => [event.stepId, event.kind, event.title, event.state, event.failed]),
      [
        [1, "pw:api", "Select …", "begin", undefined],
        [1, "pw:api", "Select …", "end", undefined],
        [2, "step", "1. Log in", "begin", undefined],
        [2, "step", "1. Log in", "end", undefined],
        [3, "expect", 'Expect "toBeVisible"', "begin", undefined],
        [3, "expect", 'Expect "toBeVisible"', "end", true],
      ],
      "fixture, hook and attach steps and the second test's steps are not sent",
    );
    assert.ok(!lines.join("").includes("hunter2"));

    // Frames: the followed test's worker folder only, files newer than its start, complete ones, each once.
    const folder = (worker: number) => join(outputDir, `.playwright-artifacts-${worker}`, "traces", "screencast");
    await mkdir(folder(0), { recursive: true });
    await mkdir(folder(3), { recursive: true });
    const file = (worker: number, at: number) => join(folder(worker), `page@abc-${at}.jpeg`);
    reporter.sendFrame!();
    assert.deepEqual(events(), [], "no frame yet");
    await writeFile(file(0, since - 5), jpeg(800));
    await writeFile(file(3, since + 900), jpeg(640));
    reporter.sendFrame!();
    assert.deepEqual(events(), [], "an earlier test's frame and another worker's frame are not the followed test's");
    await writeFile(file(0, since + 100), jpeg(800, 10));
    reporter.sendFrame!();
    assert.deepEqual(events(), [{ code: "frame", caseId: "UI01", data: jpeg(800, 10).toString("base64") }]);
    reporter.sendFrame!();
    assert.deepEqual(events(), [], "sent once");
    await writeFile(file(0, since + 200), jpeg(800, 10, false));
    reporter.sendFrame!();
    assert.deepEqual(events(), [], "still being written");
    await writeFile(file(0, since + 200), jpeg(800, 20));
    reporter.sendFrame!();
    assert.equal(events()[0]?.data, jpeg(800, 20).toString("base64"), "read on the next poll once complete");
    await writeFile(file(0, since + 300), jpeg(800, MAX_FRAME_BYTES));
    reporter.sendFrame!();
    assert.deepEqual(events(), [], "over 204,800 bytes");

    reporter.onTestEnd!(first, Object.assign(a, { status: "passed", duration: 1, attachments: [] }));
    events();
    reporter.sendFrame!();
    assert.deepEqual(events(), [{ code: "frame", caseId: "UI02", data: jpeg(640).toString("base64") }], "the next running test is followed");
    reporter.onStepBegin!(second, b, step("Click"));
    assert.deepEqual(events()[0], { code: "step", caseId: "UI02", attempt: 2, stepId: 4, kind: "pw:api", title: "Click", state: "begin" });
    reporter.onExit!();

    // Playwright older than 1.59: one live-picture line, no polling.
    reporter = new Reporter();
    reporter.onBegin!({ version: "1.58.2" }, { allTests: () => [] });
    assert.equal(reporter.timer, null);
    assert.deepEqual(events()[0], { code: "live-picture", available: false });
  } finally {
    process.stderr.write = write;
    saved === undefined ? delete process.env.TEST_BENCH_LIVE : (process.env.TEST_BENCH_LIVE = saved);
  }
});

test("jpegFrame refuses a start-of-frame height of 0 or over 2000 px", () => {
  const high = (height: number) => {
    const bytes = jpeg(800);
    // SOI (2) and APP0 (18) come first; the SOF0 height follows its marker, length and precision.
    bytes.writeUInt16BE(height, 2 + 18 + 5);
    return bytes.toString("base64");
  };
  assert.ok(jpegFrame(high(1)));
  assert.ok(jpegFrame(high(2000)), "2000 px is the limit");
  assert.equal(jpegFrame(high(2001)), null, "2001 px high");
  assert.equal(jpegFrame(high(0)), null, "height 0 (set later by a DNL marker)");
});

test("a press of one character is shown as Press \"…\" by the reporter and by sanitizeEvent; named keys stay", async () => {
  const cases: Array<[string, string]> = [
    ['Press "a"', 'Press "…"'],
    ['Press "7"', 'Press "…"'],
    ['Press "Shift+A"', 'Press "…"'],
    ['Press "Control+Shift+é"', 'Press "…"'],
    ['Press """', 'Press "…"'],
    ['Press "+"', 'Press "…"'],
    ['Press "😀"', 'Press "…"'],
    ['Press "Enter"', 'Press "Enter"'],
    ['Press "Control+ArrowLeft"', 'Press "Control+ArrowLeft"'],
  ];
  const step = { code: "step", caseId: "L01", attempt: 1, stepId: 1, kind: "pw:api", state: "begin" };
  for (const [title, shown] of cases) assert.equal(sanitizeEvent({ ...step, title })?.title, shown, title);

  const { default: Reporter } = (await import(pathToFileURL(join(REPORTERS, "playwright.mjs")).href)) as { default: new () => Record<string, (...args: unknown[]) => void> };
  const lines: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string) => (lines.push(...String(chunk).split("\n").filter(Boolean)), true)) as typeof process.stderr.write;
  try {
    const spec = { id: "t1", title: "UI01 keys", location: { file: join(base, "k.spec.ts") }, titlePath: () => ["", "dev", "k.spec.ts", "UI01 keys"], parent: { project: () => ({ outputDir: base }) } };
    const reporter = new Reporter();
    reporter.onBegin!({ version: "1.63.0" }, { allTests: () => [spec] });
    const result = { retry: 0, workerIndex: 0, startTime: new Date() };
    reporter.onTestBegin!(spec, result);
    lines.length = 0;
    for (const [title] of cases) reporter.onStepBegin!(spec, result, { title, category: "pw:api", params: { key: title.slice(7, -1) } });
    const titles = lines.map((line) => (JSON.parse(line.slice(PREFIX.length)) as { title: string }).title);
    assert.deepEqual(titles, cases.map(([, shown]) => shown));
    reporter.onExit!();
  } finally {
    process.stderr.write = write;
  }
});

test("executeRun: a step line whose repeated \"code\" key names another event is dropped, not passed through the exemption", async () => {
  const project = join(base, "duplicate-code");
  const cli = join(project, "node_modules", "@playwright", "test");
  await mkdir(cli, { recursive: true });
  await writeFile(join(cli, "package.json"), '{"type":"module"}');
  await writeFile(
    join(cli, "cli.js"),
    `import { writeFileSync } from "node:fs";
const line = (text) => process.stderr.write("${PREFIX}" + text + "\\n");
line('{"code":"step","caseId":"L01","attempt":1,"stepId":1,"kind":"pw:api","title":"Click","state":"begin","code":"test-finished","status":"passed","completed":1,"total":1}');
line('{"code":"step","caseId":"L01","attempt":1,"stepId":2,"kind":"pw:api","title":"Click","state":"begin","code":"app-version","version":"9.9.9"}');
line('{"code":"step","caseId":"L01","attempt":1,"stepId":3,"kind":"pw:api","title":"Click","state":"begin","code":"config-invalid"}');
line('{"code":"step","caseId":"L01","attempt":1,"stepId":4,"kind":"pw:api","title":"Click","state":"begin"}');
line('{"code":"test-started","caseId":"L01","title":"L01 x","attempt":1}');
writeFileSync(process.env.TEST_BENCH_CTRF, JSON.stringify({ reportFormat: "CTRF", results: { tests: [] } }));
`,
  );
  const events: ProgressEvent[] = [];
  const outcome = await executeRun({
    kind: "playwright",
    cwd: project,
    args: [],
    env: {},
    secrets: [],
    artifactsDir: join(base, "duplicate-code-run", "artifacts"),
    scratchDir: join(base, "duplicate-code-run", "scratch"),
    timeoutMs: 60_000,
    signal: new AbortController().signal,
    onEvent: (event) => events.push(event),
  });
  assert.deepEqual(events.map((event) => [event.code, event.stepId]), [["step", 4], ["test-started", undefined]], JSON.stringify(outcome));
  assert.notEqual(outcome.errorCode, "config-invalid", JSON.stringify(outcome));
});
