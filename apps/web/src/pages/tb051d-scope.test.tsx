import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { ManualPage } from "./manual";
import { matchesAssignee, removalBlock } from "./cycle-scope";

// TB-051d web: include drafts, add cases, remove from the cycle, and the hosted-only assignee controls.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body?: unknown) =>
  body === undefined ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const LEE = { username: "lee", name: "Lee" };
const item = (caseId: string, key: string, over: Record<string, unknown> = {}) => ({
  caseId, seq: 1, caseVersion: 1, status: "untested", note: "", defectKey: null, executedAt: null, executedBy: null, executedByName: null, revision: 0, assignee: null, stepResults: [],
  case: { key, title: "Title " + key, folder: "", priority: "p2", preconditions: [], objective: "", testData: [], postconditions: [], steps: [{ number: 1, action: "Open", expected: "Opens", data: "" }] },
  ...over,
});
const CYCLE = { id: "C1", projectId: P, planId: null, name: "Smoke", environmentId: null, tester: "", status: "open", createdAt: "2026-10-01T09:00:00Z", trackerConfigured: true };
const cycleBody = (items: unknown[]) => ({ ...CYCLE, counts: { untested: items.length, passed: 0, failed: 0, blocked: 0, skipped: 0 }, items });
const testCase = (id: string, key: string, status = "ready") => ({ id, projectId: P, key, title: "Case " + key, folder: "", priority: "medium", tags: [], status });

const HOSTED = (permissions: string[], user = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false }) => ({
  mode: "hosted", user, projects: { [P]: permissions }, permissions: [],
});

interface Call {
  method: string;
  path: string;
  body: any;
}
function stub(options: { me?: unknown; items?: unknown[]; handler?: (call: Call) => Response | undefined } = {}) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const call = { method: init?.method ?? "GET", path: new URL(url, "http://localhost").pathname.replace("/api/v1", ""), body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(call);
      const routed = options.handler?.(call);
      if (routed) return routed;
      if (call.path === "/me") return reply(200, options.me ?? { mode: "local", user: null, projects: null, permissions: [] });
      if (call.path === "/projects") return reply(200, [PROJECT]);
      if (call.path === "/projects/" + P) return reply(200, PROJECT);
      if (call.path === "/cycles/C1" && call.method === "GET") return reply(200, cycleBody(options.items ?? []));
      if (call.path === "/cycles/C1/items/c1/artifacts") return reply(200, { items: [] });
      if (call.path === "/projects/" + P + "/members")
        return reply(200, [
          { userId: "u1", username: "lee", name: "Lee", kind: "internal", roleId: "r", roleName: "Tester" },
          { userId: "u2", username: "kim", name: "Kim", kind: "internal", roleId: "r", roleName: "Tester" },
          { userId: "u3", username: "ext", name: "Ext", kind: "external", roleId: "v", roleName: "Viewer" },
        ]);
      return reply(200, []);
    }),
  );
  return calls;
}

function AfterMe({ children }: { children: ReactNode }) {
  return useMe().me ? <>{children}</> : null;
}
const mount = (cycleId?: string) =>
  render(
    <MeProvider>
      <AfterMe>
        <ProjectProvider>
          <ManualPage cycleId={cycleId} />
        </ProjectProvider>
      </AfterMe>
    </MeProvider>,
  );

Element.prototype.scrollIntoView = () => {};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
  localStorage.clear();
});

const assignee = (name: string) => within(screen.getByRole("radiogroup", { name: "Assignee" })).getByRole("radio", { name });
// The Select button; its (?) help button carries the same words after "Help:".
const assignTo = () => screen.getAllByRole("button", { name: /Assign to/ }).find((button) => !/^Help/.test(button.getAttribute("aria-label") ?? ""))!;
const list = () => screen.getByRole("list", { name: "Cases in this cycle" });

describe("cycle scope helpers", () => {
  it("filters by assignee: mine, unassigned, all", () => {
    expect(matchesAssignee({ assignee: LEE }, "mine", "lee")).toBe(true);
    expect(matchesAssignee({ assignee: LEE }, "mine", "kim")).toBe(false);
    expect(matchesAssignee({ assignee: null }, "mine", "lee")).toBe(false);
    expect(matchesAssignee({ assignee: null }, "unassigned", "lee")).toBe(true);
    expect(matchesAssignee({ assignee: LEE }, "unassigned", "lee")).toBe(false);
    expect(matchesAssignee({ assignee: LEE }, "all", undefined)).toBe(true);
  });

  it("blocks removal once there is a result, history or evidence", () => {
    const clean = { status: "untested" as const, executedAt: null, revision: 0 };
    expect(removalBlock(clean, 0)).toBeNull();
    expect(removalBlock({ ...clean, status: "passed" }, 0)).toMatch(/cannot be removed/);
    expect(removalBlock({ ...clean, revision: 2 }, 0)).toMatch(/history/);
    expect(removalBlock(clean, 1)).toMatch(/evidence/);
  });
});

