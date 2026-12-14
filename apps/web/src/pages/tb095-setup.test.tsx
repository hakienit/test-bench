import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { ProjectPage } from "./project";
import { SettingsPage } from "./settings";

// TB-095 criteria 18, 19 (dialog), 33 (the repository row in every state), 29/40 (the buttons) and 41 (the Settings switch).
// The texts are the plan's table (private/specs/TB-095-plan.md, task T2), verbatim. The server side is tb095-setup.test.ts.

const P = "22222222-2222-4222-8222-222222222222";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const setupView = (extra: Record<string, unknown> = {}) => ({
  state: "none", reason: null, detail: null, scripts: null, warning: null, progress: null, output: [], automatic: false, updatedAt: null, ...extra,
});
const cloneView = { url: "git@gitlab.example.com:g/web.git", host: "gitlab.example.com", branch: null, state: "cloned", reason: null, progress: null, checkedOutBranch: "main", commit: "1a2b3c4d5e6f", updatedAt: null };
const repo = (setup?: Record<string, unknown>, clone = true) => ({
  id: "r1", projectId: P, name: "web", location: "/code/web", defaultBranch: "main", protectedBranches: [], ...(clone && { clone: cloneView }), ...(setup && { setup: setupView(setup) }),
});

interface Options {
  /** Successive answers of the repository list; the last repeats. */
  lists?: unknown[][];
  autoSetup?: boolean;
  /** The answer of POST setup; default 200 with the repository setting up. */
  setupReply?: Response;
  putReply?: Response;
}

