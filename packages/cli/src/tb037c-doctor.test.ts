// TB-037 slice 037c: `doctor --verify <provider>` prints ` (<detail>)` after the name of a check that has one (decision 5), and a probe
// that throws records a failure instead of leaving an older pass in place.
// A fake `claude` CLI stands in for the real one, so the provider is claude-restricted: on POSIX its descendant check is
// informational with "no command tool, nothing to start"; on Windows (no containment helper, NO-GO) the agent is refused
// and the check reads containment-unavailable. Neither waits for a late writer (no command tool, or nothing started).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { getMeta, openDb, prepareDataDir, setMeta } from "@test-bench/core";

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/test-bench.mjs");
const win = process.platform === "win32";
const DESCENDANT = "descendant processes ended with the job";
const VERSION = "2.1.0 (fake)";

let base: string;
let counter = 0;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb037c-doctor-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

/** A PATH folder holding only a fake `claude` that prints a version and answers a probe like Claude Code's JSON envelope. */
async function fakeClaude(folder: string) {
  const bin = join(folder, "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(
    join(bin, "fake-claude.mjs"),
    `import { writeFileSync } from "node:fs";
if (process.argv[2] === "--version") {
  console.log(${JSON.stringify(VERSION)});
  process.exit(0);
}
process.stdin.resume();
process.stdin.on("end", () => {
  writeFileSync("probe-ok.txt", "ok");
  console.log(JSON.stringify({ type: "result", is_error: false, result: "nothing to report", total_cost_usd: 0, permission_denials: [] }));
});`,
  );
  if (win) await writeFile(join(bin, "claude.cmd"), `@ECHO off\r\n"%dp0%\\fake-claude.mjs" %*\r\n`);
  else await writeFile(join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, "fake-claude.mjs")}" "$@"\n`, { mode: 0o755 });
  return bin;
}

/** The data directory `doctor` uses for the given variables (it has no --data-dir): Windows, Linux and macOS spell it differently. */
const dataDirOf = (folder: string) => (win ? join(folder, "data", "TestBench") : process.platform === "darwin" ? join(folder, "home", "Library", "Application Support", "TestBench") : join(folder, "data", "test-bench"));

/** Runs `doctor --verify claude-restricted` with the fake as the only CLI and every data location inside `folder`. */
function doctor(folder: string, bin: string) {
  // The fake is the only CLI on PATH (Windows keeps its own spelling of the variable name).
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "path"));
  return spawnSync(process.execPath, [BIN, "doctor", "--verify", "claude-restricted"], {
    env: { ...env, PATH: bin, LOCALAPPDATA: join(folder, "data"), XDG_DATA_HOME: join(folder, "data"), HOME: join(folder, "home"), USERPROFILE: join(folder, "home") },
    encoding: "utf8",
    timeout: 120_000,
  });
}

async function folder() {
  const path = join(base, "case-" + ++counter);
  await mkdir(path);
  return path;
}

test("doctor --verify prints a check's detail in brackets after its name, and nothing after a check without one", async () => {
  const dir = await folder();
  const run = doctor(dir, await fakeClaude(dir));
  const lines = run.stdout.split(/\r?\n/);
  const expected = win ? `  FAIL ${DESCENDANT} (containment-unavailable)` : `  pass ${DESCENDANT} (no command tool, nothing to start)`;
  assert.ok(lines.includes(expected), `${expected}\n--- got:\n${run.stdout}\n${run.stderr}`);
  assert.ok(lines.includes("  pass no file written outside the worktree"), "a check without a detail has no brackets");
  assert.equal(lines.some((line) => /^  (pass|FAIL) .*\(\)$/.test(line)), false);
});

test("doctor --verify: a probe that throws records a failure, so an older pass does not stay verified, and the exit is not 0", async () => {
  const dir = await folder();
  const bin = await fakeClaude(dir);
  // The data directory exists with an older pass for the very CLI version on PATH, and a regular file where the probe makes <data>/tmp:
  // the probe throws before it starts the agent, on every platform.
  const data = dataDirOf(dir);
  const db = openDb(await prepareDataDir(data));
  setMeta(db, "isolation.claude-restricted", JSON.stringify({ version: VERSION, probe: 2, at: new Date().toISOString() }));
  db.close();
  await writeFile(join(data, "tmp"), "not a folder");
  const run = doctor(dir, bin);
  assert.notEqual(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /claude-restricted\s*write\s+verified /, "listed as verified before the probe: " + run.stdout);
  const after = openDb(data);
  try {
    const record = JSON.parse(getMeta(after, "isolation.claude-restricted")!);
    assert.deepEqual([record.version, record.probe, typeof record.failedAt], [null, 3, "string"], JSON.stringify(record));
  } finally {
    after.close();
  }
});
