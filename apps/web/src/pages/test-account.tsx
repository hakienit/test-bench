import { useEffect, useRef, useState } from "react";
import { Button, Checkbox, Dialog, ErrorBlock, HelpTip, Loading, Select, TextField } from "@test-bench/ui";
import { ApiError, api, errorMessage, signInFailureMessage, type Environment, type SecretInfo } from "../api";
import { ConfirmDialog, useFormSubmit } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";

const FORM_ID = "form-test-account";

/** The server's plain `invalid` has two readings here; each gets its own sentence (MESSAGES). */
function saveError(error: unknown) {
  if (error instanceof ApiError && error.status === 400 && error.message === "invalid") {
    if (error.field === "signInPath") return new ApiError(400, "sign-in-path-invalid", "signInPath");
    if (error.field === "passwordSecret") return new ApiError(400, "sign-in-secrets-same", "passwordSecret");
  }
  return error;
}

/** The check reads the stored account, so two of its 4xx answers need other words than the save form's. */
function checkError(error: unknown) {
  if (error instanceof ApiError && error.status === 409 && error.message === "confirmation-required") return new ApiError(409, "check-confirmation-required");
  if (error instanceof ApiError && error.status === 400 && error.message === "secret-missing") return new ApiError(400, "check-secret-missing");
  return error;
}

/**
 * The sign-in recipe of one environment (TB-054a, local instances only): where the form is, four selectors, the names of
 * two of the environment's `env` secrets and the confirmation that it holds no real personal data. Mounted when
 * opened, so the account is read then and not on page load. `secrets` is what the project page already loaded.
 */
