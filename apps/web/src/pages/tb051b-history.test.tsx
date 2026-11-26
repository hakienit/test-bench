import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { ApiError } from "../api";
import type { CycleItem as LoadedItem, ItemResult } from "../api-testing";
import { conflictMessage, ManualPage, mergeSaved, saveFailure } from "./manual";

// TB-051b web: who and when on the case, history, the revision sent with each save, 409 keeps the marks.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const item = (caseId: string, key: string, over: Record<string, unknown> = {}) => ({
  caseId, seq: 1, caseVersion: 1, status: "untested", note: "", defectKey: null, executedAt: null, executedBy: null, executedByName: null, revision: 0, stepResults: [],
  case: { key, title: "Title " + key, folder: "", priority: "p2", preconditions: [], objective: "", testData: [], postconditions: [], steps: [{ number: 1, action: "Open", expected: "Opens", data: "" }] },
  ...over,
});
const counts = (untested: number, passed = 0) => ({ untested, passed, failed: 0, blocked: 0, skipped: 0 });
const CYCLE = { id: "C1", projectId: P, planId: null, name: "Smoke", environmentId: null, tester: "lee", status: "open", createdAt: "2026-10-01T09:00:00Z", trackerConfigured: true };

type Handler = (path: string, method: string, body: any) => Response | undefined | Promise<Response | undefined>;
function stub(handler: Handler) {
  const calls: string[] = [];
  const bodies: any[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push(method + " " + path);
      if (method === "POST") bodies.push(body);
      const routed = await handler(path, method, body);
      if (routed) return routed;
      if (path === "/me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/projects/" + P) return reply(200, PROJECT);
      if (path === "/live") return reply(200, { active: null, queued: [] });
      return reply(200, []);
    }),
  );
  return { calls, bodies };
}

function AfterMe({ children }: { children: ReactNode }) {
  return useMe().me ? <>{children}</> : null;
}
const mount = () =>
  render(
    <MeProvider>
      <AfterMe>
        <ProjectProvider>
          <ManualPage cycleId="C1" />
        </ProjectProvider>
      </AfterMe>
    </MeProvider>,
  );

// jsdom has no scrollIntoView; the case list calls it when the current case changes.
Element.prototype.scrollIntoView = () => {};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
  localStorage.clear();
});

const row = (key: string) => within(screen.getByRole("list", { name: "Cases in this cycle" })).getByRole("button", { name: new RegExp(key) });
const saved = (caseId: string, revision: number, over: Record<string, unknown> = {}) => ({
  caseId, status: "passed", note: "", defectKey: null, executedAt: "2026-11-09T10:00:00Z", executedBy: "lee", executedByName: "Lee", revision,
  stepResults: [{ status: "passed", actual: "" }], history: [], ...over,
});

