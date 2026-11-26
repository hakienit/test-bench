import { cleanup, configure, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../app";
import { resetAiVerifiedSeen } from "../guidance";
import { writePref } from "../storage";

// TB-057 slice 057a, the Getting started panel on Overview (criteria 1 to 7, 9 to 21, 30, 34, 36), through the whole App
// so the Help menu, the focus move and the project switch are the real ones. Every request is recorded; unknown routes answer 404.

configure({ asyncUtilTimeout: 10_000 });

const P = "11111111-1111-4111-8111-111111111111";
const S = "55555555-5555-4555-8555-555555555555";
const account = (id: string, username: string, extra: Record<string, unknown> = {}) => ({
  id, username, name: username, kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null, ...extra,
});
const ADA = account("22222222-2222-4222-8222-222222222222", "ada", { admin: true });
const BOB = account("33333333-3333-4333-8333-333333333333", "bob");
const project = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, name, description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", ...extra });
const PROJECT = project(P, "Shop");
const SAMPLE = project(S, "Sample project", { sample: true });

const MEMBER = ["cases.write", "manual.execute", "runs.start", "defects.write", "ai.use"];
const ALL = [...MEMBER, "suites.manage", "settings.manage", "secrets.manage", "integrations.manage", "members.manage"];
const LEAD = ALL.filter((permission) => permission !== "members.manage");

const ENV = { id: "e1", projectId: P, name: "staging", baseUrl: "https://staging.example.test", allowedOrigins: [] };
const repo = (extra: Record<string, unknown> = {}) => ({ id: "r1", projectId: P, name: "web", location: "/data/repos/web", defaultBranch: "main", protectedBranches: [], presence: "on-vm", git: null, ...extra });
const git = (extra: Record<string, unknown> = {}) => ({ state: "up-to-date", reason: null, ready: true, updatedAt: "2026-01-01T00:00:00Z", dependencies: "installed", dependenciesReason: null, ...extra });
const CASE = { id: "c1", projectId: P, key: "TC-1", title: "Sign in", source: "manual", status: "ready" };
const DOC = { id: "d1", projectId: P, name: "spec.md" };
const CYCLE = { id: "y1", projectId: P, name: "Round 1" };
const TOKEN = { id: "t1", name: "CI", createdAt: "2026-01-01T00:00:00Z", lastUsedAt: null };
const PROVIDER = { id: "claude-text", label: "Claude Code, no tools", agent: "claude", capability: "text", isolation: "tool", available: true, version: "2.1.0", verified: false, detail: "" };

interface World {
  /** Local mode when `user` is null. */
  user: ReturnType<typeof account> | null;
  permissions: string[];
  projects: Array<Record<string, unknown>>;
  suites: number;
  environments: unknown[];
  repositories: unknown[];
  cases: unknown[];
  /** Cases that only runs created (source `auto`): the catalog has them, the case list does not. */
  autoCases: number;
  documents: unknown[];
  cycles: unknown[];
  tokens: unknown[];
  users: unknown[];
  providers: unknown[];
  /** One entry per run, by status; `GET /runs` filters by the `status` query like the server. */
  runs: string[];
  /** Fragments of "path?query" that answer 500. */
  fail: Set<string>;
  sampleStatus: number;
  /** A request whose path contains `fragment` waits for `until` before it answers (a slow read). */
  hold: { fragment: string; until: Promise<void> } | null;
}
const world = (patch: Partial<World> = {}): World => ({
  user: null, permissions: [], projects: [PROJECT], suites: 0, environments: [], repositories: [], cases: [], autoCases: 0, documents: [], cycles: [], tokens: [], users: [ADA], providers: [], runs: [], fail: new Set(), sampleStatus: 201, hold: null, ...patch,
});
const hosted = (user: ReturnType<typeof account>, permissions: string[], patch: Partial<World> = {}) => world({ user, permissions, ...patch });

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const dashboard = (suites: number) => ({
  counts: { failed: 0, flaky: 0, noResult: 0 },
  suites: Array.from({ length: suites }, (_, at) => ({ id: "s" + at, name: "Unit " + at, kind: "vitest", last: null, history: [] })),
  attention: { total: 0, items: [] }, qc: null, recent: [], requirements: { total: 0, covered: 0 },
});

/** Answers like the server for the routes the shell, Overview and the panel read; returns the call log ("GET /path?query"). */
function stub(w: World) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const [path = "", query = ""] = url.replace("/api/v1", "").split("?");
      const full = path + (query ? "?" + query : "");
      calls.push(method + " " + full);
      if (method === "POST" && path === "/sample-project") {
        if (w.sampleStatus !== 201) return reply(w.sampleStatus, { error: "internal" });
        w.projects = [SAMPLE];
        return reply(201, { id: S });
      }
      if (method !== "GET") return reply(404, { error: "not-found" });
      if (path === "/me") {
        const projects = w.projects.length ? Object.fromEntries(w.projects.map((item) => [item.id, w.permissions])) : {};
        return reply(200, w.user ? { mode: "hosted", user: w.user, projects, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
      }
      if (w.hold && full.includes(w.hold.fragment)) await w.hold.until;
      if ([...w.fail].some((part) => full.includes(part))) return reply(500, { error: "internal" });
      if (path === "/projects") return reply(200, w.projects);
      if (path === "/users") return reply(200, w.users);
      if (path === "/live") return reply(200, { active: null, queued: [] });
      if (path === "/agent/providers") return reply(200, w.providers);
      if (path === "/runs") {
        const status = new URLSearchParams(query).get("status");
        const rows = w.runs.filter((run) => !status || run === status);
        return reply(200, { total: rows.length, items: rows.slice(0, Number(new URLSearchParams(query).get("limit") ?? rows.length)).map((run, at) => ({ id: "RUN-" + at, status: run })) });
      }
      const scoped = path.match(/^\/projects\/([^/]+)\/(.+)$/);
      if (scoped) {
        const rows: Record<string, unknown> = {
          dashboard: dashboard(w.suites), environments: w.environments, repositories: w.repositories, cases: w.cases, documents: w.documents, cycles: w.cycles, "ingest-tokens": w.tokens,
          catalog: Array.from({ length: w.autoCases }, (_, at) => ({ key: "CART-" + at, title: "auto " + at, source: "auto" })),
        };
        if (scoped[2]! in rows) return reply(200, rows[scoped[2]!]);
      }
      return reply(404, { error: "not-found" });
    }),
  );
  return calls;
}

