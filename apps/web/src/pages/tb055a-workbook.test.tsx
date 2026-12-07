import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api";
import { CLASS_LABELS, CLASS_ORDER, FIELD_LABELS, MAPPING_FIELDS, issueText, workbookMessage, type PreviewRow, type RowClass } from "../api-workbook";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { ProjectPage } from "./project";

// TB-055a (ADR 0072) acceptance, page level, on top of the engineer's workbook.test.tsx: criterion 5 and 7 (the "Choose workbook"
// button only when the server reports the picker, the typed path field always, a pick fills the field and stores nothing, a cancel
// keeps it), the UI side of the errors (each code of the contract shows its message, with `detail` used, next to the field it
// concerns and announced), the class names as text, the 100-row paging, criterion 8, 10, 13 (what the page sends) and criterion 62
// (labels, required marks, the live region). The server contract is proved over HTTP in apps/server/src/tb055a-workbook.test.ts and the
// real-browser walk, with the keyboard-only walk and the accessibility sweep, in apps/web/e2e/tb055a-workbook.spec.ts. The tab is
// reached through the project page (`?tab=workbook`), so the tests do not depend on the name the page file exports.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const flat = (text: string | null) => (text ?? "").replace(/\s+/g, " ").trim();

// Texts the page shows, collected here so a wording change is one edit.
const UI = {
  tab: "Workbook",
  pathField: /path/i,
  choose: "Choose workbook",
  use: "Use this workbook",
  remove: "Remove workbook",
  readHeaders: "Read headers",
  save: "Save mapping",
  check: "Check workbook",
  sheet: /^Sheet/,
  headerRow: /Header row/,
  oneCell: "Steps in one cell",
  perStep: "One row per step",
  notMapped: "Not mapped",
};

const SOURCE = { path: "/team/sheets/cases.xlsx", fileName: "cases.xlsx", sheet: null, headerRow: 1, layout: "one-cell", mapping: {}, values: {}, updatedAt: "2026-12-05T10:00:00Z" };
const SAVED = { ...SOURCE, sheet: "Cases", mapping: { key: "ID", title: "Name", priority: "Prio" }, values: { priority: { P1: "high" } } };
const HEADERS = ["ID", "Name", "Prio", "Steps", "Expected"];
const COUNTS = (over: Partial<Record<RowClass, number>> = {}): Record<RowClass, number> => ({ new: 0, changed: 0, unchanged: 0, invalid: 0, "edited-here": 0, "key-exists": 0, missing: 0, ...over });
// TB-055b: every Preview carries the file's modified time and the possible conflict copies (both required).
const FILE = { modifiedAt: "2026-12-05T09:30:00Z", conflictCopies: [] as Array<{ name: string; modifiedAt: string }> };
const row = (n: number, over: Partial<PreviewRow> = {}): PreviewRow => ({ row: n + 1, key: "K" + String(n).padStart(3, "0"), title: "Case " + n, class: "new", differs: [], errors: [], warnings: [], ...over });

type Handler = (body: Record<string, unknown>, url: URL) => { status: number; body: unknown };
interface Options {
  hosted?: boolean;
  filePicker?: boolean;
  source?: unknown;
  picked?: string | null;
  handlers?: Record<string, Handler>;
}

/** A local (or hosted) server for the project page; every call is recorded as `METHOD /path?query body`. */
function stubServer({ hosted = false, filePicker = false, source = null, picked = null, handlers = {} }: Options = {}) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url, "http://localhost");
      const path = u.pathname.replace("/api/v1", "");
      const method = init?.method ?? "GET";
      const call = `${method} ${path}${u.search}`;
      calls.push(init?.body ? call + " " + init.body : call);
      if (path === "/me")
        return hosted
          ? reply(200, { mode: "hosted", user: { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: true, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null }, projects: { [P]: ["settings.manage"] }, permissions: [] })
          : reply(200, { mode: "local", user: null, projects: null, permissions: [] });
      const own = handlers[`${method} ${path}`];
      if (own) {
        const answer = own(init?.body ? JSON.parse(String(init.body)) : {}, u);
        return reply(answer.status, answer.body);
      }
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/projects/" + P) return reply(200, PROJECT);
      if (path === `/projects/${P}/workbook` && method === "GET") return reply(200, { source, filePicker });
      if (path === `/projects/${P}/workbook/picker`) return reply(200, { path: picked });
      if (path === `/projects/${P}/workbook/headers`) return reply(200, { sheets: ["Cases", "Archive"], headers: u.searchParams.get("sheet") ? HEADERS : null });
      if (path === "/git-setup") return reply(200, { git: { found: true, version: "2.43.0" }, ssh: { found: true, version: "OpenSSH_9.6p1" }, host: null, folderPicker: false });
      return reply(200, []);
    }),
  );
  return calls;
}

function AfterMe({ children }: { children: ReactNode }) {
  return useMe().me ? <>{children}</> : null;
}

