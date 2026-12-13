import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// TB-094c criteria 36 to 39, the text criteria of the move of the release to the maintainer's Mac, read as files. The runbook
// (criterion 35) is in scripts/tb094b-docs.test.mjs; the scripts and the workflow are in release-mac, release-publish and ci-config.
const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n");
const collapse = (text) => text.replace(/\s+/g, " ");
const unticked = (text) => collapse(text).replaceAll("`", "");

// Built from parts: this file is a test, which AC36 excludes, but the name must not sit whole in any other tracked file either.
const REMOVED_TOKEN = ["RELEASES_REPO", "TOKEN"].join("_");

const adrs = readdirSync(join(root, "docs", "adr"));
const adrByPrefix = (number) => {
  const found = adrs.filter((name) => name.startsWith(`${number}-`) && name.endsWith(".md"));
  assert.equal(found.length, 1, `docs/adr must hold exactly one ADR ${number}: ${found}`);
  return `docs/adr/${found[0]}`;
};

test("TB-094c AC36: the removed token name is in no tracked file except ADR 0079, 0082 and 0083 and the test files", () => {
  let files;
  try {
    files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, maxBuffer: 64 * 1024 * 1024 }).toString("utf8").split("\0").filter(Boolean);
  } catch (error) {
    assert.fail(`git ls-files failed (in a container, check the git safe.directory setting): ${error.message}`);
  }
  const allowed = (file) => /^docs\/adr\/(0079|0082|0083)-/.test(file) || file.endsWith(".test.mjs");
  const hits = [];
  let scanned = 0;
  for (const file of files.filter((f) => !allowed(f))) {
    let bytes;
    try {
      if (!statSync(join(root, file)).isFile()) continue;
      bytes = readFileSync(join(root, file));
    } catch {
      continue; // tracked but deleted in this checkout
    }
    scanned++;
    if (bytes.includes(REMOVED_TOKEN)) hits.push(file);
  }
  assert.ok(scanned > 100, `the search read only ${scanned} files`);
  assert.deepEqual(hits, [], "files that still name the removed token");
});

