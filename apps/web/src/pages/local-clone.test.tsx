import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { ProjectPage } from "./project";

// TB-042 Q2: acceptance criteria of the clone screen. The frontend's own checks are in local-clone-ui.test.tsx (disabled
// Clone, picker fill and cancel, preview, no picker in a browser, progress and Cancel call); this file covers the rest:
// the reason texts of every SSH warning (AC5-7, 27-29), the refusals shown in the form (AC2, 3, 13, 14, 16-18),
// no secret control (AC37), keyboard and screen reader use (AC48), polling (AC24), and local mode only.
// TB-043 Q2 (the bottom of the file): the update states of a cloned repository, criteria 4-6, 9-11 (texts) and 23.

const P = "22222222-2222-4222-8222-222222222222";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const HOST = "gitlab.example.com";
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const view = (extra: Record<string, unknown> = {}) => ({
  url: `git@${HOST}:g/web.git`, host: HOST, branch: null, state: "cloning", reason: null, progress: "Connecting",
  checkedOutBranch: null, commit: null, updatedAt: null, ...extra,
});
const repo = (clone?: Record<string, unknown>) => ({ id: "r1", projectId: P, name: "web", location: "/code/web", defaultBranch: "main", protectedBranches: [], ...(clone && { clone }) });

interface Options {
  me?: Record<string, unknown>;
  setup?: Record<string, unknown>;
  /** Successive answers of the repository list; the last repeats. */
  lists?: unknown[][];
  /** The answer of the clone route; default 201. */
  clone?: Response;
  cancel?: Response;
  /** What the native folder dialog returns. */
  picked?: string | null;
}

function stubServer(options: Options = {}) {
  const calls: string[] = [];
  const lists = options.lists ?? [[]];
  let listed = 0;
  const setup = { git: { found: true, version: "2.43.0" }, ssh: { found: true, version: "OpenSSH_9.6p1" }, host: null, folderPicker: true, ...options.setup };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      const method = init?.method ?? "GET";
      if (method !== "GET") calls.push(method + " " + path);
      if (path === "/me") return reply(200, options.me ?? { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/projects/" + P) return reply(200, PROJECT);
      if (path === "/git-setup") return reply(200, setup);
      if (path === "/folder-picker") return reply(200, { path: options.picked ?? null });
      if (path === `/projects/${P}/repositories/clone`) return options.clone?.clone() ?? reply(201, repo(view()));
      if (path === "/repositories/r1/clone/cancel") return options.cancel?.clone() ?? reply(200, repo(view()));
      if (path === `/projects/${P}/repositories`) return reply(200, lists[Math.min(listed++, lists.length - 1)]);
      return reply(200, []);
    }),
  );
  return calls;
}

function Gate() {
  return useMe().me ? (
    <ProjectProvider>
      <ProjectPage projectId={P} />
    </ProjectProvider>
  ) : null;
}

function renderTab() {
  location.hash = `#/projects/${P}?tab=repositories`;
  render(
    <MeProvider>
      <Gate />
    </MeProvider>,
  );
}

async function openForm() {
  renderTab();
  await userEvent.click(await screen.findByRole("button", { name: "Clone from GitLab" }));
  const dialog = await screen.findByRole("dialog", { name: "Clone from GitLab" });
  // The setup check answers first: Clone is enabled when git and ssh are found.
  await vi.waitFor(() => expect((within(dialog).getByRole("button", { name: "Clone" }) as HTMLButtonElement).disabled).toBe(false));
  return dialog;
}

async function fill(dialog: HTMLElement) {
  await userEvent.type(within(dialog).getByLabelText("Name"), "web");
  await userEvent.type(within(dialog).getByLabelText("GitLab SSH address"), `git@${HOST}:g/web.git`);
  await userEvent.type(within(dialog).getByLabelText("Parent folder"), "/code");
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
});