/** Opens the Workbook tab of the project page. */
async function openTab() {
  location.hash = `#/projects/${P}?tab=workbook`;
  render(
    <MeProvider>
      <AfterMe>
        <ProjectProvider>
          <ProjectPage projectId={P} />
        </ProjectProvider>
      </AfterMe>
    </MeProvider>,
  );
  await screen.findByRole("tab", { name: UI.tab, selected: true });
}

/** The control a visible label names (native select or text field, or the button of a listbox select). */
const control = (label: string | RegExp) => screen.getByLabelText(label, typeof label === "string" ? { exact: true } : undefined);
const field = () => screen.getByRole("textbox", { name: UI.pathField });
/** Picks an option of a select, native or not. */
async function choose(label: string | RegExp, option: string) {
  const element = control(label);
  if (element instanceof HTMLSelectElement) return userEvent.selectOptions(element, option);
  await userEvent.click(element);
  await userEvent.click(await screen.findByRole("option", { name: option }));
}
/** React Aria renders its table as a grid. */
const rowsTable = () => screen.getByRole("grid", { name: "Workbook rows" });
const called = (calls: string[], prefix: string) => calls.filter((call) => call.startsWith(prefix));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
});

describe("TB-055a: the source (criteria 5 and 7)", () => {
  it("AC5: no Choose workbook button when the server reports no picker; the path field and Use this workbook are there", async () => {
    stubServer({ filePicker: false });
    await openTab();
    expect(await screen.findByRole("textbox", { name: UI.pathField })).toBeTruthy();
    expect(screen.getByRole("button", { name: UI.use })).toBeTruthy();
    expect(screen.queryByRole("button", { name: UI.choose })).toBeNull();
  });

  it("AC5: with the picker reported, the button is offered beside the path field", async () => {
    stubServer({ filePicker: true });
    await openTab();
    expect(await screen.findByRole("button", { name: UI.choose })).toBeTruthy();
    expect(field()).toBeTruthy();
  });

  it("AC5: a picked path fills the field and stores nothing; a cancel keeps what was typed", async () => {
    const calls = stubServer({ filePicker: true, picked: "/team/sheets/picked.xlsx" });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.choose }));
    await waitFor(() => expect((field() as HTMLInputElement).value).toBe("/team/sheets/picked.xlsx"));
    expect(called(calls, "POST /projects/" + P + "/workbook/picker")).toHaveLength(1);
    expect(called(calls, "PUT ")).toEqual([]);
    // A cancel (`path: null`) keeps the field.
    cleanup();
    vi.unstubAllGlobals();
    const again = stubServer({ filePicker: true, picked: null });
    await openTab();
    await userEvent.type(await screen.findByRole("textbox", { name: UI.pathField }), "/typed/by/hand.xlsx");
    await userEvent.click(screen.getByRole("button", { name: UI.choose }));
    await waitFor(() => expect(called(again, "POST ").some((call) => call.includes("/workbook/picker"))).toBe(true));
    expect((field() as HTMLInputElement).value).toBe("/typed/by/hand.xlsx");
    expect(called(again, "PUT ")).toEqual([]);
  });

  it("AC7: in the browser the typed path is saved with Use this workbook (PUT /workbook with the path)", async () => {
    let current: unknown = null;
    const calls = stubServer({
      filePicker: false,
      handlers: {
        [`GET /projects/${P}/workbook`]: () => ({ status: 200, body: { source: current, filePicker: false } }),
        [`PUT /projects/${P}/workbook`]: () => {
          current = SOURCE;
          return { status: 200, body: { source: SOURCE, filePicker: false, sheets: ["Cases", "Archive"] } };
        },
      },
    });
    await openTab();
    await userEvent.type(await screen.findByRole("textbox", { name: UI.pathField }), "/team/sheets/cases.xlsx");
    await userEvent.click(screen.getByRole("button", { name: UI.use }));
    await waitFor(() => expect(called(calls, `PUT /projects/${P}/workbook `)).toHaveLength(1));
    expect(JSON.parse(called(calls, `PUT /projects/${P}/workbook `)[0]!.split(" ").slice(2).join(" "))).toEqual({ path: "/team/sheets/cases.xlsx" });
    await screen.findByText("cases.xlsx");
  });

  it("AC59: Remove workbook asks first; the file is unlinked only after the confirmation", async () => {
    const calls = stubServer({ source: SOURCE, handlers: { [`DELETE /projects/${P}/workbook`]: () => ({ status: 204, body: null }) } });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.remove }));
    expect(called(calls, "DELETE ")).toEqual([]);
    const dialog = await screen.findByRole("dialog");
    // Declining leaves it.
    await userEvent.click(within(dialog).getByRole("button", { name: /cancel/i }));
    expect(called(calls, "DELETE ")).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: UI.remove }));
    const second = await screen.findByRole("dialog");
    await userEvent.click(within(second).getByRole("button", { name: /remove/i }));
    await waitFor(() => expect(called(calls, "DELETE ")).toEqual([`DELETE /projects/${P}/workbook`]));
  });
});

