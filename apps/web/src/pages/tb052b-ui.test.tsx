import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { LiveStep, LiveView, RunArtifact } from "../api";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { RunPage } from "./run";
import { LivePanel } from "./run-live";
import { RunSuitesPage } from "./run-suites";

// TB-052 slice b (web): live panel, Replay trace, Show browser.

const P = "11111111-1111-4111-8111-111111111111";
const RUN_ID = "RUN-20261001T090000Z-AAAAAAA1";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const USER = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const RUN = {
  id: RUN_ID, projectId: P, suiteId: "s1", label: "Smoke", target: "default", environmentId: null, status: "failed", errorCode: null, rerunOf: null, caseFilter: null, source: "native",
  createdAt: "2026-10-01T09:00:00Z", startedAt: "2026-10-01T09:00:00Z", finishedAt: "2026-10-01T09:01:00Z", total: 2, passed: 1, failed: 1, skipped: 0, flaky: 0, durationMs: 4000,
};
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const step = (id: number, extra: Partial<LiveStep> = {}): LiveStep => ({ id, caseId: "TC-1-ABCDEF", attempt: 1, kind: "pw:api", title: `Click "Save ${id}"`, state: "passed", durationMs: 120, ...extra });
const view = (extra: Partial<LiveView> = {}): LiveView => ({ picture: "waiting", frameAt: null, frameCaseId: null, steps: [], ...extra });

type Route = (path: string, method: string, body: unknown) => Response | unknown;
/** Local instance, or hosted when `user` is given. Every call is recorded. */
function stub(route: Route = () => undefined, user: Record<string, unknown> | null = null) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path, body });
      const routed = route(path, method, body);
      if (routed instanceof Response) return routed;
      if (routed !== undefined) return reply(200, routed);
      if (path === "/me") return reply(200, user ? { mode: "hosted", user, projects: { [P]: ["runs.start"] }, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/projects/" + P) return reply(200, PROJECT);
      if (path === "/live") return reply(200, { active: null, queued: [] });
      if (path === `/projects/${P}/dashboard`) return reply(200, { counts: { failed: 0, flaky: 0, noResult: 0 }, suites: [], attention: { total: 0, items: [] }, qc: null, recent: [] });
      if (path.endsWith("/compare")) return reply(200, { groups: [], newFailures: [], firstTimeFailures: [], stillFailing: [], recovered: [], previousRunId: null });
      if (path.startsWith("/runs/")) return reply(200, path.endsWith("/events") ? [] : path.endsWith("/load") ? { scenarios: [] } : { items: [], total: 0 });
      return reply(200, []);
    }),
  );
  return calls;
}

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
  vi.restoreAllMocks();
  location.hash = "";
  localStorage.clear();
});

