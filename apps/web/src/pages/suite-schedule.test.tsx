import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { Environment, Suite } from "../api";
import type { SuiteSchedule } from "../api-schedules";
import { MeProvider, useMe } from "../me-context";
import { SuiteDialog } from "./suite-dialog";
import { scheduleBody } from "./suite-schedule";

// TB-078a F1: the schedule section of "Edit suite".

const P = "11111111-1111-4111-8111-111111111111";
const PROD = "22222222-2222-4222-8222-222222222222";
const USER = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const SUITE: Suite = {
  id: "s1", projectId: P, name: "Unit", kind: "vitest", repositoryId: null, workingDir: "", environmentId: null, targets: [{ id: "all", label: "all", args: [] }],
  env: {}, secretNames: [], originKeys: [], scriptPin: null, timeoutMinutes: 10,
};
const ON_PROD: Suite = { ...SUITE, environmentId: PROD };
const ENVIRONMENT = { id: PROD, projectId: P, name: "Live shop", baseUrl: "https://shop.example.com", allowedOrigins: [], production: true } satisfies Environment;
const SCHEDULE: SuiteSchedule = { suiteId: "s1", enabled: true, time: "02:00", target: "all", confirmed: false, savedAt: "2026-11-29T10:00:00.000Z", nextRunAt: "2026-12-01T01:00:00.000Z", missed: [] };

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type Route = (path: string, method: string, body: unknown) => Response | undefined;
/** Local server unless `hosted`. Every call is recorded as "METHOD /path" and its JSON body. */
function stub(route: Route, hosted = false) {
  const calls: Array<{ call: string; body: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ call: method + " " + path, body });
      const routed = route(path, method, body);
      if (routed) return routed;
      if (path === "/me") return reply(200, hosted ? { mode: "hosted", user: USER, projects: { [P]: ["suites.manage"] }, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
      if (path === `/projects/${P}/environments`) return reply(200, [ENVIRONMENT]);
      if (method === "PATCH") return reply(200, SUITE);
      return reply(200, []);
    }),
  );
  return calls;
}

function AfterMe({ children }: { children: ReactNode }) {
  return useMe().me ? <>{children}</> : null;
}
const open = (suite: Suite) =>
  render(
    <MeProvider>
      <AfterMe>
        <SuiteDialog projectId={P} suite={suite} isOpen onOpenChange={() => undefined} onSaved={() => undefined} />
      </AfterMe>
    </MeProvider>,
  );
