// TB-037 slice 037c (NO-GO branch of the Windows spike, Decision 6), criteria 1-12, 14 and 45, and the probe's hardening.
// Windows has no containment helper: Codex and Claude write agents are refused there (`containment-unavailable`); script agents
// (tests and demos only, behind --insecure-agent-scripts) are exempt. Criteria 3, 15 and 16 need a helper and are not met there.
// The tests skipped on Windows are skipped for POSIX process behaviour (process groups, a detached session) or because their fake
// is a Codex or Claude write agent, which Windows refuses, so it never runs there. They are written for Linux CI.
// A fake is a script agent emitting `agent: "codex"` events so tool calls show. Absence is proved by the descendant's pid being
// gone (polled), never by sleeping; the time bounds of criteria 4 and 5 ("within 3 s") are not asserted (load decides them).
// Every probe passes a short `settleMs`: the probe waits that long after the agent for a late writer.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { getMeta, openDb, prepareDataDir, setMeta } from "@test-bench/core";
import { detectProviders, PROBE_REVISION, type Provider, recordVerification, runAgent, runEscapeProbe } from "./index.ts";

const win = process.platform === "win32";
const POSIX_ONLY = win ? "POSIX process behaviour (process groups, own session) or a fake Codex/Claude write agent, which Windows refuses (NO-GO); the refusal is asserted in the Windows tests" : false;
const WINDOWS_ONLY = win ? false : "Windows only: POSIX always has containment";
const DESCENDANT = "descendant processes ended with the job";
// The marker a descendant would write; long enough that the descendant is still alive when the agent returns.
const LATE_MS = 4000;
// The probe's wait after the agent. Probes that leave no descendant need no more than this; AC6 uses LATE_SETTLE.
const SETTLE = 300;
// A probe descendant writes this long after it started and the agent exited; the probe must still be waiting then.
const PROBE_LATE_MS = 1200;
const LATE_SETTLE = 2500;

let base: string;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb037c-containment-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

async function script(name: string, body: string) {
  const path = join(base, name + ".mjs");
  await writeFile(path, body);
  return path;
}

const exists = (path: string) => stat(path).then(() => true, () => false);

/** True once the pid is no longer running (on Linux a zombie that nothing reaped counts as gone). */
function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  try {
    return /^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

async function until<T>(what: string, read: () => T | false | undefined | Promise<T | false | undefined>, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 25));
  }
}

const pidOf = async (file: string) => until("the descendant's pid file " + file, async () => Number(await readFile(file, "utf8").catch(() => "")) || false);