describe("TB-055a: hosted shows nothing (criterion 57, page side)", () => {
  it("AC57: no Workbook tab and no workbook request on a hosted instance", async () => {
    const calls = stubServer({ hosted: true });
    location.hash = `#/projects/${P}`;
    render(
      <MeProvider>
        <AfterMe>
          <ProjectProvider>
            <ProjectPage projectId={P} />
          </ProjectProvider>
        </AfterMe>
      </MeProvider>,
    );
    await screen.findByRole("tab", { name: "Environments" });
    expect(screen.queryByRole("tab", { name: UI.tab })).toBeNull();
    expect(calls.some((call) => call.includes("/workbook"))).toBe(false);
  });

  it("AC57: local has the Workbook tab, after Shared folder", async () => {
    stubServer({});
    location.hash = `#/projects/${P}`;
    render(
      <MeProvider>
        <AfterMe>
          <ProjectProvider>
            <ProjectPage projectId={P} />
          </ProjectProvider>
        </AfterMe>
      </MeProvider>,
    );
    await screen.findByRole("tab", { name: "Environments" });
    const names = screen.getAllByRole("tab").map((tab) => flat(tab.textContent));
    expect(names).toContain(UI.tab);
    expect(names.indexOf(UI.tab)).toBeGreaterThan(names.indexOf("Shared folder"));
  });
});

describe("TB-055a: every code of the contract has a message, with its detail (criteria 2, 3, 4, 9, 11, 13, 22, 44-49)", () => {
  const error = (code: string, detail?: string) => new ApiError(400, code, "path", detail);

  it("AC2/3/4/21/23/50/51/52: the file errors each show a message that is not the raw code", () => {
    for (const code of ["workbook-invalid", "workbook-format", "workbook-unavailable", "workbook-active-content", "workbook-timeout", "workbook-not-set", "workbook-busy"]) {
      const text = workbookMessage(error(code));
      expect(text, code).not.toBe(code);
      expect(text, code).toMatch(/[a-z]{4}/);
      expect(text, code).not.toMatch(/^[a-z]+(-[a-z]+)+$/);
    }
  });

  it("AC2 and AC3: the two messages the plan quotes", () => {
    expect(workbookMessage(error("workbook-unavailable"))).toBe("The workbook could not be read. It may be open in Excel or still syncing. Try again in a moment.");
    expect(workbookMessage(error("workbook-format"))).toContain("Choose an .xlsx workbook.");
  });

  it("AC49: workbook-too-large names the limit of its detail: 5,000 rows, 256 columns, 25 MiB, the archive", () => {
    expect(workbookMessage(error("workbook-too-large", "rows"))).toContain("5,000");
    expect(workbookMessage(error("workbook-too-large", "columns"))).toContain("256");
    expect(workbookMessage(error("workbook-too-large", "bytes"))).toContain("25 MiB");
    const archive = workbookMessage(error("workbook-too-large", "archive"));
    expect(archive).not.toContain("5,000");
    expect(archive).not.toContain("256");
    // Four limits, four sentences; and a missing detail still gives a sentence.
    expect(new Set(["rows", "columns", "bytes", "archive"].map((detail) => workbookMessage(error("workbook-too-large", detail)))).size).toBe(4);
    expect(workbookMessage(error("workbook-too-large"))).toMatch(/larger|too/i);
  });

  it("AC11/48: mapping-invalid, column-missing and column-ambiguous name the header of their detail", () => {
    for (const code of ["mapping-invalid", "column-missing", "column-ambiguous"]) {
      expect(workbookMessage(new ApiError(400, code, "mapping", "Prio level")), code).toContain("Prio level");
      expect(workbookMessage(new ApiError(400, code, "mapping")), code + " without detail").not.toBe(code);
    }
  });

  it("AC10: mapping-incomplete names the field of its detail (key, title, the step pair)", () => {
    const of = (detail: string) => workbookMessage(new ApiError(400, "mapping-incomplete", "mapping", detail));
    expect(of("key")).toContain("Key");
    expect(of("title")).toContain("Title");
    expect(of("stepAction")).toMatch(/Steps/);
    expect(of("stepAction")).toMatch(/Expected results/);
    expect(of("stepExpected")).toMatch(/Steps/);
    expect(new Set([of("key"), of("title"), of("stepAction")]).size).toBe(3);
  });

  it("AC9: sheet-invalid and sheet-missing are two different sentences, the second says the settings can be saved again", () => {
    const invalid = workbookMessage(new ApiError(400, "sheet-invalid", "sheet"));
    const missing = workbookMessage(new ApiError(400, "sheet-missing", "sheet"));
    expect(invalid).not.toBe(missing);
    expect(missing).toMatch(/no longer|removed|not in/i);
  });

  it("AC13/16/18/22/44/45: every row code gives '<field label>: <message>'", () => {
    const cases: Array<[string, string, string]> = [
      ["key", "key-missing", "Key: "],
      ["key", "key-duplicate", "Key: "],
      ["steps", "steps-mismatch", "Steps: "],
      ["title", "group-conflict", "Title: "],
      ["priority", "no-cached-value", "Priority: "],
      ["priority", "cached-error", "Priority: "],
      ["key", "invalid-case-key", "Key: "],
      ["title", "too-long", "Title: "],
      ["requirementKeys", "unknown-requirement", "Requirement keys: "],
    ];
    for (const [fieldName, code, prefix] of cases) {
      const text = issueText({ row: 7, key: "A01", field: fieldName, code });
      expect(text.startsWith(prefix), `${code}: ${text}`).toBe(true);
      expect(text.slice(prefix.length), code).not.toBe(code);
      expect(text.slice(prefix.length).length, code).toBeGreaterThan(8);
    }
  });

  it("AC13: value-unmapped names the column and the value; an other field label too", () => {
    const text = issueText({ row: 4, key: "A04", field: "priority", code: "value-unmapped", value: "P0 urgent" }, { priority: "Prio" });
    expect(text).toContain("Priority");
    expect(text).toContain("P0 urgent");
    expect(text).toContain("Prio");
    expect(issueText({ row: 4, key: "A04", field: "status", code: "value-unmapped", value: "Pass-ready" }, { status: "State" })).toMatch(/Status.*Pass-ready.*State/);
  });

  it("AC13: the field labels are the mapping labels of the plan", () => {
    expect(MAPPING_FIELDS.map((name) => FIELD_LABELS[name])).toEqual([
      "Key", "Title", "Folder", "Category", "Priority", "Status", "Owner", "Preconditions", "Steps", "Expected results",
      "Objective", "Test data", "Postconditions", "Tags", "Requirement keys", "Risk keys", "Execution type", "Estimate (minutes)",
    ]);
  });

  it("AC30: the seven classes have seven different text labels, none of them a colour name", () => {
    const labels = CLASS_ORDER.map((name) => CLASS_LABELS[name]);
    expect(labels).toEqual(["New", "Changed", "Unchanged", "Invalid", "Edited here", "Key exists", "Not in workbook"]);
    expect(new Set(labels).size).toBe(7);
    for (const label of labels) expect(label).not.toMatch(/red|green|amber|yellow|blue|grey|gray/i);
  });
});

