import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import type { TestCase } from "../api-testing";
import { CaseDialog } from "./case-forms";
import { CasesPage } from "./cases";
import { ManualPage } from "./manual";

// TB-050 slice a, web criteria 16 and 23-30: the case form, the catalog drawer and filter, and the runner.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const CASE: TestCase = {
  id: "c1",
  projectId: P,
  key: "LOGIN-01",
  title: "Locked user cannot sign in",
  folder: "Auth",
  category: "functional",
  priority: "high",
  owner: "",
  preconditions: [],
  steps: [
    { number: 1, action: "Open the app", expected: "The sign-in page shows", data: "" },
    { number: 2, action: "Sign in", expected: "A refusal shows", data: "locked.user" },
    { number: 3, action: "Close the tab", expected: "The tab closes", data: "" },
  ],
  tags: [],
  status: "ready",
  source: "manual",
  version: 5,
  requirementKeys: [],
  objective: "Prove a locked user is refused.",
  testData: ["locked.user"],
  postconditions: ["The account stays locked"],
  riskKeys: ["RISK-7"],
  executionType: "automated",
  estimateMinutes: 10,
  automation: { specFile: "e2e/login.spec.ts", testTitle: "LOGIN-01 locked", commit: "abc1234", forVersion: 3 },
  updatedAt: "2026-01-02T00:00:00Z",
  updatedBy: "",
};

interface Call {
  method: string;
  path: string;
  body: any;
}

/** Local mode server stub; every call is recorded. `route` answers first. */
function stub(route: (path: string, method: string, query: URLSearchParams) => unknown = () => undefined) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url, "http://localhost");
      const path = parsed.pathname.replace("/api/v1", "");
      const method = init?.method ?? "GET";
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const routed = route(path, method, parsed.searchParams);
      if (routed instanceof Response) return routed;
      if (routed !== undefined) return reply(200, routed);
      if (path === "/me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path.endsWith("/versions")) return reply(200, []);
      return reply(200, []);
    }),
  );
  return calls;
}

const writes = (calls: Call[]) => calls.filter((call) => call.method === "POST" || call.method === "PATCH");