describe("manual runner: who, when, history", () => {
  it("shows who executed the case (local, a null name says it is not set; TB-067 75), lists the history newest first and sends the revision with a save", async () => {
    const { bodies, calls } = stub((path, method) => {
      if (path === "/cycles/C1" && method === "GET")
        return reply(200, { ...CYCLE, counts: counts(1, 1), items: [item("c1", "TC-1", { status: "passed", executedAt: "2026-11-09T09:00:00Z", revision: 2, stepResults: [{ status: "passed", actual: "" }] }), item("c2", "TC-2", { revision: 4 })] });
      if (path === "/cycles/C1/items/c1")
        return reply(200, { ...item("c1", "TC-1", { status: "passed", revision: 2 }), history: [{ status: "passed", executedBy: null, executedByName: null, at: "2026-11-09T09:00:00Z" }, { status: "failed", executedBy: "lee", executedByName: "Lee", at: "2026-11-09T08:00:00Z" }] });
      if (path === "/cycles/C1/results" && method === "POST") return reply(200, { ...CYCLE, counts: counts(0, 2), saved: [saved("c2", 5)] });
      return undefined;
    });
    mount();
    // Opens on the first untested case, TC-2; go back to TC-1, which Lee's colleague without a name saved.
    await screen.findByRole("region", { name: "Case TC-2" });
    expect(screen.queryByText(/Executed by/)).toBeNull();
    await userEvent.click(row("TC-1"));
    expect(await screen.findByText(/^Executed by: your name is not set[.]/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Show history" }));
    const list = await screen.findByRole("list", { name: "History of TC-1" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toMatch(/pass.*—/);
    expect(rows[1]!.textContent).toMatch(/fail.*Lee/);

    // Save TC-2 with P: the revision of the loaded item goes along and the list is not reloaded.
    await userEvent.click(row("TC-2"));
    await userEvent.keyboard("p");
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0].results[0]).toMatchObject({ caseId: "c2", status: "passed", revision: 4 });
    expect(await screen.findByText("2 / 2 done")).toBeTruthy();
    expect(calls.filter((call) => call === "GET /cycles/C1")).toHaveLength(1);
  });

  it("on 409 keeps the marks, says so, and Reload brings the other result while the draft stays", async () => {
    let revision = 1;
    const { bodies, calls } = stub((path, method) => {
      if (path === "/cycles/C1" && method === "GET")
        return reply(200, { ...CYCLE, counts: counts(1), items: [item("c1", "TC-1", revision === 1 ? { revision } : { revision, status: "failed", executedAt: "2026-11-09T09:00:00Z", stepResults: [{ status: "failed", actual: "" }] })] });
      if (path.startsWith("/cycles/C1/items/")) return reply(200, { ...item("c1", "TC-1", { status: "failed", revision: 5, executedAt: "2026-11-09T09:00:00Z", executedByName: "Lee" }), history: [] });
      if (path === "/cycles/C1/results" && method === "POST") return bodies.length === 1 ? reply(409, { error: "conflict" }) : reply(200, { ...CYCLE, counts: counts(0, 1), saved: [saved("c1", revision + 1)] });
      return undefined;
    });
    mount();
    await screen.findByRole("region", { name: "Case TC-1" });
    await userEvent.keyboard("p");
    expect(await screen.findByText(/^Saved by Lee at .*\. Your marks are kept; save again to replace them\.$/)).toBeTruthy();
    expect(bodies[0].results[0].revision).toBe(1);
    // The marks are still there: the row says unsaved and the status badge reads pass.
    expect(screen.getAllByText("unsaved").length).toBeGreaterThan(0);

    revision = 5;
    await userEvent.click(screen.getByRole("button", { name: "Reload case" }));
    await waitFor(() => expect(screen.queryByText(/Saved by Lee/)).toBeNull());
    expect(calls.filter((call) => call === "GET /cycles/C1")).toHaveLength(2);
    expect(screen.getByText(/^Executed by: your name is not set[.]/)).toBeTruthy();
    expect(screen.getAllByText("unsaved").length).toBeGreaterThan(0);

    // Saving again replaces the other result and sends the fresh revision.
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1].results[0].revision).toBe(5);
  });

  it("keeps a 409 message for the case it belongs to when the tester moved on before the answer came", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    stub(async (path, method) => {
      if (path === "/cycles/C1" && method === "GET") return reply(200, { ...CYCLE, counts: counts(2), items: [item("c1", "TC-1"), item("c2", "TC-2")] });
      if (path === "/cycles/C1/items/c1") {
        await gate;
        return reply(200, { ...item("c1", "TC-1", { status: "failed", revision: 5, executedAt: "2026-11-09T09:00:00Z", executedByName: "Lee" }), history: [] });
      }
      if (path === "/cycles/C1/results" && method === "POST") return reply(409, { error: "conflict" });
      return undefined;
    });
    mount();
    await screen.findByRole("region", { name: "Case TC-1" });
    await userEvent.keyboard("p");
    await userEvent.click(row("TC-2"));
    release();
    await screen.findByRole("region", { name: "Case TC-2" });
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    await userEvent.click(row("TC-1"));
    expect(await screen.findByText(/^Saved by Lee at /)).toBeTruthy();
  });

  it("says nothing was saved when Mark remaining cases meets a 409", async () => {
    stub((path, method) => {
      if (path === "/cycles/C1" && method === "GET") return reply(200, { ...CYCLE, counts: counts(2), items: [item("c1", "TC-1"), item("c2", "TC-2")] });
      if (path === "/cycles/C1/results" && method === "POST") return reply(409, { error: "conflict" });
      return undefined;
    });
    mount();
    await screen.findByRole("region", { name: "Case TC-1" });
    await userEvent.click(screen.getByRole("button", { name: /Mark remaining cases/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /as pass/ }));
    expect(await screen.findByText("Another tester saved one of these cases. Reload and try again; nothing was saved.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reload case" })).toBeTruthy();
  });

  it("shows a refused new Defect key next to the Defect box and keeps the case open", async () => {
    stub((path, method) => {
      if (path === "/cycles/C1" && method === "GET") return reply(200, { ...CYCLE, counts: counts(1), items: [item("c1", "TC-1")] });
      if (path === "/cycles/C1/results" && method === "POST") return reply(403, { error: "forbidden" });
      return undefined;
    });
    mount();
    await screen.findByRole("region", { name: "Case TC-1" });
    await userEvent.type(screen.getByRole("textbox", { name: "Defect" }), "AB-9");
    await userEvent.click(screen.getByRole("button", { name: /Save & next/ }));
    expect(await screen.findByText("Linking a new defect needs the link-defects permission.")).toBeTruthy();
    expect(screen.queryByText(/Not saved/)).toBeNull();
  });
});

