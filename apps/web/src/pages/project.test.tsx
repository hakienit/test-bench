import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { ProjectPage } from "./project";

// TB-002 criteria 6, 14, 15, 22, 23: the project page's deep link and its hosted wording.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const user = (extra: Record<string, unknown> = {}) => ({
  id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null, ...extra,
});
const ALL = ["cases.write", "runs.start", "suites.manage", "settings.manage", "secrets.manage", "integrations.manage", "members.manage"];
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Hosted with the given account and permissions, or local when `account` is null. */
function stubServer(account: { user: ReturnType<typeof user>; permissions: string[] } | null, addAnswer?: { status: number; error: string }) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      if (init?.method === "POST" && path === `/projects/${P}/repositories` && addAnswer) {
        calls.push("POST " + path + " " + init.body);
        return reply(addAnswer.status, { error: addAnswer.error });
      }
      if (path === "/me")
        return reply(200, account ? { mode: "hosted", user: account.user, projects: { [P]: account.permissions }, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/projects/" + P) return reply(200, PROJECT);
      if (path.endsWith("/tracker")) return reply(200, null);
      return reply(200, []);
    }),
  );
  return calls;
}

/** Like the app's Gate: the page mounts once /me has answered, so the hosted tabs exist when it reads ?tab=. */
function AfterMe({ children }: { children: ReactNode }) {
  return useMe().me ? <>{children}</> : null;
}

async function renderProject(query = "") {
  location.hash = `#/projects/${P}${query}`;
  const view = render(
    <MeProvider>
      <AfterMe>
        <ProjectProvider>
          <ProjectPage projectId={P} />
        </ProjectProvider>
      </AfterMe>
    </MeProvider>,
  );
  await screen.findByRole("tab", { name: "Environments" });
  return view;
}

const selected = () => screen.getAllByRole("tab").filter((tab) => tab.getAttribute("aria-selected") === "true").map((tab) => tab.textContent);
const admin = { user: user({ admin: true }), permissions: ALL };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  location.hash = "";
});

describe("deep link ?tab= (AC6)", () => {
  it.each([
    ["repositories", "Repositories"],
    ["environments", "Environments"],
    ["integrations", "Integrations"],
    ["members", "Members"],
    ["secrets", "Secrets"],
  ])("AC6: ?tab=%s opens the %s tab", async (key, name) => {
    stubServer(admin);
    await renderProject("?tab=" + key);
    expect(selected()).toEqual([name]);
  });

  it("AC6: no ?tab= opens the first tab, as before", async () => {
    stubServer(admin);
    await renderProject();
    expect(selected()).toEqual(["Environments"]);
  });

  it.each(["bogus", "", "Repositories", "../x", "<script>"])("AC6: ?tab=%s falls back to Environments", async (value) => {
    stubServer(admin);
    await renderProject("?tab=" + encodeURIComponent(value));
    expect(selected()).toEqual(["Environments"]);
  });

  it("AC6: ?tab=secrets without secrets.manage falls back to Environments and shows no Secrets tab", async () => {
    stubServer({ user: user(), permissions: ["settings.manage"] });
    await renderProject("?tab=secrets");
    expect(screen.queryByRole("tab", { name: "Secrets" })).toBeNull();
    expect(selected()).toEqual(["Environments"]);
  });

  it("AC6, AC20: ?tab=integrations without integrations.manage or settings.manage falls back to Environments, no Integrations tab", async () => {
    stubServer({ user: user(), permissions: ["runs.start"] });
    await renderProject("?tab=integrations");
    expect(screen.queryByRole("tab", { name: "Integrations" })).toBeNull();
    expect(selected()).toEqual(["Environments"]);
  });

  it("AC6, AC20, TB-003 AC65: an external account never gets Integrations, whatever ?tab= says, but gets Repositories with state codes only", async () => {
    stubServer({ user: user({ kind: "external", expiresAt: "2099-01-01" }), permissions: [] });
    await renderProject("?tab=integrations");
    expect(screen.queryByRole("tab", { name: "Integrations" })).toBeNull();
    expect(selected()).toEqual(["Environments"]);
    cleanup();
    stubServer({ user: user({ kind: "external", expiresAt: "2099-01-01" }), permissions: [] });
    await renderProject("?tab=repositories");
    expect(selected()).toEqual(["Repositories"]);
    // Only the state route is asked: the repository list is for internal members.
    const asked = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    expect(asked.some((url) => url.endsWith(`/projects/${P}/repository-states`))).toBe(true);
    expect(asked.some((url) => url.endsWith(`/projects/${P}/repositories`))).toBe(false);
  });
});

