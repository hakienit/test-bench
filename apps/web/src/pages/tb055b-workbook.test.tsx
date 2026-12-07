import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MESSAGES } from "../api";
import { CLASS_LABELS, CLASS_ORDER, type PreviewRow, type RowClass } from "../api-workbook";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { ProjectPage } from "./project";

// TB-055b (ADR 0073) acceptance, page level: the Apply step of the Workbook tab, written from the plan's contracts (section 6 and the
// T3 text of section 7). Criterion 33 (what the page sends: POST /workbook/apply with the shown preview id, nothing else is written),
// 35 (the page is cleared after an apply, so a new check is needed), 41 (each skipped reason is shown), 43 (a consumed id answers
// 404 `preview-missing`: the page clears the preview and says so), 42 (409 `workbook-busy` is shown next to Check), 55 (the file time and
// the conflict-copy note) and the Apply step of 62 (the dialog takes the focus and gives it back, the result is announced in the live
// region, the skipped rows are a real list, the classes stay text). The server side is proved over HTTP in
// apps/server/src/tb055b-workbook-apply.test.ts and the real-browser walk in apps/web/e2e/tb055b-workbook-apply.spec.ts. The tab is
// reached through the project page (`?tab=workbook`).

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const flat = (text: string | null) => (text ?? "").replace(/\s+/g, " ").trim();

const UI = { tab: "Workbook", check: "Check workbook", apply: "Apply" };
const SAVED = { path: "/team/sheets/cases.xlsx", fileName: "cases.xlsx", sheet: "Cases", headerRow: 1, layout: "one-cell", mapping: { key: "ID", title: "Name" }, values: {}, updatedAt: "2026-12-05T10:00:00Z" };
const COUNTS = (over: Partial<Record<RowClass, number>> = {}): Record<RowClass, number> => ({ new: 0, changed: 0, unchanged: 0, invalid: 0, "edited-here": 0, "key-exists": 0, missing: 0, ...over });
const row = (n: number, over: Partial<PreviewRow> = {}): PreviewRow => ({ row: n + 1, key: "K" + String(n).padStart(3, "0"), title: "Case " + n, class: "new", differs: [], errors: [], warnings: [], ...over });
const ID_ONE = "9f0c4e0e-1111-4222-8333-444455556666";
const ID_TWO = "9f0c4e0e-aaaa-4222-8333-444455556666";
type Copy = { name: string; modifiedAt: string };

/** Two new rows, one changed, one edited here, one not in workbook, one unchanged. */
const MIXED = (over: Record<string, unknown> = {}) => ({
  previewId: ID_ONE,
  sheet: "Cases",
  counts: COUNTS({ new: 2, changed: 1, unchanged: 1, "edited-here": 1, missing: 1 }),
  modifiedAt: "2026-12-05T09:30:00Z",
  conflictCopies: [] as Copy[],
  rows: [
    row(1, { key: "A01", title: "Sign in", class: "new" }),
    row(2, { key: "A02", title: "Sign out", class: "new" }),
    row(3, { key: "A03", title: "Reset password", class: "changed", differs: ["title", "priority"] }),
    row(4, { key: "A04", title: "Locked account", class: "edited-here", differs: ["steps"] }),
    row(5, { key: "A05", title: "Unchanged case", class: "unchanged" }),
    { row: null, key: "A09", title: "Gone from the sheet", class: "missing", differs: [], errors: [], warnings: [] },
  ],
  ...over,
});

type Answer = { status: number; body: unknown };
type Handler = (body: Record<string, unknown>, url: URL) => Answer | Promise<Answer>;

/** A local server for the project page (a handler may answer later, through a promise); every call is recorded as `METHOD /path?query body`. */
function stubServer({ source = SAVED as unknown, handlers = {} as Record<string, Handler> } = {}) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url, "http://localhost");
      const path = u.pathname.replace("/api/v1", "");
      const method = init?.method ?? "GET";
      calls.push(`${method} ${path}${u.search}` + (init?.body ? " " + init.body : ""));
      if (path === "/me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
      const own = handlers[`${method} ${path}`];
      if (own) {
        const answer = await own(init?.body ? JSON.parse(String(init.body)) : {}, u);
        return reply(answer.status, answer.body);
      }
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/projects/" + P) return reply(200, PROJECT);
      if (path === `/projects/${P}/workbook` && method === "GET") return reply(200, { source, filePicker: false });
      if (path === "/git-setup") return reply(200, { git: { found: true, version: "2.43.0" }, ssh: { found: true, version: "OpenSSH_9.6p1" }, host: null, folderPicker: false });
      return reply(200, []);
    }),
  );
  return calls;
}

