import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, errorMessage } from "../api";
import { issueText, type Preview, type PreviewRow, type WorkbookSource, type WorkbookState, workbookMessage } from "../api-workbook";
import { MeProvider } from "../me-context";
import { ProjectPage } from "./project";
import { placeError, WorkbookPanel } from "./workbook";

// TB-055a (web): the Workbook tab: source, picker button, mapping, check results, paging and error placement.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const SOURCE: WorkbookSource = { path: "/team/cases.xlsx", fileName: "cases.xlsx", sheet: "Cases", headerRow: 1, layout: "one-cell", mapping: { key: "ID", title: "Name" }, values: {}, updatedAt: "2026-12-05T10:00:00Z" };
const COUNTS = { new: 0, changed: 0, unchanged: 0, invalid: 0, "edited-here": 0, "key-exists": 0, missing: 0 };
const row = (n: number, extra: Partial<PreviewRow> = {}): PreviewRow => ({ row: n + 1, key: "K" + n, title: "Case " + n, class: "new", differs: [], errors: [], warnings: [], ...extra });
const preview = (rows: PreviewRow[]): Preview => {
  const counts = { ...COUNTS };
  for (const entry of rows) counts[entry.class]++;
  return { previewId: "pv-" + rows.length, sheet: "Cases", counts, rows, modifiedAt: "2026-12-06T09:30:00Z", conflictCopies: [] };
};

type Handler = (body: Record<string, unknown>) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>;

/** Local (or hosted) server; `handlers` answer "METHOD /path" and every call is recorded. */
function stubServer(handlers: Record<string, Handler | unknown>, hosted = false) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      const call = `${init?.method ?? "GET"} ${path}`;
      calls.push(init?.body ? call + " " + init.body : call);
      if (path === "/me")
        return hosted
          ? reply(200, { mode: "hosted", user: { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: true, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null }, projects: { [P]: ["settings.manage"] }, permissions: [] })
          : reply(200, { mode: "local", user: null, projects: null, permissions: [] });
      const handler = handlers[call];
      if (typeof handler === "function") {
        const answer = await (handler as Handler)(init?.body ? JSON.parse(String(init.body)) : {});
        return reply(answer.status, answer.body);
      }
      if (handler !== undefined) return reply(200, handler);
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/projects/" + P) return reply(200, PROJECT);
      return reply(200, []);
    }),
  );
  return calls;
}

const state = (source: WorkbookSource | null, filePicker = false): WorkbookState => ({ source, filePicker });
const W = `/projects/${P}/workbook`;
const renderPanel = () =>
  render(
    <MeProvider>
      <WorkbookPanel projectId={P} />
    </MeProvider>,
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
});

