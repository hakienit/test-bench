import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// TB-093 criteria 47-49 (the 093a part of 49, see the plan's "Spec conflicts" item 1): the install guide, read as a file.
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
const codeBlocks = (text) => [...text.matchAll(/^```[^\n]*\n([\s\S]*?)^```/gm)].map((match) => match[1]);
const sentences = (text) => collapse(text).split(/(?<=[.!?])\s+/);

const install = read("docs/install.md");
const mac = section(install, "## macOS");
const RAW = "https://raw.githubusercontent.com/hakienit/test-bench-releases";
const ONE_LINE = `curl -fsSL ${RAW}/main/install.sh | bash`;

test("TB-093 AC47: the macOS section shows the one-line install command", () => {
  assert.ok(codeBlocks(mac).some((block) => block.split("\n").some((line) => line.trim() === ONE_LINE)), `a code block with the line: ${ONE_LINE}`);
});

test("TB-093 AC47: the macOS section shows the download, read, then run form in that order", () => {
  const block = codeBlocks(mac).find((text) => /curl -fsSLO\s/.test(text));
  assert.ok(block, "a code block with curl -fsSLO");
  const lines = block.split("\n").map((line) => line.trim());
  const download = lines.findIndex((line) => line.startsWith("curl -fsSLO ") && line.includes(`${RAW}/main/install.sh`));
  const view = lines.findIndex((line) => /^(less|more|cat|bat|nano|open -e|open -t)\s+(\.\/)?install\.sh\b/.test(line));
  const run = lines.findIndex((line) => /^bash\s+(\.\/)?install\.sh\b/.test(line));
  assert.ok(download >= 0, "download line");
  assert.ok(view > download, "a read step after the download");
  assert.ok(run > view, "bash install.sh after the read step");
});

test("TB-093 AC47: the macOS section shows the form pinned to a release tag, with TB_VERSION after the pipe", () => {
  const line = codeBlocks(mac)
    .flatMap((block) => block.split("\n"))
    .find((text) => /raw\.githubusercontent\.com\/hakienit\/[^/\s]+\/v[^/\s]+\/(install\.sh|scripts\/install-mac\.sh)/.test(text));
  assert.ok(line, "a command whose script address holds a v<version> tag");
  assert.match(line, /\|\s*TB_VERSION=\S+\s+bash\b/, "TB_VERSION=<version> sits after the pipe, before bash");
  const tag = line.match(/\/v([0-9][^/\s]*)\//)[1];
  assert.match(tag, /^\d+\.\d+\.\d+(-rc\.\d+)?$/, "the tag is a real version");
  assert.ok(line.includes(`TB_VERSION=${tag}`), "TB_VERSION names the same version as the tag");
});

test("TB-093 AC47: the guide says why: read before you run, and pin a release", () => {
  const text = collapse(mac);
  assert.match(text, /read[^.]*before[^.]*run/i, "a sentence about reading the script before running it");
  assert.match(text, /pin[^.]*(release|version|tag)/i, "a sentence about pinning a release");
});

test("TB-093 AC48: the macOS section starts with the install command and ends with the manual dmg steps", () => {
  const blocks = codeBlocks(mac);
  assert.ok(blocks.length >= 2, "at least the install command and the xattr command");
  assert.ok(blocks[0].split("\n").some((line) => line.trim() === ONE_LINE), "the first code block holds the install command");
  assert.ok(blocks.at(-1).includes("xattr -dr com.apple.quarantine"), "the last code block is the xattr fallback");
  const text = collapse(mac);
  for (const needed of ["Open Anyway", "xattr -dr com.apple.quarantine", "Privacy & Security"]) assert.ok(text.includes(needed), `## macOS must contain: ${needed}`);
  assert.ok(text.indexOf("Open Anyway") > text.indexOf(ONE_LINE), "the manual steps come after the install command");
  const lastHeading = mac.split("\n").filter((line) => line.startsWith("### ")).at(-1);
  assert.match(lastHeading ?? "", /browser|download/i, "the last subsection is the browser download steps");
});

test("TB-093 AC48: the guide says what the install means: ad-hoc, not notarized, no Apple check, trust in the account and SHA256SUMS, no protection if the release repository is compromised", () => {
  const text = collapse(install);
  for (const needed of ["ad-hoc", "not notarized", "SHA256SUMS", "hakienit"]) assert.ok(text.includes(needed), `docs/install.md must contain: ${needed}`);
  const macText = collapse(mac);
  for (const needed of ["ad-hoc", "not notarized", "SHA256SUMS"]) assert.ok(macText.includes(needed), `## macOS must contain: ${needed}`);
  assert.ok(sentences(macText).some((s) => /Apple/.test(s) && /(no|not|never|does not)[^.]*(check|review|scan|verif)/i.test(s)), "a sentence that Apple does not check the app");
  assert.ok(sentences(macText).some((s) => /GitHub account/i.test(s) && /trust/i.test(s)), "a sentence that you trust the GitHub account");
  assert.ok(sentences(macText).some((s) => /SHA256SUMS/.test(s) && /same (host|place|site|repository|release)/i.test(s)), "a sentence that SHA256SUMS is on the same host as the file");
  assert.ok(
    sentences(macText).some((s) => /(checksum|SHA256SUMS)/i.test(s) && /compromised/i.test(s) && /(no protection|not protect|cannot protect|does not help|no defen[cs]e|cannot catch)/i.test(s)),
    "a sentence that the checksum gives no protection if the release repository is compromised",
  );
});

test("TB-093 AC49: the guide has no token section, no GitLab, and says Windows and Linux are not verified in Updates and Upgrade", () => {
  assert.ok(!/gitlab/i.test(install), "docs/install.md must not name GitLab");
  const headings = install.split("\n").filter((line) => /^#{1,6} /.test(line));
  assert.deepEqual(headings.filter((line) => /token/i.test(line)), [], "no heading about a token");
  const updates = section(install, "## Updates");
  assert.ok(!/token/i.test(updates), "## Updates must not mention a token");
  assert.ok(!/PRIVATE-TOKEN|access token|sign in|sign-in/i.test(updates), "## Updates must not tell the reader to sign in or paste a token");
  for (const heading of ["## Updates", "## Upgrade"]) {
    const body = section(install, heading);
    assert.ok(
      sentences(body).some((s) => /not verified/i.test(s) && /Windows/.test(s) && /Linux/.test(s)),
      `${heading} must have a sentence that says Windows and Linux are not verified`,
    );
  }
});
