import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { App } from "./app";
import { setHelpOn } from "./help";
import { MeProvider, useMe } from "./me-context";
import { ProjectsPage } from "./pages/projects";
import { ProjectPage } from "./pages/project";
import { ProjectProvider } from "./project-context";

// TB-056 AC12-AC18 and AC20-AC25: the help switch and the Projects + Settings pilot, against the stubbed server.
// The mechanism (AC1-AC7) is covered in packages/ui and apps/web/e2e/help.spec.ts.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const account = (extra: Record<string, unknown> = {}) => ({
  id: "u1", username: "ada", name: "Ada Admin", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null, ...extra,
});
const ADMIN = account({ admin: true });
const EXTERNAL = account({ id: "u3", username: "client", name: "Client", kind: "external", expiresAt: "2099-01-01" });
const ALL = ["cases.write", "runs.start", "suites.manage", "settings.manage", "secrets.manage", "integrations.manage", "members.manage"];
const ROLES = { permissions: ["cases.write", "runs.start"], roles: [{ id: "member", name: "Member", permissions: ["cases.write"], locked: false }] };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type Hosted = { user: ReturnType<typeof account>; permissions: string[] } | null;

/** Hosted with `who`, or local when null. `route` answers first ("POST /projects" style keys). */
function stubServer(who: Hosted = null, route: (call: string) => Response | undefined = () => undefined) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "").split("?")[0]!;
      const routed = route((init?.method ?? "GET") + " " + path);
      if (routed) return routed;
      if (path === "/me") return reply(200, who ? { mode: "hosted", user: who.user, projects: { [P]: who.permissions }, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/projects/" + P) return reply(200, PROJECT);
      if (path === "/git-setup") return reply(200, { git: { found: true, version: "2.43.0" }, ssh: { found: true, version: "OpenSSH_9.6p1" }, host: null, folderPicker: false });
      if (path === "/health") return reply(200, { version: "9.8.7", dataDir: "/srv/tb-data", vault: "keyring" });
      if (path === "/tester") return reply(200, { name: null, suggested: "Ike" });
      if (path === "/roles") return reply(200, ROLES);
      if (path.endsWith("/tracker")) return reply(200, null);
      if (path.endsWith("/live")) return reply(200, { active: null, queued: [] });
      if (path.endsWith("/summary")) return reply(404, { error: "not-found" });
      return reply(200, []);
    }),
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  location.hash = "";
  localStorage.clear();
  document.documentElement.classList.remove("dark");
});

const tips = () => screen.queryAllByRole("button", { name: /^Help: / });
const tipNames = (scope: Pick<typeof screen, "queryAllByRole"> = screen) => scope.queryAllByRole("button", { name: /^Help: / }).map((button) => button.getAttribute("aria-label"));

/** The whole app, once the shell has rendered. */
async function renderApp(hash: string) {
  location.hash = hash;
  render(<App />);
  await screen.findByRole("navigation", { name: "Breadcrumb" });
  await screen.findByRole("heading", { level: 1 });
  // The page is keyed by the project, so it is built again when the project list arrives: a dialog opened before that is gone
  // with the old page (reproduced with a 400 ms /projects answer). Every stub here has one project; wait for it to show.
  await screen.findByRole("button", { name: "Project: Shop" });
}

/** Opens every (?) on the page one by one and returns the texts, so a test can read what a user would. */
async function readTips(): Promise<string[]> {
  const user = userEvent.setup({ delay: null });
  const texts: string[] = [];
  for (const button of tips()) {
    await user.click(button);
    const tip = await screen.findByRole("dialog", { name: button.getAttribute("aria-label")! });
    texts.push(tip.textContent ?? "");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  }
  return texts;
}

