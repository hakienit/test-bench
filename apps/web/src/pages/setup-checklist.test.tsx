import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { SetupChecklist } from "./setup-checklist";

// TB-002 criteria 1 to 7, 23, 24: the admin's setup checklist, driven by the existing read routes only.

const P = "11111111-1111-4111-8111-111111111111";
const user = (id: string, username: string, admin = false) => ({
  id, username, name: username, kind: "internal", admin, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null,
});
const ADA = user("22222222-2222-4222-8222-222222222222", "ada", true);
const BOB = user("33333333-3333-4333-8333-333333333333", "bob");
const PERMISSIONS = ["cases.write", "runs.start", "suites.manage", "settings.manage", "secrets.manage", "integrations.manage", "members.manage"];
// Hosted shape (TB-003): where the runner service sees the folder, and the GitLab connection when there is one.
const repo = (location: string, name = "web", extra: Record<string, unknown> = {}) => ({
  id: "r-" + location, projectId: P, name, location, defaultBranch: "main", protectedBranches: [], presence: "on-vm", git: null, ...extra,
});
const connected = (git: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  repo("/data/repos/web", "web", { git: { state: "up-to-date", reason: null, ready: true, updatedAt: "2026-01-01T00:00:00Z", dependencies: "installed", dependenciesReason: null, ...git }, ...extra });
const environment = { id: "e1", projectId: P, name: "staging", baseUrl: "https://staging.example.test", allowedOrigins: [] };
const token = { id: "t1", name: "CI", createdAt: "2026-01-01T00:00:00Z", lastUsedAt: null };

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

interface World {
  project: boolean;
  users: unknown[];
  repositories: unknown[];
  environments: unknown[];
  tokens: unknown[];
  /** Path endings that answer 500 until removed from the set. */
  fail: Set<string>;
  /** Path endings whose request never answers. */
  hang: Set<string>;
}
const world = (patch: Partial<World> = {}): World => ({ project: true, users: [ADA], repositories: [], environments: [], tokens: [], fail: new Set(), hang: new Set(), ...patch });

/** A hosted instance with the admin signed in; answers like the server for the routes the checklist may read. */
function stubServer(w: World) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      calls.push((init?.method ?? "GET") + " " + path);
      if (path === "/me") return reply(200, { mode: "hosted", user: ADA, projects: w.project ? { [P]: PERMISSIONS } : {}, permissions: [] });
      if ([...w.hang].some((ending) => path.endsWith(ending))) return new Promise<Response>(() => {});
      if ([...w.fail].some((ending) => path.endsWith(ending))) return reply(500, { error: "internal" });
      if (path === "/projects") return reply(200, w.project ? [{ id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }] : []);
      if (path === "/users") return reply(200, w.users);
      if (path.endsWith("/repositories")) return reply(200, w.repositories);
      if (path.endsWith("/environments")) return reply(200, w.environments);
      if (path.endsWith("/ingest-tokens")) return reply(200, w.tokens);
      return reply(200, {});
    }),
  );
  return calls;
}

function renderChecklist(props: { projectId: string | null; suites: number | undefined }) {
  render(
    <MeProvider>
      <ProjectProvider>
        <SetupChecklist {...props} />
      </ProjectProvider>
    </MeProvider>,
  );
}

const section = () => screen.getByRole("heading", { level: 2, name: "Set up this instance" }).closest("section")!;
const items = () => within(section()).getAllByRole("listitem");
const ready = () => waitFor(() => expect(items()).toHaveLength(6));
const step = (title: string) => items().find((li) => within(li).queryByText(title))!;
const state = (title: string) => (within(step(title)).queryByText("Done") ? "Done" : within(step(title)).queryByText("To do") ? "To do" : "none");

const TITLES = [
  "Add accounts and roles",
  "Create a project",
  "Connect the repository",
  "Add an environment",
  "Add a suite",
  "Create a CI upload token",
];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  location.hash = "";
});

