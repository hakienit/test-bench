import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { ShareStatus, SyncResult } from "../api-testing";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { ProjectPage } from "./project";
import { ProjectsPage } from "./projects";
import { OfflineBanner, SharePanel, useShareStatus } from "./share";

// TB-032 (web): the shared folder panel, tester name, join and the hosted guard.

const P = "11111111-1111-4111-8111-111111111111";
const S1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const S2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const S3 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const S4 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const S5 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const flat = (text: string | null) => (text ?? "").replace(/\s+/g, " ").trim();

const SYNC: SyncResult = { at: "2026-03-01T10:00:00Z", ok: true, written: 3, applied: 2, conflicts: 1, skipped: [], attention: [] };
const status = (extra: Partial<ShareStatus> = {}): ShareStatus => ({ folder: "/team/cases", lastSync: SYNC, running: false, items: [], ...extra });

type Handler = (body: Record<string, unknown>) => { status: number; body: unknown };

/** Local (or hosted) server; `handlers` answer "METHOD /path" calls and every call is recorded. */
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
        const answer = (handler as Handler)(init?.body ? JSON.parse(String(init.body)) : {});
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

function Panel({ projectId = P }: { projectId?: string }) {
  const share = useShareStatus(projectId);
  return (
    <>
      <OfflineBanner status={share.data} />
      <SharePanel projectId={projectId} share={share} />
    </>
  );
}

const renderPanel = () =>
  render(
    <MeProvider>
      <Panel />
    </MeProvider>,
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
});

describe("shared folder panel", () => {
  it("AC23: shows the last sync time with written, applied and conflicting counts", async () => {
    stubServer({ [`GET /projects/${P}/share`]: status() });
    renderPanel();
    expect(flat((await screen.findByText(/Last sync/)).textContent)).toMatch(/3 written, 2 applied, 1 conflicting\.$/);
    expect(screen.getByText("/team/cases")).toBeTruthy();
  });

  it("AC26: shows the offline banner when the folder was unreachable", async () => {
    stubServer({ [`GET /projects/${P}/share`]: status({ lastSync: { ...SYNC, ok: false, error: "share-folder-unavailable" } }) });
    renderPanel();
    expect((await screen.findByText("Shared folder not reachable: working offline")).getAttribute("role")).toBe("status");
  });

  it("no banner after a good sync", async () => {
    stubServer({ [`GET /projects/${P}/share`]: status() });
    renderPanel();
    await screen.findByText(/Last sync/);
    expect(screen.queryByText(/working offline/)).toBeNull();
  });

  it("AC12, AC13: lists skipped files with their field error and files that need attention", async () => {
    stubServer({
      [`GET /projects/${P}/share`]: status({
        lastSync: {
          ...SYNC,
          skipped: [{ file: "cases/x.json", field: "title", error: "required" }],
          attention: [
            { file: "cases/y-LAPTOP.json", reason: "conflicted-copy" },
            { file: "cases/z.json", reason: "invalid-json" },
          ],
        },
      }),
    });
    renderPanel();
    const skipped = (await screen.findByRole("heading", { name: "Skipped files" })).closest("section")!;
    expect(flat(skipped.textContent)).toContain("cases/x.json: title — Required.");
    const attention = screen.getByRole("heading", { name: "Needs attention" }).closest("section")!;
    expect(flat(attention.textContent)).toContain("cases/y-LAPTOP.json: A conflicted copy");
    expect(flat(attention.textContent)).toContain("cases/z.json: Not valid JSON.");
  });

  it("Sync now posts a sync and is disabled while one runs", async () => {
    const calls = stubServer({ [`GET /projects/${P}/share`]: status(), [`POST /projects/${P}/share/sync`]: SYNC });
    renderPanel();
    await userEvent.click(await screen.findByRole("button", { name: "Sync now" }));
    await waitFor(() => expect(calls).toContain(`POST /projects/${P}/share/sync {}`));
    cleanup();
    stubServer({ [`GET /projects/${P}/share`]: status({ running: true }) });
    renderPanel();
    expect((await screen.findByRole("button", { name: "Sync now" })).hasAttribute("disabled")).toBe(true);
  });

  it("a failed sync shows its message", async () => {
    stubServer({
      [`GET /projects/${P}/share`]: status(),
      [`POST /projects/${P}/share/sync`]: () => ({ status: 409, body: { error: "sync-running" } }),
    });
    renderPanel();
    await userEvent.click(await screen.findByRole("button", { name: "Sync now" }));
    expect((await screen.findByRole("alert")).textContent).toBe("A sync is already running for this project.");
  });
});

