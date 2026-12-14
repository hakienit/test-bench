import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { HistoryPage } from "./history";
import { RunPage } from "./run";
import { RunsPage } from "./runs";

// The run page reads who is signed in; the stubs answer /me with `{}`, which reads as local.
const renderRun = (runId: string) =>
  render(
    <MeProvider>
      <RunPage runId={runId} />
    </MeProvider>,
  );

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
    renderRun("R1");
    await waitFor(() => expect(since).toEqual([-1, 199, 399]));
  });
});

const HOSTED_ME = {
  mode: "hosted",
  user: { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null },
  projects: { P1: [] },
  permissions: [],
};

function stubRun(id: string, errorCode: string | null, status = "failed", extra: Record<string, unknown> = {}, hosted = false) {
  const run = {
    id, projectId: "P1", suiteId: null, label: "Unit", target: "default", environmentId: null, status, errorCode, rerunOf: null,
    caseFilter: null, source: "native", createdAt: "2026-10-01T09:00:00Z", startedAt: null, finishedAt: "2026-10-01T09:00:01Z",
    total: 0, passed: 0, failed: 0, skipped: 0, flaky: 0, durationMs: 0, ...extra,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = new URL(url, "http://localhost").pathname;
      if (hosted && path.endsWith("/me")) return new Response(JSON.stringify(HOSTED_ME), { status: 200, headers: { "Content-Type": "application/json" } });
      const body = path.endsWith("/runs/" + id) ? run : path.endsWith("/events") || path.endsWith("/environments") ? [] : path.endsWith("/compare") ? comparison : path.endsWith("/load") ? { scenarios: [] } : path.includes("/results") ? { items: [], total: 0 } : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    }),
  );
}

