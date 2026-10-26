import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Criterion 5 (and the token half of 15 and 36): contrast of the token pairs in styles.css, both themes.
// This file is .test.tsx because the vitest `include` only matches that suffix.

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "styles.css"), "utf8");

/** The `--tb-*` hex tokens declared by the block that starts with `selector {`. */
function tokens(selector: string): Record<string, string> {
  const start = css.indexOf(selector + " {");
  expect(start, selector + " block").toBeGreaterThanOrEqual(0);
  const body = css.slice(start, css.indexOf("\n}", start));
  const found: Record<string, string> = {};
  for (const [, name, value] of body.matchAll(/--tb-([\w-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) found[name!] = value!;
  return found;
}

function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const SURFACES = ["canvas", "surface", "surface-muted"];
const TEXT_PAIRS: Array<[string, string[]]> = [
  ["fg", SURFACES],
  ["fg-muted", SURFACES],
  ["heading", SURFACES],
  ["accent-fg", [...SURFACES, "accent-subtle"]],
  ["success-fg", [...SURFACES, "success-subtle"]],
  ["warning-fg", [...SURFACES, "warning-subtle"]],
  ["danger-fg", [...SURFACES, "danger-subtle"]],
  ["on-accent", ["accent", "danger"]],
];

describe.each([
  ["light", ":root"],
  ["dark", ":root.dark"],
])("%s theme tokens", (_theme, selector) => {
  const t = tokens(selector);

  it("declares every token the pairs use", () => {
    for (const [fg, backs] of TEXT_PAIRS) for (const name of [fg, ...backs, "border-strong", "focus"]) expect(t[name], name).toMatch(/^#/);
  });

  for (const [fg, backs] of TEXT_PAIRS)
    for (const back of backs)
      it(`${fg} on ${back} reaches 4.5:1`, () => {
        expect(contrast(t[fg]!, t[back]!), `${fg} ${t[fg]} on ${back} ${t[back]}`).toBeGreaterThanOrEqual(4.5);
      });

  for (const name of ["border-strong", "focus"])
    for (const back of ["surface", "canvas"])
      it(`${name} on ${back} reaches 3:1`, () => {
        expect(contrast(t[name]!, t[back]!), `${name} ${t[name]} on ${back} ${t[back]}`).toBeGreaterThanOrEqual(3);
      });
});

describe("contrast helper", () => {
  it("matches the WCAG reference values", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
    expect(contrast("#ffffff", "#ffffff")).toBe(1);
  });
});