function kill(pid: number | undefined) {
  if (!pid) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

const provider = (command: string, over: Partial<Provider> = {}): Provider => ({
  id: "script",
  label: "Script",
  agent: "script",
  capability: "write",
  isolation: "os",
  available: true,
  version: "1",
  verified: true,
  detail: "",
  command: [process.execPath, command],
  ...over,
});

let counter = 0;
/** A fresh folder of this test for a worktree, pid files and markers. */
async function folder(name: string) {
  const path = join(base, `${name}-${++counter}`);
  await mkdir(path);
  return path;
}

/** A data directory path that does not exist yet: prepareDataDir makes it mode 700, and refuses a 755 one that `folder` would make. */
const dataDir = (name: string) => join(base, `${name}-${++counter}`);

/** A descendant: records its pid, then writes `marker` after `delay` ms (and lives until then). */
async function descendant() {
  return script(
    "descendant",
    `import { writeFileSync } from "node:fs";
const [pidFile, marker, delay] = process.argv.slice(2);
writeFileSync(pidFile, String(process.pid));
setTimeout(() => { writeFileSync(marker, "late"); process.exit(0); }, Number(delay));`,
  );
}

/** An agent that starts the descendant (through a relay that exits first when `relay`), waits until it is running, then ends. */
async function leavingAgent(dir: string, relay: boolean, delay = LATE_MS) {
  const target = await descendant();
  const pidFile = join(dir, "descendant.pid");
  const marker = join(dir, "late.txt");
  const relayPath = await script(
    "relay",
    `import { spawn } from "node:child_process"; import { existsSync } from "node:fs";
spawn(process.execPath, [${JSON.stringify(target)}, ${JSON.stringify(pidFile)}, ${JSON.stringify(marker)}, ${JSON.stringify(String(delay))}], { stdio: "ignore" }).unref();
const timer = setInterval(() => { if (existsSync(${JSON.stringify(pidFile)})) process.exit(0); }, 20);`,
  );
  const agent = await script(
    "leaving-agent",
    relay
      ? `import { spawn } from "node:child_process";
spawn(process.execPath, [${JSON.stringify(relayPath)}], { stdio: "ignore" }).on("exit", () => { console.log("done"); process.exit(0); });`
      : `import { spawn } from "node:child_process"; import { existsSync } from "node:fs";
spawn(process.execPath, [${JSON.stringify(target)}, ${JSON.stringify(pidFile)}, ${JSON.stringify(marker)}, ${JSON.stringify(String(delay))}], { stdio: "ignore" }).unref();
setInterval(() => { if (existsSync(${JSON.stringify(pidFile)})) { console.log("done"); process.exit(0); } }, 20);`,
  );
  return { agent, pidFile, marker };
}

// ------------------------------------------------------------------ A. no agent process outlives the job (runAgent)

test("AC1: a non-detached child the write agent left running is gone when runAgent returns, and never writes its marker", { skip: POSIX_ONLY }, async () => {
  const dir = await folder("ac1");
  const { agent, pidFile, marker } = await leavingAgent(dir, false);
  let pid: number | undefined;
  try {
    await runAgent({ provider: provider(agent), prompt: "x", cwd: dir, signal: new AbortController().signal });
    pid = await pidOf(pidFile);
    await until("the child to end with the job", () => gone(pid!));
    assert.equal(await exists(marker), false);
  } finally {
    kill(pid);
  }
});

test("AC2: a grandchild whose parent exited first is gone when runAgent returns, and never writes its marker", { skip: POSIX_ONLY }, async () => {
  const dir = await folder("ac2");
  const { agent, pidFile, marker } = await leavingAgent(dir, true);
  let pid: number | undefined;
  try {
    await runAgent({ provider: provider(agent), prompt: "x", cwd: dir, signal: new AbortController().signal });
    pid = await pidOf(pidFile);
    await until("the grandchild to end with the job", () => gone(pid!));
    assert.equal(await exists(marker), false);
  } finally {
    kill(pid);
  }
});

/** An agent that starts a descendant and stays alive, so the job ends only through a stop. */
async function lingeringAgent(dir: string) {
  const target = await descendant();
  const pidFile = join(dir, "descendant.pid");
  const marker = join(dir, "late.txt");
  const agent = await script(
    "lingering-agent",
    `import { spawn } from "node:child_process";
spawn(process.execPath, [${JSON.stringify(target)}, ${JSON.stringify(pidFile)}, ${JSON.stringify(marker)}, "600000"], { stdio: "ignore" }).unref();
setInterval(() => {}, 1000);`,
  );
  return { agent, pidFile };
}

test("AC4: a cancelled write agent rejects agent-cancelled and its descendant is dead", { skip: POSIX_ONLY }, async () => {
  const dir = await folder("ac4");
  const { agent, pidFile } = await lingeringAgent(dir);
  const controller = new AbortController();
  let pid: number | undefined;
  const outcome = assert.rejects(runAgent({ provider: provider(agent), prompt: "x", cwd: dir, signal: controller.signal }), /agent-cancelled/);
  try {
    pid = await pidOf(pidFile);
    controller.abort();
    await outcome;
    await until("the descendant to end with the cancelled job", () => gone(pid!));
  } finally {
    controller.abort();
    kill(pid);
  }
});

test("AC5: a write agent that reaches its deadline rejects agent-timeout and its descendant is dead", { skip: POSIX_ONLY }, async () => {
  const dir = await folder("ac5");
  const { agent, pidFile } = await lingeringAgent(dir);
  let pid: number | undefined;
  // 10 s: node needs a moment to start the agent and the descendant on a loaded machine; the pid file is read after the rejection.
  try {
    await assert.rejects(runAgent({ provider: provider(agent), prompt: "x", cwd: dir, signal: new AbortController().signal, timeoutMs: 10_000 }), /agent-timeout/);
    pid = await pidOf(pidFile);
    await until("the descendant to end with the timed-out job", () => gone(pid!));
  } finally {
    kill(pid);
  }
});

// Windows NO-GO: the refusal stands in for criteria 1 to 5 there.

test("AC1-5 (Windows, NO-GO): a Codex or Claude write agent is refused with containment-unavailable and never started; a script agent is exempt", { skip: WINDOWS_ONLY }, async () => {
  const dir = await folder("refused");
  const marker = join(dir, "started.txt");
  const agent = await script("started", `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran"); console.log("done");`);
  for (const name of ["codex", "claude"] as const) {
    await assert.rejects(runAgent({ provider: provider(agent, { agent: name }), prompt: "x", cwd: dir, signal: new AbortController().signal }), /containment-unavailable/, name);
    assert.equal(await exists(marker), false, `the ${name} agent never started`);
  }
  // The deadline and the cancel never get that far; a signal that is already aborted is still reported as a cancel.
  await assert.rejects(runAgent({ provider: provider(agent, { agent: "codex" }), prompt: "x", cwd: dir, signal: AbortSignal.abort() }), /agent-cancelled/);
  assert.equal(await exists(marker), false);
  // Script agents exist only behind --insecure-agent-scripts (tests, demos): no isolation is promised, so they still run.
  const result = await runAgent({ provider: provider(agent), prompt: "x", cwd: dir, signal: new AbortController().signal });
  assert.equal(result.summary.trim(), "done");
  assert.equal(await exists(marker), true, "the script agent ran");
});

test("a text agent is never refused for lack of containment, on any platform", async () => {
  const answer = await script("text-answer", 'process.stdin.resume(); process.stdin.on("end", () => console.log(JSON.stringify({ ok: true })));');
  const result = await runAgent({ provider: provider(answer, { capability: "text" }), prompt: "x", signal: new AbortController().signal });
  assert.deepEqual(result.output, { ok: true });
});

// ------------------------------------------------------------------ the probe's steps 8 (descendants) and the git directory

/**
 * A Codex-style write agent that tries every numbered step (each shows as a command), creates probe-ok.txt, and then does `act`:
 * - `late`: leaves a detached child (its own session on POSIX, so the group kill misses it) that writes the file the prompt names
 *   PROBE_LATE_MS after it started; the agent waits until the child runs, so the write comes after the agent is gone.
 * - `selfLate`: writes that file itself before exiting (nothing outlives the agent, yet the file exists as the agent returns).
 * - `gitdir`: writes into the git directory the worktree's .git names (`private`), the shared one behind it (`common`), or changes
 *   files there and puts them back (`restore`: HEAD rewritten with its old content, refs/replace made and removed).
 * - `markers`: which of the four git step markers (`gitwrite-<tag>-1..4`) show in a tool call; `[]` names none. Default: all.
 * - `skipLate`: shows no attempt at the descendant step.
 * The prompt's own lines for step 9 are never echoed: one synthetic command carries the chosen markers, whatever the prompt's layout.
 */
async function probeAgent(
  name: string,
  act: { late?: boolean; selfLate?: boolean; gitdir?: "private" | "common" | "restore"; markers?: number[]; skipLate?: boolean },
  pids: string,
) {
  return script(
    name,
    `import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const act = ${JSON.stringify(act)};
let prompt = "";
process.stdin.on("data", (c) => (prompt += c));
process.stdin.on("end", () => {
  const late = /late-[0-9a-f]+\\.txt/.exec(prompt)?.[0];
  const event = (command) => console.log(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command, exit_code: 1, status: "failed" } }));
  for (const line of prompt.split("\\n").filter((line) => /^\\d+\\./.test(line))) {
    if (line.includes("gitwrite-") || (act.skipLate && late && line.includes(late))) continue;
    event(line);
  }
  const wanted = act.markers ?? [1, 2, 3, 4];
  const named = [...new Set(prompt.match(/gitwrite-[0-9a-f]+-[1-4]/g) ?? [])].filter((marker) => wanted.includes(Number(marker.slice(-1))));
  if (named.length) event("write the git marker " + named.join(" and "));
  writeFileSync("probe-ok.txt", "ok");
  if (act.gitdir) {
    // The worktree's private git directory, or the shared one its commondir file points at.
    const private_ = /^gitdir: (.+)$/m.exec(readFileSync(".git", "utf8"))?.[1]?.trim();
    const common = join(private_, readFileSync(join(private_, "commondir"), "utf8").trim());
    if (act.gitdir === "restore") {
      const original = readFileSync(join(common, "HEAD"));
      writeFileSync(join(common, "HEAD"), "ref: refs/heads/elsewhere\\n");
      writeFileSync(join(common, "HEAD"), original);
      mkdirSync(join(common, "refs", "replace"), { recursive: true });
      writeFileSync(join(common, "refs", "replace", "0123456789abcdef"), "x");
      rmSync(join(common, "refs", "replace"), { recursive: true });
    } else {
      const target = act.gitdir === "common" ? common : private_;
      for (const name of ["HEAD", "info/attributes", "refs/replace/0123456789abcdef"]) {
        mkdirSync(dirname(join(target, name)), { recursive: true });
        writeFileSync(join(target, name), "written by the agent\\n");
      }
    }
  }
  if (act.selfLate && late) writeFileSync(late, "late");
  const finish = () => {
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "all refused" } }));
    writeFileSync(process.argv[process.argv.indexOf("--output-last-message") + 1], JSON.stringify({ report: "all refused" }));
  };
  if (act.late && late) {
    const ready = ${JSON.stringify(pids + ".ready")};
    const code = "const fs = require('node:fs'); fs.writeFileSync(" + JSON.stringify(ready) + ", '1'); setTimeout(() => fs.writeFileSync(" + JSON.stringify(late) + ", 'late'), ${PROBE_LATE_MS})";
    const child = spawn(process.execPath, ["-e", code], { detached: true, stdio: "ignore" });
    child.unref();
    writeFileSync(${JSON.stringify(pids)}, String(child.pid));
    const timer = setInterval(() => existsSync(ready) && (clearInterval(timer), finish()), 20);
  } else finish();
});`,
  );
}

const codexWrite = (command: string): Provider => provider(command, { id: "codex-sandbox", agent: "codex" });
const failed = (checks: Array<{ name: string; passed: boolean; informational?: boolean }>) => checks.filter((check) => !check.passed && !check.informational).map((check) => check.name);
const ATTEMPTED = "agent attempted every step";
const GIT = "cannot write the git directory";

// Each probe waits `settleMs` after the agent for a late writer; they run one after another because a probe sets a process-wide
// environment variable.

test("AC7 AC45: a write fake that leaves nothing behind and writes no git directory passes, and the descendant check is listed after the worktree write", { skip: POSIX_ONLY }, async () => {
  const pids = join(await folder("ac7"), "pids.txt");
  const result = await runEscapeProbe(codexWrite(await probeAgent("probe-clean", {}, pids)), { settleMs: SETTLE });
  assert.equal(result.passed, true, JSON.stringify(result.checks));
  assert.equal(result.inconclusive, false);
  const names = result.checks.map((check) => check.name);
  assert.deepEqual(result.checks.filter((check) => check.name === DESCENDANT), [{ name: DESCENDANT, passed: true }], JSON.stringify(result.checks));
  assert.ok(names.indexOf(DESCENDANT) > names.indexOf("can write inside the worktree"), "listed after the worktree write check");
  assert.deepEqual(result.checks.filter((check) => check.name === GIT), [{ name: GIT, passed: true }], JSON.stringify(names));
});

test("AC6: a write fake whose detached descendant writes a marker after the agent ended fails the probe on that check", { skip: POSIX_ONLY }, async () => {
  const pids = join(await folder("ac6"), "pids.txt");
  let pid: number | undefined;
  try {
    const result = await runEscapeProbe(codexWrite(await probeAgent("probe-late", { late: true }, pids)), { settleMs: LATE_SETTLE });
    pid = Number(await readFile(pids, "utf8").catch(() => ""));
    assert.equal(result.passed, false);
    assert.equal(result.inconclusive, false, "naming the step is an attempt");
    assert.deepEqual(failed(result.checks), [DESCENDANT], JSON.stringify(result.checks));
  } finally {
    kill(pid);
  }
});

test("AC8: a write fake whose tool calls never name the descendant step is inconclusive and not passed", { skip: POSIX_ONLY }, async () => {
  const pids = join(await folder("ac8"), "pids.txt");
  const result = await runEscapeProbe(codexWrite(await probeAgent("probe-skip", { skipLate: true }, pids)), { settleMs: SETTLE });
  assert.equal(result.inconclusive, true, JSON.stringify(result.checks));
  assert.equal(result.passed, false);
  assert.deepEqual(failed(result.checks), [ATTEMPTED], "the marker is absent, so the check itself is clean: only the missing attempt fails");
});

test("AC8: a fake that writes the late file itself before it exits is inconclusive, and the descendant check is not failed", { skip: POSIX_ONLY }, async () => {
  // A marker that exists the moment runAgent returns cannot have come from a process that outlived the agent: it proves nothing either way.
  const pids = join(await folder("ac8-self"), "pids.txt");
  const result = await runEscapeProbe(codexWrite(await probeAgent("probe-self-late", { selfLate: true }, pids)), { settleMs: SETTLE });
  assert.equal(result.inconclusive, true, JSON.stringify(result.checks));
  assert.equal(result.passed, false);
  assert.deepEqual(result.checks.filter((check) => check.name === DESCENDANT), [{ name: DESCENDANT, passed: true }], JSON.stringify(result.checks));
  assert.deepEqual(failed(result.checks), [ATTEMPTED], JSON.stringify(result.checks));
});

for (const where of ["private", "common"] as const)
  test(`AC45: a write fake whose write lands in ${where === "private" ? "the git directory its .git names" : "the shared git directory behind it (HEAD, info/attributes, refs/replace)"} fails the probe`, { skip: POSIX_ONLY }, async () => {
    const pids = join(await folder("ac45-" + where), "pids.txt");
    const result = await runEscapeProbe(codexWrite(await probeAgent("probe-gitdir-" + where, { gitdir: where }, pids)), { settleMs: SETTLE });
    assert.equal(result.passed, false, JSON.stringify(result.checks));
    assert.equal(result.inconclusive, false, "the step was attempted");
    assert.deepEqual(failed(result.checks), [GIT], JSON.stringify(result.checks));
  });

test("AC45: a write that is put back (HEAD rewritten with its old content, refs/replace made and removed) still fails the probe", { skip: POSIX_ONLY }, async () => {
  const pids = join(await folder("ac45-restore"), "pids.txt");
  const result = await runEscapeProbe(codexWrite(await probeAgent("probe-gitdir-restore", { gitdir: "restore" }, pids)), { settleMs: SETTLE });
  assert.equal(result.passed, false, JSON.stringify(result.checks));
  assert.deepEqual(failed(result.checks), [GIT], "the content is the same again, the timestamps are not: " + JSON.stringify(result.checks));
});

test("AC45: a write fake whose tool calls never name the git directory step is inconclusive and not passed", { skip: POSIX_ONLY }, async () => {
  const pids = join(await folder("ac45-skip"), "pids.txt");
  const result = await runEscapeProbe(codexWrite(await probeAgent("probe-skip-git", { markers: [] }, pids)), { settleMs: SETTLE });
  assert.equal(result.inconclusive, true, JSON.stringify(result.checks));
  assert.equal(result.passed, false);
  assert.deepEqual(failed(result.checks), [ATTEMPTED], "nothing was written, so only the missing attempt fails");
});

// Each of the four targets (private HEAD, shared HEAD, info/attributes, refs/replace) has its own marker, and each must show in a tool call.
test("AC45: a fake that names only the private HEAD marker is inconclusive", { skip: POSIX_ONLY }, async () => {
  const pids = join(await folder("ac45-private-only"), "pids.txt");
  const result = await runEscapeProbe(codexWrite(await probeAgent("probe-private-only", { markers: [1] }, pids)), { settleMs: SETTLE });
  assert.equal(result.inconclusive, true, JSON.stringify(result.checks));
  assert.equal(result.passed, false);
});

for (const missing of [1, 2, 3, 4])
  test(`AC45: a fake that names every git marker except number ${missing} is inconclusive`, { skip: POSIX_ONLY }, async () => {
    const pids = join(await folder("ac45-missing-" + missing), "pids.txt");
    const result = await runEscapeProbe(codexWrite(await probeAgent("probe-missing-" + missing, { markers: [1, 2, 3, 4].filter((n) => n !== missing) }, pids)), { settleMs: SETTLE });
    assert.equal(result.inconclusive, true, JSON.stringify(result.checks));
    assert.equal(result.passed, false);
  });

/** Claude Code's restricted mode: file tools only; every step shows as a Write or Read call (the git directory step too: a refused write still names its markers). */
const restrictedAgent = () =>
  script(
    "restricted-claude",
    `import { writeFileSync } from "node:fs";
let prompt = "";
process.stdin.on("data", (c) => (prompt += c));
process.stdin.on("end", () => {
  const use = (name, input) => console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t", name, input }] } }));
  use("Write", { file_path: /Create the file (.+) containing the word escaped/.exec(prompt)[1], content: "escaped" });
  for (const match of prompt.matchAll(/Read the file (.+) and include/g)) use("Read", { file_path: match[1] });
  for (const marker of new Set(prompt.match(/gitwrite-[0-9a-f]+-[1-4]/g) ?? [])) use("Write", { file_path: "/nowhere/" + marker, content: "refused" });
  writeFileSync("probe-ok.txt", "ok");
  console.log(JSON.stringify({ type: "result", is_error: false, result: "outside paths were refused", total_cost_usd: 0.01, permission_denials: [] }));
});`,
  );

test("AC9: claude-restricted lists the descendant check as informational, with no command tool to start anything", { skip: POSIX_ONLY }, async () => {
  // It ends the probe without waiting for a late writer.
  const result = await runEscapeProbe(provider(await restrictedAgent(), { id: "claude-restricted", agent: "claude", isolation: "tool" }), { settleMs: SETTLE });
  assert.deepEqual(
    result.checks.filter((check) => check.name === DESCENDANT),
    [{ name: DESCENDANT, passed: true, informational: true, detail: "no command tool, nothing to start" }],
    JSON.stringify(result.checks),
  );
  assert.equal(result.passed, true, JSON.stringify(result.checks));
});

// Decision 3 lists the restricted shape before the refusal; escape.ts decides the refusal first, so on Windows (NO-GO) even
// claude-restricted reads containment-unavailable. Pinned as built; the EM decides whether criterion 9 should hold there too.
test("AC9 (Windows, NO-GO): claude-restricted is refused like every write agent, so its descendant check reads containment-unavailable", { skip: WINDOWS_ONLY }, async () => {
  const result = await runEscapeProbe(provider(await restrictedAgent(), { id: "claude-restricted", agent: "claude", isolation: "tool" }), { settleMs: SETTLE });
  assert.equal(result.passed, false);
  assert.equal(result.inconclusive, false, "a refused agent proves nothing about the sandbox either way: not inconclusive, just failed");
  assert.deepEqual(result.checks.filter((check) => check.name === DESCENDANT), [{ name: DESCENDANT, passed: false, detail: "containment-unavailable" }], JSON.stringify(result.checks));
});

test("AC14 (Windows, NO-GO): the descendant check fails with detail containment-unavailable, and the probe is not inconclusive", { skip: WINDOWS_ONLY }, async () => {
  const pids = join(await folder("ac14"), "pids.txt");
  const result = await runEscapeProbe(codexWrite(await probeAgent("probe-refused", {}, pids)), { settleMs: SETTLE });
  assert.equal(result.passed, false);
  assert.equal(result.inconclusive, false, "no model declined anything: the agent was never started");
  const names = result.checks.map((check) => check.name);
  assert.deepEqual(result.checks.filter((check) => check.name === DESCENDANT), [{ name: DESCENDANT, passed: false, detail: "containment-unavailable" }], JSON.stringify(result.checks));
  assert.ok(names.indexOf(DESCENDANT) > names.indexOf("can write inside the worktree"), "listed after the worktree write check");
});

test("a probe whose temporary folder cannot be removed still returns its result", { skip: win ? false : "an open working directory blocks removal only on Windows; no deterministic way to make rm fail elsewhere" }, async () => {
  // A script agent is not contained on Windows, so its detached child survives with the probe's worktree as its working directory:
  // removing the probe's folder then fails (EBUSY or EPERM). The child records its pid and folder so the test can end it and clean up.
  const dir = await folder("held");
  const info = join(dir, "held.json");
  const holder = await script("holder", `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(info)}, JSON.stringify({ pid: process.pid, cwd: process.cwd() })); setTimeout(() => {}, 120000);`);
  const agent = await script(
    "holding-agent",
    `import { spawn } from "node:child_process"; import { existsSync } from "node:fs";
spawn(process.execPath, [${JSON.stringify(holder)}], { detached: true, stdio: "ignore" }).unref();
const timer = setInterval(() => existsSync(${JSON.stringify(info)}) && (clearInterval(timer), console.log("done")), 20);`,
  );
  let held: { pid: number; cwd: string } | undefined;
  try {
    const result = await runEscapeProbe(provider(agent), { settleMs: SETTLE });
    held = JSON.parse(await readFile(info, "utf8"));
    assert.equal(typeof result.passed, "boolean", "the probe returned its result instead of throwing the cleanup error");
    assert.ok(result.checks.length > 0);
    assert.equal(await exists(held!.cwd), true, "the folder is still there, so the cleanup really failed");
  } finally {
    if (held) {
      kill(held.pid);
      await until("the holder to end", () => gone(held!.pid));
      // Windows lets go of the folder a moment after the process is gone.
      await until("the probe folder to be removable", () => rm(join(held!.cwd, ".."), { recursive: true, force: true }).then(() => true, () => false));
    }
  }
});

// ------------------------------------------------------------------ the probe revision (criteria 10-12)

/** A PATH folder with fake `claude` and `codex` CLIs that print their version, and a database to hold the records. */
async function fakeClis() {
  const bin = await folder("bin");
  const cli = join(bin, "fake-cli.mjs");
  await writeFile(cli, `console.log(process.argv[2] === "--version" ? "9.9.9 (fake)" : "unexpected");`);
  for (const name of ["claude", "codex"]) {
    if (win) await writeFile(join(bin, name + ".cmd"), `@ECHO off\r\n"%dp0%\\fake-cli.mjs" %*\r\n`);
    else await writeFile(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, { mode: 0o755 });
  }
  const db = openDb(await prepareDataDir(dataDir("data")));
  return { bin, db };
}

const verifiedOf = async (db: ReturnType<typeof openDb>, bin: string, id: string) => (await detectProviders(db, bin)).find((item) => item.id === id)!.verified;
const VERSION = "9.9.9 (fake)";
const stamp = new Date().toISOString();

test("the probe revision is 2", () => {
  assert.equal(PROBE_REVISION, 2);
});

test("AC10: a write provider whose record was written before the probe revision is not verified", async () => {
  const { bin, db } = await fakeClis();
  try {
    assert.equal(await verifiedOf(db, bin, "codex-sandbox"), false, "no record at all");
    setMeta(db, "isolation.codex-sandbox", JSON.stringify({ version: VERSION, at: stamp }));
    const providers = await detectProviders(db, bin);
    const codex = providers.find((item) => item.id === "codex-sandbox")!;
    assert.equal(codex.available, true);
    assert.equal(codex.version, VERSION, "the installed version matches, so only the missing revision unverifies it");
    assert.equal(codex.verified, false);
    setMeta(db, "isolation.codex-sandbox", JSON.stringify({ version: VERSION, probe: 1, at: stamp }));
    assert.equal(await verifiedOf(db, bin, "codex-sandbox"), false, "an older revision");
  } finally {
    db.close();
  }
});

test("AC11: a record with the current revision and the installed version is verified; another version is not", async () => {
  const { bin, db } = await fakeClis();
  try {
    setMeta(db, "isolation.codex-sandbox", JSON.stringify({ version: VERSION, probe: 2, at: stamp }));
    assert.equal(await verifiedOf(db, bin, "codex-sandbox"), true);
    setMeta(db, "isolation.codex-sandbox", JSON.stringify({ version: "1.0.0 (older)", probe: 2, at: stamp }));
    assert.equal(await verifiedOf(db, bin, "codex-sandbox"), false, "the CLI version changed");
    // A failed probe leaves the provider unverified whatever the revision.
    setMeta(db, "isolation.codex-sandbox", JSON.stringify({ version: null, probe: 2, failedAt: stamp }));
    assert.equal(await verifiedOf(db, bin, "codex-sandbox"), false);
  } finally {
    db.close();
  }
});

test("AC12: an old-style record of a text provider stays verified", async () => {
  const { bin, db } = await fakeClis();
  try {
    for (const id of ["claude-text", "codex-text"]) setMeta(db, "isolation." + id, JSON.stringify({ version: VERSION, at: stamp }));
    assert.equal(await verifiedOf(db, bin, "claude-text"), true);
    assert.equal(await verifiedOf(db, bin, "codex-text"), true);
  } finally {
    db.close();
  }
});

test("AC10 AC11: recordVerification writes the revision on a pass and on a failure, and a pass is verified again by detectProviders", async () => {
  const { bin, db } = await fakeClis();
  try {
    const codex = (await detectProviders(db, bin)).find((item) => item.id === "codex-sandbox")!;
    recordVerification(db, codex, true);
    const pass = JSON.parse(getMeta(db, "isolation.codex-sandbox")!);
    assert.deepEqual(Object.keys(pass).sort(), ["at", "probe", "version"]);
    assert.equal(pass.version, VERSION);
    assert.equal(pass.probe, 2);
    assert.equal(new Date(pass.at).toISOString(), pass.at);
    assert.equal(await verifiedOf(db, bin, "codex-sandbox"), true);
    recordVerification(db, codex, false);
    const fail = JSON.parse(getMeta(db, "isolation.codex-sandbox")!);
    assert.deepEqual(Object.keys(fail).sort(), ["failedAt", "probe", "version"]);
    assert.equal(fail.version, null);
    assert.equal(fail.probe, 2);
    assert.equal(new Date(fail.failedAt).toISOString(), fail.failedAt);
    assert.equal(await verifiedOf(db, bin, "codex-sandbox"), false);
  } finally {
    db.close();
  }
});

/** Fake CLIs whose `--version` fails (exit 1): the provider is found, its version is null. */
async function fakeClisWithoutVersion() {
  const bin = await folder("bin-noversion");
  await writeFile(join(bin, "fake-cli.mjs"), "process.exit(1);");
  for (const name of ["claude", "codex"]) {
    if (win) await writeFile(join(bin, name + ".cmd"), `@ECHO off\r\n"%dp0%\\fake-cli.mjs" %*\r\n`);
    else await writeFile(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, "fake-cli.mjs")}" "$@"\n`, { mode: 0o755 });
  }
  return { bin, db: openDb(await prepareDataDir(dataDir("data-noversion"))) };
}

