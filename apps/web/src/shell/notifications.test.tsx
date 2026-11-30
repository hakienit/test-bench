import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NotificationItem, NotificationKind } from "../api-notifications";
import { NotificationBell } from "./notifications";

const reply = (status: number, body?: unknown) =>
  new Response(JSON.stringify(body ?? {}), { status, headers: { "Content-Type": "application/json" } });

const item = (id: number, over: Partial<NotificationItem> = {}): NotificationItem => ({
  id,
  kind: "run.failed",
  projectId: "p1",
  projectName: "Shop",
  text: `Run #${id}: 2 failed`,
  createdAt: new Date().toISOString(),
  read: false,
  link: `runs/RUN-20260101T000000Z-0000000${id}`,
  ...over,
});

const KINDS: NotificationKind[] = ["run.passed", "run.failed", "run.error", "repository.cloned", "repository.failed", "ai.review", "ai.failed", "share.conflict", "schedule.missed", "quarantine.expiring"];

/** `list` answers each poll; `put` answers a settings save. */
function stub(options: { list?: () => Response | Promise<Response>; put?: (body: unknown) => Response; desktop?: { available: boolean; on: boolean } | null } = {}) {
  const calls: string[] = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const call = (init?.method ?? "GET") + " " + url.replace("/api/v1", "");
    calls.push(call);
    if (call === "GET /notifications") return options.list?.() ?? reply(200, { items: [], unread: 0 });
    if (call === "GET /notifications/settings")
      return reply(200, { kinds: Object.fromEntries(KINDS.map((kind) => [kind, true])), desktop: options.desktop === null ? undefined : (options.desktop ?? { available: false, on: true }) });
    if (call === "PUT /notifications/settings") return options.put?.(JSON.parse(String(init?.body))) ?? reply(200, {});
    return reply(200, { unread: 0 });
  });
  vi.stubGlobal("fetch", fetch);
  return calls;
}

const poll = () => act(async () => void document.dispatchEvent(new Event("visibilitychange")));
const open = async () => userEvent.click(await screen.findByRole("button", { name: /^Notifications/ }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("bell name and badge", () => {
  it.each([
    [0, "Notifications", null],
    [3, "Notifications, 3 unread", "3"],
    [120, "Notifications, 120 unread", "99+"],
  ])("%i unread", async (unread, name, badge) => {
    stub({ list: () => reply(200, { items: [], unread }) });
    render(<NotificationBell />);
    const button = await screen.findByRole("button", { name });
    if (badge) expect(button.parentElement!.querySelector('[aria-hidden="true"]:not(svg)')?.textContent).toBe(badge);
    else expect(screen.queryByText("99+")).toBeNull();
  });
});

describe("live region", () => {
  it("announces nothing for the first list, one new item, then three, and nothing for a read", async () => {
    let items = [item(2), item(1)];
    stub({ list: () => reply(200, { items, unread: items.filter((entry) => !entry.read).length }) });
    render(<NotificationBell />);
    await screen.findByRole("button", { name: "Notifications, 2 unread" });
    const live = screen.getByRole("status");
    expect(live.textContent).toBe("");

    items = [item(3), ...items];
    await poll();
    await waitFor(() => expect(live.textContent).toBe("New notification: Run #3: 2 failed"));

    items = [item(6), item(5), item(4), ...items];
    await poll();
    await waitFor(() => expect(live.textContent).toBe("3 new notifications"));

    items = items.map((entry) => ({ ...entry, read: true }));
    await poll();
    await screen.findByRole("button", { name: "Notifications" });
    expect(live.textContent).toBe("3 new notifications");
  });
});

describe("live region mechanism", () => {
  it("announces the same text twice in a row: the region passes through empty between them", async () => {
    let items = [item(1)];
    stub({ list: () => reply(200, { items, unread: items.length }) });
    render(<NotificationBell />);
    await screen.findByRole("button", { name: "Notifications, 1 unread" });
    const live = screen.getByRole("status");
    const seenTexts: string[] = [];
    new MutationObserver(() => seenTexts.push(live.textContent ?? "")).observe(live, { childList: true, characterData: true, subtree: true });

    items = [item(2, { text: "Same text" }), ...items];
    await poll();
    await waitFor(() => expect(live.textContent).toBe("New notification: Same text"));
    items = [item(3, { text: "Same text" }), ...items];
    await poll();
    await waitFor(() => expect(seenTexts.filter((text) => text === "New notification: Same text")).toHaveLength(2));
    expect(seenTexts).toContain("");
  });

  it("stays outside any aria-hidden or inert ancestor while the drawer is open", async () => {
    stub();
    render(<NotificationBell />);
    await open();
    await screen.findByRole("dialog");
    const live = document.querySelector('[data-live-announcer="true"]')!;
    expect(live.getAttribute("role")).toBe("status");
    expect(live.closest('[aria-hidden="true"], [inert]')).toBeNull();
  });

  it("puts focus on the page title after a link is followed", async () => {
    stub({ list: () => reply(200, { items: [item(1)], unread: 1 }) });
    render(
      <>
        <NotificationBell />
        <main>
          <h1 tabIndex={-1}>Page</h1>
        </main>
      </>,
    );
    await open();
    await userEvent.click(await screen.findByRole("link", { name: "Run #1: 2 failed" }));
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector("main h1")));
    location.hash = "";
  });

  it("follows a title the page replaces after it loads, and leaves focus alone once the person moved it", async () => {
    stub({ list: () => reply(200, { items: [item(1)], unread: 1 }) });
    render(
      <>
        <NotificationBell />
        <main data-testid="page" />
        <button type="button">Elsewhere</button>
      </>,
    );
    const page = screen.getByTestId("page");
    const title = (text: string) => {
      const h1 = document.createElement("h1");
      h1.tabIndex = -1;
      h1.textContent = text;
      page.replaceChildren(h1);
      return h1;
    };
    const loading = title("Run");
    await open();
    await userEvent.click(await screen.findByRole("link", { name: "Run #1: 2 failed" }));
    await waitFor(() => expect(document.activeElement).toBe(loading));
    const loaded = title("Run 1");
    await waitFor(() => expect(document.activeElement).toBe(loaded));
    // The person moves on: the loop does not pull focus back.
    screen.getByRole("button", { name: "Elsewhere" }).focus();
    title("Run 1 again");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Elsewhere" }));
    location.hash = "";
  });
});

