import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// TB-093 criteria 79 and 80 (the 093b part): the install guide, read as a file. The older tests of docs/install.md stay in
// release-docs.test.mjs and tb093a-docs.test.mjs.
const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n");
const collapse = (text) => text.replace(/\s+/g, " ");

/** Body of the section whose heading line starts with `heading`, up to the next heading of that level or less. */
const section = (markdown, heading) => {
  const level = heading.match(/^#+/)[0].length;
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => line.startsWith(heading));
  assert.ok(start >= 0, `heading not found: ${heading}`);
  const end = lines.findIndex((line, i) => i > start && /^#{1,6} /.test(line) && line.match(/^#+/)[0].length <= level);
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
};
const sentences = (text) => collapse(text).split(/(?<=[.!?])\s+/);

const install = read("docs/install.md");
const updates = section(install, "## Updates");
const upgrade = section(install, "## Upgrade");
const mac = section(install, "## macOS");
const notSupported = section(install, "## Not supported");

/** The button name as the guide writes it: **Update**, `Update` or "Update". The word Update alone is also in "Update available". */
const BUTTON = /(\*\*Update\*\*|`Update`|"Update"|“Update”)/;

for (const [name, body] of [["## Updates", updates], ["## Upgrade", upgrade]]) {
  test(`TB-093 AC79: ${name} names the banner, the Update button and the restart`, () => {
    const text = collapse(body);
    assert.match(text, /\bbanner\b/i, `${name} names the banner`);
    assert.ok(BUTTON.test(text), `${name} names the Update button (as **Update**, \`Update\` or "Update")`);
    assert.match(text, /\brestart/i, `${name} says the app restarts`);
  });

  test(`TB-093 AC79: ${name} puts the banner and the Update button in one sentence`, () => {
    assert.ok(
      sentences(body).some((s) => /\bbanner\b/i.test(s) && BUTTON.test(s)),
      `${name} has a sentence with the banner and the Update button`,
    );
  });
}

test("TB-093 AC79: ## Updates says the banner is on macOS, that Update replaces the app and restarts it, and keeps Later and Skip this version", () => {
  const text = collapse(updates);
  assert.ok(sentences(updates).some((s) => /\bbanner\b/i.test(s) && /macOS/.test(s)), "a sentence that the banner is for macOS");
  assert.ok(sentences(updates).some((s) => BUTTON.test(s) && /replace/i.test(s) && /restart/i.test(s)), "a sentence that Update replaces the app and restarts it");
  for (const needed of ["Later", "Skip this version", "SHA256SUMS", "Update failed"]) assert.ok(text.includes(needed), `## Updates must contain: ${needed}`);
});

test("TB-093 AC79: ## Updates says what the banner shows when the app cannot replace itself: the install command", () => {
  assert.ok(
    sentences(updates).some((s) => /\bcommand\b/i.test(s) && /(cannot|can't|can not)[^.]*replace/i.test(s)),
    "a sentence that, when the app cannot replace itself, the banner shows the install command",
  );
  assert.ok(collapse(updates).includes("/Applications"), "## Updates names /Applications for a standard user");
});

test("TB-093 AC79: ## Updates no longer says that the macOS update marks the file or shows the first-open warning again", () => {
  for (const s of sentences(updates)) {
    if (!/macOS/.test(s)) continue;
    if (/\b(never|not|no)\b/i.test(s)) continue;
    assert.ok(!/marks? the (file|installer|download)|as downloaded from the internet|first-open warning/i.test(s), `a macOS sentence that still describes the mark: ${s}`);
  }
});

test("TB-093 AC79: ## Updates and ## Upgrade still say that Windows and Linux are not verified", () => {
  for (const body of [updates, upgrade]) assert.ok(sentences(body).some((s) => /not verified/i.test(s) && /Windows/.test(s) && /Linux/.test(s)));
});

test("TB-093 AC79: ## Upgrade names the banner's Update as the macOS path and the install command as the manual one", () => {
  assert.ok(sentences(upgrade).some((s) => /macOS/.test(s) && /\bbanner\b/i.test(s)), "a sentence about macOS and the banner");
  assert.match(collapse(upgrade), /install command/i, "## Upgrade names the install command");
});

test("TB-093 AC79: ## Not supported has no line about silent updates", () => {
  assert.ok(notSupported.split("\n").length > 2, "the section has lines");
  for (const line of notSupported.split("\n")) assert.ok(!/silent updates?/i.test(line), `a line about silent updates: ${line}`);
  assert.ok(!/Silent updates/.test(install), "docs/install.md has no line Silent updates");
});

test("TB-093 AC80: ## macOS says the in-app update never adds the download mark, so there is no Gatekeeper warning and no Apple check on update", () => {
  const found = sentences(mac).filter((s) => /update/i.test(s) && /\bnever\b/i.test(s) && /\bmark\b/i.test(s));
  assert.ok(found.length > 0, "a sentence with update, never and mark");
  assert.ok(
    found.some((s) => /Gatekeeper/.test(s) && /Apple/.test(s) && /\bcheck/i.test(s)),
    `the sentence names Gatekeeper and the missing Apple check; found: ${found.join(" | ")}`,
  );
});

// Not a criterion: the plan (T6) asks the guide to warn about it (ad-hoc builds get a new signature at each update). Anywhere in the guide counts.
test("TB-093 plan T6: the guide says the keychain may ask again after an update, and to choose Always Allow", () => {
  assert.ok(sentences(install).some((s) => /keychain/i.test(s) && /\bupdate/i.test(s) && /Always Allow/.test(s)), "a sentence about the keychain after an update with Always Allow");
});
