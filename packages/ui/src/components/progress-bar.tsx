import {
  Label,
  ProgressBar as AriaProgressBar,
  type ProgressBarProps as AriaProgressBarProps,
} from "react-aria-components";
import { cx } from "../cx";

export interface ProgressBarProps extends Omit<AriaProgressBarProps, "className" | "children"> {
  label: string;
  className?: string;
}

export function ProgressBar({ label, className, ...props }: ProgressBarProps) {
  return (
    <AriaProgressBar {...props} className={cx("flex flex-col gap-1.5", className)}>
      {({ percentage, valueText, isIndeterminate }) => (
        <>
          <div className="flex justify-between gap-2 text-xs">
            <Label className="font-semibold text-fg">{label}</Label>
            {!isIndeterminate && <span className="text-fg-muted">{valueText}</span>}
          </div>
          {/* SVG sized by attributes: crisp at any width and printable without CSS. */}
          <svg aria-hidden="true" className="h-2 w-full overflow-hidden rounded-full bg-surface-muted">
            <rect
              className={cx("fill-accent", isIndeterminate && "animate-pulse")}
              height="100%"
              rx="4"
              width={isIndeterminate ? "33%" : (percentage ?? 0) + "%"}
            />
          </svg>
        </>
      )}
    </AriaProgressBar>
  );
}
