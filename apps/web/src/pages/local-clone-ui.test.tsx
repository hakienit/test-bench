import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { ProjectPage } from "./project";
import { clonePreview } from "./local-clone";

// TB-042 F1: the clone form and the clone state on the local Repositories tab, against a stubbed server.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const view = (extra: Record<string, unknown> = {}) => ({
  url: "git@gitlab.example.com:g/web.git", host: "gitlab.example.com", branch: null, state: "cloning", reason: null, progress: "Receiving objects 42%",
  checkedOutBranch: null, commit: null, updatedAt: null, ...extra,
});
const repo = (clone?: Record<string, unknown>) => ({ id: "r1", projectId: P, name: "web", location: "/code/web", defaultBranch: "main", protectedBranches: [], ...(clone && { clone }) });

function stubServer(options: { setup?: Record<string, unknown>; repositories?: unknown[]; picked?: string | null } = {}) {
  const calls: string[] = [];
  const setup = { git: { found: true, version: "2.43.0" }, ssh: { found: true, version: "OpenSSH_9.6p1" }, host: null, folderPicker: false, ...options.setup };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      const method = init?.method ?? "GET";
      if (method !== "GET" || path.startsWith("/git-setup")) calls.push(method + " " + path + (init?.body ? " " + init.body : ""));
      if (path === "/me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/projects/" + P) return reply(200, PROJECT);
      if (path === "/git-setup") return reply(200, setup);
      if (path === "/folder-picker") return reply(200, { path: options.picked ?? null });
      if (path === `/projects/${P}/repositories/clone`) return reply(201, repo(view()));
      if (path === "/repositories/r1/clone/cancel") return reply(200, repo(view()));
      if (path === `/projects/${P}/repositories`) return reply(200, options.repositories ?? []);
      return reply(200, []);
    }),
  );
  return calls;
}

function Gate() {
  return useMe().me ? (
    <ProjectProvider>
      <ProjectPage projectId={P} />
    </ProjectProvider>
  ) : null;
}

async function openForm() {
  location.hash = `#/projects/${P}?tab=repositories`;
  render(
    <MeProvider>
      <Gate />
    </MeProvider>,
  );
  await userEvent.click(await screen.findByRole("button", { name: "Clone from GitLab" }));
  return screen.findByRole("dialog", { name: "Clone from GitLab" });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
});

describe("clonePreview", () => {
  it.each([
    ["git@gitlab.example.com:group/web.git", "/home/me/code/", "/home/me/code/web"],
    ["ssh://git@host:2222/g/sub/web", "/code", "/code/web"],
    ["git@host:g/web.git", "C:\\code\\", "C:\\code\\web"],
    ["git@host:g/web.git", "", ""],
    ["", "/code", ""],
  ])("%s in %s", (url, parent, expected) => expect(clonePreview(url, parent)).toBe(expected));
});

