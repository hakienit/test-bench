import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { CoveragePage } from "./coverage";
import { ProposalQueue, RulesReport } from "./proposal-queue";

// TB-058c: the review queue, the rules report and the coverage matrix of one document.

const P = "11111111-1111-4111-8111-111111111111";
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const JOB = { id: "job-1", projectId: P, status: "review" as const, output: { kept: 3 } };
const check = (id: string, rule: number, outcome: string, hint = "Fine.") => ({ id, group: "structure", severity: "major", rule, title: "Title of " + id, outcome, heuristic: false, label: null, hint, steps: [] });
const draft = (n: number, extra: Record<string, unknown> = {}) => ({
  id: "p" + n, jobId: "job-1", requirementId: "r1", requirementKey: "FR-1", anchor: "§3.2, p.7", technique: "boundary-values", status: "pending",
  flags: [], duplicateOf: null, clean: true, caseKey: null, title: "Draft " + n, objective: "Prove " + n,
  priority: "high", category: "functional", preconditions: [], testData: [], steps: [{ action: "Do " + n, data: "", expected: "See " + n }], postconditions: [],
  checks: [check("S1", 1, "met", "Title of S1")], createdAt: "2026-01-01T00:00:00Z", ...extra,
});
const account = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const hostedMe = (permissions: string[]) => ({ mode: "hosted", user: account, projects: { [P]: permissions }, permissions: [] });

interface Stub {
  me?: unknown;
  proposals?: () => unknown;
  accept?: (id: string, body: any) => Response;
  clean?: () => Response;
  report?: unknown;
  coverage?: Response;
}

function stubServer(stub: Stub = {}) {
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method: init?.method ?? "GET", path, body });
      if (path === "/me") return reply(200, stub.me ?? { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [{ id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }]);
      if (path.startsWith(`/projects/${P}/proposals?`)) return reply(200, stub.proposals?.() ?? []);
      const accept = /^\/proposals\/(.+)\/accept$/.exec(path);
      if (accept) return stub.accept?.(accept[1]!, body) ?? reply(201, { key: "FR-TC-02" });
      if (/^\/proposals\/.+\/reject$/.test(path)) return new Response(null, { status: 204 });
      if (path === `/projects/${P}/proposals/accept-clean`) return stub.clean?.() ?? reply(200, { created: [], failed: [], skipped: 0 });
      if (path === "/jobs/job-1/report") return reply(200, stub.report);
      if (path.includes("/coverage")) return stub.coverage ?? reply(200, {});
      return reply(200, []);
    }),
  );
  return calls;
}

const queue = (onDecided = () => {}) =>
  render(
    <MeProvider>
      <ProposalQueue job={JOB} onDecided={onDecided} />
    </MeProvider>,
  );
const row = async (title: string) => within(await screen.findByRole("group", { name: title }));