function stubServer(options: Options = {}) {
  const calls: Array<{ call: string; body: unknown }> = [];
  const lists = options.lists ?? [[repo({})]];
  let listed = 0;
  let autoSetup = options.autoSetup ?? true;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (method !== "GET") calls.push({ call: method + " " + path, body });
      if (path === "/me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/projects/" + P) return reply(200, PROJECT);
      if (path === "/health") return reply(200, { version: "0.1.0", dataDir: "/data", vault: "keystore" });
      if (path === "/settings/repository-setup" && method === "GET") return reply(200, { autoSetup });
      if (path === "/settings/repository-setup" && method === "PUT") {
        if (options.putReply) return options.putReply.clone();
        autoSetup = body.autoSetup;
        return reply(200, { autoSetup });
      }
      if (path === "/repositories/r1/setup" && method === "POST") return options.setupReply?.clone() ?? reply(200, repo({ state: "setting-up" }));
      if (path === "/repositories/r1/setup/cancel" && method === "POST") return reply(200, repo({ state: "setting-up" }));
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

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const RAW_CODES = /browsers-skipped|install-failed|package-manager-not-found|unsupported-lockfile|no-lockfile|browsers-failed|folder-missing|setup-failed|setting-up|"interrupted"/;

// [label, repository, the sentence, role of the sentence's element, Cancel shown, "Last 50 lines" shown]
const STATES: Array<[string, ReturnType<typeof repo>, string | RegExp, "status" | "alert" | "either", boolean, boolean]> = [
  ["none, automatic, a clone", repo({ state: "none", automatic: true }), "Not set up.", "either", false, false],
  ["none, automatic off, a clone", repo({ state: "none", automatic: false }), "Not set up. Press Set up to install its dependencies.", "either", false, false],
  ["none, a typed folder", repo({ state: "none", automatic: false }, false), "Not set up. Press Set up to install its dependencies.", "either", false, false],
  ["setting up, dependencies", repo({ state: "setting-up", progress: { step: "dependencies", tool: "pnpm", line: "Progress: resolved 7" } }), "Installing dependencies with pnpm", "either", true, false],
  ["setting up, dependencies with npm", repo({ state: "setting-up", progress: { step: "dependencies", tool: "npm", line: null } }), "Installing dependencies with npm", "either", true, false],
  ["setting up, browsers", repo({ state: "setting-up", progress: { step: "browsers", tool: null, line: "Downloading chromium 41%" } }), "Installing browsers", "either", true, false],
  ["installed without scripts", repo({ state: "installed", scripts: false }), "Set up without install scripts.", "either", false, false],
  ["installed, scripts ran", repo({ state: "installed", scripts: true }), "Set up (install scripts ran).", "either", false, false],
  ["installed with the browsers warning", repo({ state: "installed", scripts: false, warning: "browsers-failed", output: ["Failed to download chromium"] }), "Set up, but Playwright chromium failed to install. Press Set up again to retry.", "either", false, true],
  ["installed, Playwright skipped", repo({ state: "installed", scripts: false, warning: "browsers-skipped" }), "Dependencies installed. Playwright browsers were not installed, because their installer is the repository's own program. Press Run install scripts if this project needs them.", "either", false, false],
  ["failed, pnpm not found", repo({ state: "failed", reason: "package-manager-not-found", detail: "pnpm" }), "pnpm was not found on this computer. Install pnpm (or enable corepack), then press Set up.", "either", false, false],
  ["failed, npm not found", repo({ state: "failed", reason: "package-manager-not-found", detail: "npm" }), "npm was not found on this computer. Install Node.js, then press Set up.", "either", false, false],
  ["failed, install failed", repo({ state: "failed", reason: "install-failed", output: ["ERR_PNPM_OUTDATED_LOCKFILE", "last line"] }), "The dependency install failed. Read the last lines below, fix the cause, then press Set up again.", "either", false, true],
  ["failed, timeout", repo({ state: "failed", reason: "timeout", output: ["still going"] }), "The install did not finish within 10 minutes and was stopped. Press Set up again.", "either", false, true],
  ["failed, interrupted", repo({ state: "failed", reason: "interrupted" }), "Test Bench stopped during the setup. Press Set up again.", "either", false, false],
  ["failed, folder missing", repo({ state: "failed", reason: "folder-missing" }), "The repository folder is missing.", "either", false, false],
  ["failed, setup failed", repo({ state: "failed", reason: "setup-failed" }), "The setup failed. Press Set up again.", "either", false, false],
  ["failed, a reason from a newer version", repo({ state: "failed", reason: "something-new" }), "The setup failed. Press Set up again.", "either", false, false],
  ["manual, no lockfile", repo({ state: "manual", reason: "no-lockfile" }), "No pnpm-lock.yaml or package-lock.json: install the dependencies in a terminal, then press Set up again.", "either", false, false],
  ["manual, yarn.lock", repo({ state: "manual", reason: "unsupported-lockfile", detail: "yarn.lock" }), "yarn.lock is not supported yet: install the dependencies in a terminal, then press Set up again.", "either", false, false],
  ["manual, bun.lock", repo({ state: "manual", reason: "unsupported-lockfile", detail: "bun.lock" }), "bun.lock is not supported yet: install the dependencies in a terminal, then press Set up again.", "either", false, false],
  ["manual, bun.lockb", repo({ state: "manual", reason: "unsupported-lockfile", detail: "bun.lockb" }), "bun.lockb is not supported yet: install the dependencies in a terminal, then press Set up again.", "either", false, false],
  ["cancelled", repo({ state: "cancelled" }), "Setup cancelled. node_modules may be incomplete; press Set up again.", "either", false, false],
];

describe("TB-095 AC33: the repository row in every state", () => {
  it.each(STATES)("%s: a badge and the sentence from the table as status or alert; Cancel only while setting up; no raw code", async (_label, repository, sentence, _role, cancel, disclosure) => {
    stubServer({ lists: [[repository]] });
    renderTab();
    const text = await screen.findByText(sentence);
    expect(["status", "alert"]).toContain(text.closest("[role]")?.getAttribute("role"));
    // Every state has a badge: a status region of its own besides the sentence.
    expect(screen.getAllByRole("status").length).toBeGreaterThanOrEqual(1);
    expect(!!screen.queryByRole("button", { name: /^Cancel$/ })).toBe(cancel);
    expect(!!screen.queryByText("Last 50 lines")).toBe(disclosure);
    expect(document.body.textContent).not.toMatch(RAW_CODES);
  });

  it("a failed setup is announced as an alert", async () => {
    stubServer({ lists: [[repo({ state: "failed", reason: "install-failed" })]] });
    renderTab();
    const text = await screen.findByText(/The dependency install failed\./);
    expect(text.closest("[role]")?.getAttribute("role")).toBe("alert");
  });

  it("the progress line shows while setting up and the output sits in a 'Last 50 lines' disclosure of a failure", async () => {
    stubServer({ lists: [[repo({ state: "setting-up", progress: { step: "dependencies", tool: "pnpm", line: "Progress: resolved 7" } })]] });
    renderTab();
    expect(await screen.findByText("Progress: resolved 7")).toBeTruthy();
    cleanup();
    stubServer({ lists: [[repo({ state: "failed", reason: "install-failed", output: ["ERR_PNPM_OUTDATED_LOCKFILE", "the last line"] })]] });
    renderTab();
    const summary = await screen.findByText("Last 50 lines");
    expect(summary.closest("details")).toBeTruthy();
    expect(within(summary.closest("details")!).getByText(/ERR_PNPM_OUTDATED_LOCKFILE/)).toBeTruthy();
    expect(within(summary.closest("details")!).getByText(/the last line/)).toBeTruthy();
  });

  it("the setup row is read again until the setup ends", async () => {
    stubServer({ lists: [[repo({ state: "setting-up", progress: { step: "dependencies", tool: "pnpm", line: null } })], [repo({ state: "installed", scripts: false })]] });
    renderTab();
    expect(await screen.findByText("Installing dependencies with pnpm")).toBeTruthy();
    expect(await screen.findByText("Set up without install scripts.", {}, { timeout: 8000 })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Cancel$/ })).toBeNull();
  }, 15_000);

  it("a hosted-style repository without a setup key shows no setup text", async () => {
    stubServer({ lists: [[repo(undefined)]] });
    renderTab();
    await screen.findByText("web");
    expect(screen.queryByText(/Not set up|Set up|Installing dependencies/)).toBeNull();
    expect(screen.queryByRole("button", { name: /^Set up/ })).toBeNull();
  });
});

