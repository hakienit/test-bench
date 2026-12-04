import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";
import { startFailure } from "./logic.ts";
import { Server } from "./server.ts";

// TB-084: the desktop's `[stop]` line, the forwarding of the server's `[shutdown]` lines, and the error screen.

const folders: string[] = [];
after(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** A server child that runs `body` as its script. It has no `ready` unless `body` sends it. */
function stub(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "tb-tb084-"));
  folders.push(dir);
  const script = join(dir, "server.mjs");
  writeFileSync(script, body);
  return new Server({ node: process.execPath, nodeArgs: [], script, args: [], env: {}, cwd: tmpdir() });
}

const READY = `process.send({ type: "ready", origin: "http://127.0.0.1:1", token: "t", version: "0.1.0" });`;

/** Spies on the desktop's own stderr (the real write still runs); `written()` is what it got so far. */
function spyOnStderr(t: TestContext) {
  const spy = t.mock.method(process.stderr, "write");
  return () => spy.mock.calls.map((call) => String(call.arguments[0]));
}

/** Only the lines this ticket writes, so unrelated output (a runner warning) cannot break a count. */
const ours = (written: string[]) => written.filter((chunk) => /^\[(stop|shutdown)\]/.test(chunk));

test("TB-084 AC4: a stop of a server that ends on shutdown writes exactly one `[stop] ended <n> ms` line", async (t) => {
  const written = spyOnStderr(t);
  const server = stub(`${READY}\nprocess.on("message", (m) => m.type === "shutdown" && process.exit(0));`);
  assert.equal((await server.outcome).kind, "ready");
  await server.stop();
  assert.equal(server.child.exitCode, 0, "it ended by itself");
  const lines = ours(written());
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.match(lines[0]!, /^\[stop\] ended \d+ ms\n$/);
});

test("TB-084 AC5: a stop of a server that ignores shutdown kills it and writes exactly one `[stop] killed <n> ms` line with n of at least the grace", async (t) => {
  const written = spyOnStderr(t);
  // Answers status (no merge), or the stop would wait out the 5 s status timeout.
  const server = stub(`${READY}\nprocess.on("message", (m) => m.type === "status" && process.send({ type: "status", runs: [], jobs: [], localGit: 0, merging: false }));\nsetInterval(() => undefined, 1000);`);
  assert.equal((await server.outcome).kind, "ready");
  await server.stop(150, 20_000);
  assert.notEqual(server.child.exitCode, 0, "killed, not ended by itself");
  const lines = ours(written());
  assert.equal(lines.length, 1, JSON.stringify(lines));
  const match = /^\[stop\] killed (\d+) ms\n$/.exec(lines[0]!);
  assert.ok(match, lines[0]);
  assert.ok(Number(match[1]) >= 150, `n is ${match[1]}, the grace was 150`);
});

test("TB-084 AC6: a stop of a server that already ended writes nothing, and so does a second stop", async (t) => {
  const written = spyOnStderr(t);
  // No `ready`: the outcome comes at the close of the child, which ended by itself.
  const gone = stub(`process.exit(0);`);
  assert.equal((await gone.outcome).kind, "ended");
  await gone.stop();
  assert.deepEqual(ours(written()), [], "nothing for a server that was gone before the stop");

  const server = stub(`${READY}\nprocess.on("message", (m) => m.type === "shutdown" && process.exit(0));`);
  await server.outcome;
  await server.stop();
  assert.equal(ours(written()).length, 1, "the first stop wrote its line");
  await server.stop();
  assert.equal(ours(written()).length, 1, "the second stop wrote nothing more");
});

test("TB-084 AC7: a `[shutdown]` line the child writes in two pieces reaches the desktop's stderr once, whole, with the line before it", async (t) => {
  const written = spyOnStderr(t);
  // No `ready`: `outcome` resolves at `close`, when all stderr has been read. The 50 ms gap is the thing under test: the line is split across `data` events.
  const server = stub(`
process.stderr.write("[shutdown] be");
setTimeout(() => process.stderr.write("gin 0 ms\\n[shutdown] runs 3 ms\\n", () => process.exit(0)), 50);
`);
  assert.equal((await server.outcome).kind, "ended");
  assert.deepEqual(ours(written()).join("").split("\n"), ["[shutdown] begin 0 ms", "[shutdown] runs 3 ms", ""], JSON.stringify(written()));
  assert.ok(ours(written()).every((chunk) => /^[^\r\n]+\n$/.test(chunk)), "one line per write, ending in \\n");
});

