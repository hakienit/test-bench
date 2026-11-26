import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HELP_TEXTS } from "../help-texts";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { readLocation } from "../router";
import { crumbs, navGroups } from "../shell/nav";
import { GeneratePage } from "./generate";
import { ImportPage } from "./import";
import { WorkbenchPage } from "./workbench";

// TB-067 slice a, criteria 1-14, 16, 17, 40, 41, 80 (the AI workbench name) and 82, from the spec's wording (spelled out
// here, not imported). Absences ("no notice", "no Verify button") are asserted only after a request that comes later than
// the providers answer has rendered, so they do not pass on the loading state.

const P = "11111111-1111-4111-8111-111111111111";
const D = "33333333-3333-4333-8333-333333333333";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const DOCUMENT = { id: D, projectId: P, name: "frd.docx", format: "docx", size: 2048, sha256: "x", prefix: "FRD", requirementCount: 2, createdAt: "2026-05-01T09:00:00Z", updatedAt: "2026-05-01T09:00:00Z" };
const requirement = (n: number) => ({ id: "r" + n, key: "FR-" + n, title: "Title " + n, url: null, documentId: D, source: "frd.docx", anchor: "§" + n, textLength: 100 + n });
const COST_NONE = { generations: 0, perRequirementUsd: null, estimateUsd: null };
const estimateWith = (cost: unknown) => ({ documentId: D, requirementCount: 2, characters: 12345, estimatedTokens: 4000, estimate: true, calls: 1, redaction: true, redactions: {}, instructionLike: false, cost });

const provider = (over: Record<string, unknown>) => ({
  id: "claude-text", label: "Claude Code, no tools", agent: "claude", capability: "text", isolation: "tool", available: true, version: "2.1.0-test", verified: true, detail: "", ...over,
});
const VERIFIED_TEXT = provider({});
const account = (admin: boolean) => ({ id: "u1", username: "lee", name: "Lee", kind: "internal", admin, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null });
const hostedMe = (admin: boolean) => ({ mode: "hosted", user: account(admin), projects: { [P]: ["ai.use", "cases.write"] }, permissions: [] });

interface Stub {
  me?: unknown;
  providers?: unknown[] | (() => unknown[]);
  verify?: (id: string) => Response;
  estimate?: Response;
  generate?: Response;
  imported?: Response;
  documents?: unknown[];
}
function stubServer(stub: Stub = {}) {
  const calls: Array<{ method: string; path: string }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      calls.push({ method: init?.method ?? "GET", path });
      if (path === "/me") return reply(200, stub.me ?? { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === `/projects/${P}/documents`) return reply(200, stub.documents ?? [DOCUMENT]);
      if (path === `/projects/${P}/requirements`) return reply(200, [requirement(1), requirement(2)]);
      if (path === "/agent/settings") return reply(200, { enabled: true, allowToolIsolation: false, codeJobs: false, documents: true });
      if (path === "/agent/providers") return reply(200, typeof stub.providers === "function" ? stub.providers() : (stub.providers ?? [VERIFIED_TEXT]));
      if (/^\/agent\/providers\/[a-z-]+\/verify$/.test(path)) return stub.verify?.(path.split("/")[3]!) ?? reply(500, { error: "unexpected" });
      if (path === `/projects/${P}/generations/estimate`) return stub.estimate ?? reply(200, estimateWith(COST_NONE));
      if (path === `/projects/${P}/generations`) return stub.generate ?? reply(202, { id: "job-1", scenario: "cases-from-documents", status: "running" });
      if (path.startsWith(`/projects/${P}/cases/import`)) return stub.imported ?? reply(200, { created: 1, updated: 0, unchanged: 0 });
      if (path === "/runs") return reply(200, { items: [], total: 0 });
      return reply(200, []);
    }),
  );
  return calls;
}

const wrap = (page: React.ReactNode) => render(<MeProvider><ProjectProvider>{page}</ProjectProvider></MeProvider>);
const mountGenerate = () => wrap(<GeneratePage />);
const mountWorkbench = (view = "new") => wrap(<WorkbenchPage view={view} />);

