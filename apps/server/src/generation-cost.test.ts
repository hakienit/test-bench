import assert from "node:assert/strict";
import { test } from "node:test";
import { generationCost } from "./generation.ts";

test("generationCost: below 3 generations no number, the count still shows", () => {
  assert.deepEqual(generationCost([], 4), { generations: 0, perRequirementUsd: null, estimateUsd: null });
  assert.deepEqual(generationCost([0.1, 0.2], 4), { generations: 2, perRequirementUsd: null, estimateUsd: null });
});

test("generationCost: an odd count takes the middle value of the sorted costs", () => {
  assert.deepEqual(generationCost([0.05, 0.01, 0.03], 2), { generations: 3, perRequirementUsd: 0.03, estimateUsd: 0.06 });
});

test("generationCost: an even count takes the mean of the two middle values", () => {
  assert.deepEqual(generationCost([0.1, 0.04, 0.01, 0.02], 3), { generations: 4, perRequirementUsd: 0.03, estimateUsd: 0.09 });
});

test("generationCost: the per-requirement median is rounded first and the estimate multiplies the rounded value", () => {
  // Median 0.0294: rounded 0.029 x 50 = 1.45; multiplying first would give 1.47.
  assert.deepEqual(generationCost([0.0294, 0.02, 0.04], 50), { generations: 3, perRequirementUsd: 0.029, estimateUsd: 1.45 });
});
