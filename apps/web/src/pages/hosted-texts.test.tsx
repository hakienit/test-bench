import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { ReportsPage } from "./reports";
import { RunsPage } from "./runs";
import { SettingsPage } from "./settings";

// TB-027 criteria 1-4, 9, 10: page texts name the instance on hosted and stay as they were locally.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const ADMIN = {
  id: "u1", username: "lee", name: "Lee", kind: "internal", admin: true, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null,
};
const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

function stubServer(hosted: boolean) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      if (path === "/me")
        return reply(hosted ? { mode: "hosted", user: ADMIN, projects: { [P]: [] }, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply([PROJECT]);
      if (path === "/runs") return reply({ items: [], total: 0 });
      if (path === "/live") return reply({ active: null, queued: [] });
      if (path === "/roles") return reply({ permissions: [], roles: [] });
      if (path.endsWith("/documents")) return reply([]);
      if (path === "/health") return reply({ version: "9.8.7", dataDir: "/srv/tb-data", vault: "keyring" });
      return reply([]);
    }),
  );
}

function mount(children: ReactNode) {
  render(
    <MeProvider>
      <ProjectProvider>{children}</ProjectProvider>
    </MeProvider>,
  );
}

/** Nothing of the old local wording on a hosted page. */
function expectHostedWords(text: string | null) {
  expect(text).not.toContain("this computer");
  expect(text).not.toContain("terminal");
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
  localStorage.clear();
});

const REPORTS_LOCAL = "Built on this computer from the stored results; nothing is uploaded. HTML for every report, other formats where they help.";
const REPORTS_HOSTED = "Built on this instance from its stored results; nothing is sent outside it. HTML for every report, other formats where they help.";
const RUNS_LOCAL = "One run at a time on this computer; the rest wait in order. Leaving a page never cancels a run.";
const RUNS_HOSTED = "One run at a time on this instance; the rest wait in order. Leaving a page never cancels a run.";

describe("TB-027 Reports & exports description", () => {
  it("AC1: local: the description is today's text", async () => {
    stubServer(false);
    mount(<ReportsPage />);
    expect((await screen.findByText(REPORTS_LOCAL)).textContent).toBe(REPORTS_LOCAL);
  });

  it("AC2: hosted: the description names the instance and has neither 'this computer' nor 'terminal'", async () => {
    stubServer(true);
    mount(<ReportsPage />);
    const text = await screen.findByText(REPORTS_HOSTED);
    expect(text.textContent).toBe(REPORTS_HOSTED);
    expectHostedWords(text.textContent);
    expect(screen.queryByText(REPORTS_LOCAL)).toBeNull();
  });
});

describe("TB-027 Live runs description", () => {
  it("AC3: local: the description is today's text", async () => {
    stubServer(false);
    mount(<RunsPage />);
    expect((await screen.findByText(RUNS_LOCAL)).textContent).toBe(RUNS_LOCAL);
  });

  it("AC4: hosted: the description names the instance and has neither 'this computer' nor 'terminal'", async () => {
    stubServer(true);
    mount(<RunsPage />);
    const text = await screen.findByText(RUNS_HOSTED);
    expect(text.textContent).toBe(RUNS_HOSTED);
    expectHostedWords(text.textContent);
    expect(screen.queryByText(RUNS_LOCAL)).toBeNull();
  });
});

describe("TB-027 Settings first panel", () => {
  const rows = async (version: string) => {
    // Version, Data directory and Vault key stay in the first panel, with the values /health gave.
    for (const label of ["Version", "Data directory", "Vault key"]) expect(await screen.findByText(label)).toBeTruthy();
    expect(screen.getByText(version)).toBeTruthy();
    expect(screen.getByText("/srv/tb-data")).toBeTruthy();
    expect(screen.getByText("OS keystore")).toBeTruthy();
  };

  it("AC9: local: the first panel is 'This computer' and lists Version, Data directory and Vault key", async () => {
    stubServer(false);
    mount(<SettingsPage />);
    expect(await screen.findByRole("heading", { name: "This computer" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "This instance" })).toBeNull();
    // TB-031 AC18: the desktop app shows its name next to the version.
    await rows("Test Bench 9.8.7");
  });

  it("AC10: hosted: the first panel is 'This instance' and lists Version, Data directory and Vault key", async () => {
    stubServer(true);
    mount(<SettingsPage />);
    const title = await screen.findByRole("heading", { name: "This instance" });
    expectHostedWords(title.textContent);
    expect(screen.queryByRole("heading", { name: "This computer" })).toBeNull();
    await rows("9.8.7");
  });
});
