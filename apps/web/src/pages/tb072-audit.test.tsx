import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { ManualPage } from "./manual";
import { SettingsPage } from "./settings";

// TB-072 web: the Audit log table (Who column, filters, downloads, paging) and the item history of the manual runner.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const ADMIN = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: true, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const EXTERNAL = { ...ADMIN, id: "u9", username: "client", name: "Client", kind: "external", admin: false };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type Actor = { kind: string; id: string | null; name: string } | null;
const entry = (id: number, action: string, actor: Actor, over: Record<string, unknown> = {}) => ({ id, at: "2026-11-09T09:00:00Z", action, target: "t" + id, detail: {}, projectId: null, actor, ...over });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
  localStorage.clear();
});

// jsdom has no scrollIntoView; the case list calls it when the current case changes.
Element.prototype.scrollIntoView = () => {};

describe("Settings: Audit log", () => {
  function stub(audit: (query: URLSearchParams) => unknown, hosted = true) {
    const queries: URLSearchParams[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const parsed = new URL(url, "http://localhost");
        const path = parsed.pathname.replace("/api/v1", "");
        if (path === "/me") return reply(hosted ? { mode: "hosted", user: ADMIN, projects: { [P]: [] }, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
        if (path === "/projects") return reply([PROJECT]);
        if (path === "/health") return reply({ version: "1", dataDir: "/d", vault: "keyring" });
        if (path === "/audit") {
          queries.push(parsed.searchParams);
          return reply(audit(parsed.searchParams));
        }
        return reply(path === "/roles" ? { permissions: [], roles: [] } : path === "/tester" ? { name: null } : []);
      }),
    );
    return queries;
  }
  const mount = () =>
    render(
      <MeProvider>
        <ProjectProvider>
          <SettingsPage />
        </ProjectProvider>
      </MeProvider>,
    );
  const table = async () => within(await screen.findByRole("grid", { name: "Audit log" }));

  it("AC6, AC9: the Who column names the account, local, sign-in, the CI token, the command line, the system, or not recorded", async () => {
    stub(() => [
      entry(7, "case.update", { kind: "account", id: "u1", name: "carol" }),
      entry(6, "case.update", { kind: "local", id: null, name: "Lee Tester" }),
      entry(5, "project.update", { kind: "local", id: null, name: "" }),
      entry(4, "user.sign-in", { kind: "anonymous", id: null, name: "" }),
      entry(3, "run.ingest", { kind: "token", id: "t1", name: "Nightly" }),
      entry(2, "secret.create", { kind: "cli", id: null, name: "" }),
      entry(1, "run.start", { kind: "system", id: null, name: "" }),
      entry(0, "project.create", null, { detail: { name: "Old row" } }),
    ]);
    mount();
    const rows = (await table()).getAllByRole("row").slice(1);
    const who = rows.map((row) => within(row).getAllByRole("rowheader").concat(within(row).getAllByRole("gridcell"))[1]?.textContent);
    expect(who).toEqual(["carol", "Lee Tester", "local", "sign-in", "CI token Nightly", "command line", "system", "not recorded"]);
    // The row from before the actor was recorded keeps its other values.
    expect(within(rows[7]!).getByText("project.create")).toBeTruthy();
    expect(within(rows[7]!).getByText(/name: Old row/)).toBeTruthy();
  });

  it("AC9: the filters go to the server as project, action prefix, who and a day range (to is the day after, exclusive); Clear filters resets them", async () => {
    const queries = stub(() => [entry(1, "case.update", { kind: "account", id: "u1", name: "carol" })]);
    mount();
    await table();
    expect(queries[0]!.get("limit")).toBe("200");
    expect([...queries[0]!.keys()].filter((key) => ["projectId", "action", "actor", "from", "to"].includes(key))).toEqual([]);

    await userEvent.type(screen.getByRole("textbox", { name: "Action starts with" }), "case.");
    await userEvent.type(screen.getByRole("textbox", { name: "Who" }), "carol");
    await userEvent.click(screen.getByRole("button", { name: /Project$/ }));
    await userEvent.click(await screen.findByRole("option", { name: "Shop" }));
    await userEvent.type(screen.getByLabelText("From"), "2026-11-01");
    await userEvent.type(screen.getByLabelText("To"), "2026-11-03");
    await userEvent.click(screen.getByRole("button", { name: "Apply filters" }));
    await waitFor(() => expect(queries.at(-1)!.get("action")).toBe("case."));
    const sent = queries.at(-1)!;
    expect([sent.get("projectId"), sent.get("actor")]).toEqual([P, "carol"]);
    expect(sent.get("from")).toBe(new Date("2026-11-01T00:00:00").toISOString());
    expect(sent.get("to")).toBe(new Date("2026-11-04T00:00:00").toISOString());

    await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(queries.at(-1)!.has("action")).toBe(false));
    expect([...queries.at(-1)!.keys()].filter((key) => ["projectId", "actor", "from", "to"].includes(key))).toEqual([]);
  });

  it("AC9: the two download links carry the same filters in their address and no paging", async () => {
    stub(() => [entry(1, "case.update", { kind: "account", id: "u1", name: "carol" })]);
    mount();
    await table();
    await userEvent.type(screen.getByRole("textbox", { name: "Action starts with" }), "run.");
    await userEvent.click(screen.getByRole("button", { name: "Apply filters" }));
    await waitFor(() => expect(screen.getByRole("link", { name: "Download CSV" }).getAttribute("href")).toContain("action=run."));
    const csv = new URL(screen.getByRole("link", { name: "Download CSV" }).getAttribute("href")!, "http://localhost");
    const jsonl = new URL(screen.getByRole("link", { name: "Download JSON Lines" }).getAttribute("href")!, "http://localhost");
    expect(csv.pathname).toBe("/api/v1/audit");
    expect([csv.searchParams.get("format"), csv.searchParams.get("action"), jsonl.searchParams.get("format"), jsonl.searchParams.get("action")]).toEqual(["csv", "run.", "jsonl", "run."]);
    for (const url of [csv, jsonl]) expect([url.searchParams.has("limit"), url.searchParams.has("before")]).toEqual([false, false]);
  });

  it("AC9: an action that the server would refuse is not sent; the field says what to use", async () => {
    const queries = stub(() => []);
    mount();
    await screen.findByText("Nothing yet.");
    const before = queries.length;
    await userEvent.type(screen.getByRole("textbox", { name: "Action starts with" }), "case 1");
    expect(await screen.findByText("Use lowercase letters, dots and dashes.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Apply filters" }));
    expect(queries).toHaveLength(before);
  });

  it("AC9: Show older entries pages with before=<last id>; the button goes when a page is short", async () => {
    const full = Array.from({ length: 200 }, (_, n) => entry(1000 - n, "case.update", { kind: "account", id: "u1", name: "carol" }));
    const queries = stub((query) => (query.has("before") ? [entry(800, "case.delete", { kind: "account", id: "u1", name: "dave" })] : full));
    mount();
    await table();
    await userEvent.click(await screen.findByRole("button", { name: "Show older entries" }));
    await waitFor(() => expect(queries.some((query) => query.get("before") === "801")).toBe(true));
    expect(await screen.findByText("case.delete")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show older entries" })).toBeNull();
  });

  it("AC9: the Who field says what it takes, the page says what a download holds, and loading older entries is announced", async () => {
    const full = Array.from({ length: 200 }, (_, n) => entry(1000 - n, "case.update", { kind: "account", id: "u1", name: "carol" }));
    stub((query) => (query.has("before") ? [entry(800, "case.delete", { kind: "account", id: "u1", name: "dave" }), entry(799, "case.delete", { kind: "account", id: "u1", name: "dave" })] : full));
    mount();
    await table();
    expect(screen.getByText("Account, tester or token name")).toBeTruthy();
    expect(screen.getByText(/Downloads hold at most the 10,000 newest matching entries/)).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Who" }) as HTMLInputElement).placeholder).not.toMatch(/ike/i);
    await userEvent.click(await screen.findByRole("button", { name: "Show older entries" }));
    expect(await screen.findByText("2 more entries loaded")).toBeTruthy();
  });

  it("AC9: empty states: 'Nothing yet.' without filters, 'No entries match these filters.' with them", async () => {
    stub(() => []);
    mount();
    expect(await screen.findByText("Nothing yet.")).toBeTruthy();
    await userEvent.type(screen.getByRole("textbox", { name: "Who" }), "nobody");
    await userEvent.click(screen.getByRole("button", { name: "Apply filters" }));
    expect(await screen.findByText("No entries match these filters.")).toBeTruthy();
  });
});

