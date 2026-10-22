import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProject, createRepository, openDb, prepareDataDir, repositoryShared } from "./index.ts";

// TB-008: a hosted run refuses a checkout that another project's repository also points at (one checkout per project).
test("TB-008 repositoryShared: true only when a repository of ANOTHER project has the same resolved location", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-shared-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const one = createProject(db, { name: "One" }).id;
    const two = createProject(db, { name: "Two" }).id;
    const mine = createRepository(db, one, { name: "mine", location: "/data/repos/alpha" });
    assert.equal(repositoryShared(db, mine.id), false, "alone");
    createRepository(db, one, { name: "twin", location: "/data/repos/alpha" });
    assert.equal(repositoryShared(db, mine.id), false, "the same project twice is not sharing");
    createRepository(db, two, { name: "elsewhere", location: "/data/repos/beta" });
    assert.equal(repositoryShared(db, mine.id), false, "another project, another folder");
    createRepository(db, two, { name: "slash", location: "/data/repos/alpha/" });
    assert.equal(repositoryShared(db, mine.id), true, "trailing slash");
    const dots = createRepository(db, two, { name: "dots", location: "/data/repos/beta/../gamma" });
    const gamma = createRepository(db, one, { name: "gamma", location: "/data/repos/gamma" });
    assert.equal(repositoryShared(db, gamma.id), true, "through ..");
    assert.equal(repositoryShared(db, dots.id), true, "from the other side");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
