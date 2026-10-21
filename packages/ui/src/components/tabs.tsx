import {
  Tab as AriaTab,
  TabList as AriaTabList,
  TabPanel as AriaTabPanel,
  type TabListProps,
  type TabPanelProps,
  type TabProps,
} from "react-aria-components";
import { cx, focusRing } from "../cx";

export { Tabs } from "react-aria-components";

export function TabList<T extends object>({
  className,
  ...props
}: Omit<TabListProps<T>, "className"> & { className?: string }) {
  return (
    <AriaTabList
      {...props}
      className={cx("flex gap-3 border-b border-border", className)}
    />
  );
}

export function Tab({
  className,
  ...props
}: Omit<TabProps, "className"> & { className?: string }) {
  return (
    <AriaTab
      {...props}
      className={cx(
        "-mb-px flex cursor-default items-center gap-2 rounded-t-md border-b-2 border-transparent px-2 py-2 text-[13px] font-semibold text-fg-muted data-hovered:text-fg data-selected:border-accent data-selected:text-accent-fg data-disabled:opacity-50",
        focusRing,
        className,
      )}
    />
  );
}

export function TabPanel({
  className,
  ...props
}: Omit<TabPanelProps, "className"> & { className?: string }) {
  return (
    <AriaTabPanel
      {...props}
      className={cx("pt-4 outline-none", focusRing, className)}
    />
  );
}