const schedule = (value: SuiteSchedule | null): Route => (path, method) => (method === "GET" && path === "/suites/s1/schedule" ? reply(200, { schedule: value }) : undefined);
const puts = (calls: ReturnType<typeof stub>) => calls.filter((entry) => entry.call === "PUT /suites/s1/schedule");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("TB-078a suite schedule section", () => {
  it("hosted: no section and no schedule request", async () => {
    const calls = stub(() => undefined, true);
    open(SUITE);
    await screen.findByRole("textbox", { name: /Name/ });
    expect(screen.queryByLabelText("Run every day")).toBeNull();
    expect(calls.some((entry) => entry.call.includes("/schedule"))).toBe(false);
  });

  it("saves the suite first, then the schedule", async () => {
    const calls = stub(schedule(null));
    open(SUITE);
    await userEvent.click(await screen.findByRole("checkbox", { name: /Run every day/ }));
    await userEvent.type(screen.getByRole("textbox", { name: "Time" }), "02:00");
    await userEvent.click(screen.getByRole("button", { name: "Save suite" }));
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0]!.body).toEqual({ enabled: true, time: "02:00" });
    const order = calls.map((entry) => entry.call);
    expect(order.indexOf("PATCH /suites/s1")).toBeGreaterThan(-1);
    expect(order.indexOf("PATCH /suites/s1")).toBeLessThan(order.indexOf("PUT /suites/s1/schedule"));
  });

  it("sends no schedule request when nothing about the schedule changed", async () => {
    const calls = stub(schedule(SCHEDULE));
    open(SUITE);
    expect((await screen.findByRole("textbox", { name: "Time" }) as HTMLInputElement).value).toBe("02:00");
    await userEvent.click(screen.getByRole("button", { name: "Save suite" }));
    await waitFor(() => expect(calls.some((entry) => entry.call === "PATCH /suites/s1")).toBe(true));
    expect(puts(calls)).toHaveLength(0);
  });

  it("a refused time shows at the field and the dialog stays open", async () => {
    stub((path, method) => (method === "PUT" && path === "/suites/s1/schedule" ? reply(400, { error: "invalid", field: "time" }) : schedule(null)(path, method, undefined)));
    open(SUITE);
    await userEvent.click(await screen.findByRole("checkbox", { name: /Run every day/ }));
    await userEvent.type(screen.getByRole("textbox", { name: "Time" }), "7:5");
    await userEvent.click(screen.getByRole("button", { name: "Save suite" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Time" }).getAttribute("aria-invalid")).toBe("true"));
    expect((screen.getByRole("button", { name: "Save suite" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows the next run and every missed night in words", async () => {
    stub(
      schedule({
        ...SCHEDULE,
        missed: [
          { date: "2026-11-29", dueAt: "2026-11-29T01:00:00.000Z", reason: "app-not-running" },
          { date: "2026-11-28", dueAt: "2026-11-28T01:00:00.000Z", reason: "suite-busy" },
          { date: "2026-11-27", dueAt: "2026-11-27T01:00:00.000Z", reason: "production-confirmation-needed" },
        ],
      }),
    );
    open(SUITE);
    expect(await screen.findByText(/Next run:/)).toBeTruthy();
    expect(screen.getByText(/Missed 2026-11-29 at \d\d:\d\d: app was not running/)).toBeTruthy();
    expect(screen.getByText(/Missed 2026-11-28 at \d\d:\d\d: a run of this suite was still queued or running/)).toBeTruthy();
    expect(screen.getByText(/Missed 2026-11-27 at \d\d:\d\d: production needs your confirmation/)).toBeTruthy();
  });

  it("asks for the environment's name only when enabled on production, and sends its id only on an exact name", async () => {
    const calls = stub(schedule(null));
    open(ON_PROD);
    const label = "Type Live shop to allow daily runs on production";
    await userEvent.click(await screen.findByRole("checkbox", { name: /Run every day/ }));
    expect(await screen.findByRole("textbox", { name: label })).toBeTruthy();
    await userEvent.click(screen.getByRole("checkbox", { name: /Run every day/ }));
    expect(screen.queryByRole("textbox", { name: label })).toBeNull();
    await userEvent.click(screen.getByRole("checkbox", { name: /Run every day/ }));
    await userEvent.type(screen.getByRole("textbox", { name: "Time" }), "02:00");
    await userEvent.type(screen.getByRole("textbox", { name: label }), "live shop");
    await userEvent.click(screen.getByRole("button", { name: "Save suite" }));
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0]!.body).toEqual({ enabled: true, time: "02:00" });
  });

  it("an exact name sends the environment's id; a refusal shows at the confirmation field", async () => {
    const calls = stub((path, method) => (method === "PUT" && path === "/suites/s1/schedule" ? reply(409, { error: "production-confirmation-required" }) : schedule(null)(path, method, undefined)));
    open(ON_PROD);
    await userEvent.click(await screen.findByRole("checkbox", { name: /Run every day/ }));
    await userEvent.type(screen.getByRole("textbox", { name: "Time" }), "02:00");
    const field = screen.getByRole("textbox", { name: /Type Live shop/ });
    await userEvent.type(field, " Live shop ");
    await userEvent.click(screen.getByRole("button", { name: "Save suite" }));
    await waitFor(() => expect(field.getAttribute("aria-invalid")).toBe("true"));
    expect(puts(calls)[0]!.body).toEqual({ enabled: true, time: "02:00", confirmProduction: PROD });
  });

  it("a schedule already confirmed for the environment shows it, needs no typing and sends no id", async () => {
    const calls = stub(schedule({ ...SCHEDULE, confirmed: true }));
    open(ON_PROD);
    expect(await screen.findByText("Confirmed for Live shop")).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: /Type Live shop/ })).toBeNull();
    const time = screen.getByRole("textbox", { name: "Time" });
    await userEvent.clear(time);
    await userEvent.type(time, "03:30");
    await userEvent.click(screen.getByRole("button", { name: "Save suite" }));
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0]!.body).toEqual({ enabled: true, time: "03:30" });
  });

  it("a 409 on a confirmed schedule reads both again and shows the name field", async () => {
    let reads = 0;
    const calls = stub((path, method) => {
      if (method === "PUT" && path === "/suites/s1/schedule") return reply(409, { error: "production-confirmation-required" });
      if (method === "GET" && path === "/suites/s1/schedule") return reply(200, { schedule: { ...SCHEDULE, confirmed: ++reads === 1 } });
      return undefined;
    });
    open(ON_PROD);
    expect(await screen.findByText("Confirmed for Live shop")).toBeTruthy();
    const time = screen.getByRole("textbox", { name: "Time" });
    await userEvent.clear(time);
    await userEvent.type(time, "03:30");
    await userEvent.click(screen.getByRole("button", { name: "Save suite" }));
    expect(await screen.findByRole("textbox", { name: /Type Live shop/ })).toBeTruthy();
    expect(calls.filter((entry) => entry.call === "GET /suites/s1/schedule")).toHaveLength(2);
    expect((screen.getByRole("textbox", { name: "Time" }) as HTMLInputElement).value).toBe("03:30");
    expect(screen.getByRole("alert").textContent).toContain("Type its name");
  });

  it("a 409 for an environment that became production reads the environments again so the field appears", async () => {
    let reads = 0;
    const calls = stub((path, method) => {
      if (method === "PUT" && path === "/suites/s1/schedule") return reply(409, { error: "production-confirmation-required" });
      if (method === "GET" && path === `/projects/${P}/environments`) return reply(200, [{ ...ENVIRONMENT, production: ++reads > 1 }]);
      return schedule(null)(path, method, undefined);
    });
    open(ON_PROD);
    await userEvent.click(await screen.findByRole("checkbox", { name: /Run every day/ }));
    await userEvent.type(screen.getByRole("textbox", { name: "Time" }), "02:00");
    expect(screen.queryByRole("textbox", { name: /Type Live shop/ })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Save suite" }));
    expect(await screen.findByRole("textbox", { name: /Type Live shop/ })).toBeTruthy();
    expect(calls.filter((entry) => entry.call === `GET /projects/${P}/environments`)).toHaveLength(2);
  });

  it("a saved scope that no longer exists is not changed unasked: no PUT goes out", async () => {
    const calls = stub(schedule({ ...SCHEDULE, target: "gone" }));
    open({ ...SUITE, targets: [{ id: "a", label: "a", args: [] }, { id: "b", label: "b", args: [] }] });
    expect(await screen.findByText("The saved scope no longer exists. Choose another.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Save suite" }));
    await waitFor(() => expect(calls.some((entry) => entry.call === "PATCH /suites/s1")).toBe(true));
    expect(puts(calls)).toHaveLength(0);
  });

  it("the section is labelled by its heading", async () => {
    stub(schedule(null));
    open(SUITE);
    const section = await screen.findByRole("region", { name: "Schedule" });
    expect(section.getAttribute("aria-labelledby")).toBeTruthy();
  });
});

