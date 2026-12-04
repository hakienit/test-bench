import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { navGroups, crumbs } from "../shell/nav";
import { readLocation } from "../router";
import { AccessibilityPage } from "./accessibility";
import { ReportsPage } from "./reports";

// TB-080b (ADR 0071) acceptance, page level, on top of the engineer's accessibility.test.tsx: B1 (the picker only with
// settings.manage and exactly the catalogue's targets), B2 and B5 (the pin and the re-pin confirmation), B6 and B8 (the save
// form sends the pinned target, asks for a note, shows the server's refusals), B11 and B14 (upload, list, delete), B16 and B17
// (counts and filter, labelled table, value as text, keyboard walk of a row's details) and B22 (no listed word in any page
// text but the statement; no verdict). The server contract is proved over HTTP in apps/server; the real-browser walk and the
// accessibility sweep are in apps/web/e2e/tb080b-accessibility-matrix.spec.ts. Words are spelled out from the spec.

const P = "P1";
const STATEMENT =
  "This report lists the results the team recorded against each criterion of the target. 'Supports' describes the team's own evaluation of the product. It is not a legal statement of conformance or compliance.";
const FORBIDDEN = /\b(compliant|compliance|certified|certification|legal)\b/i;
const VERDICT = /\b(verdict|recommendation|overall|score|sign-off)\b|\d\s?%/i;
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const VALUES = ["supports", "partially supports", "does not support", "not applicable", "not evaluated"] as const;
type Value = (typeof VALUES)[number];
const TARGETS = [
  { id: "wcag-2.1-aa", name: "WCAG 2.1 level AA", version: "2.1", criteria: 50 },
  { id: "wcag-2.2-aa", name: "WCAG 2.2 level AA", version: "2.2", criteria: 55 },
  { id: "en-301-549-3.2.1", name: "EN 301 549 clause 9 (web content)", version: "V3.2.1", criteria: 50 },
  { id: "en-301-549-4.1.1", name: "EN 301 549 clause 9 (web content)", version: "V4.1.1", criteria: 55 },
];
const PICKER = TARGETS.map((target) => `${target.name}, version ${target.version}`);
const row = (criterion: string, title: string, value: Value = "not evaluated", over: Record<string, unknown> = {}) => ({ criterion, level: "A", title, value, note: "", by: null, at: null, evidence: 0, ...over });
const ROWS = [
  row("1.1.1", "Non-text Content", "partially supports", { note: "Two icons lack names", by: "Ada Tester", at: "2026-12-04T10:00:00Z", evidence: 1 }),
  row("1.2.1", "Audio-only and Video-only"),
  row("1.3.1", "Info and Relationships", "supports", { by: "", at: "2026-12-04T11:00:00Z" }),
  row("1.4.1", "Use of Color", "does not support", { note: "Errors use red only", by: "Ada Tester", at: "2026-12-04T12:00:00Z" }),
  row("1.4.2", "Audio Control", "not applicable", { by: "Bo Tester", at: "2026-12-04T12:30:00Z" }),
];
const COUNTS = { supports: 1, "partially supports": 1, "does not support": 1, "not applicable": 1, "not evaluated": 1 };
const ZERO = Object.fromEntries(VALUES.map((value) => [value, 0]));
const NONE = { targets: TARGETS, target: null, statement: STATEMENT, counts: ZERO, rows: [] };
const PINNED = {
  targets: TARGETS,
  target: { id: "wcag-2.1-aa", name: "WCAG 2.1 level AA", version: "2.1", attribution: "Credit line for the target, https://www.w3.org/TR/WCAG21/." },
  statement: STATEMENT,
  counts: COUNTS,
  rows: ROWS,
};
const FILE = { id: "e1", name: "toolbar.png", type: "image/png", size: 2048, createdAt: "2026-12-04T10:05:00Z", createdBy: "ada" };

