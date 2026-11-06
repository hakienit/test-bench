import { act, cleanup, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import { LoadState, NoProject } from "./components";
import { useResource } from "./hooks";
import { MeProvider as RealMeProvider } from "./me-context";
import { RunsPage } from "./pages/runs";
import { ProjectProvider as RealProjectProvider } from "./project-context";

// Criteria 9, 10, 11: the shared list states and the one no-project block.

// The tests below stub the two contexts; "real" turns the stubs off so the providers run against a stubbed fetch.
const mocks = vi.hoisted(() => ({ real: false, me: { hosted: false, user: null as null | { admin: boolean } }, projects: [] as unknown[] | undefined }));
vi.mock("./me-context", async (original) => {
  const actual = await original<typeof import("./me-context")>();
  return { ...actual, useMe: () => (mocks.real ? actual.useMe() : mocks.me) };
});
vi.mock("./project-context", async (original) => {
  const actual = await original<typeof import("./project-context")>();
  return { ...actual, useProject: () => (mocks.real ? actual.useProject() : { projects: mocks.projects, loading: mocks.projects === undefined }) };
});

afterEach(() => {
  cleanup();
  mocks.real = false;
  vi.unstubAllGlobals();
  mocks.me = { hosted: false, user: null };
  mocks.projects = [];
});

describe("LoadState", () => {
  const base = { loading: false, empty: false, emptyText: "No suites." };

  it("shows the children when there is data", () => {
    render(<LoadState {...base}>rows</LoadState>);
    expect(screen.getByText("rows")).toBeTruthy();
  });

  it("shows the server's message in an alert, with Retry only when onRetry is passed", async () => {
    const onRetry = vi.fn();
    const error = new ApiError(500, "boom");
    const { rerender } = render(<LoadState {...base} error={error}>rows</LoadState>);
    expect(screen.getByRole("alert").textContent).toBe("The request failed (boom).");
    expect(screen.queryByText("rows")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    rerender(<LoadState {...base} error={error} onRetry={onRetry}>rows</LoadState>);
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("shows the shared loading status while loading with nothing yet", () => {
    render(<LoadState {...base} loading empty>rows</LoadState>);
    expect(screen.getByRole("status").textContent).toBe("Loading…");
    expect(screen.queryByText("No suites.")).toBeNull();
  });

  it("keeps the rows while a reload runs", () => {
    render(<LoadState {...base} loading>rows</LoadState>);
    expect(screen.getByText("rows")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows the empty sentence, and the action only when one is passed", () => {
    const { rerender } = render(<LoadState {...base} empty>rows</LoadState>);
    expect(screen.getByText("No suites.")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    rerender(
      <LoadState {...base} empty emptyAction={<button>Add suite</button>}>
        rows
      </LoadState>,
    );
    expect(screen.getByRole("button", { name: "Add suite" })).toBeTruthy();
  });

  it("insets its states inside a padding-none panel", () => {
    const { container } = render(<LoadState {...base} empty inset>rows</LoadState>);
    expect(container.firstElementChild?.className).toContain("px-4");
    expect(container.firstElementChild?.className).toContain("py-3");
  });
});

describe("NoProject", () => {
  const link = () => screen.getByRole("link", { name: "Go to Projects" });

  it("waits with a loading status while the project list loads", () => {
    mocks.projects = undefined;
    render(<NoProject />);
    expect(screen.getByRole("status")).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("local mode: invites to create a project, link to Projects", () => {
    render(<NoProject />);
    expect(screen.getByText("No project yet. Create one on Projects to start testing.")).toBeTruthy();
    expect(link().getAttribute("href")).toMatch(/#\/?projects$/);
  });

  it("TB-002 AC22: hosted admin: same copy as local, with the link", () => {
    mocks.me = { hosted: true, user: { admin: true } };
    render(<NoProject />);
    expect(screen.getByText("No project yet. Create one on Projects to start testing.")).toBeTruthy();
    expect(link().getAttribute("href")).toMatch(/#\/?projects$/);
  });

  it("TB-002 AC8: hosted member: asks an admin, no create wording, no link and no button", () => {
    mocks.me = { hosted: true, user: { admin: false } };
    render(<NoProject />);
    expect(screen.getByText("No project yet. Ask an admin to add you to one.")).toBeTruthy();
    expect(screen.queryByText(/Create one/)).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("NoProject when the project list cannot load", () => {
  it("TB-045 C2: shows an error with Retry, not the empty invitation or a loading indicator that never ends; Retry loads the list again", async () => {
    mocks.real = true;
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    let projectCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/me") ? reply(200, { mode: "local", user: null, projects: null, permissions: [] }) : ++projectCalls === 1 ? reply(500, { error: "internal" }) : reply(200, []),
      ),
    );
    render(
      <RealMeProvider>
        <RealProjectProvider>
          <NoProject />
        </RealProjectProvider>
      </RealMeProvider>,
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The request failed (internal).");
    expect(screen.queryByText("No project yet. Create one on Projects to start testing.")).toBeNull();
    expect(screen.queryByRole("link", { name: "Go to Projects" })).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    await userEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    // The second answer is an empty list: the invitation replaces the error.
    expect(await screen.findByRole("link", { name: "Go to Projects" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(projectCalls).toBe(2);
  });
});

describe("useResource", () => {
  it("keeps the previous data when a reload fails, and reports the error", async () => {
    let calls = 0;
    const { result } = renderHook(() =>
      useResource(() => (++calls === 1 ? Promise.resolve("first") : Promise.reject(new Error("down"))), "k"),
    );
    await waitFor(() => expect(result.current.data).toBe("first"));
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.error).toBeInstanceOf(Error));
    expect(result.current.data).toBe("first");
    expect(result.current.loading).toBe(false);
  });

  it("clears the error when a later reload succeeds", async () => {
    let calls = 0;
    const { result } = renderHook(() =>
      useResource(() => (++calls === 2 ? Promise.reject(new Error("down")) : Promise.resolve("call " + calls)), "k"),
    );
    await waitFor(() => expect(result.current.data).toBe("call 1"));
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.error).toBeTruthy());
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.data).toBe("call 3"));
    expect(result.current.error).toBeUndefined();
  });

  it("TB-045 C1: a reload with data on screen sets refreshing, not loading; the flag clears when the answer arrives", async () => {
    let answer!: (value: string) => void;
    let calls = 0;
    const { result } = renderHook(() => useResource(() => (++calls === 1 ? Promise.resolve("first") : new Promise<string>((resolve) => (answer = resolve))), "k"));
    expect(result.current.loading).toBe(true);
    expect(result.current.refreshing).toBe(false);
    await waitFor(() => expect(result.current.data).toBe("first"));
    expect(result.current.loading).toBe(false);
    act(() => result.current.reload());
    expect(result.current.loading).toBe(false);
    expect(result.current.refreshing).toBe(true);
    expect(result.current.data).toBe("first");
    await act(async () => answer("second"));
    expect(result.current.refreshing).toBe(false);
    expect(result.current.loading).toBe(false);
    expect(result.current.data).toBe("second");
  });

  it("TB-045 C1: a reload that has no data to keep (the first load failed) is loading, not refreshing", async () => {
    let calls = 0;
    const { result } = renderHook(() => useResource(() => (++calls === 1 ? Promise.reject(new Error("down")) : new Promise<string>(() => {})), "k"));
    await waitFor(() => expect(result.current.error).toBeInstanceOf(Error));
    act(() => result.current.reload());
    expect(result.current.loading).toBe(true);
    expect(result.current.refreshing).toBe(false);
  });

  it("TB-045 C1: a key change is loading again, not refreshing, even though the old data is still there", async () => {
    const { result, rerender } = renderHook(({ key }) => useResource(() => (key === "a" ? Promise.resolve("A") : new Promise<string>(() => {})), key), { initialProps: { key: "a" } });
    await waitFor(() => expect(result.current.data).toBe("A"));
    rerender({ key: "b" });
    expect(result.current.loading).toBe(true);
    expect(result.current.refreshing).toBe(false);
  });
});

describe("Live runs polling (TB-045 C1)", () => {
  it("C1: a poll shows no Loading indicator while the answer is pending; the page keeps its text", async () => {
    mocks.real = true;
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    let liveCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
        if (path === "/me") return json({ mode: "local", user: null, projects: null, permissions: [] });
        if (path === "/live") return ++liveCalls === 1 ? json({ active: null, queued: [] }) : new Promise<Response>(() => {});
        if (path === "/runs") return json({ items: [{ id: "R-done", projectId: "P1", suiteId: null, label: "Unit", status: "passed", total: 1, passed: 1, failed: 0, flaky: 0, createdAt: "2026-01-01T00:00:00Z", durationMs: 1000 }], total: 1 });
        return json([]);
      }),
    );
    render(
      <RealMeProvider>
        <RealProjectProvider>
          <RunsPage />
        </RealProjectProvider>
      </RealMeProvider>,
    );
    await screen.findByText("Nothing is running or queued.");
    await screen.findByRole("table", { name: "Finished runs" });
    // The tab coming back to the front reloads the live list at once, like a poll tick.
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(liveCalls).toBeGreaterThanOrEqual(2), { timeout: 3000 });
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("Nothing is running or queued.")).toBeTruthy();
  });
});
