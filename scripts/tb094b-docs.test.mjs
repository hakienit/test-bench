import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// TB-094b: the text criteria of the release workflow, read as files. Criterion 54 (the runbook, section 9 of deploy/README.md;
// its subsections changed in TB-094c, criterion 35) and the removal of the interim pointers that said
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

// TB-094c criterion 35 replaced the token and dry-run subsections (private/specs/TB-094c-plan.md, C4). The E1 text is typed here,
// not imported, so a change of the script's message that skips the runbook fails.
const E1 = 'GitHub rejected the gh login; run gh auth status, or gh auth login as hakienit; see deploy/README.md section 9, "GitHub login".';

// Built from parts: the name of the removed token must appear in no tracked file but the ADRs that record it.
const REMOVED = [["RELEASES_REPO", "TOKEN"].join("_"), "release-tags", "Environments", "dry_run"];

test("TB-094c AC35: section 9 of deploy/README.md has the six subsections of the runbook, in order", () => {
  const headings = runbook().split("\n").filter((line) => line.startsWith("### "));
  assert.deepEqual(headings, [
    "### Before the first release",
    "### GitHub login",
    "### Publish a release",
    "### Clean-runner build",
    "### Delete a bad release",
    "### Local build (fallback)",
  ]);
});

test("TB-094c AC35: each subsection says what the criterion asks of it", () => {
  const body = runbook();
  const part = (heading) => collapse(section(body, heading));
  for (const word of ["gh auth login", "gh auth status", "gh auth logout"]) assert.ok(part("### GitHub login").includes(word), `GitHub login: ${word}`);
  assert.ok(part("### GitHub login").includes(E1), "GitHub login holds the E1 text");
  assert.ok(part("### Before the first release").includes("gh auth login"));
  assert.ok(part("### Publish a release").includes("pnpm release"));
  assert.ok(part("### Publish a release").includes("An answer of n is the rehearsal: everything has run, and nothing is pushed or published."), "n is the rehearsal");
  for (const word of ["release.yml", "14 days", "origin/main", "publishes nothing"]) assert.ok(part("### Clean-runner build").includes(word), `Clean-runner build: ${word}`);
  for (const word of ["draft", "tag", "pnpm release <version>"]) assert.ok(part("### Delete a bad release").includes(word), `Delete a bad release: ${word}`);
  assert.ok(part("### Local build (fallback)").includes("pnpm release --local"));
});

test("TB-094c AC35: section 9 holds none of the removed token, ruleset, environment and dry-run words, and none of the old process terms", () => {
  const text = collapse(runbook());
  for (const old of [...REMOVED, "Packages and registries", "Duplicate packages", "Reporter"]) assert.ok(!text.includes(old), `deploy/README.md section 9 still holds: ${old}`);
  assert.doesNotMatch(text, /dry run/i, "a dry run is gone: the rehearsal is answering n");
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

test("TB-094c AC39: the checklist runs on the rc pre-release or a local build, and the release-source sentence is current", () => {
  const checklist = collapse(read("apps/desktop/e2e/RELEASE-CHECKLIST.md"));
  for (const text of [
    "on the rc's published pre-release, or on a `pnpm release --local` build of the same commit, before the final tag is pushed",
    "The final is built from the same commit",
    "edit the release notes on GitHub, under `### Not verified`",
    "the rc pre-release, or a `pnpm release --local` build",
    "every build of `pnpm release` carries it; a `pnpm release --local` build does not",
  ]) assert.ok(checklist.includes(text), `RELEASE-CHECKLIST.md must contain: ${text}`);
  const manual = collapse(read("apps/desktop/e2e/MANUAL.md"));
  assert.ok(manual.includes("every build of `pnpm release` carries it; a `pnpm release --local` build does not"), "MANUAL.md release-source sentence");
});

test("TB-094 AC54: the checklist keeps the strings that release-docs reads", () => {
  const checklist = read("apps/desktop/e2e/RELEASE-CHECKLIST.md");
  for (const text of ["skipped", "rc.N", "ticket log", "not verified", "not in the repository", "No block is marked passed without a result"]) {
    assert.ok(checklist.includes(text), `RELEASE-CHECKLIST.md must contain: ${text}`);
  }
});

test("TB-094d AC34: section 9 says the command retries a failed GitHub call up to 3 times and deletes only its own incomplete upload", () => {
  const body = runbook();
  const part = (heading) => collapse(section(body, heading));
  const publish = part("### Publish a release");
  assert.match(publish, /sent up to 3 times in all/);
  assert.ok(publish.includes("2 s and 5 s apart"), "the waits");
  assert.ok(publish.includes("`Retrying ...`"), "the log line");
  for (const code of ["408", "429", "5xx"]) assert.ok(publish.includes(code), `the retry bullet names ${code}`);
  assert.match(publish, /deletes only its own incomplete (upload|asset) in the draft it made/);
  assert.match(publish, /nothing else is replaced or deleted/);
  const bad = part("### Delete a bad release");
  assert.match(bad, /never deletes a release or a tag/);
  assert.ok(bad.includes("`Left: ...`"), "the Left note is still named");
  assert.match(bad, /still means you delete the draft and the tag by hand/);
  assert.ok(bad.includes("after its retries are used up") || bad.includes("After its retries are used up"), "the Left note follows the retries");
});

test("TB-094d AC34: the sentence that nothing is ever replaced or deleted by the command is gone from section 9 and the runbook", () => {
  for (const text of [collapse(runbook()), collapse(read("deploy/README.md"))]) {
    assert.ok(!text.includes("Nothing is ever replaced or deleted by the command"));
    assert.doesNotMatch(text, /nothing is (ever )?(replaced or deleted|retried)/i);
  }
});
