import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createProject, listAudit, openDb, prepareDataDir } from "@test-bench/core";

// TB-072 criterion 5 (ADR 0056): the commands that write name the command line as the actor: kind "cli", no id, no name.

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/test-bench.mjs");

test("AC5: `ingest` and `secrets import` write audit rows with actor {kind: cli, id: null, name: \"\"}", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb072-cli-"));
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    const db = openDb(dataDir);
    const project = createProject(db, { name: "Shop" });
    const before = listAudit(db, 500).length;
    db.close();
    const report = join(base, "junit.xml");
    await writeFile(report, '<testsuite><testcase name="A01 checkout" time="1"/></testsuite>');
    const envFile = join(base, ".env");
    await writeFile(envFile, "SHOP_TOKEN=cli-actor-secret-value\n");

    const ingest = spawnSync(process.execPath, [BIN, "ingest", "--project", "shop", "--file", report, "--data-dir", dataDir], { encoding: "utf8", timeout: 60_000 });
    assert.equal(ingest.status, 0, ingest.stderr);
    const secrets = spawnSync(process.execPath, [BIN, "secrets", "import", "--project", "shop", "--env-file", envFile, "--data-dir", dataDir, "--passphrase-stdin"], { encoding: "utf8", input: "a passphrase for the test\n", timeout: 60_000 });
    assert.equal(secrets.status, 0, secrets.stderr);

    const read = openDb(dataDir);
    try {
      const fresh = listAudit(read, 500).slice(0, listAudit(read, 500).length - before);
      const actions = fresh.map((entry) => entry.action).sort();
      assert.ok(actions.includes("run.ingest") && actions.includes("secret.create"), "rows written: " + actions.join(","));
      for (const entry of fresh) {
        assert.deepEqual(entry.actor, { kind: "cli", id: null, name: "" }, entry.action);
        assert.equal(entry.projectId, project.id, entry.action);
      }
    } finally {
      read.close();
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