describe("scheduleBody", () => {
  const prod = ENVIRONMENT as Environment;
  const same = { scheduleEnabled: "on", time: "02:00" };

  it("is null without the section, or when nothing changed", () => {
    expect(scheduleBody({}, null, false, null)).toBeNull();
    expect(scheduleBody({ time: "" }, null, false, null)).toBeNull();
    expect(scheduleBody(same, SCHEDULE, false, null)).toBeNull();
    expect(scheduleBody(same, undefined, false, null)).toBeNull();
  });

  it("re-sends an existing schedule when the environment changed, never for a suite without one", () => {
    expect(scheduleBody(same, SCHEDULE, true, null)).toEqual({ enabled: true, time: "02:00" });
    expect(scheduleBody({ time: "" }, null, true, null)).toBeNull();
  });

  it("a changed environment needs the typed name even when the schedule was confirmed", () => {
    const confirmed = { ...SCHEDULE, confirmed: true };
    expect(scheduleBody(same, confirmed, true, prod)).toEqual({ enabled: true, time: "02:00" });
    expect(scheduleBody({ ...same, confirmProduction: "Live shop" }, confirmed, true, prod)?.confirmProduction).toBe(PROD);
    expect(scheduleBody({ ...same, time: "03:00" }, confirmed, false, prod)?.confirmProduction).toBeUndefined(); // nobody typed it: the server keeps a valid confirmation and refuses a void one
  });

  it("the scope counts only when the person chose one that differs", () => {
    expect(scheduleBody({ ...same, target: "" }, SCHEDULE, false, null)).toBeNull();
    expect(scheduleBody({ ...same, target: "all" }, SCHEDULE, false, null)).toBeNull();
    expect(scheduleBody({ ...same, target: "auth" }, SCHEDULE, false, null)).toEqual({ enabled: true, time: "02:00", target: "auth" });
  });

  it("switching off never sends a confirmation", () => {
    expect(scheduleBody({ time: "02:00" }, { ...SCHEDULE, confirmed: true }, false, prod)).toEqual({ enabled: false, time: "02:00" });
  });
});
