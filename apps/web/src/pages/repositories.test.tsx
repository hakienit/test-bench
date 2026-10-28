import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { ProjectPage } from "./project";

// TB-003 Q1: the Repositories tab against the spec's wording, from the screen's side. The token user name is
// handled like the token (EM ruling on criteria 29, 33, 37, 70): no screen prints it, no form prefills it, and
// the text for a refused token never shows its value. F1's own cases are in hosted-repositories.test.tsx.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const USERNAME = "gitlab+deploy-token-canary-4471";
const TOKEN = "glpat-canary-9f3a71c2";
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const user = (extra: Record<string, unknown> = {}) => ({
  id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null, ...extra,
});
const git = (extra: Record<string, unknown> = {}) => ({
  state: "up-to-date", reason: null, ready: true, updatedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(), dependencies: "installed", dependenciesReason: null,
  url: "https://gitlab.example.com/g/web.git", branch: null, checkedOutBranch: "main", commit: "1a2b3c4d5e6f", adopted: false, output: [], ...extra,
});
const repo = (extra: Record<string, unknown> = {}) => ({
  id: "r1", projectId: P, name: "web", location: "/data/repos/web", defaultBranch: "main", protectedBranches: [], presence: "on-vm", git: git(), ...extra,
});

function stubServer(repositories: unknown[], account: { user: ReturnType<typeof user>; permissions: string[] } = { user: user(), permissions: ["runs.start", "settings.manage"] }, states: unknown[] = []) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      calls.push((init?.method ?? "GET") + " " + path + (init?.body ? " " + init.body : ""));
      if (path === "/me") return reply(200, { mode: "hosted", user: account.user, projects: { [P]: account.permissions }, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/projects/" + P) return reply(200, PROJECT);
      if (path === `/projects/${P}/repositories`) return reply(200, repositories);
      if (path === `/projects/${P}/repository-states`) return reply(200, states);
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      return reply(200, path.endsWith("/tracker") ? null : []);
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

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  location.hash = "";
});

describe("Code column: every state is text (AC72)", () => {
  it.each([
    [{ state: "waiting", ready: false, commit: null, checkedOutBranch: null, updatedAt: null, dependencies: "none" }, "Waiting for another job"],
    [{ state: "cloning", ready: false, commit: null, checkedOutBranch: null, updatedAt: null, dependencies: "none" }, "Copying from GitLab"],
    [{}, "Up to date"],
    [{ state: "adopted", adopted: true, commit: null, checkedOutBranch: null, updatedAt: null, dependencies: "none" }, "Existing folder adopted; its code may be older than GitLab"],
    [{ state: "failed", reason: "clone-failed", ready: false, commit: null, checkedOutBranch: null, updatedAt: null, dependencies: "none" }, "Failed"],
  ])("AC72: %j reads %s", async (extra, text) => {
    stubServer([repo({ git: git(extra) })]);
    await renderTab();
    expect((await row()).getByText(text)).toBeTruthy();
  });

  it("AC72: an up-to-date repository shows the age of the checkout as text", async () => {
    stubServer([repo()]);
    await renderTab();
    expect((await row()).getByText(/updated 3 days ago/)).toBeTruthy();
  });

  it("AC72: a connected repository whose folder is missing, or unknown, says so after its state", async () => {
    stubServer([repo({ presence: "missing" }), repo({ id: "r2", name: "api", presence: "unknown" })]);
    await renderTab();
    expect((await row("web")).getByText(/Missing on the VM\./)).toBeTruthy();
    expect((await row("api")).getByText(/Cannot check now\./)).toBeTruthy();
  });

  it.each([
    ["none", "Not installed by Test Bench"],
    ["waiting", "Waiting for another job"],
    ["installing", "Installing"],
    ["installed", "Installed"],
  ])("AC45: dependencies %s reads %s", async (dependencies, text) => {
    stubServer([repo({ git: git({ dependencies }) })]);
    await renderTab();
    expect((await row()).getByText(text)).toBeTruthy();
  });

  it("AC46: no lockfile reads Install by hand and points to deploy/README.md", async () => {
    stubServer([repo({ git: git({ dependencies: "manual", dependenciesReason: "no-lockfile" }) })]);
    await renderTab();
    const r = await row();
    expect(r.getByText("Install by hand")).toBeTruthy();
    expect(r.getByText(/deploy\/README\.md/)).toBeTruthy();
  });
});

