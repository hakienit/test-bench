import assert from "node:assert/strict";
import { test } from "node:test";
import { authorPrompt, data, SCENARIO_DEFINITIONS } from "./index.ts";

const full = {
  key: "ORD-07",
  version: 4,
  title: "title-canary-1",
  objective: "objective-canary-2",
  preconditions: ["pre-canary-3"],
  testData: ["data-canary-4"],
  steps: [
    { number: 1, action: "action-canary-5", data: "step-data-canary-6", expected: "expected-canary-7" },
    { number: 2, action: "action-canary-8", data: "", expected: "expected-canary-9" },
  ],
  postconditions: ["post-canary-10"],
  requirementKeys: ["REQ-11"],
  priority: "high",
};
const empty = { key: "ORD-08", version: 1, title: "t", objective: "", preconditions: [], testData: [], steps: [], postconditions: [], requirementKeys: [], priority: "" };

test("TB-054b: author-cases is a write scenario that needs the browser", () => {
  assert.deepEqual(SCENARIO_DEFINITIONS["author-cases"], { id: "author-cases", label: "Write Playwright tests against an environment", capability: "write", browser: true });
  assert.equal(SCENARIO_DEFINITIONS["automate-cases"].browser, undefined);
});

test("TB-054b criteria 12 and 14: every case field goes as data, empty ones empty, and nothing else", () => {
  // A value smuggled onto a case object (as a caller's own row could carry) is not in the explicit field list.
  const smuggled = { ...full, id: "case-id-canary", password: "vault-canary-0" };
  const prompt = authorPrompt({
    workingDir: "e2e",
    baseUrl: "http://127.0.0.1:4100",
    usernameVar: "STAGING_USER",
    passwordVar: "STAGING_PASSWORD",
    cases: [smuggled, empty],
    instructions: "notes-canary-12",
  });
  const blocks = (data("cases", [{ ...full }, empty]).split("\n").slice(1, -1).join("\n"));
  assert.ok(prompt.includes(blocks), "the cases block holds exactly the listed fields, in order");
  for (const value of ["ORD-07", '"version": 4', "title-canary-1", "objective-canary-2", "pre-canary-3", "data-canary-4", '"number": 1', "action-canary-5", "step-data-canary-6", "expected-canary-7", "post-canary-10", "REQ-11", '"priority": "high"'])
    assert.ok(prompt.includes(value), value);
  // Empty fields are sent empty, never left out.
  const second = JSON.parse(blocks)[1];
  assert.deepEqual(second, empty);
  assert.ok(!prompt.includes("vault-canary-0") && !prompt.includes("case-id-canary"));
  // The working folder, base URL and reviewer notes are data; the variable names are plain text.
  assert.ok(prompt.includes(data("working-folder", "e2e")));
  assert.ok(prompt.includes(data("base-url", "http://127.0.0.1:4100")));
  assert.ok(prompt.includes(data("reviewer-instructions", "notes-canary-12")));
  assert.ok(prompt.includes("process.env.STAGING_USER and process.env.STAGING_PASSWORD; never a literal."));
  for (const line of ["The browser tool `browser` is already signed in as the test account; explore with it only.", "Navigate with paths on baseURL", "Change only test files and helpers inside the working folder.", 'test.step("N. <action>"', '{ type: "case-version", description: "<version>" }'])
    assert.ok(prompt.includes(line), line);
});

test("TB-054b: a case whose optional fields are missing still sends them empty; no notes, no notes block", () => {
  const prompt = authorPrompt({
    workingDir: "",
    baseUrl: "http://127.0.0.1:4100",
    usernameVar: "U",
    passwordVar: "P",
    cases: [{ key: "ORD-09", version: 2, title: "t", steps: [{ number: 1, action: "go" }] } as never],
    instructions: "",
  });
  assert.ok(prompt.includes(data("working-folder", ".")));
  assert.ok(!prompt.includes('name="reviewer-instructions"'));
  const cases = JSON.parse(prompt.slice(prompt.indexOf('name="cases">') + 'name="cases">'.length, prompt.lastIndexOf("</")));
  assert.deepEqual(cases, [
    { key: "ORD-09", version: 2, title: "t", objective: "", preconditions: [], testData: [], steps: [{ number: 1, action: "go", data: "", expected: "" }], postconditions: [], requirementKeys: [], priority: "" },
  ]);
});
