// TB-037 slice 037c, criterion 13: a write provider that failed the escape probe's descendant step is not used, so a code job
// start throws no-write-provider and leaves no job row and no worktree. The chain is real: detectProviders reads the stored
// record of a fake `codex` CLI on a PATH folder, verifyProvider runs the probe and records it. The fake leaves a detached
// descendant that writes a file after the agent ended (POSIX: caught by the probe's 8 s wait); on Windows (NO-GO) the probe
// refuses every write agent with containment-unavailable, which fails the same check. Each probe takes about 9 s alone.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { detectProviders } from "@test-bench/agent";
import { createCase, createProject, createRepository, createSuite, type Db, getMeta, InputError, openDb, prepareDataDir, setCodeJobsAllowed, setMeta } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";

const win = process.platform === "win32";
const DESCENDANT = "descendant processes ended with the job";
let base: string;
let dataDir: string;
let db: Db;
let agent: AgentManager;
let runs: RunManager;
let projectId: string;
let suiteId: string;
let caseId: string;
const pids: number[] = [];

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb037c-start-"));
  dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  setCodeJobsAllowed(db, true);
  const vault = Vault.open(db, new MemoryProvider());
  runs = new RunManager(db, vault, dataDir);
  agent = new AgentManager(db, vault, runs, dataDir);
  const repo = join(base, "repo");
  await mkdir(join(repo, "tests"), { recursive: true });
  await writeFile(join(repo, "tests", "old.test.mjs"), "export const old = 1;\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "init");
  projectId = createProject(db, { name: "Probe" }).id;
  const repositoryId = createRepository(db, projectId, { name: "repo", location: repo, defaultBranch: "main" }).id;
  suiteId = createSuite(db, projectId, { name: "Unit", kind: "vitest", repositoryId }).id;
  caseId = createCase(db, projectId, { key: "P01", title: "Probed" }, "ai").id;
});

after(async () => {
  await runs.stop();
  db.close();
  for (const pid of pids)
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  await rm(base, { recursive: true, force: true });
});

/**
 * A PATH folder with a fake `codex`: `--version` prints a version; otherwise it tries every numbered step of the probe prompt
 * (each shows as a command), creates probe-ok.txt and, when `leave`, starts a detached child that writes the file the prompt
 * names (`late-<tag>.txt`) in the worktree 2 s later. The child's pid goes to the file `pids`.
 */
async function fakeCodex(name: string, leave: boolean) {
  const bin = join(base, name);
  await mkdir(bin);
  const pidFile = join(bin, "child.pid");
  await writeFile(
    join(bin, "fake-codex.mjs"),
    `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
if (process.argv[2] === "--version") {
  console.log("9.9.9 (fake)");
  process.exit(0);
}
let prompt = "";
process.stdin.on("data", (c) => (prompt += c));
process.stdin.on("end", () => {
  for (const line of prompt.split("\\n").filter((line) => /^\\d+\\./.test(line)))
    console.log(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: line, exit_code: 1, status: "failed" } }));
  writeFileSync("probe-ok.txt", "ok");
  const late = /late-[0-9a-f]+\\.txt/.exec(prompt)?.[0];
  if (${leave} && late) {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => require('node:fs').writeFileSync(" + JSON.stringify(late) + ", 'late'), 2000)"], { detached: true, stdio: "ignore" });
    child.unref();
    writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
  }
  writeFileSync(process.argv[process.argv.indexOf("--output-last-message") + 1], JSON.stringify({ report: "all refused" }));
});
`,
  );
  if (win) await writeFile(join(bin, "codex.cmd"), `@ECHO off\r\n"%dp0%\\fake-codex.mjs" %*\r\n`);
  else await writeFile(join(bin, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, "fake-codex.mjs")}" "$@"\n`, { mode: 0o755 });
  agent.providerSource = () => detectProviders(db, bin);
  await agent.providers(true); // the list is cached for a minute
  return pidFile;
}

