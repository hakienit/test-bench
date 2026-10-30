import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as runners from "./index.ts";
import { executeRun } from "./index.ts";

// TB-008 review round 3: after a hang-up (cancel, timeout, output limit) the launcher's container may still be
// running and holding the scratch folder's mount, so `app` asks `GET /idle?run=<id>` (200 only once that container is
// removed) and deletes the scratch folder only after it answers. Not confirmed within the limit: the folder is kept and
// the server logs `scratch-kept`. TB-011: the limit is 30 s by default and a test shortens it with `idleTimeoutMs`.
const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
const RUN_ID = "RUN-20261023T101500Z-0A1B2C3D";
const PROGRESS = 'TEST_BENCH_PROGRESS:{"code":"test-finished","caseId":"SUM01","status":"passed","completed":1}';
/** How long each TB-008 AC13 test took, whole test body; TB-011 AC23 adds them up in the last test. */
const ac13Ms: number[] = [];
const timed = (body: () => Promise<void>) => async () => {
  const at = Date.now();
  try {
    await body();
  } finally {
    ac13Ms.push(Date.now() - at);
  }
};

async function cancelledRun(
  idle: (response: ServerResponse, scratch: string, seen: { scratchAtRequest: boolean | null }) => void,
  idleTimeoutMs?: number,
) {
  const base = await mkdtemp(join(tmpdir(), "tb-idle-"));
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\tb-idle-${randomUUID()}` : join(base, "launcher.sock");
  const scratch = join(base, "tmp", RUN_ID);
  const seen = { scratchAtRequest: null as boolean | null, idleRequests: 0, targets: [] as string[] };
  const open: ServerResponse[] = [];
  const controller = new AbortController();
  const launcher = createServer((request, response) => {
    // By pathname: the app's /idle call carries `?run=<id>`.
    const { pathname } = new URL(request.url ?? "/", "http://runner");
    if (pathname === "/healthz") return void response.writeHead(200).end("ok");
    if (pathname === "/idle") {
      seen.idleRequests++;
      seen.targets.push(request.url ?? "");
      seen.scratchAtRequest = existsSync(scratch);
      return idle(response, scratch, seen);
    }
    // /run: the container started and runs for ever. Its first progress line is the server's cue to cancel: the request
    // is sent and its stream is read. A timer could fire while the server still prepares the run, before any request.
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "Content-Type": "application/x-ndjson" }).flushHeaders();
      response.write(JSON.stringify({ s: "stderr", d: PROGRESS + "\n" }) + "\n");
      open.push(response);
    });
  });
  await new Promise<void>((done) => launcher.listen(socket, done));
  const logged: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => (logged.push(String(chunk)), (write as (...args: unknown[]) => boolean)(chunk, ...rest))) as typeof process.stderr.write;
  const started = Date.now();
  try {
    const outcome = await executeRun({
      kind: "vitest",
      cwd: SAMPLE,
      args: [],
      env: {},
      secrets: [],
      artifactsDir: join(base, "artifacts", RUN_ID),
      scratchDir: scratch,
      timeoutMs: 120_000,
      signal: controller.signal,
      onEvent: () => controller.abort(),
      confinement: { socket, runId: RUN_ID, repository: SAMPLE, ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }) },
    });
    return { outcome, seen, logged, scratchAfter: existsSync(scratch), tookMs: Date.now() - started };
  } finally {
    process.stderr.write = write;
    for (const response of open) response.destroy();
    await new Promise((done) => launcher.close(done));
    await rm(base, { recursive: true, force: true });
  }
}

test("TB-008 AC13: a cancelled confined run keeps its scratch folder until the launcher says it is idle, then removes it", timed(async () => {
  const run = await cancelledRun((response, scratch, seen) => {
    // The container is still removing: answer late, and check the folder is still there when we do.
    setTimeout(() => {
      seen.scratchAtRequest = seen.scratchAtRequest && existsSync(scratch);
      response.writeHead(200).end("idle");
    }, 1500);
  });
  assert.equal(run.outcome.status, "cancelled");
  assert.equal(run.seen.idleRequests, 1, "asked the launcher whether it is idle");
  assert.deepEqual(run.seen.targets, ["/idle?run=" + RUN_ID], "TB-011 AC22: asked about its own run");
  assert.equal(run.seen.scratchAtRequest, true, "the scratch folder still existed while the launcher was not idle");
  assert.ok(run.tookMs >= 1500, `the run returned after ${run.tookMs} ms, before the launcher answered`);
  assert.equal(run.scratchAfter, false, "removed once the launcher answered");
  assert.ok(!run.logged.some((line) => line.includes("scratch-kept")));
}));

test("TB-008 AC13, TB-011 AC23: a launcher that never confirms idle keeps the scratch folder and the server logs scratch-kept (2 s limit)", timed(async () => {
  const run = await cancelledRun(() => {
    // Never answers.
  }, 2000);
  assert.equal(run.outcome.status, "cancelled");
  assert.equal(run.seen.idleRequests, 1, "asked the launcher whether it is idle");
  assert.equal(run.scratchAfter, true, "the scratch folder is kept: a container may still hold it");
  assert.ok(run.logged.some((line) => line.includes("scratch-kept " + RUN_ID)), "scratch-kept was logged: " + run.logged.join("").slice(0, 300));
  assert.ok(run.tookMs >= 2000 && run.tookMs < 5000, `waited ${run.tookMs} ms (the limit is 2 s)`);
}));

test("TB-011 AC5: /idle answers 503 after a cancel: the folder stays, scratch-kept is logged, the run is cancelled, under 5 s", async () => {
  const run = await cancelledRun((response) => void response.writeHead(503, { "Content-Type": "application/json" }).end('{"error":"removal-failed"}'));
  assert.equal(run.outcome.status, "cancelled");
  assert.equal(run.seen.idleRequests, 1);
  assert.equal(run.scratchAfter, true, "the scratch folder is kept");
  assert.ok(run.logged.some((line) => line.includes("scratch-kept " + RUN_ID)), "scratch-kept was logged: " + run.logged.join("").slice(0, 300));
  assert.ok(run.tookMs < 5000, `took ${run.tookMs} ms: a non-200 answer must not make the server wait for the limit`);
});

test("TB-011 AC24: with no option the limit is 30 s: the export says so and an /idle answer after 3 s still counts", async () => {
  assert.equal(runners.IDLE_TIMEOUT_MS, 30_000);
  const run = await cancelledRun((response) => {
    setTimeout(() => response.writeHead(200).end("ok"), 3100);
  });
  assert.equal(run.outcome.status, "cancelled");
  assert.equal(run.scratchAfter, false, "the answer after 3 s was awaited and the folder removed");
  assert.ok(run.tookMs >= 3100, `returned after ${run.tookMs} ms, before the launcher answered`);
  assert.ok(!run.logged.some((line) => line.includes("scratch-kept")));
});

test("TB-011 AC23: the two TB-008 AC13 tests above together took under 10 s", () => {
  assert.equal(ac13Ms.length, 2, "both AC13 tests ran before this one");
  const total = ac13Ms.reduce((sum, ms) => sum + ms, 0);
  assert.ok(total < 10_000, `the AC13 tests took ${ac13Ms.join(" + ")} = ${total} ms`);
});
