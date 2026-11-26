import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { ProjectProvider, useProject } from "../project-context";
import { OverviewPage } from "./overview";

// TB-002 criteria 1, 2, 9 to 13, 22, 23: Overview by role. Only the first-load requests are watched; the page polls every 5 s.

const P = "11111111-1111-4111-8111-111111111111";
const user = (username: string, extra: Record<string, unknown> = {}) => ({
  id: "id-" + username, username, name: username, kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null, ...extra,
});
const ADMIN = user("ada", { admin: true });
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const ALL = ["cases.write", "runs.start", "suites.manage", "settings.manage", "secrets.manage", "integrations.manage", "members.manage"];
const RUNS_ONLY = ["runs.start"];
const SUITES_ONLY = ["suites.manage"];
const SUITE = { id: "s1", name: "Unit", kind: "vitest", last: null, history: [] };
const RUN = { id: "RUN-20260101T000000Z-AAAAAAAA", label: "Unit", status: "passed", total: 1, passed: 1, failed: 0, createdAt: "2026-01-01T00:00:00Z" };
const dashboard = (suites: unknown[], recent: unknown[] = []) => ({
  counts: { failed: 0, flaky: 0, noResult: 0 }, suites, attention: { total: 0, items: [] }, qc: null, recent, requirements: { total: 0, covered: 0 },
});

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type Account = { kind: "local" } | { kind: "hosted"; user: ReturnType<typeof user>; permissions: string[]; project?: boolean };

/** Answers like the server; every call is recorded. */
function stubServer(account: Account, data: ReturnType<typeof dashboard>) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      calls.push((init?.method ?? "GET") + " " + path);
      const hasProject = account.kind === "local" || account.project !== false;
      if (path === "/me")
        return reply(200, account.kind === "local" ? { mode: "local", user: null, projects: null, permissions: [] } : { mode: "hosted", user: account.user, projects: hasProject ? { [P]: account.permissions } : {}, permissions: [] });
      if (path === "/projects") return reply(200, hasProject ? [PROJECT] : []);
      if (path === `/projects/${P}/dashboard`) return reply(200, data);
      if (path === "/users") return reply(200, [ADMIN]);
      if (/\/(repositories|environments|ingest-tokens)$/.test(path)) return reply(200, []);
      return reply(200, {});
    }),
  );
  return calls;
}

function renderOverview() {
  const view = render(
    <MeProvider>
      <ProjectProvider>
        <OverviewPage />
      </ProjectProvider>
    </MeProvider>,
  );
  return view;
}

const CHECKLIST = { level: 2 as const, name: "Set up this instance" };
const onboarding = (text: string) => screen.getByText(text).closest("section")!;
const links = (root: HTMLElement) => within(root).queryAllByRole("link").map((link) => [link.textContent?.trim(), link.getAttribute("href")]);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  location.hash = "";
});

describe("admin checklist (AC1, AC2)", () => {
  it("AC1: hosted admin with no project sees the checklist with 'Create a project' instead of the NoProject sentence", async () => {
    const calls = stubServer({ kind: "hosted", user: ADMIN, permissions: ALL, project: false }, dashboard([]));
    renderOverview();
    expect(await screen.findByRole("heading", CHECKLIST)).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "Overview" })).toBeTruthy();
    expect(await screen.findByText("Create a project")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to Projects" }).getAttribute("href")).toBe("#/projects");
    expect(screen.queryByText(/No project yet/)).toBeNull();
    expect(calls.filter((call) => /\/projects\/[^/]+\//.test(call))).toEqual([]);
  });

  it("AC1: while the project list loads there is only the loading status, never the checklist or the sentence", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.endsWith("/me") ? reply(200, { mode: "hosted", user: ADMIN, projects: {}, permissions: [] }) : new Promise<Response>(() => {}))));
    renderOverview();
    expect(await screen.findByRole("status")).toBeTruthy();
    expect(screen.queryByRole("heading", CHECKLIST)).toBeNull();
    expect(screen.queryByText(/No project yet/)).toBeNull();
  });

  it("AC2: hosted admin with a project sees the checklist above the dashboard", async () => {
    stubServer({ kind: "hosted", user: ADMIN, permissions: ALL }, dashboard([SUITE]));
    renderOverview();
    const heading = await screen.findByRole("heading", CHECKLIST);
    const attention = await screen.findByRole("heading", { name: "Needs attention" });
    expect(heading.compareDocumentPosition(attention) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The dashboard's suite count feeds step 5.
    await waitFor(() => expect(within(heading.closest("section")!).getAllByRole("listitem")).toHaveLength(6));
    const suiteStep = within(heading.closest("section")!).getAllByRole("listitem").find((li) => within(li).queryByText("Add a suite"))!;
    expect(within(suiteStep).getByText("Done")).toBeTruthy();
  });
});