describe("RunPage refusal reason", () => {
  it("TB-003 AC74: a run that ends repository-not-allowed first points to the repository's state, then to the folder rule, and asks whoever operates the VM last", async () => {
    stubRun("R2", "repository-not-allowed");
    renderRun("R2");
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

  it("TB-003 AC58: hosted: a run that ends repository-not-ready says the code was not on the VM and points to the Repositories tab", async () => {
    stubRun("R3", "repository-not-ready", "error", {}, true);
    renderRun("R3");
    const reason = await screen.findByText(/not on the VM when the run started/);
    expect(reason.textContent).toContain("being copied from GitLab");
    expect(reason.textContent).toContain("Repositories tab");
    expect(reason.textContent).not.toContain("repository-not-ready");
  });

  it("TB-044 F1: local: a run that ends repository-not-ready names the clone, points to the Repositories tab and never mentions the VM", async () => {
    stubRun("R3L", "repository-not-ready", "error");
    renderRun("R3L");
    // The first paint is local whatever the instance is: wait until /me has answered, or this proves nothing.
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/me"))).toBe(true));
    await act(async () => {
      for (let tick = 0; tick < 20; tick++) await Promise.resolve();
    });
    const reason = await screen.findByText(/still cloning, or its clone failed or was cancelled/);
    expect(reason.textContent).toContain("Repositories tab");
    expect(reason.textContent).not.toMatch(/\bVM\b|GitLab/);
    expect(reason.textContent).not.toContain("repository-not-ready");
  });
});

describe("RunPage code (TB-004)", () => {
  it("a run that used older code says so with the reason, and shows the commit", async () => {
    stubRun("R4", null, "passed", { code: { phase: "ready", commit: "1a2b3c4d5e6f", updateReason: "network-failed", dependenciesReason: "install-failed" } });
    renderRun("R4");
    expect((await screen.findByText(/Ran on older code because the update failed\./)).textContent).toContain("GitLab could not be reached");
    expect(screen.getByText(/Ran with dependencies that failed to install\./).textContent).toContain("Install failed.");
    expect(screen.getByText("Commit 1a2b3c4d5e6f")).toBeTruthy();
  });

  it("a run whose update worked has no warning; a run without code reads as before", async () => {
    stubRun("R5", null, "passed", { code: { phase: "ready", updateReason: null, dependenciesReason: null } });
    renderRun("R5");
    await screen.findByText(/Unit/);
    expect(screen.queryByText(/older code/)).toBeNull();
    expect(screen.queryByText(/^Commit /)).toBeNull();
  });

  it("shows the update phase and the queue text", async () => {
    stubRun("R6", null, "running", { code: { phase: "updating", updateReason: null, dependenciesReason: null } });
    renderRun("R6");
    expect(await screen.findByText("Updating code")).toBeTruthy();
    expect(screen.getByText("Updating code from GitLab.")).toBeTruthy();
    cleanup();
    stubRun("R7", null, "queued", { queuePosition: 2, code: { phase: "waiting", updateReason: null, dependenciesReason: null } });
    renderRun("R7");
    expect(await screen.findByText("Waiting for another job: 2 runs ahead. Test Bench updates the code from GitLab before the run starts.")).toBeTruthy();
  });

  it("a run cancelled while queued keeps phase waiting but shows no phase text; a refused run shows no warning or commit", async () => {
    stubRun("R8", "cancelled", "cancelled", { code: { phase: "waiting", updateReason: null, dependenciesReason: null } });
    renderRun("R8");
    await screen.findByText(/Unit/);
    expect(screen.queryByText(/Waiting for another job|Updating code|Installing dependencies/)).toBeNull();
    cleanup();
    stubRun("R9", "runner-unavailable", "error", { code: { phase: "ready", commit: null, updateReason: null, dependenciesReason: null } });
    renderRun("R9");
    await screen.findByText(/Unit/);
    expect(screen.queryByText(/older code|failed to install|^Commit /)).toBeNull();
  });
});

describe("TB-027 run failure wording", () => {
  const CASES = [
    ["runner-failed", "The test tool stopped before running tests. Run it in a terminal to see why.", "The test tool stopped before running tests. Open the Log tab to see why."],
    ["tool-not-installed", "The repository is not set up. Press Set up on the project's Repositories tab.", "The test tool is not installed in the repository. Check its dependencies on the project's Repositories tab."],
    ["repository-not-local", "The repository is not a local folder yet.", "The repository's code is not on the VM as a folder yet. Check its state on the project's Repositories tab."],
  ] as const;

  /** The run's alert text once it equals `expected`; hosted is false until /me answers, so the first paint is local. */
  async function alertIs(expected: string) {
    await screen.findByRole("alert");
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(expected));
    return screen.getByRole("alert").textContent!;
  }

  // TB-095 AC35: the local text of tool-not-installed no longer says "Run its package install first"; the run here has no repositorySetup.
  it.each(CASES)("AC11: local: %s reads today's text", async (code, local) => {
    stubRun("RL-" + code, code, "error");
    renderRun("RL-" + code);
    await alertIs(local);
  });

  it.each([
    ["AC12", ...CASES[0]],
    ["AC13", ...CASES[1]],
    ["AC14", ...CASES[2]],
  ] as const)("%s: hosted: %s reads the hosted text, with neither 'this computer' nor 'terminal'", async (_ac, code, _local, hosted) => {
    stubRun("RH-" + code, code, "error", {}, true);
    renderRun("RH-" + code);
    const text = await alertIs(hosted);
    expect(text).not.toContain("this computer");
    expect(text).not.toContain("terminal");
  });

  it.each([
    ["runner-unavailable", "The isolated runner is not available, so the suite was not started. Ask an admin to check the runner service."],
    ["timeout", "The run took longer than the suite's timeout."],
  ])("AC15: hosted: %s keeps the text shown today", async (code, text) => {
    stubRun("RO-" + code, code, "error", {}, true);
    renderRun("RO-" + code);
    await alertIs(text);
    // Give /me time to land: the alert must still be today's text once hosted is known.
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/me"))).toBe(true));
    await act(async () => {
      for (let tick = 0; tick < 20; tick++) await Promise.resolve();
    });
    expect(screen.getByRole("alert").textContent).toBe(text);
  });
});

describe("TB-023 out-of-memory wording", () => {
  const MEMORY_TEXT =
    "The run used more memory than this instance allows and was stopped. Try fewer parallel workers in the suite's test configuration, or ask whoever operates the VM to raise TB_RUN_MEMORY.";
  const alertText = async (expected: string) => {
    await screen.findByRole("alert");
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(expected));
  };

  it("AC17: hosted: a run that ends out-of-memory shows the exact text and not the raw code", async () => {
    stubRun("RM-1", "out-of-memory", "error", {}, true);
    renderRun("RM-1");
    await alertText(MEMORY_TEXT);
    expect(screen.getByRole("alert").textContent).not.toBe("out-of-memory");
    expect(document.body.textContent).not.toMatch(/\bout-of-memory\b/);
  });

  it("AC19: local: a run that ends runner-failed shows the local text and never the memory text", async () => {
    stubRun("RM-2", "runner-failed", "error");
    renderRun("RM-2");
    await alertText("The test tool stopped before running tests. Run it in a terminal to see why.");
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/me"))).toBe(true));
    await act(async () => {
      for (let tick = 0; tick < 20; tick++) await Promise.resolve();
    });
    expect(document.body.textContent).not.toContain("TB_RUN_MEMORY");
  });

  it("AC20: runs stored before this change read as before: hosted runner-failed, and suite-failed with no alert at all", async () => {
    stubRun("RM-3", "runner-failed", "error", {}, true);
    renderRun("RM-3");
    await alertText("The test tool stopped before running tests. Open the Log tab to see why.");
    expect(document.body.textContent).not.toContain("TB_RUN_MEMORY");
    cleanup();
    for (const hosted of [false, true]) {
      stubRun("RM-4-" + hosted, "suite-failed", "failed", { total: 3, passed: 2, failed: 1 }, hosted);
      renderRun("RM-4-" + hosted);
      await screen.findByText(/Unit/);
      await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/me"))).toBe(true));
      await act(async () => {
        for (let tick = 0; tick < 20; tick++) await Promise.resolve();
      });
      expect(screen.queryByRole("alert")).toBeNull();
      cleanup();
    }
  });
});

