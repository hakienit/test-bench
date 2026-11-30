import {
  Button as AriaButton,
  type ButtonProps as AriaButtonProps,
  Link as AriaLink,
  type LinkProps as AriaLinkProps,
} from "react-aria-components";
import type { Ref } from "react";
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
  /** 24 px, the smallest target; for the (?) help button. */
  "icon-sm": "size-6 rounded-full",
} as const;

const base =
  "inline-flex shrink-0 cursor-default items-center justify-center rounded-lg font-bold whitespace-nowrap transition-colors data-disabled:opacity-50 [&_svg]:size-3.5";

export interface ButtonProps extends Omit<AriaButtonProps, "className"> {
  variant?: keyof typeof variants;
  /** `icon` needs an `aria-label`. */
  size?: keyof typeof sizes;
  className?: string;
  ref?: Ref<HTMLButtonElement>;
}

export function Button({ variant = "primary", size = "md", className, ...props }: ButtonProps) {
  return (
    <AriaButton
      {...props}
      className={cx(base, focusRing, variants[variant], sizes[size], className)}
    />
  );
}

export interface LinkButtonProps extends Omit<AriaLinkProps, "className"> {
  variant?: "primary" | "secondary" | "ghost";
  size?: "sm" | "md" | "lg";
  className?: string;
}

/** A link (`<a href>`) that looks like a `Button`, so links and buttons match in headers. */
export function LinkButton({ variant = "primary", size = "md", className, ...props }: LinkButtonProps) {
  return (
    <AriaLink
      {...props}
      className={cx(base, focusRing, variants[variant], sizes[size], className)}
    />
  );
}
