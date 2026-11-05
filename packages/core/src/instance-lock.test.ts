import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { DataDirError, lockDataDir, prepareDataDir } from "./index.ts";

// ADR 0017: one local server per data directory, and the OS frees the lock however its holder ends.
// The holders are child processes: a lock held by this process would keep the file open and the folder undeletable on Windows.

const CORE = new URL("./index.ts", import.meta.url).href;
let base = "";
let dir = "";

/** Starts a process that tries the lock and prints `locked` or `busy:<message>`; `exit` makes it end on its own. */
function holder(exit = false): { child: ChildProcess; said: Promise<string> } {
  const script = `import { lockDataDir } from ${JSON.stringify(CORE)};
try { lockDataDir(${JSON.stringify(dir)}); console.log("locked"); } catch (error) { console.log("busy:" + error.constructor.name + ":" + error.message); process.exit(0); }
${exit ? "process.exit(0);" : "setInterval(() => {}, 1000);"}`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  const said = new Promise<string>((done) => {
    let out = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      out += chunk;
      if (out.includes("\n")) done(out.trim());
    });
    child.once("exit", () => done(out.trim()));
  });
  return { child, said };
}

async function end(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const ended = once(child, "exit");
  child.kill("SIGKILL");
  await ended;
}

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-lock-"));
  dir = await prepareDataDir(join(base, "data"));
});

after(async () => {
  await rm(base, { recursive: true, force: true });
});

test("a second process on the same data directory gets a DataDirError naming it", async () => {
  const first = holder();
  try {
    assert.equal(await first.said, "locked");
    assert.throws(
      () => lockDataDir(dir),
      (error: unknown) => error instanceof DataDirError && error.message === "Another Test Bench is using this data directory: " + dir + ". Close it, then start again.",
    );
    const second = holder();
    assert.match(await second.said, /^busy:DataDirError:Another Test Bench is using this data directory: /);
  } finally {
    await end(first.child);
  }
});

test("the lock is free again after its holder exits, and after it is killed", async () => {
  const exiting = holder(true);
  assert.equal(await exiting.said, "locked");
  if (exiting.child.exitCode === null) await once(exiting.child, "exit");

  const killed = holder();
  assert.equal(await killed.said, "locked", "a holder that exited normally left no lock behind");
  await end(killed.child);

  const next = holder();
  try {
    assert.equal(await next.said, "locked", "a killed holder left no lock behind");
  } finally {
    await end(next.child);
  }
});
