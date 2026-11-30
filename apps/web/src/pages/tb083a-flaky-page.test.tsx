import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { CasesPage } from "./cases";

// TB-083a (QA): the Flaky view's rate cell while the ranking loads ("…") and after it failed ("—"), and the 200-row paging over the
// sorted list. The rest of the page is in case-flaky.test.tsx.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const entry = (key: string) => ({
  key, title: "Case " + key, source: "auto", caseId: null, folder: "", priority: null, owner: "", file: null, suite: null, latest: "passed", latestRunId: null, latestAt: null,
  history: [], flips: 2, failedInLast5: 0, manual: null,
});

function stub(catalog: unknown[], ranking: () => Promise<Response>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      if (path === "/me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === `/projects/${P}/catalog`) return reply(200, catalog);
      if (path === `/projects/${P}/flaky-rates`) return ranking();
      return reply(200, []);
    }),
  );
}
const mount = () =>
  render(
    <MeProvider>
      <ProjectProvider>
        <CasesPage location={{ path: ["cases"], query: new URLSearchParams("view=flaky") }} />
      </ProjectProvider>
    </MeProvider>,
  );
const rateCells = async () => {
  const table = await screen.findByRole("table", { name: "Test cases" });
  const index = within(table).getAllByRole("columnheader").findIndex((header) => /Flaky rate, 30 days/.test(header.textContent ?? ""));
  expect(index, "the rate column").toBeGreaterThan(-1);
  return within(table).getAllByRole("row").slice(1).map((row) => row.querySelectorAll("td")[index]?.textContent);
};
const linkKeys = async () => within(await screen.findByRole("table", { name: "Test cases" })).getAllByRole("link").map((link) => link.textContent);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("TB-083a Flaky view cells", () => {
  it("shows … in every rate cell, in catalog order, while the ranking loads", async () => {
    stub([entry("B-1"), entry("A-1")], () => new Promise<Response>(() => {}));
    mount();
    await waitFor(async () => expect(await rateCells()).toEqual(["…", "…"]));
    expect(await linkKeys()).toEqual(["B-1", "A-1"]);
  });

  it("shows — in every rate cell, in catalog order, with the alert, when the ranking fails", async () => {
    stub([entry("B-1"), entry("A-1")], async () => reply(500, { error: "internal" }));
    mount();
    expect((await screen.findByRole("alert")).textContent).toContain("Flaky rates could not be loaded.");
    await waitFor(async () => expect(await rateCells()).toEqual(["—", "—"]));
    expect(await linkKeys()).toEqual(["B-1", "A-1"]);
  });
});

describe("TB-083a Flaky view paging", () => {
  // 250 cases in the view; the ranked ones sit at the end of the catalog (keys Z-1xx), so they only reach page one by the sort.
  const catalog = [...Array.from({ length: 230 }, (_, index) => entry("A-" + String(index).padStart(3, "0"))), entry("Z-001"), entry("Z-002")];
  const ranking = [
    { caseKey: "Z-002", flaky: 1, results: 2, rate: 0.5 },
    { caseKey: "Z-001", flaky: 1, results: 4, rate: 0.25 },
  ];

  it("pages the sorted list: the ranked cases come first on page one, 200 rows are shown, and Show more adds the rest in order", async () => {
    stub(catalog, async () => reply(200, { items: ranking }));
    mount();
    await waitFor(async () => expect((await linkKeys()).slice(0, 3)).toEqual(["Z-002", "Z-001", "A-000"]));
    const first = await linkKeys();
    expect(first).toHaveLength(200);
    expect(first.at(-1)).toBe("A-197");
    expect(screen.getByText(/Showing 200 of 232/)).toBeTruthy();
    expect((await rateCells()).slice(0, 3)).toEqual(["50% (1 of 2)", "25% (1 of 4)", "None"]);
    fireEvent.click(screen.getByRole("button", { name: "Show 32 more" }));
    await waitFor(async () => expect(await linkKeys()).toHaveLength(232));
    expect((await linkKeys()).at(-1)).toBe("A-229");
    expect(screen.queryByText(/Showing 200 of/)).toBeNull();
  });
});
