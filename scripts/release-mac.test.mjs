import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyKey, checkExplicit, checkPlatform, cleanEnv, downloadLinks, exec as realExec, nextVersion, parseRelease, releaseSubjects, run, steps, tailLines, waitForPipeline,
} from "./release-mac.mjs";
import { parseSums } from "./desktop-release.mjs";

const TOKEN = "glpat-SECRET-0123456789";
const API = "https://git.example.test/api/v4/projects/group%2Ftest-bench";
const RCS = ["v0.1.0-rc.1", "v0.1.0-rc.2", "v0.1.0-rc.7", "v0.1.0-rc.3"];

test("parseRelease: the version is optional; flags combine as documented; bad input is refused", () => {
  const base = { version: undefined, tag: undefined, local: false, rc: false, minor: false, major: false, yes: false, notes: undefined };
  assert.deepEqual(parseRelease([]), base);
  assert.deepEqual(parseRelease(["0.1.0-rc.2"]), { ...base, version: "0.1.0-rc.2", tag: "v0.1.0-rc.2" });
  assert.deepEqual(parseRelease(["--local", "1.2.3"]), { ...base, version: "1.2.3", tag: "v1.2.3", local: true });
  assert.deepEqual(parseRelease(["--local"]), { ...base, local: true });
  assert.deepEqual(parseRelease(["--rc", "--minor", "--yes", "--notes", "n.md"]), { ...base, rc: true, minor: true, yes: true, notes: "n.md" });
  const bad = [["1.2.3", "1.2.4"], ["v1.2.3"], ["1.2"], ["1.2.3-beta.1"], ["1.2.3-rc"], ["1.2.3/../x"], ["--remote"], ["1.2.3", "--rc"], ["--minor", "--major"], ["--local", "--rc"], ["--local", "--minor"], ["--local", "--major"]];
  for (const args of bad) assert.throws(() => parseRelease(args), Error, JSON.stringify(args));
});

test("nextVersion: finalize or bump the patch, --rc counts up, --minor and --major restart the line", () => {
  const mainVersion = "0.1.0";
  // Today's repository: rc.1..rc.7, no final.
  assert.equal(nextVersion({ tags: RCS, mainVersion }), "0.1.0");
  assert.equal(nextVersion({ tags: RCS, mainVersion, rc: true }), "0.1.0-rc.8");
  const released = [...RCS, "v0.1.0"];
  assert.equal(nextVersion({ tags: released, mainVersion }), "0.1.1");
  assert.equal(nextVersion({ tags: released, mainVersion, rc: true }), "0.1.1-rc.1");
  assert.equal(nextVersion({ tags: [...released, "v0.1.1-rc.1", "v0.1.1-rc.2"], mainVersion }), "0.1.1");
  assert.equal(nextVersion({ tags: [...released, "v0.1.1-rc.2"], mainVersion, rc: true }), "0.1.1-rc.3");
  assert.equal(nextVersion({ tags: released, mainVersion, minor: true }), "0.2.0");
  assert.equal(nextVersion({ tags: released, mainVersion, major: true }), "1.0.0");
  assert.equal(nextVersion({ tags: released, mainVersion, minor: true, rc: true }), "0.2.0-rc.1");
  assert.equal(nextVersion({ tags: RCS, mainVersion, major: true, rc: true }), "1.0.0-rc.1");
  // No tag: the version on main; --minor and --major start from it too.
  assert.equal(nextVersion({ tags: [], mainVersion: "0.3.4" }), "0.3.4");
  assert.equal(nextVersion({ tags: [], mainVersion: "0.3.4", rc: true }), "0.3.4-rc.1");
  assert.equal(nextVersion({ tags: [], mainVersion: "0.3.4", minor: true }), "0.4.0");
  assert.throws(() => nextVersion({ tags: [], mainVersion: undefined }), /No release tag yet/);
  // The newest line wins, other tags are ignored, rc.10 is above rc.9.
  assert.equal(nextVersion({ tags: ["v0.9.0", "v0.10.0-rc.9", "v0.10.0-rc.10", "x1", "v1"], mainVersion, rc: true }), "0.10.0-rc.11");
});

test("checkExplicit: higher than every final tag; an rc may sit on its own unreleased line", () => {
  const tags = ["v0.1.0-rc.1", "v0.1.0", "v0.2.0-rc.1"];
  checkExplicit({ version: "0.2.0", tags });
  checkExplicit({ version: "0.2.0-rc.2", tags });
  checkExplicit({ version: "0.1.0-rc.1", tags: ["v0.1.0-rc.1"] });
  for (const version of ["0.1.0", "0.0.9", "0.1.0-rc.9"]) assert.throws(() => checkExplicit({ version, tags }), /not higher than the released v0\.1\.0/);
});

test("releaseSubjects keeps Conventional Commit subjects and drops release commits and other lines", () => {
  assert.deepEqual(releaseSubjects("feat(ui): a\nchore(release): 0.1.0\nMerge branch 'x'\nfix!: b\n\nwip stuff\n"), ["feat(ui): a", "fix!: b"]);
});

test("checkPlatform accepts only an Apple silicon Mac", () => {
  checkPlatform("darwin-arm64");
  for (const platform of ["darwin-x64", "win32-x64", "linux-x64"]) assert.throws(() => checkPlatform(platform), /Apple silicon Mac/);
});

