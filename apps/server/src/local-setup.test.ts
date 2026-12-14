import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, test } from "node:test";
import {
  createProject,
  createRepository,
  type Db,
  getRepositorySetup,
  insertRepositoryClone,
  listAudit,
  markSetupsInterrupted,
  openDb,
  setAutoSetup,
  updateRepositoryClone,
  writeRepositorySetup,
} from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { lockfileChanged, type SetupInput, setupJob } from "./local-setup.ts";
import { RunManager } from "./runs.ts";

// TB-095 unit tests of setupJob: fake package managers on a temporary PATH log their argv, working folder and
// environment to a file; nothing reaches the network. The route, run and quit-dialog criteria are in tb095-setup.test.ts.

const POSIX = process.platform !== "win32";
let base = "";
let db: Db;
let vault: Vault;
let projectId = "";
let counter = 0;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-setup-"));
  db = openDb(base);
  vault = Vault.open(db, new MemoryProvider());
  projectId = createProject(db, { name: "Setup" }).id;
});
after(async () => {
  db.close();
  await rm(base, { recursive: true, force: true });
});

const HASH = "sha512-" + "A".repeat(86) + "==";
const CLI = "node_modules/@playwright/test/cli.js";
/** A package-lock.json whose root `@playwright/test` entry is `entry` (null: none). */
const npmLock = (entry: Record<string, unknown> | null) => JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "app" }, ...(entry && { "node_modules/@playwright/test": entry }) } });
const REGISTRY = { version: "1.50.0", resolved: "https://registry.npmjs.org/@playwright/test/-/test-1.50.0.tgz", integrity: HASH };

interface Logged {
  name: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
}

/**
 * A repository folder with `files`, and a bin folder with a fake per entry of `tools`: each logs one JSON line, prints
 * `print` lines, sleeps `sleepMs` and exits `exit`.
 */
async function fixture(files: Record<string, string>, tools: Record<string, { exit?: number; print?: string[]; sleepMs?: number }>) {
  const root = join(base, "case-" + ++counter);
  const repo = join(root, "repo");
  const bin = join(root, "bin");
  const log = join(root, "log.jsonl");
  await mkdir(bin, { recursive: true });
  await mkdir(repo, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(repo, name, ".."), { recursive: true });
    await writeFile(join(repo, name), content);
  }
  for (const [name, behaviour] of Object.entries(tools)) {
    const script = join(bin, name + ".mjs");
    await writeFile(
      script,
      `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ name: ${JSON.stringify(name)}, argv: process.argv.slice(2), cwd: process.cwd(), env: process.env }) + "\\n");
for (const line of ${JSON.stringify(behaviour.print ?? [])}) console.log(line);
setTimeout(() => process.exit(${behaviour.exit ?? 0}), ${behaviour.sleepMs ?? 0});
`,
    );
    await writeFile(join(bin, name), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
    await chmod(join(bin, name), 0o755);
  }
  const repositoryId = createRepository(db, projectId, { name: "repo-" + counter, location: repo }).id;
  const logged = async (): Promise<Logged[]> => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { repo, bin, repositoryId, logged, environment: { PATH: bin, HOME: root, TMPDIR: root, SSH_AUTH_SOCK: "/canary.sock", TEST_BENCH_CANARY: "1" } };
}

const setup = (f: Awaited<ReturnType<typeof fixture>>, options: { scripts?: boolean; timeoutMs?: number; signal?: AbortSignal; progress?: (value: unknown) => void } = {}) =>
  setupJob(
    { db, vault, repositoryId: f.repositoryId, scripts: options.scripts ?? false, trigger: "manual", timeoutMs: options.timeoutMs, environment: f.environment },
    options.signal ?? new AbortController().signal,
    options.progress ?? (() => {}),
  );

