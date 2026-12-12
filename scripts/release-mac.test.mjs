import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  checkExplicit, checkPlatform, cleanEnv, exec as realExec, nextVersion, parseRelease, releaseSubjects, run, steps, tailLines,
} from "./release-mac.mjs";
import { parseSums } from "./desktop-release.mjs";

// Token-shaped values are built from parts at run time, so no tracked file holds one (scripts/secret-fixtures.test.mjs).
const TOKEN = ["glpat", "SECRET-0123456789"].join("-");
const RCS = ["v0.1.0-rc.1", "v0.1.0-rc.2", "v0.1.0-rc.7", "v0.1.0-rc.3"];

test("parseRelease: the version is optional; flags combine as documented; bad input is refused", () => {
  const base = { version: undefined, tag: undefined, local: false, rc: false, minor: false, major: false, yes: false };
  assert.deepEqual(parseRelease([]), base);
  assert.deepEqual(parseRelease(["0.1.0-rc.2"]), { ...base, version: "0.1.0-rc.2", tag: "v0.1.0-rc.2" });
  assert.deepEqual(parseRelease(["--local", "1.2.3"]), { ...base, version: "1.2.3", tag: "v1.2.3", local: true });
  assert.deepEqual(parseRelease(["--local"]), { ...base, local: true });
  assert.deepEqual(parseRelease(["--rc", "--minor", "--yes"]), { ...base, rc: true, minor: true, yes: true });
  const bad = [["1.2.3", "1.2.4"], ["v1.2.3"], ["1.2"], ["1.2.3-beta.1"], ["1.2.3-rc"], ["1.2.3/../x"], ["--remote"], ["1.2.3", "--rc"], ["--minor", "--major"], ["--local", "--rc"], ["--local", "--minor"], ["--local", "--major"], ["--notes", "n.md"]];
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

test("cleanEnv drops every token-like variable and the npm_* variables of the pnpm run, keeps npm_execpath and the rest", () => {
  assert.deepEqual(cleanEnv({
    PATH: "/bin", HOME: "/h", MY_TOKEN: TOKEN, GH_TOKEN: "gh", GITHUB_TOKEN: "gh2", AWS_SECRET_ACCESS_KEY: "s", DB_PASSWORD: "p", vault_passphrase: "q",
    INIT_CWD: "/x", npm_execpath: "/pnpm.cjs", npm_package_json: "/x/package.json", NPM_CONFIG_X: "1", npm_config_y: "2",
  }), { PATH: "/bin", HOME: "/h", npm_execpath: "/pnpm.cjs" });
});

test("steps: version check, install without dependency scripts, build; the release source is passed only when given", () => {
  const source = "https://example.test/releases";
  const local = steps({ tag: "v0.1.0", version: "0.1.0", source });
  assert.deepEqual(local.map((step) => step.what), ["Version check", "Install", "Build"]);
  assert.deepEqual(local[1].pnpm, ["install", "--frozen-lockfile", "--ignore-scripts"]);
  assert.deepEqual(local[2].args, ["scripts/desktop-package.mjs", "--installer", "--target", "darwin-arm64", "--label", "0.1.0", "--release-source", source]);
  assert.ok(local.every((step) => !("token" in step)));
  assert.deepEqual(steps({ tag: "v0.1.0", version: "0.1.0" })[2].args.slice(-2), ["--label", "0.1.0"]);
});

test("criterion 47: both release scripts hold no GitLab code and still export the pure functions", async () => {
  const banned = ["/api/v4", ["GITLAB", "TOKEN"].join("_"), ["CI", "JOB", "TOKEN"].join("_"), ["PRIVATE", "TOKEN"].join("-"), "glab", ["generic", "package"].join(" ")];
  for (const file of ["release-mac.mjs", "desktop-release.mjs"]) {
    const text = readFileSync(new URL(file, import.meta.url), "utf8");
    for (const word of banned) assert.ok(!text.includes(word), `${file} holds ${word}`);
  }
  const release = await import("./desktop-release.mjs");
  const mac = await import("./release-mac.mjs");
  for (const name of ["parseTag", "checkVersions", "releaseBody", "parseSums", "formatSums", "bumpVersion"]) assert.equal(typeof release[name], "function", name);
  assert.equal(typeof mac.nextVersion, "function");
});

test("tailLines keeps the last lines", () => {
  assert.equal(tailLines("a\nb\nc\nd\n", 2), "c\nd");
});

// ---- run() against a fake machine ----

const FILES = {
  "apps/desktop/package.json": '{\n  "version": "0.1.0"\n}\n',
  "apps/server/src/main.ts": 'export const VERSION = "0.1.0";\n',
  "CHANGELOG.md": "# Changelog\n\n## 0.1.0 (unreleased)\n\nFirst.\n",
};

const RELEASE_COMMIT = "fedcba9876543210fedcba9876543210fedcba98";

// git answers from `state`; exec records every call; the folders are real temp folders.
function harness(overrides = {}) {
  const base = mkdtempSync(join(tmpdir(), "tb-release-"));
  const state = { tags: {}, main: "m1", files: FILES, platform: "darwin-arm64", env: {}, ...overrides };
  const calls = { git: [], exec: [], log: [], dirs: [], all: [], prompts: [], commits: [] };
  let dirCount = 0;
  const git = (args, cwd) => {
    calls.git.push({ args, cwd });
    const line = args.join(" ");
    calls.all.push(`git ${line}`);
    if (line === "rev-parse --verify --quiet refs/remotes/origin/main^{commit}") return state.main;
    if (line === "remote get-url origin") return state.origin ?? "https://github.com/hakienit/test-bench.git";
    if (line === "remote get-url --push --all origin") return state.pushUrls ?? state.origin ?? "https://github.com/hakienit/test-bench.git";
    if (line === "rev-parse HEAD") return RELEASE_COMMIT;
    if (args[0] === "show") return state.files["apps/desktop/package.json"];
    if (args[0] === "rev-parse" && args[3]?.startsWith("refs/tags/")) return state.tags[args[3].slice(10, -9)] ?? null;
    if (args[0] === "tag" && args[1] === "--merged") return Object.keys(state.tags).join("\n");
    if (args[0] === "tag" && args[1] === "-a") {
      state.tags[args[2]] = args[5];
      return "";
    }
    if (args[0] === "tag" && args[1] === "-d") {
      delete state.tags[args[2]];
      return "";
    }
    if (args[0] === "log") return state.log ?? "";
    if (args[0] === "commit") {
      // What the commit would hold: the files of the worktree at this moment.
      calls.commits.push({ cwd, files: Object.fromEntries(Object.keys(FILES).map((path) => [path, readFileSync(join(cwd, path), "utf8")])) });
      return state.failCommit ? null : "";
    }
    if (args[0] === "push") return state.failPush ? null : "";
    if (args[0] === "worktree" && args[1] === "add") {
      for (const [path, text] of Object.entries(state.files)) {
        mkdirSync(join(args[3], path, ".."), { recursive: true });
        writeFileSync(join(args[3], path), text);
      }
      return "";
    }
    return "";
  };
  const exec = async (command, args, options) => {
    calls.exec.push({ command, args, options });
    calls.all.push(`exec ${args[0]}`);
    if (args[0] === "scripts/coupling-guard.mjs" && state.guardHit) throw new Error("Coupling guard failed (exit 1). Last lines:\ncoupling: CHANGELOG.md:7");
    if (command === "pnpm") return "9.15.9";
    return "";
  };
  const deps = {
    platform: state.platform, env: state.env, home: join(base, "home"), git, exec,
    makeDir: () => {
      const dir = join(base, `d${dirCount++}`);
      mkdirSync(dir);
      calls.dirs.push(dir);
      return dir;
    },
    log: (line) => calls.log.push(line),
    confirm: async (question) => {
      calls.prompts.push(question);
      return state.answer ?? "y";
    },
    denylist: () => state.denylist ?? "private-name\n",
    now: () => new Date("2026-12-12T23:59:00Z"),
  };
  return { deps, calls, state, base };
}

const gitLines = (h) => h.calls.git.map(({ args }) => args.join(" "));
const done = (h) => rmSync(h.base, { recursive: true, force: true });
const nothingLeft = (h) => assert.ok(h.calls.dirs.every((dir) => !existsSync(dir)), "a temp folder was left behind");

// ---- pnpm release (no --local): bump, tag, one atomic push ----

const ORIGIN_MAIN = "0123456789abcdef0123456789abcdef01234567";
const WORKFLOW = "Release workflow: https://github.com/hakienit/test-bench/actions/workflows/release.yml";
const PUSH_LINE = (tag, commit = RELEASE_COMMIT) => `push --atomic --no-verify origin ${commit}:refs/heads/main refs/tags/${tag}`;
const OLD_TAGS = Object.fromEntries(RCS.map((tag) => [tag, "t1"]));

function releaseHarness(overrides = {}) {
  return harness({ main: ORIGIN_MAIN, platform: "linux-x64", tags: { ...OLD_TAGS }, log: "feat(ui): a thing\nfix: another\nchore(release): v0.1.0-rc.7\nMerge x\n", ...overrides });
}

// Criterion 48: a release makes no HTTP request, so every call of the global fetch fails the test.
async function noHttp(fn) {
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = () => {
    calls++;
    throw new Error("an HTTP request was made");
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
    assert.equal(calls, 0);
  }
}
const release = (h, args) => noHttp(() => run(args, h.deps));
const pushes = (h) => gitLines(h).filter((line) => line.startsWith("push"));

test("TB-094 AC48: pnpm release bumps on a worktree of origin/main, guards, commits, tags and pushes main and the tag once", async () => {
  const h = releaseHarness({ env: { MY_TOKEN: TOKEN } });
  await release(h, ["0.2.0-rc.1"]);
  const dir = h.calls.dirs[0];
  assert.equal(h.calls.dirs.length, 1);
  // The platform is linux and no pnpm runs: nothing is built, only the guard.
  assert.deepEqual(h.calls.exec.map((call) => call.args[0]), ["scripts/coupling-guard.mjs"]);
  assert.ok(gitLines(h).includes(`worktree add --detach ${dir} ${ORIGIN_MAIN}`));
  assert.ok(gitLines(h).includes(`log --no-merges --format=%s v0.1.0-rc.7..${ORIGIN_MAIN}`));
  // The bump: the three files, the commit message, the commit made in the worktree.
  assert.equal(h.calls.commits.length, 1);
  const [commit] = h.calls.commits;
  assert.equal(commit.cwd, dir);
  assert.equal(JSON.parse(commit.files["apps/desktop/package.json"]).version, "0.2.0");
  assert.equal(commit.files["apps/server/src/main.ts"], 'export const VERSION = "0.2.0";\n');
  assert.match(commit.files["CHANGELOG.md"], /^## 0\.2\.0 \(2026-12-12\)\n\n- feat\(ui\): a thing\n- fix: another\n\n## 0\.1\.0 \(unreleased\)/m);
  const commitCall = h.calls.git.find(({ args }) => args[0] === "commit");
  assert.deepEqual(commitCall.args, ["commit", "--no-verify", "-m", "chore(release): v0.2.0-rc.1", "--", "apps/desktop/package.json", "apps/server/src/main.ts", "CHANGELOG.md"]);
  // The guard runs on the worktree with the private list, and the child gets no token-like variable.
  const guard = h.calls.exec[0];
  assert.equal(guard.command, process.execPath);
  assert.deepEqual(guard.args, ["scripts/coupling-guard.mjs"]);
  assert.equal(guard.options.cwd, dir);
  assert.equal(guard.options.env.TEST_BENCH_DENYLIST, "private-name\n");
  assert.equal(guard.options.env.MY_TOKEN, undefined);
  // Order, then exactly one push of the two named refs, never forced.
  const order = h.calls.all.filter((line) => /^(exec |git (commit|tag -a|push))/.test(line)).map((line) => line.split(" ").slice(0, 3).join(" "));
  assert.deepEqual(order, ["exec scripts/coupling-guard.mjs", "git commit --no-verify", "git tag -a", "git push --atomic"]);
  assert.ok(gitLines(h).includes(`tag -a v0.2.0-rc.1 -m v0.2.0-rc.1 ${RELEASE_COMMIT}`));
  assert.deepEqual(pushes(h), [PUSH_LINE("v0.2.0-rc.1")]);
  assert.ok(pushes(h).every((line) => !/--force|--force-with-lease| \+/.test(line)));
  assert.equal(h.calls.prompts.length, 1);
  assert.equal(h.calls.prompts[0], `Push fedcba9 to main and the tag v0.2.0-rc.1 to origin? The release workflow then builds and publishes it to hakienit/test-bench-releases. [y/N] `);
  assert.ok(gitLines(h).includes(`worktree remove --force ${dir}`));
  nothingLeft(h);
  done(h);
});

test("TB-094 AC49: the last line names the Actions page of release.yml, after the line that says what was pushed", async () => {
  const h = releaseHarness();
  await release(h, ["--rc", "--yes"]);
  // The bundle version stays X.Y.Z: only the unreleased heading is dated.
  assert.equal(JSON.parse(h.calls.commits[0].files["apps/desktop/package.json"]).version, "0.1.0");
  assert.match(h.calls.commits[0].files["CHANGELOG.md"], /^## 0\.1\.0 \(2026-12-12\)$/m);
  assert.deepEqual(h.calls.log.slice(-2), ["Pushed v0.1.0-rc.8 (fedcba9) and main.", WORKFLOW]);
  done(h);
});

test("pnpm release with no version and --yes: the next version, no prompt; a commit that changes nothing is origin/main itself", async () => {
  const files = {
    "apps/desktop/package.json": '{\n  "version": "0.1.0"\n}\n',
    "apps/server/src/main.ts": 'export const VERSION = "0.1.0";\n',
    "CHANGELOG.md": "# Changelog\n\n## 0.1.0 (2026-01-01)\n\nFirst.\n",
  };
  const h = releaseHarness({ files, tags: {} });
  await release(h, ["--yes"]);
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(h.calls.commits.length, 0);
  assert.deepEqual(h.calls.exec, []);
  assert.ok(gitLines(h).includes(`tag -a v0.1.0 -m v0.1.0 ${ORIGIN_MAIN}`));
  assert.deepEqual(pushes(h), [PUSH_LINE("v0.1.0", ORIGIN_MAIN)]);
  assert.equal(h.calls.log.at(-1), WORKFLOW);
  nothingLeft(h);
  done(h);
});

test("pnpm release with no private list runs the guard with generic checks only and says so", async () => {
  const h = releaseHarness({ denylist: "" });
  await release(h, ["0.1.0-rc.8", "--yes"]);
  assert.equal("TEST_BENCH_DENYLIST" in h.calls.exec[0].options.env, false);
  assert.ok(h.calls.log.some((line) => /no private denylist found/.test(line)));
  assert.deepEqual(pushes(h), [PUSH_LINE("v0.1.0-rc.8")]);
  done(h);
});

test("pnpm release refuses an origin that is not github.com/hakienit/test-bench, and never prints the URL", async () => {
  const bad = [
    "https://user:pw-0123@github.com/hakienit/test-bench.git", "https://gitlab.example/hakienit/test-bench.git", "git@github.com:other/test-bench.git",
    "https://github.com/hakienit/test-bench-releases.git", "https://github.com/hakienit/test-bench.git/extra", "",
  ];
  for (const origin of bad) {
    const h = releaseHarness({ origin });
    await assert.rejects(release(h, ["--yes"]), { message: "origin is not github.com/hakienit/test-bench; nothing was pushed." }, origin);
    assert.deepEqual(gitLines(h), ["remote get-url origin"], origin);
    assert.deepEqual(h.calls.exec, []);
    assert.equal(h.calls.log.join("\n").includes("pw-0123"), false);
    done(h);
  }
  for (const origin of ["https://github.com/hakienit/test-bench", "git@github.com:hakienit/test-bench.git", "ssh://git@github.com/hakienit/test-bench.git"]) {
    const h = releaseHarness({ origin });
    await release(h, ["0.1.0-rc.8", "--yes"]);
    assert.equal(pushes(h).length, 1, origin);
    done(h);
  }
});

test("pnpm release refuses a push URL that is not github.com/hakienit/test-bench (pushurl or pushInsteadOf), and never prints it", async () => {
  const good = "https://github.com/hakienit/test-bench.git";
  const bad = [
    "https://user:pw-0123@github.com/other/elsewhere.git", `${good}\nhttps://user:pw-0123@gitlab.example/hakienit/test-bench.git`,
    `https://user:pw-0123@gitlab.example/x.git\n${good}`, "",
  ];
  for (const pushUrls of bad) {
    const h = releaseHarness({ pushUrls });
    await assert.rejects(release(h, ["--yes"]), { message: "origin is not github.com/hakienit/test-bench; nothing was pushed." });
    assert.deepEqual(gitLines(h), ["remote get-url origin", "remote get-url --push --all origin"]);
    assert.deepEqual(h.calls.exec, []);
    assert.equal(h.calls.log.join("\n").includes("pw-0123"), false);
    done(h);
  }
  const h = releaseHarness({ pushUrls: `${good}\ngit@github.com:hakienit/test-bench.git` });
  await release(h, ["0.1.0-rc.8", "--yes"]);
  assert.equal(pushes(h).length, 1);
  done(h);
});

test("pnpm release stops on an existing tag before any worktree, and on an explicit version that is not higher than a final", async () => {
  const h = releaseHarness();
  await assert.rejects(release(h, ["0.1.0-rc.7", "--yes"]), { message: "Tag v0.1.0-rc.7 already exists; pick another version." });
  assert.equal(h.calls.dirs.length, 0);
  assert.deepEqual(pushes(h), []);
  const final = releaseHarness({ tags: { ...OLD_TAGS, "v0.1.0": "t9" } });
  await assert.rejects(release(final, ["0.0.9", "--yes"]), /not higher than the released v0\.1\.0/);
  assert.equal(final.calls.dirs.length, 0);
  assert.deepEqual(pushes(final), []);
  for (const x of [h, final]) done(x);
});

test("pnpm release: any answer but y or yes deletes the tag and pushes nothing", async () => {
  for (const answer of ["", "n", "no", "yep", "y es", "Nope"]) {
    const h = releaseHarness({ answer });
    await assert.rejects(release(h, ["0.1.0-rc.8"]), { message: "Cancelled; nothing was pushed." }, JSON.stringify(answer));
    assert.deepEqual(pushes(h), [], JSON.stringify(answer));
    assert.ok(gitLines(h).includes("tag -d v0.1.0-rc.8"));
    assert.equal(h.state.tags["v0.1.0-rc.8"], undefined);
    assert.ok(gitLines(h).includes(`worktree remove --force ${h.calls.dirs[0]}`));
    nothingLeft(h);
    done(h);
  }
  for (const answer of ["y", "yes", " YES \n"]) {
    const h = releaseHarness({ answer });
    await release(h, ["0.1.0-rc.8"]);
    assert.equal(pushes(h).length, 1, JSON.stringify(answer));
    done(h);
  }
});

test("pnpm release: a refused push deletes the tag and says to run it again", async () => {
  const h = releaseHarness({ failPush: true });
  await assert.rejects(release(h, ["0.1.0-rc.8", "--yes"]), { message: "The push was refused (origin/main may have moved); nothing was pushed. Run pnpm release again." });
  assert.deepEqual(pushes(h), [PUSH_LINE("v0.1.0-rc.8")]);
  assert.ok(gitLines(h).includes("tag -d v0.1.0-rc.8"));
  assert.equal(h.state.tags["v0.1.0-rc.8"], undefined);
  assert.ok(!h.calls.log.includes(WORKFLOW));
  nothingLeft(h);
  done(h);
});

test("pnpm release: a guard hit stops before the commit, the tag and the push, and prints no name", async () => {
  const h = releaseHarness({ guardHit: true });
  await assert.rejects(release(h, ["0.1.0-rc.8", "--yes"]), /Coupling guard failed.*coupling: CHANGELOG\.md:7/s);
  assert.equal(h.calls.commits.length, 0);
  assert.ok(gitLines(h).every((line) => !line.startsWith("tag -a") && !line.startsWith("push") && !line.startsWith("commit")));
  assert.ok(gitLines(h).includes(`worktree remove --force ${h.calls.dirs[0]}`));
  nothingLeft(h);
  done(h);
});

test("pnpm release: a failed commit pushes nothing and leaves no tag", async () => {
  const h = releaseHarness({ failCommit: true });
  await assert.rejects(release(h, ["0.1.0-rc.8", "--yes"]), /Cannot commit the version bump.*nothing was pushed/);
  assert.ok(gitLines(h).every((line) => !line.startsWith("tag -a") && !line.startsWith("push")));
  nothingLeft(h);
  done(h);
});

test("pnpm release: a signal while it asks removes the worktree and the tag, and exits with the signal's code", async () => {
  const h = releaseHarness();
  const realExit = process.exit;
  const exits = [];
  h.deps.confirm = async () => {
    process.exit = (code) => exits.push(code);
    try {
      process.emit("SIGTERM");
    } finally {
      process.exit = realExit;
    }
    return "n";
  };
  await assert.rejects(release(h, ["0.1.0-rc.8"]), /Cancelled/);
  assert.deepEqual(exits, [143]);
  assert.ok(gitLines(h).includes("tag -d v0.1.0-rc.8"));
  assert.deepEqual(pushes(h), []);
  nothingLeft(h);
  done(h);
});

test("pnpm release holds no GitLab or HTTP code of its own and never reads a token", () => {
  const text = readFileSync(new URL("release-mac.mjs", import.meta.url), "utf8");
  for (const word of ["fetch(", "https.request", "http.request", "process.env.GH_TOKEN", "process.env.GITHUB_TOKEN", "Authorization"]) assert.ok(!text.includes(word), word);
});

test("--local with a tag: no push, no token; the dmg of an existing tag is copied to Downloads with its SHA-256", async () => {
  const h = harness({ tags: { "v0.1.0": "t1" } });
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
  assert.ok(gitLines(h).every((line) => !line.startsWith("push") && !line.startsWith("commit") && !line.startsWith("remote")));
  assert.ok(h.calls.exec.every((call) => !call.args.includes("--release-source")));
  const target = join(h.deps.home, "Downloads", "test-bench-0.1.0-macos-arm64.dmg");
  assert.equal(readFileSync(target, "utf8"), "dmg");
  assert.ok(h.calls.log.includes(`SHA-256: ${createHash("sha256").update("dmg").digest("hex")}`));
  assert.equal(h.calls.log.filter((line) => line.startsWith("Notice: building with no release source")).length, 1);
  assert.ok(gitLines(h).includes(`worktree remove --force ${h.calls.dirs[0]}`));
  nothingLeft(h);
  done(h);
});

const MAIN_COMMIT = "0123456789abcdef0123456789abcdef01234567";

function mainBuild(overrides = {}) {
  const h = harness({ main: MAIN_COMMIT, ...overrides });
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

test("--local with no version: builds the origin/main commit with Install and Build only, no release source, writes the folder", async () => {
  const h = mainBuild({ env: { MY_TOKEN: TOKEN } });
  await run(["--local"], h.deps);
  const lines = gitLines(h);
  assert.ok(lines.every((line) => !line.startsWith("push") && !line.startsWith("tag v") && !line.startsWith("commit") && !line.startsWith("remote")));
  assert.ok(lines.includes(`worktree add --detach ${h.calls.dirs[0]} ${MAIN_COMMIT}`));
  assert.ok(lines.includes(`worktree remove --force ${h.calls.dirs[0]}`));
  const built = h.calls.exec.slice(1);
  assert.deepEqual(built.map((call) => call.args[0]), ["install", "scripts/desktop-package.mjs"]);
  assert.deepEqual(built[1].args.slice(1), ["--installer", "--target", "darwin-arm64", "--label", "0.1.0"]);
  for (const call of built) assert.equal(call.options.env.MY_TOKEN, undefined);
  const folder = join(h.deps.home, "Downloads", "test-bench-0.1.0-0123456");
  const sha256 = createHash("sha256").update("dmg").digest("hex");
  assert.equal(readFileSync(join(folder, "test-bench-0.1.0-macos-arm64.dmg"), "utf8"), "dmg");
  assert.deepEqual(parseSums(readFileSync(join(folder, "SHA256SUMS"), "utf8")), [{ sha256, name: "test-bench-0.1.0-macos-arm64.dmg" }]);
  assert.equal(h.calls.log.filter((line) => line.startsWith("Notice: building with no release source")).length, 1);
  assert.deepEqual(h.calls.log.slice(-4), [
    `Local build of origin/main, not uploaded: ${join(folder, "test-bench-0.1.0-macos-arm64.dmg")}`, `Commit: ${MAIN_COMMIT}`,
    "Release source: none (the update check is not configured)", `SHA-256: ${sha256}`,
  ]);
  nothingLeft(h);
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
    } catch {
      return false;
    }
    // A killed process whose parent is gone stays a zombie where PID 1 never reaps (a CI container); it is dead.
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
    } catch {
      return true;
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

test("--local refusals are one clear line each: not a Mac, no pnpm", async () => {
  const mac = harness({ platform: "linux-x64" });
  await assert.rejects(run(["--local", "0.1.0"], mac.deps), /Apple silicon Mac/);
  assert.equal(mac.calls.git.length, 0);

  const noPnpm = harness();
  noPnpm.deps.exec = async () => {
    throw new Error("cannot start pnpm");
  };
  await assert.rejects(run(["--local", "0.1.0"], noPnpm.deps), /corepack enable/);
  for (const h of [mac, noPnpm]) done(h);
});