test("downloadLinks lists dmg, exe, deb and SHA256SUMS of the generic package", () => {
  const links = downloadLinks({ api: "https://git.example.test/api/v4", project: "group%2Fsub%2Ftest-bench", version: "0.1.0-rc.1" });
  const base = "https://git.example.test/api/v4/projects/group%2Fsub%2Ftest-bench/packages/generic/test-bench-desktop/0.1.0-rc.1";
  assert.deepEqual(links.map((link) => link.name), [
    "test-bench-0.1.0-rc.1-macos-arm64.dmg", "test-bench-0.1.0-rc.1-windows-x64-setup.exe", "test-bench-0.1.0-rc.1-linux-x64.deb", "SHA256SUMS",
  ]);
  assert.deepEqual(links.map((link) => link.url), links.map((link) => `${base}/${link.name}`));
});

test("cleanEnv drops the token and the npm_* variables of the pnpm run, keeps npm_execpath and the rest", () => {
  assert.deepEqual(cleanEnv({
    PATH: "/bin", HOME: "/h", GITLAB_TOKEN: TOKEN, GH_TOKEN: "gh", GITHUB_TOKEN: "gh2", INIT_CWD: "/x", npm_execpath: "/pnpm.cjs", npm_package_json: "/x/package.json", NPM_CONFIG_X: "1", npm_config_y: "2",
  }), { PATH: "/bin", HOME: "/h", npm_execpath: "/pnpm.cjs" });
});

test("steps: the token is in no argument; local mode builds the dmg with the origin as release source", () => {
  const source = "https://git.example.test/api/v4/projects/group%2Ftest-bench";
  const online = steps({ tag: "v0.1.0", version: "0.1.0", local: false, source });
  assert.deepEqual(online, [{ what: "Release build", args: ["scripts/desktop-release.mjs", "mac", "--tag", "v0.1.0"], token: true }]);
  const local = steps({ tag: "v0.1.0", version: "0.1.0", local: true, source });
  assert.deepEqual(local.map((step) => step.what), ["Version check", "Install", "Build"]);
  assert.deepEqual(local[1].pnpm, ["install", "--frozen-lockfile", "--ignore-scripts"]);
  assert.deepEqual(local[2].args, ["scripts/desktop-package.mjs", "--installer", "--target", "darwin-arm64", "--label", "0.1.0", "--release-source", source]);
  assert.ok(local.every((step) => !step.token));
});

test("applyKey edits a hidden entry: paste, backspace, enter, Ctrl-C", () => {
  assert.deepEqual(applyKey("", "abc"), { buf: "abc" });
  assert.deepEqual(applyKey("abc", "\u007fd\r"), { buf: "abd", done: true });
  assert.deepEqual(applyKey("ab", "\u0003"), { buf: "ab", abort: true });
});

test("tailLines keeps the last lines", () => {
  assert.equal(tailLines("a\nb\nc\nd\n", 2), "c\nd");
});

// ---- waitForPipeline against a scripted GitLab ----

const reply = (body, status = 200) => ({ status, ok: status < 400, headers: { get: () => null }, json: async () => body, arrayBuffer: async () => Buffer.from(String(body)) });
const jobs = (...pairs) => pairs.map(([name, status]) => ({ name, status, web_url: `https://git.example.test/-/jobs/${name}` }));
const ALL_OK = jobs(["check", "success"], ["desktop-linux", "success"], ["desktop-windows", "success"], ["desktop-upload", "success"]);

// polls: one [pipeline | null, jobs] per request round; the last one repeats.
function scriptedApi(polls) {
  let round = -1;
  return {
    request: async (_method, path) => {
      if (path.startsWith("/pipelines?")) {
        round = Math.min(round + 1, polls.length - 1);
        const [pipeline] = polls[round];
        return reply(pipeline ? [{ id: 7, web_url: "https://git.example.test/-/pipelines/7", ...pipeline }] : []);
      }
      return reply(polls[round][1]);
    },
  };
}

function clock() {
  let time = 0;
  return { now: () => time, sleep: async (ms) => { time += ms; } };
}

test("waitForPipeline prints one line per change and returns when desktop-upload succeeded", async () => {
  const log = [];
  const api = scriptedApi([
    [null, []],
    [{ status: "running" }, jobs(["check", "running"], ["desktop-linux", "created"], ["build-image", "running"])],
    [{ status: "running" }, jobs(["check", "running"], ["desktop-linux", "created"])],
    [{ status: "success" }, ALL_OK],
  ]);
  const pipeline = await waitForPipeline(api, { tag: "v0.1.0", commit: "c1", log: (line) => log.push(line), ...clock() });
  assert.equal(pipeline.id, 7);
  assert.deepEqual(log, ["CI v0.1.0: waiting for the pipeline to start", "CI v0.1.0: check running, desktop-linux created"]);
});

test("waitForPipeline stops at a failed job with its name and URL, and at a finished pipeline without the upload", async () => {
  const failed = scriptedApi([[{ status: "running" }, jobs(["check", "success"], ["desktop-windows", "failed"], ["desktop-upload", "created"])]]);
  await assert.rejects(waitForPipeline(failed, { tag: "v1.0.0", commit: "c", log() {}, ...clock() }), /^Error: CI job desktop-windows failed: https:\/\/git\.example\.test\/-\/jobs\/desktop-windows$/);
  const ended = scriptedApi([[{ status: "failed" }, jobs(["check", "success"])]]);
  await assert.rejects(waitForPipeline(ended, { tag: "v1.0.0", commit: "c", log() {}, ...clock() }), /without a successful desktop-upload: https:\/\/git\.example\.test\/-\/pipelines\/7/);
});

test("waitForPipeline times out: 5 minutes without a pipeline, 60 minutes of running", async () => {
  await assert.rejects(waitForPipeline(scriptedApi([[null, []]]), { tag: "v1.0.0", commit: "c", log() {}, ...clock() }), /No pipeline for v1\.0\.0 after 5 minutes/);
  const running = scriptedApi([[{ status: "running" }, jobs(["check", "running"])]]);
  await assert.rejects(waitForPipeline(running, { tag: "v1.0.0", commit: "c", log() {}, ...clock() }), /Timed out after 60 minutes.*pipelines\/7/);
});

