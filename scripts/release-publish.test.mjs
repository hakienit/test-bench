import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { formatSums, parseSums } from "./desktop-release.mjs";
import { API, gitBlobSha, NOT_VERIFIED, notesFor, REPO, run, UPLOADS } from "./release-publish.mjs";
import * as pub from "./release-publish.mjs";

// TB-094 criteria 27-28, 31-37 and 40 (token and dry run changed by TB-094c, criteria 22-27, from contract C1 of
// private/specs/TB-094c-plan.md). The script is a black box: `run` gets a temporary root, the token, a fake `fetch` that records
// every call, and a log. No test touches the network or a real token. New exports are read through `pub`, so a missing one fails
// its own test and not the whole file.
const scriptsDir = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(scriptsDir, "release-publish.mjs");
// Built from parts at run time (CLAUDE.md, Repository rules; scripts/secret-fixtures.test.mjs).
const TOKEN = ["gh", "p", "_", "Q".repeat(36)].join("");
const R = "/repos/hakienit/test-bench-releases";
const HOP_HOST = "release-assets.example.test";
const RC = "v0.1.0-rc.8";
const FINAL = "v0.1.0";
const RC9 = "v0.1.0-rc.9";
const TEN = "v0.10.0";
const NAME = {
  [RC]: "test-bench-0.1.0-rc.8-macos-arm64.dmg",
  [RC9]: "test-bench-0.1.0-rc.9-macos-arm64.dmg",
  [FINAL]: "test-bench-0.1.0-macos-arm64.dmg",
  [TEN]: "test-bench-0.10.0-macos-arm64.dmg",
};
const DMG = Buffer.from("fake dmg bytes, not a real disk image. ".repeat(40));
const INSTALL = Buffer.from([0x23, 0x21, 0x2f, 0x62, 0x69, 0x6e, 0x2f, 0x62, 0x61, 0x73, 0x68, 0x0a, 0x00, 0xff, 0xfe, 0x80, 0x0a, 0x65, 0x78, 0x69, 0x74, 0x0a]);
const COMMIT = "1234567890abcdef1234567890abcdef12345678";
const HEAD = "fedcba0987654321fedcba0987654321fedcba09";
const CHANGELOG = "# Changelog\n\n## 0.10.0 (2026-12-13)\n\n- Ten.\n\n## 0.1.0 (2026-12-12)\n\n- First release.\n- Second line.\n\n## 0.0.9 (2026-01-01)\n\n- Old.\n";
const SECTION = "- First release.\n- Second line.";
// Typed here, not imported: a change of the message must fail a test.
const E1 = 'GitHub rejected the gh login; run gh auth status, or gh auth login as hakienit; see deploy/README.md section 9, "GitHub login".';
const USAGE = "Usage: release-publish.mjs assemble --tag <tag> --out <dir> [--commit <sha>] | publish --tag <tag> --dir <dir>";
const NV1 = "- This release was built on the maintainer's Mac with pnpm release and published with the gh login. The hand checks of apps/desktop/e2e/RELEASE-CHECKLIST.md are recorded with the release, and a step not run or failed is added here.";
const NV2 = "- Only the macOS (Apple silicon) installer is published; Windows and Linux are not built.";
const REMOVED_TOKEN = ["RELEASES_REPO", "TOKEN"].join("_");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A repository root with a fake dmg for `tag`, the changelog, and install-mac.sh when `install` is given. */
function workspace(t, { tag = RC, install } = {}) {
  const root = join(realpathSync(mkdtempSync(join(tmpdir(), "tb094b-publish-"))), "repo");
  t.after(() => rmSync(dirname(root), { recursive: true, force: true }));
  const name = NAME[tag];
  mkdirSync(join(root, "apps", "desktop", "dist", "app"), { recursive: true });
  writeFileSync(join(root, "apps", "desktop", "dist", "app", name), DMG);
  writeFileSync(join(root, "CHANGELOG.md"), CHANGELOG);
  if (install) {
    mkdirSync(join(root, "scripts"));
    writeFileSync(join(root, "scripts", "install-mac.sh"), install);
  }
  return { root, name, tag, out: join(dirname(root), "release") };
}

/** The folder the mac job hands to publish, written by hand so the publish tests do not depend on `assemble`. */
function stage(ws, { sums = formatSums([{ sha256: sha256(DMG), name: ws.name }]), extra } = {}) {
  mkdirSync(ws.out, { recursive: true });
  writeFileSync(join(ws.out, ws.name), DMG);
  writeFileSync(join(ws.out, "SHA256SUMS"), sums);
  writeFileSync(join(ws.out, "notes.md"), notesFor({ changelog: CHANGELOG, tag: ws.tag }));
  if (extra) writeFileSync(join(ws.out, extra), "x");
  return ws;
}

/**
 * A fake of the two GitHub hosts. It records every call and answers like the real API for a healthy releases repository.
 * `respond(call)` may return a Response (or throw) to replace the default answer of one call; return undefined to keep it.
 */
function fakeApi({ releases = [], tagRef = false, contents = { status: 404 }, respond = () => undefined, corrupt = {} } = {}) {
  const calls = [];
  const assets = new Map();
  const names = new Map();
  const state = { release: undefined };
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    let raw = Buffer.alloc(0);
    if (init.body !== undefined && init.body !== null) {
      raw = typeof init.body === "string" ? Buffer.from(init.body) : typeof init.body.arrayBuffer === "function" ? Buffer.from(await init.body.arrayBuffer()) : Buffer.from(init.body);
    }
    const call = {
      n: calls.length + 1,
      method,
      url: url.href,
      host: url.host,
      path: url.pathname + url.search,
      headers: Object.fromEntries(new Headers(init.headers ?? {})),
      redirect: init.redirect,
      raw,
      json: () => JSON.parse(raw.toString("utf8")),
    };
    calls.push(call);
    const custom = respond(call);
    if (custom) return custom;
    const json = (body, status = 200) => Response.json(body, { status });
    if (url.host === "api.github.com" && url.pathname === `${R}/releases` && method === "GET") return json(releases);
    if (url.pathname.startsWith(`${R}/git/ref/tags/`)) return tagRef ? json({ ref: "refs/tags/x" }) : json({ message: "Not Found" }, 404);
    if (url.pathname === `${R}/contents/install.sh` && method === "GET") return contents.status === 200 ? json({ sha: contents.sha }) : json({ message: "Not Found" }, 404);
    if (url.pathname === `${R}/contents/install.sh` && method === "PUT") return json({ commit: { sha: COMMIT } }, contents.status === 200 ? 200 : 201);
    if (url.pathname === `${R}/git/ref/heads/main`) return json({ object: { sha: HEAD } });
    if (url.pathname === `${R}/releases` && method === "POST") {
      state.release = call.json();
      return json({ id: 4242 }, 201);
    }
    const upload = /^\/repos\/hakienit\/test-bench-releases\/releases\/4242\/assets$/.exec(url.pathname);
    if (upload && url.host === "uploads.github.com") {
      const id = 501 + assets.size;
      assets.set(id, raw);
      names.set(id, url.searchParams.get("name"));
      return json({ id }, 201);
    }
    const asset = /^\/repos\/hakienit\/test-bench-releases\/releases\/assets\/(\d+)$/.exec(url.pathname);
    if (asset && url.host === "api.github.com") return new Response(null, { status: 302, headers: { location: `https://${HOP_HOST}/${asset[1]}` } });
    if (url.host === HOP_HOST) {
      const id = Number(url.pathname.slice(1));
      return new Response(corrupt[names.get(id)] ?? assets.get(id), { status: 200 });
    }
    if (url.pathname === `${R}/releases/4242` && method === "PATCH") return json({ id: 4242 });
    return json({ message: `fake API has no answer for ${method} ${url.href}` }, 500);
  };
  return { fetch, calls, assets, state };
}

