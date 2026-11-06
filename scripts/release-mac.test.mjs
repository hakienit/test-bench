import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyKey, checkPlatform, cleanEnv, downloadLinks, parseRelease, run, steps, tailLines } from "./release-mac.mjs";

const TOKEN = "glpat-SECRET-0123456789";

test("parseRelease takes one X.Y.Z or X.Y.Z-rc.N and the --local flag, nothing else", () => {
  assert.deepEqual(parseRelease(["0.1.0-rc.2"]), { version: "0.1.0-rc.2", tag: "v0.1.0-rc.2", local: false });
  assert.deepEqual(parseRelease(["--local", "1.2.3"]), { version: "1.2.3", tag: "v1.2.3", local: true });
  for (const bad of [[], ["1.2.3", "1.2.4"], ["v1.2.3"], ["1.2"], ["1.2.3-beta.1"], ["1.2.3-rc"], ["1.2.3/../x"], ["--remote", "1.2.3"]]) {
    assert.throws(() => parseRelease(bad), Error, JSON.stringify(bad));
  }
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
    PATH: "/bin", HOME: "/h", GITLAB_TOKEN: TOKEN, INIT_CWD: "/x", npm_execpath: "/pnpm.cjs", npm_package_json: "/x/package.json", NPM_CONFIG_X: "1", npm_config_y: "2",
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

// A fake machine: git answers from a table, exec records every call (and can fail or write the dmg).
function harness({ failBuild = false, env = {}, remote = "git@git.example.test:group/test-bench.git", tag = "abc123", platform = "darwin-arm64" } = {}) {
  const base = mkdtempSync(join(tmpdir(), "tb-release-mac-"));
  const dir = join(base, "wt");
  mkdirSync(dir);
  const home = join(base, "home");
  const calls = { git: [], exec: [], log: [] };
  const deps = {
    platform, env, home,
    makeDir: () => dir,
    log: (line) => calls.log.push(line),
    askToken: async () => TOKEN,
    git: (args) => {
      calls.git.push(args);
      if (args[0] === "rev-parse") return tag;
      if (args[0] === "remote") return remote;
      return "";
    },
    exec: async (command, args, options) => {
      calls.exec.push({ command, args, options });
      if (command === "pnpm" && args[0] === "--version") return "9.15.9";
      if (failBuild && args.includes("mac")) throw new Error(`Release build failed (exit 1). Last lines:\nrequest with ${TOKEN} refused`);
      if (args.includes("--installer")) {
        mkdirSync(join(dir, "apps", "desktop", "dist", "app"), { recursive: true });
        writeFileSync(join(dir, "apps", "desktop", "dist", "app", "test-bench-0.1.0-macos-arm64.dmg"), "dmg");
      }
      return "";
    },
  };
  return { deps, calls, dir, base };
}

test("default mode: fetch, worktree of the tag, the tag's own mac step with the token only in its env, links, worktree removed", async () => {
  const h = harness();
  await run(["0.1.0"], h.deps);
  assert.deepEqual(h.calls.git[0], ["fetch", "--tags", "origin"]);
  assert.ok(h.calls.git.some((args) => args.join(" ") === `worktree add --detach ${h.dir} v0.1.0`));
  assert.ok(h.calls.git.some((args) => args.join(" ") === `worktree remove --force ${h.dir}`));
  const release = h.calls.exec.find((call) => call.args.includes("mac"));
  assert.deepEqual(release.args, ["scripts/desktop-release.mjs", "mac", "--tag", "v0.1.0"]);
  assert.equal(release.options.cwd, h.dir);
  assert.equal(release.options.env.GITLAB_TOKEN, TOKEN);
  for (const call of h.calls.exec) {
    if (call !== release) assert.equal(call.options.env.GITLAB_TOKEN, undefined);
    assert.ok(![call.command, ...call.args].join(" ").includes(TOKEN), "token in argv");
  }
  assert.ok(!JSON.stringify(h.calls.git).includes(TOKEN));
  assert.ok(!h.calls.log.join("\n").includes(TOKEN), "token in output");
  assert.ok(h.calls.log.some((line) => line.includes("https://git.example.test/api/v4/projects/group%2Ftest-bench/packages/generic/test-bench-desktop/0.1.0/test-bench-0.1.0-macos-arm64.dmg")));
  assert.equal(existsSync(h.dir), false);
  rmSync(h.base, { recursive: true, force: true });
});

test("default mode: a token in the environment is used without asking, and still never reaches output or argv", async () => {
  const h = harness({ env: { GITLAB_TOKEN: TOKEN, PATH: "/bin" } });
  h.deps.askToken = async () => assert.fail("asked although GITLAB_TOKEN is set");
  await run(["0.1.0-rc.1"], h.deps);
  assert.equal(h.calls.exec.find((call) => call.args.includes("mac")).options.env.GITLAB_TOKEN, TOKEN);
  assert.ok(!h.calls.log.join("\n").includes(TOKEN));
  rmSync(h.base, { recursive: true, force: true });
});

test("default mode: a failed build keeps its last lines, hides the token, and still removes the worktree", async () => {
  const h = harness({ failBuild: true });
  await assert.rejects(run(["0.1.0"], h.deps), (error) => {
    assert.match(error.message, /^Release build failed \(exit 1\)\. Last lines:\nrequest with \[token\] refused$/);
    return true;
  });
  assert.ok(h.calls.git.some((args) => args.join(" ") === `worktree remove --force ${h.dir}`));
  assert.equal(existsSync(h.dir), false);
  rmSync(h.base, { recursive: true, force: true });
});

test("--local: no token asked, no release step, dmg copied to Downloads with its SHA-256", async () => {
  const h = harness();
  h.deps.askToken = async () => assert.fail("asked for a token in --local mode");
  await run(["--local", "0.1.0"], h.deps);
  assert.deepEqual(h.calls.exec.map((call) => call.args[0]).slice(1), ["scripts/desktop-release.mjs", "install", "scripts/desktop-package.mjs"]);
  assert.ok(h.calls.exec.every((call) => !call.args.includes("mac") && call.options.env?.GITLAB_TOKEN === undefined));
  const target = join(h.deps.home, "Downloads", "test-bench-0.1.0-macos-arm64.dmg");
  assert.equal(readFileSync(target, "utf8"), "dmg");
  assert.ok(h.calls.log.some((line) => line.includes(target)));
  assert.ok(h.calls.log.includes(`SHA-256: ${createHash("sha256").update("dmg").digest("hex")}`));
  rmSync(h.base, { recursive: true, force: true });
});

test("refusals are one clear line each and leave no worktree behind", async () => {
  const mac = harness({ platform: "linux-x64" });
  await assert.rejects(run(["0.1.0"], mac.deps), /Apple silicon Mac/);
  assert.equal(mac.calls.git.length, 0);

  const noTag = harness({ tag: null });
  await assert.rejects(run(["0.1.0"], noTag.deps), /^Error: Tag v0\.1\.0 does not exist on origin/);
  assert.ok(!noTag.calls.git.some((args) => args[0] === "worktree"));

  const noPnpm = harness();
  noPnpm.deps.exec = async () => {
    throw new Error("cannot start pnpm");
  };
  await assert.rejects(run(["0.1.0"], noPnpm.deps), /corepack enable/);
  for (const h of [mac, noTag, noPnpm]) rmSync(h.base, { recursive: true, force: true });
});
