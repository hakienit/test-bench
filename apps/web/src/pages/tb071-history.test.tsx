import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { HistoryPage } from "./history";

// TB-071 criteria 7 and 8 (ADR 0055): Run history filters by environment (the project's environments plus "No environment")
// and shows an Environment column from the run's record, so a run whose environment was deleted keeps its name.

const P = "11111111-1111-4111-8111-111111111111";
const STAGING = "22222222-2222-4222-8222-222222222222";
const PRODUCTION = "33333333-3333-4333-8333-333333333333";
const DELETED = "44444444-4444-4444-8444-444444444444";
const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

const environment = (id: string, name: string) => ({ id, projectId: P, name, baseUrl: `https://${name.toLowerCase().replace(/\W/g, "-")}.example.test`, allowedOrigins: [], production: false, versionUrl: null, manualBrowser: false, createdAt: "2026-01-01T00:00:00Z" });
const run = (n: number, label: string, snapshot: { id: string; name: string } | null, environmentId: string | null = snapshot?.id ?? null) => ({
  id: `RUN-20261001T09000${n}Z-AAAAAAA${n}`, projectId: P, suiteId: "s1", label, target: "default", environmentId, status: "passed", errorCode: null, rerunOf: null, caseFilter: null, source: "ingest",
  createdAt: new Date().toISOString(), startedAt: null, finishedAt: new Date().toISOString(), total: 3, passed: 3, failed: 0, skipped: 0, flaky: 0, durationMs: 4000,
  record: snapshot ? { environment: { ...snapshot, baseUrl: "https://x.example.test", production: false }, appVersion: null, testCommit: null, notFound: [] } : null,
});
const RUNS = [
  run(1, "Staging run", { id: STAGING, name: "Staging" }),
  run(2, "Plain run", null),
  // Its environment was deleted: environmentId is cleared, the snapshot keeps the name.
  run(3, "Orphan run", { id: DELETED, name: "Old QA" }, null),
];

function stub(options: { environmentsFail?: boolean; runs?: typeof RUNS } = {}) {
  const shown = options.runs ?? RUNS;
  const runCalls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const parsed = new URL(url, "http://localhost");
      const path = parsed.pathname.replace("/api/v1", "");
      if (path === "/me") return reply({ mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply([{ id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }]);
      if (path === `/projects/${P}/environments`) return options.environmentsFail ? new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "Content-Type": "application/json" } }) : reply([environment(STAGING, "Staging"), environment(PRODUCTION, "Production")]);
      if (path === "/runs") {
        runCalls.push(parsed.search);
        return reply({ items: shown, total: shown.length });
      }
      if (path === "/live") return reply({ active: null, queued: [] });
      return reply([]);
    }),
  );
  return runCalls;
}

const mount = (search = "") =>
  render(
    <MeProvider>
      <ProjectProvider>
        <HistoryPage location={{ path: ["history"], query: new URLSearchParams(search) }} />
      </ProjectProvider>
    </MeProvider>,
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
  localStorage.clear();
});

/** The select's trigger; the help icon next to its label is a second button with the same words in its name. */
const trigger = () => screen.getAllByRole("button", { name: /Environment/ }).find((button) => !/^help/i.test(button.getAttribute("aria-label") ?? "") && button.getAttribute("aria-haspopup") === "listbox")!;

describe("TB-071 Run history environment column", () => {
  it("AC8: the Environment column shows the record's name, a dash when none, and the snapshot name after the environment was deleted", async () => {
    stub();
    mount();
    const table = await screen.findByRole("table", { name: "Finished runs" });
    await within(table).findByText("Staging run");
    const headers = within(table).getAllByRole("columnheader").map((cell) => cell.textContent);
    const column = headers.indexOf("Environment");
    expect(column, headers.join(", ")).toBeGreaterThan(-1);
    const cell = (label: string) => {
      const row = within(table).getAllByRole("row").find((item) => within(item).queryByText(label) !== null)!;
      return within(row).getAllByRole("cell")[column]!.textContent;
    };
    expect(cell("Staging run")).toBe("Staging");
    expect(cell("Plain run")).toBe("—");
    expect(cell("Orphan run")).toBe("Old QA");
  });
});

