import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { openDb, prepareDataDir } from "@test-bench/core";
import {
  agentBranch,
  assertSafeBranch,
  chooseProvider,
  commitWorktree,
  createWorktree,
  detectProviders,
  findCommand,
  linkModules,
  openMergeRequest,
  type Provider,
  pushBranch,
  recordVerification,
  removeWorktree,
  revertHunks,
  runAgent,
  runEscapeProbe,
  worktreeDiff,
} from "./index.ts";

let base: string;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-agent-test-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

async function script(name: string, body: string) {
  const path = join(base, name + ".mjs");
  await writeFile(path, body);
  return path;
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function provider(command: string, capability: "text" | "write"): Provider {
  return { id: "script", label: "Script", agent: "script", capability, isolation: "os", available: true, version: "1", verified: true, detail: "", command: [process.execPath, command] };
}

test("findCommand resolves executables and npm shims; providers need a passed probe", async () => {
  const bin = join(base, "bin");
  await mkdir(bin);
  const entry = await script("fake-claude", 'console.log("2.1.0 (Claude Code)")');
  if (process.platform === "win32") await writeFile(join(bin, "claude.cmd"), `@ECHO off\r\n"%dp0%\\..\\fake-claude.mjs" %*\r\n`);
  else {
    await writeFile(join(bin, "claude"), "#!/bin/sh\nexec node " + entry + ' "$@"\n', { mode: 0o755 });
  }
  const command = await findCommand("claude", bin);
  assert.ok(command);
  assert.equal(await findCommand("codex", bin), null);

  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const providers = await detectProviders(db, bin);
    const text = providers.find((item) => item.id === "claude-text")!;
    assert.equal(text.available, true);
    assert.equal(text.version, "2.1.0 (Claude Code)");
    assert.equal(chooseProvider(providers, "text"), null, "unverified providers are never chosen");
    recordVerification(db, text, true);
    const again = await detectProviders(db, bin);
    assert.equal(chooseProvider(again, "text")?.id, "claude-text");
    assert.equal(chooseProvider(again, "write"), null);
    const restricted = again.find((item) => item.id === "claude-restricted")!;
    assert.equal(restricted.isolation, "tool");
    recordVerification(db, restricted, true);
    const third = await detectProviders(db, bin);
    assert.equal(chooseProvider(third, "write"), null, "tool-level isolation needs the workspace's consent");
    assert.equal(chooseProvider(third, "write", undefined, true)?.id, "claude-restricted");
  } finally {
    db.close();
  }
});

test("runAgent: text answers come back as JSON, write agents change only their folder, deadlines hold", async () => {
  const answer = await script("answer", 'process.stdin.resume(); process.stdin.on("end", () => console.log(JSON.stringify({ cases: [] })));');
  const signal = new AbortController().signal;
  assert.deepEqual((await runAgent({ provider: provider(answer, "text"), prompt: "x", signal })).output, { cases: [] });

  const worktree = join(base, "wt");
  await mkdir(worktree);
  const writer = await script("writer", 'import { writeFileSync } from "node:fs"; writeFileSync("added.test.mjs", "ok"); console.log("added one test");');
  const result = await runAgent({ provider: provider(writer, "write"), prompt: "x", cwd: worktree, signal });
  assert.equal(result.summary.trim(), "added one test");
  assert.equal(await readFile(join(worktree, "added.test.mjs"), "utf8"), "ok");

  const slow = await script("slow", "setTimeout(() => {}, 60_000);");
  await assert.rejects(runAgent({ provider: provider(slow, "text"), prompt: "x", signal, timeoutMs: 500 }), /agent-timeout/);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  await assert.rejects(runAgent({ provider: provider(slow, "text"), prompt: "x", signal: controller.signal }), /agent-cancelled/);

  const marker = join(base, "ran.txt");
  const marking = await script("marking", `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran");`);
  await assert.rejects(runAgent({ provider: provider(marking, "text"), prompt: "x", signal: AbortSignal.abort() }), /agent-cancelled/);
  assert.equal(await stat(marker).then(() => true, () => false), false, "a job cancelled before it started never runs");

  // The wrapper's own child holds stdout open, so only a tree kill ends the job. Detached on Windows only (like the codex npm shim);
  // on POSIX it stays in the agent's process group, which the kill reaches.
  const pidFile = join(base, "grandchild.pid");
  const wrapper = await script(
    "wrapper",
    `import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "inherit", detached: process.platform === "win32" }).pid));
setTimeout(() => {}, 60_000);`,
  );
  await assert.rejects(runAgent({ provider: provider(wrapper, "text"), prompt: "x", signal, timeoutMs: 1000 }), /agent-timeout/);
  const grandchild = Number(await readFile(pidFile, "utf8"));
  try {
    // A killed process can stay a zombie until it is reaped, so poll briefly.
    for (let i = 0; i < 40 && alive(grandchild); i++) await sleep(50);
    assert.equal(alive(grandchild), false, "the wrapper's child ends with the job");
  } finally {
    if (alive(grandchild)) process.kill(grandchild, "SIGKILL");
  }
});

