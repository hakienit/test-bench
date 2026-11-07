import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProject, createRun, createSuite, openDb, prepareDataDir, type RunRecord, saveResults, updateRunStatus } from "@test-bench/core";
import { renderHtml } from "@test-bench/reports";
import type { ApiContext } from "./api.ts";
import { shownRun } from "./api.ts";
import { buildReportData } from "./report-data.ts";

test("TB-052 AC28: a formal run report prints environment, app version, test commit, case key, version and steps; an external account gets the shownRun subset", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-report-trace-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const project = createProject(db, { name: "Shop" });
    const suite = createSuite(db, project.id, { name: "UI", kind: "playwright" });
    const record: RunRecord = {
      environment: { id: "e1", name: "staging", baseUrl: "https://staging.example.test/", production: true },
      appVersion: { version: "1.2.3", commit: "abc1234" },
      testCommit: { sha: "a".repeat(40), dirty: true },
      notFound: ["K9"],
    };
    const run = createRun(db, { projectId: project.id, suiteId: suite.id, label: "UI", record });
    updateRunStatus(db, run.id, "running");
    const steps = [{ number: 1, title: "Open the cart", status: "passed" as const, durationMs: 4 }, { number: 2, title: "Pay by card", status: "failed" as const, durationMs: 9, error: "declined" }];
    saveResults(db, run.id, [{ caseId: "UI01-AAAAAA", title: "UI01 pays", file: "e2e/a.spec.ts", status: "failed", durationMs: 5, retries: 0, flaky: false, errorCode: "assertion-failed", message: "boom", caseKey: "UI01", caseVersion: 3, steps }]);
    updateRunStatus(db, run.id, "failed");

    const html = (shownRecord?: Parameters<typeof buildReportData>[1]["shownRecord"]) =>
      renderHtml("run", "formal", buildReportData(db, { projectId: project.id, kind: "run", runId: run.id, shownRecord }));
    const person = html();
    for (const expected of ["staging", "https://staging.example.test/", "1.2.3 (abc1234)", "a".repeat(40) + " (uncommitted changes)", "K9", "UI01", "version 3", "Pay by card", "declined"])
      assert.ok(person.includes(expected), expected);
    assert.match(person, /Production<\/td><td>yes/);

    const external = html((r) => shownRun({ db, user: { id: "client", kind: "external", admin: false } } as unknown as ApiContext, r).record);
    assert.ok(external.includes("staging") && external.includes("K9") && external.includes("Pay by card"));
    for (const hidden of ["https://staging.example.test/", "1.2.3", "abc1234", "a".repeat(40), "Production", "App version", "Test commit"]) assert.ok(!external.includes(hidden), hidden);

    // A run made before the record existed says so.
    db.prepare("UPDATE runs SET record = NULL WHERE id = ?").run(run.id);
    const old = buildReportData(db, { projectId: project.id, kind: "run", runId: run.id }).run!;
    assert.deepEqual([old.appVersion, old.testCommit, old.baseUrl, old.production, old.notFound], ["not recorded", "not recorded", null, null, []]);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
