import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HELP_TEXTS } from "../help-texts";
import { MeProvider } from "../me-context";
import { RunPage } from "./run";

// TB-077a (ADR 0061) AC9 (notice), AC16, AC17 (text, not colour), AC19, AC20, AC22, AC23, AC23a, AC23b: the Performance panel
// on the run page. The server's rules are proven in packages/core and apps/server (tb077a-*.test.ts); here fetch is a stub
// that answers the contract's bodies. axe and the keyboard run in the e2e spec (apps/web/e2e/tb077a-performance.spec.ts).

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const LOCAL_ME = { mode: "local", user: null, projects: null, permissions: [] };
const RUN = {
  id: "R1", projectId: "P1", suiteId: "S1", suiteKind: "lighthouse", label: "Lighthouse", target: "all", environmentId: null, status: "passed", errorCode: null, rerunOf: null,
  caseFilter: null, source: "native", createdAt: "2026-11-20T09:00:00Z", startedAt: null, finishedAt: "2026-11-20T09:00:01Z",
  total: 4, passed: 4, failed: 0, skipped: 0, flaky: 0, durationMs: 1000,
};
const GATE = {
  passed: true, blockingFailures: 0, quarantinedFailures: 0, quarantined: [], ruleVersion: 0, fingerprint: "fp", evaluatedAt: "2026-11-20T10:00:00Z", decision: "passed", override: null,
  checks: [{ rule: "maxFailed", limit: 0, actual: 0, met: true }],
};
const COMPARISON = { previousRunId: null, newFailures: [], stillFailing: [], recovered: [], firstTimeFailures: [], groups: [] };
const URL_A = "https://shop.example.test/";
const URL_B = "https://shop.example.test/cart?keyword=[redacted]";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const M = (over: Json = {}) => ({ lcpMs: 2000, fcpMs: 1000, tbtMs: 200, speedIndexMs: 3000, cls: 0.1, performance: 90, accessibility: 88, bestPractices: 92, seo: 100, ...over });
const NULLS = { lcpMs: null, fcpMs: null, tbtMs: null, speedIndexMs: null, cls: null, performance: null, accessibility: null, bestPractices: null, seo: null };
const ROW = (n: number, over: Json = {}) => ({ runId: "R" + n, createdAt: `2026-11-${10 + n}T09:00:00Z`, environmentName: "Staging", runs: 3, values: M(), previous: null, drops: [], ...over });
const body = (over: Json = {}) => ({ applicable: true, truncated: false, urls: [{ url: URL_A, occurrence: 1, rows: [ROW(1)] }], ...over });
const number = (value: number) => new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 }).format(value);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
});

/** `performance` answers GET /runs/R1/performance (a function, so a test can fail the first call). */
function stub(performance: (call: number) => Response | Promise<Response>, run: Json = RUN) {
  const paths: string[] = [];
  let calls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      paths.push(path);
      if (path === "/me") return reply(LOCAL_ME);
      if (path === "/runs/R1") return reply(run);
      if (path === "/runs/R1/performance") return performance(++calls);
      if (path === "/runs/R1/gate") return reply(GATE);
      if (path.endsWith("/events") || path.endsWith("/environments")) return reply([]);
      if (path.endsWith("/compare")) return reply(COMPARISON);
      if (path === "/runs/R1/load") return reply({ scenarios: [] }); // TB-082
      if (path.includes("/results")) return reply({ items: [], total: 0 });
      return reply({});
    }),
  );
  return { paths, performanceCalls: () => calls };
}
const renderRun = () =>
  render(
    <MeProvider>
      <RunPage runId="R1" />
    </MeProvider>,
  );
const panel = async () => (await screen.findByRole("heading", { name: "Performance" })).closest("section")!;
const cells = (row: HTMLElement) => within(row).getAllByRole("rowheader").concat(within(row).getAllByRole("gridcell")).map((cell) => cell.textContent ?? "");

