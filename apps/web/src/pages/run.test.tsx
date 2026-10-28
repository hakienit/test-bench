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

function stubRun(id: string, errorCode: string, status = "failed") {
  const run = {
    id, projectId: "P1", suiteId: null, label: "Unit", target: "default", environmentId: null, status, errorCode, rerunOf: null,
    caseFilter: null, source: "native", createdAt: "2026-10-01T09:00:00Z", startedAt: null, finishedAt: "2026-10-01T09:00:01Z",
    total: 0, passed: 0, failed: 0, skipped: 0, flaky: 0, durationMs: 0,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = new URL(url, "http://localhost").pathname;
      const body = path.endsWith("/runs/" + id) ? run : path.endsWith("/events") ? [] : path.includes("/results") ? { items: [], total: 0 } : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    }),
  );
}

describe("RunPage refusal reason", () => {
  it("TB-003 AC74: a run that ends repository-not-allowed first points to the repository's state, then to the folder rule, and asks whoever operates the VM last", async () => {
    stubRun("R2", "repository-not-allowed");
    render(<RunPage runId="R2" />);
    const reason = await screen.findByText(/The repository was refused\./);
    const text = reason.textContent!;
    expect(text).toContain("Repositories tab");
    expect(text).toContain("Missing on the VM: connect it");
    expect(text).toContain("a real folder directly under /data/repos");
    expect(text).toMatch(/ask whoever operates the VM\.$/);
    // The state pointer comes before the operator, which is the last resort.
    expect(text.indexOf("Missing on the VM: connect it")).toBeLessThan(text.indexOf("ask whoever operates the VM"));
    expect(text.indexOf("Repositories tab")).toBeLessThan(text.indexOf("ask whoever operates the VM"));
    expect(text).not.toMatch(/\bAI\b|Workbench/);
  });

  it("TB-003 AC58: a run that ends repository-not-ready says the code was not on the VM and points to the Repositories tab", async () => {
    stubRun("R3", "repository-not-ready", "error");
    render(<RunPage runId="R3" />);
    const reason = await screen.findByText(/not on the VM when the run started/);
    expect(reason.textContent).toContain("being copied from GitLab");
    expect(reason.textContent).toContain("Repositories tab");
    expect(reason.textContent).not.toContain("repository-not-ready");
  });
});