// Unit checks of the pure helpers (the logic test file next to it is not in the web suite's include).
const unit = (over: Partial<LoadedItem> = {}): LoadedItem => ({ ...(item("c1", "TC-1") as unknown as LoadedItem), ...over });
const results = (...statuses: string[]) => statuses.map((status) => ({ status: status as never, actual: "" }));

describe("mergeSaved", () => {
  it("lays the saved result over its item (executor, revision, steps) and leaves the others alone", () => {
    const other = unit({ caseId: "c2" });
    const saved: ItemResult = { caseId: "c1", status: "failed", note: "n", defectKey: "AB-1", executedAt: "2026-11-09T10:00:00Z", executedBy: "lee", executedByName: "Lee", revision: 3, stepResults: results("failed"), history: [] };
    const [first, second] = mergeSaved([unit(), other], [saved]);
    expect(first).toMatchObject({ status: "failed", executedByName: "Lee", revision: 3, defectKey: "AB-1" });
    expect(first).not.toHaveProperty("history");
    expect(second).toBe(other);
  });
});

describe("saveFailure", () => {
  it("reads 409 conflict as a conflict to reload, a changed Defect key refused with 403 or too long as a Defect error, the rest as plain", () => {
    expect(saveFailure(new ApiError(409, "conflict"), unit(), "")).toEqual({ kind: "conflict", message: expect.stringContaining("Someone saved this case meanwhile") });
    expect(saveFailure(new ApiError(403, "forbidden"), unit(), "AB-1")).toEqual({ kind: "defect", message: "Linking a new defect needs the link-defects permission." });
    expect(saveFailure(new ApiError(403, "forbidden"), unit({ defectKey: "AB-1" }), "AB-1").kind).toBe("other");
    expect(saveFailure(new ApiError(400, "too-long", "defectKey"), unit(), "x").kind).toBe("defect");
    expect(saveFailure(new ApiError(400, "invalid", "status"), unit(), "").kind).toBe("other");
  });
});

describe("conflictMessage", () => {
  it("names the account that saved first (display name, then username, then someone) and when", () => {
    const at = "2026-11-09T09:00:00Z";
    expect(conflictMessage(unit({ executedByName: "Lee", executedBy: "lee", executedAt: at }))).toMatch(/^Saved by Lee at .+\. Your marks are kept; save again to replace them\.$/);
    expect(conflictMessage(unit({ executedBy: "lee", executedAt: at }))).toMatch(/^Saved by lee at /);
    expect(conflictMessage(unit({ executedAt: at }))).toMatch(/^Saved by someone at /);
    expect(conflictMessage({ ...unit(), history: [{ status: "untested", executedBy: null, executedByName: null, at }] })).toMatch(/^Saved by someone at /);
    expect(conflictMessage(unit())).toBe("Saved by someone. Your marks are kept; save again to replace them.");
  });
});
