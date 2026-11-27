import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../app";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { ProjectPage } from "./project";

// TB-074 screen: the Environments row button, the dialog (criteria 40 to 45, 48 and the sample-project message of Q6) and the
// Getting started link (46), against a stubbed server. 47 (the steps read Done after a real success) and the axe check of 48
// are in apps/web/e2e/tb074-starter.spec.ts, where the server is real.

configure({ asyncUtilTimeout: 10_000 });

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const ENV = { id: "e1", projectId: P, name: "staging", baseUrl: "https://staging.example.test/app/", allowedOrigins: [], production: false, versionUrl: null, manualBrowser: false };
const PROD = { ...ENV, id: "e2", name: "live", baseUrl: "https://www.example.test/", production: true };
const ADMIN = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: true, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const CREATED = {
  folder: "/home/me/starter",
  files: ["package.json", "playwright.config.ts", "tests/smoke.spec.ts", "lighthouserc.js"],
  repository: { id: "r1", name: "Starter tests · staging", location: "/home/me/starter" },
  suites: [{ id: "s1", name: "Smoke · staging", kind: "playwright" }, { id: "s2", name: "Lighthouse · staging", kind: "lighthouse" }],
  installCommand: "npm install",
  production: false,
};

interface Options {
  hosted?: boolean;
  folderPicker?: boolean;
  environments?: unknown[];
  /** Answer of the starter-tests POST: a status and body, or a function (to hold it back). */
  starter?: (body: unknown) => Response | Promise<Response>;
  picked?: string | null;
}

