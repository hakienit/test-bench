import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProject, getRun, importLegacyState, listResults, openDb, parseEnvFile, prepareDataDir } from "./index.ts";

test("imports legacy runs once, mapping statuses and outcomes", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-legacy-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const project = createProject(db, { name: "Legacy" });
    const state = {
      version: 1,
      runs: [
        {
          id: "RUN-20261020T062757517Z-5B466696",
          suite: "e2e",
          module: "leave",
          status: "failed",
          startedAt: "2026-10-20T06:27:57.517Z",
          durationMs: 60_000,
          errorCode: "suite-failed",
          outcomes: [
            { caseId: "AC01", title: "AC01 opens", status: "passed", durationMs: 10 },
            { caseId: "AC02", title: "AC02 times out", status: "timedOut", durationMs: 20, errorCode: "test-timeout" },
            { caseId: "AC03", title: "AC03 skipped", status: "skipped" },
          ],
        },
        { id: "not-a-run", startedAt: "x" },
      ],
    };
    assert.equal(importLegacyState(db, project.id, state), 1);
    assert.equal(importLegacyState(db, project.id, state), 0);
    const run = getRun(db, "RUN-20261020T062757517Z-5B466696");
    assert.equal(run.label, "e2e / leave");
    assert.equal(run.source, "legacy");
    assert.equal(run.durationMs, 60_000);
    assert.deepEqual([run.total, run.passed, run.failed, run.skipped], [3, 1, 1, 1]);
    assert.equal(listResults(db, run.id, { status: "failed" }).items[0]?.errorCode, "test-timeout");

    // A failure while saving results must not leave the run behind, or re-import would skip it by ID.
    const other = { runs: [{ ...state.runs[0], id: "RUN-20261021T062757517Z-5B466697" }] };
    db.exec("CREATE TEMP TRIGGER fail_results BEFORE INSERT ON results BEGIN SELECT RAISE(ABORT, 'boom'); END");
    assert.throws(() => importLegacyState(db, project.id, other), /boom/);
    assert.equal(db.prepare("SELECT 1 FROM runs WHERE id = ?").get(other.runs[0]!.id), undefined);
    db.exec("DROP TRIGGER fail_results");
    assert.equal(importLegacyState(db, project.id, other), 1);
    assert.equal(getRun(db, other.runs[0]!.id).total, 3);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});

test("parses .env files", () => {
  const values = parseEnvFile('# comment\nexport A_URL="https://x.test" \nB=plain # note\nC=\'quoted # kept\'\nbad line\n');
  assert.deepEqual([...values], [
    ["A_URL", "https://x.test"],
    ["B", "plain"],
    ["C", "quoted # kept"],
  ]);
});
