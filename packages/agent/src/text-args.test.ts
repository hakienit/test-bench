import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentArgs, runAgent } from "./agents.ts";
import { PROPOSALS_SCHEMA } from "./document-cases.ts";

const claude = { id: "claude-text", agent: "claude" as const, capability: "text" as const, command: ["claude"] };

test("TB-058 criterion 36: a Claude text job gets exactly these arguments: no tools, no settings, no MCP, no session, 3 turns, schema, budget", () => {
  const args = agentArgs({ provider: claude, prompt: "p", schema: PROPOSALS_SCHEMA, budgetUsd: 1.5, signal: new AbortController().signal }, { schema: "s", answer: "a" }, "text");
  assert.deepEqual(args, [
    "-p",
    "--output-format",
    "json",
    "--strict-mcp-config",
    "--setting-sources",
    "",
    "--no-session-persistence",
    "--max-budget-usd",
    "1.5",
    "--tools",
    "",
    "--permission-mode",
    "dontAsk",
    "--max-turns",
    "3",
    "--json-schema",
    JSON.stringify(PROPOSALS_SCHEMA),
  ]);
  const withModel = agentArgs({ provider: claude, prompt: "p", model: "sonnet", signal: new AbortController().signal }, { schema: "s", answer: "a" }, "text");
  assert.deepEqual(withModel.slice(0, 9), ["-p", "--output-format", "json", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence", "--model", "sonnet"]);
});

test("TB-058 criterion 37: with a scratch root the text job runs in an empty folder under it, removed afterwards", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-text-args-"));
  try {
    const root = join(base, "data", "tmp");
    const record = join(base, "record.json");
    const script = join(base, "agent.mjs");
    await writeFile(
      script,
      `import { readdirSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(record)}, JSON.stringify({ cwd: process.cwd(), files: readdirSync(".") }));
console.log(JSON.stringify({ proposals: [] }));`,
    );
    const result = await runAgent({
      provider: { id: "script-text", agent: "script", capability: "text", command: [process.execPath, script] },
      prompt: "p",
      signal: new AbortController().signal,
      scratchRoot: root,
    });
    assert.deepEqual(result.output, { proposals: [] });
    const seen = JSON.parse(await readFile(record, "utf8")) as { cwd: string; files: string[] };
    assert.ok(seen.cwd.startsWith(root), seen.cwd);
    assert.deepEqual(seen.files, []);
    assert.deepEqual(await readdir(root), [], "the scratch folder is gone");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("a Claude call that fails or stops for its budget still reports what it spent", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-text-cost-"));
  try {
    for (const [answer, code] of [
      [{ type: "result", is_error: true, subtype: "error_max_budget_usd", total_cost_usd: 0.42 }, "agent-budget-exceeded"],
      [{ type: "result", is_error: true, subtype: "error_during_execution", total_cost_usd: 0.3 }, "agent-failed"],
      [{ type: "result", is_error: false, total_cost_usd: 0.2 }, "agent-output-invalid"],
    ] as const) {
      const script = join(base, code + ".mjs");
      await writeFile(script, `process.stdin.resume(); process.stdin.on("end", () => console.log(${JSON.stringify(JSON.stringify(answer))}));`);
      await assert.rejects(
        runAgent({ provider: { id: "claude-text", agent: "claude", capability: "text", command: [process.execPath, script] }, prompt: "p", signal: new AbortController().signal, scratchRoot: join(base, "tmp") }),
        (error: Error & { costUsd?: number }) => error.message === code && error.costUsd === answer.total_cost_usd,
      );
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