describe("panel states", () => {
  it("shows Loading only before the first list, then keeps the list through a later poll", async () => {
    let release!: (response: Response) => void;
    let first = true;
    stub({
      list: () => {
        if (!first) return reply(200, { items: [item(1)], unread: 1 });
        first = false;
        return new Promise<Response>((resolve) => (release = resolve));
      },
    });
    render(<NotificationBell />);
    await open();
    expect(await screen.findByText("Loading notifications")).toBeTruthy();
    await act(async () => release(reply(200, { items: [item(1)], unread: 1 })));
    expect(await screen.findByText("Run #1: 2 failed")).toBeTruthy();
    await poll();
    expect(screen.queryByText("Loading notifications")).toBeNull();
    expect(screen.getByText("Run #1: 2 failed")).toBeTruthy();
  });

  it("says so when there is nothing", async () => {
    stub();
    render(<NotificationBell />);
    await open();
    expect(await screen.findByText("No notifications yet")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Mark all read" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows an error with Retry when there is no list, and Retry loads again", async () => {
    let fail = true;
    const calls = stub({ list: () => (fail ? reply(500, { error: "request-failed" }) : reply(200, { items: [item(1)], unread: 1 })) });
    render(<NotificationBell />);
    await open();
    expect(await screen.findByText("Notifications are not available")).toBeTruthy();
    fail = false;
    const before = calls.length;
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Run #1: 2 failed")).toBeTruthy();
    expect(calls.length).toBeGreaterThan(before);
  });

  it("lists items with project, time and New; a gone object has no link and says so", async () => {
    stub({ list: () => reply(200, { items: [item(2), item(1, { link: null, read: true })], unread: 1 }) });
    render(<NotificationBell />);
    await open();
    const rows = within(await screen.findByRole("dialog")).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    const [first, gone] = rows as [HTMLElement, HTMLElement];
    expect(within(first).getByRole("link", { name: "Run #2: 2 failed" }).getAttribute("href")).toBe("#/runs/RUN-20260101T000000Z-00000002");
    expect(within(first).getByText("New")).toBeTruthy();
    expect(within(first).getByRole("button", { name: "Mark read" })).toBeTruthy();
    expect(within(gone).queryByRole("link")).toBeNull();
    expect(within(gone).getByText(/No longer available/)).toBeTruthy();
    expect(within(gone).queryByText("New")).toBeNull();
  });

  it("marks one and all read, then reloads", async () => {
    const calls = stub({ list: () => reply(200, { items: [item(1)], unread: 1 }) });
    render(<NotificationBell />);
    await open();
    await userEvent.click(await screen.findByRole("button", { name: "Mark read" }));
    await waitFor(() => expect(calls).toContain("POST /notifications/1/read"));
    await userEvent.click(screen.getByRole("button", { name: "Mark all read" }));
    await waitFor(() => expect(calls).toContain("POST /notifications/read-all"));
  });
});

describe("settings view", () => {
  it("lists the ten kinds, all on; a save sends that one kind", async () => {
    const saved: unknown[] = [];
    stub({ put: (body) => (saved.push(body), reply(200, {})) });
    render(<NotificationBell />);
    await open();
    await userEvent.click(await screen.findByRole("button", { name: "Notification settings" }));
    const switches = await screen.findAllByRole("switch");
    expect(switches).toHaveLength(10);
    expect(switches.every((entry) => (entry as HTMLInputElement).checked)).toBe(true);
    await userEvent.click(screen.getByRole("switch", { name: "Run failed" }));
    await waitFor(() => expect(saved).toEqual([{ kinds: { "run.failed": false } }]));
    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("button", { name: "Notification settings" })).toBeTruthy();
  });

  it("returns a switch to its stored value and shows the error when the save is refused", async () => {
    stub({ put: () => reply(400, { error: "unknown-kind", field: "kinds" }) });
    render(<NotificationBell />);
    await open();
    await userEvent.click(await screen.findByRole("button", { name: "Notification settings" }));
    const toggle = await screen.findByRole("switch", { name: "Run passed" });
    await userEvent.click(toggle);
    expect(await screen.findByRole("alert")).toBeTruthy();
    await waitFor(() => expect((screen.getByRole("switch", { name: "Run passed" }) as HTMLInputElement).checked).toBe(true));
  });

  const openSettings = async () => {
    render(<NotificationBell />);
    await open();
    await userEvent.click(await screen.findByRole("button", { name: "Notification settings" }));
  };

  it("hides the Desktop notifications switch when the server is not the desktop app", async () => {
    stub({ desktop: { available: false, on: true } });
    await openSettings();
    await screen.findByRole("switch", { name: "Run passed" });
    expect(screen.queryByRole("switch", { name: "Desktop notifications" })).toBeNull();
    expect(screen.queryByText(/operating system/)).toBeNull();
  });

  it("shows the 10 kind switches and no desktop switch when the answer has no desktop key", async () => {
    stub({ desktop: null });
    await openSettings();
    expect(await screen.findAllByRole("switch")).toHaveLength(10);
    expect(screen.queryByRole("switch", { name: "Desktop notifications" })).toBeNull();
  });

  it("shows the switch with its line, on or off as saved, and sends only desktop when it is changed", async () => {
    const saved: unknown[] = [];
    stub({ desktop: { available: true, on: true }, put: (body) => (saved.push(body), reply(200, {})) });
    await openSettings();
    const toggle = await screen.findByRole("switch", { name: "Desktop notifications" });
    expect((toggle as HTMLInputElement).checked).toBe(true);
    expect(toggle.getAttribute("aria-describedby")).toBe(screen.getByText("Your operating system can also block these in its own settings.").id);
    await userEvent.click(toggle);
    await waitFor(() => expect(saved).toEqual([{ desktop: false }]));
    expect((screen.getByRole("switch", { name: "Desktop notifications" }) as HTMLInputElement).checked).toBe(false);
  });

  it("starts the switch off when saved off, and returns it to its stored value when the save fails", async () => {
    stub({ desktop: { available: true, on: false }, put: () => reply(400, { error: "invalid", field: "desktop" }) });
    await openSettings();
    const toggle = await screen.findByRole("switch", { name: "Desktop notifications" });
    expect((toggle as HTMLInputElement).checked).toBe(false);
    await userEvent.click(toggle);
    expect(await screen.findByRole("alert")).toBeTruthy();
    await waitFor(() => expect((screen.getByRole("switch", { name: "Desktop notifications" }) as HTMLInputElement).checked).toBe(false));
  });
});
