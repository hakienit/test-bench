import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { Artifact, RunArtifact, RunArtifacts } from "../api";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { RunPage } from "./run";
import { Evidence } from "./run-evidence";

// TB-059 slice a, web: the Evidence tab, the log viewer and Open trace.

const P = "11111111-1111-4111-8111-111111111111";
const RUN_ID = "RUN-20261001T090000Z-AAAAAAA1";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const USER = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const RUN = {
  id: RUN_ID, projectId: P, suiteId: "s1", label: "Unit", target: "default", environmentId: null, status: "passed", errorCode: null, rerunOf: null, caseFilter: null, source: "native",
  createdAt: "2026-10-01T09:00:00Z", startedAt: "2026-10-01T09:00:00Z", finishedAt: "2026-10-01T09:01:00Z", total: 2, passed: 2, failed: 0, skipped: 0, flaky: 0, durationMs: 4000,
};

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const artifact = (id: string, extra: Partial<RunArtifact> = {}): RunArtifact => ({
  id, projectId: P, source: "run", kind: "screenshot", runId: RUN_ID, resultSeq: 0, cycleId: null, caseId: null, caseKey: "TC-1", caseVersion: null, step: null, testTitle: "Login works",
  attempt: 1, environment: null, appVersion: null, testCommit: null, group: null, variant: null, name: id + ".png", type: "image/png", size: 2048, createdAt: "2026-10-01T09:01:00Z",
  createdBy: null, sha256: null, baselinePath: null, baselineAccepted: null, resultStatus: "failed", ...extra,
});
const list = (items: RunArtifact[], extra: Partial<RunArtifacts> = {}): RunArtifacts => ({ total: items.length, items, notStored: [], traceViewer: false, ...extra });

