import { afterEach, describe, expect, it, vi } from "vitest";
import type { Permission } from "./api-accounts";
import {
  aiHelp,
  glossaryFor,
  GLOSSARY,
  guidanceKey,
  guideContext,
  parseTourState,
  resetGuidance,
  scopeGuidance,
  setStartHidden,
  setTourState,
  stepText,
  STEPS,
  visibleSteps,
} from "./guidance";
import { GUIDE, guide } from "./guidance-texts";
import { readPref } from "./storage";

// TB-057 unit tests: the two stored keys, the catalog fallback, and who sees which step and word.

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  scopeGuidance(null);
});

const MEMBER: Permission[] = ["cases.write", "manual.execute", "runs.start", "defects.write", "ai.use"];
const user = (admin = false, kind = "internal") => ({ admin, kind });
const hosted = (u: ReturnType<typeof user>, permissions: Permission[], projectId: string | null = "p1") =>
  guideContext(true, u, projectId, (id, permission) => Boolean(id) && permissions.includes(permission));
const local = (projectId: string | null = "p1") => guideContext(false, null, projectId, () => true);
const ids = (ctx: ReturnType<typeof local>) => visibleSteps(ctx).map((step) => step.id);

describe("stored keys", () => {
  it("local keys are bare; hosted keys end with the account id", () => {
    expect(guidanceKey("test-bench-start", null)).toBe("test-bench-start");
    expect(guidanceKey("test-bench-tour", "u1")).toBe("test-bench-tour:u1");
  });

  it("hidden is the value 'hidden' and 'on' removes the key", () => {
    setStartHidden(true);
    expect(localStorage.getItem("test-bench-start")).toBe("hidden");
    setStartHidden(false);
    expect(localStorage.getItem("test-bench-start")).toBeNull();
  });

  it("two accounts in one browser keep their own value, and a reset clears only the current account's two keys", () => {
    scopeGuidance("a");
    setStartHidden(true);
    setTourState({ v: 1, flow: "setup", step: null, done: ["setup"] });
    scopeGuidance("b");
    expect(readPref("test-bench-start:b")).toBeNull();
    setStartHidden(true);
    localStorage.setItem("test-bench-help", "off");
    resetGuidance();
    expect(readPref("test-bench-start:b")).toBeNull();
    expect(readPref("test-bench-start:a")).toBe("hidden");
    expect(readPref("test-bench-tour:a")).not.toBeNull();
    expect(readPref("test-bench-help")).toBe("off");
  });

  it("blocked storage keeps the value in memory for the session", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    setStartHidden(true);
    expect(readPref("test-bench-start")).toBe("hidden");
    resetGuidance();
    expect(readPref("test-bench-start")).toBeNull();
  });
});

describe("tour value", () => {
  const ok = { v: 1, flow: "setup", step: "add-environment", done: ["cases"] };
  it("parses the documented shape, with or without a paused step", () => {
    expect(parseTourState(JSON.stringify(ok))).toEqual(ok);
    expect(parseTourState(JSON.stringify({ ...ok, step: null }))?.step).toBeNull();
  });

  it.each([
    ["nothing", null],
    ["not JSON", "{"],
    ["a number", "7"],
    ["another version", JSON.stringify({ ...ok, v: 2 })],
    ["no flow", JSON.stringify({ ...ok, flow: "" })],
    ["a step of the wrong type", JSON.stringify({ ...ok, step: 3 })],
    ["done not a list", JSON.stringify({ ...ok, done: "cases" })],
    ["done with a number", JSON.stringify({ ...ok, done: [1] })],
  ])("treats %s as absent", (_name, raw) => {
    expect(parseTourState(raw)).toBeNull();
  });
});

