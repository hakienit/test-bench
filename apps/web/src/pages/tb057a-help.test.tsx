import { cleanup, configure, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../app";
import { GLOBAL, pageKeys } from "../shell/shortcuts";

// TB-057 slice 057a, the Help page and the Help menu (criteria 22, 23, 26, 27, 28, 29). The glossary data and the rename
// test are in src/tb057a-catalog.test.ts; the Getting started panel is in tb057a-start.test.tsx.

configure({ asyncUtilTimeout: 10_000 });

const P = "11111111-1111-4111-8111-111111111111";
const account = (id: string, username: string, extra: Record<string, unknown> = {}) => ({
  id, username, name: username, kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null, ...extra,
});
const ADA = account("22222222-2222-4222-8222-222222222222", "ada", { admin: true });
const BOB = account("33333333-3333-4333-8333-333333333333", "bob");
const VIEWER = account("44444444-4444-4444-8444-444444444444", "viewer");
const CLIENT = account("66666666-6666-4666-8666-666666666666", "client", { kind: "external", expiresAt: "2099-01-01" });
const MEMBER = ["cases.write", "manual.execute", "runs.start", "defects.write", "ai.use"];
const ALL = [...MEMBER, "suites.manage", "settings.manage", "secrets.manage", "integrations.manage", "members.manage"];
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** A local instance (no user) or a hosted one; every list is empty. Returns the call log. */
function stub(user: ReturnType<typeof account> | null = null, permissions: string[] = []) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const path = url.replace("/api/v1", "").replace(/\?.*$/, "");
      calls.push(method + " " + path);
      if (method !== "GET") return reply(404, { error: "not-found" });
      if (path === "/me") return reply(200, user ? { mode: "hosted", user, projects: { [P]: permissions }, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply(200, [PROJECT]);
      if (path === "/live") return reply(200, { active: null, queued: [] });
      if (path === "/runs") return reply(200, { total: 0, items: [] });
      if (path === `/projects/${P}/dashboard`)
        return reply(200, { counts: { failed: 0, flaky: 0, noResult: 0 }, suites: [], attention: { total: 0, items: [] }, qc: null, recent: [], requirements: { total: 0, covered: 0 } });
      if (/^\/projects\/[^/]+\/(environments|repositories|cases|documents|cycles|ingest-tokens)$/.test(path) || path === "/users" || path === "/agent/providers") return reply(200, path === "/users" ? [ADA] : []);
      return reply(404, { error: "not-found" });
    }),
  );
  return calls;
}

async function open(hash: string, heading: string) {
  location.hash = hash;
  render(<App />);
  await screen.findByRole("heading", { level: 1, name: heading });
}
// The page remounts when the selected project goes from none to the first one, so wait for the project switcher, then for the
// order-of-work body (the list, or the sentence for an account with no steps), before reading or clicking anything.
async function help() {
  await open("#/help", "Help");
  await screen.findByRole("button", { name: /^Project: / });
  await waitFor(() => expect(screen.queryByText("Loading the steps for your access…")).toBeNull());
  await waitFor(() => expect(document.querySelector("main ol") ?? screen.queryByText(/^There are no setup steps/)).toBeTruthy());
}
const section = (name: string) => {
  const heading = within(document.querySelector("main")!).getByRole("heading", { level: 2, name });
  return (heading.closest("section") ?? heading.parentElement!) as HTMLElement;
};
const text = (element: Element) => element.textContent!.replace(/\s+/g, " ");