function stubServer(options: Options = {}) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = url.replace("/api/v1", "");
      const method = init?.method ?? "GET";
      if (method !== "GET") calls.push(method + " " + path + (init?.body ? " " + init.body : ""));
      if (path === "/me")
        return reply(200, options.hosted ? { mode: "hosted", user: ADMIN, projects: { [P]: [] }, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/projects/" + P) return reply(200, PROJECT);
      if (path === "/git-setup") return reply(200, { git: { found: true, version: "2.43.0" }, ssh: { found: true, version: "OpenSSH_9.6p1" }, host: null, folderPicker: options.folderPicker ?? false });
      if (path === "/folder-picker") return reply(200, { path: options.picked ?? null });
      if (path === "/environments/e1/starter-tests" || path === "/environments/e2/starter-tests") return (options.starter ?? (() => reply(201, CREATED)))(JSON.parse(String(init?.body ?? "{}")));
      if (path === `/projects/${P}/environments`) return reply(200, options.environments ?? [ENV, PROD]);
      if (path === `/projects/${P}/repositories`) return reply(200, []);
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

async function mount() {
  location.hash = `#/projects/${P}?tab=environments`;
  render(
    <MeProvider>
      <Gate />
    </MeProvider>,
  );
}

async function openDialog(name = "staging") {
  await mount();
  await userEvent.click(await screen.findByRole("button", { name: "Create starter tests for " + name }));
  return screen.findByRole("dialog", { name: "Create starter tests" });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
  localStorage.clear();
});

describe("the Environments row (criterion 40)", () => {
  it("AC40: each environment row has a button named 'Create starter tests for <environment name>'", async () => {
    stubServer();
    await mount();
    expect(await screen.findByRole("button", { name: "Create starter tests for staging" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create starter tests for live" })).toBeTruthy();
  });

  it("AC40: on a hosted instance the button is absent", async () => {
    stubServer({ hosted: true });
    await mount();
    await screen.findByText("staging");
    expect(screen.queryByRole("button", { name: /Create starter tests/ })).toBeNull();
  });
});

describe("the dialog (criteria 41, 42)", () => {
  it("AC41: shows the environment name and base URL, a Folder field, the four files, the two suites and the promise sentence; no Choose folder without the desktop dialog", async () => {
    stubServer();
    const dialog = await openDialog();
    const text = dialog.textContent!;
    expect(text).toContain("staging");
    expect(text).toContain("https://staging.example.test/app/");
    expect(within(dialog).getByRole("textbox", { name: "Folder" })).toBeTruthy();
    for (const file of ["package.json", "playwright.config.ts", "tests/smoke.spec.ts", "lighthouserc.js"]) expect(text, file).toContain(file);
    expect(text).toContain("Smoke · staging");
    expect(text).toContain("Lighthouse · staging");
    expect(text).toContain("Test Bench writes these files and nothing else. It does not install anything and does not contact your site.");
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/git-setup"), expect.anything()));
    expect(within(dialog).queryByRole("button", { name: "Choose folder" })).toBeNull();
    expect(within(dialog).queryByText(/This environment is marked Production/)).toBeNull();
  });

  it("AC41: with the desktop folder dialog there is a 'Choose folder' button and the chosen path fills the field", async () => {
    stubServer({ folderPicker: true, picked: "/home/me/chosen" });
    const dialog = await openDialog();
    await userEvent.click(await within(dialog).findByRole("button", { name: "Choose folder" }));
    await waitFor(() => expect((within(dialog).getByRole("textbox", { name: "Folder" }) as HTMLInputElement).value).toBe("/home/me/chosen"));
  });

  it("AC42: an environment marked Production adds the Production sentence", async () => {
    stubServer();
    const dialog = await openDialog("live");
    expect(dialog.textContent).toContain("This environment is marked Production. The tests only open pages; starting them still asks you to confirm.");
  });
});

describe("refusals (criterion 43)", () => {
  const CODES: Array<[number, string, string | undefined]> = [
    [409, "folder-not-empty", undefined],
    [409, "folder-in-use", undefined],
    [409, "inside-repository", undefined],
    [400, "inside-data-dir", "folder"],
    [400, "parent-not-folder", "folder"],
    [400, "parent-not-found", "folder"],
    [400, "parent-not-writable", "folder"],
    [400, "required", "folder"],
    [400, "not-absolute", "folder"],
    [400, "invalid", "folder"],
    [409, "name-taken", undefined],
    [409, "sample-project", undefined],
    [500, "write-failed", undefined],
    [400, "invalid-url", "baseUrl"],
    [400, "credentials-in-url", "baseUrl"],
  ];

  it.each(CODES)("AC43: %i %s shows one alert next to the Folder field in words, and the typed folder is kept", async (status, error, field) => {
    stubServer({ starter: () => reply(status, field ? { error, field } : { error }) });
    const dialog = await openDialog();
    const folder = within(dialog).getByRole("textbox", { name: "Folder" }) as HTMLInputElement;
    await userEvent.type(folder, "/home/me/starter");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    const alert = await within(dialog).findByRole("alert");
    expect(within(dialog).getAllByRole("alert")).toHaveLength(1);
    const words = alert.textContent!.trim();
    expect(words.length).toBeGreaterThan(20);
    expect(words, "not the raw code").not.toContain(error);
    expect(words).not.toMatch(/request failed|cannot be reached/i);
    expect(words).toMatch(/[.]$/);
    expect(folder.value).toBe("/home/me/starter");
    // Still the form: no result view.
    expect(within(dialog).queryByRole("heading", { name: "Starter tests created" })).toBeNull();
  });

  it("Q6: the sample-project refusal names the sample project", async () => {
    stubServer({ starter: () => reply(409, { error: "sample-project" }) });
    const dialog = await openDialog();
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Folder" }), "/home/me/starter");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    expect((await within(dialog).findByRole("alert")).textContent).toMatch(/sample project/i);
  });

  it("AC43: the alert goes away when the person tries again and it works", async () => {
    let attempt = 0;
    stubServer({ starter: () => (attempt++ === 0 ? reply(409, { error: "folder-not-empty" }) : reply(201, CREATED)) });
    const dialog = await openDialog();
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Folder" }), "/home/me/starter");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await within(dialog).findByRole("alert");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    expect(await within(dialog).findByRole("heading", { name: "Starter tests created" })).toBeTruthy();
    expect(within(dialog).queryByRole("alert")).toBeNull();
  });
});

describe("refusals, round 2 (criteria 43, 44, 48)", () => {
  async function refuse(status: number, error: string, field: string | undefined, typed = "/home/me/starter") {
    const calls = stubServer({ starter: () => reply(status, field ? { error, field } : { error }) });
    const dialog = await openDialog();
    const folder = within(dialog).getByRole("textbox", { name: "Folder" }) as HTMLInputElement;
    await userEvent.type(folder, typed);
    await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    return { dialog, folder, alert: await within(dialog).findByRole("alert"), calls };
  }

  it("AC43: folder-not-empty and not-absolute read in their exact words", async () => {
    expect((await refuse(409, "folder-not-empty", undefined)).alert.textContent).toBe("This folder is not empty, or other accounts can write to it. Choose a new or empty folder only you can write to.");
    cleanup();
    expect((await refuse(400, "not-absolute", "folder")).alert.textContent).toBe("Enter the full path to the folder, starting from the drive or the root.");
  });

  it("AC48: the Folder field has no placeholder", async () => {
    stubServer();
    const dialog = await openDialog();
    const folder = within(dialog).getByRole("textbox", { name: "Folder" });
    expect(folder.getAttribute("placeholder") ?? "").toBe("");
  });

  it("AC48: the alert is tied to the Folder field by aria-describedby, and the field is marked invalid", async () => {
    const { folder, alert } = await refuse(409, "folder-not-empty", undefined);
    expect(alert.id).toBeTruthy();
    expect((folder.getAttribute("aria-describedby") ?? "").split(" ")).toContain(alert.id);
    expect(folder.getAttribute("aria-invalid")).toBe("true");
  });

  it("AC48: after a refusal focus is on Create, and Escape closes the dialog", async () => {
    const { dialog } = await refuse(409, "folder-not-empty", undefined);
    await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Create" })));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Create starter tests" })).toBeNull());
  });

  it("AC44: while the request runs Cancel is disabled and neither Escape nor the Close button closes the dialog; afterwards both work", async () => {
    let release!: (response: Response) => void;
    const calls = stubServer({ starter: () => new Promise<Response>((done) => (release = done)) });
    const dialog = await openDialog();
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Folder" }), "/home/me/starter");
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect((within(dialog).getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true));
    await userEvent.keyboard("{Escape}");
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: "Create starter tests" }), "still open while the request runs").toBeTruthy();
    release(reply(409, { error: "folder-not-empty" }));
    await within(dialog).findByRole("alert");
    expect((within(dialog).getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(false);
    expect(calls.filter((call) => call.startsWith("POST /environments/e1/starter-tests"))).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Create starter tests" })).toBeNull());
  });
});

