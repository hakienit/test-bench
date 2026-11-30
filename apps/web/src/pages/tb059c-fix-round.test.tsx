import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunArtifact, RunArtifacts } from "../api";
import { MeProvider, useMe } from "../me-context";
import { ProjectProvider } from "../project-context";
import { Evidence } from "./run-evidence";

// TB-059c fix round: a comparison loaded by "Load more" shows its accept state, the group names carry the title and the
// attempt, and a refused accept that means "sign in again" reaches the app as the auth event.

const P = "11111111-1111-4111-8111-111111111111";
const RUN_ID = "RUN-20261001T090000Z-AAAAAAA1";
const FIRST = `GET /runs/${RUN_ID}/artifacts?limit=500`;
const PROJECT = { id: P, name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const zip = () => new Response("zip", { status: 200, headers: { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="baselines-${RUN_ID}.zip"` } });

const row = (id: string, variant: "expected" | "actual" | "diff", extra: Partial<RunArtifact> = {}): RunArtifact => ({
  id, projectId: P, source: "run", kind: "visual-diff", runId: RUN_ID, resultSeq: 0, cycleId: null, caseId: null, caseKey: null, caseVersion: null, step: null, testTitle: "Home looks right",
  attempt: 1, environment: null, appVersion: null, testCommit: null, group: "home", variant, name: id + ".png", type: "image/png", size: 2048, createdAt: "2026-10-01T09:01:00Z",
  createdBy: null, sha256: "ab".repeat(32), baselinePath: "tests/a.spec.ts-snapshots/home.png", baselineAccepted: null, resultStatus: "failed", ...extra,
});
const group = (stem: string, extra: Partial<RunArtifact> = {}) => (["expected", "actual", "diff"] as const).map((variant) => row(`${stem}-${variant}`, variant, { group: stem, ...extra }));
const page = (items: RunArtifact[], total = items.length): RunArtifacts => ({ total, items, notStored: [], traceViewer: false });

type Route = (call: string) => unknown;
function stub(route: Route) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url, "http://localhost");
      const call = (init?.method ?? "GET") + " " + parsed.pathname.replace("/api/v1", "") + parsed.search;
      calls.push(call);
      const routed = route(call);
      if (routed instanceof Response) return routed;
      if (routed !== undefined) return reply(200, routed);
      if (call === "GET /me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
      if (call === "GET /projects") return reply(200, [PROJECT]);
      return reply(200, { total: 0, items: [], environments: [] });
    }),
  );
  return calls;
}
function AfterMe({ children }: { children: ReactNode }) {
  return useMe().me ? <>{children}</> : null;
}
const mount = () =>
  render(
    <MeProvider>
      <AfterMe>
        <ProjectProvider>
          <Evidence runId={RUN_ID} status="failed" />
        </ProjectProvider>
      </AfterMe>
    </MeProvider>,
  );
const blobs = () => {
  Object.assign(URL, { createObjectURL: vi.fn(() => "blob:zip"), revokeObjectURL: vi.fn() });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
};
const confirm = async () => userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Accept and download zip" }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  location.hash = "";
  localStorage.clear();
});

describe("a comparison loaded by Load more", () => {
  it("shows 'Download accepted baseline' after its accept, though the reload brings only the first page; the other comparison keeps 'Accept as new baseline'", async () => {
    blobs();
    const first = group("home");
    const second = group("cart", { resultSeq: 1, testTitle: "Cart looks right", baselinePath: "tests/a.spec.ts-snapshots/cart.png" });
    const calls = stub((call) => {
      if (call === FIRST) return page(first, first.length + second.length);
      if (call === `${FIRST}&offset=${first.length}`) return page(second, first.length + second.length);
      if (call === `POST /runs/${RUN_ID}/baselines`) return zip();
    });
    mount();
    await userEvent.click(await screen.findByRole("button", { name: /^Load more/ }));
    const cart = (await screen.findByText("Baseline: tests/a.spec.ts-snapshots/cart.png")).parentElement!.parentElement!;
    await userEvent.click(within(cart).getByRole("button", { name: "Accept as new baseline" }));
    await confirm();
    expect(await within(cart).findByRole("button", { name: "Download accepted baseline" })).toBeTruthy();
    expect(calls.filter((call) => call.startsWith("POST"))).toEqual([`POST /runs/${RUN_ID}/baselines`]);
    // The list reloaded (first page only), yet the cart comparison keeps its state and the home one is still open.
    await waitFor(() => expect(calls.filter((call) => call === FIRST).length).toBeGreaterThan(1));
    expect(screen.getAllByRole("button", { name: "Accept as new baseline" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Download accepted baseline" })).toHaveLength(1);
  });
});

describe("names", () => {
  it("a single-attempt test keeps the plain image alternatives; the group's switch and slider name the test and the attempt; no attempt means no attempt in the name", async () => {
    stub((call) => (call === FIRST ? page(group("home")) : undefined));
    mount();
    expect(await screen.findByAltText("Actual image of Home looks right")).toBeTruthy();
    expect(screen.getByRole("radiogroup", { name: "View, Home looks right, attempt 1" })).toBeTruthy();
    await userEvent.click(screen.getByRole("radio", { name: "Slider" }));
    expect(screen.getByRole("slider", { name: "Compare expected and actual, Home looks right, attempt 1" })).toBeTruthy();
    cleanup();

    stub((call) => (call === FIRST ? page(group("home", { attempt: null })) : undefined));
    mount();
    expect(await screen.findByRole("radiogroup", { name: "View, Home looks right" })).toBeTruthy();
  });
});

describe("a refused accept", () => {
  for (const error of ["login-required", "password-change-required"])
    it(`${error} reaches the app as the auth event`, async () => {
      blobs();
      const events = vi.fn();
      addEventListener("test-bench:auth", events);
      stub((call) => (call === FIRST ? page(group("home")) : call.startsWith("POST") ? reply(401, { error }) : undefined));
      mount();
      await userEvent.click(await screen.findByRole("button", { name: "Accept as new baseline" }));
      await confirm();
      await waitFor(() => expect(events).toHaveBeenCalled());
      removeEventListener("test-bench:auth", events);
    });

  it("another refusal (409 image-changed) shows its sentence and sends no auth event", async () => {
    blobs();
    const events = vi.fn();
    addEventListener("test-bench:auth", events);
    stub((call) => (call === FIRST ? page(group("home")) : call.startsWith("POST") ? reply(409, { error: "image-changed" }) : undefined));
    mount();
    await userEvent.click(await screen.findByRole("button", { name: "Accept as new baseline" }));
    await confirm();
    expect(await screen.findByText(/This image changed since the run was registered/)).toBeTruthy();
    expect(events).not.toHaveBeenCalled();
    removeEventListener("test-bench:auth", events);
  });
});
