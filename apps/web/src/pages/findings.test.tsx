import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Finding, FindingDetail } from "../api-findings";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { crumbs, navGroups } from "../shell/nav";
import { FindingsPage } from "./findings";
import { afterOverrideText } from "./run-gate";
import type { GateCheck } from "../api-testing";

// TB-081a, web: the register, the finding dialog with its three forms, the upload and the nav item (criteria 13, 16, 28-30, 32-38, 40, 42).

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const ACCOUNT = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const finding = (id: string, extra: Partial<Finding> = {}): Finding => ({
  id, projectId: P, tool: "Scanner", ruleId: "R1", title: "Title " + id, message: "Message " + id, path: "src/app.ts", line: 12, severity: "high", status: "open", expired: false,
  acceptedUntil: null, owner: null, due: null, requirementKeys: [], riskKeys: [], firstSeen: "2026-11-01T09:00:00Z", lastSeen: "2026-11-30T09:00:00Z", version: 1, ...extra,
});
const detail = (item: Finding, extra: Partial<FindingDetail> = {}): FindingDetail => ({ ...item, history: [], historyTotal: 0, ...extra });

/** Answers `route` first, then /me (local when `permissions` is undefined, else hosted with them), /projects and an empty register. Every call is recorded. */
function stub(route: (call: string, init?: RequestInit) => unknown = () => undefined, permissions?: string[]) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url, "http://localhost");
      const call = (init?.method ?? "GET") + " " + parsed.pathname.replace("/api/v1", "") + parsed.search;
      calls.push(call);
      if (call === "GET /me")
        return reply(200, permissions ? { mode: "hosted", user: ACCOUNT, projects: { [P]: permissions }, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
      if (call === "GET /projects") return reply(200, [PROJECT]);
      const routed = route(call, init);
      if (routed instanceof Response) return routed;
      if (routed !== undefined) return reply(200, routed);
      return reply(200, { total: 0, items: [], owners: [], requirements: [], risks: [] });
    }),
  );
  return calls;
}

function AfterMe({ children }: { children: ReactNode }) {
  return useMe().me ? <>{children}</> : null;
}
const register = (query = "") =>
  render(
    <MeProvider>
      <AfterMe>
        <ProjectProvider>
          <FindingsPage location={{ path: ["findings"], query: new URLSearchParams(query) }} />
        </ProjectProvider>
      </AfterMe>
    </MeProvider>,
  );
const page = (items: Finding[], total = items.length, owners: string[] = [], requirements: string[] = [], risks: string[] = []) => ({ total, items, owners, requirements, risks });
const listCalls = (calls: string[]) => calls.filter((call) => call.startsWith(`GET /projects/${P}/findings`));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
  localStorage.clear();
});

describe("register states", () => {
  it("30: the empty text is exact, with no filters", async () => {
    stub();
    register();
    expect(await screen.findByText("No findings yet. Upload a SARIF file or send one from CI.")).toBeTruthy();
  });

  it("30: filtered to none says no findings match and offers Clear filters", async () => {
    stub();
    register("severity=low");
    expect(await screen.findByText(/No findings match/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Clear filters" })).toBeTruthy();
  });

  it("30: a pending request shows a loading state", async () => {
    stub((call) => (call.startsWith(`GET /projects/${P}/findings`) ? new Promise(() => {}) : undefined));
    register();
    expect(await screen.findByText("Loading…")).toBeTruthy();
  });

  it("30: a failed load shows the error and Retry reads the list again", async () => {
    let fail = true;
    const calls = stub((call) => (call.startsWith(`GET /projects/${P}/findings`) && fail ? reply(500, { error: "request-failed" }) : undefined));
    register();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/The request failed/);
    fail = false;
    await userEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/No findings yet/)).toBeTruthy();
    expect(listCalls(calls)).toHaveLength(2);
  });

  it("40: a 403 reads in plain words", async () => {
    stub((call) => (call.startsWith(`GET /projects/${P}/findings`) ? reply(403, { error: "forbidden" }) : undefined), []);
    register();
    expect(await screen.findByText("Your role does not allow this.")).toBeTruthy();
  });
});

