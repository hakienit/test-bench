import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Criterion 6: colours come from the tokens in packages/ui/src/styles.css only.
// This file is .test.tsx because the vitest `include` only matches that suffix.

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const PALETTE = "slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
const UTILITY = "bg|text|border(?:-[trblxyse])?|ring|ring-offset|outline|fill|stroke|from|via|to|divide|shadow|decoration|accent|caret|placeholder";

const FORBIDDEN: Array<[string, RegExp]> = [
  ["hex colour", /#[0-9a-fA-F]{3,8}\b/],
  ["colour function", /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/],
  ["white or black utility", new RegExp(`(?<![\\w-])(?:${UTILITY})-(?:white|black)\\b`)],
  ["Tailwind palette class", new RegExp(`(?<![\\w-])(?:${UTILITY})-(?:${PALETTE})-\\d{2,3}\\b`)],
];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : sources(path);
    return /\.(tsx?|css)$/.test(name) && name !== "styles.css" && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

describe("no raw colours outside styles.css", () => {
  it("the patterns catch the usual offenders and skip look-alikes", () => {
    const hit = (text: string) => FORBIDDEN.some(([, pattern]) => pattern.test(text));
    for (const bad of ["bg-white", "text-black", "border-red-500", "dark:bg-slate-900", "className=\"x ring-white\"", "#fff", "#1a2b3c", "rgb(1 2 3)", "rgba(0,0,0,.5)", "oklch(0.5 0 0)"])
      expect(hit(bad), bad).toBe(true);
    for (const ok of ["whitespace-nowrap", "bg-surface", "text-fg-muted", "bg-on-accent", "border-border-strong", "href=\"#projects\"", "text-danger-fg", "dark-mode"])
      expect(hit(ok), ok).toBe(false);
  });

  const files = [...sources(join(root, "apps/web/src")), ...sources(join(root, "packages/ui/src"))];

  it("scans the web app and the ui package", () => {
    expect(files.length).toBeGreaterThan(40);
    expect(files.some((file) => file.endsWith("field.tsx"))).toBe(true);
    expect(files.some((file) => file.endsWith("app.tsx"))).toBe(true);
  });

  it("finds none in the source", () => {
    const found: string[] = [];
    for (const file of files) {
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, index) => {
          for (const [kind, pattern] of FORBIDDEN) if (pattern.test(line)) found.push(`${relative(root, file)}:${index + 1} ${kind}: ${line.trim()}`);
        });
    }
    expect(found).toEqual([]);
  });
});
