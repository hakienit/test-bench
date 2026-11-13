// The shared path of AI text jobs over requirement or case text (ADR 0040, reused by TB-061d): the gate, the split into
// model calls and the call loop with budget and cancel. Pure apart from the settings it reads.
import { AgentError } from "@test-bench/agent";
import { aiEnabled, type Db, documentsAllowed, InputError } from "@test-bench/core";

/** Only Claude Code receives requirement text (TB-058 Q14). */
export function claudeOnly(agent: unknown) {
  if (agent !== undefined && agent !== "claude") throw new InputError("agent", "claude-only");
}

/**
 * The start gate after the input checks, in the contract's order: the notice ticked for this start, the selection within
 * the size limits, the workspace AI switch and, on hosted instances, the admin's documents switch.
 */
export function textJobGate(options: { db: Db; hosted: boolean; noticeConfirmed: unknown; tooLarge: boolean }) {
  if (options.noticeConfirmed !== true) throw new InputError("notice", "notice-not-confirmed");
  if (options.tooLarge) throw new InputError("requirements", "too-large");
  if (!aiEnabled(options.db)) throw new InputError("ai", "ai-disabled");
  if (options.hosted && !documentsAllowed(options.db)) throw new InputError("ai", "documents-off");
}

export const BATCH_LIMITS = { perCall: 30_000, maxItems: 5, total: 300_000 };

/**
 * Items in order into calls of at most `perCall` characters and `maxItems` items. `tooLarge` when one item exceeds a call
 * or all of them the total; the batches are then not meant to run.
 */
export function splitBatches<T extends { characters: number }>(items: T[], limits = BATCH_LIMITS): { batches: T[][]; characters: number; tooLarge: boolean } {
  const batches: T[][] = [];
  let size = 0;
  let characters = 0;
  for (const item of items) {
    characters += item.characters;
    const last = batches.at(-1);
    if (last && last.length < limits.maxItems && size + item.characters <= limits.perCall) {
      last.push(item);
      size += item.characters;
    } else {
      batches.push([item]);
      size = item.characters;
    }
  }
  return { batches, characters, tooLarge: characters > limits.total || items.some((item) => item.characters > limits.perCall) };
}

export type StopReason = null | "budget" | "cancelled";

/** Budget left in whole cents, rounded down so a call never gets more than the job has; the CLI takes the value as text. */
export const remainingCents = (budgetUsd: number, spentUsd: number) => Math.floor((budgetUsd - spentUsd) * 100 + 1e-6) / 100;

/**
 * Runs the calls one after another. Before each call it stops when the job is cancelled or less than a cent of the budget
 * is left; a call that fails is reported to `receive` with its code and the next one runs. What a failed call spent (the
 * CLI reports it) counts as well; a call the CLI ended for its budget stops the job. `call` gets the budget left, so no
 * call can spend more than the job has.
 */
export async function runBatches<B>(options: {
  batches: B[];
  budgetUsd: number;
  signal: AbortSignal;
  call: (batch: B, remainingUsd: number) => Promise<{ output: unknown; costUsd: number }>;
  receive: (index: number, outcome: { output: unknown; costUsd: number } | { error: string; costUsd: number }) => void;
}): Promise<{ spentUsd: number; stopReason: StopReason }> {
  let spentUsd = 0;
  for (const [index, batch] of options.batches.entries()) {
    if (options.signal.aborted) return { spentUsd, stopReason: "cancelled" };
    const remaining = remainingCents(options.budgetUsd, spentUsd);
    if (remaining < 0.01) return { spentUsd, stopReason: "budget" };
    let outcome: { output: unknown; costUsd: number };
    try {
      outcome = await options.call(batch, remaining);
    } catch (error) {
      const costUsd = error instanceof AgentError ? error.costUsd : 0;
      spentUsd += costUsd;
      if (options.signal.aborted) return { spentUsd, stopReason: "cancelled" };
      const code = error instanceof AgentError ? error.message : "agent-failed";
      options.receive(index, { error: code, costUsd });
      if (code === "agent-budget-exceeded") return { spentUsd, stopReason: "budget" };
      continue;
    }
    spentUsd += outcome.costUsd;
    options.receive(index, outcome);
  }
  return { spentUsd, stopReason: null };
}