interface Seen {
  method: string;
  path: string;
  search: string;
  headers: Record<string, string>;
  body: unknown;
}
const seen: Seen[] = [];
const calls = (method: string, path: string) => seen.filter((item) => item.method === method && item.path === path);
interface Stub {
  me?: unknown;
  matrix?: unknown | (() => unknown);
  detail?: unknown;
  /** Answers by "METHOD path-after-/api/v1"; a number is a status with `{error}` from `errors`. */
  answers?: Record<string, () => Response>;
  projects?: unknown[];
}
function stub({ me, matrix = PINNED, detail, answers = {}, projects = [{ id: P, name: "Shop" }] }: Stub = {}) {
  seen.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url, "http://localhost");
      const path = u.pathname.replace("/api/v1", "");
      const method = init?.method ?? "GET";
      seen.push({ method, path, search: u.search, headers: Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {})), body: init?.body });
      const own = answers[`${method} ${path}`];
      if (own) return own();
      if (path === "/me") return reply(me ?? { mode: "local", user: null, projects: null, permissions: [], manualBrowser: false });
      if (path === "/projects") return reply(projects);
      if (path === `/projects/${P}/accessibility`) return reply(typeof matrix === "function" ? (matrix as () => unknown)() : matrix);
      if (path === `/projects/${P}/accessibility/detail`)
        return reply(detail ?? { criterion: u.searchParams.get("criterion"), level: "A", title: "Non-text Content", history: [{ value: "partially supports", note: "Two icons lack names", by: "Ada Tester", at: "2026-12-04T10:00:00Z" }], evidence: [FILE] });
      if (path === "/runs") return reply({ items: [], total: 0 });
      // Lists of a project (cycles, plans, suites ...) read as empty lists.
      if (new RegExp(`^/projects/${P}/[a-z-]+$`).test(path)) return reply([]);
      return reply({});
    }),
  );
}
const hosted = (permissions: string[], kind = "internal") => ({
  mode: "hosted",
  user: { id: "u1", username: "ada", name: "Ada", kind, admin: false },
  projects: { [P]: permissions },
  permissions: [],
  manualBrowser: false,
});
const mount = (page = <AccessibilityPage />) =>
  render(
    <MeProvider>
      <ProjectProvider>{page}</ProjectProvider>
    </MeProvider>,
  );
/** The text a reader gets from the page: its visible text, one string. */
// Text nodes are joined with a space: `textContent` glues the cells of a row ("A" + "Compliance check"), which hides a word from `\b`.
const textOf = (root: Node) => {
  const parts: string[] = [];
  for (const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); walker.nextNode(); ) parts.push(walker.currentNode.nodeValue ?? "");
  return parts.join(" ").replace(/\s+/g, " ");
};
const pageText = () => textOf(document.body);
// The two exemptions of the word scan (EM decision, TB-080b): the fixed statement and the official criterion titles, which quote the standard.
const OFFICIAL = "Error Prevention (Legal, Financial, Data)";
const withoutStatement = (text: string) => text.replace(STATEMENT, " ").replaceAll(OFFICIAL, " ");
const WITH_OFFICIAL = { ...PINNED, counts: { ...COUNTS, "not evaluated": 2 }, rows: [...ROWS, row("3.3.4", OFFICIAL)] };

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  location.hash = "";
  localStorage.clear();
});