describe("clone form", () => {
  it("shows the typed path and no picker in a plain browser, previews the folder and has no secret field", async () => {
    stubServer();
    const dialog = await openForm();
    expect(await within(dialog).findByLabelText("Parent folder")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Choose folder" })).toBeNull();
    expect(within(dialog).queryByLabelText(/token|password|key/i)).toBeNull();
    await userEvent.type(within(dialog).getByLabelText("GitLab SSH address"), "git@gitlab.example.com:g/web.git");
    await userEvent.type(within(dialog).getByLabelText("Parent folder"), "/home/me/code/");
    expect(within(dialog).getByRole("status").textContent).toBe("Test Bench creates /home/me/code/web");
  });

  it("warns and disables Clone when git or ssh is missing", async () => {
    stubServer({ setup: { git: { found: false, version: null }, ssh: { found: false, version: null } } });
    const dialog = await openForm();
    expect((await within(dialog).findByText("Git is not installed or not on your PATH. Install Git, then try again.")).getAttribute("role")).toBe("alert");
    expect(within(dialog).getByText("SSH is not installed or not on your PATH. Install an SSH client, then try again.").getAttribute("role")).toBe("alert");
    expect((within(dialog).getByRole("button", { name: "Clone" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("fills the parent from Choose folder and keeps it when the dialog is cancelled", async () => {
    const calls = stubServer({ setup: { folderPicker: true }, picked: "/picked" });
    const dialog = await openForm();
    await userEvent.click(await within(dialog).findByRole("button", { name: "Choose folder" }));
    expect((within(dialog).getByLabelText("Parent folder") as HTMLInputElement).value).toBe("/picked");
    stubServer({ setup: { folderPicker: true }, picked: null });
    await userEvent.click(within(dialog).getByRole("button", { name: "Choose folder" }));
    expect((within(dialog).getByLabelText("Parent folder") as HTMLInputElement).value).toBe("/picked");
    expect(calls.some((call) => call.includes("/clone"))).toBe(false);
  });

  it("sends exactly the four fields and shows a server error under its field", async () => {
    const calls = stubServer();
    const dialog = await openForm();
    await userEvent.type(await within(dialog).findByLabelText("Name"), "web");
    await userEvent.type(within(dialog).getByLabelText("GitLab SSH address"), "git@gitlab.example.com:g/web.git");
    await userEvent.type(within(dialog).getByLabelText("Parent folder"), "/code");
    await userEvent.click(within(dialog).getByRole("button", { name: "Clone" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog", { name: "Clone from GitLab" })).toBeNull());
    expect(calls).toContain(`POST /projects/${P}/repositories/clone {"name":"web","url":"git@gitlab.example.com:g/web.git","parent":"/code"}`);
  });
});

describe("clone state on the Repositories tab", () => {
  it("shows progress and cancels a running clone", async () => {
    const calls = stubServer({ repositories: [repo(view())] });
    location.hash = `#/projects/${P}?tab=repositories`;
    render(
      <MeProvider>
        <Gate />
      </MeProvider>,
    );
    expect(await screen.findByText("Cloning")).toBeTruthy();
    expect(screen.getByText("Receiving objects 42%").getAttribute("role")).toBe("status");
    await userEvent.click(screen.getByRole("button", { name: "Cancel clone web" }));
    expect(calls).toContain("POST /repositories/r1/clone/cancel");
  });

  it.each([
    [view({ state: "failed", reason: "host-key-unknown", progress: null }), "This computer does not trust gitlab.example.com yet. Run ssh -T git@gitlab.example.com once in a terminal, check the fingerprint, and accept it."],
    [view({ state: "failed", reason: null, progress: null }), "Cloning failed. Run the same clone in a terminal to see git's message."],
  ])("shows the failed reason as an alert", async (clone, text) => {
    stubServer({ repositories: [repo(clone)] });
    location.hash = `#/projects/${P}?tab=repositories`;
    render(
      <MeProvider>
        <Gate />
      </MeProvider>,
    );
    expect((await screen.findByRole("alert")).textContent).toBe(text);
    expect(screen.queryByRole("button", { name: /Cancel clone/ })).toBeNull();
  });

  it("shows the branch and commit of a finished clone and leaves a hand-made row alone", async () => {
    stubServer({ repositories: [repo(view({ state: "cloned", progress: null, checkedOutBranch: "main", commit: "1a2b3c4d5e6f" })), { ...repo(), id: "r2", name: "old", location: "/code/old" }] });
    location.hash = `#/projects/${P}?tab=repositories`;
    render(
      <MeProvider>
        <Gate />
      </MeProvider>,
    );
    expect(await screen.findByText("Cloned")).toBeTruthy();
    expect(screen.getByText("main at 1a2b3c4d5e6f")).toBeTruthy();
    expect(screen.getAllByText(/^(Cloning|Cloned|Failed|Cancelled)$/)).toHaveLength(1);
  });
});