describe("structure", () => {
  it("AC2, AC24: an h2 'Set up this instance' over an ordered list of six steps in the required order, each with its state as text", async () => {
    stubServer(world());
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    expect(screen.getByRole("heading", { level: 2, name: "Set up this instance" })).toBeTruthy();
    const list = within(section()).getByRole("list");
    expect(list.tagName).toBe("OL");
    expect(items().map((li) => within(li).getByText(new RegExp("^(" + TITLES.join("|") + ")$")).textContent)).toEqual(TITLES);
    for (const li of items()) expect(within(li).getByText(/^(Done|To do)$/)).toBeTruthy();
  });

  it("AC2: the aside counts the done steps", async () => {
    stubServer(world({ users: [ADA, BOB] }));
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    // Users and the project are done; the repository, environment, suite and token are not.
    expect(within(section()).getByText("2 of 6 done")).toBeTruthy();
  });

  it("AC1: no project: 'Create a project' is to do with a link to Projects, steps 3 to 6 have no link, end with 'Create a project first.' and ask for no project request", async () => {
    const calls = stubServer(world({ project: false }));
    renderChecklist({ projectId: null, suites: 0 });
    await ready();
    expect(state("Create a project")).toBe("To do");
    expect(within(step("Create a project")).getByRole("link", { name: "Go to Projects" }).getAttribute("href")).toBe("#/projects");
    expect(within(step("Add accounts and roles")).getByRole("link", { name: "Open Settings" }).getAttribute("href")).toBe("#/settings");
    for (const title of TITLES.slice(2)) {
      expect(within(step(title)).queryByRole("link"), title).toBeNull();
      expect(step(title).textContent, title).toMatch(/ Create a project first\.$/);
      expect(state(title), title).toBe("To do");
    }
    expect(within(section()).getByText("0 of 6 done")).toBeTruthy();
    expect(calls.filter((call) => /\/projects\/[^/]+\//.test(call))).toEqual([]);
  });
});

describe("done states come only from existing data (AC3)", () => {
  it("AC3: accounts: done only when a user other than the signed-in admin exists", async () => {
    stubServer(world({ users: [ADA] }));
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    expect(state("Add accounts and roles")).toBe("To do");
    cleanup();
    stubServer(world({ users: [ADA, BOB] }));
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    expect(state("Add accounts and roles")).toBe("Done");
  });

  it("AC3: project: done when the project list is not empty", async () => {
    stubServer(world());
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    expect(state("Create a project")).toBe("Done");
  });

  // TB-003 criterion 73: done only when the runner sees the folder and a GitLab connection (if any) has finished.
  it.each([
    ["on the VM, not connected (hand clone)", repo("/data/repos/web"), "Done"],
    ["on the VM, GitLab up to date", connected({}), "Done"],
    ["on the VM, adopted folder", connected({ state: "adopted" }), "Done"],
    ["on the VM, install failed (the code is there)", connected({ dependencies: "failed", dependenciesReason: "install-failed" }), "Done"],
    ["connected, still cloning", connected({ state: "cloning", ready: false }, { presence: "missing" }), "To do"],
    ["connected, waiting", connected({ state: "waiting", ready: false }), "To do"],
    ["a failed first clone", connected({ state: "failed", reason: "authentication-failed", ready: false }), "To do"],
    ["a failed first clone whose folder somehow exists", connected({ state: "failed", reason: "clone-failed", ready: false }), "To do"],
    ["missing on the VM", repo("/data/repos/web", "web", { presence: "missing" }), "To do"],
    ["cannot check now", repo("/data/repos/web", "web", { presence: "unknown" }), "To do"],
    ["not runnable on this instance", repo("/srv/web", "web", { presence: "not-runnable" }), "To do"],
    ["a location that starts with /data/repos but the folder is not seen", repo("/data/repos/web", "web", { presence: "missing", git: null }), "To do"],
    ["no presence field at all (a location alone proves nothing)", { ...repo("/data/repos/web"), presence: undefined }, "To do"],
  ])("AC73: repository %s is %s", async (_label, repository, expected) => {
    stubServer(world({ repositories: [repository] }));
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    expect(state("Connect the repository")).toBe(expected);
  });

  it("AC73: repository: one ready repository among others is enough", async () => {
    stubServer(world({ repositories: [repo("/srv/web", "old", { presence: "not-runnable" }), repo("/data/repos/old", "gone", { presence: "missing" }), repo("/data/repos/web")] }));
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    expect(state("Connect the repository")).toBe("Done");
  });

  it("AC3: environment: zero is to do, one is done", async () => {
    stubServer(world());
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    expect(state("Add an environment")).toBe("To do");
    cleanup();
    stubServer(world({ environments: [environment] }));
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    expect(state("Add an environment")).toBe("Done");
  });

  it("AC3: suite: follows the suite count passed in", async () => {
    stubServer(world());
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    expect(state("Add a suite")).toBe("To do");
    cleanup();
    stubServer(world());
    renderChecklist({ projectId: P, suites: 1 });
    await ready();
    expect(state("Add a suite")).toBe("Done");
  });

  it("AC3: CI upload token: zero is to do, one is done", async () => {
    stubServer(world());
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    expect(state("Create a CI upload token")).toBe("To do");
    cleanup();
    stubServer(world({ tokens: [token] }));
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    expect(state("Create a CI upload token")).toBe("Done");
  });
});

describe("repository step text (AC73)", () => {
  const TEXT = [
    "Connect GitLab",
    "Repositories tab",
    "https address",
    "read-only token",
    "/data/repos/<folder>",
    "installs its dependencies",
    "Already on the VM",
    "Running suites on a hosted instance",
  ];
  const GONE = [
    "Test Bench cannot check that the folder exists",
    "cannot check that the folder",
    "ask whoever operates the VM",
    "Whoever operates the VM",
    "prepare step",
  ];

  it.each([
    ["to do", []],
    ["done", [repo("/data/repos/web")]],
  ])("AC73: the text says Connect GitLab and drops the operator and 'cannot confirm' wording when the step is %s", async (label, repositories) => {
    stubServer(world({ repositories }));
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    const text = step("Connect the repository").textContent!;
    for (const part of TEXT) expect(text, part).toContain(part);
    for (const part of GONE) expect(text, part).not.toContain(part);
    expect(state("Connect the repository")).toBe(label === "done" ? "Done" : "To do");
  });
});

describe("links (AC6)", () => {
  it("AC6: each step links to the page where it is done", async () => {
    stubServer(world());
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    const links: Array<[string, string, string]> = [
      ["Add accounts and roles", "Open Settings", "#/settings"],
      ["Create a project", "Go to Projects", "#/projects"],
      ["Connect the repository", "Open Repositories", `#/projects/${P}?tab=repositories`],
      ["Add an environment", "Open Environments", `#/projects/${P}?tab=environments`],
      ["Add a suite", "Open Run suites", "#/run"],
      ["Create a CI upload token", "Open Integrations", `#/projects/${P}?tab=integrations`],
    ];
    for (const [title, name, href] of links) expect(within(step(title)).getByRole("link", { name }).getAttribute("href"), title).toBe(href);
  });
});

describe("collapse (AC7, AC24)", () => {
  const all = () => world({ users: [ADA, BOB], repositories: [repo("/data/repos/web")], environments: [environment], tokens: [token] });

  it("AC7: all six done: one line 'Every step is done.', no list, 'Show steps' collapsed; it opens and closes", async () => {
    stubServer(all());
    renderChecklist({ projectId: P, suites: 1 });
    const show = await screen.findByRole("button", { name: "Show steps" });
    expect(within(section()).getByText("Every step is done.")).toBeTruthy();
    expect(within(section()).getByText("6 of 6 done")).toBeTruthy();
    expect(within(section()).queryByRole("list")).toBeNull();
    expect(show.getAttribute("aria-expanded")).toBe("false");

    await userEvent.click(show);
    const hide = await screen.findByRole("button", { name: "Hide steps" });
    expect(hide.getAttribute("aria-expanded")).toBe("true");
    expect(items()).toHaveLength(6);
    // aria-controls names the region that opened, and the list is inside it.
    expect(document.getElementById(hide.getAttribute("aria-controls")!)!.contains(within(section()).getByRole("list"))).toBe(true);

    await userEvent.click(hide);
    expect(await screen.findByRole("button", { name: "Show steps" })).toBeTruthy();
    expect(within(section()).queryByRole("list")).toBeNull();
  });

  it("AC7: a new visit collapses it again (nothing is remembered)", async () => {
    stubServer(all());
    renderChecklist({ projectId: P, suites: 1 });
    await userEvent.click(await screen.findByRole("button", { name: "Show steps" }));
    await screen.findByRole("button", { name: "Hide steps" });
    cleanup();
    stubServer(all());
    renderChecklist({ projectId: P, suites: 1 });
    expect(await screen.findByRole("button", { name: "Show steps" })).toBeTruthy();
    expect(localStorage.length).toBe(0);
  });

  it("AC7: while a step is to do there is no toggle and the list is open", async () => {
    stubServer({ ...all(), tokens: [] });
    renderChecklist({ projectId: P, suites: 1 });
    await ready();
    expect(screen.queryByRole("button", { name: /^(Show|Hide) steps$/ })).toBeNull();
    expect(within(section()).queryByText("Every step is done.")).toBeNull();
    expect(within(section()).getByText("5 of 6 done")).toBeTruthy();
  });

  it("AC7: all done but the suite count still unknown shows the loading status, not the collapsed line, so it never flashes open", async () => {
    stubServer(all());
    renderChecklist({ projectId: P, suites: undefined });
    expect(await screen.findByRole("status")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /steps$/ })).toBeNull();
    expect(screen.queryByText("Every step is done.")).toBeNull();
  });
});

