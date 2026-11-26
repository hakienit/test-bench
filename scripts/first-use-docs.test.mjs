import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

// TB-067 criteria 72 and 90: the first-use docs match the app and the sample project. Each test names its criterion.
const read = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8").replaceAll("\r\n", "\n");

/** Body of the section whose heading line starts with `heading` (same level), up to the next heading of that level or less. */
const section = (markdown, heading) => {
  const level = heading.match(/^#+/)[0].length;
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => line.startsWith(heading));
  assert.ok(start >= 0, `heading not found: ${heading}`);
  const end = lines.findIndex((line, i) => i > start && /^#{1,6} /.test(line) && line.match(/^#+/)[0].length <= level);
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
};
const containsAll = (text, strings, where) => {
  for (const s of strings) assert.ok(text.includes(s), `${where} must contain: ${s}`);
};

const readme = read("README.md");

test("criterion 72: README, the install guide and the sample project README name SAMPLE_FAIL=1 as the switch that fails the sample tests on purpose", () => {
  for (const path of ["README.md", "docs/install.md", "examples/sample-project/README.md"]) {
    containsAll(read(path), ["SAMPLE_FAIL=1", "on purpose"], path);
  }
});

test("criterion 90(a): next to start, the README says the vault key is in the OS credential store, one entry per data directory, also with --data-dir, and --insecure-memory-key is for an OS temp data directory", () => {
  const development = section(readme, "## Development");
  containsAll(
    development,
    ["pnpm start", "OS credential store", "one entry per data directory", "`--data-dir`", "`--insecure-memory-key`", "OS temp folder"],
    "README.md ## Development",
  );
});

test("criterion 90(b): the adding-a-project step reads \"Run suites -> Add suite\"", () => {
  containsAll(section(readme, "## Adding a project"), ["Run suites -> Add suite"], "README.md ## Adding a project");
  assert.doesNotMatch(readme, /Runs (→|->) Add suite/, "the old path must be gone");
});

test("criterion 90(c): no \"Workbench page\" or \"Feed idea\" in the README; the AI page is named \"AI workbench\"", () => {
  assert.doesNotMatch(readme, /workbench page/i);
  assert.doesNotMatch(readme, /feed idea/i);
  assert.ok(readme.includes("AI workbench"), "README.md must name the AI workbench");
});

test("criterion 90(d): the probe paragraph limits the refused-call count to providers with tools and names claude-text as having nothing to refuse", () => {
  containsAll(
    section(readme, "## AI workbench"),
    ["For Claude Code providers that have tools", "`claude-text` has no tools, so there is nothing to refuse"],
    "README.md ## AI workbench",
  );
});
