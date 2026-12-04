import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { A11yMatrix, A11yRow, A11yValue } from "../api-accessibility";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { AccessibilityPage } from "./accessibility";

// TB-080b (ADR 0071), own unit tests of the matrix page: states, who sees the picker, the filter in the URL and the save form. The
// acceptance tests and the e2e walk are QA's (tb080b-accessibility.test.tsx).

const P = "P1";
const STATEMENT = "A statement the server sends, shown once.";
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const TARGETS: A11yMatrix["targets"] = [
  { id: "wcag-2.1-aa", name: "WCAG 2.1 level AA", version: "2.1", criteria: 50 },
  { id: "en-301-549-3.2.1", name: "EN 301 549 clause 9 (web content)", version: "V3.2.1", criteria: 50 },
  { id: "en-301-549-4.1.1", name: "EN 301 549 clause 9 (web content)", version: "V4.1.1", criteria: 55 },
];
const EMPTY = { supports: 0, "partially supports": 0, "does not support": 0, "not applicable": 0, "not evaluated": 0 };
const NONE: A11yMatrix = { targets: TARGETS, target: null, statement: STATEMENT, counts: EMPTY, rows: [] };
const row = (criterion: string, title: string, value: A11yValue = "not evaluated", over: Partial<A11yRow> = {}): A11yRow => ({
  criterion, level: "A", title, value, note: "", by: null, at: null, evidence: 0, ...over,
});
const ROWS = [
  row("1.1.1", "Non-text Content", "partially supports", { note: "Two icons lack names", by: "Ada", at: "2026-12-04T10:00:00Z", evidence: 2 }),
  row("1.2.1", "Audio-only and Video-only"),
  row("1.3.1", "Info and Relationships", "supports", { by: "", at: "2026-12-04T11:00:00Z" }),
];
const PINNED: A11yMatrix = {
  targets: TARGETS,
  target: { id: "wcag-2.1-aa", name: "WCAG 2.1 level AA", version: "2.1", attribution: "Credit line for the target." },
  statement: STATEMENT,
  counts: { ...EMPTY, supports: 1, "partially supports": 1, "not evaluated": 1 },
  rows: ROWS,
};

interface Stub {
  me?: unknown;
  matrix?: A11yMatrix | { status: number; error: string };
  pinRefused?: { status: number; error: string };
}
const calls: string[] = [];
function stub({ me, matrix = NONE, pinRefused }: Stub = {}) {
  calls.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      calls.push((init?.method ?? "GET") + " " + path);
      if (path === "/me") return reply(me ?? { mode: "local", user: null, projects: null, permissions: [], manualBrowser: false });
      if (path === "/projects") return reply([{ id: P, name: "Shop" }]);
      if (path === `/projects/${P}/accessibility/target` && init?.method === "PUT")
        return pinRefused ? reply({ error: pinRefused.error }, pinRefused.status) : reply(PINNED);
      if (path === `/projects/${P}/accessibility`) return "status" in matrix ? reply({ error: matrix.error }, matrix.status) : reply(matrix);
      if (path === `/projects/${P}/accessibility/detail`)
        return reply({ criterion: "1.1.1", level: "A", title: "Non-text Content", history: [{ value: "partially supports", note: "Two icons lack names", by: "Ada", at: "2026-12-04T10:00:00Z" }], evidence: [] });
      return reply({});
    }),
  );
}
const hosted = (permissions: string[]) => ({
  mode: "hosted", user: { id: "u1", username: "ada", name: "Ada", kind: "internal", admin: false }, projects: { [P]: permissions }, permissions: [], manualBrowser: false,
});
const renderPage = () =>
  render(
    <MeProvider>
      <ProjectProvider>
        <AccessibilityPage />
      </ProjectProvider>
    </MeProvider>,
  );

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
  localStorage.clear();
});

