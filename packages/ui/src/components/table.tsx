import {
  Cell as AriaCell,
  type CellProps,
  Column as AriaColumn,
  type ColumnProps,
  Row as AriaRow,
  type RowProps,
  Table as AriaTable,
  TableHeader as AriaTableHeader,
  type TableHeaderProps,
  type TableProps,
} from "react-aria-components";
import { cx } from "../cx";

export { TableBody } from "react-aria-components";

export function Table({
  className,
  ...props
}: Omit<TableProps, "className"> & { className?: string }) {
  return (
    <AriaTable
      {...props}
      className={cx("w-full border-separate border-spacing-0 text-xs", className)}
    />
  );
}

export function TableHeader<T extends object>({
  className,
  ...props
}: Omit<TableHeaderProps<T>, "className"> & { className?: string }) {
  return <AriaTableHeader {...props} className={className} />;
}

export function Column({
  className,
  ...props
}: Omit<ColumnProps, "className"> & { className?: string }) {
  return (
    <AriaColumn
      {...props}
      className={cx(
        "border-b border-border px-2.5 py-[7px] text-left text-xs font-bold text-fg-muted outline-none data-focus-visible:ring-2 data-focus-visible:ring-focus data-focus-visible:ring-inset",
        className,
      )}
    />
  );
}

export function Row<T extends object>({
  className,
  ...props
}: Omit<RowProps<T>, "className"> & { className?: string }) {
  return (
    <AriaRow
      {...props}
      className={cx(
        "text-fg outline-none data-hovered:bg-surface-muted data-selected:bg-accent-subtle data-[current]:bg-accent-subtle data-focus-visible:ring-2 data-focus-visible:ring-focus data-focus-visible:ring-inset",
        className,
      )}
    />
  );
}

export function Cell({
  className,
  ...props
}: Omit<CellProps, "className"> & { className?: string }) {
  return (
    <AriaCell
      {...props}
      className={cx(
        "border-b border-border px-2.5 py-2 outline-none data-focus-visible:ring-2 data-focus-visible:ring-focus data-focus-visible:ring-inset",
        className,
      )}
    />
  );
}