/** Run the script with the injected token, return `error` (or undefined) and every log line. */
async function runPublish(ws, api, { argv, token = TOKEN, progress, tag = ws.tag } = {}) {
  const logs = [];
  const args = argv ?? ["publish", "--tag", tag, "--dir", ws.out];
  try {
    await run(args, { root: ws.root, token, fetch: api.fetch, log: (line) => logs.push(String(line)), ...(progress ? { progress } : {}) });
    return { error: undefined, logs };
  } catch (error) {
    return { error, logs };
  }
}

const writes = (api) => api.calls.filter((c) => c.method !== "GET");
const sequence = (api) => api.calls.map((c) => `${c.method} ${c.host}${c.path}`);
const status = (code) => Response.json({ message: "no" }, { status: code });

// ---------------------------------------------------------------- 27, 28: assemble

test("TB-094 AC27: assemble writes the dmg, one SHA256SUMS line that shasum accepts, and notes.md, and logs one line", async (t) => {
  const ws = workspace(t);
  mkdirSync(ws.out, { recursive: true });
  writeFileSync(join(ws.out, "stale.txt"), "left from an earlier run");
  const logs = [];
  await run(["assemble", "--tag", RC, "--out", ws.out], { root: ws.root, fetch: () => assert.fail("assemble must make no request"), log: (l) => logs.push(l) });
  assert.deepEqual(readdirSync(ws.out).sort(), ["SHA256SUMS", "notes.md", ws.name].sort(), "the folder is removed and made again");
  assert.deepEqual(readFileSync(join(ws.out, ws.name)), DMG, "a copy of the dmg");
  const sums = readFileSync(join(ws.out, "SHA256SUMS"), "utf8");
  assert.equal(sums, `${sha256(DMG)}  test-bench-0.1.0-rc.8-macos-arm64.dmg\n`);
  assert.deepEqual(parseSums(sums), [{ sha256: sha256(DMG), name: ws.name }]);
  assert.deepEqual(logs, [`assembled ${ws.out}: ${ws.name}, SHA256SUMS, notes.md`]);
  const tool = spawnSync("shasum", ["-a", "256", "-c", "SHA256SUMS"], { cwd: ws.out, encoding: "utf8" });
  if (tool.error) t.diagnostic("shasum is not installed here; the format check above stands in for it");
  else assert.equal(tool.status, 0, `shasum -a 256 -c must accept the file: ${tool.stdout}${tool.stderr}`);
});

test("TB-094 AC27: assemble without the dmg refuses and says to build it first", async (t) => {
  const ws = workspace(t);
  rmSync(join(ws.root, "apps", "desktop", "dist", "app", ws.name));
  await assert.rejects(run(["assemble", "--tag", RC, "--out", ws.out], { root: ws.root, fetch: () => assert.fail("no request"), log() {} }), (error) => {
    assert.match(error.message, /is missing; build it with desktop-package\.mjs first\.$/);
    assert.ok(error.message.includes(ws.name), error.message);
    return true;
  });
});

test("TB-094 AC28: the notes of a final are the changelog section, then ### Not verified, then the fixed text", async (t) => {
  const ws = workspace(t, { tag: FINAL });
  await run(["assemble", "--tag", FINAL, "--out", ws.out], { root: ws.root, fetch: () => assert.fail("no request"), log() {} });
  const notes = readFileSync(join(ws.out, "notes.md"), "utf8");
  assert.equal(notes, `${SECTION}\n\n### Not verified\n\n${NOT_VERIFIED.trim()}\n`);
  assert.equal(notesFor({ changelog: CHANGELOG, tag: FINAL }), notes);
  assert.ok(!notes.includes("Pre-release for testing."));
});

test("TB-094 AC28: the notes of an rc start with Pre-release for testing., and the fixed text is the same for every release", async (t) => {
  const ws = workspace(t);
  await run(["assemble", "--tag", RC, "--out", ws.out], { root: ws.root, fetch: () => assert.fail("no request"), log() {} });
  const notes = readFileSync(join(ws.out, "notes.md"), "utf8");
  assert.ok(notes.startsWith("Pre-release for testing."), notes);
  assert.ok(notes.endsWith(`### Not verified\n\n${NOT_VERIFIED.trim()}\n`), notes);
  assert.ok(notes.includes(SECTION));
  assert.equal(NOT_VERIFIED.split("\n").filter(Boolean).length, 2, "two bullet lines");
  assert.ok(NOT_VERIFIED.includes("apps/desktop/e2e/RELEASE-CHECKLIST.md"));
  assert.ok(NOT_VERIFIED.includes("Only the macOS (Apple silicon) installer is published; Windows and Linux are not built."));
});

test("TB-094c AC27: the first Not verified line says the Mac built it and the gh login published it, the second is unchanged", () => {
  assert.equal(NOT_VERIFIED, `${NV1}\n${NV2}`);
  assert.ok(!NOT_VERIFIED.includes("workflow"), "no workflow publishes any more");
});