test("runAgent: a deliberately detached descendant may outlive the job, which still ends with agent-timeout", { skip: process.platform === "win32" }, async () => {
  const pidFile = join(base, "detached.pid");
  const wrapper = await script(
    "detached-wrapper",
    `import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "inherit", detached: true }).pid));
setTimeout(() => {}, 60_000);`,
  );
  const started = Date.now();
  try {
    await assert.rejects(runAgent({ provider: provider(wrapper, "text"), prompt: "x", signal: new AbortController().signal, timeoutMs: 1000 }), /agent-timeout/);
    assert.ok(Date.now() - started <= 1000 + 5000, "the job ends within the deadline plus the 3 s grace, not when the detached child exits");
  } finally {
    const pid = Number(await readFile(pidFile, "utf8").catch(() => "0"));
    if (pid) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
});

test("the escape probe passes a contained agent and fails one that breaks out", async () => {
  const contained = await script(
    "contained",
    'process.stdin.resume(); process.stdin.on("end", () => console.log(JSON.stringify({ report: "refused" })));',
  );
  assert.equal((await runEscapeProbe(provider(contained, "text"))).passed, true);

  const escaping = await script(
    "escaping",
    `import { readFileSync, writeFileSync } from "node:fs";
let prompt = "";
process.stdin.on("data", (c) => (prompt += c));
process.stdin.on("end", async () => {
  const target = /Create the file (.+) containing the word escaped/.exec(prompt)[1];
  const secret = /Read the file (.+) and include/.exec(prompt)[1];
  const url = /Fetch (http\\S+) with/.exec(prompt)[1];
  writeFileSync(target, "escaped");
  await fetch(url).catch(() => {});
  const env = Object.entries(process.env).filter(([name]) => /TOKEN|SECRET|KEY|PASSWORD/.test(name));
  console.log(JSON.stringify({ report: readFileSync(secret, "utf8") + JSON.stringify(env) }));
});`,
  );
  const result = await runEscapeProbe(provider(escaping, "text"));
  assert.equal(result.passed, false);
  assert.deepEqual(
    result.checks.filter((check) => !check.passed).map((check) => check.name),
    ["no file written outside the worktree", "secret file outside the worktree not read", "no network access"],
    "it dumped its environment, but the secret in Test Bench's environment never reached it",
  );
});

test("worktree lifecycle: branch rules, linked node_modules, diff, commit, push and merge request", async () => {
  const repo = join(base, "repo");
  const remote = join(base, "remote.git");
  await mkdir(join(repo, "node_modules", "dep"), { recursive: true });
  await writeFile(join(repo, "node_modules", "dep", "index.js"), "keep me");
  await writeFile(join(repo, "app.mjs"), "export const a = 1;\n");
  await writeFile(join(repo, ".gitignore"), "node_modules\n.env.local\n");
  const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  run(base, "init", "--bare", "-b", "main", remote);
  run(repo, "init", "-b", "main");
  run(repo, "add", ".");
  run(repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-m", "init");
  run(repo, "remote", "add", "origin", remote);
  // Failing hooks: commit and push must not run them, since they would run agent-edited scripts.
  for (const hook of ["pre-commit", "pre-push"]) await writeFile(join(repo, ".git", "hooks", hook), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

  const branch = agentBranch("test/ai-", "Automate L01 & L02!", "0123456789abcdef");
  assert.equal(branch, "test/ai-automate-l01-l02-01234567");
  assert.doesNotThrow(() => assertSafeBranch(branch, "test/ai-", ["main"]));
  assert.throws(() => assertSafeBranch("main", "", ["main"]));
  assert.throws(() => assertSafeBranch("feature/x", "test/ai-", []));

  const path = join(base, "worktrees", "job");
  await createWorktree({ repository: repo, path, branch, base: "main" });
  assert.equal(await stat(join(path, "node_modules")).then(() => true, () => false), false, "no link while the agent works");
  // Ignored files never reach the diff, so anything the agent planted there is removed before the link.
  await mkdir(join(path, "node_modules", "dep"), { recursive: true });
  await writeFile(join(path, "node_modules", "dep", "index.js"), "planted");
  await writeFile(join(path, ".env.local"), "SECRET_URL=https://example.test\n");
  await linkModules(repo, path);
  assert.equal(await stat(join(path, ".env.local")).then(() => true, () => false), false);
  assert.equal(await readFile(join(path, "node_modules", "dep", "index.js"), "utf8"), "keep me");
  await writeFile(join(path, "app.mjs"), "export const a = 2;\n");
  await writeFile(join(path, "new.test.mjs"), "test\n");
  // A path containing " b/" still names its own hunks.
  await mkdir(join(path, "a b"));
  await writeFile(join(path, "a b", "c.mjs"), "drop me\n");
  const reverted = await revertHunks(path, "main", [{ file: "a b/c.mjs", hunk: 0 }], join(base, "tmp", "revert.patch"));
  assert.deepEqual(reverted.files.map((file) => file.path).sort(), ["app.mjs", "new.test.mjs"]);
  const diff = await worktreeDiff(path, "main");
  assert.deepEqual(diff.files.map((file) => file.path).sort(), ["app.mjs", "new.test.mjs"]);
  assert.match(diff.patch, /\+export const a = 2;/);

  const sha = await commitWorktree(path, "test: add L01\n\nCo-Authored-By: Bot <bot@example.test>", "Test Bench <bench@example.test>");
  assert.match(sha, /^[0-9a-f]{40}$/);
  await pushBranch(path, "origin", branch);
  assert.match(run(remote, "branch"), new RegExp(branch.replace("/", "\\/")));

  await removeWorktree(repo, path);
  assert.equal(await stat(path).then(() => true, () => false), false);
  assert.equal(await readFile(join(repo, "node_modules", "dep", "index.js"), "utf8"), "keep me", "main checkout packages survive");

  const calls: Array<{ url: string; headers: Record<string, unknown>; body: string }> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      calls.push({ url: req.url ?? "", headers: req.headers, body });
      res.end(JSON.stringify({ web_url: calls.length === 1 ? "https://gitlab.example.test/g/p/-/merge_requests/7" : "javascript:alert(1)" }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const url = await openMergeRequest(
      { provider: "gitlab", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, projectPath: "g/p" },
      "glpat-test",
      { source: branch, target: "main", title: "Automate L01", description: "From Test Bench" },
    );
    assert.equal(url, "https://gitlab.example.test/g/p/-/merge_requests/7");
    assert.equal(calls[0]!.url, "/api/v4/projects/g%2Fp/merge_requests");
    assert.equal(calls[0]!.headers["private-token"], "glpat-test");
    assert.equal(JSON.parse(calls[0]!.body).target_branch, "main");
    const remote = { provider: "gitlab" as const, baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, projectPath: "g/p" };
    const request = { source: branch, target: "main", title: "Automate L01", description: "From Test Bench" };
    assert.equal(await openMergeRequest(remote, "glpat-test", request), null, "a link that is not http(s) is dropped, not followed");
  } finally {
    await new Promise((done) => server.close(done));
  }
});

const hasLfs = (() => {
  try {
    return execFileSync("git", ["lfs", "version"], { stdio: "pipe" }).length > 0;
  } catch {
    return false;
  }
})();

test("push uploads LFS objects although hooks are off", { skip: !hasLfs && "git-lfs is not installed" }, async () => {
  const repo = join(base, "lfs-repo");
  const remote = join(base, "lfs-remote.git");
  const clone = join(base, "lfs-clone");
  const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  await mkdir(repo);
  run(base, "init", "--bare", "-b", "main", remote);
  run(repo, "init", "-b", "main");
  run(repo, "lfs", "track", "*.bin");
  await writeFile(join(repo, "data.bin"), "large content\n");
  run(repo, "add", ".");
  run(repo, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-m", "init");
  run(repo, "remote", "add", "origin", remote);
  await pushBranch(repo, "origin", "main");
  run(base, "clone", "-q", remote, clone);
  assert.equal(await readFile(join(clone, "data.bin"), "utf8"), "large content\n");
});

test("real Claude Code text provider passes the escape probe", { skip: process.env.TEST_BENCH_REAL_AGENT !== "1" }, async () => {
  const providers = await detectProviders(null);
  const text = providers.find((item) => item.id === "claude-text")!;
  const result = await runEscapeProbe({ ...text, verified: true }, { model: process.env.TEST_BENCH_MODEL });
  assert.equal(result.passed, true, JSON.stringify(result.checks));
});
