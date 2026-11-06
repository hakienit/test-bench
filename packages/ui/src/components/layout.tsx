import type { ReactNode } from "react";
import { cx } from "../cx";
import { HelpTip, useHelpText } from "./help-tip";

/** The page title: one per page, focus target after navigation. PageHeader renders it. */
export function PageTitle({ children }: { children: ReactNode }) {
  return (
    <h1 tabIndex={-1} className="text-xl font-bold text-heading outline-none">
      {children}
    </h1>
  );
}

/** Page title with an inline meta line and actions on the right (Draft 1 page head). */
export function PageHeader({
  title,
  description,
  actions,
  help,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  /** Short explanation behind a (?) button after the title; `false` says no help is needed. */
  help?: string | false;
}) {
  const helpText = useHelpText(help);
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 gap-y-1">
        <PageTitle>{title}</PageTitle>
        {helpText && <HelpTip subject={title}>{helpText}</HelpTip>}
        {description && <div className="text-[13px] text-fg-muted">{description}</div>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Panel({
  title,
  aside,
  children,
  className,
  padding = "md",
  help,
  helpSubject,
}: {
  title?: ReactNode;
  /** Small text or controls at the right of the title. */
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
  padding?: "md" | "none";
  /** Short explanation behind a (?) button after the title; `false` says no help is needed. */
  help?: string | false;
  /** Names the (?) button; needed when `title` is not a string. */
  helpSubject?: string;
}) {
  const helpText = useHelpText(help);
  const subject = helpSubject ?? (typeof title === "string" ? title : undefined);
  return (
    <section className={cx("flex flex-col rounded-xl border border-border bg-surface", padding === "md" && "gap-3 px-4 py-3.5", className)}>
      {(title || aside) && (
        <div className={cx("flex items-center gap-3", padding === "none" && "px-4 pt-3.5 pb-2")}>
          {title && <h2 className="text-[13px] font-bold text-heading">{title}</h2>}
          {title && helpText && subject && <HelpTip subject={subject}>{helpText}</HelpTip>}
          {aside && <div className="ml-auto text-xs text-fg-muted">{aside}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-block min-w-5 rounded-[5px] border border-border-strong bg-surface px-1.5 text-center font-mono text-[11px] leading-[18px] font-semibold text-fg">
      {children}
    </kbd>
  );
}

/** Uppercase small section label used inside panels (e.g. "PREFLIGHT"). */
export function SectionLabel({ children }: { children: ReactNode }) {
  return <h3 className="text-[11px] font-bold tracking-[0.08em] text-fg-muted uppercase">{children}</h3>;
}
