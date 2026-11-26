import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./app";

const reply = (status: number, body?: unknown) =>
  body === undefined ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Answers `routes` first ("GET /me" style keys), then empty data like a fresh local instance. */
function stubServer(routes: (call: string, body: unknown) => Response | undefined = () => undefined) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const call = (init?.method ?? "GET") + " " + url.replace("/api/v1", "");
    const routed = routes(call, init?.body ? JSON.parse(String(init.body)) : undefined);
    if (routed) return routed;
    if (call === "GET /me") return reply(200, { mode: "local", user: null, projects: null, permissions: [] });
    // Counts are optional for the shell; a project without them keeps the sidebar plain.
    if (url.endsWith("/summary")) return reply(404, { error: "not-found" });
    return reply(200, /\/(projects|environments|repositories|secrets|members)$/.test(url) ? [] : url.endsWith("/live") ? { active: null, queued: [] } : {});
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

// The shell asks the server who is signed in, then for projects, counts and the live run; answer with empty data.
beforeEach(() => void stubServer());

/** The shell appears once /me has answered. */
async function renderApp() {
  render(<App />);
  await screen.findByRole("navigation", { name: "Breadcrumb" });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  location.hash = "";
  localStorage.clear();
  document.documentElement.classList.remove("dark");
});

describe("App shell", () => {
  it("opens the page named in the hash, marks it current and shows its breadcrumb", async () => {
    location.hash = "#/runs";
    render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: "Live runs" })).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(nav.querySelector('[aria-current="page"]')?.textContent).toBe("Live runs");
    expect(screen.getByRole("navigation", { name: "Breadcrumb" }).textContent).toBe("Execute›Live runs");
  });

  it("still opens older links without the slash", async () => {
    location.hash = "#settings";
    render(<App />);
    expect(await screen.findByRole("heading", { level: 1, name: "Settings" })).toBeTruthy();
  });

  // TB-067 criterion 85: an unknown first part is a "Page not found" page (tb067e-nav.test.tsx); only a missing one is Overview.
  it("falls back to Overview for an empty hash", async () => {
    location.hash = "#/";
    await renderApp();
    expect(screen.getByRole("heading", { level: 1, name: "Overview" })).toBeTruthy();
  });

  it("toggles and stores the theme", async () => {
    await renderApp();
    await userEvent.click(screen.getByRole("button", { name: "Use dark theme" }));
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(localStorage.getItem("test-bench-theme")).toBe("dark");
    expect(screen.getByRole("button", { name: "Use light theme" })).toBeTruthy();
  });

  it("opens search with / and goes to a page with g then a letter", async () => {
    await renderApp();
    await userEvent.keyboard("/");
    expect(await screen.findByRole("dialog", { name: "Search" })).toBeTruthy();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await userEvent.keyboard("gc");
    await waitFor(() => expect(location.hash).toBe("#/cases"));
  });

  it("does nothing on letter keys when single-key shortcuts are off", async () => {
    localStorage.setItem("test-bench-shortcuts", "off");
    location.hash = "#/overview";
    await renderApp();
    await userEvent.keyboard("gc");
    await userEvent.keyboard("/");
    expect(location.hash).toBe("#/overview");
    expect(screen.queryByRole("dialog")).toBeNull();
    await userEvent.keyboard("{Control>}k{/Control}");
    expect(await screen.findByRole("dialog", { name: "Search" })).toBeTruthy();
  });

  it("lists only Manual QC's own keys on a QC session", async () => {
    location.hash = "#/manual/cycle-1";
    await renderApp();
    await userEvent.keyboard("?");
    const sheet = await screen.findByRole("dialog", { name: "Keyboard shortcuts" });
    expect(sheet.textContent).toContain("Pass the current step");
    expect(sheet.textContent).not.toContain("Go to Overview");
  });

  it("AC19: the Manual QC sheet lists P F B S, A, D, Esc, N, Shift+N, j, k and Enter", async () => {
    location.hash = "#/manual/cycle-1";
    await renderApp();
    await userEvent.keyboard("?");
    const sheet = await screen.findByRole("dialog", { name: "Keyboard shortcuts" });
    const keys = [...sheet.querySelectorAll("kbd")].map((key) => key.textContent);
    for (const key of ["P", "F", "B", "S", "A", "D", "Esc", "N", "Shift", "j", "k", "Enter"]) expect(keys, `key ${key}`).toContain(key);
    expect(sheet.textContent).toMatch(/pass (the )?remaining/i);
    expect(sheet.textContent).toMatch(/defect/i);
    expect(sheet.textContent).toMatch(/leave (a|the) text box/i);
  });
});

