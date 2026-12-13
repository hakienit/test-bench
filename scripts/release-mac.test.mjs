import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import {
  checkExplicit, checkPlatform, cleanEnv, exec as realExec, nextVersion, parseRelease, releaseSubjects, run, steps, tailLines,
} from "./release-mac.mjs";
import { installerFileName } from "./desktop-package.mjs";
import { parseSums } from "./desktop-release.mjs";
import { gitBlobSha, notesFor } from "./release-publish.mjs";
import * as mac from "./release-mac.mjs";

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

test("cleanEnv drops every token-like variable, every GH_* and GITHUB_* name, the npm_* variables of the pnpm run, and keeps npm_execpath and the rest", () => {
  assert.deepEqual(cleanEnv({
    PATH: "/bin", HOME: "/h", MY_TOKEN: TOKEN, GH_TOKEN: "gh", GITHUB_TOKEN: "gh2", AWS_SECRET_ACCESS_KEY: "s", DB_PASSWORD: "p", vault_passphrase: "q",
    INIT_CWD: "/x", npm_execpath: "/pnpm.cjs", npm_package_json: "/x/package.json", NPM_CONFIG_X: "1", npm_config_y: "2",
  }), { PATH: "/bin", HOME: "/h", npm_execpath: "/pnpm.cjs" });
});

test("TB-094c C2: cleanEnv also drops GH_HOST, GITHUB_SHA and any case of them, but not names that only start alike", () => {
  assert.deepEqual(cleanEnv({
    GH_HOST: "h", GITHUB_SHA: "s", GITHUB_ACTIONS: "true", gh_repo: "r", Github_Actor: "a", GH_CONFIG_DIR: "/c", PATH: "/bin", GHOST: "kept", GITHUBX: "kept", MIGH_X: "kept", XGH_Y: "kept",
  }), { PATH: "/bin", GHOST: "kept", GITHUBX: "kept", MIGH_X: "kept", XGH_Y: "kept" });
});

test("TB-094c C2: TOOLS lists gh, pnpm, hdiutil, codesign, plutil and lipo in that order, each with its message", () => {
  assert.deepEqual(mac.TOOLS, [
    ["gh", "gh not found; install the GitHub CLI (brew install gh), then run gh auth login as hakienit."],
    ["pnpm", "pnpm not found; run `corepack enable` once, then run this again."],
    ["hdiutil", "hdiutil not found; it is part of macOS, so check that /usr/bin is on PATH."],
    ["codesign", "codesign not found; it is part of macOS, so check that /usr/bin is on PATH."],
    ["plutil", "plutil not found; it is part of macOS, so check that /usr/bin is on PATH."],
    ["lipo", "lipo not found; install the Xcode Command Line Tools with xcode-select --install."],
  ]);
});

test("TB-094c C2: ciState is null for a completed success of the newest run, else missing, the status, or the conclusion", () => {
  const latest = (status, conclusion) => ({ workflow_runs: [{ status, conclusion }] });
  assert.equal(mac.ciState(latest("completed", "success")), null);
  assert.equal(mac.ciState({ workflow_runs: [{ status: "completed", conclusion: "success" }, { status: "completed", conclusion: "failure" }] }), null, "only the newest run counts");
  assert.equal(mac.ciState({ workflow_runs: [{ status: "completed", conclusion: "failure" }, { status: "completed", conclusion: "success" }] }), "failure");
  assert.equal(mac.ciState({ workflow_runs: [] }), "missing");
  assert.equal(mac.ciState({}), "missing");
  assert.equal(mac.ciState(latest("in_progress", null)), "in_progress");
  assert.equal(mac.ciState(latest("queued", null)), "queued");
  assert.equal(mac.ciState(latest("in_progress", "success")), "in_progress", "the status wins while it is not completed");
  for (const conclusion of ["failure", "cancelled", "timed_out", "skipped", "action_required"]) assert.equal(mac.ciState(latest("completed", conclusion)), conclusion);
});

test("TB-094c C2: remoteHolds reads the sha of origin's main and of the peeled tag, and nothing from a longer name", () => {
  const sha = (c) => c.repeat(40);
  const tag = "v0.2.0-rc.1";
  const text = [`${sha("a")}\trefs/heads/main`, `${sha("b")}\trefs/tags/${tag}`, `${sha("c")}\trefs/tags/${tag}^{}`].join("\n");
  assert.deepEqual(mac.remoteHolds({ lsRemote: text, tag }), { main: sha("a"), peeled: sha("c") });
  assert.deepEqual(mac.remoteHolds({ lsRemote: `${sha("a")}\trefs/heads/main\n${sha("b")}\trefs/tags/${tag}`, tag }), { main: sha("a"), peeled: undefined }, "a lightweight tag has no peeled line");
  const others = [`${sha("d")}\trefs/heads/main2`, `${sha("e")}\trefs/tags/${tag}0^{}`, `${sha("f")}\trefs/tags/x${tag}^{}`, `${sha("1")}\trefs/heads/feature/main`].join("\n");
  assert.deepEqual(mac.remoteHolds({ lsRemote: others, tag }), { main: undefined, peeled: undefined });
  assert.deepEqual(mac.remoteHolds({ lsRemote: "", tag }), { main: undefined, peeled: undefined });
});

test("TB-094c C2: formatSize is megabytes with one decimal, and RELEASE_SOURCE is the releases API of hakienit", () => {
  assert.equal(mac.formatSize(1_234_567), "1.2 MB");
  assert.equal(mac.formatSize(0), "0.0 MB");
  assert.equal(mac.formatSize(95_000_000), "95.0 MB");
  assert.equal(mac.formatSize(99_960_000), "100.0 MB");
  assert.equal(mac.RELEASE_SOURCE, "https://api.github.com/repos/hakienit/test-bench-releases");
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
const ORIGIN_MAIN = "0123456789abcdef0123456789abcdef01234567";
const SRC = "hakienit/test-bench";
const REL = "hakienit/test-bench-releases";
const R = `/repos/${REL}`;
const HOP_HOST = "release-assets.example.test";
const INSTALL_COMMIT = "1234567890abcdef1234567890abcdef12345678";
// What `gh auth token` answers: built from parts, never typed whole.
const GH_TOKEN = ["gh", "o", "_", "Z".repeat(36)].join("");
// The install script of the release commit (the worktree), deliberately unlike the one in this repository.
const WORKTREE_INSTALL = "#!/bin/bash\n# the install script as it is in the release commit\n";
const DMG = Buffer.alloc(1_234_567, 100); // formatSize gives "1.2 MB"
const DMG_SHA = createHash("sha256").update(DMG).digest("hex");
const PLIST = join("Test Bench.app", "Contents", "Info.plist");
const RELEASE_SOURCE_LITERAL = "https://api.github.com/repos/hakienit/test-bench-releases";

// git, gh, has, fetch and the children answer from `state`; calls records everything; the folders are real temp folders.
// gh, has and fetch are tripwires here: `macHarness` gives them answers, and a `--local` run must never call them (criterion 31).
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
    if (line === "remote get-url origin") return (state.built && Object.hasOwn(state, "originLate") ? state.originLate : state.origin) ?? "https://github.com/hakienit/test-bench.git";
    if (line === "remote get-url --push --all origin") return (state.built && Object.hasOwn(state, "pushUrlsLate") ? state.pushUrlsLate : state.pushUrls ?? state.origin) ?? "https://github.com/hakienit/test-bench.git";
    if (line === "ls-files -v -- scripts/") return Object.hasOwn(state, "scriptsFlags") ? state.scriptsFlags : "H scripts/a.mjs\nH scripts/b.mjs";
    if (line === "rev-parse HEAD") return state.built && state.headDrift ? state.headDrift : state.committed ? RELEASE_COMMIT : state.main;
    if (line === "status --porcelain --untracked-files=no") return Object.hasOwn(state, "status") ? state.status : "";
    if (line === "diff --name-only refs/remotes/origin/main -- scripts/") return Object.hasOwn(state, "scriptsDiff") ? state.scriptsDiff : "";
    if (line === "ls-files --others --exclude-standard -- scripts/") return Object.hasOwn(state, "scriptsUntracked") ? state.scriptsUntracked : "";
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
      state.committed = !state.failCommit;
      return state.failCommit ? null : "";
    }
    if (args[0] === "push") return state.failPush ? null : "";
    if (args[0] === "ls-remote") {
      if (Object.hasOwn(state, "lsRemote")) return state.lsRemote;
      const tag = args[3].slice("refs/tags/".length);
      const commit = state.tags[tag];
      return [
        `${state.remoteMain ?? commit}\trefs/heads/main`, `${"a".repeat(40)}\trefs/tags/${tag}`,
        ...(state.remotePeeled === null ? [] : [`${state.remotePeeled ?? commit}\trefs/tags/${tag}^{}`]),
      ].join("\n");
    }
    if (line === "fetch origin main") return state.failFetchMain ? null : "";
    if (args[0] === "merge-base") return state.ancestor === false ? null : "";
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
    gh: () => assert.fail("gh was called"),
    has: () => assert.fail("has was called"),
    fetch: () => assert.fail("the GitHub API was called"),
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

// ---- pnpm release (no --local): checks, bump, build, self-check, ask, one atomic push, proof, publish ----

const PUSH_LINE = (tag, commit = RELEASE_COMMIT) => `push --atomic --no-verify origin ${commit}:refs/heads/main refs/tags/${tag}`;
const OLD_TAGS = Object.fromEntries(RCS.map((tag) => [tag, "t1"]));
const TAG = "v0.2.0-rc.1";
const VER = "0.2.0-rc.1";
const NAME = installerFileName("darwin-arm64", VER);
const AUTH_TOKEN = "gh auth token --hostname github.com";
const PROMPT = `Push fedcba9 to main and the tag ${TAG} to origin, then publish ${NAME} (1.2 MB, SHA-256 ${DMG_SHA}) to hakienit/test-bench-releases? [y/N] `;
const status = (code) => Response.json({ message: "no" }, { status: code });

// A fake of GitHub's two hosts for the publish step, as in release-publish.test.mjs (a test file cannot be imported, so a trimmed copy).
function githubFake(state, calls) {
  const assets = new Map();
  const names = new Map();
  return async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const raw = init.body === undefined || init.body === null ? Buffer.alloc(0) : Buffer.from(init.body);
    const call = {
      n: calls.fetch.length + 1, method, url: url.href, host: url.host, path: url.pathname + url.search,
      headers: Object.fromEntries(new Headers(init.headers ?? {})), raw, json: () => JSON.parse(raw.toString("utf8")),
    };
    calls.fetch.push(call);
    calls.all.push(`fetch ${method} ${call.host}${call.path}`);
    const custom = state.respond?.(call);
    if (custom) return custom;
    const json = (body, code = 200) => Response.json(body, { status: code });
    const contents = state.contents ?? { status: 404 };
    if (url.host === "api.github.com" && url.pathname === `${R}/releases` && method === "GET") return json(state.gh?.releases ?? []);
    if (url.pathname.startsWith(`${R}/git/ref/tags/`)) return json({ message: "Not Found" }, 404);
    if (url.pathname === `${R}/contents/install.sh` && method === "GET") return contents.status === 200 ? json({ sha: contents.sha }) : json({ message: "Not Found" }, 404);
    if (url.pathname === `${R}/contents/install.sh` && method === "PUT") return json({ commit: { sha: INSTALL_COMMIT } }, contents.status === 200 ? 200 : 201);
    if (url.pathname === `${R}/git/ref/heads/main`) return json({ object: { sha: "9".repeat(40) } });
    if (url.pathname === `${R}/releases` && method === "POST") {
      state.release = call.json();
      return json({ id: 4242 }, 201);
    }
    if (method === "GET" && url.host === "api.github.com" && url.pathname === `${R}/releases/4242/assets`) {
      return json([...assets].map(([id, bytes]) => ({ id, name: names.get(id), state: "uploaded", size: bytes.length })));
    }
    if (url.pathname === `${R}/releases/4242/assets` && url.host === "uploads.github.com") {
      const id = 501 + assets.size;
      assets.set(id, raw);
      names.set(id, url.searchParams.get("name"));
      return json({ id }, 201);
    }
    const asset = new RegExp(`^${R}/releases/assets/(\\d+)$`).exec(url.pathname);
    if (asset && method === "DELETE" && url.host === "api.github.com") {
      assets.delete(Number(asset[1]));
      names.delete(Number(asset[1]));
      return new Response(null, { status: 204 });
    }
    if (asset && url.host === "api.github.com") return new Response(null, { status: 302, headers: { location: `https://${HOP_HOST}/${asset[1]}` } });
    if (url.host === HOP_HOST) return new Response(assets.get(Number(url.pathname.slice(1))), { status: 200 });
    if (url.pathname === `${R}/releases/4242` && method === "PATCH") return json({ id: 4242 });
    return json({ message: `fake API has no answer for ${method} ${url.href}` }, 500);
  };
}

