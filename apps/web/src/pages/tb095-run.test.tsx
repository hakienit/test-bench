import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { RunPage } from "./run";

// TB-095 criteria 34 to 38: the run page of a local run that ended tool-not-installed names the repository's setup state and the next
// action (read from `run.repositorySetup`), and the install phase text no longer says "after the update" when no update ran.
// The texts are the plan's table (private/specs/TB-095-plan.md, task T2), verbatim.

const HOSTED_ME = {
  mode: "hosted",
  user: { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null },
  projects: { P1: [] },
  permissions: [],
};
const comparison = { previousRunId: null, newFailures: [], stillFailing: [], recovered: [], firstTimeFailures: [], groups: [] };
const setupView = (extra: Record<string, unknown> = {}) => ({
  state: "failed", reason: "install-failed", detail: null, scripts: null, warning: null, progress: null, output: [], automatic: true, updatedAt: "2026-10-01T09:00:00Z", ...extra,
});

function stubRun(id: string, run: Record<string, unknown>, hosted = false) {
  const body = {
    id, projectId: "P1", suiteId: null, label: "Unit", target: "default", environmentId: null, status: "error", errorCode: null, rerunOf: null,
    caseFilter: null, source: "native", createdAt: "2026-10-01T09:00:00Z", startedAt: "2026-10-01T09:00:00Z", finishedAt: "2026-10-01T09:00:02Z",
    total: 0, passed: 0, failed: 0, skipped: 0, flaky: 0, durationMs: 0, ...run,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = new URL(url, "http://localhost").pathname;
      if (hosted && path.endsWith("/me")) return new Response(JSON.stringify(HOSTED_ME), { status: 200, headers: { "Content-Type": "application/json" } });
      const answer = path.endsWith("/runs/" + id) ? body : path.endsWith("/events") || path.endsWith("/environments") ? [] : path.endsWith("/compare") ? comparison : path.endsWith("/load") ? { scenarios: [] } : path.includes("/results") ? { items: [], total: 0 } : {};
      return new Response(JSON.stringify(answer), { status: 200, headers: { "Content-Type": "application/json" } });
    }),
  );
}

function renderRun(id: string) {
  render(
    <MeProvider>
      <RunPage runId={id} />
    </MeProvider>,
  );
}

/** The run's alert text once it equals `expected`; the first paint is local whatever the instance is, so wait for it. */
async function alertIs(expected: string) {
  await screen.findByRole("alert");
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(expected));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const NOT_INSTALLED = "The test tool is not installed: ";
const TAIL = " See the Repositories tab.";