type Route = (path: string, method: string) => unknown;
/** Hosted when `user` is given, local when null. Every call is recorded as "METHOD /path". */
function stub(evidence: RunArtifacts, user: Record<string, unknown> | null = null, route: Route = () => undefined) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      const method = init?.method ?? "GET";
      calls.push(method + " " + path);
      const routed = route(path, method);
      if (routed instanceof Response) return routed;
      if (routed !== undefined) return reply(200, routed);
      if (path === "/me") return reply(200, user ? { mode: "hosted", user, projects: { [P]: ["runs.start"] }, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/projects/" + P) return reply(200, PROJECT);
      if (path === "/runs/" + RUN_ID) return reply(200, RUN);
      if (path === `/runs/${RUN_ID}/artifacts`) return reply(200, evidence);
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

describe("run page tab", () => {
  it("26/28: a finished run has an Evidence tab instead of Screenshots, and an empty run says so", async () => {
    stub(list([]));
    mount(<RunPage runId={RUN_ID} />);
    const tab = await screen.findByText("Evidence");
    expect(screen.queryByText("Screenshots")).toBeNull();
    await userEvent.click(tab);
    expect(await screen.findByText("This run left no evidence.")).toBeTruthy();
  });

  it("26: an external account has no Evidence tab", async () => {
    stub(list([]), { ...USER, kind: "external", expiresAt: "2099-01-01" });
    mount(<RunPage runId={RUN_ID} query={new URLSearchParams("tab=evidence")} />);
    await screen.findByText("Overview");
    expect(screen.queryByText("Evidence")).toBeNull();
  });
});

describe("Evidence", () => {
  it("26/7: groups by test; kind, name, size and attempt show, and a null attempt reads 'not recorded'", async () => {
    stub(
      list([
        artifact("a1", { name: "login.png" }),
        artifact("a2", { kind: "error", name: "error.txt", type: "text/plain; charset=utf-8", attempt: null, size: 300 }),
        artifact("a3", { resultSeq: 1, caseKey: null, testTitle: "Cart", resultStatus: "passed", name: "cart.png", size: 3 * 1024 * 1024 }),
        artifact("a4", { resultSeq: null, caseKey: null, testTitle: null, resultStatus: null, kind: "log", name: "stdout.log", type: "text/plain; charset=utf-8", attempt: null }),
      ]),
    );
    mount(<Evidence runId={RUN_ID} status="passed" />);
    await screen.findByText("Login works");
    expect(screen.getByText("TC-1")).toBeTruthy();
    expect(screen.getByText("Cart")).toBeTruthy();
    expect(screen.getByText("Whole run")).toBeTruthy();
    expect(screen.getByText("login.png")).toBeTruthy();
    expect(screen.getAllByText("Attempt 1")).toHaveLength(2);
    expect(screen.getAllByText("Attempt not recorded")).toHaveLength(2);
    expect(screen.getByRole("link", { name: "Download login.png" }).getAttribute("href")).toBe("/api/v1/artifacts/a1");
    expect(screen.getByText(/3\s?MB/)).toBeTruthy();
  });

  it("27: Failed only keeps artifacts of failed results", async () => {
    stub(list([artifact("a1", { name: "bad.png" }), artifact("a3", { resultSeq: 1, resultStatus: "passed", name: "fine.png" })]));
    mount(<Evidence runId={RUN_ID} status="passed" />);
    await screen.findByText("bad.png");
    await userEvent.click(screen.getByRole("checkbox", { name: "Failed only" }));
    expect(screen.getByText("bad.png")).toBeTruthy();
    expect(screen.queryByText("fine.png")).toBeNull();
  });

  it("16: a not-stored notice shows the reasons", async () => {
    stub(list([artifact("a1")], { notStored: ["size", "quota"] }));
    mount(<Evidence runId={RUN_ID} status="passed" />);
    expect((await screen.findByRole("alert")).textContent).toBe("Some artifacts were not stored: some files went over a size limit; the project is over its storage quota.");
  });

  it("32: Open trace asks the server on desktop; without the viewer the trace downloads", async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const trace = artifact("t1", { kind: "trace", name: "trace.zip", type: "application/zip" });
    const calls = stub(list([trace], { traceViewer: true }), null, (path, method) =>
      method === "POST" && path === "/artifacts/t1/open" ? reply(409, { error: "trace-viewer-unavailable" }) : undefined,
    );
    mount(<Evidence runId={RUN_ID} status="passed" />);
    await userEvent.click(await screen.findByRole("button", { name: "Open trace trace.zip" }));
    expect(await screen.findByText(/trace viewer of this project's Playwright was not found/)).toBeTruthy();
    expect(calls).toContain("POST /artifacts/t1/open");
    expect(click).toHaveBeenCalledOnce();
  });

  it("32: in a plain browser a trace only downloads", async () => {
    stub(list([artifact("t1", { kind: "trace", name: "trace.zip", type: "application/zip" })]));
    mount(<Evidence runId={RUN_ID} status="passed" />);
    await screen.findByText("trace.zip");
    expect(screen.queryByRole("button", { name: /Open trace/ })).toBeNull();
    expect(screen.getByRole("link", { name: "Download trace.zip" })).toBeTruthy();
  });
});

describe("log viewer", () => {
  const LOG = "start\nconnect timeout\nok\nTimeout again, timeout\n";
  const logRoute: Route = (path) => (path === "/artifacts/l1" ? new Response(LOG, { status: 200, headers: { "Content-Type": "text/plain" } }) : undefined);
  const open = async () => {
    stub(list([artifact("l1", { kind: "log", name: "stdout.log", type: "text/plain; charset=utf-8", resultSeq: null, caseKey: null, testTitle: null, resultStatus: null })]), null, logRoute);
    mount(<Evidence runId={RUN_ID} status="passed" />);
    await userEvent.click(await screen.findByRole("button", { name: "View stdout.log" }));
    return await screen.findByRole("region", { name: "Contents of stdout.log" });
  };

  it("29: shows the text with line numbers in a scrollable region", async () => {
    const region = await open();
    expect(within(region).getAllByRole("listitem")).toHaveLength(4);
    expect(within(region).getByText("4")).toBeTruthy();
    expect(region.getAttribute("tabindex")).toBe("0");
  });

  it("30: search marks matches, shows 'N of M', and Enter and Shift+Enter move", async () => {
    const region = await open();
    const box = screen.getByRole("searchbox", { name: "Search in stdout.log" });
    await userEvent.type(box, "timeout");
    expect(await screen.findByText("1 of 3")).toBeTruthy();
    expect(region.querySelectorAll("mark")).toHaveLength(3);
    expect(region.querySelector("[data-current]")?.closest("li")?.textContent).toContain("connect timeout");
    await userEvent.keyboard("{Enter}");
    expect(screen.getByText("2 of 3")).toBeTruthy();
    await userEvent.keyboard("{Shift>}{Enter}{/Shift}{Shift>}{Enter}{/Shift}");
    expect(screen.getByText("3 of 3")).toBeTruthy();
  });

  // The page size (10,000) is a constant of the viewer, so the smallest log that pages is one line over two pages' worth of the
  // first: 10,100 lines. Rendering 10,000 items in jsdom is the cost (12.8 s alone, timeout 120 s); the 50,000-line version is the PERF test below.
  it("33: a log of 10,100 lines renders 10,000 items, Show more pages on, and search finds a match on the second page", async () => {
    const small = Array.from({ length: 10_100 }, (_, i) => (i === 10_050 ? "needle" : i === 10_099 ? "end" : "")).join("\n");
    stub(list([artifact("l1", { kind: "log", name: "stdout.log", type: "text/plain; charset=utf-8", resultSeq: null, caseKey: null, testTitle: null, resultStatus: null })]), null, (path) =>
      path === "/artifacts/l1" ? new Response(small, { status: 200, headers: { "Content-Type": "text/plain" } }) : undefined,
    );
    mount(<Evidence runId={RUN_ID} status="passed" />);
    await userEvent.click(await screen.findByRole("button", { name: "View stdout.log" }));
    const region = await screen.findByRole("region", { name: "Contents of stdout.log" }, { timeout: 30_000 });
    expect(region.querySelectorAll("li")).toHaveLength(10_000);
    expect(screen.getByText("Showing 1–10,000 of 10,100 lines")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(region.querySelectorAll("li")).toHaveLength(100);
    expect(screen.getByText("Showing 10,001–10,100 of 10,100 lines")).toBeTruthy();
    await userEvent.click(screen.getByRole("searchbox", { name: "Search in stdout.log" }));
    await userEvent.paste("needle");
    expect(await screen.findByText("1 of 1", undefined, { timeout: 30_000 })).toBeTruthy();
    await waitFor(() => expect(region.querySelectorAll("mark")).toHaveLength(1), { timeout: 30_000 });
  }, 120_000);

  // Excluded from `pnpm check` (apps/web test script) and run by `pnpm test:perf`; about 40 s alone.
  it("PERF: 33: a 50,000-line log renders at most 10,000 items, Show more pages on, and search still counts the whole text", async () => {
    const big = Array.from({ length: 50_000 }, (_, i) => (i === 40_000 ? "needle" : i === 49_999 ? "end" : "")).join("\n");
    stub(list([artifact("l1", { kind: "log", name: "stdout.log", type: "text/plain; charset=utf-8", resultSeq: null, caseKey: null, testTitle: null, resultStatus: null })]), null, (path) =>
      path === "/artifacts/l1" ? new Response(big, { status: 200, headers: { "Content-Type": "text/plain" } }) : undefined,
    );
    mount(<Evidence runId={RUN_ID} status="passed" />);
    await userEvent.click(await screen.findByRole("button", { name: "View stdout.log" }));
    const region = await screen.findByRole("region", { name: "Contents of stdout.log" }, { timeout: 30_000 });
    expect(region.querySelectorAll("li")).toHaveLength(10_000);
    expect(screen.getByText("Showing 1–10,000 of 50,000 lines")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(region.querySelectorAll("li")).toHaveLength(10_000);
    expect(screen.getByText("Showing 10,001–20,000 of 50,000 lines")).toBeTruthy();
    await userEvent.click(screen.getByRole("searchbox", { name: "Search in stdout.log" }));
    await userEvent.paste("needle");
    expect(await screen.findByText("1 of 1", undefined, { timeout: 30_000 })).toBeTruthy();
    await waitFor(() => expect(region.querySelectorAll("mark")).toHaveLength(1), { timeout: 30_000 });
    expect(region.querySelectorAll("li")).toHaveLength(10_000);
    expect(screen.getByText("Showing 40,001–50,000 of 50,000 lines")).toBeTruthy();
  }, 240_000);

  it("31: a term with no match says 'No matches'", async () => {
    await open();
    await userEvent.type(screen.getByRole("searchbox", { name: "Search in stdout.log" }), "zzz");
    await waitFor(() => expect(screen.getByText("No matches")).toBeTruthy());
  });
});

describe("Errors tab", () => {
  it("shows expected against actual from the visual-diff artifacts of the group's failed results", async () => {
    const failedRun = { ...RUN, status: "failed", failed: 1, passed: 1 };
    const diff = (id: string, variant: Artifact["variant"]) => artifact(id, { kind: "visual-diff", variant, group: "home", name: `home-${variant}.png`, resultSeq: 0 });
    stub(list([diff("e1", "expected"), diff("e2", "actual")]), null, (path) => {
      if (path === "/runs/" + RUN_ID) return failedRun;
      if (path.endsWith("/compare")) return { groups: [{ signature: "pixels differ", cases: [{ caseId: "TC-1-ABCDEF", title: "Login works" }] }] };
      if (path === `/runs/${RUN_ID}/results`) return { total: 1, items: [{ seq: 0, caseId: "TC-1-ABCDEF", title: "Login works", file: null, status: "failed", durationMs: 1, retries: 0, flaky: false, errorCode: null, message: "pixels differ" }] };
      return undefined;
    });
    mount(<RunPage runId={RUN_ID} query={new URLSearchParams("tab=errors")} />);
    // TB-059c: side by side is the default; the text alternative names the test title (the group when there is none).
    expect(await screen.findByAltText("Expected image of Login works")).toBeTruthy();
    expect(screen.getByAltText("Actual image of Login works").getAttribute("src")).toBe("/api/v1/artifacts/e2");
  });
});