// The Mac: gh answers like the real one for a healthy account (stdout with the trailing newline gh prints), `has` finds every tool,
// the children build a dmg and answer the self-check from `state`. `state.gh` replaces single answers; see ghDefaults.
function macHarness(overrides = {}) {
  const h = harness({
    main: ORIGIN_MAIN, tags: { ...OLD_TAGS }, env: { PATH: "/usr/bin" },
    files: { ...FILES, "scripts/install-mac.sh": WORKTREE_INSTALL },
    log: "feat(ui): a thing\nfix: another\nchore(release): v0.1.0-rc.7\nMerge x\n", ...overrides,
  });
  const { state, calls, deps } = h;
  Object.assign(calls, { gh: [], has: [], fetch: [], mounts: [], detaches: [], sleeps: [] });
  // The publish step waits between attempts through this: no test waits (TB-094d).
  deps.sleep = async (ms) => { calls.sleeps.push(ms); };
  const ghState = { logged: 0, login: "hakienit\n", push: { [SRC]: "true\n", [REL]: "true\n" }, runs: { workflow_runs: [{ status: "completed", conclusion: "success" }] }, releases: [], refs: [], token: `${GH_TOKEN}\n`, failApi: {}, ...state.gh };
  state.gh = ghState;
  deps.has = (tool) => {
    calls.has.push(tool);
    return !(state.missing ?? []).includes(tool);
  };
  deps.gh = (args) => {
    calls.gh.push(args);
    const line = args.join(" ");
    calls.all.push(`gh ${line}`);
    const out = (stdout, code = 0) => ({ status: code, stdout });
    if (line === "auth status --hostname github.com") return out("", ghState.logged);
    if (line === "auth token --hostname github.com") return ghState.tokenStatus ? out("", ghState.tokenStatus) : out(ghState.token);
    if (args[0] !== "api") throw new Error(`unexpected gh call: ${line}`);
    const [, path, jq, jqText] = args;
    const key = path.split("?")[0];
    if (ghState.failApi[key] !== undefined) return out("", ghState.failApi[key]);
    if (path === "user" && jq === "--jq" && jqText === ".login") return out(ghState.login);
    for (const repo of [SRC, REL]) if (path === `repos/${repo}` && jq === "--jq" && jqText === ".permissions.push") return out(ghState.push[repo]);
    if (path === `repos/${SRC}/actions/workflows/ci.yml/runs?head_sha=${state.main}&branch=main&event=push&per_page=1` && args.length === 2) return out(JSON.stringify(ghState.runs));
    if (path === `repos/${REL}/releases?per_page=100` && args.length === 2) return out(JSON.stringify(ghState.releases));
    if (path.startsWith(`repos/${REL}/git/matching-refs/tags/v`) && args.length === 2) return out(JSON.stringify(ghState.refs));
    throw new Error(`unexpected gh call: ${line}`);
  };
  deps.fetch = githubFake(state, calls);
  deps.exec = async (command, args, options) => {
    calls.exec.push({ command, args, options });
    calls.all.push(`exec ${args[0]}`);
    if (args[0] === "scripts/coupling-guard.mjs" && state.guardHit) throw new Error("Coupling guard failed (exit 1). Last lines:\ncoupling: CHANGELOG.md:7");
    if (command === "pnpm") return "9.15.9";
    if (args.includes("--installer")) {
      if (state.failBuild) throw new Error("Build failed (exit 1). Last lines:\nhdiutil refused");
      const dmg = join(options.cwd, "apps", "desktop", "dist", "app", installerFileName("darwin-arm64", args[args.indexOf("--label") + 1]));
      mkdirSync(join(dmg, ".."), { recursive: true });
      writeFileSync(dmg, DMG);
      state.built = true;
      return "";
    }
    if (command === "hdiutil" && args[0] === "attach") {
      const mnt = args[args.indexOf("-mountpoint") + 1];
      calls.mounts.push(mnt);
      state.dmg = args.at(-1);
      if (!state.noApp) mkdirSync(join(mnt, "Test Bench.app", "Contents"), { recursive: true });
      return "";
    }
    if (command === "hdiutil" && args[0] === "detach") {
      calls.detaches.push(args);
      if (state.failDetach === "all" || (state.failDetach === "first" && !args.includes("-force"))) throw new Error("hdiutil: detach failed");
      rmSync(join(args.at(-1), "Test Bench.app"), { recursive: true, force: true });
      return "";
    }
    if (command === "plutil") {
      const key = args[1];
      const label = /^test-bench-(.*)-macos-arm64\.dmg$/.exec(basename(state.dmg))[1];
      if ((state.plistMissing ?? []).includes(key)) throw new Error("plutil: no value");
      const value = { CFBundleShortVersionString: state.short ?? label.split("-")[0], TestBenchVersionLabel: state.label ?? label, CFBundleExecutable: "Test-Bench-Exe" }[key];
      return `${value}\n`;
    }
    if (command === "lipo") return `${state.archs ?? "arm64"}\n`;
    if (command === "codesign") {
      if (state.signature === "unsigned") throw new Error("codesign: code object is not signed at all");
      return state.signature === "signed" ? "Executable=/x\nAuthority=Developer ID Application: Someone\n" : "Executable=/x\nIdentifier=x\nSignature=adhoc\nTeamIdentifier=not set\n";
    }
    return "";
  };
  return h;
}

