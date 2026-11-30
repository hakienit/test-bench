import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { CasesPage } from "./cases";
import { HistoryPage } from "./history";
import { ManualPage } from "./manual";
import { OverviewPage } from "./overview";
import { ProjectPage } from "./project";
import { RunPage } from "./run";
import { RunSuitesPage } from "./run-suites";
import { RunsPage } from "./runs";

// TB-045 web: C3 history days, C4 no glyph read aloud, C5 actions by permission, C6 confirms that name the item.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const USER = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const GLYPHS = /[▶◉✦✓✗◐]/;

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type Route = (path: string, method: string, query: URLSearchParams) => unknown;
/** Hosted when `permissions` is given (that account holds exactly those in the project), local when null. Every call is recorded as "METHOD /path". */
function stub(permissions: string[] | null, route: Route = () => undefined) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url, "http://localhost");
      const path = parsed.pathname.replace("/api/v1", "");
      const method = init?.method ?? "GET";
      calls.push(method + " " + path);
      const routed = route(path, method, parsed.searchParams);
      if (routed instanceof Response) return routed;
      if (routed !== undefined) return reply(200, routed);
      if (path === "/me") return reply(200, permissions ? { mode: "hosted", user: USER, projects: { [P]: permissions }, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/projects/" + P) return reply(200, PROJECT);
      if (path === "/live") return reply(200, { active: null, queued: [] });
      if (path === `/projects/${P}/dashboard`) return reply(200, { counts: { failed: 0, flaky: 0, noResult: 0 }, suites: [], attention: { total: 0, items: [] }, qc: null, recent: [], requirements: { total: 0, covered: 0 } });
      return reply(200, []);
    }),
  );
  return calls;
}

/** Like the app's Gate: a page mounts once /me has answered, so `can()` is not the local "yes" of the first render. */
function AfterMe({ children }: { children: ReactNode }) {
  return useMe().me ? <>{children}</> : null;
}
const mount = (page: ReactNode) =>
  render(
    <MeProvider>
      <AfterMe>
        <ProjectProvider>{page}</ProjectProvider>
      </AfterMe>
    </MeProvider>,
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
  localStorage.clear();
});

const SUITE = {
  id: "s1", projectId: P, name: "Unit", kind: "vitest", repositoryId: null, workingDir: "", environmentId: null, targets: [{ id: "default", label: "default", args: [] }],
  env: {}, secretNames: [], originKeys: [], scriptPin: null, timeoutMinutes: 10,
};
const run = (id: string, extra: Record<string, unknown> = {}) => ({
  id, projectId: P, suiteId: "s1", label: "Unit", target: "default", environmentId: null, status: "passed", errorCode: null, rerunOf: null, caseFilter: null, source: "native",
  createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), total: 4, passed: 4, failed: 0, skipped: 0, flaky: 0, durationMs: 4000, ...extra,
});
const RUNNING = run("RUN-20261001T090000Z-AAAAAAA1", { status: "running", finishedAt: null, passed: 1, progress: { completed: 1, total: 4, currentCaseId: null, passed: 1, failed: 0, flaky: 0 } });

