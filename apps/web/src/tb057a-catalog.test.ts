import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { GLOSSARY } from "./guidance";
import { GUIDE, guide } from "./guidance-texts";
import { crumbs, navGroups } from "./shell/nav";

// TB-057 slice 057a, the guidance catalog: the glossary (criterion 24), the rename test (25) and the language fallback (54).
// The data is read from the code that renders it, so a term, a link or a name cannot drift from the screen.

const SRC = dirname(fileURLToPath(import.meta.url));
const UI_SRC = resolve(SRC, "../../../packages/ui/src");

describe("AC24: the glossary", () => {
  const REQUIRED = [
    "project", "environment", "repository", "suite", "target", "variable and secret", "run", "gate", "cycle and plan", "case", "requirement", "document", "draft", "coverage",
    "traceability", "review verdict", "quarantine", "flaky", "evidence", "provider", "verify",
  ];

  it("lists every required term once, and none of the terms left out while their names are unsettled", () => {
    const terms = GLOSSARY.map((entry) => entry.term.toLowerCase());
    for (const term of REQUIRED) expect(terms.filter((name) => name.includes(term)).length, term).toBeGreaterThanOrEqual(1);
    expect(new Set(terms).size).toBe(terms.length);
    for (const skipped of ["module", "layers", "delivery"]) expect(terms, skipped).not.toContain(skipped);
  });

  it.each(GLOSSARY.map((entry) => [entry.term, entry] as const))("%s: a sentence of at most 240 characters and a 'where' link that resolves to a page", (_term, entry) => {
    expect(entry.text.trim().length).toBeGreaterThan(0);
    expect(entry.text.length).toBeLessThanOrEqual(240);
    expect(entry.where.label.trim().length).toBeGreaterThan(0);
    const [path = "", query = ""] = entry.where.href.replace(/^#\/?/, "").split("?");
    expect(entry.where.href.startsWith("#/")).toBe(true);
    const trail = crumbs({ path: path.split("/").filter(Boolean), query: new URLSearchParams(query) });
    expect(trail, entry.where.href).not.toEqual(["Page not found"]);
  });

  it("the review verdict sentence says that Blocked is a missing blocker check and that the checks never stop saving", () => {
    const verdict = GLOSSARY.find((entry) => /verdict/i.test(entry.term))!;
    expect(verdict.text).toBe("Blocked means a blocker check is not met; the checks are advice and never stop saving.");
  });
});

describe("AC25: the rename test", () => {
  // Names the guidance renders without quoting them in a sentence: the project tabs its links open and its own buttons.
  const TABS = ["Environments", "Repositories", "Integrations"];
  // The guidance must not match itself, so its own files are not part of the haystack.
  const OWN = ["guidance-texts.ts", "guidance.ts", join("pages", "help.tsx"), join("pages", "setup-checklist.tsx"), "tour.tsx", "tour-steps.ts"].map((file) => join(SRC, file));

  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === "node_modules" ? [] : files(path);
      return /\.tsx$/.test(entry.name) && !/\.(test|stories)\.tsx$/.test(entry.name) && !OWN.includes(path) ? [path] : [];
    });

  /** Every whole string literal and every trimmed JSX text node of the rendered source, with the sidebar labels. */
  function haystack(): Set<string> {
    const found = new Set<string>(navGroups(undefined).flatMap((group) => group.items.map((item) => item.label)));
    for (const file of [...files(SRC), ...files(UI_SRC)]) {
      const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const visit = (node: ts.Node) => {
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) found.add(node.text.trim());
        else if (ts.isJsxText(node)) found.add(node.text.replace(/\s+/g, " ").trim());
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    return found;
  }

  const quoted = () => [...new Set(Object.values(GUIDE).flatMap((entry) => Object.values(entry).flatMap((text) => [...(text ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1]!))))];

  it("every quoted name in the catalog and every tab the guidance opens is a sidebar label or a literal of the rendered source", () => {
    const names = [...new Set([...quoted(), ...TABS])];
    const known = haystack();
    // The scan works: it sees the sidebar, a tab literal and a button literal, and the catalog does quote names.
    expect(quoted().length).toBeGreaterThan(5);
    for (const control of ["Run suites", "Environments", "Cancel"]) expect(known.has(control), "haystack has " + control).toBe(true);
    // And it can fail: a name nobody renders is missing, and so is the old name of a renamed page.
    expect(known.has("Zzz not a page of Test Bench")).toBe(false);
    expect(names.filter((name) => !known.has(name))).toEqual([]);
  });

  it("the guidance files are excluded, so a name cannot match itself", () => {
    const listed = [...files(SRC), ...files(UI_SRC)].map((file) => relative(SRC, file));
    expect(listed.filter((file) => /guidance|help\.tsx|setup-checklist|tour/.test(file))).toEqual([]);
  });
});

describe("AC54: language fallback", () => {
  const added: string[] = [];
  afterEach(() => added.splice(0).forEach((key) => delete GUIDE[key]));

  it("every key has a non-empty English text", () => {
    for (const [key, entry] of Object.entries(GUIDE)) expect(typeof entry.en === "string" && entry.en.trim().length > 0, key).toBe(true);
    expect(Object.keys(GUIDE).length).toBeGreaterThan(50);
  });

  it("a key with no text in another language falls back to English; one that has it returns it; the default is English", () => {
    GUIDE["test.fallback"] = { en: "English text", vi: "Vietnamese text" };
    added.push("test.fallback");
    expect(guide("test.fallback")).toBe("English text");
    expect(guide("test.fallback", "vi")).toBe("Vietnamese text");
    expect(guide("test.fallback", "fr")).toBe("English text");
  });

  it("an unknown key is refused", () => {
    expect(() => guide("no.such.key")).toThrow();
  });
});
