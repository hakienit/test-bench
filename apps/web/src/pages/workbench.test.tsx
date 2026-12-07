import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { WorkbenchPage } from "./workbench";

// TB-036 (web): the "Allow AI code jobs" switch and the code scenarios it unlocks.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const OFF = "Code jobs are off. An admin can turn them on in AI settings.";

/** `account`: null is a local instance; otherwise a hosted one with that user. */
function stubServer(settings: { codeJobs: boolean }, account: { admin: boolean } | null = null, extra: { providers?: unknown[]; runs?: unknown[]; start?: Response; ceiling?: number } = {}) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      calls.push(`${init?.method ?? "GET"} ${path}${init?.body ? " " + init.body : ""}`);
      if (path === "/me")
        return account
          ? reply(200, { mode: "hosted", user: { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: account.admin, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null }, projects: { [P]: [] }, permissions: [] })
          : reply(200, { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/agent/settings") return reply(200, { enabled: true, allowToolIsolation: false, ...settings });
      if (path === "/agent/providers") return reply(200, extra.providers ?? []);
      if (path === "/runs") return reply(200, { items: extra.runs ?? [], total: extra.runs?.length ?? 0 });
      if (path === `/projects/${P}/ai-budget` && extra.ceiling !== undefined) return reply(200, { ceiling: extra.ceiling });
      if (path === `/projects/${P}/jobs` && init?.method === "POST" && extra.start) return extra.start;
      return reply(200, []);
    }),
  );
  return calls;
}