describe("TB-055a: the errors on the page, next to their field and announced (criterion 62)", () => {
  it("AC2: a refused path shows its message next to the path field (aria-describedby) and keeps the typed text", async () => {
    stubServer({ handlers: { [`PUT /projects/${P}/workbook`]: () => ({ status: 400, body: { error: "workbook-unavailable", field: "path" } }) } });
    await openTab();
    await userEvent.type(await screen.findByRole("textbox", { name: UI.pathField }), "/nowhere/missing.xlsx");
    await userEvent.click(screen.getByRole("button", { name: UI.use }));
    const message = await screen.findByText(/could not be read/);
    const described = field().getAttribute("aria-describedby") ?? "";
    expect(described.split(/\s+/).some((id) => id && document.getElementById(id)?.contains(message)), "the message is the path field's description").toBe(true);
    expect((field() as HTMLInputElement).value).toBe("/nowhere/missing.xlsx");
    expect(field().getAttribute("aria-invalid")).toBe("true");
  });

  it("AC3: a .xlsm path shows the format message next to the field, and a too-large file the limit", async () => {
    let code = "workbook-format";
    let detail: string | undefined;
    stubServer({ handlers: { [`PUT /projects/${P}/workbook`]: () => ({ status: 400, body: { error: code, field: "path", detail } }) } });
    await openTab();
    await userEvent.type(await screen.findByRole("textbox", { name: UI.pathField }), "/team/macro.xlsm");
    await userEvent.click(screen.getByRole("button", { name: UI.use }));
    await screen.findByText(/Choose an \.xlsx workbook/);
    code = "workbook-too-large";
    detail = "bytes";
    await userEvent.click(screen.getByRole("button", { name: UI.use }));
    await screen.findByText(/25 MiB/);
    expect(screen.queryByText(/Choose an \.xlsx workbook/)).toBeNull();
  });

  it("AC11/62: a preview failure names the header and is announced in a live region; the mapping stays", async () => {
    const calls = stubServer({
      source: SAVED,
      handlers: { [`POST /projects/${P}/workbook/preview`]: () => ({ status: 400, body: { error: "column-missing", field: "mapping", detail: "Prio" } }) },
    });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.check }));
    const messages = await screen.findAllByText(/"Prio" is not in the header row/);
    expect(messages.some((message) => message.closest('[role="alert"], [role="status"], [aria-live]')), "the failure sits in a live region").toBe(true);
    // And next to the Priority control, which maps that header.
    const described = control("Priority").getAttribute("aria-describedby") ?? "";
    expect(described.split(/\s+/).some((id) => id && /not in the header row/.test(document.getElementById(id)?.textContent ?? "")), "Priority carries the message").toBe(true);
    expect(called(calls, "POST ").some((call) => call.endsWith("/workbook/preview"))).toBe(true);
    expect(called(calls, "PUT ")).toEqual([]);
  });

  it("AC48: a preview failure for an ambiguous header names it too", async () => {
    stubServer({
      source: SAVED,
      handlers: { [`POST /projects/${P}/workbook/preview`]: () => ({ status: 400, body: { error: "column-ambiguous", field: "mapping", detail: "Name" } }) },
    });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.check }));
    expect((await screen.findAllByText(/"Name" appears more than once/)).length).toBeGreaterThan(0);
  });

  it("AC9: sheet-missing on a preview keeps the saved settings on the page", async () => {
    stubServer({
      source: SAVED,
      handlers: { [`POST /projects/${P}/workbook/preview`]: () => ({ status: 400, body: { error: "sheet-missing", field: "sheet" } }) },
    });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.check }));
    expect((await screen.findAllByText(/no longer in the workbook/)).length).toBeGreaterThan(0);
    expect(screen.getByText("cases.xlsx")).toBeTruthy();
    expect(screen.getByRole("button", { name: UI.check })).toBeTruthy();
  });

  it("AC10: mapping-incomplete on save sits next to the Key control (aria-describedby)", async () => {
    stubServer({
      source: { ...SOURCE, sheet: "Cases" },
      handlers: { [`PUT /projects/${P}/workbook/mapping`]: () => ({ status: 400, body: { error: "mapping-incomplete", field: "mapping", detail: "key" } }) },
    });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.readHeaders }));
    await screen.findByText(/Read 5 headers/);
    await userEvent.click(screen.getByRole("button", { name: UI.save }));
    const message = await screen.findByText(/Choose a column for Key/);
    const described = control("Key").getAttribute("aria-describedby") ?? "";
    expect(described.split(/\s+/).some((id) => id && document.getElementById(id)?.contains(message)), "the message is Key's description").toBe(true);
  });
});