// ---- run() against a fake machine ----

const FILES = {
  "apps/desktop/package.json": '{\n  "version": "0.1.0"\n}\n',
  "apps/server/src/main.ts": 'export const VERSION = "0.1.0";\n',
  "CHANGELOG.md": "# Changelog\n\n## 0.1.0 (unreleased)\n\nFirst.\n",
};

// git answers from `state`; exec records every call; fetch plays GitLab; the folders are real temp folders.
function harness(overrides = {}) {
  const base = mkdtempSync(join(tmpdir(), "tb-release-"));
  const state = {
    tags: {}, merged: [], onMain: new Set(["m1"]), main: "m1", files: FILES, previousTag: null, subjects: "feat: one\nfix: two\n",
    failPushMain: false, failPushTag: false, failCheck: false, failMac: false, pipeline: [[{ status: "success" }, ALL_OK]],
    sums: false, release: null, answers: [], platform: "darwin-arm64", env: {}, remote: "git@git.example.test:group/test-bench.git", ...overrides,
  };
  const calls = { git: [], exec: [], log: [], fetch: [], prompts: [], dirs: [] };
  let round = -1;
  let dirCount = 0;
  const git = (args, cwd) => {
    calls.git.push({ args, cwd });
    const line = args.join(" ");
    if (line === "remote get-url origin") return state.remote;
    if (line === "rev-parse --verify --quiet refs/remotes/origin/main^{commit}") return state.main;
    if (line.startsWith("tag --merged")) return state.merged.join("\n");
    if (args[0] === "show") return state.files["apps/desktop/package.json"];
    if (args[0] === "rev-parse" && args[3]?.startsWith("refs/tags/")) return state.tags[args[3].slice(10, -9)] ?? null;
    if (line === "rev-parse HEAD") return "n2";
    if (args[0] === "merge-base") return state.onMain.has(args[2]) ? "" : null;
    if (args[0] === "describe") return state.previousTag;
    if (args[0] === "log") return state.subjects;
    if (args[0] === "worktree" && args[1] === "add") {
      for (const [path, text] of Object.entries(state.files)) {
        mkdirSync(join(args[3], path, ".."), { recursive: true });
        writeFileSync(join(args[3], path), text);
      }
      return "";
    }
    if (line === "push origin HEAD:refs/heads/main") return state.failPushMain ? null : "";
    if (args[0] === "tag" && args[1] !== "-d") {
      state.tags[args[1]] = args[2];
      return "";
    }
    if (args[0] === "tag") {
      delete state.tags[args[2]];
      return "";
    }
    if (args[0] === "push") return state.failPushTag ? null : "";
    return "";
  };
  const exec = async (command, args, options) => {
    calls.exec.push({ command, args, options });
    const script = args[0] ?? "";
    if (command === "pnpm") return "9.15.9";
    if (script.endsWith("desktop-release.mjs") && args[1] === "check") {
      calls.checked = Object.fromEntries(Object.keys(FILES).map((path) => [path, readFileSync(join(options.cwd, path), "utf8")]));
      if (state.failCheck) throw new Error(`Version check failed (exit 1). Last lines:\nRelease check failed for ${args[3]}: apps/desktop/package.json has 0.0.1.`);
    }
    if (args[1] === "mac") {
      if (state.failMac) throw new Error(`Release build failed (exit 1). Last lines:\nrequest with ${TOKEN} refused`);
      state.sums = true;
    }
    if (args[1] === "release") {
      calls.notes = readFileSync(args[4] === "--notes" ? args[5] : "", "utf8");
      state.release = { _links: { self: "https://git.example.test/group/test-bench/-/releases/x" } };
    }
    return "";
  };
  const fetch = async (url, init) => {
    calls.fetch.push({ url, init });
    const path = url.replace(API, "");
    if (path.startsWith("/pipelines?")) {
      round = Math.min(round + 1, state.pipeline.length - 1);
      const [pipeline] = state.pipeline[round];
      return reply(pipeline ? [{ id: 7, web_url: "https://git.example.test/-/pipelines/7", ...pipeline }] : []);
    }
    if (path.startsWith("/pipelines/7/jobs")) return reply(state.pipeline[Math.max(round, 0)][1]);
    if (path.startsWith("/releases/")) return state.release ? reply(state.release) : reply({ message: "404 Not Found" }, 404);
    if (path.endsWith("/SHA256SUMS")) return state.sums ? reply("sums") : reply({}, 404);
    throw new Error(`unexpected request ${url}`);
  };
  const deps = {
    platform: state.platform, env: state.env, home: join(base, "home"), git, exec, fetch, ...clock(), today: () => "2026-11-06",
    makeDir: () => {
      const dir = join(base, `d${dirCount++}`);
      mkdirSync(dir);
      calls.dirs.push(dir);
      return dir;
    },
    log: (line) => calls.log.push(line),
    askToken: async () => TOKEN,
    glabToken: () => "",
    prompt: async (question) => {
      calls.prompts.push(question);
      if (state.answers.length === 0) assert.fail(`asked again: ${question}`);
      return state.answers.shift();
    },
  };
  return { deps, calls, state, base };
}

const gitLines = (h) => h.calls.git.map(({ args }) => args.join(" "));
const execLine = (call) => [call.command, ...call.args].join(" ");
const done = (h) => rmSync(h.base, { recursive: true, force: true });
const nothingLeft = (h) => assert.ok(h.calls.dirs.every((dir) => !existsSync(dir)), "a temp folder was left behind");

