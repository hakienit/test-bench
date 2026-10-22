import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { executeRun } from "./index.ts";

// TB-008 review round 3: after a hang-up (cancel, timeout, output limit) the launcher's container may still be
// running and holding the scratch folder's mount, so `app` asks `GET /idle` (200 only once that container is removed)
// and deletes the scratch folder only after it answers. Not confirmed within 30 s: the folder is kept and the server
// logs `scratch-kept`.
const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
const RUN_ID = "RUN-20261023T101500Z-0A1B2C3D";

async function cancelledRun(idle: (response: ServerResponse, scratch: string, seen: { scratchAtRequest: boolean | null }) => void) {
  const base = await mkdtemp(join(tmpdir(), "tb-idle-"));
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\tb-idle-${randomUUID()}` : join(base, "launcher.sock");
  const scratch = join(base, "tmp", RUN_ID);
  const seen = { scratchAtRequest: null as boolean | null, idleRequests: 0 };
  const open: ServerResponse[] = [];
  const controller = new AbortController();
  const launcher = createServer((request, response) => {
    if (request.url === "/healthz") return void response.writeHead(200).end("ok");
    if (request.url === "/idle") {
      seen.idleRequests++;
      seen.scratchAtRequest = existsSync(scratch);
      return idle(response, scratch, seen);
    }
    // /run: the container started and runs for ever; the server cancels it.
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "Content-Type": "application/x-ndjson" }).flushHeaders();
      open.push(response);
    });
  });
  await new Promise<void>((done) => launcher.listen(socket, done));
  const logged: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => (logged.push(String(chunk)), (write as (...args: unknown[]) => boolean)(chunk, ...rest))) as typeof process.stderr.write;
  const started = Date.now();
  setTimeout(() => controller.abort(), 300);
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
      onEvent: () => {},
      confinement: { socket, runId: RUN_ID, repository: SAMPLE },
    });
    return { outcome, seen, logged, scratchAfter: existsSync(scratch), tookMs: Date.now() - started };
  } finally {
    process.stderr.write = write;
    for (const response of open) response.destroy();
    await new Promise((done) => launcher.close(done));
    await rm(base, { recursive: true, force: true });
  }
}

test("TB-008 AC13: a cancelled confined run keeps its scratch folder until the launcher says it is idle, then removes it", async () => {
  const run = await cancelledRun((response, scratch, seen) => {
    // The container is still removing: answer late, and check the folder is still there when we do.
    setTimeout(() => {
      seen.scratchAtRequest = seen.scratchAtRequest && existsSync(scratch);
      response.writeHead(200).end("idle");
    }, 1500);
  });
  assert.equal(run.outcome.status, "cancelled");
  assert.equal(run.seen.idleRequests, 1, "asked the launcher whether it is idle");
  assert.equal(run.seen.scratchAtRequest, true, "the scratch folder still existed while the launcher was not idle");
  assert.ok(run.tookMs >= 1500, `the run returned after ${run.tookMs} ms, before the launcher answered`);
  assert.equal(run.scratchAfter, false, "removed once the launcher answered");
  assert.ok(!run.logged.some((line) => line.includes("scratch-kept")));
});

test("TB-008 AC13: a launcher that never confirms idle keeps the scratch folder and the server logs scratch-kept", { timeout: 60_000 }, async () => {
  const run = await cancelledRun(() => {
    // Never answers.
  });
  assert.equal(run.outcome.status, "cancelled");
  assert.equal(run.seen.idleRequests >= 1, true, "asked the launcher whether it is idle");
  assert.equal(run.scratchAfter, true, "the scratch folder is kept: a container may still hold it");
  assert.ok(run.logged.some((line) => line.includes("scratch-kept")), "scratch-kept was logged: " + run.logged.join("").slice(0, 300));
  assert.ok(run.tookMs < 45_000, `waited ${run.tookMs} ms (the wait is 30 s)`);
});
