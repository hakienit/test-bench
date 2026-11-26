import type { ReactNode } from "react";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetAiVerifiedSeen } from "../guidance";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { GettingStarted } from "./setup-checklist";

// TB-002 criteria 1 to 7, 23, 24 for the hosted admin's panel, moved to TB-057's "Getting started" (title, eleven items,
// "N of M done" without the optional AI item, the collapse rule, a failed read shown on its own item). The panel for
// local mode, Members and the other accounts is in tb057a-start.test.tsx.

const P = "11111111-1111-4111-8111-111111111111";
const user = (id: string, username: string, admin = false) => ({
  id, username, name: username, kind: "internal", admin, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null,
});
const ADA = user("22222222-2222-4222-8222-222222222222", "ada", true);
const BOB = user("33333333-3333-4333-8333-333333333333", "bob");
const PERMISSIONS = ["cases.write", "manual.execute", "runs.start", "suites.manage", "settings.manage", "secrets.manage", "integrations.manage", "members.manage"];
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
  cases: unknown[];
  documents: unknown[];
  cycles: unknown[];
  /** Statuses of the project's runs; `GET /runs` filters by the `status` query like the server. */
  runs: string[];
  providers: unknown[];
  /** Path endings that answer 500 until removed from the set. */
  fail: Set<string>;
  /** Path endings whose request never answers. */
  hang: Set<string>;
}
const world = (patch: Partial<World> = {}): World => ({
  project: true, users: [ADA], repositories: [], environments: [], tokens: [], cases: [], documents: [], cycles: [], runs: [], providers: [], fail: new Set(), hang: new Set(), ...patch,
});

/** A hosted instance with the admin signed in; answers like the server for the routes the panel may read. */
function stubServer(w: World) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const [path = "", query = ""] = url.replace("/api/v1", "").split("?");
      calls.push((init?.method ?? "GET") + " " + path + (query ? "?" + query : ""));
      if (path === "/me") return reply(200, { mode: "hosted", user: ADA, projects: w.project ? { [P]: PERMISSIONS } : {}, permissions: [] });
      if ([...w.hang].some((ending) => path.endsWith(ending))) return new Promise<Response>(() => {});
      if ([...w.fail].some((ending) => path.endsWith(ending))) return reply(500, { error: "internal" });
      if (path === "/projects") return reply(200, w.project ? [{ id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }] : []);
      if (path === "/users") return reply(200, w.users);
      if (path === "/agent/providers") return reply(200, w.providers);
      if (path === "/runs") {
        const status = new URLSearchParams(query).get("status");
        const rows = w.runs.filter((run) => run === status);
        return reply(200, { total: rows.length, items: rows.map((run, at) => ({ id: "RUN-" + at, status: run })) });
      }
      if (path.endsWith("/repositories")) return reply(200, w.repositories);
      if (path.endsWith("/environments")) return reply(200, w.environments);
      if (path.endsWith("/ingest-tokens")) return reply(200, w.tokens);
      if (path.endsWith("/cases")) return reply(200, w.cases);
      if (path.endsWith("/documents")) return reply(200, w.documents);
      if (path.endsWith("/cycles")) return reply(200, w.cycles);
      return reply(200, {});
    }),
  );
  return calls;
}

/** The app mounts pages only after /me has answered; so does this render (the hosted rules read the account kind). */
function WhenKnown({ children }: { children: ReactNode }) {
  return useMe().me ? children : null;
}

function renderChecklist(props: { projectId: string | null; suites: number | undefined }) {
  render(
    <MeProvider>
      <WhenKnown>
        <ProjectProvider>
          <GettingStarted {...props} />
        </ProjectProvider>
      </WhenKnown>
    </MeProvider>,
  );
}

