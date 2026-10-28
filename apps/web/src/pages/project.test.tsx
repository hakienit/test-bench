import { cleanup, render, screen } from "@testing-library/react";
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
function stubServer(account: { user: ReturnType<typeof user>; permissions: string[] } | null) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = url.replace("/api/v1", "");
      if (path === "/me")
        return reply(200, account ? { mode: "hosted", user: account.user, projects: { [P]: account.permissions }, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/projects/" + P) return reply(200, PROJECT);
      if (path.endsWith("/tracker")) return reply(200, null);
      return reply(200, []);
    }),
  );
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

  it("AC6, AC20: ?tab=integrations without integrations.manage falls back to Environments, no Integrations tab", async () => {
    stubServer({ user: user(), permissions: ["settings.manage"] });
    await renderProject("?tab=integrations");
    expect(screen.queryByRole("tab", { name: "Integrations" })).toBeNull();
    expect(selected()).toEqual(["Environments"]);
  });

  it("AC6, AC20: an external account never gets Repositories or Integrations, whatever ?tab= says", async () => {
    stubServer({ user: user({ kind: "external", expiresAt: "2099-01-01" }), permissions: [] });
    await renderProject("?tab=repositories");
    expect(screen.queryByRole("tab", { name: "Repositories" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "Integrations" })).toBeNull();
    expect(selected()).toEqual(["Environments"]);
  });
});

describe("repository wording (AC14, AC15, AC22, AC23)", () => {
  const HOSTED_HINT = "/data/repos/<name> on this instance, prepared on the VM. https URLs and other paths do not run suites here. Never include a token.";
  const LOCAL_HINT = "Absolute local path, https URL or git@host:group/repo.git. Never include a token.";
  const HOSTED_EMPTY = "No repositories. Add the folder under /data/repos that your suites run from.";
  const LOCAL_EMPTY = "No repositories. Add the code your suites and AI jobs work on.";

  it("AC14: hosted: the Location hint names /data/repos/<name>, this instance, and that https URLs and other paths do not run suites", async () => {
    stubServer(admin);
    await renderProject("?tab=repositories");
    await userEvent.click(await screen.findByRole("button", { name: "Add repository" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(HOSTED_HINT);
    expect(dialog.textContent).not.toContain("Absolute local path");
    expect(dialog.textContent).not.toMatch(/\bAI\b|Workbench/);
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
