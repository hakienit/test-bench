import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bumpVersion, checkVersions, formatSums, parseSums, parseTag, preflight, releaseBody, run } from "./desktop-release.mjs";

const hex = (c) => c.repeat(64);
const changelog = "# Changelog\n\n## 0.1.0 (2026-11-06)\n\nThe desktop app.\n\n### Known issues\n\n- unsigned\n\n## 0.0.9\n\nOld.\n";

test("AC2: parseTag reads vX.Y.Z and vX.Y.Z-rc.N, nothing else", () => {
  assert.deepEqual(parseTag("v0.1.0"), { version: "0.1.0", label: "0.1.0", prerelease: false });
  assert.deepEqual(parseTag("v0.1.0-rc.2"), { version: "0.1.0", label: "0.1.0-rc.2", prerelease: true });
  for (const tag of ["0.1.0", "v0.1", "v0.1.0-beta.1", "v0.1.0-rc", "v0.1.0-rc.1x", "v0.1.0/../x", "", undefined]) {
    assert.throws(() => parseTag(tag), { message: `Not a release tag: ${tag} (expected vX.Y.Z or vX.Y.Z-rc.N).` });
  }
});

test("AC5: checkVersions passes on one version and lists every mismatch in one message", () => {
  const ok = { tag: "v0.1.0-rc.1", desktopVersion: "0.1.0", serverVersion: "0.1.0", changelog };
  assert.equal(checkVersions(ok), "0.1.0-rc.1");
  assert.equal(checkVersions({ ...ok, changelog: "## 0.1.0\n" }), "0.1.0-rc.1");
  assert.throws(() => checkVersions({ ...ok, tag: "v0.1.0", desktopVersion: "0.1.1", changelog: "## 0.1.0-draft\n## 0.1.00\n" }), {
    message: 'Release check failed for v0.1.0: apps/desktop/package.json has 0.1.1; CHANGELOG.md has no "## 0.1.0" heading.',
  });
  assert.throws(() => checkVersions({ ...ok, serverVersion: undefined }), /apps\/server\/src\/main\.ts has no VERSION/);
  assert.throws(() => checkVersions({ ...ok, serverVersion: "0.0.9" }), /apps\/server\/src\/main\.ts has 0\.0\.9\.$/);
});

test("AC6: SHA256SUMS lines are hash, two spaces, file name, LF, sorted by name", () => {
  const text = formatSums([{ sha256: hex("b"), name: "z.exe" }, { sha256: hex("a"), name: "a.deb" }]);
  assert.equal(text, `${hex("a")}  a.deb\n${hex("b")}  z.exe\n`);
  assert.deepEqual(parseSums(text), [{ sha256: hex("a"), name: "a.deb" }, { sha256: hex("b"), name: "z.exe" }]);
  assert.deepEqual(parseSums(""), []);
  for (const bad of [`${hex("a")}  a.deb`, `${hex("A")}  a.deb\n`, `${hex("a")} a.deb\n`, `${hex("a")}  dir/a.deb\n`,
    `${hex("a")}  a.deb\r\n`, `${hex("a")}  a.deb\n\n`, `${hex("a")}  a.deb\n${hex("b")}  a.deb\n`]) {
    assert.throws(() => parseSums(bad), /SHA256SUMS/, JSON.stringify(bad));
  }
});

test("AC29: releaseBody is the CHANGELOG section, then the not-verified notes; an rc says pre-release first", () => {
  const body = releaseBody({ changelog, version: "0.1.0", prerelease: false, notes: "- Linux upgrade step\n" });
  assert.equal(body, "The desktop app.\n\n### Known issues\n\n- unsigned\n\n### Not verified\n\n- Linux upgrade step\n");
  const rc = releaseBody({ changelog, version: "0.1.0", prerelease: true, notes: "All checklist steps passed." });
  assert.ok(rc.startsWith("Pre-release for testing.\n\nThe desktop app."), rc);
  assert.doesNotMatch(rc, /Old\./);
  assert.throws(() => releaseBody({ changelog, version: "0.2.0", prerelease: false, notes: "x" }), /no "## 0\.2\.0" heading/);
});

