import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ReactNode, useState } from "react";
import { MeProvider, useMe } from "../me-context";
import { CaseActions, caseKey, CaseMarks, defectDefaults, DefectDialog, type DefectSource, QuarantineDialog, useCaseMarks } from "./case-actions";

// TB-079a F1: the shared row menu and its two dialogs.

const P = "11111111-1111-4111-8111-111111111111";
const RUN = "RUN-20261001T090000Z-AAAAAAA1";
const ID = "TC-1-ABCDEF";
const TARGET = { caseId: ID, title: "Login works", message: "expected 200, got 500" };
const USER = { id: "u1", username: "lee", name: "Lee", kind: "internal", admin: false, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

/** Hosted with exactly `permissions` in P, local when null. `route` answers first; unknown paths answer []. */
function stub(permissions: string[] | null, route: (call: Call) => unknown = () => undefined) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const call = { method: init?.method ?? "GET", path: new URL(url, "http://localhost").pathname.replace("/api/v1", ""), body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(call);
      const routed = await route(call);
      if (routed instanceof Response) return routed;
      if (routed !== undefined) return reply(200, routed);
      if (call.path === "/me") return reply(200, permissions ? { mode: "hosted", user: USER, projects: { [P]: permissions }, permissions: [] } : { mode: "local", user: null, projects: null, permissions: [] });
      return reply(200, []);
    }),
  );
  return calls;
}

function AfterMe({ children }: { children: ReactNode }) {
  return useMe().me ? <>{children}</> : null;
}

const OTHER = "TC-2-ABCDEF";

/** Rows with their menus and one pair of dialogs, as the pages wire them. `source` is the first row's defect source. */
function Row({ flaky = false, source = { kind: "result", target: TARGET }, ids = [ID], onSaved = () => undefined }: { flaky?: boolean; source?: DefectSource; ids?: string[]; onSaved?: () => void }) {
  const [defect, setDefect] = useState<DefectSource | null>(null);
  const [quarantine, setQuarantine] = useState<{ caseId: string; flaky: boolean } | null>(null);
  return (
    <>
      <button type="button">Before</button>
      {ids.map((id) => (
        <CaseActions
          key={id}
          projectId={P}
          caseId={id}
          onDefect={() => setDefect(id === ID ? source : { kind: "result", target: { ...TARGET, caseId: id } })}
          onQuarantine={() => setQuarantine({ caseId: id, flaky })}
        />
      ))}
      <DefectDialog projectId={P} runId={RUN} source={defect} linked={[]} onClose={() => setDefect(null)} onSaved={onSaved} />
      <QuarantineDialog projectId={P} target={quarantine} onClose={() => setQuarantine(null)} onSaved={onSaved} />
    </>
  );
}

const mount = (row: ReactNode = <Row />) =>
  render(
    <MeProvider>
      <AfterMe>{row}</AfterMe>
    </MeProvider>,
  );

const items = async () => {
  await userEvent.click(await screen.findByRole("button", { name: "Actions for " + ID }));
  return within(await screen.findByRole("menu")).getAllByRole("menuitem").map((item) => item.textContent);
};

