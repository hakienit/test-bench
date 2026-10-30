import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { ProjectPage } from "./project";

// TB-004 Q1: the Repositories tab after the ticket: "Update now", the updating state, the update wording of failed
// states, the branch field. Criterion numbers are the ticket's. Texts are those of the plan, section 2.6.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const COMMIT = "1a2b3c4d5e6f";
const USERNAME = "gitlab+deploy-token-canary-4471";
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const user = (extra: Record<string, unknown> = {}) => ({
  id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null, ...extra,
});
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const git = (extra: Record<string, unknown> = {}) => ({
  state: "up-to-date", reason: null, ready: true, updatedAt: minutesAgo(120), dependencies: "installed", dependenciesReason: null,
  url: "https://gitlab.example.com/g/web.git", branch: null, checkedOutBranch: "main", commit: COMMIT, adopted: false, output: [], ...extra,
});
const repo = (extra: Record<string, unknown> = {}) => ({
  id: "r1", projectId: P, name: "web", location: "/data/repos/web", defaultBranch: "main", protectedBranches: [], presence: "on-vm", git: git(), ...extra,
});
const failedUpdate = (reason: string, extra: Record<string, unknown> = {}) => git({ state: "failed", reason, output: ["fatal: could not read from remote"], ...extra });
const VIEWER = { state: "failed", reason: "update-failed", ready: true, updatedAt: minutesAgo(120), dependencies: "installed", dependenciesReason: null };

const LEAD = ["runs.start", "settings.manage"];

function stubServer(repositories: unknown[], permissions = LEAD, account = user(), states: unknown[] = [], respond?: (key: string) => unknown) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      const key = (init?.method ?? "GET") + " " + path;
      calls.push(key + (init?.body ? " " + init.body : ""));
      if (path === "/me") return reply(200, { mode: "hosted", user: account, projects: { [P]: permissions }, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/projects/" + P) return reply(200, PROJECT);
      if (path === `/projects/${P}/repositories`) return reply(200, repositories);
      if (path === `/projects/${P}/repository-states`) return reply(200, states);
      const custom = respond?.(key);
      if (custom !== undefined) return custom;
      if (init?.method === "POST" || init?.method === "PUT") return reply(200, repo());
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      return reply(200, []);
    }),
  );
  return calls;
}

function AfterMe({ children }: { children: ReactNode }) {
  return useMe().me ? <>{children}</> : null;
}

async function renderTab() {
  location.hash = `#/projects/${P}?tab=repositories`;
  render(
    <MeProvider>
      <AfterMe>
        <ProjectProvider>
          <ProjectPage projectId={P} />
        </ProjectProvider>
      </AfterMe>
    </MeProvider>,
  );
  await screen.findByRole("tab", { name: "Repositories" });
}

const row = async (name = "web") => within(await screen.findByRole("row", { name: new RegExp(name) }));
const lastBody = (calls: string[], prefix: string) => JSON.parse(calls.filter((call) => call.startsWith(prefix)).at(-1)!.slice(prefix.length + 1));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  location.hash = "";
});

