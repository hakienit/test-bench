import { useEffect, useRef } from "react";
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
      className={cx("flex gap-3 overflow-x-auto border-b border-border", className)}
    />
  );
}

/**
 * Scrolls the selected tab into view inside its scrolling TabList, without moving the page.
 * React Aria restores the list's scroll position when a click focuses a tab, so wait a frame for that.
 */
function RevealWhenSelected({ selected }: { selected: boolean }) {
  const marker = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!selected) return;
    const frame = requestAnimationFrame(() => marker.current?.parentElement?.scrollIntoView?.({ block: "nearest", inline: "nearest" }));
    return () => cancelAnimationFrame(frame);
  }, [selected]);
  return <span ref={marker} hidden />;
}

export function Tab({
  className,
  children,
  ...props
}: Omit<TabProps, "className"> & { className?: string }) {
  return (
    <AriaTab
      {...props}
      className={cx(
        "-mb-px flex shrink-0 cursor-default items-center gap-2 rounded-t-md border-b-2 border-transparent px-2 py-2 text-[13px] font-semibold text-fg-muted data-hovered:text-fg data-selected:border-accent data-selected:text-accent-fg data-disabled:opacity-50",
        focusRing,
        className,
      )}
    >
      {(state) => (
        <>
          {typeof children === "function" ? children(state) : children}
          <RevealWhenSelected selected={state.isSelected} />
        </>
      )}
    </AriaTab>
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