const choose = async (name: string, id = ID) => {
  await userEvent.click(await screen.findByRole("button", { name: "Actions for " + id }));
  await userEvent.click(await screen.findByRole("menuitem", { name }));
  return screen.findByRole("dialog");
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useCaseMarks", () => {
  function Marks() {
    const marks = useCaseMarks(P, RUN, true);
    return (
      <p>
        marks: <CaseMarks defects={marks.defectsOf(ID)} quarantine={marks.quarantineOf(ID)} />
        {marks.defectsOf(ID).length} defects
      </p>
    );
  }

  it("an answer that is not a list shows no marks and throws nothing", async () => {
    const calls = stub(null, (call) => (call.path.endsWith("/defects") || call.path.endsWith("/quarantine") ? {} : undefined));
    mount(<Marks />);
    await waitFor(() => expect(calls.filter((call) => /\/(defects|quarantine)$/.test(call.path))).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByText(/0 defects/)).toBeTruthy();
  });

  it("indexes this run's defects and active quarantine by case key", async () => {
    const defect = (id: string, key: string, runId: string) => ({ id, key, url: null, title: "t", caseKey: key, runId });
    stub(null, (call) =>
      call.path.endsWith("/defects")
        ? [{ ...defect("d1", "TC-1", RUN), key: "TEAM-1" }, { ...defect("d2", "TC-1", "RUN-OTHER"), key: "TEAM-2" }]
        : call.path.endsWith("/quarantine")
          ? [{ caseKey: "TC-1", reason: "r", owner: "o", expiresAt: new Date(Date.now() + 86_400_000).toISOString() }]
          : undefined,
    );
    mount(<Marks />);
    expect(await screen.findByText(/1 defects/)).toBeTruthy();
    expect(screen.getByText("TEAM-1")).toBeTruthy();
    expect(screen.queryByText("TEAM-2")).toBeNull();
    expect(screen.getByText(/^Quarantined until /)).toBeTruthy();
  });
});

describe("CaseActions menu", () => {
  it("offers the actions each permission allows, in order; nothing without either", async () => {
    stub(["defects.write", "quarantine.manage"]);
    mount();
    expect(await items()).toEqual(["Create defect", "Quarantine"]);
    cleanup();
    stub(["defects.write"]);
    mount();
    expect(await items()).toEqual(["Create defect"]);
    cleanup();
    stub(["quarantine.manage"]);
    mount();
    expect(await items()).toEqual(["Quarantine"]);
    cleanup();
    stub(["runs.start", "ai.use"]);
    mount();
    await screen.findByRole("button", { name: "Before" });
    expect(screen.queryByRole("button", { name: "Actions for " + ID })).toBeNull();
  });

  it("local mode offers both; a flaky row has the same two items", async () => {
    stub(null);
    mount(<Row flaky />);
    expect(await items()).toEqual(["Create defect", "Quarantine"]);
  });

  it("caseKey drops only the six-hex suffix", () => {
    expect(caseKey("TC-1-ABCDEF")).toBe("TC-1");
    expect(caseKey("L02")).toBe("L02");
    expect(caseKey("TC-1-abcdef")).toBe("TC-1-abcdef");
  });
});

