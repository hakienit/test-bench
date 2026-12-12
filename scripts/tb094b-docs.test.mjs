import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// TB-094b: the text criteria of the release workflow, read as files. Criterion 54 (the runbook, section 9 of deploy/README.md,
// subsections from contract C6 of private/specs/TB-094b-plan.md) and the removal of the interim pointers that said
// publishing "comes with TB-094b". The workflow structure is proved by scripts/ci-config.test.mjs, the publish script by
// scripts/release-publish.test.mjs.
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

const runbook = () => section(read("deploy/README.md"), "## 9. Desktop release");

// The same terms as criterion 51 (tb094a-docs.test.mjs), so a runbook for the GitHub flow cannot fall back to the old words.
const BANNED = new Map([
  [".gitlab-ci.yml", /\.gitlab-ci\.yml/i],
  [".gitlab/", /\.gitlab\//i],
  ["glab", /\bglab\b/i],
  ["GitLab CI", /GitLab CI/i],
  ["GitLab release", /GitLab release/i],
  ["CI/CD variable", /CI\/CD variable/i],
  ["merge request", /merge request/i],
]);

test("TB-094 AC54: section 9 of deploy/README.md has the six subsections of the runbook, in order", () => {
  const headings = runbook().split("\n").filter((line) => line.startsWith("### "));
  assert.deepEqual(headings, [
    "### Before the first release",
    "### Release token",
    "### Publish a release",
    "### Dry run",
    "### Delete a bad release",
    "### Local build (fallback)",
  ]);
});

test("TB-094 AC54: section 9 names the workflow, the dry run input, the token, the environment, the tag pattern, the fallback and the token section", () => {
  const text = collapse(runbook());
  for (const name of ["release.yml", "dry_run", "RELEASES_REPO_TOKEN", "release", "v*", "--local", "Release token"]) {
    assert.ok(text.includes(name), `deploy/README.md section 9 must contain: ${name}`);
  }
});

test("TB-094 AC54: each subsection says what the criterion asks of it", () => {
  const body = runbook();
  const part = (heading) => collapse(section(body, heading));
  assert.match(part("### Release token"), /rotat/i, "token rotation");
  assert.match(part("### Release token"), /if it leaks.{0,40}(revoke|delete)[^.]*\bat once|(revoke|delete)[^.]*\bat once.{0,200}leak/i, "revoke (delete) a leaked token at once");
  assert.match(part("### Release token"), /hakienit\/test-bench-releases/, "the token reaches one repository");
  assert.ok(part("### Release token").includes("missing or was rejected"), "what E1 means");
  assert.match(part("### Publish a release"), /pnpm release/);
  assert.match(part("### Publish a release"), /pre-release/i, "an rc is a pre-release");
  assert.ok(part("### Publish a release").includes("install.sh"), "install.sh is committed on every release");
  assert.match(part("### Publish a release"), /release notes on GitHub.*Not verified/, "the notes are edited on GitHub, under Not verified");
  assert.ok(part("### Dry run").includes("dry_run"));
  assert.match(part("### Dry run"), /14 days/);
  assert.match(part("### Dry run"), /origin\/main/, "a tag not made yet builds origin/main");
  assert.match(part("### Delete a bad release"), /delete/i);
  assert.match(part("### Delete a bad release"), /tag/i, "the tag goes with the release");
  assert.match(part("### Delete a bad release"), /draft/i, "a rerun after a failed publish deletes the draft");
  assert.match(part("### Local build (fallback)"), /pnpm release --local/);
  assert.match(part("### Before the first release"), /environment/i);
  assert.ok(part("### Before the first release").includes("v*"), "the environment admits v* tags");
});

test("TB-094 AC54: section 9 holds none of the three old strings and none of the banned process terms", () => {
  const text = collapse(runbook());
  for (const old of ["Packages and registries", "Duplicate packages", "Reporter"]) {
    assert.ok(!text.includes(old), `deploy/README.md section 9 still holds: ${old}`);
  }
  assert.deepEqual([...BANNED].filter(([, pattern]) => pattern.test(text)).map(([name]) => name), [], "banned terms in section 9");
});

test("TB-094 AC54: the interim pointers to the removed section 9 flow are gone", () => {
  for (const file of ["apps/desktop/e2e/RELEASE-CHECKLIST.md", "apps/desktop/e2e/MANUAL.md"]) {
    const text = collapse(read(file));
    for (const old of ["draft before it is published", "until TB-094"]) assert.ok(!text.includes(old), `${file} still holds: ${old}`);
  }
  for (const file of ["docs/architecture.md", ".claude/skills/release/SKILL.md"]) {
    assert.ok(!collapse(read(file)).includes("comes with TB-094b"), `${file} still says publishing comes with TB-094b`);
  }
  assert.ok(!collapse(runbook()).includes("until then only"), "section 9 still says only --local works");
});

test("TB-094 AC54: the checklist runs on the rc pre-release or the dry run artifact, and the release-source sentence is current", () => {
  const checklist = collapse(read("apps/desktop/e2e/RELEASE-CHECKLIST.md"));
  for (const text of [
    "on the rc's published pre-release, or on the `release` artifact of a dry run, before the final tag is pushed",
    "The final is built from the same commit",
    "edit the release notes on GitHub, under `### Not verified`",
    "the rc pre-release, or the `release` artifact of a dry run",
    "every build of the release workflow carries it; a `pnpm release --local` build does not",
  ]) assert.ok(checklist.includes(text), `RELEASE-CHECKLIST.md must contain: ${text}`);
  const manual = collapse(read("apps/desktop/e2e/MANUAL.md"));
  assert.ok(manual.includes("every build of the release workflow carries it; a `pnpm release --local` build does not"), "MANUAL.md release-source sentence");
});

test("TB-094 AC54: the checklist keeps the strings that release-docs reads", () => {
  const checklist = read("apps/desktop/e2e/RELEASE-CHECKLIST.md");
  for (const text of ["skipped", "rc.N", "ticket log", "not verified", "not in the repository", "No block is marked passed without a result"]) {
    assert.ok(checklist.includes(text), `RELEASE-CHECKLIST.md must contain: ${text}`);
  }
});