describe("TB-095 the none text and the polling after the last busy state", () => {
  it("AC33: a state none reads 'Press Set up' whatever the switch says, except for a clone that sets itself up", async () => {
    for (const [repository, sentence] of [
      [repo({ state: "none", automatic: false }), "Not set up. Press Set up to install its dependencies."],
      [repo({ state: "none", automatic: false }, false), "Not set up. Press Set up to install its dependencies."],
      [repo({ state: "none", automatic: true }), "Not set up."],
    ] as const) {
      stubServer({ lists: [[repository]] });
      renderTab();
      expect((await screen.findByText(sentence)).textContent).toBe(sentence);
      cleanup();
    }
    stubServer({ lists: [[repo({ state: "none", automatic: false })]] });
    renderTab();
    await screen.findByText("Not set up. Press Set up to install its dependencies.");
    expect(document.body.textContent).not.toContain("automatic setup is off");
  });

  it("AC23: the list is read again after the clone ended and before the setup shows: the setup that follows the clone is seen", async () => {
    const cloning = { ...repo({ state: "none", automatic: true }), clone: { ...cloneView, state: "cloning", progress: "Connecting", commit: null } };
    stubServer({
      lists: [
        [cloning],
        // The clone ended; the setup has not started yet: nothing is busy in this answer.
        [repo({ state: "none", automatic: true })],
        [repo({ state: "setting-up", automatic: true, progress: { step: "dependencies", tool: "pnpm", line: null } })],
        [repo({ state: "installed", automatic: true, scripts: false })],
      ],
    });
    renderTab();
    await screen.findByText("web");
    expect(await screen.findByText("Installing dependencies with pnpm", {}, { timeout: 8000 })).toBeTruthy();
    expect(await screen.findByText("Set up without install scripts.", {}, { timeout: 8000 })).toBeTruthy();
  }, 30_000);
});