describe("set the folder", () => {
  it("AC1, Q9: warns that readers of the folder can read the cases, then saves the path", async () => {
    const calls = stubServer({ [`GET /projects/${P}/share`]: status({ folder: null, lastSync: null }), [`PUT /projects/${P}/share`]: status() });
    renderPanel();
    await userEvent.click(await screen.findByRole("button", { name: "Set shared folder" }));
    const dialog = await screen.findByRole("dialog");
    expect(flat(dialog.textContent)).toContain("Everyone who can open this folder can read these cases. Never put passwords or tokens in case text.");
    await userEvent.type(within(dialog).getByLabelText(/Folder path/), "/team/cases");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save folder" }));
    await waitFor(() => expect(calls).toContain(`PUT /projects/${P}/share {"path":"/team/cases"}`));
  });

  it("AC2, AC3: a refused folder shows its message under the field", async () => {
    stubServer({
      [`GET /projects/${P}/share`]: status({ folder: null, lastSync: null }),
      [`PUT /projects/${P}/share`]: () => ({ status: 400, body: { error: "share-folder-invalid", field: "path" } }),
    });
    renderPanel();
    await userEvent.click(await screen.findByRole("button", { name: "Set shared folder" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText(/Folder path/), "/data");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save folder" }));
    expect(await within(dialog).findByText("Choose a folder outside Test Bench's data folder that no other project here uses.")).toBeTruthy();
  });

  it("AC4: asks for the tester name, prefilled with the suggestion, then retries the save", async () => {
    let named = false;
    const calls = stubServer({
      [`GET /projects/${P}/share`]: status({ folder: null, lastSync: null }),
      "GET /tester": () => ({ status: 200, body: { name: null, suggested: "Lee Kim" } }),
      "PUT /tester": () => ((named = true), { status: 200, body: { name: "Lee K" } }),
      [`PUT /projects/${P}/share`]: () => (named ? { status: 200, body: status() } : { status: 400, body: { error: "tester-name-required", field: "tester" } }),
    });
    renderPanel();
    await userEvent.click(await screen.findByRole("button", { name: "Set shared folder" }));
    const first = await screen.findByRole("dialog");
    await userEvent.type(within(first).getByLabelText(/Folder path/), "/team/cases");
    await userEvent.click(within(first).getByRole("button", { name: "Save folder" }));
    const name = (await screen.findByRole("textbox", { name: "Your name" })) as HTMLInputElement;
    expect(name.value).toBe("Lee Kim");
    await userEvent.clear(name);
    await userEvent.type(name, "Lee K");
    await userEvent.click(screen.getByRole("button", { name: "Save name" }));
    await waitFor(() => expect(calls.filter((call) => call.startsWith(`PUT /projects/${P}/share`))).toHaveLength(2));
    expect(calls).toContain('PUT /tester {"name":"Lee K"}');
  });
});

describe("items", () => {
  const items: ShareStatus["items"] = [
    { shareId: S1, caseId: "c1", key: "L01", state: "conflict", reason: "changed-both", by: "Ann", at: "2026-03-01T09:00:00Z" },
    { shareId: S2, caseId: "c2", key: "L02", state: "conflict", reason: "deleted-remote", by: "Bob", at: null },
    { shareId: S3, caseId: null, key: "L03", state: "key-clash", reason: null, by: "Cy", at: null },
    { shareId: S4, caseId: "c4", key: "L04", state: "kept", reason: "has-results", by: "Dee", at: null },
    { shareId: S5, caseId: "c5", key: "L05", state: "pending", reason: null, by: null, at: null },
  ];
  const group = (key: string) => screen.findByRole("group", { name: "Case " + key });

  it("AC14, AC21, AC22, AC25: each state says what happened", async () => {
    stubServer({ [`GET /projects/${P}/share`]: status({ items }) });
    renderPanel();
    expect(flat((await group("L01")).textContent)).toContain("Changed here and by Ann");
    expect(flat((await group("L02")).textContent)).toContain("Deleted by Bob, changed by you");
    expect(flat((await group("L04")).textContent)).toContain("Deleted by Dee; it is in a cycle here, so it stays");
    expect(flat((await group("L05")).textContent)).toContain("Not shared yet");
  });

  it("AC15, AC16: Keep mine and Take theirs resolve a changed-both conflict", async () => {
    const calls = stubServer({ [`GET /projects/${P}/share`]: status({ items: [items[0]!] }), [`POST /projects/${P}/share/resolve`]: status() });
    renderPanel();
    const row = within(await group("L01"));
    await userEvent.click(row.getByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(calls).toContain(`POST /projects/${P}/share/resolve {"shareId":"${S1}","choice":"mine"}`));
    await userEvent.click(row.getByRole("button", { name: "Take theirs" }));
    await waitFor(() => expect(calls).toContain(`POST /projects/${P}/share/resolve {"shareId":"${S1}","choice":"theirs"}`));
  });

  it("AC21: Keep it keeps the case; Delete here says a case in a cycle cannot be deleted", async () => {
    const calls = stubServer({ [`GET /projects/${P}/share`]: status({ items: [items[1]!] }), [`POST /projects/${P}/share/resolve`]: status() });
    renderPanel();
    const row = within(await group("L02"));
    await userEvent.click(row.getByRole("button", { name: "Delete here" }));
    const dialog = await screen.findByRole("dialog");
    expect(flat(dialog.textContent)).toContain("A case that is in a cycle cannot be deleted");
    expect(calls.some((call) => call.includes("/resolve"))).toBe(false);
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete here" }));
    await waitFor(() => expect(calls).toContain(`POST /projects/${P}/share/resolve {"shareId":"${S2}","choice":"theirs"}`));
  });

  it("AC17: a key clash asks for a new key and shows a refusal under the field", async () => {
    const calls = stubServer({
      [`GET /projects/${P}/share`]: status({ items: [items[2]!] }),
      [`POST /projects/${P}/share/resolve`]: () => ({ status: 400, body: { error: "taken", field: "key" } }),
    });
    renderPanel();
    const row = within(await group("L03"));
    await userEvent.type(row.getByLabelText("New key"), "L30");
    await userEvent.click(row.getByRole("button", { name: "Rename" }));
    await waitFor(() => expect(calls).toContain(`POST /projects/${P}/share/resolve {"shareId":"${S3}","choice":"rename","key":"L30"}`));
    expect(await row.findByText("This name is already used.")).toBeTruthy();
  });

  it("TB-075b AC24b: a case kept because a release baseline holds it says so, names who deleted it, and offers no choice", async () => {
    const held: ShareStatus["items"][number] = { shareId: S4, caseId: "c6", key: "L06", state: "kept", reason: "in-baseline", by: "Eve", at: null };
    stubServer({ [`GET /projects/${P}/share`]: status({ items: [held] }) });
    renderPanel();
    const row = await group("L06");
    expect(flat(row.textContent)).toContain("Deleted by Eve; it is in a release baseline here, so it stays.");
    expect(flat(row.textContent)).not.toContain("in a cycle");
    expect(within(row).queryByRole("button")).toBeNull();
  });

  it("a kept case offers no choice", async () => {
    stubServer({ [`GET /projects/${P}/share`]: status({ items: [items[3]!] }) });
    renderPanel();
    expect(within(await group("L04")).queryByRole("button")).toBeNull();
  });
});

describe("join a shared folder", () => {
  const open = async () => {
    render(
      <MeProvider>
        <ProjectProvider>
          <ProjectsPage />
        </ProjectProvider>
      </MeProvider>,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Join a shared folder" }));
    return screen.findByRole("dialog");
  };

  it("AC29: a successful join reloads the project list and the project switcher", async () => {
    const calls = stubServer({
      "POST /share/join": () => ({ status: 201, body: { project: { ...PROJECT, id: "p2", name: "Shop2" }, imported: { cases: 1, requirements: 0 }, status: status() } }),
    });
    const dialog = await open();
    const listed = () => calls.filter((call) => call === "GET /projects").length;
    const before = listed();
    await userEvent.type(within(dialog).getByLabelText(/Folder path/), "/team/cases");
    await userEvent.click(within(dialog).getByRole("button", { name: "Join folder" }));
    await screen.findByText("Imported 1 cases and 0 requirements.");
    await waitFor(() => expect(listed()).toBe(before + 1));
    // The project switcher reads it again once the dialog closes.
    await userEvent.click(within(dialog).getAllByRole("button", { name: "Close" }).at(-1)!);
    await waitFor(() => expect(listed()).toBe(before + 2));
  });

  it("AC29: shows the imported counts and offers to open the new project", async () => {
    stubServer({
      "POST /share/join": () => ({ status: 201, body: { project: { ...PROJECT, id: "p2", name: "Shop2" }, imported: { cases: 12, requirements: 3 }, status: status() } }),
    });
    const dialog = await open();
    await userEvent.type(within(dialog).getByLabelText(/Folder path/), "/team/cases");
    await userEvent.click(within(dialog).getByRole("button", { name: "Join folder" }));
    expect((await screen.findByText("Imported 12 cases and 3 requirements.")).getAttribute("role")).toBe("status");
    expect(screen.getByRole("link", { name: "Open project" }).getAttribute("href")).toBe("#/projects/p2");
  });

  it("AC30: a taken name tells to connect the folder from the existing project", async () => {
    stubServer({ "POST /share/join": () => ({ status: 400, body: { error: "taken", field: "name" } }) });
    const dialog = await open();
    await userEvent.type(within(dialog).getByLabelText(/Folder path/), "/team/cases");
    await userEvent.click(within(dialog).getByRole("button", { name: "Join folder" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("connect the folder on its Shared folder tab");
  });
});

describe("hosted stays as before", () => {
  function AfterMe({ children }: { children: ReactNode }) {
    return useMe().me ? <>{children}</> : null;
  }

  it("AC6: no Shared folder tab, no join action and no share request", async () => {
    const calls = stubServer({}, true);
    location.hash = `#/projects/${P}`;
    render(
      <MeProvider>
        <AfterMe>
          <ProjectProvider>
            <ProjectPage projectId={P} />
            <ProjectsPage />
          </ProjectProvider>
        </AfterMe>
      </MeProvider>,
    );
    await screen.findByRole("tab", { name: "Environments" });
    expect(screen.queryByRole("tab", { name: "Shared folder" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Join a shared folder" })).toBeNull();
    expect(calls.some((call) => call.includes("/share") || call.includes("/tester"))).toBe(false);
  });

  it("local: the project page has the Shared folder tab", async () => {
    stubServer({});
    location.hash = `#/projects/${P}`;
    render(
      <MeProvider>
        <AfterMe>
          <ProjectProvider>
            <ProjectPage projectId={P} />
          </ProjectProvider>
        </AfterMe>
      </MeProvider>,
    );
    expect(await screen.findByRole("tab", { name: "Shared folder" })).toBeTruthy();
  });
});