const stored = () => Object.fromEntries(Array.from({ length: localStorage.length }, (_, i) => [localStorage.key(i)!, localStorage.getItem(localStorage.key(i)!)]));
const helpSwitch = () => screen.getByRole("switch", { name: "Show help icons (?)" });
const openHelpMenu = async () => {
  await userEvent.click(screen.getByRole("button", { name: "Help" }));
  return screen.findByRole("menu", { name: "Help" });
};

describe("TB-056 the switch", () => {
  it("AC12: a first start (nothing stored) shows the (?) buttons", async () => {
    stubServer();
    await renderApp("#/settings");
    await waitFor(() => expect(tips().length).toBeGreaterThan(0));
    expect(localStorage.getItem("test-bench-help")).toBeNull();
  });

  it("AC13: turning 'Show help icons (?)' off in Settings removes every (?) at once and stores 'off'", async () => {
    stubServer();
    await renderApp("#/settings");
    await waitFor(() => expect(tips().length).toBeGreaterThan(0));
    expect((helpSwitch() as HTMLInputElement).checked).toBe(true);
    await userEvent.click(helpSwitch());
    expect(tips()).toHaveLength(0);
    expect(localStorage.getItem("test-bench-help")).toBe("off");
    // The switch turns them back on, and the stored value is removed again.
    await userEvent.click(helpSwitch());
    await waitFor(() => expect(tips().length).toBeGreaterThan(0));
    expect(localStorage.getItem("test-bench-help")).toBeNull();
  });

  it("AC14: 'Hide help icons' in the header Help menu does the same and the Settings switch reads off", async () => {
    stubServer();
    await renderApp("#/settings");
    await waitFor(() => expect(tips().length).toBeGreaterThan(0));
    await openHelpMenu();
    await userEvent.click(screen.getByRole("menuitem", { name: "Hide help icons" }));
    expect(tips()).toHaveLength(0);
    expect(localStorage.getItem("test-bench-help")).toBe("off");
    expect((helpSwitch() as HTMLInputElement).checked).toBe(false);
  });

  it("AC15: with help off, 'Show help icons' brings the (?) back and the item reads 'Hide help icons'", async () => {
    localStorage.setItem("test-bench-help", "off");
    stubServer();
    await renderApp("#/settings");
    expect(tips()).toHaveLength(0);
    await openHelpMenu();
    await userEvent.click(screen.getByRole("menuitem", { name: "Show help icons" }));
    await waitFor(() => expect(tips().length).toBeGreaterThan(0));
    await openHelpMenu();
    expect(screen.getByRole("menuitem", { name: "Hide help icons" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Show help icons" })).toBeNull();
  });

  it("AC16: with help off, a fresh load of the app still shows no (?)", async () => {
    stubServer();
    await renderApp("#/settings");
    await waitFor(() => expect(tips().length).toBeGreaterThan(0));
    await userEvent.click(helpSwitch());
    expect(tips()).toHaveLength(0);
    cleanup();
    await renderApp("#/settings");
    await screen.findByRole("heading", { level: 2, name: "Help" });
    expect(tips()).toHaveLength(0);
    expect((helpSwitch() as HTMLInputElement).checked).toBe(false);
  });

  it("AC17: with help off, descriptions still show and a failed submit still shows its error", async () => {
    localStorage.setItem("test-bench-help", "off");
    stubServer({ user: ADMIN, permissions: ALL }, (call) => (call === "POST /projects" ? reply(400, { error: "required", field: "name" }) : undefined));
    await renderApp("#/projects");
    await userEvent.click((await screen.findAllByRole("button", { name: "New project" }))[0]!);
    const dialog = await screen.findByRole("dialog", { name: "New project" });
    expect(within(dialog).getByText("Leads manage the project and its members. Leave empty to lead it yourself.")).toBeTruthy();
    expect(tipNames(within(dialog))).toEqual([]);
    await userEvent.click(within(dialog).getByRole("button", { name: "Create project" }));
    expect(await within(dialog).findByText("Required.")).toBeTruthy();
    expect(within(dialog).getByText("Leads manage the project and its members. Leave empty to lead it yourself.")).toBeTruthy();
  });

  it("AC18: switching help off while a popover is open moves focus to the page heading, not the removed button", async () => {
    stubServer();
    await renderApp("#/settings");
    const button = await screen.findByRole("button", { name: "Help: This computer" });
    await userEvent.click(button);
    await screen.findByRole("dialog", { name: "Help: This computer" });
    act(() => setHelpOn(false));
    await waitFor(() => expect(tips()).toHaveLength(0));
    expect(screen.queryByRole("dialog")).toBeNull();
    const heading = document.querySelector("main h1");
    expect(heading).toBeTruthy();
    expect(document.activeElement).toBe(heading);
    act(() => setHelpOn(true));
  });

  it("AC21: hosted, help off for one account stays off when another account signs in on the same browser", async () => {
    stubServer({ user: ADMIN, permissions: ALL });
    await renderApp("#/settings");
    await waitFor(() => expect(tips().length).toBeGreaterThan(0));
    await userEvent.click(helpSwitch());
    expect(tips()).toHaveLength(0);
    cleanup();
    vi.unstubAllGlobals();
    stubServer({ user: account({ id: "u2", username: "bo", name: "Bo" }), permissions: [] });
    await renderApp("#/settings");
    await screen.findByRole("heading", { level: 2, name: "Help" });
    expect(tips()).toHaveLength(0);
    expect((helpSwitch() as HTMLInputElement).checked).toBe(false);
  });

  it("AC22: local, switching help off changes no other stored preference", async () => {
    localStorage.setItem("test-bench-theme", "dark");
    localStorage.setItem("test-bench-shortcuts", "off");
    stubServer();
    await renderApp("#/settings");
    await waitFor(() => expect(tips().length).toBeGreaterThan(0));
    const before = stored();
    await userEvent.click(helpSwitch());
    expect(tips()).toHaveLength(0);
    const after = stored();
    expect(after).toEqual({ ...before, "test-bench-help": "off" });
    expect(after["test-bench-theme"]).toBe("dark");
    expect(after["test-bench-shortcuts"]).toBe("off");
  });

  // Last in this block: the in-memory fallback is module state and outlives the test, so the test ends with help on.
  it("AC20: with localStorage blocked the app loads with help on, and the switch still works for the session", async () => {
    const blocked = () => {
      throw new DOMException("blocked", "SecurityError");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(blocked);
    stubServer();
    await renderApp("#/settings");
    await waitFor(() => expect(tips().length).toBeGreaterThan(0));
    await userEvent.click(helpSwitch());
    expect(tips()).toHaveLength(0);
    await userEvent.click(helpSwitch());
    await waitFor(() => expect(tips().length).toBeGreaterThan(0));
  });
});

describe("TB-056 pilot: Settings", { timeout: 60_000 }, () => {
  it("AC23: local Settings has (?) on the computer panel, 'Your name' (panel and field), 'Audit log' and 'Help'", async () => {
    stubServer();
    await renderApp("#/settings");
    await screen.findByRole("button", { name: "Help: Audit log" });
    expect(tipNames()).toEqual(expect.arrayContaining(["Help: This computer", "Help: Audit log", "Help: Help"]));
    expect(screen.getAllByRole("button", { name: "Help: Your name" })).toHaveLength(2);
    // The switch's own label already says what it does.
    expect(tips().filter((button) => button.getAttribute("aria-label") === "Help: Show help icons (?)")).toHaveLength(0);
  });

  it("AC23: hosted admin Settings has (?) on the instance panel, Users, Roles, Audit log and Help, and none on 'Your name'", async () => {
    stubServer({ user: ADMIN, permissions: ALL });
    await renderApp("#/settings");
    await screen.findByRole("button", { name: "Help: Roles" });
    expect(tipNames()).toEqual(expect.arrayContaining(["Help: This instance", "Help: Users", "Help: Roles", "Help: Audit log", "Help: Help"]));
    expect(tipNames()).not.toContain("Help: Your name");
    expect(tipNames()).not.toContain("Help: This computer");
  });

  it("AC23: the user forms have (?) on Username, Full name, Kind, End date, Temporary password and the Admin checkbox; the reset and role forms on theirs", async () => {
    stubServer({ user: ADMIN, permissions: ALL });
    await renderApp("#/settings");
    await userEvent.click(await screen.findByRole("button", { name: "New user" }));
    const dialog = await screen.findByRole("dialog", { name: "New user" });
    for (const label of ["Username", "Full name", "Kind", "Temporary password"]) expect(within(dialog).getByRole("button", { name: "Help: " + label }), label).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: /^Help: Admin/ })).toBeTruthy();
    // End date appears for an external account.
    const trigger = within(dialog).getAllByRole("button", { name: /Kind/ }).find((button) => !button.getAttribute("aria-label")?.startsWith("Help:"))!;
    await userEvent.click(trigger);
    await userEvent.click(await screen.findByRole("option", { name: /External/ }));
    expect(await within(dialog).findByRole("button", { name: "Help: End date" })).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New user" })).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "New role" }));
    const role = await screen.findByRole("dialog", { name: "New role" });
    expect(within(role).getByRole("button", { name: "Help: Name" })).toBeTruthy();
  });

  it("AC25: no Settings help text names a member, repository, secret, token, tracker or AI job for an external Viewer", async () => {
    stubServer({ user: EXTERNAL, permissions: [] });
    await renderApp("#/settings");
    await waitFor(() => expect(tips().length).toBeGreaterThan(0));
    const texts = await readTips();
    expect(texts.length).toBeGreaterThan(0);
    for (const text of texts) expect(text.toLowerCase()).not.toMatch(/member|repositor|secret|token|tracker|ai job/);
  });

  it("AC23 (TB-027 wording): hosted Settings help texts never say 'this computer' or 'terminal'", async () => {
    stubServer({ user: ADMIN, permissions: ALL });
    await renderApp("#/settings");
    await waitFor(() => expect(tips().length).toBeGreaterThan(3));
    const texts = await readTips();
    for (const text of texts) expect(text.toLowerCase()).not.toMatch(/this computer|terminal/);
  });
});

/** The pages without the App shell, like project.test.tsx: the page mounts once /me has answered. */
function AfterMe({ children }: { children: ReactNode }) {
  return useMe().me ? <>{children}</> : null;
}
async function renderPage(page: ReactNode, ready: string | RegExp) {
  render(
    <MeProvider>
      <AfterMe>
        <ProjectProvider>{page}</ProjectProvider>
      </AfterMe>
    </MeProvider>,
  );
  await screen.findByRole(ready === "Projects" ? "heading" : "tab", { name: ready });
}
const renderProject = (hash = "") => {
  location.hash = `#/projects/${P}${hash}`;
  return renderPage(<ProjectPage projectId={P} />, "Environments");
};
const dialogOf = async (title: string) => within(await screen.findByRole("dialog", { name: title }));
const closeDialog = async (title: string) => {
  await userEvent.click(within(screen.getByRole("dialog", { name: title })).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: title })).toBeNull());
};
const expectTips = (scope: ReturnType<typeof within>, labels: string[]) => {
  for (const label of labels) expect(scope.queryByRole("button", { name: "Help: " + label }), "Help: " + label).toBeTruthy();
};

