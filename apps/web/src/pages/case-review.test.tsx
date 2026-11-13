import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CaseChecks, Check } from "../api-review";
import { MeProvider } from "../me-context";
import { CaseReview, verdictText } from "./case-review";

// TB-061 criterion 21: the Review tab shows the verdict, the five group names and every check as text.

const CASE = "22222222-2222-4222-8222-222222222222";
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const check = (id: string, group: Check["group"], outcome: Check["outcome"], hint: string, extra: Partial<Check> = {}): Check => ({
  id,
  group,
  severity: "major",
  rule: null,
  title: "Title of " + id,
  outcome,
  heuristic: outcome === "flag",
  label: null,
  hint,
  steps: [],
  ...extra,
});

const GROUPS = ["structure", "business", "flow", "coverage", "automation"] as const;
const result = (extra: Partial<CaseChecks> = {}): CaseChecks => ({
  caseId: CASE,
  key: "TC-1",
  title: "Sign in",
  folder: "Auth",
  status: "ready",
  version: 3,
  executionType: "manual",
  skipped: null,
  score: 83,
  verdict: "Clear",
  groupScores: { structure: 50, business: null, flow: null, coverage: 100, automation: null },
  counts: { met: 2, notMet: 1, flag: 1, notApplicable: 1 },
  checks: [
    check("S1", "structure", "met", "Title of S1"),
    check("S2", "structure", "not-met", "steps 2, 4: action or expected result empty", { severity: "blocker" }),
    check("S4", "structure", "flag", "test data line 2 looks like a credential", { label: "secret-like", severity: "minor" }),
    check("B3", "business", "not-applicable", "no requirement linked"),
    check("F1", "flow", "not-applicable", "no flow linked"),
    check("C3", "coverage", "met", "Title of C3"),
    check("A1", "automation", "not-applicable", "not an automation case"),
  ],
  ...extra,
});

function stubServer(answer: () => Response, paths: string[] = []) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      if (path === "/me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
      paths.push(path + new URL(url, "http://localhost").search);
      return answer();
    }),
  );
}

const mount = (version = 3) =>
  render(
    <MeProvider>
      <CaseReview caseId={CASE} version={version} />
    </MeProvider>,
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Review tab", () => {
  it("shows the verdict, the group headings and each check's outcome, severity and hint as text", async () => {
    const paths: string[] = [];
    stubServer(() => reply(200, result()), paths);
    mount();
    expect(await screen.findByText("Clear · 83%")).toBeTruthy();
    expect(paths).toEqual([`/cases/${CASE}/checks`]);
    const headings = screen.getAllByRole("heading").map((heading) => heading.textContent);
    expect(headings).toEqual(["Structure", "Business", "Flow", "Coverage", "Automation"]);
    const rows = screen.getAllByRole("listitem");
    const s2 = rows.find((row) => within(row).queryByText("S2"))!;
    expect(within(s2).getByText("Not met")).toBeTruthy();
    expect(within(s2).getByText("Severity: Blocker")).toBeTruthy();
    expect(within(s2).getByText("steps 2, 4: action or expected result empty")).toBeTruthy();
    const s4 = rows.find((row) => within(row).queryByText("S4"))!;
    expect(within(s4).getByText("Flag (heuristic)")).toBeTruthy();
    expect(within(s4).getByText("secret-like")).toBeTruthy();
    const b3 = rows.find((row) => within(row).queryByText("B3"))!;
    expect(within(b3).getByText("Not applicable")).toBeTruthy();
    // A met check shows its title once, not again as a hint.
    const s1 = rows.find((row) => within(row).queryByText("S1"))!;
    expect(within(s1).getAllByText("Title of S1")).toHaveLength(1);
    expect(GROUPS).toHaveLength(headings.length);
  });

  it("says a deprecated case is skipped and lists no checks", async () => {
    stubServer(() => reply(200, result({ skipped: "deprecated", score: null, verdict: null, checks: [] })));
    mount();
    expect(await screen.findByText("Skipped: deprecated")).toBeTruthy();
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  });

  it("writes Blocked with the score, and No score when nothing applies", () => {
    expect(verdictText(result({ verdict: "Blocked", score: 40 }))).toBe("Blocked · 40%");
    expect(verdictText(result({ verdict: "Clear", score: null }))).toBe("Clear · No score");
  });

  it("shows a refused read as an alert with a plain sentence", async () => {
    stubServer(() => reply(403, { error: "forbidden" }));
    mount();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Your role does not allow this.");
    expect(alert.textContent).not.toContain("forbidden");
  });

  it("shows Loading… until the answer arrives", async () => {
    stubServer(() => reply(200, result()));
    mount();
    expect(screen.getByText("Loading…")).toBeTruthy();
    await screen.findByText("Clear · 83%");
  });
});
