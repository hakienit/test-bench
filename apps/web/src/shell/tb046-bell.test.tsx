import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app";
import { NotificationBell } from "./notifications";

// TB-046 (QA, Q2): the bell, the panel and the live region against the spec's wording and the API contract
// (`GET notifications`, `POST notifications/:id/read`, `POST notifications/read-all`, `GET/PUT notifications/settings`).
// Words and labels are spelled out from the spec, not imported. Criteria numbers are the spec's.

const KINDS: Array<[string, string]> = [
  ["run.passed", "Run passed"],
  ["run.failed", "Run failed"],
  ["run.error", "Run stopped with an error"],
  ["repository.cloned", "Repository cloned"],
  ["repository.failed", "Repository clone or update failed"],
  ["ai.review", "AI job ready for review"],
  ["ai.failed", "AI job failed"],
  ["share.conflict", "Shared folder conflict"],
  ["schedule.missed", "Scheduled run missed"],
  ["quarantine.expiring", "Quarantine expiring"],
];
const RUN = "RUN-20261130T100000Z-ABCD1234";
const reply = (status: number, body?: unknown) =>
  body === undefined ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

interface Item {
  id: number;
  kind: string;
  projectId: string;
  projectName: string;
  text: string;
  createdAt: string;
  read: boolean;
  link: string | null;
}
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const item = (id: number, over: Partial<Item> = {}): Item => ({
  id,
  kind: "run.failed",
  projectId: "p1",
  projectName: "Shop",
  text: `Run ${id}: 1 failed`,
  createdAt: minutesAgo(5),
  read: false,
  link: "runs/" + RUN,
  ...over,
});

/** What the stub server holds; each test sets it before it renders. */
const server: {
  items: Item[];
  unread: number | null; // null: count the unread items
  listStatus: number;
  hold: Promise<void> | null; // a list answer waits for this
  settings: Record<string, boolean>;
  putStatus: number;
  calls: string[];
  bodies: unknown[];
} = { items: [], unread: null, listStatus: 200, hold: null, settings: {}, putStatus: 200, calls: [], bodies: [] };

const unreadOf = () => server.unread ?? server.items.filter((entry) => !entry.read).length;

function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const call = (init?.method ?? "GET") + " " + url.replace("/api/v1", "");
      server.calls.push(call);
      if (init?.body) server.bodies.push(JSON.parse(String(init.body)));
      if (call === "GET /notifications") {
        if (server.hold) await server.hold;
        if (server.listStatus !== 200) return reply(server.listStatus, { error: "internal-error" });
        return reply(200, { items: server.items, unread: unreadOf() });
      }
      const read = /^POST \/notifications\/([0-9]+)\/read$/.exec(call);
      if (read) {
        const target = server.items.find((entry) => entry.id === Number(read[1]));
        if (target && !target.read) (target.read = true, server.unread !== null && server.unread--);
        return reply(200, { unread: unreadOf() });
      }
      if (call === "POST /notifications/read-all") {
        server.items.forEach((entry) => (entry.read = true));
        server.unread = 0;
        return reply(200, { unread: 0 });
      }
      if (call === "GET /notifications/settings") return reply(200, { kinds: { ...Object.fromEntries(KINDS.map(([kind]) => [kind, true])), ...server.settings } });
      if (call === "PUT /notifications/settings") {
        if (server.putStatus !== 200) return reply(server.putStatus, { error: "unknown-kind", field: "kinds" });
        Object.assign(server.settings, (JSON.parse(String(init!.body)) as { kinds: Record<string, boolean> }).kinds);
        return reply(200, { kinds: { ...Object.fromEntries(KINDS.map(([kind]) => [kind, true])), ...server.settings } });
      }
      if (call === "GET /me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
      return reply(200, /\/(projects|environments|repositories|secrets|members)$/.test(url) ? [] : url.endsWith("/live") ? { active: null, queued: [] } : {});
    }),
  );
}