const renderPage = () =>
  render(
    <MeProvider>
      <ProjectProvider>
        <WorkbenchPage view="new" />
      </ProjectProvider>
    </MeProvider>,
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Allow AI code jobs", () => {
  it("shows the switch off, with its help text", async () => {
    stubServer({ codeJobs: false });
    renderPage();
    const toggle = (await screen.findByRole("switch", { name: "Allow AI code jobs" })) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(screen.getAllByText(/Code jobs let an AI change files in a worktree/).length).toBeGreaterThan(0);
  });

  it("asks to confirm before turning on, then sends PUT { codeJobs: true }", async () => {
    const calls = stubServer({ codeJobs: false });
    renderPage();
    await userEvent.click(await screen.findByRole("switch", { name: "Allow AI code jobs" }));
    const dialog = await screen.findByRole("dialog", { name: "Allow AI code jobs?" });
    expect(dialog.textContent).toContain("known isolation risks");
    expect(calls.some((call) => call.startsWith("PUT"))).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Allow code jobs" }));
    await waitFor(() => expect(calls).toContain('PUT /agent/settings {"codeJobs":true}'));
  });

  it("cancel in the dialog sends nothing", async () => {
    const calls = stubServer({ codeJobs: false });
    renderPage();
    await userEvent.click(await screen.findByRole("switch", { name: "Allow AI code jobs" }));
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(calls.some((call) => call.startsWith("PUT"))).toBe(false);
  });

  it("turning off needs no confirmation", async () => {
    const calls = stubServer({ codeJobs: true });
    renderPage();
    await userEvent.click(await screen.findByRole("switch", { name: "Allow AI code jobs" }));
    await waitFor(() => expect(calls).toContain('PUT /agent/settings {"codeJobs":false}'));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("while off, code scenarios are unavailable with the reason and Start is disabled; text scenarios work", async () => {
    stubServer({ codeJobs: false });
    renderPage();
    const automate = (await screen.findByRole("radio", { name: /Automate approved cases/ })) as HTMLInputElement;
    await waitFor(() => expect(automate.disabled).toBe(true));
    expect((screen.getByRole("radio", { name: /Fix failing or flaky tests/ }) as HTMLInputElement).disabled).toBe(true);
    expect(automate.getAttribute("aria-describedby")).toBeTruthy();
    expect(document.getElementById(automate.getAttribute("aria-describedby")!)?.textContent).toContain(OFF);
    for (const name of [/Write cases from a requirement/, /Find coverage gaps/, /Triage a failed run/])
      expect((screen.getByRole("radio", { name }) as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: "Start agent" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("while on, code scenarios can be chosen", async () => {
    stubServer({ codeJobs: true });
    renderPage();
    const automate = (await screen.findByRole("radio", { name: /Automate approved cases/ })) as HTMLInputElement;
    await screen.findByRole("switch", { name: "Allow AI code jobs" });
    expect(automate.disabled).toBe(false);
    expect(screen.queryByText(OFF)).toBeNull();
  });

  it("hosted admin sees the switch; a hosted member does not", async () => {
    stubServer({ codeJobs: false }, { admin: true });
    renderPage();
    expect(await screen.findByRole("switch", { name: "Allow AI code jobs" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "AI enabled" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Allow code jobs on tool-level isolation" })).toBeTruthy();
    cleanup();
    stubServer({ codeJobs: false }, { admin: false });
    renderPage();
    expect(await screen.findByText("AI enabled: On")).toBeTruthy();
    expect(screen.getByText("Allow AI code jobs: Off")).toBeTruthy();
    expect(screen.getByText("Allow code jobs on tool-level isolation: Off")).toBeTruthy();
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
    // the reason still reaches the member, who cannot change it
    expect((await screen.findByRole("radio", { name: /Automate approved cases/ }) as HTMLInputElement).disabled).toBe(true);
  });
});

// TB-079b: the write-ready rule is the server's (a provider must also be available), and a refused run shows on the run Select.
const WRITE = { id: "claude-code", label: "Claude Code", agent: "claude", capability: "write", isolation: "os", available: true, version: "2", verified: true, detail: "" };
const NOT_READY = "No code-changing provider is ready";
const FAILED_RUN = { id: "RUN-20261001T090100Z-BBBBBBB2", projectId: P, suiteId: "s1", label: "Unit", status: "failed", createdAt: "2026-10-01T09:01:00Z", failed: 2 };

describe("TB-079b: fix-tests in the workbench", () => {
  it("AC19: a write provider that is verified but not available does not count as ready; an available one does", async () => {
    stubServer({ codeJobs: true }, null, { providers: [{ ...WRITE, available: false }] });
    renderPage();
    await userEvent.click(await screen.findByRole("radio", { name: /Fix failing or flaky tests/ }));
    expect(await screen.findByText(new RegExp(NOT_READY))).toBeTruthy();
    cleanup();
    stubServer({ codeJobs: true }, null, { providers: [WRITE] });
    renderPage();
    await userEvent.click(await screen.findByRole("radio", { name: /Fix failing or flaky tests/ }));
    await screen.findByRole("button", { name: "Start agent" });
    await waitFor(() => expect(screen.queryByText(new RegExp(NOT_READY))).toBeNull());
  });

  it("AC10: a fix-tests start answered 400 invalid on runId shows the error on the run Select, not as a form error", async () => {
    const calls = stubServer({ codeJobs: true }, null, { providers: [WRITE], runs: [FAILED_RUN], start: reply(400, { error: "invalid", field: "runId" }) });
    renderPage();
    await userEvent.click(await screen.findByRole("radio", { name: /Fix failing or flaky tests/ }));
    const select = await screen.findByRole("button", { name: /Run with the failures/ });
    await userEvent.click(screen.getByRole("button", { name: "Start agent" }));
    await waitFor(() => expect(calls.some((call) => call.startsWith(`POST /projects/${P}/jobs`))).toBe(true));
    const post = calls.find((call) => call.startsWith(`POST /projects/${P}/jobs`))!;
    expect(JSON.parse(post.slice(post.indexOf("{")))).toMatchObject({ scenario: "fix-tests" });
    const described = await waitFor(() => {
      const ids = (select.getAttribute("aria-describedby") ?? "").split(" ").filter(Boolean);
      const message = ids.map((id) => document.getElementById(id)).find((element) => element?.textContent === "Not valid.");
      expect(message, "the run Select is described by the error").toBeTruthy();
      return message!;
    });
    expect(described.textContent).toBe("Not valid.");
    expect(screen.getAllByText("Not valid.")).toHaveLength(1);
  });
});

describe("TB-054a: the job budget follows the project ceiling", () => {
  const started = (calls: string[]) => {
    const post = calls.find((call) => call.startsWith(`POST /projects/${P}/jobs`))!;
    return JSON.parse(post.slice(post.indexOf("{")));
  };
  const start = async () => {
    await screen.findByRole("button", { name: "Start agent" });
    await userEvent.click(screen.getByRole("button", { name: "Start agent" }));
  };

  it("defaults the field to the ceiling when it is below 2, and sends it", async () => {
    const calls = stubServer({ codeJobs: true }, null, { ceiling: 1.5, start: reply(201, { id: "j1" }) });
    renderPage();
    await waitFor(() => expect((screen.getByLabelText("Budget (USD)") as HTMLInputElement).value).toBe("1.5"));
    await start();
    await waitFor(() => expect(started(calls)).toMatchObject({ budgetUsd: 1.5 }));
  });

  it("keeps 2 when the ceiling is higher", async () => {
    stubServer({ codeJobs: true }, null, { ceiling: 50 });
    renderPage();
    await screen.findByRole("button", { name: "Start agent" });
    await waitFor(() => expect((screen.getByLabelText("Budget (USD)") as HTMLInputElement).value).toBe("2"));
  });

  it("an empty field sends no budgetUsd", async () => {
    const calls = stubServer({ codeJobs: true }, null, { ceiling: 50, start: reply(201, { id: "j1" }) });
    renderPage();
    await userEvent.clear(await screen.findByLabelText("Budget (USD)"));
    await start();
    await waitFor(() => expect(calls.some((call) => call.startsWith(`POST /projects/${P}/jobs`))).toBe(true));
    expect(started(calls)).not.toHaveProperty("budgetUsd");
  });

  it("a budget above the ceiling (400 invalid on budgetUsd) names the ceiling", async () => {
    stubServer({ codeJobs: true }, null, { ceiling: 1.5, start: reply(400, { error: "invalid", field: "budgetUsd" }) });
    renderPage();
    await waitFor(() => expect((screen.getByLabelText("Budget (USD)") as HTMLInputElement).value).toBe("1.5"));
    await userEvent.clear(screen.getByLabelText("Budget (USD)"));
    await userEvent.type(screen.getByLabelText("Budget (USD)"), "9");
    await start();
    expect(await screen.findByText("The most this project allows for one job is 1.5 USD.")).toBeTruthy();
  });

  it("a hosted external account does not read the ceiling; the field stays at 2", async () => {
    const calls = stubServer({ codeJobs: true }, { admin: false }, { ceiling: 1.5 });
    const fetchMock = vi.mocked(fetch);
    const inner = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      const path = String(url).replace("/api/v1", "");
      if (path === "/me") {
        const body = await (await inner(url, init)).json();
        return reply(200, { ...body, user: { ...body.user, kind: "external" } });
      }
      return inner(url, init);
    });
    renderPage();
    await screen.findByRole("button", { name: "Start agent" });
    expect((screen.getByLabelText("Budget (USD)") as HTMLInputElement).value).toBe("2");
    expect(calls.some((call) => call.includes("ai-budget"))).toBe(false);
  });
});