describe("TB-055a: mapping (criteria 8, 10, 13, 62)", () => {
  it("AC10/62: Key and Title are marked required; every field has a labelled control with Not mapped", async () => {
    stubServer({ source: { ...SOURCE, sheet: "Cases" } });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.readHeaders }));
    await screen.findByLabelText("Key");
    for (const name of MAPPING_FIELDS) expect(control(FIELD_LABELS[name]), FIELD_LABELS[name]).toBeTruthy();
    // Key and Title say "Required" in their description; the others do not.
    const described = (label: string) =>
      (control(label).getAttribute("aria-describedby") ?? "").split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
    expect(described("Key")).toMatch(/Required/);
    expect(described("Title")).toMatch(/Required/);
    expect(described("Folder")).not.toMatch(/Required/);
    // Every select starts on Not mapped (the page must not guess a column).
    for (const name of MAPPING_FIELDS) expect(flat(control(FIELD_LABELS[name]).textContent), FIELD_LABELS[name]).toContain(UI.notMapped);
  });

  it("AC8/10/13: Save mapping sends the sheet, header row, layout, the header texts picked and the value map", async () => {
    const calls = stubServer({
      source: { ...SOURCE, sheet: "Cases" },
      handlers: { [`PUT /projects/${P}/workbook/mapping`]: () => ({ status: 200, body: { source: SAVED, filePicker: false } }) },
    });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.readHeaders }));
    await screen.findByLabelText("Key");
    await choose("Key", "ID");
    await choose("Title", "Name");
    await choose("Priority", "Prio");
    await userEvent.click(screen.getByRole("button", { name: UI.save }));
    await waitFor(() => expect(called(calls, "PUT ").some((call) => call.includes("/workbook/mapping"))).toBe(true));
    const body = JSON.parse(called(calls, "PUT ").find((call) => call.includes("/workbook/mapping"))!.replace(/^PUT \S+ /, ""));
    expect(body.sheet).toBe("Cases");
    expect(body.headerRow).toBe(1);
    expect(body.layout).toBe("one-cell");
    expect(body.mapping).toEqual({ key: "ID", title: "Name", priority: "Prio" });
    expect(body.mapping.stepAction).toBeUndefined();
  });

  it("AC8: Read headers asks for the chosen sheet and header row (default 1) and offers the non-blank headers", async () => {
    const calls = stubServer({
      source: { ...SOURCE, sheet: "Cases" },
      handlers: {
        [`GET /projects/${P}/workbook/headers`]: (_body, url) => ({ status: 200, body: { sheets: ["Cases", "Archive"], headers: url.searchParams.get("sheet") ? ["ID", "", "Name"] : null } }),
      },
    });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.readHeaders }));
    await waitFor(() => expect(called(calls, "GET ").some((call) => /\/workbook\/headers\?/.test(call) && call.includes("sheet=Cases") && call.includes("headerRow=1"))).toBe(true));
    await userEvent.click(control("Key"));
    const options = (await screen.findAllByRole("option")).map((option) => flat(option.textContent));
    expect(options).toEqual([UI.notMapped, "ID", "Name"]);
  });

  it("AC13: the value map editor sends a workbook word with its Test Bench value", async () => {
    const calls = stubServer({
      source: { ...SOURCE, sheet: "Cases" },
      handlers: { [`PUT /projects/${P}/workbook/mapping`]: () => ({ status: 200, body: { source: SAVED, filePicker: false } }) },
    });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.readHeaders }));
    await screen.findByLabelText("Key");
    await choose("Key", "ID");
    await choose("Title", "Name");
    await choose("Priority", "Prio");
    await userEvent.click(screen.getByRole("button", { name: "Add priority word" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Priority word 1 in the workbook" }), "P1");
    await choose("Test Bench priority for word 1", "high");
    await userEvent.click(screen.getByRole("button", { name: UI.save }));
    await waitFor(() => expect(called(calls, "PUT ").some((call) => call.includes("/workbook/mapping"))).toBe(true));
    const body = JSON.parse(called(calls, "PUT ").find((call) => call.includes("/workbook/mapping"))!.replace(/^PUT \S+ /, ""));
    expect(body.values.priority).toEqual({ P1: "high" });
  });

  it("AC15/17: the layout is a radio group of two named choices, 'Steps in one cell' first", async () => {
    stubServer({ source: { ...SOURCE, sheet: "Cases" } });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.readHeaders }));
    const group = await screen.findByRole("radiogroup", { name: "Steps layout" });
    expect(within(group).getAllByRole("radio").map((radio) => flat(radio.textContent))).toEqual([UI.oneCell, UI.perStep]);
    expect(within(group).getByRole("radio", { name: UI.oneCell }).getAttribute("aria-checked")).toBe("true");
    expect(within(group).getByRole("radio", { name: UI.perStep }).getAttribute("aria-checked")).toBe("false");
  });
});

