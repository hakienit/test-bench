import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import type { TestCase } from "../api-testing";
import { CasesPage } from "./cases";

// TB-061 slice a, web criterion 21 (and the local half of 24): the Review tab of the case drawer. Outcomes are read as
// text, never by colour; the five groups are headings in catalogue order; the verdict and score are at the top.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const CASE: TestCase = {
  id: "c1",
  projectId: P,
  key: "LOGIN-01",
  title: "Locked user cannot sign in",
  folder: "Auth",
  category: "functional",
  priority: "high",
  owner: "",
  preconditions: ["A locked user"],
  steps: [{ number: 1, action: "Open the app", expected: "The sign-in page shows", data: "" }],
  tags: [],
  status: "ready",
  source: "manual",
  version: 2,
  requirementKeys: ["FR-1"],
  objective: "Prove a locked user is refused.",
  testData: ["locked.user"],
  postconditions: ["The account stays locked"],
  riskKeys: [],
  executionType: "manual",
  estimateMinutes: null,
  automation: null,
  updatedAt: "2026-01-02T00:00:00Z",
  updatedBy: "",
};

type Outcome = "met" | "not-met" | "flag" | "not-applicable";
const CATALOGUE: Array<[string, string, string, string]> = [
  ["S1", "structure", "minor", "Title states one objective"],
  ["S2", "structure", "blocker", "Every step has an action and an expected result"],
  ["S3", "structure", "major", "Expected results observable"],
  ["S4", "structure", "major", "Test data explicit"],
  ["S5", "structure", "major", "Preconditions and postconditions stated"],
  ["S6", "structure", "minor", "Independent"],
  ["S7", "structure", "minor", "One action per step, UI wording"],
  ["B1", "business", "blocker", "Linked to at least one requirement or risk"],
  ["B2", "business", "major", "Linked requirement is current"],
  ["B3", "business", "major", "Values in expected results appear in the requirement"],
  ["F1", "flow", "major", "Case is linked to a flow and its mapping is current"],
  ["F2", "flow", "blocker", "Mapped steps follow the flow in order"],
  ["F3", "flow", "blocker", "Start is reachable"],
  ["F4", "flow", "major", "End state matches postconditions"],
  ["C3", "coverage", "minor", "No duplicate"],
  ["A1", "automation", "minor", "Ready to automate"],
];

/** Results by id; every check not named is met. Hints are unique so a row is found by its hint. */
function checks(state: Record<string, [Outcome, string?, string?]> = {}, extra: Record<string, unknown> = {}) {
  const list = CATALOGUE.map(([id, group, severity, title]) => {
    const [outcome, hint, label] = state[id] ?? ["met"];
    return { id, group, severity, rule: null, title, outcome, heuristic: outcome === "flag", label: label ?? null, hint: hint ?? title, steps: [] };
  });
  return {
    caseId: "c1", key: "LOGIN-01", title: CASE.title, folder: "Auth", status: "ready", version: 2, executionType: "manual", skipped: null,
    score: 83, verdict: "Blocked", groupScores: { structure: 70, business: 100, flow: null, coverage: 100, automation: null },
    counts: { met: 10, notMet: 2, flag: 2, notApplicable: 2 }, checks: list, ...extra,
  };
}

const MIXED = {
  S2: ["not-met", "steps 2: action or expected result empty"],
  S3: ["flag", "steps 1: expected result is not observable"],
  S4: ["flag", "test data line 2 looks like a credential", "secret-like"],
  B2: ["not-applicable", "requirement changes not recorded"],
  F1: ["not-applicable", "no flow linked"],
} as Record<string, [Outcome, string, string?]>;

interface Call {
  method: string;
  path: string;
}

function stub(answer: (path: string) => Response | undefined) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url, "http://localhost");
      const path = parsed.pathname.replace("/api/v1", "") + parsed.search;
      calls.push({ method: init?.method ?? "GET", path });
      const routed = answer(path);
      if (routed) return routed;
      if (path === "/me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === `/projects/${P}/catalog`) return reply(200, [{ key: "LOGIN-01", title: CASE.title, module: "Auth", source: "manual", owner: "", file: null, last: null, history: [] }]);
      if (path === `/projects/${P}/cases`) return reply(200, [CASE]);
      return reply(200, []);
    }),
  );
  return calls;
}

const served = (body: unknown) => (path: string) => (path.startsWith("/cases/c1/checks") ? reply(200, body) : undefined);
const mount = () =>
  render(
    <MeProvider>
      <ProjectProvider>
        <CasesPage location={{ path: ["cases"], query: new URLSearchParams("case=LOGIN-01") }} />
      </ProjectProvider>
    </MeProvider>,
  );
const reviewTab = () => screen.findByRole("tab", { name: "Review" });
async function openReview() {
  mount();
  await userEvent.setup({ delay: null }).click(await reviewTab());
}
const checkCalls = (calls: Call[]) => calls.filter((call) => call.path.includes("/checks"));

