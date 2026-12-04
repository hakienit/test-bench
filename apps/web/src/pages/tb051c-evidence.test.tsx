import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeProvider, useMe } from "../me-context";
import { CaseEvidence } from "./cycle-evidence";

// TB-051c web: the evidence panel of the open case: list, paste, choose, drop, retry, preview, delete, hidden controls.

const P = "11111111-1111-4111-8111-111111111111";
const reply = (status: number, body?: unknown) =>
  body === undefined ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const art = (id: string, name: string, type: string, step: number | null, over: Record<string, unknown> = {}) => ({
  id, projectId: P, source: "manual", kind: type.startsWith("image/") ? "screenshot" : "file", name, type, size: 2048, step, createdAt: "2026-11-09T10:00:00Z", createdBy: null, sha256: null, baselinePath: null, baselineAccepted: null, ...over,
});

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
}

function stub(options: { items?: unknown[]; me?: unknown; attach?: (call: Call) => Response | undefined } = {}) {
  const calls: Call[] = [];
  let items = options.items ?? [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const parsed = new URL(url, "http://localhost");
      const call = { method: init?.method ?? "GET", path: parsed.pathname.replace("/api/v1", ""), query: parsed.searchParams, body: init?.body };
      calls.push(call);
      if (call.path === "/me") return reply(200, options.me ?? { mode: "local", user: null, projects: null, permissions: [] });
      if (call.method === "GET" && call.path === "/cycles/C1/items/c1/artifacts") return reply(200, { items });
      if (call.method === "POST") {
        const answered = options.attach?.(call);
        if (answered) return answered;
        items = [...items, art("new-" + calls.length, call.query.get("name")!, "image/png", call.query.has("step") ? Number(call.query.get("step")) : null)];
        return reply(201, items[items.length - 1]);
      }
      if (call.method === "DELETE") {
        items = items.filter((item) => (item as { id: string }).id !== call.path.split("/").pop());
        return reply(204);
      }
      return reply(404, { error: "not-found" });
    }),
  );
  return calls;
}

function AfterMe({ children }: { children: ReactNode }) {
  return useMe().me ? <>{children}</> : null;
}
const mount = (props: Partial<Parameters<typeof CaseEvidence>[0]> = {}) =>
  render(
    <MeProvider>
      <AfterMe>
        <CaseEvidence cycleId="C1" caseId="c1" projectId={P} step={2} closed={false} onCount={() => {}} {...props} />
      </AfterMe>
    </MeProvider>,
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const png = (name = "shot.png") => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: "image/png" });
const posts = (calls: Call[]) => calls.filter((call) => call.method === "POST");

