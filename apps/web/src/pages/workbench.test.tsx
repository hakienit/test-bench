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
function stubServer(settings: { codeJobs: boolean }, account: { admin: boolean } | null = null) {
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
      if (path === "/agent/providers") return reply(200, []);
      if (path === "/runs") return reply(200, { items: [], total: 0 });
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