describe("B1: no target", () => {
  it("says `No target set`; a member with settings.manage gets a picker of exactly the catalogue's targets and a Pin button, shown with their versions", async () => {
    stub({ me: hosted(["settings.manage"]), matrix: NONE });
    const user = userEvent.setup();
    mount();
    expect(await screen.findByText("No target set")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pin" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /Target/ }));
    const options = within(await screen.findByRole("listbox")).getAllByRole("option").map((option) => option.textContent);
    expect(options).toEqual(PICKER);
    expect(new Set(options).size).toBe(TARGETS.length);
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("local mode (no accounts) offers the picker too; a hosted member without settings.manage, and a viewer with no permission, see the text only", async () => {
    stub({ matrix: NONE });
    mount();
    expect(await screen.findByText("No target set")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pin" })).toBeTruthy();
    cleanup();
    for (const permissions of [["manual.execute"], [], ["runs.start", "cases.write"]]) {
      stub({ me: hosted(permissions), matrix: NONE });
      mount();
      expect(await screen.findByText("No target set")).toBeTruthy();
      await waitFor(() => expect(calls("GET", "/me")).toHaveLength(1));
      expect(screen.queryByRole("button", { name: "Pin" })).toBeNull();
      expect(screen.queryByRole("button", { name: /Target/ })).toBeNull();
      expect(screen.queryByRole("combobox")).toBeNull();
      cleanup();
    }
  });

  it("with no project chosen the page says so and asks for nothing", async () => {
    stub({ projects: [] });
    mount();
    await waitFor(() => expect(calls("GET", "/projects").length).toBeGreaterThan(0));
    expect(await screen.findByRole("heading", { name: "Accessibility" })).toBeTruthy();
    expect(screen.queryByText("No target set")).toBeNull();
    expect(calls("GET", `/projects/${P}/accessibility`)).toHaveLength(0);
  });
});

describe("B2, B5: the pin and the re-pin", () => {
  it("pinning sends the chosen id and shows the matrix of that target; Pin with no choice sends nothing", async () => {
    stub({ matrix: NONE, answers: { [`PUT /projects/${P}/accessibility/target`]: () => reply(PINNED) } });
    const user = userEvent.setup();
    mount();
    await user.click(await screen.findByRole("button", { name: "Pin" }));
    expect(calls("PUT", `/projects/${P}/accessibility/target`)).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: /Target/ }));
    await user.click(await screen.findByRole("option", { name: "WCAG 2.1 level AA, version 2.1" }));
    await user.click(screen.getByRole("button", { name: "Pin" }));
    const table = await screen.findByRole("table", { name: /WCAG 2\.1 level AA, version 2\.1/ });
    expect(within(table).getAllByRole("row")).toHaveLength(ROWS.length + 1);
    const put = calls("PUT", `/projects/${P}/accessibility/target`);
    expect(put.map((item) => JSON.parse(String(item.body)))).toEqual([{ target: "wcag-2.1-aa" }]);
    expect(screen.queryByText("No target set")).toBeNull();
  });

  it("with a target, `Change target` asks before it pins: the dialog says the new target starts all not evaluated and the stored results stay; Cancel sends nothing; Pin target sends the new id", async () => {
    stub({ me: hosted(["settings.manage"]), answers: { [`PUT /projects/${P}/accessibility/target`]: () => reply({ ...PINNED, target: { ...PINNED.target, id: "wcag-2.2-aa", name: "WCAG 2.2 level AA", version: "2.2" }, rows: ROWS.map((item) => ({ ...item, value: "not evaluated", note: "", by: null, at: null, evidence: 0 })), counts: { ...ZERO, "not evaluated": 5 } }) } });
    const user = userEvent.setup();
    mount();
    await user.click(await screen.findByRole("button", { name: "Change target" }));
    const dialog = await screen.findByRole("dialog", { name: "Change target" });
    expect(dialog.textContent).toMatch(/every criterion not evaluated/i);
    expect(dialog.textContent).toMatch(/stay stored/i);
    expect(textOf(dialog)).not.toMatch(FORBIDDEN);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(calls("PUT", `/projects/${P}/accessibility/target`)).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Change target" }));
    const again = await screen.findByRole("dialog", { name: "Change target" });
    await user.click(within(again).getByRole("button", { name: /New target/ }));
    const options = within(await screen.findByRole("listbox")).getAllByRole("option").map((option) => option.textContent);
    expect(options, "the pinned target is not offered again").toEqual(PICKER.filter((text) => text !== "WCAG 2.1 level AA, version 2.1"));
    await user.click(screen.getByRole("option", { name: "WCAG 2.2 level AA, version 2.2" }));
    await user.click(within(again).getByRole("button", { name: "Pin target" }));
    await waitFor(() => expect(calls("PUT", `/projects/${P}/accessibility/target`)).toHaveLength(1));
    expect(JSON.parse(String(calls("PUT", `/projects/${P}/accessibility/target`)[0]!.body))).toEqual({ target: "wcag-2.2-aa" });
    expect(await screen.findByRole("table", { name: /WCAG 2\.2 level AA, version 2\.2/ })).toBeTruthy();
    expect((await screen.findAllByText("Not evaluated")).length).toBeGreaterThanOrEqual(5);
  });

  it("without settings.manage there is no Change target control", async () => {
    stub({ me: hosted(["manual.execute"]) });
    mount();
    await screen.findByRole("table");
    expect(screen.queryByRole("button", { name: "Change target" })).toBeNull();
  });
});

describe("B6, B8: the save form", () => {
  const open = async (user: ReturnType<typeof userEvent.setup>, criterion = "1.2.1") => {
    await user.click(await screen.findByRole("button", { name: `Details of criterion ${criterion}` }));
    const dialog = await screen.findByRole("dialog", { name: new RegExp(`^Criterion ${criterion.replace(/\./g, "\\.")}:`) });
    await within(dialog).findByText("History");
    return dialog;
  };
  const choose = async (user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement, label: string) => {
    await user.click(within(dialog).getByRole("button", { name: /Result/ }));
    await user.click(await screen.findByRole("option", { name: label }));
  };

  it("Partially supports with a note sends the pinned target id, the criterion, the five-value string and the note; the matrix is read again", async () => {
    stub({ answers: { [`POST /projects/${P}/accessibility/results`]: () => reply({ criterion: "1.2.1", value: "partially supports", note: "Captions missing", by: "ada", at: "2026-12-04T13:00:00Z" }, 201) } });
    const user = userEvent.setup();
    mount();
    const dialog = await open(user);
    await choose(user, dialog, "Partially supports");
    await user.type(within(dialog).getByRole("textbox", { name: /Note/ }), "Captions missing");
    const before = calls("GET", `/projects/${P}/accessibility`).length;
    await user.click(within(dialog).getByRole("button", { name: "Save result" }));
    await waitFor(() => expect(calls("POST", `/projects/${P}/accessibility/results`)).toHaveLength(1));
    expect(JSON.parse(String(calls("POST", `/projects/${P}/accessibility/results`)[0]!.body))).toEqual({ target: "wcag-2.1-aa", criterion: "1.2.1", value: "partially supports", note: "Captions missing" });
    await waitFor(() => expect(calls("GET", `/projects/${P}/accessibility`).length).toBeGreaterThan(before));
    expect(within(dialog).queryByText("Add a note for this result.")).toBeNull();
  });

  it("Partially supports and Does not support with an empty or blank note show `Add a note for this result.` and send nothing; Supports and Not applicable need no note", async () => {
    stub({ answers: { [`POST /projects/${P}/accessibility/results`]: () => reply({ criterion: "1.2.1", value: "supports", note: "", by: "ada", at: "2026-12-04T13:00:00Z" }, 201) } });
    const user = userEvent.setup();
    mount();
    const dialog = await open(user);
    for (const label of ["Partially supports", "Does not support"]) {
      await choose(user, dialog, label);
      await user.click(within(dialog).getByRole("button", { name: "Save result" }));
      expect(await within(dialog).findByText("Add a note for this result.")).toBeTruthy();
      await user.type(within(dialog).getByRole("textbox", { name: /Note/ }), "   ");
      await user.click(within(dialog).getByRole("button", { name: "Save result" }));
      expect(await within(dialog).findByText("Add a note for this result.")).toBeTruthy();
      await user.clear(within(dialog).getByRole("textbox", { name: /Note/ }));
    }
    expect(calls("POST", `/projects/${P}/accessibility/results`)).toHaveLength(0);
    await choose(user, dialog, "Supports");
    await user.click(within(dialog).getByRole("button", { name: "Save result" }));
    await waitFor(() => expect(calls("POST", `/projects/${P}/accessibility/results`)).toHaveLength(1));
    expect(JSON.parse(String(calls("POST", `/projects/${P}/accessibility/results`)[0]!.body))).toMatchObject({ value: "supports", note: "" });
  });

  it("a server refusal of the note shows a sentence at the form, and a refused save keeps what was typed", async () => {
    stub({ answers: { [`POST /projects/${P}/accessibility/results`]: () => reply({ error: "invalid", field: "note" }, 400) } });
    const user = userEvent.setup();
    mount();
    const dialog = await open(user);
    await user.type(within(dialog).getByRole("textbox", { name: /Note/ }), "x");
    await user.click(within(dialog).getByRole("button", { name: "Save result" }));
    expect(await within(dialog).findByText(/longer than 2,000 characters/)).toBeTruthy();
    expect((within(dialog).getByRole("textbox", { name: /Note/ }) as HTMLTextAreaElement).value).toBe("x");
  });

  it("a save refused with target-changed closes the details, says the target changed and reads the matrix again", async () => {
    stub({ answers: { [`POST /projects/${P}/accessibility/results`]: () => reply({ error: "target-changed" }, 409) } });
    const user = userEvent.setup();
    mount();
    const dialog = await open(user);
    await user.click(within(dialog).getByRole("button", { name: "Save result" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The target changed since this page loaded. Reload to see the current target.");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls("GET", `/projects/${P}/accessibility`).length).toBeGreaterThanOrEqual(2);
  });

  it("the details show the history newest first, the recorder and the notes; a viewer sees them with no form, no upload and no delete", async () => {
    stub({ me: hosted([]), detail: { criterion: "1.1.1", level: "A", title: "Non-text Content", history: [{ value: "supports", note: "Fixed", by: "Bo Tester", at: "2026-12-05T10:00:00Z" }, { value: "does not support", note: "Broken", by: "Ada Tester", at: "2026-12-04T10:00:00Z" }], evidence: [FILE] } });
    const user = userEvent.setup();
    mount();
    const dialog = await open(user, "1.1.1");
    const history = within(within(dialog).getByRole("heading", { name: "History" }).closest("section")!).getAllByRole("listitem").map((item) => item.textContent);
    expect(history).toHaveLength(2);
    expect(history[0]).toMatch(/Supports.*Bo Tester.*Fixed/);
    expect(history[1]).toMatch(/Does not support.*Ada Tester.*Broken/);
    expect(within(dialog).getByRole("link", { name: "toolbar.png" })).toBeTruthy();
    for (const name of [/Save result/, /Attach a file/, /Delete/]) expect(within(dialog).queryByRole("button", { name })).toBeNull();
  });
});

describe("B11, B12, B13, B14: evidence in the details", () => {
  const open = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await screen.findByRole("button", { name: "Details of criterion 1.1.1" }));
    const dialog = await screen.findByRole("dialog", { name: /^Criterion 1\.1\.1:/ });
    await within(dialog).findByText("History");
    return dialog;
  };

  it("the list shows name, size and date with a link to the evidence file route; a PNG is sent as octet-stream with the pinned target, the criterion and the name in the query", async () => {
    stub({ answers: { [`POST /projects/${P}/accessibility/evidence`]: () => reply({ ...FILE, id: "e2", name: "new shot.png" }, 201) } });
    const user = userEvent.setup();
    mount();
    const dialog = await open(user);
    const link = within(dialog).getByRole("link", { name: "toolbar.png" });
    expect(link.getAttribute("href")).toBe(`/api/v1/projects/${P}/accessibility/evidence/e1`);
    expect(link.getAttribute("rel")).toMatch(/noopener/);
    const item = link.closest("li")!;
    expect(item.textContent).toMatch(/2\s?kB/i);
    expect(item.textContent).toMatch(/2026/);
    const file = new File([new Uint8Array(1000)], "new shot.png", { type: "image/png" });
    fireEvent.change(within(dialog).getByLabelText("File to attach to criterion 1.1.1"), { target: { files: [file] } });
    await waitFor(() => expect(calls("POST", `/projects/${P}/accessibility/evidence`)).toHaveLength(1));
    const sent = calls("POST", `/projects/${P}/accessibility/evidence`)[0]!;
    expect(new URLSearchParams(sent.search).get("target")).toBe("wcag-2.1-aa");
    expect(new URLSearchParams(sent.search).get("criterion")).toBe("1.1.1");
    expect(new URLSearchParams(sent.search).get("name")).toBe("new shot.png");
    expect(sent.headers["Content-Type"]).toBe("application/octet-stream");
    expect(sent.body).toBe(file);
  });

  it("a file over 10 MB is not sent and says so; a server refusal of the type or the count reads from the shared texts", async () => {
    stub({ answers: { [`POST /projects/${P}/accessibility/evidence`]: () => reply({ error: "unsupported-type" }, 415) } });
    const user = userEvent.setup();
    mount();
    const dialog = await open(user);
    const picker = within(dialog).getByLabelText("File to attach to criterion 1.1.1");
    const big = new File([new Uint8Array(1)], "big.png", { type: "image/png" });
    Object.defineProperty(big, "size", { value: 10 * 1024 * 1024 + 1 });
    fireEvent.change(picker, { target: { files: [big] } });
    expect((await within(dialog).findByRole("alert")).textContent).toMatch(/10 MB/);
    expect(calls("POST", `/projects/${P}/accessibility/evidence`)).toHaveLength(0);
    fireEvent.change(picker, { target: { files: [new File(["MZ"], "x.png", { type: "image/png" })] } });
    expect((await within(dialog).findByRole("alert")).textContent).toMatch(/type|supported|PNG/i);
    expect(calls("POST", `/projects/${P}/accessibility/evidence`)).toHaveLength(1);
  });

  it("Delete asks first; Cancel sends nothing; Delete file sends DELETE for that file and reads the list again", async () => {
    stub({ answers: { [`DELETE /projects/${P}/accessibility/evidence/e1`]: () => new Response(null, { status: 204 }) } });
    const user = userEvent.setup();
    mount();
    const dialog = await open(user);
    await user.click(within(dialog).getByRole("button", { name: "Delete toolbar.png" }));
    const confirm = await screen.findByRole("dialog", { name: /^Delete toolbar\.png\?/ });
    expect(confirm.textContent).toMatch(/toolbar\.png/);
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(calls("DELETE", `/projects/${P}/accessibility/evidence/e1`)).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: "Delete toolbar.png" }));
    const again = await screen.findByRole("dialog", { name: /^Delete toolbar\.png\?/ });
    const reads = calls("GET", `/projects/${P}/accessibility/detail`).length;
    await user.click(within(again).getByRole("button", { name: "Delete file" }));
    await waitFor(() => expect(calls("DELETE", `/projects/${P}/accessibility/evidence/e1`)).toHaveLength(1));
    await waitFor(() => expect(calls("GET", `/projects/${P}/accessibility/detail`).length).toBeGreaterThan(reads));
  });
});

