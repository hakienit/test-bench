import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { ManualPage } from "./manual";

// TB-053 criteria 22, 23, 33, 34: a mark with the browser open asks for a capture and never depends on it.

const P = "11111111-1111-4111-8111-111111111111";
const C = "22222222-2222-4222-8222-222222222222";
const E = "33333333-3333-4333-8333-333333333333";
const K = "44444444-4444-4444-8444-444444444444";
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const session = { open: true, cycleId: C, environment: { id: E, name: "staging", baseUrl: "https://staging.example.com" }, url: "https://staging.example.com/", loading: false, crashed: false, unresponsive: false, loadError: null, events: [] };
const cycle = {
  id: C, projectId: P, planId: null, name: "Sprint", environmentId: E, tester: "", status: "open", createdAt: "2026-11-09T00:00:00Z", trackerConfigured: false,
  counts: { passed: 0, failed: 0, blocked: 0, skipped: 0, untested: 1 },
  items: [
    {
      caseId: K, seq: 1, caseVersion: 1, status: "untested", note: "", defectKey: null, executedAt: null, executedBy: null, executedByName: null, revision: 0, stepResults: [],
      case: { key: "L01", title: "Log in", folder: "", priority: "high", preconditions: [], objective: "", testData: [], postconditions: [], steps: [1, 2].map((number) => ({ number, action: "Do " + number, expected: "Ok", data: "" })) },
    },
  ],
};

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
});

function stub(captureAnswer: () => Response) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      const call = (init?.method ?? "GET") + " " + path;
      calls.push(call + (init?.body ? " " + init.body : ""));
      if (path === "/me") return reply({ mode: "local", user: null, projects: null, permissions: [], manualBrowser: true });
      if (path === "/projects") return reply([{ id: P, name: "Shop", description: "", createdAt: "", updatedAt: "" }]);
      if (path === `/cycles/${C}`) return reply(cycle);
      if (path.endsWith("/environments")) return reply([{ id: E, projectId: P, name: "staging", baseUrl: "https://staging.example.com", allowedOrigins: [], production: false, versionUrl: null, manualBrowser: true }]);
      if (path.endsWith("/artifacts")) return reply({ items: [] });
      if (path.endsWith("/capture")) return captureAnswer();
      if (path === "/browser") return reply(session);
      if (path === `/cycles/${C}/results`) return reply({ ...cycle, saved: [] });
      return reply({});
    }),
  );
  return calls;
}

async function openRunner() {
  render(
    <MeProvider>
      <ProjectProvider>
        <ManualPage cycleId={C} />
      </ProjectProvider>
    </MeProvider>,
  );
  await userEvent.click(await screen.findByRole("button", { name: "Browser" }));
  await screen.findByRole("button", { name: "Reload view" });
  await waitFor(() => expect((screen.getByRole("button", { name: "Reload view" }) as HTMLButtonElement).disabled).toBe(false));
}

describe("TB-053 capture on a mark", () => {
  it("captures a passed step, not a skipped one, and says when the evidence cap refused the file (22, 23, 33)", async () => {
    const calls = stub(() => reply({ artifacts: [], notice: "evidence-cap" }, 201));
    await openRunner();
    await userEvent.keyboard("s");
    await userEvent.keyboard("p");
    await waitFor(() => expect(calls.filter((call) => call.includes("/capture"))).toEqual([`POST /cycles/${C}/items/${K}/capture {"step":2}`]));
    expect(await screen.findByText("Evidence cap reached")).toBeTruthy();
  });

  it("keeps the mark and says the evidence was not captured when the call fails (34)", async () => {
    stub(() => reply({ error: "browser-not-open" }, 409));
    await openRunner();
    await userEvent.keyboard("f");
    expect(await screen.findByText("Evidence not captured")).toBeTruthy();
    expect(screen.getByText("step 1 failed")).toBeTruthy();
  });
});