test("TB-094c AC37: ADR 0083 is accepted, belongs to TB-094c and records the Mac publish with the gh login and its risks", () => {
  const adr = read(adrByPrefix("0083"));
  const lines = adr.split("\n");
  // TB-094d: line 3 now also says that ADR 0084 supersedes the "nothing is retried or deleted" part.
  assert.ok(lines[2] === "Status: accepted" || lines[2].startsWith("Status: accepted; superseded in part by 0084 ("), lines[2]);
  assert.equal(lines[3], "Ticket: TB-094c");
  const text = unticked(adr);
  assert.ok(text.includes("gh login"), "the gh login");
  assert.ok(text.includes("maintainer's Mac"), "the Mac");
  assert.match(text, /reaches every hakienit repository/, "risk: the login reaches more than the token it replaces");
  assert.match(text, /runs gh auth token itself/, "risk: a dependency that asks gh for the token");
  assert.match(text, /residual risk/, "that risk is named as accepted");
  assert.match(text, /rests on the maintainer's Mac/, "risk: trust in the installer rests on one machine");
});

test("TB-094c AC37: ADR 0082 and ADR 0079 say they are superseded in part by 0083 and name the parts", () => {
  for (const [number, parts] of [["0082", ["publish", "dry_run"]], ["0079", [REMOVED_TOKEN]]]) {
    const line = read(adrByPrefix(number)).split("\n")[2];
    assert.ok(line.startsWith("Status: accepted; superseded in part by 0083 ("), `ADR ${number} line 3: ${line}`);
    assert.ok(line.endsWith(")") || line.includes("); "), `ADR ${number}: the parentheses name the parts: ${line}`);
    for (const part of parts) assert.ok(line.includes(part), `ADR ${number} line 3 must name: ${part}`);
  }
  assert.ok(read(adrByPrefix("0019")).split("\n")[2].startsWith("Status: superseded by "), "the model line of ADR 0019 is untouched");
});

test("TB-094c AC38: docs/install.md says in What this install means that the installer is built on the maintainer's own Mac", () => {
  const md = read("docs/install.md");
  const start = md.indexOf("### What this install means");
  assert.ok(start >= 0, "heading not found");
  const next = md.indexOf("\n#", start + 1);
  const part = unticked(md.slice(start, next < 0 ? undefined : next));
  assert.ok(part.includes("- The installer is built and published on the maintainer's own Mac, so your trust also rests on that computer."), part);
});

// The leading comment of a script: the lines before the first import.
const header = (text) => text.slice(0, text.search(/^import /m));

test("TB-094c AC39: no release doc says that a workflow publishes or names a dry run, and the skill line is the new one", () => {
  const files = {
    "apps/desktop/e2e/RELEASE-CHECKLIST.md": read("apps/desktop/e2e/RELEASE-CHECKLIST.md"),
    "apps/desktop/e2e/MANUAL.md": read("apps/desktop/e2e/MANUAL.md"),
    "docs/architecture.md": read("docs/architecture.md"),
    ".claude/skills/release/SKILL.md": read(".claude/skills/release/SKILL.md"),
    "scripts/release-mac.mjs header": header(read("scripts/release-mac.mjs")),
  };
  for (const [name, text] of Object.entries(files)) {
    for (const [what, pattern] of [["release workflow", /release workflow/i], ["dry run", /dry[ -]run/i], ["workflow publishes", /workflow publishes/i]]) {
      assert.doesNotMatch(collapse(text), pattern, `${name} still says: ${what}`);
    }
  }
  assert.ok(
    unticked(files[".claude/skills/release/SKILL.md"]).includes(
      "release is pnpm release on the maintainer's Mac, which builds the dmg and publishes it with the gh login; its runbook is deploy/README.md section 9 (ADR 0083).",
    ),
    "SKILL.md line 13",
  );
});

test("TB-094c AC39: the release-mac header says it builds and publishes from this Mac with the gh login, with no dry run", () => {
  const text = collapse(header(read("scripts/release-mac.mjs")));
  assert.ok(text.includes("gh login"), "the header names the gh login");
  assert.ok(text.includes("ADR 0083"), "the header names the ADR");
});

test("TB-094c AC39: architecture 9.6 and 9.7 say the Mac builds and publishes, and the workflow only builds", () => {
  const md = read("docs/architecture.md");
  const from = md.indexOf("### 9.6 CI/CD");
  const to = md.indexOf("### 9.8 ");
  assert.ok(from > 0 && to > from, "sections 9.6 and 9.7 not found");
  const part = unticked(md.slice(from, to));
  assert.ok(part.includes("ADR 0083"), "the section cites ADR 0083");
  assert.ok(part.includes("publishes it to the releases repository with the gh login"));
  assert.match(part, /release\.yml builds the same dmg on a clean runner for comparison, with no secret, and publishes nothing/);
  assert.doesNotMatch(part, /workflow publishes|release workflow/i);
});

test("TB-094d AC35: ADR 0083 says it is superseded in part by 0084 and names the part", () => {
  const line = read(adrByPrefix("0083")).split("\n")[2];
  assert.ok(line.startsWith("Status: accepted; superseded in part by 0084 ("), line);
  assert.ok(line.endsWith(")"), line);
  assert.match(line, /retr/);
  assert.match(line, /delete/);
});

test("TB-094d AC35: ADR 0084 is accepted, belongs to TB-094d and records the retry rule, the one delete, no resume and the unchanged token rules", () => {
  const adr = read(adrByPrefix("0084"));
  const lines = adr.split("\n");
  assert.equal(lines[2], "Status: accepted");
  assert.equal(lines[3], "Ticket: TB-094d");
  const text = unticked(adr);
  assert.match(text, /3 times/, "three attempts");
  assert.match(text, /2 s and 5 s/, "the waits");
  for (const status of ["408", "429", "5xx", "401", "403"]) assert.ok(text.includes(status), `the retry rule names ${status}`);
  assert.match(text, /SHA-256 mismatch/, "a hash mismatch is not retried");
  assert.ok(text.includes("DELETE"), "the delete rule");
  assert.ok(text.includes("/repos/hakienit/test-bench-releases/releases/assets/<id>"), "the only delete route");
  assert.match(text, /resume mode/i, "no resume is recorded");
  assert.match(text, /token rules/i, "the token rules");
  assert.match(text, /do not change/i, "the token rules are unchanged");
  assert.ok(text.includes("redirect: \"manual\""), "the token never follows a redirect");
});

test("TB-094d AC35: architecture 9.6 cites ADR 0084 for the retry and the delete rule", () => {
  const md = read("docs/architecture.md");
  const from = md.indexOf("### 9.6 CI/CD");
  const to = md.indexOf("### 9.8 ");
  assert.ok(from > 0 && to > from, "sections 9.6 and 9.7 not found");
  assert.ok(unticked(md.slice(from, to)).includes("ADR 0084"));
});

test("TB-094d AC36: no line under docs/ or in the release skill says that publish never retries or never deletes", () => {
  const files = [".claude/skills/release/SKILL.md"];
  const walk = (dir) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".md") && !path.startsWith("docs/adr/0084-")) files.push(path); // ADR 0084 states the retry rule, so it names what is not retried
    }
  };
  walk("docs");
  assert.ok(files.length > 50, `read ${files.length} files`);
  const pattern = /never retr|not retried|nothing is retried|never delete.*(draft|asset|release)/i;
  const hits = [];
  for (const file of files) for (const line of read(file).split("\n")) if (pattern.test(line)) hits.push(`${file}: ${line.trim().slice(0, 100)}`);
  assert.deepEqual(hits, []);
});
