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
