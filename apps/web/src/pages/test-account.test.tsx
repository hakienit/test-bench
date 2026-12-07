import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Environment, SecretInfo, TestAccount } from "../api";
import { TestAccountDialog } from "./test-account";

// TB-054a criteria 54, 55, 60, 73: the test account dialog, with the server stubbed from the plan's section 3 contract.

const P = "11111111-1111-4111-8111-111111111111";
const ENV: Environment = { id: "env-1", projectId: P, name: "staging", baseUrl: "https://staging.example.com", allowedOrigins: [], production: false };
const secret = (name: string, extra: Partial<SecretInfo> = {}): SecretInfo => ({ id: "s-" + name, projectId: P, environmentId: ENV.id, name, kind: "env", version: 1, updatedAt: "2026-01-01T00:00:00Z", ...extra });
const SECRETS = [
  secret("TEST_USER"),
  secret("TEST_PASS"),
  secret("OTHER_ENV_USER", { environmentId: "env-2" }),
  secret("PROJECT_WIDE", { environmentId: null }),
  secret("SERVICE_ACCOUNT_KEY", { kind: "file" }),
];
const STORED: TestAccount = {
  environmentId: ENV.id,
  signInPath: "/login",
  usernameField: "#email",
  passwordField: "#password",
  submitButton: 'role=button[name="Sign in"]',
  signedInMarker: 'role=button[name="Sign out"]',
  usernameSecret: "TEST_USER",
  passwordSecret: "TEST_PASS",
  confirmedAt: "2026-01-02T00:00:00Z",
  updatedAt: "2026-01-02T00:00:00Z",
};
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Answers GET with `account`; PUT and DELETE with `put` and `del`. Returns every call as "METHOD path body". */
function stubServer(account: TestAccount | null | { status: number; error: string }, put: () => Response | Promise<Response> = () => reply(200, STORED), del: () => Response = () => new Response(null, { status: 204 })) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url.replace("/api/v1", "")}${init?.body ? " " + init.body : ""}`);
      if (method === "PUT") return put();
      if (method === "DELETE") return del();
      return account && "error" in account ? reply(account.status, { error: account.error }) : reply(200, { testAccount: account });
    }),
  );
  return calls;
}

async function open(secrets: SecretInfo[] | undefined = SECRETS) {
  const onClose = vi.fn();
  render(<TestAccountDialog environment={ENV} secrets={secrets} onClose={onClose} />);
  const dialog = await screen.findByRole("dialog", { name: "Test account for staging" });
  return { dialog, onClose };
}

const field = (name: string) => screen.getByRole("textbox", { name: new RegExp("^" + name) });
const save = () => screen.getByRole("button", { name: "Save test account" });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (document as { activeElement?: unknown }).activeElement;
});

describe("test account dialog", () => {
  it("reads the account when it opens, and says Loading until it arrives", async () => {
    const calls = stubServer(STORED);
    render(<TestAccountDialog environment={ENV} secrets={SECRETS} onClose={() => {}} />);
    expect(screen.getByText("Loading…")).toBeTruthy();
    await screen.findByRole("textbox", { name: /^Sign-in path/ });
    expect(calls).toEqual(["GET /environments/env-1/test-account"]);
  });

  it("shows the server's reason with Retry when the account cannot be read", async () => {
    stubServer({ status: 403, error: "forbidden" });
    await open();
    expect((await screen.findByRole("alert")).textContent).toContain("Your role does not allow this.");
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(save().hasAttribute("disabled")).toBe(true);
  });

  it("an empty dialog (no account yet) has empty fields, no Remove button, and Save disabled", async () => {
    stubServer(null);
    await open();
    await screen.findByRole("textbox", { name: /^Sign-in path/ });
    expect((field("Sign-in path") as HTMLInputElement).value).toBe("");
    expect((field("Sign-in path") as HTMLInputElement).placeholder).toBe("/login");
    expect(screen.queryByRole("button", { name: "Remove test account" })).toBeNull();
    expect(save().hasAttribute("disabled")).toBe(true);
  });

  it("every field has a label and a help button of its own", async () => {
    stubServer(null);
    await open();
    await screen.findByRole("textbox", { name: /^Sign-in path/ });
    for (const label of ["Sign-in path", "Username field", "Password field", "Sign-in button", "Signed-in marker", "Username secret", "Password secret", "This environment holds no real personal data"])
      expect(screen.getByRole("button", { name: "Help: " + label }), label).toBeTruthy();
  });

  it("Save stays disabled until the personal-data box is ticked and both secrets are chosen", async () => {
    stubServer(null);
    const user = userEvent.setup();
    await open();
    await screen.findByRole("textbox", { name: /^Sign-in path/ });
    await user.click(screen.getByRole("checkbox", { name: /holds no real personal data/ }));
    expect(save().hasAttribute("disabled")).toBe(false);
    await user.click(screen.getByRole("checkbox", { name: /holds no real personal data/ }));
    expect(save().hasAttribute("disabled")).toBe(true);
  });

  it("the two selects list only the environment's variable secrets", async () => {
    stubServer(null);
    const user = userEvent.setup();
    await open();
    await screen.findByRole("textbox", { name: /^Sign-in path/ });
    await user.click(screen.getAllByRole("button", { name: /Username secret/ }).find((button) => !button.hasAttribute("data-help-tip"))!);
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["TEST_USER", "TEST_PASS"]);
  });

  it("with fewer than two such secrets it says what to add and Save stays disabled", async () => {
    stubServer(STORED);
    await open([secret("TEST_USER"), secret("PROJECT_WIDE", { environmentId: null })]);
    await screen.findByRole("textbox", { name: /^Sign-in path/ });
    expect(screen.getByText("Add the two secrets for staging on the Secrets tab first.")).toBeTruthy();
    expect(save().hasAttribute("disabled")).toBe(true);
  });

  it("gives the focus back to the button that opened it when it closes", async () => {
    stubServer(null);
    const opener = document.body.appendChild(document.createElement("button"));
    opener.focus();
    const { unmount } = render(<TestAccountDialog environment={ENV} secrets={SECRETS} onClose={() => {}} />);
    await screen.findByRole("dialog", { name: "Test account for staging" });
    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("keeps the focus inside the dialog after a successful save", async () => {
    // Disabling the busy Save button drops the focus to <body> in a browser without a blur event; jsdom (and
    // React Aria's focus scope) would put it back, so pretend the focus is on <body> while the request runs.
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    stubServer(null, async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      Object.defineProperty(document, "activeElement", { configurable: true, get: () => document.body });
      focus.mockClear();
      return reply(200, STORED);
    });
    const user = userEvent.setup();
    await open();
    await screen.findByRole("textbox", { name: /^Sign-in path/ });
    await user.type(field("Sign-in path"), "/login");
    await user.type(field("Username field"), "#email");
    await user.type(field("Password field"), "#password");
    await user.type(field("Sign-in button"), "button");
    await user.type(field("Signed-in marker"), "#avatar");
    for (const [label, name] of [[/Username secret/, "TEST_USER"], [/Password secret/, "TEST_PASS"]] as const) {
      await user.click(screen.getAllByRole("button", { name: label }).find((button) => !button.hasAttribute("data-help-tip"))!);
      await user.click(screen.getByRole("option", { name }));
    }
    await user.click(screen.getByRole("checkbox", { name: /holds no real personal data/ }));
    await user.click(save());
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Test account saved."));
    expect(focus.mock.contexts).toContain(save());
  });

  it("sends the contract's PUT body with the typed values and both chosen names", async () => {
    const calls = stubServer(null);
    const user = userEvent.setup();
    await open();
    await screen.findByRole("textbox", { name: /^Sign-in path/ });
    await user.type(field("Sign-in path"), " /login ");
    await user.type(field("Username field"), "#email");
    await user.type(field("Password field"), "#password");
    await user.type(field("Sign-in button"), "button[[type=submit]");
    await user.type(field("Signed-in marker"), "#avatar");
    const pick = async (label: RegExp, name: string) => {
      await user.click(screen.getAllByRole("button", { name: label }).find((button) => !button.hasAttribute("data-help-tip"))!);
      await user.click(screen.getByRole("option", { name }));
    };
    await pick(/Username secret/, "TEST_USER");
    await pick(/Password secret/, "TEST_PASS");
    await user.click(screen.getByRole("checkbox", { name: /holds no real personal data/ }));
    await user.click(save());
    await waitFor(() => expect(calls.some((call) => call.startsWith("PUT"))).toBe(true));
    const put = calls.find((call) => call.startsWith("PUT"))!;
    expect(put.startsWith("PUT /environments/env-1/test-account ")).toBe(true);
    expect(JSON.parse(put.slice(put.indexOf("{")))).toEqual({
      signInPath: "/login",
      usernameField: "#email",
      passwordField: "#password",
      submitButton: "button[type=submit]",
      signedInMarker: "#avatar",
      usernameSecret: "TEST_USER",
      passwordSecret: "TEST_PASS",
      noPersonalData: true,
    });
    expect((await screen.findByRole("status", {}, { timeout: 2000 })).textContent).toBe("Test account saved.");
  });

  it("a stored account shows its fields and the two secret names, and Remove (not Check sign-in)", async () => {
    stubServer(STORED);
    await open();
    expect((await screen.findByRole("textbox", { name: /^Sign-in path/ }) as HTMLInputElement).value).toBe("/login");
    expect((field("Username field") as HTMLInputElement).value).toBe("#email");
    expect(screen.getAllByRole("button", { name: /Username secret/ }).some((button) => button.textContent?.includes("TEST_USER"))).toBe(true);
    expect(screen.getAllByRole("button", { name: /Password secret/ }).some((button) => button.textContent?.includes("TEST_PASS"))).toBe(true);
    expect((screen.getByRole("checkbox", { name: /holds no real personal data/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole("button", { name: "Remove test account" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Check sign-in/ })).toBeNull();
    expect(screen.queryByText(/Confirm again/)).toBeNull();
  });

  it("a voided confirmation asks for it again and starts with the box empty", async () => {
    stubServer({ ...STORED, confirmedAt: null });
    await open();
    await screen.findByRole("textbox", { name: /^Sign-in path/ });
    expect(screen.getByText("Confirm again: the base URL, allowed origins or production mark changed after the last confirmation.")).toBeTruthy();
    expect((screen.getByRole("checkbox", { name: /holds no real personal data/ }) as HTMLInputElement).checked).toBe(false);
    expect(save().hasAttribute("disabled")).toBe(true);
  });

  it.each([
    ["confirmation-required", "noPersonalData", "Tick the box to confirm that this environment holds no real personal data.", 400],
    ["secret-missing", "usernameSecret", "This environment has no variable secret of that name. Add it on the Secrets tab, then choose it again.", 400],
    ["invalid-secret-name", "passwordSecret", "Use UPPER_SNAKE_CASE, starting with a letter.", 400],
    ["invalid", "signInPath", "Use a path on this environment's site, like /login: one leading /, no backslash, no other address.", 400],
    ["invalid", "passwordSecret", "Choose two different secrets, one for the user name and one for the password.", 400],
    ["too-long", "usernameField", "Too long.", 400],
    ["required", "signedInMarker", "Required.", 400],
  ])("shows %s on field %s as %j", async (code, fieldName, text, status) => {
    stubServer(STORED, () => reply(status, { error: code, field: fieldName }));
    const user = userEvent.setup();
    await open();
    await screen.findByRole("textbox", { name: /^Sign-in path/ });
    await user.click(save());
    const message = await screen.findByText(text);
    // Next to its own field, not in the general alert region.
    expect(screen.queryByRole("alert")).toBeNull();
    const labels: Record<string, string> = { usernameField: "Username field", signedInMarker: "Signed-in marker", signInPath: "Sign-in path" };
    if (labels[fieldName]) {
      expect(field(labels[fieldName]!).getAttribute("aria-invalid")).toBe("true");
      expect(field(labels[fieldName]!).getAttribute("aria-describedby")).toContain(message.id);
    }
    // The typed values stay.
    expect((field("Sign-in path") as HTMLInputElement).value).toBe("/login");
  });

  it.each([
    ["production-blocked-for-ai", 409, "AI jobs never run on a production environment."],
    ["test-account-missing", 409, "This environment has no test account yet. Save one first."],
    ["check-running", 409, "A sign-in check is already running. Wait for it to end, then try again."],
    ["not-found", 404, "It no longer exists."],
  ])("shows %s with no field in an alert above the buttons", async (code, status, text) => {
    stubServer(STORED, () => reply(status, { error: code }));
    const user = userEvent.setup();
    await open();
    await screen.findByRole("textbox", { name: /^Sign-in path/ });
    await user.click(save());
    expect((await screen.findByRole("alert")).textContent).toBe(text);
  });

  it("Remove asks first, names the environment, then deletes and empties the form", async () => {
    const calls = stubServer(STORED);
    const user = userEvent.setup();
    await open();
    await screen.findByRole("textbox", { name: /^Sign-in path/ });
    await user.click(screen.getByRole("button", { name: "Remove test account" }));
    const confirm = await screen.findByRole("dialog", { name: "Remove test account" });
    expect(confirm.textContent).toContain("staging");
    expect(calls.some((call) => call.startsWith("DELETE"))).toBe(false);
    await user.click(within(confirm).getByRole("button", { name: "Remove test account" }));
    await waitFor(() => expect(calls).toContain("DELETE /environments/env-1/test-account"));
    await waitFor(() => expect((field("Sign-in path") as HTMLInputElement).value).toBe(""));
    expect(screen.getByRole("status").textContent).toBe("Test account removed.");
  });

  it("Close calls onClose", async () => {
    stubServer(null);
    const user = userEvent.setup();
    const { onClose } = await open();
    await screen.findByRole("textbox", { name: /^Sign-in path/ });
    await user.click(screen.getAllByRole("button", { name: "Close" }).at(-1)!);
    expect(onClose).toHaveBeenCalled();
  });
});
