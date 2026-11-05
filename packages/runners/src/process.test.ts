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
for (const [name, stdio] of [
  ["a descendant left holding the pipes is ended when the run settles", "inherit"],
  ["a background descendant with its output ignored is ended when the run closes normally", "ignore"],
] as const) {
  test("runProcess: " + name, { skip: process.platform === "win32" }, async () => {
    // Same process group as the run (not detached), so the group kill reaches it.
    const script = `const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "${stdio}" }); c.unref(); console.log(c.pid);`;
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
}

test("runProcess: the delayed SIGKILL skips a process group that is already gone", { skip: process.platform === "win32" }, async (t) => {
  const signals: Array<[number, string | number | undefined]> = [];
  const kill = process.kill.bind(process);
  t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
    if (pid < 0) signals.push([pid, signal]);
    return kill(pid, signal);
  });
  // The descendant ends on SIGTERM, so its group no longer exists when the SIGKILL would follow.
  const script = 'console.log(process.pid); require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" }).unref();';
  const lines: string[] = [];
  await runProcess({ ...options, argv: [process.execPath, "-e", script], signal: new AbortController().signal, onLine: (line) => lines.push(line) });
  // Only this run's group: the delayed probes of the tests above fire in this window too.
  const mine = () => signals.filter(([pid]) => pid === -Number(lines[0])).map(([, signal]) => signal);
  // The probe comes 5 s after the SIGTERM, and a SIGKILL would follow it in the same turn.
  for (let i = 0; i < 300 && !mine().includes(0); i++) await new Promise((done) => setTimeout(done, 50));
  assert.deepEqual(mine(), ["SIGTERM", 0]);
});