export function TestAccountDialog({ environment, secrets, onClose }: { environment: Environment; secrets: SecretInfo[] | undefined; onClose: () => void }) {
  const account = useResource(() => api.testAccount(environment.id), "test-account-" + environment.id);
  const stored = account.data ?? null;
  const ready = account.data !== undefined;
  const [usernameSecret, setUsernameSecret] = useState<string | null>(null);
  const [passwordSecret, setPasswordSecret] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  // After a removal the text fields start empty, though the reload has not answered yet.
  const [cleared, setCleared] = useState(false);
  const [formKey, setFormKey] = useState(0);
  const [note, setNote] = useState({ text: "", failed: false });
  const setStatus = (text: string, failed = false) => setNote({ text, failed });
  // One check at a time: the button is disabled while it runs (up to 90 s), the server refuses a second one anyway.
  const [checking, setChecking] = useState(false);
  const alive = useRef(true);
  useEffect(() => () => void (alive.current = false), []);
  const [removing, setRemoving] = useState(false);

  // The selects and the box are controlled (Save depends on them); they take the stored values once, when the account arrives.
  useEffect(() => {
    if (!ready) return;
    setUsernameSecret(stored?.usernameSecret ?? null);
    setPasswordSecret(stored?.passwordSecret ?? null);
    // A stored account whose confirmation was voided must be confirmed again, so its box starts empty.
    setConfirmed(Boolean(stored?.confirmedAt));
  }, [ready]);

  const names = secrets?.filter((secret) => secret.environmentId === environment.id && secret.kind === "env").map((secret) => ({ id: secret.name, label: secret.name }));
  const tooFew = names !== undefined && names.length < 2;

  const { errors, busy, submit } = useFormSubmit(async (values) => {
    setStatus("");
    try {
      await api.saveTestAccount(environment.id, {
        signInPath: (values.signInPath ?? "").trim(),
        usernameField: (values.usernameField ?? "").trim(),
        passwordField: (values.passwordField ?? "").trim(),
        submitButton: (values.submitButton ?? "").trim(),
        signedInMarker: (values.signedInMarker ?? "").trim(),
        usernameSecret: usernameSecret ?? "",
        passwordSecret: passwordSecret ?? "",
        noPersonalData: confirmed,
      });
    } catch (failure) {
      throw saveError(failure);
    }
    setCleared(false);
    setStatus("Test account saved.");
    account.reload();
  });

  // The dialog is mounted only while it is open, so React Aria cannot return the focus to the button that opened it.
  // The row button is found again by its label after the close has rendered (it may have been re-rendered or remounted),
  // and a second try follows because the table then moves the focus to the row (or <body>) just after.
  const [opener] = useState(() => (document.activeElement instanceof HTMLElement ? { node: document.activeElement, label: document.activeElement.getAttribute("aria-label") } : null));
  useEffect(
    () => () => {
      if (!opener) return;
      const restore = () => {
        const target = opener.node.isConnected ? opener.node : opener.label ? document.querySelector<HTMLElement>(`button[aria-label="${CSS.escape(opener.label)}"]`) : null;
        const active = document.activeElement;
        // Only a lost focus is restored: <body>, or the table row that React Aria's table puts it on; a control the user moved to keeps it.
        if (target && (!active || active === document.body || active.closest("tr,[role=dialog]"))) target.focus();
      };
      requestAnimationFrame(() => {
        restore();
        setTimeout(restore, 50);
      });
    },
    [opener],
  );

  // The Save button is disabled while the request runs, which drops the focus to <body>; once the request ends (saved or
  // refused) it goes back to the button so that Esc and Tab still reach the dialog (as FormDialog does).
  const wasBusy = useRef(false);
  useEffect(() => {
    const ended = wasBusy.current && !busy;
    wasBusy.current = busy;
    if (!ended) return;
    if (!document.activeElement || document.activeElement === document.body) document.querySelector<HTMLElement>(`button[form="${FORM_ID}"]`)?.focus();
  }, [busy]);

  async function check() {
    setChecking(true);
    setStatus("Checking sign-in…");
    try {
      const result = await api.checkSignIn(environment.id);
      if (alive.current) setStatus(result.signedIn ? "Signed in. A new browser was also signed in from the saved session." : signInFailureMessage(result.code, result.field), !result.signedIn);
    } catch (failure) {
      if (alive.current) setStatus(errorMessage(checkError(failure)), true);
    }
    if (alive.current) setChecking(false);
  }

  // Like Save above: the disabled button drops the focus to <body>; give it back when the check ends.
  const checkButton = useRef<HTMLButtonElement>(null);
  const wasChecking = useRef(false);
  useEffect(() => {
    const ended = wasChecking.current && !checking;
    wasChecking.current = checking;
    const active = document.activeElement;
    // Lost to <body> (browsers) or caught by the dialog itself (React Aria's focus scope); a control the user moved to keeps it.
    if (ended && (!active || active === document.body || active.getAttribute("role") === "dialog")) checkButton.current?.focus();
  }, [checking]);

  const field = (name: "signInPath" | "usernameField" | "passwordField" | "submitButton" | "signedInMarker", label: string, help: string, placeholder: string) => (
    <TextField
      name={name}
      label={label}
      help={help}
      placeholder={placeholder}
      defaultValue={cleared ? undefined : stored?.[name]}
      spellCheck="false"
      isRequired
      isInvalid={!!errors[name]}
      errorMessage={errors[name]}
    />
  );

  return (
    <>
      <Dialog
        title={"Test account for " + environment.name}
        isOpen
        // One request at a time: nothing closes the dialog while it runs.
        isKeyboardDismissDisabled={busy}
        onOpenChange={(open) => !open && !busy && onClose()}
        footer={
          <>
            {stored && (
              <>
                <Button variant="ghost" isDisabled={busy} onPress={() => setRemoving(true)}>
                  Remove test account
                </Button>
                <span className="mr-auto flex items-center gap-1">
                  <Button ref={checkButton} variant="secondary" isDisabled={busy || checking} onPress={check}>
                    {checking ? "Checking sign-in…" : "Check sign-in"}
                  </Button>
                  <HelpTip subject="Check sign-in">{helpText("project.testAccount.check")}</HelpTip>
                </span>
              </>
            )}
            <Button variant="secondary" isDisabled={busy} onPress={onClose}>
              Close
            </Button>
            <Button type="submit" form={FORM_ID} isDisabled={!ready || busy || tooFew || !confirmed}>
              Save test account
            </Button>
          </>
        }
      >
        <div className="grid gap-4">
          <p>{helpText("project.environment.testAccount")}</p>
          {account.error && !ready ? (
            <ErrorBlock onRetry={account.reload}>{errorMessage(account.error)}</ErrorBlock>
          ) : !ready ? (
            <Loading />
          ) : (
            <form id={FORM_ID} key={formKey} onSubmit={submit} className="grid gap-4" autoComplete="off">
              {field("signInPath", "Sign-in path", helpText("project.testAccount.signInPath"), "/login")}
              {field("usernameField", "Username field", helpText("project.testAccount.usernameField"), "#email")}
              {field("passwordField", "Password field", helpText("project.testAccount.passwordField"), "#password")}
              {field("submitButton", "Sign-in button", helpText("project.testAccount.submitButton"), 'role=button[name="Sign in"]')}
              {field("signedInMarker", "Signed-in marker", helpText("project.testAccount.signedInMarker"), 'role=button[name="Sign out"]')}
              <Select
                name="usernameSecret"
                label="Username secret"
                help={helpText("project.testAccount.usernameSecret")}
                placeholder="Choose a secret"
                items={names ?? []}
                isDisabled={names === undefined}
                selectedKey={usernameSecret}
                onSelectionChange={(key) => setUsernameSecret(key === null ? null : String(key))}
                isInvalid={!!errors.usernameSecret}
                errorMessage={errors.usernameSecret}
              />
              <Select
                name="passwordSecret"
                label="Password secret"
                help={helpText("project.testAccount.passwordSecret")}
                placeholder="Choose a secret"
                items={names ?? []}
                isDisabled={names === undefined}
                selectedKey={passwordSecret}
                onSelectionChange={(key) => setPasswordSecret(key === null ? null : String(key))}
                isInvalid={!!errors.passwordSecret}
                errorMessage={errors.passwordSecret}
              />
              {tooFew && <p className="text-sm text-fg">Add the two secrets for {environment.name} on the Secrets tab first.</p>}
              <div className="grid gap-1.5">
                <Checkbox name="noPersonalData" isRequired isSelected={confirmed} onChange={setConfirmed} help={helpText("project.testAccount.noPersonalData")}>
                  This environment holds no real personal data
                </Checkbox>
                {errors.noPersonalData && <p className="text-xs text-danger-fg">{errors.noPersonalData}</p>}
                {stored && stored.confirmedAt === null && (
                  <p className="text-sm text-warning-fg">Confirm again: the base URL, allowed origins or production mark changed after the last confirmation.</p>
                )}
              </div>
              {errors.form && (
                <p role="alert" className="text-sm text-danger-fg">
                  {errors.form}
                </p>
              )}
            </form>
          )}
          {/* Always mounted, so a screen reader announces the text when it appears. */}
          <p role="status" className={"min-h-5 text-sm " + (note.failed ? "text-danger-fg" : "text-fg")}>
            {note.text}
          </p>
        </div>
      </Dialog>
      <ConfirmDialog
        title="Remove test account"
        body={`Remove the test account of ${environment.name}? Its two secrets stay on the Secrets tab.`}
        confirmLabel="Remove test account"
        isOpen={removing}
        onOpenChange={setRemoving}
        onConfirm={async () => {
          await api.removeTestAccount(environment.id);
          setUsernameSecret(null);
          setPasswordSecret(null);
          setConfirmed(false);
          setCleared(true);
          setFormKey((key) => key + 1);
          setStatus("Test account removed.");
          account.reload();
          // The Remove button is gone now; keep the keyboard inside the dialog.
          setTimeout(() => {
            if (!document.activeElement || document.activeElement === document.body) document.getElementById(FORM_ID)?.querySelector<HTMLElement>("input")?.focus();
          }, 50);
        }}
      />
    </>
  );
}