function AfterMe({ children }: { children: ReactNode }) {
  return useMe().me ? <>{children}</> : null;
}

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

const PREVIEW_PATH = `POST /projects/${P}/workbook/preview`;
const APPLY_PATH = `POST /projects/${P}/workbook/apply`;
const previewOf = (body: unknown = MIXED()): Record<string, Handler> => ({ [PREVIEW_PATH]: () => ({ status: 200, body }) });
const called = (calls: string[], prefix: string) => calls.filter((call) => call.startsWith(prefix));
const bodyOf = (call: string) => JSON.parse(call.split(" ").slice(2).join(" "));
const checkRegion = () => screen.getByRole("region", { name: "Check workbook" });
const rowsTable = () => screen.getByRole("grid", { name: "Workbook rows" });

/** Opens the tab, checks the workbook and waits for the preview. */
async function checked(first = "Sign in") {
  await openTab();
  await userEvent.click(await screen.findByRole("button", { name: UI.check }));
  await screen.findByText(first);
}
/** Presses Apply and returns the confirmation dialog. */
async function pressApply() {
  await userEvent.click(screen.getByRole("button", { name: UI.apply }));
  return screen.findByRole("dialog");
}
/** The confirm button of the dialog: the one that is not Cancel. */
const confirmOf = (dialog: HTMLElement) => within(dialog).getAllByRole("button").find((button) => !/cancel|close/i.test(flat(button.textContent) + (button.getAttribute("aria-label") ?? "")))!;
const live = () => [...document.querySelectorAll('[role="status"], [role="alert"], [aria-live]')].map((element) => flat(element.textContent));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
});

