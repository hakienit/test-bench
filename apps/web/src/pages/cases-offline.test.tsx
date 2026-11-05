import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { ProjectProvider } from "../project-context";
import { CasesPage } from "./cases";

// TB-032 AC26: the offline banner shows on the cases page, where the app opens, not only on the project page.

const P = "11111111-1111-4111-8111-111111111111";
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const BANNER = "Shared folder not reachable: working offline";

function stubServer(lastSync: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      if (path === "/me") return reply({ mode: "local", user: null, projects: null, permissions: [] });
      if (path === "/projects") return reply([PROJECT]);
      if (path === `/projects/${P}/share`) return reply({ folder: "/team/cases", lastSync, running: false, items: [] });
      return reply([]);
    }),
  );
}

const mount = () =>
  render(
    <MeProvider>
      <ProjectProvider>
        <CasesPage location={{ path: ["cases"], query: new URLSearchParams() }} />
      </ProjectProvider>
    </MeProvider>,
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("cases page offline banner", () => {
  it("shows the banner when the last sync could not reach the folder", async () => {
    stubServer({ at: "2026-03-01T10:00:00Z", ok: false, error: "share-folder-unavailable", written: 0, applied: 0, conflicts: 0, skipped: [], attention: [] });
    mount();
    expect(await screen.findByText(BANNER)).toBeTruthy();
  });

  it("shows no banner when the last sync was ok", async () => {
    stubServer({ at: "2026-03-01T10:00:00Z", ok: true, written: 1, applied: 0, conflicts: 0, skipped: [], attention: [] });
    mount();
    await screen.findByRole("heading", { name: "Test cases" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText(BANNER)).toBeNull();
  });
});