describe("TB-055a: focus after a refused field (criterion 62)", () => {
  it("TB-055a defect: a refused header row puts the keyboard focus on the Header row field, not on its help button", async () => {
    stubServer({ source: { ...SOURCE, sheet: "Cases" } });
    await openTab();
    const row = await screen.findByRole("textbox", { name: "Header row" });
    await userEvent.clear(row);
    await userEvent.type(row, "51");
    await userEvent.click(screen.getByRole("button", { name: UI.readHeaders }));
    await screen.findByText("Enter a whole number from 1 to 50.");
    expect(row.getAttribute("aria-invalid")).toBe("true");
    await waitFor(() => expect(document.activeElement, "the focus is on the field that is wrong").toBe(row));
  });
});

describe("TB-055a: the preview (criteria 30, 32, 13, 62)", () => {
  const PREVIEW = {
    previewId: "9f0c4e0e-1111-4222-8333-444455556666",
    sheet: "Cases",
    counts: COUNTS({ new: 2, unchanged: 1, invalid: 2, "key-exists": 1 }),
    ...FILE,
    rows: [
      row(1, { key: "A01", title: "Sign in", class: "new" }),
      row(2, { key: "A02", title: "Sign out", class: "new" }),
      row(3, { key: "A03", title: "Reset", class: "unchanged" }),
      row(4, { key: "A04", title: "Locked", class: "key-exists", differs: ["title", "priority"] }),
      row(5, { key: "A05", title: "Bad priority", class: "invalid", errors: [{ row: 6, key: "A05", field: "priority", code: "value-unmapped", value: "P0 urgent" }] }),
      row(6, { key: "A06", title: "No steps", class: "invalid", errors: [{ row: 7, key: "A06", field: "steps", code: "steps-mismatch" }], warnings: [{ row: 7, key: "A06", field: "title", code: "no-cached-value" }] }),
    ],
  };
  const preview = (body: unknown = PREVIEW) => ({ [`POST /projects/${P}/workbook/preview`]: () => ({ status: 200, body }) });

  it("AC30: the counts are shown per class with text labels, and the classes with no row show 0", async () => {
    stubServer({ source: SAVED, handlers: preview() });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.check }));
    await screen.findByText("Sign in");
    const filters = screen.getAllByRole("button").concat(screen.queryAllByRole("tab"), screen.queryAllByRole("radio"));
    const text = (label: string) => filters.find((element) => flat(element.textContent).startsWith(label) || (element.getAttribute("aria-label") ?? "").startsWith(label));
    const counted = (label: string, n: number) => expect(flat(text(label)?.textContent ?? text(label)?.getAttribute("aria-label") ?? "").replace(/\s/g, ""), label).toContain(label.replace(/\s/g, "") + n);
    counted("New", 2);
    counted("Unchanged", 1);
    counted("Invalid", 2);
    counted("Key exists", 1);
    counted("Changed", 0);
    counted("Edited here", 0);
    counted("Not in workbook", 0);
  });

  it("AC30/62: each row names its class in text, never by colour alone", async () => {
    stubServer({ source: SAVED, handlers: preview() });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.check }));
    await screen.findByText("Sign in");
    const table = rowsTable();
    const body = within(table).getAllByRole("row").slice(1);
    expect(body).toHaveLength(6);
    const classes = body.map((tr) => {
      const text = flat(tr.textContent);
      return CLASS_ORDER.map((name) => CLASS_LABELS[name]).filter((label) => text.includes(label)).join("|");
    });
    expect(classes[0]).toContain("New");
    expect(classes[2]).toContain("Unchanged");
    expect(classes[3]).toContain("Key exists");
    expect(classes[4]).toContain("Invalid");
    expect(flat(body[0]!.textContent)).toContain("A01");
    expect(flat(body[0]!.textContent)).toContain("2");
  });

  it("AC32: an invalid row lists row number, key, field label and a message with the value; a warning is marked as one", async () => {
    stubServer({ source: SAVED, handlers: preview() });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.check }));
    await screen.findByText("Bad priority");
    const bad = within(rowsTable()).getAllByRole("row").find((tr) => tr.textContent?.includes("A05"))!;
    const text = flat(bad.textContent);
    expect(text).toContain("6");
    expect(text).toContain("A05");
    expect(text).toContain("Priority");
    expect(text).toContain("P0 urgent");
    expect(text).toContain("Prio");
    const warned = within(rowsTable()).getAllByRole("row").find((tr) => tr.textContent?.includes("A06"))!;
    expect(flat(warned.textContent)).toContain("Steps");
    expect(flat(warned.textContent)).toMatch(/warning/i);
    expect(flat(warned.textContent)).toContain("formula");
  });

  it("AC32: the valid rows are still listed with their classes beside the invalid ones", async () => {
    stubServer({ source: SAVED, handlers: preview() });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.check }));
    await screen.findByText("Sign in");
    for (const title of ["Sign in", "Sign out", "Reset", "Locked", "Bad priority", "No steps"]) expect(screen.getByText(title)).toBeTruthy();
  });

  it("AC30: a key-exists row says which fields differ", async () => {
    stubServer({ source: SAVED, handlers: preview() });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.check }));
    await screen.findByText("Locked");
    const exists = within(rowsTable()).getAllByRole("row").find((tr) => tr.textContent?.includes("A04"))!;
    expect(flat(exists.textContent).toLowerCase()).toContain("title");
    expect(flat(exists.textContent).toLowerCase()).toContain("priority");
  });

  it("AC30: choosing a class filter lists only that class; choosing it again lists all", async () => {
    stubServer({ source: SAVED, handlers: preview() });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.check }));
    await screen.findByText("Sign in");
    const filter = [...screen.queryAllByRole("button"), ...screen.queryAllByRole("tab"), ...screen.queryAllByRole("radio")].find((element) => /^Invalid\s*2$/.test(flat(element.textContent)) || /^Invalid\s*2$/.test(element.getAttribute("aria-label") ?? ""));
    expect(filter, "the Invalid filter with its count").toBeTruthy();
    await userEvent.click(filter!);
    await waitFor(() => expect(screen.queryByText("Sign in")).toBeNull());
    expect(screen.getByText("Bad priority")).toBeTruthy();
    expect(screen.getByText("No steps")).toBeTruthy();
    expect(screen.queryByText("Reset")).toBeNull();
  });

  it("AC33: Apply is not offered before a check, and appears (enabled) once a preview is shown", async () => {
    stubServer({ source: SAVED, handlers: preview() });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.check }));
    await screen.findByText("Sign in");
    expect(screen.getByRole("button", { name: "Apply" }).hasAttribute("disabled")).toBe(false);
    // Before any check, on a fresh tab, there is none.
    cleanup();
    vi.unstubAllGlobals();
    stubServer({ source: SAVED, handlers: preview() });
    await openTab();
    await screen.findByRole("button", { name: UI.check });
    expect(screen.queryByRole("button", { name: /apply/i })).toBeNull();
  });

  it("AC31: the page sends only the preview POST, no write of cases, a mapping or a path", async () => {
    const calls = stubServer({ source: SAVED, handlers: preview() });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.check }));
    await screen.findByText("Sign in");
    expect(called(calls, "PUT ")).toEqual([]);
    expect(called(calls, "DELETE ")).toEqual([]);
    expect(calls.filter((call) => call.startsWith("POST ") && !call.includes("/workbook/preview"))).toEqual([]);
  });

  it("AC62: 250 rows are listed 100 at a time, with page controls; 5,000 are never rendered at once", async () => {
    const rows = Array.from({ length: 250 }, (_, n) => row(n + 1, { key: "R" + String(n + 1).padStart(3, "0"), title: "Row title " + (n + 1) }));
    stubServer({ source: SAVED, handlers: preview({ previewId: "9f0c4e0e-1111-4222-8333-444455556666", sheet: "Cases", ...FILE, counts: COUNTS({ new: 250 }), rows }) });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.check }));
    await screen.findByText("Row title 1");
    const tableRows = () => within(rowsTable()).getAllByRole("row").length - 1;
    expect(tableRows()).toBe(100);
    expect(screen.queryByText("Row title 101")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /next/i }));
    await screen.findByText("Row title 101");
    expect(tableRows()).toBe(100);
    expect(screen.queryByText("Row title 1")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /next/i }));
    await screen.findByText("Row title 201");
    expect(tableRows()).toBe(50);
    expect(screen.getByRole("button", { name: /next/i }).hasAttribute("disabled") || screen.getByRole("button", { name: /next/i }).getAttribute("aria-disabled") === "true").toBe(true);
    await userEvent.click(screen.getByRole("button", { name: /previous|prev/i }));
    await screen.findByText("Row title 101");
  });

  it("AC62: exactly 100 rows have one page and no Next; 101 have two", async () => {
    const make = (count: number) => Array.from({ length: count }, (_, n) => row(n + 1, { title: "Row title " + (n + 1) }));
    stubServer({ source: SAVED, handlers: preview({ previewId: "9f0c4e0e-1111-4222-8333-444455556666", sheet: "Cases", ...FILE, counts: COUNTS({ new: 100 }), rows: make(100) }) });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.check }));
    await screen.findByText("Row title 100");
    const next = screen.queryByRole("button", { name: /next/i });
    expect(next === null || next.hasAttribute("disabled") || next.getAttribute("aria-disabled") === "true").toBe(true);
    cleanup();
    vi.unstubAllGlobals();
    stubServer({ source: SAVED, handlers: preview({ previewId: "9f0c4e0e-1111-4222-8333-444455556666", sheet: "Cases", ...FILE, counts: COUNTS({ new: 101 }), rows: make(101) }) });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.check }));
    await screen.findByText("Row title 100");
    expect(screen.queryByText("Row title 101")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /next/i }));
    await screen.findByText("Row title 101");
  });

  it("AC62: an empty preview says so in text", async () => {
    stubServer({ source: SAVED, handlers: preview({ previewId: "9f0c4e0e-1111-4222-8333-444455556666", sheet: "Cases", ...FILE, counts: COUNTS(), rows: [] }) });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.check }));
    await waitFor(() => expect(screen.queryByRole("table")?.querySelectorAll("tbody tr").length ?? 0).toBe(0));
    // Its own sentence: not the static "Nothing is written to your cases" under the Check button.
    expect(screen.getByText("No rows.")).toBeTruthy();
    expect(screen.getByText("The sheet has no case rows below the header row.")).toBeTruthy();
    expect(screen.queryByRole("grid", { name: "Workbook rows" })).toBeNull();
  });
});