async function open(hash = "#/overview") {
  location.hash = hash;
  render(<App />);
  await screen.findByRole("heading", { level: 1, name: "Overview" });
}

const ORDER = [
  "Create a project", "Add an environment", "Add a repository", "Add a suite", "Run it once", "Write a case by hand", "Load a requirements document", "Run a manual cycle",
  "Add accounts and roles", "Create a CI upload token", "Verify an AI engine",
];
const REQUIRED_LOCAL = ORDER.filter((title) => !["Add accounts and roles", "Create a CI upload token"].includes(title));
const rx = (title: string) => new RegExp("^" + title + "(?: \\(optional\\))?$");
const STATE = /^(Done|To do|Could not check)$/;

const panel = () => screen.getByRole("heading", { level: 2, name: "Getting started" }).closest("section")!;
const items = () => within(panel()).getAllByRole("listitem");
const titleOf = (li: HTMLElement) => ORDER.find((title) => within(li).queryByText(rx(title)));
const titles = () => items().map((li) => titleOf(li));
const step = (title: string) => items().find((li) => titleOf(li) === title)!;
const stateOf = (title: string) => within(step(title)).getByText(STATE).textContent;
/** Waits until the panel lists `count` items and every one has its state (nothing is still loading). */
const settled = (count: number) =>
  waitFor(() => {
    const rows = items();
    expect(rows).toHaveLength(count);
    for (const row of rows) expect(within(row).getByText(STATE)).toBeTruthy();
  });
const mainText = () => document.querySelector("main")!.textContent!.replace(/\s+/g, " ");
const primaryLinks = () => within(panel()).queryAllByRole("link").filter((link) => link.classList.contains("bg-accent"));
const read = (calls: string[], pattern: RegExp) => calls.filter((call) => pattern.test(call));
const HIDDEN_LINE = "Getting started is hidden. Show it again from the Help menu (?) in the top bar.";

afterEach(() => {
  cleanup();
  // An engine that read as verified stays Done for the app load; each test is its own load.
  resetAiVerifiedSeen();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  location.hash = "";
  document.documentElement.classList.remove("dark");
});