const TITLES = [
  "Create a project",
  "Add an environment",
  "Add a repository",
  "Add a suite",
  "Run it once",
  "Write a case by hand",
  "Load a requirements document",
  "Run a manual cycle",
  "Add accounts and roles",
  "Create a CI upload token",
  "Verify an AI engine",
];
const rx = (title: string) => new RegExp("^" + title + "(?: \\(optional\\))?$");
const section = () => screen.getByRole("heading", { level: 2, name: /^Getting started/ }).closest("section")!;
const items = () => within(section()).getAllByRole("listitem");
const titleOf = (li: HTMLElement) => TITLES.find((title) => within(li).queryByText(rx(title)))!;
const ready = () =>
  waitFor(() => {
    expect(items()).toHaveLength(TITLES.length);
    for (const li of items()) expect(within(li).getByText(/^(Done|To do|Could not check)$/)).toBeTruthy();
  });
const step = (title: string) => items().find((li) => titleOf(li) === title)!;
const state = (title: string) => within(step(title)).queryByText(/^(Done|To do|Could not check)$/)?.textContent ?? "none";
const count = (text: string) => within(section()).getByText((_content, element) => element?.tagName === "SPAN" && element.textContent?.trim() === text);

afterEach(() => {
  cleanup();
  resetAiVerifiedSeen();
  vi.unstubAllGlobals();
  localStorage.clear();
  location.hash = "";
});

describe("structure", () => {
  it("AC2, AC24: an h2 'Getting started' over an ordered list of the eleven items in the required order, each with its state as text", async () => {
    stubServer(world());
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    expect(screen.getByRole("heading", { level: 2, name: "Getting started" })).toBeTruthy();
    expect(within(section()).getByRole("list").tagName).toBe("OL");
    expect(items().map(titleOf)).toEqual(TITLES);
    for (const li of items()) expect(within(li).getByText(/^(Done|To do)$/)).toBeTruthy();
  });

  it("AC2: the count follows the counted items; the optional AI item is never part of it", async () => {
    stubServer(world({ users: [ADA, BOB], providers: [{ id: "p", verified: true }] }));
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    // The accounts and the project are done; the AI engine is done too but is not counted: 2 of 10.
    expect(count("2 of 10 done")).toBeTruthy();
    expect(state("Verify an AI engine")).toBe("Done");
  });

  it("AC1: no project: 'Create a project' is to do with a link to Projects, the other items have no link and end with 'Create a project first.' (accounts excepted) and ask for no project request", async () => {
    const calls = stubServer(world({ project: false }));
    renderChecklist({ projectId: null, suites: 0 });
    await ready();
    expect(state("Create a project")).toBe("To do");
    expect(within(step("Create a project")).getByRole("link", { name: "Open Projects" }).getAttribute("href")).toBe("#/projects");
    // Without a project only the project item and the accounts item (Settings needs none) have a link; the accounts text does not ask for a project.
    expect(within(step("Add accounts and roles")).getByRole("link", { name: "Open Settings" }).getAttribute("href")).toBe("#/settings");
    for (const title of TITLES.filter((name) => !["Create a project", "Add accounts and roles"].includes(name))) {
      expect(within(step(title)).queryByRole("link"), title).toBeNull();
      if (title !== "Add accounts and roles") expect(step(title).textContent, title).toContain("Create a project first.");
      expect(state(title), title).toBe("To do");
    }
    expect(count("0 of 10 done")).toBeTruthy();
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
    expect(state("Add a repository")).toBe(expected);
  });

  it("AC73: repository: one ready repository among others is enough", async () => {
    stubServer(world({ repositories: [repo("/srv/web", "old", { presence: "not-runnable" }), repo("/data/repos/old", "gone", { presence: "missing" }), repo("/data/repos/web")] }));
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    expect(state("Add a repository")).toBe("Done");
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
    "Repositories",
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
    const text = step("Add a repository").textContent!;
    for (const part of TEXT) expect(text, part).toContain(part);
    for (const part of GONE) expect(text, part).not.toContain(part);
    expect(state("Add a repository")).toBe(label === "done" ? "Done" : "To do");
  });
});