test("TB-094c AC27: notesFor with a 40-hex commit appends the Mac line; without it the notes are as before", () => {
  const plain = notesFor({ changelog: CHANGELOG, tag: FINAL });
  assert.equal(notesFor({ changelog: CHANGELOG, tag: FINAL, commit: COMMIT }), `${plain}\nBuilt on the maintainer's Mac from commit ${COMMIT}.\n`);
  assert.equal(notesFor({ changelog: CHANGELOG, tag: RC, commit: COMMIT }), `${notesFor({ changelog: CHANGELOG, tag: RC })}\nBuilt on the maintainer's Mac from commit ${COMMIT}.\n`);
  assert.ok(plain.endsWith(`${NV2}\n`));
  assert.ok(!plain.includes("Built on the maintainer's Mac from commit"));
});

test("TB-094 AC28: a tag with no changelog section is refused before anything is written", async (t) => {
  const ws = workspace(t);
  writeFileSync(join(ws.root, "CHANGELOG.md"), "# Changelog\n\n## 0.0.9 (2026-01-01)\n\n- Old.\n");
  await assert.rejects(run(["assemble", "--tag", RC, "--out", ws.out], { root: ws.root, fetch: () => assert.fail("no request"), log() {} }), /CHANGELOG\.md has no "## 0\.1\.0" heading/);
});

// ---------------------------------------------------------------- the CLI: no dry run, --commit

test("TB-094c C1: --dry-run is removed: assemble and publish refuse it before any request or write", async (t) => {
  const ws = stage(workspace(t));
  for (const argv of [["publish", "--tag", RC, "--dir", ws.out, "--dry-run"], ["assemble", "--tag", RC, "--out", join(dirname(ws.root), "other"), "--dry-run"]]) {
    const api = fakeApi();
    const { error } = await runPublish(ws, api, { argv });
    assert.ok(error, `${argv.join(" ")} must be refused`);
    assert.equal(api.calls.length, 0);
  }
  assert.equal(existsSync(join(dirname(ws.root), "other")), false, "nothing was assembled");
});

test("TB-094c C1: the usage line names --commit, has no --dry-run, and every other shape of arguments gets it", async (t) => {
  const ws = stage(workspace(t));
  const shapes = [[], ["assemble"], ["assemble", "--tag", RC], ["publish", "--tag", RC], ["publish", "--dir", ws.out], ["publish", "--tag", RC, "--dir", ws.out, "--out", "x"], ["publish", "--tag", RC, "--dir", ws.out, "--commit", COMMIT], ["assemble", "--tag", RC, "--out", "x", "--dir", ws.out], ["nothing", "--tag", RC]];
  for (const argv of shapes) {
    const api = fakeApi();
    const { error } = await runPublish(ws, api, { argv });
    assert.equal(error?.message, USAGE, JSON.stringify(argv));
    assert.equal(api.calls.length, 0);
  }
  assert.ok(!USAGE.includes("dry-run"));
});

test("TB-094c C1: --commit that is not 40 lowercase hex is the usage error, and nothing is written", async (t) => {
  const ws = workspace(t);
  for (const commit of ["", COMMIT.slice(0, 39), `${COMMIT}0`, COMMIT.toUpperCase(), `${COMMIT.slice(0, 39)}g`, "HEAD", ` ${COMMIT}`]) {
    const api = fakeApi();
    const { error } = await runPublish(ws, api, { argv: ["assemble", "--tag", RC, "--out", ws.out, "--commit", commit] });
    assert.equal(error?.message, USAGE, JSON.stringify(commit));
  }
  assert.equal(existsSync(ws.out), false, "a refused run writes nothing");
});

test("TB-094c AC27: assemble --commit writes notes that end with the Mac line and the 40-hex commit; with no --commit the notes end as before", async (t) => {
  const ws = workspace(t, { tag: FINAL });
  await run(["assemble", "--tag", FINAL, "--out", ws.out, "--commit", COMMIT], { root: ws.root, fetch: () => assert.fail("no request"), log() {} });
  const notes = readFileSync(join(ws.out, "notes.md"), "utf8");
  assert.equal(notes, `${SECTION}\n\n### Not verified\n\n${NV1}\n${NV2}\n\nBuilt on the maintainer's Mac from commit ${COMMIT}.\n`);
  await run(["assemble", "--tag", FINAL, "--out", ws.out], { root: ws.root, fetch: () => assert.fail("no request"), log() {} });
  assert.equal(readFileSync(join(ws.out, "notes.md"), "utf8"), `${SECTION}\n\n### Not verified\n\n${NV1}\n${NV2}\n`);
});

// ---------------------------------------------------------------- local refusals

const withoutNotes = (ws) => (rmSync(join(ws.out, "notes.md")), ws);

test("TB-094 local checks: an extra file, a missing notes.md, a wrong name in SHA256SUMS and a wrong hash each refuse before any request", async (t) => {
  const cases = [
    [stage(workspace(t), { extra: "stray.txt" }), (ws) => `${ws.out} must hold exactly ${ws.name}, SHA256SUMS and notes.md.`],
    [withoutNotes(stage(workspace(t))), (ws) => `${ws.out} must hold exactly ${ws.name}, SHA256SUMS and notes.md.`],
    [stage(workspace(t), { sums: formatSums([{ sha256: sha256(DMG), name: "other.dmg" }]) }), (ws) => `SHA256SUMS does not match ${ws.name}; nothing was published.`],
    [stage(workspace(t), { sums: formatSums([{ sha256: sha256("changed"), name: NAME[RC] }]) }), (ws) => `SHA256SUMS does not match ${ws.name}; nothing was published.`],
    [stage(workspace(t), { sums: formatSums([{ sha256: sha256(DMG), name: NAME[RC] }, { sha256: sha256(DMG), name: "second.dmg" }]) }), (ws) => `SHA256SUMS does not match ${ws.name}; nothing was published.`],
  ];
  for (const [ws, message] of cases) {
    const api = fakeApi();
    const { error } = await runPublish(ws, api);
    assert.equal(error?.message, message(ws));
    assert.equal(api.calls.length, 0, "no request before the local checks pass");
  }
});

// ---------------------------------------------------------------- 31: order