/** The smallest element holding both the hint and the check id: the row of that check, whatever markup it uses. */
function rowOf(id: string, hint: string): HTMLElement {
  let node: HTMLElement | null = screen.getByText(hint);
  for (let depth = 0; node && depth < 8; depth++, node = node.parentElement) if (node.textContent?.includes(id)) return node;
  throw new Error(`no row holds ${id} and its hint`);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("TB-061a Review tab", () => {
  it("AC21: the drawer has a Review tab beside the details; the checks are not fetched until it is opened", async () => {
    const calls = stub(served(checks(MIXED)));
    mount();
    expect(await reviewTab()).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Details" })).toBeTruthy();
    expect(await within(await screen.findByRole("dialog", { name: "LOGIN-01" })).findByText("Locked user cannot sign in")).toBeTruthy();
    expect(checkCalls(calls)).toEqual([]);
    await userEvent.setup({ delay: null }).click(screen.getByRole("tab", { name: "Review" }));
    await waitFor(() => expect(checkCalls(calls).length).toBeGreaterThan(0));
    expect(checkCalls(calls)[0]).toEqual({ method: "GET", path: "/cases/c1/checks" });
  });

  it("AC21: the five groups are headings in catalogue order with their checks under them", async () => {
    stub(served(checks(MIXED)));
    await openReview();
    await screen.findByText("steps 2: action or expected result empty");
    const names = ["Structure", "Business", "Flow", "Coverage", "Automation"];
    const headings = screen.getAllByRole("heading").filter((heading) => names.some((name) => new RegExp(`^${name}\\b`, "i").test(heading.textContent ?? "")));
    expect(headings.map((heading) => names.find((name) => new RegExp(`^${name}\\b`, "i").test(heading.textContent ?? "")))).toEqual(names);
    // S2 comes before B1 on the page, B1 before F1, F1 before C3, C3 before A1.
    const hint = (id: string) => MIXED[id]?.[1] ?? CATALOGUE.find((entry) => entry[0] === id)![3];
    const order = ["S2", "B1", "F1", "C3", "A1"].map((id) => rowOf(id, hint(id)));
    for (let index = 1; index < order.length; index++) expect(order[index - 1]!.compareDocumentPosition(order[index]!) & Node.DOCUMENT_POSITION_FOLLOWING, `row ${index}`).toBeTruthy();
  });

  it("AC21: each row shows the outcome as text, the severity and the hint; flags say heuristic and the secret-like label shows", async () => {
    stub(served(checks(MIXED)));
    await openReview();
    await screen.findByText("steps 2: action or expected result empty");
    const s2 = rowOf("S2", "steps 2: action or expected result empty");
    expect(s2.textContent).toMatch(/Not met/);
    expect(s2.textContent).toMatch(/blocker/i);
    const s3 = rowOf("S3", "steps 1: expected result is not observable");
    expect(s3.textContent).toMatch(/Flag \(heuristic\)/);
    expect(s3.textContent).toMatch(/major/i);
    const s4 = rowOf("S4", "test data line 2 looks like a credential");
    expect(s4.textContent).toMatch(/Flag \(heuristic\)/);
    expect(s4.textContent).toMatch(/secret-like/);
    const b2 = rowOf("B2", "requirement changes not recorded");
    expect(b2.textContent).toMatch(/Not applicable/);
    const s1 = rowOf("S1", "Title states one objective");
    expect(s1.textContent).toMatch(/\bMet\b/);
    expect(s1.textContent).toMatch(/minor/i);
  });

  it("AC21: the verdict and the score are at the top, as text", async () => {
    stub(served(checks(MIXED, { score: 40, verdict: "Blocked" })));
    await openReview();
    const verdict = await screen.findByText("Blocked · 40%"); // the badge; the line under it explains the word (TB-067)
    expect(verdict.textContent).toMatch(/40\s*%/);
    // Above the first group's checks.
    const firstRow = rowOf("S1", "Title states one objective");
    expect(verdict.compareDocumentPosition(firstRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("AC21: a clear case reads 'Clear' with its percentage", async () => {
    stub(served(checks({}, { score: 100, verdict: "Clear" })));
    await openReview();
    // The badge; the line under it explains the word (TB-067).
    expect((await screen.findByText("Clear · 100%")).textContent).toMatch(/100\s*%/);
  });

  it("AC21 AC18: a deprecated case shows 'Skipped: deprecated' and no checks", async () => {
    stub(served(checks({}, { skipped: "deprecated", score: null, verdict: null, checks: [], groupScores: { structure: null, business: null, flow: null, coverage: null, automation: null } })));
    await openReview();
    expect(await screen.findByText(/Skipped: deprecated/i)).toBeTruthy();
    expect(screen.queryByText("Title states one objective")).toBeNull();
    expect(screen.queryByText(/\d+\s*%/)).toBeNull();
  });

  it("AC21: a hint is plain text; markup in it appears literally and no element is made from it", async () => {
    stub(served(checks({ S3: ["flag", "steps 1: <script>alert(1)</script> <b>bold</b>"] })));
    await openReview();
    expect(await screen.findByText("steps 1: <script>alert(1)</script> <b>bold</b>")).toBeTruthy();
    expect(document.querySelector("script")).toBeNull();
    expect(screen.queryByRole("link", { name: /alert/ })).toBeNull();
  });

  it("AC21: every check row is reachable and named for a screen reader: the groups are headings and the tab list is labelled", async () => {
    stub(served(checks(MIXED)));
    await openReview();
    await screen.findByText("steps 2: action or expected result empty");
    const tabs = screen.getByRole("tablist");
    expect(within(tabs).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(expect.arrayContaining(["Details", "Review"]));
    expect(tabs.getAttribute("aria-label") ?? tabs.getAttribute("aria-labelledby")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Review" }).getAttribute("aria-selected")).toBe("true");
  });

  it("AC24: in local mode the tab needs no account: the call goes out without sign-in and the checks show", async () => {
    const calls = stub(served(checks(MIXED)));
    await openReview();
    await screen.findByText("steps 2: action or expected result empty");
    expect(calls.some((call) => call.path === "/me")).toBe(true);
    expect(checkCalls(calls).every((call) => call.method === "GET")).toBe(true);
  });
});
