import assert from "node:assert/strict";
import { test } from "node:test";
import { type CheckCase, checkCase } from "./case-checks.ts";
import { bigrams, caseBigrams, dataText, DUPLICATE_AT, similarity, similarityText, storedCaseBigrams } from "./case-similarity.ts";

type Draft = { title: string; testData: string[]; steps: Array<{ action: string; data: string; expected: string }> };
const draft = (title: string, testData: string, action: string, data: string, expected: string): Draft => ({
  title,
  testData: [testData],
  steps: [{ action, data, expected }],
});
const asCase = (key: string, item: Draft): CheckCase => ({
  ...item,
  key,
  status: "draft",
  version: 1,
  executionType: "manual",
  objective: "o",
  preconditions: [],
  postconditions: [],
  requirementKeys: ["FR-1"],
  riskKeys: [],
});
const c3 = (own: Draft, other: Draft) =>
  checkCase(asCase("TC-2", own), { requirementTexts: [], otherCaseKeys: new Set(), similar: [{ key: "TC-1", bigrams: caseBigrams(other) }], requirementChanged: null, flow: null }).find(
    (check) => check.id === "C3",
  )!;

// TB-067 D2: twin pairs from the real run (2026-11-26); each was flagged under the text-only measure.
const CODE = ["Enter the code and apply", "Code is rejected and total stays 50.00"] as const;
const PASSWORD = "Enter the password and submit";
const PAIRS: Array<[Draft, Draft]> = [
  [draft("Code with wrong prefix is rejected", "Code: SALE10", CODE[0], "SALE10", CODE[1]), draft("Code with one digit is rejected", "Code: SAVE1", CODE[0], "SAVE1", CODE[1])],
  [draft("Code with wrong prefix is rejected", "Code: SALE10", CODE[0], "SALE10", CODE[1]), draft("Code with three digits is rejected", "Code: SAVE100", CODE[0], "SAVE100", CODE[1])],
  [draft("Code with non-digit suffix is rejected", "Code: SAVEAB", CODE[0], "SAVEAB", CODE[1]), draft("Code with one digit is rejected", "Code: SAVE1", CODE[0], "SAVE1", CODE[1])],
  [
    draft("Cancel order in Placed state", "Order state: Placed", "Open the order and choose cancel", "", "Order state becomes Cancelled"),
    draft("Cancel order in Paid state", "Order state: Paid", "Open the order and choose cancel", "", "Order state becomes Cancelled"),
  ],
  [
    draft("Cancel order in Packed state is refused", "Order state: Packed", "Try to cancel the order", "", "Cancel is refused or unavailable; state remains Packed"),
    draft("Cancel order in Shipped state is refused", "Order state: Shipped", "Try to cancel the order", "", "Cancel is refused or unavailable; state remains Shipped"),
  ],
  [
    draft("Password of 8 characters with a digit is accepted", "Password: abcdefg1 (synthetic)", PASSWORD, "abcdefg1", "Password is accepted"),
    draft("Password of 64 characters with a digit is accepted", "Password: 63 letters 'a' followed by '1' (64 chars, synthetic)", PASSWORD, '63 x "a" + "1"', "Password is accepted"),
  ],
  [
    draft("Password of 7 characters is rejected", "Password: abcdef1 (synthetic)", PASSWORD, "abcdef1", "Password is rejected"),
    draft("Password of 65 characters is rejected", "Password: 64 letters 'a' followed by '1' (65 chars, synthetic)", PASSWORD, '64 x "a" + "1"', "Password is rejected"),
  ],
];

test("D2: twin pairs with different data stay below the duplicate level in the queue measure and in C3", () => {
  for (const [a, b] of PAIRS) {
    const name = `${a.title} / ${b.title}`;
    assert.ok(similarity(bigrams(similarityText(a)), bigrams(similarityText(b))) >= DUPLICATE_AT, `${name}: was a duplicate by text alone`);
    assert.equal(similarity(caseBigrams(a), caseBigrams(b)), 0, name);
    assert.equal(c3(a, b).outcome, "met", name);
  }
});

test("31: same steps and data, titles one word apart, stay duplicates; so does an identical case", () => {
  const a = draft("Coupon below the minimum order value is rejected", "Code: SAVE10", "Enter the code and apply", "SAVE10", "Code is rejected and total stays 15.00");
  const b = { ...a, title: "Coupon under the minimum order value is rejected" };
  assert.ok(similarity(caseBigrams(a), caseBigrams(b)) >= DUPLICATE_AT);
  assert.equal(similarity(caseBigrams(a), caseBigrams(a)), 1);
  assert.match(c3(b, a).hint, /^similar to TC-1 \(\d+%\)$/);
  assert.equal(c3(b, a).outcome, "not-met");
});

test("caseBigrams: data hash prefix; no prefix without data; data normalised like the text", () => {
  const plain = { title: "Open the page", steps: [{ action: "Open it", expected: "It opens" }] };
  assert.deepEqual(caseBigrams(plain), bigrams(similarityText(plain)), "no data: the text bigrams as they are");
  assert.deepEqual(caseBigrams({ ...plain, testData: [" ", ""], steps: [{ ...plain.steps[0]!, data: "" }] }), bigrams(similarityText(plain)));
  const withData = caseBigrams({ ...plain, testData: ["User: Alice"] });
  assert.ok([...withData].every((gram) => /^[0-9a-f]{8}\|/.test(gram)));
  assert.equal(similarity(withData, caseBigrams({ ...plain, testData: ["user  alice!"] })), 1, "case and punctuation do not separate data");
  assert.equal(similarity(withData, caseBigrams({ ...plain, testData: ["User: Bob"] })), 0);
  assert.equal(similarity(withData, caseBigrams(plain)), 0, "data against no data");
  assert.equal(dataText({ testData: ["A: 1", "B"], steps: [{ data: "C-2" }, {}] }), "a 1 b c 2");
  assert.deepEqual([...caseBigrams({ title: "login", steps: [], testData: ["x"] })].length, 1, "a one-word text keeps its single item");
});

test("storedCaseBigrams reads the stored JSON columns like caseBigrams reads the fields; an empty test_data is no data", () => {
  const steps = [{ action: "Open it", expected: "It opens", data: "SAVE10" }];
  assert.deepEqual(storedCaseBigrams("Open the page", JSON.stringify(steps), '["Code: SAVE10"]'), caseBigrams({ title: "Open the page", steps, testData: ["Code: SAVE10"] }));
  assert.deepEqual(storedCaseBigrams("Open the page", "[]", ""), caseBigrams({ title: "Open the page", steps: [] }));
  assert.deepEqual(storedCaseBigrams("Open the page", "[]", null), caseBigrams({ title: "Open the page", steps: [] }));
});