const PROJECT = { id: "11111111-1111-4111-8111-111111111111", name: "Shop", description: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
const ADA = { id: "22222222-2222-4222-8222-222222222222", username: "ada", name: "Ada Admin", kind: "internal", admin: true, disabled: false, expiresAt: null, mustChangePassword: false, createdAt: "2026-01-01T00:00:00Z", lastLoginAt: null };
const hostedMe = (user = ADA) => ({ mode: "hosted", user, projects: { [PROJECT.id]: ["members.manage"] }, permissions: ["members.manage"] });

describe("Accounts", () => {
  it("shows no sign-in, user menu or Members tab on a local instance", async () => {
    stubServer((call) => (call === "GET /projects" ? reply(200, [PROJECT]) : call === "GET /projects/" + PROJECT.id ? reply(200, PROJECT) : undefined));
    location.hash = "#/projects/" + PROJECT.id;
    await renderApp();
    expect(await screen.findByRole("tab", { name: "Environments" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Secrets" })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "Members" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Sign in" })).toBeNull();
    expect(screen.getByText("Local only")).toBeTruthy();
  });

  it("shows the sign-in screen on a hosted instance without a session, then the app", async () => {
    let signedIn = false;
    const fetch = stubServer((call, body) => {
      if (call === "POST /auth/login") {
        signedIn = (body as { password: string }).password === "correct horse battery";
        return signedIn ? reply(200, { user: ADA }) : reply(400, { error: "invalid-credentials", field: "credentials" });
      }
      if (!signedIn) return reply(401, { error: "login-required" });
      if (call === "GET /me") return reply(200, hostedMe());
      if (call === "GET /projects") return reply(200, [PROJECT]);
      if (call === "GET /projects/" + PROJECT.id) return reply(200, PROJECT);
      return undefined;
    });
    location.hash = "#/projects/" + PROJECT.id;
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Breadcrumb" })).toBeNull();
    await userEvent.type(screen.getByLabelText("Username"), "ada");
    await userEvent.type(screen.getByLabelText("Password"), "wrong");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The username or password is wrong.");
    await userEvent.clear(screen.getByLabelText("Password"));
    await userEvent.type(screen.getByLabelText("Password"), "correct horse battery");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("button", { name: "Ada Admin" })).toBeTruthy();
    expect(screen.queryByText("Local only")).toBeNull();
    expect(await screen.findByRole("tab", { name: "Members" })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "Secrets" })).toBeNull();
    expect(fetch).toHaveBeenCalledWith("/api/v1/auth/login", expect.objectContaining({ body: JSON.stringify({ username: "ada", password: "correct horse battery" }) }));
  });

  it("asks for a new password while the account has a temporary one", async () => {
    let changed = false;
    stubServer((call, body) => {
      if (call === "GET /me") return reply(200, hostedMe({ ...ADA, mustChangePassword: !changed }));
      if (call === "PUT /me/password") {
        expect(body).toEqual({ current: "temporary-password", password: "my own password" });
        changed = true;
        return reply(204);
      }
      if (!changed) return reply(403, { error: "password-change-required" });
      return undefined;
    });
    render(<App />);
    expect(await screen.findByRole("heading", { name: "Choose a new password" })).toBeTruthy();
    await userEvent.type(screen.getByLabelText("Current password"), "temporary-password");
    await userEvent.type(screen.getByLabelText("New password"), "my own password");
    await userEvent.type(screen.getByLabelText("Repeat new password"), "my own passwort");
    await userEvent.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByText("The passwords do not match.")).toBeTruthy();
    await userEvent.clear(screen.getByLabelText("Repeat new password"));
    await userEvent.type(screen.getByLabelText("Repeat new password"), "my own password");
    await userEvent.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByRole("button", { name: "Ada Admin" })).toBeTruthy();
  });
});

