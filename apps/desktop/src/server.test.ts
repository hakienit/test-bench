import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Server } from "./server.ts";

/** A stand-in server: says ready, then answers status messages with `answer` (or never, when it is null). */
function fake(answer: string | null) {
  const script = join(mkdtempSync(join(tmpdir(), "tb-server-")), "server.mjs");
  writeFileSync(script, `
process.send({ type: "ready", origin: "http://127.0.0.1:1", token: "t", version: "0.1.0" });
process.on("message", (m) => {
  if (m.type === "shutdown") process.exit(0);
  ${answer === null ? "" : `if (m.type === "status") process.send(${answer});`}
});
`);
  return new Server({ node: process.execPath, nodeArgs: [], script, args: [], env: {}, cwd: tmpdir() });
}

test("a ready server's status is its answer, and undefined when it does not answer in time", async () => {
  const answering = fake(`{ type: "status", runs: ["Nightly"], jobs: [] }`);
  assert.equal((await answering.outcome).kind, "ready");
  assert.deepEqual(await answering.status(), { runs: ["Nightly"], jobs: [] });
  await answering.stop();
  assert.deepEqual(await answering.status(), { runs: [], jobs: [] }, "after the end: nothing active");

  const silent = fake(null);
  await silent.outcome;
  assert.equal(await silent.status(100), undefined);
  await silent.stop();
});

test("a pick-folder request is answered with the picked path or null, for its own id", async () => {
  const script = join(mkdtempSync(join(tmpdir(), "tb-server-")), "server.mjs");
  writeFileSync(script, `
process.send({ type: "ready", origin: "http://127.0.0.1:1", token: "t", version: "0.1.0" });
process.on("message", (m) => {
  if (m.type === "shutdown") process.exit(0);
  if (m.type === "go") for (const id of [1, "2", 3, 4]) process.send({ type: "pick-folder", id });
  if (m.type === "picked-folder") process.send({ type: "echo", answer: m });
});
`);
  const server = new Server({ node: process.execPath, nodeArgs: [], script, args: [], env: {}, cwd: tmpdir() });
  await server.outcome;
  const answers: unknown[] = [];
  const all = new Promise<void>((done) =>
    server.child.on("message", (m: { type?: string; answer?: unknown }) => m.type === "echo" && answers.push(m.answer) === 3 && done()),
  );
  const picks = ["/work", null];
  server.onPickFolder(async () => {
    if (picks.length === 0) throw new Error("dialog failed");
    return picks.shift()!;
  });
  server.child.send({ type: "go" });
  await all;
  // The id that is not a number gets no answer; a failing dialog answers null.
  assert.deepEqual(answers, [
    { type: "picked-folder", id: 1, path: "/work" },
    { type: "picked-folder", id: 3, path: null },
    { type: "picked-folder", id: 4, path: null },
  ]);
  await server.stop();
});