describe("what the panel lists (criteria 1, 2, 14, 15, 16)", () => {
  it("AC1: local, no project: 'Create a project' is To do with a link to Projects, later items have no link, NoProject and its button stay, the sample button shows once", async () => {
    const calls = stub(world({ projects: [] }));
    await open();
    await settled(REQUIRED_LOCAL.length);
    expect(titles()).toEqual(REQUIRED_LOCAL);
    expect(stateOf("Create a project")).toBe("To do");
    expect(within(step("Create a project")).getByRole("link", { name: "Open Projects" }).getAttribute("href")).toBe("#/projects");
    for (const title of REQUIRED_LOCAL.slice(1)) expect(within(step(title)).queryByRole("link"), title).toBeNull();
    expect(screen.getByText("No project yet. Create one on Projects to start testing.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to Projects" }).getAttribute("href")).toBe("#/projects");
    expect(screen.getAllByRole("button", { name: "Try the sample project" })).toHaveLength(1);
    expect(read(calls, /\/projects\/[^/]+\//)).toEqual([]);
  });

  it("AC2: a project with no environment: 'Add an environment' is To do and links to its tab", async () => {
    stub(world());
    await open();
    await settled(REQUIRED_LOCAL.length);
    expect(stateOf("Add an environment")).toBe("To do");
    expect(within(step("Add an environment")).getByRole("link", { name: "Open Environments" }).getAttribute("href")).toBe(`#/projects/${P}?tab=environments`);
  });

  it("AC14: hosted admin with a project: title 'Getting started', the eight items, the two extras and the AI item in order, 'N of 10', the kept link targets", async () => {
    stub(hosted(ADA, ALL, { providers: [PROVIDER] }));
    await open();
    await settled(ORDER.length);
    expect(titles()).toEqual(ORDER);
    expect(within(panel()).getByText(/^\d+ of 10 done$/).textContent?.trim()).toBe("1 of 10 done");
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
    expect(stateOf("Add accounts and roles")).toBe("To do");
    cleanup();
    stub(hosted(ADA, ALL, { users: [ADA, BOB] }));
    await open();
    await settled(ORDER.length);
    expect(stateOf("Add accounts and roles")).toBe("Done");
  });

  it("AC15: a hosted Member with the default role sees only the four items they can do", async () => {
    stub(hosted(BOB, MEMBER));
    await open();
    await settled(4);
    expect(titles()).toEqual(["Run it once", "Write a case by hand", "Load a requirements document", "Run a manual cycle"]);
  });

  it("AC16: a custom role with only suites.manage sees only 'Add a suite'", async () => {
    stub(hosted(BOB, ["suites.manage"]));
    await open();
    await settled(1);
    expect(titles()).toEqual(["Add a suite"]);
  });
});

describe("done states come from the project's real data (criteria 3 to 6)", () => {
  it("AC3: an environment added elsewhere shows Done when Overview is opened again, without a reload", async () => {
    const w = world();
    stub(w);
    await open();
    await settled(REQUIRED_LOCAL.length);
    expect(stateOf("Add an environment")).toBe("To do");
    w.environments = [ENV];
    location.hash = "#/runs";
    await screen.findByRole("heading", { level: 1, name: "Live runs" });
    location.hash = "#/overview";
    await screen.findByRole("heading", { level: 1, name: "Overview" });
    await waitFor(() => expect(stateOf("Add an environment")).toBe("Done"));
  });

  const ONE: Array<[string, Partial<World>, string]> = [
    ["a repository", { repositories: [repo({ presence: undefined })] }, "Add a repository"],
    ["a suite", { suites: 1 }, "Add a suite"],
    ["a loaded document", { documents: [DOC] }, "Load a requirements document"],
    ["a manual cycle", { cycles: [CYCLE] }, "Run a manual cycle"],
  ];
  it.each(ONE)("AC4: only %s exists: that item is Done and the other three are To do", async (_name, patch, title) => {
    stub(world(patch));
    await open();
    await settled(REQUIRED_LOCAL.length);
    for (const other of ["Add a repository", "Add a suite", "Load a requirements document", "Run a manual cycle"]) expect(stateOf(other), other).toBe(other === title ? "Done" : "To do");
    expect(stateOf("Add an environment")).toBe("To do");
  });

  // The hosted rule kept from TB-003: done only when the runner sees the folder and a GitLab connection, if any, has finished.
  it.each([
    ["on the VM, no connection", repo(), "Done"],
    ["on the VM, GitLab up to date", repo({ git: git() }), "Done"],
    ["on the VM, install failed (the code is there)", repo({ git: git({ dependencies: "failed", dependenciesReason: "install-failed" }) }), "Done"],
    ["connected, still cloning", repo({ presence: "missing", git: git({ state: "cloning", ready: false }) }), "To do"],
    ["on the VM but the clone has not finished", repo({ git: git({ state: "waiting", ready: false }) }), "To do"],
    ["missing on the VM", repo({ presence: "missing" }), "To do"],
    ["cannot check now", repo({ presence: "unknown" }), "To do"],
    ["not runnable on this instance", repo({ presence: "not-runnable" }), "To do"],
    ["no presence at all (a location alone proves nothing)", repo({ presence: undefined }), "To do"],
  ])("AC4: hosted repository %s is %s", async (_name, repository, expected) => {
    stub(hosted(ADA, ALL, { repositories: [repository] }));
    await open();
    await settled(ORDER.length);
    expect(stateOf("Add a repository")).toBe(expected);
  });

  it.each([
    ["queued", "To do"], ["running", "To do"], ["error", "To do"], ["cancelled", "To do"], ["passed", "Done"], ["failed", "Done"],
  ])("AC5: a project whose only run is %s: 'Run it once' is %s", async (status, expected) => {
    const calls = stub(world({ runs: [status] }));
    await open();
    // A finished run collapses the panel to its one line; open it to read the item.
    if (expected === "Done") await userEvent.click(await screen.findByRole("button", { name: "Show steps" }));
    await settled(REQUIRED_LOCAL.length);
    expect(stateOf("Run it once")).toBe(expected);
    // It asks for the two finished statuses, one row each, and never for the unfiltered list.
    expect(read(calls, /^GET \/runs\?(?=.*projectId=)(?=.*status=passed)(?=.*limit=1)/)).toHaveLength(1);
    expect(read(calls, /^GET \/runs\?(?=.*projectId=)(?=.*status=failed)(?=.*limit=1)/)).toHaveLength(1);
    expect(read(calls, /^GET \/runs(\?(?!.*status=)|$)/)).toEqual([]);
  });

  it("AC6: five cases made by runs (source auto) and no hand-written case: 'Write a case by hand' is To do; one manual case makes it Done", async () => {
    stub(world({ autoCases: 5 }));
    await open();
    await settled(REQUIRED_LOCAL.length);
    expect(stateOf("Write a case by hand")).toBe("To do");
    cleanup();
    stub(world({ autoCases: 5, cases: [CASE] }));
    await open();
    await settled(REQUIRED_LOCAL.length);
    expect(stateOf("Write a case by hand")).toBe("Done");
  });
});

describe("Next badge and no primary link in the panel (criterion 7)", () => {
  it.each([
    ["only the project is done", {}, "Add an environment"],
    ["the environment is done", { environments: [ENV] }, "Add a repository"],
    ["a later item is done but the first undone is not", { suites: 1, cases: [CASE] }, "Add an environment"],
  ] as Array<[string, Partial<World>, string]>)("AC7: %s: 'Next' sits on %s and its link is there; no link in the panel is primary (the page keeps one primary)", async (_name, patch, expected) => {
    stub(world(patch));
    await open();
    await settled(REQUIRED_LOCAL.length);
    const next = items().filter((li) => within(li).queryByText("Next"));
    expect(next.map(titleOf)).toEqual([expected]);
    const undone = items().filter((li) => within(li).queryByText("To do")).map(titleOf);
    expect(undone.find((title) => title !== "Verify an AI engine")).toBe(expected);
    // Criterion 7 as decided: the badge marks the item; the link stays secondary, so the page keeps its one primary control.
    expect(within(next[0]!).getAllByRole("link").length).toBeGreaterThan(0);
    expect(primaryLinks()).toEqual([]);
  });
});

describe("hiding and bringing it back (criteria 9 to 12)", () => {
  it("AC9: Hide removes the panel, stores the hidden value and a reload keeps it hidden", async () => {
    stub(world());
    await open();
    await settled(REQUIRED_LOCAL.length);
    await userEvent.click(within(panel()).getByRole("button", { name: "Hide" }));
    await waitFor(() => expect(screen.queryByRole("heading", { level: 2, name: "Getting started" })).toBeNull());
    expect(localStorage.getItem("test-bench-start")).toBe("hidden");
    cleanup();
    await open();
    await screen.findByRole("heading", { level: 2, name: "Needs attention" });
    expect(screen.queryByRole("heading", { level: 2, name: "Getting started" })).toBeNull();
  });

  it("AC10: after Hide the page heading has focus and a status line outside the panel says how to bring it back", async () => {
    stub(world());
    await open();
    await settled(REQUIRED_LOCAL.length);
    await userEvent.click(within(panel()).getByRole("button", { name: "Hide" }));
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector("main h1")));
    const line = await screen.findByText(HIDDEN_LINE);
    expect(line.closest("[aria-live=polite]")).toBeTruthy();
    expect(line.closest("main")).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 2, name: "Getting started" })).toBeNull();
  });

  it("AC11: 'Show getting started' appears in the Help menu only while hidden; choosing it brings the panel back at once and the item goes", async () => {
    stub(world());
    await open();
    await settled(REQUIRED_LOCAL.length);
    const menu = async () => {
      await userEvent.click(screen.getByRole("button", { name: "Help" }));
      return screen.findByRole("menu", { name: "Help" });
    };
    expect(within(await menu()).queryByRole("menuitem", { name: "Show getting started" })).toBeNull();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(within(panel()).getByRole("button", { name: "Hide" }));
    await screen.findByText(HIDDEN_LINE);
    await userEvent.click(within(await menu()).getByRole("menuitem", { name: "Show getting started" }));
    await screen.findByRole("heading", { level: 2, name: "Getting started" });
    expect(localStorage.getItem("test-bench-start")).toBeNull();
    expect(screen.queryByText(HIDDEN_LINE)).toBeNull();
    expect(within(await menu()).queryByRole("menuitem", { name: "Show getting started" })).toBeNull();
  });

  it("AC12: with 'Run it once' done the panel is one collapsed line 'Getting started: N of M done', nothing stored changes, Show steps opens the list", async () => {
    stub(world({ runs: ["passed"] }));
    const before = JSON.stringify(Object.entries(localStorage));
    await open();
    const show = await screen.findByRole("button", { name: "Show steps" });
    await waitFor(() => expect(mainText()).toContain("Getting started: 2 of 8 done"));
    expect(show.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(rx("Add an environment"))).toBeNull();
    expect(screen.getByRole("button", { name: "Hide" })).toBeTruthy();
    expect(JSON.stringify(Object.entries(localStorage))).toBe(before);
    await userEvent.click(show);
    await settled(REQUIRED_LOCAL.length);
    expect(screen.getByRole("button", { name: "Hide steps" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("AC12: the panel stays open until 'Run it once' is done, and is collapsed when that item is not shown and every counted item is done", async () => {
    stub(world());
    await open();
    await settled(REQUIRED_LOCAL.length);
    expect(screen.queryByRole("button", { name: "Show steps" })).toBeNull();
    cleanup();
    stub(hosted(BOB, ["suites.manage"], { suites: 1 }));
    await open();
    await waitFor(() => expect(mainText()).toContain("Getting started: 1 of 1 done"));
    expect(screen.getByRole("button", { name: "Show steps" })).toBeTruthy();
  });
});

describe("a failed read (criterion 13)", () => {
  // [what fails, a fragment of the failing request, the item that cannot be checked, the path that Retry asks again]
  it.each([
    ["the environment list", "/environments", "Add an environment", /^GET \/projects\/[^/]+\/environments$/],
    ["the repository list", "/repositories", "Add a repository", /^GET \/projects\/[^/]+\/repositories$/],
    ["the case list", "/cases", "Write a case by hand", /^GET \/projects\/[^/]+\/cases$/],
    ["the document list", "/documents", "Load a requirements document", /^GET \/projects\/[^/]+\/documents$/],
    ["the cycle list", "/cycles", "Run a manual cycle", /^GET \/projects\/[^/]+\/cycles$/],
    ["the passed-run read", "status=passed", "Run it once", /^GET \/runs\?/],
  ] as Array<[string, string, string, RegExp]>)("AC13: %s answers 500: that item reads 'Could not check' with Retry, the others render, Retry asks only for that read", async (_name, fragment, title, own) => {
    const w = world({ fail: new Set([fragment]) });
    const calls = stub(w);
    await open();
    await settled(REQUIRED_LOCAL.length);
    expect(stateOf(title)).toBe("Could not check");
    for (const other of REQUIRED_LOCAL.filter((name) => name !== title)) expect(stateOf(other), other).toMatch(/^(Done|To do)$/);
    // The shared error block is gone: the failure is shown per item.
    expect(within(panel()).queryByRole("alert")).toBeNull();
    const retry = within(step(title)).getByRole("button", { name: "Retry" });
    const before = { own: read(calls, own).length };
    const others = (log: string[]) => log.filter((call) => !own.test(call) && /\/(environments|repositories|cases|documents|cycles)$/.test(call)).length;
    const othersBefore = others(calls);
    w.fail.clear();
    await userEvent.click(retry);
    await waitFor(() => expect(stateOf(title)).toBe("To do"));
    expect(read(calls, own).length).toBeGreaterThan(before.own);
    expect(others(calls)).toBe(othersBefore);
  });

  it.each([
    ["the account list", "/users", "Add accounts and roles"],
    ["the CI token list", "/ingest-tokens", "Create a CI upload token"],
  ])("AC13: hosted admin, %s answers 500: that item reads 'Could not check' with Retry, the others render", async (_name, fragment, title) => {
    stub(hosted(ADA, ALL, { fail: new Set([fragment]) }));
    await open();
    await settled(ORDER.length);
    expect(stateOf(title)).toBe("Could not check");
    expect(within(step(title)).getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(stateOf("Create a project")).toBe("Done");
  });
});

describe("hosted accounts and what they may read (criteria 17, 18, 19)", () => {
  // Everything the shell and Overview ask for on their own; nothing here belongs to the panel.
  const SHELL = /^GET \/(me|projects|live|projects\/[^/]+\/(dashboard|summary))$/;
  const reads = (calls: string[]) => calls.filter((call) => !SHELL.test(call.replace(/\?.*$/, "")));

  it("AC17: a hosted Viewer sees no panel and no checklist request is made", async () => {
    const calls = stub(hosted(account("44444444-4444-4444-8444-444444444444", "viewer"), []));
    await open();
    await screen.findByRole("heading", { level: 2, name: "Needs attention" });
    expect(screen.queryByRole("heading", { level: 2, name: "Getting started" })).toBeNull();
    expect(reads(calls)).toEqual([]);
  });

  it("AC18: a hosted external account sees no panel and sends no repository, document, CI token or provider request (or any other panel read)", async () => {
    const calls = stub(hosted(account("66666666-6666-4666-8666-666666666666", "client", { kind: "external", expiresAt: "2099-01-01" }), []));
    await open();
    await screen.findByRole("heading", { level: 2, name: "Needs attention" });
    expect(screen.queryByRole("heading", { level: 2, name: "Getting started" })).toBeNull();
    expect(calls.filter((call) => /repositories|documents|ingest-tokens|agent\/providers/.test(call))).toEqual([]);
    expect(reads(calls)).toEqual([]);
  });

  it("TB-002 AC13 kept: a Member's panel reads only what its items need (no users, repositories, environments, tokens or providers)", async () => {
    const calls = stub(hosted(BOB, MEMBER));
    await open();
    await settled(4);
    const paths = reads(calls).map((call) => call.replace(/^GET \/projects\/[^/]+/, "GET ").replace(/\?.*$/, ""));
    expect(new Set(paths)).toEqual(new Set(["GET /runs", "GET /cases", "GET /documents", "GET /cycles"]));
    expect(calls.filter((call) => /\/users$|\/ingest-tokens$|\/repositories$|\/environments$|agent\/providers/.test(call))).toEqual([]);
  });

  it("TB-002 AC13 kept: a Lead asks for the CI tokens (integrations.manage) and never for /users", async () => {
    const calls = stub(hosted(account("77777777-7777-4777-8777-777777777777", "lead"), LEAD));
    await open();
    await settled(REQUIRED_LOCAL.filter((title) => title !== "Verify an AI engine").length);
    expect(read(calls, /\/ingest-tokens$/)).toHaveLength(1);
    expect(read(calls, /\/users$/)).toEqual([]);
    expect(titles()).not.toContain("Add accounts and roles");
  });

  it("AC19: two hosted accounts in one browser: the first hides the panel, the second still sees it, and the first still has it hidden", async () => {
    stub(hosted(ADA, ALL));
    await open();
    await settled(ORDER.length);
    await userEvent.click(within(panel()).getByRole("button", { name: "Hide" }));
    await screen.findByText(HIDDEN_LINE);
    expect(localStorage.getItem("test-bench-start:" + ADA.id)).toBe("hidden");
    expect(localStorage.getItem("test-bench-start")).toBeNull();
    cleanup();
    stub(hosted(BOB, MEMBER));
    await open();
    await settled(4);
    cleanup();
    stub(hosted(ADA, ALL));
    await open();
    await screen.findByRole("heading", { level: 2, name: "Needs attention" });
    expect(screen.queryByRole("heading", { level: 2, name: "Getting started" })).toBeNull();
  });
});

describe("unreadable storage (criterion 20)", () => {
  it.each(["yes", "HIDDEN", "{}", ""])("AC20: a stored value %j that is not 'hidden' shows the panel, and Hide still works", async (value) => {
    localStorage.setItem("test-bench-start", value);
    stub(world());
    await open();
    await settled(REQUIRED_LOCAL.length);
    await userEvent.click(within(panel()).getByRole("button", { name: "Hide" }));
    await screen.findByText(HIDDEN_LINE);
    expect(localStorage.getItem("test-bench-start")).toBe("hidden");
  });

  it("AC20: blocked storage: the panel shows and Hide works for the session", async () => {
    const blocked = () => {
      throw new DOMException("blocked", "SecurityError");
    };
    for (const method of ["getItem", "setItem", "removeItem"] as const) vi.spyOn(Storage.prototype, method).mockImplementation(blocked);
    try {
      stub(world());
      await open();
      await settled(REQUIRED_LOCAL.length);
      await userEvent.click(within(panel()).getByRole("button", { name: "Hide" }));
      await screen.findByText(HIDDEN_LINE);
      expect(screen.queryByRole("heading", { level: 2, name: "Getting started" })).toBeNull();
    } finally {
      // The value lives in the module's memory while storage is blocked; clear it so the next test starts clean.
      writePref("test-bench-start", null);
    }
  });
});

describe("the optional AI item (criterion 21)", () => {
  const verified = { ...PROVIDER, verified: true };
  const AI_CASES: Array<[string, string, string, World]> = [
    ["local with an engine verified", "Done", "1 of 8", world({ providers: [verified] })],
    ["local with none verified", "To do", "1 of 8", world({ providers: [PROVIDER] })],
    ["hosted admin", "To do", "1 of 10", hosted(ADA, ALL, { providers: [PROVIDER] })],
  ];
  it.each(AI_CASES)("AC21: %s: the item is %s and the count is %s", async (_name, expected, count, w) => {
    stub(w);
    await open();
    await settled(w.user ? ORDER.length : REQUIRED_LOCAL.length);
    expect(stateOf("Verify an AI engine")).toBe(expected);
    expect(mainText()).toContain(count + " done");
    if (expected === "To do") expect(within(step("Verify an AI engine")).getByRole("link", { name: "Open AI workbench" }).getAttribute("href")).toBe("#/ai/new");
  });
});

describe("the sample project (criteria 30, 34, 36)", () => {
  it("AC30: 'Try the sample project' posts once, selects the new project and Overview shows the sample notice instead of the panel", async () => {
    const calls = stub(world({ projects: [] }));
    await open();
    await settled(REQUIRED_LOCAL.length);
    await userEvent.click(screen.getByRole("button", { name: "Try the sample project" }));
    await screen.findByText("Sample data");
    expect(calls.filter((call) => call === "POST /sample-project")).toHaveLength(1);
    expect(localStorage.getItem("test-bench-project")).toBe(S);
    expect(screen.getByRole("button", { name: "Project: Sample project" })).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 2, name: "Getting started" })).toBeNull();
    expect(screen.queryByText("No project yet. Create one on Projects to start testing.")).toBeNull();
  });

  it("AC30: a refused call shows its error and leaves the button usable", async () => {
    stub(world({ projects: [], sampleStatus: 500 }));
    await open();
    await settled(REQUIRED_LOCAL.length);
    await userEvent.click(screen.getByRole("button", { name: "Try the sample project" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try the sample project" }).hasAttribute("disabled")).toBe(false);
    expect(screen.getByText("No project yet. Create one on Projects to start testing.")).toBeTruthy();
  });

  it("AC30: with the panel hidden the sample button still shows once, beside the no-project block", async () => {
    localStorage.setItem("test-bench-start", "hidden");
    stub(world({ projects: [] }));
    await open();
    await screen.findByText("No project yet. Create one on Projects to start testing.");
    expect(screen.queryByRole("heading", { level: 2, name: "Getting started" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Try the sample project" })).toHaveLength(1);
  });

  it("AC34: the sample project selected: no panel, a 'Sample data' notice with 'Create your own project'", async () => {
    stub(world({ projects: [SAMPLE] }));
    await open();
    await screen.findByText("Sample data");
    expect(screen.queryByRole("heading", { level: 2, name: "Getting started" })).toBeNull();
    expect(mainText()).toContain("This project holds demo data to look around in. Nothing in it ran on this computer. Delete it on \"Projects\" when you are done.");
    expect(screen.getByRole("link", { name: "Create your own project" }).getAttribute("href")).toBe("#/projects");
  });

  it("AC36: hosted: no 'Try the sample project' button for an admin with or without a project, and no call to the route", async () => {
    const calls = stub(hosted(ADA, ALL, { projects: [] }));
    await open();
    await screen.findByRole("heading", { level: 2, name: "Getting started" });
    expect(screen.queryByRole("button", { name: "Try the sample project" })).toBeNull();
    cleanup();
    stub(hosted(ADA, ALL));
    await open();
    await settled(ORDER.length);
    expect(screen.queryByRole("button", { name: "Try the sample project" })).toBeNull();
    expect(calls.filter((call) => call.includes("sample-project"))).toEqual([]);
  });
});

// ---------------------------------------------------------------- review fixes (M1 to M5, L1, L3, storage)

const providerReads = (calls: string[]) => calls.filter((call) => call === "GET /agent/providers").length;
const goTo = async (hash: string, heading: string) => {
  location.hash = hash;
  await screen.findByRole("heading", { level: 1, name: heading });
};

describe("the engine read happens once per app load (M5)", () => {
  const verified = { ...PROVIDER, verified: true };

  it("M5: a verified engine is read once: Overview, Live runs and Overview again make one GET /agent/providers and the item stays Done", async () => {
    const calls = stub(world({ providers: [verified] }));
    await open();
    await settled(REQUIRED_LOCAL.length);
    expect(stateOf("Verify an AI engine")).toBe("Done");
    await goTo("#/runs", "Live runs");
    await goTo("#/overview", "Overview");
    await settled(REQUIRED_LOCAL.length);
    expect(stateOf("Verify an AI engine")).toBe("Done");
    expect(providerReads(calls)).toBe(1);
  });

  it("M5: an engine that is not verified is read once per app load, not on every Overview visit", async () => {
    const calls = stub(world({ providers: [PROVIDER] }));
    await open();
    await settled(REQUIRED_LOCAL.length);
    expect(stateOf("Verify an AI engine")).toBe("To do");
    await goTo("#/runs", "Live runs");
    await goTo("#/overview", "Overview");
    await settled(REQUIRED_LOCAL.length);
    await goTo("#/history", "Run history");
    await goTo("#/overview", "Overview");
    await settled(REQUIRED_LOCAL.length);
    expect(stateOf("Verify an AI engine")).toBe("To do");
    expect(providerReads(calls)).toBe(1);
  });

  it("M5: after a visit to the AI pages the engines are read again, so a person who verified one returns to Done", async () => {
    const w = world({ providers: [PROVIDER] });
    stub(w);
    await open();
    await settled(REQUIRED_LOCAL.length);
    expect(stateOf("Verify an AI engine")).toBe("To do");
    await goTo("#/ai/new", "AI workbench");
    w.providers = [verified];
    await goTo("#/overview", "Overview");
    await settled(REQUIRED_LOCAL.length);
    await waitFor(() => expect(stateOf("Verify an AI engine")).toBe("Done"));
  });

  it("M5: a failed read shows 'Could not check', remembers nothing, and Retry reads again", async () => {
    const w = world({ providers: [verified], fail: new Set(["/agent/providers"]) });
    const calls = stub(w);
    await open();
    await settled(REQUIRED_LOCAL.length);
    expect(stateOf("Verify an AI engine")).toBe("Could not check");
    const before = providerReads(calls);
    w.fail.clear();
    await userEvent.click(within(step("Verify an AI engine")).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(stateOf("Verify an AI engine")).toBe("Done"));
    expect(providerReads(calls)).toBe(before + 1);
  });
});

describe("links and the primary control (M1)", () => {
  it("M1: the Next item's link is secondary, every other link in the panel is ghost, none is primary", async () => {
    stub(world());
    await open();
    await settled(REQUIRED_LOCAL.length);
    const next = items().find((li) => within(li).queryByText("Next"))!;
    const nextLinks = within(next).getAllByRole("link");
    expect(nextLinks.length).toBeGreaterThan(0);
    for (const link of nextLinks) {
      expect(link.className, "Next link").toContain("border-border-strong");
      expect(link.className, "Next link").not.toContain("bg-accent");
    }
    const others = within(panel()).getAllByRole("link").filter((link) => !next.contains(link));
    expect(others.length).toBeGreaterThan(3);
    for (const link of others) {
      expect(link.className, link.textContent!).toContain("border-transparent");
      expect(link.className, link.textContent!).not.toContain("bg-accent");
    }
  });
});

describe("a hosted admin with no project (M2, M3)", () => {
  it("M2: with the panel hidden Overview still shows 'No project yet' and 'Go to Projects'", async () => {
    localStorage.setItem("test-bench-start:" + ADA.id, "hidden");
    stub(hosted(ADA, ALL, { projects: [] }));
    await open();
    expect(await screen.findByText("No project yet. Create one on Projects to start testing.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to Projects" }).getAttribute("href")).toBe("#/projects");
    expect(screen.queryByRole("heading", { level: 2, name: "Getting started" })).toBeNull();
  });

  it("M3: 'Add accounts and roles' has its 'Open Settings' link, and no other item but 'Create a project' has a link", async () => {
    stub(hosted(ADA, ALL, { projects: [] }));
    await open();
    await settled(ORDER.length);
    expect(within(step("Add accounts and roles")).getByRole("link", { name: "Open Settings" }).getAttribute("href")).toBe("#/settings");
    for (const title of ORDER.filter((name) => !["Create a project", "Add accounts and roles"].includes(name))) expect(within(step(title)).queryByRole("link"), title).toBeNull();
  });
});

describe("a failed dashboard read (M4)", () => {
  it("M4: a project with suites whose dashboard answers 500: 'Add a suite' reads 'Could not check' with Retry, never 'To do' or 'Next'; Retry reads again", async () => {
    const w = world({ suites: 2, fail: new Set(["/dashboard"]) });
    const calls = stub(w);
    await open();
    await waitFor(() => expect(within(step("Add a suite")).getByText(STATE).textContent).toBe("Could not check"), { timeout: 10_000 });
    const suiteStep = step("Add a suite");
    expect(within(suiteStep).queryByText("To do")).toBeNull();
    expect(within(suiteStep).queryByText("Next")).toBeNull();
    expect(within(suiteStep).getByRole("button", { name: "Retry" })).toBeTruthy();
    const before = calls.filter((call) => call.endsWith("/dashboard")).length;
    w.fail.clear();
    await userEvent.click(within(suiteStep).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(stateOf("Add a suite")).toBe("Done"));
    expect(calls.filter((call) => call.endsWith("/dashboard")).length).toBeGreaterThan(before);
  });
});

describe("hand-written cases only (L1)", () => {
  const made = (source: string) => ({ ...CASE, id: "c-" + source, key: "TC-" + source, source });
  it.each([
    ["imported", [made("import")], "To do"],
    ["from AI", [made("ai")], "To do"],
    ["imported, from AI and one by hand", [made("import"), made("ai"), made("manual")], "Done"],
    ["by hand", [made("manual")], "Done"],
  ] as Array<[string, unknown[], string]>)("L1: a project with only cases %s: 'Write a case by hand' is %s", async (_name, cases, expected) => {
    stub(world({ cases }));
    await open();
    await settled(REQUIRED_LOCAL.length);
    expect(stateOf("Write a case by hand")).toBe(expected);
  });
});

describe("Retry shows that it is checking (L3)", () => {
  it("L3: Retry turns the item into 'Checking…' until the answer arrives, then it shows the answer", async () => {
    const w = world({ fail: new Set(["/environments"]), environments: [ENV] });
    stub(w);
    await open();
    await settled(REQUIRED_LOCAL.length);
    expect(stateOf("Add an environment")).toBe("Could not check");
    let release!: () => void;
    w.fail.clear();
    w.hold = { fragment: "/environments", until: new Promise<void>((resolve) => (release = resolve)) };
    await userEvent.click(within(step("Add an environment")).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(within(step("Add an environment")).getByText("Checking…")).toBeTruthy());
    expect(within(step("Add an environment")).queryByText("Could not check")).toBeNull();
    release();
    await waitFor(() => expect(stateOf("Add an environment")).toBe("Done"));
  });
});

describe("storage that refuses a write (storage)", () => {
  it("a quota failure on setItem: Hide still works, and the choice is read back from memory", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    try {
      stub(world());
      await open();
      await settled(REQUIRED_LOCAL.length);
      await userEvent.click(within(panel()).getByRole("button", { name: "Hide" }));
      await screen.findByText(HIDDEN_LINE);
      expect(screen.queryByRole("heading", { level: 2, name: "Getting started" })).toBeNull();
      cleanup();
      await open();
      await screen.findByRole("heading", { level: 2, name: "Needs attention" });
      expect(screen.queryByRole("heading", { level: 2, name: "Getting started" })).toBeNull();
    } finally {
      vi.restoreAllMocks();
      writePref("test-bench-start", null);
    }
  });
});
