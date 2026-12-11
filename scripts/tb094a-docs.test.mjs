import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// TB-094a: the text criteria of the move to GitHub, read as files. Criteria 44 and 45 (the coupling guard) are proved by
// the existing scripts/coupling-guard.test.mjs; the workflow criteria are in scripts/ci-config.test.mjs.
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
const adrFiles = () => readdirSync(join(root, "docs/adr"));
const adrByPrefix = (number) => {
  const found = adrFiles().filter((name) => name.startsWith(`${number}-`));
  assert.equal(found.length, 1, `docs/adr must hold exactly one ADR ${number}`);
  return `docs/adr/${found[0]}`;
};
const RELEASES_URL = "https://github.com/hakienit/test-bench-releases/releases";

// S1: one line, the same in six places, with one and the same commit hash.
const S1 = /The hosted pipeline is not defined in this repository; the last commit that held it is `([0-9a-f]{7,40})`\./;

test("TB-094 AC50: six places say the hosted pipeline is not defined here, with one and the same commit", () => {
  const files = ["deploy/README.md", "docs/architecture.md", ...["0001", "0003", "0004", "0006"].map(adrByPrefix)];
  const hashes = files.map((file) => {
    const match = collapse(read(file)).match(S1);
    assert.ok(match, `${file} must hold the sentence: The hosted pipeline is not defined in this repository; the last commit that held it is \`<hash>\`.`);
    return match[1];
  });
  assert.equal(new Set(hashes).size, 1, `the six places name different commits: ${hashes.join(", ")}`);
});

test("TB-094 AC50: the sentence sits in architecture section 9.6 and directly under Ticket: in each of the four ADRs", () => {
  assert.match(collapse(section(read("docs/architecture.md"), "### 9.6")), S1, "docs/architecture.md section 9.6");
  for (const number of ["0001", "0003", "0004", "0006"]) {
    const lines = read(adrByPrefix(number)).split("\n");
    const ticket = lines.findIndex((line) => line.startsWith("Ticket:"));
    assert.ok(ticket >= 0, `ADR ${number} has no Ticket: line`);
    assert.match(lines[ticket + 1], S1, `ADR ${number}: the line under Ticket: must be the sentence`);
  }
});

