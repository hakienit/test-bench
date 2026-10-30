import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunPage } from "./run";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// The server's body for GET /runs/:id/compare; `{}` would crash the Changes panel.
const comparison = { previousRunId: null, newFailures: [], stillFailing: [], recovered: [], firstTimeFailures: [], groups: [] };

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
        } else if (path.endsWith("/compare")) body = comparison;
        else if (path.includes("/results")) body = { items: [], total: 0 };
        return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      }),
    );
    render(<RunPage runId="R1" />);
    await waitFor(() => expect(since).toEqual([-1, 199, 399]));
  });
});

function stubRun(id: string, errorCode: string | null, status = "failed", extra: Record<string, unknown> = {}) {
  const run = {
    id, projectId: "P1", suiteId: null, label: "Unit", target: "default", environmentId: null, status, errorCode, rerunOf: null,
    caseFilter: null, source: "native", createdAt: "2026-10-01T09:00:00Z", startedAt: null, finishedAt: "2026-10-01T09:00:01Z",
    total: 0, passed: 0, failed: 0, skipped: 0, flaky: 0, durationMs: 0, ...extra,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = new URL(url, "http://localhost").pathname;
      const body = path.endsWith("/runs/" + id) ? run : path.endsWith("/events") || path.endsWith("/environments") ? [] : path.endsWith("/compare") ? comparison : path.includes("/results") ? { items: [], total: 0 } : {};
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

describe("RunPage code (TB-004)", () => {
  it("a run that used older code says so with the reason, and shows the commit", async () => {
    stubRun("R4", null, "passed", { code: { phase: "ready", commit: "1a2b3c4d5e6f", updateReason: "network-failed", dependenciesReason: "install-failed" } });
    render(<RunPage runId="R4" />);
    expect((await screen.findByText(/Ran on older code because the update failed\./)).textContent).toContain("GitLab could not be reached");
    expect(screen.getByText(/Ran with dependencies that failed to install\./).textContent).toContain("Install failed.");
    expect(screen.getByText("Commit 1a2b3c4d5e6f")).toBeTruthy();
  });

  it("a run whose update worked has no warning; a run without code reads as before", async () => {
    stubRun("R5", null, "passed", { code: { phase: "ready", updateReason: null, dependenciesReason: null } });
    render(<RunPage runId="R5" />);
    await screen.findByText(/Unit/);
    expect(screen.queryByText(/older code/)).toBeNull();
    expect(screen.queryByText(/^Commit /)).toBeNull();
  });

  it("shows the update phase and the queue text", async () => {
    stubRun("R6", null, "running", { code: { phase: "updating", updateReason: null, dependenciesReason: null } });
    render(<RunPage runId="R6" />);
    expect(await screen.findByText("◉ Updating code")).toBeTruthy();
    expect(screen.getByText("Updating code from GitLab.")).toBeTruthy();
    cleanup();
    stubRun("R7", null, "queued", { queuePosition: 2, code: { phase: "waiting", updateReason: null, dependenciesReason: null } });
    render(<RunPage runId="R7" />);
    expect(await screen.findByText("Waiting for another job: 2 runs ahead. Test Bench updates the code from GitLab before the run starts.")).toBeTruthy();
  });

  it("a run cancelled while queued keeps phase waiting but shows no phase text; a refused run shows no warning or commit", async () => {
    stubRun("R8", "cancelled", "cancelled", { code: { phase: "waiting", updateReason: null, dependenciesReason: null } });
    render(<RunPage runId="R8" />);
    await screen.findByText(/Unit/);
    expect(screen.queryByText(/Waiting for another job|Updating code|Installing dependencies/)).toBeNull();
    cleanup();
    stubRun("R9", "runner-unavailable", "error", { code: { phase: "ready", commit: null, updateReason: null, dependenciesReason: null } });
    render(<RunPage runId="R9" />);
    await screen.findByText(/Unit/);
    expect(screen.queryByText(/older code|failed to install|^Commit /)).toBeNull();
  });
});