test("TB-094 AC31: the calls run in the order of the contract, the release is a draft, and the PATCH that publishes is last", async (t) => {
  const ws = stage(workspace(t, { install: INSTALL }));
  const api = fakeApi({ releases: [{ tag_name: "v0.0.9", draft: false }], contents: { status: 200, sha: "0".repeat(40) } });
  const { error, logs } = await runPublish(ws, api);
  assert.equal(error, undefined);
  assert.deepEqual(sequence(api), [
    `GET api.github.com${R}/releases?per_page=100`,
    `GET api.github.com${R}/git/ref/tags/${RC}`,
    `GET api.github.com${R}/contents/install.sh?ref=main`,
    `PUT api.github.com${R}/contents/install.sh`,
    `POST api.github.com${R}/releases`,
    `POST uploads.github.com${R}/releases/4242/assets?name=${ws.name}`,
    `POST uploads.github.com${R}/releases/4242/assets?name=SHA256SUMS`,
    `GET api.github.com${R}/releases/assets/501`,
    `GET ${HOP_HOST}/501`,
    `GET api.github.com${R}/releases/assets/502`,
    `GET ${HOP_HOST}/502`,
    `PATCH api.github.com${R}/releases/4242`,
  ]);
  const create = api.calls.find((c) => c.method === "POST" && c.path === `${R}/releases`).json();
  assert.deepEqual(create, {
    tag_name: RC,
    target_commitish: COMMIT,
    name: "Test Bench 0.1.0-rc.8",
    body: readFileSync(join(ws.out, "notes.md"), "utf8"),
    draft: true,
    prerelease: true,
  });
  assert.equal(api.calls.at(-1).method, "PATCH");
  assert.equal(api.calls.filter((c) => c.method === "PATCH").length, 1, "one PATCH, the last call");
  assert.deepEqual(api.assets.get(501), DMG);
  assert.equal(api.assets.get(502).toString("utf8"), readFileSync(join(ws.out, "SHA256SUMS"), "utf8"));
  assert.equal(logs.at(-1), `published ${RC}: https://github.com/hakienit/test-bench-releases/releases/tag/${RC}`);
});

test("TB-094 AC31: the headers of every call, and the asset-host hop carries none", async (t) => {
  const ws = stage(workspace(t, { install: INSTALL }));
  const api = fakeApi();
  assert.equal((await runPublish(ws, api)).error, undefined);
  for (const call of api.calls) {
    if (call.host === HOP_HOST) {
      assert.deepEqual(call.headers, {}, `the hop to the asset host carries no header at all (call ${call.n})`);
      continue;
    }
    assert.equal(call.headers.authorization, `Bearer ${TOKEN}`, `call ${call.n} ${call.path}`);
    assert.equal(call.headers["x-github-api-version"], "2022-11-28");
    assert.equal(call.headers["user-agent"], "test-bench-release");
    if (call.host === "uploads.github.com") assert.equal(call.headers["content-type"], "application/octet-stream");
    if (/\/releases\/assets\/\d+$/.test(call.path)) {
      assert.equal(call.headers.accept, "application/octet-stream");
      assert.equal(call.redirect, "manual", "the redirect is followed by hand, so the token never goes to the asset host");
    } else if (call.host === "api.github.com") assert.equal(call.headers.accept, "application/vnd.github+json");
  }
  assert.equal(API, "https://api.github.com");
  assert.equal(UPLOADS, "https://uploads.github.com");
  assert.equal(REPO, "hakienit/test-bench-releases");
});

test("TB-094 AC31: a redirect that is not https, and more than three redirects, stop the run before the PATCH", async (t) => {
  const ws = stage(workspace(t));
  const plain = fakeApi({ respond: (c) => (/\/assets\/501$/.test(c.path) ? new Response(null, { status: 302, headers: { location: `http://${HOP_HOST}/501` } }) : undefined) });
  const a = await runPublish(ws, plain);
  assert.match(a.error?.message, /^cannot reach GitHub \(GET .*\): /);
  assert.ok(a.error.message.endsWith(` Release ${RC} stays a draft in hakienit/test-bench-releases; delete it there before running again.`), a.error.message);
  assert.equal(plain.calls.some((c) => c.method === "PATCH"), false);
  const loop = fakeApi({ respond: (c) => (c.host === HOP_HOST ? new Response(null, { status: 302, headers: { location: `https://${HOP_HOST}${c.path}x` } }) : undefined) });
  const b = await runPublish(ws, loop);
  assert.ok(b.error, "four hops are refused");
  assert.ok(loop.calls.filter((c) => c.host === HOP_HOST).length <= 3, "at most three hops are fetched");
  assert.equal(loop.calls.some((c) => c.method === "PATCH"), false);
});

// ---------------------------------------------------------------- 32: prerelease and latest

test("TB-094 AC32: an rc is a pre-release that is not made latest", async (t) => {
  const ws = stage(workspace(t));
  const api = fakeApi();
  assert.equal((await runPublish(ws, api)).error, undefined);
  assert.equal(api.state.release.prerelease, true);
  assert.equal(api.state.release.name, "Test Bench 0.1.0-rc.8");
  assert.deepEqual(api.calls.at(-1).json(), { draft: false, make_latest: "false" });
  assert.ok(api.state.release.body.startsWith("Pre-release for testing."));
});

test("TB-094 AC32: a final is not a pre-release and is made the latest", async (t) => {
  const ws = stage(workspace(t, { tag: FINAL }));
  const api = fakeApi();
  assert.equal((await runPublish(ws, api)).error, undefined);
  assert.equal(api.state.release.prerelease, false);
  assert.equal(api.state.release.tag_name, FINAL);
  assert.equal(api.state.release.name, "Test Bench 0.1.0");
  assert.equal(api.state.release.draft, true, "even a final is created as a draft");
  assert.deepEqual(api.calls.at(-1).json(), { draft: false, make_latest: "true" });
  assert.ok(!api.state.release.body.includes("Pre-release for testing."));
  assert.ok(api.assets.size === 2 && sequence(api).includes(`POST uploads.github.com${R}/releases/4242/assets?name=test-bench-0.1.0-macos-arm64.dmg`));
});

// ---------------------------------------------------------------- 33: verify

test("TB-094 AC33: a dmg that comes back changed fails with E3, and there is no PATCH", async (t) => {
  const ws = stage(workspace(t));
  const api = fakeApi({ corrupt: { [ws.name]: Buffer.concat([DMG, Buffer.from("!")]) } });
  const { error } = await runPublish(ws, api);
  assert.ok(error?.message.startsWith(`uploaded ${ws.name} does not match SHA256SUMS; release ${RC} stays a draft in hakienit/test-bench-releases`), error?.message);
  assert.equal(api.calls.some((c) => c.method === "PATCH"), false);
  assert.equal(api.calls.some((c) => c.method === "DELETE"), false);
  assert.equal(api.state.release.draft, true);
});