describe("Update now (AC23 to AC25, AC65, AC67)", () => {
  it("AC65: an up-to-date repository shows the age as text and an Update now button named after the repository; pressing it asks for an update", async () => {
    const calls = stubServer([repo({ git: git({ updatedAt: minutesAgo(5) }) })]);
    await renderTab();
    const r = await row();
    expect(r.getByText(`main at ${COMMIT}, updated 5 minutes ago`)).toBeTruthy();
    await userEvent.click(r.getByRole("button", { name: "Update now web" }));
    expect(calls).toContain("POST /repositories/r1/git/jobs " + JSON.stringify({ kind: "update" }));
  });

  it("AC65: a Lead, a Member with runs.start only and a role with settings.manage only may update; an account with neither sees no button", async () => {
    for (const [permissions, shown] of [[LEAD, true], [["runs.start"], true], [["settings.manage"], true], [["cases.write"], false], [[], false]] as const) {
      cleanup();
      stubServer([repo()], [...permissions]);
      await renderTab();
      const r = await row();
      expect(r.queryByRole("button", { name: "Update now web" }) !== null, permissions.join(",") || "no permission").toBe(shown);
    }
  });

  it("AC25, AC67, AC12: a failed update on a repository with code offers Update now and not Try again; Try again is for no code or a missing folder", async () => {
    stubServer([
      repo({ id: "r1", name: "web", git: failedUpdate("network-failed") }),
      repo({ id: "r2", name: "api", git: git({ state: "failed", reason: "clone-failed", ready: false, commit: null, checkedOutBranch: null, updatedAt: null, dependencies: "none" }) }),
      repo({ id: "r3", name: "docs", presence: "missing", git: failedUpdate("folder-missing") }),
    ]);
    await renderTab();
    const web = await row("web");
    expect(web.getByRole("button", { name: "Update now web" })).toBeTruthy();
    expect(web.queryByRole("button", { name: /Try again/ })).toBeNull();
    const api = await row("api");
    expect(api.getByRole("button", { name: "Try again api" })).toBeTruthy();
    expect(api.queryByRole("button", { name: /Update now/ })).toBeNull();
    const docs = await row("docs");
    expect(docs.getByRole("button", { name: "Try again docs" })).toBeTruthy();
    expect(docs.queryByRole("button", { name: /Update now/ })).toBeNull();
  });

  it("AC24: an adopted folder offers Update now", async () => {
    stubServer([repo({ git: git({ state: "adopted", adopted: true, commit: null, checkedOutBranch: null, updatedAt: null, dependencies: "none" }) })]);
    await renderTab();
    const r = await row();
    expect(r.getByText("Existing folder adopted; its code may be older than GitLab")).toBeTruthy();
    expect(r.getByRole("button", { name: "Update now web" })).toBeTruthy();
  });

  it("AC65: Update now is hidden when the folder is missing on the VM", async () => {
    stubServer([repo({ presence: "missing" })]);
    await renderTab();
    expect((await row()).queryByRole("button", { name: /Update now/ })).toBeNull();
  });

  it("AC27: the server's busy answer reads as text", async () => {
    stubServer([repo()], LEAD, user(), [], (key) => (key === "POST /repositories/r1/git/jobs" ? reply(409, { error: "repository-busy" }) : undefined));
    await renderTab();
    await userEvent.click((await row()).getByRole("button", { name: "Update now web" }));
    expect((await screen.findByRole("alert")).textContent).toBe("A job for this repository is already running or waiting.");
  });
});