describe("C3: run history days", () => {
  const today = new Date();
  const dayOf = (offset: number) => {
    const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset, 12);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  };
  const at = (offset: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset, 12).toISOString();
  const page = () => <HistoryPage location={{ path: ["history"], query: new URLSearchParams() }} />;
  const items = [run("RUN-A", { createdAt: at(0), status: "failed", passed: 3, failed: 1 }), run("RUN-B", { createdAt: at(2) })];

  it("C3: days are buttons inside listitems of one named list; a day with runs says its counts, a day without runs is a listitem without a button", async () => {
    stub(null, (path) => (path === "/runs" ? { items, total: items.length } : undefined));
    mount(page());
    const list = await screen.findByRole("list", { name: "Pass rate per day" });
    const days = within(list).getAllByRole("listitem");
    // One slot per day of the default 19-day range, every slot a listitem.
    expect(days).toHaveLength(19);
    const buttons = within(list).getAllByRole("button");
    expect(buttons).toHaveLength(2);
    for (const button of buttons) expect(button.closest("li"), button.getAttribute("aria-label") ?? "").toBe(button.parentElement);
    expect(within(list).getByRole("button", { name: `${dayOf(0)}: 75% passed, 3 of 4 cases, 0 flaky. Show this day.` })).toBeTruthy();
    expect(within(list).getByRole("button", { name: `${dayOf(2)}: 100% passed, 4 of 4 cases, 0 flaky. Show this day.` })).toBeTruthy();
    // No role override: a button must not be announced as a list item.
    for (const button of buttons) expect(button.getAttribute("role")).toBeNull();
    const empty = days.find((item) => within(item).queryByText(`${dayOf(1)}: no runs`) !== null)!;
    expect(empty).toBeTruthy();
    expect(within(empty).queryByRole("button")).toBeNull();
  });

  it("C3: pressing a day narrows the range to that day", async () => {
    stub(null, (path) => (path === "/runs" ? { items, total: items.length } : undefined));
    mount(page());
    const list = await screen.findByRole("list", { name: "Pass rate per day" });
    await userEvent.click(within(list).getByRole("button", { name: new RegExp("^" + dayOf(0)) }));
    expect(location.hash).toContain("from=" + dayOf(0));
    expect(location.hash).toContain("to=" + dayOf(0));
  });
});

describe("C4: no decorative glyph is read", () => {
  it("C4: Overview 'Run suites' has the plain accessible name, the icon is hidden", async () => {
    stub(null, (path) => (path === `/projects/${P}/dashboard` ? { counts: { failed: 0, flaky: 0, noResult: 0 }, suites: [{ id: "s1", name: "Unit", kind: "vitest", last: null, history: [] }], attention: { total: 0, items: [] }, qc: null, recent: [], requirements: { total: 0, covered: 0 } } : undefined));
    const { container } = mount(<OverviewPage />);
    await screen.findByText("No runs yet. Run Unit to set a baseline.");
    expect((await screen.findAllByRole("link", { name: "Run suites" })).length).toBeGreaterThan(0);
    expect(container.textContent).not.toMatch(GLYPHS);
    for (const link of screen.getAllByRole("link", { name: "Run suites" })) expect(link.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("C4: Run suites page: the Run button and the Live badge carry no glyph", async () => {
    stub(null, (path) => (path === `/projects/${P}/suites` ? [SUITE] : path === "/live" ? { active: RUNNING, queued: [] } : undefined));
    const { container } = mount(<RunSuitesPage />);
    await screen.findByRole("checkbox", { name: /Unit/ });
    await screen.findByText("Live");
    expect(screen.getByRole("button", { name: "Run" })).toBeTruthy();
    expect(container.textContent).not.toMatch(GLYPHS);
  });

  it("C4: Live runs: the Running badge reads 'Running' and nothing else", async () => {
    stub(null, (path) => (path === "/live" ? { active: RUNNING, queued: [] } : undefined));
    const { container } = mount(<RunsPage />);
    await screen.findByText("Running");
    expect(container.textContent).not.toMatch(GLYPHS);
  });

  it("C4: Run page: the running badge reads 'Running 1/4' (no glyph)", async () => {
    stub(null, (path) => (path.endsWith("/runs/" + RUNNING.id) ? RUNNING : path.endsWith("/events") ? [] : undefined));
    const { container } = mount(<RunPage runId={RUNNING.id} />);
    expect(await screen.findByText("Running 1/4")).toBeTruthy();
    expect(container.textContent).not.toMatch(GLYPHS);
  });

  // The rest (job stages, workbench badges, run layers, flaky panel, run bar) need heavy fixtures; the source is held to the same rule.
  it("C4: no source file of the web app or the UI package spells a decorative glyph into the page", () => {
    const root = join(import.meta.dirname, "..", "..", "..", "..");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.tsx?$/.test(name) && !/\.(test|stories)\.tsx?$/.test(name) && GLYPHS.test(readFileSync(path, "utf8"))) offenders.push(path.slice(root.length + 1));
      }
    };
    walk(join(root, "apps", "web", "src"));
    walk(join(root, "packages", "ui", "src"));
    expect(offenders).toEqual([]);
  });
});

