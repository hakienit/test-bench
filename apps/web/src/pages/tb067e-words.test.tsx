import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../app";
import { MESSAGES } from "../api";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { navGroups } from "../shell/nav";
import { SearchPalette } from "../shell/search";
import { CasesPage } from "./cases";
import { DocumentsPage } from "./documents";
import { ImportPage } from "./import";
import { BrowserOnlyNotice, } from "./manual-browser";
import { ManualPage } from "./manual";
import { ProposalQueue } from "./proposal-queue";
import { RunSuitesPage } from "./run-suites";
import { SettingsPage } from "./settings";

// TB-067 slice e on screen: criteria 69-71, 74-76, 80, 81, 83-84 (the search palette) and 89, from the spec's wording
// (spelled out here, not imported). Hosted counterparts sit beside each. A text that must be absent is asserted only
// after a request that comes later than the data has rendered, so it does not pass on a loading state.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const USER = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const reply = (status: number, body?: unknown) => (body === undefined ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
const hostedMe = (permissions: string[]) => ({ mode: "hosted", user: USER, projects: { [P]: permissions }, permissions: [] });

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body?: any;
}
type Handler = (call: Call) => Response | undefined | Promise<Response | undefined>;
/** Local unless `me` is given. Every request is recorded; `handler` answers first, then the defaults of a fresh instance. */
function stub(handler: Handler = () => undefined, me: unknown = { mode: "local", user: null, projects: null, permissions: [] }) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url, "http://localhost");
      const call: Call = { method: init?.method ?? "GET", path: parsed.pathname.replace("/api/v1", ""), query: parsed.searchParams, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined };
      calls.push(call);
      const routed = await handler(call);
      if (routed) return routed;
      if (call.path === "/me") return reply(200, me);
      if (call.path === "/projects") return reply(200, [PROJECT]);
      if (call.path === "/projects/" + P) return reply(200, PROJECT);
      if (call.path === "/live") return reply(200, { active: null, queued: [] });
      if (call.path === `/projects/${P}/dashboard`) return reply(200, { counts: { failed: 0, flaky: 0, noResult: 0 }, suites: [], attention: { total: 0, items: [] }, qc: null, recent: [], requirements: { total: 0, covered: 0 } });
      if (call.path.endsWith("/summary")) return reply(404, { error: "not-found" });
      return reply(200, []);
    }),
  );
  return calls;
}

/** Like the app's Gate: a page mounts once /me has answered, so `can()` is not the local "yes" of the first render. */
function AfterMe({ children }: { children: ReactNode }) {
  return useMe().me ? <>{children}</> : null;
}
const mount = (page: ReactNode) =>
  render(
    <MeProvider>
      <AfterMe>
        <ProjectProvider>{page}</ProjectProvider>
      </AfterMe>
    </MeProvider>,
  );

// jsdom has no scrollIntoView; the case list calls it when the current case changes.
Element.prototype.scrollIntoView = () => {};

beforeEach(() => {
  location.hash = "";
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
  localStorage.clear();
});

const SUITE = {
  id: "s1", projectId: P, name: "Unit", kind: "vitest", repositoryId: null, workingDir: "", environmentId: null, targets: [{ id: "all", label: "all", args: [] }],
  env: {}, secretNames: [], originKeys: [], scriptPin: null, timeoutMinutes: 10,
};
const REPOSITORY = { id: "repo1", projectId: P, name: "web" };
const environment = (id: string, name: string) => ({ id, projectId: P, name, baseUrl: "https://" + name + ".example.com", allowedOrigins: [], production: false, versionUrl: null, manualBrowser: false });

// ---------------------------------------------------------------- 69-71 Add suite and the plan panel

