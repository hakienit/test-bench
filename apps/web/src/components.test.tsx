import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import { LoadState, NoProject } from "./components";
import { useResource } from "./hooks";
import { MeProvider as RealMeProvider } from "./me-context";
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
  it("shows the no-project block with its link, not a loading indicator that never ends", async () => {
    mocks.real = true;
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.endsWith("/me") ? reply(200, { mode: "local", user: null, projects: null, permissions: [] }) : reply(500, { error: "internal" }))));
    render(
      <RealMeProvider>
        <RealProjectProvider>
          <NoProject />
        </RealProjectProvider>
      </RealMeProvider>,
    );
    expect(await screen.findByRole("link", { name: "Go to Projects" })).toBeTruthy();
    expect(screen.getByText("No project yet. Create one on Projects to start testing.")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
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
});
