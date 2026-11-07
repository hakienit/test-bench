import assert from "node:assert/strict";
import test from "node:test";
import { CASE_HEADERS, CASE_HEADERS_V1, exportCases, importCases, useTestDeadline } from "./index.ts";

// TB-050b (ADR 0030): schema 2 next to schema 1 in the sandboxed worker.
useTestDeadline();

const v1 = { id: "LOGIN-01", module: "Auth", title: "Sign in", category: "functional", priority: "high", preconditions: [], steps: [{ action: "a", expected: "e" }], tags: [] };
const v2 = {
  ...v1,
  owner: "",
  status: "",
  requirementKeys: [],
  riskKeys: [],
  objective: "",
  testData: [],
  postconditions: [],
  executionType: "manual",
  estimateMinutes: null,
  automation: null,
};
const code = async (format: string, body: string) => {
  const result = await importCases(format, Buffer.from(body));
  return result.ok ? result.result : result.code;
};
const csv = (headers: readonly string[], row: string[]) => [headers, row].map((line) => line.map((cell) => '"' + cell.replaceAll('"', '""') + '"').join(",")).join("\n") + "\n";

test("TB-050b: JSON schema 1 keeps v1 keys only; schema 2 fills absent keys and keeps strictness", async () => {
  assert.deepEqual(await code("json", JSON.stringify({ schemaVersion: 1, cases: [v1] })), { schemaVersion: 1, cases: [v1] });
  assert.equal(await code("json", JSON.stringify({ schemaVersion: 1, cases: [{ ...v1, objective: "x" }] })), "CASE_INVALID");
  // A v2 case may have no folder and no steps (an export of such a case imports again unchanged).
  assert.deepEqual(await code("json", JSON.stringify({ schemaVersion: 2, cases: [{ ...v1, module: "", steps: [] }] })), {
    schemaVersion: 2,
    cases: [{ ...v2, module: "", steps: [] }],
  });
  assert.equal(await code("json", JSON.stringify({ schemaVersion: 2, cases: [{ ...v2, extra: 1 }] })), "CASE_INVALID");
  assert.equal(await code("json", JSON.stringify({ schemaVersion: 2, cases: [{ ...v2, automation: { specFile: "a", testTitle: "b", repo: "x" } }] })), "CASE_INVALID");
  assert.equal(await code("json", JSON.stringify({ schemaVersion: 3, cases: [v2] })), "CASE_INVALID");
  // Step data only when not empty; values are left to core (an unknown execution type passes the worker).
  const step = { action: "a", expected: "e", data: "" };
  assert.deepEqual(await code("json", JSON.stringify({ schemaVersion: 2, cases: [{ ...v2, steps: [step], executionType: "fast" }] })), {
    schemaVersion: 2,
    cases: [{ ...v2, steps: [{ action: "a", expected: "e" }], executionType: "fast" }],
  });
});

test("TB-050b: tables take exactly the 8 old or the 18 v2 columns", async () => {
  assert.equal(CASE_HEADERS.length, 18);
  assert.deepEqual(CASE_HEADERS.slice(0, 8), CASE_HEADERS_V1);
  const old = ["LOGIN-01", "Auth", "Sign in", "functional", "high", "[]", '[{"action":"a","expected":"e"}]', "[]"];
  assert.deepEqual(await code("csv", csv(CASE_HEADERS_V1, old)), { schemaVersion: 1, cases: [v1] });
  assert.equal(await code("csv", csv([...CASE_HEADERS_V1, "owner"], [...old, ""])), "TEMPLATE_INVALID");
  const row = (minutes: string) => [...old, "", "", "[]", "[]", "", "[]", "[]", "", minutes, ""];
  assert.deepEqual(await code("csv", csv(CASE_HEADERS, row(""))), { schemaVersion: 2, cases: [v2] });
  assert.equal(((await code("csv", csv(CASE_HEADERS, row(" 30 ")))) as { cases: Array<{ estimateMinutes: unknown }> }).cases[0]!.estimateMinutes, 30);
  // Not a number: kept as text so core refuses it with the case key.
  assert.equal(((await code("csv", csv(CASE_HEADERS, row("abc")))) as { cases: Array<{ estimateMinutes: unknown }> }).cases[0]!.estimateMinutes, "abc");
});

test("TB-050b: CSV export guards the new cells against formulas and imports them back", async () => {
  const item = {
    ...v2,
    owner: "@owner",
    objective: "=HYPERLINK(1)",
    testData: ["-1"],
    executionType: "automated",
    estimateMinutes: 5,
    automation: { specFile: "e2e/a.spec.ts", testTitle: "+A", commit: null, forVersion: 1 },
  };
  const file = (await exportCases("csv", [item])).buffer.toString("utf8");
  assert.match(file, /"'@owner"/);
  assert.match(file, /"'=HYPERLINK\(1\)"/);
  const again = await importCases("csv", Buffer.from(file));
  assert.deepEqual(again.ok && again.result, { schemaVersion: 2, cases: [item] });
});