describe("Add suite", () => {
  const route = (environments: unknown[], created: Call[] = []): Handler => (call) => {
    if (call.path === `/projects/${P}/suites` && call.method === "GET") return reply(200, [SUITE]);
    if (call.path === `/projects/${P}/suites` && call.method === "POST") return (created.push(call), reply(201, { ...SUITE, id: "s2" }));
    if (call.path === `/projects/${P}/environments`) return reply(200, environments);
    if (call.path === `/projects/${P}/repositories`) return reply(200, [REPOSITORY]);
    return undefined;
  };
  const open = async () => {
    mount(<RunSuitesPage />);
    await screen.findByRole("checkbox", { name: /Unit/ });
    await userEvent.click(screen.getByRole("button", { name: "Add suite" }));
    return screen.findByRole("dialog", { name: "Add suite" });
  };
  // The select's button, not the (?) tip that carries the same words.
  const defaultEnvironment = (dialog: HTMLElement) => within(dialog).getAllByRole("button", { name: /Default environment/ }).find((button) => !button.hasAttribute("data-help-tip"))!;
  /** Press the select and list its options: proves the list has loaded, which a bare read of the button does not. */
  const options = async (dialog: HTMLElement) => {
    await userEvent.click(defaultEnvironment(dialog));
    const names = (await screen.findAllByRole("option")).map((option) => option.textContent);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    return names;
  };

  const TIPS: Array<[string, string]> = [
    ["Tool", "The test tool the project already uses. Test Bench starts it for you; there is no command to type."],
    ["Working directory", "The folder inside the repository where the command runs. Leave it empty for the repository's root."],
    ["Default environment", "The environment whose base URL and allowed origins this suite uses by default. You can pick another when you start a run."],
    ["Targets", 'Parts of the suite to run, one per line as "id: arguments". Keep the default "all:" to run everything; add lines such as "auth: --project auth" to run one part.'],
    ["Variables", "Plain settings given to the test run, one KEY=value per line. Everyone on the project can read them, so never put a password here: use a secret."],
    ["Secrets the run receives", "Names of project secrets the run may read as environment variables. Values stay encrypted and are never shown. Add the secret first on the Secrets tab."],
    ["URL keys", "Names of variables that hold a URL, for example API_URL. Before the run each URL must be inside the environment's allowed origins, or the run is refused."],
    ["Pinned package script", "Optional safety check. Name a package script and the command it must contain; if someone changes the script, the run is refused."],
  ];

  it("AC69: Tool, Working directory, Default environment, Targets, Variables, Secrets the run receives, URL keys and Pinned package script each have a (?) tip with the spec text", async () => {
    stub(route([environment("e1", "staging")]));
    const dialog = await open();
    for (const [label, text] of TIPS) {
      await userEvent.click(within(dialog).getByRole("button", { name: new RegExp("^Help: " + label) }));
      const tip = await screen.findByRole("dialog", { name: new RegExp("^Help: " + label) });
      expect(tip.textContent, label).toBe(text);
      expect(text.length, label).toBeLessThanOrEqual(240);
      expect(tip.textContent, label).not.toMatch(/this computer|terminal/i);
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog", { name: new RegExp("^Help: " + label) })).toBeNull());
      expect(screen.getByRole("dialog", { name: "Add suite" }), "the dialog stays open").toBeTruthy();
    }
  });

  it("AC70: exactly one environment is preselected as the default environment, and the new suite is saved with it", async () => {
    const created: Call[] = [];
    stub(route([environment("e1", "staging")], created));
    const dialog = await open();
    // The environment list arrives after the dialog opens; wait for it, then read the value.
    await waitFor(() => expect(defaultEnvironment(dialog).textContent).toContain("staging"));
    expect(await options(dialog)).toEqual(["None", "staging"]);
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "Smoke");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add suite" }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]!.body.environmentId).toBe("e1");
  });

  it("AC70: two environments start at None and the suite is saved with no environment", async () => {
    const created: Call[] = [];
    stub(route([environment("e1", "staging"), environment("e2", "qa")], created));
    const dialog = await open();
    expect(await options(dialog)).toEqual(["None", "staging", "qa"]);
    expect(defaultEnvironment(dialog).textContent).toContain("None");
    expect(defaultEnvironment(dialog).textContent).not.toMatch(/staging|qa/);
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "Smoke");
    await userEvent.click(within(dialog).getByRole("button", { name: "Add suite" }));
    await waitFor(() => expect(created).toHaveLength(1));
    expect(created[0]!.body.environmentId).toBeNull();
  });

  it("AC70: no environment starts at None", async () => {
    stub(route([]));
    const dialog = await open();
    expect(await options(dialog)).toEqual(["None"]);
    expect(defaultEnvironment(dialog).textContent).toContain("None");
  });

  it("AC70: editing a suite that has no environment keeps None even when the project has exactly one", async () => {
    stub((call) => (call.path === `/projects/${P}/suites` && call.method === "GET" ? reply(200, [{ ...SUITE, environmentId: null }]) : route([environment("e1", "staging")])(call)));
    mount(<RunSuitesPage />);
    await screen.findByRole("checkbox", { name: /Unit/ });
    await userEvent.click(screen.getByRole("button", { name: "More for Unit" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /Edit/ }));
    const dialog = await screen.findByRole("dialog", { name: "Edit Unit" });
    expect(await options(dialog)).toEqual(["None", "staging"]);
    expect(defaultEnvironment(dialog).textContent).toContain("None");
  });

  it("AC71: Workers and Retries start with 'Tool default' (not 'Config') and a tip says what it means", async () => {
    stub(route([]));
    mount(<RunSuitesPage />);
    await userEvent.click(await screen.findByRole("checkbox", { name: /Unit/ }));
    expect(screen.queryByText("Config")).toBeNull();
    expect(screen.queryByRole("radio", { name: "Config" })).toBeNull();
    expect(screen.getAllByRole("radio", { name: "Tool default" })).toHaveLength(2);
    const texts = new Set<string>();
    for (const tip of screen.getAllByRole("button", { name: /^Help: (Workers|Retries|Tool default)/ })) {
      await userEvent.click(tip);
      texts.add((await screen.findByRole("dialog", { name: tip.getAttribute("aria-label")! })).textContent!);
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog", { name: tip.getAttribute("aria-label")! })).toBeNull());
    }
    expect([...texts]).toEqual(["Uses the number set in the test tool's own config file."]);
  });
});