describe("loading and failure", () => {
  it("while a read is pending the body is a loading status, not the list, so it never flashes open", async () => {
    stubServer(world({ users: [ADA, BOB], repositories: [repo("/data/repos/web")], environments: [environment], tokens: [token], hang: new Set(["/ingest-tokens"]) }));
    renderChecklist({ projectId: P, suites: 1 });
    expect(await screen.findByRole("status")).toBeTruthy();
    // Let every other read answer; the pending one still holds the list back.
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/environments"))).toBe(true));
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/users"))).toBe(true));
    expect(within(section()).queryByRole("list")).toBeNull();
    expect(screen.queryByRole("button", { name: /steps$/ })).toBeNull();
    expect(within(section()).queryByText("Every step is done.")).toBeNull();
  });

  it("a failed read shows the error block with Retry above the list, that step is to do, and Retry asks again", async () => {
    const w = world({ users: [ADA, BOB], fail: new Set(["/users"]) });
    const calls = stubServer(w);
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    const alert = within(section()).getByRole("alert");
    expect(within(alert).getByRole("button", { name: "Retry" })).toBeTruthy();
    // The alert comes before the list in the document.
    expect(alert.compareDocumentPosition(within(section()).getByRole("list")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(state("Add accounts and roles")).toBe("To do");
    const before = calls.filter((call) => call === "GET /users").length;

    w.fail.clear();
    await userEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(calls.filter((call) => call === "GET /users").length).toBeGreaterThan(before));
    await waitFor(() => expect(state("Add accounts and roles")).toBe("Done"));
    expect(within(section()).queryByRole("alert")).toBeNull();
  });

  it.each(["/repositories", "/environments", "/ingest-tokens"])("a failed %s read shows the error block and keeps the list", async (ending) => {
    stubServer(world({ fail: new Set([ending]) }));
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    expect(within(section()).getByRole("alert")).toBeTruthy();
    expect(within(section()).getByRole("button", { name: "Retry" })).toBeTruthy();
  });
});

describe("what the checklist reads", () => {
  it("reads users, repositories, environments and tokens once, never polls, and asks for nothing else", async () => {
    const calls = stubServer(world());
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    const reads = calls.filter((call) => !["GET /me", "GET /projects"].includes(call)).sort();
    expect(reads).toEqual([`GET /projects/${P}/environments`, `GET /projects/${P}/ingest-tokens`, `GET /projects/${P}/repositories`, "GET /users"]);
    expect(calls.every((call) => call.startsWith("GET "))).toBe(true);
  });
});

describe("AC23: no AI or Workbench wording", () => {
  it("never mentions AI or the Workbench, done or to do", async () => {
    stubServer(world({ users: [ADA, BOB], repositories: [repo("/data/repos/web")], environments: [environment], tokens: [token] }));
    renderChecklist({ projectId: P, suites: 1 });
    await userEvent.click(await screen.findByRole("button", { name: "Show steps" }));
    await ready();
    expect(section().textContent).not.toMatch(/\bAI\b|Workbench/);
  });
});
