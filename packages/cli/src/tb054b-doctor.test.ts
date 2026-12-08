// TB-054b step b-1: `doctor --verify claude-restricted-browser` cannot run the browser provider's probe (it needs the app's
// browser tool), so it says where to verify and leaves a pass recorded in the app in place. The candidate is offered on
// macOS only, so this runs there; elsewhere `doctor` does not list it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { getMeta, openDb, prepareDataDir, setMeta } from "@test-bench/core";

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/test-bench.mjs");
const VERSION = "2.1.0 (fake)";

let base: string;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb054b-doctor-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

test("doctor --verify on the browser provider keeps the app's pass and points to the app", { skip: process.platform !== "darwin" && "the browser provider is offered on macOS only" }, async () => {
  const bin = join(base, "bin");
  await mkdir(bin);
  // A fake claude that would fail any probe it was asked to run: nothing here may start it except for --version.
  await writeFile(join(bin, "fake-claude.mjs"), `console.log(process.argv[2] === "--version" ? ${JSON.stringify(VERSION)} : "unexpected"); process.exit(process.argv[2] === "--version" ? 0 : 1);`);
  await writeFile(join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, "fake-claude.mjs")}" "$@"\n`, { mode: 0o755 });
  const data = join(base, "home", "Library", "Application Support", "TestBench");
  const pass = JSON.stringify({ version: VERSION, probe: 3, at: new Date().toISOString() });
  const db = openDb(await prepareDataDir(data));
  setMeta(db, "isolation.claude-restricted-browser", pass);
  db.close();
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "path"));
  const run = spawnSync(process.execPath, [BIN, "doctor", "--verify", "claude-restricted-browser"], {
    env: { ...env, PATH: bin, HOME: join(base, "home") },
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.notEqual(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /FAIL browser tool available \(verify-in-app\)/);
  assert.match(run.stdout, /This provider is verified in the app \(Settings, AI providers\); its record is unchanged\./);
  const after = openDb(data);
  try {
    assert.equal(getMeta(after, "isolation.claude-restricted-browser"), pass, "the app's pass is untouched");
  } finally {
    after.close();
  }
});
