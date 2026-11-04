import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { RunPage } from "./run";

// The run page reads who is signed in; the stubs answer /me with `{}`, which reads as local.
const renderRun = (runId: string) =>
  render(
    <MeProvider>
      <RunPage runId={runId} />
    </MeProvider>,
  );

// TB-004 Q1: the run page for a hosted run on a connected repository (`run.code`). Criterion numbers are the
// ticket's; the texts are those of the plan, section 2.6. Without `code` the page reads as before (criteria 70, 71).

function stubRun(id: string, status: string, extra: Record<string, unknown> = {}, errorCode: string | null = null) {
  const run = {
    id, projectId: "P1", suiteId: null, label: "Unit", target: "default", environmentId: null, status, errorCode, rerunOf: null,
    caseFilter: null, source: "native", createdAt: "2026-10-01T09:00:00Z", startedAt: "2026-10-01T09:00:00Z", finishedAt: status === "passed" || status === "error" ? "2026-10-01T09:00:01Z" : null,
    total: 0, passed: 0, failed: 0, skipped: 0, flaky: 0, durationMs: 0, ...extra,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = new URL(url, "http://localhost").pathname;
      const body = path.endsWith("/runs/" + id) ? run : path.endsWith("/events") ? [] : path.includes("/results") ? { items: [], total: 0 } : path.endsWith("/environments") ? [] : path.endsWith("/compare") ? { previousRunId: null, newFailures: [], firstTimeFailures: [], stillFailing: [], recovered: [] } : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    }),
  );
}

const OUT_OF_MEMORY = "The job ran out of memory and was stopped. Ask whoever operates the VM to raise TB_JOB_MEMORY, or use a smaller repository or branch.";

const code = (extra: Record<string, unknown> = {}) => ({ phase: "ready", commit: "1a2b3c4d5e6f", updateReason: null, dependenciesReason: null, ...extra });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a queued run", () => {
  it("AC49: reads Waiting for another job, with the runs ahead when there are some, and says the code is updated first", async () => {
    stubRun("RQ1", "queued", { queuePosition: 0, startedAt: null, code: code({ phase: "waiting", commit: null }) });
    renderRun("RQ1");
    expect(await screen.findByText("Waiting for another job. Test Bench updates the code from GitLab before the run starts.")).toBeTruthy();
    cleanup();
    stubRun("RQ2", "queued", { queuePosition: 1, startedAt: null, code: code({ phase: "waiting", commit: null }) });
    renderRun("RQ2");
    expect(await screen.findByText("Waiting for another job: 1 run ahead. Test Bench updates the code from GitLab before the run starts.")).toBeTruthy();
  });

  it("AC70, AC71: a queued run without code reads as before", async () => {
    stubRun("RQ3", "queued", { queuePosition: 2, startedAt: null });
    renderRun("RQ3");
    expect(await screen.findByText("Waiting in the queue: 2 runs ahead.")).toBeTruthy();
    expect(screen.queryByText(/Test Bench updates the code/)).toBeNull();
  });
});

describe("a running run, by phase", () => {
  it.each([
    ["updating", "◉ Updating code", "Updating code from GitLab."],
    ["installing", "◉ Installing dependencies", "Installing dependencies after the update."],
  ])("AC49, AC6: phase %s shows the badge %s and the panel text", async (phase, badge, panel) => {
    stubRun("RR1", "running", { code: code({ phase, commit: null }) });
    renderRun("RR1");
    expect(await screen.findByText(badge)).toBeTruthy();
    expect(screen.getByText(panel)).toBeTruthy();
    expect(screen.queryByText(/◉ Running/)).toBeNull();
  });

  it("AC49: once the suite started (phase ready) the usual running badge shows and no update text", async () => {
    stubRun("RR2", "running", { code: code(), progress: { completed: 1, total: 4, currentCaseId: null, passed: 1, failed: 0, flaky: 0 }, total: 4 });
    renderRun("RR2");
    expect(await screen.findByText(/◉ Running/)).toBeTruthy();
    expect(screen.queryByText(/Updating code/)).toBeNull();
    expect(screen.queryByText(/Installing dependencies after/)).toBeNull();
  });
});

