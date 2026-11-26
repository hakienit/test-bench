import type { ReactNode } from "react";
import {
  Dialog as AriaDialog,
  Heading,
  Modal,
  ModalOverlay,
  type ModalOverlayProps,
  Popover as AriaPopover,
  type PopoverProps as AriaPopoverProps,
} from "react-aria-components";
import { X } from "lucide-react";
import { cx } from "../cx";
import { Button } from "./button";

export function Popover({
  className,
  ...props
}: Omit<AriaPopoverProps, "className"> & { className?: string }) {
  return (
    <AriaPopover
      offset={4}
      {...props}
      className={cx(
        "rounded-lg bg-surface shadow-lg ring-1 ring-border outline-none",
        className,
      )}
    />
  );
}

export interface DialogProps extends Omit<ModalOverlayProps, "className" | "children"> {
  title: string;
  children: ReactNode;
  /** Buttons shown at the bottom, for example Cancel and Save. */
  footer?: ReactNode;
  /** `drawer` slides in from the right edge for detail panels; `start` from the left, for navigation. */
  placement?: "center" | "drawer" | "start";
  /** `wide` for forms with a table inside (centered dialogs only). */
  size?: "default" | "wide";
}

/** Modal dialog; open it with `DialogTrigger` or the `isOpen` prop. */
export function Dialog({
  title,
  children,
  footer,
  placement = "center",
  size = "default",
  isDismissable = true,
  ...props
}: DialogProps) {
  return (
    <ModalOverlay
      {...props}
      isDismissable={isDismissable}
      className={cx(
        "fixed inset-0 z-50 flex bg-overlay",
        placement === "drawer" ? "justify-end" : placement === "start" ? "justify-start" : "items-center justify-center p-4",
      )}
    >
      <Modal
        className={cx(
          "flex max-h-full flex-col bg-surface shadow-xl ring-1 ring-border",
          placement === "drawer" ? "h-full w-full max-w-[440px]" : placement === "start" ? "h-full w-72" : cx("w-full rounded-xl", size === "wide" ? "max-w-3xl" : "max-w-lg"),
        )}
      >
        <AriaDialog className="flex min-h-0 flex-1 flex-col outline-none">
          {({ close }) => (
            <>
              <div className="flex items-start justify-between gap-4 border-b border-border px-5 py-4">
                <Heading slot="title" className="text-[15px] font-bold text-heading">
                  {title}
                </Heading>
                <Button variant="ghost" size="icon" aria-label="Close" onPress={close}>
                  <X aria-hidden="true" />
                </Button>
              </div>
              <div className="min-h-0 flex-1 overflow-auto px-5 py-4 text-[13px] text-fg-muted">
                {children}
              </div>
              {footer && (
                <div className="flex justify-end gap-3 border-t border-border px-5 py-4">
                  {footer}
                </div>
              )}
            </>
          )}
        </AriaDialog>
      </Modal>
    </ModalOverlay>
  );
}