describe("Run page: Performance panel", () => {
  it("AC16: a table per URL, labelled with the URL (as text), with the date as row header and every metric, score, runs, previous and drop column", async () => {
    stub(() => reply(body({ urls: [{ url: URL_A, occurrence: 1, rows: [ROW(2, { values: M({ cls: 0.15, performance: 77 }), previous: M(), runs: 5 }), ROW(1, { environmentName: null })] }] })));
    renderRun();
    const section = await panel();
    const table = await within(section).findByRole("grid", { name: URL_A });
    // The grid renders before its rows: wait for the data rows.
    await waitFor(() => expect(within(table).getAllByRole("row").length).toBeGreaterThan(2));
    expect(within(table).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual([
      "Date and environment", "LCP (ms)", "FCP (ms)", "TBT (ms)", "Speed index (ms)", "CLS", "Performance", "Accessibility", "Best practices", "SEO", "Runs", "Previous in this environment", "Drop",
    ]);
    const [newest, oldest] = within(table).getAllByRole("row").slice(1) as HTMLElement[];
    const first = cells(newest!);
    expect(first[0]).toContain("Staging");
    expect(first.slice(1, 11)).toEqual([number(2000), number(1000), number(200), number(3000), number(0.15), number(77), number(88), number(92), number(100), "5"]);
    // The previous values read as text with their names, so the cell is not only numbers.
    expect(first[11]).toContain("LCP " + number(2000) + " ms");
    expect(first[11]).toContain("Performance " + number(90));
    expect(first[11]).toContain("CLS " + number(0.1));
    // The oldest row has no previous and no environment: dashes, not zeros.
    const last = cells(oldest!);
    expect(last[11]).toBe("—");
    expect(last[0]).toContain("—");
    // The URL is text, never a link.
    expect(within(section).queryAllByRole("link")).toHaveLength(0);
    expect(within(section).getByRole("heading", { level: 3, name: URL_A })).toBeTruthy();
  });

  it("AC17: a drop is written as text with its reason; a row without one shows none; no drop is shown by colour alone", async () => {
    stub(() =>
      reply(
        body({
          urls: [
            {
              url: URL_A,
              occurrence: 1,
              rows: [
                ROW(3, { drops: [{ metric: "performance", previous: 90, current: 78, change: 12 }, { metric: "lcpMs", previous: 1000, current: 1340, change: 34 }, { metric: "cls", previous: 0.1, current: 0.18, change: 0.08 }] }),
                ROW(2, { drops: [{ metric: "tbtMs", previous: 0, current: 150, change: null }, { metric: "seo", previous: 100, current: 80, change: 20 }] }),
                ROW(1),
              ],
            },
          ],
        }),
      ),
    );
    renderRun();
    const table = await within(await panel()).findByRole("grid", { name: URL_A });
    await waitFor(() => expect(within(table).getAllByRole("row").length).toBeGreaterThan(3));
    const rows = within(table).getAllByRole("row").slice(1) as HTMLElement[];
    const drop = (row: HTMLElement) => cells(row).at(-1)!;
    expect(drop(rows[0]!)).toBe("Drop: Performance −12 points, LCP +34%, CLS +0.08");
    expect(drop(rows[1]!)).toBe("Drop: TBT +150 ms, SEO −20 points");
    expect(drop(rows[2]!)).not.toContain("Drop");
    expect(drop(rows[2]!)).toBe("—");
    expect(within(table).getAllByText(/^Drop: /)).toHaveLength(2);
  });

  it("AC19, AC23b: a run with no rows says so in words and shows no value and no table", async () => {
    stub(() => reply(body({ urls: [] })));
    renderRun();
    const section = await panel();
    expect(await within(section).findByText("No performance values were stored for this run")).toBeTruthy();
    expect(within(section).queryByRole("grid")).toBeNull();
    expect(within(section).queryByRole("img")).toBeNull();
    expect(section.textContent).not.toMatch(/\b0\b/);
  });

  it("a value that was not measured is a dash, never 0", async () => {
    stub(() => reply(body({ urls: [{ url: URL_A, occurrence: 1, rows: [ROW(1, { values: { ...NULLS, lcpMs: 2000, seo: 0 }, previous: NULLS })] }] })));
    renderRun();
    const table = await within(await panel()).findByRole("grid", { name: URL_A });
    await waitFor(() => expect(within(table).getAllByRole("row").length).toBeGreaterThan(1));
    const row = cells(within(table).getAllByRole("row")[1]!);
    expect(row.slice(1, 11)).toEqual([number(2000), "—", "—", "—", "—", "—", "—", "—", number(0), "3"]);
    expect(row[11]).toContain("FCP —");
  });

  it("AC20: a run whose suite is not Lighthouse, an ingested run, a run with no suite and a live run show no Performance panel at any time and ask nothing", async () => {
    const runs: Array<[string, Json]> = [
      ["vitest", { ...RUN, suiteKind: "vitest" }],
      ["playwright", { ...RUN, suiteKind: "playwright" }],
      ["ingested", { ...RUN, source: "ingest", suiteKind: null }],
      ["no suite", { ...RUN, suiteId: null, suiteKind: null }],
      ["suite gone", { ...RUN, suiteKind: null }],
      ["live", { ...RUN, status: "running", finishedAt: null }],
    ];
    for (const [name, run] of runs) {
      // The answer never comes: a panel that appeared while pending would stay on screen.
      const asked = stub(() => new Promise<Response>(() => {}), run);
      renderRun();
      // The page has the run (its label is on screen), so the panel was decided on its data.
      expect((await screen.findAllByText(/Lighthouse/)).length, name).toBeGreaterThan(0);
      await waitFor(() => expect(asked.paths, name).toContain("/runs/R1/events"));
      expect(screen.queryByRole("heading", { name: "Performance" }), name).toBeNull();
      expect(screen.queryByText("Loading performance values"), name).toBeNull();
      expect(asked.paths, name).not.toContain("/runs/R1/performance");
      cleanup();
    }
  });

  it("AC20: a Lighthouse suite's panel appears (pending shows its loading state), and the server's applicable=false still removes it", async () => {
    const answered = stub(() => reply({ applicable: false, truncated: false, urls: [] }));
    renderRun();
    await waitFor(() => expect(answered.paths).toContain("/runs/R1/performance"));
    await waitFor(() => expect(screen.queryByText("Loading performance values")).toBeNull());
    expect(screen.queryByRole("heading", { name: "Performance" })).toBeNull();
  });

  it("AC22: the sparkline needs two scores and skips a run with no score", async () => {
    stub(() => reply(body()));
    renderRun();
    expect(await within(await panel()).findByRole("grid", { name: URL_A })).toBeTruthy();
    expect(screen.queryByRole("img")).toBeNull();
    cleanup();
    stub(() => reply(body({ urls: [{ url: URL_A, occurrence: 1, rows: [ROW(3, { values: M({ performance: 70 }) }), ROW(2, { values: M({ performance: null }) }), ROW(1, { values: M({ performance: 90 }) })] }] })));
    renderRun();
    const section = await panel();
    expect(await within(section).findByRole("img", { name: "Performance score over 2 runs: first 90, last 70, lowest 70, highest 90" })).toBeTruthy();
  });

  it("AC22: a URL shown twice in one run is two tables, the second named with its number", async () => {
    stub(() => reply(body({ urls: [{ url: URL_B, occurrence: 1, rows: [ROW(1)] }, { url: URL_B, occurrence: 2, rows: [ROW(1, { values: M({ lcpMs: 4000 }) })] }] })));
    renderRun();
    const section = await panel();
    expect(await within(section).findByRole("grid", { name: URL_B })).toBeTruthy();
    const second = within(section).getByRole("grid", { name: URL_B + " (2)" });
    expect(cells(within(second).getAllByRole("row")[1]!)[1]).toBe(number(4000));
    expect(within(section).getAllByRole("grid")).toHaveLength(2);
  });

  it("AC23: while the request is pending the panel shows a loading state; the values replace it", async () => {
    let release!: (response: Response) => void;
    stub(() => new Promise<Response>((done) => (release = done)));
    renderRun();
    const section = await panel();
    expect(await within(section).findByText("Loading performance values")).toBeTruthy();
    expect(within(section).queryByRole("grid")).toBeNull();
    release(reply(body()));
    expect(await within(section).findByRole("grid", { name: URL_A })).toBeTruthy();
    expect(screen.queryByText("Loading performance values")).toBeNull();
  });

  it("AC23a: a failed request shows the error with Retry, and Retry asks again", async () => {
    const asked = stub((call) => (call === 1 ? reply({ error: "internal" }, 500) : reply(body())));
    renderRun();
    const section = await panel();
    const retry = await within(section).findByRole("button", { name: "Retry" });
    expect(within(section).getByRole("alert")).toBeTruthy();
    expect(within(section).queryByRole("grid")).toBeNull();
    fireEvent.click(retry);
    expect(await within(section).findByRole("grid", { name: URL_A })).toBeTruthy();
    expect(asked.performanceCalls()).toBe(2);
    expect(within(section).queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("AC9: a run whose manifest listed more than 50 URLs says only the first 50 are kept; another run says nothing", async () => {
    stub(() => reply(body({ truncated: true })));
    renderRun();
    const section = await panel();
    expect(await within(section).findByText("Only the first 50 URLs are kept")).toBeTruthy();
    cleanup();
    stub(() => reply(body({ truncated: false })));
    renderRun();
    expect(await within(await panel()).findByRole("grid", { name: URL_A })).toBeTruthy();
    expect(screen.queryByText("Only the first 50 URLs are kept")).toBeNull();
  });

  it("AC16: the panel sits directly under the Release gate panel and states its help", async () => {
    stub(() => reply(body()));
    renderRun();
    const gate = (await screen.findByRole("heading", { name: "Release gate" })).closest("section")!;
    const performance = await panel();
    expect(gate.compareDocumentPosition(performance) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(performance).getByRole("button", { name: /help|about/i })).toBeTruthy();
  });

  it("the Performance help states the drop rule with its floors", () => {
    const text = HELP_TEXTS["run.performance"];
    for (const part of ["10 points", "20%", "300 ms", "100 ms", "0.05"]) expect(text, part).toContain(part);
    expect(text).toMatch(/LCP/);
    expect(text).toMatch(/TBT/);
    expect(text).toMatch(/CLS/);
  });
});