const listCalls = () => server.calls.filter((call) => call === "GET /notifications").length;

/** The always-mounted polite region: a span, not the "Loading" status of a pending panel; `hidden` as the open panel hides the page behind it. */
const live = () => screen.getAllByRole("status", { hidden: true }).find((element) => element.tagName === "SPAN")!;
/** The bell's own label, read from the attribute: while the panel is open the page behind it is aria-hidden and role queries may skip it. */
const bellLabel = () => document.querySelector('button[aria-label^="Notifications"]')?.getAttribute("aria-label");

/** One poll: the 5 s tick of the shell's polling, answered before the next assertion. */
const poll = () => act(async () => void (await vi.advanceTimersByTimeAsync(5100)));

beforeEach(() => {
  Object.assign(server, { items: [], unread: null, listStatus: 200, hold: null, settings: {}, putStatus: 200, calls: [], bodies: [] });
  stubFetch();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  location.hash = "";
  localStorage.clear();
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
});

const bell = (name: string | RegExp) => screen.findByRole("button", { name });

describe("AC19: the bell's name and badge carry the unread count", () => {
  it("0 unread: the name is just Notifications and no badge shows", async () => {
    render(<NotificationBell />);
    expect(await bell("Notifications")).toBeTruthy();
    await waitFor(() => expect(listCalls()).toBe(1));
    expect(screen.getByRole("button", { name: "Notifications" }).textContent).toBe("");
    expect(screen.queryByText(/^\d+\+?$/)).toBeNull();
  });

  it("3 unread: the name is 'Notifications, 3 unread' and the badge reads 3", async () => {
    server.items = [item(3), item(2), item(1)];
    render(<NotificationBell />);
    expect(await bell("Notifications, 3 unread")).toBeTruthy();
    expect(screen.getByText("3")).toBeTruthy();
  });

  it("120 unread: the badge reads 99+ (the name carries the real count)", async () => {
    server.items = [item(3)];
    server.unread = 120;
    render(<NotificationBell />);
    expect(await bell("Notifications, 120 unread")).toBeTruthy();
    expect(screen.getByText("99+")).toBeTruthy();
  });

  it("99 unread: the badge reads 99, 100 unread reads 99+ (boundary)", async () => {
    server.unread = 99;
    const first = render(<NotificationBell />);
    expect(await bell("Notifications, 99 unread")).toBeTruthy();
    expect(screen.getByText("99")).toBeTruthy();
    first.unmount();
    server.unread = 100;
    render(<NotificationBell />);
    expect(await bell("Notifications, 100 unread")).toBeTruthy();
    expect(screen.getByText("99+")).toBeTruthy();
  });
});

describe("AC20: the panel lists newest first with text, project, relative time and 'New'", () => {
  it("two notifications: the newest is first; the unread one says New and has Mark read, the read one has neither", async () => {
    server.items = [item(7, { text: "Checkout run: 3 failed", projectName: "Shop", createdAt: minutesAgo(5) }), item(6, { text: "Nightly run passed", kind: "run.passed", projectName: "Billing", createdAt: minutesAgo(120), read: true })];
    render(<NotificationBell />);
    await userEvent.click(await bell("Notifications, 1 unread"));
    const dialog = await screen.findByRole("dialog", { name: "Notifications" });
    const rows = within(dialog).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("Checkout run: 3 failed");
    expect(rows[1]!.textContent).toContain("Nightly run passed");
    expect(within(rows[0]!).getByText("Shop", { exact: false })).toBeTruthy();
    expect(rows[0]!.textContent).toContain("5m ago");
    expect(rows[1]!.textContent).toContain("Billing");
    expect(rows[1]!.textContent).toContain("2h ago");
    expect(within(rows[0]!).getByText("New")).toBeTruthy();
    expect(within(rows[0]!).getByRole("button", { name: "Mark read" })).toBeTruthy();
    expect(within(rows[1]!).queryByText("New")).toBeNull();
    expect(within(rows[1]!).queryByRole("button", { name: "Mark read" })).toBeNull();
  });

  it("every item the server sends (50 at most, per the contract) is listed, in the order sent", async () => {
    server.items = Array.from({ length: 50 }, (_, index) => item(50 - index, { text: `Event ${50 - index}` }));
    render(<NotificationBell />);
    await userEvent.click(await bell("Notifications, 50 unread"));
    const dialog = await screen.findByRole("dialog", { name: "Notifications" });
    const rows = within(dialog).getAllByRole("listitem");
    expect(rows).toHaveLength(50);
    expect(rows[0]!.textContent).toContain("Event 50");
    expect(rows[49]!.textContent).toContain("Event 1");
  });
});