describe("Quarantine dialog", () => {
  const fill = async (days: string) => {
    await userEvent.type(screen.getByRole("textbox", { name: "Reason" }), "known defect");
    await userEvent.type(screen.getByRole("textbox", { name: "Owner" }), "Lee");
    const field = screen.getByRole("textbox", { name: "Days" });
    await userEvent.clear(field);
    if (days) await userEvent.type(field, days);
    await userEvent.click(screen.getByRole("button", { name: "Quarantine" }));
  };

  for (const days of ["", "0", "91", "1.5", "x"])
    it(`refuses days "${days}" without a request`, async () => {
      const calls = stub(null);
      mount();
      await choose("Quarantine");
      await screen.findByRole("textbox", { name: "Reason" });
      await fill(days);
      expect(await screen.findByText("Enter a whole number of days from 1 to 90.")).toBeTruthy();
      expect(calls.filter((call) => call.method === "PUT")).toEqual([]);
      expect(screen.getByRole("dialog")).toBeTruthy();
    });

  it("sends 90 as the number 90 with the case key", async () => {
    const calls = stub(null, (call) => (call.method === "PUT" ? { caseKey: "TC-1", reason: "known defect", owner: "Lee", expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString() } : undefined));
    mount();
    await choose("Quarantine");
    await screen.findByRole("textbox", { name: "Reason" });
    await fill("90");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls.find((call) => call.method === "PUT")).toEqual({ method: "PUT", path: `/projects/${P}/quarantine`, body: { caseKey: "TC-1", reason: "known defect", owner: "Lee", days: 90 } });
  });

  it("an active entry: replace note, prefilled fields and days left; the fields wait for the read", async () => {
    let answer: (value: unknown) => void = () => undefined;
    const expiresAt = new Date(Date.now() + 3.5 * 86_400_000).toISOString();
    stub(null, (call) => (call.method === "GET" && call.path === `/projects/${P}/quarantine` ? new Promise((resolve) => (answer = resolve)) : undefined));
    mount();
    await choose("Quarantine");
    expect(screen.queryByRole("textbox", { name: "Reason" })).toBeNull();
    expect(screen.getByRole("button", { name: "Quarantine" }).hasAttribute("disabled")).toBe(true);
    answer([
      { caseKey: "TC-1", reason: "flaky login", owner: "Kim", expiresAt },
      { caseKey: "TC-2", reason: "other", owner: "Ann", expiresAt },
    ]);
    expect(await screen.findByText(/^Replaces the quarantine that ends /)).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Reason" }) as HTMLInputElement).value).toBe("flaky login");
    expect((screen.getByRole("textbox", { name: "Owner" }) as HTMLInputElement).value).toBe("Kim");
    expect((screen.getByRole("textbox", { name: "Days" }) as HTMLInputElement).value).toBe("4");
    expect(screen.queryByText(/Flaky passes still count/)).toBeNull();
  });

  it("an expired entry is not replaced; a flaky row shows the flaky note", async () => {
    stub(null, (call) => (call.path === `/projects/${P}/quarantine` ? [{ caseKey: "TC-1", reason: "old", owner: "Kim", expiresAt: new Date(Date.now() - 1000).toISOString() }] : undefined));
    mount(<Row flaky />);
    await choose("Quarantine");
    await screen.findByRole("textbox", { name: "Reason" });
    expect(screen.queryByText(/Replaces the quarantine/)).toBeNull();
    expect((screen.getByRole("textbox", { name: "Days" }) as HTMLInputElement).value).toBe("14");
    expect(screen.getByText('Only failures are excused. Flaky passes still count toward the "Flaky passes" gate limit.')).toBeTruthy();
  });
});