describe("repository wording (AC14, AC15, AC22, AC23)", () => {
  const HOSTED_HINT = "/data/repos/<name> on this instance, prepared on the VM. https URLs and other paths do not run suites here. Never include a token.";
  const LOCAL_HINT = "Absolute local path, https URL or git@host:group/repo.git. Never include a token.";
  const HOSTED_EMPTY = "No repositories. Connect GitLab to clone one, or add a folder already under /data/repos.";
  const LOCAL_EMPTY = "No repositories. Add the code your suites and AI jobs work on.";

  it("TB-003 AC69, AC70, AC71: hosted: Add repository opens on Connect GitLab with its six fields, a masked token, a user name placeholder oauth2 and both help lines", async () => {
    stubServer(admin);
    await renderProject("?tab=repositories");
    await userEvent.click(await screen.findByRole("button", { name: "Add repository" }));
    const dialog = await screen.findByRole("dialog");
    const source = within(dialog).getByRole("radio", { name: "Connect GitLab" });
    expect(source.getAttribute("aria-checked") ?? "true").toBe("true");
    expect(within(dialog).getByRole("radio", { name: "Already on the VM" })).toBeTruthy();
    for (const label of ["Name", "Folder", "GitLab address", "Read-only token", "Token user name", "Branch"]) expect(within(dialog).getByLabelText(label), label).toBeTruthy();
    expect(within(dialog).getByLabelText("Read-only token").getAttribute("type")).toBe("password");
    expect(within(dialog).getByLabelText("Token user name").getAttribute("placeholder")).toBe("oauth2");
    expect((within(dialog).getByLabelText("Token user name") as HTMLInputElement).value).toBe("");
    expect(within(dialog).getByLabelText("Branch").getAttribute("placeholder")).toBe("GitLab default branch");
    expect(within(dialog).getByRole("button", { name: "Connect" })).toBeTruthy();
    expect(dialog.textContent).toMatch(/Deploy token:.*read_repository.*user name/);
    expect(dialog.textContent).toMatch(/Project access token:.*read_repository/);
    expect(dialog.textContent).not.toContain("Absolute local path");
  });

  it("AC14, TB-003 AC69: hosted: 'Already on the VM' shows the path form, with the Location hint naming /data/repos/<name> and that https URLs and other paths do not run suites", async () => {
    stubServer(admin);
    await renderProject("?tab=repositories");
    await userEvent.click(await screen.findByRole("button", { name: "Add repository" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("radio", { name: "Already on the VM" }));
    expect(dialog.textContent).toContain(HOSTED_HINT);
    expect(dialog.textContent).not.toContain("Absolute local path");
    expect(dialog.textContent).not.toMatch(/\bAI\b|Workbench/);
    expect(within(dialog).queryByLabelText("Read-only token")).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Add repository" })).toBeTruthy();
  });

  it("AC14, AC22: local: the Location hint is today's text", async () => {
    stubServer(null);
    await renderProject();
    await userEvent.click(screen.getByRole("tab", { name: "Repositories" }));
    await userEvent.click(await screen.findByRole("button", { name: "Add repository" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(LOCAL_HINT);
    expect(dialog.textContent).not.toContain("/data/repos");
  });

  it("AC15, AC23: hosted: the empty Repositories tab names /data/repos and no longer mentions AI jobs", async () => {
    stubServer(admin);
    await renderProject("?tab=repositories");
    expect(await screen.findByText(HOSTED_EMPTY)).toBeTruthy();
    expect(screen.queryByText(/AI jobs/)).toBeNull();
  });

  it("AC15, AC22: local: the empty Repositories tab keeps today's text", async () => {
    stubServer(null);
    await renderProject();
    await userEvent.click(screen.getByRole("tab", { name: "Repositories" }));
    expect(await screen.findByText(LOCAL_EMPTY)).toBeTruthy();
  });
});

describe("TB-027 wording", () => {
  const flat = (text: string | null) => (text ?? "").replace(/\s+/g, " ").trim();
  const SECRETS_LOCAL = "Values are encrypted in this computer's Test Bench vault. They can be replaced or deleted but never shown again, and only test runs receive them.";
  const SECRETS_HOSTED = "Values are encrypted in this instance's Test Bench vault. They can be replaced or deleted but never shown again, and only test runs receive them.";
  const DELETE_LOCAL = "The project, its environments, repositories and secrets are removed from this computer.";
  const DELETE_HOSTED = "The project, its environments, repositories and secrets are removed from this instance.";

  async function secretsIntro() {
    return flat((await screen.findByText(/Values are encrypted in/)).textContent);
  }

  async function deleteBody() {
    await userEvent.click(await screen.findByRole("button", { name: "Project actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete project" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete project?" });
    return flat(within(dialog).getByText(/removed from/).textContent);
  }

  it("AC5: local: the Secrets tab intro is today's text", async () => {
    stubServer(null);
    await renderProject();
    await userEvent.click(screen.getByRole("tab", { name: "Secrets" }));
    expect(await secretsIntro()).toBe(SECRETS_LOCAL);
  });

  it("AC6: hosted: the Secrets tab intro names the instance and has neither 'this computer' nor 'terminal'", async () => {
    stubServer(admin);
    await renderProject("?tab=secrets");
    const text = await secretsIntro();
    expect(text).toBe(SECRETS_HOSTED);
    expect(text).not.toContain("this computer");
    expect(text).not.toContain("terminal");
  });

  it("AC7: local: the Delete project confirm body is today's text", async () => {
    stubServer(null);
    await renderProject();
    expect(await deleteBody()).toBe(DELETE_LOCAL);
  });

  it("AC8: hosted: the Delete project confirm body names the instance and has neither 'this computer' nor 'terminal'", async () => {
    stubServer(admin);
    await renderProject();
    const text = await deleteBody();
    expect(text).toBe(DELETE_HOSTED);
    expect(text).not.toContain("this computer");
    expect(text).not.toContain("terminal");
  });
});

describe("TB-021 AC16: folder-in-use on the project page dialog", () => {
  it("AC16: hosted 'Already on the VM': 409 folder-in-use shows the existing text and keeps what was typed", async () => {
    const calls = stubServer(admin, { status: 409, error: "folder-in-use" });
    await renderProject("?tab=repositories");
    await userEvent.click(await screen.findByRole("button", { name: "Add repository" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("radio", { name: "Already on the VM" }));
    await userEvent.type(within(dialog).getByLabelText("Name"), "web-two");
    await userEvent.type(within(dialog).getByLabelText("Location"), "/data/repos/web");
    const branch = within(dialog).getByLabelText("Default branch");
    await userEvent.clear(branch);
    await userEvent.type(branch, "trunk");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add repository" }));
    expect(await within(dialog).findByText("This folder is used by another repository or holds other code. Choose another folder.")).toBeTruthy();
    expect(calls.filter((call) => call.startsWith("POST"))).toHaveLength(1);
    expect((within(dialog).getByLabelText("Name") as HTMLInputElement).value).toBe("web-two");
    expect((within(dialog).getByLabelText("Location") as HTMLInputElement).value).toBe("/data/repos/web");
    expect((within(dialog).getByLabelText("Default branch") as HTMLInputElement).value).toBe("trunk");
    expect(screen.getByRole("dialog")).toBeTruthy();
  });
});

describe("TB-054a: the test account button of an environment", () => {
  const ENVS = [
    { id: "env-1", projectId: P, name: "staging", baseUrl: "https://staging.example.com", allowedOrigins: [], production: false },
    { id: "env-2", projectId: P, name: "live", baseUrl: "https://live.example.com", allowedOrigins: [], production: true },
  ];

  /** Hosted with `permissions`, or local when `permissions` is null; answers the environments and records every path. */
  function stub(permissions: string[] | null) {
    const paths: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = url.replace("/api/v1", "");
        paths.push(path);
        if (path === "/me")
          return reply(200, permissions ? { mode: "hosted", user: user(), projects: { [P]: permissions }, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
        if (path === "/projects/" + P) return reply(200, PROJECT);
        if (path === `/projects/${P}/environments`) return reply(200, ENVS);
        if (path === "/environments/env-1/test-account") return reply(200, { testAccount: null });
        return reply(200, []);
      }),
    );
    return paths;
  }

  it("local with settings.manage: one button for the non-production environment, none for production", async () => {
    stub(null);
    await renderProject();
    expect(await screen.findByRole("button", { name: "Test account for staging" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Test account for live" })).toBeNull();
  });

  it("makes no test-account request before the dialog opens, then reads it once", async () => {
    const paths = stub(null);
    await renderProject();
    await userEvent.click(await screen.findByRole("button", { name: "Test account for staging" }));
    expect(await screen.findByRole("dialog", { name: "Test account for staging" })).toBeTruthy();
    expect(paths.filter((path) => path.includes("test-account"))).toEqual(["/environments/env-1/test-account"]);
  });

  it("no request at all while the page loads", async () => {
    const paths = stub(null);
    await renderProject();
    await screen.findByRole("button", { name: "Test account for staging" });
    expect(paths.filter((path) => path.includes("test-account"))).toEqual([]);
  });

  it("hosted: no button, even for an admin", async () => {
    stub(ALL);
    await renderProject();
    await screen.findByRole("button", { name: "Edit environment staging" });
    expect(screen.queryByRole("button", { name: /^Test account for/ })).toBeNull();
  });

  it("hosted without settings.manage: no button either", async () => {
    stub(["runs.start"]);
    await renderProject();
    await screen.findByText("staging");
    expect(screen.queryByRole("button", { name: /^Test account for/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit environment staging" })).toBeNull();
  });
});