describe("B16, B17: counts, filter and the table", () => {
  it("the counts per value are the filter chips; choosing one lists only those criteria; one with no match reads `No criteria match`; All brings everything back", async () => {
    stub({ matrix: { ...PINNED, counts: { ...COUNTS, supports: 1, "does not support": 1, "not applicable": 0, "not evaluated": 1 }, rows: ROWS.filter((item) => item.value !== "not applicable").concat([]) } });
    const user = userEvent.setup();
    mount();
    const filter = await screen.findByRole("radiogroup", { name: "Show criteria by result" });
    expect(within(filter).getAllByRole("radio").map((radio) => radio.textContent)).toEqual(["All 4", "Supports 1", "Partially supports 1", "Does not support 1", "Not applicable 0", "Not evaluated 1"]);
    await user.click(within(filter).getByRole("radio", { name: "Does not support 1" }));
    const table = await screen.findByRole("table");
    await waitFor(() => expect(within(table).getAllByRole("rowheader").map((cell) => cell.textContent)).toEqual(["1.4.1"]));
    await user.click(within(filter).getByRole("radio", { name: "Not applicable 0" }));
    expect(await screen.findByText("No criteria match")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    await user.click(within(filter).getByRole("radio", { name: "All 4" }));
    await waitFor(() => expect(within(screen.getByRole("table")).getAllByRole("rowheader")).toHaveLength(4));
  });

  it("the table is named for its target, every row has its criterion number as the row header, and the value is text in its own cell (never colour alone)", async () => {
    stub();
    mount();
    const table = await screen.findByRole("table", { name: /WCAG 2\.1 level AA, version 2\.1/ });
    expect(within(table).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(expect.arrayContaining(["Criterion", "Level", "Title", "Result", "Note", "Recorded", "Evidence"]));
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((item) => within(item).getByRole("rowheader").textContent)).toEqual(ROWS.map((item) => item.criterion));
    for (const [index, item] of ROWS.entries()) {
      const cells = within(rows[index]!).getAllByRole("cell").map((cell) => cell.textContent);
      expect(cells, item.criterion).toContain({ supports: "Supports", "partially supports": "Partially supports", "does not support": "Does not support", "not applicable": "Not applicable", "not evaluated": "Not evaluated" }[item.value]);
    }
    expect(screen.getByText(PINNED.target.attribution)).toBeTruthy();
    expect(screen.getAllByText(STATEMENT)).toHaveLength(1);
  });

  it("a keyboard-only user reaches a row's details button with Tab, opens it with Enter, reads note, history and evidence, closes it with Escape and finds the focus back on that button", async () => {
    stub();
    const user = userEvent.setup();
    mount();
    const target = await screen.findByRole("button", { name: "Details of criterion 1.1.1" });
    // The details buttons are in the tab order, in row order (nothing before them in the table is skipped in the wrong way).
    const order: string[] = [];
    for (let step = 0; step < 60 && order.length < 2; step++) {
      await user.tab();
      const label = document.activeElement?.getAttribute("aria-label") ?? "";
      if (label.startsWith("Details of criterion")) order.push(label);
    }
    expect(order).toEqual(["Details of criterion 1.1.1", "Details of criterion 1.2.1"]);
    target.focus();
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: /^Criterion 1\.1\.1:/ });
    expect(await within(dialog).findByText("Two icons lack names")).toBeTruthy();
    expect(within(dialog).getByRole("heading", { name: "History" })).toBeTruthy();
    expect(within(dialog).getByRole("heading", { name: "Evidence" })).toBeTruthy();
    expect(within(dialog).getByRole("link", { name: "toolbar.png" })).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(target));
  });
});

