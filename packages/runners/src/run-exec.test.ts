import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

// run-exec.mjs (ADR 0005, C9): the step between the root stage and the suite's command in a run container.
// The full path (uid 1000, no capability, NoNewPrivs, blocked routes) only exists in a run container; here
// it must refuse, and its parsers are checked directly.
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "run-exec.mjs");
const exec: {
  SENTINEL: string;
  parseEnv(buffer: Buffer): Record<string, string> | null;
  statusProblems(status: string): string[];
  readEnvFile(path: string): Record<string, string> | null;
} = await import(String(new URL("./run-exec.mjs", import.meta.url)));
let base: string;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-run-exec-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

test("outside a run container: no sentinel, exit 125, the command never runs", () => {
  const marker = join(base, "ran");
  const result = spawnSync(process.execPath, [SCRIPT, "-", base, process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "x")`], {
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(result.status, 125, result.stderr);
  assert.ok(!result.stdout.includes(exec.SENTINEL));
  assert.match(result.stderr, /run-exec: not-confined/);
  assert.equal(existsSync(marker), false);
});

test("parseEnv: NUL-terminated KEY=VALUE entries only", () => {
  assert.deepEqual(exec.parseEnv(Buffer.from("A=1\0B_2=x=y\nz\0EMPTY=\0")), { A: "1", B_2: "x=y\nz", EMPTY: "" });
  assert.deepEqual(exec.parseEnv(Buffer.alloc(0)), {});
  for (const bad of ["A=1", "=1\0", "1A=x\0", "A-B=x\0", "A\0", "A=1\0A=2\0"]) assert.equal(exec.parseEnv(Buffer.from(bad)), null, JSON.stringify(bad));
});

test("statusProblems: capabilities, NoNewPrivs and seccomp from /proc/self/status", () => {
  const confined = "Name:\tnode\nCapInh:\t0000000000000000\nCapPrm:\t0000000000000000\nCapEff:\t0000000000000000\nCapBnd:\t0000000000000000\nCapAmb:\t0000000000000000\nNoNewPrivs:\t1\nSeccomp:\t2\n";
  assert.deepEqual(exec.statusProblems(confined), []);
  assert.deepEqual(exec.statusProblems(confined.replace("CapBnd:\t0000000000000000", "CapBnd:\t00000000000030c0")), ["capbnd"], "a bounding set left after the drop");
  assert.deepEqual(exec.statusProblems(confined.replace("CapEff:\t0000000000000000", "CapEff:\t0000000000001000")), ["capeff"]);
  assert.deepEqual(exec.statusProblems(confined.replace("NoNewPrivs:\t1", "NoNewPrivs:\t0")), ["no-new-privs"]);
  assert.deepEqual(exec.statusProblems(confined.replace("Seccomp:\t2", "Seccomp:\t0")), ["seccomp"]);
  assert.deepEqual(exec.statusProblems(""), ["capinh", "capprm", "capeff", "capbnd", "capamb", "no-new-privs", "seccomp"]);
});

test("readEnvFile: only this uid's 0600 regular file, never through a link, removed once read", { skip: process.platform === "win32" }, async () => {
  const good = join(base, "good.env");
  await writeFile(good, "A=1\0", { mode: 0o600 });
  assert.deepEqual(exec.readEnvFile(good), { A: "1" });
  assert.equal(existsSync(good), false);

  const open = join(base, "open.env");
  await writeFile(open, "A=1\0", { mode: 0o600 });
  await chmod(open, 0o644);
  assert.equal(exec.readEnvFile(open), null);

  const target = join(base, "target.env");
  await writeFile(target, "A=1\0", { mode: 0o600 });
  await symlink(target, join(base, "link.env"));
  assert.throws(() => exec.readEnvFile(join(base, "link.env")));
});