describe("TB-055a: accessibility of the tab (criterion 62)", () => {
  it("AC62: every text field, select and radio on the tab has an accessible name", async () => {
    stubServer({ filePicker: true, source: { ...SOURCE, sheet: "Cases" } });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.readHeaders }));
    await screen.findByLabelText("Key");
    const panel = screen.getByRole("tabpanel");
    const unnamed = [...panel.querySelectorAll("input:not([type=hidden]), select, textarea, button, [role=combobox], [role=radio], [role=switch]")]
      .filter((element) => !element.closest("[aria-hidden=true], [hidden]"))
      .filter((element) => !(element.getAttribute("aria-label") || element.getAttribute("aria-labelledby") || (element as HTMLInputElement).labels?.length || flat(element.textContent)))
      .map((element) => element.outerHTML.slice(0, 80));
    expect(unnamed).toEqual([]);
  });

  it("AC62: one live region announces the result of Check workbook (a summary), and an error is not only red", async () => {
    stubServer({
      source: SAVED,
      handlers: {
        [`POST /projects/${P}/workbook/preview`]: () => ({ status: 200, body: { previewId: "9f0c4e0e-1111-4222-8333-444455556666", sheet: "Cases", ...FILE, counts: COUNTS({ new: 1, invalid: 1 }), rows: [row(1, { key: "A01", title: "Sign in" }), row(2, { key: "A02", title: "Bad", class: "invalid", errors: [{ row: 3, key: "A02", field: "key", code: "invalid-case-key" }] })] } }),
      },
    });
    await openTab();
    await userEvent.click(await screen.findByRole("button", { name: UI.check }));
    await screen.findByText("Sign in");
    const live = [...document.querySelectorAll('[role="status"], [role="alert"], [aria-live]')].map((element) => flat(element.textContent));
    expect(live.some((text) => /1.*new|new.*1/i.test(text) && /1.*invalid|invalid.*1/i.test(text)), `a live region with the summary, got ${JSON.stringify(live)}`).toBe(true);
  });
});
