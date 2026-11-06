import type { ReactNode } from "react";
import { ToggleButton, ToggleButtonGroup, type Key } from "react-aria-components";
import { Check, CircleDashed, CircleDot, Minus, X } from "lucide-react";
import { cx, focusRing } from "../cx";

export type Outcome = "passed" | "failed" | "flaky" | "skipped" | "queued" | "running" | "none";

const ICONS: Record<Outcome, [ReactNode, string]> = {
  passed: [<Check key="p" strokeWidth={3} />, "bg-success-subtle text-success-fg"],
  failed: [<X key="f" strokeWidth={3} />, "bg-danger-subtle text-danger-fg"],
  flaky: [<CircleDot key="k" strokeWidth={3} />, "bg-warning-subtle text-warning-fg"],
  skipped: [<Minus key="s" strokeWidth={3} />, "bg-surface-muted text-fg-muted"],
  queued: [<CircleDashed key="q" strokeWidth={2} />, "text-fg-muted"],
  running: [<CircleDot key="r" strokeWidth={3} className="animate-pulse" />, "bg-info-subtle text-accent-fg"],
  none: [<CircleDashed key="n" strokeWidth={2} />, "text-fg-muted"],
};

/** Round glyph for a case outcome; the label is for screen readers. */
export function StatusIcon({ outcome, label }: { outcome: Outcome; label?: string }) {
  const [icon, tone] = ICONS[outcome];
  return (
    <span role="img" aria-label={label ?? outcome} className={cx("inline-grid size-5 shrink-0 place-items-center rounded-full [&_svg]:size-3", tone)}>
      {icon}
    </span>
  );
}

const SEGMENT: Record<"passed" | "failed" | "flaky" | "skipped" | "running", string> = {
  passed: "fill-success",
  failed: "fill-danger-fg",
  flaky: "fill-warning",
  skipped: "fill-border-strong",
  running: "fill-accent",
};

/** Proportional bar: passed, failed, flaky, the rest empty. */
export function ResultBar({
  total,
  passed = 0,
  failed = 0,
  flaky = 0,
  skipped = 0,
  running = 0,
  label,
  size = "md",
  className,
}: {
  total: number;
  passed?: number;
  failed?: number;
  flaky?: number;
  skipped?: number;
  running?: number;
  label: string;
  /** `lg` is the 10px bar of a page header (Draft 1 run and QC progress). */
  size?: "md" | "lg";
  className?: string;
}) {
  const parts = { passed, failed, flaky, skipped, running };
  let x = 0;
  // SVG sized by attributes: crisp at any width and printable without CSS.
  return (
    <div role="img" aria-label={label} className={cx("flex overflow-hidden rounded-full bg-border", size === "lg" ? "h-2.5" : "h-2", className)}>
      <svg aria-hidden="true" className="h-full w-full">
        {(Object.keys(parts) as Array<keyof typeof parts>).map((key) => {
          if (!(parts[key] > 0 && total > 0)) return null;
          const width = (Math.min(parts[key], total) / total) * 100;
          x += width;
          return <rect key={key} className={SEGMENT[key]} x={x - width + "%"} width={width + "%"} height="100%" />;
        })}
      </svg>
    </div>
  );
}

const SQUARE: Record<string, string> = {
  passed: "bg-success",
  // A pill, not a square, so a failure stands out without colour.
  failed: "bg-danger-fg",
  flaky: "bg-warning",
  error: "bg-warning",
  cancelled: "bg-border-strong",
  skipped: "bg-border-strong",
  running: "bg-accent",
  queued: "bg-border-strong",
  // A run that never happened: an empty outline.
  none: "border border-border-strong",
};

/** Last runs, oldest to newest, as small squares (Draft 1 history strip). The label gains the outcome counts and the latest outcome. */
export function HistoryStrip({ items, label, size = "md" }: { items: Array<{ id: string; status: string; title?: string }>; label: string; size?: "sm" | "md" }) {
  const ran = items.filter((item) => item.status !== "none");
  const counts = new Map<string, number>();
  for (const item of ran) counts.set(item.status, (counts.get(item.status) ?? 0) + 1);
  const summary = ran.length ? [...counts].map(([status, count]) => `${count} ${status}`).join(", ") + ". Latest: " + ran.at(-1)!.status : "no runs";
  return (
    <div role="img" aria-label={`${label}: ${summary}`} className="flex gap-[3px]">
      {items.map((item) => (
        <i key={item.id} title={item.title} className={cx("block", item.status === "failed" ? "rounded-full" : "rounded-[2px]", size === "sm" ? "h-3.5 w-2" : "h-[18px] w-2.5", SQUARE[item.status] ?? "bg-border-strong")} />
      ))}
    </div>
  );
}