describe("source", () => {
  it("shows a path field and no dialog button in a browser (filePicker false)", async () => {
    stubServer({ ["GET " + W]: state(null, false) });
    renderPanel();
    expect(await screen.findByLabelText("Workbook path")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Choose workbook" })).toBeNull();
    expect(screen.getByRole("button", { name: "Use this workbook" })).toBeTruthy();
  });

  it("shows Choose workbook only with the desktop picker; a pick fills the field, a cancel keeps it", async () => {
    let picked: string | null = "/team/other.xlsx";
    const calls = stubServer({ ["GET " + W]: state(null, true), ["POST " + W + "/picker"]: () => ({ status: 200, body: { path: picked } }) });
    renderPanel();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Choose workbook" }));
    await waitFor(() => expect((screen.getByLabelText("Workbook path") as HTMLInputElement).value).toBe("/team/other.xlsx"));
    picked = null;
    await user.click(screen.getByRole("button", { name: "Choose workbook" }));
    await waitFor(() => expect(calls.filter((call) => call.startsWith("POST") && call.endsWith("/picker"))).toHaveLength(2));
    expect((screen.getByLabelText("Workbook path") as HTMLInputElement).value).toBe("/team/other.xlsx");
    expect(calls.some((call) => call.startsWith("PUT"))).toBe(false);
  });

  it("puts a refused path next to the field with the plain sentence, and keeps the typed path", async () => {
    stubServer({ ["GET " + W]: state(null), ["PUT " + W]: () => ({ status: 400, body: { error: "workbook-format", field: "path" } }) });
    renderPanel();
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Workbook path"), "/team/cases.xlsm");
    await user.click(screen.getByRole("button", { name: "Use this workbook" }));
    const field = screen.getByLabelText("Workbook path") as HTMLInputElement;
    await waitFor(() => expect(field.getAttribute("aria-invalid")).toBe("true"));
    expect(field.getAttribute("aria-describedby")).toBeTruthy();
    expect(document.getElementById(field.getAttribute("aria-describedby")!.split(" ").at(-1)!)?.textContent).toContain("Choose an .xlsx workbook.");
    expect(field.value).toBe("/team/cases.xlsm");
    expect(document.activeElement).toBe(field);
  });

  it("shows the file, asks before removing it and names it in the dialog", async () => {
    const calls = stubServer({ ["GET " + W]: state(SOURCE), ["DELETE " + W]: undefined });
    renderPanel();
    const user = userEvent.setup();
    expect((await screen.findAllByText("cases.xlsx")).length).toBeGreaterThan(0);
    await user.click(screen.getByRole("button", { name: "Remove workbook" }));
    const dialog = await screen.findByRole("alertdialog").catch(() => screen.findByRole("dialog"));
    expect(dialog.textContent).toContain('"cases.xlsx"');
    expect(calls.some((call) => call.startsWith("DELETE"))).toBe(false);
    await user.click(within(dialog).getByRole("button", { name: "Remove workbook" }));
    await waitFor(() => expect(calls.some((call) => call === "DELETE " + W)).toBe(true));
  });
});

describe("mapping", () => {
  it("offers the layout as a radio group", async () => {
    stubServer({ ["GET " + W]: state(SOURCE) });
    renderPanel();
    const one = await screen.findByRole("radio", { name: "Steps in one cell" });
    expect(one.getAttribute("aria-checked")).toBe("true");
    await userEvent.setup().click(screen.getByRole("radio", { name: "One row per step" }));
    expect(screen.getByRole("radio", { name: "One row per step" }).getAttribute("aria-checked")).toBe("true");
  });

  it("keeps the column selects off until the headers are read, then saves the chosen mapping and value words", async () => {
    const calls = stubServer({
      ["GET " + W]: state(SOURCE),
      ["GET " + W + "/headers?sheet=Cases&headerRow=1"]: { sheets: ["Cases", "Notes"], headers: ["ID", "Name", "Prio", ""] },
      ["PUT " + W + "/mapping"]: state(SOURCE),
    });
    renderPanel();
    const user = userEvent.setup();
    const priority = await screen.findByRole("button", { name: /Priority$/ });
    expect(priority.hasAttribute("disabled") || priority.getAttribute("aria-disabled") === "true").toBe(true);
    await user.click(screen.getByRole("button", { name: "Read headers" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Priority$/ }).hasAttribute("disabled")).toBe(false));
    await user.click(screen.getByRole("button", { name: /Priority$/ }));
    // The blank header is not offered; every other header is, with "Not mapped".
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["Not mapped", "ID", "Name", "Prio"]);
    await user.click(screen.getByRole("option", { name: "Prio" }));
    await user.click(screen.getByRole("button", { name: "Add priority word" }));
    await user.type(screen.getByLabelText("Priority word 1 in the workbook"), "P1");
    await user.click(screen.getByRole("button", { name: /Test Bench priority for word 1$/ }));
    await user.click(screen.getByRole("option", { name: "blocker" }));
    await user.click(screen.getByRole("button", { name: "Save mapping" }));
    await waitFor(() => expect(calls.some((call) => call.startsWith("PUT " + W + "/mapping"))).toBe(true));
    const body = JSON.parse(calls.find((call) => call.startsWith("PUT " + W + "/mapping"))!.slice(("PUT " + W + "/mapping ").length));
    expect(body).toEqual({ sheet: "Cases", headerRow: 1, layout: "one-cell", mapping: { key: "ID", title: "Name", priority: "Prio" }, values: { priority: { P1: "blocker" } } });
    expect(await screen.findByText(/Mapping saved/)).toBeTruthy();
  });

  it("marks the select of a header named by `detail`, and focuses it, when the server refuses the mapping", async () => {
    stubServer({
      ["GET " + W]: state(SOURCE),
      ["GET " + W + "/headers?sheet=Cases&headerRow=1"]: { sheets: ["Cases"], headers: ["ID", "Name"] },
      ["PUT " + W + "/mapping"]: () => ({ status: 400, body: { error: "mapping-incomplete", field: "mapping", detail: "title" } }),
    });
    renderPanel();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Read headers" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Title$/ }).hasAttribute("disabled")).toBe(false));
    await user.click(screen.getByRole("button", { name: "Save mapping" }));
    expect(await screen.findByText("Choose a column for Title.")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Title$/ }).getAttribute("aria-describedby")).toBeTruthy();
  });

  it("rejects a header row outside 1 to 50 without a request", async () => {
    const calls = stubServer({ ["GET " + W]: state(SOURCE) });
    renderPanel();
    const user = userEvent.setup();
    const field = await screen.findByLabelText("Header row");
    await user.clear(field);
    await user.type(field, "51");
    await user.click(screen.getByRole("button", { name: "Save mapping" }));
    expect(await screen.findByText("Enter a whole number from 1 to 50.")).toBeTruthy();
    expect(calls.some((call) => call.startsWith("PUT"))).toBe(false);
  });
});

