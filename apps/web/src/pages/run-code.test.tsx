import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { CodeNotes } from "../run-ui";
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
      const body = path.endsWith("/runs/" + id) ? run : path.endsWith("/events") ? [] : path.endsWith("/load") ? { scenarios: [] } : path.includes("/results") ? { items: [], total: 0 } : path.endsWith("/environments") ? [] : path.endsWith("/compare") ? { previousRunId: null, newFailures: [], firstTimeFailures: [], stillFailing: [], recovered: [] } : {};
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
  // TB-095 AC38: locally the install phase has no update behind it (a setup of the repository), so the text no longer says "after the update";
  // the hosted text stays (tb095-run.test.tsx).
  it.each([
    ["updating", "Updating code", "Updating code from GitLab."],
    ["installing", "Installing dependencies", "Installing dependencies."],
  ])("AC49, AC6: phase %s shows the badge %s and the panel text", async (phase, badge, panel) => {
    stubRun("RR1", "running", { code: code({ phase, commit: null }) });
    renderRun("RR1");
    expect(await screen.findByText(badge)).toBeTruthy();
    expect(screen.getByText(panel)).toBeTruthy();
    expect(screen.queryByText(/^Running/)).toBeNull();
  });

  it("AC49: once the suite started (phase ready) the usual running badge shows and no update text", async () => {
    stubRun("RR2", "running", { code: code(), progress: { completed: 1, total: 4, currentCaseId: null, passed: 1, failed: 0, flaky: 0 }, total: 4 });
    renderRun("RR2");
    expect(await screen.findByText(/^Running/)).toBeTruthy();
    expect(screen.queryByText(/Updating code/)).toBeNull();
    expect(screen.queryByText(/Installing dependencies\./)).toBeNull();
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

// TB-043 Q2: the run page and the run lists for a local run on a cloned repository (`code.local`). Criteria 8-11.
// A hosted `code` (no `local`) reads exactly as before: the tests above.

const HOST = "gitlab.example.com";
const local = (extra: Record<string, unknown> = {}, where: Record<string, unknown> = {}) =>
  code({ local: { host: HOST, branch: "main", defaultBranch: "main", ...where }, ...extra });
const TEXTS = {
  "local-changes": "The folder has changes that are not committed. Commit or stash them in a terminal; Test Bench updates the folder at the next start or run.",
  "other-branch": (branch: string) => `The folder is on ${branch}, not on main. Switch back to main in a terminal to get updates.`,
  "not-fast-forward": "The folder has commits that are not on main in GitLab, so it cannot be fast-forwarded. Push or rebase them in a terminal.",
  "folder-missing": "The folder is gone. Delete this repository in Test Bench and clone it again.",
  "update-failed": "Updating failed. Run git pull --ff-only in the folder in a terminal to see git's message.",
};

describe("TB-043 AC8: a local run after a skipped update", () => {
  it.each([
    ["local-changes", "main", TEXTS["local-changes"]],
    ["other-branch", "feature", TEXTS["other-branch"]("feature")],
    ["not-fast-forward", "main", TEXTS["not-fast-forward"]],
  ])("%s: the warning names the branch and commit it used, says skipped, and gives the reason text", async (reason, branch, text) => {
    stubRun("RL1", "passed", { code: local({ updateReason: reason }, { branch }) });
    renderRun("RL1");
    const warning = await screen.findByText(/because the update was skipped\./);
    expect(warning.textContent).toBe(`Ran on ${branch} at 1a2b3c4d5e6f because the update was skipped. ${text}`);
    expect(warning.getAttribute("role")).toBe("status");
    expect(document.body.textContent).not.toMatch(/older code/i);
  });

  it("a detached HEAD reads as a detached commit", async () => {
    stubRun("RL2", "passed", { code: local({ updateReason: "other-branch" }, { branch: null }) });
    renderRun("RL2");
    const warning = await screen.findByText(/because the update was skipped\./);
    expect(warning.textContent).toBe("Ran on a detached commit at 1a2b3c4d5e6f because the update was skipped. The folder is on a detached commit, not on main. Switch back to main in a terminal to get updates.");
  });
});

describe("TB-043 AC9, AC10, AC11: a local run after a failed update", () => {
  it.each([
    ["network-failed", [/could not be reached/], HOST],
    ["ssh-key-missing", [/ssh-add/], HOST],
    ["host-key-unknown", [/fingerprint/], HOST],
    ["host-key-changed", [/Do not continue/], HOST],
    ["git-not-found", [/Git is not installed/], ""],
    ["ssh-not-found", [/SSH is not installed/], ""],
    ["update-failed", [/Updating failed/], ""],
    ["timeout", [/Updating took too long/], HOST],
  ] as const)("%s: the warning says failed, names branch and commit, and gives the reason text", async (reason, patterns, host) => {
    stubRun("RL3", "passed", { code: local({ updateReason: reason }) });
    renderRun("RL3");
    const warning = await screen.findByText(/because the update failed\./);
    expect(warning.textContent!.startsWith("Ran on main at 1a2b3c4d5e6f because the update failed. ")).toBe(true);
    for (const pattern of patterns) expect(warning.textContent).toMatch(pattern);
    if (host) expect(warning.textContent).toContain(host);
    expect(warning.getAttribute("role")).toBe("status");
    expect(document.body.textContent).not.toMatch(/older code/i);
  });

  it("folder-missing says the folder is gone", async () => {
    stubRun("RL4", "error", { code: local({ updateReason: "folder-missing" }) }, "working-dir-missing");
    renderRun("RL4");
    expect((await screen.findByText(/because the update failed\./)).textContent).toBe(`Ran on main at 1a2b3c4d5e6f because the update failed. ${TEXTS["folder-missing"]}`);
  });

  it("with no branch and no commit the run is said to have used the code in the folder", async () => {
    stubRun("RL5", "passed", { code: local({ updateReason: "update-failed", commit: null }, { branch: null }) });
    renderRun("RL5");
    expect((await screen.findByText(/because the update failed\./)).textContent).toBe(`Ran on the code in the folder because the update failed. ${TEXTS["update-failed"]}`);
  });

  it("with a branch but no commit the text drops ' at <commit>'", async () => {
    stubRun("RL6", "passed", { code: local({ updateReason: "update-failed", commit: null }) });
    renderRun("RL6");
    expect((await screen.findByText(/because the update failed\./)).textContent).toBe(`Ran on main because the update failed. ${TEXTS["update-failed"]}`);
  });
});

describe("TB-043: a local run with no update reason, and a hosted run", () => {
  it("an update that went through shows no warning of either kind", async () => {
    stubRun("RL7", "passed", { code: local() });
    renderRun("RL7");
    await screen.findByText(/Unit/);
    expect(document.body.textContent).not.toMatch(/Ran on|skipped|older code|terminal/);
  });

  it("a hosted code (no local) still reads Ran on older code and never the local wording", async () => {
    stubRun("RL8", "passed", { code: code({ updateReason: "network-failed" }) });
    renderRun("RL8");
    expect((await screen.findByText(/Ran on older code because the update failed\./)).textContent).toBe("Ran on older code because the update failed. GitLab could not be reached from this instance.");
    expect(document.body.textContent).not.toMatch(/the code in the folder|detached commit|Ran on main/);
  });
});

describe("TB-043 AC8: the run lists", () => {
  const notes = (value: Record<string, unknown>) => {
    const { container } = render(<CodeNotes code={value as never} />);
    return container.textContent;
  };

  it.each(["local-changes", "other-branch", "not-fast-forward"])("a local run after a skipped update (%s) reads: Update skipped; ran on the code in the folder", (reason) => {
    expect(notes(local({ updateReason: reason }))).toBe("Update skipped; ran on the code in the folder");
  });

  it.each(["network-failed", "ssh-key-missing", "git-not-found", "folder-missing", "update-failed"])("a local run after a failed update (%s) reads: Update failed; ran on the code in the folder", (reason) => {
    expect(notes(local({ updateReason: reason }))).toBe("Update failed; ran on the code in the folder");
  });

  it("a hosted run keeps its line, and a run without a reason has none", () => {
    expect(notes(code({ updateReason: "network-failed" }))).toBe("Ran on older code because the update failed");
    cleanup();
    expect(notes(local())).toBe("");
  });
});
