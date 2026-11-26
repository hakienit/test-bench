import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app";
import { readLocation } from "../router";
import { crumbs, navGroups } from "./nav";

// TB-067 slice e, criteria 79, 80 and 85 in the shell: the sidebar and breadcrumb of a finished run, the three renamed
// pages, and the "Page not found" page. Words are spelled out from the spec, not imported.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body?: unknown) => (body === undefined ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));

const at = (hash: string) => {
  location.hash = hash;
  return readLocation();
};
const items = (location = at("#/")) => navGroups(undefined).flatMap((group) => group.items).filter((item) => item.current(location)).map((item) => item.label);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
  localStorage.clear();
});

describe("AC80: the three pages have one name in the sidebar and the breadcrumb", () => {
  it("Import reads Import cases, Documents reads Requirement documents, Feed idea reads AI workbench", () => {
    const labels = navGroups(undefined).flatMap((group) => group.items).map((item) => item.label);
    expect(labels).toContain("Import cases");
    expect(labels).toContain("Requirement documents");
    expect(labels).toContain("AI workbench");
    expect(labels).not.toContain("Import");
    expect(labels).not.toContain("Documents");
    expect(labels).not.toContain("Feed idea");
  });

  it("the routes are unchanged and each item marks its own page", () => {
    const groups = navGroups(undefined).flatMap((group) => group.items);
    const route = (label: string) => groups.find((item) => item.label === label)?.to;
    expect([route("Import cases"), route("Requirement documents"), route("AI workbench")]).toEqual(["#/import", "#/documents", "#/ai/new"]);
    expect(items(at("#/import"))).toEqual(["Import cases"]);
    expect(items(at("#/documents"))).toEqual(["Requirement documents"]);
    expect(items(at("#/documents/d1/coverage"))).toEqual(["Requirement documents"]);
    expect(items(at("#/ai/new"))).toEqual(["AI workbench"]);
  });

  it("the breadcrumb ends in the new names", () => {
    expect(crumbs(at("#/import"))).toEqual(["Library", "Import cases"]);
    expect(crumbs(at("#/documents"))).toEqual(["Library", "Requirement documents"]);
    expect(crumbs(at("#/documents/d1/coverage"))).toEqual(["Library", "Requirement documents", "Coverage"]);
    expect(crumbs(at("#/ai/new"))).toEqual(["AI", "AI workbench"]);
  });
});

describe("AC79: a run in a final state sits under Run history", () => {
  const ID = "RUN-20261001T090000Z-ABCD1234";
  const TAG = "#1234";

  it("final: Run history is marked, Live runs is not, and the breadcrumb is Insights, Run history, Run <tag>", () => {
    const here = at("#/runs/" + ID);
    expect(crumbs(here, { final: true })).toEqual(["Insights", "Run history", "Run " + TAG]);
    const groups = navGroups(undefined, { final: true }).flatMap((group) => group.items);
    expect(groups.filter((item) => item.current(here)).map((item) => item.label)).toEqual(["Run history"]);
  });

  it("queued or running: Live runs stays marked and the breadcrumb keeps Live runs", () => {
    const here = at("#/runs/" + ID);
    const trail = crumbs(here, { final: false });
    expect(trail).toContain("Live runs");
    expect(trail).not.toContain("Run history");
    expect(trail.at(-1)).toBe("Run " + TAG);
    expect(navGroups(undefined, { final: false }).flatMap((group) => group.items).filter((item) => item.current(here)).map((item) => item.label)).toEqual(["Live runs"]);
  });

  it("without the second argument (TB-057's calls) nothing changes: the run list and a run keep Live runs", () => {
    const here = at("#/runs/" + ID);
    expect(crumbs(here)).toEqual(crumbs(here, { final: false }));
    expect(items(here)).toEqual(["Live runs"]);
    expect(crumbs(at("#/runs"))).toEqual(["Execute", "Live runs"]);
    expect(items(at("#/runs"))).toEqual(["Live runs"]);
  });

  it("the run list and Run history itself are not moved by a final run", () => {
    expect(navGroups(undefined, { final: true }).flatMap((group) => group.items).filter((item) => item.current(at("#/runs"))).map((item) => item.label)).toEqual(["Live runs"]);
    expect(crumbs(at("#/history"), { final: true })).toEqual(["Insights", "Run history"]);
  });
});

