import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createEnvironment, createProject, listAudit, openDb, prepareDataDir } from "@test-bench/core";
import { MemoryProvider, PassphraseProvider, passphraseSalt, Vault, VaultError } from "./index.ts";

const CANARY = "canary-7f3e1b9c-do-not-leak";

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "tb-vault-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  const db = openDb(dataDir);
  return { base, dataDir, db };
}

test("stores secrets encrypted, lists metadata only and resolves environment overrides", async () => {
  const { base, dataDir, db } = await setup();
  try {
    const keys = new MemoryProvider();
    const vault = Vault.open(db, keys);
    const project = createProject(db, { name: "P" });
    const env = createEnvironment(db, project.id, { name: "dev", baseUrl: "https://dev.example.test" });

    vault.set({ projectId: project.id, name: "API_TOKEN", value: "project-" + CANARY });
    const scoped = vault.set({ projectId: project.id, environmentId: env.id, name: "API_TOKEN", value: "env-" + CANARY });
    const rotated = vault.set({ projectId: project.id, environmentId: env.id, name: "API_TOKEN", value: "env2-" + CANARY });
    assert.equal(rotated.id, scoped.id);
    assert.equal(rotated.version, 2);

    const listed = JSON.stringify(vault.list(project.id));
    assert.ok(!listed.includes(CANARY));
    assert.ok(!listed.includes("sealed"));

    assert.equal(vault.resolve(project.id, env.id, ["API_TOKEN"]).get("API_TOKEN")?.value, "env2-" + CANARY);
    assert.equal(vault.resolve(project.id, null, ["API_TOKEN"]).get("API_TOKEN")?.value, "project-" + CANARY);
    assert.equal(vault.resolve(project.id, null, ["OTHER"]).size, 0);

    // Reopening with the same key works; audit entries never carry values.
    assert.equal(Vault.open(db, keys).resolve(project.id, env.id, ["API_TOKEN"]).size, 1);
    assert.ok(!JSON.stringify(listAudit(db, 500)).includes(CANARY));

    db.close();
    for (const file of await readdir(dataDir)) {
      const bytes = await readFile(join(dataDir, file));
      assert.ok(!bytes.includes(Buffer.from(CANARY)), file + " holds the plaintext");
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a ciphertext moved to another row does not decrypt", async () => {
  const { base, db } = await setup();
  try {
    const vault = Vault.open(db, new MemoryProvider());
    const a = createProject(db, { name: "A" });
    const b = createProject(db, { name: "B" });
    vault.set({ projectId: a.id, name: "TOKEN", value: CANARY });
    vault.set({ projectId: b.id, name: "TOKEN", value: "other" });
    db.prepare("UPDATE secrets SET sealed = (SELECT sealed FROM secrets WHERE project_id = ?) WHERE project_id = ?").run(
      a.id,
      b.id,
    );
    assert.throws(() => vault.resolve(b.id, null, ["TOKEN"]));
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("refuses to open without the right master key", async () => {
  const { base, db } = await setup();
  try {
    Vault.open(db, new MemoryProvider());
    assert.throws(() => Vault.open(db, new MemoryProvider()), (e: unknown) => e instanceof VaultError && e.message === "VAULT_KEY_MISSING");
    const wrong = new MemoryProvider();
    wrong.create();
    assert.throws(() => Vault.open(db, wrong), (e: unknown) => e instanceof VaultError && e.message === "VAULT_KEY_WRONG");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("passphrase provider derives the same key from the same passphrase and salt", async () => {
  const { base, db } = await setup();
  try {
    const salt = passphraseSalt(db);
    assert.deepEqual(passphraseSalt(db), salt);
    Vault.open(db, new PassphraseProvider("correct horse battery", salt));
    assert.ok(Vault.open(db, new PassphraseProvider("correct horse battery", salt)));
    assert.throws(() => Vault.open(db, new PassphraseProvider("wrong horse battery", salt)), VaultError);
    assert.throws(() => new PassphraseProvider("short", salt));
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("rejects invalid names, kinds, empty and oversized values", async () => {
  const { base, db } = await setup();
  try {
    const vault = Vault.open(db, new MemoryProvider());
    const p = createProject(db, { name: "P" });
    assert.throws(() => vault.set({ projectId: p.id, name: "lower", value: "x" }));
    assert.throws(() => vault.set({ projectId: p.id, name: "OK", kind: "exe", value: "x" }));
    assert.throws(() => vault.set({ projectId: p.id, name: "OK", value: "" }));
    assert.throws(() => vault.set({ projectId: p.id, name: "OK", value: "x".repeat(64 * 1024 + 1) }));
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