describe("the updating state (AC23, AC27, AC65)", () => {
  it("AC23: updating reads Updating from GitLab with the previous commit shown; no action can be pressed", async () => {
    stubServer([repo({ git: git({ state: "updating" }) })]);
    await renderTab();
    const r = await row();
    expect(r.getByText("Updating from GitLab")).toBeTruthy();
    for (const name of ["Update now web", "Change web", "Disconnect web"]) expect(r.getByRole("button", { name }).hasAttribute("disabled"), name).toBe(true);
  });

  it.each([
    [{ state: "waiting" }, "Waiting for another job"],
    [{ state: "updating" }, "Updating from GitLab"],
    [{ state: "cloning", ready: false }, "Copying from GitLab"],
    [{ dependencies: "waiting" }, "Waiting for another job"],
    [{ dependencies: "installing" }, "Installing"],
  ])("AC27, AC65: %j disables Update now (the row reads %s)", async (extra, text) => {
    stubServer([repo({ git: git(extra) })]);
    await renderTab();
    const r = await row();
    expect(r.getAllByText(text).length).toBeGreaterThan(0);
    const button = r.queryByRole("button", { name: "Update now web" });
    if (button) expect(button.hasAttribute("disabled")).toBe(true);
  });

  it("AC44: a waiting update says Waiting for another job and keeps Update now disabled", async () => {
    stubServer([repo({ git: git({ state: "waiting" }) })]);
    await renderTab();
    const r = await row();
    expect(r.getByText("Waiting for another job")).toBeTruthy();
    expect(r.getByRole("button", { name: "Update now web" }).hasAttribute("disabled")).toBe(true);
  });

  it("AC65: polling goes on while an update runs and keeps keyboard focus; it stops when nothing is busy", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const reads = (calls: string[]) => calls.filter((call) => call === `GET /projects/${P}/repositories`).length;
    const calls = stubServer([repo({ git: git({ state: "updating" }) })]);
    await renderTab();
    const add = await screen.findByRole("button", { name: "Add repository" });
    add.focus();
    const before = reads(calls);
    await act(async () => void (await vi.advanceTimersByTimeAsync(5100)));
    expect(reads(calls)).toBeGreaterThan(before);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add repository" }));
    cleanup();
    vi.unstubAllGlobals();
    const idle = stubServer([repo()]);
    await renderTab();
    await screen.findByRole("row", { name: /web/ });
    const settled = reads(idle);
    await act(async () => void (await vi.advanceTimersByTimeAsync(16_000)));
    expect(reads(idle)).toBe(settled);
  });

  it("AC65: an external account sees Updating from GitLab as text and still no button", async () => {
    stubServer([], [], user({ kind: "external", expiresAt: "2099-01-01" }), [{ presence: "on-vm", state: "updating", reason: null, dependencies: "installed", dependenciesReason: null }]);
    await renderTab();
    expect((await row("Repository 1")).getByText("Updating from GitLab")).toBeTruthy();
    expect(screen.queryAllByRole("button", { name: /Update|Try again|Connect|Change/ })).toHaveLength(0);
  });
});

