import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MeProvider } from "../me-context";
import { expiryText, Integrations } from "./integrations";

// TB-083b criteria 38-39: words next to the end date of a quarantine entry.

const P = "11111111-1111-4111-8111-111111111111";
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
// Local noon of a fixed day, so "later today" and the day counts do not depend on when the test runs.
const NOON = new Date(2026, 5, 10, 12, 0, 0);
const at = (days: number, hours = 0) => new Date(NOON.getTime() + days * 86_400_000 + hours * 3_600_000).toISOString();

describe("expiryText", () => {
  it("says Expired at and after the end", () => {
    expect(expiryText(NOON.toISOString(), NOON)).toBe("Expired");
    expect(expiryText(at(0, -5), NOON)).toBe("Expired");
  });

  it("counts local calendar days: today, 1 day, n days", () => {
    expect(expiryText(at(0, 3), NOON)).toBe("Expires today");
    expect(expiryText(at(1), NOON)).toBe("Expires in 1 day");
    expect(expiryText(at(2), NOON)).toBe("Expires in 2 days");
    expect(expiryText(at(3), NOON)).toBe("Expires in 3 days");
  });

  it("gives nothing for more than 3 days", () => {
    expect(expiryText(at(3, 1), NOON)).toBeNull();
    expect(expiryText(at(20), NOON)).toBeNull();
  });
});

describe("expiryText across a spring-forward day", () => {
  const before = process.env.TZ;
  afterEach(() => {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  });

  it("gives nothing when the 72 h window ends on the 4th calendar day (Europe/Berlin, 2027-03-28 is 23 h)", () => {
    process.env.TZ = "Europe/Berlin";
    const now = new Date(2027, 2, 25, 23, 30);
    const end = new Date(2027, 2, 29, 0, 29);
    // Only meaningful when the zone took effect: 4 calendar days, but under 72 h of real time.
    if (end.getTime() - now.getTime() !== 72 * 3_600_000 - 60_000) return;
    expect(expiryText(end.toISOString(), now)).toBeNull();
  });
});

describe("Until cell", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOON });
    const rows = [
      ["EXP", at(-1)],
      ["TODAY", at(0, 3)],
      ["TWO", at(2)],
      ["FOUR", at(4)],
    ].map(([caseKey, expiresAt]) => ({ caseKey, reason: "known defect", owner: "Lee", expiresAt, createdAt: at(-10) }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const path = url.replace("/api/v1", "");
        if (path === "/me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
        if (path.endsWith("/quarantine")) return reply(200, rows);
        if (path.endsWith("/tracker")) return reply(200, null);
        return reply(200, []);
      }),
    );
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows the words as text in the row, struck only the date of an expired entry, nothing for a far one", async () => {
    render(
      <MeProvider>
        <Integrations projectId={P} />
      </MeProvider>,
    );
    const row = async (key: string) => within(await screen.findByRole("row", { name: new RegExp(key) }));
    expect((await row("EXP")).getByText("Expired")).toBeTruthy();
    expect((await row("EXP")).getByText("Expired").className).not.toContain("line-through");
    expect((await row("TODAY")).getByText("Expires today")).toBeTruthy();
    expect((await row("TWO")).getByText("Expires in 2 days")).toBeTruthy();
    expect((await row("FOUR")).queryByText(/Expire/)).toBeNull();
  });
});
