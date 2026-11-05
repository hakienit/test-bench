import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { runProcess } from "./process.ts";

const options = { cwd: tmpdir(), env: { PATH: process.env.PATH ?? "" }, timeoutMs: 60_000, maxOutputBytes: 1024 * 1024 };

test("runProcess: a run cancelled before it started never runs", async () => {
  const lines: string[] = [];
  const result = await runProcess({ ...options, argv: [process.execPath, "-e", 'console.log("ran")'], signal: AbortSignal.abort(), onLine: (line) => lines.push(line) });
  assert.equal(result.cancelled, true);
  assert.deepEqual(lines, []);
});

test("runProcess: a child that ignores SIGTERM is killed after the grace period", { skip: process.platform === "win32" }, async () => {
  const script = 'process.on("SIGTERM", () => {}); console.log("up"); setInterval(() => {}, 1000);';
  const result = await runProcess({ ...options, argv: [process.execPath, "-e", script], timeoutMs: 500, signal: new AbortController().signal, onLine: () => {} });
  assert.equal(result.timedOut, true);
});

test("runProcess: settles soon after the process exits although a detached descendant still holds its pipes", async () => {
  // The grandchild inherits stdout and stderr and outlives the process: "close" only comes when it ends.
  const script = 'const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "inherit", detached: true }); c.unref(); console.log(c.pid);';
  const lines: string[] = [];
  const started = Date.now();
  const result = await runProcess({ ...options, argv: [process.execPath, "-e", script], signal: new AbortController().signal, onLine: (line) => lines.push(line) });
  try {
    assert.equal(result.exitCode, 0);
    assert.ok(Date.now() - started < 15_000, "settled on exit plus the grace, not when the descendant ends");
  } finally {
    try {
      process.kill(Number(lines[0]), "SIGKILL");
    } catch {
      // Already gone.
    }
  }
});

// shortcut: POSIX only; on Windows the dead pid no longer leads to the descendant.
test("runProcess: a descendant left holding the pipes is ended when the run settles", { skip: process.platform === "win32" }, async () => {
  // Same process group as the run (not detached), so the group kill reaches it.
  const script = 'const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "inherit" }); c.unref(); console.log(c.pid);';
  const lines: string[] = [];
  await runProcess({ ...options, argv: [process.execPath, "-e", script], signal: new AbortController().signal, onLine: (line) => lines.push(line) });
  const pid = Number(lines[0]);
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  try {
    for (let i = 0; i < 40 && alive(); i++) await new Promise((done) => setTimeout(done, 50));
    assert.equal(alive(), false, "the descendant does not keep the suite's secrets alive");
  } finally {
    if (alive()) process.kill(pid, "SIGKILL");
  }
});
