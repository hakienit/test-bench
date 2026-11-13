import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentError } from "@test-bench/agent";
import { remainingCents, runBatches, splitBatches } from "./text-batches.ts";

// ADR 0040: the call loop of AI text jobs. Calls are stand-ins; what matters is the money and the stop reasons.
type Outcome = { output: unknown; costUsd: number } | { error: string; costUsd: number };

async function loop(budgetUsd: number, answers: Array<number | AgentError>, signal = new AbortController().signal) {
  const asked: number[] = [];
  const received: Array<[number, Outcome]> = [];
  const result = await runBatches({
    batches: answers,
    budgetUsd,
    signal,
    call: async (answer, remainingUsd) => {
      asked.push(remainingUsd);
      if (answer instanceof AgentError) throw answer;
      return { output: {}, costUsd: answer };
    },
    receive: (index, outcome) => received.push([index, outcome]),
  });
  return { ...result, asked, received };
}

test("a failed call's reported cost counts toward the budget and reaches receive", async () => {
  const run = await loop(1, [new AgentError("agent-failed", 0.6), new AgentError("agent-output-invalid", 0.395), 0.1]);
  assert.deepEqual(run.asked, [1, 0.4], "the second call gets what is left, in whole cents; no third call");
  assert.deepEqual(run.received, [
    [0, { error: "agent-failed", costUsd: 0.6 }],
    [1, { error: "agent-output-invalid", costUsd: 0.395 }],
  ]);
  assert.equal(run.stopReason, "budget");
  assert.ok(Math.abs(run.spentUsd - 0.995) < 1e-9);
});

test("a call the CLI ends for its budget stops the job with its cost", async () => {
  const run = await loop(2, [0.25, new AgentError("agent-budget-exceeded", 1.75), 0.1]);
  assert.deepEqual(run.asked, [2, 1.75]);
  assert.equal(run.stopReason, "budget");
  assert.equal(run.spentUsd, 2);
  assert.deepEqual(run.received.at(-1), [1, { error: "agent-budget-exceeded", costUsd: 1.75 }]);
});

test("remaining budget is whole cents rounded down; under a cent left stops before the call", async () => {
  assert.equal(remainingCents(2, 0.2), 1.8);
  assert.equal(remainingCents(1, 0.71), 0.29);
  assert.equal(remainingCents(1, 0.9999999), 0);
  const run = await loop(1, [0.995, 0.1]);
  assert.deepEqual(run.asked, [1]);
  assert.equal(run.stopReason, "budget");
});

test("cancel stops before the next call; split and size limits", async () => {
  const controller = new AbortController();
  const run = await runBatches({
    batches: [1, 2, 3],
    budgetUsd: 5,
    signal: controller.signal,
    call: async () => (controller.abort(), { output: {}, costUsd: 0.1 }),
    receive: () => undefined,
  });
  assert.equal(run.stopReason, "cancelled");
  assert.deepEqual(
    splitBatches([20_000, 10_000, 1, 1, 1, 1, 1, 1].map((characters) => ({ characters }))).batches.map((batch) => batch.length),
    [2, 5, 1],
  );
  assert.equal(splitBatches([{ characters: 30_001 }]).tooLarge, true);
  assert.equal(splitBatches([{ characters: 30_000 }]).tooLarge, false);
});