// A release makes no request of its own: the injected fetch is the only HTTP, so any call of the global fetch fails the test.
async function noHttp(fn) {
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = () => {
    calls++;
    throw new Error("an HTTP request was made outside the injected fetch");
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
const index = (h, prefix, from = 0) => {
  const at = h.calls.all.findIndex((entry, i) => i >= from && entry.startsWith(prefix));
  assert.ok(at >= 0, `no call starts with "${prefix}" after ${from}: ${h.calls.all.join(" | ")}`);
  return at;
};
const has = (h, prefix) => h.calls.all.some((entry) => entry.startsWith(prefix));
const logsOf = (h) => h.calls.log.join("\n");

/** Criteria 1 to 9: a refusal before anything changes: no worktree, tag, build, push, token or write call, no request. */
function changedNothing(h) {
  assert.equal(h.calls.dirs.length, 0, "a worktree was made");
  assert.deepEqual(h.calls.exec, [], "a child was started");
  assert.deepEqual(pushes(h), []);
  assert.ok(gitLines(h).every((line) => !line.startsWith("tag -a") && !line.startsWith("commit") && !line.startsWith("worktree add")), gitLines(h).join("\n"));
  assert.ok(!has(h, "gh auth token"));
  assert.deepEqual(h.calls.fetch, [], "a request reached GitHub");
  assert.ok(h.calls.gh.every((args) => ["auth", "api"].includes(args[0]) && args.every((arg) => !/^(-X|--method|-f|-F|--field|--raw-field|--input)$/.test(arg))), "gh made a write call");
}

test("TB-094c AC1: on a computer that is not Apple silicon nothing is read or called", async () => {
  for (const platform of ["darwin-x64", "linux-x64", "win32-x64", "linux-arm64"]) {
    const h = macHarness({ platform });
    await assert.rejects(release(h, ["0.2.0-rc.1", "--yes"]), { message: `This builds the Mac installer and runs only on an Apple silicon Mac (this is ${platform}).` }, platform);
    assert.equal(h.calls.git.length, 0, platform);
    assert.deepEqual(h.calls.has, []);
    changedNothing(h);
    done(h);
  }
});

test("TB-094c AC2: each missing tool stops with its own line, the first missing one in order wins, and git is not read yet", async () => {
  const expected = {
    gh: "gh not found; install the GitHub CLI (brew install gh), then run gh auth login as hakienit.",
    pnpm: "pnpm not found; run `corepack enable` once, then run this again.",
    hdiutil: "hdiutil not found; it is part of macOS, so check that /usr/bin is on PATH.",
    codesign: "codesign not found; it is part of macOS, so check that /usr/bin is on PATH.",
    plutil: "plutil not found; it is part of macOS, so check that /usr/bin is on PATH.",
    lipo: "lipo not found; install the Xcode Command Line Tools with xcode-select --install.",
  };
  for (const [tool, message] of Object.entries(expected)) {
    const h = macHarness({ missing: [tool] });
    await assert.rejects(release(h, ["0.2.0-rc.1", "--yes"]), { message }, tool);
    assert.equal(h.calls.git.length, 0, `${tool}: git was read`);
    assert.deepEqual(h.calls.gh, [], `${tool}: gh was called`);
    changedNothing(h);
    done(h);
  }
  const all = macHarness({ missing: Object.keys(expected) });
  await assert.rejects(release(all, ["0.2.0-rc.1", "--yes"]), { message: expected.gh });
  const two = macHarness({ missing: ["lipo", "hdiutil"] });
  await assert.rejects(release(two, ["0.2.0-rc.1", "--yes"]), { message: expected.hdiutil });
  assert.deepEqual(two.calls.has, ["gh", "pnpm", "hdiutil"], "the tools are looked up in the order of the table, and the lookup stops at the first miss");
  for (const x of [all, two]) done(x);
});

test("TB-094c AC3: gh auth status that fails stops with the login line and asks nothing more", async () => {
  const h = macHarness({ gh: { logged: 1 } });
  await assert.rejects(release(h, ["0.2.0-rc.1", "--yes"]), { message: "gh is not logged in; run gh auth login as hakienit." });
  assert.deepEqual(h.calls.gh, [["auth", "status", "--hostname", "github.com"]]);
  changedNothing(h);
  done(h);
});

test("TB-094c AC4: a login other than hakienit stops with the switch line, and gh is never asked to switch", async () => {
  for (const login of ["someone-else\n", "Hakienit\n", "hakienit-bot\n", "\n"]) {
    const h = macHarness({ gh: { login } });
    await assert.rejects(release(h, ["0.2.0-rc.1", "--yes"]), { message: `gh is logged in as ${login.trim()}, not hakienit; run gh auth switch -u hakienit.` }, login);
    assert.ok(h.calls.gh.every((args) => args[1] !== "switch" && args[0] !== "switch"));
    assert.equal(h.calls.gh.length, 2, "status and user only");
    changedNothing(h);
    done(h);
  }
  const ok = macHarness();
  await release(ok, ["0.2.0-rc.1", "--yes"]);
  done(ok);
});

test("TB-094c AC5: no push right on either repository stops with the repository named, the first one first", async () => {
  for (const [repo, push] of [[SRC, { [SRC]: "false\n", [REL]: "true\n" }], [REL, { [SRC]: "true\n", [REL]: "false\n" }], [SRC, { [SRC]: "\n", [REL]: "true\n" }], [SRC, { [SRC]: "null\n", [REL]: "false\n" }], [REL, { [SRC]: "true\n", [REL]: "True\n" }]]) {
    const h = macHarness({ gh: { push } });
    await assert.rejects(release(h, ["0.2.0-rc.1", "--yes"]), { message: `The gh login hakienit cannot push to ${repo}; nothing was changed.` }, JSON.stringify(push));
    changedNothing(h);
    done(h);
  }
});

test("TB-094c AC5: a gh api call that exits non-zero is one line naming the path without its query, nothing changed", async () => {
  const cases = [
    ["user", "gh api user failed (exit 4)"],
    [`repos/${SRC}`, `gh api repos/${SRC} failed (exit 4)`],
    [`repos/${REL}`, `gh api repos/${REL} failed (exit 4)`],
    [`repos/${SRC}/actions/workflows/ci.yml/runs`, `gh api repos/${SRC}/actions/workflows/ci.yml/runs failed (exit 4)`],
    [`repos/${REL}/releases`, `gh api repos/${REL}/releases failed (exit 4)`],
    [`repos/${REL}/git/matching-refs/tags/${TAG}`, `gh api repos/${REL}/git/matching-refs/tags/${TAG} failed (exit 4)`],
  ];
  for (const [path, start] of cases) {
    const h = macHarness({ gh: { failApi: { [path]: 4 } } });
    await assert.rejects(release(h, [VER, "--yes"]), { message: `${start}; check the network and gh auth status; nothing was changed.` }, path);
    changedNothing(h);
    done(h);
  }
});

test("TB-094c AC6: ci that is failed, running, queued or missing on the origin/main head stops with its state; a green one goes on", async () => {
  const ciRun = (status, conclusion) => ({ workflow_runs: [{ status, conclusion }] });
  for (const [runs, state] of [[ciRun("completed", "failure"), "failure"], [ciRun("in_progress", null), "in_progress"], [ciRun("queued", null), "queued"], [ciRun("completed", "cancelled"), "cancelled"], [{ workflow_runs: [] }, "missing"]]) {
    const h = macHarness({ gh: { runs } });
    await assert.rejects(release(h, [VER, "--yes"]), { message: `ci has not passed on origin/main 0123456 (${state}); nothing was changed.` }, state);
    assert.ok(h.calls.gh.some((args) => args.join(" ") === `api repos/${SRC}/actions/workflows/ci.yml/runs?head_sha=${ORIGIN_MAIN}&branch=main&event=push&per_page=1`), "the run of the main head is asked for");
    changedNothing(h);
    done(h);
  }
  const newestOnly = macHarness({ gh: { runs: { workflow_runs: [{ status: "completed", conclusion: "success" }, { status: "completed", conclusion: "failure" }] } } });
  await release(newestOnly, [VER, "--yes"]);
  done(newestOnly);
});

test("TB-094c AC7: a release or a draft of the tag, and a tag ref of exactly that tag, each stop the run before any build step", async () => {
  const cases = [
    ["a published release", { releases: [{ tag_name: "v0.0.9", draft: false }, { tag_name: TAG, draft: false }] }, `release ${TAG} already exists in hakienit/test-bench-releases; nothing was changed`],
    ["a draft", { releases: [{ tag_name: TAG, draft: true }] }, `release ${TAG} already exists in hakienit/test-bench-releases; nothing was changed`],
    ["a tag ref with no release", { refs: [{ ref: `refs/tags/${TAG}` }] }, `tag ${TAG} already exists in hakienit/test-bench-releases; nothing was changed`],
  ];
  for (const [label, gh, message] of cases) {
    const h = macHarness({ gh });
    await assert.rejects(release(h, [VER, "--yes"]), { message }, label);
    changedNothing(h);
    done(h);
  }
  // Another tag with the same prefix, and another release, do not stop it.
  const h = macHarness({ gh: { refs: [{ ref: "refs/tags/v0.2.0-rc.10" }], releases: [{ tag_name: "v0.2.0-rc.10", draft: false }] } });
  await release(h, [VER, "--yes"]);
  done(h);
});

test("TB-094c AC8: a final below the newest published final stops with the TB-094b text, a draft or an rc above it does not", async () => {
  const h = macHarness({ gh: { releases: [{ tag_name: "v0.9.0", draft: false }, { tag_name: "v0.10.0", draft: false }] } });
  await assert.rejects(release(h, ["0.2.0", "--yes"]), { message: "v0.2.0 is lower than v0.10.0, the newest published final in hakienit/test-bench-releases; publish a higher version. Release v0.2.0 was not published." });
  changedNothing(h);
  done(h);
  for (const [version, releases] of [["0.2.0", [{ tag_name: "v0.9.0", draft: true }, { tag_name: "v0.3.0-rc.1", draft: false }]], ["0.2.0-rc.1", [{ tag_name: "v0.9.0", draft: false }]], ["0.10.1", [{ tag_name: "v0.10.0", draft: false }]]]) {
    const ok = macHarness({ gh: { releases } });
    await release(ok, [version, "--yes"]);
    done(ok);
  }
});

test("TB-094c AC9: scripts/ that differs from origin/main (changed, staged or untracked) stops with the pull line; so does a git that fails", async () => {
  for (const overrides of [{ scriptsDiff: "scripts/release-mac.mjs" }, { scriptsDiff: "scripts/a.mjs\nscripts/b.mjs" }, { scriptsUntracked: "scripts/extra.mjs" }, { scriptsDiff: null }, { scriptsUntracked: null }]) {
    const h = macHarness(overrides);
    await assert.rejects(release(h, [VER, "--yes"]), { message: "scripts/ in this checkout differs from origin/main; run git pull and try again; nothing was changed." }, JSON.stringify(overrides));
    changedNothing(h);
    done(h);
  }
  const ok = macHarness({ scriptsDiff: "", scriptsUntracked: "" });
  await release(ok, [VER, "--yes"]);
  assert.ok(gitLines(ok).includes("diff --name-only refs/remotes/origin/main -- scripts/"));
  assert.ok(gitLines(ok).includes("ls-files --others --exclude-standard -- scripts/"));
  done(ok);
});

test("TB-094c AC10: one worktree of origin/main holds the bump, the build, the checks and the publish, and it goes last", async () => {
  const h = macHarness();
  await release(h, [VER, "--yes"]);
  const adds = gitLines(h).filter((line) => line.startsWith("worktree add"));
  const dir = h.calls.dirs[0];
  assert.deepEqual(adds, [`worktree add --detach ${dir} ${ORIGIN_MAIN}`]);
  // Install, then the build with the label and the GitHub release source, in the worktree; no version check, no Apple identity.
  const built = h.calls.exec.filter((call) => call.command === "pnpm" || call.args[0] === "scripts/desktop-package.mjs");
  assert.deepEqual(built.map((call) => [call.command === "pnpm" ? "pnpm" : "node", ...call.args]), [
    ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts"],
    ["node", "scripts/desktop-package.mjs", "--installer", "--target", "darwin-arm64", "--label", VER, "--release-source", "https://api.github.com/repos/hakienit/test-bench-releases"],
  ]);
  assert.equal(built[1].command, process.execPath);
  for (const call of built) assert.equal(call.options.cwd, dir);
  assert.equal(h.calls.commits[0].cwd, dir, "the commit is made in the same worktree");
  assert.ok(h.calls.exec.every((call) => call.args[0] !== "scripts/desktop-release.mjs"), "no version check step: the bump has just written the versions");
  assert.ok(h.calls.exec.every((call) => !call.args.some((arg) => /identity|CSC_|APPLE/i.test(arg))), "no Apple identity");
  assert.ok(index(h, `git worktree remove --force ${dir}`) > index(h, "fetch PATCH"), "the worktree lives until the publish is done");
  nothingLeft(h);
  done(h);
});

test("TB-094c AC10: a final builds with the label X.Y.Z", async () => {
  const h = macHarness();
  await release(h, ["0.2.0", "--yes"]);
  const build = h.calls.exec.find((call) => call.args[0] === "scripts/desktop-package.mjs");
  assert.deepEqual(build.args.slice(-4), ["--label", "0.2.0", "--release-source", RELEASE_SOURCE_LITERAL]);
  done(h);
});

test("TB-094c AC11: no child gets a variable named like a token, secret, password, passphrase, GH_* or GITHUB_*", async () => {
  const env = {
    PATH: "/usr/bin", HOME: "/home/x", GH_TOKEN: "shell-gh", GITHUB_TOKEN: "shell-gh2", MY_SECRET: "s", GH_HOST: "github.example", GITHUB_SHA: "abc",
    gh_repo: "x/y", Github_Actor: "me", DB_PASSWORD: "p", KEY_PASSPHRASE: "q", MY_TOKEN: TOKEN, npm_config_cache: "/c", INIT_CWD: "/x", npm_execpath: "/pnpm.cjs", GHOST: "kept", SSH_AUTH_SOCK: "/tmp/agent.sock",
  };
  const h = macHarness({ env });
  await release(h, [VER, "--yes"]);
  assert.ok(h.calls.exec.length >= 8, `the children: ${h.calls.exec.map((c) => c.args[0]).join(", ")}`);
  for (const { args, options } of h.calls.exec) {
    const names = Object.keys(options.env);
    assert.deepEqual(names.filter((name) => /(TOKEN|SECRET|PASSWORD|PASSPHRASE)/i.test(name) || /^(GH|GITHUB)_/i.test(name)), [], `env of ${args[0]}`);
    assert.equal(options.env.PATH, "/usr/bin", `${args[0]} keeps PATH`);
    assert.equal(options.env.HOME, "/home/x");
    assert.equal(options.env.GHOST, "kept");
    assert.equal(options.env.SSH_AUTH_SOCK, undefined, `${args[0]} gets no SSH agent`);
    assert.equal(options.env.npm_execpath, "/pnpm.cjs");
    assert.equal(options.env.INIT_CWD, undefined);
  }
  assert.ok(h.calls.exec.some((call) => call.args[0] === "scripts/coupling-guard.mjs" && call.options.env.TEST_BENCH_DENYLIST === "private-name\n"));
  done(h);
});

test("TB-094c AC12: gh auth token is called once, after the push proof and the last build and self-check step, and never before", async () => {
  const h = macHarness();
  await release(h, [VER, "--yes"]);
  const tokens = h.calls.all.filter((entry) => entry === AUTH_TOKEN);
  assert.equal(tokens.length, 1);
  const at = h.calls.all.indexOf(AUTH_TOKEN);
  const lastExec = h.calls.all.findLastIndex((entry) => entry.startsWith("exec "));
  assert.ok(at > lastExec, `token at ${at}, last child at ${lastExec}`);
  assert.ok(at > index(h, "git push"), "after the push");
  assert.ok(at > index(h, "git ls-remote"), "after the proof of origin");
  assert.ok(h.calls.all.slice(0, at).every((entry) => !entry.startsWith("fetch ")), "no request to GitHub before the token is read");
  assert.ok(h.calls.all.slice(at + 1).every((entry) => !entry.startsWith("exec ")), "no child after the token is read");
  // The token never goes through a child, a log line or an argument list.
  assert.ok(!JSON.stringify(h.calls.exec).includes(GH_TOKEN));
  assert.ok(!logsOf(h).includes(GH_TOKEN));
  assert.ok(h.calls.gh.filter((args) => args[0] === "api").every((args) => !args.some((arg) => arg.includes(GH_TOKEN))));
  // The publish uses the token for every request to the two API hosts.
  const authed = h.calls.fetch.filter((c) => c.host === "api.github.com" || c.host === "uploads.github.com");
  assert.ok(authed.length >= 8);
  for (const call of authed) assert.equal(call.headers.authorization, `Bearer ${GH_TOKEN}`, `${call.method} ${call.path}`);
  done(h);
});

test("TB-094c AC12: the order of the whole run: checks, bump, build, self-check, tree proof, push, proof, token, publish, clean-up", async () => {
  const h = macHarness();
  await release(h, [VER, "--yes"]);
  const steps = [
    "gh auth status", "gh api user", `gh api repos/${SRC} `, `gh api repos/${REL} `, "git fetch --tags origin", `gh api repos/${SRC}/actions/workflows/ci.yml/runs`,
    "git diff --name-only", "git ls-files --others", `gh api repos/${REL}/releases?per_page=100`, `gh api repos/${REL}/git/matching-refs/tags/${TAG}`,
    "git worktree add", "exec scripts/coupling-guard.mjs", "git commit", `git tag -a ${TAG}`, "exec install", "exec scripts/desktop-package.mjs",
    "exec attach", "exec -extract", "exec -archs", "exec -dv", "exec detach", "git status --porcelain", "git push --atomic", "git ls-remote", AUTH_TOKEN,
    `fetch GET api.github.com${R}/releases?per_page=100`, "fetch PATCH", "git worktree remove",
  ];
  let at = -1;
  for (const step of steps) {
    const next = index(h, step, at + 1);
    assert.ok(next > at, step);
    at = next;
  }
  done(h);
});

test("TB-094c AC13: a version or label other than the release's stops with the two values read, after the mount, before any push", async () => {
  const cases = [
    [{ short: "0.2.1" }, "0.2.1 and 0.2.0-rc.1"],
    [{ label: "0.2.0-rc.2" }, "0.2.0 and 0.2.0-rc.2"],
    [{ short: "9.9.9", label: "9.9.9" }, "9.9.9 and 9.9.9"],
    [{ plistMissing: ["TestBenchVersionLabel"] }, "0.2.0 and none"],
    [{ plistMissing: ["CFBundleShortVersionString"] }, "none and 0.2.0-rc.1"],
    [{ plistMissing: ["CFBundleShortVersionString", "TestBenchVersionLabel"] }, "none and none"],
    [{ short: "0.2.1", archs: "x86_64", signature: "unsigned" }, "0.2.1 and 0.2.0-rc.1"], // the version check comes before the arch check
  ];
  for (const [overrides, said] of cases) {
    const h = macHarness(overrides);
    await assert.rejects(release(h, [VER, "--yes"]), { message: `The built app says ${said}; expected 0.2.0 and ${VER}; nothing was pushed.` }, JSON.stringify(overrides));
    assert.deepEqual(pushes(h), []);
    assert.ok(!has(h, "gh auth token"));
    assert.deepEqual(h.calls.fetch, []);
    assert.equal(h.calls.detaches.length, 1, "the dmg is unmounted");
    assert.ok(gitLines(h).includes(`tag -d ${TAG}`), "the local tag is deleted");
    nothingLeft(h);
    done(h);
  }
  const final = macHarness({ short: "0.2.0", label: "0.2.0-rc.1" });
  await assert.rejects(release(final, ["0.2.0", "--yes"]), { message: "The built app says 0.2.0 and 0.2.0-rc.1; expected 0.2.0 and 0.2.0; nothing was pushed." });
  done(final);
});

test("TB-094c AC13: the dmg is mounted read-only with no Finder window, and the plist is read with plutil, from the app inside", async () => {
  const h = macHarness();
  await release(h, [VER, "--yes"]);
  const dir = h.calls.dirs[0];
  const mnt = h.calls.mounts[0];
  assert.ok(h.calls.dirs.includes(mnt) && mnt !== dir);
  const dmg = join(dir, "apps", "desktop", "dist", "app", NAME);
  const hdiutil = h.calls.exec.filter((call) => call.command === "hdiutil");
  assert.deepEqual(hdiutil[0].args, ["attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mnt, dmg]);
  const plutil = h.calls.exec.filter((call) => call.command === "plutil").map((call) => call.args);
  const plist = join(mnt, PLIST);
  assert.deepEqual(plutil, [
    ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", plist], ["-extract", "TestBenchVersionLabel", "raw", "-o", "-", plist], ["-extract", "CFBundleExecutable", "raw", "-o", "-", plist],
  ]);
  assert.deepEqual(h.calls.exec.find((call) => call.command === "lipo").args, ["-archs", join(mnt, "Test Bench.app", "Contents", "MacOS", "Test-Bench-Exe")]);
  assert.deepEqual(h.calls.exec.find((call) => call.command === "codesign").args, ["-dv", join(mnt, "Test Bench.app")]);
  for (const call of h.calls.exec.filter((c) => ["hdiutil", "plutil", "lipo", "codesign"].includes(c.command))) {
    assert.equal(call.options.quiet, true, `${call.command} is quiet`);
    assert.ok(call.options.what, `${call.command} has a label for its error`);
  }
  done(h);
});

test("TB-094c AC13: a dmg that holds no app stops with its own line, and is unmounted", async () => {
  const h = macHarness({ noApp: true });
  await assert.rejects(release(h, [VER, "--yes"]), { message: "The built dmg holds no app; nothing was pushed." });
  assert.equal(h.calls.detaches.length, 1);
  assert.deepEqual(pushes(h), []);
  nothingLeft(h);
  done(h);
});

test("TB-094c AC14: an app that is not arm64 or not ad-hoc signed stops with the two values read", async () => {
  const cases = [
    [{ archs: "x86_64" }, "x86_64, adhoc"],
    [{ archs: "x86_64 arm64" }, "x86_64 arm64, adhoc"],
    [{ signature: "signed" }, "arm64, signed"],
    [{ signature: "unsigned" }, "arm64, unsigned"],
    [{ archs: "x86_64", signature: "unsigned" }, "x86_64, unsigned"],
  ];
  for (const [overrides, said] of cases) {
    const h = macHarness(overrides);
    await assert.rejects(release(h, [VER, "--yes"]), { message: `The built app is ${said}; expected arm64, adhoc; nothing was pushed.` }, JSON.stringify(overrides));
    assert.deepEqual(pushes(h), []);
    assert.ok(!has(h, "gh auth token"));
    assert.equal(h.calls.detaches.length, 1);
    nothingLeft(h);
    done(h);
  }
});

test("TB-094c AC15: the dmg is detached after a pass and after a failure; a failed detach is forced; a mount point that is not empty is never deleted", async () => {
  const pass = macHarness();
  await release(pass, [VER, "--yes"]);
  assert.deepEqual(pass.calls.detaches, [["detach", pass.calls.mounts[0]]]);
  assert.ok(!existsSync(pass.calls.mounts[0]), "the empty mount point is removed");
  done(pass);
  const fail = macHarness({ short: "0.0.1" });
  await assert.rejects(release(fail, [VER, "--yes"]), /The built app says/);
  assert.deepEqual(fail.calls.detaches, [["detach", fail.calls.mounts[0]]]);
  done(fail);
  const forced = macHarness({ failDetach: "first" });
  await release(forced, [VER, "--yes"]);
  assert.deepEqual(forced.calls.detaches, [["detach", forced.calls.mounts[0]], ["detach", "-force", forced.calls.mounts[0]]]);
  assert.ok(!existsSync(forced.calls.mounts[0]));
  done(forced);
  // Still mounted after both: the folder holds the volume's files. It is never removed recursively.
  const stuck = macHarness({ failDetach: "all" });
  await release(stuck, [VER, "--yes"]).catch(() => {});
  assert.ok(existsSync(join(stuck.calls.mounts[0], "Test Bench.app")), "the files of a mounted volume were deleted");
  assert.deepEqual(stuck.calls.detaches.map((args) => args.includes("-force")), [false, true]);
  done(stuck);
});

test("TB-094c AC16: a worktree whose HEAD moved, or that holds a tracked change, stops before the question with the release commit named", async () => {
  for (const overrides of [{ headDrift: "1".repeat(40) }, { status: " M apps/desktop/package.json" }, { status: "M  CHANGELOG.md" }, { status: null }]) {
    const h = macHarness(overrides);
    await assert.rejects(release(h, [VER]), { message: "The build tree is not the release commit fedcba9; nothing was pushed." }, JSON.stringify(overrides));
    assert.deepEqual(h.calls.prompts, [], "no question");
    assert.deepEqual(pushes(h), []);
    assert.ok(!has(h, "gh auth token"));
    nothingLeft(h);
    done(h);
  }
  const h = macHarness();
  await release(h, [VER, "--yes"]);
  const dir = h.calls.dirs[0];
  const read = h.calls.git.filter((call) => call.cwd === dir).map((call) => call.args.join(" "));
  assert.ok(read.includes("status --porcelain --untracked-files=no"), "the status is read in the worktree");
  assert.ok(read.filter((line) => line === "rev-parse HEAD").length >= 2, "HEAD is read again after the build");
  done(h);
});

test("TB-094c AC17: it asks once, with the commit, tag, dmg name, size and SHA-256, and --yes does not ask", async () => {
  const h = macHarness();
  await release(h, [VER]);
  assert.deepEqual(h.calls.prompts, [PROMPT]);
  assert.match(PROMPT, / \(1\.2 MB, SHA-256 [0-9a-f]{64}\) /);
  assert.deepEqual(pushes(h), [PUSH_LINE(TAG)]);
  done(h);
  const yes = macHarness();
  await release(yes, [VER, "--yes"]);
  assert.deepEqual(yes.calls.prompts, []);
  done(yes);
});

test("TB-094c AC18: any answer but y or yes deletes the local tag and the worktree, prints nothing pushed, and publishes nothing", async () => {
  for (const answer of ["", "n", "no", "yep", "y es", "Nope"]) {
    const h = macHarness({ answer });
    await assert.rejects(release(h, [VER]), { message: "Cancelled; nothing was pushed or published." }, JSON.stringify(answer));
    assert.ok(gitLines(h).includes(`tag -d ${TAG}`));
    assert.equal(h.state.tags[TAG], undefined);
    assert.ok(gitLines(h).includes(`worktree remove --force ${h.calls.dirs[0]}`));
    nothingLeft(h);
    done(h);
  }
  for (const answer of ["y", "yes", " YES \n"]) {
    const h = macHarness({ answer });
    await release(h, [VER]);
    assert.equal(pushes(h).length, 1, JSON.stringify(answer));
    done(h);
  }
});

test("TB-094c AC19: on n it made no push, no gh auth token call, no request and no write call, though everything else ran", async () => {
  const h = macHarness({ answer: "n" });
  await assert.rejects(release(h, [VER]), { message: "Cancelled; nothing was pushed or published." });
  assert.deepEqual(pushes(h), []);
  assert.ok(!has(h, "gh auth token"));
  assert.deepEqual(h.calls.fetch, [], "no request to GitHub at all");
  assert.ok(h.calls.gh.every((args) => !args.some((arg) => /^(-X|--method|-f|-F|--field|--input)$/.test(arg)) && ["auth", "api"].includes(args[0])));
  assert.ok(gitLines(h).every((line) => !/^(push|ls-remote)/.test(line)));
  // The rehearsal ran the whole build and the self-check.
  assert.ok(has(h, "exec scripts/desktop-package.mjs") && has(h, "exec -dv") && has(h, "exec detach"));
  assert.equal(h.calls.prompts.length, 1);
  assert.ok(!logsOf(h).includes("Pushed"));
  nothingLeft(h);
  done(h);
});

test("TB-094c AC20: a refused push deletes the tag, says to run it again, and reads no token and sends no request", async () => {
  const h = macHarness({ failPush: true });
  await assert.rejects(release(h, [VER, "--yes"]), { message: "The push was refused (origin/main may have moved); nothing was pushed or published. Run pnpm release again." });
  assert.deepEqual(pushes(h), [PUSH_LINE(TAG)]);
  assert.ok(gitLines(h).includes(`tag -d ${TAG}`));
  assert.equal(h.state.tags[TAG], undefined);
  assert.ok(!has(h, "gh auth token"));
  assert.deepEqual(h.calls.fetch, []);
  assert.ok(!logsOf(h).includes("Pushed"));
  nothingLeft(h);
  done(h);
});

test("TB-094c AC21: origin that does not hold the commit as the tag stops before the token and any release call", async () => {
  const other = "7".repeat(40);
  const cases = [
    ["the peeled tag is another commit", { remotePeeled: other }],
    ["no peeled line", { remotePeeled: null }],
    ["main is another commit that does not contain it", { remoteMain: other, ancestor: false }],
    ["ls-remote fails", { lsRemote: null }],
    ["ls-remote prints nothing", { lsRemote: "" }],
    ["main moved and the fetch of main fails", { remoteMain: other, failFetchMain: true }],
  ];
  for (const [label, overrides] of cases) {
    const h = macHarness(overrides);
    const error = await release(h, [VER, "--yes"]).then(() => assert.fail(`${label}: it must stop`), (e) => e);
    assert.equal(assertLeft(error.message, {}), `origin does not hold fedcba9 as ${TAG}; nothing was published.`, label);
    assert.ok(!has(h, "gh auth token"), label);
    assert.deepEqual(h.calls.fetch, [], label);
    assert.equal(pushes(h).length, 1);
    assert.ok(!gitLines(h).includes(`tag -d ${TAG}`), "the pushed tag is not touched");
    nothingLeft(h);
    done(h);
  }
  const ls = macHarness();
  await release(ls, [VER, "--yes"]);
  assert.ok(gitLines(ls).includes(`ls-remote origin refs/heads/main refs/tags/${TAG} refs/tags/${TAG}^{}`));
  assert.ok(gitLines(ls).every((line) => !line.startsWith("merge-base") && line !== "fetch origin main"), "main equals the commit: no ancestor check");
  done(ls);
});

test("TB-094c AC21: main that moved on but contains the commit passes after fetching main and the ancestor check", async () => {
  const h = macHarness({ remoteMain: "7".repeat(40) });
  await release(h, [VER, "--yes"]);
  assert.ok(gitLines(h).includes("fetch origin main"));
  assert.ok(gitLines(h).includes(`merge-base --is-ancestor ${RELEASE_COMMIT} refs/remotes/origin/main`));
  assert.ok(has(h, "fetch PATCH"), "it published");
  done(h);
});

test("TB-094c AC26: the install.sh it commits and the notes it uploads come from the worktree, not from the checkout that runs the script", async () => {
  const h = macHarness();
  await release(h, [VER, "--yes"]);
  const changelog = h.calls.commits[0].files["CHANGELOG.md"];
  const here = new URL("..", import.meta.url);
  assert.notEqual(readFileSync(new URL("CHANGELOG.md", here), "utf8"), changelog, "the fixture must differ from this repository's CHANGELOG.md");
  assert.notEqual(readFileSync(new URL("scripts/install-mac.sh", here), "utf8"), WORKTREE_INSTALL, "the fixture must differ from this repository's install-mac.sh");
  const put = h.calls.fetch.find((c) => c.method === "PUT");
  assert.equal(Buffer.from(put.json().content, "base64").toString("utf8"), WORKTREE_INSTALL);
  const draft = h.calls.fetch.find((c) => c.method === "POST" && c.path === `${R}/releases`).json();
  assert.equal(draft.body, notesFor({ changelog, tag: TAG, commit: RELEASE_COMMIT }));
  assert.equal(draft.target_commitish, INSTALL_COMMIT);
  assert.ok(draft.body.includes("- feat(ui): a thing"), "the section of the release commit");
  assert.ok(draft.body.endsWith(`Built on the maintainer's Mac from commit ${RELEASE_COMMIT}.\n`));
  const upload = h.calls.fetch.find((c) => c.host === "uploads.github.com" && c.path.endsWith(`name=${NAME}`));
  assert.deepEqual(upload.raw, DMG, "the dmg of the worktree build is the one uploaded");
  done(h);
});

test("TB-094c AC28: the last line is the published line, and nothing is logged after it", async () => {
  const h = macHarness();
  await release(h, [VER, "--yes"]);
  assert.equal(h.calls.log.at(-1), `published ${TAG}: https://github.com/hakienit/test-bench-releases/releases/tag/${TAG}`);
  assert.equal(h.calls.log.filter((line) => line.startsWith("published ")).length, 1);
  assert.ok(h.calls.log.includes(`Pushed ${TAG} (fedcba9) and main.`));
  assert.ok(!logsOf(h).includes("Release workflow"), "no workflow line: nothing is built by GitHub for the release");
  assert.ok(!logsOf(h).includes(GH_TOKEN));
  assert.equal(h.calls.fetch.at(-1).method, "PATCH");
  done(h);
});

const LEFT_END = ' again; see deploy/README.md section 9, "Delete a bad release".';
const left = ({ install = false, draft = false } = {}) => ` Left: the tag ${TAG} and commit fedcba9 on hakienit/test-bench${install ? `, install.sh committed as 1234567 to ${REL} main` : ""}${draft ? `, a draft of ${TAG} in ${REL}` : ""}. Delete the draft and the tag, then run pnpm release `;
/** The `<version>` of the closing sentence is the version run (read as written), or the placeholder itself. */
function assertLeft(message, parts) {
  const head = left(parts);
  const at = message.indexOf(head);
  assert.ok(at > 0, `no "Left" sentence like "${head}" in: ${message}`);
  assert.ok([`${VER}${LEFT_END}`, `<version>${LEFT_END}`].includes(message.slice(at + head.length)), message.slice(at + head.length));
  return message.slice(0, at);
}

test("TB-094c AC29: a publish that fails after the push names the tag and commit, the install.sh commit and the draft only when they exist", async () => {
  const same = { contents: { status: 200, sha: gitBlobSha(Buffer.from(WORKTREE_INSTALL)) } };
  const cases = [
    ["the first call fails", { respond: (c) => (c.path === `${R}/releases?per_page=100` ? status(500) : undefined) }, {}, /^GitHub answered 500 to GET /],
    ["the install.sh commit fails", { respond: (c) => (c.method === "PUT" ? status(500) : undefined) }, {}, /^GitHub answered 500 to PUT /],
    ["the draft cannot be made after install.sh is committed", { respond: (c) => (c.method === "POST" && c.path === `${R}/releases` ? status(500) : undefined) }, { install: true, draft: true }, /^GitHub answered 500 to POST /],
    ["an upload fails after install.sh and the draft", { respond: (c) => (c.host === "uploads.github.com" ? status(500) : undefined) }, { install: true, draft: true }, /^GitHub answered 500 to POST /],
    ["an upload fails with install.sh unchanged", { ...same, respond: (c) => (c.host === "uploads.github.com" ? status(500) : undefined) }, { draft: true }, /^GitHub answered 500 to POST /],
    ["the patch that publishes fails", { respond: (c) => (c.method === "PATCH" ? status(422) : undefined) }, { install: true, draft: true }, /^GitHub answered 422 to PATCH /],
  ];
  for (const [label, overrides, parts, publishMessage] of cases) {
    const h = macHarness(overrides);
    const error = await release(h, [VER, "--yes"]).then(() => assert.fail(`${label}: it must fail`), (e) => e);
    assert.match(assertLeft(error.message, parts), publishMessage, label);
    assert.equal(pushes(h).length, 1);
    assert.ok(!gitLines(h).includes(`tag -d ${TAG}`), `${label}: the pushed tag stays`);
    assert.ok(h.calls.log.every((line) => !line.startsWith("published ")), `${label}: no published line`);
    assert.ok(!error.message.includes(GH_TOKEN));
    nothingLeft(h);
    done(h);
  }
});

test("TB-094d AC32: release-mac passes its sleep to publish: a call that answers 503 once is retried after a wait of 2000 ms and the release ends published", async () => {
  const seen = [];
  const h = macHarness({ respond: (c) => {
    if (c.method !== "GET" || c.path !== `${R}/git/ref/tags/${TAG}`) return undefined;
    seen.push(c.n);
    return seen.length === 1 ? status(503) : undefined;
  } });
  await release(h, [VER, "--yes"]);
  assert.equal(seen.length, 2, "the call was sent twice");
  assert.deepEqual(h.calls.sleeps, [2000], "the injected sleep is the one publish waited with");
  assert.ok(h.calls.log.includes(`Retrying GET ${R}/git/ref/tags/${TAG} (attempt 2 of 3) in 2s: 503.`), h.calls.log.join("\n"));
  assert.equal(h.calls.log.at(-1), `published ${TAG}: https://github.com/hakienit/test-bench-releases/releases/tag/${TAG}`);
  done(h);
});

test("TB-094d AC30: a later failure after an install.sh PUT whose answer was lost names the head of main as the install.sh commit in the Left note", async () => {
  const contents = { status: 200, sha: "a".repeat(40) };
  const lostPut = (c) => {
    if (c.method !== "PUT" || c.path !== `${R}/contents/install.sh`) return undefined;
    contents.sha = gitBlobSha(Buffer.from(WORKTREE_INSTALL));
    return status(503);
  };
  const h = macHarness({ contents, respond: (c) => lostPut(c) ?? (c.method === "PATCH" ? status(422) : undefined) });
  const error = await release(h, [VER, "--yes"]).then(() => assert.fail("it must fail"), (e) => e);
  assert.ok(h.calls.log.includes("install.sh: unchanged"));
  assert.match(error.message, /^GitHub answered 422 to PATCH /);
  assert.ok(error.message.includes(` Left: the tag ${TAG} and commit fedcba9 on hakienit/test-bench, install.sh committed as ${"9".repeat(7)} to ${REL} main, a draft of ${TAG} in ${REL}. Delete the draft and the tag`), error.message);
  done(h);
});

test("TB-094d AC32: with no deps, release-mac uses the real fetch and no sleep of its own, so publish waits with its exported constants", () => {
  const source = readFileSync(new URL("./release-mac.mjs", import.meta.url), "utf8");
  assert.match(source, /fetch: globalThis\.fetch, \.\.\.deps/, "fetch is the real one unless a test injects one");
  assert.match(source, /sleep: ctx\.sleep/, "ctx.sleep is passed to publish");
  assert.doesNotMatch(source, /\bsleep\s*[:=]\s*(async\s*)?(\(|[A-Za-z_$]+\s*=>)/, "no default sleep in release-mac.mjs: undefined lets publish use its own");
  assert.doesNotMatch(source, /\bRETRY_WAITS\b|\bsetTimeout\b/, "the waits live in release-publish.mjs only");
});

test("TB-094c AC29: a gh that gives no token, or an empty one, fails with the same Left sentence and no request", async () => {
  for (const gh of [{ tokenStatus: 1 }, { token: "\n" }, { token: "" }, { token: "  \n" }]) {
    const h = macHarness({ gh });
    const error = await release(h, [VER, "--yes"]).then(() => assert.fail("it must fail"), (e) => e);
    assert.equal(assertLeft(error.message, {}), "gh auth token gave no token; run gh auth status.", JSON.stringify(gh));
    assert.deepEqual(h.calls.fetch, []);
    done(h);
  }
});

test("TB-094c AC29: a 401 from GitHub, and a network error that echoes the token, never print the token", async () => {
  const rejected = macHarness({ respond: (c) => (c.host === "uploads.github.com" ? status(401) : undefined) });
  const a = await release(rejected, [VER, "--yes"]).then(() => assert.fail("it must fail"), (e) => e);
  assert.ok(a.message.startsWith('GitHub rejected the gh login; run gh auth status, or gh auth login as hakienit; see deploy/README.md section 9, "GitHub login". '), a.message);
  assertLeft(a.message, { install: true, draft: true });
  const echo = macHarness({ respond: (c) => { if (c.host === "uploads.github.com") throw new Error(`socket closed after ${c.headers.authorization}; token ${GH_TOKEN}`); } });
  const b = await release(echo, [VER, "--yes"]).then(() => assert.fail("it must fail"), (e) => e);
  assert.ok(b.message.includes("***") && !b.message.includes(GH_TOKEN), b.message);
  assertLeft(b.message, { install: true, draft: true });
  for (const h of [rejected, echo]) {
    assert.ok(!logsOf(h).includes(GH_TOKEN));
    assert.ok(!JSON.stringify(h.calls.exec).includes(GH_TOKEN));
    done(h);
  }
});

test("TB-094c AC30: a version commit already on origin/main with its tag deleted: no second commit, the tag is on the origin/main head, the run goes on", async () => {
  const files = {
    "apps/desktop/package.json": '{\n  "version": "0.1.0"\n}\n',
    "apps/server/src/main.ts": 'export const VERSION = "0.1.0";\n',
    "CHANGELOG.md": "# Changelog\n\n## 0.1.0 (2026-01-01)\n\nFirst.\n",
    "scripts/install-mac.sh": WORKTREE_INSTALL,
  };
  const h = macHarness({ files });
  await release(h, ["0.1.0", "--yes"]);
  assert.deepEqual(h.calls.commits, []);
  assert.ok(h.calls.exec.every((call) => call.args[0] !== "scripts/coupling-guard.mjs"), "nothing was changed, so nothing to guard");
  assert.ok(gitLines(h).includes(`tag -a v0.1.0 -m v0.1.0 ${ORIGIN_MAIN}`));
  assert.deepEqual(pushes(h), [PUSH_LINE("v0.1.0", ORIGIN_MAIN)]);
  assert.ok(h.calls.gh.some((args) => args.join(" ") === `api repos/${SRC}/actions/workflows/ci.yml/runs?head_sha=${ORIGIN_MAIN}&branch=main&event=push&per_page=1`), "ci of the origin/main head");
  assert.equal(h.calls.log.at(-1), "published v0.1.0: https://github.com/hakienit/test-bench-releases/releases/tag/v0.1.0");
  const draft = h.calls.fetch.find((c) => c.method === "POST" && c.path === `${R}/releases`).json();
  assert.ok(draft.body.endsWith(`Built on the maintainer's Mac from commit ${ORIGIN_MAIN}.\n`));
  nothingLeft(h);
  done(h);
});

// ---- what the version commit and the guard still do (TB-094 criterion 48), now on the worktree that also builds ----

test("TB-094 AC48 (TB-094c): the bump is committed in the worktree of origin/main with the guard run first, and the tag and one non-forced push follow", async () => {
  const h = macHarness({ env: { PATH: "/usr/bin", MY_TOKEN: TOKEN } });
  await release(h, ["0.2.0-rc.1"]);
  const dir = h.calls.dirs[0];
  assert.ok(gitLines(h).includes(`worktree add --detach ${dir} ${ORIGIN_MAIN}`));
  assert.ok(gitLines(h).includes(`log --no-merges --format=%s v0.1.0-rc.7..${ORIGIN_MAIN}`));
  assert.equal(h.calls.commits.length, 1);
  const [commit] = h.calls.commits;
  assert.equal(JSON.parse(commit.files["apps/desktop/package.json"]).version, "0.2.0");
  assert.equal(commit.files["apps/server/src/main.ts"], 'export const VERSION = "0.2.0";\n');
  assert.match(commit.files["CHANGELOG.md"], /^## 0\.2\.0 \(2026-12-12\)\n\n- feat\(ui\): a thing\n- fix: another\n\n## 0\.1\.0 \(unreleased\)/m);
  assert.deepEqual(h.calls.git.find(({ args }) => args[0] === "commit").args, ["commit", "--no-verify", "-m", "chore(release): v0.2.0-rc.1", "--", "apps/desktop/package.json", "apps/server/src/main.ts", "CHANGELOG.md"]);
  const guard = h.calls.exec[0];
  assert.equal(guard.command, process.execPath);
  assert.deepEqual(guard.args, ["scripts/coupling-guard.mjs"]);
  assert.equal(guard.options.cwd, dir);
  assert.equal(guard.options.env.TEST_BENCH_DENYLIST, "private-name\n");
  assert.equal(guard.options.env.MY_TOKEN, undefined);
  assert.ok(gitLines(h).includes(`tag -a v0.2.0-rc.1 -m v0.2.0-rc.1 ${RELEASE_COMMIT}`));
  assert.deepEqual(pushes(h), [PUSH_LINE("v0.2.0-rc.1")]);
  assert.ok(pushes(h).every((line) => !/--force|--force-with-lease| \+/.test(line)));
  done(h);
});

test("pnpm release with no private list runs the guard with generic checks only and says so", async () => {
  const h = macHarness({ denylist: "" });
  await release(h, ["0.1.0-rc.8", "--yes"]);
  assert.equal("TEST_BENCH_DENYLIST" in h.calls.exec[0].options.env, false);
  assert.ok(h.calls.log.some((line) => /no private denylist found/.test(line)));
  assert.deepEqual(pushes(h), [PUSH_LINE("v0.1.0-rc.8")]);
  done(h);
});

test("pnpm release with no version: the next version from the tags, the question once without --yes", async () => {
  const h = macHarness();
  await release(h, ["--rc", "--yes"]);
  assert.deepEqual(pushes(h), [PUSH_LINE("v0.1.0-rc.8")]);
  assert.equal(JSON.parse(h.calls.commits[0].files["apps/desktop/package.json"]).version, "0.1.0", "the bundle version stays X.Y.Z");
  assert.match(h.calls.commits[0].files["CHANGELOG.md"], /^## 0\.1\.0 \(2026-12-12\)$/m);
  done(h);
});

test("pnpm release refuses an origin that is not github.com/hakienit/test-bench, and never prints the URL", async () => {
  const bad = [
    "https://user:pw-0123@github.com/hakienit/test-bench.git", "https://gitlab.example/hakienit/test-bench.git", "git@github.com:other/test-bench.git",
    "https://github.com/hakienit/test-bench-releases.git", "https://github.com/hakienit/test-bench.git/extra", "",
  ];
  for (const origin of bad) {
    const h = macHarness({ origin });
    await assert.rejects(release(h, ["0.2.0-rc.1", "--yes"]), { message: "origin is not github.com/hakienit/test-bench; nothing was pushed." }, origin);
    assert.deepEqual(gitLines(h), ["remote get-url origin"], origin);
    changedNothing(h);
    assert.equal(h.calls.log.join("\n").includes("pw-0123"), false);
    done(h);
  }
  for (const origin of ["https://github.com/hakienit/test-bench", "git@github.com:hakienit/test-bench.git", "ssh://git@github.com/hakienit/test-bench.git"]) {
    const h = macHarness({ origin });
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
    const h = macHarness({ pushUrls });
    await assert.rejects(release(h, ["0.2.0-rc.1", "--yes"]), { message: "origin is not github.com/hakienit/test-bench; nothing was pushed." });
    assert.deepEqual(gitLines(h), ["remote get-url origin", "remote get-url --push --all origin"]);
    changedNothing(h);
    assert.equal(h.calls.log.join("\n").includes("pw-0123"), false);
    done(h);
  }
  const h = macHarness({ pushUrls: `${good}\ngit@github.com:hakienit/test-bench.git` });
  await release(h, ["0.1.0-rc.8", "--yes"]);
  assert.equal(pushes(h).length, 1);
  done(h);
});

test("pnpm release stops on an existing local tag before any worktree, and on an explicit version that is not higher than a final", async () => {
  const h = macHarness();
  await assert.rejects(release(h, ["0.1.0-rc.7", "--yes"]), { message: "Tag v0.1.0-rc.7 already exists; pick another version." });
  assert.equal(h.calls.dirs.length, 0);
  assert.deepEqual(pushes(h), []);
  const final = macHarness({ tags: { ...OLD_TAGS, "v0.1.0": "t9" } });
  await assert.rejects(release(final, ["0.0.9", "--yes"]), /not higher than the released v0\.1\.0/);
  assert.equal(final.calls.dirs.length, 0);
  assert.deepEqual(pushes(final), []);
  for (const x of [h, final]) done(x);
});

test("pnpm release: a guard hit stops before the commit, the tag, the build and the push, and prints no name", async () => {
  const h = macHarness({ guardHit: true });
  await assert.rejects(release(h, ["0.1.0-rc.8", "--yes"]), /Coupling guard failed.*coupling: CHANGELOG\.md:7/s);
  assert.equal(h.calls.commits.length, 0);
  assert.ok(gitLines(h).every((line) => !line.startsWith("tag -a") && !line.startsWith("push") && !line.startsWith("commit")));
  assert.ok(h.calls.exec.every((call) => call.command !== "pnpm"), "nothing was built");
  assert.ok(gitLines(h).includes(`worktree remove --force ${h.calls.dirs[0]}`));
  nothingLeft(h);
  done(h);
});

test("pnpm release: a failed commit pushes nothing, builds nothing and leaves no tag", async () => {
  const h = macHarness({ failCommit: true });
  await assert.rejects(release(h, ["0.1.0-rc.8", "--yes"]), /Cannot commit the version bump.*nothing was pushed/);
  assert.ok(gitLines(h).every((line) => !line.startsWith("tag -a") && !line.startsWith("push")));
  assert.ok(h.calls.exec.every((call) => call.command !== "pnpm"));
  nothingLeft(h);
  done(h);
});

test("pnpm release: a failed build stops before the self-check, the question and the push, and removes the worktree and the tag", async () => {
  const h = macHarness({ failBuild: true });
  await assert.rejects(release(h, ["0.1.0-rc.8", "--yes"]), /hdiutil refused/);
  assert.deepEqual(pushes(h), []);
  assert.equal(h.calls.mounts.length, 0);
  assert.ok(gitLines(h).includes("tag -d v0.1.0-rc.8"));
  assert.deepEqual(h.calls.fetch, []);
  nothingLeft(h);
  done(h);
});

test("pnpm release: a signal while it asks removes the worktree and the tag, and exits with the signal's code", async () => {
  const h = macHarness();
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

// ---- the defaults of gh and has, with real files on a temporary PATH (POSIX shell scripts; macOS is the only target) ----

const posix = { skip: process.platform === "win32" && "needs a POSIX shell" };

test("TB-094c C2: the default gh runs with the raw environment of the shell (a GH_TOKEN applies), drops stderr, and answers 127 when it cannot start", posix, async (t) => {
  const bin = mkdtempSync(join(tmpdir(), "tb-gh-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const marker = join(bin, "seen");
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "stderr-noise $GH_TOKEN" >&2\nif [ "$1" = auth ]; then exit 0; fi\nprintf '%s' "$GH_TOKEN" > '${marker}'\nprintf 'someone-else\\n'\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const h = macHarness({ env: { PATH: bin, GH_TOKEN: "shell-value-123" } });
  const { gh: _gh, has: _has, ...deps } = h.deps;
  await assert.rejects(noHttp(() => run(["0.2.0-rc.1", "--yes"], { ...deps, has: () => true })), { message: "gh is logged in as someone-else, not hakienit; run gh auth switch -u hakienit." });
  assert.equal(readFileSync(marker, "utf8"), "shell-value-123", "gh got the shell's GH_TOKEN");
  assert.ok(!logsOf(h).includes("stderr-noise"));
  done(h);
  const none = macHarness({ env: { PATH: mkdtempSync(join(tmpdir(), "tb-nogh-")) } });
  t.after(() => rmSync(none.deps.env.PATH, { recursive: true, force: true }));
  const { gh: _g, has: _h, ...rest } = none.deps;
  await assert.rejects(noHttp(() => run(["0.2.0-rc.1", "--yes"], { ...rest, has: () => true })), { message: "gh is not logged in; run gh auth login as hakienit." });
  done(none);
});

test("TB-094c C2: the default has finds an executable file in a PATH folder and nothing else", posix, async (t) => {
  const bin = mkdtempSync(join(tmpdir(), "tb-has-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const attempt = async (env) => {
    const h = macHarness({ env });
    const { has: _has, ...deps } = h.deps;
    const error = await noHttp(() => run(["0.2.0-rc.1", "--yes"], deps)).then(() => assert.fail("it must stop"), (e) => e);
    done(h);
    return error.message;
  };
  assert.match(await attempt({ PATH: bin }), /^gh not found/);
  assert.match(await attempt({}), /^gh not found/, "no PATH at all");
  writeFileSync(join(bin, "gh"), "#!/bin/sh\n");
  assert.match(await attempt({ PATH: bin }), /^gh not found/, "a file that is not executable is not found");
  chmodSync(join(bin, "gh"), 0o755);
  assert.match(await attempt({ PATH: `/nonexistent-folder:${bin}` }), /^pnpm not found/, "gh is found in the second folder, pnpm is missing");
  mkdirSync(join(bin, "pnpm"));
  assert.match(await attempt({ PATH: bin }), /^pnpm not found/, "a folder is not a tool");
});

test("pnpm release holds no HTTP code of its own and never reads a token of the environment; gh auth token appears once", () => {
  const text = readFileSync(new URL("release-mac.mjs", import.meta.url), "utf8");
  for (const word of ["fetch(", "https.request", "http.request", "process.env.GH_TOKEN", "process.env.GITHUB_TOKEN", "Authorization"]) assert.ok(!text.includes(word), word);
  assert.equal(text.split("auth token").length - 1, 1, "`auth token` appears exactly once in release-mac.mjs");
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

test("TB-094c AC31: pnpm release --local, with or without a version, calls neither gh nor the GitHub API and needs no login, and holds no GH_* variable", async () => {
  // harness() makes gh, has and fetch fail the test when called; the run also sees a shell that has a GH_TOKEN.
  const tagged = harness({ tags: { "v0.1.0": "t1" }, env: { PATH: "/usr/bin", GH_TOKEN: "shell-value", GITHUB_TOKEN: "shell-value" } });
  const exec = tagged.deps.exec;
  tagged.deps.exec = async (command, args, options) => {
    if (args.includes("--installer")) {
      mkdirSync(join(options.cwd, "apps", "desktop", "dist", "app"), { recursive: true });
      writeFileSync(join(options.cwd, "apps", "desktop", "dist", "app", "test-bench-0.1.0-macos-arm64.dmg"), "dmg");
    }
    return exec(command, args, options);
  };
  await noHttp(() => run(["--local", "0.1.0"], tagged.deps));
  const fromMain = mainBuild({ env: { PATH: "/usr/bin", GH_TOKEN: "shell-value" } });
  await noHttp(() => run(["--local"], fromMain.deps));
  for (const h of [tagged, fromMain]) {
    assert.ok(h.calls.all.every((entry) => !entry.startsWith("gh ") && !entry.startsWith("fetch ")), h.calls.all.join(" | "));
    for (const call of h.calls.exec) assert.deepEqual(Object.keys(call.options.env).filter((name) => /^(GH|GITHUB)_/i.test(name)), []);
    assert.ok(gitLines(h).every((line) => !line.startsWith("push") && !line.startsWith("remote") && !line.startsWith("ls-remote") && !line.startsWith("tag -a")));
    done(h);
  }
});

// ---- fix round: ci path, hidden files, buildEnv, late origin check, signal after the push, no executable ----

test("TB-094c AC6: the ci call asks for the push runs of main on the head commit, newest one only", async () => {
  const h = macHarness();
  await release(h, [VER, "--yes"]);
  const ci = h.calls.gh.map((args) => args.join(" ")).find((line) => line.includes("/actions/workflows/ci.yml/runs"));
  assert.equal(ci, `api repos/${SRC}/actions/workflows/ci.yml/runs?head_sha=${ORIGIN_MAIN}&branch=main&event=push&per_page=1`);
  const query = new URLSearchParams(ci.split("?")[1]);
  assert.equal(query.get("branch"), "main", "a run of another branch on the same sha does not count");
  assert.equal(query.get("event"), "push", "a pull request run on the same sha does not count");
  done(h);
});

test("TB-094c AC9: a scripts/ file hidden from the diff (assume-unchanged, lowercase, or skip-worktree, S) stops with the same text; H lines and a clean list pass", async () => {
  for (const scriptsFlags of ["H scripts/a.mjs\nh scripts/b.mjs", "S scripts/a.mjs", "s scripts/a.mjs", "H scripts/a.mjs\nS scripts/b.mjs", null]) {
    const h = macHarness({ scriptsFlags });
    await assert.rejects(release(h, [VER, "--yes"]), { message: "scripts/ in this checkout differs from origin/main; run git pull and try again; nothing was changed." }, JSON.stringify(scriptsFlags));
    assert.ok(gitLines(h).includes("ls-files -v -- scripts/"));
    changedNothing(h);
    done(h);
  }
  for (const scriptsFlags of ["H scripts/a.mjs", "H scripts/a.mjs\nH scripts/b/c.mjs", ""]) {
    const h = macHarness({ scriptsFlags });
    await release(h, [VER, "--yes"]);
    done(h);
  }
});

test("TB-094c C2: buildEnv is cleanEnv without SSH_AUTH_SOCK", () => {
  const env = { PATH: "/bin", HOME: "/h", SSH_AUTH_SOCK: "/tmp/agent.sock", GH_TOKEN: "x", MY_SECRET: "y", GH_HOST: "h", npm_execpath: "/pnpm.cjs", npm_config_y: "2" };
  assert.deepEqual(mac.buildEnv(env), { PATH: "/bin", HOME: "/h", npm_execpath: "/pnpm.cjs" });
  assert.deepEqual(cleanEnv(env), { PATH: "/bin", HOME: "/h", SSH_AUTH_SOCK: "/tmp/agent.sock", npm_execpath: "/pnpm.cjs" }, "cleanEnv keeps the agent for git");
});

test("TB-094c C2: --local builds get no SSH_AUTH_SOCK either, and no GH_* name", async () => {
  const h = mainBuild({ env: { PATH: "/usr/bin", SSH_AUTH_SOCK: "/tmp/agent.sock", GH_TOKEN: "x" } });
  await run(["--local"], h.deps);
  assert.ok(h.calls.exec.length >= 2);
  for (const call of h.calls.exec) assert.deepEqual(Object.keys(call.options.env), ["PATH"], call.args[0]);
  done(h);
});

test("TB-094c C2: git keeps the SSH agent for the push and the fetch, but never a GH_* or token variable", posix, async (t) => {
  const bin = mkdtempSync(join(tmpdir(), "tb-git-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const marker = join(bin, "seen");
  writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s|%s|%s\\n' "$SSH_AUTH_SOCK" "$GH_TOKEN" "$MY_TOKEN" >> '${marker}'\necho 'https://gitlab.example/x.git'\n`);
  chmodSync(join(bin, "git"), 0o755);
  const saved = { ...process.env };
  Object.assign(process.env, { PATH: `${bin}:${process.env.PATH}`, SSH_AUTH_SOCK: "/tmp/agent.sock", GH_TOKEN: "gh-value", MY_TOKEN: TOKEN });
  const h = macHarness();
  const { git: _git, ...deps } = h.deps;
  try {
    await assert.rejects(noHttp(() => run(["0.2.0-rc.1", "--yes"], deps)), { message: "origin is not github.com/hakienit/test-bench; nothing was pushed." });
  } finally {
    for (const key of ["PATH", "SSH_AUTH_SOCK", "GH_TOKEN", "MY_TOKEN"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
  assert.equal(readFileSync(marker, "utf8").split("\n")[0], "/tmp/agent.sock||", "git got the agent and no token");
  done(h);
});

test("TB-094c AC20: an origin that changed during the build stops before the push, deletes the tag, and prints no URL", async () => {
  const bad = "https://user:pw-0123@gitlab.example/hakienit/test-bench.git";
  for (const overrides of [{ originLate: bad }, { pushUrlsLate: `https://github.com/hakienit/test-bench.git\n${bad}` }, { originLate: "" }]) {
    const h = macHarness(overrides);
    await assert.rejects(release(h, [VER, "--yes"]), { message: "origin is not github.com/hakienit/test-bench; nothing was pushed." }, JSON.stringify(Object.keys(overrides)));
    assert.deepEqual(pushes(h), []);
    assert.ok(gitLines(h).includes(`tag -d ${TAG}`));
    assert.ok(!has(h, "gh auth token"));
    assert.deepEqual(h.calls.fetch, []);
    assert.ok(!logsOf(h).includes("pw-0123"));
    assert.ok(has(h, "exec -dv"), "the build and the self-check ran first");
    nothingLeft(h);
    done(h);
  }
  const h = macHarness();
  await release(h, [VER, "--yes"]);
  const origin = h.calls.all.flatMap((entry, i) => (entry === "git remote get-url origin" ? [i] : []));
  assert.equal(origin.length, 2, "checked before anything changes and again before the push");
  assert.ok(origin[1] > h.calls.all.indexOf("exec -dv") && origin[1] < h.calls.all.findIndex((entry) => entry.startsWith("git push")), "after the build, before the push");
  done(h);
});

test("TB-094c AC21: the stop names what is left: the tag and commit, and the tag stays on origin", async () => {
  const h = macHarness({ remotePeeled: "7".repeat(40) });
  const error = await release(h, [VER, "--yes"]).then(() => assert.fail("it must stop"), (e) => e);
  assert.equal(error.message, `origin does not hold fedcba9 as ${TAG}; nothing was published. Left: the tag ${TAG} and commit fedcba9 on hakienit/test-bench. Delete the draft and the tag, then run pnpm release ${VER} again; see deploy/README.md section 9, "Delete a bad release".`);
  assert.ok(!gitLines(h).includes(`tag -d ${TAG}`));
  done(h);
});

test("TB-094c AC29: a signal after the push logs Stopped after the push and what is left, then exits with the signal's code", async () => {
  for (const [label, hook, parts] of [
    ["before any release call", (c) => c.n === 1, {}],
    ["with install.sh committed and a draft", (c) => c.host === "uploads.github.com", { install: true, draft: true }],
  ]) {
    const realExit = process.exit;
    const exits = [];
    const state = { respond: (c) => {
      if (!hook(c) || exits.length) return undefined;
      process.exit = (code) => exits.push(code);
      try {
        process.emit("SIGINT");
      } finally {
        process.exit = realExit;
      }
      return undefined;
    } };
    const h = macHarness(state);
    await release(h, [VER, "--yes"]).catch(() => {});
    assert.deepEqual(exits, [130], label);
    assert.ok(h.calls.log.includes(`Stopped after the push.${left(parts)}${VER}${LEFT_END}`), `${label}: ${h.calls.log.slice(-3).join(" | ")}`);
    assert.ok(!gitLines(h).includes(`tag -d ${TAG}`), `${label}: the pushed tag stays`);
    done(h);
  }
  // Before the push the same signal says nothing about a left tag.
  const realExit = process.exit;
  const h = macHarness();
  h.deps.confirm = async () => {
    process.exit = () => {};
    try {
      process.emit("SIGINT");
    } finally {
      process.exit = realExit;
    }
    return "n";
  };
  await release(h, [VER]).catch(() => {});
  assert.ok(h.calls.log.every((line) => !line.startsWith("Stopped after the push")));
  done(h);
});

test("TB-094c AC14: an app with no CFBundleExecutable reads its arch as none, runs no lipo, and stops", async () => {
  for (const [signature, said] of [[undefined, "none, adhoc"], ["signed", "none, signed"], ["unsigned", "none, unsigned"]]) {
    const h = macHarness({ plistMissing: ["CFBundleExecutable"], signature });
    await assert.rejects(release(h, [VER, "--yes"]), { message: `The built app is ${said}; expected arm64, adhoc; nothing was pushed.` }, said);
    assert.ok(h.calls.exec.every((call) => call.command !== "lipo"), "no lipo without an executable name");
    assert.deepEqual(pushes(h), []);
    assert.equal(h.calls.detaches.length, 1);
    nothingLeft(h);
    done(h);
  }
});
