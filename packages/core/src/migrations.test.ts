import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCase, createCycle, createProject, createRun, cycleItems, getCase, getRun, listRoles, MIGRATIONS, openDb, prepareDataDir } from "./index.ts";

test("v6 to v8 upgrade a v5 database: existing rows get the defaults and a backup is kept", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-migrate-"));
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    // A v5 database with data: today's schema without the v6 and v7 columns and the v8 account tables.
    let db = openDb(dataDir);
    const project = createProject(db, { name: "Old" });
    const item = createCase(db, project.id, { key: "M01", title: "Old case", steps: [{ action: "a", expected: "b" }] });
    const cycle = createCycle(db, project.id, { name: "Old cycle", caseIds: [item.id] });
    const run = createRun(db, { projectId: project.id, suiteId: null, label: "Old run" });
    db.exec(
      "DROP TABLE project_members; DROP TABLE roles; DROP TABLE sessions; DROP TABLE users;" +
        "ALTER TABLE cycle_items DROP COLUMN step_results; ALTER TABLE cases DROP COLUMN owner; ALTER TABLE runs DROP COLUMN options; PRAGMA user_version = 5;",
    );
    db.close();

    db = openDb(dataDir);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, MIGRATIONS.length);
    assert.deepEqual(cycleItems(db, cycle.id)[0]!.stepResults, []);
    assert.equal(getCase(db, item.id).owner, "");
    assert.deepEqual(getRun(db, run.id).options, {});
    assert.deepEqual(listRoles(db).map((role) => role.id), ["lead", "member", "viewer"]);
    db.close();
    const backups = await readdir(join(dataDir, "backups"));
    assert.equal(backups.length, 1);
    assert.match(backups[0]!, /^bench\.db\.v5-\d{14}\.bak$/);

    // A database written by a newer Test Bench is refused, not changed.
    db = openDb(dataDir);
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
    db.close();
    assert.throws(() => openDb(dataDir), /database-newer-than-app/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