describe("a failed update says what it was and where the code stands (AC12, AC30 to AC33, AC69)", () => {
  it.each([
    ["update-failed", "Updating from GitLab failed."],
    ["timeout", "The update took longer than 10 minutes and was stopped."],
    ["too-large", "The repository's git data is larger than 2 GB even after cleaning up, so the update was stopped. Use a smaller repository or branch."],
    ["interrupted", "The update was stopped before it finished: Test Bench or its runner restarted, or its run was cancelled."],
    ["host-not-allowed", "This instance may no longer send a token to this host. Ask whoever operates the VM to add it to TB_GIT_HOSTS."],
  ])("AC69: %s reads in update wording for a repository with code", async (reason, text) => {
    stubServer([repo({ git: failedUpdate(reason) })]);
    await renderTab();
    const r = await row();
    expect(r.getByText("Failed")).toBeTruthy();
    expect(r.getByText(new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))).toBeTruthy();
    expect(r.queryByText(reason)).toBeNull();
    expect(r.queryByText(/Copying took|during the job/)).toBeNull();
  });

  it("AC21: a missing folder reads as TB-004's text and offers Try again", async () => {
    stubServer([repo({ presence: "missing", git: failedUpdate("folder-missing") })]);
    await renderTab();
    const r = await row();
    expect(r.getByText(/The folder is missing on the VM\. Use Try again to copy it again\./)).toBeTruthy();
    expect(r.getByRole("button", { name: "Try again web" })).toBeTruthy();
  });

  it("AC12: members read Still on <branch> at <commit>, updated <age>; the Failed state stays with the old commit", async () => {
    stubServer([repo({ git: failedUpdate("network-failed", { updatedAt: minutesAgo(120) }) })]);
    await renderTab();
    const r = await row();
    expect(r.getByText(/Still on main at 1a2b3c4d5e6f, updated 2 hours ago\./)).toBeTruthy();
    expect(r.getByText(/GitLab could not be reached from this instance\./)).toBeTruthy();
  });

  it("AC12, AC64: a Viewer reads Still on the code updated <age>, no commit, no branch, no output, no button", async () => {
    stubServer([repo({ git: VIEWER })], []);
    await renderTab();
    const r = await row();
    expect(r.getByText(/Still on the code updated 2 hours ago\./)).toBeTruthy();
    expect(r.getByText(/Updating from GitLab failed\./)).toBeTruthy();
    expect(r.queryByText(/Output/)).toBeNull();
    expect(r.queryByText(new RegExp(COMMIT))).toBeNull();
    expect(r.queryAllByRole("button")).toHaveLength(0);
    expect(document.body.textContent).not.toContain("gitlab.example.com");
  });

  it("AC12: members open the output of a failed update; it is the stored, redacted text", async () => {
    stubServer([repo({ git: failedUpdate("authentication-failed", { output: ["fatal: Authentication failed for 'https://gitlab.example.com/g/web.git/'"] }) })]);
    await renderTab();
    const r = await row();
    await userEvent.click(r.getByText("Output (last 50 lines)"));
    expect(r.getByRole("region", { name: "Output" }).textContent).toBe("fatal: Authentication failed for 'https://gitlab.example.com/g/web.git/'");
  });

  it("TB-018 AC8, AC10: a healthy up-to-date row shows the cleanup line under Output, with no failure or warning wording", async () => {
    const line = "Cleaned up git data: 1.4 GB to 610 MB";
    stubServer([repo({ git: git({ output: [line] }) })]);
    await renderTab();
    const r = await row();
    expect(r.getByText("Up to date")).toBeTruthy();
    await userEvent.click(r.getByText("Output (last 50 lines)"));
    expect(r.getByRole("region", { name: "Output" }).textContent).toBe(line);
    expect(r.queryByText(/Failed|older code|larger than 2 GB/)).toBeNull();
  });

  it("TB-018 AC9: a Viewer's up-to-date row has no Output and no cleanup text", async () => {
    stubServer([repo({ git: { state: "up-to-date", reason: null, ready: true, updatedAt: minutesAgo(5), dependencies: "installed", dependenciesReason: null } })], []);
    await renderTab();
    const r = await row();
    expect(r.queryByText(/Output/)).toBeNull();
    expect(document.body.textContent).not.toMatch(/Cleaned up/);
  });

  it("AC30: a refused token on an update says the token or its user name may be wrong, and never shows a user name", async () => {
    stubServer([repo({ git: { ...failedUpdate("authentication-failed"), tokenUsername: USERNAME } })]);
    await renderTab();
    const text = (await row()).getByText(/GitLab refused/).textContent!;
    expect(text).toMatch(/token user name/i);
    expect(text).toMatch(/wrong, expired or revoked/);
    expect(document.body.innerHTML).not.toContain(USERNAME);
  });

  it("AC69: a repository that is not ready keeps TB-003's copy wording (the update wording is for code that is on the VM)", async () => {
    for (const [reason, pattern] of [["timeout", /Copying took longer than 10 minutes and was stopped/], ["too-large", /larger than 2 GB and was not copied/], ["interrupted", /restarted during the job\. Try again\./]] as const) {
      cleanup();
      stubServer([repo({ git: git({ state: "failed", reason, ready: false, commit: null, checkedOutBranch: null, updatedAt: null, dependencies: "none" }) })]);
      await renderTab();
      expect((await row()).getByText(pattern), reason).toBeTruthy();
    }
  });

  it("AC66: an external account's failed code keeps the short state text, no update wording or commit", async () => {
    stubServer([], [], user({ kind: "external", expiresAt: "2099-01-01" }), [{ presence: "on-vm", state: "failed", reason: "interrupted", dependencies: "installed", dependenciesReason: null }]);
    await renderTab();
    const r = await row("Repository 1");
    expect(r.getByText("Failed")).toBeTruthy();
    expect(r.queryByText(/Still on/)).toBeNull();
  });
});

// TB-020 AC9, AC13: the reason `out-of-memory` reads the same approved text for a copy, an update and an install.
const OUT_OF_MEMORY = "The job ran out of memory and was stopped. Ask whoever operates the VM to raise TB_JOB_MEMORY, or use a smaller repository or branch.";