describe("evidence panel", () => {
  it("lists files by step: images as thumbnails with alt text, other files by name with a download link, and counts them", async () => {
    stub({ items: [art("a1", "login.png", "image/png", 2), art("a2", "spec.pdf", "application/pdf", null)] });
    const onCount = vi.fn();
    mount({ onCount });
    expect(await screen.findByRole("img", { name: "login.png, step 2" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Whole case" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Download spec.pdf" }).getAttribute("href")).toBe("/api/v1/artifacts/a2");
    expect(screen.queryByRole("img", { name: /spec\.pdf/ })).toBeNull();
    expect(screen.getByText("2 of 20 files")).toBeTruthy();
    expect(onCount).toHaveBeenLastCalledWith("c1", 2);
  });

  it("says what to do when there is none", async () => {
    stub();
    mount();
    expect(await screen.findByText(/No evidence yet\. Paste a screenshot or attach a file\./)).toBeTruthy();
  });

  it("chosen files go up as kind=file on the current step; the whole-case target sends no step", async () => {
    const calls = stub();
    mount();
    await screen.findByText(/No evidence yet/);
    const input = screen.getByLabelText("Files to attach to this case");
    await userEvent.upload(input, [png("a.png"), new File(["hello"], "notes.txt", { type: "text/plain" })]);
    await waitFor(() => expect(posts(calls)).toHaveLength(2));
    expect(posts(calls).map((call) => [call.query.get("kind"), call.query.get("name"), call.query.get("step")])).toEqual([
      ["file", "a.png", "2"],
      ["file", "notes.txt", "2"],
    ]);
    expect(await screen.findByRole("img", { name: "a.png, step 2" })).toBeTruthy();

    await userEvent.click(screen.getByRole("radio", { name: "Whole case" }));
    await userEvent.upload(input, png("whole.png"));
    await waitFor(() => expect(posts(calls)).toHaveLength(3));
    expect(posts(calls)[2]!.query.has("step")).toBe(false);
  });

  it("refuses more than five files without sending any", async () => {
    const calls = stub();
    mount();
    await screen.findByText(/No evidence yet/);
    await userEvent.upload(screen.getByLabelText("Files to attach to this case"), Array.from({ length: 6 }, (_, at) => png(`f${at}.png`)));
    expect((await screen.findByRole("alert")).textContent).toBe("Attach up to 5 files at a time.");
    expect(posts(calls)).toHaveLength(0);
  });

  it("a pasted image goes up as kind=screenshot named paste.png on the current step; pasted text is left alone", async () => {
    const calls = stub();
    mount();
    await screen.findByText(/No evidence yet/);
    fireEvent.paste(document.body, { clipboardData: { files: [png("image.png")], getData: () => "" } });
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect([posts(calls)[0]!.query.get("kind"), posts(calls)[0]!.query.get("name"), posts(calls)[0]!.query.get("step")]).toEqual(["screenshot", "paste.png", "2"]);
    expect(posts(calls)[0]!.body).toBeInstanceOf(File);

    fireEvent.paste(document.body, { clipboardData: { files: [], getData: () => "some text" } });
    // Image beside text, pasted into a box: the text wins.
    const box = document.createElement("textarea");
    document.body.append(box);
    fireEvent.paste(box, { clipboardData: { files: [png()], getData: () => "typed words" } });
    box.remove();
    await new Promise((done) => setTimeout(done, 20));
    expect(posts(calls)).toHaveLength(1);
  });

  it("dropped files go up as kind=file", async () => {
    const calls = stub();
    mount();
    await screen.findByText(/No evidence yet/);
    fireEvent.drop(screen.getByText(/drop files here/).closest("div")!, { dataTransfer: { files: [png("dropped.png")] } });
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0]!.query.get("kind")).toBe("file");
  });

  it("a failed upload shows the reason and Retry sends the same file again; the list gains it once it works", async () => {
    let attempts = 0;
    const calls = stub({ attach: () => (++attempts === 1 ? reply(415, { error: "unsupported-type" }) : undefined) });
    mount();
    await screen.findByText(/No evidence yet/);
    await userEvent.upload(screen.getByLabelText("Files to attach to this case"), png("again.png"));
    expect(await screen.findByText("again.png: upload failed, retry")).toBeTruthy();
    expect(screen.getByText("Only PNG, JPEG, WebP, GIF, PDF, TXT or LOG files can be attached.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Retry again.png" }));
    expect(await screen.findByRole("img", { name: "again.png, step 2" })).toBeTruthy();
    expect(posts(calls)).toHaveLength(2);
    expect(posts(calls)[1]!.body).toBe(posts(calls)[0]!.body);
    expect(screen.queryByText(/upload failed/)).toBeNull();
  });

  it("opens a preview with Enter and closes it with Escape; a PDF is never framed", async () => {
    stub({ items: [art("a1", "login.png", "image/png", 2), art("a2", "spec.pdf", "application/pdf", null)] });
    mount();
    const thumb = (await screen.findByRole("img", { name: "login.png, step 2" })).closest("button")!;
    thumb.focus();
    await userEvent.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "login.png" });
    expect(within(dialog).getByRole("img", { name: "login.png" })).toBeTruthy();
    // Enter on a button makes an emulated click, so React Aria moves focus into the dialog after a frame, not at once;
    // an Escape sent while focus is still on the thumbnail is outside the dialog and ignored.
    await waitFor(() => expect(dialog.contains(document.activeElement), "focus moves into the dialog").toBe(true));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await userEvent.click(screen.getByRole("button", { name: "spec.pdf, whole case" }));
    const pdf = await screen.findByRole("dialog", { name: "spec.pdf" });
    expect(pdf.querySelector("iframe, embed, object, img")).toBeNull();
    expect(within(pdf).getByRole("link", { name: "Download" })).toBeTruthy();
  });

  it("deletes after a confirmation that names the file", async () => {
    const calls = stub({ items: [art("a1", "login.png", "image/png", 2)] });
    mount();
    await userEvent.click(await screen.findByRole("button", { name: "Delete login.png" }));
    const dialog = await screen.findByRole("alertdialog").catch(() => screen.getByRole("dialog"));
    expect(within(dialog).getByRole("heading", { name: "Delete login.png?" })).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete file" }));
    await waitFor(() => expect(calls.some((call) => call.method === "DELETE" && call.path === "/cycles/C1/artifacts/a1")).toBe(true));
    expect(await screen.findByText(/No evidence yet/)).toBeTruthy();
  });

  it("a closed cycle and a hosted account without manual.execute can look but not paste, attach or delete", async () => {
    const calls = stub({ items: [art("a1", "login.png", "image/png", 2)] });
    const view = mount({ closed: true });
    await screen.findByRole("img", { name: "login.png, step 2" });
    expect(screen.queryByLabelText("Files to attach to this case")).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete login.png" })).toBeNull();
    fireEvent.paste(document.body, { clipboardData: { files: [png()], getData: () => "" } });
    view.unmount();

    const user = { username: "vi", name: "Vi", admin: false, kind: "internal" };
    stub({ items: [art("a1", "login.png", "image/png", 2)], me: { mode: "hosted", user, projects: { [P]: [] }, permissions: [] } });
    mount();
    await screen.findByRole("img", { name: "login.png, step 2" });
    expect(screen.queryByLabelText("Files to attach to this case")).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete login.png" })).toBeNull();
    expect(posts(calls)).toHaveLength(0);
  });

  it("shows the server's reason when the list cannot be read", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (String(url).endsWith("/me") ? reply(200, { mode: "local", user: null, projects: null, permissions: [] }) : reply(403, { error: "forbidden" }))));
    mount();
    expect((await screen.findByText("Your role does not allow this.")).textContent).toBeTruthy();
  });
});
