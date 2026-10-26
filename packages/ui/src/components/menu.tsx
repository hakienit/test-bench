import {
  Menu as AriaMenu,
  MenuItem as AriaMenuItem,
  type MenuItemProps as AriaMenuItemProps,
  type MenuProps as AriaMenuProps,
} from "react-aria-components";
import { cx } from "../cx";
import { Popover } from "./overlay";

export { MenuTrigger } from "react-aria-components";

export function Menu<T extends object>({
  className,
  ...props
}: Omit<AriaMenuProps<T>, "className"> & { className?: string }) {
  return (
    <Popover className="min-w-44">
      <AriaMenu {...props} className={cx("p-1 outline-none", className)} />
    </Popover>
  );
}

export function MenuItem({
  className,
  tone = "default",
  ...props
}: Omit<AriaMenuItemProps, "className"> & {
  className?: string;
  tone?: "default" | "danger";
}) {
  return (
    <AriaMenuItem
      {...props}
      className={cx(
        "flex cursor-default items-center gap-2 rounded-md px-2.5 py-1.5 text-xs outline-none max-lg:min-h-11 data-disabled:opacity-50 data-focused:bg-surface-muted [&_svg]:size-4",
        tone === "danger" ? "text-danger-fg" : "text-fg",
        className,
      )}
    />
  );
}