describe("AC21, AC22, AC24: empty, loading and failed states", () => {
  it("AC21: no notifications shows 'No notifications yet'", async () => {
    render(<NotificationBell />);
    await userEvent.click(await bell("Notifications"));
    expect(await screen.findByText("No notifications yet")).toBeTruthy();
  });

  it("AC22: while the first load is pending the panel shows 'Loading notifications'; the list replaces it", async () => {
    let release!: () => void;
    server.hold = new Promise<void>((done) => (release = done));
    server.items = [item(1, { text: "Held run: 1 failed" })];
    render(<NotificationBell />);
    await userEvent.click(await bell("Notifications"));
    expect(await screen.findByText("Loading notifications")).toBeTruthy();
    release();
    expect(await screen.findByText("Held run: 1 failed")).toBeTruthy();
    expect(screen.queryByText("Loading notifications")).toBeNull();
  });

  it("AC22: a later poll never replaces the list with Loading (the answer is still pending)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.items = [item(1, { text: "First run: 1 failed" })];
    render(<NotificationBell />);
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    await user.click(await bell("Notifications, 1 unread"));
    expect(await screen.findByText("First run: 1 failed")).toBeTruthy();
    // The next answer is held; while the poll is out the list stays and no Loading shows.
    let release!: () => void;
    server.hold = new Promise<void>((done) => (release = done));
    const before = listCalls();
    await poll();
    expect(listCalls()).toBeGreaterThan(before);
    expect(screen.getByText("First run: 1 failed")).toBeTruthy();
    expect(screen.queryByText("Loading notifications")).toBeNull();
    release();
  });

  it("AC24: a failed first load shows 'Notifications are not available'; Retry loads again and shows the list", async () => {
    server.listStatus = 500;
    server.items = [item(1, { text: "Back again: 1 failed" })];
    render(<NotificationBell />);
    await userEvent.click(await bell("Notifications"));
    expect(await screen.findByText("Notifications are not available")).toBeTruthy();
    server.listStatus = 200;
    const before = listCalls();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Back again: 1 failed")).toBeTruthy();
    expect(listCalls()).toBeGreaterThan(before);
    expect(screen.queryByText("Notifications are not available")).toBeNull();
  });
});

describe("AC17: a failed poll keeps the last count", () => {
  it("the bell still says '2 unread' after a poll fails, and the next good poll updates it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.items = [item(2), item(1)];
    render(<NotificationBell />);
    expect(await bell("Notifications, 2 unread")).toBeTruthy();
    server.listStatus = 500;
    await poll();
    expect(screen.getByRole("button", { name: "Notifications, 2 unread" })).toBeTruthy();
    server.listStatus = 200;
    server.items = [item(3), item(2), item(1)];
    await poll();
    expect(await bell("Notifications, 3 unread")).toBeTruthy();
  });
});

describe("AC16: polling follows the tab's visibility", () => {
  const visibility = (state: "visible" | "hidden") => Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });

  it("hidden for 30 s: no list request; visible again: one at once", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<NotificationBell />);
    await bell("Notifications");
    await waitFor(() => expect(listCalls()).toBe(1));
    visibility("hidden");
    await act(async () => void (await vi.advanceTimersByTimeAsync(30_000)));
    expect(listCalls(), "no request while hidden").toBe(1);
    visibility("visible");
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    await waitFor(() => expect(listCalls()).toBe(2));
  });
});

