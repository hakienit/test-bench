import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { GeneratePage } from "./generate";
import { JobPage } from "./job";

// TB-058 slice b, acceptance tests of the Generate screen and the generation job page, from the spec's wording (criteria
// 28, 31-35, 41, 43, 49, 53, 54, 59, 61, 62). The notice is spelled out here, not imported, so a change to it fails.

const P = "11111111-1111-4111-8111-111111111111";
const D = "33333333-3333-4333-8333-333333333333";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const NOTICE = "The text of the selected requirements is sent to Claude through your own Claude subscription. Test Bench sends it nowhere else and stores it only in this installation's data folder.";
const DOCUMENT = { id: D, projectId: P, name: "frd.docx", format: "docx", size: 2048, sha256: "x", prefix: "FRD", requirementCount: 3, createdAt: "2026-05-01T09:00:00Z", updatedAt: "2026-05-01T09:00:00Z" };
const requirement = (n: number, extra: Record<string, unknown> = {}) => ({ id: "r" + n, key: "FR-" + n, title: "Title " + n, url: null, documentId: D, source: "frd.docx", anchor: "§" + n, textLength: 100 + n, ...extra });
const ESTIMATE = { documentId: D, requirementCount: 2, characters: 12345, estimatedTokens: 4000, estimate: true, calls: 1, redaction: true, redactions: { email: 2, phone: 1 }, instructionLike: false, cost: { generations: 0, perRequirementUsd: null, estimateUsd: null } };
// TB-067a: Start is disabled unless Claude Code's text provider is verified, so the default stub verifies it.
const VERIFIED_CLAUDE = { id: "claude-text", label: "Claude Code, no tools", agent: "claude", capability: "text", isolation: "tool", available: true, version: "2.1.0", verified: true, detail: "" };
const SIX = ["equivalence-partitioning", "boundary-values", "decision-table", "state-transition", "negative", "security"];
const account = (admin = false) => ({ id: "u1", username: "lee", name: "Lee", kind: "internal", admin, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null });
const hostedMe = (permissions: string[], admin = false) => ({ mode: "hosted", user: account(admin), projects: { [P]: permissions }, permissions: [] });

const EMPTY_REPORT = {
  schemaVersion: 1, jobId: "job-9", documentId: D, document: "frd.docx", generatedAt: "2026-05-02T09:00:00Z",
  summary: { meetEveryComputedRule: 0, cases: 0, pending: 0, accepted: 0, rejected: 0, text: "0 of 0 cases meet every computed rule" },
  rules: [], rows: [], mapping: [], mappingNote: "",
};

interface Stub {
  me?: unknown;
  requirements?: unknown[];
  settings?: Record<string, unknown>;
  providers?: unknown[];
  estimate?: () => Response;
  generate?: () => Response;
  job?: unknown;
}
function stubServer(stub: Stub = {}) {
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
      calls.push({ method: init?.method ?? "GET", path, body });
      if (path === "/me") return reply(200, stub.me ?? { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === `/projects/${P}/documents`) return reply(200, [DOCUMENT]);
      if (path === `/projects/${P}/requirements`) return reply(200, stub.requirements ?? [requirement(1), requirement(2), requirement(3)]);
      if (path === "/agent/settings") return reply(200, { enabled: true, allowToolIsolation: false, codeJobs: false, documents: true, ...stub.settings });
      if (path === "/agent/providers") return reply(200, stub.providers ?? [VERIFIED_CLAUDE]);
      if (path === `/projects/${P}/generations/estimate`) return stub.estimate?.() ?? reply(200, ESTIMATE);
      if (path === `/projects/${P}/generations`) return stub.generate?.() ?? reply(202, { id: "job-1", scenario: "cases-from-documents", status: "running" });
      if (path === "/jobs/job-9") return reply(200, stub.job);
      // The job page also asks for the review queue and the rules report (TB-058c): answer with valid empty bodies.
      if (path.startsWith(`/projects/${P}/proposals?`)) return reply(200, []);
      if (path.startsWith("/jobs/job-9/report")) return reply(200, EMPTY_REPORT);
      return reply(200, []);
    }),
  );
  return calls;
}
const posts = (calls: ReturnType<typeof stubServer>, suffix: string) => calls.filter((call) => call.method === "POST" && call.path === `/projects/${P}/${suffix}`);

const mount = () =>
  render(
    <MeProvider>
      <ProjectProvider>
        <GeneratePage />
      </ProjectProvider>
    </MeProvider>,
  );