describe("out-of-memory (TB-020 AC9, AC13)", () => {
  it("AC9: a copy killed for memory (no code yet) reads the approved text, not the generic copy failure, and offers Try again", async () => {
    stubServer([repo({ git: git({ state: "failed", reason: "out-of-memory", ready: false, commit: null, checkedOutBranch: null, updatedAt: null, dependencies: "none" }) })]);
    await renderTab();
    const r = await row();
    expect(r.getByText("Failed")).toBeTruthy();
    expect(r.getByText(OUT_OF_MEMORY)).toBeTruthy();
    expect(r.queryByText(/Copying from GitLab failed/)).toBeNull();
    expect(r.queryByText(/Still on/)).toBeNull();
    expect(r.getByRole("button", { name: "Try again web" })).toBeTruthy();
  });

  it("AC9: an update killed for memory (code on the VM) reads the approved text, then where the code stands, and offers Update now", async () => {
    stubServer([repo({ git: failedUpdate("out-of-memory") })]);
    await renderTab();
    const r = await row();
    expect(r.getByText(new RegExp(OUT_OF_MEMORY.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + " Still on main at " + COMMIT + ", updated 2 hours ago\\."))).toBeTruthy();
    expect(r.queryByText(/Updating from GitLab failed/)).toBeNull();
    expect(r.queryByText("out-of-memory")).toBeNull();
    expect(r.getByRole("button", { name: "Update now web" })).toBeTruthy();
  });

  it("AC9: dependencies killed for memory read Failed with the approved text, not Install failed; the code stays Up to date", async () => {
    stubServer([repo({ git: git({ dependencies: "failed", dependenciesReason: "out-of-memory", output: ["npm ERR! Killed"] }) })]);
    await renderTab();
    const r = await row();
    expect(r.getByText("Up to date")).toBeTruthy();
    expect(r.getByText(OUT_OF_MEMORY)).toBeTruthy();
    expect(r.queryByText("Install failed.")).toBeNull();
    expect(r.queryByText("out-of-memory")).toBeNull();
  });

  it("AC9: the text names TB_JOB_MEMORY and shows no raw reason code, for each of the three places at once", async () => {
    stubServer([
      repo({ id: "r1", name: "web", git: failedUpdate("out-of-memory") }),
      repo({ id: "r2", name: "api", git: git({ state: "failed", reason: "out-of-memory", ready: false, commit: null, checkedOutBranch: null, updatedAt: null, dependencies: "none" }) }),
      repo({ id: "r3", name: "docs", git: git({ dependencies: "failed", dependenciesReason: "out-of-memory" }) }),
    ]);
    await renderTab();
    for (const name of ["web", "api", "docs"]) expect((await row(name)).getByText(new RegExp("TB_JOB_MEMORY")), name).toBeTruthy();
    expect(document.body.textContent).not.toContain("out-of-memory");
  });

  it("AC13: a Viewer reads the same text for a killed update, with age only: no commit, branch, output or button", async () => {
    stubServer([repo({ git: { ...VIEWER, reason: "out-of-memory" } })], []);
    await renderTab();
    const r = await row();
    expect(r.getByText(new RegExp(OUT_OF_MEMORY.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + " Still on the code updated 2 hours ago\\."))).toBeTruthy();
    expect(r.queryByText(/Output/)).toBeNull();
    expect(r.queryByText(new RegExp(COMMIT))).toBeNull();
    expect(r.queryAllByRole("button")).toHaveLength(0);
    expect(document.body.textContent).not.toContain("gitlab.example.com");
  });

  it("AC13: an external account reads the same reason text it reads for any other failed job (here as for timeout), and nothing more: no Still on, no output, no commit, no button", async () => {
    const states = (reason: string) => [{ presence: "on-vm", state: "failed", reason, dependencies: "installed", dependenciesReason: null }];
    stubServer([], [], user({ kind: "external", expiresAt: "2099-01-01" }), states("timeout"));
    await renderTab();
    const other = (await row("Repository 1")).getByText("Failed").closest("tr")!.textContent!;
    cleanup();
    vi.unstubAllGlobals();
    stubServer([], [], user({ kind: "external", expiresAt: "2099-01-01" }), states("out-of-memory"));
    await renderTab();
    const r = await row("Repository 1");
    const text = r.getByText("Failed").closest("tr")!.textContent!;
    expect(text).toContain(OUT_OF_MEMORY);
    // Same shape as for another reason: only the reason text differs.
    expect(text.replace(OUT_OF_MEMORY, "")).toBe(other.replace("Copying took longer than 10 minutes and was stopped.", ""));
    expect(r.queryByText(/Still on|Output/)).toBeNull();
    expect(document.body.textContent).not.toMatch(/Commit|1a2b3c4d5e6f|gitlab\.example\.com/);
    expect(screen.queryAllByRole("button", { name: /Update|Try again|Connect|Change/ })).toHaveLength(0);
  });
});

