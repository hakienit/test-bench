// TB-037 slice 037a, criterion 35: an agent that leaves a hard link to a file outside its worktree fails the job as worktree-tampered.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Provider } from "@test-bench/agent";
import { createCase, createProject, createRepository, createSuite, type Db, getJob, listJobEvents, openDb, prepareDataDir, setCodeJobsAllowed } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";

let base: string;
let db: Db;
let agent: AgentManager;
let runs: RunManager;
let projectId: string;
let suiteId: string;
let caseId: string;
let secret: string;

async function until<T>(what: string, read: () => T | false | undefined, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb037a-agent-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  setCodeJobsAllowed(db, true);
  const vault = Vault.open(db, new MemoryProvider());
  runs = new RunManager(db, vault, dataDir);
  agent = new AgentManager(db, vault, runs, dataDir);
  secret = join(base, "outside-secret.txt");
  await writeFile(secret, "OUTSIDE BYTES\n");

  const repo = join(base, "repo");
  await mkdir(join(repo, "tests"), { recursive: true });
  await writeFile(join(repo, "tests", "old.test.mjs"), "export const old = 1;\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-qm", "init");
  projectId = createProject(db, { name: "Links" }).id;
  const repositoryId = createRepository(db, projectId, { name: "repo", location: repo, defaultBranch: "main" }).id;
  suiteId = createSuite(db, projectId, { name: "Unit", kind: "vitest", repositoryId }).id;
  caseId = createCase(db, projectId, { key: "L01", title: "Linked" }, "ai").id;
});

after(async () => {
  await runs.stop();
  db.close();
  await rm(base, { recursive: true, force: true });
});

/** The write provider runs a script that does `body` in the worktree after reading its prompt. */
async function useAgent(name: string, body: string) {
  const path = join(base, name + ".mjs");
  await writeFile(path, `import { linkSync, mkdirSync, writeFileSync } from "node:fs";\nprocess.stdin.resume();\nprocess.stdin.on("end", () => {\n${body}\nconsole.log("done");\n});\n`);
  const provider: Provider = { id: "script-write", label: name, agent: "script", capability: "write", isolation: "os", available: true, version: "test", verified: true, detail: "", command: [process.execPath, path] };
  agent.providerSource = async () => [provider];
  await agent.providers(true); // the list is cached for a minute
}

async function finished(id: string) {
  return until("the job to leave running", () => {
    const job = getJob(db, id);
    return job.status !== "running" && job;
  });
}

test("control: an agent that writes an ordinary file reaches review", async () => {
  await useAgent("plain-agent", `mkdirSync("tests", { recursive: true });\nwriteFileSync("tests/plain.test.mjs", "export const plain = 1;\\n");`);
  const job = await finished((await agent.start(projectId, { scenario: "automate-cases", title: "Plain", suiteId, caseIds: [caseId] })).id);
  assert.equal(job.status, "review", JSON.stringify(job));
  await agent.reject(job.id);
});

test("AC35: an agent that hard-links a file outside its worktree fails the job with worktree-tampered", async () => {
  await useAgent("link-agent", `mkdirSync("tests", { recursive: true });\nlinkSync(${JSON.stringify(secret)}, "tests/linked.test.mjs");`);
  const job = await finished((await agent.start(projectId, { scenario: "automate-cases", title: "Linked", suiteId, caseIds: [caseId] })).id);
  assert.deepEqual([job.status, job.errorCode], ["failed", "worktree-tampered"], JSON.stringify(job));
  assert.deepEqual(job.output, null, "no files or patch are offered for review");
  const failed = listJobEvents(db, job.id).find((event) => event.code === "failed");
  assert.deepEqual(failed?.detail, { code: "worktree-tampered" });
  assert.equal(await readFile(secret, "utf8"), "OUTSIDE BYTES\n");
  await agent.reject(job.id);
  assert.equal(await stat(job.worktree!).then(() => true, () => false), false, "reject removes the worktree");
});