// AC51: this repository's own process says GitHub. Only product text about merge requests that Test Bench opens stays.
const BANNED = new Map([
  [".gitlab-ci.yml", /\.gitlab-ci\.yml/i],
  [".gitlab/", /\.gitlab\//i],
  ["glab", /\bglab\b/i],
  ["GitLab CI", /GitLab CI/i],
  ["GitLab release", /GitLab release/i],
  ["CI/CD variable", /CI\/CD variable/i],
  ["merge request", /merge request/i],
]);
const PRODUCT_PHRASE = "merge request opened by Test Bench";
const WHOLE_FILES = [
  "CLAUDE.md",
  "Dockerfile",
  "package.json",
  ".claude/agents/devops-engineer.md",
  ".claude/agents/tech-researcher.md",
  ...["ship", "release", "deploy-change", "task-split", "bug-repro"].map((name) => `.claude/skills/${name}/SKILL.md`),
];
const bannedIn = (text) => {
  const flat = collapse(text).replaceAll(PRODUCT_PHRASE, "");
  return [...BANNED].filter(([, pattern]) => pattern.test(flat)).map(([name]) => name);
};

test("TB-094 AC51: the allowlist keeps only the product phrase, and the search sees a phrase wrapped across lines", () => {
  assert.deepEqual(bannedIn("a merge request opened by Test Bench is product text"), []);
  assert.deepEqual(bannedIn("open a merge\n  request for this"), ["merge request"]);
  assert.deepEqual(bannedIn("see .gitlab-ci.yml, GitLab\nCI and glab"), [".gitlab-ci.yml", "glab", "GitLab CI"]);
});

for (const file of WHOLE_FILES) {
  test(`TB-094 AC51: ${file} has no GitLab process term`, () => {
    assert.deepEqual(bannedIn(read(file)), [], `${file} still holds a banned term`);
  });
}

test("TB-094 AC51: README Contributing and the M6 row of the roadmap have no GitLab process term", () => {
  assert.deepEqual(bannedIn(section(read("README.md"), "## Contributing")), [], "README.md ## Contributing");
  const row = read("docs/roadmap.md").split("\n").filter((line) => line.startsWith("| M6 |"));
  assert.equal(row.length, 1, "docs/roadmap.md must hold one | M6 | row");
  assert.deepEqual(bannedIn(row[0]), [], "docs/roadmap.md | M6 | row");
});

test("TB-094 AC52: the ship skill uses the GitHub template, keeps both gates and the commit check, and pushes only on the PM's word", () => {
  const ship = collapse(read(".claude/skills/ship/SKILL.md"));
  for (const text of [".github/pull_request_template.md", "pnpm check", 'TEST_BENCH_DENYLIST="$(cat private/denylist.txt)"', "check-commit-msg.mjs", "Push only when the PM says so"]) {
    assert.ok(ship.includes(text), `.claude/skills/ship/SKILL.md must contain: ${text}`);
  }
});

test("TB-094 AC53: the three git hooks still run the same scripts", () => {
  assert.deepEqual(JSON.parse(read("package.json"))["simple-git-hooks"], {
    "pre-commit": "node scripts/pre-commit.mjs",
    "commit-msg": "node scripts/check-commit-msg.mjs $1",
    "pre-push": "node scripts/check-branch-name.mjs",
  });
});

test("TB-094 AC53: a commit message with an AI trailer is refused, the same message without it passes", () => {
  const dir = mkdtempSync(join(tmpdir(), "tb094a-msg-"));
  try {
    const check = (body) => {
      const file = join(dir, "msg.txt");
      writeFileSync(file, body);
      return spawnSync("node", ["scripts/check-commit-msg.mjs", file], { cwd: root, encoding: "utf8" });
    };
    const clean = check("docs: say where the checks run (TB-094a)\n");
    assert.equal(clean.status, 0, `a clean message must pass: ${clean.stderr}`);
    const trailer = check(`docs: say where the checks run (TB-094a)\n\nCo-Authored-By: An Assistant <noreply@example.com>\n`);
    assert.equal(trailer.status, 1, "a Co-Authored-By trailer must be refused");
    assert.match(trailer.stderr, /commit-msg rejected/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TB-094 AC55: the ADR for GitHub records home, Actions, the two repositories, the token scope and no Apple signing; ADR 0019 points at it", () => {
  const found = adrFiles().filter((name) => /^\d{4}-test-bench-is-hosted-on-github-.*\.md$/.test(name));
  assert.equal(found.length, 1, "docs/adr must hold exactly one ADR matching *-test-bench-is-hosted-on-github-*.md");
  const adr = collapse(read(`docs/adr/${found[0]}`));
  for (const text of ["GitHub Actions", "hakienit/test-bench-releases", "RELEASES_REPO_TOKEN", "Contents", "ad-hoc"]) {
    assert.ok(adr.includes(text), `${found[0]} must contain: ${text}`);
  }
  const number = found[0].slice(0, 4);
  const status = read(adrByPrefix("0019")).split("\n")[2];
  assert.ok(status.startsWith(`Status: superseded by ${number}`), `ADR 0019 line 3 must start with "Status: superseded by ${number}", it is: ${status}`);
});

test("TB-094 AC56: README Install, CHANGELOG 0.1.0 and the install guide name the releases page on GitHub and the macOS-only installer", () => {
  const parts = {
    "README.md ## Install": section(read("README.md"), "## Install"),
    "CHANGELOG.md ## 0.1.0": section(read("CHANGELOG.md"), "## 0.1.0"),
  };
  for (const [where, text] of Object.entries(parts)) {
    const flat = collapse(text);
    assert.ok(flat.includes(RELEASES_URL), `${where} must hold ${RELEASES_URL}`);
    assert.match(flat, /macOS/, `${where} must say macOS`);
    assert.match(flat, /\bonly\b/, `${where} must say only`);
    assert.doesNotMatch(flat, /GitLab release page/i, `${where} still names the GitLab release page`);
  }
  const step = collapse(section(read("docs/install.md"), "## Download and check"));
  assert.ok(step.includes(RELEASES_URL), `docs/install.md Download and check must hold ${RELEASES_URL}`);
  assert.match(step, /macOS \(Apple silicon\) installer only/, "docs/install.md Download and check must say a release carries the macOS (Apple silicon) installer only");
});

test("TB-094 AC58: CLAUDE.md states the build-from-parts rule in Repository rules, and the coupling guard split (CI generic, /ship full)", () => {
  const claude = read("CLAUDE.md");
  const rules = collapse(section(claude, "## Repository rules"));
  for (const text of ["built from parts", "secret-fixtures.test.mjs"]) assert.ok(rules.includes(text), `CLAUDE.md ## Repository rules must contain: ${text}`);
  const flat = collapse(claude);
  for (const text of ["generic checks only", "/ship"]) assert.ok(flat.includes(text), `CLAUDE.md must contain: ${text}`);
  assert.ok(collapse(section(read("README.md"), "## Contributing")).includes("generic checks only"), "README.md ## Contributing must contain: generic checks only");
});

test("TB-094 AC60: no file names the old remote", () => {
  const name = ["gitlab", "old"].join("-");
  let files;
  try {
    files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, maxBuffer: 64 * 1024 * 1024 }).toString("utf8").split("\0").filter(Boolean);
  } catch (error) {
    assert.fail(`git ls-files failed (in a container, check the git safe.directory setting): ${error.message}`);
  }
  const hits = [];
  for (const file of files) {
    let buffer;
    try {
      buffer = readFileSync(join(root, file));
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "EISDIR") continue;
      throw error;
    }
    if (buffer.subarray(0, 8000).includes(0)) continue;
    buffer.toString("utf8").split("\n").forEach((line, index) => {
      if (line.includes(name)) hits.push(`${file}:${index + 1}`);
    });
  }
  assert.deepEqual(hits, [], "these files name the old remote");
});