describe("a finished run", () => {
  it("AC1: shows the commit it used; AC10: a successful update shows no warning", async () => {
    stubRun("RF1", "passed", { code: code() });
    renderRun("RF1");
    expect(await screen.findByText("Commit 1a2b3c4d5e6f")).toBeTruthy();
    expect(screen.queryByText(/older code/i)).toBeNull();
    expect(screen.queryByText(/failed to install/i)).toBeNull();
  });

  it("AC12, AC64: a Viewer's run has no commit key: no Commit text, the warning stays", async () => {
    stubRun("RF2", "passed", { code: { phase: "ready", updateReason: "network-failed", dependenciesReason: null } });
    renderRun("RF2");
    expect(await screen.findByText(/Ran on older code because the update failed\./)).toBeTruthy();
    expect(screen.queryByText(/^Commit /)).toBeNull();
  });

  it.each([
    ["update-failed", "Updating from GitLab failed."],
    ["network-failed", "GitLab could not be reached from this instance."],
    ["branch-not-found", "The branch does not exist in GitLab."],
    ["timeout", "The update took longer than 10 minutes and was stopped."],
    ["too-large", "The repository's git data is larger than 2 GB even after cleaning up, so the update was stopped. Use a smaller repository or branch."],
    ["interrupted", "The update was stopped before it finished: Test Bench or its runner restarted, or its run was cancelled."],
    ["folder-missing", "The folder is missing on the VM. Use Try again to copy it again."],
    ["host-not-allowed", "This instance may no longer send a token to this host. Ask whoever operates the VM to add it to TB_GIT_HOSTS."],
  ])("AC8: updateReason %s reads as the warning, the reason text and the commit it used", async (reason, text) => {
    stubRun("RF3", "passed", { code: code({ updateReason: reason }) });
    renderRun("RF3");
    const warning = await screen.findByText(/Ran on older code because the update failed\./);
    expect(warning.textContent).toBe("Ran on older code because the update failed. " + text);
    expect(screen.getByText("Commit 1a2b3c4d5e6f")).toBeTruthy();
    expect(document.body.textContent).not.toContain(reason + "\n");
  });

  it("AC43: dependencies that failed to install read as a second warning with their text", async () => {
    stubRun("RF4", "passed", { code: code({ dependenciesReason: "install-failed" }) });
    renderRun("RF4");
    const warning = await screen.findByText(/Ran with dependencies that failed to install\./);
    expect(warning.textContent).toContain("Install failed.");
    expect(screen.queryByText(/older code/i)).toBeNull();
  });

  it("AC8, AC43: both warnings can show together", async () => {
    stubRun("RF5", "passed", { code: code({ updateReason: "authentication-failed", dependenciesReason: "timeout" }) });
    renderRun("RF5");
    expect(await screen.findByText(/Ran on older code because the update failed\./)).toBeTruthy();
    expect(screen.getByText(/Ran with dependencies that failed to install\./).textContent).toContain("Install took longer than 10 minutes and was stopped.");
  });

  it("TB-020 AC9, AC8: updateReason out-of-memory reads the warning with the approved text and the commit it used", async () => {
    stubRun("RF8", "passed", { code: code({ updateReason: "out-of-memory" }) });
    renderRun("RF8");
    const warning = await screen.findByText(/Ran on older code because the update failed\./);
    expect(warning.textContent).toBe("Ran on older code because the update failed. " + OUT_OF_MEMORY);
    expect(screen.getByText("Commit 1a2b3c4d5e6f")).toBeTruthy();
    expect(screen.queryByText(/failed to install/i)).toBeNull();
    expect(document.body.textContent).not.toContain("out-of-memory");
  });

  it("TB-020 AC9, AC8: dependenciesReason out-of-memory reads the second warning with the approved text, not Install failed", async () => {
    stubRun("RF9", "passed", { code: code({ dependenciesReason: "out-of-memory" }) });
    renderRun("RF9");
    const warning = await screen.findByText(/Ran with dependencies that failed to install\./);
    expect(warning.textContent).toBe("Ran with dependencies that failed to install. " + OUT_OF_MEMORY);
    expect(warning.textContent).not.toContain("Install failed.");
    expect(screen.queryByText(/older code/i)).toBeNull();
  });

  it("TB-020 AC9, AC8: both warnings together carry the text twice", async () => {
    stubRun("RF10", "passed", { code: code({ updateReason: "out-of-memory", dependenciesReason: "out-of-memory" }) });
    renderRun("RF10");
    await screen.findByText(/Ran on older code because the update failed\./);
    expect(screen.getAllByText(new RegExp("TB_JOB_MEMORY"))).toHaveLength(2);
  });

  it("TB-020 AC13: a Viewer's run (no commit key) reads the same warning text and no Commit line", async () => {
    stubRun("RF11", "passed", { code: { phase: "ready", updateReason: "out-of-memory", dependenciesReason: null } });
    renderRun("RF11");
    expect((await screen.findByText(/Ran on older code because the update failed\./)).textContent).toContain(OUT_OF_MEMORY);
    expect(screen.queryByText(/^Commit /)).toBeNull();
  });

  it("AC13: a run that ended runner-unavailable with no update warning shows only its refusal text", async () => {
    stubRun("RF6", "error", { code: code({ phase: "updating", commit: null }) }, "runner-unavailable");
    renderRun("RF6");
    await screen.findByText(/Unit/);
    expect(screen.queryByText(/Ran on older code/)).toBeNull();
  });

  it("AC70, AC71: a run without code shows no commit, no warning and none of the new texts", async () => {
    stubRun("RF7", "passed");
    renderRun("RF7");
    await screen.findByText(/Unit/);
    const text = document.body.textContent!;
    expect(text).not.toMatch(/^Commit |older code|failed to install|Updating code|Waiting for another job/);
    expect(screen.queryByText(/^Commit /)).toBeNull();
  });
});
