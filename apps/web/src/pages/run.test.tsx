import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunPage } from "./run";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("RunPage", () => {
  it("reads every event page, not only the first 200", async () => {
    const run = {
      id: "R1", projectId: "P1", suiteId: null, label: "Unit", target: "default", environmentId: null, status: "passed", errorCode: null, rerunOf: null,
      caseFilter: null, source: "native", createdAt: "2026-10-01T09:00:00Z", startedAt: "2026-10-01T09:00:00Z", finishedAt: "2026-10-01T09:01:00Z",
      total: 0, passed: 0, failed: 0, skipped: 0, flaky: 0, durationMs: 60_000,
    };
    const since: number[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = new URL(url, "http://localhost").pathname;
        const query = new URL(url, "http://localhost").searchParams;
        let body: unknown = {};
        if (path.endsWith("/runs/R1")) body = run;
        else if (path.endsWith("/runs/R1/events")) {
          // Like the server: up to 200 events after `since`, 450 in all.
          const from = Number(query.get("since")) + 1;
          since.push(from - 1);
          body = Array.from({ length: Math.max(0, Math.min(200, 450 - from)) }, (_, index) => ({ seq: from + index, at: run.createdAt, code: "test-finished" }));
        } else if (path.includes("/results")) body = { items: [], total: 0 };
        return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      }),
    );
    render(<RunPage runId="R1" />);
    await waitFor(() => expect(since).toEqual([-1, 199, 399]));
  });
});

describe("RunPage refusal reason", () => {
  it("TB-002 AC16: a run that ends repository-not-allowed lists the three causes and says to ask whoever operates the VM", async () => {
    const run = {
      id: "R2", projectId: "P1", suiteId: null, label: "Unit", target: "default", environmentId: null, status: "failed", errorCode: "repository-not-allowed", rerunOf: null,
      caseFilter: null, source: "native", createdAt: "2026-10-01T09:00:00Z", startedAt: null, finishedAt: "2026-10-01T09:00:01Z",
      total: 0, passed: 0, failed: 0, skipped: 0, flaky: 0, durationMs: 0,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = new URL(url, "http://localhost").pathname;
        const body = path.endsWith("/runs/R2") ? run : path.endsWith("/events") ? [] : path.includes("/results") ? { items: [], total: 0 } : {};
        return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      }),
    );
    render(<RunPage runId="R2" />);
    const reason = await screen.findByText(/The repository was refused\./);
    expect(reason.textContent).toBe(
      "The repository was refused. On this instance it must be a real folder directly under /data/repos, used by no other project. Possible causes: the path is not directly under /data/repos; the folder is missing on the VM or is a link; another project uses the same folder. Ask whoever operates the VM.",
    );
    expect(reason.textContent).not.toMatch(/\bAI\b|Workbench/);
  });
});
