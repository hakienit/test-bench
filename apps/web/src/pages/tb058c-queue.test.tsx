import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import type { TestCase } from "../api-testing";
import { CasesPage } from "./cases";
import { CoveragePage } from "./coverage";
import { JobPage } from "./job";

// TB-058 slice c, screen side: the review queue and the rules report on the page of a document job (criteria 64, 69, 74, 41, 49),
// the coverage matrix (78, 79, 80 link) and the requirement line of a case (77). The component is mounted through its page, as
// a person meets it; the server is a stubbed fetch. Texts are read by role and name, never by colour.

const P = "11111111-1111-4111-8111-111111111111";
const D = "33333333-3333-4333-8333-333333333333";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const account = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const hostedMe = (permissions: string[]) => ({ mode: "hosted", user: account, projects: { [P]: permissions }, permissions: [] });

const TITLES: Record<string, [number, string]> = {
  S1: [1, "Title states one objective"],
  S2: [2, "Every step has an action and an expected result"],
  S3: [3, "Expected results are observable"],
  S4: [4, "Test data is explicit"],
  S5: [5, "Preconditions and postconditions are stated"],
  S6: [6, "Case is independent of other cases"],
  S7: [10, "One action per step, in UI wording"],
  B1: [7, "Linked to at least one requirement or risk"],
};
type Outcome = "met" | "not-met" | "flag";
/** The eight proposal checks; every one not named is met. Hints of named ones are unique text. */
const checks = (named: Record<string, [Outcome, string, string?]> = {}) =>
  Object.entries(TITLES).map(([id, [rule, title]]) => {
    const [outcome, hint, label] = named[id] ?? ["met", title];
    return { id, group: id === "B1" ? "business" : "structure", severity: "major", rule, title, outcome, heuristic: outcome === "flag", label: label ?? null, hint, steps: [] };
  });

let n = 0;
const draft = (extra: Record<string, unknown> = {}) => {
  const id = "p" + ++n;
  return {
    id, jobId: "job-9", requirementId: "r1", requirementKey: "FR-1", anchor: "§3.2.1", technique: "boundary-values", status: "pending",
    flags: [] as string[], duplicateOf: null as unknown, checks: checks(), clean: true, caseKey: null, title: "Draft title " + id, objective: "Objective of " + id,
    priority: "high", category: "functional", preconditions: [], testData: [], steps: [{ action: "Do " + id, data: "", expected: "See " + id }], postconditions: [],
    basis: "quote", assumptions: [], createdAt: "2026-01-01T00:00:00Z", ...extra,
  };
};

const job = (extra: Record<string, unknown> = {}, input: Record<string, unknown> = {}) => ({
  id: "job-9", projectId: P, scenario: "cases-from-documents", title: "Cases from frd.docx", status: "review", provider: "claude-text", agent: "claude", model: "", costUsd: 0.1,
  input: { documentId: D, requirements: [{ key: "FR-1", sha256: "a" }], techniques: ["boundary-values"], redaction: true, budgetUsd: 2, ...input },
  output: { calls: [{ index: 0, requirements: 1, status: "done", kept: 3, costUsd: 0.1 }], kept: 3, dropped: { notSelected: 0, cut: 0, invalid: 0 }, stopReason: null },
  errorCode: null, branch: null, baseBranch: null, verifyRunId: null, commitSha: null, mergeRequestUrl: null, createdAt: "2026-05-01T09:00:00Z", events: [],
  ...extra,
});