describe("TB-071 Run history environment filter", () => {
  it("AC7, AC8: the filter lists All environments, the project's environments and No environment", async () => {
    stub();
    mount();
    await screen.findByText("Staging run");
    await waitFor(() => expect(trigger()).toBeTruthy());
    await userEvent.click(trigger());
    const names = (await screen.findAllByRole("option")).map((option) => option.textContent);
    expect(names).toEqual(expect.arrayContaining(["All environments", "Staging", "Production", "No environment"]));
    expect(names.filter((name) => ["Staging", "Production"].includes(name ?? ""))).toHaveLength(2);
  });

  it("AC7: choosing an environment or No environment puts it in the address, so a link keeps the filter", async () => {
    stub();
    mount();
    await screen.findByText("Staging run");
    await userEvent.click(trigger());
    await userEvent.click(await screen.findByRole("option", { name: "Production" }));
    await waitFor(() => expect(location.hash).toContain(`environment=${PRODUCTION}`));
    cleanup();
    location.hash = "";
    stub();
    mount();
    await screen.findByText("Staging run");
    await userEvent.click(trigger());
    await userEvent.click(await screen.findByRole("option", { name: "No environment" }));
    await waitFor(() => expect(location.hash).toContain("environment=none"));
  });

  it.each([
    ["an environment id", `environment=${STAGING}`, `environmentId=${STAGING}`],
    ["a deleted environment's id", `environment=${DELETED}`, `environmentId=${DELETED}`],
    ["none", "environment=none", "environmentId=none"],
  ])("AC7: with %s in the address every runs request (list and trend) carries it", async (_name, search, expected) => {
    const calls = stub();
    mount(search);
    await screen.findByText("Staging run");
    await waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(2));
    for (const query of calls) expect(query).toContain(expected);
  });

  it("AC7: without the filter no runs request names an environment", async () => {
    const calls = stub();
    mount();
    await screen.findByText("Staging run");
    await waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(2));
    for (const query of calls) expect(query).not.toContain("environmentId");
  });
});

describe("TB-071 Run history environment filter, edge cases", () => {
  it("a deleted environment's id in the address reads 'Deleted environment' in the filter", async () => {
    stub();
    mount(`environment=${DELETED}`);
    await screen.findByText("Staging run");
    await waitFor(() => expect(trigger().textContent).toContain("Deleted environment"));
  });

  it("when the environments cannot be loaded, a live environment id is not called 'Deleted environment'", async () => {
    stub({ environmentsFail: true });
    mount(`environment=${STAGING}`);
    await screen.findByText("Staging run");
    // The list failed, not the environment: wait until the request has settled, then read the trigger.
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith(`/projects/${P}/environments`))).toBe(true));
    // Let the failed answer reach the page (a flush of the pending fetches, not a delay).
    await act(async () => void (await Promise.allSettled(vi.mocked(fetch).mock.results.map((item) => item.value))));
    await waitFor(() => expect(trigger()).toBeTruthy());
    expect(trigger().textContent).not.toContain("Deleted environment");
  });

  it.each(["not-a-uuid", "NONE", "22222222-2222-4222-8222-22222222222"])("an invalid environment value (%s) in the address counts as all: no 'Deleted environment', no environmentId in the requests", async (value) => {
    const calls = stub();
    mount(`environment=${value}`);
    await screen.findByText("Staging run");
    await waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(trigger().textContent).toContain("All environments"));
    expect(trigger().textContent).not.toContain("Deleted environment");
    for (const query of calls) expect(query).not.toContain("environmentId");
  });

  it("with a filter set and no match the empty state says no runs match these filters", async () => {
    stub({ runs: [] });
    mount(`environment=${PRODUCTION}`);
    await screen.findByText("No runs match these filters.");
  });

  it("the CSV of the filtered runs has an Environment column with each run's environment name", async () => {
    stub();
    let blob: Blob | undefined;
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: (value: Blob) => ((blob = value), "blob:csv"), revokeObjectURL: () => {} }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    try {
      mount();
      await screen.findByText("Staging run");
      await userEvent.click(screen.getByRole("button", { name: "Export" }));
      await userEvent.click(await screen.findByRole("menuitem", { name: /CSV/ }));
      await waitFor(() => expect(blob).toBeTruthy());
      const text = await new Promise<string>((done) => {
        const reader = new FileReader();
        reader.onload = () => done(String(reader.result));
        reader.readAsText(blob!);
      });
      const rows = text.split("\n").map((line) => line.split(","));
      const column = rows[0]!.indexOf("Environment");
      expect(column, rows[0]!.join(",")).toBeGreaterThan(-1);
      const cell = (label: string) => rows.find((row) => row.includes(label))![column];
      expect(cell("Staging run")).toBe("Staging");
      expect(cell("Orphan run")).toBe("Old QA");
    } finally {
      click.mockRestore();
    }
  });
});
