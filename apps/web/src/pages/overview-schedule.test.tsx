import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nextRunText, scheduleItemText, shortDate, type ScheduleSignals } from "../api-schedules";
import { MeProvider } from "../me-context";
import { ProjectProvider, useProject } from "../project-context";
import { OverviewPage } from "./overview";

// TB-078 criteria 28 (the deep link), 32 to 38 (the Overview lines). The case list and the empty text keep their own tests in overview.test.tsx.

const P = "11111111-1111-4111-8111-111111111111";
const Q = "22222222-2222-4222-8222-222222222222";
const project = (id: string, name: string) => ({ id, name, description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" });
const SUITE = { id: "s1", name: "Smoke", kind: "vitest", last: null, history: [] };
const MISSED = { kind: "missed", suiteId: "s1", suiteName: "Smoke", date: "2026-11-29", time: "02:00", reason: "app-not-running" } as const;
const STALE = { kind: "stale", suiteId: "s1", suiteName: "Smoke", days: 2, since: "2026-11-28T02:00:00Z" } as const;
const NEXT = { suiteId: "s1", suiteName: "Smoke", at: "2026-12-01T01:00:00Z", date: "2026-12-01", time: "02:00", day: "tomorrow" } as const;
const CASE = { key: "TC-1", title: "Login works", folder: "auth", kind: "failed", tone: "danger" as const };

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const dashboard = (schedule?: ScheduleSignals, attention: { total: number; items: unknown[] } = { total: 0, items: [] }) => ({
  counts: { failed: 0, flaky: 0, noResult: 0 }, suites: [SUITE], attention, qc: null, recent: [], requirements: { total: 0, covered: 0 },
  ...(schedule ? { schedule } : {}),
});

/** A local server with two projects; `boards` gives each project's dashboard answer. */
function stubServer(boards: Record<string, unknown>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = url.replace("/api/v1", "");
      if (path === "/me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [project(P, "Shop"), project(Q, "Blog")]);
      const board = /^\/projects\/([^/]+)\/dashboard$/.exec(path);
      if (board) return reply(200, boards[board[1]!] ?? dashboard());
      if (/\/(repositories|environments|ingest-tokens|cases|documents|cycles)$/.test(path) || path === "/agent/providers") return reply(200, []);
      if (path === "/runs") return reply(200, { total: 0, items: [] });
      return reply(200, {});
    }),
  );
}

function Picker() {
  const { choose, projectId } = useProject();
  return (
    <>
      <button onClick={() => choose(P)}>Pick Shop</button>
      <output aria-label="chosen">{projectId}</output>
    </>
  );
}

function renderOverview() {
  return render(
    <MeProvider>
      <ProjectProvider>
        <Picker />
        <OverviewPage />
      </ProjectProvider>
    </MeProvider>,
  );
}

