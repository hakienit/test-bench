import { cleanup, render, waitFor } from "@testing-library/react";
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