describe("Accessibility page: target (B1)", () => {
  it("no target: says so, and a member with settings.manage gets the picker and Pin (local mode too)", async () => {
    stub();
    renderPage();
    expect(await screen.findByText("No target set")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Target/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pin" })).toBeTruthy();
    expect(screen.queryByText(STATEMENT)).toBeNull();
  });

  it("no target, hosted without settings.manage: the text only", async () => {
    stub({ me: hosted(["manual.execute"]) });
    renderPage();
    expect(await screen.findByText("No target set")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Pin" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Target/ })).toBeNull();
  });

  it("the picker lists the catalogue with versions, and a pin shows the matrix from the answer without another read", async () => {
    stub({ me: hosted(["settings.manage"]) });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: /Target/ }));
    const options = within(await screen.findByRole("listbox")).getAllByRole("option").map((option) => option.textContent);
    expect(options).toEqual(TARGETS.map((target) => `${target.name}, version ${target.version}`));
    await user.click(screen.getByRole("option", { name: "WCAG 2.1 level AA, version 2.1" }));
    await user.click(screen.getByRole("button", { name: "Pin" }));
    expect(await screen.findByRole("table", { name: /WCAG 2.1 level AA, version 2.1/ })).toBeTruthy();
    expect(calls.filter((call) => call === `GET /projects/${P}/accessibility`)).toHaveLength(1);
  });

  it("a refused pin shows its sentence and keeps the picker", async () => {
    stub({ pinRefused: { status: 403, error: "forbidden" } });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: /Target/ }));
    await user.click(await screen.findByRole("option", { name: /WCAG 2.1/ }));
    await user.click(screen.getByRole("button", { name: "Pin" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Your role does not allow this.");
    expect(screen.getByText("No target set")).toBeTruthy();
  });
});

describe("Accessibility page: states", () => {
  it("loading, then the matrix", async () => {
    stub({ matrix: PINNED });
    renderPage();
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(await screen.findByRole("table")).toBeTruthy();
  });

  it("an error reads from the message table and offers Retry", async () => {
    stub({ matrix: { status: 500, error: "internal-error" } });
    renderPage();
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("refused (403, an external account): the message and no Retry", async () => {
    stub({ me: hosted([]), matrix: { status: 403, error: "forbidden" } });
    renderPage();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Your role does not allow this.");
    expect(within(alert).queryByRole("button")).toBeNull();
  });
});

describe("Accessibility page: the table (B16, B17)", () => {
  it("shows the statement once, the attribution, a named table with row headers, and the value as text", async () => {
    stub({ matrix: PINNED });
    renderPage();
    const table = await screen.findByRole("table", { name: /WCAG 2.1 level AA, version 2.1/ });
    expect(screen.getAllByText(STATEMENT)).toHaveLength(1);
    expect(screen.getByText("Credit line for the target.")).toBeTruthy();
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((item) => within(item).getByRole("rowheader").textContent)).toEqual(["1.1.1", "1.2.1", "1.3.1"]);
    const first = within(rows[0]!).getAllByRole("cell").map((cell) => cell.textContent);
    expect(first.slice(0, 5)).toEqual(["A", "Non-text Content", "Partially supports", "Two icons lack names", expect.stringContaining("Ada")]);
    expect(within(rows[1]!).getAllByRole("cell")[2]!.textContent).toBe("Not evaluated");
    // never recorded: no recorder, no time; an unnamed local tester keeps the time only
    expect(within(rows[1]!).getAllByRole("cell")[4]!.textContent).toBe("—");
    expect(within(rows[2]!).getAllByRole("cell")[4]!.textContent).not.toMatch(/^,|, $/);
  });

  it("counts per value double as the filter; the choice lives in the URL; an empty filter reads No criteria match", async () => {
    stub({ matrix: PINNED });
    const user = userEvent.setup();
    renderPage();
    const filter = await screen.findByRole("radiogroup", { name: "Show criteria by result" });
    expect(within(filter).getAllByRole("radio").map((button) => button.textContent)).toEqual(["All 3", "Supports 1", "Partially supports 1", "Does not support 0", "Not applicable 0", "Not evaluated 1"]);
    await user.click(within(filter).getByRole("radio", { name: "Not evaluated 1" }));
    await waitFor(() => expect(location.hash).toBe("#/accessibility?result=not+evaluated"));
    const table = await screen.findByRole("table");
    await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(2));
    await user.click(within(filter).getByRole("radio", { name: "Does not support 0" }));
    expect(await screen.findByText("No criteria match")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });
});

describe("Accessibility page: a criterion's details", () => {
  it("opens from the row button; the save form asks for a note on Partially supports and sends nothing", async () => {
    stub({ matrix: PINNED });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Details of criterion 1.1.1" }));
    const dialog = await screen.findByRole("dialog", { name: "Criterion 1.1.1: Non-text Content" });
    expect(await within(dialog).findByText("History")).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: /Result/ }));
    await user.click(await screen.findByRole("option", { name: "Does not support" }));
    await user.click(within(dialog).getByRole("button", { name: "Save result" }));
    expect(await within(dialog).findByText("Add a note for this result.")).toBeTruthy();
    expect(calls.some((call) => call.startsWith("POST"))).toBe(false);
  });

  it("without manual.execute the details have history and evidence but no form, upload or delete", async () => {
    stub({ me: hosted(["view"]), matrix: PINNED });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Details of criterion 1.1.1" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("History")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Save result" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /Attach a file/ })).toBeNull();
  });
});