function assertNoToken(h) {
  const outside = JSON.stringify([h.calls.log, h.calls.git, h.calls.exec.map(({ command, args }) => [command, ...args]), h.calls.fetch.map((call) => call.url)]);
  assert.ok(!outside.includes(TOKEN), "token in argv, url or output");
  for (const call of h.calls.exec) {
    if (!call.args.includes("mac") && !call.args.includes("release")) assert.equal(call.options.env.GITLAB_TOKEN, undefined, execLine(call));
  }
  for (const call of h.calls.fetch) assert.equal(call.init.headers.Authorization, `Bearer ${TOKEN}`);
}

test("no version, new tag: next version is confirmed, bumped on main, tagged, awaited, built, released, links printed", async () => {
  const h = harness({ merged: RCS, previousTag: "v0.1.0-rc.7", answers: ["y"] });
  await run([], h.deps);
  const log = h.calls.log.join("\n");
  assert.match(log, /Newest release tag on main: v0\.1\.0-rc\.7/);
  assert.match(log, /Release 0\.1\.0 \(tag v0\.1\.0\)\./);
  assert.deepEqual(h.calls.prompts, ["Release 0.1.0? [y/N, or type a version] "]);
  // The bump: files written before the check, then message check, commit and push of HEAD to main only.
  assert.equal(h.calls.checked["apps/desktop/package.json"], '{\n  "version": "0.1.0"\n}\n');
  assert.match(h.calls.checked["CHANGELOG.md"], /^# Changelog\n\n## 0\.1\.0 \(2026-11-06\)\n\nFirst\.\n$/);
  const lines = gitLines(h);
  const at = (prefix) => lines.findIndex((line) => line.startsWith(prefix));
  assert.ok(at("fetch --tags origin") === 0);
  assert.ok(at("worktree add --detach") < at("add apps/desktop/package.json apps/server/src/main.ts CHANGELOG.md"));
  assert.ok(at("add ") < at("commit --no-verify -F") && at("commit") < at("push origin HEAD:refs/heads/main"));
  assert.ok(at("push origin HEAD:refs/heads/main") < at("tag v0.1.0 n2") && at("tag v0.1.0 n2") < at("push origin refs/tags/v0.1.0"));
  assert.equal(lines.filter((line) => line.startsWith("push")).length, 2);
  assert.ok(h.calls.exec.some((call) => call.args[0] === "scripts/check-commit-msg.mjs"));
  // Then the tag's own mac and release steps, each in a worktree of the tag, with the token only in their environment.
  const tail = h.calls.exec.filter((call) => call.args[1] === "mac" || call.args[1] === "release");
  assert.deepEqual(tail.map((call) => call.args.slice(0, 4)), [["scripts/desktop-release.mjs", "mac", "--tag", "v0.1.0"], ["scripts/desktop-release.mjs", "release", "--tag", "v0.1.0"]]);
  assert.ok(tail.every((call) => call.options.env.GITLAB_TOKEN === TOKEN));
  assert.equal(h.calls.notes, "Checked with apps/desktop/e2e/RELEASE-CHECKLIST.md: not yet run for this version.\n");
  assert.equal(lines.filter((line) => /^worktree add --detach .* v0.1.0$/.test(line)).length, 2);
  assert.match(log, /Release page: https:\/\/git\.example\.test\/group\/test-bench\/-\/releases\/x/);
  for (const name of ["macos-arm64.dmg", "windows-x64-setup.exe", "linux-x64.deb"]) assert.ok(log.includes(`${API}/packages/generic/test-bench-desktop/0.1.0/test-bench-0.1.0-${name}`), name);
  assert.ok(log.includes("/SHA256SUMS"));
  assertNoToken(h);
  nothingLeft(h);
  done(h);
});

test("the bump commit message is chore(release): X.Y.Z and the generated section lists the subjects since the previous tag", async () => {
  const files = { ...FILES, "CHANGELOG.md": "# Changelog\n\n## 0.1.0 (2026-01-01)\n\nOld.\n" };
  const h = harness({ files, merged: ["v0.1.0"], previousTag: "v0.1.0", answers: ["y"] });
  await run(["--rc"], h.deps);
  assert.ok(gitLines(h).includes("log --no-merges --format=%s v0.1.0..m1"));
  assert.equal(h.calls.checked["apps/desktop/package.json"], '{\n  "version": "0.1.1"\n}\n');
  assert.equal(h.calls.checked["apps/server/src/main.ts"], 'export const VERSION = "0.1.1";\n');
  assert.match(h.calls.checked["CHANGELOG.md"], /^# Changelog\n\n## 0\.1\.1 \(2026-11-06\)\n\n- feat: one\n- fix: two\n\n## 0\.1\.0 \(2026-01-01\)/);
  assert.ok(h.calls.log.some((line) => line.includes("Release 0.1.1-rc.1 (tag v0.1.1-rc.1)")));
  done(h);
});

test("main already carries X.Y.Z (a later rc): no bump, no commit, only the tag is pushed", async () => {
  const dated = { ...FILES, "CHANGELOG.md": "# Changelog\n\n## 0.1.0 (2026-11-01)\n\nFirst.\n" };
  const h = harness({ files: dated, merged: RCS, answers: ["y"] });
  await run(["--rc"], h.deps);
  assert.ok(gitLines(h).every((line) => !line.startsWith("commit") && !line.startsWith("add") && line !== "push origin HEAD:refs/heads/main"));
  assert.deepEqual(gitLines(h).filter((line) => line.startsWith("push")), ["push origin refs/tags/v0.1.0-rc.8"]);
  assert.ok(h.calls.exec.every((call) => call.args[0] !== "scripts/check-commit-msg.mjs"));
  done(h);
});

test("an explicit version, --yes, a custom notes file: no question, the notes path is absolute and passed on", async () => {
  const h = harness({ files: { ...FILES, "CHANGELOG.md": "# Changelog\n\n## 0.1.0 (2026-11-01)\n" } });
  const notes = join(h.base, "my-notes.md");
  writeFileSync(notes, "Everything passed.\n");
  await run(["0.1.0-rc.1", "--yes", "--notes", notes], h.deps);
  assert.deepEqual(h.calls.prompts, []);
  assert.equal(h.calls.notes, "Everything passed.\n");
  assert.ok(h.calls.exec.some((call) => call.args.includes(notes)));
  await assert.rejects(run(["0.1.0", "--notes", join(h.base, "missing.md")], h.deps), /Notes file not found/);
  done(h);
});

test("the question: y and yes go, empty and n stop, a typed version is checked and asked again, wrong answers stop after three", async () => {
  for (const answer of ["y", "Y", "yes"]) {
    const h = harness({ merged: RCS, answers: [answer] });
    await run([], h.deps);
    assert.equal(h.calls.prompts.length, 1);
    done(h);
  }
  for (const answer of ["", "n", "no", "  "]) {
    const h = harness({ merged: RCS, answers: [answer] });
    await assert.rejects(run([], h.deps), /^Error: Not confirmed; nothing was changed\.$/);
    assert.deepEqual(gitLines(h).filter((line) => /^(push|tag v|worktree add)/.test(line)), []);
    assert.equal(h.calls.fetch.length, 0);
    done(h);
  }
  const typed = harness({ merged: RCS, answers: ["0.2.0", "y"] });
  await run([], typed.deps);
  assert.deepEqual(typed.calls.prompts, ["Release 0.1.0? [y/N, or type a version] ", "Release 0.2.0? [y/N, or type a version] "]);
  assert.ok(typed.calls.log.some((line) => line.startsWith("Release 0.2.0 (tag v0.2.0)")));
  assert.ok(gitLines(typed).includes("push origin refs/tags/v0.2.0"));
  done(typed);

  const wrong = harness({ merged: [...RCS, "v0.1.0"], answers: ["banana", "0.1.0", "v0.3.0", "y"] });
  await assert.rejects(run([], wrong.deps), /^Error: Not confirmed after three answers; nothing was changed\.$/);
  assert.ok(wrong.calls.log.includes("banana is not a version (X.Y.Z or X.Y.Z-rc.N)."));
  assert.ok(wrong.calls.log.some((line) => /^0\.1\.0 is not higher than the released v0\.1\.0/.test(line)));
  assert.deepEqual(wrong.state.answers, ["y"]);
  done(wrong);

  const ok = harness({ merged: [...RCS, "v0.1.0"], answers: ["banana", "0.1.0", "0.2.0-rc.1", "y"] });
  await run([], ok.deps);
  assert.ok(ok.calls.log.some((line) => line.startsWith("Release 0.2.0-rc.1")));
  done(ok);
});

test("an explicit version that is not higher than a final tag is refused before anything is asked or changed", async () => {
  const h = harness({ merged: ["v0.2.0"] });
  await assert.rejects(run(["0.1.5"], h.deps), /0\.1\.5 is not higher than the released v0\.2\.0/);
  assert.deepEqual(h.calls.prompts, []);
  assert.ok(gitLines(h).every((line) => !line.startsWith("push")));
  done(h);
});

test("existing tag on main: no bump, no new tag; waits for CI, builds the mac files, releases", async () => {
  const h = harness({ tags: { "v0.1.0": "t1" }, merged: ["v0.1.0"], onMain: new Set(["m1", "t1"]), answers: ["y"] });
  await run(["0.1.0"], h.deps);
  const lines = gitLines(h);
  assert.ok(lines.every((line) => !line.startsWith("push") && !line.startsWith("commit") && !line.startsWith("tag v")));
  assert.ok(h.calls.log.some((line) => line.includes("the tag exists, so this continues")));
  assert.deepEqual(h.calls.exec.filter((call) => call.args[1] === "mac" || call.args[1] === "release").map((call) => call.args[1]), ["mac", "release"]);
  assert.ok(h.calls.exec.every((call) => call.args[1] !== "check"));
  nothingLeft(h);
  done(h);
});

test("a tag that is not on origin/main is refused with one line and nothing is built", async () => {
  const h = harness({ tags: { "v0.1.0": "side" }, answers: ["y"] });
  await assert.rejects(run(["0.1.0"], h.deps), /^Error: Tag v0\.1\.0 points to side, which is not on origin\/main; only what is on main is published\. Use a higher version\.$/);
  assert.equal(h.calls.fetch.length, 0);
  assert.ok(h.calls.exec.every((call) => call.command === "pnpm"));
  nothingLeft(h);
  done(h);
});

test("a failing CI job stops with its name and URL, says how to resume, and leaves no folder", async () => {
  const h = harness({ merged: RCS, pipeline: [[{ status: "running" }, jobs(["check", "success"], ["desktop-linux", "failed"])]] });
  await assert.rejects(run(["0.1.0", "--yes"], h.deps), (error) => {
    assert.match(error.message, /^CI job desktop-linux failed: https:\/\/git\.example\.test\/-\/jobs\/desktop-linux\nThe tag v0\.1\.0 is on origin\..*pnpm release 0\.1\.0.* again/);
    return true;
  });
  assert.ok(h.calls.exec.every((call) => call.args[1] !== "mac"));
  nothingLeft(h);
  done(h);
});

test("resume: SHA256SUMS already in the package skips the mac build; an existing release only prints the links", async () => {
  const sums = harness({ tags: { "v0.1.0": "t1" }, onMain: new Set(["t1"]), sums: true });
  await run(["0.1.0", "--yes"], sums.deps);
  assert.deepEqual(sums.calls.exec.filter((call) => call.command !== "pnpm").map((call) => call.args[1]), ["release"]);
  assert.ok(sums.calls.log.some((line) => line.includes("skipping it")));
  done(sums);

  const finished = harness({ tags: { "v0.1.0": "t1" }, onMain: new Set(["t1"]), sums: true, release: { _links: { self: "https://git.example.test/r/1" } } });
  await run(["0.1.0", "--yes"], finished.deps);
  assert.ok(finished.calls.exec.every((call) => call.command === "pnpm"));
  assert.ok(finished.calls.fetch.every((call) => call.url.includes("/releases/")), "no CI polling for a finished release");
  assert.ok(finished.calls.log.includes("Release page: https://git.example.test/r/1"));
  assert.equal(finished.calls.log.filter((line) => line.includes("/packages/generic/")).length, 4);
  done(finished);
});

test("resume after each step: tag pushed but CI not green, mac failed, release failed, then the same command finishes", async () => {
  const h = harness({ merged: RCS, failMac: true, files: { ...FILES, "CHANGELOG.md": "# Changelog\n\n## 0.1.0 (2026-11-01)\n" } });
  // Step 1: new tag pushed, the mac build fails.
  await assert.rejects(run(["0.1.0", "--yes"], h.deps), (error) => {
    assert.ok(!error.message.includes(TOKEN), "token in the failure message");
    assert.match(error.message, /^Release build failed \(exit 1\)\. Last lines:\nrequest with \[token\] refused\nThe tag v0\.1\.0 is on origin/);
    return true;
  });
  assert.equal(h.state.tags["v0.1.0"], "n2");
  // Step 2: the tag now exists on main; the mac build works, the release step fails once.
  h.state.onMain.add("n2");
  h.state.failMac = false;
  const release = h.deps.exec;
  let failRelease = true;
  h.deps.exec = async (command, args, options) => {
    if (args[1] === "release" && failRelease) {
      failRelease = false;
      throw new Error("Release page failed (exit 1). Last lines:\nboom");
    }
    return release(command, args, options);
  };
  const pushesBefore = gitLines(h).filter((line) => line.startsWith("push")).length;
  await assert.rejects(run(["0.1.0", "--yes"], h.deps), /Release page failed/);
  assert.equal(h.state.sums, true);
  // Step 3: SHA256SUMS exists, so only the release step runs; the tag is not pushed again.
  await run(["0.1.0", "--yes"], h.deps);
  assert.equal(gitLines(h).filter((line) => line.startsWith("push")).length, pushesBefore);
  assert.ok(h.calls.log.some((line) => line.startsWith("Release page: ")));
  assert.ok(h.calls.exec.filter((call) => call.args[1] === "mac").length === 2, "mac ran once more in step 2 only");
  assertNoToken(h);
  nothingLeft(h);
  done(h);
});

test("push of the bump rejected: one clear line, no tag, no CI wait; a rejected tag push removes the local tag", async () => {
  const moved = harness({ merged: RCS, failPushMain: true });
  await assert.rejects(run(["0.1.0", "--yes"], moved.deps), /^Error: origin\/main moved or refused the push of the version bump \(see the git message above\); run this command again\.$/);
  assert.ok(gitLines(moved).every((line) => !line.startsWith("tag v") && line !== "push origin refs/tags/v0.1.0"));
  assert.equal(moved.calls.fetch.length, 0);
  nothingLeft(moved);
  done(moved);

  const tagPush = harness({ merged: RCS, failPushTag: true });
  await assert.rejects(run(["0.1.0", "--yes"], tagPush.deps), /Cannot push the tag v0\.1\.0/);
  assert.ok(gitLines(tagPush).includes("tag -d v0.1.0"));
  assert.deepEqual(tagPush.state.tags, {});
  done(tagPush);
});

test("a failed version check on the bumped files stops before any commit or push", async () => {
  const h = harness({ merged: RCS, failCheck: true });
  await assert.rejects(run(["0.1.0", "--yes"], h.deps), /Version check failed/);
  assert.ok(gitLines(h).every((line) => !line.startsWith("commit") && !line.startsWith("push")));
  nothingLeft(h);
  done(h);
});

test("the token is asked only after the question is answered, and read from GITLAB_TOKEN without asking", async () => {
  const order = [];
  const h = harness({ merged: RCS, answers: ["y"] });
  const ask = h.deps.askToken;
  h.deps.askToken = async () => {
    order.push("token");
    return ask();
  };
  const prompt = h.deps.prompt;
  h.deps.prompt = async (question) => {
    order.push("prompt");
    return prompt(question);
  };
  await run([], h.deps);
  assert.deepEqual(order, ["prompt", "token"]);
  done(h);

  const env = harness({ merged: RCS, env: { GITLAB_TOKEN: TOKEN, PATH: "/bin" } });
  env.deps.askToken = async () => assert.fail("asked although GITLAB_TOKEN is set");
  await run(["0.1.0", "--yes"], env.deps);
  assertNoToken(env);
  done(env);
});

test("without GITLAB_TOKEN the token glab stores for the origin host is used without asking", async () => {
  const h = harness({ merged: RCS });
  const hosts = [];
  h.deps.glabToken = (host) => {
    hosts.push(host);
    return TOKEN;
  };
  h.deps.askToken = async () => assert.fail("asked although glab has a token");
  await run(["0.1.0", "--yes"], h.deps);
  assert.deepEqual(hosts, [new URL(h.calls.fetch[0].url).host]);
  for (const call of h.calls.fetch) assert.equal(call.init.headers.Authorization, `Bearer ${TOKEN}`);
  done(h);
});

test("--local: no question, no token, no push; the dmg of an existing tag is copied to Downloads with its SHA-256", async () => {
  const h = harness({ tags: { "v0.1.0": "t1" } });
  h.deps.askToken = async () => assert.fail("asked for a token in --local mode");
  const exec = h.deps.exec;
  h.deps.exec = async (command, args, options) => {
    if (args.includes("--installer")) {
      mkdirSync(join(options.cwd, "apps", "desktop", "dist", "app"), { recursive: true });
      writeFileSync(join(options.cwd, "apps", "desktop", "dist", "app", "test-bench-0.1.0-macos-arm64.dmg"), "dmg");
    }
    return exec(command, args, options);
  };
  await run(["--local", "0.1.0"], h.deps);
  assert.deepEqual(h.calls.exec.map((call) => call.args[0]).slice(1), ["scripts/desktop-release.mjs", "install", "scripts/desktop-package.mjs"]);
  assert.deepEqual(h.calls.prompts, []);
  assert.equal(h.calls.fetch.length, 0);
  assert.ok(gitLines(h).every((line) => !line.startsWith("push")));
  const target = join(h.deps.home, "Downloads", "test-bench-0.1.0-macos-arm64.dmg");
  assert.equal(readFileSync(target, "utf8"), "dmg");
  assert.ok(h.calls.log.includes(`SHA-256: ${createHash("sha256").update("dmg").digest("hex")}`));
  assert.ok(gitLines(h).includes(`worktree remove --force ${h.calls.dirs[0]}`));
  nothingLeft(h);
  done(h);
});

const MAIN_COMMIT = "0123456789abcdef0123456789abcdef01234567";

function mainBuild(overrides = {}) {
  const h = harness({ main: MAIN_COMMIT, ...overrides });
  h.deps.askToken = async () => assert.fail("asked for a token in --local mode");
  h.deps.glabToken = () => assert.fail("read the glab token in --local mode");
  const exec = h.deps.exec;
  h.deps.exec = async (command, args, options) => {
    if (args.includes("--installer")) {
      if (h.state.failBuild) throw new Error("Build failed (exit 1). Last lines:\nhdiutil refused");
      mkdirSync(join(options.cwd, "apps", "desktop", "dist", "app"), { recursive: true });
      writeFileSync(join(options.cwd, "apps", "desktop", "dist", "app", "test-bench-0.1.0-macos-arm64.dmg"), "dmg");
    }
    return exec(command, args, options);
  };
  return h;
}

test("--local with no version: builds the origin/main commit with Install and Build only, asks and reads no token, writes the folder", async () => {
  const h = mainBuild({ env: { GITLAB_TOKEN: TOKEN } });
  await run(["--local"], h.deps);
  assert.deepEqual(h.calls.prompts, []);
  assert.equal(h.calls.fetch.length, 0);
  const lines = gitLines(h);
  assert.ok(lines.every((line) => !line.startsWith("push") && !line.startsWith("tag v") && !line.startsWith("commit")));
  assert.ok(lines.includes(`worktree add --detach ${h.calls.dirs[0]} ${MAIN_COMMIT}`));
  assert.ok(lines.includes(`worktree remove --force ${h.calls.dirs[0]}`));
  const built = h.calls.exec.slice(1);
  assert.deepEqual(built.map((call) => call.args[0]), ["install", "scripts/desktop-package.mjs"]);
  assert.deepEqual(built[1].args.slice(1), ["--installer", "--target", "darwin-arm64", "--label", "0.1.0", "--release-source", API]);
  for (const call of built) assert.equal(call.options.env.GITLAB_TOKEN, undefined);
  const folder = join(h.deps.home, "Downloads", "test-bench-0.1.0-0123456");
  const sha256 = createHash("sha256").update("dmg").digest("hex");
  assert.equal(readFileSync(join(folder, "test-bench-0.1.0-macos-arm64.dmg"), "utf8"), "dmg");
  assert.deepEqual(parseSums(readFileSync(join(folder, "SHA256SUMS"), "utf8")), [{ sha256, name: "test-bench-0.1.0-macos-arm64.dmg" }]);
  assert.deepEqual(h.calls.log.slice(-4), [
    `Local build of origin/main, not uploaded: ${join(folder, "test-bench-0.1.0-macos-arm64.dmg")}`, `Commit: ${MAIN_COMMIT}`, `Release source: ${API}`, `SHA-256: ${sha256}`,
  ]);
  nothingLeft(h);
  done(h);
});

test("--local with no version and a GitHub origin: builds with no release source and prints one notice", async () => {
  const h = mainBuild({ remote: "git@github.com:org/test-bench.git" });
  await run(["--local"], h.deps);
  const built = h.calls.exec.slice(1);
  assert.deepEqual(built[1].args.slice(1), ["--installer", "--target", "darwin-arm64", "--label", "0.1.0"]);
  assert.equal(h.calls.log.filter((line) => line.startsWith("Notice: building with no release source")).length, 1);
  assert.match(h.calls.log.at(-2), /^Release source: none/);
  assert.equal(h.calls.fetch.length, 0);
  nothingLeft(h);
  done(h);
});

test("a GitHub origin stops the publish path before any token is read or sent", async () => {
  const h = harness({ remote: "https://github.com/org/test-bench.git", env: { GITLAB_TOKEN: TOKEN } });
  h.deps.askToken = async () => assert.fail("asked for a token");
  await assert.rejects(run(["0.1.0", "--yes"], h.deps), /github\.com.*never sent there/);
  assert.equal(h.calls.fetch.length, 0);
  done(h);
});

test("SIGTERM, SIGHUP and SIGINT remove the worktree and exit with the signal's code, then the handlers are gone", async () => {
  const before = ["SIGINT", "SIGHUP", "SIGTERM"].map((signal) => process.listenerCount(signal));
  for (const [signal, code] of [["SIGINT", 130], ["SIGHUP", 129], ["SIGTERM", 143]]) {
    const h = mainBuild();
    const realExit = process.exit;
    const exits = [];
    const exec = h.deps.exec;
    h.deps.exec = async (command, args, options) => {
      if (args[0] === "install") {
        process.exit = (c) => exits.push(c);
        try {
          process.emit(signal);
        } finally {
          process.exit = realExit;
        }
        throw new Error("stop after the signal");
      }
      return exec(command, args, options);
    };
    await assert.rejects(run(["--local"], h.deps), /stop after the signal/);
    assert.deepEqual(exits, [code], signal);
    assert.ok(gitLines(h).includes(`worktree remove --force ${h.calls.dirs[0]}`), signal);
    nothingLeft(h);
    done(h);
  }
  assert.deepEqual(["SIGINT", "SIGHUP", "SIGTERM"].map((signal) => process.listenerCount(signal)), before);
});

test("a signal stops the running child and its own children before the worktree goes", async () => {
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (const [signal, code] of [["SIGINT", 130], ["SIGHUP", 129], ["SIGTERM", 143]]) {
    const h = mainBuild();
    const base = mkdtempSync(join(tmpdir(), "test-bench-sig-"));
    const pids = [];
    const realExit = process.exit;
    const exits = [];
    const exec = h.deps.exec;
    let started;
    h.deps.exec = async (command, args, options) => {
      if (args[0] !== "install") return exec(command, args, options);
      // A child that starts a grandchild, as pnpm starts electron-builder; both write their pid.
      const script = `const {spawn}=require("node:child_process"),fs=require("node:fs");
        const g=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});
        fs.writeFileSync(${JSON.stringify(join(base, "g"))},String(g.pid));fs.writeFileSync(${JSON.stringify(join(base, "c"))},String(process.pid));
        setInterval(()=>{},1000)`;
      started = realExec(process.execPath, ["-e", script], { env: process.env, what: "child", quiet: true });
      started.catch(() => {});
      for (let i = 0; i < 200 && !existsSync(join(base, "c")); i++) await new Promise((r) => setTimeout(r, 25));
      await new Promise((r) => setTimeout(r, 100));
      for (const name of ["c", "g"]) pids.push(Number(readFileSync(join(base, name), "utf8")));
      process.exit = (c) => exits.push(c);
      try {
        process.emit(signal);
      } finally {
        process.exit = realExit;
      }
      throw new Error("stop after the signal");
    };
    try {
      await assert.rejects(run(["--local"], h.deps), /stop after the signal/);
      const outcome = await Promise.race([started.then(() => "exited", (error) => error.message), new Promise((r) => setTimeout(r, 3000, "still running"))]);
      assert.match(outcome, /killed/, signal);
      for (let i = 0; i < 100 && pids.some(alive); i++) await new Promise((r) => setTimeout(r, 25));
      assert.deepEqual(pids.map(alive), [false, false], signal);
      assert.deepEqual(exits, [code], signal);
    } finally {
      for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
      rmSync(base, { recursive: true, force: true });
    }
    done(h);
  }
});

test("--local with no version replaces an existing folder of the same name and keeps nothing outside Downloads", async () => {
  const h = mainBuild();
  const folder = join(h.deps.home, "Downloads", "test-bench-0.1.0-0123456");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "old.txt"), "old");
  await run(["--local"], h.deps);
  assert.ok(!existsSync(join(folder, "old.txt")));
  assert.ok(existsSync(join(folder, "SHA256SUMS")));
  done(h);
});

