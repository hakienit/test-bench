import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
  assert.deepEqual(await answering.status(), { runs: ["Nightly"], jobs: [], localGit: 0, merging: false }, "an older answer without the TB-044 fields reads as none");
  await answering.stop();
  assert.deepEqual(await answering.status(), { runs: [], jobs: [], localGit: 0, merging: false }, "after the end: nothing active");

  const silent = fake(null);
  await silent.outcome;
  assert.equal(await silent.status(100), undefined);
  await silent.stop();
});

test("TB-044 B1: the status carries the count of local clones and updates and whether a merge runs; anything else reads as none", async () => {
  const busy = fake(`{ type: "status", runs: [], jobs: [], localGit: 3, merging: true }`);
  await busy.outcome;
  assert.deepEqual(await busy.status(), { runs: [], jobs: [], localGit: 3, merging: true });
  await busy.stop();
  for (const [localGit, merging] of [["2", "yes"], [-1, 1], [1.5, null], [null, "true"]] as const) {
    const odd = fake(`{ type: "status", runs: [], jobs: [], localGit: ${JSON.stringify(localGit)}, merging: ${JSON.stringify(merging)} }`);
    await odd.outcome;
    assert.deepEqual(await odd.status(), { runs: [], jobs: [], localGit: 0, merging: false }, JSON.stringify([localGit, merging]));
    await odd.stop();
  }
});

/**
 * A stand-in server for the stop: on `shutdown` it ends once the file `done` exists (a merge finishing), or never. It
 * logs each message it gets and answers status with `merging` until `done` exists.
 */
function stopping(merging: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "tb-stop-"));
  const done = join(dir, "done");
  const log = join(dir, "log");
  const script = join(dir, "server.mjs");
  writeFileSync(script, `
import { appendFileSync, existsSync } from "node:fs";
process.send({ type: "ready", origin: "http://127.0.0.1:1", token: "t", version: "0.1.0" });
process.on("message", (m) => {
  appendFileSync(${JSON.stringify(log)}, m.type + "\\n");
  if (m.type === "shutdown" && ${merging}) setInterval(() => existsSync(${JSON.stringify(done)}) && process.exit(0), 20);
  if (m.type === "status") process.send({ type: "status", runs: [], jobs: [], localGit: 1, merging: ${merging} && !existsSync(${JSON.stringify(done)}) });
});
`);
  const server = new Server({ node: process.execPath, nodeArgs: [], script, args: [], env: {}, cwd: tmpdir() });
  const lines = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
  return { server, done, lines };
}

