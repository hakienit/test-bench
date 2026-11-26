import type { ReactNode } from "react";
import {
  Checkbox as AriaCheckbox,
  type CheckboxProps as AriaCheckboxProps,
  FieldError,
  Input,
  Label,
  Switch as AriaSwitch,
  type SwitchProps as AriaSwitchProps,
  Text,
  TextArea,
  TextField as AriaTextField,
  type TextFieldProps as AriaTextFieldProps,
} from "react-aria-components";
import { Check, Minus } from "lucide-react";
import { cx } from "../cx";
import { HelpTip, useHelpText } from "./help-tip";

export const fieldLabel = "text-xs font-semibold text-fg";
export const fieldDescription = "text-xs text-fg-muted";
export const fieldError = "text-xs text-danger-fg";
export const fieldControl =
  "w-full rounded-lg bg-surface px-2.5 text-xs text-fg ring-1 ring-inset ring-border-strong outline-none placeholder:text-fg-subtle data-focused:ring-2 data-focused:ring-focus data-invalid:ring-danger-fg data-disabled:opacity-50";

export interface TextFieldProps extends Omit<AriaTextFieldProps, "className"> {
  label: string;
  description?: ReactNode;
  errorMessage?: string;
  placeholder?: string;
  multiline?: boolean;
  rows?: number;
  /** With `multiline`: the box grows with its text (CSS field-sizing; elsewhere it keeps `rows` and scrolls). */
  autoGrow?: boolean;
  /** Keep the label for screen readers only, for filter bars where a placeholder says it. */
  hideLabel?: boolean;
  /** Short explanation behind a (?) button after the label; `false` says no help is needed. */
  help?: string | false;
  className?: string;
}

export function TextField({
  label,
  description,
  errorMessage,
  placeholder,
  multiline,
  rows = 4,
  autoGrow,
  hideLabel,
  help,
  className,
  ...props
}: TextFieldProps) {
  const helpText = useHelpText(help);
  const labelEl = <Label className={cx(fieldLabel, hideLabel && "sr-only")}>{label}</Label>;
  return (
    <AriaTextField
      // Errors come from the server; native validation would block resubmitting a corrected form.
      validationBehavior="aria"
      {...props}
      className={cx("flex flex-col gap-1.5", className)}
    >
      {helpText ? (
        <div className="flex items-center gap-1">
          {labelEl}
          <HelpTip subject={label}>{helpText}</HelpTip>
        </div>
      ) : (
        labelEl
      )}
      {multiline ? (
        <TextArea
          rows={rows}
          placeholder={placeholder}
          className={cx(fieldControl, "py-2", autoGrow && "field-sizing-content min-h-8 supports-[field-sizing:content]:resize-none")}
        />
      ) : (
        <Input placeholder={placeholder} className={cx(fieldControl, "h-8")} />
      )}
      {description && (
        <Text slot="description" className={fieldDescription}>
          {description}
        </Text>
      )}
      <FieldError className={fieldError}>{errorMessage}</FieldError>
    </AriaTextField>
  );
}

export interface CheckboxProps extends Omit<AriaCheckboxProps, "className" | "children"> {
  children: ReactNode;
  /** Short explanation behind a (?) button next to the label; `false` says no help is needed. */
  help?: string | false;
  /** Names the (?) button; needed when `children` is not a string. */
  helpSubject?: string;
  className?: string;
}

export function Checkbox({ children, help, helpSubject, className, ...props }: CheckboxProps) {
  const helpText = useHelpText(help);
  const subject = helpSubject ?? (typeof children === "string" ? children : undefined);
  const withHelp = Boolean(helpText && subject);
  const box = (
    <AriaCheckbox
      {...props}
      className={cx(
        "group flex min-h-6 min-w-6 items-center gap-2 text-xs text-fg outline-none data-disabled:opacity-50",
        !withHelp && className,
      )}
    >
      {({ isSelected, isIndeterminate }) => (
        <>
          <span
            aria-hidden="true"
            className="grid size-4 shrink-0 place-items-center rounded-sm bg-surface text-on-accent ring-1 ring-inset ring-border-strong group-data-focus-visible:ring-2 group-data-focus-visible:ring-focus group-data-selected:bg-accent group-data-selected:ring-accent group-data-indeterminate:bg-accent group-data-indeterminate:ring-accent"
          >
            {isIndeterminate ? (
              <Minus className="size-3" strokeWidth={3} />
            ) : (
              isSelected && <Check className="size-3" strokeWidth={3} />
            )}
          </span>
          {children}
        </>
      )}
    </AriaCheckbox>
  );
  return withHelp ? (
    <div className={cx("flex items-center gap-1", className)}>
      {box}
      <HelpTip subject={subject!}>{helpText!}</HelpTip>
    </div>
  ) : (
    box
  );
}

export interface SwitchProps extends Omit<AriaSwitchProps, "className" | "children"> {
  children: ReactNode;
  /** Short explanation behind a (?) button next to the label; `false` says no help is needed. */
  help?: string | false;
  /** Names the (?) button; needed when `children` is not a string. */
  helpSubject?: string;
  className?: string;
}

export function Switch({ children, help, helpSubject, className, ...props }: SwitchProps) {
  const helpText = useHelpText(help);
  const subject = helpSubject ?? (typeof children === "string" ? children : undefined);
  const withHelp = Boolean(helpText && subject);
  const toggle = (
    <AriaSwitch
      {...props}
      className={cx(
        "group flex min-h-6 items-center gap-2 text-sm text-fg outline-none data-disabled:opacity-50",
        !withHelp && className,
      )}
    >
      <span
        aria-hidden="true"
        className="flex h-5 w-9 shrink-0 items-center rounded-full bg-border-strong p-0.5 transition-colors group-data-focus-visible:ring-2 group-data-focus-visible:ring-focus group-data-focus-visible:ring-offset-2 group-data-focus-visible:ring-offset-canvas group-data-selected:bg-accent"
      >
        <span className="size-4 rounded-full bg-on-accent shadow-sm transition-transform group-data-selected:translate-x-4" />
      </span>
      {children}
    </AriaSwitch>
  );
  return withHelp ? (
    <div className={cx("flex items-center gap-1", className)}>
      {toggle}
      <HelpTip subject={subject!}>{helpText!}</HelpTip>
    </div>
  ) : (
    toggle
  );
}