describe("live panel", () => {
  it("29, 34, 39: each picture state has its own text and no image", () => {
    const { rerender } = render(<LivePanel runId={RUN_ID} live={view()} />);
    expect(screen.getByText("Waiting for the first picture…")).toBeTruthy();
    rerender(<LivePanel runId={RUN_ID} live={view({ picture: "unavailable" })} />);
    expect(screen.getByText("Live picture needs Playwright 1.59 or newer.")).toBeTruthy();
    rerender(<LivePanel runId={RUN_ID} live={view({ picture: "headed" })} />);
    expect(screen.getByText("The browser window on this computer is the live view.")).toBeTruthy();
    // A "live" picture whose first frame time is missing still reads as waiting.
    rerender(<LivePanel runId={RUN_ID} live={view({ picture: "live" })} />);
    expect(screen.getByText("Waiting for the first picture…")).toBeTruthy();
    expect(screen.queryByRole("img", { name: /Live picture/ })).toBeNull();
  });

  it("32: the image address changes only when frameAt changes", () => {
    const frame = (frameAt: string, steps: LiveStep[] = []) => view({ picture: "live", frameAt, frameCaseId: "TC-1-ABCDEF", steps });
    const { rerender } = render(<LivePanel runId={RUN_ID} live={frame("2026-10-01T09:00:01.000Z")} />);
    const first = screen.getByRole("img", { name: "Live picture of TC-1-ABCDEF" }).getAttribute("src");
    expect(first).toBe(`/api/v1/runs/${RUN_ID}/frame?at=2026-10-01T09%3A00%3A01.000Z`);
    rerender(<LivePanel runId={RUN_ID} live={frame("2026-10-01T09:00:01.000Z", [step(1)])} />);
    expect(screen.getByRole("img", { name: "Live picture of TC-1-ABCDEF" }).getAttribute("src")).toBe(first);
    rerender(<LivePanel runId={RUN_ID} live={frame("2026-10-01T09:00:02.000Z", [step(1)])} />);
    expect(screen.getByRole("img", { name: "Live picture of TC-1-ABCDEF" }).getAttribute("src")).toBe(`/api/v1/runs/${RUN_ID}/frame?at=2026-10-01T09%3A00%3A02.000Z`);
  });

  it("31: 200 steps render with their states in text, the failed one is marked, and only the current step is announced", () => {
    const steps = Array.from({ length: 200 }, (_, index) => step(index + 1, index === 198 ? { state: "failed", durationMs: 30 } : index === 199 ? { state: "running", durationMs: null, title: "Waiting for the page" } : {}));
    render(<LivePanel runId={RUN_ID} live={view({ steps })} />);
    const list = screen.getByRole("region", { name: "Steps of the running test" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(200);
    expect(within(list).getAllByRole("img", { name: "failed" })).toHaveLength(1);
    expect(within(list).getAllByRole("img", { name: "running" })).toHaveLength(1);
    expect(screen.getByRole("heading", { name: "Live view · TC-1-ABCDEF · attempt 1" })).toBeTruthy();
    const live = document.querySelector("[aria-live=polite]")!;
    expect(live.textContent).toBe("Now: Waiting for the page");
    expect(live.closest("[role=region]")).toBeNull();
  });

  it("29: an empty step list says so", () => {
    render(<LivePanel runId={RUN_ID} live={view()} />);
    expect(screen.getByText("No steps yet.")).toBeTruthy();
  });

  it("29, 35: a running run shows the panel when the server sends live, and none when it leaves the key out", async () => {
    const running = { ...RUN, status: "running", finishedAt: null, failed: 0 };
    stub((path) => (path === "/runs/" + RUN_ID ? { ...running, live: view({ steps: [step(1)] }) } : undefined));
    mount(<RunPage runId={RUN_ID} />);
    expect(await screen.findByRole("region", { name: "Steps of the running test" })).toBeTruthy();
    cleanup();
    stub((path) => (path === "/runs/" + RUN_ID ? running : undefined), { ...USER, kind: "external", expiresAt: "2099-01-01" });
    mount(<RunPage runId={RUN_ID} />);
    await screen.findByText("Overview");
    expect(screen.queryByRole("region", { name: "Steps of the running test" })).toBeNull();
  });
});

describe("Replay trace", () => {
  const trace = (id: string, extra: Partial<RunArtifact> = {}): RunArtifact => ({
    id, projectId: P, source: "run", kind: "trace", runId: RUN_ID, resultSeq: 0, cycleId: null, caseId: null, caseKey: "TC-1", caseVersion: null, step: null, testTitle: "Login works",
    attempt: 1, environment: null, appVersion: null, testCommit: null, group: null, variant: null, name: id + ".zip", type: "application/zip", size: 2048, createdAt: "2026-10-01T09:01:00Z",
    createdBy: null, sha256: null, baselinePath: null, baselineAccepted: null, resultStatus: "failed", ...extra,
  });
  const route = (items: RunArtifact[], traceViewer: boolean, more: Route = () => undefined): Route => (path, method, body) => {
    if (path === "/runs/" + RUN_ID) return RUN;
    if (path.endsWith("/compare")) return { groups: [{ signature: "boom", cases: [{ caseId: "TC-1-ABCDEF", title: "Login works" }] }] };
    if (path === `/runs/${RUN_ID}/results`) return { total: 1, items: [{ seq: 0, caseId: "TC-1-ABCDEF", title: "Login works", file: null, status: "failed", durationMs: 1, retries: 1, flaky: false, errorCode: null, message: "boom" }] };
    if (path === `/runs/${RUN_ID}/artifacts`) return { total: items.length, items, notStored: [], traceViewer };
    return more(path, method, body);
  };
  const errors = () => mount(<RunPage runId={RUN_ID} query={new URLSearchParams("tab=errors")} />);

  it("37: with the desktop viewer the button opens the trace of the latest attempt", async () => {
    const calls = stub(route([trace("t1"), trace("t2", { attempt: 2 })], true, (path, method) => (method === "POST" && path === "/artifacts/t2/open" ? new Response(null, { status: 204 }) : undefined)));
    errors();
    await userEvent.click(await screen.findByRole("button", { name: "Replay trace for TC-1-ABCDEF" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.path === "/artifacts/t2/open")).toBe(true));
    expect(calls.some((call) => call.path === "/artifacts/t1/open")).toBe(false);
  });

  it("37: in a plain browser the same button downloads the trace", async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const calls = stub(route([trace("t1")], false));
    errors();
    await userEvent.click(await screen.findByRole("button", { name: "Replay trace for TC-1-ABCDEF" }));
    expect(click).toHaveBeenCalledOnce();
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("37: no matching trace, no button; a refused artifact list, no button", async () => {
    stub(route([trace("t9", { resultSeq: 5 }), trace("v1", { kind: "video", name: "v.webm" })], true));
    errors();
    await screen.findByText("Affected cases");
    expect(screen.queryByRole("button", { name: /Replay trace/ })).toBeNull();
    cleanup();
    const refused = route([trace("t1")], true);
    stub((path, method, body) => (path === `/runs/${RUN_ID}/artifacts` ? reply(403, { error: "forbidden" }) : refused(path, method, body)), { ...USER, kind: "external", expiresAt: "2099-01-01" });
    errors();
    await screen.findByText("Affected cases");
    expect(screen.queryByRole("button", { name: /Replay trace/ })).toBeNull();
  });
});

describe("Show browser", () => {
  const suite = (id: string, name: string, kind: string) => ({
    id, projectId: P, name, kind, repositoryId: "r1", workingDir: "", environmentId: null, targets: [{ id: "default", label: "default", args: [] }],
    env: {}, secretNames: [], originKeys: [], scriptPin: null, timeoutMinutes: 10,
  });
  const suites: Route = (path, method) => {
    if (path === `/projects/${P}/suites`) return [suite("s1", "E2E", "playwright"), suite("s2", "Unit", "vitest")];
    if (method === "POST" && path.endsWith("/runs")) return { id: "RUN-1", label: "E2E" };
    return undefined;
  };

  it("39: local, with a Playwright suite chosen, the box shows and the start sends headed: true", async () => {
    const calls = stub(suites);
    mount(<RunSuitesPage />);
    expect(screen.queryByRole("checkbox", { name: "Show browser" })).toBeNull();
    await userEvent.click(await screen.findByRole("checkbox", { name: "Select E2E" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Show browser" }));
    await userEvent.click(screen.getByRole("button", { name: "Run 1 suite" }));
    await waitFor(() => expect(calls.find((call) => call.method === "POST" && call.path === "/suites/s1/runs")?.body).toMatchObject({ headed: true }));
  });

  it("39: left unchecked, headed is not sent; with a Vitest suite alone the box is absent", async () => {
    const calls = stub(suites);
    mount(<RunSuitesPage />);
    await userEvent.click(await screen.findByRole("checkbox", { name: "Select Unit" }));
    expect(screen.queryByRole("checkbox", { name: "Show browser" })).toBeNull();
    await userEvent.click(screen.getByRole("checkbox", { name: "Select Unit" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Select E2E" }));
    await userEvent.click(screen.getByRole("button", { name: "Run 1 suite" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.path === "/suites/s1/runs")).toBe(true));
    expect(calls.find((call) => call.path === "/suites/s1/runs")?.body).not.toHaveProperty("headed");
  });

  it("40: on a hosted instance the box never shows", async () => {
    stub(suites, USER);
    mount(<RunSuitesPage />);
    await userEvent.click(await screen.findByRole("checkbox", { name: "Select E2E" }));
    await screen.findByText("Preflight");
    expect(screen.queryByRole("checkbox", { name: "Show browser" })).toBeNull();
  });
});
