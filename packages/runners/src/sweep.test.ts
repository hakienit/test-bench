import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { sweepScratch } from "./confined.ts";

// TB-011 (ADR 0012): at a hosted start the server removes `tmp/RUN-*` and `tmp/JOB-*` folders an earlier process kept,
// each only after the launcher's `/idle?run=<id>` answered 200. A stand-in launcher on a socket, a real folder on disk.
const RUN_X = "RUN-20261031T101500Z-0A1B2C3D";
const JOB_X = "JOB-20261031T101500Z-1A2B3C4D";
const RUN_Y = "RUN-20261031T111500Z-0B1C2D3E";
const JOB_Y = "JOB-20261031T111500Z-1B2C3D4E";
const CANARY = "canary-sweep-7e41-do-not-log";
let base: string;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-sweep-"));
});
after(() => rm(base, { recursive: true, force: true }));

interface Launcher {
  socket: string;
  targets: string[];
  /** Status of /healthz and of /idle; a function gets the call number. `hold` delays /healthz until `open()`. */
  health: number | ((call: number) => number);
  idle: number | "never";
  hold: { reached: Promise<void>; open: () => void } | null;
  close: () => Promise<void>;
}

async function launcher(options: { health?: Launcher["health"]; idle?: Launcher["idle"]; hold?: boolean } = {}): Promise<Launcher> {
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\tb-sweep-${randomUUID()}` : join(base, randomUUID() + ".sock");
  let healthCalls = 0;
  let reach!: () => void;
  let open!: () => void;
  const reached = new Promise<void>((done) => (reach = done));
  const opened = new Promise<void>((done) => (open = done));
  const state: Launcher = {
    socket,
    targets: [],
    health: options.health ?? 200,
    idle: options.idle ?? 200,
    hold: options.hold ? { reached, open } : null,
    close: async () => {},
  };
  const server: Server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? "/", "http://runner");
    state.targets.push(request.url ?? "");
    if (pathname === "/healthz") {
      const status = typeof state.health === "function" ? state.health(++healthCalls) : state.health;
      if (!state.hold) return void response.writeHead(status).end("ok");
      reach();
      return void opened.then(() => response.writeHead(status).end("ok"));
    }
    if (pathname === "/idle") {
      if (state.idle === "never") return;
      return void response.writeHead(state.idle).end(state.idle === 200 ? "ok" : '{"error":"removal-failed"}');
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((done) => server.listen(socket, done));
  state.close = async () => {
    open();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  };
  return state;
}

/** A fresh `tmp` folder; `run.env` of each id holds a canary. */
async function scratchRoot(...ids: string[]): Promise<string> {
  const tmp = join(await mkdtemp(join(base, "case-")), "tmp");
  await mkdir(tmp);
  for (const id of ids) {
    await mkdir(join(tmp, id));
    await writeFile(join(tmp, id, "run.env"), `TOKEN=${CANARY}\0`);
  }
  return tmp;
}

const exists = (path: string) => stat(path).then(() => true, () => false);

/** Runs `work` with process.stderr captured (the log is stderr, like `scratch-kept`). */
async function logged<T>(work: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
  const lines: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => (lines.push(String(chunk)), true)) as typeof process.stderr.write;
  try {
    return { value: await work(), lines: lines.join("").split("\n").filter(Boolean) };
  } finally {
    process.stderr.write = write;
  }
}

test("TB-011 AC6, AC26: RUN-X and JOB-X with a run.env are removed once /idle?run=<id> answers 200", async () => {
  const tmp = await scratchRoot(RUN_X, JOB_X);
  const fake = await launcher();
  try {
    const { value } = await logged(() => sweepScratch(fake.socket, tmp));
    assert.deepEqual([...value].sort(), [JOB_X, RUN_X]);
    assert.equal(await exists(join(tmp, RUN_X)), false, "RUN-X is gone, run.env included");
    assert.equal(await exists(join(tmp, JOB_X)), false, "JOB-X is gone, run.env included");
    assert.ok(fake.targets.includes(`/idle?run=${RUN_X}`) && fake.targets.includes(`/idle?run=${JOB_X}`), fake.targets.join(" "));
  } finally {
    await fake.close();
  }
});

test("TB-011 AC13: one log line per swept folder with its id only: no file name, no content", async () => {
  const tmp = await scratchRoot(RUN_X);
  await writeFile(join(tmp, RUN_X, "secret-SAMPLE_KEY_FILE"), CANARY);
  const fake = await launcher();
  try {
    const { lines } = await logged(() => sweepScratch(fake.socket, tmp));
    assert.deepEqual(lines.filter((line) => line.includes(RUN_X)), ["runner: scratch-swept " + RUN_X]);
    assert.ok(!lines.some((line) => line.includes("run.env") || line.includes("secret-SAMPLE_KEY_FILE") || line.includes(CANARY)), lines.join("\n"));
    assert.equal(lines.length, 1, "nothing else is logged on success: " + lines.join("\n"));
  } finally {
    await fake.close();
  }
});

test("TB-011 AC7: a folder holding a mode-000 directory is removed", { skip: process.platform === "win32" }, async () => {
  const tmp = await scratchRoot(RUN_X, JOB_X);
  for (const id of [RUN_X, JOB_X]) {
    await mkdir(join(tmp, id, "a", "b"), { recursive: true });
    await writeFile(join(tmp, id, "a", "b", "f"), "x");
    await chmod(join(tmp, id, "a"), 0);
  }
  const fake = await launcher();
  try {
    await logged(() => sweepScratch(fake.socket, tmp));
    assert.equal(await exists(join(tmp, RUN_X)), false);
    assert.equal(await exists(join(tmp, JOB_X)), false);
  } finally {
    await fake.close();
  }
});

test("TB-011 AC8: a link inside a folder to a folder outside tmp is removed, the target and its files are untouched", async () => {
  const tmp = await scratchRoot(RUN_X, JOB_X);
  const outside = await mkdtemp(join(base, "outside-"));
  await writeFile(join(outside, "keep.txt"), "keep");
  await chmod(outside, 0o755).catch(() => {});
  const kind = process.platform === "win32" ? "junction" : "dir";
  await symlink(outside, join(tmp, RUN_X, "link"), kind);
  await symlink(outside, join(tmp, JOB_X, "link"), kind);
  // A mode-000 target would show a followed link: unlockTree would chmod it.
  if (process.platform !== "win32") await chmod(outside, 0);
  const fake = await launcher();
  try {
    await logged(() => sweepScratch(fake.socket, tmp));
    assert.equal(await exists(join(tmp, RUN_X)), false);
    assert.equal(await exists(join(tmp, JOB_X)), false);
    if (process.platform !== "win32") assert.equal((await stat(outside)).mode & 0o777, 0, "the target's mode was not changed");
    if (process.platform !== "win32") await chmod(outside, 0o755);
    assert.equal(await readFile(join(outside, "keep.txt"), "utf8"), "keep", "the target's file is untouched");
  } finally {
    if (process.platform !== "win32") await chmod(outside, 0o755).catch(() => {});
    await fake.close();
  }
});

test("TB-011 AC8: a RUN-* name that is itself a link to a folder outside tmp never touches the target", async () => {
  const tmp = await scratchRoot();
  const outside = await mkdtemp(join(base, "outside-"));
  await writeFile(join(outside, "keep.txt"), "keep");
  await symlink(outside, join(tmp, RUN_X), process.platform === "win32" ? "junction" : "dir");
  const fake = await launcher();
  try {
    await logged(() => sweepScratch(fake.socket, tmp));
    assert.equal(await readFile(join(outside, "keep.txt"), "utf8"), "keep", "the target's file is untouched");
  } finally {
    await fake.close();
  }
});

test("TB-011 AC8: tmp itself a link to a folder holding RUN-* and JOB-*: nothing is swept or removed, the launcher is not called", async (t) => {
  const real = await scratchRoot(RUN_X, JOB_X);
  const linked = join(await mkdtemp(join(base, "link-")), "tmp");
  try {
    await symlink(real, linked, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    return void t.skip("no right to make a link here: " + (error as NodeJS.ErrnoException).code);
  }
  const fake = await launcher();
  try {
    const { value, lines } = await logged(() => sweepScratch(fake.socket, linked));
    assert.deepEqual(value, []);
    for (const id of [RUN_X, JOB_X]) assert.equal(await readFile(join(real, id, "run.env"), "utf8"), `TOKEN=${CANARY}\0`, id + " stays");
    assert.deepEqual(fake.targets, [], "not even /healthz was asked");
    assert.ok(!lines.some((line) => line.includes("scratch-swept")), lines.join("\n"));
  } finally {
    await fake.close();
  }
});

test("TB-011 AC9, AC27: folders created after the sweep began (RUN-Y, JOB-Y) stay with their run.env", async () => {
  const tmp = await scratchRoot(RUN_X);
  const fake = await launcher({ hold: true });
  try {
    const { value } = await logged(async () => {
      const sweep = sweepScratch(fake.socket, tmp);
      // A run or job started now is not in the list: the server is already accepting requests.
      await fake.hold!.reached;
      for (const id of [RUN_Y, JOB_Y]) {
        await mkdir(join(tmp, id));
        await writeFile(join(tmp, id, "run.env"), `TOKEN=${CANARY}\0`);
      }
      fake.hold!.open();
      return sweep;
    });
    assert.deepEqual(value, [RUN_X]);
    assert.equal(await exists(join(tmp, RUN_X)), false);
    for (const id of [RUN_Y, JOB_Y]) {
      assert.equal(await readFile(join(tmp, id, "run.env"), "utf8"), `TOKEN=${CANARY}\0`, id + " stays");
      assert.ok(!fake.targets.includes(`/idle?run=${id}`), "the launcher was not asked about " + id);
    }
  } finally {
    await fake.close();
  }
});

test("TB-011 AC10: no launcher at all: nothing is removed and sweep-skipped is logged", async () => {
  const tmp = await scratchRoot(RUN_X, JOB_X);
  const nobody = process.platform === "win32" ? `\\\\.\\pipe\\tb-sweep-none-${randomUUID()}` : join(base, "nobody.sock");
  const { value, lines } = await logged(() => sweepScratch(nobody, tmp, { readyWithinMs: 300 }));
  assert.deepEqual(value, []);
  assert.ok(await exists(join(tmp, RUN_X, "run.env")) && (await exists(join(tmp, JOB_X, "run.env"))));
  assert.ok(lines.includes("runner: sweep-skipped"), lines.join("\n"));
});

test("TB-011 AC10: a launcher that is never healthy: nothing is removed, /idle is never asked", async () => {
  const tmp = await scratchRoot(RUN_X);
  const fake = await launcher({ health: 503 });
  try {
    const { value, lines } = await logged(() => sweepScratch(fake.socket, tmp, { readyWithinMs: 300 }));
    assert.deepEqual(value, []);
    assert.ok(await exists(join(tmp, RUN_X, "run.env")));
    assert.ok(!fake.targets.some((target) => target.startsWith("/idle")), fake.targets.join(" "));
    assert.ok(lines.includes("runner: sweep-skipped"), lines.join("\n"));
  } finally {
    await fake.close();
  }
});

test("TB-011 AC10: /idle answers 503: nothing is removed, the sweep stops at the first refusal", async () => {
  const tmp = await scratchRoot(RUN_X, JOB_X);
  const fake = await launcher({ idle: 503 });
  try {
    const { value, lines } = await logged(() => sweepScratch(fake.socket, tmp));
    assert.deepEqual(value, []);
    assert.ok(await exists(join(tmp, RUN_X, "run.env")) && (await exists(join(tmp, JOB_X, "run.env"))));
    assert.equal(fake.targets.filter((target) => target.startsWith("/idle")).length, 1, "stopped at the first refusal: " + fake.targets.join(" "));
    assert.ok(lines.includes("runner: sweep-skipped"), lines.join("\n"));
  } finally {
    await fake.close();
  }
});

test("TB-011 AC10: /idle never answers: after idleTimeoutMs nothing is removed", async () => {
  const tmp = await scratchRoot(RUN_X);
  const fake = await launcher({ idle: "never" });
  try {
    const { value, lines } = await logged(() => sweepScratch(fake.socket, tmp, { idleTimeoutMs: 300 }));
    assert.deepEqual(value, []);
    assert.ok(await exists(join(tmp, RUN_X, "run.env")));
    assert.ok(lines.includes("runner: sweep-skipped"), lines.join("\n"));
  } finally {
    await fake.close();
  }
});

test("TB-011 AC11: entries not named RUN-* or JOB-* stay, and the launcher is not asked about them", async () => {
  const tmp = await scratchRoot(RUN_X);
  const others = ["revert-1.patch", "print-tmp-1", "RUN-bad", "run-20261031T000000Z-FFFFFFFF",RUN_X + ".bak", "JOB-20261031T101500Z-1A2B3C4"];
  for (const name of others) {
    if (name.includes(".")) await writeFile(join(tmp, name), "keep");
    else {
      await mkdir(join(tmp, name));
      await writeFile(join(tmp, name, "f"), "keep");
    }
  }
  const fake = await launcher();
  try {
    const { value } = await logged(() => sweepScratch(fake.socket, tmp));
    assert.deepEqual(value, [RUN_X], "the sweep did run");
    for (const name of others) assert.ok(await exists(join(tmp, name)), name + " stays");
    assert.deepEqual(fake.targets.filter((target) => target.startsWith("/idle")), [`/idle?run=${RUN_X}`]);
  } finally {
    await fake.close();
  }
});

test("TB-011 AC6: nothing to sweep (empty or missing tmp): no launcher call at all", async () => {
  const fake = await launcher();
  try {
    const empty = await scratchRoot();
    assert.deepEqual((await logged(() => sweepScratch(fake.socket, empty))).value, []);
    assert.deepEqual((await logged(() => sweepScratch(fake.socket, join(empty, "missing")))).value, []);
    assert.deepEqual(fake.targets, []);
  } finally {
    await fake.close();
  }
});

test("TB-011 AC6: a launcher that becomes healthy within readyWithinMs: the sweep waits for it, then removes", async () => {
  const tmp = await scratchRoot(RUN_X);
  // `app` may start before `runner`: the first /healthz fails, the next one answers.
  const fake = await launcher({ health: (call) => (call === 1 ? 503 : 200) });
  try {
    const { value } = await logged(() => sweepScratch(fake.socket, tmp, { readyWithinMs: 10_000 }));
    assert.deepEqual(value, [RUN_X]);
    assert.equal(await exists(join(tmp, RUN_X)), false);
  } finally {
    await fake.close();
  }
});