describe("no checklist and no admin-only request for anyone else (AC13, AC12)", () => {
  const accounts: Array<[string, Account]> = [
    ["Lead", { kind: "hosted", user: user("lead"), permissions: ALL.filter((p) => p !== "members.manage") }],
    ["Member", { kind: "hosted", user: user("member"), permissions: ["cases.write", "runs.start", "suites.manage"] }],
    ["Viewer", { kind: "hosted", user: user("viewer"), permissions: [] }],
    ["external account", { kind: "hosted", user: user("client", { kind: "external", expiresAt: "2099-01-01" }), permissions: [] }],
  ];

  it.each(accounts)("AC13: %s gets no checklist and no request to /users, /repositories or /ingest-tokens", async (_name, account) => {
    const calls = stubServer(account, dashboard([SUITE]));
    renderOverview();
    await screen.findByRole("heading", { name: "Needs attention" });
    expect(screen.queryByRole("heading", CHECKLIST)).toBeNull();
    expect(screen.queryByText("Create a CI upload token")).toBeNull();
    expect(calls.filter((call) => /\/users$|\/repositories$|\/ingest-tokens$/.test(call))).toEqual([]);
  });

  it("AC13: a non-admin with no project keeps the NoProject sentence, no checklist, no link, no admin request", async () => {
    const calls = stubServer({ kind: "hosted", user: user("loner"), permissions: [], project: false }, dashboard([]));
    renderOverview();
    expect(await screen.findByText("No project yet. Ask an admin to add you to one.")).toBeTruthy();
    expect(screen.queryByRole("heading", CHECKLIST)).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
    expect(calls.filter((call) => /\/users$/.test(call))).toEqual([]);
  });

  it("AC12: an external account sees no repository, token, member or /data/repos text on the page", async () => {
    stubServer({ kind: "hosted", user: user("client", { kind: "external", expiresAt: "2099-01-01" }), permissions: [] }, dashboard([SUITE]));
    const { container } = renderOverview();
    await screen.findByRole("heading", { name: "Needs attention" });
    expect(container.textContent).not.toMatch(/repositor|token|member|\/data\/repos/i);
  });
});

describe("the no-runs block by role (AC9, AC10, AC11)", () => {
  const OVERVIEW_TEXT = {
    withSuites: "No runs yet. Run Unit to set a baseline.",
    noPermission: "No runs yet. Runs are started by someone with permission to run suites.",
    noSuites: "No suites yet. Add one to run tests from Test Bench.",
    askLead: "No suites yet. Ask a Lead or an admin to add one.",
    askLeadNoRun: "No suites yet. Ask a Lead or an admin to add one. Runs are started by someone with permission to run suites.",
  };
  const member = (permissions: string[]): Account => ({ kind: "hosted", user: user("someone"), permissions });
  const readerLinks = [["Run history", "#/history"], ["Test cases", "#/cases"]];

  it("AC9: suites and runs.start: unchanged text and primary 'Run suites'", async () => {
    stubServer(member(RUNS_ONLY), dashboard([SUITE]));
    renderOverview();
    await screen.findByText(OVERVIEW_TEXT.withSuites);
    expect(links(onboarding(OVERVIEW_TEXT.withSuites))).toEqual([["Run suites", "#/run"]]);
  });

  it("AC10: suites and no runs.start: says runs are started by someone with permission, points to Run history and Test cases, no Run suites button anywhere", async () => {
    stubServer(member([]), dashboard([SUITE]));
    const { container } = renderOverview();
    await screen.findByText(OVERVIEW_TEXT.noPermission);
    expect(links(onboarding(OVERVIEW_TEXT.noPermission))).toEqual(readerLinks);
    expect(within(container).queryByRole("link", { name: /Run suites/ })).toBeNull();
    expect(within(container).queryByRole("button", { name: /Run suites/ })).toBeNull();
  });

  it("AC10: without runs.start the header has no 'Run suites' even when runs exist; 'Open latest run' stays", async () => {
    stubServer(member([]), dashboard([SUITE], [RUN]));
    renderOverview();
    expect(await screen.findByRole("link", { name: "Open latest run" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Run suites/ })).toBeNull();
  });

  it("AC10: with runs.start the header 'Run suites' link is there", async () => {
    stubServer(member(RUNS_ONLY), dashboard([SUITE], [RUN]));
    renderOverview();
    expect((await screen.findByRole("link", { name: "Run suites" })).getAttribute("href")).toBe("#/run");
  });

  it("AC11: no suites and suites.manage: unchanged text and 'Add a suite'", async () => {
    stubServer(member(SUITES_ONLY), dashboard([]));
    renderOverview();
    await screen.findByText(OVERVIEW_TEXT.noSuites);
    expect(links(onboarding(OVERVIEW_TEXT.noSuites))).toEqual([["Add a suite", "#/run"]]);
  });

  it("AC11: no suites, runs.start but no suites.manage: asks a Lead or an admin and shows no 'Add a suite' and no action", async () => {
    stubServer(member(RUNS_ONLY), dashboard([]));
    renderOverview();
    await screen.findByText(OVERVIEW_TEXT.askLead);
    expect(links(onboarding(OVERVIEW_TEXT.askLead))).toEqual([]);
    expect(screen.queryByRole("link", { name: "Add a suite" })).toBeNull();
  });

  it("AC10, AC11: no suites and neither permission: both sentences, Run history and Test cases", async () => {
    stubServer(member([]), dashboard([]));
    renderOverview();
    await screen.findByText(OVERVIEW_TEXT.askLeadNoRun);
    expect(links(onboarding(OVERVIEW_TEXT.askLeadNoRun))).toEqual(readerLinks);
    expect(screen.queryByRole("link", { name: "Add a suite" })).toBeNull();
    expect(screen.queryByRole("link", { name: /Run suites/ })).toBeNull();
  });

  it("AC23: none of the onboarding sentences mentions AI or the Workbench", () => {
    for (const text of Object.values(OVERVIEW_TEXT)) expect(text).not.toMatch(/\bAI\b|Workbench/);
  });
});