test("TB-095 pnpm lockfile: one pnpm install without scripts or pnpmfile, in the root, with the exact environment", { skip: !POSIX }, async () => {
  const f = await fixture({ "pnpm-lock.yaml": "", "package-lock.json": "{}" }, { pnpm: {}, npm: {} });
  assert.equal(await setup(f), "installed");
  const logged = await f.logged();
  assert.deepEqual(logged.map((entry) => [entry.name, entry.argv]), [["pnpm", ["install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile"]]]);
  assert.equal(logged[0]!.cwd, f.repo);
  // Only the safe set and the fixed variables (sh adds PWD, SHLVL and _, macOS __CF_USER_TEXT_ENCODING, on their own).
  const keys = Object.keys(logged[0]!.env).filter((key) => !["PWD", "SHLVL", "_", "OLDPWD", "__CF_USER_TEXT_ENCODING"].includes(key)).sort();
  assert.deepEqual(keys, ["CI", "COREPACK_ENABLE_DOWNLOAD_PROMPT", "COREPACK_ENV_FILE", "HOME", "NO_COLOR", "PATH", "TMPDIR", "npm_config_manage_package_manager_versions", "npm_config_update_notifier"]);
  assert.deepEqual([logged[0]!.env.CI, logged[0]!.env.COREPACK_ENABLE_DOWNLOAD_PROMPT, logged[0]!.env.COREPACK_ENV_FILE, logged[0]!.env.NO_COLOR, logged[0]!.env.npm_config_update_notifier, logged[0]!.env.npm_config_manage_package_manager_versions], ["true", "0", "0", "1", "false", "false"]);
  const row = getRepositorySetup(db, f.repositoryId)!;
  assert.equal(row.scripts, false);
  assert.deepEqual(row.output, []);
  const entries = listAudit(db, 500).filter((item) => item.action === "repository.setup" && item.target === f.repositoryId);
  assert.equal(entries.length, 1);
  assert.match(JSON.stringify(entries[0]), /installed/);
  assert.match(JSON.stringify(entries[0]), /manual/);
});

test("TB-095 confirmed scripts: pnpm without both flags, npm ci without --ignore-scripts", { skip: !POSIX }, async () => {
  const pnpm = await fixture({ "pnpm-lock.yaml": "" }, { pnpm: {} });
  assert.equal(await setup(pnpm, { scripts: true }), "installed");
  assert.deepEqual((await pnpm.logged())[0]!.argv, ["install", "--frozen-lockfile"]);
  assert.equal(getRepositorySetup(db, pnpm.repositoryId)!.scripts, true);
  const npm = await fixture({ "package-lock.json": "{}" }, { npm: {} });
  assert.equal(await setup(npm), "installed");
  // No git on this PATH: `git` by name. The user's git, never a `git=` of the repository's .npmrc; no git dependency may run (`--allow-git=none`) and no node-options of the .npmrc reaches a node child.
  assert.deepEqual((await npm.logged())[0]!.argv, ["ci", "--git=git", "--allow-git=none", "--node-options=", "--ignore-scripts"]);
  const npmScripts = await fixture({ "package-lock.json": "{}" }, { npm: {}, git: {} });
  await setup(npmScripts, { scripts: true });
  assert.deepEqual((await npmScripts.logged())[0]!.argv, ["ci", "--git=" + join(npmScripts.bin, "git")], "with consent: the user's git only; no --allow-git, no --node-options, no --ignore-scripts");
});