describe("AC27: a notification whose object is gone", () => {
  it("shows 'No longer available' and no link; an item with a link has one to its page", async () => {
    server.items = [item(2, { text: "Gone run: 1 failed", link: null }), item(1, { text: "Live run: 1 failed", link: "runs/" + RUN })];
    render(<NotificationBell />);
    await userEvent.click(await bell("Notifications, 2 unread"));
    const dialog = await screen.findByRole("dialog", { name: "Notifications" });
    const [gone, live] = within(dialog).getAllByRole("listitem");
    expect(gone!.textContent).toContain("No longer available");
    expect(within(gone!).queryByRole("link")).toBeNull();
    expect(live!.textContent).not.toContain("No longer available");
    expect(within(live!).getByRole("link").getAttribute("href")).toBe("#/runs/" + RUN);
  });
});

describe("AC23: following a link marks the notification read", () => {
  it("pressing the link sends the read for that id and closes the panel", async () => {
    server.items = [item(7, { text: "Follow me: 1 failed", link: "runs/" + RUN })];
    render(<NotificationBell />);
    await userEvent.click(await bell("Notifications, 1 unread"));
    await userEvent.click(await screen.findByRole("link", { name: "Follow me: 1 failed" }));
    await waitFor(() => expect(server.calls).toContain("POST /notifications/7/read"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await bell("Notifications")).toBeTruthy();
  });
});

describe("AC25, AC26: Mark read and Mark all read", () => {
  it("Mark read: the count drops by 1 and the item loses New; the other stays unread", async () => {
    server.items = [item(2, { text: "Second: 1 failed" }), item(1, { text: "First: 1 failed" })];
    render(<NotificationBell />);
    await userEvent.click(await bell("Notifications, 2 unread"));
    const dialog = await screen.findByRole("dialog", { name: "Notifications" });
    const [second] = within(dialog).getAllByRole("listitem");
    await userEvent.click(within(second!).getByRole("button", { name: "Mark read" }));
    await waitFor(() => expect(server.calls).toContain("POST /notifications/2/read"));
    await waitFor(() => expect(within(within(dialog).getAllByRole("listitem")[0]!).queryByText("New")).toBeNull());
    expect(within(within(dialog).getAllByRole("listitem")[1]!).getByText("New")).toBeTruthy();
    // The bell sits behind the modal: read its name past the aria-hidden of the open panel.
    expect(bellLabel()).toBe("Notifications, 1 unread");
  });

  it("Mark all read is disabled with 0 unread; with 5 unread it clears the count", async () => {
    render(<NotificationBell />);
    await userEvent.click(await bell("Notifications"));
    expect((await screen.findByRole("button", { name: "Mark all read" })).hasAttribute("disabled")).toBe(true);
    cleanup();

    server.items = [5, 4, 3, 2, 1].map((id) => item(id));
    render(<NotificationBell />);
    await userEvent.click(await bell("Notifications, 5 unread"));
    const all = await screen.findByRole("button", { name: "Mark all read" });
    expect(all.hasAttribute("disabled")).toBe(false);
    await userEvent.click(all);
    await waitFor(() => expect(server.calls).toContain("POST /notifications/read-all"));
    await waitFor(() => expect(bellLabel()).toBe("Notifications"));
    expect(screen.queryByText("New")).toBeNull();
    expect(screen.queryAllByRole("button", { name: "Mark read" })).toHaveLength(0);
  });
});

describe("AC28: keyboard", () => {
  it("Enter on the bell opens the panel, Tab stays inside it, Escape closes it and focus returns to the bell", async () => {
    server.items = [item(1)];
    render(<NotificationBell />);
    const button = await bell("Notifications, 1 unread");
    button.focus();
    await userEvent.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "Notifications" });
    for (let step = 0; step < 12; step++) {
      await userEvent.tab();
      expect(dialog.contains(document.activeElement), `Tab stop ${step + 1} is inside the panel`).toBe(true);
    }
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Notifications, 1 unread" })));
  });

  it("Space on the bell opens the panel too", async () => {
    render(<NotificationBell />);
    (await bell("Notifications")).focus();
    await userEvent.keyboard(" ");
    expect(await screen.findByRole("dialog", { name: "Notifications" })).toBeTruthy();
  });
});