describe("App start and sign-in states (TB-001)", () => {
  it("shows the brand and a loading status, not a blank screen, while /me is pending", async () => {
    stubServer((call) => (call === "GET /me" ? new Promise<Response>(() => {}) as unknown as Response : undefined));
    const { container } = render(<App />);
    expect(await screen.findByRole("status")).toBeTruthy();
    expect(screen.getByText("TEST BENCH")).toBeTruthy();
    expect(container.textContent).not.toBe("");
    // The brand is a mark, not a heading; the shell is not shown yet.
    expect(screen.queryByRole("heading")).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Breadcrumb" })).toBeNull();
  });

  function hostedSignIn(login: (body: unknown) => Response | Promise<Response>) {
    stubServer((call, body) => (call === "POST /auth/login" ? (login(body) as Response) : call === "GET /me" ? reply(401, { error: "login-required" }) : undefined));
  }

  it("marks both fields invalid and linked to the alert after wrong credentials", async () => {
    hostedSignIn(() => reply(400, { error: "invalid-credentials", field: "credentials" }));
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Sign in" });
    await userEvent.type(screen.getByLabelText("Username"), "ada");
    await userEvent.type(screen.getByLabelText("Password"), "wrong");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("The username or password is wrong.");
    expect(alert.id).not.toBe("");
    for (const label of ["Username", "Password"]) {
      const field = screen.getByLabelText(label);
      expect(field.getAttribute("aria-invalid"), label).toBe("true");
      expect((field.getAttribute("aria-describedby") ?? "").split(" "), label).toContain(alert.id);
    }
  });

  it("shows a pending state with aria-busy while the login request is in flight", async () => {
    let finish!: (response: Response) => void;
    hostedSignIn(() => new Promise<Response>((resolve) => (finish = resolve)));
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Sign in" });
    await userEvent.type(screen.getByLabelText("Username"), "ada");
    await userEvent.type(screen.getByLabelText("Password"), "pw");
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    const pending = await screen.findByRole("button", { name: "Signing in…" });
    expect(pending.getAttribute("aria-busy")).toBe("true");
    // A second press while pending must not send a second request. A pointer click would leave React Aria's 80 ms
    // fallback click timer running, and it fires after the button is enabled again when the machine is busy.
    fireEvent.click(pending);
    const logins = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/auth/login"));
    expect(logins()).toHaveLength(1);
    finish(reply(400, { error: "invalid-credentials", field: "credentials" }));
    expect((await screen.findByRole("button", { name: "Sign in" })).getAttribute("aria-busy")).not.toBe("true");
    expect(logins()).toHaveLength(1);
  });

  it("the sign-in title is the only heading and the brand is not one", async () => {
    hostedSignIn(() => reply(400, { error: "invalid-credentials", field: "credentials" }));
    render(<App />);
    const h1 = await screen.findByRole("heading", { level: 1, name: "Sign in" });
    expect(screen.getAllByRole("heading")).toEqual([h1]);
  });
});

describe("App start when /me fails (TB-045 C2)", () => {
  it("C2: a failed /me that is not a missing session shows an error with Retry, not the loading screen or the app", async () => {
    let answers = 0;
    stubServer((call) => (call === "GET /me" && ++answers === 1 ? reply(500, { error: "internal" }) : undefined));
    render(<App />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The request failed (internal).");
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("heading", { level: 1, name: "Sign in" })).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Breadcrumb" })).toBeNull();
    // Retry asks /me again and, once it answers, opens the app.
    await userEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await screen.findByRole("navigation", { name: "Breadcrumb" });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(answers).toBe(2);
  });

  it("C2: an unreachable server shows the same error with Retry", async () => {
    stubServer((call) => (call === "GET /me" ? (Promise.reject(new TypeError("fetch failed")) as unknown as Response) : undefined));
    render(<App />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The server cannot be reached.");
    expect(within(alert).getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("C2: a missing session still shows the sign-in screen, not the error", async () => {
    stubServer((call) => (call === "GET /me" ? reply(401, { error: "login-required" }) : undefined));
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Sign in" });
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });
});
