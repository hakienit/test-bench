import { useSyncExternalStore } from "react";
import { readPref, writePref } from "./storage";

// The (?) icons can be switched off; the choice stays in this browser, like theme and shortcuts.
const HELP_KEY = "test-bench-help";
const listeners = new Set<() => void>();

export const helpOn = () => readPref(HELP_KEY) !== "off";

export function useHelpOn(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    helpOn,
  );
}

export function setHelpOn(on: boolean) {
  const onTip = !on && Boolean(document.activeElement?.closest("[data-help-tip]"));
  writePref(HELP_KEY, on ? null : "off");
  listeners.forEach((listener) => listener());
  // An open popover makes the page inert, so the heading can take focus only once the popover has left (React renders first).
  if (onTip) queueMicrotask(() => document.querySelector<HTMLElement>("main h1")?.focus());
}
