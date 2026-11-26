import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { type Actor, audit, createProject, currentActor, openDb, prepareDataDir, searchAudit, withActor } from "./index.ts";

const ann: Actor = { kind: "account", id: "u-1", name: "ann" };
const bob: Actor = { kind: "account", id: "u-2", name: "bob" };

test("withActor: the inner actor wins while it runs, the outer one comes back, outside is system", () => {
  assert.deepEqual(currentActor(), { kind: "system", id: null, name: "" });
  withActor(ann, () => {
    assert.equal(currentActor().name, "ann");
    assert.equal(
      withActor(bob, () => currentActor().name),
      "bob",
    );
    assert.equal(currentActor().name, "ann");
  });
  assert.equal(currentActor().kind, "system");
});

test("withActor: a promise chain started inside keeps its actor after withActor returned, and interleaved work keeps its own", async () => {
  let later!: Promise<string>;
  withActor(ann, () => {
    later = sleep(10).then(() => currentActor().name);
  });
  assert.equal(currentActor().kind, "system");
  assert.equal(await later, "ann");

  const seen: string[] = [];
  const work = (actor: Actor, wait: number) =>
    withActor(actor, async () => {
      await sleep(wait);
      seen.push(currentActor().name);
      await sleep(wait);
      seen.push(currentActor().name);
    });
  await Promise.all([work(ann, 5), work(bob, 7)]);
  assert.deepEqual(seen.sort(), ["ann", "ann", "bob", "bob"]);
  assert.equal(currentActor().kind, "system");
});

test("audit: writes the actor and the project, from the detail or a project target; rows cannot change", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-audit-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const project = withActor(ann, () => createProject(db, { name: "P" }));
    withActor({ kind: "local", id: null, name: "" }, () => audit(db, "case.create", "c-1", { projectId: project.id }));
    audit(db, "quarantine.set", project.id, { caseKey: "A-1" });
    audit(db, "role.create", "r-1");
    const [role, quarantine, kase, created] = searchAudit(db, { limit: 4 });
    assert.deepEqual([created!.actor, created!.projectId], [ann, project.id]);
    assert.deepEqual([kase!.actor, kase!.projectId], [{ kind: "local", id: null, name: "" }, project.id]);
    assert.deepEqual([quarantine!.actor!.kind, quarantine!.projectId], ["system", project.id]);
    assert.equal(role!.projectId, null);
    assert.deepEqual(searchAudit(db, { projectId: project.id, action: "quarantine." }).map((entry) => entry.action), ["quarantine.set"]);
    assert.deepEqual(searchAudit(db, { actor: "ANN" }).map((entry) => entry.action), ["project.create"]);
    assert.deepEqual(searchAudit(db, { actorKind: "system" }).map((entry) => entry.action), ["role.create", "quarantine.set"]);
    assert.throws(() => searchAudit(db, { actorKind: "robot" }), { field: "actorKind", code: "invalid" });
    assert.throws(() => searchAudit(db, { actor: "" }), { field: "actor", code: "invalid" });
    assert.deepEqual(searchAudit(db, { before: role!.id }).length, 3);
    assert.throws(() => searchAudit(db, { limit: 501 }), { field: "limit", code: "invalid" });
    assert.throws(() => searchAudit(db, { action: "run%" }), { field: "action", code: "invalid" });
    assert.throws(() => db.prepare("UPDATE audit_log SET action = 'x'").run(), /audit-append-only/);
    assert.throws(() => db.prepare("DELETE FROM audit_log").run(), /audit-append-only/);
    const plan = (db.prepare("EXPLAIN QUERY PLAN SELECT id FROM audit_log WHERE project_id = ? AND id < ? ORDER BY id DESC LIMIT 100").all(project.id, 10) as Array<{ detail: string }>)
      .map((row) => row.detail)
      .join("\n");
    assert.match(plan, /USING (COVERING )?INDEX audit_log_project/);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
