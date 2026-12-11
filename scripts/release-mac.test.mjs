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
const NO_PUBLISH = "pnpm release publishes through GitHub Actions from TB-094b on; until then use pnpm release --local <version> for an existing tag, or pnpm release --local for origin/main.";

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

// git answers from `state`; exec records every call; the folders are real temp folders.
function harness(overrides = {}) {
  const base = mkdtempSync(join(tmpdir(), "tb-release-"));
  const state = { tags: {}, main: "m1", files: FILES, platform: "darwin-arm64", env: {}, ...overrides };
  const calls = { git: [], exec: [], log: [], dirs: [] };
  let dirCount = 0;
  const git = (args, cwd) => {
    calls.git.push({ args, cwd });
    const line = args.join(" ");
    if (line === "rev-parse --verify --quiet refs/remotes/origin/main^{commit}") return state.main;
    if (args[0] === "show") return state.files["apps/desktop/package.json"];
    if (args[0] === "rev-parse" && args[3]?.startsWith("refs/tags/")) return state.tags[args[3].slice(10, -9)] ?? null;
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
  };
  return { deps, calls, state, base };
}

const gitLines = (h) => h.calls.git.map(({ args }) => args.join(" "));
const done = (h) => rmSync(h.base, { recursive: true, force: true });
const nothingLeft = (h) => assert.ok(h.calls.dirs.every((dir) => !existsSync(dir)), "a temp folder was left behind");

test("without --local it refuses with one line, before any git call or child process", async () => {
  for (const args of [[], ["0.1.0"], ["0.1.0", "--yes"], ["--rc"], ["--minor", "--yes"], ["0.1.0-rc.1", "--notes", "n.md"]]) {
    const h = harness({ env: { MY_TOKEN: TOKEN } });
    await assert.rejects(run(args, h.deps), { message: NO_PUBLISH }, JSON.stringify(args));
    assert.deepEqual(h.calls.git, [], JSON.stringify(args));
    assert.deepEqual(h.calls.exec, [], JSON.stringify(args));
    assert.deepEqual(h.calls.dirs, []);
    done(h);
  }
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

test("refusals are one clear line each: not a Mac, no pnpm", async () => {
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