afterEach(() => {
  location.hash = "";
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("text (criteria 32, 34, 35)", () => {
  it("shortDate prints a fixed month name, never Sept", () => {
    expect(shortDate("2026-11-29")).toBe("29 Nov");
    expect(shortDate("2026-09-02")).toBe("2 Sep");
    expect(shortDate("2026-01-31")).toBe("31 Jan");
    for (let month = 1; month <= 12; month++) expect(shortDate(`2026-${String(month).padStart(2, "0")}-15`)).not.toMatch(/Sept/);
  });

  it("nextRunText names today, tomorrow or the date", () => {
    expect(nextRunText(NEXT)).toBe("Next run: Smoke, tomorrow at 02:00");
    expect(nextRunText({ ...NEXT, day: "today" })).toBe("Next run: Smoke, today at 02:00");
    expect(nextRunText({ ...NEXT, day: null, date: "2026-12-02" })).toBe("Next run: Smoke, on 2 Dec at 02:00");
  });

  it("scheduleItemText: missed with its reason, stale with whole days", () => {
    expect(scheduleItemText(MISSED)).toBe("Smoke: scheduled run missed at 02:00 on 29 Nov (app was not running)");
    expect(scheduleItemText({ ...MISSED, reason: "queue-full" })).toBe("Smoke: scheduled run missed at 02:00 on 29 Nov (the run queue was full)");
    expect(scheduleItemText(STALE)).toBe("Smoke: no result for 2 days");
    expect(scheduleItemText({ ...STALE, days: 5 })).toBe("Smoke: no result for 5 days");
  });
});

describe("the Overview lines (criteria 33, 38)", () => {
  it("33: no schedule key renders nothing new and keeps the empty text", async () => {
    stubServer({ [P]: dashboard() });
    renderOverview();
    expect(await screen.findByText(/Nothing needs attention/)).toBeTruthy();
    expect(screen.queryByText(/Next run/)).toBeNull();
    expect(screen.queryByRole("list", { name: "Scheduled runs" })).toBeNull();
    expect(screen.getByText("0 items · sorted by severity")).toBeTruthy();
  });

  it("32, 34, 35, 38: next-run line, then the Scheduled runs list, then the case list; each row links to Run suites", async () => {
    stubServer({ [P]: dashboard({ next: NEXT, items: [MISSED, STALE] }, { total: 1, items: [CASE] }) });
    renderOverview();
    const line = await screen.findByText("Next run: Smoke, tomorrow at 02:00");
    const list = screen.getByRole("list", { name: "Scheduled runs" });
    const cases = screen.getByRole("link", { name: /Login works/ });
    expect(line.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(list.compareDocumentPosition(cases) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(list).queryByText("Login works")).toBeNull();
    const rows = within(list).getAllByRole("link");
    expect(rows.map((row) => row.textContent)).toEqual(["ScheduleSmoke: scheduled run missed at 02:00 on 29 Nov (app was not running)", "ScheduleSmoke: no result for 2 days"]);
    expect(rows.map((row) => row.getAttribute("href"))).toEqual(["#/run", "#/run"]);
    expect(within(list).getAllByText("Schedule")).toHaveLength(2);
    // The aside counts both lists; "Show all" keeps its own rule (1 total, 1 shown).
    expect(screen.getByText("3 items · sorted by severity")).toBeTruthy();
    expect(screen.queryByText(/Show all in Test cases/)).toBeNull();
  });

  it("the empty text is hidden when only schedule items exist, and the aside counts them", async () => {
    stubServer({ [P]: dashboard({ next: null, items: [STALE] }) });
    renderOverview();
    expect(await screen.findByRole("list", { name: "Scheduled runs" })).toBeTruthy();
    expect(screen.queryByText(/Nothing needs attention/)).toBeNull();
    expect(screen.queryByText(/Next run/)).toBeNull();
    expect(screen.getByText("1 item · sorted by severity")).toBeTruthy();
  });

  it("a next run with no items shows the line and the empty text", async () => {
    stubServer({ [P]: dashboard({ next: NEXT, items: [] }) });
    renderOverview();
    expect(await screen.findByText("Next run: Smoke, tomorrow at 02:00")).toBeTruthy();
    expect(screen.getByText(/Nothing needs attention/)).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Scheduled runs" })).toBeNull();
  });
});

describe("the notice link overview?project=<id> (criterion 28)", () => {
  const board = (name: string) => dashboard({ next: { ...NEXT, suiteName: name }, items: [] });
  const saved = () => vi.spyOn(Storage.prototype, "setItem");

  it("picks the named project once and leaves the address as it is; a later pick stays", async () => {
    stubServer({ [P]: board("Shop suite"), [Q]: board("Blog suite") });
    const setItem = saved();
    location.hash = `#/overview?project=${Q}`;
    renderOverview();
    expect(await screen.findByText("Next run: Blog suite, tomorrow at 02:00")).toBeTruthy();
    expect(screen.getByLabelText("chosen").textContent).toBe(Q);
    expect(setItem.mock.calls.filter(([key]) => key === "test-bench-project")).toEqual([["test-bench-project", Q]]);
    expect(location.hash).toBe(`#/overview?project=${Q}`);

    await userEvent.click(screen.getByRole("button", { name: "Pick Shop" }));
    expect(await screen.findByText("Next run: Shop suite, tomorrow at 02:00")).toBeTruthy();
    await waitFor(() => expect(screen.getByLabelText("chosen").textContent).toBe(P));
    expect(location.hash).toBe("#/overview");
    expect(setItem.mock.calls.filter(([key]) => key === "test-bench-project")).toEqual([["test-bench-project", Q], ["test-bench-project", P]]);
  });

  it("a pick that remounts the page (the app keys it by project) is not overridden while the query stays", async () => {
    stubServer({ [P]: board("Shop suite"), [Q]: board("Blog suite") });
    function Keyed() {
      const { projectId } = useProject();
      return <OverviewPage key={projectId} />;
    }
    location.hash = `#/overview?project=${Q}`;
    render(
      <MeProvider>
        <ProjectProvider>
          <Picker />
          <Keyed />
        </ProjectProvider>
      </MeProvider>,
    );
    expect(await screen.findByText("Next run: Blog suite, tomorrow at 02:00")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Pick Shop" }));
    expect(await screen.findByText("Next run: Shop suite, tomorrow at 02:00")).toBeTruthy();
    await new Promise((done) => setTimeout(done, 50));
    expect(screen.getByLabelText("chosen").textContent).toBe(P);
    expect(location.hash).toBe("#/overview");
  });

  it("notice for X, pick Y, the same notice for X again: the project becomes X", async () => {
    stubServer({ [P]: board("Shop suite"), [Q]: board("Blog suite") });
    function Keyed() {
      const { projectId } = useProject();
      return <OverviewPage key={projectId} />;
    }
    const link = `#/overview?project=${Q}`;
    location.hash = link;
    render(
      <MeProvider>
        <ProjectProvider>
          <Picker />
          <Keyed />
        </ProjectProvider>
      </MeProvider>,
    );
    expect(await screen.findByText("Next run: Blog suite, tomorrow at 02:00")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Pick Shop" }));
    expect(await screen.findByText("Next run: Shop suite, tomorrow at 02:00")).toBeTruthy();
    // The pick dropped the query, so the identical link is a real hash change again.
    await waitFor(() => expect(location.hash).toBe("#/overview"));
    location.hash = link;
    expect(await screen.findByText("Next run: Blog suite, tomorrow at 02:00")).toBeTruthy();
    expect(screen.getByLabelText("chosen").textContent).toBe(Q);
  });

  it("leaving the address clears the memory: the same link later picks again", async () => {
    stubServer({ [P]: board("Shop suite"), [Q]: board("Blog suite") });
    location.hash = `#/overview?project=${Q}`;
    const first = renderOverview();
    expect(await screen.findByText("Next run: Blog suite, tomorrow at 02:00")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Pick Shop" }));
    await screen.findByText("Next run: Shop suite, tomorrow at 02:00");
    location.hash = "#/cases";
    first.unmount();
    location.hash = `#/overview?project=${Q}`;
    renderOverview();
    expect(await screen.findByText("Next run: Blog suite, tomorrow at 02:00")).toBeTruthy();
  });

  it("an unknown id does nothing", async () => {
    stubServer({ [P]: board("Shop suite") });
    const setItem = saved();
    location.hash = "#/overview?project=33333333-3333-4333-8333-333333333333";
    renderOverview();
    expect(await screen.findByText("Next run: Shop suite, tomorrow at 02:00")).toBeTruthy();
    expect(screen.getByLabelText("chosen").textContent).toBe(P);
    expect(setItem.mock.calls.filter(([key]) => key === "test-bench-project")).toEqual([]);
  });
});
