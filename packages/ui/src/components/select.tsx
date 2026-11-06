import type { ReactNode } from "react";
import {
  Button as AriaButton,
  FieldError,
  type Key,
  Label,
  ListBox,
  ListBoxItem,
  Select as AriaSelect,
  type SelectProps as AriaSelectProps,
  SelectValue,
  Text,
} from "react-aria-components";
import { Check, ChevronDown } from "lucide-react";
import { cx } from "../cx";
import {
  fieldControl,
  fieldDescription,
  fieldError,
  fieldLabel,
} from "./field";
import { HelpTip, useHelpText } from "./help-tip";
import { Popover } from "./overlay";

export interface SelectItem {
  id: Key;
  label: string;
}

export interface SelectProps<T extends SelectItem>
  extends Omit<AriaSelectProps<T>, "className" | "children"> {
  label: string;
  items: Iterable<T>;
  description?: ReactNode;
  errorMessage?: string;
  /** Keep the label for screen readers only. */
  hideLabel?: boolean;
  /** Short explanation behind a (?) button after the label; `false` says no help is needed. */
  help?: string | false;
  className?: string;
}

export function Select<T extends SelectItem>({
  label,
  items,
  description,
  errorMessage,
  hideLabel,
  help,
  className,
  ...props
}: SelectProps<T>) {
  const helpText = useHelpText(help);
  const labelEl = <Label className={cx(fieldLabel, hideLabel && "sr-only")}>{label}</Label>;
  return (
    <AriaSelect validationBehavior="aria" {...props} className={cx("flex flex-col gap-1.5", className)}>
      {helpText ? (
        <div className="flex items-center gap-1">
          {labelEl}
          <HelpTip subject={label}>{helpText}</HelpTip>
        </div>
      ) : (
        labelEl
      )}
      <AriaButton
        className={cx(
          fieldControl,
          "flex h-8 cursor-default items-center justify-between gap-2 text-left data-focus-visible:ring-2 data-focus-visible:ring-focus",
        )}
      >
        {/* Text only: the item's own content carries the selected check icon. */}
        <SelectValue className="truncate data-placeholder:text-fg-subtle">
          {({ isPlaceholder, selectedText, defaultChildren }) =>
            isPlaceholder ? defaultChildren : selectedText
          }
        </SelectValue>
        <ChevronDown aria-hidden="true" className="size-4 text-fg-muted" />
      </AriaButton>
      {description && (
        <Text slot="description" className={fieldDescription}>
          {description}
        </Text>
      )}
      <FieldError className={fieldError}>{errorMessage}</FieldError>
      <Popover className="min-w-(--trigger-width)">
        <ListBox items={items} className="max-h-72 overflow-auto p-1 outline-none">
          {(item) => (
            <ListBoxItem
              id={item.id}
              textValue={item.label}
              className="group flex cursor-default items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-xs text-fg outline-none data-focused:bg-surface-muted"
            >
              {item.label}
              <Check
                aria-hidden="true"
                className="invisible size-4 text-accent-fg group-data-selected:visible"
              />
            </ListBoxItem>
          )}
        </ListBox>
      </Popover>
    </AriaSelect>
  );
}