describe("check", () => {
  it("needs a saved mapping first", async () => {
    stubServer({ ["GET " + W]: state({ ...SOURCE, sheet: null, mapping: {} }) });
    renderPanel();
    const button = await screen.findByRole("button", { name: "Check workbook" });
    expect(button.hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("Save the mapping first.")).toBeTruthy();
  });

  it("lists the classes in text with counts, and each issue as '<field>: <message>' with the value of value-unmapped", async () => {
    const rows = [
      row(1),
      row(2, { class: "invalid", errors: [{ row: 3, key: "K2", field: "priority", code: "value-unmapped", value: "P9" }, { row: 3, key: "K2", field: "title", code: "required" }], warnings: [{ row: 3, key: "K2", field: "owner", code: "cached-error" }] }),
      row(3, { class: "key-exists", differs: ["title", "steps"] }),
      row(4, { row: null }),
    ];
    stubServer({ ["GET " + W]: state({ ...SOURCE, mapping: { key: "ID", title: "Name", priority: "Prio" } }), ["POST " + W + "/preview"]: preview(rows) });
    renderPanel();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Check workbook" }));
    const group = await screen.findByRole("group", { name: "Show rows of one class" });
    expect(within(group).getByRole("button", { name: /^New\s?2$/ })).toBeTruthy();
    expect(within(group).getByRole("button", { name: /^Invalid\s?1$/ })).toBeTruthy();
    expect(within(group).getByRole("button", { name: /^Key exists\s?1$/ })).toBeTruthy();
    expect(within(group).getByRole("button", { name: /^Not in workbook\s?0$/ })).toBeTruthy();
    const table = screen.getByRole("grid", { name: "Workbook rows" });
    // The class is a word in its own cell, never only a colour.
    expect(within(table).getAllByRole("gridcell", { name: "Invalid" })).toHaveLength(1);
    expect(within(table).getByRole("rowheader", { name: "K2" })).toBeTruthy();
    expect(within(table).getByText('Priority: "P9" in column "Prio" has no mapping. Add it under Value mapping.')).toBeTruthy();
    expect(within(table).getByText("Title: Required.")).toBeTruthy();
    expect(within(table).getByText("Warning:").parentElement?.textContent).toBe("Warning: Owner: The cell holds an error value. It is read as empty.");
    expect(within(table).getByText("Differs from the project's case in: Title, Steps.")).toBeTruthy();
    expect(screen.getByText("Checked Cases: 2 new, 1 invalid, 1 key exists. Nothing was changed.").getAttribute("role")).toBe("status");
    await user.click(within(group).getByRole("button", { name: /^Invalid\s?1$/ }));
    expect(within(screen.getByRole("grid", { name: "Workbook rows" })).queryByRole("rowheader", { name: "K1" })).toBeNull();
    expect(screen.getByText("Rows 1 to 1 of 1 (Invalid).")).toBeTruthy();
  });

  it("pages 250 rows at 100 per page and never renders them all", async () => {
    const rows = Array.from({ length: 250 }, (_, index) => row(index + 1));
    stubServer({ ["GET " + W]: state(SOURCE), ["POST " + W + "/preview"]: preview(rows) });
    renderPanel();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Check workbook" }));
    const table = await screen.findByRole("grid", { name: "Workbook rows" });
    expect(within(table).getAllByRole("row")).toHaveLength(101);
    expect(screen.getByText("Rows 1 to 100 of 250.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Previous rows" }).hasAttribute("disabled")).toBe(true);
    await user.click(screen.getByRole("button", { name: "Next rows" }));
    expect(screen.getByText("Rows 101 to 200 of 250.")).toBeTruthy();
    expect(within(screen.getByRole("grid", { name: "Workbook rows" })).getByRole("rowheader", { name: "K101" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Next rows" }));
    expect(screen.getByText("Rows 201 to 250 of 250.")).toBeTruthy();
    expect(within(screen.getByRole("grid", { name: "Workbook rows" })).getAllByRole("row")).toHaveLength(51);
    expect(screen.getByRole("button", { name: "Next rows" }).hasAttribute("disabled")).toBe(true);
  });

  it("announces a failed check once: in the polite region when a select carries it, never in a second alert", async () => {
    stubServer({ ["GET " + W]: state(SOURCE), ["POST " + W + "/preview"]: () => ({ status: 400, body: { error: "column-missing", field: "mapping", detail: " name " } }) });
    renderPanel();
    await userEvent.setup().click(await screen.findByRole("button", { name: "Check workbook" }));
    const message = 'The column "name" is not in the header row. It may have been renamed. Read the headers again and update the mapping.';
    expect((await screen.findAllByText(message)).map((node) => node.getAttribute("role"))).toContain("status");
    expect(screen.queryAllByRole("alert").filter((alert) => alert.textContent?.includes("not in the header row"))).toHaveLength(0);
    expect(screen.getByRole("button", { name: /Title$/ }).getAttribute("aria-describedby")).toBeTruthy();
    expect(screen.queryByRole("grid", { name: "Workbook rows" })).toBeNull();
  });

  it("shows a failed check that no select carries in one alert", async () => {
    stubServer({ ["GET " + W]: state(SOURCE), ["POST " + W + "/preview"]: () => ({ status: 400, body: { error: "workbook-unavailable", field: "path" } }) });
    renderPanel();
    await userEvent.setup().click(await screen.findByRole("button", { name: "Check workbook" }));
    await waitFor(() => expect(screen.getAllByRole("alert").filter((alert) => alert.textContent?.includes("could not be read"))).toHaveLength(1));
  });

  it("shows a header with line breaks on one line, and sends it back unchanged", async () => {
    const raw = "Prio\n(1-5)\t";
    const calls = stubServer({
      ["GET " + W]: state(SOURCE),
      ["GET " + W + "/headers?sheet=Cases&headerRow=1"]: { sheets: ["Cases"], headers: ["ID", "Name", raw] },
      ["PUT " + W + "/mapping"]: state(SOURCE),
    });
    renderPanel();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Read headers" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Priority$/ }).hasAttribute("disabled")).toBe(false));
    await user.click(screen.getByRole("button", { name: /Priority$/ }));
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toContain("Prio (1-5)");
    await user.click(screen.getByRole("option", { name: "Prio (1-5)" }));
    await user.click(screen.getByRole("button", { name: "Save mapping" }));
    await waitFor(() => expect(calls.some((call) => call.startsWith("PUT " + W + "/mapping"))).toBe(true));
    const body = JSON.parse(calls.find((call) => call.startsWith("PUT " + W + "/mapping"))!.slice(("PUT " + W + "/mapping ").length));
    expect(body.mapping.priority).toBe(raw);
  });
});

describe("apply (TB-055b)", () => {
  const rows = [row(1), row(2), row(3, { class: "changed", differs: ["title"] }), row(4, { class: "edited-here", differs: ["title"] })];
  const check = async (answer: Preview = preview(rows), apply?: Handler) => {
    const calls = stubServer({ ["GET " + W]: state(SOURCE), ["POST " + W + "/preview"]: answer, ...(apply ? { ["POST " + W + "/apply"]: apply } : {}) });
    renderPanel();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Check workbook" }));
    await screen.findByRole("grid", { name: "Workbook rows" });
    return { calls, user };
  };

  it("shows Apply only after a check, and the file time", async () => {
    stubServer({ ["GET " + W]: state(SOURCE), ["POST " + W + "/preview"]: preview(rows) });
    renderPanel();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Check workbook" }));
    await screen.findByRole("grid", { name: "Workbook rows" });
    expect(screen.getByRole("button", { name: "Apply" })).toBeTruthy();
    expect(screen.getByText(/^File last saved .*2026/)).toBeTruthy();
  });

  it("has no Apply button before a check", async () => {
    stubServer({ ["GET " + W]: state(SOURCE) });
    renderPanel();
    await screen.findByRole("button", { name: "Check workbook" });
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
  });

  it("asks first with the counts and the file name, then sends the shown id and reports the result and each skipped row", async () => {
    const { calls, user } = await check(preview(rows), () => ({
      status: 200,
      body: { created: 2, updated: 0, linked: 1, skipped: 3, rows: [{ row: 4, key: "K3", class: "edited-here" }, { row: 5, key: "K9", class: "key-exists" }, { row: 6, key: "K8", class: "invalid", code: "unknown-requirement" }] },
    }));
    await user.click(screen.getByRole("button", { name: "Apply" }));
    const dialog = await screen.findByRole("alertdialog").catch(() => screen.findByRole("dialog"));
    expect(dialog.textContent).toContain('Create 2 cases and update 1 cases from "cases.xlsx"? Rows marked Edited here, Key exists, Invalid or Not in workbook are left as they are. The workbook file is not changed.');
    expect(calls.some((call) => call.includes("/apply"))).toBe(false);
    await user.click(within(dialog).getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(calls).toContain("POST " + W + '/apply {"previewId":"pv-4"}'));
    const sentence = "Applied: 2 created, 0 updated, 1 linked, 3 skipped.";
    expect(await screen.findAllByText(sentence)).toHaveLength(2);
    expect(screen.getAllByText(sentence).map((node) => node.getAttribute("role"))).toContain("status");
    const list = screen.getByRole("list");
    expect(within(list).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Row 4, K3: Saved in Test Bench after the check. Left as it is.",
      "Row 5, K9: A case with this key was added after the check. Left as it is.",
      "Row 6, K8: A requirement this row links was removed after the check.",
    ]);
    // The check is cleared and offered again; focus lands on the result, not on the removed Apply button.
    expect(screen.queryByRole("grid", { name: "Workbook rows" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(list.parentElement));
    expect(screen.getByRole("button", { name: "Check workbook" }).hasAttribute("disabled")).toBe(false);
  });

  it("clears the check and shows the plain sentence next to Check workbook when the id is no longer current", async () => {
    const { user } = await check(preview(rows), () => ({ status: 404, body: { error: "preview-missing" } }));
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await user.click(within(await screen.findByRole("alertdialog").catch(() => screen.findByRole("dialog"))).getByRole("button", { name: "Apply" }));
    const alert = await screen.findByText(/no longer current/);
    expect(alert.textContent).toBe("This check is no longer current. It expired, the mapping changed or it was already applied. Press Check workbook again.");
    expect(alert.closest('[role="alert"]')).toBeTruthy();
    expect(screen.queryByRole("grid", { name: "Workbook rows" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Check workbook" })));
  });

  it("keeps the check when the workbook is busy", async () => {
    const { user } = await check(preview(rows), () => ({ status: 409, body: { error: "workbook-busy" } }));
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await user.click(within(await screen.findByRole("alertdialog").catch(() => screen.findByRole("dialog"))).getByRole("button", { name: "Apply" }));
    expect(await screen.findByText("The workbook is being read or applied. Wait a moment, then try again.")).toBeTruthy();
    expect(screen.getByRole("grid", { name: "Workbook rows" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Apply" })).toBeTruthy();
    // The check stays, so the focus goes back to Apply, not to Check workbook.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Apply" })));
  });

  it("ignores Cancel and Escape while the apply request runs, then puts the focus on the result", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    const { user } = await check(preview(rows), async () => {
      await gate;
      return { status: 200, body: { created: 2, updated: 1, linked: 0, skipped: 0, rows: [] } };
    });
    await user.click(screen.getByRole("button", { name: "Apply" }));
    const dialog = await screen.findByRole("alertdialog").catch(() => screen.findByRole("dialog"));
    await user.click(within(dialog).getByRole("button", { name: "Apply" }));
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog") ?? screen.queryByRole("dialog")).toBeTruthy();
    finish();
    const result = (await screen.findAllByText("Applied: 2 created, 1 updated, 0 linked, 0 skipped.")).map((node) => node.closest("[tabindex='-1']")).find(Boolean)!;
    await waitFor(() => expect(document.activeElement).toBe(result));
  });

  it("lists conflict copies with their times as a note, only when there are copies", async () => {
    const copies = [{ name: "cases-DESKTOP-ABC.xlsx", modifiedAt: "2026-12-04T08:00:00Z" }, { name: "cases (1).xlsx", modifiedAt: "2026-12-03T08:00:00Z" }];
    await check({ ...preview(rows), conflictCopies: copies });
    expect(screen.getByText(/cases-DESKTOP-ABC\.xlsx, saved /)).toBeTruthy();
    expect(screen.getByText(/cases \(1\)\.xlsx, saved /)).toBeTruthy();
    expect(screen.getByText("These may be conflict copies made by a sync client. Make sure you chose the current file. Test Bench does not read them.")).toBeTruthy();
    expect(screen.queryAllByRole("alert").filter((alert) => alert.textContent?.includes("conflict copies"))).toHaveLength(0);
    cleanup();
    await check(preview(rows));
    expect(screen.queryByText(/conflict copies/)).toBeNull();
  });
});

describe("messages", () => {
  const refuse = (code: string, field: string, detail?: string) => new ApiError(400, code, field, detail);

  it("names the limit, header or field that `detail` carries", () => {
    expect(workbookMessage(refuse("workbook-too-large", "path", "rows"))).toContain("5,000 data rows");
    expect(workbookMessage(refuse("workbook-too-large", "path", "columns"))).toContain("column 256");
    expect(workbookMessage(refuse("workbook-too-large", "path", "bytes"))).toContain("25 MiB");
    expect(workbookMessage(refuse("workbook-too-large", "path", "archive"))).toContain("too much content");
    expect(workbookMessage(refuse("column-missing", "mapping", "Prio"))).toContain('"Prio"');
    expect(workbookMessage(refuse("column-ambiguous", "mapping", "Prio"))).toContain('"Prio"');
    expect(workbookMessage(refuse("mapping-invalid", "mapping", "Prio"))).toContain('"Prio"');
    expect(workbookMessage(refuse("mapping-incomplete", "mapping", "key"))).toBe("Choose a column for Key.");
    expect(workbookMessage(refuse("mapping-incomplete", "mapping", "stepExpected"))).toContain("Steps and Expected results");
  });

  it("has a plain sentence, with no raw code, for every code of the contract", () => {
    for (const code of ["workbook-unavailable", "workbook-invalid", "workbook-format", "workbook-active-content", "workbook-timeout", "workbook-too-large", "workbook-not-set", "workbook-busy", "sheet-invalid", "sheet-missing", "mapping-incomplete", "mapping-invalid", "column-missing", "column-ambiguous"]) {
      const text = errorMessage(new ApiError(400, code));
      expect(text, code).not.toContain(code);
      expect(text, code).not.toMatch(/failed \(/);
    }
    expect(errorMessage(new ApiError(400, "workbook-unavailable"))).toBe("The workbook could not be read. It may be open in Excel or still syncing. Try again in a moment.");
    expect(errorMessage(new ApiError(400, "workbook-format"))).toMatch(/^Choose an \.xlsx workbook\./);
  });

  it("writes row issues as '<field label>: <message>' and keeps the existing texts of the cases codes", () => {
    const at = { row: 2, key: "A01" };
    expect(issueText({ ...at, field: "key", code: "invalid-case-key" })).toBe("Key: Use an ID like L01, AC02 or LOGIN-01, matching the test title's prefix.");
    expect(issueText({ ...at, field: "title", code: "too-long" })).toBe("Title: Too long.");
    expect(issueText({ ...at, field: "steps", code: "invalid" })).toBe("Steps: Not valid.");
    expect(issueText({ ...at, field: "key", code: "key-duplicate" })).toBe("Key: The same key is used by more than one case in the sheet.");
    expect(issueText({ ...at, field: "steps", code: "steps-mismatch" })).toBe("Steps: Steps and expected results have different numbers of lines.");
    expect(issueText({ ...at, field: "status", code: "value-unmapped", value: "Pass-ready" }, { status: "State" })).toBe('Status: "Pass-ready" in column "State" has no mapping. Add it under Value mapping.');
  });

  it("places an error by its field, and by the header `detail` names ignoring case and spaces", () => {
    expect(Object.keys(placeError(refuse("column-missing", "mapping", " PRIO "), { priority: "prio", status: "Prio", key: "ID" })).sort()).toEqual(["map:priority", "map:status"]);
    expect(Object.keys(placeError(refuse("column-missing", "mapping", "Gone"), { key: "ID" }))).toEqual(["group"]);
    expect(Object.keys(placeError(refuse("mapping-incomplete", "mapping", "title"), {}))).toEqual(["map:title"]);
    expect(placeError(refuse("invalid", "headerRow"), {}).headerRow).toBe("Enter a whole number from 1 to 50.");
    expect(Object.keys(placeError(refuse("sheet-invalid", "sheet"), {}))).toEqual(["sheet"]);
    expect(Object.keys(placeError(refuse("invalid", "values"), {}))).toEqual(["values"]);
  });
});

describe("placement", () => {
  const mount = (hosted: boolean) => {
    stubServer({ ["GET " + W]: state(null) }, hosted);
    return render(
      <MeProvider>
        <ProjectPage projectId={P} />
      </MeProvider>,
    );
  };

  it("adds a Workbook tab on a local instance", async () => {
    mount(false);
    expect(await screen.findByRole("tab", { name: "Workbook" })).toBeTruthy();
  });

  it("has no Workbook tab on a hosted instance, and asks nothing about a workbook", async () => {
    mount(true);
    await screen.findByRole("tab", { name: "Environments" });
    expect(screen.queryByRole("tab", { name: "Workbook" })).toBeNull();
    const calls = (fetch as unknown as { mock: { calls: Array<[string]> } }).mock.calls.map(([url]) => url);
    expect(calls.some((url) => url.includes("/workbook"))).toBe(false);
  });
});
