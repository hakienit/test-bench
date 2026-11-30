import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { LoadPanel } from "./run-load";
import { actualText, budgetLines } from "./run-gate";

// TB-082 (ADR 0066): the Load test panel of the run page. The server's rules are proven in packages/core and apps/server;
// here fetch is a stub that answers the contract's bodies.

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const USER = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const LOCAL_ME = { mode: "local", user: null, projects: null, permissions: [] };
const hostedMe = (permissions: string[]) => ({ mode: "hosted", user: USER, projects: { P1: permissions }, permissions: [] });

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const V = (over: Json = {}) => ({ requests: 12000, errorRate: 0.0123, avgMs: 210, p95Ms: 432, p99Ms: 890, requestsPerSecond: 199.9, ...over });
const ROW = (n: number, over: Json = {}) => ({
  runId: "R" + n, createdAt: `2026-11-${10 + n}T09:00:00Z`, environmentName: "Staging", values: V(), breached: 1, thresholdCount: 3, previous: null, drops: [], ...over,
});
const THRESHOLDS = [{ name: "p95 under 500 ms", ok: true }, { name: "errors under 1%", ok: false }];
const PANEL = (rows = [ROW(1)], over: Json = {}) => ({ scenarios: [{ name: "checkout", occurrence: 1, thresholds: THRESHOLDS, rows, ...over }] });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stub(options: { me?: unknown; load?: (call: number) => Response | Promise<Response>; imported?: () => Response | Promise<Response> } = {}) {
  let loads = 0;
  const posts: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      if (path === "/me") return reply(options.me ?? LOCAL_ME);
      if (path === "/runs/R1/load" && init?.method === "POST") {
        posts.push(init.body);
        return options.imported ? options.imported() : reply(PANEL(), 201);
      }
      if (/^\/runs\/R\d\/load$/.test(path)) return options.load ? options.load(++loads) : reply({ scenarios: [] });
      return reply({});
    }),
  );
  return { posts, loads: () => loads };
}
const renderPanel = (status = "passed", onImported = vi.fn()) => {
  render(
    <MeProvider>
      <LoadPanel runId="R1" projectId="P1" status={status} onImported={onImported} />
    </MeProvider>,
  );
  return onImported;
};
const fileInput = () => screen.getByLabelText("Load summary file") as HTMLInputElement;
const pick = (file: File) => fireEvent.change(fileInput(), { target: { files: [file] } });
const file = (text = "{}") => new File([text], "load.json", { type: "application/json" });