const result = (rule: number, outcome: string, hint: string, checksList: string[] = [], extra: Record<string, unknown> = {}) => ({ rule, checks: checksList, outcome, heuristic: outcome === "flag", label: null, hint, ...extra });
const RULES_KIND: Record<number, string> = { 1: "computed-and-heuristic", 2: "computed", 3: "heuristic", 4: "computed-and-heuristic", 5: "computed", 6: "heuristic", 7: "computed", 8: "person", 9: "computed", 10: "heuristic", 11: "person" };
const REPORT = (rows: unknown[] = []) => ({
  schemaVersion: 1, jobId: "job-9", documentId: D, document: "frd.docx", generatedAt: "2026-05-02T09:00:00Z",
  summary: { meetEveryComputedRule: 1, cases: 2, pending: 2, accepted: 0, rejected: 0, text: "1 of 2 cases meet every computed rule" },
  rules: Array.from({ length: 11 }, (_, index) => ({ rule: index + 1, text: `Text of rule ${index + 1}`, kind: RULES_KIND[index + 1] })),
  rows,
  mapping: [
    ["identifier", "Key"], ["objective", "Title and Objective"], ["priority", "Priority"], ["traceability", "Requirements with section anchor, and Risks"], ["preconditions", "Preconditions"], ["inputs", "Test data and step data"],
    ["expected results", "Expected result per step"], ["actual results", "not recorded"], ["environmental needs", "not recorded"], ["special procedural requirements", "not recorded"], ["intercase dependencies", "not recorded"], ["postconditions", "Postconditions"],
  ].map(([item, field]) => ({ item, field })),
  mappingNote: "Test Bench fields mapped to the test case specification information items of ISO/IEC/IEEE 29119-3. The mapping is an aid, not an audit result.",
});
const reportRow = (proposalId: string, title: string, results: unknown[]) => ({ proposalId, status: "pending", caseKey: null, requirementKey: "FR-1", anchor: "§3.2.1", technique: "boundary-values", title, results });
const allMet = () => Array.from({ length: 11 }, (_, index) => result(index + 1, [8, 11].includes(index + 1) ? "not-checked" : "met", "ok"));

interface Stub {
  me?: unknown;
  job?: unknown;
  proposals?: unknown[];
  report?: unknown;
  accept?: (id: string, body: unknown) => Response;
  clean?: () => Response;
  reject?: (id: string) => Response;
}
interface Call {
  method: string;
  path: string;
  body?: any;
}
function stubServer(stub: Stub = {}) {
  const calls: Call[] = [];
  const state = { proposals: stub.proposals ?? [] };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url, "http://localhost");
      const path = parsed.pathname.replace("/api/v1", "") + parsed.search;
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method: init?.method ?? "GET", path, body });
      if (path === "/me") return reply(200, stub.me ?? { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/jobs/job-9") return reply(200, stub.job ?? job());
      if (path.startsWith(`/projects/${P}/proposals?`)) return reply(200, state.proposals);
      if (path.startsWith("/jobs/job-9/report")) return reply(200, stub.report ?? REPORT());
      const accept = /^\/proposals\/(.+)\/accept$/.exec(path);
      if (accept) return stub.accept?.(accept[1]!, body) ?? reply(201, { id: "c9", key: "T-TC-01" });
      const rejected = /^\/proposals\/(.+)\/reject$/.exec(path);
      if (rejected) return stub.reject?.(rejected[1]!) ?? new Response(null, { status: 204 });
      if (path === `/projects/${P}/proposals/accept-clean`) return stub.clean?.() ?? reply(200, { created: [], failed: [], skipped: 0 });
      return reply(200, []);
    }),
  );
  return calls;
}

const mountJob = () =>
  render(
    <MeProvider>
      <ProjectProvider>
        <JobPage jobId="job-9" />
      </ProjectProvider>
    </MeProvider>,
  );
const queuePanel = async () => within((await screen.findByText(/^Review queue/)).closest("section")!);

