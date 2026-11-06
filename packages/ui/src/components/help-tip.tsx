import { createContext, useContext } from "react";
import { ButtonContext, Dialog as AriaDialog, DialogTrigger, PopoverContext, Provider } from "react-aria-components";
import { CircleHelp } from "lucide-react";
import { Button } from "./button";
import { Popover } from "./overlay";

/** `false` hides every `HelpTip` below it; the app sets it from the user's "Show help icons" preference. */
export const HelpContext = createContext(true);

/** The text to show for a `help` prop: the text itself, or `null` when help is off, `false` or empty. */
export function useHelpText(help: string | false | undefined): string | null {
  const on = useContext(HelpContext);
  return on && help ? help : null;
}

/**
 * A (?) button that opens a short explanation in a popover. Click, Enter or Space opens it; Esc, an outside
 * click or pressing it again closes it. Meant for the `help` prop of fields and panels, not for direct use.
 */
export function HelpTip({ subject, children }: { subject: string; children: string }) {
  const on = useContext(HelpContext);
  if (!on) return null;
  const name = `Help: ${subject}`;
  return (
    // Inside a Select, React Aria hands its button and popover to every descendant; clear them so this is not a second trigger.
    <Provider
      values={[
        [ButtonContext, null],
        [PopoverContext, null],
      ]}
    >
      <DialogTrigger>
        <Button variant="ghost" size="icon-sm" aria-label={name} data-help-tip="">
          <CircleHelp aria-hidden="true" />
        </Button>
        <Popover placement="bottom start" className="max-w-[min(20rem,calc(100vw-1rem))] overflow-auto">
          <AriaDialog aria-label={name} data-help-tip="" className="p-3 text-xs text-fg outline-none">
            <p>{children}</p>
          </AriaDialog>
        </Popover>
      </DialogTrigger>
    </Provider>
  );
}