describe("local mode is unchanged (AC22)", () => {
  it("with a suite and no runs: today's sentence, the primary in the block and the header link, no checklist, no admin request", async () => {
    const calls = stubServer({ kind: "local" }, dashboard([SUITE]));
    renderOverview();
    await screen.findByText("No runs yet. Run Unit to set a baseline.");
    expect(links(onboarding("No runs yet. Run Unit to set a baseline."))).toEqual([["Run suites", "#/run"]]);
    expect(screen.getAllByRole("link", { name: "Run suites" })).toHaveLength(2);
    expect(screen.queryByRole("heading", CHECKLIST)).toBeNull();
    expect(calls.filter((call) => /\/users$|\/repositories$|\/ingest-tokens$|\/environments$/.test(call))).toEqual([]);
  });

  it("with no suite: today's sentence and 'Add a suite'", async () => {
    stubServer({ kind: "local" }, dashboard([]));
    renderOverview();
    await screen.findByText("No suites yet. Add one to run tests from Test Bench.");
    expect(links(onboarding("No suites yet. Add one to run tests from Test Bench."))).toEqual([["Add a suite", "#/run"]]);
  });

  it("with no project: the NoProject block with 'Go to Projects', no checklist", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => reply(200, url.endsWith("/me") ? { mode: "local", user: null, projects: null, permissions: [] } : [])));
    renderOverview();
    expect(await screen.findByText("No project yet. Create one on Projects to start testing.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to Projects" })).toBeTruthy();
    expect(screen.queryByRole("heading", CHECKLIST)).toBeNull();
  });
});

const Q = "22222222-2222-4222-8222-222222222222";
const PROJECT_B = { ...PROJECT, id: Q, name: "Blog" };
const checklist = () => screen.getByRole("heading", CHECKLIST).closest("section")!;
const stepsIn = (root: HTMLElement) => within(root).queryAllByRole("listitem");
const projectSteps = /^(Connect the repository|Add an environment|Add a suite|Create a CI upload token)$/;
const projectStepsDone = (root: HTMLElement) => stepsIn(root).filter((li) => within(li).queryByText(projectSteps) && within(li).queryByText("Done"));

