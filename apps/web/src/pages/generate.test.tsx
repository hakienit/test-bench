import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { GENERATE_NOTICE, GENERATE_NOTICE_HOSTED, GeneratePage } from "./generate";
import { JobPage } from "./job";

// TB-058b criteria 31, 32, 43, 59, 61, 62 and the screen side of 28-30, 33-35, 53, 54.

const P = "11111111-1111-4111-8111-111111111111";
const D = "33333333-3333-4333-8333-333333333333";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const DOCUMENT = { id: D, projectId: P, name: "frd.docx", format: "docx", size: 2048, sha256: "x", prefix: "FRD", requirementCount: 3, version: 1, toReview: 0, createdAt: "2026-05-01T09:00:00Z", updatedAt: "2026-05-01T09:00:00Z" };
const requirement = (n: number, extra: Record<string, unknown> = {}) => ({
  id: "r" + n, key: "FR-" + n, title: "Title " + n, url: null, documentId: D, source: "frd.docx", anchor: "§" + n, textLength: 100 + n, documentVersion: 1, removedAt: null, ...extra,
});
const ESTIMATE = {
  documentId: D, requirementCount: 2, characters: 12345, estimatedTokens: 4000, estimate: true, calls: 1, redaction: true,
  redactions: { email: 2, phone: 1 }, instructionLike: false, cost: { generations: 0, perRequirementUsd: null, estimateUsd: null },
};
// TB-067a: Start is disabled unless Claude Code's text provider is verified, so the default stub verifies it.
const VERIFIED_CLAUDE = { id: "claude-text", label: "Claude Code, no tools", agent: "claude", capability: "text", isolation: "tool", available: true, version: "2.1.0", verified: true, detail: "" };
const account = (admin = false) => ({ id: "u1", username: "lee", name: "Lee", kind: "internal", admin, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null });
const hostedMe = (permissions: string[], admin = false) => ({ mode: "hosted", user: account(admin), projects: { [P]: permissions }, permissions: [] });

const EMPTY_REPORT = {
  schemaVersion: 1, jobId: "job-9", documentId: D, document: "frd.docx", generatedAt: "2026-05-02T09:00:00Z",
  summary: { meetEveryComputedRule: 0, cases: 0, pending: 0, accepted: 0, rejected: 0, text: "0 of 0 cases meet every computed rule" },
  rules: [], rows: [], mapping: [], mappingNote: "",
};

interface Stub {
  me?: unknown;
  documents?: unknown[] | (() => Response);
  requirements?: unknown[];
  settings?: Record<string, unknown>;
  providers?: unknown[];
  estimate?: (body: unknown) => Response;
  generate?: (body: unknown) => Response;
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
      if (path === `/projects/${P}/documents`) return typeof stub.documents === "function" ? stub.documents() : reply(200, stub.documents ?? [DOCUMENT]);
      if (path === `/projects/${P}/requirements`) return reply(200, stub.requirements ?? [requirement(1), requirement(2), requirement(3)]);
      if (path === "/agent/settings") return reply(200, { enabled: true, allowToolIsolation: false, codeJobs: false, documents: true, ...stub.settings });
      if (path === "/agent/providers") return reply(200, stub.providers ?? [VERIFIED_CLAUDE]);
      if (path === `/projects/${P}/generations/estimate`) return stub.estimate?.(body) ?? reply(200, ESTIMATE);
      if (path === `/projects/${P}/generations`) return stub.generate?.(body) ?? reply(202, { id: "job-1", scenario: "cases-from-documents", status: "running" });
      if (path === "/jobs/job-9") return reply(200, stub.job);
      // The job page also asks for the review queue and the rules report (TB-058c): answer with valid empty bodies.
      if (path.startsWith(`/projects/${P}/proposals?`)) return reply(200, []);
      if (path.startsWith("/jobs/job-9/report")) return reply(200, EMPTY_REPORT);
      return reply(200, []);
    }),
  );
  return calls;
}

const mount = () =>
  render(
    <MeProvider>
      <ProjectProvider>
        <GeneratePage />
      </ProjectProvider>
    </MeProvider>,
  );