describe("catalog", () => {
  it("every key has a non-empty English text", () => {
    for (const [key, entry] of Object.entries(GUIDE)) expect(entry.en.trim(), key).not.toBe("");
  });

  it("another language falls back to English, and uses its own text when it has one", () => {
    GUIDE["test.only"] = { en: "English", vi: "Other" };
    GUIDE["test.fallback"] = { en: "English only" };
    try {
      expect(guide("test.only", "vi")).toBe("Other");
      expect(guide("test.only")).toBe("English");
      expect(guide("test.fallback", "vi")).toBe("English only");
    } finally {
      delete GUIDE["test.only"];
      delete GUIDE["test.fallback"];
    }
  });

  it("an unknown key throws", () => {
    expect(() => guide("no.such.key")).toThrow();
  });

  it("the words are the required twenty, each at most 240 characters with a route", () => {
    expect(GLOSSARY.map((entry) => entry.term)).toEqual([
      "Project", "Environment", "Repository", "Suite", "Target", "Variable and secret", "Run", "Gate", "Cycle and plan", "Case",
      "Requirement", "Document", "Draft", "Coverage", "Traceability", "Review verdict", "Quarantine", "Flaky", "Evidence", "Provider and Verify",
    ]);
    for (const entry of GLOSSARY) {
      expect(entry.text.length, entry.term).toBeGreaterThan(0);
      expect(entry.text.length, entry.term).toBeLessThanOrEqual(240);
      expect(entry.where.href, entry.term).toMatch(/^#\//);
    }
  });
});

describe("who sees what", () => {
  it("local shows every step except the hosted-only ones, the optional AI step last", () => {
    expect(ids(local())).toEqual(["project", "environment", "repository", "suite", "run", "case", "document", "cycle", "ai"]);
    expect(ids(local(null))).toEqual(ids(local()));
  });

  it("a hosted admin sees all eleven, with or without a project", () => {
    const all = STEPS.map((step) => step.id);
    expect(ids(hosted(user(true), [], null))).toEqual(all);
    expect(ids(hosted(user(true), MEMBER))).toEqual(all);
  });

  it("a Member with the default role sees runs, cases, documents and cycles only", () => {
    expect(ids(hosted(user(), MEMBER))).toEqual(["run", "case", "document", "cycle"]);
  });

  it("a role with only suites.manage sees one step; a Viewer and an external account see none", () => {
    expect(ids(hosted(user(), ["suites.manage"]))).toEqual(["suite"]);
    expect(ids(hosted(user(), []))).toEqual([]);
    expect(ids(hosted(user(false, "external"), []))).toEqual([]);
  });

  it("only the first step has a link without a project", () => {
    const ctx = local(null);
    expect(visibleSteps(ctx).flatMap((step) => (step.link(ctx) ? [step.id] : []))).toEqual(["project"]);
  });

  it("a hosted admin with no project also keeps the Settings link of 'Add accounts and roles' (accounts need no project)", () => {
    const ctx = hosted(user(true), [], null);
    expect(visibleSteps(ctx).flatMap((step) => (step.link(ctx) ? [step.id] : []))).toEqual(["project", "accounts"]);
    expect(stepText("accounts", ctx)).not.toContain("Create a project first.");
  });

  it("the checklist names come from the sidebar and are unique", () => {
    const ctx = hosted(user(true), MEMBER);
    const labels = visibleSteps(ctx).flatMap((step) => step.link(ctx)?.label ?? []);
    expect(labels).toEqual([
      "Open Projects", "Open Environments", "Open Repositories", "Open Run suites", "Start a run", "Open Test cases",
      "Open Requirement documents", "Open Manual QC", "Open Settings", "Open Integrations", "Open AI workbench",
    ]);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it("the hosted repository text names the VM; the local one does not", () => {
    expect(stepText("repository", hosted(user(true), MEMBER))).toContain("VM");
    expect(stepText("repository", local())).not.toContain("VM");
  });

  it("no step from 1 to 10 uses the word AI", () => {
    const ctx = hosted(user(true), MEMBER);
    for (const step of visibleSteps(ctx).filter((entry) => entry.id !== "ai")) expect(stepText(step.id, ctx), step.id).not.toMatch(/\bAI\b|workbench/i);
  });

  it("the words follow the same filter: a Member keeps no repository or secret, an external account keeps none of the forbidden words", () => {
    const member = glossaryFor(hosted(user(), MEMBER)).map((entry) => entry.term);
    expect(member).not.toContain("Repository");
    expect(member).not.toContain("Variable and secret");
    expect(member).toContain("Draft");

    const external = hosted(user(false, "external"), []);
    const shown = glossaryFor(external);
    expect(shown.length).toBeGreaterThan(0);
    const text = shown.map((entry) => entry.term + " " + entry.text).join(" ");
    expect(text).not.toMatch(/member|repositor|secret|token|tracker|AI job/i);
    expect(shown.map((entry) => entry.term)).not.toEqual(expect.arrayContaining(["Document"]));
  });

  it("the AI paragraph: local and admin link to the provider panel, a Member asks an admin, others have none", () => {
    expect(aiHelp(local())).toMatchObject({ link: true });
    expect(aiHelp(local())?.text).toContain("this computer");
    expect(aiHelp(hosted(user(true), [], null))).toMatchObject({ link: true });
    expect(aiHelp(hosted(user(true), []))?.text).not.toContain("this computer");
    const member = aiHelp(hosted(user(), MEMBER));
    expect(member).toMatchObject({ link: false });
    expect(member?.text).toContain("Ask an admin to verify one.");
    expect(aiHelp(hosted(user(), ["runs.start"]))).toBeNull();
    expect(aiHelp(hosted(user(false, "external"), ["ai.use"]))).toBeNull();
  });
});