describe("links (AC6)", () => {
  it("AC6: each step links to the page where it is done", async () => {
    stubServer(world());
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    const links: Array<[string, string, string]> = [
      ["Create a project", "Open Projects", "#/projects"],
      ["Add an environment", "Open Environments", `#/projects/${P}?tab=environments`],
      ["Add a repository", "Open Repositories", `#/projects/${P}?tab=repositories`],
      ["Add a suite", "Open Run suites", "#/run"],
      ["Run it once", "Start a run", "#/run"],
      ["Write a case by hand", "Open Test cases", "#/cases"],
      ["Load a requirements document", "Open Requirement documents", "#/documents"],
      ["Run a manual cycle", "Open Manual QC", "#/manual"],
      ["Add accounts and roles", "Open Settings", "#/settings"],
      ["Create a CI upload token", "Open Integrations", `#/projects/${P}?tab=integrations`],
      ["Verify an AI engine", "Open AI workbench", "#/ai/new"],
    ];
    for (const [title, name, href] of links) expect(within(step(title)).getByRole("link", { name }).getAttribute("href"), title).toBe(href);
  });
});

describe("collapse (AC7, AC24, TB-057 criterion 12)", () => {
  // Everything done, "Run it once" included: the panel collapses to one line.
  const all = () =>
    world({ users: [ADA, BOB], repositories: [repo("/data/repos/web")], environments: [environment], tokens: [token], cases: [{ id: "c", source: "manual" }], documents: [{ id: "d" }], cycles: [{ id: "y" }], runs: ["passed"] });
  const collapsedLine = (done: number, total: number) => screen.findByRole("heading", { level: 2, name: `Getting started: ${done} of ${total} done` });

  it("AC7: 'Run it once' done: one line 'Getting started: N of M done', no list, 'Show steps' collapsed; it opens and closes", async () => {
    stubServer(all());
    renderChecklist({ projectId: P, suites: 1 });
    await collapsedLine(10, 10);
    const show = await screen.findByRole("button", { name: "Show steps" });
    expect(within(section()).queryByRole("list")).toBeNull();
    expect(show.getAttribute("aria-expanded")).toBe("false");

    await userEvent.click(show);
    const hide = await screen.findByRole("button", { name: "Hide steps" });
    expect(hide.getAttribute("aria-expanded")).toBe("true");
    expect(items()).toHaveLength(TITLES.length);
    // aria-controls names the region that opened, and the list is inside it.
    expect(document.getElementById(hide.getAttribute("aria-controls")!)!.contains(within(section()).getByRole("list"))).toBe(true);
    expect(count("10 of 10 done")).toBeTruthy();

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

  it("AC7: while 'Run it once' is to do the list is open and there is no Show steps, whatever else is done", async () => {
    stubServer({ ...all(), runs: [] });
    renderChecklist({ projectId: P, suites: 1 });
    await ready();
    expect(screen.queryByRole("button", { name: /^(Show|Hide) steps$/ })).toBeNull();
    expect(count("9 of 10 done")).toBeTruthy();
  });

  it("AC7: all done but the suite count still unknown shows the loading status, not the collapsed line, so it never flashes open", async () => {
    stubServer(all());
    renderChecklist({ projectId: P, suites: undefined });
    expect(await screen.findByRole("status")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /steps$/ })).toBeNull();
    expect(screen.queryByRole("heading", { level: 2, name: /^Getting started: / })).toBeNull();
  });
});

