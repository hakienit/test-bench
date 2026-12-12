// Desktop release publish (ADR 0082), run by the release workflow (.github/workflows/release.yml).
//   assemble --tag <tag> --out <dir>             copy the built dmg, write SHA256SUMS and notes.md (mac job)
//   publish --tag <tag> --dir <dir> [--dry-run]  publish them to hakienit/test-bench-releases (publish job)
// publish refuses a tag that already has a release (a draft included) or a tag ref there, commits install.sh when
// its bytes differ, creates a draft at that commit, uploads both assets, downloads them back and checks them, and
// only then makes the release public. Nothing is retried, deleted or replaced: a failure after the draft leaves a
// draft. The token comes from RELEASES_REPO_TOKEN (real runs only); every message and log line passes `redact`, and
// no response body or header is printed. Asset redirects are followed with no header, so the token stays on GitHub's
// API hosts. Node built-ins only; no child process.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { installerFileName } from "./desktop-package.mjs";
import { formatSums, parseSums, parseTag, releaseBody } from "./desktop-release.mjs";

export const REPO = "hakienit/test-bench-releases";
export const API = "https://api.github.com";
export const UPLOADS = "https://uploads.github.com";
export const NOT_VERIFIED = [
  "- This release was built and published by the release workflow. The hand checks of apps/desktop/e2e/RELEASE-CHECKLIST.md are recorded with the release, and a step not run or failed is added here.",
  "- Only the macOS (Apple silicon) installer is published; Windows and Linux are not built.",
].join("\n");

const SUMS = "SHA256SUMS";
const NOTES = "notes.md";
const R = `/repos/${REPO}`;
const E1 = 'RELEASES_REPO_TOKEN is missing or was rejected; see deploy/README.md section 9, "Release token".';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function notesFor({ changelog, tag }) {
  const { version, prerelease } = parseTag(tag);
  return releaseBody({ changelog, version, prerelease, notes: NOT_VERIFIED });
}

