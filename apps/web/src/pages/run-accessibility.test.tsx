import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { AccessibilityPanel } from "./run-accessibility";
import { Integrations } from "./integrations";
import { actualText, budgetLines } from "./run-gate";

// TB-080 (ADR 0070): the Accessibility panel of the run page and the maxNewSerious field of the rules form. The rules are proven in
// packages/core and apps/server; here fetch is a stub that answers the contract's bodies.

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const USER = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const LOCAL_ME = { mode: "local", user: null, projects: null, permissions: [] };
const hostedMe = (permissions: string[]) => ({ mode: "hosted", user: USER, projects: { P1: permissions }, permissions: [] });

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const ROW = (n: number, over: Json = {}) => ({
  runId: "R" + n, createdAt: `2026-11-${10 + n}T09:00:00Z`, environmentName: "Staging",
  counts: { critical: 0, serious: n, moderate: 2, minor: 3, notRated: 1, elements: 1234 }, newSerious: null, ...over,
});
const URL1 = "https://example.test/checkout?token=[redacted]";
const PANEL = (rows = [ROW(1)]) => ({ urls: [{ url: URL1, rows }] });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stub(options: { me?: unknown; scans?: (call: number) => Response | Promise<Response>; imported?: () => Response | Promise<Response> } = {}) {
  let reads = 0;
  const posts: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      if (path === "/me") return reply(options.me ?? LOCAL_ME);
      if (path === "/runs/R1/accessibility" && init?.method === "POST") {
        posts.push(init.body);
        return options.imported ? options.imported() : reply(PANEL(), 201);
      }
      if (path === "/runs/R1/accessibility") return options.scans ? options.scans(++reads) : reply({ urls: [] });
      return reply({});
    }),
  );
  return { posts, reads: () => reads };
}
const renderPanel = (status = "passed", onImported = vi.fn()) => {
  render(
    <MeProvider>
      <AccessibilityPanel runId="R1" projectId="P1" status={status} onImported={onImported} />
    </MeProvider>,
  );
  return onImported;
};
const EMPTY = "No accessibility scan was imported for this run";
const fileInput = () => screen.getByLabelText("Accessibility result file") as HTMLInputElement;
const pick = (file: File) => fireEvent.change(fileInput(), { target: { files: [file] } });
const file = (text = "{}") => new File([text], "accessibility.json", { type: "application/json" });