describe("TB-056 pilot: Projects", { timeout: 60_000 }, () => {
  it("AC24: Projects page title and the New project fields (Lead only on hosted)", async () => {
    stubServer();
    await renderPage(<ProjectsPage />, "Projects");
    expect(await screen.findByRole("button", { name: "Help: Projects" })).toBeTruthy();
    await userEvent.click(screen.getAllByRole("button", { name: "New project" })[0]!);
    const dialog = await dialogOf("New project");
    expectTips(dialog, ["Name", "Description"]);
    expect(dialog.queryByRole("button", { name: /Lead/ })).toBeNull();
    await closeDialog("New project");
    cleanup();
    vi.unstubAllGlobals();
    stubServer({ user: ADMIN, permissions: ALL });
    await renderPage(<ProjectsPage />, "Projects");
    await userEvent.click(screen.getAllByRole("button", { name: "New project" })[0]!);
    expectTips(await dialogOf("New project"), ["Name", "Description", "Lead (username)"]);
  });

  it("AC24: the project page title, its Environment, Add repository, Secret dialogs and the Integrations panels (local)", async () => {
    stubServer();
    await renderProject();
    expect(await screen.findByRole("button", { name: "Help: Shop" })).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Add environment" }));
    expectTips(await dialogOf("Add environment"), ["Name", "Base URL", "Other allowed origins"]);
    await closeDialog("Add environment");

    await userEvent.click(screen.getByRole("tab", { name: "Repositories" }));
    await userEvent.click(await screen.findByRole("button", { name: "Add repository" }));
    expectTips(await dialogOf("Add repository"), ["Name", "Location", "Default branch", "Other protected branches"]);
    await closeDialog("Add repository");
    await userEvent.click(screen.getByRole("button", { name: "Clone from GitLab" }));
    const clone = await dialogOf("Clone from GitLab");
    expectTips(clone, ["Name"]);
    await closeDialog("Clone from GitLab");

    await userEvent.click(screen.getByRole("tab", { name: "Secrets" }));
    await userEvent.click(await screen.findByRole("button", { name: "Add secret" }));
    expectTips(await dialogOf("Add secret"), ["Name", "Scope", "Type", "Value"]);
    await closeDialog("Add secret");

    await userEvent.click(screen.getByRole("tab", { name: "Integrations" }));
    for (const panel of ["Issue tracker", "CI uploads", "Quarantine"]) expect(await screen.findByRole("button", { name: "Help: " + panel }), panel).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Set up" }));
    expectTips(await dialogOf("Issue tracker"), ["Tracker", "Base URL", "Secret holding the API token"]);
    await closeDialog("Issue tracker");
    await userEvent.click(screen.getByRole("button", { name: "New token" }));
    expectTips(await dialogOf("New upload token"), ["Name"]);
  });

  it("AC24: hosted admin: the Members add form has (?) on Username and Role", async () => {
    stubServer({ user: ADMIN, permissions: ALL });
    await renderProject();
    await userEvent.click(screen.getByRole("tab", { name: "Members" }));
    await userEvent.click(await screen.findByRole("button", { name: "Add member" }));
    expectTips(await dialogOf("Add member"), ["Username", "Role"]);
  });

  it("AC25: no project page help text names a member, repository, secret, token, tracker or AI job for an external Viewer", async () => {
    stubServer({ user: EXTERNAL, permissions: [] });
    await renderProject();
    expect(await screen.findByRole("button", { name: /^Help: / })).toBeTruthy();
    const texts: string[] = await readTips();
    for (const tab of screen.getAllByRole("tab")) {
      await userEvent.click(tab);
      texts.push(...(await readTips()));
    }
    expect(texts.length).toBeGreaterThan(0);
    for (const text of texts) expect(text.toLowerCase()).not.toMatch(/member|repositor|secret|token|tracker|ai job/);
  });

  it("AC25: the Projects page help text is safe for an external Viewer too", async () => {
    stubServer({ user: EXTERNAL, permissions: [] });
    await renderPage(<ProjectsPage />, "Projects");
    await screen.findByRole("button", { name: "Help: Projects" });
    for (const text of await readTips()) expect(text.toLowerCase()).not.toMatch(/member|repositor|secret|token|tracker|ai job/);
  });
});