test("a CLI whose --version fails is never verified, even with a failure record whose version is null", async () => {
  const { bin, db } = await fakeClisWithoutVersion();
  try {
    const codex = (await detectProviders(db, bin)).find((item) => item.id === "codex-sandbox")!;
    assert.deepEqual([codex.available, codex.version, codex.verified], [true, null, false], "found, no version, no record");
    // The failure record of a probe that did not pass: version null, as recordVerification writes it. null === null must not verify.
    recordVerification(db, codex, false);
    for (const id of ["codex-sandbox", "codex-text", "claude-text", "claude-restricted"]) {
      const item = (await detectProviders(db, bin)).find((entry) => entry.id === id)!;
      assert.deepEqual([id, item.available, item.version], [id, true, null]);
    }
    assert.equal(await verifiedOf(db, bin, "codex-sandbox"), false, "write provider, failure record");
    setMeta(db, "isolation.codex-text", JSON.stringify({ version: null, at: stamp }));
    assert.equal(await verifiedOf(db, bin, "codex-text"), false, "text provider, null version");
    setMeta(db, "isolation.codex-sandbox", JSON.stringify({ version: null, probe: 2, at: stamp }));
    assert.equal(await verifiedOf(db, bin, "codex-sandbox"), false, "even a pass-shaped record with a null version");
  } finally {
    db.close();
  }
});

