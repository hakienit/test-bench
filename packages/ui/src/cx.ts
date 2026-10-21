// shortcut: plain join, no class conflict resolution; add tailwind-merge if overrides start to clash.
export function cx(...values: Array<string | false | null | undefined>) {
  return values.filter(Boolean).join(" ");
}

/** Shared focus ring for every interactive element. */
export const focusRing =
  "outline-none data-focus-visible:ring-2 data-focus-visible:ring-focus data-focus-visible:ring-offset-2 data-focus-visible:ring-offset-canvas";