describe("New cycle: include drafts", () => {
  it("sends includeDrafts false by default and true once ticked", async () => {
    const calls = stub({ handler: (call) => (call.method === "POST" ? reply(201, { ...CYCLE, id: "C9" }) : undefined) });
    mount();
    for (const tick of [false, true]) {
      await userEvent.click((await screen.findAllByRole("button", { name: "New cycle" }))[0]!);
      await userEvent.type(await screen.findByRole("textbox", { name: "Name" }), "Sprint");
      if (tick) await userEvent.click(screen.getByRole("checkbox", { name: "Include drafts" }));
      await userEvent.click(screen.getByRole("button", { name: "Create cycle" }));
      await waitFor(() => expect(calls.filter((call) => call.method === "POST")).toHaveLength(tick ? 2 : 1));
      expect(calls.filter((call) => call.method === "POST").at(-1)!.body.includeDrafts).toBe(tick);
    }
  });
});

describe("Add cases", () => {
  it("lists only cases outside the cycle and not deprecated, adds the chosen ones and reports the counts", async () => {
    const calls = stub({
      items: [item("c1", "TC-1")],
      handler: (call) => {
        if (call.path === "/projects/" + P + "/cases") return reply(200, [testCase("c1", "TC-1"), testCase("c2", "TC-2"), testCase("c3", "TC-3", "draft"), testCase("c4", "TC-4", "deprecated")]);
        if (call.method === "POST" && call.path === "/cycles/C1/items") return reply(200, { added: 2, skipped: 0, cycle: CYCLE });
        return undefined;
      },
    });
    mount("C1");
    await userEvent.click(await screen.findByRole("button", { name: "Add cases" }));
    const options = await screen.findByRole("list", { name: "Cases to add" });
    expect(within(options).getAllByRole("checkbox").map((box) => box.closest("label")!.textContent)).toEqual([expect.stringContaining("TC-2"), expect.stringMatching(/TC-3.*draft/)]);
    await userEvent.click(screen.getByRole("checkbox", { name: /Select all shown/ }));
    await userEvent.click(screen.getByRole("button", { name: "Add 2 cases" }));
    expect(await screen.findByText("2 added, 0 already in the cycle.")).toBeTruthy();
    expect(calls.find((call) => call.method === "POST")!.body).toEqual({ caseIds: ["c2", "c3"] });
    // The cycle reloads behind the dialog.
    await waitFor(() => expect(calls.filter((call) => call.path === "/cycles/C1" && call.method === "GET")).toHaveLength(2));
  });

  it("narrows by search and shows the server's refusal in plain words", async () => {
    stub({
      items: [item("c1", "TC-1")],
      handler: (call) => {
        if (call.path === "/projects/" + P + "/cases") return reply(200, [testCase("c2", "LOGIN-01"), testCase("c3", "PAY-01")]);
        if (call.method === "POST" && call.path === "/cycles/C1/items") return reply(400, { error: "too-many", field: "caseIds" });
        return undefined;
      },
    });
    mount("C1");
    await userEvent.click(await screen.findByRole("button", { name: "Add cases" }));
    await screen.findByRole("list", { name: "Cases to add" });
    await userEvent.type(screen.getByRole("textbox", { name: "Search" }), "pay");
    expect(within(screen.getByRole("list", { name: "Cases to add" })).getAllByRole("checkbox")).toHaveLength(1);
    await userEvent.click(screen.getByRole("checkbox", { name: /PAY-01/ }));
    await userEvent.click(screen.getByRole("button", { name: "Add 1 case" }));
    expect((await screen.findByRole("alert")).textContent).toBe("A cycle holds at most 2,000 cases.");
  });
});

