import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { BrowserOnlyNotice, BrowserPanel } from "./manual-browser";

const P = "11111111-1111-4111-8111-111111111111";
const C = "22222222-2222-4222-8222-222222222222";
const E = "33333333-3333-4333-8333-333333333333";
const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const environment = (over: object) => ({ id: E, projectId: P, name: "staging", baseUrl: "https://staging.example.com", allowedOrigins: [], production: false, versionUrl: null, manualBrowser: true, ...over });
const closedState = { open: false, cycleId: null, environment: null, url: null, loading: false, crashed: false, unresponsive: false, loadError: null, events: [] };
const openState = { ...closedState, open: true, cycleId: C, environment: { id: E, name: "staging", baseUrl: "https://staging.example.com" }, url: "https://staging.example.com/" };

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
});

/** `polls` answer GET /browser in turn, the last one for ever; every call is recorded as "METHOD path body". */
function stub(options: { desktop: boolean; environments: object[]; polls?: object[] }) {
  const polls = [...(options.polls ?? [])];
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      const call = (init?.method ?? "GET") + " " + path;
      calls.push(call + (init?.body ? " " + init.body : ""));
      if (path === "/me") return reply({ mode: "local", user: null, projects: null, permissions: [], manualBrowser: options.desktop });
      if (path.endsWith("/environments")) return reply(options.environments);
      if (call === "GET /browser") return reply(polls.length > 1 ? polls.shift() : polls[0]);
      if (call === "POST /browser") return reply(openState);
      return reply({});
    }),
  );
  return calls;
}

describe("TB-053 browser-only notice (35, 36)", () => {
  it("says the desktop app is needed and links the cycle's environment without an opener", async () => {
    stub({ desktop: false, environments: [environment({})] });
    render(
      <MeProvider>
        <BrowserOnlyNotice projectId={P} environmentId={E} />
      </MeProvider>,
    );
    const link = await screen.findByRole("link", { name: "https://staging.example.com" });
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(screen.getByText(/The manual browser needs the desktop app\./)).toBeTruthy();
  });

  it("offers no link when the switch is off, and no notice at all in the desktop app", async () => {
    stub({ desktop: false, environments: [environment({ manualBrowser: false })] });
    const { unmount } = render(
      <MeProvider>
        <BrowserOnlyNotice projectId={P} environmentId={E} />
      </MeProvider>,
    );
    await screen.findByText(/The manual browser needs the desktop app\./);
    expect(screen.queryByRole("link")).toBeNull();
    unmount();
    const calls = stub({ desktop: true, environments: [environment({})] });
    render(
      <MeProvider>
        <BrowserOnlyNotice projectId={P} environmentId={E} />
      </MeProvider>,
    );
    await waitFor(() => expect(calls.some((call) => call.endsWith("/environments"))).toBe(true));
    expect(screen.queryByText(/needs the desktop app/)).toBeNull();
  });
});

describe("TB-053 browser panel", () => {
  it("says no environment allows it and loads no page (6)", async () => {
    const calls = stub({ desktop: true, environments: [environment({ manualBrowser: false }), environment({ id: "x", production: true })] });
    render(<BrowserPanel cycleId={C} projectId={P} environmentId={E} onSession={() => undefined} />);
    expect(await screen.findByText(/No environment allows the manual browser/)).toBeTruthy();
    expect(calls.some((call) => call.includes("/browser"))).toBe(false);
  });

  it("opens the cycle's environment by itself and shows a blocked attempt once (5, 7, 9)", async () => {
    const blocked = { ...openState, events: [{ seq: 1, kind: "window", origin: null, at: "2026-11-09T00:00:00Z" }] };
    const calls = stub({ desktop: true, environments: [environment({})], polls: [closedState, blocked] });
    const sessions: boolean[] = [];
    render(<BrowserPanel cycleId={C} projectId={P} environmentId={E} onSession={(open) => sessions.push(open)} />);
    await waitFor(() => expect(calls).toContain(`POST /browser {"action":"open","cycleId":"${C}","environmentId":"${E}"}`));
    expect(await screen.findByText("Blocked: new window")).toBeTruthy();
    expect(screen.getAllByText("Blocked: new window")).toHaveLength(1);
    expect(sessions.at(-1)).toBe(true);
  });
});