const startButton = () => screen.getByRole("button", { name: "Start generating" }) as HTMLButtonElement;
const choose = async (...keys: string[]) => {
  for (const key of keys) await userEvent.click(await screen.findByRole("checkbox", { name: new RegExp("^" + key + " ") }));
};
const confirmNotice = () => userEvent.click(screen.getByRole("checkbox", { name: "I confirm the text goes to Claude" }));
const estimateNow = () => userEvent.click(screen.getByRole("button", { name: "Estimate what will be sent" }));

beforeEach(() => {
  location.hash = "";
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("AC61: the notice", () => {
  it("reads exactly as the spec says in local mode", async () => {
    stubServer();
    mount();
    expect(await screen.findByText(NOTICE)).toBeTruthy();
  });

  it("names the server's subscription on a hosted instance, and still says nothing else receives the text", async () => {
    stubServer({ me: hostedMe(["ai.use", "cases.write"]) });
    mount();
    const notice = await screen.findByText(/sent to Claude through/);
    expect(notice.textContent).toMatch(/server's Claude subscription/);
    expect(notice.textContent).toContain("Test Bench sends it nowhere else");
    expect(notice.textContent).not.toContain("your own Claude subscription");
  });
});

describe("AC62: keyboard and screen reader", () => {
  it("every control is reachable by Tab and has an accessible name", async () => {
    stubServer();
    mount();
    await screen.findByRole("group", { name: "Techniques" });
    const wanted: Array<[Parameters<typeof screen.getByRole>[0], string | RegExp]> = [
      ["checkbox", /^FR-1 /],
      ["checkbox", "Equivalence partitioning"],
      ["checkbox", "Boundary values"],
      ["checkbox", "Decision table"],
      ["checkbox", "State transition"],
      ["checkbox", "Negative testing"],
      ["checkbox", "Security"],
      ["switch", /Redact emails/],
      ["button", "Estimate what will be sent"],
      ["checkbox", "I confirm the text goes to Claude"],
      ["button", "Start generating"],
    ];
    const controls = wanted.map(([role, name]) => screen.getByRole(role, { name }) as HTMLElement);
    expect(screen.getByRole("textbox", { name: /Budget/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Document/ })).toBeTruthy();
    for (const control of controls) {
      expect(control.tabIndex, control.outerHTML).toBeGreaterThanOrEqual(0);
      expect((control as HTMLButtonElement).disabled, control.outerHTML).not.toBe(true);
    }
    const reached = new Set<Element | null>();
    document.body.focus();
    for (let step = 0; step < 80 && !reached.has(startButton()); step++) {
      await userEvent.tab();
      reached.add(document.activeElement);
    }
    for (const control of controls) expect(reached.has(control), "not reached by Tab: " + control.outerHTML).toBe(true);
  });

  it("a person using only the keyboard can choose, tick the notice and start", async () => {
    const calls = stubServer();
    mount();
    const first = (await screen.findByRole("checkbox", { name: /^FR-1 / })) as HTMLInputElement;
    first.focus();
    await userEvent.keyboard(" ");
    expect(first.checked).toBe(true);
    const notice = screen.getByRole("checkbox", { name: "I confirm the text goes to Claude" }) as HTMLInputElement;
    notice.focus();
    await userEvent.keyboard(" ");
    expect(notice.checked).toBe(true);
    startButton().focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(posts(calls, "generations")).toHaveLength(1));
    await waitFor(() => expect(location.hash).toBe("#/ai/jobs/job-1"));
  });

  it("problems are announced in an alert, not only shown", async () => {
    stubServer();
    mount();
    await screen.findByRole("group", { name: "Techniques" });
    await userEvent.click(startButton());
    expect((await screen.findByRole("alert")).textContent).toBeTruthy();
  });
});

describe("AC28, AC32: starting", () => {
  it("posts the chosen requirements and techniques with the confirmation, budget, redaction and Claude as the agent", async () => {
    const calls = stubServer();
    mount();
    await choose("FR-2", "FR-3");
    await userEvent.click(screen.getByRole("checkbox", { name: "Security" }));
    await confirmNotice();
    await userEvent.click(startButton());
    await waitFor(() => expect(location.hash).toBe("#/ai/jobs/job-1"));
    expect(posts(calls, "generations")[0]!.body).toEqual({
      requirementIds: ["r2", "r3"],
      techniques: SIX.filter((id) => id !== "security"),
      redaction: true,
      agent: "claude",
      noticeConfirmed: true,
      budgetUsd: 2,
    });
  });

  it("without the ticked notice nothing is sent and the person is told why", async () => {
    const calls = stubServer();
    mount();
    await choose("FR-1");
    await userEvent.click(startButton());
    expect((await screen.findByRole("alert")).textContent).toMatch(/Tick the box that says the text goes to Claude/);
    expect(posts(calls, "generations")).toHaveLength(0);
  });

  it("an out-of-range budget is refused before the request (0.01 to 50 USD)", async () => {
    const calls = stubServer();
    mount();
    await choose("FR-1");
    await confirmNotice();
    const budget = screen.getByRole("textbox", { name: /Budget/ });
    for (const value of ["0", "0.009", "50.01", "abc", ""]) {
      await userEvent.clear(budget);
      if (value) await userEvent.type(budget, value);
      await userEvent.click(startButton());
      expect((await screen.findByRole("alert")).textContent, JSON.stringify(value)).toMatch(/0\.01 to 50/);
    }
    expect(posts(calls, "generations")).toHaveLength(0);
    await userEvent.clear(budget);
    await userEvent.type(budget, "50");
    await userEvent.click(startButton());
    await waitFor(() => expect(posts(calls, "generations")).toHaveLength(1));
    expect(posts(calls, "generations")[0]!.body.budgetUsd).toBe(50);
  });
});

describe("AC31, AC43, AC41: the estimate", () => {
  it("shows characters, tokens labelled as an estimate, calls and counts per kind; it never shows a value and starts nothing", async () => {
    const decoy = "jane.doe@corp-example.test";
    const calls = stubServer({ estimate: () => reply(200, { ...ESTIMATE, examples: [decoy], values: { email: [decoy] } }) });
    mount();
    await choose("FR-1", "FR-2");
    await estimateNow();
    expect(await screen.findByText("12,345")).toBeTruthy();
    expect(screen.getByText("Estimated tokens (estimate)")).toBeTruthy();
    expect(screen.getByText("4,000")).toBeTruthy();
    expect(screen.getByText("Model calls")).toBeTruthy();
    const replaced = screen.getByText("Replaced before sending").parentElement!;
    expect(replaced.textContent).toContain("Emails2");
    expect(replaced.textContent).toContain("Phone numbers1");
    expect(document.body.textContent).not.toContain(decoy);
    expect(posts(calls, "generations")).toHaveLength(0);
    expect(posts(calls, "generations/estimate")).toHaveLength(1);
  });

  it("switching redaction off is said on screen and sent as false for this generation", async () => {
    const calls = stubServer({ estimate: () => reply(200, { ...ESTIMATE, redaction: false, redactions: {} }) });
    mount();
    await choose("FR-1");
    await userEvent.click(screen.getByRole("switch", { name: /Redact emails/ }));
    expect(screen.getByText(/Redaction is off for this generation/)).toBeTruthy();
    await estimateNow();
    expect(await screen.findByText("Redaction is off: nothing is replaced.")).toBeTruthy();
    expect(posts(calls, "generations/estimate")[0]!.body.redaction).toBe(false);
    await confirmNotice();
    await userEvent.click(startButton());
    await waitFor(() => expect(posts(calls, "generations")).toHaveLength(1));
    expect(posts(calls, "generations")[0]!.body.redaction).toBe(false);
  });

  it("an estimate that no longer matches the choice is withdrawn", async () => {
    stubServer();
    mount();
    await choose("FR-1");
    await estimateNow();
    expect(await screen.findByText("12,345")).toBeTruthy();
    await choose("FR-2");
    expect(screen.queryByText("12,345")).toBeNull();
  });

  it("AC41: the warning about text that looks like instructions shows, and starting stays possible", async () => {
    stubServer({ estimate: () => reply(200, { ...ESTIMATE, instructionLike: true }) });
    mount();
    await choose("FR-1");
    await estimateNow();
    expect(await screen.findByText("This document contains text that looks like instructions to an AI")).toBeTruthy();
    expect(startButton().disabled).toBe(false);
  });
});

describe("AC33, AC34, AC35, AC55: what the server refuses is said in words, never as a code", () => {
  it.each([
    [400, { error: "too-large", field: "requirements" }, /too long/i, "too-large"],
    [400, { error: "ai-disabled", field: "ai" }, /AI is switched off/, "ai-disabled"],
    [400, { error: "documents-off", field: "ai" }, /documents to Claude is switched off/, "documents-off"],
    [400, { error: "no-text-provider", field: "provider" }, /Claude Code is not verified yet\. Verify it in the AI workbench, then start again\./, "no-text-provider"],
    [400, { error: "invalid", field: "agent" }, /only to Claude Code/, "invalid"],
    [409, { error: "generation-running" }, /already running/, "generation-running"],
  ])("%i %j", async (status, body, words, code) => {
    stubServer({ generate: () => reply(status, body) });
    mount();
    await choose("FR-1");
    await confirmNotice();
    await userEvent.click(startButton());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(words);
    expect(alert.textContent).not.toContain(code);
  });
});

describe("AC59: hosted instances", () => {
  it("a Member (ai.use, cases.write) with the document switch on can start", async () => {
    const calls = stubServer({ me: hostedMe(["ai.use", "cases.write"]), settings: { documents: true } });
    mount();
    await choose("FR-1");
    await confirmNotice();
    expect(startButton().disabled).toBe(false);
    await userEvent.click(startButton());
    await waitFor(() => expect(posts(calls, "generations")).toHaveLength(1));
  });

  it("with the switch off the page shows why and Start is disabled; no request goes out", async () => {
    const calls = stubServer({ me: hostedMe(["ai.use", "cases.write"]), settings: { documents: false } });
    mount();
    expect(await screen.findByText(/Sending documents to Claude is switched off on this instance/)).toBeTruthy();
    expect(startButton().disabled).toBe(true);
    await choose("FR-1");
    await confirmNotice();
    await userEvent.click(startButton());
    expect(posts(calls, "generations")).toHaveLength(0);
  });

  it("a Viewer, or any account without ai.use, gets a message and no form; nothing is requested", async () => {
    for (const permissions of [[], ["manual.execute"]]) {
      cleanup();
      const calls = stubServer({ me: hostedMe(permissions) });
      mount();
      expect(await screen.findByText(/needs permission to use AI/)).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Start generating" })).toBeNull();
      expect(calls.some((call) => call.path.includes("/generations") || call.path.includes("/documents"))).toBe(false);
    }
  });
});

describe("AC49: plain text", () => {
  it("requirement titles from a document are shown as typed, never as markup", async () => {
    stubServer({ requirements: [requirement(1, { title: "<script>alert(1)</script> <img src=x onerror=alert(1)>" })] });
    mount();
    const box = await screen.findByRole("checkbox", { name: /^FR-1 / });
    expect(box.closest("label")!.textContent).toContain("<script>alert(1)</script> <img src=x onerror=alert(1)>");
    expect(document.querySelector("script, img")).toBeNull();
  });
});

describe("AC53, AC54: the generation job page", () => {
  const job = (extra: Record<string, unknown>) => ({
    id: "job-9", projectId: P, scenario: "cases-from-documents", title: "Cases from frd.docx", status: "review", provider: "claude-text", agent: "claude", model: "", costUsd: 0.42,
    input: { documentId: D, requirements: [{ key: "FR-1", sha256: "a" }], techniques: ["negative"], redaction: true, budgetUsd: 2 },
    output: { calls: [{ index: 0, requirements: 1, status: "done", kept: 3, costUsd: 0.2 }], kept: 3, dropped: { notSelected: 0, cut: 0, invalid: 0 }, stopReason: null },
    errorCode: null, branch: null, baseBranch: null, verifyRunId: null, commitSha: null, mergeRequestUrl: null, createdAt: "2026-05-01T09:00:00Z", events: [],
    ...extra,
  });
  const mountJob = () =>
    render(
      <MeProvider>
        <ProjectProvider>
          <JobPage jobId="job-9" />
        </ProjectProvider>
      </MeProvider>,
    );

  it("AC53: a job that ran out of budget says stopped: budget and keeps the drafts of the finished calls", async () => {
    stubServer({ job: job({ output: { calls: [{ index: 0, requirements: 1, status: "done", kept: 3, costUsd: 0.6 }], kept: 3, dropped: { notSelected: 0, cut: 0, invalid: 0 }, stopReason: "budget" } }) });
    mountJob();
    expect(await screen.findByText("stopped: budget")).toBeTruthy();
    expect(within(await screen.findByRole("table", { name: "Model calls" })).getAllByRole("row")).toHaveLength(2);
  });

  it("AC54: a running generation offers Cancel; a cancelled one says the drafts stay", async () => {
    stubServer({ job: job({ status: "running", output: null }) });
    mountJob();
    expect(await screen.findByRole("button", { name: "Cancel job" })).toBeTruthy();
    cleanup();
    stubServer({ job: job({ status: "cancelled", output: { calls: [], kept: 2, dropped: { notSelected: 0, cut: 0, invalid: 0 }, stopReason: "cancelled" } }) });
    mountJob();
    expect(await screen.findByText(/Drafts already received stay in the queue/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel job" })).toBeNull();
  });

  it("AC49: a job title with markup is plain text", async () => {
    stubServer({ job: job({ title: "<img src=x onerror=alert(1)> Cases" }) });
    mountJob();
    await screen.findByRole("table", { name: "Model calls" });
    expect(document.querySelector("img")).toBeNull();
  });

  it("AC57: the page holds counts and keys only: nothing of the requirement text", async () => {
    stubServer({ job: job({}) });
    mountJob();
    await screen.findByRole("table", { name: "Model calls" });
    expect(screen.getByText("1: FR-1")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/sha256|"a"/);
  });
});