beforeEach(() => {
  location.hash = "";
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ProposalQueue", () => {
  it("groups drafts by requirement and shows flags, checks and the three decisions", async () => {
    stubServer({
      proposals: () => [
        draft(1, { flags: ["unsupported", "duplicate"], clean: false, duplicateOf: { caseKey: "TC-12", proposalId: null, similarity: 86 }, checks: [check("S2", 2, "not-met", "Step 2 has no expected result.")] }),
        draft(2, { flags: ["duplicate"], duplicateOf: { caseKey: null, proposalId: "p1", similarity: 91 } }),
        { id: "p3", jobId: "job-1", requirementId: "r1", requirementKey: "FR-1", anchor: "§3.2, p.7", technique: "negative", status: "accepted", flags: [], duplicateOf: null, checks: [], clean: false, caseKey: "FRD-TC-01", createdAt: "" },
      ],
    });
    queue();
    expect(await screen.findByRole("heading", { name: "FR-1 §3.2, p.7" })).toBeTruthy();
    const first = await row("Draft 1");
    expect(first.getByText("basis not found in the document")).toBeTruthy();
    expect(first.getByText("duplicate of TC-12 (86%)")).toBeTruthy();
    expect(first.getByText("Not met")).toBeTruthy();
    expect(first.getByText("Rule 2")).toBeTruthy();
    expect(first.getByText("Step 2 has no expected result.")).toBeTruthy();
    for (const name of ["Accept", "Edit and accept", "Reject"]) expect(first.getByRole("button", { name })).toBeTruthy();
    expect(screen.getByRole("link", { name: "FRD-TC-01" }).getAttribute("href")).toBe("#/cases?case=FRD-TC-01");
    expect(screen.getByRole("button", { name: "Accept all clean (1)" })).toBeTruthy();
    // The twin draft is a button that moves the cursor to its row.
    await userEvent.click((await row("Draft 2")).getByRole("button", { name: "duplicate of another draft (91%)" }));
    expect(document.activeElement?.id).toBe("proposal-p1");
  });

  it("TB-067: shows the basis and assumptions as literal text, keeps the assumption badge beside clean, and prefills the dialog", async () => {
    const markup = "<img src=x onerror=alert(1)> https://example.com/x";
    stubServer({ proposals: () => [draft(1, { flags: ["assumption", "secret-like"], basis: markup, assumptions: ["Expiry day is inclusive", markup], folder: "coupons-frd", preconditions: ["A coupon exists"] })] });
    queue();
    const first = await row("Draft 1");
    expect(first.getByText("Basis (from the document)")).toBeTruthy();
    expect(first.getAllByText(markup)).toHaveLength(2);
    expect(first.getByText("Assumptions")).toBeTruthy();
    expect(first.getByText("Expiry day is inclusive")).toBeTruthy();
    expect(first.getByText("assumption")).toBeTruthy();
    expect(first.getByText("looks like a password or token")).toBeTruthy();
    expect(first.queryByRole("link")).toBeNull();
    expect(document.querySelector("img")).toBeNull();
    await userEvent.click(first.getByRole("button", { name: "Edit and accept" }));
    const dialog = await screen.findByRole("dialog");
    // By name, not label: the dialog's "Folder" label is renamed in another slice.
    expect(dialog.querySelector<HTMLInputElement>('[name="folder"]')!.value).toBe("coupons-frd");
    expect(dialog.querySelector<HTMLTextAreaElement>('[name="preconditions"]')!.value).toBe(["A coupon exists", "Assumption: Expiry day is inclusive", "Assumption: " + markup].join("\n"));
  });

  it("accepts one draft, says which case it became and reloads", async () => {
    const calls = stubServer({ proposals: () => [draft(1)] });
    const decided = vi.fn();
    queue(decided);
    await userEvent.click((await row("Draft 1")).getByRole("button", { name: "Accept" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Accepted as FR-TC-02."));
    expect(calls.find((call) => call.path === "/proposals/p1/accept")?.method).toBe("POST");
    expect(decided).toHaveBeenCalled();
    expect(calls.filter((call) => call.path.startsWith(`/projects/${P}/proposals?`)).length).toBe(2);
  });

  it("words already-decided and a field error, and keeps the draft", async () => {
    let next = reply(409, { error: "already-decided" });
    stubServer({ proposals: () => [draft(1)], accept: () => next });
    queue();
    await userEvent.click((await row("Draft 1")).getByRole("button", { name: "Accept" }));
    expect((await screen.findByRole("alert")).textContent).toContain("already decided");
    next = reply(400, { error: "invalid", field: "steps" });
    await userEvent.click((await row("Draft 1")).getByRole("button", { name: "Accept" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Steps: every step needs an action and an expected result."));
    expect(screen.queryByText(/invalid/)).toBeNull();
  });

  it("accepts all clean drafts and lists created keys and failures", async () => {
    stubServer({
      proposals: () => [draft(1), draft(2)],
      clean: () => reply(200, { created: ["FR-TC-02"], failed: [{ id: "p2", error: "too-long", field: "title" }], skipped: 1 }),
    });
    queue();
    await userEvent.click(await screen.findByRole("button", { name: "Accept all clean (2)" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Created 1 case: FR-TC-02. Skipped 1. Failed: Draft 2 (Title: Too long.)."));
  });

  it("refused role: without cases.write a person can only reject", async () => {
    stubServer({ me: hostedMe(["ai.use"]), proposals: () => [draft(1)] });
    queue();
    const first = await row("Draft 1");
    expect(first.getByRole("button", { name: "Reject" })).toBeTruthy();
    expect(first.queryByRole("button", { name: "Accept" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Accept all clean/ })).toBeNull();
    expect(screen.getByText(/can reject drafts but not create cases/)).toBeTruthy();
  });

  it("renders model text as plain text, never markup", async () => {
    stubServer({ proposals: () => [draft(1, { title: "<script>alert(1)</script>", objective: "[x](https://evil.test)" })] });
    const { container } = queue();
    expect(await screen.findByText("<script>alert(1)</script>")).toBeTruthy();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector('a[href*="evil"]')).toBeNull();
  });

  it("shows the empty state", async () => {
    stubServer({ proposals: () => [] });
    queue();
    expect(await screen.findByText("No drafts in this job.")).toBeTruthy();
  });
});

describe("RulesReport", () => {
  it("shows the summary, the rule table and the two downloads", async () => {
    stubServer({
      report: {
        schemaVersion: 1, jobId: "job-1", documentId: null, document: "frd.md", generatedAt: "", summary: { meetEveryComputedRule: 1, cases: 2, pending: 2, accepted: 0, rejected: 0, text: "1 of 2 cases meet every computed rule" },
        rules: [{ rule: 1, text: "One objective per case.", kind: "computed-and-heuristic" }, { rule: 8, text: "Independent of other cases.", kind: "person" }],
        rows: [{ proposalId: "p1", status: "pending", caseKey: null, requirementKey: "FR-1", anchor: "", technique: "negative", title: "Draft 1",
          results: [{ rule: 1, checks: ["S1"], outcome: "not-met", heuristic: false, label: null, hint: "Title is empty." }, { rule: 8, checks: [], outcome: "not-checked", heuristic: false, label: null, hint: "" }] }],
        mapping: [{ item: "identifier", field: "Key" }], mappingNote: "Mapped, not audited.",
      },
    });
    render(
      <MeProvider>
        <RulesReport job={JOB} round={0} />
      </MeProvider>,
    );
    expect(await screen.findByText("1 of 2 cases meet every computed rule")).toBeTruthy();
    expect(screen.getByText("Title is empty.")).toBeTruthy();
    expect(screen.getByText("Not checked")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Download CSV" }).getAttribute("href")).toBe("/api/v1/jobs/job-1/report?format=csv");
    expect(screen.getByRole("link", { name: "Download JSON" }).getAttribute("href")).toBe("/api/v1/jobs/job-1/report?format=json");
    expect(screen.queryByText(/conforms to/)).toBeNull();
  });
});

describe("CoveragePage", () => {
  const coverage = {
    schemaVersion: 1, document: { id: "d1", name: "frd.md" }, covered: 1, total: 2, summary: "1 of 2 requirements covered",
    requirements: [
      { id: "r1", key: "FR-1", title: "Sign in", anchor: "§1", cases: 2, caseKeys: ["L01", "L02"], techniques: ["boundary-values"], latest: { status: "failed", at: "2026-05-01T09:00:00Z", caseKey: "L01", source: "manual" }, pending: 0, flag: null },
      { id: "r2", key: "FR-2", title: "Sign out", anchor: "§2", cases: 0, caseKeys: [], techniques: [], latest: null, pending: 3, flag: "No cases" },
    ],
  };
  const page = (focus = "") =>
    render(
      <MeProvider>
        <ProjectProvider>
          <CoveragePage documentId="d1" query={new URLSearchParams(focus ? { requirement: focus } : {})} />
        </ProjectProvider>
      </MeProvider>,
    );

  it("shows the summary, the rows, the flag and the CSV link, and focuses the asked row", async () => {
    const calls = stubServer({ coverage: reply(200, coverage) });
    page("FR-2");
    expect(await screen.findByText("frd.md: 1 of 2 requirements covered")).toBeTruthy();
    expect(screen.getByText("No cases")).toBeTruthy();
    expect(screen.getByText("Boundary values")).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Drafts waiting (not coverage)" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Download CSV" }).getAttribute("href")).toBe(`/api/v1/projects/${P}/documents/d1/coverage?format=csv`);
    await waitFor(() => expect(document.activeElement?.id).toBe("requirement-r2"));
    expect(calls.filter((call) => call.path.includes("/coverage")).length).toBe(1);
  });

  it("says why an external account sees nothing", async () => {
    stubServer({ coverage: reply(403, { error: "forbidden" }) });
    page();
    expect((await screen.findByRole("alert")).textContent).toContain("Your role does not allow this.");
  });
});