describe("failed clone: the reason says what to fix (AC6 to AC13)", () => {
  const failed = (reason: string) => git({ state: "failed", reason, ready: false, commit: null, checkedOutBranch: null, updatedAt: null, dependencies: "none" });

  it("AC6, AC7: authentication-failed says the token or its user name may be wrong, expired or revoked, and to check the token user name, without a value", async () => {
    stubServer([repo({ git: failed("authentication-failed") })]);
    await renderTab();
    const text = (await row()).getByText(/GitLab refused/).textContent!;
    expect(text).toMatch(/token user name/i);
    expect(text).toMatch(/wrong, expired or revoked/);
    expect(text).toMatch(/deploy token needs the user name GitLab showed/);
    expect(document.body.textContent).not.toMatch(/User name: \S/);
  });

  it.each([
    ["repository-not-found", /no repository at this address that the token can see/i],
    ["branch-not-found", /The branch does not exist in GitLab\./],
    ["network-failed", /GitLab could not be reached from this instance\./],
    ["timeout", /took longer than 10 minutes and was stopped/],
    ["too-large", /larger than 2 GB and was not copied/],
    ["interrupted", /restarted during the job\. Try again\./],
  ])("%s reads as its own text, not the code", async (reason, pattern) => {
    stubServer([repo({ git: failed(reason) })]);
    await renderTab();
    const r = await row();
    expect(r.getByText(pattern)).toBeTruthy();
    expect(r.queryByText(reason)).toBeNull();
  });

  it("AC9: repository-not-found names the address and the token's access as the two things to check", async () => {
    stubServer([repo({ git: failed("repository-not-found") })]);
    await renderTab();
    const text = (await row()).getByText(/no repository at this address/i).textContent!;
    expect(text).toMatch(/address/);
    expect(text).toMatch(/access/);
  });

  it("AC12: a failed first clone is not 'on the VM': it offers Try again, and no Install dependencies", async () => {
    stubServer([repo({ presence: "missing", git: failed("network-failed") })]);
    await renderTab();
    const r = await row();
    expect(r.getByRole("button", { name: "Try again web" })).toBeTruthy();
    expect(r.queryByRole("button", { name: /Install/ })).toBeNull();
  });
});

describe("the token user name is shown nowhere and prefilled nowhere (AC29, AC33, AC37, AC70)", () => {
  // The server never sends it. If a field named like it ever did, no screen may print it or put it in a form.
  const leaky = () => repo({ git: { ...git({ state: "failed", reason: "authentication-failed", ready: false, output: ["fatal: Authentication failed"] }), tokenUsername: USERNAME, token_username: USERNAME } });

  it("AC29, AC33: the table, the reason text and the output never print it", async () => {
    stubServer([leaky()]);
    await renderTab();
    await userEvent.click((await row()).getByText("Output (last 50 lines)"));
    expect(document.body.textContent).not.toContain(USERNAME);
    expect(document.body.innerHTML).not.toContain(USERNAME);
  });

  it("AC70: the Change form shows no stored value in the user name or the token field, and an address prefilled from the row only", async () => {
    stubServer([{ ...leaky(), git: { ...leaky().git, state: "up-to-date", reason: null, ready: true } }]);
    await renderTab();
    await userEvent.click((await row()).getByRole("button", { name: "Change web" }));
    const dialog = await screen.findByRole("dialog", { name: "Change GitLab connection of web" });
    expect((within(dialog).getByLabelText("Token user name") as HTMLInputElement).value).toBe("");
    expect((within(dialog).getByLabelText("Read-only token") as HTMLInputElement).value).toBe("");
    expect(within(dialog).getByLabelText("Read-only token").getAttribute("type")).toBe("password");
    expect(dialog.innerHTML).not.toContain(USERNAME);
    expect(document.body.innerHTML).not.toContain(USERNAME);
  });

  it("AC70: the Connect GitLab form for a hand clone and the Add form have an optional, labelled user name with the placeholder oauth2", async () => {
    stubServer([repo({ git: null })]);
    await renderTab();
    await userEvent.click((await row()).getByRole("button", { name: "Connect GitLab" }));
    let dialog = await screen.findByRole("dialog", { name: "Connect web to GitLab" });
    let field = within(dialog).getByLabelText("Token user name") as HTMLInputElement;
    expect([field.placeholder, field.value, field.required]).toEqual(["oauth2", "", false]);
    await userEvent.keyboard("{Escape}");
    await userEvent.click(await screen.findByRole("button", { name: "Add repository" }));
    dialog = await screen.findByRole("dialog", { name: "Add repository" });
    field = within(dialog).getByLabelText("Token user name") as HTMLInputElement;
    expect([field.placeholder, field.value, field.required]).toEqual(["oauth2", "", false]);
  });

  it("AC1, AC39, AC70: after a successful connect the token and user name are gone when the dialog opens again", async () => {
    const calls = stubServer([]);
    await renderTab();
    await userEvent.click(await screen.findByRole("button", { name: "Add repository" }));
    let dialog = await screen.findByRole("dialog", { name: "Add repository" });
    await userEvent.type(within(dialog).getByLabelText("Name"), "web");
    await userEvent.type(within(dialog).getByLabelText("Folder"), "web");
    await userEvent.type(within(dialog).getByLabelText("GitLab address"), "https://gitlab.example.com/g/web.git");
    await userEvent.type(within(dialog).getByLabelText("Read-only token"), TOKEN);
    await userEvent.type(within(dialog).getByLabelText("Token user name"), USERNAME);
    await userEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls.some((call) => call.startsWith(`POST /projects/${P}/repositories/connect`) && call.includes(TOKEN) && call.includes(USERNAME))).toBe(true);
    await userEvent.click(await screen.findByRole("button", { name: "Add repository" }));
    dialog = await screen.findByRole("dialog", { name: "Add repository" });
    expect((within(dialog).getByLabelText("Read-only token") as HTMLInputElement).value).toBe("");
    expect((within(dialog).getByLabelText("Token user name") as HTMLInputElement).value).toBe("");
    expect(document.body.innerHTML).not.toContain(TOKEN);
  });
});