describe("TB-095 the buttons", () => {
  it("AC29: Set up (Set up again after a failure or a cancel) posts the setup without scripts; Cancel posts the cancel", async () => {
    const calls = stubServer({ lists: [[repo({ state: "none" })]] });
    renderTab();
    await userEvent.click(await screen.findByRole("button", { name: "Set up" }));
    await waitFor(() => expect(calls.map((c) => c.call)).toContain("POST /repositories/r1/setup"));
    expect(calls.find((c) => c.call === "POST /repositories/r1/setup")!.body ?? {}).not.toHaveProperty("scripts");
    cleanup();
    for (const setup of [{ state: "failed", reason: "install-failed" }, { state: "cancelled" }]) {
      stubServer({ lists: [[repo(setup)]] });
      renderTab();
      expect(await screen.findByRole("button", { name: "Set up again" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: /^Set up$/ })).toBeNull();
      cleanup();
    }
    const cancelCalls = stubServer({ lists: [[repo({ state: "setting-up", progress: { step: "dependencies", tool: "pnpm", line: null } })]] });
    renderTab();
    expect(screen.queryByRole("button", { name: /^Set up/ })).toBeNull();
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(cancelCalls.map((c) => c.call)).toContain("POST /repositories/r1/setup/cancel"));
  });

  it("AC29: a refused Set up (409 repository-busy) is shown as an alert and the row stays", async () => {
    stubServer({ lists: [[repo({ state: "none" })]], setupReply: reply(409, { error: "repository-busy" }) });
    renderTab();
    await userEvent.click(await screen.findByRole("button", { name: "Set up" }));
    const alerts = await screen.findAllByRole("alert");
    expect(alerts.some((alert) => /busy|running|wait/i.test(alert.textContent ?? ""))).toBe(true);
    expect(screen.getByRole("button", { name: "Set up" })).toBeTruthy();
  });

  it("AC18: Run install scripts on a set up without scripts asks first; Cancel in the dialog sends nothing", async () => {
    const calls = stubServer({ lists: [[repo({ state: "installed", scripts: false })]] });
    renderTab();
    await userEvent.click(await screen.findByRole("button", { name: "Run install scripts" }));
    const dialog = await screen.findByRole("dialog", { name: "Run install scripts?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls).toEqual([]);
  });

  it("AC19: the dialog names the risk; confirming posts the setup with scripts:true", async () => {
    const calls = stubServer({ lists: [[repo({ state: "installed", scripts: false })]] });
    renderTab();
    await userEvent.click(await screen.findByRole("button", { name: "Run install scripts" }));
    const dialog = await screen.findByRole("dialog", { name: "Run install scripts?" });
    expect(dialog.textContent).toContain("Install scripts, the repository's own setup code and the Playwright browser installer run as you, on this computer, with access to your files and keys. Run them only if you trust this repository and every dependency of it.");
    expect(calls).toEqual([]);
    await userEvent.click(within(dialog).getByRole("button", { name: "Run install scripts" }));
    await waitFor(() => expect(calls.map((c) => c.call)).toEqual(["POST /repositories/r1/setup"]));
    expect(calls[0]!.body).toEqual({ scripts: true });
  });

  it("AC19: Run install scripts is offered after an install without scripts, a failure and a cancel, not after a run with scripts or while setting up", async () => {
    for (const [setup, offered] of [
      [{ state: "installed", scripts: false }, true],
      [{ state: "failed", reason: "install-failed" }, true],
      [{ state: "cancelled" }, true],
      [{ state: "installed", scripts: true }, false],
      [{ state: "setting-up", progress: null }, false],
      [{ state: "manual", reason: "no-lockfile" }, false],
    ] as const) {
      stubServer({ lists: [[repo(setup)]] });
      renderTab();
      await screen.findByText("web");
      await waitFor(() => expect(!!screen.queryByRole("button", { name: "Run install scripts" })).toBe(offered), { timeout: 3000 });
      cleanup();
    }
  });

  it("the row has no way to run scripts without the dialog: Set up never sends scripts", async () => {
    const calls = stubServer({ lists: [[repo({ state: "installed", scripts: false })]] });
    renderTab();
    await userEvent.click(await screen.findByRole("button", { name: "Set up again" }));
    await waitFor(() => expect(calls.length).toBe(1));
    expect(calls[0]!.body ?? {}).not.toHaveProperty("scripts");
  });
});

describe("TB-095 AC41: the Settings switch", () => {
  const renderSettings = () =>
    render(
      <MeProvider>
        <SettingsPage />
      </MeProvider>,
    );

  it("shows the switch on this computer, on by default, and saves a change", async () => {
    const calls = stubServer({ autoSetup: true });
    renderSettings();
    const toggle = await screen.findByLabelText("Set up repositories after cloning and updating");
    await waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(true));
    await userEvent.click(toggle);
    await waitFor(() => expect(calls.map((c) => c.call)).toContain("PUT /settings/repository-setup"));
    expect(calls.find((c) => c.call === "PUT /settings/repository-setup")!.body).toEqual({ autoSetup: false });
    await waitFor(() => expect((screen.getByLabelText("Set up repositories after cloning and updating") as HTMLInputElement).checked).toBe(false));
  });

  it("shows off when the server says off", async () => {
    stubServer({ autoSetup: false });
    renderSettings();
    const toggle = await screen.findByLabelText("Set up repositories after cloning and updating");
    await waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(false));
  });

  it("a refused save is shown as an alert", async () => {
    stubServer({ autoSetup: true, putReply: reply(500, { error: "boom" }) });
    renderSettings();
    await userEvent.click(await screen.findByLabelText("Set up repositories after cloning and updating"));
    expect((await screen.findAllByRole("alert")).length).toBeGreaterThan(0);
  });
});