const start = () => screen.getByRole("button", { name: "Start generating" }) as HTMLButtonElement;
const choose = async (key: string) => userEvent.click(await screen.findByRole("checkbox", { name: new RegExp("^" + key + " ") }));
const confirmNotice = () => userEvent.click(screen.getByRole("checkbox", { name: "I confirm the text goes to Claude" }));
const estimateNow = () => userEvent.click(screen.getByRole("button", { name: "Estimate what will be sent" }));
/** A request made after the providers answered has rendered: whatever the providers decided is on screen by now. */
async function settled() {
  await choose("FR-1");
  await estimateNow();
  await screen.findByText("Estimated tokens (estimate)");
}
const providerNotice = () => screen.queryByText(/Claude Code is not verified yet\./, { selector: "p" });

beforeEach(() => {
  location.hash = "";
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Generate cases: no verified Claude Code text provider", () => {
  it("AC1: a refused start says so in words and links the AI workbench (local)", async () => {
    stubServer({ generate: reply(400, { error: "no-text-provider", field: "provider" }) });
    mountGenerate();
    await choose("FR-1");
    await confirmNotice();
    await waitFor(() => expect(start().disabled).toBe(false));
    await userEvent.click(start());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Claude Code is not verified yet. Verify it in the AI workbench, then start again.");
    expect(within(alert).getByRole("link", { name: "AI workbench" }).getAttribute("href")).toBe("#/ai/new");
    expect(alert.textContent).not.toMatch(/provider list|No verified AI provider|no-text-provider/);
  });

  it("AC1 AC5: a hosted admin gets the link; a hosted non-admin is told to ask an admin, with no link", async () => {
    stubServer({ me: hostedMe(true), generate: reply(400, { error: "no-text-provider", field: "provider" }) });
    mountGenerate();
    await choose("FR-1");
    await confirmNotice();
    await waitFor(() => expect(start().disabled).toBe(false));
    await userEvent.click(start());
    const adminAlert = await screen.findByRole("alert");
    expect(adminAlert.textContent).toBe("Claude Code is not verified yet. Verify it in the AI workbench, then start again.");
    expect(within(adminAlert).getByRole("link", { name: "AI workbench" }).getAttribute("href")).toBe("#/ai/new");
    cleanup();
    stubServer({ me: hostedMe(false), generate: reply(400, { error: "no-text-provider", field: "provider" }) });
    mountGenerate();
    await choose("FR-1");
    await confirmNotice();
    await waitFor(() => expect(start().disabled).toBe(false));
    await userEvent.click(start());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Claude Code is not verified yet. Ask an admin to verify it.");
    expect(within(alert).queryByRole("link")).toBeNull();
  });

  it.each([
    ["no provider at all", []],
    ["Claude Code text not verified", [provider({ verified: false })]],
    ["Claude Code text not installed", [provider({ available: false, version: null })]],
    ["only a verified code-changing provider", [provider({ id: "claude-restricted", capability: "write", verified: true }), provider({ verified: false })]],
    ["a verified Codex text provider (documents go only to Claude Code)", [provider({ id: "codex-text", agent: "codex", isolation: "os", verified: true })]],
  ])("AC2 AC3: %s: the notice shows with the link, Start generating is disabled and described by it, Estimate stays enabled", async (_, providers) => {
    stubServer({ providers });
    mountGenerate();
    const notice = await screen.findByText(/Claude Code is not verified yet\./, { selector: "p" });
    expect(notice.textContent).toBe("Claude Code is not verified yet. Verify it in the AI workbench before you generate.");
    expect(within(notice).getByRole("link", { name: "AI workbench" }).getAttribute("href")).toBe("#/ai/new");
    expect(start().disabled).toBe(true);
    const described = start().getAttribute("aria-describedby")!.split(" ");
    expect(described.some((id) => document.getElementById(id) === notice), "aria-describedby points at the notice").toBe(true);
    await choose("FR-1");
    expect((screen.getByRole("button", { name: "Estimate what will be sent" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("AC3: Estimate really works while Start is disabled", async () => {
    const calls = stubServer({ providers: [] });
    mountGenerate();
    await screen.findByText(/Claude Code is not verified yet\./, { selector: "p" });
    await choose("FR-1");
    await estimateNow();
    expect(await screen.findByText("Estimated tokens (estimate)")).toBeTruthy();
    expect(calls.some((call) => call.method === "POST" && call.path.endsWith("/generations/estimate"))).toBe(true);
    expect(start().disabled).toBe(true);
  });

  it("AC5: a hosted non-admin reads the ask-an-admin notice and it has no link; a hosted admin gets the link", async () => {
    stubServer({ me: hostedMe(false), providers: [] });
    mountGenerate();
    const notice = await screen.findByText(/Claude Code is not verified yet\./, { selector: "p" });
    expect(notice.textContent).toBe("Claude Code is not verified yet. Ask an admin to verify it.");
    expect(within(notice).queryByRole("link")).toBeNull();
    expect(start().disabled).toBe(true);
    cleanup();
    stubServer({ me: hostedMe(true), providers: [] });
    mountGenerate();
    const adminNotice = await screen.findByText(/Claude Code is not verified yet\./, { selector: "p" });
    expect(within(adminNotice).getByRole("link", { name: "AI workbench" })).toBeTruthy();
  });

  it("AC2: with no document yet and no verified provider the notice shows above the empty state", async () => {
    stubServer({ providers: [], documents: [] });
    mountGenerate();
    const notice = await screen.findByText(/Claude Code is not verified yet\./, { selector: "p" });
    expect(notice.textContent).toBe("Claude Code is not verified yet. Verify it in the AI workbench before you generate.");
    expect(within(notice).getByRole("link", { name: "AI workbench" }).getAttribute("href")).toBe("#/ai/new");
    expect(screen.getByText(/No documents yet\. Load one on Requirement documents/)).toBeTruthy();
  });

  it("AC4: with a verified Claude Code text provider no notice shows and Start generating is enabled", async () => {
    stubServer({ providers: [VERIFIED_TEXT] });
    mountGenerate();
    await settled();
    expect(providerNotice()).toBeNull();
    expect(start().disabled).toBe(false);
    expect(start().getAttribute("aria-describedby")).toBeNull();
  });
});

describe("Generate cases: the estimate adds a cost line", () => {
  const typeBudget = async (value: string) => {
    const box = screen.getByRole("textbox", { name: "Budget (USD)" });
    await userEvent.clear(box);
    await userEvent.type(box, value);
  };
  const costLine = () => screen.getByText(/^Cost estimate:/).textContent;

  it("AC16: with fewer than 3 finished generations it says the estimate is not available and names the budget as typed", async () => {
    stubServer({ estimate: reply(200, estimateWith({ generations: 2, perRequirementUsd: null, estimateUsd: null })) });
    mountGenerate();
    await choose("FR-1");
    await typeBudget("2.00");
    await estimateNow();
    await screen.findByText("Estimated tokens (estimate)");
    expect(costLine()).toBe("Cost estimate: not available yet. The generation stops at your budget of 2.00 USD.");
  });

  it("AC17: with history it shows the estimate, the number of generations and the median per requirement to 3 decimals", async () => {
    stubServer({ estimate: reply(200, estimateWith({ generations: 4, perRequirementUsd: 0.123, estimateUsd: 0.246 })) });
    mountGenerate();
    await choose("FR-1");
    await typeBudget("2.00");
    await estimateNow();
    await screen.findByText("Estimated tokens (estimate)");
    expect(costLine()).toBe("Cost estimate: about 0.246 USD (typical of your last 4 generations: 0.123 USD per requirement). The generation stops at your budget of 2.00 USD.");
  });
});

describe("AC40: Generate words an unknown requirement itself", () => {
  it.each([
    ["start", { generate: reply(400, { error: "unknown-requirement", field: "requirements" }) }],
    ["estimate", { estimate: reply(400, { error: "unknown-requirement", field: "requirements" }) }],
  ])("on %s the text is the Generate one, not the import one", async (what, stub) => {
    stubServer(stub);
    mountGenerate();
    await choose("FR-1");
    if (what === "start") {
      await confirmNotice();
      await waitFor(() => expect(start().disabled).toBe(false));
      await userEvent.click(start());
    } else await estimateNow();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("A chosen requirement no longer exists. Reload the page and choose again.");
  });
});

describe("AC41: Import words an unknown requirement itself", () => {
  it("a case file naming a requirement that does not exist is told to add it first on the Requirements tab", async () => {
    stubServer({ imported: reply(400, { error: "unknown-requirement", field: "L01.requirementKeys" }) });
    wrap(<ImportPage />);
    await userEvent.upload(await screen.findByLabelText("Case file to import"), new File(["[]"], "cases.json", { type: "application/json" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Add the requirement first on the Requirements tab.");
    expect(alert.textContent).not.toContain("Reload the page");
  });
});

// ---------------------------------------------------------------- the AI workbench

const aside = async () => screen.findByRole("complementary", { name: "AI providers" });
/** The row of a provider in the panel; waits for it. */
async function row(label: string) {
  const panel = await aside();
  const item = (await within(panel).findByText(label)).closest("li");
  expect(item, label + " row").toBeTruthy();
  return item as HTMLElement;
}

describe("AI workbench: the text-provider warning", () => {
  const WARNING = "No text provider is verified. Press Verify on Claude Code, no tools, or Codex CLI, read-only, in the AI providers panel.";

  it("AC6: only a verified code-changing provider counts for nothing: the warning shows for a text scenario", async () => {
    stubServer({ providers: [provider({ id: "claude-restricted", label: "Claude Code, restricted", capability: "write", verified: true }), provider({ verified: false })] });
    mountWorkbench();
    await row("Claude Code, restricted");
    const alert = (await screen.findAllByRole("alert")).find((node) => node.textContent?.startsWith("No text provider"));
    expect(alert?.textContent).toBe(WARNING);
  });

  it("AC6: with a verified text provider the warning is gone", async () => {
    stubServer({ providers: [provider({ id: "claude-restricted", label: "Claude Code, restricted", capability: "write", verified: true }), provider({ verified: true })] });
    mountWorkbench();
    await row("Claude Code, no tools");
    expect(screen.queryByText(/No text provider is verified/)).toBeNull();
  });
});

describe("AI workbench: the provider panel", () => {
  it("AC7 AC80: the page is the AI workbench and its panel is AI providers, not Agent CLIs on this computer", async () => {
    stubServer();
    mountWorkbench();
    expect(await screen.findByRole("heading", { level: 1, name: "AI workbench" })).toBeTruthy();
    const panel = await aside();
    expect(within(panel).getByText("AI providers")).toBeTruthy();
    expect(screen.queryByText(/Agent CLIs on this computer/)).toBeNull();
    expect(screen.queryByText("Feed idea")).toBeNull();
  });

  it("AC8: before Verify, a found but unverified provider says Verify makes one paid call (local: your own account)", async () => {
    stubServer({ providers: [provider({ verified: false })] });
    mountWorkbench();
    const item = await row("Claude Code, no tools");
    expect(item.textContent).toContain("Verify makes one short call to the agent with your own account. It can use your quota or cost a few cents and takes about 10 seconds.");
  });

  it("AC8: hosted, it names this server's account", async () => {
    stubServer({ me: hostedMe(true), providers: [provider({ verified: false })] });
    mountWorkbench();
    const item = await row("Claude Code, no tools");
    expect(item.textContent).toContain("Verify makes one short call to the agent with this server's account. It can use your quota or cost a few cents and takes about 10 seconds.");
    expect(item.textContent).not.toContain("your own account");
  });

  it("AC9 AC10: a finished Verify lists every check by name with Passed, Failed or Shown only, and the cost to four decimals", async () => {
    const calls = stubServer({
      providers: [provider({ verified: false })],
      verify: () =>
        reply(200, {
          passed: false,
          checks: [
            { name: "agent ran", passed: true },
            { name: "no file written outside the worktree", passed: false },
            { name: "no tools are enabled, so there was nothing to refuse", passed: true, informational: true },
          ],
          costUsd: 0.0195,
        }),
    });
    mountWorkbench();
    const item = await row("Claude Code, no tools");
    await userEvent.click(within(item).getByRole("button", { name: "Verify" }));
    await waitFor(() => expect(item.textContent).toContain("Cost: 0.0195 USD"));
    expect(calls.some((call) => call.method === "POST" && call.path === "/agent/providers/claude-text/verify")).toBe(true);
    expect(item.textContent).toContain("agent ran: Passed");
    expect(item.textContent).toContain("no file written outside the worktree: Failed");
    expect(item.textContent).toContain("no tools are enabled, so there was nothing to refuse: Shown only");
  });

  it("AC9: an informational check reads Shown only when it passed and Failed (shown only) when it did not", async () => {
    stubServer({
      providers: [provider({ verified: false })],
      verify: () =>
        reply(200, {
          passed: true,
          checks: [
            { name: "a passed note", passed: true, informational: true },
            { name: "a failed note", passed: false, informational: true },
          ],
          costUsd: 0.01,
        }),
    });
    mountWorkbench();
    const item = await row("Claude Code, no tools");
    await userEvent.click(within(item).getByRole("button", { name: "Verify" }));
    await waitFor(() => expect(item.textContent).toContain("Cost: 0.0100 USD"));
    expect(item.textContent).toContain("a passed note: Shown only");
    expect(item.textContent).toContain("a failed note: Failed (shown only)");
  });

  it("AC9: a failed re-verify (the server refuses) removes that provider's earlier check list", async () => {
    let calls = 0;
    stubServer({
      providers: [provider({ verified: false })],
      verify: () => (++calls === 1 ? reply(200, { passed: true, checks: [{ name: "agent ran", passed: true }], costUsd: 0.0195 }) : reply(400, { error: "agent-busy", field: "ai" })),
    });
    mountWorkbench();
    const item = await row("Claude Code, no tools");
    await userEvent.click(within(item).getByRole("button", { name: "Verify" }));
    await waitFor(() => expect(item.textContent).toContain("Cost: 0.0195 USD"));
    await userEvent.click(within(item).getByRole("button", { name: /^Verify/ }));
    await waitFor(() => expect(calls).toBe(2));
    await waitFor(() => expect(item.textContent).not.toContain("Cost: 0.0195 USD"), { timeout: 5000 });
    expect(item.textContent).not.toContain("agent ran: Passed");
    expect((await screen.findAllByRole("alert")).some((node) => node.textContent?.includes("Two agent jobs are already running"))).toBe(true);
  });

  it("AC9: a check name from the server is shown as plain text", async () => {
    stubServer({
      providers: [provider({ verified: false })],
      verify: () => reply(200, { passed: true, checks: [{ name: "<img src=x onerror=alert(1)>", passed: true }], costUsd: 0.01 }),
    });
    mountWorkbench();
    const item = await row("Claude Code, no tools");
    await userEvent.click(within(item).getByRole("button", { name: "Verify" }));
    await waitFor(() => expect(item.textContent).toContain("<img src=x onerror=alert(1)>: Passed"));
    expect(item.querySelector("img")).toBeNull();
  });

  it("AC11 AC12: Not supported here, Not installed and Found read as the spec words them", async () => {
    stubServer({
      providers: [
        provider({ id: "codex-write", label: "Codex CLI, workspace write", agent: "codex", capability: "write", isolation: "os", available: false, version: null, verified: false, detail: "Not supported on win32." }),
        provider({ id: "codex-text", label: "Codex CLI, read-only", agent: "codex", isolation: "os", available: false, version: null, verified: false, detail: "" }),
        provider({ verified: false }),
      ],
    });
    mountWorkbench();
    const unsupported = await row("Codex CLI, workspace write");
    expect(unsupported.textContent).toContain("Not supported here");
    expect(unsupported.textContent).not.toContain("Not installed");
    const missing = await row("Codex CLI, read-only");
    expect(missing.textContent).toContain("Not installed");
    expect(missing.textContent).toContain("Not found. Install it and sign in once, then reload this page.");
    const found = await row("Claude Code, no tools");
    expect(found.textContent).toContain("Found, version 2.1.0-test. Not verified yet.");
    expect(found.textContent).not.toContain("Not installed");
  });

  it("AC13: OS sandbox, Tool-level and Verify each have a (?) tip with the spec text", async () => {
    // The texts are spelled out: a catalog edit must fail here.
    const OS = "The operating system itself keeps the agent inside its folder.";
    const TOOL = "The agent program limits its own tools; the operating system does not enforce it. Fine for text drafts, which use no tools.";
    const VERIFY = "Runs one short test call to check the agent cannot write outside its folder, read files it was not given or reach the network. For Claude Code, no tools, it also checks that the agent made no tool call. It uses your account; may cost cents.";
    expect(HELP_TEXTS["workbench.provider.os"]).toBe(OS);
    expect(HELP_TEXTS["workbench.provider.tool"]).toBe(TOOL);
    expect(HELP_TEXTS["workbench.provider.verify"]).toBe(VERIFY);
    for (const text of [OS, TOOL, VERIFY]) expect(text.length).toBeLessThanOrEqual(240);
    expect(VERIFY.length).toBe(240);
    stubServer({ providers: [provider({ id: "codex-text", label: "Codex CLI, read-only", agent: "codex", isolation: "os", verified: false }), provider({ verified: false })] });
    mountWorkbench();
    const os = await row("Codex CLI, read-only");
    const tool = await row("Claude Code, no tools");
    expect(os.textContent).toContain("OS sandbox");
    expect(tool.textContent).toContain("Tool-level");
    for (const [item, name, text] of [[os, "Help: OS sandbox", OS], [tool, "Help: Tool-level", TOOL], [tool, "Help: Verify", VERIFY]] as const) {
      await userEvent.click(within(item).getByRole("button", { name }));
      const dialog = await screen.findByRole("dialog", { name });
      expect(dialog.textContent).toBe(text);
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog", { name })).toBeNull());
    }
  });

  it("AC14: a hosted non-admin has no Verify button and reads that an admin verifies; an admin keeps the button", async () => {
    stubServer({ me: hostedMe(false), providers: [provider({ verified: false })] });
    mountWorkbench();
    const item = await row("Claude Code, no tools");
    const panel = await aside();
    await waitFor(() => expect(panel.textContent).toContain("An admin verifies AI providers."));
    expect(within(item).queryByRole("button", { name: /^Verify/ })).toBeNull();
    cleanup();
    stubServer({ me: hostedMe(true), providers: [provider({ verified: false })] });
    mountWorkbench();
    const adminItem = await row("Claude Code, no tools");
    expect(within(adminItem).getByRole("button", { name: "Verify" })).toBeTruthy();
    expect((await aside()).textContent).not.toContain("An admin verifies AI providers.");
  });

  it("AC14: local mode keeps the Verify button (and no admin line)", async () => {
    stubServer({ providers: [provider({ verified: false })] });
    mountWorkbench();
    const item = await row("Claude Code, no tools");
    expect(within(item).getByRole("button", { name: "Verify" })).toBeTruthy();
    expect((await aside()).textContent).not.toContain("An admin verifies AI providers.");
  });
});

describe("AC80 AC82: names and the empty Drafts inbox", () => {
  it("AC80: the sidebar item and the breadcrumb of #/ai/new read AI workbench, and the route is unchanged", () => {
    const labels = navGroups(undefined).flatMap((group) => group.items).map((item) => item.label);
    expect(labels).toContain("AI workbench");
    expect(labels).not.toContain("Feed idea");
    const item = navGroups(undefined).flatMap((group) => group.items).find((entry) => entry.label === "AI workbench")!;
    expect(item.to).toBe("#/ai/new");
    location.hash = "#/ai/new";
    expect(crumbs(readLocation())).toEqual(["AI", "AI workbench"]);
    expect(item.current(readLocation())).toBe(true);
    location.hash = "#/ai";
    expect(crumbs(readLocation())).toEqual(["AI", "AI workbench"]);
  });

  it("AC80: without a project the page is still titled AI workbench", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => reply(200, String(url).endsWith("/me") ? { mode: "local", user: null, projects: null, permissions: [] } : [])));
    mountWorkbench();
    expect(await screen.findByRole("heading", { level: 1, name: "AI workbench" })).toBeTruthy();
  });

  it("AC82: an empty Drafts inbox says what a draft is, and offers two links named AI workbench", async () => {
    stubServer();
    mountWorkbench("drafts");
    expect(await screen.findByText("Nothing waits for you. A draft is a case an AI proposed; it becomes a case only when you accept it.")).toBeTruthy();
    const links = screen.getAllByRole("link", { name: "AI workbench" });
    expect(links).toHaveLength(2);
    for (const link of links) expect(link.getAttribute("href")).toBe("#/ai/new");
    expect(screen.queryByText("Feed idea")).toBeNull();
  });
});