// The sha GitHub reports for a file in a repository: sha1 of `blob <length>\0` followed by the bytes.
export function gitBlobSha(bytes) {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function assemble({ root, tag, out, log }) {
  const { label } = parseTag(tag);
  const name = installerFileName("darwin-arm64", label);
  const dmg = join(root, "apps", "desktop", "dist", "app", name);
  if (!existsSync(dmg)) throw new Error(`${dmg} is missing; build it with desktop-package.mjs first.`);
  // Read everything before <out> is removed, so a refusal deletes nothing.
  const sums = formatSums([{ sha256: sha256(readFileSync(dmg)), name }]);
  const notes = notesFor({ changelog: readFileSync(join(root, "CHANGELOG.md"), "utf8"), tag });
  const dir = resolve(root, out);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  copyFileSync(dmg, join(dir, name));
  writeFileSync(join(dir, SUMS), sums);
  writeFileSync(join(dir, NOTES), notes);
  log(`assembled ${out}: ${name}, ${SUMS}, ${NOTES}`);
}

// The local checks of both modes: the folder holds exactly the three files and SHA256SUMS matches the dmg.
function readRelease({ root, tag, dir: given }) {
  const { label, prerelease } = parseTag(tag);
  const name = installerFileName("darwin-arm64", label);
  const dir = resolve(root, given);
  const listed = existsSync(dir) ? readdirSync(dir).sort() : [];
  if (listed.join("\n") !== [name, NOTES, SUMS].sort().join("\n")) {
    throw new Error(`${given} must hold exactly ${name}, ${SUMS} and ${NOTES}.`);
  }
  const dmg = readFileSync(join(dir, name));
  const sumsBytes = readFileSync(join(dir, SUMS));
  let entries;
  try {
    entries = parseSums(sumsBytes.toString("utf8"));
  } catch {
    entries = [];
  }
  if (entries.length !== 1 || entries[0].name !== name || entries[0].sha256 !== sha256(dmg)) {
    throw new Error(`${SUMS} does not match ${name}; nothing was published.`);
  }
  return { label, prerelease, name, dmg, sumsBytes, notes: readFileSync(join(dir, NOTES), "utf8") };
}

async function publish({ root, env, fetch, log, tag, dir, state }) {
  const release = readRelease({ root, tag, dir });
  const { label, prerelease, name } = release;
  const token = (env.RELEASES_REPO_TOKEN ?? "").trim();
  if (!token) throw new Error(E1);
  state.token = token;

  const suffix = () => state.draft
    ? ` Release ${tag} stays a draft in ${REPO}; delete it there before running again.`
    : ` Release ${tag} was not published.`;
  const answered = (status, method, path) => new Error(`GitHub answered ${status} to ${method} ${path}.${suffix()}`);
  const unreachable = (method, path, error) => new Error(`cannot reach GitHub (${method} ${path}): ${error?.message ?? error}${suffix()}`);
  const base = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "test-bench-release",
  };

  // One authenticated call. 401 or 403 is E1 on every call (with the draft suffix once the draft exists). The token
  // never follows a redirect: `redirect: "manual"` on every call, and a 3xx is only followed by `download`.
  async function call(method, host, path, { body, headers = {}, expect, e1On404 = false } = {}) {
    let res;
    try {
      res = await fetch(`${host}${path}`, { method, headers: { ...base, ...headers }, body, redirect: "manual" });
    } catch (error) {
      throw unreachable(method, path, error);
    }
    if (res.status === 401 || res.status === 403 || (e1On404 && res.status === 404)) {
      throw new Error(state.draft ? `${E1}${suffix()}` : E1);
    }
    if (!expect.includes(res.status)) throw answered(res.status, method, path);
    return res;
  }
  // A JSON answer; a body that is not JSON (or not the expected shape) is reported by status, never quoted.
  async function json(res, method, path, valid) {
    let data;
    try {
      data = await res.json();
    } catch {
      throw answered(res.status, method, path);
    }
    if (!valid(data)) throw answered(res.status, method, path);
    return data;
  }
  const sendJson = (method, path, data, expect) =>
    call(method, API, path, { body: JSON.stringify(data), expect });
  const isSha = (value) => typeof value === "string" && /^[0-9a-f]{40}$/.test(value);

  // 1. No release for the tag, a draft included.
  // ponytail: one page of the 100 newest releases; call 2 catches any published release beyond it, but a draft
  // older than the 100 newest is not seen. Page through `link` headers if the repository ever holds that many.
  const listPath = `${R}/releases?per_page=100`;
  const list = await json(await call("GET", API, listPath, { expect: [200], e1On404: true }), "GET", listPath, Array.isArray);
  if (list.some((item) => item?.tag_name === tag)) throw new Error(`release ${tag} already exists in ${REPO}; nothing was changed`);

  // A final never goes below the newest published final (a release candidate is never refused here). A draft is not published.
  if (!prerelease) {
    const order = (a, b) => { const [x, y] = [a, b].map((name) => name.slice(1).split(".").map(Number)); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };
    const newest = list.filter((item) => item?.draft === false && /^v\d+\.\d+\.\d+$/.test(item.tag_name ?? "")).map((item) => item.tag_name).sort(order).at(-1);
    if (newest && order(tag, newest) < 0) throw new Error(`${tag} is lower than ${newest}, the newest published final in ${REPO}; publish a higher version.${suffix()}`);
  }

  // 2. No tag ref: target_commitish is ignored for an existing tag.
  const refRes = await call("GET", API, `${R}/git/ref/tags/${tag}`, { expect: [200, 404] });
  if (refRes.status === 200) throw new Error(`tag ${tag} already exists in ${REPO}; nothing was changed`);

  // 3 and 4. install.sh on the releases repo's main, committed only when the bytes differ; the draft targets that commit.
  let target;
  const script = join(root, "scripts", "install-mac.sh");
  if (existsSync(script)) {
    const bytes = readFileSync(script);
    const contentsPath = `${R}/contents/install.sh`;
    const getPath = `${contentsPath}?ref=main`;
    const current = await call("GET", API, getPath, { expect: [200, 404] });
    const remoteSha = current.status === 200 ? (await json(current, "GET", getPath, (data) => isSha(data?.sha))).sha : undefined;
    if (gitBlobSha(bytes) !== remoteSha) {
      const put = await sendJson("PUT", contentsPath, {
        message: `chore: publish install.sh of ${tag}`,
        content: bytes.toString("base64"),
        branch: "main",
        ...(remoteSha ? { sha: remoteSha } : {}),
      }, [200, 201]);
      target = (await json(put, "PUT", contentsPath, (data) => isSha(data?.commit?.sha))).commit.sha;
      log(`install.sh: committed ${target.slice(0, 7)} to ${REPO} main`);
    } else log("install.sh: unchanged");
  } else log("install.sh: scripts/install-mac.sh is not in this tag; skipped");
  if (!target) {
    const headPath = `${R}/git/ref/heads/main`;
    target = (await json(await call("GET", API, headPath, { expect: [200] }), "GET", headPath, (data) => isSha(data?.object?.sha))).object.sha;
  }

  // 5. The draft. From here on every failure says that the draft stays.
  const releasesPath = `${R}/releases`;
  const created = await sendJson("POST", releasesPath, {
    tag_name: tag, target_commitish: target, name: `Test Bench ${label}`, body: release.notes, draft: true, prerelease,
  }, [201]);
  state.draft = true;
  const { id } = await json(created, "POST", releasesPath, (data) => Number.isInteger(data?.id) && data.id > 0);

  // 6 and 7. The assets.
  const assetIds = {};
  for (const [file, bytes] of [[name, release.dmg], [SUMS, release.sumsBytes]]) {
    const path = `${R}/releases/${id}/assets?name=${encodeURIComponent(file)}`;
    const res = await call("POST", UPLOADS, path, { body: bytes, headers: { "content-type": "application/octet-stream" }, expect: [201] });
    assetIds[file] = (await json(res, "POST", path, (data) => Number.isInteger(data?.id) && data.id > 0)).id;
  }

  // 8 and 9. Download both back. The API answers with a redirect to the asset host, which is fetched with no header
  // at all, https only, at most 3 hops; any failure names the API path, never the redirect URL.
  async function download(assetId) {
    const path = `${R}/releases/assets/${assetId}`;
    let res = await call("GET", API, path, { headers: { accept: "application/octet-stream" }, expect: [200, 301, 302, 303, 307, 308] });
    let url = `${API}${path}`;
    for (let hop = 0; [301, 302, 303, 307, 308].includes(res.status); hop++) {
      if (hop === 3) throw unreachable("GET", path, "more than 3 redirects");
      const location = res.headers.get("location");
      if (!location) throw answered(res.status, "GET", path);
      let next;
      try {
        next = new URL(location, url);
      } catch {
        throw unreachable("GET", path, "the redirect is not a URL");
      }
      if (next.protocol !== "https:") throw unreachable("GET", path, "the redirect is not https");
      url = next.href;
      try {
        res = await fetch(url, { redirect: "manual" });
      } catch (error) {
        throw unreachable("GET", path, error);
      }
    }
    if (res.status !== 200) throw answered(res.status, "GET", path);
    try {
      return Buffer.from(await res.arrayBuffer());
    } catch (error) {
      throw unreachable("GET", path, error);
    }
  }
  const expected = parseSums(release.sumsBytes.toString("utf8"))[0].sha256;
  const stays = (file) => new Error(`uploaded ${file} does not match ${SUMS}; release ${tag} stays a draft in ${REPO}`);
  if (sha256(await download(assetIds[name])) !== expected) throw stays(name);
  if (!(await download(assetIds[SUMS])).equals(release.sumsBytes)) throw stays(SUMS);

  // 10. Publish: an rc is a pre-release, a final is the latest.
  await sendJson("PATCH", `${R}/releases/${id}`, { draft: false, make_latest: prerelease ? "false" : "true" }, [200]);
  log(`published ${tag}: https://github.com/${REPO}/releases/tag/${tag}`);
}

