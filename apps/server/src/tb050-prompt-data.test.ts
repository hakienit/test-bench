// TB-050 slice b: a step's test data never reaches an AI prompt until a credential rule exists (050c).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCase, createProject, createSuite, openDb, prepareDataDir } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";

test("step data stays out of the coverage-gaps and automate-cases prompts", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-prompt-data-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  const db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dataDir);
  const agent = new AgentManager(db, vault, runs, dataDir);
  try {
    const project = createProject(db, { name: "Prompts" });
    const suite = createSuite(db, project.id, { name: "Unit", kind: "vitest" });
    const item = createCase(db, project.id, {
      key: "P01",
      title: "Sign in",
      steps: [{ action: "type the password", expected: "signed in", data: "hunter2-SECRET" }],
    });
    const build = (scenario: string, input: Record<string, unknown>) =>
      (agent as unknown as { prompt(job: object): string }).prompt({ scenario, projectId: project.id, suiteId: suite.id, input });
    const gaps = build("coverage-gaps", {});
    const automate = build("automate-cases", { caseIds: [item.id] });
    for (const prompt of [gaps, automate]) {
      assert.ok(prompt.includes("type the password"), "the step action is still sent");
      assert.ok(!prompt.includes("hunter2-SECRET"), "the step data is not sent");
    }
  } finally {
    await runs.stop();
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