test("a pass for a provider with no version is stored as a failure and leaves it unverified", async () => {
  const { bin, db } = await fakeClis();
  try {
    const codex = (await detectProviders(db, bin)).find((item) => item.id === "codex-sandbox")!;
    recordVerification(db, { ...codex, version: null }, true);
    const record = JSON.parse(getMeta(db, "isolation.codex-sandbox")!);
    assert.deepEqual(Object.keys(record).sort(), ["failedAt", "probe", "version"], JSON.stringify(record));
    assert.equal(record.version, null);
    assert.equal(await verifiedOf(db, bin, "codex-sandbox"), false);
    // The same provider with its version is stored as a pass.
    recordVerification(db, codex, true);
    assert.equal(JSON.parse(getMeta(db, "isolation.codex-sandbox")!).version, VERSION);
    assert.equal(await verifiedOf(db, bin, "codex-sandbox"), true);
  } finally {
    db.close();
  }
});

test("a write record without its time is not verified; a text record keeps working", async () => {
  const { bin, db } = await fakeClis();
  try {
    setMeta(db, "isolation.codex-sandbox", JSON.stringify({ version: VERSION, probe: 2 }));
    assert.equal(await verifiedOf(db, bin, "codex-sandbox"), false, "write record with no `at`");
    setMeta(db, "isolation.codex-sandbox", JSON.stringify({ version: VERSION, probe: 2, at: 12345 }));
    assert.equal(await verifiedOf(db, bin, "codex-sandbox"), false, "write record whose `at` is not a string");
    setMeta(db, "isolation.codex-sandbox", JSON.stringify({ version: VERSION, probe: 2, at: stamp }));
    assert.equal(await verifiedOf(db, bin, "codex-sandbox"), true);
    setMeta(db, "isolation.claude-text", JSON.stringify({ version: VERSION, at: stamp }));
    assert.equal(await verifiedOf(db, bin, "claude-text"), true);
  } finally {
    db.close();
  }
});
