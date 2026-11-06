import { readPref, writePref } from "./storage";

export type Theme = "light" | "dark";

// Browser storage keeps only display preferences: colour theme, chosen project, shortcuts and help icons on or off.
const KEY = "test-bench-theme";

export function initialTheme(): Theme {
  const saved = readPref(KEY);
  if (saved === "light" || saved === "dark") return saved;
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function applyTheme(theme: Theme) {
  document.documentElement.classList.toggle("dark", theme === "dark");
}

export function saveTheme(theme: Theme) {
  writePref(KEY, theme);
  applyTheme(theme);
}
