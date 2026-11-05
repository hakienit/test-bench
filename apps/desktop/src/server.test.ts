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