function openDialog(value: TestCase | "new", onSaved = vi.fn()) {
  render(
    <MeProvider>
      <CaseDialog projectId={P} value={value} onClose={() => {}} onSaved={onSaved} />
    </MeProvider>,
  );
  return onSaved;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("TB-050 case form", () => {
  it("AC23: the form shows Objective, Test data, the step table, Postconditions, Requirements, Risks, Execution type, Estimate and the Automation group", async () => {
    stub((path) => (path === `/projects/${P}/requirements` ? [{ id: "r1", key: "REQ-1", title: "Sign in", url: null, documentId: null, source: "", anchor: "", textLength: 0 }] : undefined));
    openDialog("new");
    const dialog = await screen.findByRole("dialog", { name: "New case" });
    for (const name of ["Objective", "Test data", "Postconditions", "Risks", "Estimate in minutes", "Spec file", "Test title", "Commit", "Written for version"])
      expect(within(dialog).getByRole("textbox", { name: new RegExp("^" + name) }), name).toBeTruthy();
    expect(executionSelect(dialog)).toBeTruthy();
    // TB-067: Requirements is a list of the project's requirements to tick (a filter box over check boxes), not a typed field.
    expect(within(dialog).getByRole("group", { name: "Requirements" })).toBeTruthy();
    expect(await within(dialog).findByRole("textbox", { name: "Filter requirements" })).toBeTruthy();
    const table = within(dialog).getByRole("table", { name: "Steps" });
    expect(within(table).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(["No.", "Action", "Test data", "Expected"]);
    expect(within(dialog).getByRole("group", { name: "Automation" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Add step" })).toBeTruthy();
  });

  it("AC27: the text 'Do not type passwords or tokens' is visible next to Test data and describes the field", async () => {
    stub();
    openDialog("new");
    const dialog = await screen.findByRole("dialog", { name: "New case" });
    const field = within(dialog).getByRole("textbox", { name: /^Test data/ });
    const note = within(dialog).getAllByText(/Do not type passwords or tokens/).find((element) => element.id && (field.getAttribute("aria-describedby") ?? "").includes(element.id))!; // the steps hint repeats the sentence
    expect(note.checkVisibility?.() ?? true).toBe(true);
    const described = (field.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent ?? "");
    expect(described.join(" ")).toMatch(/Do not type passwords or tokens/);
  });

  it("AC24: add, move and remove rows renumber at once and the buttons are named 'Move step N up', 'Move step N down', 'Remove step N'", async () => {
    stub();
    const user = userEvent.setup({ delay: null });
    openDialog(CASE);
    const dialog = await screen.findByRole("dialog", { name: /LOGIN-01/ });
    const labelled = () => within(dialog).getAllByRole("textbox", { name: /^Action, step/ }).map((box) => (box as HTMLInputElement).value);
    expect(labelled()).toEqual(["Open the app", "Sign in", "Close the tab"]);
    for (const name of ["Move step 2 up", "Move step 2 down", "Remove step 3"]) expect(within(dialog).getByRole("button", { name }), name).toBeTruthy();
    // The first row cannot move up and the last cannot move down.
    expect((within(dialog).getByRole("button", { name: "Move step 1 up" }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(dialog).getByRole("button", { name: "Move step 3 down" }) as HTMLButtonElement).disabled).toBe(true);
    // Move step 3 up: the row that was third is now second, and its field is named by the new number.
    await user.click(within(dialog).getByRole("button", { name: "Move step 3 up" }));
    expect(labelled()).toEqual(["Open the app", "Close the tab", "Sign in"]);
    expect((within(dialog).getByRole("textbox", { name: "Action, step 2" }) as HTMLInputElement).value).toBe("Close the tab");
    await user.click(within(dialog).getByRole("button", { name: "Move step 1 down" }));
    expect(labelled()).toEqual(["Close the tab", "Open the app", "Sign in"]);
    // Remove the first row: three rows become two and the numbers close up.
    await user.click(within(dialog).getByRole("button", { name: "Remove step 1" }));
    expect(labelled()).toEqual(["Open the app", "Sign in"]);
    expect(within(dialog).queryByRole("button", { name: "Remove step 3" })).toBeNull();
    // Add a row: it is step 3, empty.
    await user.click(within(dialog).getByRole("button", { name: "Add step" }));
    expect((within(dialog).getByRole("textbox", { name: "Action, step 3" }) as HTMLInputElement).value).toBe("");
    expect(within(dialog).getByRole("button", { name: "Remove step 3" })).toBeTruthy();
  });

  it("AC25: a row with an empty Action or Expected shows an inline error on that row and nothing is sent", async () => {
    const calls = stub();
    const user = userEvent.setup({ delay: null });
    openDialog("new");
    const dialog = await screen.findByRole("dialog", { name: "New case" });
    await user.type(within(dialog).getByRole("textbox", { name: "Key" }), "T01");
    await user.type(within(dialog).getByRole("textbox", { name: "Title" }), "A case");
    await user.click(within(dialog).getByRole("button", { name: "Add step" }));
    await user.click(within(dialog).getByRole("button", { name: "Add step" }));
    await user.type(within(dialog).getByRole("textbox", { name: "Action, step 1" }), "Do it");
    await user.type(within(dialog).getByRole("textbox", { name: "Expected, step 1" }), "It is done");
    // Row 2 has only an Action.
    await user.type(within(dialog).getByRole("textbox", { name: "Action, step 2" }), "Do more");
    await user.click(within(dialog).getByRole("button", { name: "Create case" }));
    await waitFor(() => expect(within(dialog).getByText("Enter what should be observed.")).toBeTruthy());
    expect(within(dialog).getByRole("textbox", { name: "Expected, step 2" }).getAttribute("aria-invalid")).toBe("true");
    expect(within(dialog).getByRole("textbox", { name: "Expected, step 1" }).getAttribute("aria-invalid")).not.toBe("true");
    expect(within(dialog).queryByText("Enter what the tester does.")).toBeNull();
    expect(writes(calls)).toEqual([]);
    // Empty Action instead: the other message, on row 2 again.
    await user.clear(within(dialog).getByRole("textbox", { name: "Action, step 2" }));
    await user.type(within(dialog).getByRole("textbox", { name: "Expected, step 2" }), "Seen");
    await user.click(within(dialog).getByRole("button", { name: "Create case" }));
    await waitFor(() => expect(within(dialog).getByText("Enter what the tester does.")).toBeTruthy());
    expect(writes(calls)).toEqual([]);
  });

  it("AC26: Execution type Automated with an empty spec file or test title shows an inline error and sends nothing", async () => {
    const calls = stub();
    const user = userEvent.setup({ delay: null });
    openDialog("new");
    const dialog = await screen.findByRole("dialog", { name: "New case" });
    await user.type(within(dialog).getByRole("textbox", { name: "Key" }), "T02");
    await user.type(within(dialog).getByRole("textbox", { name: "Title" }), "Automated case");
    await user.click(executionSelect(dialog));
    await user.click(await screen.findByRole("option", { name: "Automated" }));
    await user.click(within(dialog).getByRole("button", { name: "Create case" }));
    await waitFor(() => expect(within(dialog).getByText("Enter the spec file of the automated test.")).toBeTruthy());
    expect(within(dialog).getByText("Enter the title of the automated test.")).toBeTruthy();
    expect(within(dialog).getByRole("textbox", { name: /^Spec file/ }).getAttribute("aria-invalid")).toBe("true");
    expect(writes(calls)).toEqual([]);
    // Only the title missing: one error left.
    await user.type(within(dialog).getByRole("textbox", { name: /^Spec file/ }), "e2e/t02.spec.ts");
    await user.click(within(dialog).getByRole("button", { name: "Create case" }));
    await waitFor(() => expect(within(dialog).queryByText("Enter the spec file of the automated test.")).toBeNull());
    expect(within(dialog).getByText("Enter the title of the automated test.")).toBeTruthy();
    expect(writes(calls)).toEqual([]);
    // Both filled: the case is sent with the link.
    await user.type(within(dialog).getByRole("textbox", { name: /^Test title/ }), "T02 works");
    await user.click(within(dialog).getByRole("button", { name: "Create case" }));
    await waitFor(() => expect(writes(calls).length).toBe(1));
    expect(writes(calls)[0]!.body.executionType).toBe("automated");
    expect(writes(calls)[0]!.body.automation).toMatchObject({ specFile: "e2e/t02.spec.ts", testTitle: "T02 works" });
  });

  it("AC18: an old case saved without touching a field sends every field with its loaded values and automation null; the loaded forVersion goes back unchanged", async () => {
    const old: TestCase = { ...CASE, objective: "", testData: [], postconditions: [], riskKeys: [], executionType: "manual", estimateMinutes: null, automation: null, steps: [{ number: 1, action: "Open", expected: "Opens", data: "" }] };
    const calls = stub();
    const user = userEvent.setup({ delay: null });
    const saved = openDialog(old);
    const dialog = await screen.findByRole("dialog", { name: /LOGIN-01/ });
    await user.click(within(dialog).getByRole("button", { name: "Save new version" }));
    await waitFor(() => expect(saved).toHaveBeenCalled());
    const [write] = writes(calls);
    expect(write).toMatchObject({ method: "PATCH", path: "/cases/c1" });
    expect(write!.body).toMatchObject({ objective: "", testData: [], postconditions: [], riskKeys: [], executionType: "manual", estimateMinutes: null, automation: null, steps: [{ action: "Open", expected: "Opens", data: "" }] });
    // A linked case: the pinned version is sent back as loaded, not raised to the case's version.
    cleanup();
    const calls2 = stub();
    openDialog(CASE);
    const dialog2 = await screen.findByRole("dialog", { name: /LOGIN-01/ });
    expect((within(dialog2).getByRole("textbox", { name: /^Written for version/ }) as HTMLInputElement).value).toBe("3");
    await user.click(within(dialog2).getByRole("button", { name: "Save new version" }));
    await waitFor(() => expect(writes(calls2).length).toBe(1));
    expect(writes(calls2)[0]!.body.automation).toEqual({ specFile: "e2e/login.spec.ts", testTitle: "LOGIN-01 locked", commit: "abc1234", forVersion: 3 });
    expect(writes(calls2)[0]!.body.steps.map((entry: { data: string }) => entry.data)).toEqual(["", "locked.user", ""]);
  });

  it("AC28: every control in the form has an accessible name, and the step controls are reachable by Tab", async () => {
    stub();
    const user = userEvent.setup({ delay: null });
    openDialog(CASE);
    const dialog = await screen.findByRole("dialog", { name: /LOGIN-01/ });
    const controls = within(dialog).getAllByRole("textbox").concat(within(dialog).getAllByRole("button"), within(dialog).queryAllByRole("combobox"));
    const unnamed = controls.filter((control) => !(control.getAttribute("aria-label") || control.getAttribute("aria-labelledby") || (control as HTMLInputElement).labels?.length || control.textContent?.trim()));
    expect(unnamed.map((control) => control.outerHTML.slice(0, 80))).toEqual([]);
    // Tab from the Action of step 1 reaches its test data and expected result, then step 2.
    within(dialog).getByRole("textbox", { name: "Action, step 1" }).focus();
    await user.tab();
    expect(document.activeElement).toBe(within(dialog).getByRole("textbox", { name: "Test data, step 1" }));
    await user.tab();
    expect(document.activeElement).toBe(within(dialog).getByRole("textbox", { name: "Expected, step 1" }));
    // The row buttons are focusable and operated with the keyboard.
    const down = within(dialog).getByRole("button", { name: "Move step 1 down" });
    down.focus();
    await user.keyboard("{Enter}");
    expect((within(dialog).getByRole("textbox", { name: "Action, step 1" }) as HTMLInputElement).value).toBe("Sign in");
  });

  it("a server field error maps to its field: objective too-long shows under Objective", async () => {
    stub((path, method) => (method === "POST" && path === `/projects/${P}/cases` ? reply(400, { error: "too-long", field: "objective" }) : undefined));
    const user = userEvent.setup({ delay: null });
    openDialog("new");
    const dialog = await screen.findByRole("dialog", { name: "New case" });
    await user.type(within(dialog).getByRole("textbox", { name: "Key" }), "T03");
    await user.type(within(dialog).getByRole("textbox", { name: "Title" }), "x");
    await user.click(within(dialog).getByRole("button", { name: "Create case" }));
    await waitFor(() => expect(within(dialog).getByRole("textbox", { name: /^Objective/ }).getAttribute("aria-invalid")).toBe("true"));
  });
});

const mount = (ui: React.ReactNode) =>
  render(
    <MeProvider>
      <ProjectProvider>{ui}</ProjectProvider>
    </MeProvider>,
  );

describe("TB-050 case view, catalog and runner", () => {
  const catalog = (entries: unknown[], cases: TestCase[]) => (path: string) =>
    path === `/projects/${P}/catalog` ? entries : path === `/projects/${P}/cases` ? cases : undefined;
  const entry = (key: string, extra: Record<string, unknown> = {}) => ({
    key, title: key + " title", module: "Auth", source: "manual", owner: "", file: null, last: null, history: [], ...extra,
  });

  it("AC16: a case at version 5 with the test written for version 3 shows 'Test written for v3; the case is v5'", async () => {
    stub(catalog([entry("LOGIN-01")], [CASE]));
    mount(<CasesPage location={{ path: ["cases"], query: new URLSearchParams("case=LOGIN-01") }} />);
    expect(await screen.findByText("Test written for v3; the case is v5")).toBeTruthy();
  });

  it("AC16: a test written for the current version shows no stale notice", async () => {
    stub(catalog([entry("LOGIN-01")], [{ ...CASE, automation: { ...CASE.automation!, forVersion: 5 } }]));
    mount(<CasesPage location={{ path: ["cases"], query: new URLSearchParams("case=LOGIN-01") }} />);
    await screen.findByText("e2e/login.spec.ts");
    expect(screen.queryByText(/Test written for/)).toBeNull();
  });

  it("AC16: a test written for a version ahead of the case shows no stale notice", async () => {
    stub(catalog([entry("LOGIN-01")], [{ ...CASE, automation: { ...CASE.automation!, forVersion: 7 } }]));
    mount(<CasesPage location={{ path: ["cases"], query: new URLSearchParams("case=LOGIN-01") }} />);
    await screen.findByText("e2e/login.spec.ts");
    expect(screen.queryByText(/Test written for/)).toBeNull();
  });

  it("AC29: the Execution type filter lists only the chosen type; entries without a case drop out; the derived Type filter is still there", async () => {
    const cases = [
      { ...CASE, id: "a", key: "A-1", executionType: "automation_candidate" as const, automation: null },
      { ...CASE, id: "b", key: "B-1", executionType: "manual" as const, automation: null },
    ];
    stub(catalog([entry("A-1"), entry("B-1"), entry("ONLY-AUTO", { source: "auto" })], cases));
    mount(<CasesPage location={{ path: ["cases"], query: new URLSearchParams("execution=automation_candidate") }} />);
    expect(await screen.findByText("A-1 title")).toBeTruthy();
    expect(screen.queryByText("B-1 title")).toBeNull();
    expect(screen.queryByText("ONLY-AUTO title")).toBeNull();
    expect(screen.getAllByRole("button", { name: /Type/ }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: /Execution/ }).length).toBeGreaterThan(0);
  });

  it("AC29: with no execution filter every entry is listed", async () => {
    const cases = [{ ...CASE, id: "a", key: "A-1", automation: null }, { ...CASE, id: "b", key: "B-1", executionType: "manual" as const, automation: null }];
    stub(catalog([entry("A-1"), entry("B-1"), entry("ONLY-AUTO", { source: "auto" })], cases));
    mount(<CasesPage location={{ path: ["cases"], query: new URLSearchParams("") }} />);
    for (const title of ["A-1 title", "B-1 title", "ONLY-AUTO title"]) expect(await screen.findByText(title)).toBeTruthy();
  });

  it("AC30: the cycle runner shows objective, test data, step data and postconditions read-only, numbered from the step number", async () => {
    const cycle = { id: "C1", projectId: P, planId: null, name: "Smoke", environmentId: null, tester: "lee", status: "open", createdAt: "2026-10-01T09:00:00Z", counts: { untested: 1, passed: 0, failed: 0, blocked: 0, skipped: 0 } };
    const detail = {
      ...cycle,
      items: [{
        caseId: "c1", seq: 1, caseVersion: 5, status: "untested", note: "", defectKey: null, executedAt: null, stepResults: [],
        case: { key: "LOGIN-01", title: "Locked", folder: "", priority: "high", preconditions: ["An account"], objective: CASE.objective, testData: CASE.testData, postconditions: CASE.postconditions, steps: CASE.steps },
      }],
    };
    stub((path, method) => (path === `/projects/${P}/cycles` ? [cycle] : path === "/cycles/C1" && method === "GET" ? detail : undefined));
    mount(<ManualPage cycleId="C1" />);
    expect(await screen.findByText("Prove a locked user is refused.")).toBeTruthy();
    expect(screen.getByText("Test data")).toBeTruthy();
    expect(screen.getAllByText("locked.user").length).toBeGreaterThan(0);
    expect(screen.getByText("Test data: locked.user")).toBeTruthy();
    expect(screen.getByText("The account stays locked")).toBeTruthy();
    expect(screen.getByText("Postconditions")).toBeTruthy();
    const table = screen.getByRole("table", { name: "Steps, expected and actual" });
    expect(within(table).getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("cell")[0]!.textContent)).toEqual(["1", "2", "3"]);
    // Read-only: no textbox holds the objective or the test data.
    expect(screen.queryByRole("textbox", { name: /Objective|Test data/ })).toBeNull();
  });

  it("AC30: an old snapshot without the new fields still opens in the runner", async () => {
    const cycle = { id: "C2", projectId: P, planId: null, name: "Old", environmentId: null, tester: "", status: "open", createdAt: "2026-10-01T09:00:00Z", counts: { untested: 1, passed: 0, failed: 0, blocked: 0, skipped: 0 } };
    const detail = { ...cycle, items: [{ caseId: "c9", seq: 1, caseVersion: 1, status: "untested", note: "", defectKey: null, executedAt: null, stepResults: [], case: { key: "OLD-1", title: "Old case", folder: "", priority: "low", preconditions: [], objective: "", testData: [], postconditions: [], steps: [{ number: 1, action: "Open", expected: "Opens", data: "" }] } }] };
    stub((path, method) => (path === `/projects/${P}/cycles` ? [cycle] : path === "/cycles/C2" && method === "GET" ? detail : undefined));
    mount(<ManualPage cycleId="C2" />);
    expect(await screen.findByText("Open")).toBeTruthy();
    expect(screen.queryByText("Postconditions")).toBeNull();
    expect(screen.queryByText("Objective")).toBeNull();
  });
});


/** The select's trigger; the help icon next to the label is a second button with the same words in its name. */
function executionSelect(dialog: HTMLElement) {
  return within(dialog).getAllByRole("button", { name: /Execution type/ }).find((button) => !/help/i.test(button.getAttribute("aria-label") ?? "") && button.getAttribute("aria-haspopup") === "listbox")!;
}
