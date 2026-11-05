import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { DiffLine, parseDiff } from "./job";

describe("DiffLine", () => {
  afterEach(cleanup);

  it("shows a lone CR and a bidi override as markers and drops the raw characters", () => {
    const { container } = render(<div>{<DiffLine text={"+// note\revil();\u{202E} x"} />}</div>);
    expect(screen.getByRole("img", { name: "carriage return (U+000D)" }).textContent).toBe("\\r");
    expect(screen.getByRole("img", { name: "hidden character U+202E" }).textContent).toBe("<U+202E>");
    expect(container.textContent).not.toMatch(/[\r\u{202E}]/u);
    expect(container.textContent).toContain("evil();");
  });

  it("leaves tabs and plain text alone", () => {
    const { container } = render(<div><DiffLine text={"+\tfoo"} /></div>);
    expect(screen.queryByRole("img")).toBeNull();
    expect(container.textContent).toBe("+\tfoo");
  });
});

describe("parseDiff", () => {
  it("splits files and hunks and drops the headers before the first hunk", () => {
    const patch = [
      "diff --git a/e2e/a.spec.ts b/e2e/a.spec.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/e2e/a.spec.ts",
      "@@ -0,0 +1,2 @@",
      "+one",
      "+two",
      "@@ -10,1 +11,1 @@",
      "-old",
      "+new",
      "\\ No newline at end of file",
      "diff --git a/b.ts b/b.ts",
      "@@ -1 +1 @@",
      " same",
      "",
    ].join("\n");
    const files = parseDiff(patch);
    expect(files.map((file) => file.path)).toEqual(["e2e/a.spec.ts", "b.ts"]);
    expect(files[0]!.hunks.map((hunk) => hunk.lines)).toEqual([["+one", "+two"], ["-old", "+new"]]);
    expect(files[1]!.hunks[0]!.lines).toEqual([" same"]);
  });

  it("keeps a path that contains ' b/'", () => {
    expect(parseDiff("diff --git a/a b/c.mjs b/a b/c.mjs\n@@ -0,0 +1 @@\n+x\n")[0]!.path).toBe("a b/c.mjs");
  });
});
