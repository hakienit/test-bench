import { describe, expect, it } from "vitest";
import type { CycleItem, ItemStatus, StepResult } from "../api-testing";
import { defectDraft, freshDraft, isUnsaved, nextStep, nextUntested } from "./manual";

const results = (...statuses: ItemStatus[]): StepResult[] => statuses.map((status) => ({ status, actual: "" }));

function item(stepResults: StepResult[] = [], over: Partial<CycleItem> = {}): CycleItem {
  return {
    caseId: "c1",
    seq: 1,
    caseVersion: 1,
    status: "untested",
    note: "",
    defectKey: null,
    executedAt: null,
    executedBy: null,
    executedByName: null,
    revision: 0,
    assignee: null,
    stepResults,
    case: {
      key: "TC-1",
      title: "Sign in",
      folder: "",
      priority: "high",
      preconditions: [],
      objective: "",
      testData: [],
      postconditions: [],
      steps: [
        { number: 1, action: "Open the page", expected: "The form shows", data: "" },
        { number: 2, action: "Submit the form", expected: "The home page shows", data: "" },
        { number: 3, action: "Sign out", expected: "The form shows again", data: "" },
      ],
    },
    ...over,
  };
}

describe("defectDraft", () => {
  it("titles with the case key, the failed step and its action; lists the steps up to it with the Actual and the note", () => {
    const steps = [{ status: "passed", actual: "" }, { status: "failed", actual: "500 error" }, { status: "untested", actual: "" }] as StepResult[];
    const draft = defectDraft(item(steps), steps, "seen twice", 1);
    expect(draft.title).toBe("[TC-1] step 2: Submit the form");
    expect(draft.description).toContain("Case: TC-1 (Sign in)");
    expect(draft.description).toContain("1. Open the page\n   Expected: The form shows");
    expect(draft.description).toContain("2. Submit the form\n   Expected: The home page shows");
    expect(draft.description).not.toContain("Sign out");
    expect(draft.description).toContain("Actual: 500 error");
    expect(draft.description).toContain("Note: seen twice");
  });

  it("says when no Actual was typed and leaves out an empty note", () => {
    const steps = results("failed", "untested", "untested");
    const draft = defectDraft(item(steps), steps, "", 0);
    expect(draft.description).toContain("Actual: (not typed)");
    expect(draft.description).not.toContain("Note:");
  });

  it("cuts the title to 250 and the text to 20,000 characters", () => {
    const long = item(results("failed", "untested", "untested"));
    long.case.steps[0]!.action = "a".repeat(400);
    long.case.steps[0]!.expected = "e".repeat(30000);
    const draft = defectDraft(long, long.stepResults, "", 0);
    expect(draft.title).toHaveLength(250);
    expect(draft.description).toHaveLength(20000);
  });

  it("uses the case title when the case has no steps", () => {
    expect(defectDraft(item([]), [], "", null).title).toBe("[TC-1] Sign in");
  });
});

describe("isUnsaved", () => {
  it("is false for a fresh draft and true for a mark, a typed text, a note or a defect", () => {
    const saved = item(results("passed", "untested", "untested"), { status: "untested" });
    const draft = freshDraft(saved);
    expect(isUnsaved(saved, draft)).toBe(false);
    expect(isUnsaved(saved, { ...draft, steps: results("passed", "passed", "untested") })).toBe(true);
    expect(isUnsaved(saved, { ...draft, steps: [draft.steps[0]!, { status: "untested", actual: "x" }, draft.steps[2]!] })).toBe(true);
    expect(isUnsaved(saved, { ...draft, note: "n" })).toBe(true);
    expect(isUnsaved(saved, { ...draft, defect: "BUG-1" })).toBe(true);
  });

  it("is false again once the saved item holds the draft, and a case without steps compares its status", () => {
    const draft = { steps: results("passed", "passed", "passed"), note: "", defect: "", status: null };
    expect(isUnsaved(item(results("passed", "passed", "passed"), { status: "passed" }), draft)).toBe(false);
    const bare = item([]);
    bare.case.steps = [];
    expect(isUnsaved(bare, { steps: [], note: "", defect: "", status: "passed" })).toBe(true);
    expect(isUnsaved({ ...bare, status: "passed" }, { steps: [], note: "", defect: "", status: "passed" })).toBe(false);
  });
});

describe("nextUntested", () => {
  const statuses: ItemStatus[] = ["passed", "untested", "failed", "untested"];

  it("finds the next untested case, wrapping round, and the previous one backwards", () => {
    expect(nextUntested(statuses, 0)).toBe(1);
    expect(nextUntested(statuses, 1)).toBe(3);
    expect(nextUntested(statuses, 3)).toBe(1);
    expect(nextUntested(statuses, 1, -1)).toBe(3);
    expect(nextUntested(statuses, 2, -1)).toBe(1);
  });

  it("is -1 when no other case is untested", () => {
    expect(nextUntested(["passed", "untested"], 1)).toBe(-1);
    expect(nextUntested(["passed", "failed"], 0)).toBe(-1);
    expect(nextUntested([], 0)).toBe(-1);
  });
});

describe("nextStep", () => {
  it("moves to the next untested step below, and stays when none is left", () => {
    expect(nextStep(results("passed", "untested", "untested"), 0)).toBe(1);
    expect(nextStep(results("passed", "passed", "untested"), 0)).toBe(2);
    expect(nextStep(results("untested", "untested", "passed"), 2)).toBe(2);
    expect(nextStep(results("untested", "passed", "passed"), 2)).toBe(2);
  });
});