describe("TB-023 AC18: a run that ends out-of-memory is an ordinary error in the run lists", () => {
  const P = "11111111-1111-4111-8111-111111111111";
  const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  const item = {
    id: "RUN-20261001T090000Z-BBBBBBB1", projectId: P, suiteId: "s1", label: "Memory hog", target: "default", environmentId: null, status: "error", errorCode: "out-of-memory", rerunOf: null, caseFilter: null,
    source: "native", createdAt: new Date().toISOString(), startedAt: null, finishedAt: new Date().toISOString(), total: 0, passed: 0, failed: 0, skipped: 0, flaky: 0, durationMs: 4000,
  };

  function stubList() {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
        if (path === "/me") return reply(HOSTED_ME);
        if (path === "/projects") return reply([{ id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }]);
        if (path === "/runs") return reply({ items: [item], total: 1 });
        if (path === "/live") return reply({ active: null, queued: [] });
        return reply([]);
      }),
    );
  }

  it.each([
    ["Live runs, Finished", () => <RunsPage />],
    ["Run history", () => <HistoryPage location={{ path: ["history"], query: new URLSearchParams() }} />],
  ])("%s", async (_view, page) => {
    stubList();
    render(
      <MeProvider>
        <ProjectProvider>{page()}</ProjectProvider>
      </MeProvider>,
    );
    const row = within((await screen.findByText("Memory hog")).closest("tr")!);
    expect(row.getByText("Error")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/out-of-memory|TB_RUN_MEMORY/);
    cleanup();
    location.hash = "";
  });
});