test("--local with no version: a failed build removes the worktree and leaves no folder", async () => {
  const h = mainBuild({ failBuild: true });
  await assert.rejects(run(["--local"], h.deps), /hdiutil refused/);
  assert.ok(gitLines(h).includes(`worktree remove --force ${h.calls.dirs[0]}`));
  assert.ok(!existsSync(join(h.deps.home, "Downloads")));
  nothingLeft(h);
  done(h);
});

test("--local with no version refuses a version in origin/main that could name a path, and a commit that is not a full hash", async () => {
  const bad = mainBuild({ files: { ...FILES, "apps/desktop/package.json": '{"version": "../../x"}' } });
  await assert.rejects(run(["--local"], bad.deps), /No valid version/);
  const short = mainBuild({ main: "m1" });
  await assert.rejects(run(["--local"], short.deps), /not a full commit hash/);
  for (const h of [bad, short]) {
    assert.equal(h.calls.dirs.length, 0);
    done(h);
  }
});

test("--local refuses a tag that does not exist", async () => {
  const h = harness();
  await assert.rejects(run(["--local", "0.1.0"], h.deps), /^Error: Tag v0\.1\.0 does not exist; --local builds an existing tag\.$/);
  done(h);
});

test("refusals are one clear line each: not a Mac, no pnpm", async () => {
  const mac = harness({ platform: "linux-x64" });
  await assert.rejects(run(["0.1.0"], mac.deps), /Apple silicon Mac/);
  assert.equal(mac.calls.git.length, 0);

  const noPnpm = harness();
  noPnpm.deps.exec = async () => {
    throw new Error("cannot start pnpm");
  };
  await assert.rejects(run(["0.1.0"], noPnpm.deps), /corepack enable/);
  for (const h of [mac, noPnpm]) done(h);
});
