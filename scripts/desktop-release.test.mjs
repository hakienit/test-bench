import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bumpVersion, checkVersions, formatSums, parseSums, parseTag, releaseBody, run } from "./desktop-release.mjs";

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
