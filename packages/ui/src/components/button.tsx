import {
  Button as AriaButton,
  type ButtonProps as AriaButtonProps,
} from "react-aria-components";
import { cx, focusRing } from "../cx";

const variants = {
  primary: "border border-accent bg-accent text-on-accent data-hovered:bg-accent-hover",
  secondary: "border border-border-strong bg-surface text-fg data-hovered:bg-surface-muted",
  ghost: "border border-transparent text-fg-muted data-hovered:bg-surface-muted data-hovered:text-fg",
  danger: "border border-danger bg-danger text-on-accent data-hovered:bg-danger-hover",
  /** Destructive but not final, e.g. "Cancel run". */
  "danger-outline": "border border-danger-fg bg-surface text-danger-fg data-hovered:bg-danger-subtle",
} as const;

const sizes = {
  sm: "h-7 gap-1.5 px-2.5 text-xs",
  md: "h-8 gap-1.5 px-3 text-xs",
  lg: "h-9 gap-2 px-4 text-[13px]",
  icon: "size-8 rounded-full",
} as const;

export interface ButtonProps extends Omit<AriaButtonProps, "className"> {
  variant?: keyof typeof variants;
  /** `icon` needs an `aria-label`. */
  size?: keyof typeof sizes;
  className?: string;
}

export function Button({ variant = "primary", size = "md", className, ...props }: ButtonProps) {
  return (
    <AriaButton
      {...props}
      className={cx(
        "inline-flex shrink-0 cursor-default items-center justify-center rounded-lg font-bold whitespace-nowrap transition-colors data-disabled:opacity-50 [&_svg]:size-3.5",
        focusRing,
        variants[variant],
        sizes[size],
        className,
      )}
    />
  );
}