test("TB-094 AC33: a SHA256SUMS that comes back changed fails with E3, and there is no PATCH", async (t) => {
  const ws = stage(workspace(t));
  const api = fakeApi({ corrupt: { SHA256SUMS: Buffer.from(`${sha256("x")}  ${ws.name}\n`) } });
  const { error } = await runPublish(ws, api);
  assert.ok(error?.message.startsWith(`uploaded SHA256SUMS does not match SHA256SUMS; release ${RC} stays a draft in hakienit/test-bench-releases`), error?.message);
  assert.equal(api.calls.some((c) => c.method === "PATCH"), false);
});

// ---------------------------------------------------------------- 34: nothing replaced

test("TB-094 AC34: an existing release, a draft and an existing tag ref each stop the run with no write", async (t) => {
  const ws = stage(workspace(t));
  const E2 = `release ${RC} already exists in hakienit/test-bench-releases; nothing was changed`;
  const E2b = `tag ${RC} already exists in hakienit/test-bench-releases; nothing was changed`;
  const cases = [
    ["a published release", { releases: [{ tag_name: "v0.0.9", draft: false }, { tag_name: RC, draft: false }] }, E2],
    ["a draft", { releases: [{ tag_name: RC, draft: true }] }, E2],
    ["a tag ref with no release", { tagRef: true }, E2b],
  ];
  for (const [label, options, message] of cases) {
    const api = fakeApi(options);
    const { error } = await runPublish(ws, api);
    assert.ok(error?.message.startsWith(message), `${label}: ${error?.message}`);
    assert.deepEqual(writes(api), [], `${label}: no POST, PUT, PATCH or DELETE`);
  }
});

test("TB-094 AC34: a release of another tag does not stop the run", async (t) => {
  const ws = stage(workspace(t));
  const api = fakeApi({ releases: [{ tag_name: "v0.1.0-rc.80", draft: false }, { tag_name: "v0.1.0-rc.7", draft: true }] });
  assert.equal((await runPublish(ws, api)).error, undefined);
});

// ---------------------------------------------------------------- no final below the newest published final

const lower = (tag, newest) => `${tag} is lower than ${newest}, the newest published final in hakienit/test-bench-releases; publish a higher version. Release ${tag} was not published.`;
const published = (...tags) => tags.map((tag_name) => ({ tag_name, draft: false }));

test("TB-094 version order: a final lower than the newest published final is refused with the exact text, after the list call only", async (t) => {
  const ws = stage(workspace(t, { tag: FINAL, install: INSTALL }));
  const api = fakeApi({ releases: published("v0.2.0") });
  const { error } = await runPublish(ws, api);
  assert.equal(error?.message, lower(FINAL, "v0.2.0"));
  assert.deepEqual(sequence(api), [`GET api.github.com${R}/releases?per_page=100`], "only the list call; no install.sh commit, no draft");
  assert.deepEqual(writes(api), []);
});

test("TB-094 version order: the newest of several published finals is the one named, compared numerically", async (t) => {
  const ws = stage(workspace(t, { tag: FINAL }));
  const api = fakeApi({ releases: published("v0.9.0", "v0.10.0", "v0.2.0") });
  assert.equal((await runPublish(ws, api)).error?.message, lower(FINAL, "v0.10.0"));
  assert.deepEqual(writes(api), []);
});

test("TB-094 version order: a draft final and a published rc above it do not block a final", async (t) => {
  const ws = stage(workspace(t, { tag: FINAL }));
  const api = fakeApi({ releases: [{ tag_name: "v0.9.0", draft: true }, { tag_name: "v0.3.0-rc.1", draft: false }] });
  const { error } = await runPublish(ws, api);
  assert.equal(error, undefined);
  assert.equal(api.calls.at(-1).method, "PATCH");
});

test("TB-094 version order: 0.10.0 over a published 0.9.0 passes (numeric, not text, order)", async (t) => {
  const ws = stage(workspace(t, { tag: TEN }));
  const api = fakeApi({ releases: published("v0.9.0") });
  const { error } = await runPublish(ws, api);
  assert.equal(error, undefined);
  assert.equal(api.state.release.tag_name, TEN);
});

test("TB-094 version order: an rc is published even when a higher final is published", async (t) => {
  const ws = stage(workspace(t, { tag: RC9 }));
  const api = fakeApi({ releases: published("v0.2.0") });
  const { error } = await runPublish(ws, api);
  assert.equal(error, undefined);
  assert.equal(api.state.release.prerelease, true);
  assert.equal(api.calls.at(-1).method, "PATCH");
});

// ---------------------------------------------------------------- 36, 37: the token

const SCENARIOS = [
  ["success", {}],
  ["401 on the first call", { respond: (c) => (c.n === 1 ? status(401) : undefined) }],
  ["403 on the first call", { respond: (c) => (c.n === 1 ? status(403) : undefined) }],
  ["404 on the first call", { respond: (c) => (c.n === 1 ? status(404) : undefined) }],
  ["401 on the upload", { respond: (c) => (c.host === "uploads.github.com" ? status(401) : undefined) }],
  ["403 on the PATCH", { respond: (c) => (c.method === "PATCH" ? status(403) : undefined) }],
  ["500 on the draft", { respond: (c) => (c.method === "POST" && c.path === `${R}/releases` ? status(500) : undefined) }],
  ["a thrown network error that echoes the headers", { respond: (c) => { if (c.n === 1) throw new Error(`connect failed, sent ${c.headers.authorization} to ${c.url}`); } }],
  ["a thrown network error after the draft", { respond: (c) => { if (c.host === "uploads.github.com") throw new Error(`socket closed; token ${TOKEN}`); } }],
];

for (const [label, options] of SCENARIOS) {
  test(`TB-094c AC24: the token value is in no log line, no error message and no recorded URL (${label})`, async (t) => {
    const ws = stage(workspace(t, { install: INSTALL }));
    const api = fakeApi(options);
    const { error, logs } = await runPublish(ws, api);
    if (label === "success") assert.equal(error, undefined);
    else assert.ok(error, "the run must fail");
    if (error) {
      assert.ok(!error.message.includes(TOKEN), "the message holds the token");
      assert.ok(!String(error.stack ?? "").includes(TOKEN), "the stack holds the token");
      assert.ok(!error.message.includes("\n"), "one line");
    }
    assert.ok(logs.every((line) => !line.includes(TOKEN)), "a log line holds the token");
    assert.ok(api.calls.every((c) => !c.url.includes(TOKEN)), "a URL holds the token");
    assert.ok(api.calls.every((c) => !c.raw.includes(TOKEN)), "a request body holds the token");
  });
}

