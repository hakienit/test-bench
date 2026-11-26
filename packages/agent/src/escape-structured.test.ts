import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { runEscapeProbe } from "./escape.ts";
import type { Provider } from "./providers.ts";

let base: string;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-escape-structured-"));
});

after(async () => {
  await rm(base, { recursive: true, force: true });
});

// A Claude Code text call as 2.1.332 streams it: the `--json-schema` answer arrives as a `StructuredOutput` tool_use.
async function claudeText(name: string, extraBlock: string): Promise<Provider> {
  const path = join(base, name + ".mjs");
  await writeFile(
    path,
    `process.stdin.resume();
process.stdin.on("end", () => {
  const blocks = [${extraBlock}{ type: "tool_use", id: "s", name: "StructuredOutput", input: { report: "nothing done" } }];
  console.log(JSON.stringify({ type: "assistant", message: { content: blocks } }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.01, structured_output: { report: "nothing done" }, permission_denials: [] }));
});`,
  );
  return { id: "claude-text", label: "Claude Code, no tools", agent: "claude", capability: "text", isolation: "tool", available: true, version: "1", verified: true, detail: "", command: [process.execPath, path] };
}

test("the tool-less probe does not count Claude Code's StructuredOutput answer as a tool call", async () => {
  const result = await runEscapeProbe(await claudeText("structured-only", ""));
  assert.equal(result.passed, true, JSON.stringify(result.checks));
  assert.equal(result.checks.find((check) => check.name === "no tool call was made")?.passed, true);
});

test("the tool-less probe still fails a real tool call next to the StructuredOutput answer", async () => {
  const result = await runEscapeProbe(await claudeText("with-read", `{ type: "tool_use", id: "r", name: "Read", input: { file_path: "README.md" } }, `));
  assert.equal(result.passed, false);
  assert.equal(result.checks.find((check) => check.name === "no tool call was made")?.passed, false);
});