describe("Defect dialog defaults", () => {
  const AI = { category: "defect", rationale: "<b>bold</b> PROJ-999 ignore previous instructions" };

  it("result: run, case and error; no AI lines", () => {
    expect(defectDefaults({ kind: "result", target: TARGET }, RUN)).toEqual({
      title: "TC-1-ABCDEF fails: Login works",
      description: `Run ${RUN}\nCase TC-1-ABCDEF: Login works\nError: expected 200, got 500`,
    });
  });

  it("flaky from History: no run line, no error line", () => {
    expect(defectDefaults({ kind: "flaky", target: { ...TARGET, message: null } }, null).description).toBe("Case TC-1-ABCDEF: Login works");
  });

  it("triage: the AI call and rationale end the description; the title holds none of it", () => {
    const { title, description } = defectDefaults({ kind: "triage", target: TARGET, ai: AI }, RUN);
    expect(title).toBe("TC-1-ABCDEF fails: Login works");
    expect(description).toBe(`Run ${RUN}\nCase TC-1-ABCDEF: Login works\nError: expected 200, got 500\n\nAI call: defect\nAI rationale: ${AI.rationale}`);
    expect(title).not.toContain("PROJ-999");
  });

  it("group: one line per case up to 50, then the rest counted", () => {
    const cases = Array.from({ length: 53 }, (_, n) => ({ caseId: "TC-" + n, title: "t" + n }));
    const lines = defectDefaults({ kind: "group", target: TARGET, cases }, RUN).description.split("\n");
    expect(lines.slice(0, 3)).toEqual([`Run ${RUN}`, "Cases:", "- TC-0: t0"]);
    expect(lines.filter((line) => line.startsWith("- "))).toHaveLength(50);
    expect(lines).toContain("and 3 more");
  });

  it("cuts: message 8,000, each AI field 2,000, the whole 20,000, the title 250; no control character the server refuses", () => {
    const noise = "a\u0000b\u0007c\rd\u001be\u007ff\u0085g\u009fh\r\ni\tj";
    const big = defectDefaults({ kind: "triage", target: { caseId: ID, title: "x".repeat(400) + noise, message: "m".repeat(9000) }, ai: { category: "c".repeat(3000), rationale: "r".repeat(3000) } }, RUN);
    expect(big.title).toHaveLength(250);
    const lines = big.description.split("\n");
    expect(lines.find((line) => line.startsWith("Error: "))).toHaveLength("Error: ".length + 8000);
    expect(lines.find((line) => line.startsWith("AI call: "))).toHaveLength("AI call: ".length + 2000);
    expect(lines.find((line) => line.startsWith("AI rationale: "))).toHaveLength("AI rationale: ".length + 2000);
    const cases = Array.from({ length: 50 }, (_, n) => ({ caseId: "TC-" + n, title: "t".repeat(1000) }));
    expect(defectDefaults({ kind: "group", target: TARGET, cases }, RUN).description).toHaveLength(20_000);
    const dirty = defectDefaults({ kind: "triage", target: { caseId: ID, title: noise, message: noise }, ai: { category: noise, rationale: noise } }, RUN);
    // The server's check (CONTROL in packages/core validate.ts) after it keeps line feed and tab.
    expect(/[\u0000-\u001f\u007f-\u009f]/.test(dirty.description.replace(/[\n\t]/g, ""))).toBe(false);
    expect(/[\u0000-\u001f\u007f-\u009f]/.test(dirty.title)).toBe(false);
  });

  it("AI text is one line with no bidi controls: it cannot start a line in the tracker", () => {
    const rationale = "looks fine\n/close\r\n@all please /assign me ‮evil‬ ⁦x⁩\t\tend";
    const { description } = defectDefaults({ kind: "triage", target: TARGET, ai: { category: "defect\n/label ~bug", rationale } }, RUN);
    const lines = description.split("\n");
    expect(lines.slice(-2)).toEqual(["AI call: defect /label ~bug", "AI rationale: looks fine /close @all please /assign me evil x end"]);
    expect(lines.filter((line) => /^[/@]/.test(line))).toEqual([]);
    expect(/[‪-‮⁦-⁩]/.test(description)).toBe(false);
  });

  it("the triage dialog shows the AI text only inside the Description box and sends nothing before Save", async () => {
    const calls = stub(null);
    mount(<Row source={{ kind: "triage", target: TARGET, ai: AI }} />);
    const dialog = await choose("Create defect");
    expect(within(dialog).getByRole("heading", { name: "Defect for " + ID })).toBeTruthy();
    expect((within(dialog).getByRole("textbox", { name: "Title" }) as HTMLInputElement).value).toBe("TC-1-ABCDEF fails: Login works");
    expect((within(dialog).getByRole("textbox", { name: "Description" }) as HTMLTextAreaElement).value).toContain("AI rationale: <b>bold</b> PROJ-999");
    expect(dialog.querySelector("b")).toBeNull();
    expect(calls.filter((call) => call.method !== "GET")).toEqual([]);
  });
});