test("TB-084 AC7: a stage line that ends in CRLF is forwarded as the same line ending in LF", async (t) => {
  const written = spyOnStderr(t);
  const server = stub(`process.stderr.write("[shutdown] agents 4 ms\\r\\n", () => process.exit(0));`);
  await server.outcome;
  assert.deepEqual(ours(written()), ["[shutdown] agents 4 ms\n"]);
});

test("TB-084 AC8: a path, a stack, a near-miss stage line, a `[stop]` line and a token-like string are not forwarded; a stage line among them still is", async (t) => {
  const written = spyOnStderr(t);
  const token = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
  const server = stub(`
const out = (text) => new Promise((done) => process.stderr.write(text, done));
await out("/Users/someone/data-dir-4417/bench.db\\n");
await out("Error: boom\\n    at run (/srv/app/main.ts:12:3)\\n");
await out("[shutdown] /tmp/x 3 ms\\n");
await out("[shutdown] begin 0 ms extra\\n");
await out("[stop] ended 1 ms\\n");
await out("${token}\\n");
// Junk on the same line as a stage line, split across chunks: the line as a whole is not a stage line.
await out("x".repeat(300) + "[shutdown] be");
await new Promise((done) => setTimeout(done, 50));
await out("gin 0 ms\\n");
await out("[shutdown] exit 9 ms\\n");
process.exit(0);
`);
  assert.equal((await server.outcome).kind, "ended");
  const output = written().join("");
  for (const text of ["/Users/someone", "data-dir-4417", "Error: boom", "main.ts", "/tmp/x", "extra", "[stop]", token, "xxxx"]) assert.ok(!output.includes(text), `forwarded: ${text}`);
  assert.deepEqual(ours(written()), ["[shutdown] exit 9 ms\n"], "only the whole stage line came through");
});

test("TB-084 AC10: the error screen of a server that wrote `[shutdown]` lines equals the one built without them, for every exit code", () => {
  const stages = ["[shutdown] begin 0 ms", "[shutdown] runs 3 ms", "[shutdown] agents 4 ms", "[shutdown] closed 9 ms", "[shutdown] exit 10 ms"];
  const refusal = "Another Test Bench is using this data directory: /data";
  const stack = "Error: boom\n    at run (/srv/app/main.ts:12:3)\n    at start (/srv/app/main.ts:30:1)";
  for (const code of [1, 5, 6, null]) {
    const cases: Array<[string, string, string]> = [
      ["one refusal line, stage lines around it", `${stages[0]}\n${refusal}\n${stages[1]}\n${stages.slice(2).join("\n")}\n`, `${refusal}\n`],
      ["a stack, stage lines before, between and after", `${stages[0]}\n${stack.split("\n")[0]}\n${stages[1]}\n${stack.split("\n").slice(1).join("\n")}\n${stages[4]}\n`, `${stack}\n`],
      ["only stage lines", stages.join("\n") + "\n", ""],
      ["CRLF line ends", stages.join("\r\n") + "\r\n" + refusal + "\r\n", refusal + "\r\n"],
    ];
    for (const [what, withLines, without] of cases) assert.deepEqual(startFailure(code, withLines), startFailure(code, without), `${what}, code ${code}`);
    assert.deepEqual(startFailure(code, stages.join("\n") + "\n"), startFailure(code, ""), `only stage lines equal the empty stderr, code ${code}`);
    // Not vacuous: the stage lines never become the one plain line, and the refusal still does.
    assert.equal(startFailure(code, `${refusal}\n${stages[0]}\n`).message, refusal, `the refusal is still the one line, code ${code}`);
    assert.ok(!(startFailure(code, stages.join("\n")).detail ?? "").includes("[shutdown]"), `no stage line in the details, code ${code}`);
  }
});
