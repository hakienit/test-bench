import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProject, createRepository, listAudit, openDb, prepareDataDir } from "@test-bench/core";
import { MemoryProvider, Vault } from "./index.ts";

const TOKEN = ["glpat", "canary-0c1d2e3f-do-not-leak"].join("-");
const USERNAME = "gitlab+deploy-token-4711";

test("repository credential: token and user name sealed together, bound to repository and version, never in secrets", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-vault-repository-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const vault = Vault.open(db, new MemoryProvider());
    const project = createProject(db, { name: "P" });
    const one = createRepository(db, project.id, { name: "one", location: "/data/repos/one" });
    const two = createRepository(db, project.id, { name: "two", location: "/data/repos/two" });

    const sealed = vault.sealRepositoryToken(one.id, 1, { token: TOKEN, username: USERNAME });
    const bytes = Buffer.from(sealed).toString("latin1");
    assert.ok(!bytes.includes(TOKEN) && !bytes.includes(USERNAME), "neither value is readable in the sealed bytes");
    assert.deepEqual(vault.openRepositoryToken(one.id, 1, sealed), { token: TOKEN, username: USERNAME });

    // Copied to another repository or replayed as another version, it does not open.
    assert.throws(() => vault.openRepositoryToken(two.id, 1, sealed));
    assert.throws(() => vault.openRepositoryToken(one.id, 2, sealed));
    // A suite secret's ciphertext cannot be opened as a repository credential either.
    vault.set({ projectId: project.id, name: "API_TOKEN", value: TOKEN });
    const secret = db.prepare("SELECT sealed FROM secrets").get() as { sealed: Uint8Array };
    assert.throws(() => vault.openRepositoryToken(one.id, 1, secret.sealed));

    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM secrets").get() as { n: number }).n, 1, "only the suite secret is in secrets");
    assert.deepEqual(vault.list(project.id).map((item) => item.name), ["API_TOKEN"]);
    const audit = JSON.stringify(listAudit(db));
    assert.ok(audit.includes("repository.token-resolve"));
    // TB-072: the row names its project, so a project filter finds it.
    const resolved = listAudit(db).filter((entry) => entry.action === "repository.token-resolve");
    assert.ok(resolved.length > 0 && resolved.every((entry) => entry.projectId === project.id && entry.detail.projectId === project.id), "token-resolve rows carry the project");
    assert.ok(!audit.includes(TOKEN) && !audit.includes(USERNAME), "audit entries hold neither value");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