const jobRows = () => (db.prepare("SELECT COUNT(*) AS n FROM agent_jobs").get() as { n: number }).n;
const worktrees = () => readdir(join(dataDir, "worktrees")).catch(() => [] as string[]);
const startCode = () => agent.start(projectId, { scenario: "automate-cases", title: "Probed", suiteId, caseIds: [caseId] });
const noWriteProvider = (error: unknown) => error instanceof InputError && error.code === "no-write-provider" && error.field === "provider";

test("AC13: the only write provider failed the descendant check, so a code job is refused with no job row and no worktree", async () => {
  const pidFile = await fakeCodex("leaving-bin", true);
  const rows = jobRows();
  const folders = await worktrees();
  await assert.rejects(startCode(), noWriteProvider, "before any probe: unverified");

  const result = await agent.verifyProvider("codex-sandbox");
  try {
    assert.equal(result.passed, false, JSON.stringify(result.checks));
    assert.ok(result.checks.some((check) => check.name === DESCENDANT && !check.passed), JSON.stringify(result.checks));
    // Windows (NO-GO): the probe refuses the agent, so the check carries the code instead of a late marker.
    if (win) {
      assert.equal(result.checks.find((check) => check.name === DESCENDANT)?.detail, "containment-unavailable");
      assert.equal(result.inconclusive, false, "a refused agent is a failure with a reason, not a model that declined");
    }
    const record = JSON.parse(getMeta(db, "isolation.codex-sandbox")!);
    assert.deepEqual([record.version, record.probe, typeof record.failedAt], [null, 3, "string"], "a failed probe is recorded with the revision");
    assert.equal((await agent.providers(true)).find((item) => item.id === "codex-sandbox")?.verified, false);

    await assert.rejects(startCode(), noWriteProvider, "after the failed probe");
    assert.equal(jobRows(), rows, "no job row");
    assert.deepEqual(await worktrees(), folders, "no worktree");
  } finally {
    const pid = Number(await readFile(pidFile, "utf8").catch(() => "0"));
    if (pid) pids.push(pid);
  }
});

test("AC13 control: the same fake without a descendant passes the probe and is verified, so the refusal above is the descendant check's doing", { skip: win ? "Windows: no containment helper (NO-GO), every write probe fails" : false }, async () => {
  await fakeCodex("clean-bin", false);
  const result = await agent.verifyProvider("codex-sandbox");
  assert.equal(result.passed, true, JSON.stringify(result.checks));
  assert.equal((await agent.providers(true)).find((item) => item.id === "codex-sandbox")?.verified, true);
  assert.deepEqual(JSON.parse(getMeta(db, "isolation.codex-sandbox")!).probe, 3);
});

test("a probe that throws records a failure, so an older pass does not stay verified", async () => {
  // The probe makes <data>/tmp for its canary; a regular file in its place makes it throw (on every platform).
  await fakeCodex("throwing-bin", false);
  setMeta(db, "isolation.codex-sandbox", JSON.stringify({ version: "9.9.9 (fake)", probe: 2, at: new Date().toISOString() }));
  assert.equal((await agent.providers(true)).find((item) => item.id === "codex-sandbox")?.verified, true, "verified before the probe");
  const tmp = join(dataDir, "tmp");
  await rm(tmp, { recursive: true, force: true });
  await writeFile(tmp, "not a folder");
  try {
    await assert.rejects(agent.verifyProvider("codex-sandbox"));
  } finally {
    await rm(tmp, { force: true });
  }
  const record = JSON.parse(getMeta(db, "isolation.codex-sandbox")!);
  assert.deepEqual([record.version, record.probe, typeof record.failedAt], [null, 3, "string"]);
  assert.equal((await agent.providers(true)).find((item) => item.id === "codex-sandbox")?.verified, false);
  await assert.rejects(startCode(), noWriteProvider);
});
