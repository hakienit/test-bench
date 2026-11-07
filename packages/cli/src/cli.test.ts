import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createCase, createProject, openDb, prepareDataDir } from "@test-bench/core";

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), "../bin/test-bench.mjs");

test("ingest stores a JUnit file and mcp serves it read-only over stdio", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-cli-"));
  try {
    const dataDir = await prepareDataDir(join(base, "data"));
    const db = openDb(dataDir);
    const project = createProject(db, { name: "Shop" });
    createCase(db, project.id, { key: "A01", title: "Checkout works", steps: [{ action: "Pay", expected: "Paid" }] });
    createCase(db, project.id, {
      key: "B01",
      title: "Paying works",
      objective: "Prove that paying works",
      testData: ["card 4242"],
      postconditions: ["Order stays paid"],
      riskKeys: ["RISK-1"],
      executionType: "automation_candidate",
      estimateMinutes: 10,
      steps: [{ action: "Pay", expected: "Paid", data: "card 4242" }, { action: "Check", expected: "Receipt shown" }],
    });
    db.close();
    const report = join(base, "junit.xml");
    await writeFile(report, '<testsuite><testcase name="A01 checkout" time="1"/><testcase name="A02 refund"><failure message="500"/></testcase></testsuite>');
    const out = execFileSync(process.execPath, [BIN, "ingest", "--project", "shop", "--file", report, "--label", "Nightly", "--data-dir", dataDir], {
      encoding: "utf8",
    });
    assert.match(out, /2 results \(junit\), 1 failed/);

    const child = spawn(process.execPath, [BIN, "mcp", "--data-dir", dataDir], { stdio: ["pipe", "pipe", "inherit"] });
    const lines = createInterface({ input: child.stdout });
    const answers: Array<Record<string, any>> = [];
    const next = () => new Promise<Record<string, any>>((done) => lines.once("line", (line) => done(JSON.parse(line))));
    const send = async (message: object) => {
      child.stdin.write(JSON.stringify(message) + "\n");
      const answer = await next();
      answers.push(answer);
      return answer;
    };
    const init = await send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
    assert.equal(init.result.protocolVersion, "2025-06-18");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const tools = await send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.ok(tools.result.tools.some((tool: { name: string }) => tool.name === "get_run"));
    const runs = await send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_runs", arguments: { project: "Shop" } } });
    const run = JSON.parse(runs.result.content[0].text)[0];
    assert.equal(run.label, "Nightly");
    const detail = await send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_run", arguments: { runId: run.id } } });
    assert.equal(JSON.parse(detail.result.content[0].text).failed[0].caseId, "A02");
    // TB-050: get_case carries the template fields and numbered steps with data (local only, so the link is included).
    const found = await send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "get_case", arguments: { project: "Shop", key: "B01" } } });
    const full = JSON.parse(found.result.content[0].text);
    assert.equal(full.objective, "Prove that paying works");
    assert.deepEqual([full.testData, full.postconditions, full.riskKeys, full.executionType, full.estimateMinutes], [["card 4242"], ["Order stays paid"], ["RISK-1"], "automation_candidate", 10]);
    assert.deepEqual(full.steps.map((item: { number: number; action: string; data: string }) => [item.number, item.action, item.data]), [[1, "Pay", "card 4242"], [2, "Check", ""]]);
    assert.equal(full.automation, null);
    const old = JSON.parse((await send({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "get_case", arguments: { project: "Shop", key: "A01" } } })).result.content[0].text);
    assert.deepEqual([old.objective, old.testData, old.executionType, old.estimateMinutes, old.automation], ["", [], "manual", null, null]);
    const missing = await send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_case", arguments: { project: "Shop", key: "Z99" } } });
    assert.equal(missing.result.isError, true);
    // Valid JSON that is not a request gets an error answer and the server keeps serving.
    for (const line of ["null", "5", "[]"]) {
      child.stdin.write(line + "\n");
      assert.equal((await next()).error.code, -32600);
    }
    assert.equal((await send({ jsonrpc: "2.0", id: 6, method: "tools/list" })).id, 6);
    child.stdin.end();
    await new Promise((done) => child.once("close", done));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