describe("Run page: Accessibility panel", () => {
  it("shows the loading text, then the empty text (A25)", async () => {
    stub();
    renderPanel();
    expect(screen.getByText("Loading accessibility scans")).toBeTruthy();
    expect(await screen.findByText(EMPTY)).toBeTruthy();
    expect(screen.queryByRole("grid")).toBeNull();
  });

  it("shows an error with Retry, and Retry reads again (A26)", async () => {
    const { reads } = stub({ scans: (call) => (call === 1 ? reply({ error: "not-found" }, 404) : reply(PANEL())) });
    renderPanel();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).not.toContain("not-found");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("grid", { name: URL1 })).toBeTruthy();
    expect(reads()).toBe(2);
  });

  it("a labelled table per URL with the date as row header; the URL is text, never a link (A27)", async () => {
    const rows = [ROW(2, { newSerious: 2 }), ROW(1, { environmentName: null })];
    stub({ scans: () => reply(PANEL(rows)) });
    renderPanel();
    const table = await screen.findByRole("grid", { name: URL1 });
    await waitFor(() => expect(within(table).getAllByRole("row").length).toBe(3));
    expect(within(table).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual([
      "Date", "Environment", "Critical", "Serious", "Moderate", "Minor", "Not rated", "Elements", "New serious",
    ]);
    const [first, second] = within(table).getAllByRole("row").slice(1) as [HTMLElement, HTMLElement];
    expect(within(first).getAllByRole("rowheader")).toHaveLength(1);
    const cells = within(first).getAllByRole("gridcell").map((cell) => cell.textContent);
    expect(cells).toEqual(["Staging", "0", "2", "2", "3", "1", "1,234", "New: 2"]);
    expect(within(second).getAllByRole("gridcell").map((cell) => cell.textContent)[0]).toBe("—");
    expect(screen.getByRole("heading", { level: 3, name: URL1 })).toBeTruthy();
    expect(document.querySelector("a")).toBeNull();
  });

  it("a first scan reads 'First scan, no comparison', and 0 new stays a plain 0 (A24)", async () => {
    stub({ scans: () => reply(PANEL([ROW(2, { newSerious: 0 }), ROW(1)])) });
    renderPanel();
    const table = await screen.findByRole("grid", { name: URL1 });
    await waitFor(() => expect(within(table).getAllByRole("row").length).toBe(3));
    const last = (row: HTMLElement) => within(row).getAllByRole("gridcell").at(-1)!.textContent;
    const [first, second] = within(table).getAllByRole("row").slice(1) as [HTMLElement, HTMLElement];
    expect([last(first), last(second)]).toEqual(["0", "First scan, no comparison"]);
  });

  it("draws a serious plus critical sparkline with a label only from two scans (A27)", async () => {
    const rows = [ROW(3, { counts: { critical: 1, serious: 4, moderate: 0, minor: 0, notRated: 0, elements: 5 } }), ROW(2), ROW(1)];
    stub({ scans: () => reply(PANEL(rows)) });
    renderPanel();
    expect(await screen.findByRole("img", { name: "Serious and critical over 3 scans: first 1, last 5, lowest 1, highest 5" })).toBeTruthy();
    cleanup();
    stub({ scans: () => reply(PANEL([ROW(1)])) });
    renderPanel();
    await screen.findByRole("grid", { name: URL1 });
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("imports a file: sends it once, disables the button while pending, shows the body and reads the gate again", async () => {
    let finish: (response: Response) => void = () => {};
    const { posts } = stub({ imported: () => new Promise<Response>((resolve) => (finish = resolve)) });
    const onImported = renderPanel();
    await screen.findByText(EMPTY);
    pick(file());
    const busy = await screen.findByRole("button", { name: "Importing…" });
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(busy);
    expect(posts).toHaveLength(1);
    finish(reply(PANEL(), 201));
    expect(await screen.findByRole("grid", { name: URL1 })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Accessibility result imported");
    expect(onImported).toHaveBeenCalledTimes(1);
    expect((screen.getByRole("button", { name: "Import accessibility result" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it.each([
    ["run-not-finished", 409, "Run not finished"],
    ["report-invalid", 400, "Not a valid accessibility result"],
    ["binary-required", 415, "Not a valid accessibility result"],
    ["url-missing", 400, "The file names no page URL"],
    ["url-invalid", 400, "A page URL is not a valid http or https address"],
    ["duplicate-url", 400, "The file lists one page twice"],
    ["too-many-urls", 400, "A run holds at most 50 pages"],
    ["body-too-large", 413, "The file is larger than 10 MB"],
  ])("maps %s to its own text, and does not read the gate again", async (code, status, text) => {
    stub({ imported: () => reply({ error: code }, status) });
    const onImported = renderPanel();
    await screen.findByText(EMPTY);
    pick(file());
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe(text));
    expect(onImported).not.toHaveBeenCalled();
  });

  it("refuses a file over 10 MB in the client and does not send it", async () => {
    const { posts } = stub();
    renderPanel();
    await screen.findByText(EMPTY);
    pick(new File([new Uint8Array(10 * 1024 * 1024 + 1)], "big.json", { type: "application/json" }));
    expect(screen.getByRole("status").textContent).toBe("The file is larger than 10 MB");
    expect(posts).toHaveLength(0);
  });

  it.each(["queued", "running", "cancelled", "error"])("hides the import for a %s run, and for a hosted member without runs.start (A25)", async (status) => {
    stub();
    renderPanel(status);
    await screen.findByText(EMPTY);
    expect(screen.queryByRole("button", { name: "Import accessibility result" })).toBeNull();
    cleanup();
    stub({ me: hostedMe(["view"]) });
    renderPanel("passed");
    await screen.findByText(EMPTY);
    expect(screen.queryByRole("button", { name: "Import accessibility result" })).toBeNull();
    cleanup();
    stub({ me: hostedMe(["view", "runs.start"]) });
    renderPanel("failed");
    expect(await screen.findByRole("button", { name: "Import accessibility result" })).toBeTruthy();
  });
});

describe("Gate labels for new serious violations (A37)", () => {
  it("names the rule, never the key, and keeps 0 as a limit", () => {
    expect(actualText({ rule: "maxNewSerious", limit: 0, actual: 3, met: false })).toBe("3");
    const rules = { maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false };
    expect(budgetLines({ ...rules, maxNewSerious: 0 })).toEqual(["New serious accessibility violations at most 0"]);
    expect(budgetLines({ ...rules, maxNewSerious: 3 })).toEqual(["New serious accessibility violations at most 3"]);
    expect(budgetLines(rules)).toEqual([]);
  });
});

describe("Integrations: the maxNewSerious field (A41)", () => {
  const BASE = { maxFailed: 2, minPassRate: 95, maxFlaky: null, requireEnvironment: true };
  const version = (rules: Json) => ({ version: 1, rules, note: "", createdAt: "2026-11-18T08:00:00Z", createdByName: "dana" });
  function stubRules(current: Json = BASE, put?: Response) {
    const puts: Json[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
        if (path === "/me") return reply(LOCAL_ME);
        if (path === "/projects/P1/gate-rules" && init?.method === "PUT") {
          puts.push(JSON.parse(String(init.body)));
          return put ?? reply(version({ ...BASE }), 200);
        }
        if (path === "/projects/P1/gate-rules") return reply(version(current));
        if (path === "/projects/P1/gate-rules/history") return reply([version(current)]);
        return reply([]);
      }),
    );
    return puts;
  }
  const open = async () => {
    render(
      <MeProvider>
        <Integrations projectId="P1" />
      </MeProvider>,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Edit rules" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit release gate rules" });
    return { dialog, field: within(dialog).getByRole("textbox", { name: /^New serious accessibility violations at most/ }) as HTMLInputElement };
  };
  const save = (dialog: HTMLElement) => userEvent.click(within(dialog).getByRole("button", { name: "Save rules" }));

  it("'0' sends 0, a number sends the number, empty leaves the key out", async () => {
    const puts = stubRules();
    const { dialog, field } = await open();
    expect(field.value).toBe("");
    fireEvent.change(field, { target: { value: "0" } });
    await save(dialog);
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.rules.maxNewSerious).toBe(0);
    expect(Object.keys(puts[0]!.rules).at(-1)).toBe("maxNewSerious");
    cleanup();
    const second = stubRules();
    const again = await open();
    await save(again.dialog);
    await waitFor(() => expect(second).toHaveLength(1));
    expect("maxNewSerious" in second[0]!.rules).toBe(false);
  });

  it("opens on a stored 0, lists it, refuses a bad value, and keeps the typed values on 409", async () => {
    stubRules({ ...BASE, maxNewSerious: 0 });
    const { dialog, field } = await open();
    expect(field.value).toBe("0");
    expect(document.body.textContent).toContain("New serious accessibility violations at most: 0");
    fireEvent.change(field, { target: { value: "1.5" } });
    await save(dialog);
    expect(await within(dialog).findByText("Leave empty, or enter a whole number from 0 to 100,000.")).toBeTruthy();
    cleanup();
    stubRules(BASE, reply({ error: "version-changed" }, 409));
    const stale = await open();
    fireEvent.change(stale.field, { target: { value: "4" } });
    await save(stale.dialog);
    expect(await within(stale.dialog).findByRole("alert")).toBeTruthy();
    expect(stale.field.value).toBe("4");
  });
});
