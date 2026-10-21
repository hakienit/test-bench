import type { ReactNode } from "react";
import { cx } from "../cx";

const tones = {
  neutral: "border border-border bg-surface-muted text-fg-muted",
  accent: "bg-accent-subtle text-accent-fg",
  success: "bg-success-subtle text-success-fg",
  warning: "bg-warning-subtle text-warning-fg",
  danger: "bg-danger-subtle text-danger-fg",
  info: "bg-info-subtle text-heading",
  ai: "bg-ai-subtle text-ai",
} as const;

export type BadgeTone = keyof typeof tones;

/** Draft 1 "chip": 11px bold pill. */
export function Badge({ tone = "neutral", children, className }: { tone?: BadgeTone; children: ReactNode; className?: string }) {
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1.5 rounded-full px-[9px] py-[3px] text-[11px] leading-4 font-bold whitespace-nowrap [&_svg]:size-3",
        tones[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}
