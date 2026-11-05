import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  checkVersions, formatSums, gitlabFromRemote, mergeSums, parseSums, parseTag, preflight, releaseBody, run,
} from "./desktop-release.mjs";

const hex = (c) => c.repeat(64);
const sha = (text) => createHash("sha256").update(text).digest("hex");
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

test("AC3: preflight refuses a dirty tree, a missing tag and a HEAD that is not the tag", () => {
  const head = "a".repeat(40);
  assert.doesNotThrow(() => preflight({ porcelain: "", head, tagCommit: head, tag: "v0.1.0" }));
  for (const porcelain of [" M README.md\n", "?? notes.txt\n"]) {
    assert.throws(() => preflight({ porcelain, head, tagCommit: head, tag: "v0.1.0" }), {
      message: "Uncommitted changes in the working tree; commit or remove them before a release build.",
    });
  }
  assert.throws(() => preflight({ porcelain: "", head, tagCommit: null, tag: "v0.1.0" }), {
    message: "Tag v0.1.0 does not exist here; fetch tags first.",
  });
  assert.throws(() => preflight({ porcelain: "", head, tagCommit: "b".repeat(40), tag: "v0.1.0" }), {
    message: "HEAD is aaaaaaa, not the commit of v0.1.0 (bbbbbbb); check out the tag first.",
  });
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

test("AC7: mergeSums keeps the existing text byte for byte and appends, never a second line for a name", () => {
  const existing = formatSums([{ sha256: hex("1"), name: "test-bench-0.1.0-linux-x64.deb" }, { sha256: hex("2"), name: "test-bench-0.1.0-windows-x64-setup.exe" }]);
  const merged = mergeSums(existing, [{ sha256: hex("3"), name: "test-bench-0.1.0-macos-arm64.dmg" }]);
  assert.ok(merged.startsWith(existing));
  assert.equal(merged.slice(existing.length), `${hex("3")}  test-bench-0.1.0-macos-arm64.dmg\n`);
  assert.throws(() => mergeSums(existing, [{ sha256: hex("4"), name: "test-bench-0.1.0-linux-x64.deb" }]), /already lists test-bench-0\.1\.0-linux-x64\.deb/);
  assert.throws(() => mergeSums("garbage\n", [{ sha256: hex("3"), name: "a.dmg" }]), /malformed/);
});

test("gitlabFromRemote: https and ssh remotes give the https API and the encoded path; http is refused", () => {
  const expected = { api: "https://gitlab.example.test/api/v4", project: "group%2Fsub%2Fproject" };
  for (const url of [
    "git@gitlab.example.test:group/sub/project.git", "ssh://git@gitlab.example.test:2222/group/sub/project.git",
    "https://gitlab.example.test/group/sub/project.git", "https://user:secret@gitlab.example.test/group/sub/project",
  ]) assert.deepEqual(gitlabFromRemote(url), expected, url);
  assert.deepEqual(gitlabFromRemote("https://gitlab.example.test:8443/g/p.git"), { api: "https://gitlab.example.test:8443/api/v4", project: "g%2Fp" });
  assert.throws(() => gitlabFromRemote("http://gitlab.example.test/g/p.git"), /http/);
  assert.throws(() => gitlabFromRemote("file:///srv/repo.git"));
  assert.throws(() => gitlabFromRemote("/srv/repo"));
});

test("AC29: releaseBody is the CHANGELOG section, then the not-verified notes; an rc says pre-release first", () => {
  const body = releaseBody({ changelog, version: "0.1.0", prerelease: false, notes: "- Linux upgrade step\n" });
  assert.equal(body, "The desktop app.\n\n### Known issues\n\n- unsigned\n\n### Not verified\n\n- Linux upgrade step\n");
  const rc = releaseBody({ changelog, version: "0.1.0", prerelease: true, notes: "All checklist steps passed." });
  assert.ok(rc.startsWith("Pre-release for testing.\n\nThe desktop app."), rc);
  assert.doesNotMatch(rc, /Old\./);
  assert.throws(() => releaseBody({ changelog, version: "0.2.0", prerelease: false, notes: "x" }), /no "## 0\.2\.0" heading/);
});

// A fake GitLab: generic package files in a map (duplicates denied, as the project is set), releases in a set,
// every request recorded.
function fakeGitlab({ files = {}, releases = [] } = {}) {
  const store = new Map(Object.entries(files).map(([k, v]) => [k, Buffer.from(v)]));
  const calls = [];
  const fetch = async (url, { method, headers, body }) => {
    calls.push({ url, method, headers, body });
    const file = /\/packages\/generic\/test-bench-desktop\/([^/]+)\/([^/]+)$/.exec(url);
    const reply = (status, json) => new Response(json === undefined ? null : JSON.stringify(json), { status });
    if (file && method === "GET") {
      const bytes = store.get(`${decodeURIComponent(file[1])}/${decodeURIComponent(file[2])}`);
      return bytes ? new Response(bytes, { status: 200 }) : reply(404, { message: "404 Not Found" });
    }
    if (file && method === "PUT") {
      if (store.has(`${decodeURIComponent(file[1])}/${decodeURIComponent(file[2])}`)) return reply(403, { message: "Duplicate package is not allowed" });
      store.set(`${decodeURIComponent(file[1])}/${decodeURIComponent(file[2])}`, Buffer.from(body));
      return reply(201, { message: "201 Created" });
    }
    const one = /\/releases\/([^/]+)$/.exec(url);
    if (one && method === "GET") return releases.includes(decodeURIComponent(one[1])) ? reply(200, {}) : reply(404, { message: "404 Not Found" });
    if (url.endsWith("/releases") && method === "POST") return reply(201, { _links: { self: "https://gitlab.example.test/r" } });
    return reply(500, { message: "unexpected" });
  };
  return { fetch, calls, store };
}

function repo({ version = "0.1.0" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tb-desktop-release-"));
  mkdirSync(join(root, "apps", "desktop", "dist", "app"), { recursive: true });
  mkdirSync(join(root, "apps", "server", "src"), { recursive: true });
  writeFileSync(join(root, "apps", "desktop", "package.json"), JSON.stringify({ version }));
  writeFileSync(join(root, "apps", "server", "src", "main.ts"), `import x from "y";\nexport const VERSION = "${version}";\n`);
  writeFileSync(join(root, "CHANGELOG.md"), changelog);
  return root;
}

const ci = {
  CI_JOB_TOKEN: "job-token-value", CI_API_V4_URL: "https://gitlab.example.test/api/v4", CI_PROJECT_ID: "42", CI_COMMIT_TAG: "v0.1.0",
  CI_COMMIT_REF_PROTECTED: "true",
};
const names = {
  deb: "test-bench-0.1.0-linux-x64.deb", exe: "test-bench-0.1.0-windows-x64-setup.exe", dmg: "test-bench-0.1.0-macos-arm64.dmg",
};
const noLog = () => {};

test("AC1, AC6: upload sends the .deb, the .exe, then a two-line SHA256SUMS.ci with the job token, and no release", async () => {
  const root = repo();
  try {
    const out = join(root, "apps", "desktop", "dist", "app");
    writeFileSync(join(out, names.deb), "deb bytes");
    writeFileSync(join(out, names.exe), "exe bytes");
    const gitlab = fakeGitlab();
    await run(["upload", "--tag", "v0.1.0", "--dir", "apps/desktop/dist/app"], { env: ci, fetch: gitlab.fetch, root, log: noLog });
    const puts = gitlab.calls.filter((c) => c.method === "PUT");
    assert.deepEqual(puts.map((c) => c.url.split("/").at(-1)), [names.deb, names.exe, "SHA256SUMS.ci"]);
    for (const call of gitlab.calls) {
      assert.ok(call.url.startsWith("https://gitlab.example.test/api/v4/projects/42/packages/generic/test-bench-desktop/0.1.0/"), call.url);
      assert.deepEqual(call.headers, { "JOB-TOKEN": "job-token-value" });
    }
    assert.equal(gitlab.calls.some((c) => c.method === "POST"), false);
    assert.equal(gitlab.store.get("0.1.0/SHA256SUMS.ci").toString(), `${sha("deb bytes")}  ${names.deb}\n${sha("exe bytes")}  ${names.exe}\n`);
    assert.equal(gitlab.store.has("0.1.0/SHA256SUMS"), false);

    // A second run never replaces the published SHA256SUMS.ci.
    await assert.rejects(run(["upload", "--tag", "v0.1.0", "--dir", "apps/desktop/dist/app"], { env: ci, fetch: gitlab.fetch, root, log: noLog }), {
      message: "SHA256SUMS.ci already published for 0.1.0; tag a new rc instead.",
    });
    assert.equal(gitlab.calls.filter((c) => c.method === "PUT").length, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("AC2: upload refuses outside CI, for a tag that is not the pipeline tag and for a tag that is not protected", async () => {
  const gitlab = fakeGitlab();
  const go = (env) => run(["upload", "--tag", "v0.1.0", "--dir", "x"], { env, fetch: gitlab.fetch, root: tmpdir(), log: noLog });
  await assert.rejects(go({ ...ci, CI_JOB_TOKEN: undefined }), /only in GitLab CI/);
  await assert.rejects(go({ ...ci, CI_COMMIT_TAG: "v0.1.1" }), /not the tag of this pipeline/);
  await assert.rejects(go({ ...ci, CI_COMMIT_TAG: undefined }), /not the tag of this pipeline/);
  for (const value of ["false", undefined, "1"]) {
    await assert.rejects(go({ ...ci, CI_COMMIT_REF_PROTECTED: value }), { message: "Tag v0.1.0 is not protected; protect v* tags first." });
  }
  assert.equal(gitlab.calls.length, 0);
});

const cleanGit = (args) => ({
  "status --porcelain --untracked-files=all": "",
  "rev-parse HEAD": "c".repeat(40),
  "rev-parse --verify --quiet refs/tags/v0.1.0^{commit}": "c".repeat(40),
  "remote get-url origin": "git@gitlab.example.test:group/test-bench.git",
})[args.join(" ")] ?? null;

test("AC3, AC7: mac builds the dmg, uploads it and a SHA256SUMS that keeps the CI lines byte for byte", async () => {
  const root = repo();
  try {
    const ciSums = `${hex("1")}  ${names.deb}\n${hex("2")}  ${names.exe}\n`;
    const gitlab = fakeGitlab({ files: { "0.1.0/SHA256SUMS.ci": ciSums } });
    const builds = [];
    const build = async (args) => {
      builds.push(args);
      writeFileSync(join(root, "apps", "desktop", "dist", "app", names.dmg), "dmg bytes");
    };
    const env = { GITLAB_TOKEN: "glpat-secret-value" };
    await run(["mac", "--tag", "v0.1.0"], { env, fetch: gitlab.fetch, git: cleanGit, build, root, platform: "darwin-arm64", log: noLog });
    assert.deepEqual(builds, [[
      "--installer", "--target", "darwin-arm64", "--label", "0.1.0",
      "--release-source", "https://gitlab.example.test/api/v4/projects/group%2Ftest-bench",
    ]]);
    assert.equal(gitlab.store.get("0.1.0/SHA256SUMS").toString(), `${ciSums}${sha("dmg bytes")}  ${names.dmg}\n`);
    assert.equal(gitlab.store.get("0.1.0/SHA256SUMS.ci").toString(), ciSums);
    assert.deepEqual(gitlab.calls.filter((c) => c.method === "PUT").map((c) => c.url.split("/").at(-1)), [names.dmg, "SHA256SUMS"]);
    for (const call of gitlab.calls) {
      assert.ok(call.url.startsWith("https://gitlab.example.test/api/v4/projects/group%2Ftest-bench/"), call.url);
      assert.deepEqual(call.headers, { "PRIVATE-TOKEN": "glpat-secret-value" });
    }
    // Once SHA256SUMS is there, a second run refuses before building.
    await assert.rejects(run(["mac", "--tag", "v0.1.0"], { env, fetch: gitlab.fetch, git: cleanGit, build, root, platform: "darwin-arm64", log: noLog }), {
      message: "SHA256SUMS already published for 0.1.0; tag a new rc instead.",
    });
    assert.equal(builds.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("AC3: mac builds and uploads nothing on a dirty tree, another HEAD, before the CI upload, or off a Mac", async () => {
  const root = repo();
  try {
    const env = { GITLAB_TOKEN: "glpat-secret-value" };
    let built = 0;
    const build = async () => { built += 1; };
    const go = (git, gitlab, platform = "darwin-arm64") => run(["mac", "--tag", "v0.1.0"], { env, fetch: gitlab.fetch, git, build, root, platform, log: noLog });
    const dirty = (args) => (args[0] === "status" ? "?? stray.txt\n" : cleanGit(args));
    const moved = (args) => (args.join(" ") === "rev-parse HEAD" ? "d".repeat(40) : cleanGit(args));
    const empty = fakeGitlab();
    await assert.rejects(go(dirty, empty), /^Error: Uncommitted changes/);
    await assert.rejects(go(moved, empty), { message: "HEAD is ddddddd, not the commit of v0.1.0 (ccccccc); check out the tag first." });
    await assert.rejects(go(cleanGit, empty, "win32-x64"), /only on an Apple silicon Mac/);
    assert.equal(empty.calls.length, 0);
    await assert.rejects(go(cleanGit, empty), { message: "The CI upload for 0.1.0 is not finished; wait for desktop-upload." });
    assert.equal(built, 0);
    assert.equal(empty.calls.filter((c) => c.method !== "GET").length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("every package file is written once: upload, mac and release succeed with generic duplicates denied", async () => {
  const root = repo();
  try {
    const out = join(root, "apps", "desktop", "dist", "app");
    writeFileSync(join(out, names.deb), "deb bytes");
    writeFileSync(join(out, names.exe), "exe bytes");
    writeFileSync(join(root, "notes.md"), "All checklist steps passed.\n");
    const gitlab = fakeGitlab();
    const env = { GITLAB_TOKEN: "glpat-secret-value" };
    await run(["upload", "--tag", "v0.1.0", "--dir", "apps/desktop/dist/app"], { env: ci, fetch: gitlab.fetch, root, log: noLog });
    const build = async () => writeFileSync(join(out, names.dmg), "dmg bytes");
    await run(["mac", "--tag", "v0.1.0"], { env, fetch: gitlab.fetch, git: cleanGit, build, root, platform: "darwin-arm64", log: noLog });
    await run(["release", "--tag", "v0.1.0", "--notes", "notes.md"], { env, fetch: gitlab.fetch, git: cleanGit, root, log: noLog });
    const puts = gitlab.calls.filter((c) => c.method === "PUT").map((c) => c.url.split("/").at(-1));
    assert.deepEqual(puts, [names.deb, names.exe, "SHA256SUMS.ci", names.dmg, "SHA256SUMS"]);
    assert.equal(new Set(puts).size, puts.length);
    assert.equal(gitlab.calls.filter((c) => c.method === "POST").length, 1);
    // A SHA256SUMS written by someone else before the Mac step: mac refuses, nothing is replaced.
    const early = fakeGitlab({ files: { "0.1.0/SHA256SUMS.ci": formatSums([{ sha256: sha("deb bytes"), name: names.deb }]), "0.1.0/SHA256SUMS": "x" } });
    await assert.rejects(run(["mac", "--tag", "v0.1.0"], { env, fetch: early.fetch, git: cleanGit, build, root, platform: "darwin-arm64", log: noLog }), /SHA256SUMS already published/);
    assert.equal(early.calls.filter((c) => c.method === "PUT").length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("GITLAB_TOKEN leaves process.env before git or the desktop build starts; requests still carry it", async () => {
  const root = repo();
  const saved = process.env.GITLAB_TOKEN;
  try {
    const token = "glpat-child-must-not-see";
    process.env.GITLAB_TOKEN = token;
    const seen = [];
    const git = (args) => { seen.push(process.env.GITLAB_TOKEN); return cleanGit(args); };
    const build = async () => {
      seen.push(process.env.GITLAB_TOKEN);
      writeFileSync(join(root, "apps", "desktop", "dist", "app", names.dmg), "dmg bytes");
    };
    const gitlab = fakeGitlab({ files: { "0.1.0/SHA256SUMS.ci": `${hex("1")}  ${names.deb}\n${hex("2")}  ${names.exe}\n` } });
    await run(["mac", "--tag", "v0.1.0"], { fetch: gitlab.fetch, git, build, root, platform: "darwin-arm64", log: noLog });
    assert.ok(seen.length > 1);
    assert.deepEqual(new Set(seen), new Set([undefined]));
    assert.equal("GITLAB_TOKEN" in process.env, false);
    for (const call of gitlab.calls) assert.equal(call.headers["PRIVATE-TOKEN"], token);
  } finally {
    if (saved === undefined) delete process.env.GITLAB_TOKEN;
    else process.env.GITLAB_TOKEN = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test("release refuses a dirty tree, another HEAD and a missing tag before any request", async () => {
  const root = repo();
  try {
    writeFileSync(join(root, "notes.md"), "ok\n");
    const gitlab = fakeGitlab({ files: published() });
    const go = (git) => run(["release", "--tag", "v0.1.0", "--notes", "notes.md"], { env: { GITLAB_TOKEN: "glpat-secret-value" }, fetch: gitlab.fetch, git, root, log: noLog });
    await assert.rejects(go((args) => (args[0] === "status" ? " M CHANGELOG.md\n" : cleanGit(args))), /^Error: Uncommitted changes/);
    await assert.rejects(go((args) => (args.join(" ") === "rev-parse HEAD" ? "d".repeat(40) : cleanGit(args))), /HEAD is ddddddd, not the commit of v0\.1\.0/);
    await assert.rejects(go((args) => (args[1] === "--verify" ? null : cleanGit(args))), { message: "Tag v0.1.0 does not exist here; fetch tags first." });
    assert.equal(gitlab.calls.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function published() {
  const files = { [names.deb]: "deb bytes", [names.exe]: "exe bytes", [names.dmg]: "dmg bytes" };
  const sums = formatSums(Object.entries(files).map(([name, body]) => ({ sha256: sha(body), name })));
  return Object.fromEntries([...Object.entries(files), ["SHA256SUMS", sums]].map(([name, body]) => [`0.1.0/${name}`, body]));
}

test("AC1, AC29: release checks every file and posts the release with the four links, the CHANGELOG and the notes", async () => {
  const root = repo();
  try {
    writeFileSync(join(root, "notes.md"), "- Upgrade from the previous release: skipped for 0.1.0\n");
    const gitlab = fakeGitlab({ files: published() });
    await run(["release", "--tag", "v0.1.0", "--notes", "notes.md"], { env: { GITLAB_TOKEN: "glpat-secret-value" }, fetch: gitlab.fetch, git: cleanGit, root, log: noLog });
    const posts = gitlab.calls.filter((c) => c.method === "POST");
    assert.equal(posts.length, 1);
    assert.equal(posts[0].url, "https://gitlab.example.test/api/v4/projects/group%2Ftest-bench/releases");
    const body = JSON.parse(posts[0].body);
    assert.equal(body.tag_name, "v0.1.0");
    assert.equal(body.name, "Test Bench 0.1.0");
    assert.match(body.description, /^The desktop app\.[\s\S]*### Not verified\n\n- Upgrade from the previous release: skipped for 0\.1\.0\n$/);
    const file = (name) => `https://gitlab.example.test/api/v4/projects/group%2Ftest-bench/packages/generic/test-bench-desktop/0.1.0/${name}`;
    assert.deepEqual(body.assets.links, [
      { name: names.dmg, url: file(names.dmg), direct_asset_path: `/${names.dmg}`, link_type: "package" },
      { name: names.exe, url: file(names.exe), direct_asset_path: `/${names.exe}`, link_type: "package" },
      { name: names.deb, url: file(names.deb), direct_asset_path: `/${names.deb}`, link_type: "package" },
      { name: "SHA256SUMS", url: file("SHA256SUMS"), direct_asset_path: "/SHA256SUMS", link_type: "other" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("AC8: release refuses a file changed by one byte, an existing release, a missing line and no notes", async () => {
  const root = repo();
  try {
    writeFileSync(join(root, "notes.md"), "All checklist steps passed.\n");
    writeFileSync(join(root, "empty.md"), "\n");
    const env = { GITLAB_TOKEN: "glpat-secret-value" };
    const go = (gitlab, notes = "notes.md", tag = "v0.1.0") => run(["release", "--tag", tag, ...(notes ? ["--notes", notes] : [])], { env, fetch: gitlab.fetch, git: cleanGit, root, log: noLog });
    const changed = fakeGitlab({ files: { ...published(), [`0.1.0/${names.exe}`]: "exe bytez" } });
    await assert.rejects(go(changed), { message: `${names.exe}: SHA-256 does not match SHA256SUMS; not released.` });
    const exists = fakeGitlab({ files: published(), releases: ["v0.1.0"] });
    await assert.rejects(go(exists), { message: "A release for v0.1.0 already exists." });
    const two = published();
    two["0.1.0/SHA256SUMS"] = formatSums([{ sha256: sha("deb bytes"), name: names.deb }, { sha256: sha("exe bytes"), name: names.exe }]);
    const missing = fakeGitlab({ files: two });
    await assert.rejects(go(missing), /must list exactly/);
    const none = fakeGitlab({ files: published() });
    await assert.rejects(go(none, null), /needs --notes/);
    await assert.rejects(go(none, "empty.md"), /is empty/);
    for (const gitlab of [changed, exists, missing, none]) assert.equal(gitlab.calls.some((c) => c.method !== "GET"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the token never appears in a URL, an error message or a log line", async () => {
  const root = repo();
  try {
    const token = "glpat-very-secret-token";
    writeFileSync(join(root, "notes.md"), "ok\n");
    const lines = [];
    const fetch = async (url) => {
      assert.ok(!url.includes(token));
      return new Response(JSON.stringify({ message: `403 Forbidden for ${token}` }), { status: 403 });
    };
    const error = await run(["release", "--tag", "v0.1.0", "--notes", "notes.md"], {
      env: { GITLAB_TOKEN: token }, fetch, git: cleanGit, root, log: (l) => lines.push(l),
    }).catch((e) => e);
    assert.ok(error instanceof Error);
    assert.match(error.message, /^GET \/projects\/group%2Ftest-bench\/releases\/v0\.1\.0 failed with HTTP 403/);
    assert.ok(!error.message.includes(token), error.message);
    assert.ok(!lines.join("\n").includes(token));
    // No token, or an http API from CI: nothing is sent.
    let sent = 0;
    const counting = async () => { sent += 1; return new Response(null, { status: 404 }); };
    await assert.rejects(run(["release", "--tag", "v0.1.0", "--notes", "notes.md"], { env: {}, fetch: counting, git: cleanGit, root, log: noLog }), /set GITLAB_TOKEN/);
    await assert.rejects(run(["release", "--tag", "v0.1.0", "--notes", "notes.md"], {
      env: { GITLAB_TOKEN: token, CI_API_V4_URL: "http://gitlab.example.test/api/v4", CI_PROJECT_ID: "42" }, fetch: counting, git: cleanGit, root, log: noLog,
    }), /not https/);
    assert.equal(sent, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Wraps a fake GitLab: requests that `on` picks answer 302 to `to(url)`; the storage address serves the original file.
const STORAGE = "https://storage.example.test/signed?u=";
function redirector(inner, { on, to = (url) => `${STORAGE}${encodeURIComponent(url)}` }) {
  const seen = [];
  const fetch = async (url, init) => {
    seen.push({ url, ...init });
    if (url.startsWith(STORAGE)) return inner.fetch(decodeURIComponent(url.slice(STORAGE.length)), { method: "GET" });
    if (on(url, init)) return new Response(null, { status: 302, headers: { location: to(url) } });
    return inner.fetch(url, init);
  };
  return { fetch, seen, storage: () => seen.filter((c) => !c.url.startsWith("https://gitlab.example.test/")) };
}

test("a download redirect goes to https storage with no token; http, PUT and POST redirects are refused", async () => {
  const root = repo();
  try {
    const token = "glpat-secret-value";
    writeFileSync(join(root, "notes.md"), "ok\n");
    const env = { GITLAB_TOKEN: token };
    const go = (fetch) => run(["release", "--tag", "v0.1.0", "--notes", "notes.md"], { env, fetch, git: cleanGit, root, log: noLog });
    const download = (url, { method }) => method === "GET" && url.includes("/packages/generic/");

    // 302 to another host: the second request carries no header at all, and the release still completes.
    const inner = fakeGitlab({ files: published() });
    const ok = redirector(inner, { on: download });
    await go(ok.fetch);
    assert.equal(ok.storage().length, 4); // SHA256SUMS and the three installers
    for (const call of ok.storage()) {
      assert.equal(call.headers, undefined);
      assert.ok(!call.url.includes(token));
    }
    for (const call of ok.seen.filter((c) => !ok.storage().includes(c))) {
      assert.equal(call.redirect, "manual");
      assert.equal(call.headers["PRIVATE-TOKEN"], token);
    }
    assert.equal(inner.calls.filter((c) => c.method === "POST").length, 1);

    // An http (or missing) Location is refused before any second request.
    for (const to of [() => "http://storage.example.test/object", () => "http://gitlab.example.test/object", () => ""]) {
      const bad = redirector(fakeGitlab({ files: published() }), { on: download, to });
      await assert.rejects(go(bad.fetch), (error) => /redirected to a missing or non-https address/.test(error.message) && !error.message.includes(token));
      assert.equal(bad.storage().length, 0);
    }

    // A POST is never re-sent after a redirect.
    const post = redirector(fakeGitlab({ files: published() }), { on: (url, { method }) => method === "POST" });
    await assert.rejects(go(post.fetch), /refusing to follow a redirect for POST/);
    assert.equal(post.storage().length, 0);

    // Nor is an upload.
    const out = join(root, "apps", "desktop", "dist", "app");
    writeFileSync(join(out, names.deb), "deb bytes");
    writeFileSync(join(out, names.exe), "exe bytes");
    const put = redirector(fakeGitlab(), { on: (url, { method }) => method === "PUT" });
    await assert.rejects(run(["upload", "--tag", "v0.1.0", "--dir", "apps/desktop/dist/app"], { env: ci, fetch: put.fetch, root, log: noLog }), /refusing to follow a redirect for PUT/);
    assert.equal(put.seen.filter((c) => c.method === "PUT").length, 1);
    assert.equal(put.storage().length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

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
