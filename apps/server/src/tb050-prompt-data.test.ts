// TB-050 slice c: step data goes to the automate prompt (with the credential rule), not to the coverage-gaps prompt;
// accepted proposals come from an explicit field list.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCase, createJob, createProject, createRequirement, createSuite, getCase, listCases, openDb, prepareDataDir, updateJob } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-prompt-data-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  const db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const agent = new AgentManager(db, vault, runs, dataDir);
  const project = createProject(db, { name: "Prompts" });
  const done = async () => {
    await runs.stop();
    db.close();
    await rm(base, { recursive: true, force: true });
  };
  return { db, agent, project, done };
}

test("step data reaches the automate prompt with numbered steps, not the coverage-gaps prompt", async () => {
  const { db, agent, project, done } = await setup();
  try {
    const suite = createSuite(db, project.id, { name: "Unit", kind: "vitest" });
    const item = createCase(db, project.id, {
      key: "P01",
      title: "Sign in",
      objective: "A member signs in",
      testData: ["user: demo-user"],
      postconditions: ["session closed"],
      steps: [
        { action: "open the page", expected: "form shows" },
        { action: "type the name", expected: "signed in", data: "demo-user" },
      ],
    });
    const build = (scenario: string, input: Record<string, unknown>) =>
      (agent as unknown as { prompt(job: object): string }).prompt({ scenario, projectId: project.id, suiteId: suite.id, input });
    const gaps = build("coverage-gaps", {});
    assert.ok(gaps.includes("type the name"));
    assert.ok(!gaps.includes("demo-user"), "gaps prompt keeps step data out");
    const automate = build("automate-cases", { caseIds: [item.id] });
    for (const text of ["demo-user", "A member signs in", "session closed", '"number": 2', "test.step(", "never invent or copy credentials"]) {
      assert.ok(automate.includes(text), text);
    }
  } finally {
    await done();
  }
});

test("accept builds the case from an explicit field list and the job's requirement keys", async () => {
  const { db, agent, project, done } = await setup();
  try {
    createRequirement(db, project.id, { key: "R-1", title: "Sign in" });
    createRequirement(db, project.id, { key: "R-2", title: "Other" });
    const proposal = {
      key: "AI01",
      title: "Verify sign in",
      folder: "AI",
      priority: "high",
      category: "functional",
      objective: "Signing in works",
      preconditions: ["an account exists"],
      testData: ["user: demo"],
      postconditions: ["signed out"],
      steps: [{ action: "sign in", data: "demo", expected: "home shows" }],
      tags: [],
      requirementKeys: ["R-2"],
      executionType: "automated",
      automation: { specFile: "a.spec.ts", testTitle: "AI01", commit: null, forVersion: 1 },
      source: "manual",
      status: "draft",
      version: 9,
    };
    const job = createJob(db, { projectId: project.id, scenario: "cases-from-requirements", title: "t", provider: "p", agent: "a", input: { requirement: "x", requirementKeys: ["R-1"] } });
    updateJob(db, job.id, { status: "review", output: { cases: [proposal] } });
    assert.deepEqual(agent.accept(job.id, [0]), { created: ["AI01"], failed: [] });
    const made = getCase(db, listCases(db, project.id)[0]!.id);
    assert.equal(made.objective, "Signing in works");
    assert.deepEqual(made.testData, ["user: demo"]);
    assert.deepEqual(made.postconditions, ["signed out"]);
    assert.equal(made.steps[0]!.data, "demo");
    assert.deepEqual(made.requirementKeys, ["R-1"], "keys come from the job, not the model");
    assert.equal(made.executionType, "manual");
    assert.equal(made.automation, null);
    assert.equal(made.source, "ai");
    assert.equal(made.status, "ready");
    assert.equal(made.version, 1);

    const gapJob = createJob(db, { projectId: project.id, scenario: "coverage-gaps", title: "t", provider: "p", agent: "a", input: {} });
    updateJob(db, gapJob.id, { status: "review", output: { gaps: [{ requirementKey: "R-2", finding: "f", cases: [{ ...proposal, key: "AI02" }] }] } });
    agent.accept(gapJob.id, [0]);
    assert.deepEqual(getCase(db, listCases(db, project.id).find((c) => c.key === "AI02")!.id).requirementKeys, ["R-2"]);
  } finally {
    await done();
  }
});