/** A fresh local instance whose project has one run in `status`. */
function stubServer(status: string) {
  const run = {
    id: "RUN-20261001T090000Z-ABCD1234", projectId: P, suiteId: "s1", label: "Unit", target: "default", environmentId: null, status, errorCode: null, rerunOf: null, caseFilter: null, source: "native",
    createdAt: "2026-10-01T09:00:00Z", startedAt: "2026-10-01T09:00:00Z", finishedAt: status === "running" || status === "queued" ? null : "2026-10-01T09:05:00Z", total: 4, passed: 4, failed: 0, skipped: 0, flaky: 0, durationMs: 4000,
    ...(status === "running" ? { progress: { completed: 1, total: 4, currentCaseId: null, passed: 1, failed: 0, flaky: 0 } } : {}),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      if (path === "/me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/projects/" + P) return reply(200, PROJECT);
      if (path === "/runs/" + run.id) return reply(200, run);
      if (path === "/live") return reply(200, { active: null, queued: [] });
      if (path.endsWith("/compare")) return reply(200, { previousRunId: null, newFailures: [], stillFailing: [], recovered: [], firstTimeFailures: [], groups: [] });
      if (path.endsWith("/dashboard")) return reply(200, { counts: { failed: 0, flaky: 0, noResult: 0 }, suites: [], attention: { total: 0, items: [] }, qc: null, recent: [], requirements: { total: 0, covered: 0 } });
      if (path.endsWith("/summary")) return reply(404, { error: "not-found" });
      return reply(200, /\/(events|results|cases|suites|projects|environments|repositories|secrets|members)$/.test(path) ? [] : {});
    }),
  );
  return run;
}

describe("AC79 in the app: the run page tells the shell its status, no extra request", () => {
  for (const status of ["passed", "failed", "error", "cancelled"])
    it(`${status}: the sidebar marks Run history and the breadcrumb reads Insights, Run history, Run <tag>`, async () => {
      const run = stubServer(status);
      location.hash = "#/runs/" + run.id;
      render(<App />);
      const nav = await screen.findByRole("navigation", { name: "Primary" });
      await waitFor(() => expect(nav.querySelector('[aria-current="page"]')?.textContent).toBe("Run history"), { timeout: 10_000 });
      expect(screen.getByRole("navigation", { name: "Breadcrumb" }).textContent).toBe("Insights›Run history›Run #1234");
    });

  for (const status of ["running", "queued"])
    it(`${status}: the sidebar keeps Live runs and the breadcrumb keeps Live runs`, async () => {
      const run = stubServer(status);
      location.hash = "#/runs/" + run.id;
      render(<App />);
      const crumb = await screen.findByRole("navigation", { name: "Breadcrumb" });
      // The run page has loaded once its status badge is on the screen; only then does "keeps" prove anything.
      await screen.findByText(new RegExp(status === "running" ? "^Running" : "^Queued"), undefined, { timeout: 10_000 });
      expect(crumb.textContent).toContain("Live runs");
      expect(crumb.textContent).not.toContain("Run history");
      expect(screen.getByRole("navigation", { name: "Primary" }).querySelector('[aria-current="page"]')?.textContent).toBe("Live runs");
    });

  it("going from a finished run to the run list puts Live runs back", async () => {
    const run = stubServer("passed");
    location.hash = "#/runs/" + run.id;
    render(<App />);
    const nav = await screen.findByRole("navigation", { name: "Primary" });
    await waitFor(() => expect(nav.querySelector('[aria-current="page"]')?.textContent).toBe("Run history"), { timeout: 10_000 });
    location.hash = "#/runs";
    await screen.findByRole("heading", { level: 1, name: "Live runs" });
    expect(nav.querySelector('[aria-current="page"]')?.textContent).toBe("Live runs");
    expect(screen.getByRole("navigation", { name: "Breadcrumb" }).textContent).toBe("Execute›Live runs");
  });
});

describe("AC85: an unknown first part is a page, not the Overview", () => {
  beforeEach(() => void stubServer("passed"));

  it("#/live shows 'Page not found' with a 'Go to Overview' link to the Overview, and no other page's heading", async () => {
    location.hash = "#/live";
    render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: "Page not found" })).toBeTruthy();
    const main = screen.getByRole("main");
    expect(within(main).getByRole("link", { name: "Go to Overview" }).getAttribute("href")).toBe("#/overview");
    expect(screen.queryByRole("heading", { level: 1, name: "Overview" })).toBeNull();
    await waitFor(() => expect(document.title).toContain("Page not found")); // set in an effect after the first paint
  });

  it("the link takes you to the Overview", async () => {
    location.hash = "#/live";
    render(<App />);
    (await screen.findByRole("link", { name: "Go to Overview" })).click();
    expect(await screen.findByRole("heading", { level: 1, name: "Overview" })).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1, name: "Page not found" })).toBeNull();
  });

  for (const [hash, heading] of [
    ["#/", "Overview"],
    ["", "Overview"],
    ["#/overview", "Overview"],
    ["#/runs", "Live runs"],
    ["#settings", "Settings"],
    ["#/workbench", "AI workbench"],
    ["#/history", "Run history"],
  ] as const)
    it(`${hash || "(empty)"} is unchanged: ${heading}`, async () => {
      location.hash = hash;
      render(<App />);
      expect(await screen.findByRole("heading", { level: 1, name: heading })).toBeTruthy();
      expect(screen.queryByRole("heading", { level: 1, name: "Page not found" })).toBeNull();
    });
});