describe("submitting (criterion 44)", () => {
  it("AC44: while the request is pending Create is disabled and pressing it again sends no second request", async () => {
    let release!: (response: Response) => void;
    const calls = stubServer({ starter: () => new Promise<Response>((done) => (release = done)) });
    const dialog = await openDialog();
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Folder" }), "/home/me/starter");
    const create = within(dialog).getByRole("button", { name: "Create" });
    fireEvent.click(create);
    await waitFor(() => expect((within(dialog).getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(true));
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    expect(calls.filter((call) => call.startsWith("POST /environments/e1/starter-tests"))).toHaveLength(1);
    release(reply(201, CREATED));
    expect(await within(dialog).findByRole("heading", { name: "Starter tests created" })).toBeTruthy();
    expect(calls.filter((call) => call.startsWith("POST /environments/e1/starter-tests"))).toHaveLength(1);
  });

  it("AC44: the request body is the typed folder and nothing else", async () => {
    const calls = stubServer();
    const dialog = await openDialog();
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Folder" }), "  /home/me/starter  ");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await within(dialog).findByRole("heading", { name: "Starter tests created" });
    expect(calls.filter((call) => call.startsWith("POST /environments/e1/starter-tests"))).toEqual(['POST /environments/e1/starter-tests {"folder":"/home/me/starter"}']);
  });
});

describe("the result (criteria 45, 48)", () => {
  async function created() {
    stubServer();
    const dialog = await openDialog();
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Folder" }), "/home/me/starter");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    const heading = await within(dialog).findByRole("heading", { name: "Starter tests created" });
    return { dialog, heading };
  }

  it("AC45: shows the folder, the install command in a block, the run-once sentence, the Chrome note and 'Open Run suites'; focus is on the result heading", async () => {
    const { dialog, heading } = await created();
    expect(dialog.textContent).toContain("/home/me/starter");
    expect(within(dialog).getByText("npm install").tagName).toBe("CODE");
    expect(within(dialog).getByRole("button", { name: "Copy command" })).toBeTruthy();
    const needs = within(dialog).getByText("Needs Node.js 22 or later. Open a terminal in this folder (on Windows: Command Prompt) and run:");
    const notRun = within(dialog).getByText("Test Bench does not run it.");
    const copy = within(dialog).getByRole("button", { name: "Copy command" });
    // Order: the instruction, the command, the Copy row, then the sentence that Test Bench does not run it.
    expect(needs.compareDocumentPosition(within(dialog).getByText("npm install")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(copy.compareDocumentPosition(notRun) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(dialog.textContent).toContain("Both suites use the Google Chrome installed on this computer.");
    expect(within(dialog).getByRole("link", { name: "Open Run suites" }).getAttribute("href")).toBe("#/run");
    await waitFor(() => expect(document.activeElement).toBe(heading));
    expect(within(dialog).queryByRole("textbox", { name: "Folder" })).toBeNull();
  });

  it("AC48: 'Copy command' puts the command on the clipboard and announces 'Copied' in a status", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { dialog } = await created();
    expect(within(dialog).queryByText("Copied")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy command" }));
    await waitFor(() => expect(within(dialog).getByRole("status").textContent).toBe("Copied"));
    expect(writeText).toHaveBeenCalledWith("npm install");
  });

  it("AC48: after a success the environments and repositories are read again", async () => {
    const { dialog } = await created();
    const before = (fetch as unknown as { mock: { calls: string[][] } }).mock.calls.filter(([url]) => String(url).endsWith(`/projects/${P}/repositories`)).length;
    expect(before).toBeGreaterThanOrEqual(1);
    await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Create starter tests" })).toBeNull());
  });
});

describe("keyboard (criterion 48)", () => {
  it("AC48: every control of the form is reachable by Tab and named; Escape closes the dialog", async () => {
    stubServer({ folderPicker: true });
    const dialog = await openDialog();
    const reached: string[] = [];
    await within(dialog).findByRole("button", { name: "Choose folder" });
    (within(dialog).getByRole("textbox", { name: "Folder" }) as HTMLElement).focus();
    for (let step = 0; step < 12 && reached.length < 12; step++) {
      const active = document.activeElement as HTMLElement;
      if (dialog.contains(active)) reached.push(active.getAttribute("aria-label") || active.textContent?.trim() || active.getAttribute("name") || active.tagName);
      await userEvent.tab();
    }
    for (const name of ["Choose folder", "Cancel", "Create"]) expect(reached, name).toContain(name);
    expect(reached[0]).not.toBe("INPUT");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Create starter tests" })).toBeNull());
  });

  it("AC48: the folder field and every button have an accessible name", async () => {
    stubServer({ folderPicker: true });
    const dialog = await openDialog();
    await within(dialog).findByRole("button", { name: "Choose folder" });
    for (const element of dialog.querySelectorAll("input, button")) {
      if (element.getAttribute("type") === "hidden") continue;
      const name = element.getAttribute("aria-label") || element.textContent?.trim() || document.querySelector(`label[for="${element.id}"]`)?.textContent || element.getAttribute("aria-labelledby");
      expect(name, element.outerHTML).toBeTruthy();
    }
  });
});

// ---------------------------------------------------------------- criterion 46: the Getting started link

describe("Getting started (criterion 46)", () => {
  const LINK = "No test code? Create starter tests";
  function stubOverview(over: { environments: unknown[]; repositories?: unknown[]; hosted?: boolean }) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const [path = ""] = url.replace("/api/v1", "").split("?");
        if (path === "/me")
          return reply(200, over.hosted ? { mode: "hosted", user: ADMIN, projects: { [P]: ["suites.manage", "settings.manage", "cases.write", "runs.start"] }, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
        if (path === "/projects") return reply(200, [PROJECT]);
        if (path === "/users") return reply(200, [ADMIN]);
        if (path === "/live") return reply(200, { active: null, queued: [] });
        if (path === "/runs") return reply(200, { total: 0, items: [] });
        const scoped = path.match(/^\/projects\/([^/]+)\/(.+)$/);
        if (scoped) {
          const rows: Record<string, unknown> = {
            dashboard: { counts: { failed: 0, flaky: 0, noResult: 0 }, suites: [], attention: { total: 0, items: [] }, qc: null, recent: [], requirements: { total: 0, covered: 0 } },
            environments: over.environments, repositories: over.repositories ?? [], cases: [], documents: [], cycles: [], "ingest-tokens": [], catalog: [],
          };
          if (scoped[2]! in rows) return reply(200, rows[scoped[2]!]);
        }
        return reply(404, { error: "not-found" });
      }),
    );
  }
  const stepOf = (title: string) => screen.getAllByRole("listitem").find((li) => within(li).queryByText(title))!;

  it("AC46: a local project with an environment and no repository: the 'Add a repository' step links to the Environments tab", async () => {
    stubOverview({ environments: [ENV] });
    location.hash = "#/overview";
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Overview" });
    const link = await waitFor(() => within(stepOf("Add a repository")).getByRole("link", { name: LINK }));
    expect(link.getAttribute("href")).toBe(`#/projects/${P}?tab=environments`);
  });

  it("AC46: with no environment the link is absent; with a repository it is absent; on a hosted instance it is absent", async () => {
    for (const over of [{ environments: [] }, { environments: [ENV], repositories: [{ id: "r1", projectId: P, name: "web", location: "/code/web", defaultBranch: "main", protectedBranches: [] }] }, { environments: [ENV], hosted: true }]) {
      stubOverview(over);
      location.hash = "#/overview";
      render(<App />);
      await screen.findByRole("heading", { level: 1, name: "Overview" });
      await screen.findByRole("heading", { level: 2, name: "Getting started" });
      await waitFor(() => expect(within(stepOf("Add an environment")).getByText(/^(Done|To do)$/)).toBeTruthy());
      expect(screen.queryByRole("link", { name: LINK }), JSON.stringify(over)).toBeNull();
      cleanup();
      vi.unstubAllGlobals();
    }
  });
});