describe("Run page: Load test panel", () => {
  it("shows the loading text, then the empty text without values (34)", async () => {
    stub();
    renderPanel();
    expect(screen.getByText("Loading load summary")).toBeTruthy();
    expect(await screen.findByText("No load summary was imported for this run")).toBeTruthy();
    expect(screen.queryByRole("grid")).toBeNull();
  });

  it("shows an error with Retry, and Retry reads again (37)", async () => {
    const { loads } = stub({ load: (call) => (call === 1 ? reply({ error: "not-found" }, 404) : reply(PANEL())) });
    renderPanel();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).not.toContain("not-found");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("grid", { name: "checkout" })).toBeTruthy();
    expect(loads()).toBe(2);
  });

  it("a table per scenario with the date as row header, every column, dashes for null and text for drops (30, 32, 36)", async () => {
    const previous = V({ p95Ms: 300, errorRate: 0.01, requestsPerSecond: 300 });
    const newest = ROW(2, { values: V({ avgMs: null, p99Ms: null }), previous, drops: [
      { metric: "p95Ms", previous: 300, current: 432, change: 44 },
      { metric: "errorRate", previous: 0.01, current: 0.025, change: 0.015 },
      { metric: "requestsPerSecond", previous: 300, current: 199.9, change: 33 },
    ] });
    stub({ load: () => reply(PANEL([newest, ROW(1, { environmentName: null, thresholdCount: 0, breached: 0 })])) });
    renderPanel();
    const table = await screen.findByRole("grid", { name: "checkout" });
    await waitFor(() => expect(within(table).getAllByRole("row").length).toBe(3));
    expect(within(table).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual([
      "Date", "Environment", "Requests", "Error rate", "Avg (ms)", "p95 (ms)", "p99 (ms)", "Requests per second", "Thresholds", "Previous in this environment", "Drop",
    ]);
    const [first, second] = within(table).getAllByRole("row").slice(1) as [HTMLElement, HTMLElement];
    expect(within(first).getAllByRole("rowheader")).toHaveLength(1);
    const cells = within(first).getAllByRole("gridcell").map((cell) => cell.textContent);
    expect(cells[0]).toBe("Staging");
    expect(cells[2]).toBe("1.23%");
    expect(cells[3]).toBe("—"); // avg is null: a dash, never 0
    expect(cells[7]).toBe("1 of 3 breached");
    expect(cells[8]).toBe("p95 300 ms · error rate 1.00% · requests per second 300");
    expect(cells[9]).toBe("Drop: p95 +44%, error rate up from 1.00% to 2.50%, requests per second −33%");
    const old = within(second).getAllByRole("gridcell").map((cell) => cell.textContent);
    expect(old[0]).toBe("—"); // no environment
    expect(old[7]).toBe("No thresholds");
    expect(old[8]).toBe("—"); // no previous
    expect(old[9]).toBe("—"); // no drop, no text
  });

  it("names a repeated scenario with its occurrence, lists this run's thresholds as text, and says p95 in ms when change is null (32, 36)", async () => {
    const row = ROW(1, { drops: [{ metric: "p95Ms", previous: 0, current: 80, change: null }] });
    stub({ load: () => reply(PANEL([row], { occurrence: 2 })) });
    renderPanel();
    expect(await screen.findByRole("grid", { name: "checkout (2)" })).toBeTruthy();
    expect(await screen.findByText("Drop: p95 +80 ms")).toBeTruthy();
    const list = screen.getByRole("list", { name: "Thresholds of checkout (2)" });
    expect(within(list).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["OKp95 under 500 ms", "Breachederrors under 1%"]);
  });

  it("draws a p95 sparkline with a label only from two values; nulls are skipped (36)", async () => {
    const rows = [ROW(3, { values: V({ p95Ms: 432 }) }), ROW(2, { values: V({ p95Ms: null }) }), ROW(1, { values: V({ p95Ms: 398 }) })];
    stub({ load: () => reply(PANEL(rows)) });
    renderPanel();
    expect(await screen.findByRole("img", { name: "p95 over 2 runs: first 398 ms, last 432 ms, lowest 398 ms, highest 432 ms" })).toBeTruthy();
    cleanup();
    stub({ load: () => reply(PANEL([ROW(1)])) });
    renderPanel();
    await screen.findByRole("grid", { name: "checkout" });
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("imports a file: sends it once, disables the button while pending, shows the body and reads the gate again (39)", async () => {
    let finish: (response: Response) => void = () => {};
    const { posts } = stub({ imported: () => new Promise<Response>((resolve) => (finish = resolve)) });
    const onImported = renderPanel();
    await screen.findByText("No load summary was imported for this run");
    pick(file());
    const busy = await screen.findByRole("button", { name: "Importing…" });
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(busy);
    expect(posts).toHaveLength(1);
    finish(reply(PANEL(), 201));
    expect(await screen.findByRole("grid", { name: "checkout" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Load summary imported");
    expect(onImported).toHaveBeenCalledTimes(1);
    expect((screen.getByRole("button", { name: "Import load summary" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it.each([
    ["run-not-finished", 409, "Run not finished"],
    ["already-imported", 409, "Already imported"],
    ["summary-invalid", 400, "Not a valid load summary"],
    ["binary-required", 415, "Not a valid load summary"],
    ["body-too-large", 413, "The file is larger than 1 MB"],
  ])("maps %s to its own text, and does not read the gate again (39)", async (code, status, text) => {
    stub({ imported: () => reply({ error: code }, status) });
    const onImported = renderPanel();
    await screen.findByText("No load summary was imported for this run");
    pick(file());
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe(text));
    expect(onImported).not.toHaveBeenCalled();
  });

  it("disables the file input while pending and puts focus back on the button afterwards", async () => {
    let finish: (response: Response) => void = () => {};
    stub({ imported: () => new Promise<Response>((resolve) => (finish = resolve)) });
    renderPanel();
    await screen.findByText("No load summary was imported for this run");
    pick(file());
    await screen.findByRole("button", { name: "Importing…" });
    expect(fileInput().disabled).toBe(true);
    finish(reply({ error: "already-imported" }, 409));
    const button = await screen.findByRole("button", { name: "Import load summary" });
    await waitFor(() => expect(document.activeElement).toBe(button));
    expect(fileInput().disabled).toBe(false);
  });

  it("does not show run A's import on run B", async () => {
    stub({ imported: () => reply(PANEL(), 201) });
    const view = (runId: string) => (
      <MeProvider>
        <LoadPanel key={runId} runId={runId} projectId="P1" status="passed" onImported={() => {}} />
      </MeProvider>
    );
    const { rerender } = render(view("R1"));
    await screen.findByText("No load summary was imported for this run");
    pick(file());
    expect(await screen.findByRole("grid", { name: "checkout" })).toBeTruthy();
    // The run page mounts the panel with key={runId}; B has no summary and none of A's message.
    rerender(view("R2"));
    expect(await screen.findByText("No load summary was imported for this run")).toBeTruthy();
    expect(screen.queryByRole("grid")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("refuses a file over 1 MB in the client and does not send it (39)", async () => {
    const { posts } = stub();
    renderPanel();
    await screen.findByText("No load summary was imported for this run");
    pick(new File([new Uint8Array(1024 * 1024 + 1)], "big.json", { type: "application/json" }));
    expect(screen.getByRole("status").textContent).toBe("The file is larger than 1 MB");
    expect(posts).toHaveLength(0);
  });

  it.each(["cancelled", "error"])("hides the import for a %s run, and for a hosted member without runs.start", async (status) => {
    stub();
    renderPanel(status);
    await screen.findByText("No load summary was imported for this run");
    expect(screen.queryByRole("button", { name: "Import load summary" })).toBeNull();
    cleanup();
    stub({ me: hostedMe(["view"]) });
    renderPanel("passed");
    await screen.findByText("No load summary was imported for this run");
    expect(screen.queryByRole("button", { name: "Import load summary" })).toBeNull();
    cleanup();
    stub({ me: hostedMe(["view", "runs.start"]) });
    renderPanel("failed");
    expect(await screen.findByRole("button", { name: "Import load summary" })).toBeTruthy();
  });
});

describe("Gate labels for load thresholds (29)", () => {
  it("shows the number or 'No thresholds', and names the rule when on", () => {
    expect(actualText({ rule: "loadThresholds", limit: 0, actual: 3, met: false })).toBe("3");
    expect(actualText({ rule: "loadThresholds", limit: 0, actual: null, met: false })).toBe("No thresholds");
    expect(budgetLines({ maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false, loadThresholds: true })).toEqual(["Load thresholds met"]);
    expect(budgetLines({ maxFailed: 0, minPassRate: null, maxFlaky: null, requireEnvironment: false })).toEqual([]);
  });
});