const ORDER = [
  "Create a project", "Add an environment", "Add a repository", "Add a suite", "Run it once", "Write a case by hand", "Load a requirements document", "Run a manual cycle",
  "Add accounts and roles", "Create a CI upload token", "Verify an AI engine",
];
const rx = (title: string) => new RegExp("^" + title + "(?: \\(optional\\))?$");
const LINKS: Record<string, [string, string]> = {
  "Create a project": ["Open Projects", "#/projects"],
  "Add an environment": ["Open Environments", `#/projects/${P}?tab=environments`],
  "Add a repository": ["Open Repositories", `#/projects/${P}?tab=repositories`],
  "Add a suite": ["Open Run suites", "#/run"],
  "Run it once": ["Start a run", "#/run"],
  "Write a case by hand": ["Open Test cases", "#/cases"],
  "Load a requirements document": ["Open Requirement documents", "#/documents"],
  "Run a manual cycle": ["Open Manual QC", "#/manual"],
  "Add accounts and roles": ["Open Settings", "#/settings"],
  "Create a CI upload token": ["Open Integrations", `#/projects/${P}?tab=integrations`],
  "Verify an AI engine": ["Open AI workbench", "#/ai/new"],
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  location.hash = "";
});

describe("the Help menu and Ctrl+K (criterion 22)", () => {
  const menuItems = async () => {
    await userEvent.click(screen.getByRole("button", { name: "Help" }));
    const menu = await screen.findByRole("menu", { name: "Help" });
    return within(menu).getAllByRole("menuitem").map((item) => item.textContent);
  };

  it.each([["Overview", "#/overview"], ["Live runs", "#/runs"]])("AC22: on %s, 'Help and getting started' opens #/help with its heading focused", async (heading, hash) => {
    stub();
    await open(hash, heading);
    await userEvent.click(screen.getByRole("button", { name: "Help" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Help and getting started" }));
    await waitFor(() => expect(location.hash).toBe("#/help"));
    const h1 = await screen.findByRole("heading", { level: 1, name: "Help" });
    await waitFor(() => expect(document.activeElement).toBe(h1));
    expect(screen.getByRole("navigation", { name: "Breadcrumb" }).textContent).toBe("Help");
  });

  it("the menu lists its items in order, and 'Show getting started' only while the panel is hidden", async () => {
    stub();
    await open("#/overview", "Overview");
    expect(await menuItems()).toEqual(["Help and getting started", "Hide help icons", "Keyboard shortcuts"]);
    await userEvent.keyboard("{Escape}");
    cleanup();
    localStorage.setItem("test-bench-start", "hidden");
    stub();
    await open("#/overview", "Overview");
    expect(await menuItems()).toEqual(["Help and getting started", "Show getting started", "Hide help icons", "Keyboard shortcuts"]);
  });

  it("Ctrl+K finds the Help page and opens it", async () => {
    stub();
    await open("#/overview", "Overview");
    await userEvent.keyboard("{Control>}k{/Control}");
    const dialog = await screen.findByRole("dialog", { name: "Search" });
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Search cases, runs, errors" }), "help");
    await waitFor(() => expect([...dialog.querySelectorAll("[data-result]")].some((result) => /Help/.test(result.textContent!))).toBe(true));
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(location.hash).toBe("#/help"));
  });
});

describe("Order of work (criterion 23)", () => {
  const LOCAL = ORDER.filter((title) => !["Add accounts and roles", "Create a CI upload token"].includes(title));
  const CASES: Array<[string, () => void, string[]]> = [
    ["local", () => stub(), LOCAL],
    ["a hosted Member without suites.manage", () => stub(BOB, MEMBER), ["Run it once", "Write a case by hand", "Load a requirements document", "Run a manual cycle"]],
    ["a hosted admin", () => stub(ADA, ALL), ORDER],
    ["a hosted Viewer", () => stub(VIEWER, []), []],
    ["an external account", () => stub(CLIENT, []), []],
  ];
  it.each(CASES)("AC23: %s: the steps the account can do, in order, with the checklist's links and no done state", async (_name, setup, expected) => {
    setup();
    await help();
    const listed = ORDER.filter((title) => screen.queryAllByText(rx(title)).length > 0);
    expect(listed).toEqual(expected);
    if (!expected.length) return;
    const order = section("Order of work");
    const rows = within(order).getAllByRole("listitem");
    expect(rows.map((row) => ORDER.find((title) => within(row).queryByText(rx(title))))).toEqual(expected);
    for (const row of rows) {
      const title = ORDER.find((name) => within(row).queryByText(rx(name)))!;
      const [label, href] = LINKS[title]!;
      expect(within(row).getByRole("link", { name: label }).getAttribute("href"), title).toBe(href);
    }
    expect(text(order)).not.toMatch(/\b(Done|To do|Could not check)\b/);
  });
});

describe("Keys (criterion 26)", () => {
  it("AC26: the Help page lists the global keys and the keys of the Live runs, Manual QC, Test cases and Run suites pages", async () => {
    stub();
    await help();
    const keys = text(section("Keys"));
    for (const [, action] of GLOBAL) expect(keys, action).toContain(action);
    for (const path of [["runs", "x"], ["manual", "x"], ["cases"], ["run"]]) {
      const page = pageKeys({ path, query: new URLSearchParams() });
      expect(page, path.join("/")).not.toBeNull();
      for (const [, action] of page!.keys) expect(keys, action).toContain(action);
    }
  });

  it("AC26: a key added to the shared data shows in the Help page Keys section and in the shortcut sheet", async () => {
    stub();
    GLOBAL.push([["z"], "Zebra test key"]);
    try {
      await help();
      expect(text(section("Keys"))).toContain("Zebra test key");
      await userEvent.keyboard("?");
      const sheet = await screen.findByRole("dialog", { name: "Keyboard shortcuts" });
      expect(text(sheet)).toContain("Zebra test key");
    } finally {
      GLOBAL.pop();
    }
  });
});

describe("AI section (criterion 27)", () => {
  const LOCAL = "AI needs an engine verified on this computer. Verify makes one short test call with your own account and records whether the engine kept to its limits";
  // Security wording: the folder check belongs to a coding engine only; the text engine is checked for tool calls and secrets.
  const limits = (text: string) => {
    expect(text).toContain("a coding engine stayed inside its folder");
    expect(text).toContain("the text engine made no tool call");
    expect(text).not.toMatch(/records whether the agent stayed inside its folder/);
  };
  const heading = () => within(document.querySelector("main")!).queryByRole("heading", { level: 2, name: "AI" });

  it("AC27: local: the engine sentence and a link to the AI providers panel", async () => {
    stub();
    await help();
    const ai = section("AI");
    expect(text(ai)).toContain(LOCAL);
    limits(text(ai));
    expect(within(ai).getByRole("link", { name: "AI providers" }).getAttribute("href")).toBe("#/ai/new");
  });

  it("AC27: hosted admin: the same with 'on this instance' (never 'this computer') and the link", async () => {
    stub(ADA, ALL);
    await help();
    const ai = section("AI");
    expect(text(ai)).toContain("AI needs an engine verified on this instance.");
    expect(text(ai)).toContain("with this instance's sign-in");
    expect(text(ai)).not.toContain("your own account");
    expect(text(ai)).not.toContain("this computer");
    limits(text(ai));
    expect(within(ai).getByRole("link", { name: "AI providers" }).getAttribute("href")).toBe("#/ai/new");
  });

  it("AC27: hosted Member with ai.use: 'Ask an admin to verify one.' and no link", async () => {
    stub(BOB, MEMBER);
    await help();
    const ai = section("AI");
    expect(text(ai)).toContain("Ask an admin to verify one.");
    expect(text(ai)).not.toContain("this computer");
    expect(within(ai).queryByRole("link")).toBeNull();
  });

  it.each([
    ["an account without ai.use", () => stub(BOB, ["cases.write", "runs.start"])],
    ["an external account", () => stub(CLIENT, [])],
  ])("AC27: %s: no AI section", async (_name, setup) => {
    setup();
    await help();
    expect(heading()).toBeNull();
    expect(text(document.querySelector("main")!)).not.toContain("AI needs an engine");
  });
});

describe("what an external account reads (criterion 28)", () => {
  it("AC28: the Help page of a hosted external account names none of member, repository, secret, token, tracker, AI job (glossary included)", async () => {
    stub(CLIENT, []);
    await help();
    const page = text(document.querySelector("main")!);
    // The glossary is there (words an external account may read), so the filter is shown to work and not to hide the section.
    expect(within(section("Words")).getAllByRole("link").length).toBeGreaterThan(3);
    for (const word of [/\bmembers?\b/i, /\brepositor(y|ies)\b/i, /\bsecrets?\b/i, /\btokens?\b/i, /\btrackers?\b/i, /\bAI jobs?\b/i]) expect(page, String(word)).not.toMatch(word);
  });
});

describe("Words (criterion 24, as rendered)", () => {
  const TERMS = [
    "project", "environment", "repository", "suite", "target", "variable and secret", "run", "gate", "cycle and plan", "case", "requirement", "document", "draft", "coverage",
    "traceability", "review verdict", "quarantine", "flaky", "evidence", "provider", "verify",
  ];
  it("AC24: on local every required term is in the Words section and the glossary has no 'Module', 'Layers' or 'Delivery'", async () => {
    stub();
    await help();
    const words = text(section("Words")).toLowerCase();
    for (const term of TERMS) expect(words, term).toContain(term);
    for (const skipped of ["module", "layers", "delivery"]) expect(words, skipped).not.toMatch(new RegExp("\\b" + skipped + "\\b"));
    expect(text(section("Words"))).toContain("Blocked means a blocker check is not met; the checks are advice and never stop saving.");
  });
});

describe("Reset guidance (criterion 29)", () => {
  const post = (calls: string[]) => calls.filter((call) => !call.startsWith("GET "));

  it("AC29: local: the two keys go, 'Guidance reset.' is said, theme, help icons, shortcuts and the project stay, nothing is written to the server, the panel is back", async () => {
    const calls = stub();
    localStorage.setItem("test-bench-start", "hidden");
    localStorage.setItem("test-bench-tour", JSON.stringify({ v: 1, flow: "setup", step: null, done: [] }));
    localStorage.setItem("test-bench-theme", "dark");
    localStorage.setItem("test-bench-help", "off");
    localStorage.setItem("test-bench-shortcuts", "off");
    localStorage.setItem("test-bench-project", P);
    await help();
    await userEvent.click(screen.getByRole("button", { name: "Reset guidance" }));
    const line = await screen.findByText("Guidance reset.");
    expect(line.closest("[role=status]")).toBeTruthy();
    expect(localStorage.getItem("test-bench-start")).toBeNull();
    expect(localStorage.getItem("test-bench-tour")).toBeNull();
    expect(Object.fromEntries(["theme", "help", "shortcuts", "project"].map((name) => [name, localStorage.getItem("test-bench-" + name)]))).toEqual({ theme: "dark", help: "off", shortcuts: "off", project: P });
    expect(post(calls)).toEqual([]);
    location.hash = "#/overview";
    expect(await screen.findByRole("heading", { level: 2, name: "Getting started" })).toBeTruthy();
  });

  it("AC29: hosted: only this account's two keys are removed", async () => {
    stub(ADA, ALL);
    for (const key of ["test-bench-start", "test-bench-tour", "test-bench-start:" + ADA.id, "test-bench-tour:" + ADA.id, "test-bench-start:" + BOB.id, "test-bench-tour:" + BOB.id])
      localStorage.setItem(key, key.includes("tour") ? JSON.stringify({ v: 1, flow: "setup", step: null, done: [] }) : "hidden");
    await help();
    await userEvent.click(screen.getByRole("button", { name: "Reset guidance" }));
    await screen.findByText("Guidance reset.");
    expect(Object.keys(localStorage).sort()).toEqual(["test-bench-start", "test-bench-start:" + BOB.id, "test-bench-tour", "test-bench-tour:" + BOB.id].sort());
  });
});
