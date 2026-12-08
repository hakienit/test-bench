import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJob, createProject, deleteProject, getJob, InputError, openDb, prepareDataDir, searchAudit, updateJob, withActor } from "./index.ts";

test("TB-054b: createJob stores a queued author-cases job and merges the detail into its audit row", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-jobs-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const projectId = createProject(db, { name: "Jobs" }).id;
    const other = createProject(db, { name: "Other" }).id;
    const start = { projectId, title: "Author", provider: "claude-restricted-browser", agent: "claude", input: { environmentId: "e", caseIds: ["c"] } };
    const plain = createJob(db, { ...start, scenario: "automate-cases" });
    assert.equal(plain.status, "running");
    // Criterion 11: the starting account is the row's actor.
    const tester = { kind: "account" as const, id: "acc-1", name: "Tester" };
    const queued = withActor(tester, () =>
      createJob(db, {
        ...start,
        scenario: "author-cases",
        status: "queued",
        // A detail never re-scopes the row or rewrites the job's own keys.
        detail: { environmentId: "env-1", environment: "Staging", caseKeys: "ORD-01,ORD-02", projectId: other, scenario: "x" },
      }),
    );
    assert.equal(getJob(db, queued.id).status, "queued");
    assert.equal(queued.scenario, "author-cases");
    // An unexpected status from an untyped caller is stored as running, never as itself.
    assert.equal(createJob(db, { ...start, scenario: "author-cases", status: "review" as never }).status, "running");
    const row = searchAudit(db, { action: "agent.start" }).find((entry) => entry.target === queued.id)!;
    assert.deepEqual(row.detail, {
      environmentId: "env-1",
      environment: "Staging",
      caseKeys: "ORD-01,ORD-02",
      projectId,
      scenario: "author-cases",
      provider: "claude-restricted-browser",
      agent: "claude",
    });
    assert.equal(row.projectId, projectId);
    assert.deepEqual(row.actor, tester);
    assert.deepEqual(searchAudit(db, { action: "agent.start" }).find((entry) => entry.target === plain.id)!.detail, {
      projectId,
      scenario: "automate-cases",
      provider: "claude-restricted-browser",
      agent: "claude",
    });
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("TB-054b: a project with a queued job cannot be deleted, as with a running one", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-jobs-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const projectId = createProject(db, { name: "Busy" }).id;
    const job = createJob(db, { projectId, scenario: "author-cases", title: "Author", provider: "p", agent: "claude", input: {}, status: "queued" });
    // The queue still holds the id: a delete would cascade the row away under it.
    assert.throws(() => deleteProject(db, projectId), (e: unknown) => e instanceof InputError && e.code === "project-busy");
    updateJob(db, job.id, { status: "cancelled" });
    deleteProject(db, projectId);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
