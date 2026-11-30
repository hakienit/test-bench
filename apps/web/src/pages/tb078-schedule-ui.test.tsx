import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { Suite } from "../api";
import { MeProvider, useMe } from "../me-context";
import { SuiteDialog } from "./suite-dialog";

// TB-078a: two gaps of the schedule section left by suite-schedule.test.tsx, the load error and the Scope in the PUT body.

const P = "11111111-1111-4111-8111-111111111111";
const TWO: Suite = {
  id: "s1", projectId: P, name: "Unit", kind: "vitest", repositoryId: null, workingDir: "", environmentId: null,
  targets: [{ id: "a", label: "Alpha", args: [] }, { id: "b", label: "Beta", args: [] }],
  env: {}, secretNames: [], originKeys: [], scriptPin: null, timeoutMinutes: 10,
};

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** A local server; the schedule read answers `read`. Every call is recorded as "METHOD /path" with its JSON body. */
function stub(read: () => Response) {
  const calls: Array<{ call: string; body: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url, "http://localhost").pathname.replace("/api/v1", "");
      const method = init?.method ?? "GET";
      calls.push({ call: method + " " + path, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      if (path === "/suites/s1/schedule" && method === "GET") return read();
      if (path === "/suites/s1/schedule" && method === "PUT") return reply(200, { schedule: null });
      if (path === "/me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
      if (method === "PATCH") return reply(200, TWO);
      return reply(200, []);
    }),
  );
  return calls;
}

function AfterMe({ children }: { children: ReactNode }) {
  return useMe().me ? <>{children}</> : null;
}
const open = () =>
  render(
    <MeProvider>
      <AfterMe>
        <SuiteDialog projectId={P} suite={TWO} isOpen onOpenChange={() => undefined} onSaved={() => undefined} />
      </AfterMe>
    </MeProvider>,
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("TB-078a suite schedule section, gaps", () => {
  it("a schedule that cannot be read shows an alert in the section, no fields, and the suite still saves with no schedule request", async () => {
    const calls = stub(() => reply(500, { error: "internal" }));
    open();
    const section = await screen.findByRole("region", { name: "Schedule" });
    expect(await within(section).findByRole("alert")).toBeTruthy();
    expect(within(section).queryByRole("checkbox", { name: /Run every day/ })).toBeNull();
    expect(within(section).queryByRole("textbox", { name: "Time" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Save suite" }));
    await waitFor(() => expect(calls.some((entry) => entry.call === "PATCH /suites/s1")).toBe(true));
    expect(calls.some((entry) => entry.call === "PUT /suites/s1/schedule")).toBe(false);
  });

  it("a suite with several targets shows the Scope select; the scope the person picks goes in the PUT body", async () => {
    const calls = stub(() => reply(200, { schedule: null }));
    open();
    await userEvent.click(await screen.findByRole("checkbox", { name: /Run every day/ }));
    await userEvent.type(screen.getByRole("textbox", { name: "Time" }), "02:00");
    await userEvent.click(screen.getByRole("button", { name: /Scope/ }));
    await userEvent.click(await screen.findByRole("option", { name: "b" }));
    await userEvent.click(screen.getByRole("button", { name: "Save suite" }));
    await waitFor(() => expect(calls.some((entry) => entry.call === "PUT /suites/s1/schedule")).toBe(true));
    expect(calls.find((entry) => entry.call === "PUT /suites/s1/schedule")!.body).toEqual({ enabled: true, time: "02:00", target: "b" });
  });
});