beforeEach(() => {
  location.hash = "";
  n = 0;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("AC64: the review queue on the job page", () => {
  it("groups drafts by requirement (key and anchor), each showing technique, title, objective, steps with data and expected result, flags and the rules result", async () => {
    const one = draft({
      requirementKey: "FR-1", anchor: "§3.2.1", technique: "negative", title: "Locked user is refused", objective: "Prove the refusal.",
      steps: [{ action: "Enter the locked user", data: "user: locked.one", expected: "The message Account locked shows" }],
      flags: ["unsupported", "assumption"], clean: false,
      checks: checks({ S2: ["not-met", "steps 1: expected result empty"], S3: ["flag", "steps 1: not observable here"], S4: ["flag", "test data line 1 looks like a credential", "secret-like"] }),
    });
    const two = draft({ requirementKey: "FR-2", anchor: "§4.1", technique: "decision-table", title: "Second requirement draft" });
    stubServer({ proposals: [one, two] });
    mountJob();
    await screen.findByText("Locked user is refused");
    const fr1 = screen.getByRole("region", { name: "Requirement FR-1" });
    const fr2 = screen.getByRole("region", { name: "Requirement FR-2" });
    expect(within(fr1).getByRole("heading", { name: /FR-1.*§3\.2\.1/ })).toBeTruthy();
    expect(within(fr2).getByRole("heading", { name: /FR-2.*§4\.1/ })).toBeTruthy();
    expect(within(fr2).getByText("Second requirement draft")).toBeTruthy();
    expect(within(fr1).queryByText("Second requirement draft")).toBeNull();
    expect(within(fr1).getByText("Negative testing")).toBeTruthy();
    expect(within(fr2).getByText("Decision table")).toBeTruthy();
    expect(within(fr1).getByText("Prove the refusal.")).toBeTruthy();
    expect(within(fr1).getByText("Enter the locked user")).toBeTruthy();
    expect(within(fr1).getByText(/user: locked\.one/)).toBeTruthy();
    expect(within(fr1).getByText(/The message Account locked shows/)).toBeTruthy();
    // Flags are words.
    expect(within(fr1).getByText("basis not found in the document")).toBeTruthy();
    expect(within(fr1).getByText("assumption")).toBeTruthy();
    // The rules result: outcome as text with the rule number and the hint.
    expect(within(fr1).getAllByText("Met").length).toBeGreaterThan(0);
    expect(within(fr1).getByText("Not met")).toBeTruthy();
    expect(within(fr1).getAllByText("Flag (heuristic)")).toHaveLength(2);
    expect(within(fr1).getByText("steps 1: expected result empty")).toBeTruthy();
    expect(within(fr1).getByText("secret-like")).toBeTruthy();
    expect(within(fr1).getAllByText(/Rule 2/).length).toBeGreaterThan(0);
  });

  it("shows duplicate flags as text: 'duplicate of TC-12 (86%)' and 'duplicate of another draft (91%)'", async () => {
    const first = draft({ title: "First of two" });
    const second = draft({ title: "Second of two", flags: ["duplicate"], clean: false, duplicateOf: { caseKey: null, proposalId: first.id, similarity: 91 } });
    const third = draft({ title: "Like a case", flags: ["duplicate"], clean: false, duplicateOf: { caseKey: "TC-12", proposalId: null, similarity: 86 } });
    stubServer({ proposals: [first, second, third] });
    mountJob();
    expect(await screen.findByText("duplicate of TC-12 (86%)")).toBeTruthy();
    expect(screen.getByText("duplicate of another draft (91%)")).toBeTruthy();
  });

  it("decided drafts show as one line each with the key of the case and no content", async () => {
    const accepted = draft({ status: "accepted", caseKey: "T-TC-05", title: undefined, objective: undefined, steps: undefined, checks: [], clean: false });
    const rejected = draft({ status: "rejected", title: undefined, objective: undefined, steps: undefined, checks: [], clean: false });
    stubServer({ proposals: [accepted, rejected, draft({ title: "Still waiting" })] });
    mountJob();
    expect(await screen.findByText("Still waiting")).toBeTruthy();
    expect(screen.getByText("Accepted")).toBeTruthy();
    expect(screen.getByText("Rejected")).toBeTruthy();
    expect(screen.getByRole("link", { name: "T-TC-05" })).toBeTruthy();
    expect(screen.getByText(/1 waiting/)).toBeTruthy();
  });

  it("every draft has Accept, Edit and accept and Reject; Accept posts the decision and shows the key", async () => {
    const one = draft({ title: "Only draft" });
    const calls = stubServer({ proposals: [one] });
    mountJob();
    const panel = await queuePanel();
    expect(await panel.findByRole("button", { name: "Accept" })).toBeTruthy();
    expect(panel.getByRole("button", { name: "Edit and accept" })).toBeTruthy();
    expect(panel.getByRole("button", { name: "Reject" })).toBeTruthy();
    await userEvent.click(panel.getByRole("button", { name: "Accept" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.path === `/proposals/${one.id}/accept`)).toBe(true));
    expect(await screen.findByText(/Accepted as T-TC-01/)).toBeTruthy();
  });

  it("Reject posts the rejection and the queue is read again", async () => {
    const one = draft({ title: "To reject" });
    const calls = stubServer({ proposals: [one] });
    mountJob();
    const panel = await queuePanel();
    await userEvent.click(await panel.findByRole("button", { name: "Reject" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.path === `/proposals/${one.id}/reject`)).toBe(true));
    await waitFor(() => expect(calls.filter((call) => call.method === "GET" && call.path.startsWith(`/projects/${P}/proposals?`)).length).toBeGreaterThan(1));
  });

  it("a stale draft: 409 already-decided is said in words and the list is read again", async () => {
    const one = draft({ title: "Decided elsewhere" });
    const calls = stubServer({ proposals: [one], accept: () => reply(409, { error: "already-decided" }) });
    mountJob();
    const panel = await queuePanel();
    await userEvent.click(await panel.findByRole("button", { name: "Accept" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/already decided/i);
    await waitFor(() => expect(calls.filter((call) => call.method === "GET" && call.path.startsWith(`/projects/${P}/proposals?`)).length).toBeGreaterThan(1));
  });

  it("an invalid field comes back named in words and the draft stays", async () => {
    const one = draft({ title: "Bad step" });
    stubServer({ proposals: [one], accept: () => reply(400, { error: "invalid", field: "steps" }) });
    mountJob();
    const panel = await queuePanel();
    await userEvent.click(await panel.findByRole("button", { name: "Accept" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/steps/i);
    expect(screen.getByText("Bad step")).toBeTruthy();
  });

  it("a role with ai.use but not cases.write sees Reject only, and is told why", async () => {
    stubServer({ me: hostedMe(["ai.use"]), proposals: [draft({ title: "Read only draft" })] });
    mountJob();
    const panel = await queuePanel();
    expect(await panel.findByRole("button", { name: "Reject" })).toBeTruthy();
    expect(panel.queryByRole("button", { name: "Accept" })).toBeNull();
    expect(panel.queryByRole("button", { name: "Edit and accept" })).toBeNull();
    expect(panel.queryByRole("button", { name: /Accept all clean/ })).toBeNull();
    expect(screen.getByText(/can reject drafts but not create cases/)).toBeTruthy();
  });

  it("a cancelled job still shows its pending drafts and the buttons", async () => {
    stubServer({ job: job({ status: "cancelled" }), proposals: [draft({ title: "Kept after cancel" })] });
    mountJob();
    expect(await screen.findByText("Kept after cancel")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Accept" })).toBeTruthy();
  });

  it("an accepted or rejected job says every draft is decided", async () => {
    for (const status of ["accepted", "rejected"]) {
      stubServer({ job: job({ status }), proposals: [draft({ status: "rejected", title: undefined, steps: undefined, checks: [], clean: false })] });
      mountJob();
      expect(await screen.findByText("Every draft is decided.")).toBeTruthy();
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it("the calls table names rejected drafts that were not queued again ('rejected before')", async () => {
    stubServer({ job: job({ output: { calls: [{ index: 0, requirements: 1, status: "done", kept: 1, costUsd: 0.1 }], kept: 1, dropped: { notSelected: 0, cut: 0, invalid: 0, rejected: 2 }, stopReason: null } }), proposals: [draft()] });
    mountJob();
    expect(await screen.findByText(/2 rejected before/)).toBeTruthy();
  });
});

describe("AC69: accept all clean", () => {
  it("counts the drafts the server calls clean (never re-derived), posts the job id and lists the created keys and the failures", async () => {
    // Flags alone would make the second look clean; the server's `clean` is what counts.
    const a = draft({ title: "Clean one" });
    const b = draft({ title: "Not clean though unflagged", clean: false });
    const c = draft({ title: "Clean two" });
    const calls = stubServer({
      proposals: [a, b, c],
      clean: () => reply(200, { created: ["T-TC-01", "T-TC-02"], failed: [{ id: c.id, error: "invalid", field: "title" }], skipped: 1 }),
    });
    mountJob();
    const button = await screen.findByRole("button", { name: "Accept all clean (2)" });
    await userEvent.click(button);
    await waitFor(() => expect(calls.find((call) => call.path === `/projects/${P}/proposals/accept-clean`)?.body).toEqual({ jobId: "job-9" }));
    const status = await screen.findByText(/Created 2 cases: T-TC-01, T-TC-02/);
    expect(status.textContent).toMatch(/Skipped 1/);
    expect(status.textContent).toMatch(/Failed: Clean two/);
  });

  it("is disabled when nothing is clean", async () => {
    stubServer({ proposals: [draft({ clean: false, flags: ["unsupported"] })] });
    mountJob();
    const button = (await screen.findByRole("button", { name: "Accept all clean (0)" })) as HTMLButtonElement;
    expect(button.disabled || button.getAttribute("aria-disabled") === "true").toBe(true);
  });
});

describe("AC74: the rules report on the job page", () => {
  it("shows the summary text, the counts, a row per draft with an outcome per rule, and the downloads", async () => {
    const unmet = draft({ title: "Unmet one" });
    const calls = stubServer({
      proposals: [unmet],
      report: REPORT([
        reportRow(unmet.id, "Unmet one", [result(1, "met", "ok"), result(2, "not-met", "steps 1: action or expected result empty", ["S2"]), ...allMet().slice(2, 8), result(9, "not-met", "similar to TC-14 (86%)", ["duplicate"]), ...allMet().slice(9)]),
      ]),
    });
    mountJob();
    expect(await screen.findByText("1 of 2 cases meet every computed rule")).toBeTruthy();
    const table = await screen.findByRole("table", { name: "Rules report" });
    expect(within(table).getAllByRole("columnheader").length).toBe(12);
    expect(within(table).getByText("steps 1: action or expected result empty")).toBeTruthy();
    expect(within(table).getByText("similar to TC-14 (86%)")).toBeTruthy();
    expect(within(table).getAllByText("Not checked").length).toBe(2);
    expect(calls.some((call) => call.path === "/jobs/job-9/report")).toBe(true);
    const csv = screen.getByRole("link", { name: "Download CSV" });
    const json = screen.getByRole("link", { name: "Download JSON" });
    expect(csv.getAttribute("href")).toBe("/api/v1/jobs/job-9/report?format=csv");
    expect(json.getAttribute("href")).toBe("/api/v1/jobs/job-9/report?format=json");
  });

  it("holds the 29119-3 mapping with 'mapped to' wording and no 'conforms to'", async () => {
    stubServer({ proposals: [draft()], report: REPORT([reportRow("p1", "Row", allMet())]) });
    const { container } = mountJob();
    await screen.findByText("1 of 2 cases meet every computed rule");
    const table = await screen.findByRole("table", { name: "29119-3 mapping" }).catch(() => null);
    const text = container.textContent ?? "";
    expect(text).toContain("mapped to");
    expect(text).not.toMatch(/conforms to/i);
    if (table) expect(within(table).getAllByText("not recorded")).toHaveLength(4);
    else expect(text).toContain("not recorded");
  });
});

describe("AC41: the instruction-like warning on the review screen", () => {
  it("shows 'This document contains text that looks like instructions to an AI' when the job says so, and the queue is still there", async () => {
    stubServer({ job: job({}, { instructionLike: true }), proposals: [draft({ title: "Still reviewable" })] });
    mountJob();
    expect(await screen.findByText(/This document contains text that looks like instructions to an AI/)).toBeTruthy();
    expect(await screen.findByText("Still reviewable")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Accept" })).toBeTruthy();
  });

  it("shows no warning for a job with instructionLike false, or for an older job without the field", async () => {
    stubServer({ job: job({}, { instructionLike: false }), proposals: [draft({ title: "Plain" })] });
    mountJob();
    await screen.findByText("Plain");
    expect(screen.queryByText(/looks like instructions/)).toBeNull();
    cleanup();
    vi.unstubAllGlobals();
    stubServer({ proposals: [draft({ title: "Older" })] });
    mountJob();
    await screen.findByText("Older");
    expect(screen.queryByText(/looks like instructions/)).toBeNull();
  });
});

describe("AC49: model-written text is plain text everywhere on the screen", () => {
  const SCRIPT = "<script>alert(1)</script>";
  const MARKUP = "**bold** <b>tag</b> [link](https://evil.example/x) https://evil.example/auto <img src=x onerror=alert(2)>";

  it("shows a <script> title, markdown, HTML and URLs in drafts and the report literally: no element, no link, no formatting", async () => {
    const evil = draft({
      title: SCRIPT, objective: MARKUP, preconditions: [MARKUP], testData: [MARKUP], postconditions: [MARKUP],
      steps: [{ action: MARKUP, data: SCRIPT, expected: MARKUP }],
      checks: checks({ S2: ["not-met", MARKUP] }),
    });
    stubServer({ proposals: [evil], report: REPORT([reportRow(evil.id, SCRIPT, [result(1, "met", "ok"), result(2, "not-met", MARKUP, ["S2"]), ...allMet().slice(2)])]) });
    const { container } = mountJob();
    await screen.findByText("1 of 2 cases meet every computed rule");
    await screen.findAllByText(SCRIPT, { exact: false });
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("b > b, strong")).toBeNull();
    for (const anchor of Array.from(container.querySelectorAll("a"))) expect(anchor.getAttribute("href") ?? "").not.toMatch(/evil\.example/);
    expect(screen.getAllByText(SCRIPT).length).toBeGreaterThan(0);
    expect(container.textContent).toContain("**bold** <b>tag</b> [link](https://evil.example/x)");
    expect(container.innerHTML).not.toContain("<script>");
    expect(container.innerHTML).not.toContain('onerror="alert(2)"');
    expect(container.innerHTML).not.toContain("<img");
  });

  it("a decided draft's case key is the only link made from queue data, and it points inside the app", async () => {
    stubServer({ proposals: [draft({ status: "accepted", caseKey: "T-TC-05", title: undefined, steps: undefined, checks: [], clean: false }), draft({ title: SCRIPT })] });
    const { container } = mountJob();
    await screen.findAllByText(SCRIPT);
    const links = Array.from(container.querySelectorAll("a")).map((anchor) => anchor.getAttribute("href") ?? "");
    expect(links.some((href) => href.startsWith("#/cases"))).toBe(true);
    expect(links.filter((href) => /^https?:/.test(href) && !href.startsWith("/api/v1/jobs/"))).toEqual([]);
  });
});

// ---------------------------------------------------------------- the coverage matrix

const COVERAGE = (requirements: unknown[]) => ({
  schemaVersion: 1, document: { id: D, name: "frd.docx" }, covered: 1, total: requirements.length, summary: `1 of ${requirements.length} requirements covered`, requirements,
});
const covRow = (key: string, extra: Record<string, unknown> = {}) => ({ id: "id-" + key, key, title: "Title " + key, anchor: "§" + key, cases: 0, caseKeys: [] as string[], techniques: [] as string[], latest: null as unknown, pending: 0, flag: "No cases", ...extra });

function stubCoverage(body: unknown, extra: Stub = {}) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const parsed = new URL(url, "http://localhost");
      const path = parsed.pathname.replace("/api/v1", "") + parsed.search;
      calls.push({ method: "GET", path });
      if (path === "/me") return reply(200, extra.me ?? { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === `/projects/${P}/documents/${D}/coverage`) return reply(200, body);
      return reply(200, []);
    }),
  );
  return calls;
}
const mountCoverage = (query = "") =>
  render(
    <MeProvider>
      <ProjectProvider>
        <CoveragePage documentId={D} query={new URLSearchParams(query)} />
      </ProjectProvider>
    </MeProvider>,
  );

describe("AC78 AC79: the coverage matrix", () => {
  const rows = [
    covRow("FR-1", { cases: 2, caseKeys: ["TC-01", "TC-02"], techniques: ["negative", "boundary-values"], latest: { status: "failed", at: "2026-03-02T10:00:00.000Z", caseKey: "TC-02", source: "manual" }, flag: null }),
    covRow("FR-2", { pending: 3 }),
  ];

  it("shows the summary 'X of Y requirements covered', a plain table with a row per requirement, pending drafts apart from coverage, and the flag No cases", async () => {
    stubCoverage(COVERAGE(rows));
    mountCoverage();
    expect(await screen.findByText(/1 of 2 requirements covered/)).toBeTruthy();
    const table = await screen.findByRole("table", { name: "Requirement coverage" });
    const headers = within(table).getAllByRole("columnheader").map((header) => header.textContent);
    expect(headers).toEqual(expect.arrayContaining(["Requirement", "Title", "Anchor", "Cases", "Techniques", "Latest result", "Flag"]));
    expect(headers.some((header) => /waiting/i.test(header ?? "") && /not coverage/i.test(header ?? ""))).toBe(true);
    const [first, second] = within(table).getAllByRole("row").slice(1);
    expect(within(first!).getByText("FR-1")).toBeTruthy();
    expect(within(first!).getByRole("link", { name: "TC-01" })).toBeTruthy();
    expect(within(first!).getByRole("link", { name: "TC-02" })).toBeTruthy();
    expect(first!.textContent).toMatch(/Negative testing, Boundary values|Boundary values, Negative testing/);
    expect(first!.textContent).toMatch(/failed/);
    expect(first!.textContent).toMatch(/manual/);
    expect(within(first!).queryByText("No cases")).toBeNull();
    expect(within(second!).getByText("No cases")).toBeTruthy();
    expect(within(second!).getByText("3")).toBeTruthy();
  });

  it("is one request however many requirements: 500 rows, one read of the matrix, no request per row", async () => {
    const many = Array.from({ length: 500 }, (_, index) => covRow("B-" + (index + 1)));
    const calls = stubCoverage(COVERAGE(many));
    mountCoverage();
    const table = await screen.findByRole("table", { name: "Requirement coverage" });
    expect(within(table).getAllByRole("row")).toHaveLength(501);
    expect(calls.filter((call) => call.path.includes("/coverage"))).toHaveLength(1);
    expect(calls.filter((call) => call.path !== "/me" && call.path !== "/projects" && !call.path.includes("/coverage"))).toEqual([]);
  });

  it("offers the CSV download and puts the focus on the row named by ?requirement=", async () => {
    stubCoverage(COVERAGE(rows));
    mountCoverage("requirement=FR-2");
    const link = await screen.findByRole("link", { name: /Download CSV/ });
    expect(link.getAttribute("href")).toBe(`/api/v1/projects/${P}/documents/${D}/coverage?format=csv`);
    await waitFor(() => expect(document.activeElement?.id).toBe("requirement-id-FR-2"));
  });

  it("AC49: a <script> requirement title and a URL in an anchor are literal text, not an element or a link", async () => {
    stubCoverage(COVERAGE([covRow("FR-9", { title: "<script>alert(1)</script>", anchor: "https://evil.example/a" })]));
    const { container } = mountCoverage();
    expect(await screen.findByText("<script>alert(1)</script>")).toBeTruthy();
    expect(container.querySelector("script")).toBeNull();
    for (const anchor of Array.from(container.querySelectorAll("a"))) expect(anchor.getAttribute("href") ?? "").not.toMatch(/evil\.example/);
  });
});

// ---------------------------------------------------------------- 77: the case shows where it came from

describe("AC77: a case drawer shows its requirement key and section anchor and links to the matrix", () => {
  const CASE: TestCase = {
    id: "c1", projectId: P, key: "FRD-TC-01", title: "Locked user is refused", folder: "frd", category: "functional", priority: "high", owner: "", preconditions: [],
    steps: [{ number: 1, action: "Open the app", expected: "The sign-in page shows", data: "" }], tags: ["technique:negative"], status: "draft", source: "ai", version: 1,
    requirementKeys: ["FR-012", "FR-099"], objective: "", testData: [], postconditions: [], riskKeys: [], executionType: "manual", estimateMinutes: null, automation: null,
    updatedAt: "2026-01-02T00:00:00Z", updatedBy: "",
  };
  const requirement = (key: string, extra: Record<string, unknown> = {}) => ({ id: "r-" + key, key, title: "Title " + key, url: null, documentId: D, source: "frd.docx", anchor: "§3.2.1, p.7", textLength: 10, ...extra });

  function stub(requirements: unknown[]) {
    const calls: Call[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const parsed = new URL(url, "http://localhost");
        const path = parsed.pathname.replace("/api/v1", "") + parsed.search;
        calls.push({ method: "GET", path });
        if (path === "/me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
        if (path === "/projects") return reply(200, [PROJECT]);
        if (path === `/projects/${P}/catalog`) return reply(200, [{ key: CASE.key, title: CASE.title, module: "frd", source: "ai", owner: "", file: null, last: null, history: [] }]);
        if (path === `/projects/${P}/cases`) return reply(200, [CASE]);
        if (path === `/projects/${P}/requirements`) return reply(200, requirements);
        return reply(200, []);
      }),
    );
    return calls;
  }
  const mount = () =>
    render(
      <MeProvider>
        <ProjectProvider>
          <CasesPage location={{ path: ["cases"], query: new URLSearchParams("case=FRD-TC-01") }} />
        </ProjectProvider>
      </MeProvider>,
    );

  it("shows 'FR-012 §3.2.1, p.7' as a link to the matrix of its document, and a requirement typed in by hand as its key only", async () => {
    const calls = stub([requirement("FR-012"), requirement("FR-099", { documentId: null, source: "", anchor: "" })]);
    mount();
    const link = await screen.findByRole("link", { name: "FR-012 §3.2.1, p.7" });
    expect(link.getAttribute("href")).toBe(`#/documents/${D}/coverage?requirement=FR-012`);
    expect(screen.getByText(/FR-099/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: /FR-099/ })).toBeNull();
    // One request for all the anchors.
    expect(calls.filter((call) => call.path === `/projects/${P}/requirements`)).toHaveLength(1);
  });
});
