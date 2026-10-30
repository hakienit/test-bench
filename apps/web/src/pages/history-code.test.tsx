import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { HistoryPage } from "./history";
import { RunsPage } from "./runs";

// TB-004 Q1: the warning text under a run's status in the two run lists (Live runs "Finished", Run history).
// Criteria 9 (the same warning as text), 10 (none after a successful update), 43 and 70 (no code, no warning).

const P = "11111111-1111-4111-8111-111111111111";
const OLDER = "Ran on older code because the update failed";
const DEPENDENCIES = "Ran with dependencies that failed to install";
const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

const run = (id: string, label: string, code?: Record<string, unknown>) => ({
  id, projectId: P, suiteId: "s1", label, target: "default", environmentId: null, status: "passed", errorCode: null, rerunOf: null, caseFilter: null, source: "native",
  createdAt: new Date().toISOString(), startedAt: null, finishedAt: new Date().toISOString(), total: 3, passed: 3, failed: 0, skipped: 0, flaky: 0, durationMs: 4000,
  ...(code ? { code } : {}),
});
const ready = (extra: Record<string, unknown> = {}) => ({ phase: "ready", commit: "1a2b3c4d5e6f", updateReason: null, dependenciesReason: null, ...extra });

const RUNS = [
  run("RUN-20261001T090000Z-AAAAAAA1", "Older code run", ready({ updateReason: "network-failed" })),
  run("RUN-20261001T090100Z-AAAAAAA2", "Bad dependencies run", ready({ dependenciesReason: "install-failed" })),
  run("RUN-20261001T090200Z-AAAAAAA3", "Both warnings run", ready({ updateReason: "authentication-failed", dependenciesReason: "timeout" })),
  run("RUN-20261001T090300Z-AAAAAAA4", "Good update run", ready()),
  run("RUN-20261001T090400Z-AAAAAAA5", "No code run"),
];

function stub(items: unknown[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      if (path === "/me") return reply({ mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply([{ id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }]);
      if (path === "/runs") return reply({ items, total: items.length });
      if (path === "/live") return reply({ active: null, queued: [] });
      return reply([]);
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
});

const rows = (view: string) => [
  ["Older code run", [OLDER]],
  ["Bad dependencies run", [DEPENDENCIES]],
  ["Both warnings run", [OLDER, DEPENDENCIES]],
  ["Good update run", []],
  ["No code run", []],
] as Array<[string, string[]]>;

describe.each([
  ["Live runs, Finished", () => <RunsPage />],
  ["Run history", () => <HistoryPage location={{ path: ["history"], query: new URLSearchParams() }} />],
])("%s", (view, page) => {
  it("AC9, AC10, AC70: each warning is a text line in the run's row; a successful update and a run without code show none", async () => {
    stub(RUNS);
    render(<MeProvider><ProjectProvider>{page()}</ProjectProvider></MeProvider>);
    await screen.findByText("Older code run");
    for (const [label, expected] of rows(view)) {
      const row = within(screen.getAllByRole("row").find((item) => within(item).queryByText(label) !== null)!);
      for (const text of [OLDER, DEPENDENCIES]) expect(row.queryByText(text) !== null, `${label}: ${text}`).toBe(expected.includes(text));
    }
  });

  it("AC70: without any run that has code, no warning text and no commit appear", async () => {
    stub(RUNS.slice(4));
    render(<MeProvider><ProjectProvider>{page()}</ProjectProvider></MeProvider>);
    await screen.findByText("No code run");
    expect(document.body.textContent).not.toMatch(/older code|failed to install|1a2b3c4d5e6f/);
  });

  it("AC9: the warning is words, not only colour: its text is in the accessible tree of the row", async () => {
    stub(RUNS.slice(0, 1));
    render(<MeProvider><ProjectProvider>{page()}</ProjectProvider></MeProvider>);
    const text = await screen.findByText(OLDER);
    expect(text.textContent).toBe(OLDER);
    expect(text.closest("tr")).not.toBeNull();
  });
});
