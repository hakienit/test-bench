import assert from "node:assert/strict";
import { test } from "node:test";
import { CASE_RULES, RULE_BASIS, type RuleCase, rulesText, ruleResults } from "./case-rules.ts";

const empty: RuleCase = { title: "", objective: "", preconditions: [], postconditions: [], testData: [], steps: [], requirementKeys: [], riskKeys: [] };
const met = (c: RuleCase) => Object.fromEntries(ruleResults(c).map((r) => [r.id, r.met]));

test("11 rules; computed 1, 2, 4, 5, 7 and tick boxes the rest", () => {
  assert.equal(CASE_RULES.length, 11);
  assert.deepEqual(CASE_RULES.filter((r) => r.check).map((r) => r.id), [1, 2, 4, 5, 7]);
  assert.ok(CASE_RULES.every((r) => r.basis in RULE_BASIS));
  assert.deepEqual(met(empty), { 1: false, 2: false, 3: null, 4: false, 5: false, 6: null, 7: false, 8: null, 9: null, 10: null, 11: null });
});

test("each computed rule turns on with its fields", () => {
  const step = { action: "a", expected: "b" };
  assert.equal(met({ ...empty, title: "T" })[1], false);
  assert.equal(met({ ...empty, title: "T", objective: " " })[1], false);
  assert.equal(met({ ...empty, title: "T", objective: "O" })[1], true);
  assert.equal(met({ ...empty, steps: [step] })[2], true);
  assert.equal(met({ ...empty, steps: [step, { action: "a", expected: " " }] })[2], false);
  assert.equal(met({ ...empty, testData: ["x"] })[4], true);
  assert.equal(met({ ...empty, steps: [{ ...step, data: "d" }] })[4], true);
  assert.equal(met({ ...empty, steps: [step], testData: [""] })[4], false);
  assert.equal(met({ ...empty, preconditions: ["p"] })[5], false);
  assert.equal(met({ ...empty, preconditions: ["p"], postconditions: ["q"] })[5], true);
  assert.equal(met({ ...empty, riskKeys: ["K"] })[7], true);
  assert.equal(met({ ...empty, requirementKeys: ["R"] })[7], true);
});

test("rulesText numbers every rule on its own line", () => {
  const lines = rulesText().split("\n");
  assert.equal(lines.length, 11);
  assert.ok(lines[0]!.startsWith("1. One objective per case"));
  assert.ok(lines[10]!.startsWith("11. "));
});
