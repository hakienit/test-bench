import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { ProjectPage } from "./project";

// TB-003 F1: the hosted Repositories tab, its dialogs and the token user name rules (criteria 29, 39, 41, 70, 72).

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const user = (extra: Record<string, unknown> = {}) => ({
  id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null, ...extra,
});
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const MANAGE = ["runs.start", "settings.manage"];

const git = (extra: Record<string, unknown> = {}) => ({
  state: "up-to-date", reason: null, ready: true, updatedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(), dependencies: "installed", dependenciesReason: null,
  url: "https://gitlab.example.com/g/web.git", branch: null, checkedOutBranch: "main", commit: "1a2b3c4d5e6f", adopted: false, output: [], ...extra,
});
const repo = (extra: Record<string, unknown> = {}) => ({
  id: "r1", projectId: P, name: "web", location: "/data/repos/web", defaultBranch: "main", protectedBranches: [], presence: "on-vm", git: git(), ...extra,
});

interface Server {
  repositories: unknown[];
  states?: unknown[];
  /** Answer for the next write, by "METHOD path". */
  fail?: Record<string, { status: number; error: string; field?: string }>;
}

/** Hosted with the given account, or local when `account` is null. Returns every call as "METHOD path body". */
function stubServer(server: Server, account: { user: ReturnType<typeof user>; permissions: string[] } | null = { user: user(), permissions: MANAGE }) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      const key = (init?.method ?? "GET") + " " + path;
      calls.push(key + (init?.body ? " " + init.body : ""));
      if (path === "/me")
        return reply(200, account ? { mode: "hosted", user: account.user, projects: { [P]: account.permissions }, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
      if (server.fail?.[key]) return reply(server.fail[key]!.status, { error: server.fail[key]!.error, field: server.fail[key]!.field });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/projects/" + P) return reply(200, PROJECT);
      if (path === `/projects/${P}/repositories`) return reply(200, server.repositories);
      if (path === `/projects/${P}/repository-states`) return reply(200, server.states ?? []);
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

describe("Code and Dependencies columns", () => {
  it("shows state, branch, commit, age and dependencies as text, and the address under the location", async () => {
    stubServer({ repositories: [repo()] });
    await renderTab();
    const r = await row();
    expect(r.getByText("Up to date")).toBeTruthy();
    expect(r.getByText("main at 1a2b3c4d5e6f, updated 2 hours ago")).toBeTruthy();
    expect(r.getByText("Installed")).toBeTruthy();
    expect(r.getByText("https://gitlab.example.com/g/web.git")).toBeTruthy();
  });

  it.each([
    ["on-vm", "On the VM, not connected to GitLab"],
    ["missing", "Missing on the VM: connect it"],
    ["unknown", "Cannot check now"],
    ["not-runnable", "Does not run suites on this instance"],
  ])("a repository not connected to GitLab, %s, reads %s", async (presence, text) => {
    stubServer({ repositories: [repo({ presence, git: null })] });
    await renderTab();
    expect((await row()).getByText(text)).toBeTruthy();
  });

  it("a failed clone shows its reason text, never the token user name, and its output for members", async () => {
    const failed = git({ state: "failed", reason: "authentication-failed", ready: false, commit: null, checkedOutBranch: null, updatedAt: null, dependencies: "none", output: ["fatal: Authentication failed"] });
    stubServer({ repositories: [repo({ git: failed })] });
    await renderTab();
    const r = await row();
    expect(r.getByText("Failed")).toBeTruthy();
    expect(r.getByText(/GitLab refused the token user name and token/)).toBeTruthy();
    expect(r.queryByText(/User name:/)).toBeNull();
    await userEvent.click(r.getByText("Output (last 50 lines)"));
    expect(r.getByRole("region", { name: "Output" }).textContent).toBe("fatal: Authentication failed");
  });

  it("a Viewer's repository has no address, no output and no actions", async () => {
    const viewer = { state: "failed", reason: "network-failed", ready: false, updatedAt: null, dependencies: "none", dependenciesReason: null };
    stubServer({ repositories: [repo({ git: viewer })] }, { user: user(), permissions: [] });
    await renderTab();
    const r = await row();
    expect(r.getByText("GitLab could not be reached from this instance.")).toBeTruthy();
    expect(r.queryByText(/Output/)).toBeNull();
    expect(r.queryAllByRole("button")).toHaveLength(0);
  });

  it.each([
    ["timeout", "Install took longer than 10 minutes and was stopped."],
    ["install-failed", "Install failed."],
    ["interrupted", "Test Bench or its runner restarted during the job. Try again."],
  ])("failed dependencies, %s, read as text", async (reason, text) => {
    stubServer({ repositories: [repo({ git: git({ dependencies: "failed", dependenciesReason: reason }) })] });
    await renderTab();
    expect((await row()).getByText(text)).toBeTruthy();
  });
});

describe("actions", () => {
  it("offers Connect GitLab for a hand clone and runs Install again for failed dependencies", async () => {
    const calls = stubServer({ repositories: [repo({ id: "r1", git: null }), repo({ id: "r2", name: "api", git: git({ dependencies: "manual", dependenciesReason: "no-lockfile" }) })] });
    await renderTab();
    expect((await row("web")).getByRole("button", { name: "Connect GitLab" })).toBeTruthy();
    const api = await row("api");
    expect(api.getByText(/No pnpm-lock.yaml or package-lock.json/)).toBeTruthy();
    await userEvent.click(api.getByRole("button", { name: "Install again api" }));
    expect(calls).toContain("POST /repositories/r2/git/jobs " + JSON.stringify({ kind: "install" }));
  });

  it("offers Try again for a failed first clone and Install dependencies when none were installed", async () => {
    const failed = git({ state: "failed", reason: "clone-failed", ready: false, commit: null, dependencies: "none" });
    const calls = stubServer({ repositories: [repo({ git: failed }), repo({ id: "r2", name: "api", git: git({ dependencies: "none" }) })] });
    await renderTab();
    await userEvent.click((await row("web")).getByRole("button", { name: "Try again web" }));
    expect(calls).toContain("POST /repositories/r1/git/jobs " + JSON.stringify({ kind: "clone" }));
    expect((await row("api")).getByRole("button", { name: "Install dependencies api" })).toBeTruthy();
  });

  it("disables the buttons while a job runs", async () => {
    stubServer({ repositories: [repo({ git: git({ state: "cloning", ready: false, dependencies: "waiting" }) })] });
    await renderTab();
    const r = await row();
    expect(r.getByText("Copying from GitLab")).toBeTruthy();
    expect(r.getByRole("button", { name: "Change web" }).hasAttribute("disabled")).toBe(true);
    expect(r.getByRole("button", { name: "Disconnect web" }).hasAttribute("disabled")).toBe(true);
  });

  it("a member without settings.manage can install again but not change or disconnect", async () => {
    stubServer({ repositories: [repo({ git: git({ dependencies: "failed", dependenciesReason: "install-failed" }) })] }, { user: user(), permissions: ["runs.start"] });
    await renderTab();
    const r = await row();
    expect(r.getByRole("button", { name: "Install again web" })).toBeTruthy();
    expect(r.queryByRole("button", { name: "Change" })).toBeNull();
    expect(r.queryByRole("button", { name: "Disconnect" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add repository" })).toBeNull();
  });

  it("shows the server's refusal as text", async () => {
    stubServer({ repositories: [repo({ git: git({ dependencies: "failed", dependenciesReason: "install-failed" }) })], fail: { "POST /repositories/r1/git/jobs": { status: 409, error: "repository-busy" } } });
    await renderTab();
    await userEvent.click((await row()).getByRole("button", { name: "Install again web" }));
    expect((await screen.findByRole("alert")).textContent).toBe("A job for this repository is already running or waiting.");
  });

  it("disconnect asks first, then deletes the connection", async () => {
    const calls = stubServer({ repositories: [repo()] });
    await renderTab();
    await userEvent.click((await row()).getByRole("button", { name: "Disconnect web" }));
    const dialog = await screen.findByRole("dialog", { name: "Disconnect web?" });
    expect(dialog.textContent).toContain("Test Bench deletes the stored token. The code stays on the VM; suites keep running on it.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    expect(calls).toContain("DELETE /repositories/r1/git");
  });
});

describe("Add repository (hosted)", () => {
  it("offers Connect GitLab first, with every field, the placeholders and both token help lines", async () => {
    stubServer({ repositories: [] });
    await renderTab();
    await userEvent.click(await screen.findByRole("button", { name: "Add repository" }));
    const dialog = await screen.findByRole("dialog", { name: "Add repository" });
    expect(within(dialog).getByRole("radio", { name: "Connect GitLab" }).getAttribute("aria-checked") ?? "true").toBe("true");
    for (const label of ["Name", "Folder", "GitLab address", "Read-only token", "Token user name", "Branch"]) expect(within(dialog).getByLabelText(label)).toBeTruthy();
    expect(within(dialog).getByLabelText("Read-only token").getAttribute("type")).toBe("password");
    expect(within(dialog).getByLabelText("Token user name").getAttribute("placeholder")).toBe("oauth2");
    expect(within(dialog).getByLabelText("Branch").getAttribute("placeholder")).toBe("GitLab default branch");
    expect(dialog.textContent).toContain("Deploy token: in GitLab, Settings > Repository > Deploy tokens, scope read_repository; copy the token and its user name.");
    expect(dialog.textContent).toContain("Project access token: Settings > Access tokens, role Reporter, scope read_repository.");
  });

  it("sends the token user name only when filled, and empties token and user name after a failed submit", async () => {
    const calls = stubServer({ repositories: [], fail: { [`POST /projects/${P}/repositories/connect`]: { status: 400, error: "invalid-username", field: "tokenUsername" } } });
    await renderTab();
    await userEvent.click(await screen.findByRole("button", { name: "Add repository" }));
    const dialog = await screen.findByRole("dialog", { name: "Add repository" });
    await userEvent.type(within(dialog).getByLabelText("Name"), "web");
    await userEvent.type(within(dialog).getByLabelText("Folder"), "web");
    await userEvent.type(within(dialog).getByLabelText("GitLab address"), "https://gitlab.example.com/g/web.git");
    await userEvent.type(within(dialog).getByLabelText("Read-only token"), "glpat-secret");
    await userEvent.type(within(dialog).getByLabelText("Token user name"), "bad name");
    await userEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
    expect(await within(dialog).findByText(/Enter the user name GitLab showed with the deploy token/)).toBeTruthy();
    expect(lastBody(calls, `POST /projects/${P}/repositories/connect`)).toEqual({
      name: "web", folder: "web", url: "https://gitlab.example.com/g/web.git", token: "glpat-secret", tokenUsername: "bad name",
    });
    expect((within(dialog).getByLabelText("Read-only token") as HTMLInputElement).value).toBe("");
    expect((within(dialog).getByLabelText("Token user name") as HTMLInputElement).value).toBe("");
  });

  it("an empty user name and branch are not sent; success closes the dialog and reloads", async () => {
    const calls = stubServer({ repositories: [] });
    await renderTab();
    await userEvent.click(await screen.findByRole("button", { name: "Add repository" }));
    const dialog = await screen.findByRole("dialog", { name: "Add repository" });
    await userEvent.type(within(dialog).getByLabelText("Name"), "web");
    await userEvent.type(within(dialog).getByLabelText("Folder"), "web");
    await userEvent.type(within(dialog).getByLabelText("GitLab address"), "https://gitlab.example.com/g/web.git");
    await userEvent.type(within(dialog).getByLabelText("Read-only token"), "glpat-secret");
    await userEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(lastBody(calls, `POST /projects/${P}/repositories/connect`)).not.toHaveProperty("tokenUsername");
    expect(lastBody(calls, `POST /projects/${P}/repositories/connect`)).not.toHaveProperty("branch");
    expect(calls.filter((call) => call === `GET /projects/${P}/repositories`)).toHaveLength(2);
  });

  it("Already on the VM keeps today's form and says where hosted paths live", async () => {
    const calls = stubServer({ repositories: [], fail: { [`POST /projects/${P}/repositories`]: { status: 400, error: "invalid-location", field: "location" } } });
    await renderTab();
    await userEvent.click(await screen.findByRole("button", { name: "Add repository" }));
    const dialog = await screen.findByRole("dialog", { name: "Add repository" });
    await userEvent.click(within(dialog).getByRole("radio", { name: "Already on the VM" }));
    expect(dialog.textContent).toContain("/data/repos/<name> on this instance, prepared on the VM.");
    expect(within(dialog).queryByLabelText("Read-only token")).toBeNull();
    await userEvent.type(within(dialog).getByLabelText("Name"), "web");
    await userEvent.type(within(dialog).getByLabelText("Location"), "/srv/web");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add repository" }));
    expect(await within(dialog).findByText("On this instance use /data/repos/<name>.")).toBeTruthy();
    expect(lastBody(calls, `POST /projects/${P}/repositories`)).toMatchObject({ name: "web", location: "/srv/web" });
  });
});

describe("TB-021 AC16: folder-in-use on the Repositories tab", () => {
  it("AC16: 'Already on the VM': 409 folder-in-use shows the existing text and keeps what was typed", async () => {
    const calls = stubServer({ repositories: [], fail: { [`POST /projects/${P}/repositories`]: { status: 409, error: "folder-in-use" } } });
    await renderTab();
    await userEvent.click(await screen.findByRole("button", { name: "Add repository" }));
    const dialog = await screen.findByRole("dialog", { name: "Add repository" });
    await userEvent.click(within(dialog).getByRole("radio", { name: "Already on the VM" }));
    await userEvent.type(within(dialog).getByLabelText("Name"), "web-two");
    await userEvent.type(within(dialog).getByLabelText("Location"), "/data/repos/web");
    const branch = within(dialog).getByLabelText("Default branch");
    await userEvent.clear(branch);
    await userEvent.type(branch, "trunk");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add repository" }));
    expect(await within(dialog).findByText("This folder is used by another repository or holds other code. Choose another folder.")).toBeTruthy();
    expect(lastBody(calls, `POST /projects/${P}/repositories`)).toMatchObject({ name: "web-two", location: "/data/repos/web", defaultBranch: "trunk" });
    expect((within(dialog).getByLabelText("Name") as HTMLInputElement).value).toBe("web-two");
    expect((within(dialog).getByLabelText("Location") as HTMLInputElement).value).toBe("/data/repos/web");
    expect((within(dialog).getByLabelText("Default branch") as HTMLInputElement).value).toBe("trunk");
    expect(screen.getByRole("dialog", { name: "Add repository" })).toBeTruthy();
  });
});

describe("Change and Connect an existing row", () => {
  it("Change prefills the address, never a user name, and sends the new token with its user name only", async () => {
    const calls = stubServer({ repositories: [repo()] });
    await renderTab();
    await userEvent.click((await row()).getByRole("button", { name: "Change web" }));
    const dialog = await screen.findByRole("dialog", { name: "Change GitLab connection of web" });
    expect((within(dialog).getByLabelText("GitLab address") as HTMLInputElement).value).toBe("https://gitlab.example.com/g/web.git");
    expect((within(dialog).getByLabelText("Token user name") as HTMLInputElement).value).toBe("");
    expect(within(dialog).getByLabelText("Read-only token").getAttribute("placeholder")).toBe("Leave empty to keep the stored token");
    expect(dialog.textContent).toContain("A new address needs a new token.");
    await userEvent.type(within(dialog).getByLabelText("Read-only token"), "new-token");
    await userEvent.type(within(dialog).getByLabelText("Token user name"), "gitlab+deploy-token-12");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(lastBody(calls, "PUT /repositories/r1/git")).toEqual({ token: "new-token", tokenUsername: "gitlab+deploy-token-12" });
  });

  it("Change with a new address and no token shows the server's token-required text", async () => {
    stubServer({ repositories: [repo()], fail: { "PUT /repositories/r1/git": { status: 400, error: "token-required", field: "token" } } });
    await renderTab();
    await userEvent.click((await row()).getByRole("button", { name: "Change web" }));
    const dialog = await screen.findByRole("dialog", { name: "Change GitLab connection of web" });
    const address = within(dialog).getByLabelText("GitLab address");
    await userEvent.clear(address);
    await userEvent.type(address, "https://gitlab.example.com/g/other.git");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByText("A new address or token user name needs a new token.")).toBeTruthy();
  });

  it("Connect GitLab on a hand clone asks for address and token and keeps its folder", async () => {
    const calls = stubServer({ repositories: [repo({ git: null })] });
    await renderTab();
    await userEvent.click((await row()).getByRole("button", { name: "Connect GitLab" }));
    const dialog = await screen.findByRole("dialog", { name: "Connect web to GitLab" });
    expect(within(dialog).queryByLabelText("Folder")).toBeNull();
    await userEvent.type(within(dialog).getByLabelText("GitLab address"), "https://gitlab.example.com/g/web.git");
    await userEvent.type(within(dialog).getByLabelText("Read-only token"), "glpat-secret");
    await userEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
    await vi.waitFor(() => expect(calls.some((call) => call.startsWith("PUT /repositories/r1/git"))).toBe(true));
    expect(lastBody(calls, "PUT /repositories/r1/git")).toEqual({ url: "https://gitlab.example.com/g/web.git", token: "glpat-secret" });
  });
});

describe("external accounts and local mode", () => {
  it("an external account sees numbered rows with state codes only", async () => {
    const calls = stubServer(
      { repositories: [], states: [{ presence: "on-vm", state: "failed", reason: "authentication-failed", dependencies: "none", dependenciesReason: null }, { presence: "missing", state: null, reason: null, dependencies: null, dependenciesReason: null }] },
      { user: user({ kind: "external", expiresAt: "2099-01-01" }), permissions: [] },
    );
    await renderTab();
    const r = await row("Repository 1");
    expect(r.getByText("Failed")).toBeTruthy();
    expect((await row("Repository 2")).getByText("Missing on the VM: connect it")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add repository" })).toBeNull();
    expect(calls).toContain(`GET /projects/${P}/repository-states`);
    expect(calls).not.toContain(`GET /projects/${P}/repositories`);
  });

  it("an external account with no repositories reads No repositories.", async () => {
    stubServer({ repositories: [], states: [] }, { user: user({ kind: "external", expiresAt: "2099-01-01" }), permissions: [] });
    await renderTab();
    expect(await screen.findByText("No repositories.")).toBeTruthy();
  });

  it("local mode: no source switch, no GitLab column, no repository-states call", async () => {
    const calls = stubServer({ repositories: [{ id: "r1", projectId: P, name: "web", location: "/home/me/web", defaultBranch: "main", protectedBranches: ["release"] }] }, null);
    await renderTab();
    expect(await screen.findByText("Protected branches")).toBeTruthy();
    expect(screen.queryByText("Code")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Add repository" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByRole("radio")).toBeNull();
    expect(dialog.textContent).toContain("Absolute local path, https URL or git@host:group/repo.git.");
    expect(calls.some((call) => call.includes("repository-states") || call.includes("/git"))).toBe(false);
  });
});

describe("polling", () => {
  it("reloads every 5 seconds while a job runs and keeps keyboard focus", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls = stubServer({ repositories: [repo({ git: git({ state: "cloning", ready: false, dependencies: "none" }) })] });
    await renderTab();
    const button = await screen.findByRole("button", { name: "Add repository" });
    button.focus();
    const before = calls.filter((call) => call === `GET /projects/${P}/repositories`).length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5100);
    });
    expect(calls.filter((call) => call === `GET /projects/${P}/repositories`).length).toBeGreaterThan(before);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add repository" }));
  });
});

describe("update (TB-004)", () => {
  it("Update now posts the update job; hidden for Viewers, missing folders and while a job runs", async () => {
    const calls = stubServer({ repositories: [repo(), repo({ id: "r2", name: "api", presence: "missing" }), repo({ id: "r3", name: "app", git: git({ state: "updating" }) })] });
    await renderTab();
    await userEvent.click((await row("web")).getByRole("button", { name: "Update now web" }));
    expect(calls).toContain("POST /repositories/r1/git/jobs " + JSON.stringify({ kind: "update" }));
    expect((await row("api")).queryByRole("button", { name: "Update now api" })).toBeNull();
    const app = await row("app");
    expect(app.getByText("Updating from GitLab")).toBeTruthy();
    expect(app.getByRole("button", { name: "Update now app" }).hasAttribute("disabled")).toBe(true);
  });

  it("a failed update keeps Update now, uses update wording and says where the code stands", async () => {
    stubServer({ repositories: [repo({ git: git({ state: "failed", reason: "timeout" }) })] });
    await renderTab();
    const r = await row();
    expect(r.getByText(/The update took longer than 10 minutes and was stopped\. Still on main at 1a2b3c4d5e6f, updated 2 hours ago\./)).toBeTruthy();
    expect(r.getByRole("button", { name: "Update now web" })).toBeTruthy();
    expect(r.queryByRole("button", { name: "Try again web" })).toBeNull();
  });

  it("a missing folder offers Try again, not Update now", async () => {
    stubServer({ repositories: [repo({ git: git({ state: "failed", reason: "folder-missing" }) , presence: "missing" })] });
    await renderTab();
    const r = await row();
    expect(r.getByText(/The folder is missing on the VM/)).toBeTruthy();
    expect(r.getByRole("button", { name: "Try again web" })).toBeTruthy();
    expect(r.queryByRole("button", { name: "Update now web" })).toBeNull();
  });

  it("a Viewer sees no Update now and no commit", async () => {
    stubServer({ repositories: [repo({ git: { state: "failed", reason: "timeout", ready: true, updatedAt: new Date(Date.now() - 3_600_000).toISOString(), dependencies: "installed", dependenciesReason: null } })] }, { user: user(), permissions: [] });
    await renderTab();
    const r = await row();
    expect(r.getByText(/Still on the code updated 1 hour ago\./)).toBeTruthy();
    expect(r.queryByRole("button", { name: /Update now/ })).toBeNull();
  });

  it("a branch alone is saved on its own, an empty one too", async () => {
    const calls = stubServer({ repositories: [repo({ git: git({ branch: "dev" }) })] });
    await renderTab();
    await userEvent.click((await row()).getByRole("button", { name: "Change web" }));
    const dialog = await screen.findByRole("dialog", { name: "Change GitLab connection of web" });
    expect(dialog.textContent).not.toContain("Changes only together");
    const field = within(dialog).getByLabelText("Branch");
    await userEvent.clear(field);
    await userEvent.type(field, "staging");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(lastBody(calls, "PUT /repositories/r1/git")).toEqual({ branch: "staging" });
  });
});