// ---------------------------------------------------------------- 74 the name that is not saved yet

describe("AC74: Settings, Your name", () => {
  const settings = (state: { name: string | null; suggested: string }, puts: Call[] = []): Handler => (call) => {
    if (call.path === "/tester" && call.method === "GET") return reply(200, state);
    if (call.path === "/tester" && call.method === "PUT") return (puts.push(call), (state.name = call.body.name), reply(200, { name: call.body.name }));
    return undefined;
  };
  const NOTE = 'Not saved yet. Press Save to use "hakie" on your results and case changes.';

  it("with no saved name the note says so and the field is empty, not filled with the suggestion", async () => {
    stub(settings({ name: null, suggested: "hakie" }));
    mount(<SettingsPage />);
    const field = (await screen.findByRole("textbox", { name: "Your name" })) as HTMLInputElement;
    expect(await screen.findByText(NOTE)).toBeTruthy();
    expect(field.value).toBe("");
  });

  it("Save name with the field empty saves the suggestion, then the note goes and the field shows the saved name", async () => {
    const puts: Call[] = [];
    stub(settings({ name: null, suggested: "hakie" }, puts));
    mount(<SettingsPage />);
    await screen.findByText(NOTE);
    await userEvent.click(screen.getByRole("button", { name: "Save name" }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.body).toEqual({ name: "hakie" });
    await waitFor(() => expect(screen.queryByText(NOTE)).toBeNull());
    expect(((await screen.findByRole("textbox", { name: "Your name" })) as HTMLInputElement).value).toBe("hakie");
  });

  it("a typed name is saved as typed, not replaced by the suggestion", async () => {
    const puts: Call[] = [];
    stub(settings({ name: null, suggested: "hakie" }, puts));
    mount(<SettingsPage />);
    await userEvent.type(await screen.findByRole("textbox", { name: "Your name" }), "Kim Tester");
    await userEvent.click(screen.getByRole("button", { name: "Save name" }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.body).toEqual({ name: "Kim Tester" });
  });

  it("a saved name shows no note and is the field's value", async () => {
    stub(settings({ name: "Lee", suggested: "hakie" }));
    mount(<SettingsPage />);
    const field = (await screen.findByRole("textbox", { name: "Your name" })) as HTMLInputElement;
    await waitFor(() => expect(field.value).toBe("Lee"));
    expect(screen.queryByText(/Not saved yet/)).toBeNull();
  });
});

// ---------------------------------------------------------------- 75, 76 the manual runner

const item = (caseId: string, key: string, over: Record<string, unknown> = {}) => ({
  caseId, seq: 1, caseVersion: 1, status: "untested", note: "", defectKey: null, executedAt: null, executedBy: null, executedByName: null, revision: 0, stepResults: [],
  case: { key, title: "Title " + key, folder: "", priority: "p2", preconditions: [], objective: "", testData: [], postconditions: [], steps: [{ number: 1, action: "Open", expected: "Opens", data: "" }] },
  ...over,
});
const done = (over: Record<string, unknown> = {}) => ({ status: "passed", executedAt: "2026-11-09T09:00:00Z", revision: 2, stepResults: [{ status: "passed", actual: "" }], ...over });
const CYCLE = { id: "C1", projectId: P, planId: null, name: "Smoke", environmentId: null, tester: "lee", status: "open", createdAt: "2026-10-01T09:00:00Z", trackerConfigured: true };
const cycle = (...items: unknown[]): Handler => (call) =>
  call.path === "/cycles/C1" && call.method === "GET" ? reply(200, { ...CYCLE, counts: { untested: 1, passed: items.length - 1, failed: 0, blocked: 0, skipped: 0 }, items }) : call.path.startsWith("/cycles/C1/items/") ? reply(200, { ...items.find((entry) => (entry as { caseId: string }).caseId === call.path.split("/").pop())!, history: [] }) : undefined;
const row = (key: string) => within(screen.getByRole("list", { name: "Cases in this cycle" })).getByRole("button", { name: new RegExp(key) });

describe("AC75: Executed by", () => {
  const all = [item("c1", "TC-1", done({ executedByName: null })), item("c2", "TC-2", done({ executedByName: "Lee", executedBy: "lee" })), item("c3", "TC-3")];

  it("local, a result with no name: 'Executed by: your name is not set. Set it in Settings.' with a link to Settings", async () => {
    stub(cycle(...all));
    mount(<ManualPage cycleId="C1" />);
    await screen.findByRole("region", { name: "Case TC-3" });
    await userEvent.click(row("TC-1"));
    const line = (await screen.findByText(/^Executed by: your name is not set\./)).closest("p")!;
    expect(line.textContent).toBe("Executed by: your name is not set. Set it in Settings.");
    expect(within(line).getByRole("link", { name: "Set it in Settings" }).getAttribute("href")).toBe("#/settings");
    expect(screen.queryByText(/Executed by —/)).toBeNull();
  });

  it("local, a result with a saved name shows that name and no link", async () => {
    stub(cycle(...all));
    mount(<ManualPage cycleId="C1" />);
    await screen.findByRole("region", { name: "Case TC-3" });
    await userEvent.click(row("TC-2"));
    const line = (await screen.findByText(/^Executed by Lee · /)).closest("p")!;
    expect(within(line).queryByRole("link")).toBeNull();
    expect(screen.queryByText(/your name is not set/)).toBeNull();
  });

  it("hosted keeps the dash for an unnamed account: the Settings advice is for a local install only", async () => {
    stub(cycle(...all), hostedMe(["manual.execute"]));
    mount(<ManualPage cycleId="C1" />);
    await screen.findByRole("region", { name: "Case TC-3" });
    await userEvent.click(row("TC-1"));
    expect(await screen.findByText(/^Executed by — · /)).toBeTruthy();
    expect(screen.queryByText(/your name is not set/)).toBeNull();
  });
});

describe("AC76: tips on the manual pages", () => {
  /** The (?) tip that sits right after the control in the same row. */
  const tipAfter = (control: HTMLElement) => {
    const tips = [...document.querySelectorAll<HTMLElement>("[data-help-tip]")].filter((tip) => tip.tagName === "BUTTON" && control.compareDocumentPosition(tip) & Node.DOCUMENT_POSITION_FOLLOWING);
    const tip = tips[0];
    expect(tip, "a tip follows " + control.textContent).toBeTruthy();
    expect(tip!.parentElement, "in the same row as " + control.textContent).toBe(control.parentElement);
    return tip!;
  };
  const readTip = async (tip: HTMLElement) => {
    await userEvent.click(tip);
    const dialog = await screen.findByRole("dialog", { name: tip.getAttribute("aria-label")! });
    const text = dialog.textContent!;
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: tip.getAttribute("aria-label")! })).toBeNull());
    return text;
  };

  it("'Mark remaining cases…' and 'Remove from cycle' each have a tip of at most 240 characters", async () => {
    stub(cycle(item("c1", "TC-1"), item("c2", "TC-2")));
    mount(<ManualPage cycleId="C1" />);
    await screen.findByRole("region", { name: "Case TC-1" });
    for (const name of [/^Mark remaining cases/, /^Remove from cycle$/]) {
      const text = await readTip(tipAfter(await screen.findByRole("button", { name })));
      expect(text.trim(), String(name)).not.toBe("");
      expect(text.length, String(name)).toBeLessThanOrEqual(240);
    }
  });

  it("'Copy agent brief' on Test cases has the spec's tip", async () => {
    stub();
    mount(<CasesPage location={{ path: ["cases"], query: new URLSearchParams() }} />);
    const button = await screen.findByRole("button", { name: "Copy agent brief" });
    expect(await readTip(tipAfter(button))).toBe("Copies a plain-text summary of the cases shown, to paste into a chat with an AI assistant or a message to a colleague.");
  });

  it("a plain browser reads 'The manual browser needs the desktop app. It opens the test site next to your steps.'", async () => {
    stub((call) => (call.path === "/me" ? reply(200, { mode: "local", user: null, projects: null, permissions: [], manualBrowser: false }) : undefined));
    render(
      <MeProvider>
        <BrowserOnlyNotice projectId={P} environmentId={null} />
      </MeProvider>,
    );
    const line = await screen.findByText(/The manual browser needs the desktop app\./);
    expect(line.textContent).toBe("The manual browser needs the desktop app. It opens the test site next to your steps.");
  });

  it("the desktop app shows no such notice", async () => {
    const calls = stub((call) => (call.path === "/me" ? reply(200, { mode: "local", user: null, projects: null, permissions: [], manualBrowser: true }) : undefined));
    render(
      <MeProvider>
        <BrowserOnlyNotice projectId={P} environmentId={null} />
      </MeProvider>,
    );
    await waitFor(() => expect(calls.some((call) => call.path === "/me")).toBe(true));
    await waitFor(() => expect(screen.queryByText(/needs the desktop app/)).toBeNull());
  });
});

