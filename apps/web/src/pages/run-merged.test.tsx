import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { RunPage } from "./run";

// TB-083c criterion 71: a run merged from CI shards says so in its header; one upload or no run key says nothing.

function stubRun(id: string, extra: Record<string, unknown> = {}) {
  const run = {
    id, projectId: "P1", suiteId: null, label: "CI upload", target: "default", environmentId: null, status: "passed", errorCode: null, rerunOf: null,
    caseFilter: null, source: "legacy", createdAt: "2026-10-01T09:00:00Z", startedAt: "2026-10-01T09:00:00Z", finishedAt: "2026-10-01T09:00:01Z",
    total: 5, passed: 5, failed: 0, skipped: 0, flaky: 0, durationMs: 0, ...extra,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = new URL(url, "http://localhost").pathname;
      const body = path.endsWith("/runs/" + id) ? run : path.endsWith("/events") ? [] : path.endsWith("/load") ? { scenarios: [] } : path.includes("/results") ? { items: [], total: 0 } : path.endsWith("/environments") ? [] : path.endsWith("/compare") ? { previousRunId: null, newFailures: [], firstTimeFailures: [], stillFailing: [], recovered: [] } : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    }),
  );
  render(
    <MeProvider>
      <RunPage runId={id} />
    </MeProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("merged run line", () => {
  it("shows 'Merged from 3 uploads' next to the other run facts", async () => {
    stubRun("RM3", { uploads: 3 });
    expect(await screen.findByText(/Merged from 3 uploads/)).toBeTruthy();
  });

  it.each([
    ["one upload", { uploads: 1 }],
    ["no run key", { uploads: null }],
    ["an older server", {}],
  ])("shows nothing for %s", async (_name, extra) => {
    stubRun("RM1", extra);
    await screen.findByRole("heading", { name: /CI upload/ });
    expect(screen.queryByText(/Merged from/)).toBeNull();
  });
});