describe("TB-095 the run page after tool-not-installed", () => {
  it.each([
    ["install-failed", null, "The dependency install failed. Read the last lines below, fix the cause, then press Set up again."],
    ["timeout", null, "The install did not finish within 10 minutes and was stopped. Press Set up again."],
    ["interrupted", null, "Test Bench stopped during the setup. Press Set up again."],
    ["folder-missing", null, "The repository folder is missing."],
    ["package-manager-not-found", "pnpm", "pnpm was not found on this computer. Install pnpm (or enable corepack), then press Set up."],
    ["package-manager-not-found", "npm", "npm was not found on this computer. Install Node.js, then press Set up."],
    ["setup-failed", null, "The setup failed. Press Set up again."],
    ["a-reason-from-a-newer-version", null, "The setup failed. Press Set up again."],
  ])("TB-095 AC34: setup failed (%s %s): the text holds the setup's reason text and names the Repositories tab", async (reason, detail, sentence) => {
    stubRun("RF", { errorCode: "tool-not-installed", repositorySetup: setupView({ state: "failed", reason, detail }) });
    renderRun("RF");
    await alertIs(NOT_INSTALLED + sentence + TAIL);
    expect(screen.getByRole("alert").textContent).not.toContain(reason);
  });

  it("TB-095 AC34: a cancelled setup reads its sentence too", async () => {
    stubRun("RC", { errorCode: "tool-not-installed", repositorySetup: setupView({ state: "cancelled", reason: null }) });
    renderRun("RC");
    await alertIs(NOT_INSTALLED + "Setup cancelled. node_modules may be incomplete; press Set up again." + TAIL);
  });

  it.each([
    [null, "no repositorySetup on the run"],
    [setupView({ state: "none", reason: null, automatic: false }), "setup none (a clone from before, a typed folder or the switch off)"],
    [setupView({ state: "none", reason: null, automatic: true }), "setup none, automatic"],
  ])("TB-095 AC35: %#: %s: the text says the repository is not set up and to press Set up on the Repositories tab", async (repositorySetup, _label) => {
    stubRun("RN", { errorCode: "tool-not-installed", repositorySetup });
    renderRun("RN");
    await alertIs("The repository is not set up. Press Set up on the project's Repositories tab.");
    expect(screen.getByRole("alert").textContent).not.toContain("Run its package install first");
  });

  it("TB-095 AC35: a run answer from before this ticket (the key missing) reads the same", async () => {
    stubRun("RM", { errorCode: "tool-not-installed" });
    renderRun("RM");
    await alertIs("The repository is not set up. Press Set up on the project's Repositories tab.");
  });

  it.each([
    [setupView({ state: "manual", reason: "no-lockfile" }), "No pnpm-lock.yaml or package-lock.json: install the dependencies in a terminal, then press Set up again."],
    [setupView({ state: "manual", reason: "unsupported-lockfile", detail: "yarn.lock" }), "yarn.lock is not supported yet: install the dependencies in a terminal, then press Set up again."],
    [setupView({ state: "manual", reason: "unsupported-lockfile", detail: "bun.lockb" }), "bun.lockb is not supported yet: install the dependencies in a terminal, then press Set up again."],
  ])("TB-095 AC36: manual setup %#: the text is the lockfile sentence", async (repositorySetup, sentence) => {
    stubRun("RMan", { errorCode: "tool-not-installed", repositorySetup });
    renderRun("RMan");
    await alertIs(NOT_INSTALLED + sentence + TAIL);
    expect(screen.getByRole("alert").textContent).not.toMatch(/no-lockfile|unsupported-lockfile/);
  });

  it("TB-095 AC34: an installed setup says the tool is missing although the setup ended, and points to the Repositories tab", async () => {
    stubRun("RI", { errorCode: "tool-not-installed", repositorySetup: setupView({ state: "installed", reason: null, scripts: false }) });
    renderRun("RI");
    await alertIs("The test tool is not installed in the repository, although its setup ended. Check its dependencies on the Repositories tab.");
  });

  it("TB-095 AC37: hosted: the text is the hosted one, whatever the answer holds", async () => {
    stubRun("RH", { errorCode: "tool-not-installed", repositorySetup: setupView() }, true);
    renderRun("RH");
    const hosted = "The test tool is not installed in the repository. Check its dependencies on the project's Repositories tab.";
    await alertIs(hosted);
    // Give /me time to land: the alert must still be the hosted text once hosted is known.
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/me"))).toBe(true));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(hosted));
    expect(screen.getByRole("alert").textContent).not.toContain("Set up");
  });

  it("TB-095 AC38: a local run in phase installing with no update behind it reads Installing dependencies, not 'after the update'", async () => {
    stubRun("RP", { status: "running", finishedAt: null, code: { phase: "installing", commit: null, updateReason: null, dependenciesReason: null } });
    renderRun("RP");
    expect(await screen.findByText("Installing dependencies")).toBeTruthy();
    expect(screen.getByText("Installing dependencies.")).toBeTruthy();
    expect(screen.queryByText(/after the update/)).toBeNull();
  });

  it("TB-095 AC38: hosted keeps 'Installing dependencies after the update.'", async () => {
    stubRun("RPH", { status: "running", finishedAt: null, code: { phase: "installing", commit: null, updateReason: null, dependenciesReason: null } }, true);
    renderRun("RPH");
    expect(await screen.findByText("Installing dependencies after the update.")).toBeTruthy();
  });
});