// ---------------------------------------------------------------- 80 page titles, 81 Module, 83-84 search palette

describe("AC80: page titles", () => {
  it("Import reads Import cases and Documents reads Requirement documents", async () => {
    stub();
    mount(<ImportPage />);
    expect(await screen.findByRole("heading", { level: 1, name: "Import cases" })).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1, name: "Import" })).toBeNull();
    cleanup();
    mount(<DocumentsPage />);
    expect(await screen.findByRole("heading", { level: 1, name: "Requirement documents" })).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1, name: "Documents" })).toBeNull();
  });

  it("the Test cases header action reads Import cases", async () => {
    stub();
    mount(<CasesPage location={{ path: ["cases"], query: new URLSearchParams() }} />);
    await screen.findByRole("button", { name: "Copy agent brief" });
    expect(screen.getAllByRole("link", { name: "Import cases" }).length).toBeGreaterThan(0);
    expect(screen.queryByRole("link", { name: "Import" })).toBeNull();
  });
});

describe("search palette: AC80 page names, AC83 requirements group, AC84 error lines", () => {
  const palette = (search: unknown | (() => Response)) => {
    const calls = stub((call) => (call.path === `/projects/${P}/search` ? (typeof search === "function" ? (search as () => Response)() : reply(200, search)) : undefined));
    render(<SearchPalette isOpen onOpenChange={() => {}} projectId={P} groups={navGroups(undefined)} onToggleTheme={() => {}} />);
    return calls;
  };
  const type = async (text: string) => userEvent.type(await screen.findByRole("textbox", { name: "Search cases, runs, errors" }), text);
  const hit = (name: string | RegExp) => screen.findByText(name);

  it("AC80: the Pages group lists Import cases, Requirement documents and AI workbench, never the old names", async () => {
    palette({ cases: [], runs: [], errors: [], requirements: [] });
    const dialog = await screen.findByRole("dialog", { name: "Search" });
    const pages = within(dialog).getAllByRole("link").map((link) => link.textContent);
    expect(pages).toContain("Import cases");
    expect(pages).toContain("Requirement documents");
    expect(pages).toContain("AI workbench");
    for (const old of ["Import", "Documents", "Feed idea"]) expect(pages, old).not.toContain(old);
    await type("requirement");
    await waitFor(() => expect(within(dialog).getAllByRole("link").map((link) => link.textContent)).toEqual(["Requirement documents"]));
  });

  it("AC83: a Requirements group lists the match with its key and title and links to Test cases, Requirements", async () => {
    palette({ cases: [], runs: [], errors: [], requirements: [{ id: "r2", key: "FR-2", title: "Coupons" }] });
    await type("coupon");
    const title = await hit("Coupons");
    expect(screen.getByText("Requirements")).toBeTruthy();
    expect(screen.getByText("FR-2")).toBeTruthy();
    const link = title.closest("a")!;
    const target = new URL(link.getAttribute("href")!.slice(1), "http://localhost");
    expect([target.pathname, target.searchParams.get("tab"), target.searchParams.get("requirement")]).toEqual(["/cases", "requirements", "FR-2"]);
  });

  it("AC83: an empty requirements group (an external account) shows no Requirements group, and the other groups still show", async () => {
    palette({ cases: [{ key: "COUPON-1", title: "Coupon is applied", latest: null, caseId: "c1" }], runs: [], errors: [], requirements: [] });
    await type("coupon");
    await hit("Coupon is applied");
    expect(screen.queryByText("Requirements")).toBeNull();
  });

  it("AC83: an answer without the requirements key (an older server) still renders", async () => {
    palette({ cases: [{ key: "COUPON-1", title: "Coupon is applied", latest: null, caseId: "c1" }], runs: [], errors: [] });
    await type("coupon");
    expect(await hit("Coupon is applied")).toBeTruthy();
    expect(screen.queryByText("Requirements")).toBeNull();
  });

  it("AC84: two failing results with the same message each show their case, run tag and age", async () => {
    // Days old, so the age cannot roll over to another number while the test runs.
    const old = new Date(Date.now() - (3 * 24 + 1) * 3_600_000).toISOString();
    palette({
      cases: [], runs: [], requirements: [],
      errors: [
        { runId: "RUN-20261001T090000Z-0000F5A3", caseId: "UI02", message: "Timeout 5000ms", createdAt: old },
        { runId: "RUN-20261001T100000Z-0000B7C9", caseId: "UI03", message: "Timeout 5000ms", createdAt: old },
      ],
    });
    await type("timeout");
    expect(await hit("UI02 · run #F5A3 · 3d ago")).toBeTruthy();
    expect(screen.getByText("UI03 · run #B7C9 · 3d ago")).toBeTruthy();
    expect(screen.getAllByText("Timeout 5000ms")).toHaveLength(2);
  });
});