// The seam for tests: the checkout folder, the environment, fetch and the log are injected.
export async function run(argv, deps = {}) {
  const { root = ROOT, env = process.env, fetch = globalThis.fetch, log = console.log } = deps;
  const state = { token: "", draft: false };
  // The token is replaced before newlines are folded, so a token with a line break inside is still matched.
  const redact = (text) => (state.token ? String(text).replaceAll(state.token, "***") : String(text)).replace(/\s*\n\s*/g, " ");
  const say = (line) => log(redact(line));
  try {
    const { positionals, values } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { tag: { type: "string" }, out: { type: "string" }, dir: { type: "string" }, "dry-run": { type: "boolean" } },
    });
    const [command, ...rest] = positionals;
    if (command === "assemble" && rest.length === 0 && values.tag && values.out && !values.dir && !values["dry-run"]) {
      assemble({ root, tag: values.tag, out: values.out, log: say });
    } else if (command === "publish" && rest.length === 0 && values.tag && values.dir && !values.out) {
      if (values["dry-run"]) {
        const { name } = readRelease({ root, tag: values.tag, dir: values.dir });
        say(`dry run: would publish ${values.tag} to ${REPO} with ${name}, ${SUMS}`);
      } else await publish({ root, env, fetch, log: say, tag: values.tag, dir: values.dir, state });
    } else {
      throw new Error("Usage: release-publish.mjs assemble --tag <tag> --out <dir> | publish --tag <tag> --dir <dir> [--dry-run]");
    }
  } catch (error) {
    throw new Error(redact(error?.message ?? error));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