describe("Manual runner: item history", () => {
  const item = (caseId: string, key: string, over: Record<string, unknown> = {}) => ({
    caseId, seq: 1, caseVersion: 1, status: "untested", note: "", defectKey: null, executedAt: null, executedBy: null, executedByName: null, revision: 0, stepResults: [],
    case: { key, title: "Title " + key, folder: "", priority: "p2", preconditions: [], objective: "", testData: [], postconditions: [], steps: [{ number: 1, action: "Open", expected: "Opens", data: "" }] },
    ...over,
  });
  const CYCLE = { id: "C1", projectId: P, planId: null, name: "Smoke", environmentId: null, tester: "lee", status: "open", createdAt: "2026-10-01T09:00:00Z", trackerConfigured: true };
  const counts = { untested: 1, passed: 1, failed: 0, blocked: 0, skipped: 0 };

  function stubCycle(me: unknown, history: unknown[]) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
        if (path === "/me") return reply(me);
        if (path === "/projects") return reply([PROJECT]);
        if (path === "/projects/" + P) return reply(PROJECT);
        if (path === "/live") return reply({ active: null, queued: [] });
        if (path === "/cycles/C1") return reply({ ...CYCLE, counts, items: [item("c1", "TC-1", { status: "failed", revision: 2 }), item("c2", "TC-2")] });
        if (path === "/cycles/C1/items/c1") return reply({ ...item("c1", "TC-1", { status: "failed", revision: 2 }), history });
        return reply([]);
      }),
    );
  }
  function AfterMe({ children }: { children: ReactNode }) {
    return useMe().me ? <>{children}</> : null;
  }
  const open = async () => {
    render(
      <MeProvider>
        <AfterMe>
          <ProjectProvider>
            <ManualPage cycleId="C1" />
          </ProjectProvider>
        </AfterMe>
      </MeProvider>,
    );
    await screen.findByRole("region", { name: "Case TC-2" });
    await userEvent.click(within(screen.getByRole("list", { name: "Cases in this cycle" })).getByRole("button", { name: /TC-1/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Show history" }));
    return within(await screen.findByRole("list", { name: "History of TC-1" })).getAllByRole("listitem");
  };

  it("AC11: each history row shows its status, who, when, the defect key and the note; a row from before the change shows only status, who and when", async () => {
    stubCycle({ mode: "local", user: null, projects: null, permissions: [] }, [
      { status: "failed", executedBy: "lee", executedByName: "Lee", at: "2026-11-09T10:00:00Z", note: "seen broken\nsecond line", defectKey: "BUG-72", revision: 2, stepResults: [{ status: "failed", actual: "500" }] },
      { status: "passed", executedBy: "lee", executedByName: "Lee", at: "2026-11-09T09:00:00Z", note: null, defectKey: null, revision: null, stepResults: null },
    ]);
    const rows = await open();
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toMatch(/fail.*Lee/);
    expect(within(rows[0]!).getByText("Defect BUG-72")).toBeTruthy();
    expect(within(rows[0]!).getByText(/seen broken/)).toBeTruthy();
    expect(rows[1]!.textContent).toMatch(/pass.*Lee/);
    expect(rows[1]!.textContent).not.toMatch(/Defect|null/);
  });

  it("AC11: an external account sees status, when, defect key and note, and no executor name", async () => {
    stubCycle({ mode: "hosted", user: EXTERNAL, projects: { [P]: [] }, permissions: [] }, [
      { status: "failed", executedBy: null, executedByName: null, at: "2026-11-09T10:00:00Z", note: "seen broken", defectKey: "BUG-72", revision: 2, stepResults: null },
    ]);
    const rows = await open();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toMatch(/fail/);
    expect(within(rows[0]!).getByText("Defect BUG-72")).toBeTruthy();
    expect(within(rows[0]!).getByText("seen broken")).toBeTruthy();
    expect(rows[0]!.textContent).not.toMatch(/Lee|lee|carol/);
  });
});