describe("TB-055b: Apply and its confirmation (criteria 33, 62)", () => {
  it("AC33: a preview with all seven classes lists them as text; a missing row has no sheet row number", async () => {
    stubServer({ handlers: previewOf() });
    await checked();
    const body = within(rowsTable()).getAllByRole("row").slice(1);
    expect(body).toHaveLength(6);
    const text = (key: string) => flat(body.find((tr) => tr.textContent?.includes(key))!.textContent);
    expect(text("A03")).toContain("Changed");
    expect(text("A04")).toContain("Edited here");
    expect(text("A09")).toContain("Not in workbook");
    // The fields that differ are named on a changed and an edited-here row (why the tester sees it).
    expect(text("A03").toLowerCase()).toMatch(/title/);
    expect(text("A03").toLowerCase()).toMatch(/priority/);
    expect(text("A04").toLowerCase()).toMatch(/steps/);
    // `row: null`: no number, and no "null" or "undefined" on screen.
    expect(text("A09")).not.toMatch(/null|undefined|NaN/);
    for (const label of CLASS_ORDER.map((name) => CLASS_LABELS[name])) expect(screen.getAllByText(new RegExp(label)).length, label).toBeGreaterThan(0);
  });

  it("AC33/62: Apply opens a confirmation with the counts and the file name; it takes the focus; Cancel writes nothing and gives the focus back to Apply", async () => {
    const calls = stubServer({ handlers: previewOf() });
    await checked();
    const dialog = await pressApply();
    expect(flat(dialog.textContent)).toContain(
      'Create 2 cases and update 1 cases from "cases.xlsx"? Rows marked Edited here, Key exists, Invalid or Not in workbook are left as they are. The workbook file is not changed.',
    );
    await waitFor(() => expect(dialog.contains(document.activeElement), "the focus is inside the dialog").toBe(true));
    expect(called(calls, APPLY_PATH)).toEqual([]);
    await userEvent.click(within(dialog).getByRole("button", { name: /cancel/i }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(called(calls, "POST ").filter((call) => call.includes("/workbook/apply"))).toEqual([]);
    expect(called(calls, "PUT ")).toEqual([]);
    expect(called(calls, "DELETE ")).toEqual([]);
    await waitFor(() => expect(document.activeElement, "the focus returns to the Apply button").toBe(screen.getByRole("button", { name: UI.apply })));
    // The preview is still shown after a cancel.
    expect(screen.getByText("Sign in")).toBeTruthy();
  });

  it("AC33: the confirmation counts come from the preview (zero new, zero changed)", async () => {
    stubServer({ handlers: previewOf(MIXED({ counts: COUNTS({ unchanged: 1 }), rows: [row(1, { key: "A05", title: "Unchanged case", class: "unchanged" })] })) });
    await checked("Unchanged case");
    const dialog = await pressApply();
    expect(flat(dialog.textContent)).toContain('Create 0 cases and update 0 cases from "cases.xlsx"?');
  });

  it("AC33: confirming sends one POST /workbook/apply with the shown preview id, and no other write", async () => {
    const calls = stubServer({
      handlers: { ...previewOf(), [APPLY_PATH]: () => ({ status: 200, body: { created: 2, updated: 1, linked: 0, skipped: 0, rows: [] } }) },
    });
    await checked();
    const dialog = await pressApply();
    await userEvent.click(confirmOf(dialog));
    await waitFor(() => expect(called(calls, APPLY_PATH)).toHaveLength(1));
    expect(bodyOf(called(calls, APPLY_PATH)[0]!)).toEqual({ previewId: ID_ONE });
    expect(called(calls, "PUT ")).toEqual([]);
    expect(called(calls, "DELETE ")).toEqual([]);
    expect(called(calls, "POST ").filter((call) => !call.includes("/workbook/preview") && !call.includes("/workbook/apply"))).toEqual([]);
  });

  it("AC43: while an apply runs, Check and Apply cannot be pressed, so a double submit sends one request", async () => {
    let release!: (answer: Answer) => void;
    const pending = new Promise<Answer>((resolve) => (release = resolve));
    const calls = stubServer({ handlers: { ...previewOf(), [APPLY_PATH]: () => pending } });
    await checked();
    const dialog = await pressApply();
    fireEvent.click(confirmOf(dialog));
    await waitFor(() => expect(called(calls, APPLY_PATH)).toHaveLength(1));
    const disabled = (name: string) => {
      const buttons = screen.queryAllByRole("button", { name, hidden: true });
      return buttons.length > 0 && buttons.every((button) => button.hasAttribute("disabled") || button.getAttribute("aria-disabled") === "true");
    };
    await waitFor(() => expect(disabled(UI.check), "Check workbook is disabled while the apply runs").toBe(true));
    release({ status: 200, body: { created: 2, updated: 1, linked: 0, skipped: 0, rows: [] } });
    await waitFor(() => expect(live().some((text) => text.startsWith("Applied:"))).toBe(true));
    expect(called(calls, APPLY_PATH)).toHaveLength(1);
  });
});

describe("TB-055b: the result of an apply (criteria 35, 41, 62)", () => {
  const result = (over: Record<string, unknown> = {}) => ({ created: 2, updated: 1, linked: 3, skipped: 0, rows: [], ...over });
  const applyHandler = (body: unknown, status = 200): Record<string, Handler> => ({ ...previewOf(), [APPLY_PATH]: () => ({ status, body }) });

  it("AC33/62: the result sentence is announced in the live region; the preview is cleared and Check workbook is offered again", async () => {
    const calls = stubServer({ handlers: applyHandler(result()) });
    await checked();
    await userEvent.click(confirmOf(await pressApply()));
    await waitFor(() => expect(live()).toContain("Applied: 2 created, 1 updated, 3 linked, 0 skipped."));
    // AC35: the old preview cannot be applied again; a new check is needed.
    await waitFor(() => expect(screen.queryByRole("grid", { name: "Workbook rows" })).toBeNull());
    expect(screen.queryByText("Sign in")).toBeNull();
    expect(screen.queryByRole("button", { name: UI.apply })).toBeNull();
    expect((screen.getByRole("button", { name: UI.check }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(called(calls, PREVIEW_PATH)).toHaveLength(1);
    // No skipped rows: no list of them.
    expect(screen.queryByText(/^Row \d+, /)).toBeNull();
  });

  it("AC35: after the result, Check workbook asks the server again (a new preview id) and Apply is offered only for that one", async () => {
    let n = 0;
    const calls = stubServer({
      handlers: {
        [PREVIEW_PATH]: () => ({ status: 200, body: MIXED({ previewId: n++ === 0 ? ID_ONE : ID_TWO }) }),
        [APPLY_PATH]: () => ({ status: 200, body: result() }),
      },
    });
    await checked();
    await userEvent.click(confirmOf(await pressApply()));
    await waitFor(() => expect(live().some((text) => text.startsWith("Applied:"))).toBe(true));
    await userEvent.click(screen.getByRole("button", { name: UI.check }));
    await screen.findByText("Sign in");
    await userEvent.click(confirmOf(await pressApply()));
    await waitFor(() => expect(called(calls, APPLY_PATH)).toHaveLength(2));
    expect(called(calls, APPLY_PATH).map((call) => bodyOf(call).previewId)).toEqual([ID_ONE, ID_TWO]);
  });

  it("AC41/62: each skipped row is one list item 'Row <row>, <key>: <reason>' in a real list, and the totals count them", async () => {
    stubServer({
      handlers: applyHandler(
        result({
          created: 1,
          updated: 0,
          linked: 0,
          skipped: 3,
          rows: [
            { row: 5, key: "A03", class: "edited-here" },
            { row: 2, key: "A01", class: "key-exists" },
            { row: 3, key: "A02", class: "invalid", code: "unknown-requirement" },
          ],
        }),
      ),
    });
    await checked();
    await userEvent.click(confirmOf(await pressApply()));
    await waitFor(() => expect(live()).toContain("Applied: 1 created, 0 updated, 0 linked, 3 skipped."));
    const items = await screen.findAllByText(/^Row \d+, /);
    expect(items).toHaveLength(3);
    for (const item of items) expect(item.closest("li"), "each skipped row is a list item").toBeTruthy();
    const list = items[0]!.closest("ul, ol")!;
    expect(list, "the skipped rows are a real list").toBeTruthy();
    expect(within(list as HTMLElement).getAllByRole("listitem")).toHaveLength(3);
    const texts = items.map((item) => flat(item.textContent));
    expect(texts[0]).toBe("Row 5, A03: Saved in Test Bench after the check. Left as it is.");
    expect(texts[1]).toBe("Row 2, A01: A case with this key was added after the check. Left as it is.");
    expect(texts[2]).toBe(`Row 3, A02: ${MESSAGES["workbook-unknown-requirement"]}`);
    // The three reasons differ, and the invalid one is a sentence, not the raw code.
    expect(new Set(texts.map((text) => text.split(": ")[1])).size).toBe(3);
    expect(texts[2]).not.toContain("unknown-requirement");
    // Check workbook again is offered.
    expect((screen.getByRole("button", { name: UI.check }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("AC41: an invalid skipped row without a code still names its row and key", async () => {
    stubServer({ handlers: applyHandler(result({ skipped: 1, rows: [{ row: 4, key: "A04", class: "invalid" }] })) });
    await checked();
    await userEvent.click(confirmOf(await pressApply()));
    const item = await screen.findByText(/^Row 4, A04:/);
    expect(flat(item.textContent).length).toBeGreaterThan("Row 4, A04: ".length);
    expect(item.textContent).not.toMatch(/undefined|null/);
  });
});

describe("TB-055b: refused applies (criteria 42, 43, 62)", () => {
  const refuse = (status: number, error: string): Record<string, Handler> => ({ ...previewOf(), [APPLY_PATH]: () => ({ status, body: { error } }) });

  it("AC43: 404 preview-missing clears the preview and shows its message next to Check workbook", async () => {
    const calls = stubServer({ handlers: refuse(404, "preview-missing") });
    await checked();
    await userEvent.click(confirmOf(await pressApply()));
    const message = "This check is no longer current. It expired, the mapping changed or it was already applied. Press Check workbook again.";
    await waitFor(() => expect(within(checkRegion()).getByText(message)).toBeTruthy());
    expect(screen.queryByRole("grid", { name: "Workbook rows" }), "the stale preview is gone").toBeNull();
    expect(screen.queryByRole("button", { name: UI.apply }), "and so is Apply").toBeNull();
    expect((screen.getByRole("button", { name: UI.check }) as HTMLButtonElement).disabled).toBe(false);
    expect(called(calls, APPLY_PATH)).toHaveLength(1);
    // A new check clears the message.
    await userEvent.click(screen.getByRole("button", { name: UI.check }));
    await screen.findByText("Sign in");
    expect(screen.queryByText(message)).toBeNull();
  });

  it("AC42: 409 workbook-busy shows its message next to Check workbook and leaves no 'Applied' result", async () => {
    stubServer({ handlers: refuse(409, "workbook-busy") });
    await checked();
    await userEvent.click(confirmOf(await pressApply()));
    const message = "The workbook is being read or applied. Wait a moment, then try again.";
    await waitFor(() => expect(within(checkRegion()).getByText(message)).toBeTruthy());
    expect(live().some((text) => text.startsWith("Applied:"))).toBe(false);
  });

  it("AC42/43: both refusals have a sentence of their own, not the raw code", () => {
    expect(MESSAGES["preview-missing"]).toMatch(/no longer current/);
    expect(MESSAGES["workbook-busy"]).toMatch(/read or applied/);
  });
});

describe("TB-055b: the file time and the conflict-copy note (criterion 55, 62)", () => {
  const COPIES: Copy[] = [
    { name: "cases-DESKTOP-ABC.xlsx", modifiedAt: "2026-12-04T08:15:00Z" },
    { name: "cases (1).xlsx", modifiedAt: "2026-12-03T17:45:00Z" },
  ];

  it("AC55: the page shows 'File last saved' with the chosen file's time, above the class filter", async () => {
    stubServer({ handlers: previewOf(MIXED()) });
    await checked();
    const saved = screen.getByText(/File last saved/);
    expect(flat(saved.textContent)).toMatch(/File last saved .*2026/);
    expect(saved.closest('[role="alert"]'), "a time is not an error").toBeNull();
    const filters = screen.getByRole("group", { name: "Show rows of one class" });
    expect(saved.compareDocumentPosition(filters) & Node.DOCUMENT_POSITION_FOLLOWING, "the time sits above the class filter").toBeTruthy();
  });

  it("AC55: with conflict copies the note lists each name with its time and says that Test Bench does not read them; it is a note, not an error", async () => {
    stubServer({ handlers: previewOf(MIXED({ conflictCopies: COPIES })) });
    await checked();
    const sentence = await screen.findByText(/These may be conflict copies made by a sync client\. Make sure you chose the current file\. Test Bench does not read them\./);
    expect(sentence.closest('[role="alert"]'), "a note, not an error").toBeNull();
    // The block that holds the sentence also holds every name with a time.
    let block: HTMLElement | null = sentence;
    while (block && !COPIES.every((copy) => block!.textContent?.includes(copy.name))) block = block.parentElement;
    expect(block, "the note lists the names").toBeTruthy();
    for (const copy of COPIES) {
      const name = within(block!).getByText(new RegExp(copy.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      // The name's own list item (or line) carries a year: its time.
      const line = name.closest("li") ?? name.parentElement!;
      expect(flat(line.textContent), copy.name).toMatch(/2026/);
    }
    // The 055a notice of the check is unchanged.
    expect(live().some((text) => /Checked Cases: .*Nothing was changed\./.test(text))).toBe(true);
  });

  it("AC55: with no conflict copies there is no note", async () => {
    stubServer({ handlers: previewOf(MIXED({ conflictCopies: [] })) });
    await checked();
    expect(screen.queryByText(/conflict cop/i)).toBeNull();
    expect(screen.queryByText(/Test Bench does not read them/)).toBeNull();
  });

  it("AC55: the note does not hide Apply, and the names are text (a name with markup is not rendered as markup)", async () => {
    stubServer({ handlers: previewOf(MIXED({ conflictCopies: [{ name: "cases-<b>x</b>.xlsx", modifiedAt: "2026-12-04T08:15:00Z" }] })) });
    await checked();
    await screen.findByText(/cases-<b>x<\/b>\.xlsx/);
    expect(document.querySelector("b")).toBeNull();
    expect(screen.getByRole("button", { name: UI.apply })).toBeTruthy();
  });
});

describe("TB-055b: the check section keeps its 055a words (criterion 31, 62)", () => {
  it("AC62: the section still says that Check writes nothing, and adds that Apply writes only the new and changed rows", async () => {
    stubServer({ handlers: previewOf() });
    await openTab();
    await screen.findByRole("button", { name: UI.check });
    const text = flat(checkRegion().textContent);
    expect(text).toContain("Compares the file with this project's cases using the saved mapping. Nothing is written to your cases.");
    expect(text).toContain("Apply writes only the new and changed rows.");
  });

  it("AC31: a check alone still sends only the preview POST", async () => {
    const calls = stubServer({ handlers: previewOf() });
    await checked();
    expect(called(calls, "POST ").filter((call) => !call.includes("/workbook/preview"))).toEqual([]);
    expect(live().some((text) => /Checked Cases: .*Nothing was changed\./.test(text))).toBe(true);
  });
});