describe("register list", () => {
  it("29: filters go to the query string and an invalid address value is dropped", async () => {
    const calls = stub();
    register("status=open&severity=high&owner=Dana");
    await screen.findByText(/No findings match/);
    expect(Object.fromEntries(new URL(listCalls(calls)[0]!.split(" ")[1]!, "http://localhost").searchParams)).toEqual({ status: "open", severity: "high", owner: "Dana", limit: "50", offset: "0" });
    cleanup();
    const second = stub();
    register("status=done&severity=urgent");
    await screen.findByText(/No findings yet/);
    expect(Object.fromEntries(new URL(listCalls(second)[0]!.split(" ")[1]!, "http://localhost").searchParams)).toEqual({ limit: "50", offset: "0" });
  });

  it("29 (TB-081b): requirement and risk go to the query string, a value missing from the lists is still offered, and a value over 60 characters is dropped", async () => {
    const calls = stub((call) => (call.startsWith(`GET /projects/${P}/findings`) ? page([], 0, [], ["REQ-1"], ["R-9"]) : undefined));
    register("requirement=REQ-2&risk=R-9");
    await screen.findByText(/No findings match/);
    expect(Object.fromEntries(new URL(listCalls(calls)[0]!.split(" ")[1]!, "http://localhost").searchParams)).toEqual({ requirement: "REQ-2", risk: "R-9", limit: "50", offset: "0" });
    await userEvent.click(screen.getByRole("button", { name: /REQ-2/ }));
    const options = within(await screen.findByRole("listbox")).getAllByRole("option").map((option) => option.textContent);
    expect(options).toEqual(["All requirements", "REQ-1", "REQ-2"]);
    cleanup();
    const second = stub();
    register("requirement=" + "x".repeat(61));
    await screen.findByText(/No findings yet/);
    expect(Object.fromEntries(new URL(listCalls(second)[0]!.split(" ")[1]!, "http://localhost").searchParams)).toEqual({ limit: "50", offset: "0" });
  });

  it("29 (TB-081b): a requirement or risk in the address is trimmed and an empty one is dropped", async () => {
    const calls = stub();
    register("requirement=%20REQ-1%20&risk=%20%20");
    await screen.findByText(/No findings match/);
    expect(Object.fromEntries(new URL(listCalls(calls)[0]!.split(" ")[1]!, "http://localhost").searchParams)).toEqual({ requirement: "REQ-1", limit: "50", offset: "0" });
  });

  it("29 (TB-081b): choosing a requirement and a risk writes them to the address", async () => {
    stub((call) => (call.startsWith(`GET /projects/${P}/findings`) ? page([finding("a")], 1, [], ["REQ-1"], ["R-9"]) : undefined));
    register();
    await userEvent.click(await screen.findByRole("button", { name: /All requirements/ }));
    await userEvent.click(within(await screen.findByRole("listbox")).getByRole("option", { name: "REQ-1" }));
    expect(location.hash).toBe("#/findings?requirement=REQ-1");
  });

  it("29: choosing a status writes it to the address", async () => {
    stub();
    register();
    await userEvent.click(await screen.findByRole("button", { name: /All statuses/ }));
    await userEvent.click(within(await screen.findByRole("listbox")).getByRole("option", { name: "Fixed" }));
    expect(location.hash).toBe("#/findings?status=fixed");
  });

  it("42, 28: a named table with row headers, severity and status as text, a count and Load more", async () => {
    const first = Array.from({ length: 50 }, (_, index) => finding("f" + index, { severity: index === 0 ? "critical" : "high" }));
    const calls = stub((call) => {
      if (call.includes("offset=50")) return page([finding("f50")], 51);
      if (call.startsWith(`GET /projects/${P}/findings`)) return page(first, 51);
    });
    register();
    const table = await screen.findByRole("grid", { name: "Security findings" });
    expect(within(table).getAllByRole("rowheader")).toHaveLength(50);
    const row = within(table).getByRole("row", { name: /Title f0/ });
    expect(within(row).getByText("Critical")).toBeTruthy();
    expect(within(row).getByText("Open")).toBeTruthy();
    expect(screen.getByText("Showing 50 of 51")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Load more (1 left)" }));
    expect(await screen.findByText("Showing 51 of 51")).toBeTruthy();
    expect(listCalls(calls).at(-1)).toContain("offset=50");
    expect(screen.queryByRole("button", { name: /Load more/ })).toBeNull();
  });

  it("a save on a row added by Load more keeps every appended row, updates it in place and returns the focus to it", async () => {
    const first = Array.from({ length: 50 }, (_, index) => finding("f" + index));
    const extra = finding("f50");
    stub((call) => {
      if (call.includes("offset=50")) return page([extra], 51);
      if (call === "GET /findings/f50") return detail(extra);
      if (call === "POST /findings/f50/status") return { ...extra, status: "fixed", version: 2 };
      if (call.startsWith(`GET /projects/${P}/findings`)) return page(first, 51);
    });
    register();
    await userEvent.click(await screen.findByRole("button", { name: "Load more (1 left)" }));
    await userEvent.click(await screen.findByRole("rowheader", { name: "Title f50" }));
    const dialog = await screen.findByRole("dialog", { name: "Security finding" });
    const form = await within(dialog).findByRole("form", { name: "Change status" });
    await userEvent.type(within(form).getByLabelText("Reason"), "Patched in release 4.2");
    await userEvent.click(within(form).getByRole("button", { name: "Save status" }));
    await within(dialog).findByText("Status saved.");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const table = screen.getByRole("grid", { name: "Security findings" });
    expect(within(table).getAllByRole("rowheader")).toHaveLength(51);
    const row = within(table).getByRole("row", { name: /Title f50/ });
    expect(within(row).getByText("Fixed")).toBeTruthy();
    // A click focuses the cell it hit; the focus is back inside that row.
    await waitFor(() => expect(row.contains(document.activeElement)).toBe(true));
  });

  it("Load more goes away when the last answer was short, even if the total says more", async () => {
    const first = Array.from({ length: 50 }, (_, index) => finding("f" + index));
    stub((call) => {
      if (call.includes("offset=50")) return page([finding("f50"), finding("f0")], 120);
      if (call.startsWith(`GET /projects/${P}/findings`)) return page(first, 120);
    });
    register();
    await userEvent.click(await screen.findByRole("button", { name: "Load more (70 left)" }));
    await screen.findByRole("rowheader", { name: "Title f50" });
    expect(screen.queryByRole("button", { name: /Load more/ })).toBeNull();
  });

  it("36, 38: an expired accepted risk reads Open with its note; Overdue only on an open finding with a past due date", async () => {
    stub(() =>
      page([
        finding("a", { expired: true, acceptedUntil: "2026-10-01T00:00:00Z" }),
        finding("b", { due: "2020-01-01" }),
        finding("c", { due: "2020-01-01", status: "fixed" }),
        finding("d", { due: "2999-01-01" }),
        finding("e", { status: "accepted-risk", acceptedUntil: "2999-01-01T00:00:00Z", due: "2020-01-01" }),
      ]),
    );
    register();
    const table = await screen.findByRole("grid", { name: "Security findings" });
    const row = (name: string) => within(table).getByRole("row", { name: new RegExp("Title " + name) });
    expect(within(row("a")).getByText("Accepted risk expired")).toBeTruthy();
    expect(within(row("a")).getByText("Open")).toBeTruthy();
    expect(within(row("b")).getByText("Overdue")).toBeTruthy();
    expect(within(row("c")).queryByText("Overdue")).toBeNull();
    expect(within(row("d")).queryByText("Overdue")).toBeNull();
    expect(within(row("e")).queryByText("Overdue")).toBeNull();
    expect(within(row("e")).getByText(/^Accepted risk until /)).toBeTruthy();
  });

  it("16: a path or URI is plain text, never a link", async () => {
    stub(() => page([finding("a", { path: "file:///etc/passwd", line: 3 })]));
    register();
    const table = await screen.findByRole("grid", { name: "Security findings" });
    expect(within(table).getByText("file:///etc/passwd:3")).toBeTruthy();
    expect(table.querySelector("a")).toBeNull();
  });

  it("the nav item is internal and the breadcrumb names the page", () => {
    const item = navGroups(undefined).flatMap((group) => group.items).find((entry) => entry.label === "Security findings");
    expect(item?.internal).toBe(true);
    expect(item?.to).toBe("#/findings");
    expect(crumbs({ path: ["findings"], query: new URLSearchParams() })).toEqual(["Insights", "Security findings"]);
  });
});

describe("an overridden run that fails again (TB-081b)", () => {
  const load = (met: boolean): GateCheck => ({ rule: "loadThresholds", limit: 0, actual: met ? 0 : 2, met });
  const high = (actual: number): GateCheck => ({ rule: "noOpenHighFindings", limit: 0, actual, met: actual === 0 });
  const LOAD_TEXT = "A failing load check came after this override; start a new run.";
  const FINDINGS_TEXT = "More open high findings than when it was overridden; start a new run.";

  it("names the cause: the load text only when the load check was not failing at the override", () => {
    expect(afterOverrideText({ checks: [load(false)] }, [])).toBe(LOAD_TEXT);
    expect(afterOverrideText({ checks: [load(false)] }, [load(true)])).toBe(LOAD_TEXT);
    expect(afterOverrideText({ checks: [high(2)] }, [high(1)])).toBe(FINDINGS_TEXT);
    expect(afterOverrideText({ checks: [load(false), high(2)] }, [load(false), high(1)])).toBe(FINDINGS_TEXT);
  });
});

describe("upload", () => {
  const file = () => new File(["{}"], "scan.sarif", { type: "application/json" });

  it("shows the counts after a 201 and reads the list again", async () => {
    const calls = stub((call) => (call === `POST /projects/${P}/findings/import` ? reply(201, { added: 2, seen: 1, reopened: 1, skipped: 3 }) : undefined));
    register();
    await userEvent.upload(await screen.findByLabelText("SARIF file"), file());
    expect(await screen.findByText("Added 2, seen 1, reopened 1, skipped 3")).toBeTruthy();
    expect(calls).toContain(`POST /projects/${P}/findings/import`);
    await waitFor(() => expect(listCalls(calls)).toHaveLength(2));
  });

  it.each([
    ["report-invalid", /not a SARIF 2\.1\.0 report/],
    ["unsupported-version", /Only SARIF version 2\.1\.0/],
    ["too-many-findings", /at most 20 runs and 5,000 results/],
    ["register-full", /20,000/],
    ["body-too-large", /larger than 20 MB/],
  ])("a refused file (%s) reads in plain words", async (code, text) => {
    stub((call) => (call.startsWith("POST") ? reply(code === "body-too-large" ? 413 : 400, { error: code }) : undefined));
    register();
    await userEvent.upload(await screen.findByLabelText("SARIF file"), file());
    expect(await screen.findByText(text)).toBeTruthy();
  });

  it("40: a member without defects.write has no upload", async () => {
    stub(undefined, ["defects.write"]);
    register();
    expect(await screen.findByLabelText("SARIF file")).toBeTruthy();
    cleanup();
    stub(undefined, []);
    register();
    await screen.findByText(/No findings yet/);
    expect(screen.queryByLabelText("SARIF file")).toBeNull();
    expect(screen.queryByRole("button", { name: "Upload SARIF" })).toBeNull();
  });
});

describe("finding dialog", () => {
  const item = finding("a", { message: "<img src=x onerror=alert(1)>\nsecond line", owner: "Dana", due: "2026-12-24" });

  const open = async (extra: Partial<FindingDetail> = {}, permissions?: string[], route: (call: string, init?: RequestInit) => unknown = () => undefined) => {
    const calls = stub((call, init) => {
      const routed = route(call, init);
      if (routed !== undefined) return routed;
      if (call === "GET /findings/a") return detail(item, extra);
      return call.startsWith(`GET /projects/${P}/findings`) ? page([item]) : undefined;
    }, permissions);
    register();
    await userEvent.click(await screen.findByRole("rowheader", { name: "Title a" }));
    return { calls, dialog: await screen.findByRole("dialog", { name: "Security finding" }) };
  };

  it("13: the message shows literally with its line break and no markup is made", async () => {
    const { dialog } = await open();
    const message = await within(dialog).findByText(/second line/);
    expect(message.textContent).toBe("<img src=x onerror=alert(1)>\nsecond line");
    expect(message.className).toContain("whitespace-pre-wrap");
    expect(document.querySelector("img")).toBeNull();
    expect(dialog.querySelector("a")).toBeNull();
  });

  it("33: the history reads newest first, 'Reopened by upload' for an upload", async () => {
    const { dialog } = await open({
      history: [
        { at: "2026-11-20T09:00:00Z", event: "reopened", from: "fixed", to: "open", reason: null, acceptedUntil: null, actor: { kind: "token", name: "Nightly" } },
        { at: "2026-11-10T09:00:00Z", event: "status", from: "open", to: "fixed", reason: "Patched in 4.2", acceptedUntil: null, actor: { kind: "account", name: "Lee" } },
      ],
      historyTotal: 2,
    });
    const items = within(await within(dialog).findByRole("list")).getAllByRole("listitem");
    expect(items[0]!.textContent).toMatch(/^Reopened by uploadNightly/);
    expect(items[1]!.textContent).toMatch(/^Open to Fixed: Patched in 4\.2Lee/);
  });

  it("40: local mode has all four forms; defects.write alone has three; no permission has none", async () => {
    const local = await open();
    for (const name of ["Change status", "Accept risk", "Owner and due date", "Requirement and risk links"]) expect(await within(local.dialog).findByRole("form", { name })).toBeTruthy();
    cleanup();
    const write = await open({}, ["defects.write"]);
    expect(await within(write.dialog).findByRole("form", { name: "Change status" })).toBeTruthy();
    expect(within(write.dialog).queryByRole("form", { name: "Accept risk" })).toBeNull();
    expect(await within(write.dialog).findByRole("form", { name: "Requirement and risk links" })).toBeTruthy();
    cleanup();
    const accept = await open({}, ["quarantine.manage"]);
    expect(await within(accept.dialog).findByRole("form", { name: "Accept risk" })).toBeTruthy();
    expect(within(accept.dialog).queryByRole("form", { name: "Change status" })).toBeNull();
    expect(within(accept.dialog).queryByRole("form", { name: "Requirement and risk links" })).toBeNull();
    cleanup();
    const none = await open({}, []);
    await within(none.dialog).findByText(/second line/);
    expect(within(none.dialog).queryAllByRole("form")).toEqual([]);
  });

  it("32: a saved status sends the reason and the version read, keeps the focus in the dialog, and a second change sends the new version", async () => {
    const bodies: unknown[] = [];
    let current = item;
    const { calls, dialog } = await open({}, undefined, (call, init) => {
      if (call === "GET /findings/a") return detail(current);
      if (call === "POST /findings/a/status") {
        bodies.push(JSON.parse(String(init?.body)));
        current = { ...current, status: bodies.length === 1 ? "fixed" : "open", version: current.version + 1 };
        return current;
      }
    });
    const form = await within(dialog).findByRole("form", { name: "Change status" });
    await userEvent.type(within(form).getByLabelText("Reason"), "Patched in release 4.2");
    await userEvent.click(within(form).getByRole("button", { name: "Save status" }));
    expect(await within(dialog).findByText("Status saved.")).toBeTruthy();
    // The form is rebuilt with the new version and takes the focus; it starts empty, and its choices leave out the current status.
    await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole("heading", { name: "Change status" })));
    const again = within(dialog).getByRole("form", { name: "Change status" });
    expect((within(again).getByLabelText("Reason") as HTMLTextAreaElement).value).toBe("");
    expect(Array.from(dialog.querySelectorAll<HTMLOptionElement>("select option")).map((option) => option.value)).not.toContain("fixed");
    // The row is patched in place; the register is not read again.
    expect(listCalls(calls)).toHaveLength(1);

    await userEvent.type(within(again).getByLabelText("Reason"), "It came back in 4.3");
    await userEvent.click(within(again).getByRole("button", { name: "Save status" }));
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies).toEqual([
      { status: "fixed", reason: "Patched in release 4.2", version: 1 },
      { status: "open", reason: "It came back in 4.3", version: 2 },
    ]);
  });

  it("opens with Enter on a row and Escape returns the focus to that row", async () => {
    stub((call) => (call === "GET /findings/a" ? detail(item) : call.startsWith(`GET /projects/${P}/findings`) ? page([item]) : undefined));
    register();
    const row = await screen.findByRole("row", { name: /Title a/ });
    row.focus();
    await userEvent.keyboard("{Enter}");
    await screen.findByRole("dialog", { name: "Security finding" });
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("row", { name: /Title a/ })));
  });

  it("33: an invalid reason shows at the field", async () => {
    const { dialog } = await open({}, undefined, (call) => (call === "POST /findings/a/status" ? reply(400, { error: "invalid", field: "reason" }) : undefined));
    const form = await within(dialog).findByRole("form", { name: "Change status" });
    await userEvent.type(within(form).getByLabelText("Reason"), "short");
    await userEvent.click(within(form).getByRole("button", { name: "Save status" }));
    expect(await within(form).findByText("Enter a reason of 10 to 500 characters.")).toBeTruthy();
    expect(within(form).getByLabelText("Reason").getAttribute("aria-invalid")).toBe("true");
    // The button was disabled while sending; the focus must not be left on <body>.
    await waitFor(() => expect(dialog.contains(document.activeElement) && document.activeElement !== dialog).toBe(true));
  });

  it("34, 35: accepting a risk sends days as a number; a bad value shows at the Days field", async () => {
    let body: unknown;
    let refuse = true;
    const { dialog } = await open({}, undefined, (call, init) => {
      if (call !== "POST /findings/a/accept-risk") return undefined;
      body = JSON.parse(String(init?.body));
      return refuse ? reply(400, { error: "invalid", field: "days" }) : finding("a", { status: "accepted-risk", acceptedUntil: "2999-01-01T00:00:00Z", version: 2 });
    });
    const form = await within(dialog).findByRole("form", { name: "Accept risk" });
    expect((within(form).getByLabelText("Days") as HTMLInputElement).value).toBe("30");
    await userEvent.type(within(form).getByLabelText("Reason"), "Mitigated by the gateway");
    await userEvent.click(within(form).getByRole("button", { name: "Accept risk" }));
    expect(await within(form).findByText("Enter a whole number of days from 1 to 365.")).toBeTruthy();
    expect(body).toEqual({ reason: "Mitigated by the gateway", days: 30, version: 1 });
    refuse = false;
    await userEvent.click(within(form).getByRole("button", { name: "Accept risk" }));
    expect(await within(dialog).findByText("Risk accepted.")).toBeTruthy();
  });

  it("37: owner and due date are sent as typed; an empty value is sent to clear", async () => {
    let body: unknown;
    const { dialog } = await open({}, undefined, (call, init) => {
      if (call !== "PATCH /findings/a") return undefined;
      body = JSON.parse(String(init?.body));
      return finding("a", { owner: null, due: null, version: 2 });
    });
    const form = await within(dialog).findByRole("form", { name: "Owner and due date" });
    expect((within(form).getByLabelText("Owner") as HTMLInputElement).value).toBe("Dana");
    await userEvent.clear(within(form).getByLabelText("Owner"));
    await userEvent.click(within(form).getByRole("button", { name: "Save owner and due date" }));
    expect(await within(dialog).findByText("Owner and due date saved.")).toBeTruthy();
    expect(body).toEqual({ version: 1, owner: "", due: "2026-12-24" });
  });

  it("43, 44: the facts show the keys as text, or a dash", async () => {
    const { dialog } = await open({ requirementKeys: ["REQ-1", "REQ-2"], riskKeys: ["<b>R-1</b>"] });
    const fact = async (name: string) => (await within(dialog).findByText(name)).nextElementSibling!.textContent;
    expect(await fact("Requirements")).toBe("REQ-1, REQ-2");
    expect(await fact("Risks")).toBe("<b>R-1</b>");
    expect(dialog.querySelector("b")).toBeNull();
    cleanup();
    const none = await open();
    expect(await (await within(none.dialog).findByText("Requirements")).nextElementSibling!.textContent).toBe("—");
  });

  it("43, 44: the links form sends both arrays, split and trimmed; an empty field sends []", async () => {
    let body: unknown;
    const { dialog } = await open({ requirementKeys: ["REQ-1"], riskKeys: ["R-1", "R-2"] }, undefined, (call, init) => {
      if (call !== "PATCH /findings/a") return undefined;
      body = JSON.parse(String(init?.body));
      return finding("a", { version: 2 });
    });
    const form = await within(dialog).findByRole("form", { name: "Requirement and risk links" });
    expect((within(form).getByLabelText("Requirement keys") as HTMLInputElement).value).toBe("REQ-1");
    expect((within(form).getByLabelText("Risk keys") as HTMLInputElement).value).toBe("R-1, R-2");
    await userEvent.type(within(form).getByLabelText("Requirement keys"), " , REQ-3,,");
    await userEvent.clear(within(form).getByLabelText("Risk keys"));
    await userEvent.click(within(form).getByRole("button", { name: "Save links" }));
    expect(await within(dialog).findByText("Links saved.")).toBeTruthy();
    expect(body).toEqual({ version: 1, requirementKeys: ["REQ-1", "REQ-3"], riskKeys: [] });
  });

  it("43: unknown-requirement reads at the Requirement keys field; an invalid risk key at Risk keys", async () => {
    let answer = reply(400, { error: "unknown-requirement", field: "requirementKeys" });
    const { dialog } = await open({}, undefined, (call) => (call === "PATCH /findings/a" ? answer : undefined));
    const form = await within(dialog).findByRole("form", { name: "Requirement and risk links" });
    await userEvent.type(within(form).getByLabelText("Requirement keys"), "NOPE");
    await userEvent.click(within(form).getByRole("button", { name: "Save links" }));
    expect(await within(form).findByText("A key is not a requirement of this project.")).toBeTruthy();
    expect(within(form).getByLabelText("Requirement keys").getAttribute("aria-invalid")).toBe("true");
    answer = reply(400, { error: "invalid", field: "riskKeys" });
    await userEvent.click(within(form).getByRole("button", { name: "Save links" }));
    expect(await within(form).findByText(/at most 10 keys of 1 to 60 printable characters/)).toBeTruthy();
    expect(within(form).getByLabelText("Risk keys").getAttribute("aria-invalid")).toBe("true");
  });

  it("39: a 409 says the finding changed and reads it again", async () => {
    const { calls, dialog } = await open({}, undefined, (call) => (call === "POST /findings/a/status" ? reply(409, { error: "changed" }) : undefined));
    const form = await within(dialog).findByRole("form", { name: "Change status" });
    await userEvent.type(within(form).getByLabelText("Reason"), "Patched in release 4.2");
    await userEvent.click(within(form).getByRole("button", { name: "Save status" }));
    // The message sits in the dialog's own status line: the forms are rebuilt when the new version arrives.
    await waitFor(() => expect(within(dialog).getByRole("status").textContent).toMatch(/This finding changed since you opened it\./));
    await waitFor(() => expect(calls.filter((call) => call === "GET /findings/a")).toHaveLength(2));
  });
});
