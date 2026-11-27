import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Button, Dialog, EmptyState, ErrorBlock, LinkButton, Loading, Panel } from "@test-bench/ui";
import { ApiError, errorMessage } from "./api";
import { useMe } from "./me-context";
import { useProject } from "./project-context";
import { href } from "./router";

export type FieldErrors = Record<string, string>;

/** Disabled while the request runs (no double submit); `aria-busy` is set on the element because the Button does not pass it on. */
// ponytail: ButtonProps has no ref or aria-busy; ask for an `aria-busy` pass-through in packages/ui and drop this.
export const busyRef = (busy: boolean) => ({ ref: (button: HTMLButtonElement | null) => button?.setAttribute("aria-busy", String(busy)) });

/**
 * Submits a form's values; a thrown ApiError shows under its field, or above the buttons when the form has
 * no such field (for example `credentials` on sign-in). `onDone` runs only on success.
 */
export function useFormSubmit(onSubmit: (values: Record<string, string>) => Promise<void>, onDone?: () => void) {
  const [errors, setErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = Object.fromEntries([...new FormData(form).entries()].map(([key, value]) => [key, String(value)]));
    setBusy(true);
    setErrors({});
    try {
      await onSubmit(values);
      onDone?.();
    } catch (error) {
      const field = error instanceof ApiError && error.field && form.elements.namedItem(error.field) ? error.field : "form";
      setErrors({ [field]: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  };
  return { errors, setErrors, busy, submit };
}

/**
 * A dialog with a form. `onSubmit` gets the form values; errors show as in `useFormSubmit`. The dialog
 * closes only on success.
 */
export function FormDialog({
  title,
  submitLabel,
  isOpen,
  onOpenChange,
  onSubmit,
  wide,
  submitDisabled,
  children,
}: {
  title: string;
  submitLabel: string;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (values: Record<string, string>) => Promise<void>;
  /** A form with a table inside (the case's steps). */
  wide?: boolean;
  /** The submit button cannot be pressed; the form says why. */
  submitDisabled?: boolean;
  children: (errors: FieldErrors) => ReactNode;
}) {
  const { errors, setErrors, busy, submit } = useFormSubmit(onSubmit, () => onOpenChange(false));
  const formId = "form-" + title.replace(/\W+/g, "-").toLowerCase();

  // The submit button is disabled while the request runs, which drops the focus to <body>; after an error it
  // goes back to the button so that Esc and Tab still reach the dialog.
  useEffect(() => {
    if (busy || !Object.keys(errors).length) return;
    if (!document.activeElement || document.activeElement === document.body) document.querySelector<HTMLElement>(`button[form="${formId}"]`)?.focus();
  }, [busy, errors]);

  return (
    <Dialog
      title={title}
      size={wide ? "wide" : "default"}
      isOpen={isOpen}
      onOpenChange={(open) => {
        if (!open) setErrors({});
        onOpenChange(open);
      }}
      footer={
        <>
          <Button variant="secondary" onPress={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="submit" form={formId} isDisabled={busy || submitDisabled}>
            {submitLabel}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} className="grid gap-4" autoComplete="off">
        {children(errors)}
        {errors.form && (
          <p role="alert" className="text-sm text-danger-fg">
            {errors.form}
          </p>
        )}
      </form>
    </Dialog>
  );
}

export function ConfirmDialog({
  title,
  body,
  confirmLabel,
  isOpen,
  onOpenChange,
  onConfirm,
  confirmVariant = "danger",
  isDisabled,
}: {
  title: string;
  body: ReactNode;
  confirmLabel: string;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => Promise<void>;
  /** `primary` for a step that is not destructive. */
  confirmVariant?: "danger" | "primary";
  /** The confirm button cannot be pressed; the body says why. */
  isDisabled?: boolean;
}) {
  const [failure, setFailure] = useState<string>();
  return (
    <Dialog
      title={title}
      isOpen={isOpen}
      onOpenChange={(open) => {
        // A failure belongs to one attempt; a reopened dialog starts clean.
        if (!open) setFailure(undefined);
        onOpenChange(open);
      }}
      footer={
        <>
          <Button
            variant="secondary"
            onPress={() => {
              setFailure(undefined);
              onOpenChange(false);
            }}
          >
            Cancel
          </Button>
          <Button
            variant={confirmVariant}
            isDisabled={isDisabled}
            onPress={() =>
              onConfirm().then(
                () => onOpenChange(false),
                (error) => setFailure(errorMessage(error)),
              )
            }
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {body}
      {failure && (
        <p role="alert" className="mt-3 text-sm text-danger-fg">
          {failure}
        </p>
      )}
    </Dialog>
  );
}

/** Loading, error and empty states for a loaded list. */
export function LoadState({
  loading,
  error,
  empty,
  emptyText,
  emptyAction,
  onRetry,
  inset,
  children,
}: {
  loading: boolean;
  error?: unknown;
  empty: boolean;
  emptyText: string;
  /** Shown next to the empty text; pass it only when the account may act. */
  emptyAction?: ReactNode;
  /** Usually the resource's reload; adds Retry to the error block. */
  onRetry?: () => void;
  /** Inside `Panel padding="none"`. */
  inset?: boolean;
  children: ReactNode;
}) {
  if (error)
    return (
      <ErrorBlock onRetry={onRetry} inset={inset}>
        {errorMessage(error)}
      </ErrorBlock>
    );
  if (loading && empty) return <Loading inset={inset} />;
  if (empty)
    return (
      <EmptyState action={emptyAction} inset={inset}>
        {emptyText}
      </EmptyState>
    );
  return <>{children}</>;
}

/** The one block every project-scoped page shows without a project. */
export function NoProject() {
  const { hosted, user } = useMe();
  const { projects, loading, error, reload } = useProject();
  if (!projects && loading) return <Loading inset />;
  if (error) return <ErrorBlock onRetry={reload}>{errorMessage(error)}</ErrorBlock>;
  const mayCreate = !hosted || user?.admin;
  return (
    <Panel padding="none">
      <EmptyState inset action={mayCreate ? <LinkButton href={href("projects")}>Go to Projects</LinkButton> : undefined}>
        {mayCreate ? "No project yet. Create one on Projects to start testing." : "No project yet. Ask an admin to add you to one."}
      </EmptyState>
    </Panel>
  );
}

export function formatTime(iso: string) {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** One entry per line or comma. */
export function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}