describe("AC81: the case group is called Module, never Folder", () => {
  const labels = (dialog: HTMLElement) => ({ module: within(dialog).queryAllByText("Module").length, folder: within(dialog).queryAllByText("Folder").length });

  it("the case form (New case)", async () => {
    stub();
    mount(<CasesPage location={{ path: ["cases"], query: new URLSearchParams() }} />);
    await userEvent.click((await screen.findAllByRole("button", { name: "New case" }))[0]!);
    const dialog = await screen.findByRole("dialog", { name: "New case" });
    expect(within(dialog).getByLabelText("Module")).toBeTruthy();
    expect(labels(dialog)).toEqual({ module: 1, folder: 0 });
  });

  it("the New cycle dialog", async () => {
    stub();
    mount(<ManualPage />);
    await userEvent.click((await screen.findAllByRole("button", { name: "New cycle" }))[0]!);
    const dialog = await screen.findByRole("dialog", { name: "New cycle" });
    expect(labels(dialog)).toEqual({ module: 1, folder: 0 });
  });

  describe("the review queue", () => {
    const draft = {
      id: "p1", jobId: "job-1", requirementId: "r1", requirementKey: "FR-1", anchor: "§3.2", technique: "boundary-values", status: "pending", flags: [], duplicateOf: null, clean: true, caseKey: null,
      title: "Draft 1", objective: "Prove 1", priority: "high", category: "functional", folder: "coupons-frd", preconditions: [], testData: [], steps: [{ action: "Do", data: "", expected: "See" }],
      postconditions: [], basis: "", assumptions: [], checks: [], createdAt: "2026-01-01T00:00:00Z",
    };
    const queue = (handler: Handler = () => undefined) => {
      stub((call) => (call.path === `/projects/${P}/proposals` ? reply(200, [draft]) : handler(call)));
      render(
        <MeProvider>
          <ProposalQueue job={{ id: "job-1", projectId: P, status: "review", output: { kept: 1 } } as never} onDecided={() => {}} />
        </MeProvider>,
      );
      return screen.findByRole("group", { name: "Draft 1" });
    };

    it("Edit and accept", async () => {
      const group = within(await queue());
      await userEvent.click(group.getByRole("button", { name: "Edit and accept" }));
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByLabelText("Module")).toBeTruthy();
      expect(labels(dialog)).toEqual({ module: 1, folder: 0 });
    });

    it("a refused field is named Module in the queue's message", async () => {
      const group = within(await queue((call) => (call.path === "/proposals/p1/accept" ? reply(400, { error: "too-long", field: "folder" }) : undefined)));
      await userEvent.click(group.getByRole("button", { name: "Accept" }));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain("Module: Too long.");
      expect(alert.textContent).not.toContain("Folder");
    });
  });
});

// ---------------------------------------------------------------- 89 the sign-in link text

describe("AC89: a visit without the sign-in link", () => {
  const TEXT = "Test Bench needs its sign-in link. Open the link printed when you started it, or open the desktop app. This address alone does not sign you in.";

  it("the message table says it in full", () => {
    expect(MESSAGES["session-required"]).toBe(TEXT);
  });

  it("the page shows it when /me answers 401 session-required (no cookie), with Retry, not the sign-in form", async () => {
    stub((call) => (call.path === "/me" ? reply(401, { error: "session-required" }) : undefined));
    location.hash = "#/projects";
    render(<App />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(TEXT);
    expect(alert.textContent).not.toMatch(/Your session ended|bookmark|test-bench start\./);
    expect(within(alert).getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1, name: "Sign in" })).toBeNull();
  });
});
