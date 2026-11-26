import { useEffect, useState } from "react";
import { Dialog, Kbd, SectionLabel, Switch } from "@test-bench/ui";
import { type Location, navigate } from "../router";
import { readPref, writePref } from "../storage";

/** `g` then a letter (Draft 1, modeled on Linear's G-then-X). */
const GO: Record<string, string> = { o: "overview", r: "runs", c: "cases", m: "manual", a: "ai/new", h: "history", s: "settings" };

// Single-key shortcuts can be switched off (WCAG 2.1.4); the choice stays in this browser.
const SHORTCUTS_KEY = "test-bench-shortcuts";
export const shortcutsOn = () => readPref(SHORTCUTS_KEY) !== "off";
export function setShortcutsOn(on: boolean) {
  writePref(SHORTCUTS_KEY, on ? null : "off");
}

let goAt = 0;
/** True for a second after `g`: page shortcuts leave the next letter to navigation (g then s is Settings, not Skip). */
export const goPending = () => Date.now() - goAt < 1000;

const typing = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

/** Global keys: `/` search, Ctrl+K palette, `?` shortcut sheet, `g` then o r c m a h s. None fire inside a text field. */
export function useGlobalShortcuts({ onSearch, onHelp }: { onSearch: () => void; onHelp: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        onSearch();
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey || typing(event.target) || document.querySelector("[role=dialog]") || !shortcutsOn()) return;
      if (goPending() && GO[event.key]) {
        goAt = 0;
        event.preventDefault();
        navigate(GO[event.key]!);
      } else if (event.key === "g") goAt = Date.now();
      else if (event.key === "/") {
        event.preventDefault();
        onSearch();
      } else if (event.key === "?") onHelp();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [onSearch, onHelp]);
}

type Keys = Array<[string[], string]>;

export const GLOBAL: Keys = [
  [["/"], "Search cases, runs and errors"],
  [["Ctrl", "K"], "Command palette"],
  [["?"], "This list"],
  [["g", "o"], "Go to Overview"],
  [["g", "r"], "Go to Live runs"],
  [["g", "c"], "Go to Test cases"],
  [["g", "m"], "Go to Manual QC"],
  [["g", "a"], "Go to AI"],
  [["g", "h"], "Go to Run history"],
  [["g", "s"], "Go to Settings"],
  [["Esc"], "Close the topmost overlay"],
];

/** Keys of the page in front; Manual QC lists only its own keys (Draft 1). */
export function pageKeys(location: Location): { title: string; keys: Keys; only?: boolean } | null {
  const [section, id] = location.path;
  if (section === "manual" && id)
    return {
      title: "Manual QC",
      only: true,
      keys: [
        [["P"], "Pass the current step (or case)"],
        [["F"], "Fail it"],
        [["B"], "Blocked"],
        [["S"], "Skip"],
        [["U"], "Untested"],
        [["A"], "Pass the remaining steps and save"],
        [["D"], "Fail the step and create a defect"],
        [["Enter"], "Save and go to the next case"],
        [["N"], "Next untested case"],
        [["Shift", "N"], "Previous untested case"],
        [["j"], "Next case"],
        [["k"], "Previous case"],
        [["?"], "This list"],
        [["Esc"], "Leave a text box, or close the topmost overlay"],
      ],
    };
  if (section === "runs" && id)
    return {
      title: "This run",
      keys: [
        [["f"], "Show failed cases"],
        [["x"], "Show flaky cases"],
        [["a"], "Show all cases"],
        [["l"], "Follow the log on or off"],
        [["Ctrl", "Enter"], "Rerun the failures (on Errors)"],
      ],
    };
  if (section === "cases")
    return {
      title: "Test cases",
      keys: [
        [["j"], "Next row"],
        [["k"], "Previous row"],
        [["Enter"], "Open the case"],
      ],
    };
  if (section === "run") return { title: "Run suites", keys: [[["Ctrl", "Enter"], "Start the selected suites"]] };
  return null;
}

export function KeyList({ keys }: { keys: Keys }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2">
      {keys.map(([combo, action]) => (
        <div key={action} className="contents">
          <dt className="flex gap-1">
            {combo.map((key) => (
              <Kbd key={key}>{key}</Kbd>
            ))}
          </dt>
          <dd className="text-fg">{action}</dd>
        </div>
      ))}
    </dl>
  );
}

export function ShortcutSheet({ isOpen, onOpenChange, location }: { isOpen: boolean; onOpenChange: (open: boolean) => void; location: Location }) {
  const page = pageKeys(location);
  const [on, setOn] = useState(shortcutsOn);
  return (
    <Dialog title="Keyboard shortcuts" isOpen={isOpen} onOpenChange={onOpenChange}>
      <Switch className="mb-3" help={false} isSelected={on} onChange={(value) => (setShortcutsOn(value), setOn(value))}>
        Single-key shortcuts
      </Switch>
      <p className="mb-3">Letter keys do nothing while focus is in a text field. With single-key shortcuts off, only Ctrl+K and Esc work; every action stays on a button.</p>
      {page && (
        <section className="mb-4 flex flex-col gap-2">
          <SectionLabel>{page.title}</SectionLabel>
          <KeyList keys={page.keys} />
        </section>
      )}
      {!page?.only && (
        <section className="flex flex-col gap-2">
          <SectionLabel>Everywhere</SectionLabel>
          <KeyList keys={GLOBAL} />
        </section>
      )}
    </Dialog>
  );
}