describe("loading and failure", () => {
  it("while a read is pending the body is a loading status, not the list, so it never flashes open", async () => {
    stubServer(world({ users: [ADA, BOB], repositories: [repo("/data/repos/web")], environments: [environment], tokens: [token], runs: ["passed"], hang: new Set(["/ingest-tokens"]) }));
    renderChecklist({ projectId: P, suites: 1 });
    expect(await screen.findByRole("status")).toBeTruthy();
    // Let every other read answer; the pending one still holds the list back.
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/environments"))).toBe(true));
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith("/users"))).toBe(true));
    expect(within(section()).queryByRole("list")).toBeNull();
    expect(screen.queryByRole("button", { name: /steps$/ })).toBeNull();
    expect(screen.queryByRole("heading", { level: 2, name: /^Getting started: / })).toBeNull();
  });

  it("a failed read shows 'Could not check' with its own Retry on that item only, the other items render, and Retry asks again for that read", async () => {
    const w = world({ users: [ADA, BOB], fail: new Set(["/users"]) });
    const calls = stubServer(w);
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    // No shared error block: the failure is on the item.
    expect(within(section()).queryByRole("alert")).toBeNull();
    expect(state("Add accounts and roles")).toBe("Could not check");
    expect(within(section()).getAllByRole("button", { name: "Retry" })).toHaveLength(1);
    expect(within(step("Add accounts and roles")).getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(state("Create a project")).toBe("Done");
    const before = calls.filter((call) => call === "GET /users").length;
    const others = () => calls.filter((call) => /\/(environments|repositories|cases|documents|cycles|ingest-tokens)$/.test(call)).length;
    const othersBefore = others();

    w.fail.clear();
    await userEvent.click(within(step("Add accounts and roles")).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(state("Add accounts and roles")).toBe("Done"));
    expect(calls.filter((call) => call === "GET /users").length).toBeGreaterThan(before);
    expect(others()).toBe(othersBefore);
  });

  it.each([
    ["/repositories", "Add a repository"],
    ["/environments", "Add an environment"],
    ["/ingest-tokens", "Create a CI upload token"],
  ])("a failed %s read marks %s 'Could not check' and keeps the list", async (ending, title) => {
    stubServer(world({ fail: new Set([ending]) }));
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    expect(state(title)).toBe("Could not check");
    expect(within(step(title)).getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(items()).toHaveLength(TITLES.length);
  });
});

describe("what the checklist reads", () => {
  it("reads each item's list once, never polls, never writes, and the AI engines once", async () => {
    const calls = stubServer(world());
    renderChecklist({ projectId: P, suites: 0 });
    await ready();
    const reads = calls.filter((call) => !["GET /me", "GET /projects"].includes(call)).map((call) => call.replace(/\?.*$/, "")).sort();
    expect(reads).toEqual(
      [
        `GET /projects/${P}/cases`, `GET /projects/${P}/cycles`, `GET /projects/${P}/documents`, `GET /projects/${P}/environments`, `GET /projects/${P}/ingest-tokens`,
        `GET /projects/${P}/repositories`, "GET /agent/providers", "GET /runs", "GET /runs", "GET /users",
      ].sort(),
    );
    expect(calls.every((call) => call.startsWith("GET "))).toBe(true);
  });
});

describe("AC23 (TB-002, superseded by TB-057): no AI wording except the optional AI item", () => {
  it("every item but 'Verify an AI engine' never mentions AI or the Workbench, done or to do", async () => {
    stubServer(world({ users: [ADA, BOB], repositories: [repo("/data/repos/web")], environments: [environment], tokens: [token], cases: [{ id: "c", source: "manual" }], documents: [{ id: "d" }], cycles: [{ id: "y" }] }));
    renderChecklist({ projectId: P, suites: 1 });
    await ready();
    for (const li of items().filter((item) => titleOf(item) !== "Verify an AI engine")) expect(li.textContent, titleOf(li)).not.toMatch(/\bAI\b|Workbench/i);
    expect(step("Verify an AI engine").textContent).toMatch(/\bAI\b/);
    // The folder check is not claimed for every engine (the text engine has no folder).
    expect(step("Verify an AI engine").textContent).not.toMatch(/agent stayed inside its folder/);
  });
});