describe("the branch field (AC35, AC68)", () => {
  const open = async (calls: string[]) => {
    await userEvent.click((await row()).getByRole("button", { name: "Change web" }));
    return await screen.findByRole("dialog", { name: "Change GitLab connection of web" });
  };

  it("AC68: the hint 'Changes only together with a new address' is gone and the field says that saving another branch updates the code", async () => {
    stubServer([repo({ git: git({ branch: "main" }) })]);
    await renderTab();
    const dialog = await open([]);
    expect(dialog.textContent).toContain("Leave empty to use the repository's default branch. Saving another branch updates the code to it.");
    expect(dialog.textContent).not.toContain("Changes only together with a new address");
    expect((within(dialog).getByLabelText("Branch") as HTMLInputElement).value).toBe("main");
  });

  it("AC35: saving another branch alone sends the branch alone", async () => {
    const calls = stubServer([repo({ git: git({ branch: "main" }) })]);
    await renderTab();
    const dialog = await open(calls);
    const field = within(dialog).getByLabelText("Branch");
    await userEvent.clear(field);
    await userEvent.type(field, "staging");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(lastBody(calls, "PUT /repositories/r1/git")).toEqual({ branch: "staging" });
  });

  it("AC36: emptying a named branch sends an empty branch alone", async () => {
    const calls = stubServer([repo({ git: git({ branch: "main" }) })]);
    await renderTab();
    const dialog = await open(calls);
    await userEvent.clear(within(dialog).getByLabelText("Branch"));
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(lastBody(calls, "PUT /repositories/r1/git")).toEqual({ branch: "" });
  });

  it("AC38: the server's invalid-branch answer reads as text in the dialog", async () => {
    stubServer([repo({ git: git({ branch: "main" }) })], LEAD, user(), [], (key) => (key === "PUT /repositories/r1/git" ? reply(400, { error: "invalid-branch", field: "branch" }) : undefined));
    await renderTab();
    const dialog = await open([]);
    const field = within(dialog).getByLabelText("Branch");
    await userEvent.clear(field);
    await userEvent.type(field, "bad name");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByText("Not a valid branch name.")).toBeTruthy();
  });

  it("AC68: nothing is sent when nothing changed", async () => {
    const calls = stubServer([repo({ git: git({ branch: "main" }) })]);
    await renderTab();
    const dialog = await open(calls);
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(lastBody(calls, "PUT /repositories/r1/git")).toEqual({});
  });
});

describe("local mode (AC71)", () => {
  it("AC71: local mode has no Code column, no Update now and no call to the repository routes", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = url.replace("/api/v1", "");
        calls.push((init?.method ?? "GET") + " " + path);
        if (path === "/me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
        if (path === "/projects") return reply(200, [PROJECT]);
        if (path === "/projects/" + P) return reply(200, PROJECT);
        if (path === `/projects/${P}/repositories`) return reply(200, [{ id: "r1", projectId: P, name: "web", location: "/home/me/web", defaultBranch: "main", protectedBranches: [] }]);
        return reply(200, []);
      }),
    );
    await renderTab();
    expect(await screen.findByText("Protected branches")).toBeTruthy();
    expect(screen.queryByText("Code")).toBeNull();
    expect(screen.queryByRole("button", { name: /Update now/ })).toBeNull();
    expect(calls.some((call) => call.includes("/git") || call.includes("repository-states"))).toBe(false);
  });
});
