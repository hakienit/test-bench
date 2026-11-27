import type { ReactNode } from "react";
import { CircleAlert, LoaderCircle } from "lucide-react";
import { cx } from "../cx";
import { Button } from "./button";

// `inset` pads the state so its text never touches a border: use it inside `Panel padding="none"` and
// directly in a page, leave it off inside a `Panel` with the default padding.

/** One sentence saying what is missing, with the next step when the account may take it. */
export function EmptyState({ children, action, inset }: { children: ReactNode; action?: ReactNode; inset?: boolean }) {
  return (
    <div className={cx("flex flex-wrap items-center gap-3 text-[13px] text-fg-muted", inset && "px-4 py-3")}>
      <p>{children}</p>
      {action}
    </div>
  );
}

/** A failed region: icon, the server's message and, with `onRetry`, a Retry button. */
export function ErrorBlock({ children, onRetry, retryLabel = "Retry", inset }: { children: ReactNode; onRetry?: () => void; retryLabel?: string; inset?: boolean }) {
  return (
    <div
      role="alert"
      className={cx(
        "flex flex-wrap items-center gap-3 rounded-xl border border-danger-fg bg-danger-subtle px-4 py-3 text-[13px] text-danger-fg",
        inset && "mx-4 my-3",
      )}
    >
      <CircleAlert aria-hidden="true" className="size-4 shrink-0" />
      <p className="min-w-0 flex-1 [overflow-wrap:anywhere]">{children}</p>
      {onRetry && (
        <Button variant="secondary" size="sm" onPress={onRetry}>
          {retryLabel}
        </Button>
      )}
    </div>
  );
}

/** The one loading indicator; announces `label` to screen readers. */
export function Loading({ label = "Loading…", inset }: { label?: string; inset?: boolean }) {
  return (
    <div role="status" className={cx("flex items-center gap-2 text-[13px] text-fg-muted", inset && "px-4 py-3")}>
      <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
      {label}
    </div>
  );
}