/** Segmented control, 32px high with its border like the buttons beside it (Draft 1 "Overview | Results | Errors | Log", "All | Left", "% | count"). */
export function SegmentedControl({
  label,
  items,
  value,
  onChange,
  className,
}: {
  label: string;
  items: Array<{ id: string; label: ReactNode }>;
  value: string;
  onChange: (id: string) => void;
  className?: string;
}) {
  return (
    <ToggleButtonGroup
      aria-label={label}
      selectionMode="single"
      disallowEmptySelection
      selectedKeys={[value]}
      onSelectionChange={(keys: Set<Key>) => {
        const [first] = keys;
        if (first !== undefined) onChange(String(first));
      }}
      className={cx("inline-flex w-fit overflow-hidden rounded-lg border border-border-strong bg-surface", className)}
    >
      {items.map((item) => (
        <ToggleButton
          key={item.id}
          id={item.id}
          className={cx(
            "h-[30px] cursor-default border-l border-border px-3 text-xs font-bold text-fg-muted first:border-l-0 data-hovered:bg-surface-muted data-selected:bg-accent-subtle data-selected:text-accent-fg",
            focusRing,
            "data-focus-visible:ring-offset-0 data-focus-visible:ring-inset",
          )}
        >
          {item.label}
        </ToggleButton>
      ))}
    </ToggleButtonGroup>
  );
}

const COUNT_DOT: Record<string, string> = {
  failed: "bg-danger-fg",
  flaky: "bg-warning",
  passed: "bg-success",
  none: "bg-border-strong",
  skipped: "bg-border-strong",
  queued: "bg-border-strong",
};

/** Count button that filters a list (Draft 1 "Failed 12", "Flaky 4"); selected shows a ring. */
export function CountChip({
  tone,
  label,
  count,
  selected,
  onPress,
}: {
  tone: keyof typeof COUNT_DOT;
  label: string;
  count: number;
  selected?: boolean;
  onPress?: () => void;
}) {
  return (
    <ToggleButton
      isSelected={selected}
      onChange={() => onPress?.()}
      className={cx(
        "inline-flex h-8 cursor-default items-center gap-2 rounded-full border border-border-strong bg-surface px-3 text-xs font-semibold text-fg data-hovered:bg-surface-muted data-selected:border-accent data-selected:ring-2 data-selected:ring-accent",
        focusRing,
      )}
    >
      <span aria-hidden="true" className={cx("size-2 rounded-full", COUNT_DOT[tone])} />
      {label}
      <span className={cx("font-bold", tone === "failed" && "text-danger-fg", tone === "flaky" && "text-warning-fg")}>{count}</span>
    </ToggleButton>
  );
}

/** Pill choices (Draft 1 module scope chips); one is always chosen. */
export function ChoiceChips({
  label,
  items,
  value,
  onChange,
}: {
  label: string;
  items: Array<{ id: string; label: ReactNode }>;
  value: string;
  onChange: (id: string) => void;
}) {
  return (
    <ToggleButtonGroup
      aria-label={label}
      selectionMode="single"
      disallowEmptySelection
      selectedKeys={[value]}
      onSelectionChange={(keys: Set<Key>) => {
        const [first] = keys;
        if (first !== undefined) onChange(String(first));
      }}
      className="flex flex-wrap gap-1"
    >
      {items.map((item) => (
        <ToggleButton
          key={item.id}
          id={item.id}
          className={cx(
            "inline-flex h-6 cursor-default items-center gap-1 rounded-full border border-border-strong bg-surface px-2.5 text-xs font-semibold text-fg data-hovered:bg-surface-muted data-selected:border-accent data-selected:bg-accent-subtle data-selected:text-accent-fg",
            focusRing,
          )}
        >
          {({ isSelected }) => (
            <>
              {isSelected && <Check aria-hidden="true" className="size-3" strokeWidth={3} />}
              {item.label}
            </>
          )}
        </ToggleButton>
      ))}
    </ToggleButtonGroup>
  );
}