function repo({ version = "0.1.0" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tb-desktop-release-"));
  mkdirSync(join(root, "apps", "desktop"), { recursive: true });
  mkdirSync(join(root, "apps", "server", "src"), { recursive: true });
  writeFileSync(join(root, "apps", "desktop", "package.json"), JSON.stringify({ version }));
  writeFileSync(join(root, "apps", "server", "src", "main.ts"), `import x from "y";\nexport const VERSION = "${version}";\n`);
  writeFileSync(join(root, "CHANGELOG.md"), changelog);
  return root;
}

const noLog = () => {};

test("AC5: check prints the label when the versions match and names every mismatch otherwise", async () => {
  const root = repo({ version: "0.1.1" });
  try {
    const lines = [];
    await assert.rejects(run(["check", "--tag", "v0.1.0"], { root, log: noLog }), {
      message: "Release check failed for v0.1.0: apps/desktop/package.json has 0.1.1; apps/server/src/main.ts has 0.1.1.",
    });
    writeFileSync(join(root, "CHANGELOG.md"), "## 0.1.1\n");
    await run(["check", "--tag", "v0.1.1-rc.3"], { root, log: (l) => lines.push(l) });
    assert.deepEqual(lines, ["Release check passed: 0.1.1-rc.3"]);
    await assert.rejects(run(["check", "--tag", "release-1"], { root, log: noLog }), /Not a release tag: release-1/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const bumpFiles = {
  desktopJson: '{\n  "name": "@test-bench/desktop",\n  "version": "0.1.0",\n  "dependencies": { "x": "1.0.0" }\n}\n',
  mainTs: 'import x from "y";\nexport const VERSION = "0.1.0";\nconst other = 1;\n',
  changelog: "# Changelog\n\n## 0.1.0 (2026-01-01)\n\nOld.\n",
};

test("bumpVersion writes the version in the desktop package and the server constant, nothing else changes", () => {
  const out = bumpVersion({ tag: "v0.2.0", ...bumpFiles, date: "2026-11-06", subjects: ["feat: a"] });
  assert.equal(out.desktopJson, bumpFiles.desktopJson.replace('"version": "0.1.0"', '"version": "0.2.0"'));
  assert.equal(out.mainTs, bumpFiles.mainTs.replace('VERSION = "0.1.0"', 'VERSION = "0.2.0"'));
  assert.equal(out.changed, true);
});

test("bumpVersion: a new CHANGELOG section from the commit subjects goes on top, the rest is byte for byte", () => {
  const out = bumpVersion({ tag: "v0.2.0", ...bumpFiles, date: "2026-11-06", subjects: ["feat(ui): one", "fix: two"] });
  assert.equal(out.changelog, "# Changelog\n\n## 0.2.0 (2026-11-06)\n\n- feat(ui): one\n- fix: two\n\n## 0.1.0 (2026-01-01)\n\nOld.\n");
  assert.equal(bumpVersion({ tag: "v0.2.0", ...bumpFiles, date: "d", subjects: [] }).changelog.includes("- No changes recorded"), true);
});

test("bumpVersion: an Unreleased heading (any case) or X.Y.Z (unreleased) is renamed and dated, its text kept", () => {
  for (const heading of ["## Unreleased", "## unreleased", "## 0.2.0 (unreleased)"]) {
    const changelog = `# Changelog\n\n${heading}\n\nNew text.\n\n## 0.1.0\n\nOld.\n`;
    const out = bumpVersion({ tag: "v0.2.0-rc.1", ...bumpFiles, changelog, date: "2026-11-06", subjects: ["feat: ignored"] });
    assert.equal(out.changelog, "# Changelog\n\n## 0.2.0 (2026-11-06)\n\nNew text.\n\n## 0.1.0\n\nOld.\n");
  }
});

test("bumpVersion is a no-op when the three places already carry the version with a dated heading", () => {
  const first = bumpVersion({ tag: "v0.2.0", ...bumpFiles, date: "2026-11-06", subjects: ["feat: a"] });
  const again = bumpVersion({ tag: "v0.2.0-rc.3", desktopJson: first.desktopJson, mainTs: first.mainTs, changelog: first.changelog, date: "2026-12-01", subjects: ["feat: b"] });
  assert.deepEqual(again, { ...first, changed: false });
  assert.throws(() => bumpVersion({ tag: "v0.2.0", ...bumpFiles, mainTs: "no version here\n", date: "d", subjects: [] }), /no VERSION line/);
});

// preflight (the release workflow's first job). A fake git for the mode rules; a real temporary repository for the
// tag, ancestor and version rules.
const SHA = "a".repeat(40);
const files010 = {
  "apps/desktop/package.json": JSON.stringify({ version: "0.1.0" }),
  "apps/server/src/main.ts": 'export const VERSION = "0.1.0";\n',
  "CHANGELOG.md": changelog,
};
const fakeGit = (calls = []) => (args) => {
  calls.push(args.join(" "));
  if (args[0] === "rev-parse") return SHA;
  if (args[0] === "merge-base") return "";
  if (args[0] === "show") return files010[args[1].slice(SHA.length + 1)] ?? null;
  throw new Error(`unexpected git ${args.join(" ")}`);
};

test("TB-094 AC20: a tag that is not vX.Y.Z or vX.Y.Z-rc.N is refused before any git call", () => {
  for (const tag of ["v1.2", "v1.2.3-beta.1", "1.2.3"]) {
    const calls = [];
    assert.throws(() => preflight({ tag, event: "push", dryRunInput: "", git: fakeGit(calls), log: noLog }), {
      message: `Not a release tag: ${tag} (expected vX.Y.Z or vX.Y.Z-rc.N).`,
    });
    assert.deepEqual(calls, [], tag);
  }
});

test("TB-094: a push always publishes; workflow_dispatch is a dry run unless dry_run is exactly false; other events are refused", () => {
  const mode = (event, dryRunInput) => preflight({ tag: "v0.1.0-rc.8", event, dryRunInput, git: fakeGit(), log: noLog }).dryRun;
  assert.equal(mode("push", undefined), false);
  assert.equal(mode("push", ""), false);
  assert.equal(mode("push", "true"), false);
  assert.equal(mode("workflow_dispatch", "true"), true);
  assert.equal(mode("workflow_dispatch", ""), true);
  assert.equal(mode("workflow_dispatch", undefined), true);
  assert.equal(mode("workflow_dispatch", "FALSE"), true);
  assert.equal(mode("workflow_dispatch", "false"), false);
  assert.deepEqual(preflight({ tag: "v0.1.0-rc.8", event: "push", git: fakeGit(), log: noLog }), { tag: "v0.1.0-rc.8", label: "0.1.0-rc.8", sha: SHA, dryRun: false });
  for (const event of ["pull_request", "schedule", undefined]) {
    const calls = [];
    assert.throws(() => preflight({ tag: "v0.1.0", event, dryRunInput: "true", git: fakeGit(calls), log: noLog }), { message: `Not a release event: ${event}.` });
    assert.deepEqual(calls, []);
  }
});

// The test runs as root in the CI container with no git identity, and on developer machines with any global config.
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const id = ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];
const git = (root, ...args) => execFileSync("git", [...id, ...args], { cwd: root, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

// main: c1 (0.1.0, tag v0.1.0, annotated), origin/main = c1; side: c2 off c1 (tag v0.1.0-rc.9).
function releaseRepo() {
  const root = repo({ version: "0.1.0" });
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "chore: one");
  git(root, "tag", "-a", "v0.1.0", "-m", "v0.1.0");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(root, "checkout", "-q", "-b", "side");
  writeFileSync(join(root, "side.txt"), "side\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "chore: side");
  git(root, "tag", "v0.1.0-rc.9");
  git(root, "checkout", "-q", "main");
  return { root, main: git(root, "rev-parse", "HEAD"), side: git(root, "rev-parse", "side") };
}

const preflightRun = (root, tag, env) => {
  const lines = [];
  return run(["preflight", "--tag", tag], { root, env, log: (l) => lines.push(l) }).then(() => lines);
};

test("TB-094 AC21: a tag whose commit is not on origin/main is refused before any build", async () => {
  const { root, side } = releaseRepo();
  try {
    await assert.rejects(preflightRun(root, "v0.1.0-rc.9", { GITHUB_EVENT_NAME: "push" }), {
      message: `Tag v0.1.0-rc.9 is not on main: ${side.slice(0, 7)} is not an ancestor of origin/main. Nothing was built.`,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("TB-094 AC22: versions at the tag's commit that differ from the tag are all listed in one message", async () => {
  const { root } = releaseRepo();
  try {
    git(root, "tag", "v0.2.0");
    await assert.rejects(preflightRun(root, "v0.2.0", { GITHUB_EVENT_NAME: "push" }), {
      message: 'Release check failed for v0.2.0: apps/desktop/package.json has 0.1.0; apps/server/src/main.ts has 0.1.0; CHANGELOG.md has no "## 0.2.0" heading.',
    });
    // The versions are read at the tag, not from the working folder.
    writeFileSync(join(root, "apps", "desktop", "package.json"), JSON.stringify({ version: "0.2.0" }));
    await assert.rejects(preflightRun(root, "v0.2.0", { GITHUB_EVENT_NAME: "push" }), /apps\/desktop\/package\.json has 0\.1\.0/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("TB-094: a dry run of a tag not made yet builds origin/main; a real run of it is refused", async () => {
  const { root, main } = releaseRepo();
  try {
    const lines = await preflightRun(root, "v0.1.0-rc.8", { GITHUB_EVENT_NAME: "workflow_dispatch", DRY_RUN: "true" });
    assert.deepEqual(lines, [
      `dry run: tag v0.1.0-rc.8 does not exist yet; building origin/main ${main.slice(0, 7)} as 0.1.0-rc.8`,
      `Release check passed: 0.1.0-rc.8 at ${main} (dry run)`,
    ]);
    await assert.rejects(preflightRun(root, "v0.1.0-rc.8", { GITHUB_EVENT_NAME: "workflow_dispatch", DRY_RUN: "false" }), { message: "Tag v0.1.0-rc.8 does not exist." });
    await assert.rejects(preflightRun(root, "v0.1.0-rc.8", { GITHUB_EVENT_NAME: "push" }), { message: "Tag v0.1.0-rc.8 does not exist." });
    git(root, "update-ref", "-d", "refs/remotes/origin/main");
    await assert.rejects(preflightRun(root, "v0.1.0", { GITHUB_EVENT_NAME: "push" }), { message: "origin/main is missing; the checkout needs fetch-depth 0." });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("TB-094: preflight writes tag, label, sha and dry_run to GITHUB_OUTPUT only when every check passed", async () => {
  const { root, main } = releaseRepo();
  const out = join(root, "github-output");
  try {
    writeFileSync(out, "");
    const lines = await preflightRun(root, "v0.1.0", { GITHUB_EVENT_NAME: "push", GITHUB_OUTPUT: out });
    assert.equal(readFileSync(out, "utf8"), `tag=v0.1.0\nlabel=0.1.0\nsha=${main}\ndry_run=false\n`);
    assert.deepEqual(lines, [`Release check passed: 0.1.0 at ${main} (publish)`]);
    writeFileSync(out, "");
    await preflightRun(root, "v0.1.0", { GITHUB_EVENT_NAME: "workflow_dispatch", DRY_RUN: "true", GITHUB_OUTPUT: out });
    assert.equal(readFileSync(out, "utf8"), `tag=v0.1.0\nlabel=0.1.0\nsha=${main}\ndry_run=true\n`);
    writeFileSync(out, "");
    await assert.rejects(preflightRun(root, "v0.1.0-rc.9", { GITHUB_EVENT_NAME: "push", GITHUB_OUTPUT: out }), /is not on main/);
    await assert.rejects(preflightRun(root, "v1.2", { GITHUB_EVENT_NAME: "push", GITHUB_OUTPUT: out }), /Not a release tag/);
    assert.equal(readFileSync(out, "utf8"), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
