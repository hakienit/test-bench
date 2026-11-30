import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { CasesPage } from "./cases";
import { slotsOf } from "./case-flaky";

// TB-083a criteria 16-18: the Flaky view's rate column and the case drawer's trend, against a stubbed server.

const P = "11111111-1111-4111-8111-111111111111";
const STAGING = "22222222-2222-4222-8222-222222222222";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const entry = (key: string, over: object = {}) => ({
  key, title: "Case " + key, source: "auto", caseId: null, folder: "", priority: null, owner: "", file: null, suite: null, latest: "passed", latestRunId: null, latestAt: null,
  history: [], flips: 2, failedInLast5: 0, manual: null, ...over,
});
// Catalog order A, B, C, D; A, B and C are in the Flaky view (2 flips); the ranking has C, then B, and D (not in the view).
const CATALOG = [entry("A-1"), entry("B-1"), entry("C-1"), entry("D-1", { flips: 0 })];
const RANKING = [
  { caseKey: "C-1", flaky: 1, results: 2, rate: 0.5 },
  { caseKey: "B-1", flaky: 1, results: 4, rate: 0.25 },
  { caseKey: "D-1", flaky: 1, results: 9, rate: 0.11 },
];
const TREND = {
  from: "2026-11-01",
  to: "2026-11-05",
  points: [
    { day: "2026-11-01", flaky: 1, results: 4, rate: 0.25 },
    { day: "2026-11-02", flaky: 0, results: 3, rate: 0 },
    { day: "2026-11-05", flaky: 2, results: 2, rate: 1 },
  ],
};

function stub(over: { ranking?: Response; trend?: unknown } = {}) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const parsed = new URL(url, "http://localhost");
      const path = parsed.pathname.replace("/api/v1", "") + parsed.search;
      calls.push(path);
      if (path === "/me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === `/projects/${P}/catalog`) return reply(200, CATALOG);
      if (path === `/projects/${P}/flaky-rates`) return over.ranking ?? reply(200, { items: RANKING });
      if (path.startsWith(`/projects/${P}/flaky-trend`)) return reply(200, over.trend ?? TREND);
      if (path === `/projects/${P}/environments`) return reply(200, [{ id: STAGING, name: "Staging" }]);
      return reply(200, []);
    }),
  );
  return calls;
}
const mount = (query: string) =>
  render(
    <MeProvider>
      <ProjectProvider>
        <CasesPage location={{ path: ["cases"], query: new URLSearchParams(query) }} />
      </ProjectProvider>
    </MeProvider>,
  );
const keys = async () => {
  const table = await screen.findByRole("table", { name: "Test cases" });
  return within(table).getAllByRole("link").map((link) => link.textContent);
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the Flaky view", () => {
  it("ranks the rated rows first, then the others by key, with the rate and counts or None", async () => {
    stub();
    mount("view=flaky");
    await waitFor(async () => expect(await keys()).toEqual(["C-1", "B-1", "A-1"]));
    expect(screen.getByRole("columnheader", { name: /Flaky rate, 30 days/ })).toBeTruthy();
    const rows = within(screen.getByRole("table", { name: "Test cases" })).getAllByRole("row");
    expect(within(rows[1]!).getByText("50% (1 of 2)")).toBeTruthy();
    expect(within(rows[2]!).getByText("25% (1 of 4)")).toBeTruthy();
    expect(within(rows[3]!).getByText("None")).toBeTruthy();
    expect(screen.queryByText(/11% \(/)).toBeNull();
  });

  it("Copy agent brief lists the cases in the shown (ranked) order", async () => {
    stub();
    const user = userEvent.setup();
    mount("view=flaky");
    await waitFor(async () => expect(await keys()).toEqual(["C-1", "B-1", "A-1"]));
    await user.click(screen.getByRole("button", { name: "Copy agent brief" }));
    const text = await navigator.clipboard.readText();
    expect(text.split("\n").slice(1).map((line) => line.split(" ")[0])).toEqual(["C-1", "B-1", "A-1"]);
  });

  it("makes no ranking request, and adds no column, outside the Flaky view", async () => {
    const calls = stub();
    mount("");
    expect(await keys()).toEqual(["A-1", "B-1", "C-1", "D-1"]);
    expect(screen.queryByRole("columnheader", { name: /Flaky rate/ })).toBeNull();
    expect(calls.some((path) => path.includes("flaky-rates"))).toBe(false);
  });

  it("keeps the catalog order and says so when the ranking fails; Retry loads it", async () => {
    let fail = true;
    const calls = stub();
    const base = globalThis.fetch as unknown as (url: string) => Promise<Response>;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (fail && url.includes("flaky-rates") ? reply(500, { error: "internal" }) : base(url))));
    mount("view=flaky");
    expect((await screen.findByRole("alert")).textContent).toContain("Flaky rates could not be loaded.");
    expect(await keys()).toEqual(["A-1", "B-1", "C-1"]);
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(async () => expect(await keys()).toEqual(["C-1", "B-1", "A-1"]));
    expect(calls.length).toBeGreaterThan(0);
  });
});