test("TB-094c AC24: a network error that echoes the token is reported as cannot reach GitHub with the token replaced by ***", async (t) => {
  const ws = stage(workspace(t));
  const api = fakeApi({ respond: (c) => { if (c.n === 1) throw new Error(`down: ${TOKEN}`); } });
  const { error } = await runPublish(ws, api);
  assert.match(error.message, /^cannot reach GitHub \(GET /);
  assert.ok(error.message.includes("***") && !error.message.includes(TOKEN), error.message);
  assert.ok(error.message.endsWith(` Release ${RC} was not published.`), error.message);
});

test("TB-094c AC25: from a shell the CLI has no token: it prints exactly E1 on stderr, nothing on stdout, makes no request, and exits 1", (t) => {
  const ws = stage(workspace(t));
  // A token in any variable is not read: the injected value is the only source. A shell has none, so E1 comes before any request.
  const env = { PATH: process.env.PATH, [REMOVED_TOKEN]: TOKEN, GH_TOKEN: TOKEN, GITHUB_TOKEN: TOKEN };
  const result = spawnSync(process.execPath, [SCRIPT, "publish", "--tag", RC, "--dir", ws.out], { env, encoding: "utf8", timeout: 30_000 });
  assert.equal(result.stderr, `${E1}\n`);
  assert.equal(result.stdout, "");
  assert.equal(result.status, 1);
});

test("TB-094c AC22: a token in the environment is not read: only deps.token counts", async (t) => {
  const ws = stage(workspace(t));
  const api = fakeApi();
  const before = { a: process.env[REMOVED_TOKEN], b: process.env.GH_TOKEN, c: process.env.GITHUB_TOKEN };
  process.env[REMOVED_TOKEN] = process.env.GH_TOKEN = process.env.GITHUB_TOKEN = TOKEN;
  try {
    const { error } = await runPublish(ws, api, { token: "" });
    assert.equal(error?.message, E1);
    assert.equal(api.calls.length, 0);
  } finally {
    for (const [key, value] of [[REMOVED_TOKEN, before.a], ["GH_TOKEN", before.b], ["GITHUB_TOKEN", before.c]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("TB-094c AC22: every request to api.github.com and uploads.github.com carries Bearer and the injected token, trimmed", async (t) => {
  const ws = stage(workspace(t, { install: INSTALL }));
  const api = fakeApi();
  assert.equal((await runPublish(ws, api, { token: `  ${TOKEN}\n` })).error, undefined);
  const hosts = new Set(api.calls.map((c) => c.host));
  assert.ok(hosts.has("api.github.com") && hosts.has("uploads.github.com"), [...hosts].join(","));
  for (const call of api.calls.filter((c) => c.host === "api.github.com" || c.host === "uploads.github.com")) {
    assert.equal(call.headers.authorization, `Bearer ${TOKEN}`, `call ${call.n} ${call.method} ${call.path}`);
  }
});

for (const [label, token] of [["no token", ""], ["spaces and a tab", "  \t "], ["a newline", "\n"]]) {
  test(`TB-094c AC25: ${label} fails with E1 and makes no request`, async (t) => {
    const ws = stage(workspace(t));
    const api = fakeApi();
    const { error } = await runPublish(ws, api, { token });
    assert.equal(error?.message, E1);
    assert.equal(api.calls.length, 0);
  });
}

for (const code of [401, 403, 404]) {
  test(`TB-094c AC25: ${code} on the first call fails with E1 after one call and writes nothing`, async (t) => {
    const ws = stage(workspace(t, { install: INSTALL }));
    const api = fakeApi({ respond: (c) => (c.n === 1 ? status(code) : undefined) });
    const { error } = await runPublish(ws, api);
    assert.equal(error?.message, E1);
    assert.ok(api.calls.length <= 1, `calls: ${sequence(api).join(", ")}`);
    assert.deepEqual(writes(api), []);
  });
}

test("TB-094c AC25: E1 after the draft exists says the release stays a draft (401 and 403); a 404 from the asset host is not E1", async (t) => {
  const ws = stage(workspace(t));
  for (const code of [401, 403]) {
    const rejected = fakeApi({ respond: (c) => (c.host === "uploads.github.com" ? status(code) : undefined) });
    const a = await runPublish(ws, rejected);
    assert.equal(a.error.message, `${E1} Release ${RC} stays a draft in hakienit/test-bench-releases; delete it there before running again.`);
    assert.equal(rejected.calls.some((c) => c.method === "PATCH"), false);
  }
  const hop = fakeApi({ respond: (c) => (c.host === HOP_HOST ? status(404) : undefined) });
  const b = await runPublish(ws, hop);
  assert.ok(!b.error.message.startsWith("GitHub rejected the gh login"), b.error.message);
  assert.match(b.error.message, /^GitHub answered 404 to GET /);
  assert.equal(hop.calls.some((c) => c.method === "PATCH"), false);
});

test("TB-094 C3: any other status fails with GitHub answered <status>, and the suffix tells whether a draft was left", async (t) => {
  const ws = stage(workspace(t));
  const before = fakeApi({ respond: (c) => (c.n === 2 ? status(500) : undefined) });
  const a = await runPublish(ws, before);
  assert.match(a.error.message, /^GitHub answered 500 to GET /);
  assert.ok(a.error.message.endsWith(` Release ${RC} was not published.`), a.error.message);
  assert.deepEqual(writes(before), []);
  const after = fakeApi({ respond: (c) => (c.method === "PATCH" ? status(422) : undefined) });
  const b = await runPublish(ws, after);
  assert.match(b.error.message, /^GitHub answered 422 to PATCH /);
  assert.ok(b.error.message.endsWith(` Release ${RC} stays a draft in hakienit/test-bench-releases; delete it there before running again.`), b.error.message);
  assert.equal(after.calls.some((c) => c.method === "DELETE"), false, "nothing is ever deleted");
});

// ---------------------------------------------------------------- 40: install.sh

test("TB-094 AC40: equal bytes make no commit, and the draft targets the head of main", async (t) => {
  const ws = stage(workspace(t, { install: INSTALL }));
  const api = fakeApi({ contents: { status: 200, sha: gitBlobSha(INSTALL) } });
  const { error, logs } = await runPublish(ws, api);
  assert.equal(error, undefined);
  assert.equal(api.calls.some((c) => c.method === "PUT"), false, "no PUT");
  assert.ok(sequence(api).includes(`GET api.github.com${R}/git/ref/heads/main`));
  assert.equal(api.state.release.target_commitish, HEAD);
  assert.ok(logs.includes("install.sh: unchanged"), logs.join("\n"));
});

test("TB-094 AC40: different bytes make one PUT whose content decodes to the file byte for byte, and the draft targets the new commit", async (t) => {
  const ws = stage(workspace(t, { install: INSTALL }));
  const old = "a".repeat(40);
  const api = fakeApi({ contents: { status: 200, sha: old } });
  const { error, logs } = await runPublish(ws, api);
  assert.equal(error, undefined);
  const puts = api.calls.filter((c) => c.method === "PUT");
  assert.equal(puts.length, 1);
  const body = puts[0].json();
  assert.deepEqual(Buffer.from(body.content, "base64"), INSTALL, "binary-safe, byte for byte");
  assert.deepEqual(body, { message: `chore: publish install.sh of ${RC}`, content: INSTALL.toString("base64"), branch: "main", sha: old });
  assert.equal(api.state.release.target_commitish, COMMIT);
  assert.ok(api.calls.findIndex((c) => c.method === "PUT") < api.calls.findIndex((c) => c.method === "POST" && c.path === `${R}/releases`), "install.sh is committed before the release exists");
  assert.ok(logs.includes("install.sh: committed 1234567 to hakienit/test-bench-releases main"), logs.join("\n"));
});

test("TB-094 AC40: when the file is not yet in the releases repository the PUT creates it with no sha", async (t) => {
  const ws = stage(workspace(t, { install: INSTALL }));
  const api = fakeApi({ contents: { status: 404 } });
  assert.equal((await runPublish(ws, api)).error, undefined);
  const put = api.calls.find((c) => c.method === "PUT").json();
  assert.equal("sha" in put, false);
  assert.deepEqual(Buffer.from(put.content, "base64"), INSTALL);
  assert.equal(api.state.release.target_commitish, COMMIT);
});

test("TB-094 AC40: the step runs for an rc and for a final", async (t) => {
  for (const tag of [RC, FINAL]) {
    const ws = stage(workspace(t, { tag, install: INSTALL }));
    const api = fakeApi({ contents: { status: 200, sha: "b".repeat(40) } });
    assert.equal((await runPublish(ws, api)).error, undefined);
    assert.equal(api.calls.filter((c) => c.method === "PUT").length, 1, tag);
  }
});

test("TB-094 AC40: with no install-mac.sh the step is skipped with one line and no contents call is made", async (t) => {
  const ws = stage(workspace(t));
  const api = fakeApi();
  const { error, logs } = await runPublish(ws, api);
  assert.equal(error, undefined);
  assert.deepEqual(api.calls.filter((c) => c.path.includes("/contents/")), []);
  assert.equal(api.calls.some((c) => c.method === "PUT"), false);
  assert.ok(logs.includes("install.sh: scripts/install-mac.sh is not in this tag; skipped"), logs.join("\n"));
  assert.ok(api.state.release, "the release is still created");
});

test("TB-094 AC40: gitBlobSha is the git blob hash (the sha GitHub reports for a file)", () => {
  assert.equal(gitBlobSha(Buffer.from("hello\n")), "ce013625030ba8dba906f756967f9e9ca394464a");
  assert.equal(gitBlobSha(Buffer.alloc(0)), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "tb094b-blob-"));
  try {
    writeFileSync(join(dir, "f"), INSTALL);
    const git = spawnSync("git", ["hash-object", join(dir, "f")], { encoding: "utf8" });
    if (git.status === 0) assert.equal(gitBlobSha(INSTALL), git.stdout.trim(), "the same as git hash-object");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 35: no dependency code

// The two reused files are node:* only, but desktop-package.mjs imports node:child_process and createRequire to build the app (never
// called here). Only release-publish.mjs itself must start no child process, so that module is checked on its own below.
const importsOf = (file) => [...readFileSync(file, "utf8").matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/g)].map((m) => m[1]);

test("TB-094 AC35: the import closure of release-publish.mjs is node: modules and files of scripts/ only, and the script itself starts no child process", () => {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const specifier of importsOf(file)) {
      if (specifier.startsWith("node:")) continue;
      if (specifier.startsWith(".")) {
        const target = resolve(dirname(file), specifier);
        assert.ok(target.startsWith(`${scriptsDir}/`), `${file} imports ${specifier}, outside scripts/`);
        assert.ok(existsSync(target), `${file} imports ${specifier}, which does not exist`);
        visit(target);
      } else assert.fail(`${file} imports ${specifier}: not a node: module and not a relative file`);
    }
  };
  visit(SCRIPT);
  assert.ok(seen.size >= 3, `the script reuses desktop-release.mjs and desktop-package.mjs: ${[...seen].join(", ")}`);
  const own = importsOf(SCRIPT);
  for (const forbidden of ["node:child_process", "node:worker_threads", "node:cluster"]) assert.ok(!own.includes(forbidden), `release-publish.mjs imports ${forbidden}`);
  assert.ok([...seen].every((file) => file.startsWith(scriptsDir)), "every file is in scripts/");
});

test("TB-094c AC35: the files of the closure run assemble and publish alone in a folder with no node_modules, as a clean runner has none", (t) => {
  const seenFiles = new Set();
  const collect = (file) => {
    if (seenFiles.has(file)) return;
    seenFiles.add(file);
    for (const specifier of importsOf(file)) if (specifier.startsWith(".")) collect(resolve(dirname(file), specifier));
  };
  collect(SCRIPT);
  const ws = workspace(t);
  const lone = ws.root;
  mkdirSync(join(lone, "scripts"), { recursive: true });
  for (const file of seenFiles) copyFileSync(file, join(lone, "scripts", file.slice(scriptsDir.length + 1)));
  const lonely = (...args) => spawnSync(process.execPath, [join(lone, "scripts", "release-publish.mjs"), ...args], { cwd: lone, env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 30_000 });
  const assembled = lonely("assemble", "--tag", RC, "--out", "release", "--commit", COMMIT);
  assert.equal(assembled.stderr, "");
  assert.equal(assembled.stdout, `assembled release: ${ws.name}, SHA256SUMS, notes.md\n`);
  assert.equal(assembled.status, 0);
  assert.ok(readFileSync(join(lone, "release", "notes.md"), "utf8").endsWith(`Built on the maintainer's Mac from commit ${COMMIT}.\n`));
  // A shell has no token, so publish ends at E1 without a request (accepted in the plan: publish runs in-process only).
  const published = lonely("publish", "--tag", RC, "--dir", "release");
  assert.equal(published.stderr, `${E1}\n`);
  assert.equal(published.status, 1);
  assert.equal(existsSync(join(lone, "node_modules")), false);
});

// ---------------------------------------------------------------- TB-094c: checkReleaseList, hasTagRef, progress, root

const LOWER_NEWEST = (tag, newest, suffix = "") => `${tag} is lower than ${newest}, the newest published final in hakienit/test-bench-releases; publish a higher version.${suffix}`;

test("TB-094c AC7: checkReleaseList refuses a published release and a draft of the tag, with the exact text", () => {
  assert.equal(typeof pub.checkReleaseList, "function");
  const E2 = `release ${RC} already exists in hakienit/test-bench-releases; nothing was changed`;
  for (const item of [{ tag_name: RC, draft: false }, { tag_name: RC, draft: true }]) {
    assert.throws(() => pub.checkReleaseList({ list: [{ tag_name: "v0.0.9", draft: false }, item], tag: RC }), { message: E2 });
  }
  assert.throws(() => pub.checkReleaseList({ list: [{ tag_name: RC, draft: true }], tag: RC, suffix: " Release x was not published." }), { message: E2 }, "the suffix is only for the lower-than text");
  pub.checkReleaseList({ list: [], tag: RC });
  pub.checkReleaseList({ list: [{ tag_name: "v0.1.0-rc.80", draft: false }, { tag_name: "v0.1.0-rc.7", draft: true }, null, {}], tag: RC });
});

test("TB-094c AC8: checkReleaseList refuses a final below the newest published final (numeric order, suffix appended), and nothing else", () => {
  const list = [{ tag_name: "v0.9.0", draft: false }, { tag_name: "v0.10.0", draft: false }, { tag_name: "v0.2.0", draft: false }, { tag_name: "v9.0.0", draft: true }, { tag_name: "v8.0.0-rc.1", draft: false }];
  assert.throws(() => pub.checkReleaseList({ list, tag: "v0.1.0" }), { message: LOWER_NEWEST("v0.1.0", "v0.10.0") });
  assert.throws(() => pub.checkReleaseList({ list, tag: "v0.9.9", suffix: " Release v0.9.9 was not published." }), { message: LOWER_NEWEST("v0.9.9", "v0.10.0", " Release v0.9.9 was not published.") });
  pub.checkReleaseList({ list, tag: "v0.10.0-rc.1" }); // an rc is never refused by this rule
  pub.checkReleaseList({ list, tag: "v0.0.1-rc.1" });
  pub.checkReleaseList({ list, tag: "v0.10.1" });
  pub.checkReleaseList({ list: [{ tag_name: "v0.9.0", draft: false }], tag: "v0.10.0" });
});

test("TB-094c AC7: hasTagRef is true only for the exact tag ref", () => {
  assert.equal(typeof pub.hasTagRef, "function");
  const ref = (name) => [{ ref: name }];
  assert.equal(pub.hasTagRef(ref(`refs/tags/${RC}`), RC), true);
  assert.equal(pub.hasTagRef([{ ref: "refs/tags/v0.1.0-rc.7" }, { ref: `refs/tags/${RC}` }], RC), true);
  for (const refs of [[], ref("refs/tags/v0.1.0-rc.80"), ref(`refs/tags/${RC}^{}`), ref(`refs/heads/${RC}`), ref(RC), [null, {}, { ref: 8 }]]) {
    assert.equal(pub.hasTagRef(refs, RC), false, JSON.stringify(refs));
  }
});

test("TB-094c AC29: progress holds the install.sh commit right after the PUT and the draft right after the draft POST", async (t) => {
  const ws = stage(workspace(t, { install: INSTALL }));
  const progress = {};
  const seen = {};
  const api = fakeApi({
    contents: { status: 200, sha: "a".repeat(40) },
    respond: (c) => {
      if (c.method === "PUT") seen.beforePutAnswer = { ...progress };
      if (c.method === "POST" && c.path === `${R}/releases`) seen.atDraftPost = { ...progress };
      if (c.host === "uploads.github.com" && seen.atFirstUpload === undefined) seen.atFirstUpload = { ...progress };
    },
  });
  assert.equal((await runPublish(ws, api, { progress })).error, undefined);
  assert.deepEqual(seen.beforePutAnswer, {}, "nothing is recorded before the PUT answers");
  assert.deepEqual(seen.atDraftPost, { installCommit: COMMIT }, "the commit is recorded, the draft is not yet");
  assert.deepEqual(seen.atFirstUpload, { installCommit: COMMIT, draft: true });
  assert.deepEqual(progress, { installCommit: COMMIT, draft: true });
});

test("TB-094c AC29: progress stays empty when the run stops before the PUT, and holds only the commit when the draft POST fails", async (t) => {
  const ws = stage(workspace(t, { install: INSTALL }));
  const early = {};
  await runPublish(ws, fakeApi({ respond: (c) => (c.n === 1 ? status(500) : undefined) }), { progress: early });
  assert.deepEqual(early, {});
  const putFails = {};
  const a = await runPublish(ws, fakeApi({ respond: (c) => (c.method === "PUT" ? status(500) : undefined) }), { progress: putFails });
  assert.ok(a.error);
  assert.ok(!putFails.installCommit && !putFails.draft, JSON.stringify(putFails));
  const draftFails = {};
  const b = await runPublish(ws, fakeApi({ respond: (c) => (c.method === "POST" && c.path === `${R}/releases` ? status(500) : undefined) }), { progress: draftFails });
  assert.ok(b.error);
  assert.equal(draftFails.installCommit, COMMIT);
  assert.ok(!draftFails.draft, "no draft exists: the POST failed");
});

test("TB-094c AC29: with install.sh unchanged there is no install commit, only the draft", async (t) => {
  const ws = stage(workspace(t, { install: INSTALL }));
  const progress = {};
  const api = fakeApi({ contents: { status: 200, sha: gitBlobSha(INSTALL) } });
  assert.equal((await runPublish(ws, api, { progress })).error, undefined);
  assert.ok(!progress.installCommit);
  assert.equal(progress.draft, true);
});

test("TB-094c AC26: publish reads install.sh and the notes from its root only, never from the checkout it lives in", async (t) => {
  const ws = stage(workspace(t, { install: INSTALL }));
  const own = readFileSync(join(scriptsDir, "install-mac.sh"));
  assert.notDeepEqual(own, INSTALL, "the fixture must differ from this repository's install-mac.sh");
  const api = fakeApi({ contents: { status: 404 } });
  assert.equal((await runPublish(ws, api)).error, undefined);
  assert.deepEqual(Buffer.from(api.calls.find((c) => c.method === "PUT").json().content, "base64"), INSTALL);
  assert.equal(api.state.release.body, readFileSync(join(ws.out, "notes.md"), "utf8"));
  assert.ok(api.state.release.body.includes(SECTION));
});