async function until(what: string, read: () => boolean, ms = 15_000) {
  const end = Date.now() + ms;
  while (!read()) {
    if (Date.now() > end) assert.fail("timed out waiting for " + what);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("TB-044 B1: a stop that finds a merge running waits for it instead of killing it, and the server ends by itself", async () => {
  const { server, done, lines } = stopping(true);
  await server.outcome;
  const stopped = server.stop(150, 20_000);
  // The shell asks only at its own deadline; this answer arrives after it.
  await until("the shell to ask whether a merge runs", () => lines().filter((line) => line === "status").length >= 1);
  assert.equal(server.child.exitCode, null, "the server is still running: the merge was not cut off");
  assert.equal(server.child.signalCode, null);
  writeFileSync(done, "");
  await stopped;
  assert.equal(server.child.exitCode, 0, "it ended on its own, not killed");
});

test("TB-044 B1: a stop that finds no merge running kills a server that does not end within its deadline", async () => {
  const { server, lines } = stopping(false);
  await server.outcome;
  const began = Date.now();
  await server.stop(150, 20_000);
  assert.notEqual(server.child.exitCode, 0, "killed, not ended by itself");
  assert.ok(Date.now() - began < 15_000, "it did not wait for the merge limit");
  assert.ok(lines().includes("shutdown"));
});

test("TB-044 B1: a merge that never ends is killed at the merge limit, not before", async () => {
  const { server } = stopping(true);
  await server.outcome;
  const began = Date.now();
  await server.stop(100, 900);
  const waited = Date.now() - began;
  assert.notEqual(server.child.exitCode, 0, "killed at the limit");
  assert.ok(waited >= 800, `waited ${waited} ms: the merge got its time`);
  assert.ok(waited < 15_000, `waited ${waited} ms`);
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

test("a pick-workbook request is answered with the picked path or null, for its own id, and a bad folder is ignored", async () => {
  const script = join(mkdtempSync(join(tmpdir(), "tb-server-")), "server.mjs");
  writeFileSync(script, `
process.send({ type: "ready", origin: "http://127.0.0.1:1", token: "t", version: "0.1.0" });
process.on("message", (m) => {
  if (m.type === "shutdown") process.exit(0);
  if (m.type === "go") {
    process.send({ type: "pick-workbook", id: 1, folder: "/work" });
    process.send({ type: "pick-workbook", id: "2", folder: null });
    process.send({ type: "pick-workbook", id: 3, folder: 5 });
    process.send({ type: "pick-workbook", id: 4, folder: null });
    process.send({ type: "pick-workbook", id: 5 });
    process.send({ type: "pick-workbook", id: 6, folder: null });
  }
  if (m.type === "picked-workbook") process.send({ type: "echo", answer: m });
});
`);
  const server = new Server({ node: process.execPath, nodeArgs: [], script, args: [], env: {}, cwd: tmpdir() });
  await server.outcome;
  const answers: unknown[] = [];
  const all = new Promise<void>((done) =>
    server.child.on("message", (m: { type?: string; answer?: unknown }) => m.type === "echo" && answers.push(m.answer) === 3 && done()),
  );
  const asked: Array<string | null> = [];
  const picks = ["/work/team.xlsx", null];
  server.onPickWorkbook(async (folder) => {
    asked.push(folder);
    if (picks.length === 0) throw new Error("dialog failed");
    return picks.shift()!;
  });
  server.child.send({ type: "go" });
  await all;
  // The id that is not a number, a folder that is neither null nor a string and a missing folder get no answer; a failing dialog answers null.
  assert.deepEqual(answers, [
    { type: "picked-workbook", id: 1, path: "/work/team.xlsx" },
    { type: "picked-workbook", id: 4, path: null },
    { type: "picked-workbook", id: 6, path: null },
  ]);
  assert.deepEqual(asked, ["/work", null, null]);
  await server.stop();
});

test("TB-053: only checked browser messages reach the handler, and browser answers reach the server", async () => {
  const script = join(mkdtempSync(join(tmpdir(), "tb-server-")), "server.mjs");
  const session = "0b4c8f8e-2f4a-4c55-9a43-5d1c8e0f6a11";
  writeFileSync(script, `
process.send({ type: "ready", origin: "http://127.0.0.1:1", token: "t", version: "0.1.0" });
process.on("message", (m) => {
  if (m.type === "shutdown") process.exit(0);
  if (m.type === "go") {
    process.send({ type: "browser-reload", session: "x" });
    process.send({ type: "browser-capture", id: "1", session: ${JSON.stringify(session)} });
    process.send({ type: "browser-unknown", session: ${JSON.stringify(session)} });
    process.send({ type: "browser-capture", id: 2, session: ${JSON.stringify(session)}, extra: true });
    process.send({ type: "browser-end" });
  }
  if (m.type === "browser-ended") process.send({ type: "echo", answer: m });
});
`);
  const server = new Server({ node: process.execPath, nodeArgs: [], script, args: [], env: {}, cwd: tmpdir() });
  await server.outcome;
  const commands: unknown[] = [];
  const received = new Promise<void>((done) => server.onBrowser((command) => commands.push(command) === 2 && done()));
  server.child.send({ type: "go" });
  await received;
  assert.deepEqual(commands, [{ type: "browser-capture", id: 2, session }, { type: "browser-end" }]);
  const echoed = new Promise((done) => server.child.on("message", (m: { type?: string; answer?: unknown }) => m.type === "echo" && done(m.answer)));
  server.sendBrowser({ type: "browser-ended", session });
  assert.deepEqual(await echoed, { type: "browser-ended", session });
  await server.stop();
  assert.doesNotThrow(() => server.sendBrowser({ type: "browser-ended", session }), "a send after the end is dropped");
});