describe("slotsOf", () => {
  it("keeps the newest 31 days of a 32-day span, so today (to) is never lost", () => {
    const days = slotsOf("2026-03-01", "2026-04-01");
    expect(days).toHaveLength(31);
    expect(days[0]).toBe("2026-03-02");
    expect(days.at(-1)).toBe("2026-04-01");
    expect(slotsOf("2026-11-01", "2026-11-03")).toEqual(["2026-11-01", "2026-11-02", "2026-11-03"]);
  });
});

describe("the case drawer", () => {
  it("shows a chart slot per day (a gap day says no results) and a table with the same numbers", async () => {
    const calls = stub();
    mount("case=C-1");
    const chart = await screen.findByRole("list", { name: "Flaky rate per day" });
    const slots = within(chart).getAllByRole("listitem");
    expect(slots.map((slot) => slot.textContent)).toEqual([
      "2026-11-01: 25% flaky, 1 of 4 results",
      "2026-11-02: 0% flaky, 0 of 3 results",
      "2026-11-03: no results",
      "2026-11-04: no results",
      "2026-11-05: 100% flaky, 2 of 2 results",
    ]);
    const rows = within(screen.getByRole("grid", { name: "Flaky rate per day" })).getAllByRole("row");
    expect(rows.map((row) => [...row.querySelectorAll("th, td")].map((cell) => cell.textContent))).toEqual([
      ["Day", "Flaky", "Results", "Rate"],
      ["2026-11-01", "1", "4", "25%"],
      ["2026-11-02", "0", "3", "0%"],
      ["2026-11-05", "2", "2", "100%"],
    ]);
    expect(screen.getByText("Flaky rate, last 30 days")).toBeTruthy();
    // An automated-only case (no saved case) gets it too, and the default sends no environment.
    expect(calls).toContain(`/projects/${P}/flaky-trend?caseKey=C-1`);
  });

  it("says there are no flaky results for an empty series and for points without a flaky result; no chart, no table", async () => {
    stub({ trend: { from: "2026-11-01", to: "2026-11-05", points: [] } });
    mount("case=C-1");
    expect(await screen.findByText("No flaky results in the last 30 days")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Flaky rate per day" })).toBeNull();
    cleanup();
    stub({ trend: { from: "2026-11-01", to: "2026-11-05", points: [{ day: "2026-11-01", flaky: 0, results: 4, rate: 0 }] } });
    mount("case=C-1");
    expect(await screen.findByText("No flaky results in the last 30 days")).toBeTruthy();
    expect(screen.queryByRole("grid", { name: "Flaky rate per day" })).toBeNull();
  });

  it("the environment choice sends the environment id or none; All sends nothing", async () => {
    const calls = stub();
    mount("case=C-1");
    await screen.findByRole("list", { name: "Flaky rate per day" });
    const choose = async (name: string) => {
      const button = screen.getAllByRole("button", { name: /Environment/ }).find((item) => item.getAttribute("aria-haspopup") === "listbox")!;
      await userEvent.click(button);
      await userEvent.click(await screen.findByRole("option", { name }));
    };
    await choose("Staging");
    await waitFor(() => expect(calls).toContain(`/projects/${P}/flaky-trend?caseKey=C-1&environmentId=${STAGING}`));
    await choose("No environment");
    await waitFor(() => expect(calls).toContain(`/projects/${P}/flaky-trend?caseKey=C-1&environmentId=none`));
    await choose("All environments");
    await waitFor(() => expect(calls.filter((path) => path === `/projects/${P}/flaky-trend?caseKey=C-1`).length).toBe(2));
  });

  it("an error shows with Retry", async () => {
    stub();
    const base = globalThis.fetch as unknown as (url: string) => Promise<Response>;
    let fail = true;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (fail && url.includes("flaky-trend") ? reply(500, { error: "internal" }) : base(url))));
    mount("case=C-1");
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByRole("button", { name: "Retry" })).toBeTruthy();
    fail = false;
    await userEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("list", { name: "Flaky rate per day" })).toBeTruthy();
  });
});
