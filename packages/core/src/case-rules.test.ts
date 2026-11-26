import assert from "node:assert/strict";
import { test } from "node:test";
import { ASSUMPTION_PREFIX, CASE_RULES, RULE_BASIS, type RuleCase, rulesText, ruleResults, statedPreconditions, withAssumptions } from "./case-rules.ts";
import { checkCase } from "./case-checks.ts";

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

test("withAssumptions appends one prefixed line per assumption, whitespace collapsed, empty ones skipped", () => {
  assert.equal(ASSUMPTION_PREFIX, "Assumption: ");
  const pre = ["A signed-in shopper"];
  assert.deepEqual(withAssumptions(pre, ["Expiry day is\n inclusive", "  ", "Codes are  case-insensitive "]), [
    "A signed-in shopper",
    "Assumption: Expiry day is inclusive",
    "Assumption: Codes are case-insensitive",
  ]);
  assert.deepEqual(pre, ["A signed-in shopper"], "the input is not changed");
  assert.deepEqual(withAssumptions(pre, []), pre);
  assert.deepEqual(withAssumptions(undefined, undefined), [], "a draft without the fields");
});

test("statedPreconditions leaves out assumption lines and empty lines; rule 5 counts only those", () => {
  assert.deepEqual(statedPreconditions(["Assumption: x", " ", "  Assumption: y", "A user", "assumption: z"]), ["A user", "assumption: z"]);
  const base = { ...empty, postconditions: ["Clean up"] };
  assert.equal(met({ ...base, preconditions: ["Assumption: The cart holds one item"] })[5], false);
  assert.equal(met({ ...base, preconditions: ["Assumption: The cart holds one item", "A signed-in shopper"] })[5], true);
});

test("S5 names preconditions empty when the only lines are assumptions", () => {
  const c = { ...empty, key: "TC-1", status: "draft", version: 1, executionType: "manual", postconditions: ["Clean up"] };
  const s5 = (preconditions: string[]) => checkCase({ ...c, preconditions }).find((check) => check.id === "S5")!;
  assert.deepEqual([s5(["Assumption: The cart holds one item"]).outcome, s5(["Assumption: The cart holds one item"]).hint], ["not-met", "preconditions empty"]);
  assert.equal(s5(["Assumption: x", "A signed-in shopper"]).outcome, "met");
});