describe("AC29, AC30: the live region", () => {
  it("AC29: the first list announces nothing, whatever it holds", async () => {
    server.items = [item(3), item(2), item(1)];
    render(<NotificationBell />);
    await bell("Notifications, 3 unread");
    expect(live().textContent).toBe("");
  });

  it("AC30: one new item gives 'New notification: <text>'; three new ones give '3 new notifications'; a poll with nothing new leaves it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.items = [item(1, { text: "Old run: 1 failed" })];
    render(<NotificationBell />);
    await bell("Notifications, 1 unread");
    expect(live().textContent).toBe("");

    server.items = [item(2, { text: "Fresh run: 2 failed" }), ...server.items];
    await poll();
    await waitFor(() => expect(live().textContent).toBe("New notification: Fresh run: 2 failed"));

    await poll();
    expect(live().textContent, "an unchanged list announces nothing new").toBe("New notification: Fresh run: 2 failed");

    server.items = [item(5, { text: "E" }), item(4, { text: "D" }), item(3, { text: "C" }), ...server.items];
    await poll();
    await waitFor(() => expect(live().textContent).toBe("3 new notifications"));
  });

  it("AC30: marking read announces nothing", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.items = [item(2, { text: "Fresh run: 2 failed" }), item(1, { text: "Old run: 1 failed" })];
    render(<NotificationBell />);
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    await user.click(await bell("Notifications, 2 unread"));
    const dialog = await screen.findByRole("dialog", { name: "Notifications" });
    await user.click(within(within(dialog).getAllByRole("listitem")[0]!).getByRole("button", { name: "Mark read" }));
    await waitFor(() => expect(server.calls).toContain("POST /notifications/2/read"));
    await poll();
    expect(live().textContent).toBe("");
  });
});

describe("AC30 (fix round): the live region", () => {
  /** Every text the region held, in order: a change of text is what a screen reader announces. */
  function record(region: Element) {
    const seen: string[] = [region.textContent ?? ""];
    const observer = new MutationObserver(() => seen.push(region.textContent ?? ""));
    observer.observe(region, { childList: true, characterData: true, subtree: true });
    return { seen, stop: () => observer.disconnect() };
  }

  it("two polls that each add one item with the same text are both announced: the region is emptied, then set again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    server.items = [item(1, { text: "Old run: 1 failed" })];
    render(<NotificationBell />);
    await bell("Notifications, 1 unread");
    const region = live();
    const recorded = record(region);

    server.items = [item(2, { text: "Nightly: 1 failed" }), ...server.items];
    await poll();
    await waitFor(() => expect(region.textContent).toBe("New notification: Nightly: 1 failed"));
    const firstEnd = recorded.seen.length;

    server.items = [item(3, { text: "Nightly: 1 failed" }), ...server.items];
    await poll();
    await waitFor(() => expect(recorded.seen.length).toBeGreaterThan(firstEnd));
    await waitFor(() => expect(region.textContent).toBe("New notification: Nightly: 1 failed"));
    recorded.stop();
    // Between the first message and the second the region held nothing, so the same words were a new announcement.
    const afterFirst = recorded.seen.slice(firstEnd - 1);
    expect(afterFirst[0]).toBe("New notification: Nightly: 1 failed");
    expect(afterFirst.slice(1, -1), "emptied before the second message").toContain("");
    expect(afterFirst.at(-1)).toBe("New notification: Nightly: 1 failed");
  });

  it("with the panel open the announcer has no aria-hidden or inert ancestor (the modal hides the page behind it), so it is still announced", async () => {
    server.items = [item(1)];
    render(<NotificationBell />);
    await userEvent.click(await bell("Notifications, 1 unread"));
    await screen.findByRole("dialog", { name: "Notifications" });
    const announcer = document.querySelector('[data-live-announcer="true"]');
    expect(announcer, "the announcer is marked data-live-announcer").not.toBeNull();
    expect(announcer!.closest('[aria-hidden="true"], [inert]'), "no hidden ancestor").toBeNull();
    expect(announcer!.getAttribute("role") ?? announcer!.querySelector('[role="status"]')?.getAttribute("role")).toBe("status");
  });
});