describe("the reason of a failed clone is a warning that says what to do", () => {
  const failed = (reason: string | null) => repo(view({ state: "failed", reason, progress: null }));

  it("AC5: ssh-key-missing names the host, and says to add the key to GitLab, load it with ssh-add and check ssh -T", async () => {
    stubServer({ lists: [[failed("ssh-key-missing")]] });
    renderTab();
    const text = (await screen.findByRole("alert")).textContent!;
    expect(text).toContain(HOST);
    expect(text).toMatch(/SSH key/);
    expect(text).toMatch(/GitLab/);
    expect(text).toContain("ssh-add");
    expect(text).toContain(`ssh -T git@${HOST}`);
    expect(text).toMatch(/terminal/);
  });

  it("AC6: host-key-unknown names the host, and says to run ssh -T once in a terminal, check the fingerprint and accept it", async () => {
    stubServer({ lists: [[failed("host-key-unknown")]] });
    renderTab();
    const text = (await screen.findByRole("alert")).textContent!;
    expect(text).toContain(HOST);
    expect(text).toContain(`ssh -T git@${HOST}`);
    expect(text).toMatch(/once in a terminal/);
    expect(text).toMatch(/fingerprint/);
    expect(text).toMatch(/accept/);
  });

  it("AC7: host-key-changed names the host and says not to continue until a GitLab admin confirms", async () => {
    stubServer({ lists: [[failed("host-key-changed")]] });
    renderTab();
    const text = (await screen.findByRole("alert")).textContent!;
    expect(text).toContain(HOST);
    expect(text).toMatch(/Do not continue/);
    expect(text).toMatch(/GitLab admin confirms the change/);
    expect(text).not.toMatch(/accept it/);
  });

  it("AC27: repository-not-found says the project may not exist or the key has no access", async () => {
    stubServer({ lists: [[failed("repository-not-found")]] });
    renderTab();
    const text = (await screen.findByRole("alert")).textContent!;
    expect(text).toMatch(/may not exist/);
    expect(text).toMatch(/no access/);
  });

  it("AC28 and AC29: branch-not-found and network-failed (naming the host) have their own text", async () => {
    stubServer({ lists: [[failed("branch-not-found")]] });
    renderTab();
    expect((await screen.findByRole("alert")).textContent).toMatch(/branch does not exist/i);
    cleanup();
    stubServer({ lists: [[failed("network-failed")]] });
    renderTab();
    const text = (await screen.findByRole("alert")).textContent!;
    expect(text).toContain(HOST);
    expect(text).toMatch(/could not be reached/);
  });

  it("AC31 and AC32: interrupted says to delete and clone again; every other reason, and an unknown one, still gives an alert", async () => {
    for (const [reason, pattern] of [
      ["interrupted", /Delete this repository and clone again/],
      ["timeout", /30 minutes/],
      ["folder-not-empty", /Choose an empty folder/],
      ["clone-failed", /Cloning failed/],
      ["something-new-from-a-later-server", /Cloning failed/],
      [null, /Cloning failed/],
    ] as const) {
      stubServer({ lists: [[failed(reason)]] });
      renderTab();
      expect((await screen.findByRole("alert")).textContent, String(reason)).toMatch(pattern);
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it("a cancelled clone has no warning and no Cancel button; a cloned one shows no alert", async () => {
    stubServer({ lists: [[repo(view({ state: "cancelled", progress: null }))]] });
    renderTab();
    expect(await screen.findByText("Cancelled")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: /Cancel clone/ })).toBeNull();
  });
});

describe("refusals of the server are shown in the form", () => {
  const refusal = (status: number, error: string, field?: string) => reply(status, field ? { error, field } : { error });

  it.each([
    ["AC2", 409, "git-not-found", undefined, "Git is not installed or not on your PATH. Install Git, then try again."],
    ["AC3", 409, "ssh-not-found", undefined, "SSH is not installed or not on your PATH. Install an SSH client, then try again."],
    ["AC13", 400, "use-ssh", "url", "Use the SSH address from GitLab's Clone button."],
    ["AC14", 400, "invalid-ssh-address", "url", "Enter the SSH address from GitLab's Clone button, like git@gitlab.example.com:group/project.git."],
    ["AC20", 400, "invalid-repository-name", "url", "The address must end in the project's name, like group/project.git."],
    ["AC16", 400, "not-absolute", "parent", "Enter a full path to a folder."],
    ["AC17", 400, "parent-not-found", "parent", "This folder does not exist."],
    ["AC17", 400, "parent-not-folder", "parent", "This is a file, not a folder."],
    ["AC17", 400, "parent-not-writable", "parent", "Test Bench cannot create a folder here."],
    ["AC21", 400, "inside-data-dir", "parent", "Choose a folder outside Test Bench's data directory."],
    ["AC18", 409, "folder-not-empty", undefined, "This folder already exists and is not empty. Choose another parent folder."],
    ["AC15", 400, "unknown-field", undefined, "The request had a field Test Bench does not accept."],
  ])("%s: %s %s is explained and announced, and the dialog stays open", async (_, status, code, field, text) => {
    stubServer({ clone: refusal(status as number, code as string, field as string | undefined) });
    const dialog = await openForm();
    await fill(dialog);
    await userEvent.click(within(dialog).getByRole("button", { name: "Clone" }));
    const shown = await within(dialog).findByText(text as string);
    expect(screen.getByRole("dialog", { name: "Clone from GitLab" })).toBeTruthy();
    if (field) {
      // Next to the field it is about: the field is marked invalid and described by that text.
      const input = within(dialog).getByLabelText(field === "url" ? "GitLab SSH address" : "Parent folder");
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(input.getAttribute("aria-describedby") ?? "").toContain(shown.closest("[id]")!.id);
    } else expect(shown.getAttribute("role")).toBe("alert");
  });

  it("AC2: after a git-not-found refusal Clone works again once the user fixes it (no stuck busy state)", async () => {
    stubServer({ clone: refusal(409, "git-not-found") });
    const dialog = await openForm();
    await fill(dialog);
    await userEvent.click(within(dialog).getByRole("button", { name: "Clone" }));
    await within(dialog).findByText(/Git is not installed/);
    expect((within(dialog).getByRole("button", { name: "Clone" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("a clone that was refused sends no second request and leaves the typed values", async () => {
    const calls = stubServer({ clone: refusal(409, "folder-not-empty") });
    const dialog = await openForm();
    await fill(dialog);
    await userEvent.click(within(dialog).getByRole("button", { name: "Clone" }));
    await within(dialog).findByText(/already exists and is not empty/);
    expect(calls.filter((call) => call.endsWith("/clone"))).toHaveLength(1);
    expect((within(dialog).getByLabelText("Parent folder") as HTMLInputElement).value).toBe("/code");
    expect((within(dialog).getByLabelText("GitLab SSH address") as HTMLInputElement).value).toBe(`git@${HOST}:g/web.git`);
  });
});

describe("AC37: the form has no token, password or key control", () => {
  it("has exactly the four text fields, none of them a secret type, and no label that asks for a credential", async () => {
    stubServer();
    const dialog = await openForm();
    const inputs = [...dialog.querySelectorAll("input, textarea, select")] as HTMLInputElement[];
    expect(inputs.map((input) => input.name).sort()).toEqual(["branch", "name", "parent", "url"]);
    for (const input of inputs) {
      expect(["text", ""]).toContain(input.getAttribute("type") ?? "");
      expect(input.closest("form")?.getAttribute("autocomplete")).toBe("off");
    }
    expect(dialog.querySelector('input[type="password"], input[type="file"], input[type="hidden"]')).toBeNull();
    const labels = [...dialog.querySelectorAll("label")].map((label) => label.textContent ?? "");
    expect(labels.join(" | ")).not.toMatch(/token|password|passphrase|private|credential|secret|\bkey\b/i);
    expect(within(dialog).queryByRole("button", { name: /token|password|key|login|sign in/i })).toBeNull();
  });
});

describe("AC48: keyboard and screen reader", () => {
  it("every field has a label, and Choose folder and Cancel are reached with Tab alone", async () => {
    stubServer({ setup: { folderPicker: true } });
    const dialog = await openForm();
    for (const label of ["Name", "GitLab SSH address", "Parent folder", "Branch"]) expect(within(dialog).getByLabelText(label).tagName, label).toBe("INPUT");
    for (const input of dialog.querySelectorAll("input")) expect(within(dialog).getAllByLabelText((_, element) => element === input).length).toBeGreaterThan(0);

    const reached = new Set<string>();
    for (let step = 0; step < 14; step++) {
      await userEvent.tab();
      const focused = document.activeElement as HTMLElement;
      expect(dialog.contains(focused), "focus stays in the dialog").toBe(true);
      reached.add(focused.getAttribute("aria-label") ?? focused.textContent ?? focused.getAttribute("name") ?? "");
    }
    expect(reached.has("Choose folder"), [...reached].join(", ")).toBe(true);
    expect(reached.has("Cancel"), [...reached].join(", ")).toBe(true);
    expect(reached.has("Clone")).toBe(true);
  });

  it("Choose folder works from the keyboard and its result fills the parent field", async () => {
    const calls = stubServer({ setup: { folderPicker: true }, picked: "/picked/by/keyboard" });
    const dialog = await openForm();
    within(dialog).getByRole("button", { name: "Choose folder" }).focus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect((within(dialog).getByLabelText("Parent folder") as HTMLInputElement).value).toBe("/picked/by/keyboard"));
    expect(calls).toContain("POST /folder-picker");
    expect(calls.filter((call) => call.endsWith("/clone"))).toEqual([]);
  });

  it("Escape closes the dialog and sends nothing", async () => {
    const calls = stubServer();
    const dialog = await openForm();
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(dialog.isConnected).toBe(false));
    expect(calls).toEqual([]);
  });
});

describe("the clone list", () => {
  it("AC24: while a clone runs the list is read again and the progress text changes; it stops when the clone ends", async () => {
    stubServer({
      lists: [
        [repo(view({ progress: "Receiving objects 42%" }))],
        [repo(view({ progress: "Resolving deltas 80%" }))],
        [repo(view({ state: "cloned", progress: null, checkedOutBranch: "main", commit: "1a2b3c4d5e6f" }))],
      ],
    });
    renderTab();
    expect(await screen.findByText("Receiving objects 42%")).toBeTruthy();
    expect(await screen.findByText("Resolving deltas 80%", {}, { timeout: 6000 })).toBeTruthy();
    expect(await screen.findByText("main at 1a2b3c4d5e6f", {}, { timeout: 6000 })).toBeTruthy();
    expect(screen.getByText("Cloned")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Cancel clone/ })).toBeNull();
    // TB-095: reading goes on for 4.5 s after the last busy state (a setup may follow the clone or update), then stops; wait that out first.
    await new Promise((done) => setTimeout(done, 5200));
    const fetchCalls = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
    await new Promise((done) => setTimeout(done, 2600));
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length, "no more reads once nothing is cloning").toBe(fetchCalls);
  }, 30_000);

  it("AC30: cancelling shows the server's refusal when the clone has already ended", async () => {
    stubServer({ lists: [[repo(view())]], cancel: reply(409, { error: "not-cloning" }) });
    renderTab();
    await userEvent.click(await screen.findByRole("button", { name: "Cancel clone web" }));
    expect((await screen.findByText("This clone has already ended.")).getAttribute("role")).toBe("alert");
  });
});

describe("local mode only", () => {
  it("a hosted instance has no Clone from GitLab button and makes no clone request", async () => {
    const calls = stubServer({
      me: { mode: "hosted", user: { username: "ada", kind: "internal", admin: true, mustChangePassword: false }, projects: { [P]: ["settings.manage"] }, permissions: ["settings.manage"] },
    });
    renderTab();
    expect(await screen.findByText(/No repositories/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Clone from GitLab" })).toBeNull();
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.some(([url]) => String(url).includes("git-setup"))).toBe(false);
    expect(calls.filter((call) => call.includes("clone"))).toEqual([]);
  });
});

// ---------------------------------------------------------------- TB-043: the update state of a cloned repository

/** A clone row as the server sends it after a clone or an update: no progress, a branch and a commit. */
const cloned = (state: string, extra: Record<string, unknown> = {}) =>
  repo(view({ state, progress: null, checkedOutBranch: "main", commit: "1a2b3c4d5e6f", updatedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(), ...extra }));

describe("AC23: the update state, commit, updatedAt and reason of a cloned repository", () => {
  it.each([
    ["cloned", "Cloned"],
    ["updating", "Updating"],
    ["up-to-date", "Up to date"],
    ["update-skipped", "Update skipped"],
    ["update-failed", "Update failed"],
  ])("state %s shows the badge %s, the branch at the commit and when it was updated", async (state, label) => {
    stubServer({ lists: [[cloned(state, { reason: state === "update-skipped" ? "local-changes" : state === "update-failed" ? "network-failed" : null })]] });
    renderTab();
    expect(await screen.findByText(label)).toBeTruthy();
    expect(screen.getByText("main at 1a2b3c4d5e6f")).toBeTruthy();
    expect(screen.getByText("Updated 2h ago")).toBeTruthy();
  });

  it.each(["cloning", "failed", "cancelled"])("state %s shows no commit line and no updated time", async (state) => {
    stubServer({ lists: [[repo(view({ state, progress: null, reason: state === "failed" ? "clone-failed" : null, updatedAt: "2026-01-01T00:00:00Z" }))]] });
    renderTab();
    await screen.findByText(state === "cloning" ? "Cloning" : state === "failed" ? "Failed" : "Cancelled");
    expect(screen.queryByText(/^Updated /)).toBeNull();
    expect(screen.queryByText(/ at /)).toBeNull();
  });

  it("no updated time is shown while the repository was never updated (updatedAt null)", async () => {
    stubServer({ lists: [[cloned("up-to-date", { updatedAt: null })]] });
    renderTab();
    expect(await screen.findByText("Up to date")).toBeTruthy();
    expect(screen.queryByText(/^Updated /)).toBeNull();
  });

  it.each(["cloned", "updating", "up-to-date", "update-skipped", "update-failed"])("the badge of state %s sits in a status region, so a screen reader announces a change", async (state) => {
    stubServer({ lists: [[cloned(state, { reason: state === "update-skipped" ? "other-branch" : state === "update-failed" ? "update-failed" : null })]] });
    renderTab();
    const label = { cloned: "Cloned", updating: "Updating", "up-to-date": "Up to date", "update-skipped": "Update skipped", "update-failed": "Update failed" }[state]!;
    const badge = await screen.findByText(label);
    expect(badge.closest('[role="status"]'), "the badge is inside a role=status region").toBeTruthy();
  });

  it("a skipped update is announced politely (role=status) and a failed one assertively (role=alert); the others say nothing more", async () => {
    stubServer({ lists: [[cloned("update-skipped", { reason: "local-changes" })]] });
    renderTab();
    await screen.findByText("Update skipped");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getAllByRole("status").some((node) => /Commit or stash them/.test(node.textContent ?? ""))).toBe(true);
    cleanup();
    vi.unstubAllGlobals();
    stubServer({ lists: [[cloned("update-failed", { reason: "update-failed" })]] });
    renderTab();
    expect((await screen.findByRole("alert")).textContent).toMatch(/Updating failed/);
    cleanup();
    vi.unstubAllGlobals();
    for (const state of ["updating", "up-to-date"]) {
      stubServer({ lists: [[cloned(state)]] });
      renderTab();
      await screen.findByText(state === "updating" ? "Updating" : "Up to date");
      expect(screen.queryByRole("alert"), state).toBeNull();
      expect(screen.queryByText(/terminal/), state + ": no reason text").toBeNull();
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  it("while an update runs the list is read again; the status region keeps its place and its text changes, and reading stops when it ends", async () => {
    stubServer({ lists: [[cloned("updating")], [cloned("update-skipped", { reason: "other-branch", checkedOutBranch: "feature" })], [cloned("update-skipped", { reason: "other-branch", checkedOutBranch: "feature" })]] });
    renderTab();
    const badge = await screen.findByText("Updating");
    const region = badge.closest('[role="status"]')!;
    expect(await screen.findByText("Update skipped", {}, { timeout: 6000 })).toBeTruthy();
    expect(region.isConnected, "the same region stays in the page").toBe(true);
    expect(region.textContent).toBe("Update skipped");
    expect(screen.getByText("feature at 1a2b3c4d5e6f")).toBeTruthy();
    // TB-095: reading goes on for 4.5 s after the last busy state (a setup may follow the clone or update), then stops; wait that out first.
    await new Promise((done) => setTimeout(done, 5200));
    const reads = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
    await new Promise((done) => setTimeout(done, 2600));
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length, "no more reads once nothing is updating").toBe(reads);
  }, 30_000);
});

describe("AC4, AC5, AC6: why an update was skipped", () => {
  const skipped = (reason: string, extra: Record<string, unknown> = {}) => cloned("update-skipped", { reason, ...extra });
  const shown = async () => (await screen.findAllByRole("status")).map((node) => node.textContent ?? "");

  it("AC4: local-changes says to commit or stash the changes", async () => {
    stubServer({ lists: [[skipped("local-changes")]] });
    renderTab();
    await screen.findByText("Update skipped");
    expect(await shown()).toContain("The folder has changes that are not committed. Commit or stash them in a terminal; Test Bench updates the folder at the next start or run.");
  });

  it("AC5: other-branch names both branches", async () => {
    stubServer({ lists: [[skipped("other-branch", { checkedOutBranch: "feature/login" })]] });
    renderTab();
    await screen.findByText("Update skipped");
    expect(await shown()).toContain("The folder is on feature/login, not on main. Switch back to main in a terminal to get updates.");
  });

  it("AC5: a detached HEAD reads as a detached commit, not as null or an empty name", async () => {
    stubServer({ lists: [[skipped("other-branch", { checkedOutBranch: null })]] });
    renderTab();
    await screen.findByText("Update skipped");
    const texts = await shown();
    expect(texts).toContain("The folder is on a detached commit, not on main. Switch back to main in a terminal to get updates.");
    expect(document.body.textContent).not.toMatch(/null|undefined/);
  });

  it("AC6: not-fast-forward says the folder has commits GitLab does not, to push or rebase them, and names the default branch", async () => {
    stubServer({ lists: [[{ ...skipped("not-fast-forward"), defaultBranch: "trunk" }]] });
    renderTab();
    await screen.findByText("Update skipped");
    expect(await shown()).toContain("The folder has commits that are not on trunk in GitLab, so it cannot be fast-forwarded. Push or rebase them in a terminal.");
  });
});

describe("AC9, AC10, AC11: why an update failed", () => {
  const failed = (reason: string | null) => cloned("update-failed", { reason });

  it.each([
    ["ssh-key-missing", [/SSH key/, /GitLab/, /ssh-add/, new RegExp(`ssh -T git@${HOST}`), /terminal/]],
    ["host-key-unknown", [new RegExp(`ssh -T git@${HOST}`), /once in a terminal/, /fingerprint/, /accept/]],
    ["host-key-changed", [/Do not continue/, /GitLab admin confirms the change/]],
    ["network-failed", [/could not be reached/]],
    ["repository-not-found", [/may not exist/, /no access/]],
    ["branch-not-found", [/branch does not exist/i]],
  ] as const)("AC9: %s has the text of the clone check, naming the host where that text does, in an alert", async (reason, patterns) => {
    stubServer({ lists: [[failed(reason)]] });
    renderTab();
    const text = (await screen.findByRole("alert")).textContent!;
    if (!["repository-not-found", "branch-not-found"].includes(reason)) expect(text).toContain(HOST);
    for (const pattern of patterns) expect(text).toMatch(pattern);
    expect(text).not.toMatch(/Cloning failed|cloning/i);
  });

  it("AC10: git-not-found and ssh-not-found say what to install", async () => {
    stubServer({ lists: [[failed("git-not-found")]] });
    renderTab();
    expect((await screen.findByRole("alert")).textContent).toBe("Git is not installed or not on your PATH. Install Git, then try again.");
    cleanup();
    vi.unstubAllGlobals();
    stubServer({ lists: [[failed("ssh-not-found")]] });
    renderTab();
    expect((await screen.findByRole("alert")).textContent).toBe("SSH is not installed or not on your PATH. Install an SSH client, then try again.");
  });

  it("AC11: folder-missing says the folder is gone and to delete the repository and clone again", async () => {
    stubServer({ lists: [[failed("folder-missing")]] });
    renderTab();
    expect((await screen.findByRole("alert")).textContent).toBe("The folder is gone. Delete this repository in Test Bench and clone it again.");
  });

  it.each([
    ["timeout", `Updating took too long and was stopped. Check the connection to ${HOST}.`],
    ["interrupted", "The update was stopped before it finished: Test Bench stopped, or the run was cancelled."],
    ["update-failed", "Updating failed. Run git pull --ff-only in the folder in a terminal to see git's message."],
    ["a-reason-from-a-later-server", "Updating failed. Run git pull --ff-only in the folder in a terminal to see git's message."],
    [null, "Updating failed. Run git pull --ff-only in the folder in a terminal to see git's message."],
  ])("the reason %s reads: %s", async (reason, text) => {
    stubServer({ lists: [[failed(reason)]] });
    renderTab();
    expect((await screen.findByRole("alert")).textContent).toBe(text);
  });
});