describe("checklist follows the chosen project and survives failed reads (fix round 1)", () => {
  function Switch() {
    const { choose } = useProject();
    return <button onClick={() => choose(Q)}>Switch to Blog</button>;
  }

  it("TB-002: switching project drops project A's Done steps and suite count, then shows B's failed read next to step 3 as To do", async () => {
    const ready = { repositories: [{ id: "r1", projectId: P, name: "web", location: "/data/repos/web", defaultBranch: "main", protectedBranches: [], presence: "on-vm", git: null }], environments: [{ id: "e1", projectId: P, name: "staging", baseUrl: "https://a.example.test", allowedOrigins: [] }], tokens: [{ id: "t1", name: "CI", createdAt: "2026-01-01T00:00:00Z", lastUsedAt: null }] };
    // Project B's reads wait until `release()`; its repositories read then fails.
    const waiting: Array<() => void> = [];
    const later = (response: () => Response) => new Promise<Response>((resolve) => waiting.push(() => resolve(response())));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = url.replace("/api/v1", "");
        if (path === "/me") return reply(200, { mode: "hosted", user: ADMIN, projects: { [P]: ALL, [Q]: ALL }, permissions: [] });
        if (path === "/projects") return reply(200, [PROJECT, PROJECT_B]);
        if (path === "/users") return reply(200, [ADMIN]);
        if (path.startsWith(`/projects/${P}/`)) {
          if (path.endsWith("/dashboard")) return reply(200, dashboard([SUITE]));
          if (path.endsWith("/repositories")) return reply(200, ready.repositories);
          if (path.endsWith("/environments")) return reply(200, ready.environments);
          if (path.endsWith("/ingest-tokens")) return reply(200, ready.tokens);
        }
        if (path.startsWith(`/projects/${Q}/`)) {
          if (path.endsWith("/repositories")) return later(() => reply(500, { error: "internal" }));
          if (path.endsWith("/dashboard")) return later(() => reply(200, dashboard([])));
          return later(() => reply(200, []));
        }
        return reply(200, {});
      }),
    );
    render(
      <MeProvider>
        <ProjectProvider>
          <Switch />
          <OverviewPage />
        </ProjectProvider>
      </MeProvider>,
    );
    // Project A: the four project steps are Done and the header counts the suite.
    await waitFor(() => expect(projectStepsDone(checklist())).toHaveLength(4));
    expect(await screen.findByText(/Shop · 1 suite/)).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Switch to Blog" }));
    // B's reads are pending: nothing of A is shown as B's.
    await screen.findByText(/^Blog/);
    expect(projectStepsDone(checklist())).toHaveLength(0);
    expect(screen.queryByText(/1 suite/)).toBeNull();
    expect(screen.queryByText("Unit")).toBeNull();
    expect(screen.queryByText("4 of 6 done")).toBeNull();

    // B's answers arrive; the repositories read failed.
    await waitFor(() => expect(waiting.length).toBe(4));
    waiting.forEach((release) => release());
    const alert = await within(checklist()).findByRole("alert");
    expect(within(alert).getByRole("button", { name: "Retry" })).toBeTruthy();
    const steps = stepsIn(checklist());
    expect(steps).toHaveLength(6);
    const repositoryStep = steps.find((li) => within(li).queryByText("Connect the repository"))!;
    expect(within(repositoryStep).getByText("To do")).toBeTruthy();
    expect(within(repositoryStep).queryByText("Done")).toBeNull();
    expect(alert.compareDocumentPosition(within(checklist()).getByRole("list")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(projectStepsDone(checklist())).toHaveLength(0);
    expect(screen.queryByText(/1 suite/)).toBeNull();
    expect(screen.getByText(/Blog · 0 suites/)).toBeTruthy();
  });
});

describe("a failed read never leaves the checklist or Overview spinning (fix round 1)", () => {
  it("TB-002: the dashboard read fails on first load: the checklist shows its steps, the suite step is To do, no Loading inside it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = url.replace("/api/v1", "");
        if (path === "/me") return reply(200, { mode: "hosted", user: ADMIN, projects: { [P]: ALL }, permissions: [] });
        if (path === "/projects") return reply(200, [PROJECT]);
        if (path === `/projects/${P}/dashboard`) return reply(500, { error: "internal" });
        if (path === "/users") return reply(200, [ADMIN]);
        return reply(200, []);
      }),
    );
    renderOverview();
    await waitFor(() => expect(stepsIn(checklist())).toHaveLength(6));
    expect(within(checklist()).queryByRole("status")).toBeNull();
    const suiteStep = stepsIn(checklist()).find((li) => within(li).queryByText("Add a suite"))!;
    expect(within(suiteStep).getByText("To do")).toBeTruthy();
    // The dashboard's own error is shown, with Retry.
    expect(screen.getAllByRole("alert").some((alert) => within(alert).queryByRole("button", { name: "Retry" }))).toBe(true);
  });

  it("TB-002: GET /projects fails for a hosted admin: Overview shows an error with Retry instead of spinning; Retry reads the projects again", async () => {
    let projectsOk = false;
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = url.replace("/api/v1", "");
        calls.push(path);
        if (path === "/me") return reply(200, { mode: "hosted", user: ADMIN, projects: { [P]: ALL }, permissions: [] });
        if (path === "/projects") return projectsOk ? reply(200, [PROJECT]) : reply(500, { error: "internal" });
        if (path === `/projects/${P}/dashboard`) return reply(200, dashboard([SUITE]));
        if (path === "/users") return reply(200, [ADMIN]);
        return reply(200, []);
      }),
    );
    renderOverview();
    const alert = await screen.findByRole("alert");
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "Overview" })).toBeTruthy();
    expect(alert.textContent).toContain("The project list could not be loaded.");
    const before = calls.filter((call) => call === "/projects").length;
    projectsOk = true;
    await userEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("heading", { name: "Needs attention" })).toBeTruthy();
    expect(calls.filter((call) => call === "/projects").length).toBeGreaterThan(before);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