describe("C5: header and row actions follow the permission (hosted); local shows them all", () => {
  describe("Run suites", () => {
    const route: Route = (path) => (path === `/projects/${P}/suites` ? [SUITE] : undefined);
    const ready = () => screen.findByRole("checkbox", { name: /Unit/ });
    const names = () => ({
      add: screen.queryByRole("button", { name: "Add suite" }),
      menu: screen.queryByRole("button", { name: "More for Unit" }),
      run: screen.queryByRole("button", { name: /^Run( 1 suite)?$/ }),
      hint: screen.queryByText(/starts the run from here/),
    });

    it("C5: local: Add suite, the row menu, Run and the Ctrl+Enter hint are all there", async () => {
      stub(null, route);
      mount(<RunSuitesPage />);
      await ready();
      expect(Object.values(names()).every(Boolean)).toBe(true);
    });

    it("C5: suites.manage only: Add suite and the row menu stay, Run and its hint go", async () => {
      stub(["suites.manage"], route);
      mount(<RunSuitesPage />);
      await ready();
      const found = names();
      expect([!!found.add, !!found.menu, !!found.run, !!found.hint]).toEqual([true, true, false, false]);
    });

    it("C5: runs.start only: Run and its hint stay, Add suite and the row menu go", async () => {
      stub(["runs.start"], route);
      mount(<RunSuitesPage />);
      await ready();
      const found = names();
      expect([!!found.add, !!found.menu, !!found.run, !!found.hint]).toEqual([false, false, true, true]);
    });

    it("C5: Ctrl+Enter does not start a run for an account without runs.start", async () => {
      const calls = stub(["suites.manage"], route);
      mount(<RunSuitesPage />);
      await userEvent.click(await ready());
      await userEvent.keyboard("{Control>}{Enter}{/Control}");
      expect(calls.filter((call) => call.startsWith("POST"))).toEqual([]);
    });
  });

  describe("Test cases", () => {
    const cases = () => mount(<CasesPage location={{ path: ["cases"], query: new URLSearchParams() }} />);
    // The empty catalog repeats both actions in its body, so count every match: none may remain without cases.write.
    const names = () => [screen.queryAllByRole("link", { name: "Import cases" }), screen.queryAllByRole("button", { name: "New case" })].map((found) => found.length > 0);

    it("C5: local: Import and New case are there", async () => {
      stub(null);
      cases();
      await screen.findByRole("button", { name: "Copy agent brief" });
      expect(names()).toEqual([true, true]);
    });

    it("C5: cases.write: both are there; without it both go and the read-only 'Copy agent brief' stays", async () => {
      stub(["cases.write"]);
      cases();
      await screen.findByRole("button", { name: "Copy agent brief" });
      expect(names()).toEqual([true, true]);
      cleanup();
      stub(["runs.start", "manual.execute"]);
      cases();
      await screen.findByRole("button", { name: "Copy agent brief" });
      expect(names()).toEqual([false, false]);
    });
  });

  describe("Manual QC", () => {
    const CYCLE = {
      id: "C1", projectId: P, planId: null, name: "Smoke cycle", environmentId: null, tester: "lee", status: "open", createdAt: "2026-10-01T09:00:00Z",
      counts: { untested: 1, passed: 0, failed: 0, blocked: 0, skipped: 0 },
    };
    const DETAIL = {
      ...CYCLE,
      items: [{ caseId: "TC-1-ABCDEF", seq: 1, caseVersion: 1, status: "untested", note: "", defectKey: null, executedAt: null, stepResults: [], case: { key: "TC-1", title: "Login works", folder: "", priority: "p2", preconditions: [], steps: [{ action: "Open", expected: "Opens" }] } }],
    };
    const route: Route = (path, method) => (path === `/projects/${P}/cycles` ? [CYCLE] : path === "/cycles/C1" && method === "GET" ? DETAIL : undefined);
    const header = () => [screen.queryByRole("button", { name: "New plan" }), screen.queryByRole("button", { name: "New cycle" })].map(Boolean);

    it("C5: the cycle list header: New plan and New cycle need manual.execute; local has them", async () => {
      stub(null, route);
      mount(<ManualPage />);
      await screen.findByText("Smoke cycle");
      expect(header()).toEqual([true, true]);
      cleanup();
      stub(["manual.execute"], route);
      mount(<ManualPage />);
      await screen.findByText("Smoke cycle");
      expect(header()).toEqual([true, true]);
      cleanup();
      stub(["cases.write", "runs.start"], route);
      mount(<ManualPage />);
      await screen.findByText("Smoke cycle");
      expect(header()).toEqual([false, false]);
    });

    it("C5: a cycle's Close cycle needs manual.execute; the report button is not gated", async () => {
      stub(["cases.write"], route);
      mount(<ManualPage cycleId="C1" />);
      await screen.findByRole("button", { name: "Report…" });
      expect(screen.queryByRole("button", { name: "Close cycle" })).toBeNull();
      cleanup();
      stub(["manual.execute"], route);
      mount(<ManualPage cycleId="C1" />);
      expect(await screen.findByRole("button", { name: "Close cycle" })).toBeTruthy();
    });
  });

  describe("Run page and Live runs", () => {
    const FAILED = run("RUN-20261001T090100Z-BBBBBBB2", { status: "failed", total: 1, passed: 0, failed: 1 });
    const RESULT = { seq: 1, caseId: "TC-1-ABCDEF", title: "Login works", file: null, status: "failed", durationMs: 10, retries: 0, flaky: false, errorCode: null, message: "boom" };
    const GROUP = { signature: "boom", cases: [{ caseId: "TC-1-ABCDEF", title: "Login works" }] };
    const comparison = { previousRunId: null, newFailures: [], stillFailing: [], recovered: [], firstTimeFailures: [], groups: [GROUP] };
    const route =
      (current: ReturnType<typeof run>): Route =>
      (path) =>
        path.endsWith("/runs/" + current.id)
          ? current
          : path.endsWith("/events")
            ? []
            : path.includes("/artifacts")
              ? { total: 0, items: [], notStored: [], traceViewer: false }
              : path.endsWith("/compare")
                ? comparison
                : path.includes("/results")
                  ? { items: [RESULT], total: 1 }
                  : path.endsWith("/load")
                    ? { scenarios: [] }
                    : undefined;
    const results = () => <RunPage runId={FAILED.id} query={new URLSearchParams("tab=results")} />;
    const errors = () => <RunPage runId={FAILED.id} query={new URLSearchParams("tab=errors")} />;
    const open = async () => {
      await userEvent.click(await screen.findByRole("button", { name: "Actions for TC-1-ABCDEF" }));
      return within(await screen.findByRole("menu")).queryAllByRole("menuitem").map((item) => item.textContent);
    };

    it("C5: failed run header: Rerun failed needs runs.start", async () => {
      stub(["defects.write"], route(FAILED));
      mount(results());
      await screen.findByRole("button", { name: /Actions for TC-1/ });
      expect(screen.queryByRole("button", { name: /Rerun failed/ })).toBeNull();
      cleanup();
      stub(["runs.start"], route(FAILED));
      mount(results());
      expect(await screen.findByRole("button", { name: /Rerun failed \(1\)/ })).toBeTruthy();
    });

    it("C5: the result row menu offers only what defects.write and quarantine.manage allow", async () => {
      stub(["defects.write", "quarantine.manage"], route(FAILED));
      mount(results());
      expect(await open()).toEqual(["Create defect", "Quarantine"]);
      cleanup();
      stub(["defects.write"], route(FAILED));
      mount(results());
      expect(await open()).toEqual(["Create defect"]);
      cleanup();
      stub(["quarantine.manage"], route(FAILED));
      mount(results());
      expect(await open()).toEqual(["Quarantine"]);
    });

    it("C5: with neither permission the failed row has no actions menu at all", async () => {
      stub(["runs.start", "cases.write"], route(FAILED));
      mount(results());
      await screen.findByText("Login works");
      expect(screen.queryByRole("button", { name: "Actions for TC-1-ABCDEF" })).toBeNull();
    });

    it("C5: local mode: the row menu has both actions", async () => {
      stub(null, route(FAILED));
      mount(results());
      expect(await open()).toEqual(["Create defect", "Quarantine"]);
    });

    it("C5: Errors tab: Create defect for group needs defects.write, Rerun failed and the Ctrl+Enter note need runs.start", async () => {
      stub(["runs.start"], route(FAILED));
      mount(errors());
      await screen.findByRole("region", { name: "Error group" });
      expect(screen.queryByRole("button", { name: "Create defect for group" })).toBeNull();
      expect(screen.getAllByRole("button", { name: /Rerun failed/ }).length).toBeGreaterThan(0);
      expect(screen.getByText("Ctrl+Enter reruns the failures")).toBeTruthy();
      cleanup();
      stub(["defects.write"], route(FAILED));
      mount(errors());
      await screen.findByRole("region", { name: "Error group" });
      expect(screen.getByRole("button", { name: "Create defect for group" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: /Rerun failed/ })).toBeNull();
      expect(screen.queryByText("Ctrl+Enter reruns the failures")).toBeNull();
    });

    it("C5: a live run's Cancel run button needs runs.start", async () => {
      stub(["defects.write"], route(RUNNING));
      mount(<RunPage runId={RUNNING.id} />);
      await screen.findByText("Running 1/4");
      expect(screen.queryByRole("button", { name: "Cancel run" })).toBeNull();
      cleanup();
      stub(["runs.start"], route(RUNNING));
      mount(<RunPage runId={RUNNING.id} />);
      expect(await screen.findByRole("button", { name: "Cancel run" })).toBeTruthy();
    });

    it("C5: Live runs: the header Run suites link and a row's Cancel need runs.start", async () => {
      const live: Route = (path) => (path === "/live" ? { active: RUNNING, queued: [] } : undefined);
      stub(["cases.write"], live);
      mount(<RunsPage />);
      await screen.findByText("Running");
      expect(screen.queryByRole("link", { name: "Run suites" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
      cleanup();
      stub(["runs.start"], live);
      mount(<RunsPage />);
      expect(await screen.findByRole("link", { name: "Run suites" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    });
  });
});

describe("C6: confirms name the item and ask first", () => {
  it("C6: Run suites: the delete dialog is titled with the suite's name", async () => {
    stub(null, (path) => (path === `/projects/${P}/suites` ? [SUITE] : undefined));
    mount(<RunSuitesPage />);
    await userEvent.click(await screen.findByRole("button", { name: "More for Unit" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Delete suite" }));
    expect(await screen.findByRole("heading", { name: "Delete Unit?" })).toBeTruthy();
  });

  it("C6: project page: the delete dialog for an environment names its kind and name", async () => {
    stub(null, (path) => (path === `/projects/${P}/environments` ? [{ id: "e1", projectId: P, name: "Staging", baseUrl: "http://staging.test", allowedOrigins: [] }] : undefined));
    location.hash = `#/projects/${P}?tab=environments`;
    mount(<ProjectPage projectId={P} />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete environment Staging" }));
    expect(await screen.findByRole("heading", { name: "Delete environment Staging?" })).toBeTruthy();
  });

  describe("Close cycle", () => {
    const CYCLE = {
      id: "C1", projectId: P, planId: null, name: "Smoke cycle", environmentId: null, tester: "lee", status: "open", createdAt: "2026-10-01T09:00:00Z",
      counts: { untested: 1, passed: 0, failed: 0, blocked: 0, skipped: 0 },
      items: [{ caseId: "TC-1-ABCDEF", seq: 1, caseVersion: 1, status: "untested", note: "", defectKey: null, executedAt: null, stepResults: [], case: { key: "TC-1", title: "Login works", folder: "", priority: "p2", preconditions: [], steps: [{ action: "Open", expected: "Opens" }] } }],
    };
    const route = (closeAnswer?: Response): Route => (path, method) => (path === "/cycles/C1" && method === "GET" ? CYCLE : path === "/cycles/C1/close" ? closeAnswer ?? { ...CYCLE, status: "closed" } : undefined);
    const closes = (calls: string[]) => calls.filter((call) => call === "POST /cycles/C1/close");

    it("C6: Close cycle asks first, naming the cycle; Cancel closes nothing; Confirm closes it", async () => {
      const calls = stub(null, route());
      mount(<ManualPage cycleId="C1" />);
      await userEvent.click(await screen.findByRole("button", { name: "Close cycle" }));
      const dialog = await screen.findByRole("dialog", { name: "Close Smoke cycle?" });
      expect(closes(calls)).toEqual([]);
      await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(closes(calls)).toEqual([]);
      await userEvent.click(screen.getByRole("button", { name: "Close cycle" }));
      await userEvent.click(within(await screen.findByRole("dialog", { name: "Close Smoke cycle?" })).getByRole("button", { name: "Close cycle" }));
      await waitFor(() => expect(closes(calls)).toHaveLength(1));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("C6: a failed close shows its error in the dialog and leaves it open", async () => {
      stub(null, route(reply(500, { error: "internal" })));
      mount(<ManualPage cycleId="C1" />);
      await userEvent.click(await screen.findByRole("button", { name: "Close cycle" }));
      const dialog = await screen.findByRole("dialog", { name: "Close Smoke cycle?" });
      await userEvent.click(within(dialog).getByRole("button", { name: "Close cycle" }));
      expect((await within(dialog).findByRole("alert")).textContent).toContain("The request failed (internal).");
    });
  });

  describe("Live runs Cancel", () => {
    const live: Route = (path) => (path === "/live" ? { active: RUNNING, queued: [] } : undefined);
    const cancels = (calls: string[]) => calls.filter((call) => call === `POST /runs/${RUNNING.id}/cancel`);

    it("C6: Cancel asks 'Cancel run?' first; No cancels nothing; Yes cancels once", async () => {
      const calls = stub(null, live);
      mount(<RunsPage />);
      await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
      expect(screen.getByText("Cancel run?")).toBeTruthy();
      expect(cancels(calls)).toEqual([]);
      await userEvent.click(screen.getByRole("button", { name: "No" }));
      expect(screen.queryByText("Cancel run?")).toBeNull();
      expect(cancels(calls)).toEqual([]);
      await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await userEvent.click(screen.getByRole("button", { name: "Yes" }));
      await waitFor(() => expect(cancels(calls)).toHaveLength(1));
    });

    it("C6: a queued run asks 'Remove from queue?' instead", async () => {
      stub(null, (path) => (path === "/live" ? { active: null, queued: [{ ...RUNNING, status: "queued", progress: null, queuePosition: 1 }] } : undefined));
      mount(<RunsPage />);
      await userEvent.click(await screen.findByRole("button", { name: "Remove from queue" }));
      expect(screen.getByText("Remove from queue?")).toBeTruthy();
    });

    it("C6: a failed cancel shows an alert in the row, and Cancel is offered again", async () => {
      stub(null, (path, method) => (method === "POST" && path.endsWith("/cancel") ? reply(409, { error: "run-not-active" }) : live(path, method, new URLSearchParams())));
      mount(<RunsPage />);
      await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
      await userEvent.click(screen.getByRole("button", { name: "Yes" }));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toMatch(/\S/);
      expect(screen.queryByText("Cancel run?")).toBeNull();
      expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    });
  });

  it("C6: Run page: a failed cancel shows an alert (header Cancel run asks first)", async () => {
    const route: Route = (path, method) =>
      method === "POST" && path.endsWith("/cancel")
        ? reply(409, { error: "run-not-active" })
        : path.endsWith("/runs/" + RUNNING.id)
          ? RUNNING
          : path.endsWith("/events") || path.endsWith("/environments")
            ? []
            : undefined;
    const calls = stub(null, route);
    mount(<RunPage runId={RUNNING.id} />);
    await userEvent.click(await screen.findByRole("button", { name: "Cancel run" }));
    expect(screen.getByText("Cancel run?")).toBeTruthy();
    expect(calls.filter((call) => call.endsWith("/cancel"))).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: "Yes, cancel" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/\S/);
  });
});