describe("Remove from cycle", () => {
  it("is disabled with a reason once the case has a result", async () => {
    stub({ items: [item("c1", "TC-1", { status: "passed", executedAt: "2026-11-09T09:00:00Z", revision: 1 })] });
    mount("C1");
    const button = await screen.findByRole("button", { name: "Remove from cycle" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Has a result, history or evidence, so it cannot be removed.")).toBeTruthy();
  });

  it("names the case, removes it and reloads; a 409 has-result is explained in the dialog", async () => {
    let refuse = true;
    const calls = stub({
      items: [item("c1", "TC-1"), item("c2", "TC-2")],
      handler: (call) => (call.method === "DELETE" ? (refuse ? reply(409, { error: "has-result" }) : reply(204)) : undefined),
    });
    mount("C1");
    await userEvent.click(await screen.findByRole("button", { name: "Remove from cycle" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Remove TC-1 from the cycle?")).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove from cycle" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe("This case already has a result, history or evidence in this cycle, so it cannot be removed.");
    refuse = false;
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove from cycle" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual(["/cycles/C1/items/c1", "/cycles/C1/items/c1"]);
    await waitFor(() => expect(calls.filter((call) => call.path === "/cycles/C1" && call.method === "GET")).toHaveLength(2));
  });
});

describe("assignee (hosted only)", () => {
  const items = [item("c1", "TC-1", { assignee: LEE }), item("c2", "TC-2", { assignee: { username: "kim", name: "Kim" } }), item("c3", "TC-3")];

  it("shows assignees, filters Mine and Unassigned, and assigns the ticked cases", async () => {
    const calls = stub({
      me: HOSTED(["manual.execute", "view"]),
      items,
      handler: (call) => (call.method === "PUT" ? reply(200, { assigned: 2, cycle: CYCLE }) : undefined),
    });
    mount("C1");
    await screen.findByRole("region", { name: "Case TC-1" });
    expect(within(list()).getByText("Kim")).toBeTruthy();

    await userEvent.click(assignee("Mine"));
    expect(within(list()).getAllByRole("listitem")).toHaveLength(1);
    await userEvent.click(assignee("Unassigned"));
    // The open case stays on screen so that the list does not jump under the tester.
    expect(within(list()).getAllByRole("listitem").map((entry) => entry.textContent)).toEqual([expect.stringContaining("TC-1"), expect.stringContaining("TC-3")]);
    await userEvent.click(assignee("All"));

    await userEvent.click(screen.getByRole("checkbox", { name: "Select TC-2" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Select TC-3" }));
    await userEvent.click(assignTo());
    await userEvent.click(await screen.findByRole("option", { name: /Kim \(kim\)/ }));
    await userEvent.click(screen.getByRole("button", { name: "Assign 2 selected" }));
    expect((await screen.findAllByText("2 assigned to Kim.")).length).toBeGreaterThan(0);
    expect(calls.find((call) => call.method === "PUT")).toMatchObject({ path: "/cycles/C1/assignee", body: { caseIds: ["c2", "c3"], assignee: "kim" } });
    // External accounts are not offered.
    await userEvent.click(assignTo());
    expect(screen.queryByRole("option", { name: /Ext/ })).toBeNull();
  });

  it("assigns the open case when nothing is ticked and clears with Unassigned", async () => {
    const calls = stub({ me: HOSTED(["manual.execute"]), items, handler: (call) => (call.method === "PUT" ? reply(200, { assigned: 1, cycle: CYCLE }) : undefined) });
    mount("C1");
    await screen.findByRole("region", { name: "Case TC-1" });
    await userEvent.click(assignTo());
    await userEvent.click(await screen.findByRole("option", { name: "Unassigned" }));
    await userEvent.click(screen.getByRole("button", { name: "Assign this case" }));
    await waitFor(() => expect(calls.some((call) => call.method === "PUT")).toBe(true));
    expect(calls.find((call) => call.method === "PUT")!.body).toEqual({ caseIds: ["c1"], assignee: null });
  });

  it("explains a refused assignee", async () => {
    stub({ me: HOSTED(["manual.execute"]), items, handler: (call) => (call.method === "PUT" ? reply(400, { error: "invalid-assignee", field: "assignee" }) : undefined) });
    mount("C1");
    await screen.findByRole("region", { name: "Case TC-1" });
    await userEvent.click(assignTo());
    await userEvent.click(await screen.findByRole("option", { name: /Kim/ }));
    await userEvent.click(screen.getByRole("button", { name: "Assign this case" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Choose an active team member who may run manual tests in this project.");
  });

  it("is absent locally", async () => {
    stub({ items });
    mount("C1");
    await screen.findByRole("region", { name: "Case TC-1" });
    expect(screen.queryByRole("radiogroup", { name: "Assignee" })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "Select TC-1" })).toBeNull();
    expect(screen.queryByText(/Assign to/)).toBeNull();
    expect(screen.getByRole("button", { name: "Add cases" })).toBeTruthy();
  });

  it("a Viewer sees the assignee names but no way to add, remove or assign", async () => {
    stub({ me: HOSTED(["view"]), items });
    mount("C1");
    await screen.findByRole("region", { name: "Case TC-1" });
    expect(within(list()).getByText("Kim")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add cases" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove from cycle" })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "Select TC-1" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Assign (this|[0-9])/ })).toBeNull();
  });
});