describe("AC31: the settings view", () => {
  it("lists all 10 kinds by their label, all on; Back returns to the list", async () => {
    render(<NotificationBell />);
    await userEvent.click(await bell("Notifications"));
    await userEvent.click(await screen.findByRole("button", { name: "Notification settings" }));
    expect(await screen.findByRole("heading", { name: "Notification settings" })).toBeTruthy();
    for (const [, label] of KINDS) {
      const control = await screen.findByRole("switch", { name: label });
      expect((control as HTMLInputElement).checked, label).toBe(true);
    }
    expect(screen.getAllByRole("switch")).toHaveLength(10);
    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("button", { name: "Mark all read" })).toBeTruthy();
  });

  it("a switch that is off in the settings loads off; switching one sends it, and a refusal puts it back with the error shown", async () => {
    server.settings = { "run.failed": false };
    render(<NotificationBell />);
    await userEvent.click(await bell("Notifications"));
    await userEvent.click(await screen.findByRole("button", { name: "Notification settings" }));
    expect(((await screen.findByRole("switch", { name: "Run failed" })) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole("switch", { name: "Run passed" }) as HTMLInputElement).checked).toBe(true);

    await userEvent.click(screen.getByRole("switch", { name: "Run passed" }));
    await waitFor(() => expect(server.calls).toContain("PUT /notifications/settings"));
    const sent = server.bodies.at(-1) as { kinds: Record<string, boolean> };
    expect(sent.kinds["run.passed"]).toBe(false);

    server.putStatus = 400;
    await userEvent.click(screen.getByRole("switch", { name: "Run stopped with an error" }));
    await waitFor(() => expect((screen.getByRole("switch", { name: "Run stopped with an error" }) as HTMLInputElement).checked).toBe(true));
    expect(screen.getByRole("alert").textContent).not.toBe("");
  });
});

// Hosted recipients (criteria 36-43) are deferred; what stays in scope is that a hosted instance shows no bell and asks for nothing.
describe("Hosted: no bell, local: the bell", () => {
  const ADA = { id: "22222222-2222-4222-8222-222222222222", username: "ada", name: "Ada Admin", kind: "internal", admin: true, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };

  it("hosted: the header has no Notifications button and nothing asks for notifications", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const call = (init?.method ?? "GET") + " " + url.replace("/api/v1", "");
        server.calls.push(call);
        if (call === "GET /me") return reply(200, { mode: "hosted", user: ADA, projects: {}, permissions: [] });
        if (call === "GET /projects") return reply(200, []);
        return reply(200, url.endsWith("/live") ? { active: null, queued: [] } : {});
      }),
    );
    render(<App />);
    await screen.findByRole("navigation", { name: "Breadcrumb" });
    expect(screen.queryByRole("button", { name: /^Notifications/ })).toBeNull();
    expect(screen.getByRole("button", { name: /theme/ })).toBeTruthy();
    expect(server.calls.filter((call) => call.includes("/notifications"))).toEqual([]);
  });

  it("local: the header has the bell and the page asks for the list", async () => {
    render(<App />);
    await screen.findByRole("navigation", { name: "Breadcrumb" });
    expect(await bell(/^Notifications/)).toBeTruthy();
    await waitFor(() => expect(listCalls()).toBeGreaterThan(0));
  });
});