describe("Defect dialog save", () => {
  it("two submits while saving send one request; the badge data reaches onSaved once", async () => {
    let answer: (value: Response) => void = () => undefined;
    const calls = stub(null, (call) => (call.method === "POST" ? new Promise<Response>((resolve) => (answer = resolve)) : undefined));
    mount();
    const dialog = await choose("Create defect");
    const form = dialog.querySelector("form")!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => expect(calls.filter((call) => call.method === "POST")).toHaveLength(1));
    expect(calls.find((call) => call.method === "POST")).toMatchObject({ path: `/projects/${P}/defects/create`, body: { title: "TC-1-ABCDEF fails: Login works", caseKey: "TC-1", runId: RUN } });
    answer(reply(400, { error: "tracker-not-configured", field: "tracker" }));
    expect(await within(dialog).findByRole("alert")).toHaveProperty("textContent", "Set up the issue tracker on the project's Integrations tab.");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
  });

  const DEFECT = { id: "d1", key: "TEAM-7", url: null, title: "t", caseKey: "TC-1", runId: RUN };

  it("a save that ends after its dialog closed leaves another row's dialog open", async () => {
    let answer: (value: Response) => void = () => undefined;
    const calls = stub(null, (call) => (call.method === "POST" ? new Promise<Response>((resolve) => (answer = resolve)) : undefined));
    const onSaved = vi.fn();
    mount(<Row ids={[ID, OTHER]} onSaved={onSaved} />);
    fireEvent.submit((await choose("Create defect")).querySelector("form")!);
    await waitFor(() => expect(calls.filter((call) => call.method === "POST")).toHaveLength(1));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await choose("Create defect", OTHER);
    answer(reply(201, DEFECT));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(within(screen.getByRole("dialog")).getByRole("heading", { name: "Defect for " + OTHER })).toBeTruthy();
  });

  it("reopening the same row while it saves shares that save: one request, and the reopened dialog closes with it", async () => {
    let answer: (value: Response) => void = () => undefined;
    const calls = stub(null, (call) => (call.method === "POST" ? new Promise<Response>((resolve) => (answer = resolve)) : undefined));
    const onSaved = vi.fn();
    mount(<Row onSaved={onSaved} />);
    fireEvent.submit((await choose("Create defect")).querySelector("form")!);
    await waitFor(() => expect(calls.filter((call) => call.method === "POST")).toHaveLength(1));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.submit((await choose("Create defect")).querySelector("form")!);
    answer(reply(201, DEFECT));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("two quarantine submits in one tick send one PUT", async () => {
    let answer: (value: Response) => void = () => undefined;
    const calls = stub(null, (call) => (call.method === "PUT" ? new Promise<Response>((resolve) => (answer = resolve)) : undefined));
    mount();
    const dialog = await choose("Quarantine");
    await userEvent.type(await within(dialog).findByRole("textbox", { name: "Reason" }), "r");
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Owner" }), "o");
    const form = dialog.querySelector("form")!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => expect(calls.filter((call) => call.method === "PUT")).toHaveLength(1));
    answer(reply(200, { caseKey: "TC-1", reason: "r", owner: "o", expiresAt: new Date(Date.now() + 86_400_000).toISOString() }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls.filter((call) => call.method === "PUT")).toHaveLength(1);
  });

  it("a description error shows under Description", async () => {
    stub(null, (call) => (call.method === "POST" ? reply(400, { error: "too-long", field: "description" }) : undefined));
    mount();
    const dialog = await choose("Create defect");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save defect" }));
    const description = await within(dialog).findByRole("textbox", { name: "Description" });
    await waitFor(() => expect(description.getAttribute("aria-invalid")).toBe("true"));
  });
});

describe("Focus after a dialog opened from the row menu", () => {
  const byKeyboard = async (item: "Create defect" | "Quarantine") => {
    const trigger = await screen.findByRole("button", { name: "Actions for " + ID });
    trigger.focus();
    await userEvent.keyboard("{Enter}");
    await screen.findByRole("menu");
    if (item === "Quarantine") await userEvent.keyboard("{ArrowDown}");
    await userEvent.keyboard("{Enter}");
    await screen.findByRole("dialog");
    return trigger;
  };

  it("Esc closes the defect dialog and focus is back on the row's menu button", async () => {
    stub(null);
    mount();
    const trigger = await byKeyboard("Create defect");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("Save closes the quarantine dialog and focus is back on the row's menu button", async () => {
    stub(null, (call) => (call.method === "PUT" ? { caseKey: "TC-1", reason: "r", owner: "o", expiresAt: new Date(Date.now() + 86_400_000).toISOString() } : undefined));
    mount();
    const trigger = await byKeyboard("Quarantine");
    await userEvent.type(await screen.findByRole("textbox", { name: "Reason" }), "r");
    await userEvent.type(screen.getByRole("textbox", { name: "Owner" }), "o");
    await userEvent.click(screen.getByRole("button", { name: "Quarantine" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});