describe("B21: the report buttons", () => {
  const download = () => {
    const clicks: string[] = [];
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = vi.fn(() => "blob:test");
    (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push(this.download);
    });
    return clicks;
  };

  it("HTML, PDF and DOCX each fetch the report route with their format and save the file under the server's name", async () => {
    const clicks = download();
    // The server names the file after the format asked for.
    stub({ answers: { [`GET /projects/${P}/accessibility/report`]: () => new Response("file", { status: 200, headers: { "Content-Disposition": `attachment; filename="Shop-accessibility-wcag-2.1-aa-2026-12-04.${new URLSearchParams(seen.at(-1)!.search).get("format")}"` } }) } });
    const user = userEvent.setup();
    mount();
    const group = await screen.findByRole("group", { name: "Export the report" });
    for (const label of ["HTML", "PDF", "DOCX"]) {
      await user.click(within(group).getByRole("button", { name: label }));
      await waitFor(() => expect(clicks).toHaveLength(["HTML", "PDF", "DOCX"].indexOf(label) + 1));
    }
    expect(calls("GET", `/projects/${P}/accessibility/report`).map((item) => new URLSearchParams(item.search).get("format"))).toEqual(["html", "pdf", "docx"]);
    expect(clicks).toEqual(["html", "pdf", "docx"].map((format) => `Shop-accessibility-wcag-2.1-aa-2026-12-04.${format}`));
  });

  it("a refusal shows its message and saves nothing: 409 target-not-set, 503 pdf-browser-missing", async () => {
    const clicks = download();
    let reply503 = false;
    stub({
      answers: {
        [`GET /projects/${P}/accessibility/report`]: () => (reply503 ? reply({ error: "pdf-browser-missing" }, 503) : reply({ error: "target-not-set" }, 409)),
      },
    });
    const user = userEvent.setup();
    mount();
    const group = await screen.findByRole("group", { name: "Export the report" });
    await user.click(within(group).getByRole("button", { name: "DOCX" }));
    expect((await screen.findByRole("alert")).textContent).toBe("No accessibility target is set for this project.");
    reply503 = true;
    await user.click(within(group).getByRole("button", { name: "PDF" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/PDF needs Chrome|Export HTML/));
    expect(clicks).toHaveLength(0);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("the Reports & exports page has the panel with the three buttons for every member, an external account included", async () => {
    stub({ me: hosted([], "external") });
    mount(<ReportsPage />);
    expect(await screen.findByText("Accessibility conformance report")).toBeTruthy();
    const group = await screen.findByRole("group", { name: "Export the report" });
    expect(within(group).getAllByRole("button").map((button) => button.textContent)).toEqual(["HTML", "PDF", "DOCX"]);
  });
});

describe("the shell: the sidebar item and the breadcrumb", () => {
  it("`Accessibility` sits in Insights, marked internal (the server answers 403 to external accounts), opens #/accessibility and marks that page current", () => {
    const groups = navGroups(undefined);
    const insights = groups.find((group) => group.items.some((item) => item.label === "Accessibility"))!;
    expect(insights.label).toBe("Insights");
    const item = insights.items.find((entry) => entry.label === "Accessibility")!;
    expect(item.to).toBe("#/accessibility");
    expect(item.internal).toBe(true);
    location.hash = "#/accessibility";
    expect(groups.flatMap((group) => group.items).filter((entry) => entry.current(readLocation())).map((entry) => entry.label)).toEqual(["Accessibility"]);
    expect(crumbs(readLocation())).toEqual(["Insights", "Accessibility"]);
  });
});

describe("B22: the page words", () => {
  it("with the statement and the official criterion titles removed, no page text (the matrix, the picker, a criterion's details, the report panel, an empty filter) holds one of the five words or a verdict; the statement is shown once", async () => {
    stub({ me: hosted(["settings.manage", "manual.execute"]), matrix: WITH_OFFICIAL });
    const user = userEvent.setup();
    mount();
    await screen.findByRole("table");
    expect(pageText().split(STATEMENT).length - 1, "the statement once").toBe(1);
    expect(pageText(), "control: the official title is on the page, so the exemption is used").toContain(OFFICIAL);
    expect(withoutStatement(pageText())).not.toMatch(FORBIDDEN);
    expect(withoutStatement(pageText())).not.toMatch(VERDICT);
    await user.click(screen.getByRole("radio", { name: "Not applicable 1" }));
    await user.click(screen.getByRole("radio", { name: "Not evaluated 2" }));
    await user.click(await screen.findByRole("button", { name: "Details of criterion 1.2.1" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("History");
    for (const text of [pageText(), textOf(dialog)]) {
      expect(withoutStatement(text)).not.toMatch(FORBIDDEN);
      expect(withoutStatement(text)).not.toMatch(VERDICT);
    }
    await user.keyboard("{Escape}");
    await user.click(await screen.findByRole("button", { name: "Change target" }));
    expect(withoutStatement(pageText())).not.toMatch(FORBIDDEN);
    cleanup();
    stub({ matrix: NONE });
    mount();
    expect(await screen.findByText("No target set")).toBeTruthy();
    expect(pageText()).not.toMatch(FORBIDDEN);
    expect(pageText()).not.toMatch(VERDICT);
    cleanup();
    stub();
    mount(<ReportsPage />);
    await screen.findByText("Accessibility conformance report");
    expect(withoutStatement(pageText())).not.toMatch(FORBIDDEN);
  });

  it("a listed word anywhere else on the page still fails the scan: a title the catalogue does not hold, a note, the attribution", async () => {
    for (const [matrix, shown] of [
      [{ ...PINNED, rows: [row("1.1.1", "Compliance check")] }, "Compliance check"],
      [{ ...PINNED, rows: [row("1.1.1", "Non-text Content", "supports", { note: "Certified by the vendor", at: "2026-12-04T10:00:00Z" })] }, "Certified by the vendor"],
      [{ ...PINNED, target: { ...PINNED.target, attribution: "Certification mark of the W3C." } }, "Certification mark of the W3C."],
    ] as const) {
      stub({ matrix });
      mount();
      // The page keeps the last answer of a project while it reads the new one: wait for this case's own text.
      await screen.findByText(shown);
      expect(withoutStatement(pageText())).toMatch(FORBIDDEN);
      cleanup();
    }
  });

  it("states no overall result: no count of the five values reads as a percentage, a grade or a `passed` or `failed` line", async () => {
    stub();
    mount();
    await screen.findByRole("table");
    expect(pageText()).not.toMatch(/\b(passed|failed|pass rate|conformant)\b/i);
    expect(pageText()).not.toMatch(/\d\s?%/);
  });
});
