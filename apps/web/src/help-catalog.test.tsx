// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { HELP_TEXTS, type HelpKey, helpText } from "./help-texts";

// TB-056 AC8, AC9 and AC26: the catalog is typed, short and used, and every field carries help.
// AC9's "no word from the private denylist" is enforced by `pnpm guard`: the coupling guard scans every tracked file,
// help-texts.ts included, with private/denylist.txt, so this test does not read the list.

const SRC = fileURLToPath(new URL(".", import.meta.url));

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]));
}
const posix = (file: string) => relative(SRC, file).split("\\").join("/");
const sources = walk(SRC).filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file));

describe("TB-056 help catalog", () => {
  it("AC8: a key that is not in the catalog is a type error", () => {
    // `pnpm typecheck` (part of `pnpm check`) fails when this directive is unused, i.e. when an unknown key compiles.
    const unknown = () => {
      // @ts-expect-error no.such.key is not a HelpKey
      return helpText("no.such.key");
    };
    expect(typeof unknown).toBe("function");
    const known: HelpKey = "settings.help";
    expect(helpText(known)).toBe(HELP_TEXTS["settings.help"]);
  });

  it("AC9: every entry is non-empty and at most 240 characters", () => {
    const entries = Object.entries(HELP_TEXTS);
    expect(entries.length).toBeGreaterThan(0);
    for (const [key, text] of entries) {
      expect(text.trim(), key).not.toBe("");
      expect(text.length, key + " is " + text.length + " characters").toBeLessThanOrEqual(240);
    }
  });

  it("AC9: every key is used as a string literal by some other source file", () => {
    const code = sources.filter((file) => posix(file) !== "help-texts.ts").map((file) => readFileSync(file, "utf8"));
    const unused = Object.keys(HELP_TEXTS).filter((key) => !code.some((text) => ["\"", "'", "`"].some((quote) => text.includes(quote + key + quote))));
    expect(unused).toEqual([]);
  });
});

const FIELDS = new Set(["TextField", "Select", "Checkbox", "Switch"]);

/** `file:line` of every TextField, Select, Checkbox or Switch element that has no `help` attribute (`help={false}` counts). */
function unhelped(name: string, code: string): string[] {
  const tree = ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
      const tag = node.tagName.getText(tree);
      const hasHelp = node.attributes.properties.some((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(tree) === "help");
      if (FIELDS.has(tag) && !hasHelp) found.push(name + ":" + (tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1) + " <" + tag + ">");
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

/**
 * Pages not rolled out yet (TB-056 AC26). The list only shrinks: a rollout ticket removes its files here, and the
 * test below fails for a listed file that has no unhelped field left. Empty at the last rollout ticket.
 * Never add a file: give its fields `help` or `help={false}`.
 */
const ALLOW_LIST: string[] = [
  "export-dialog.tsx",
  "pages/case-forms.tsx",
  "pages/cases.tsx",
  "pages/history.tsx",
  "pages/job.tsx",
  "pages/manual.tsx",
  "pages/reports.tsx",
  "pages/run-suites.tsx",
  "pages/run.tsx",
  "pages/share.tsx",
  "pages/sign-in.tsx",
  "pages/suite-dialog.tsx",
  "pages/workbench.tsx",
  "shell/search.tsx",
];

describe("TB-056 AC26: every field carries help", () => {
  const scanned = sources.filter((file) => file.endsWith(".tsx")).map((file) => [posix(file), unhelped(posix(file), readFileSync(file, "utf8"))] as const);

  it("scans the app (not an empty directory)", () => {
    expect(scanned.length).toBeGreaterThan(20);
    expect(scanned.some(([file]) => file === "pages/settings.tsx")).toBe(true);
  });

  it("AC26: a field without a help prop or help={false} fails, except in an allow-listed file", () => {
    const offenders = scanned.filter(([file, found]) => found.length > 0 && !ALLOW_LIST.includes(file)).flatMap(([, found]) => found);
    expect(offenders).toEqual([]);
  });

  it("AC26: the allow-list only shrinks: a listed file with no unhelped field left must leave it", () => {
    const stale = ALLOW_LIST.filter((file) => !scanned.some(([name, found]) => name === file && found.length > 0));
    expect(stale).toEqual([]);
  });

  it("AC26: the Projects and Settings pilot files and the shortcut sheet are never on the allow-list", () => {
    const pilot = ["settings.tsx", "accounts.tsx", "projects.tsx", "project.tsx", "repositories.tsx", "local-clone.tsx", "integrations.tsx", "members.tsx"].map((name) => "pages/" + name);
    for (const file of [...pilot, "shell/shortcuts.tsx"]) expect(ALLOW_LIST, file).not.toContain(file);
    for (const file of pilot) expect(scanned.find(([name]) => name === file)?.[1], file).toEqual([]);
  });

  it("AC26: the scan itself finds an unhelped field (a negative control)", () => {
    const code = ['const a = <TextField label="x" />;', 'const b = <Select help={false} label="y" />;', "const c = <Switch onChange={() => 1}>z</Switch>;"].join("\n");
    expect(unhelped("probe.tsx", code)).toEqual(["probe.tsx:1 <TextField>", "probe.tsx:3 <Switch>"]);
  });
});