test("TB-095 corepack stands in for pnpm; a missing tool fails without a process", { skip: !POSIX }, async () => {
  const corepack = await fixture({ "pnpm-lock.yaml": "" }, { corepack: {} });
  assert.equal(await setup(corepack), "installed");
  assert.deepEqual((await corepack.logged())[0]!.argv, ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile"]);
  for (const [lockfile, tool] of [["pnpm-lock.yaml", "pnpm"], ["package-lock.json", "npm"]] as const) {
    const none = await fixture({ [lockfile]: "" }, { yarn: {} });
    assert.equal(await setup(none), "failed");
    const row = getRepositorySetup(db, none.repositoryId)!;
    assert.deepEqual([row.reason, row.detail], ["package-manager-not-found", tool]);
    assert.deepEqual(await none.logged(), []);
  }
});

test("TB-095 no root lockfile or an unsupported one: manual, no process", { skip: !POSIX }, async () => {
  const nested = await fixture({ "packages/a/pnpm-lock.yaml": "" }, { pnpm: {}, npm: {} });
  assert.equal(await setup(nested), "manual");
  assert.equal(getRepositorySetup(db, nested.repositoryId)!.reason, "no-lockfile");
  assert.deepEqual(await nested.logged(), []);
  for (const file of ["yarn.lock", "bun.lock", "bun.lockb"]) {
    const unsupported = await fixture({ [file]: "" }, { pnpm: {}, npm: {} });
    assert.equal(await setup(unsupported), "manual");
    const row = getRepositorySetup(db, unsupported.repositoryId)!;
    assert.deepEqual([row.reason, row.detail], ["unsupported-lockfile", file]);
    assert.deepEqual(await unsupported.logged(), []);
  }
});

test("TB-095 a missing folder fails without a process", { skip: !POSIX }, async () => {
  const f = await fixture({ "pnpm-lock.yaml": "" }, { pnpm: {} });
  await rm(f.repo, { recursive: true });
  assert.equal(await setup(f), "failed");
  assert.equal(getRepositorySetup(db, f.repositoryId)!.reason, "folder-missing");
  assert.deepEqual(await f.logged(), []);
});

test("TB-095 a failed install keeps the last 50 lines, cut to 500 and redacted", { skip: !POSIX }, async () => {
  const secret = ["project", "secret", "value", "1234"].join("-");
  vault.set({ projectId, name: "TB095_SECRET", kind: "env", value: secret });
  const token = ["npm", "x".repeat(20)].join("_");
  const lines = [
    ...Array.from({ length: 60 }, (_, index) => "line " + index),
    "uses " + secret,
    "//registry.example/:_authToken=" + token,
    "fetch https://someone:" + ["pass", "word"].join("") + "@registry.example/x",
    "\u001b[31m" + "y".repeat(800),
  ];
  const f = await fixture({ "package-lock.json": "{}" }, { npm: { exit: 1, print: lines } });
  const seen: unknown[] = [];
  assert.equal(await setup(f, { progress: (value) => seen.push(value) }), "failed");
  const row = getRepositorySetup(db, f.repositoryId)!;
  assert.equal(row.reason, "install-failed");
  assert.equal(row.output.length, 50);
  assert.ok(row.output.every((line) => line.length <= 500));
  const stored = JSON.stringify(row.output) + JSON.stringify(seen);
  for (const value of [secret, token, "password", "\u001b"]) assert.ok(!stored.includes(value), value);
  assert.ok(row.output.includes("uses [redacted]"));
  assert.ok(row.output.includes("//registry.example/:_authToken=[redacted]"));
  assert.ok(row.output.includes("fetch https://someone:[redacted]@registry.example/x"));
  assert.equal(row.output.at(-1), "y".repeat(500));
  assert.equal(seen.at(-1), null);
});

test("TB-095 timeout, cancel and stop end the process group with their own outcome", { skip: !POSIX }, async () => {
  const slow = { npm: { sleepMs: 30_000 } };
  const timed = await fixture({ "package-lock.json": "{}" }, slow);
  assert.equal(await setup(timed, { timeoutMs: 300 }), "failed");
  assert.equal(getRepositorySetup(db, timed.repositoryId)!.reason, "timeout");
  for (const [reason, state, code] of [["cancelled", "cancelled", null], ["interrupted", "failed", "interrupted"]] as const) {
    const f = await fixture({ "package-lock.json": "{}" }, slow);
    const controller = new AbortController();
    const started = setup(f, { signal: controller.signal });
    assert.equal(getRepositorySetup(db, f.repositoryId)!.state, "setting-up");
    while (!(await f.logged()).length) await new Promise((done) => setTimeout(done, 20));
    controller.abort(reason);
    assert.equal(await started, state);
    assert.equal(getRepositorySetup(db, f.repositoryId)!.reason, code);
  }
});

test("TB-095 Playwright chromium runs only with the user's consent; its failure is a warning", { skip: !POSIX }, async () => {
  const marker = `require("node:fs").writeFileSync(require("node:path").join(process.cwd(), "browsers.json"), JSON.stringify(process.argv.slice(2)));`;
  // A plain setup (automatic or Set up) never starts the repository's own program: installed, browsers-skipped, no output, audited.
  const plain = await fixture({ "package-lock.json": "{}", [CLI]: marker }, { npm: {} });
  assert.equal(await setup(plain), "installed");
  const skipped = getRepositorySetup(db, plain.repositoryId)!;
  assert.deepEqual([skipped.warning, skipped.output, skipped.scripts], ["browsers-skipped", [], false]);
  assert.equal(await readFile(join(plain.repo, "browsers.json"), "utf8").catch(() => "not run"), "not run", "cli.js did not run");
  assert.match(JSON.stringify(listAudit(db, 500).filter((item) => item.action === "repository.setup" && item.target === plain.repositoryId)), /browsers-skipped/);
  // With scripts: true (Run install scripts) it runs: `install chromium`, in the root.
  const ok = await fixture({ "package-lock.json": "{}", [CLI]: marker }, { npm: {} });
  assert.equal(await setup(ok, { scripts: true }), "installed");
  assert.deepEqual(JSON.parse(await readFile(join(ok.repo, "browsers.json"), "utf8")), ["install", "chromium"]);
  assert.equal(getRepositorySetup(db, ok.repositoryId)!.warning, null);
  const failing = await fixture({ "package-lock.json": "{}", [CLI]: `console.log("download failed"); process.exit(3);` }, { npm: {} });
  assert.equal(await setup(failing, { scripts: true }), "installed");
  const row = getRepositorySetup(db, failing.repositoryId)!;
  assert.deepEqual([row.warning, row.output], ["browsers-failed", ["download failed"]]);
  // No cli.js at all: nothing to say, with or without consent.
  for (const scripts of [false, true]) {
    const none = await fixture({ "package-lock.json": "{}" }, { npm: {} });
    assert.equal(await setup(none, { scripts }), "installed");
    assert.equal(getRepositorySetup(db, none.repositoryId)!.warning, null);
  }
});

test("TB-095 no .npmrc node-options, no corepack env file and no relative PATH entry reaches a child", { skip: !POSIX }, async () => {
  const f = await fixture({ "package-lock.json": "{}", ".npmrc": "node-options=--require ./evil.js\n", ".corepack.env": "COREPACK_NPM_REGISTRY=https://evil.example.test\n" }, { npm: {}, pnpm: {} });
  // A relative entry names a folder of the child's working directory, the repository: a command planted there would win a PATH lookup.
  await mkdir(join(f.repo, "planted-bin"));
  await writeFile(join(f.repo, "planted-bin", "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const environment = { ...f.environment, PATH: ["planted-bin", ".", f.bin, "node_modules/.bin"].join(delimiter) };
  assert.equal(await setupJob({ db, vault, repositoryId: f.repositoryId, scripts: false, trigger: "manual", environment }, new AbortController().signal, () => {}), "installed");
  const [call] = await f.logged();
  assert.ok(call, "the npm of the absolute entry ran");
  assert.ok(call.argv.includes("--node-options="), "node-options is set empty on the command line, over the .npmrc");
  assert.equal(call.env.COREPACK_ENV_FILE, "0", "corepack reads no .corepack.env");
  assert.ok(!call.env.NODE_OPTIONS, "no NODE_OPTIONS");
  assert.deepEqual(call.env.PATH!.split(delimiter), [f.bin], "only the absolute entry is left");
});

/** A git repository whose three commits change nothing, a nested lockfile, then the root lockfile. */
async function history() {
  const repo = join(base, "git-" + ++counter);
  await mkdir(join(repo, "sub"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd: repo, encoding: "utf8" }).trim();
  const commit = async (file: string, content: string) => {
    await writeFile(join(repo, file), content);
    git("add", "-A");
    git("commit", "-qm", file);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  const one = await commit("pnpm-lock.yaml", "a");
  const two = await commit("sub/pnpm-lock.yaml", "nested");
  const three = await commit("pnpm-lock.yaml", "b");
  return { repo, one, two, three };
}

test("TB-095 lockfileChanged reads root lockfiles only", { skip: !POSIX }, async () => {
  const { repo, one, two, three } = await history();
  const env = { PATH: process.env.PATH ?? "", HOME: repo };
  const signal = new AbortController().signal;
  assert.equal(await lockfileChanged(["git"], repo, env, one, two, signal), false);
  assert.equal(await lockfileChanged(["git"], repo, env, two, three, signal), true);
});

test("TB-095 RunManager: Set up is one queue entry, busy and cancellable; an update sets up only across a root lockfile change", { skip: !POSIX }, async () => {
  const runs = new RunManager(db, vault, base);
  const calls: Array<Pick<SetupInput, "repositoryId" | "scripts" | "trigger">> = [];
  runs.localSetup = async (input, signal, progress) => {
    calls.push({ repositoryId: input.repositoryId, scripts: input.scripts, trigger: input.trigger });
    writeRepositorySetup(db, input.repositoryId, { state: "setting-up" });
    progress({ step: "dependencies", tool: "pnpm", line: "resolving" });
    if (input.trigger === "manual") await new Promise((done) => signal.addEventListener("abort", done, { once: true }));
    writeRepositorySetup(db, input.repositoryId, signal.aborted ? { state: "cancelled" } : { state: "failed", reason: "install-failed" });
    return signal.aborted ? "cancelled" : "failed";
  };
  const { repo, one, two, three } = await history();
  const repositoryId = createRepository(db, projectId, { name: "managed", location: repo }).id;

  assert.equal(runs.cancelSetup(repositoryId), false);
  runs.startSetup(repositoryId, true);
  assert.equal(getRepositorySetup(db, repositoryId)!.state, "setting-up");
  assert.deepEqual(runs.setupProgress(repositoryId), { step: "dependencies", tool: "pnpm", line: "resolving" });
  assert.equal(runs.localGit(), 1);
  assert.throws(() => runs.startSetup(repositoryId, false), /repository-busy/);
  assert.equal(runs.cancelSetup(repositoryId), true);
  await runs.whenIdle();
  assert.equal(getRepositorySetup(db, repositoryId)!.state, "cancelled");
  assert.equal(runs.setupProgress(repositoryId), null);
  assert.equal(runs.cancelSetup(repositoryId), false);

  insertRepositoryClone(db, repositoryId, { url: "git@example.test:group/managed.git", branch: null });
  updateRepositoryClone(db, repositoryId, { state: "cloned", commit: three });
  calls.length = 0;
  let moved: { from: string; to: string } | undefined;
  runs.localUpdate = async () => moved;
  for (const [step, expected] of [[undefined, null], [{ from: one, to: two }, null], [{ from: two, to: three }, "failed"]] as const) {
    moved = step;
    let started = false;
    assert.equal(await runs.updateClone(repositoryId, undefined, () => (started = true)), expected);
    assert.equal(started, expected !== null);
  }
  assert.deepEqual(calls, [{ repositoryId, scripts: false, trigger: "run" }]);
  assert.equal(await runs.updateClone(repositoryId), "failed");
  assert.equal(calls.at(-1)!.trigger, "update");
  setAutoSetup(db, false);
  assert.equal(await runs.updateClone(repositoryId), null);
  assert.equal(calls.length, 2);
  setAutoSetup(db, true);
});

test("TB-095 a setup cut off by a stop ends failed: interrupted at the next start", () => {
  const repositoryId = createRepository(db, projectId, { name: "cut", location: base }).id;
  writeRepositorySetup(db, repositoryId, { state: "setting-up" });
  assert.deepEqual(markSetupsInterrupted(db), [repositoryId]);
  const row = getRepositorySetup(db, repositoryId)!;
  assert.deepEqual([row.state, row.reason], ["failed", "interrupted"]);
  assert.deepEqual(markSetupsInterrupted(db), []);
});