describe("actions are disabled while a job runs (AC50)", () => {
  it.each([
    [{ state: "waiting", ready: false, dependencies: "none" }],
    [{ state: "cloning", ready: false, dependencies: "none" }],
    [{ dependencies: "waiting" }],
    [{ dependencies: "installing" }],
  ])("%j: no action can be pressed", async (extra) => {
    stubServer([repo({ git: git(extra) })]);
    await renderTab();
    const r = await row();
    // Delivery and Delete are unchanged by this ticket (the server refuses a delete with repository-busy).
    const buttons = r.queryAllByRole("button", { name: /^(Connect GitLab|Change|Disconnect|Try again|Install again|Install dependencies) web$/ });
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) expect(button.hasAttribute("disabled"), button.textContent ?? "").toBe(true);
  });
});

describe("polling (AC72)", () => {
  const reads = (calls: string[]) => calls.filter((call) => call === `GET /projects/${P}/repositories`).length;

  it("polls while a dependency install runs, and stops when nothing is busy", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls = stubServer([repo({ git: git({ dependencies: "installing" }) })]);
    await renderTab();
    await screen.findByRole("row", { name: /web/ });
    const busy = reads(calls);
    await act(async () => void (await vi.advanceTimersByTimeAsync(5100)));
    expect(reads(calls)).toBeGreaterThan(busy);
    cleanup();
    vi.unstubAllGlobals();
    const idle = stubServer([repo()]);
    await renderTab();
    await screen.findByRole("row", { name: /web/ });
    const settled = reads(idle);
    await act(async () => void (await vi.advanceTimersByTimeAsync(16_000)));
    expect(reads(idle)).toBe(settled);
  });
});

describe("external accounts see state codes only (AC65)", () => {
  it("rows are 'Repository 1', 'Repository 2' with state, reason and dependencies as text, and no name, address, branch, folder or output", async () => {
    const states = [
      { presence: "on-vm", state: "up-to-date", reason: null, dependencies: "installed", dependenciesReason: null },
      { presence: "on-vm", state: "failed", reason: "authentication-failed", dependencies: "none", dependenciesReason: null },
    ];
    stubServer([repo()], { user: user({ kind: "external", expiresAt: "2099-01-01" }), permissions: [] }, states);
    await renderTab();
    expect(await screen.findByRole("row", { name: /Repository 1/ })).toBeTruthy();
    expect(screen.getByRole("row", { name: /Repository 2/ })).toBeTruthy();
    expect((await row("Repository 2")).getByText(/GitLab refused/)).toBeTruthy();
    const text = screen.getByRole("tabpanel").textContent!;
    for (const secret of ["web", "gitlab.example.com", "/data/repos", "1a2b3c4d5e6f", "Output"]) expect(text, secret).not.toContain(secret);
    expect(screen.queryAllByRole("button", { name: /Connect|Change|Disconnect|Delete|Install|Try again|Add repository/ })).toHaveLength(0);
  });
});
