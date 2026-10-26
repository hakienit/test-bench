import { useState, type ReactNode } from "react";
import { Button, PageTitle, TextField } from "@test-bench/ui";
import { ApiError } from "../api";
import { accountsApi } from "../api-accounts";
import { type FieldErrors, FormDialog, useFormSubmit } from "../components";
import { useMe } from "../me-context";

// Hosted instances only: a local instance signs in by its per-start link and never shows these.

function AuthScreen({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <main id="main" className="grid min-h-dvh place-items-center bg-canvas p-4 text-fg">
      <div className="flex w-full max-w-sm flex-col gap-4 rounded-xl border border-border bg-surface px-6 py-5">
        <p className="text-[13px] font-extrabold tracking-[0.08em] text-heading">TEST BENCH</p>
        <PageTitle>{title}</PageTitle>
        {description && <p className="text-[13px] text-fg-muted">{description}</p>}
        {children}
      </div>
    </main>
  );
}

function FormFailure({ errors, id }: { errors: FieldErrors; id?: string }) {
  return errors.form ? (
    <p id={id} role="alert" className="text-sm text-danger-fg">
      {errors.form}
    </p>
  ) : null;
}

/** Disabled while the request runs (no double submit); `aria-busy` is set on the element because the Button does not pass it on. */
// ponytail: ButtonProps has no ref or aria-busy; ask for an `aria-busy` pass-through in packages/ui and drop this.
const busyRef = (busy: boolean) => ({ ref: (button: HTMLButtonElement | null) => button?.setAttribute("aria-busy", String(busy)) });

function SubmitButton({ busy, label, pending }: { busy: boolean; label: string; pending: string }) {
  return (
    <Button type="submit" isDisabled={busy} {...busyRef(busy)}>
      {busy ? pending : label}
    </Button>
  );
}

export function SignInPage() {
  const { reload } = useMe();
  // Wrong credentials mark both fields, so the form never says which of the two was wrong.
  const [wrong, setWrong] = useState(false);
  const { errors, busy, submit } = useFormSubmit(async (values) => {
    setWrong(false);
    try {
      await accountsApi.login({ username: values.username, password: values.password });
    } catch (error) {
      setWrong(error instanceof ApiError && error.field === "credentials");
      throw error;
    }
  }, reload);
  const invalid = wrong && !!errors.form;
  const both = invalid ? { isInvalid: true, "aria-describedby": "sign-in-error" } : {};
  return (
    <AuthScreen title="Sign in">
      <form onSubmit={submit} className="grid gap-4">
        <TextField name="username" label="Username" autoComplete="username" autoFocus isInvalid={!!errors.username} errorMessage={errors.username} {...both} />
        <TextField name="password" label="Password" type="password" autoComplete="current-password" isInvalid={!!errors.password} errorMessage={errors.password} {...both} />
        <FormFailure errors={errors} id="sign-in-error" />
        <SubmitButton busy={busy} label="Sign in" pending="Signing in…" />
      </form>
    </AuthScreen>
  );
}

async function changePassword(values: Record<string, string>) {
  if (values.password !== values.confirm) throw new ApiError(400, "mismatch", "confirm");
  await accountsApi.changePassword({ current: values.current, password: values.password });
}

function PasswordFields({ errors }: { errors: FieldErrors }) {
  return (
    <>
      <TextField name="current" label="Current password" type="password" autoComplete="current-password" autoFocus isInvalid={!!errors.current} errorMessage={errors.current} />
      <TextField name="password" label="New password" type="password" autoComplete="new-password" description="At least 12 characters." isInvalid={!!errors.password} errorMessage={errors.password} />
      <TextField name="confirm" label="Repeat new password" type="password" autoComplete="new-password" isInvalid={!!errors.confirm} errorMessage={errors.confirm} />
    </>
  );
}

/** Shown instead of the app while the account still has the temporary password an admin set. */
export function ChangePasswordPage() {
  const { reload } = useMe();
  const { errors, busy, submit } = useFormSubmit(changePassword, reload);
  return (
    <AuthScreen title="Choose a new password" description="Your password is temporary. Choose your own to continue.">
      <form onSubmit={submit} className="grid gap-4">
        <PasswordFields errors={errors} />
        <FormFailure errors={errors} />
        <SubmitButton busy={busy} label="Change password" pending="Changing password…" />
        <Button variant="ghost" onPress={() => void accountsApi.logout().then(reload, reload)}>
          Sign out
        </Button>
      </form>
    </AuthScreen>
  );
}

export function ChangePasswordDialog({ isOpen, onOpenChange }: { isOpen: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <FormDialog title="Change password" submitLabel="Change password" isOpen={isOpen} onOpenChange={onOpenChange} onSubmit={changePassword}>
      {(errors) => <PasswordFields errors={errors} />}
    </FormDialog>
  );
}