const start = () => userEvent.click(screen.getByRole("button", { name: "Start generating" }));
const choose = async (...keys: string[]) => {
  for (const key of keys) await userEvent.click(await screen.findByRole("checkbox", { name: new RegExp("^" + key + " ") }));
};
const confirmNotice = () => userEvent.click(screen.getByRole("checkbox", { name: "I confirm the text goes to Claude" }));

beforeEach(() => {
  location.hash = "";
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Generate screen", () => {
  it("shows the loading text, then the requirement picker with all six techniques on and redaction on", async () => {
    stubServer();
    mount();
    expect(screen.getByRole("heading", { name: "Generate cases", level: 1 })).toBeTruthy();
    expect(screen.getByText("Loading…")).toBeTruthy();
    const group = await screen.findByRole("group", { name: "Techniques" });
    const boxes = within(group).getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes.map((box) => box.checked)).toEqual([true, true, true, true, true, true]);
    expect(boxes.map((box) => box.closest("label")?.textContent)).toContain("Equivalence partitioning");
    expect((screen.getByRole("switch", { name: /Redact emails/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("textbox", { name: "Budget (USD)" }) as HTMLInputElement).value).toBe("2");
    expect(screen.getByText("Requirements: 0 of 3 chosen (1 to 50)", { exact: false })).toBeTruthy();
  });

  it("empty: says what to do next and links to Requirement documents", async () => {
    stubServer({ documents: [] });
    mount();
    expect(await screen.findByText(/No documents yet\. Load one on Requirement documents, then come back to generate cases./)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to Requirement documents" }).getAttribute("href")).toBe("#/documents");
  });

  it("error: a failed document list is an alert with the plain message", async () => {
    stubServer({ documents: () => reply(403, { error: "forbidden" }) });
    mount();
    expect((await screen.findByRole("alert")).textContent).toContain("Your role does not allow this.");
  });

  it("criterion 61: the notice reads as specified, and names the server's subscription on a hosted instance", async () => {
    stubServer();
    mount();
    expect(await screen.findByText(GENERATE_NOTICE)).toBeTruthy();
    expect(GENERATE_NOTICE).toBe(
      "The text of the selected requirements is sent to Claude through your own Claude subscription. Test Bench sends it nowhere else and stores it only in this installation's data folder.",
    );
    cleanup();
    stubServer({ me: hostedMe(["ai.use", "cases.write"]) });
    mount();
    expect(await screen.findByText(GENERATE_NOTICE_HOSTED)).toBeTruthy();
    expect(GENERATE_NOTICE_HOSTED).toContain("this server's Claude subscription");
  });

  it("TB-058d: a requirement removed meanwhile is refused with a sentence that says what to do, and a removed one is not offered", async () => {
    stubServer({ requirements: [requirement(1), requirement(2, { removedAt: "2026-05-02T09:00:00Z" })], estimate: () => reply(400, { error: "removed", field: "requirements" }) });
    mount();
    await screen.findByRole("checkbox", { name: /^FR-1 / });
    expect(screen.queryByRole("checkbox", { name: /^FR-2 / })).toBeNull();
    await choose("FR-1");
    await userEvent.click(screen.getByRole("button", { name: "Estimate what will be sent" }));
    expect((await screen.findByRole("alert")).textContent).toBe("A selected requirement was removed from its document. Clear it from the selection.");
  });

  it("criterion 31 and 43: the estimate shows characters, tokens as an estimate, calls and counts per kind, never values", async () => {
    const calls = stubServer();
    mount();
    await choose("FR-1", "FR-2");
    await userEvent.click(screen.getByRole("button", { name: "Estimate what will be sent" }));
    expect(await screen.findByText("12,345")).toBeTruthy();
    expect(screen.getByText("Estimated tokens (estimate)")).toBeTruthy();
    expect(screen.getByText("Model calls")).toBeTruthy();
    const replaced = screen.getByText("Replaced before sending").parentElement!;
    expect(replaced.textContent).toContain("Emails2");
    expect(replaced.textContent).toContain("Phone numbers1");
    const sent = calls.find((call) => call.path.endsWith("/generations/estimate"))!;
    expect(sent.body).toEqual({
      requirementIds: ["r1", "r2"],
      techniques: ["equivalence-partitioning", "boundary-values", "decision-table", "state-transition", "negative", "security"],
      redaction: true,
      agent: "claude",
    });
    expect(calls.some((call) => call.path.endsWith("/generations"))).toBe(false);
    // The choice changes: the numbers no longer describe it.
    await userEvent.click(screen.getByRole("checkbox", { name: "Security" }));
    expect(screen.queryByText("12,345")).toBeNull();
    expect(screen.getByText(/Estimate again/)).toBeTruthy();
  });

  it("criterion 43: switching redaction off is said on screen and sent as false", async () => {
    const calls = stubServer({ estimate: () => reply(200, { ...ESTIMATE, redaction: false, redactions: {} }) });
    mount();
    await choose("FR-1");
    await userEvent.click(screen.getByRole("switch", { name: /Redact emails/ }));
    expect(screen.getByText(/Redaction is off for this generation/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Estimate what will be sent" }));
    expect(await screen.findByText("Redaction is off: nothing is replaced.")).toBeTruthy();
    expect(calls.find((call) => call.path.endsWith("/estimate"))!.body.redaction).toBe(false);
  });

  it("criterion 41: warns when the estimate says the text looks like instructions, and still allows starting", async () => {
    stubServer({ estimate: () => reply(200, { ...ESTIMATE, instructionLike: true }) });
    mount();
    await choose("FR-1");
    await userEvent.click(screen.getByRole("button", { name: "Estimate what will be sent" }));
    expect(await screen.findByText("This document contains text that looks like instructions to an AI")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Start generating" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("criteria 28, 32: starts with the confirmation, the budget and the choice, then opens the job", async () => {
    const calls = stubServer();
    mount();
    await choose("FR-1", "FR-3");
    await userEvent.click(screen.getByRole("checkbox", { name: "Security" }));
    await confirmNotice();
    await start();
    await waitFor(() => expect(location.hash).toBe("#/ai/jobs/job-1"));
    const sent = calls.find((call) => call.method === "POST" && call.path === `/projects/${P}/generations`)!;
    expect(sent.body).toEqual({
      requirementIds: ["r1", "r3"],
      techniques: ["equivalence-partitioning", "boundary-values", "decision-table", "state-transition", "negative"],
      redaction: true,
      agent: "claude",
      noticeConfirmed: true,
      budgetUsd: 2,
    });
  });

  it("criteria 29, 30, 32: refuses an empty choice, no technique and an unticked notice before asking the server", async () => {
    const calls = stubServer();
    mount();
    await screen.findByRole("group", { name: "Techniques" });
    await start();
    expect((await screen.findByRole("alert")).textContent).toBe("Choose 1 to 50 requirements.");
    await choose("FR-1");
    for (const box of within(screen.getByRole("group", { name: "Techniques" })).getAllByRole("checkbox")) await userEvent.click(box);
    await start();
    expect((await screen.findByRole("alert")).textContent).toBe("Choose at least one technique.");
    await userEvent.click(screen.getByRole("checkbox", { name: "Security" }));
    await start();
    expect((await screen.findByRole("alert")).textContent).toContain("Tick the box that says the text goes to Claude");
    expect(calls.some((call) => call.method === "POST" && call.path.endsWith("/generations"))).toBe(false);
  });

  it("criterion 62: every control has a name a screen reader can read", async () => {
    stubServer();
    mount();
    await screen.findByRole("group", { name: "Techniques" });
    expect(screen.getByRole("textbox", { name: "Budget (USD)" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Document/ })).toBeTruthy();
    for (const role of ["checkbox", "switch", "button"] as const) for (const control of screen.getAllByRole(role)) expect(control.getAttribute("aria-label") || control.closest("label")?.textContent || control.textContent, role).toBeTruthy();
    expect(screen.getByRole("group", { name: /Requirements:/ })).toBeTruthy();
  });

  it("caps the choice at 50 requirements", async () => {
    const many = Array.from({ length: 52 }, (_, n) => requirement(n + 1));
    stubServer({ requirements: many });
    mount();
    await userEvent.click(await screen.findByRole("button", { name: "Choose the first 50" }));
    expect(screen.getByRole("group", { name: /50 of 52 chosen/ })).toBeTruthy();
    expect((screen.getByRole("checkbox", { name: /^FR-51 / }) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText(/The limit is 50 requirements/)).toBeTruthy();
  });

  it("a requirement without text cannot be chosen and says why", async () => {
    stubServer({ requirements: [requirement(1, { textLength: 0 }), requirement(2)] });
    mount();
    expect(((await screen.findByRole("checkbox", { name: /^FR-1 / })) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText(/no text/)).toBeTruthy();
  });

  it("plain text: markup in a title is shown literally", async () => {
    stubServer({ requirements: [requirement(1, { title: "<script>alert(1)</script>" })] });
    mount();
    expect(await screen.findByText(/<script>alert\(1\)<\/script>/)).toBeTruthy();
    expect(document.querySelector("script")).toBeNull();
  });

  it.each([
    [400, { error: "documents-off", field: "ai" }, "Sending documents to Claude is switched off on this instance. An admin can turn it on."],
    [400, { error: "ai-disabled", field: "ai" }, "AI is switched off for this workspace."],
    [400, { error: "no-text-provider", field: "provider" }, "Claude Code is not verified yet. Verify it in the AI workbench, then start again."],
    [400, { error: "too-large", field: "requirements" }, "The selected text is too long"],
    [400, { error: "invalid", field: "budgetUsd" }, "Enter a budget from 0.01 to 50 USD."],
    [400, { error: "invalid", field: "techniques" }, "Choose at least one technique."],
    [400, { error: "claude-only", field: "agent" }, "Documents go only to Claude Code"],
    [409, { error: "generation-running" }, "A generation for this document is already running."],
    [403, { error: "forbidden" }, "Your role does not allow this."],
  ])("maps the server answer %i %j to a sentence", async (status, body, text) => {
    stubServer({ generate: () => reply(status, body) });
    mount();
    await choose("FR-1");
    await confirmNotice();
    await start();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(text);
    expect(alert.textContent).not.toMatch(/documents-off|generation-running|no-text-provider/);
  });

  it("a double press starts one job", async () => {
    let release: (value: Response) => void = () => undefined;
    const calls = stubServer({ generate: () => new Promise<Response>((resolve) => (release = resolve)) as unknown as Response });
    mount();
    await choose("FR-1");
    await confirmNotice();
    await start();
    expect(await screen.findByRole("button", { name: "Starting…" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Starting…" }));
    expect(calls.filter((call) => call.method === "POST" && call.path.endsWith("/generations"))).toHaveLength(1);
    release(reply(202, { id: "job-1" }));
  });

  describe("hosted", () => {
    it("criterion 59: a Member with the switch on can start", async () => {
      stubServer({ me: hostedMe(["ai.use", "cases.write"]), settings: { documents: true } });
      mount();
      await choose("FR-1");
      expect((screen.getByRole("button", { name: "Start generating" }) as HTMLButtonElement).disabled).toBe(false);
      expect(screen.queryByRole("switch", { name: "Send documents to Claude" })).toBeNull();
      expect(screen.getByText("Send documents to Claude: On")).toBeTruthy();
    });

    it("criterion 59: with the switch off the page says why and Start is disabled", async () => {
      stubServer({ me: hostedMe(["ai.use", "cases.write"]), settings: { documents: false } });
      mount();
      expect(await screen.findByText(/Sending documents to Claude is switched off on this instance/)).toBeTruthy();
      expect((screen.getByRole("button", { name: "Start generating" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("an admin sees the switch and turns it on", async () => {
      let documents = false;
      const calls = stubServer({ me: hostedMe(["ai.use"], true), settings: { documents: false } });
      vi.mocked(fetch).mockImplementation(async (url: any, init?: RequestInit) => {
        const path = String(url).replace("/api/v1", "");
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ method: init?.method ?? "GET", path, body });
        if (path === "/me") return reply(200, hostedMe(["ai.use"], true));
        if (path === "/projects") return reply(200, [PROJECT]);
        if (path === `/projects/${P}/documents`) return reply(200, [DOCUMENT]);
        if (path === `/projects/${P}/requirements`) return reply(200, [requirement(1)]);
        if (path === "/agent/providers") return reply(200, [VERIFIED_CLAUDE]);
        if (path === "/agent/settings") {
          if (init?.method === "PUT") documents = body.documents;
          return reply(200, { enabled: true, allowToolIsolation: false, codeJobs: false, documents });
        }
        return reply(200, []);
      });
      mount();
      const toggle = await screen.findByRole("switch", { name: "Send documents to Claude" });
      expect(screen.getByText(/Turn on Send documents to Claude at the top of this page/)).toBeTruthy();
      await userEvent.click(toggle);
      await waitFor(() => expect(calls.find((call) => call.method === "PUT")!.body).toEqual({ documents: true }));
      await waitFor(() => expect((screen.getByRole("button", { name: "Start generating" }) as HTMLButtonElement).disabled).toBe(false));
    });

    it("refused: a Viewer without ai.use gets a message and no form, and nothing is requested", async () => {
      const calls = stubServer({ me: hostedMe(["runs.start"]) });
      mount();
      expect(await screen.findByText(/needs permission to use AI/)).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Start generating" })).toBeNull();
      expect(calls.some((call) => call.path.includes("/documents") || call.path.includes("/generations"))).toBe(false);
    });
  });
});

describe("Generation job page", () => {
  const job = (extra: Record<string, unknown>) => ({
    id: "job-9", projectId: P, scenario: "cases-from-documents", title: "Cases from frd.docx", status: "review", provider: "claude-text", agent: "claude", model: "", costUsd: 0.42,
    input: { documentId: D, requirements: [{ key: "FR-1", sha256: "a" }, { key: "FR-2", sha256: "b" }], techniques: ["negative", "security"], redaction: true, budgetUsd: 2 },
    output: { calls: [{ index: 0, requirements: 2, status: "done", kept: 5, costUsd: 0.2 }, { index: 1, requirements: 2, status: "output-invalid", kept: 0, costUsd: 0.22 }], kept: 5, dropped: { notSelected: 1, cut: 2, invalid: 0 }, stopReason: null },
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

  it("shows the calls with counts, what was kept and dropped, and the requirement keys", async () => {
    stubServer({ job: job({}) });
    mountJob();
    const table = await screen.findByRole("table", { name: "Model calls" });
    expect(within(table).getByText("Answer did not match the format")).toBeTruthy();
    expect(within(table).getAllByRole("row")).toHaveLength(3);
    expect(screen.getByText("2: FR-1, FR-2")).toBeTruthy();
    expect(screen.getByText("Negative testing, Security")).toBeTruthy();
    expect(screen.getByText("1 named a requirement you did not choose; 2 over the limit of 15 per requirement")).toBeTruthy();
    expect(screen.getByText(/Nothing becomes a case until you accept it/)).toBeTruthy();
  });

  it("criterion 53: says stopped: budget", async () => {
    stubServer({ job: job({ output: { calls: [], kept: 3, dropped: { notSelected: 0, cut: 0, invalid: 0 }, stopReason: "budget" } }) });
    mountJob();
    expect(await screen.findByText("stopped: budget")).toBeTruthy();
  });

  it("criterion 54: a cancelled job keeps its drafts and says so; a running one can be cancelled", async () => {
    stubServer({ job: job({ status: "cancelled", output: { calls: [], kept: 4, dropped: { notSelected: 0, cut: 0, invalid: 0 }, stopReason: "cancelled" } }) });
    mountJob();
    expect(await screen.findByText(/Drafts already received stay in the queue/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel job" })).toBeNull();
    cleanup();
    stubServer({ job: job({ status: "running", output: null }) });
    mountJob();
    expect(await screen.findByRole("button", { name: "Cancel job" })).toBeTruthy();
    expect(await screen.findByText("No call has finished yet.")).toBeTruthy();
  });
});
