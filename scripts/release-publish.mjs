// Desktop release publish (ADR 0083). `pnpm release` (release-mac.mjs) runs both commands in-process on the maintainer's
// Mac, with the token of the gh login; .github/workflows/release.yml runs only `assemble`.
//   assemble --tag <tag> --out <dir> [--commit <sha>]  copy the built dmg, write SHA256SUMS and notes.md (the notes name
//                                                      the commit when given)
//   publish --tag <tag> --dir <dir>                    publish them to hakienit/test-bench-releases
// publish refuses a tag that already has a release (a draft included) or a tag ref there, commits install.sh when
// its bytes differ, creates a draft at that commit, uploads both assets, downloads them back and checks them, and
// only then makes the release public. Every call is sent up to 3 times (waits of 2 s and 5 s) after 408, 429, a 5xx, a
// network error or an unreadable body, never after 401, 403, another 4xx or a hash mismatch (ADR 0084). A write is
// re-checked before it is sent again (the release list, the install.sh GET, the draft's asset list); the only delete is
// an incomplete asset of the file's own name in the draft of this run. After the last attempt a failure still leaves
// the draft. The token is injected by the caller (`deps.token`; a run from a shell has none and stops at E1); every message
// and log line passes `redact`, and no response body or header is printed. Asset redirects are followed with no header, so the token stays on GitHub's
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
  "- This release was built on the maintainer's Mac with pnpm release and published with the gh login. The hand checks of apps/desktop/e2e/RELEASE-CHECKLIST.md are recorded with the release, and a step not run or failed is added here.",
  "- Only the macOS (Apple silicon) installer is published; Windows and Linux are not built.",
].join("\n");

const SUMS = "SHA256SUMS";
const NOTES = "notes.md";
export const ATTEMPTS = 3;
export const RETRY_WAITS = [2000, 5000]; // ms, before attempt 2 and attempt 3
const R = `/repos/${REPO}`;
export const E1 = 'GitHub rejected the gh login; run gh auth status, or gh auth login as hakienit; see deploy/README.md section 9, "GitHub login".';
const USAGE = "Usage: release-publish.mjs assemble --tag <tag> --out <dir> [--commit <sha>] | publish --tag <tag> --dir <dir>";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function notesFor({ changelog, tag, commit }) {
  const { version, prerelease } = parseTag(tag);
  const body = releaseBody({ changelog, version, prerelease, notes: NOT_VERIFIED });
  return commit ? `${body}\nBuilt on the maintainer's Mac from commit ${commit}.\n` : body;
}

// The refusals read from the list of releases (drafts included): the tag has a release, or a final would go below the
// newest published final (a release candidate is never refused here; a draft is not published).
export function checkReleaseList({ list, tag, suffix = "" }) {
  if (list.some((item) => item?.tag_name === tag)) throw new Error(`release ${tag} already exists in ${REPO}; nothing was changed`);
  if (parseTag(tag).prerelease) return;
  const order = (a, b) => { const [x, y] = [a, b].map((name) => name.slice(1).split(".").map(Number)); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };
  const newest = list.filter((item) => item?.draft === false && /^v\d+\.\d+\.\d+$/.test(item.tag_name ?? "")).map((item) => item.tag_name).sort(order).at(-1);
  if (newest && order(tag, newest) < 0) throw new Error(`${tag} is lower than ${newest}, the newest published final in ${REPO}; publish a higher version.${suffix}`);
}

// The answer of git/matching-refs/tags/<tag> holds that exact tag (a longer tag with the same prefix does not count).
export const hasTagRef = (refs, tag) => Array.isArray(refs) && refs.some((item) => item?.ref === `refs/tags/${tag}`);

// The sha GitHub reports for a file in a repository: sha1 of `blob <length>\0` followed by the bytes.
export function gitBlobSha(bytes) {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function assemble({ root, tag, out, commit, log }) {
  const { label } = parseTag(tag);
  const name = installerFileName("darwin-arm64", label);
  const dmg = join(root, "apps", "desktop", "dist", "app", name);
  if (!existsSync(dmg)) throw new Error(`${dmg} is missing; build it with desktop-package.mjs first.`);
  // Read everything before <out> is removed, so a refusal deletes nothing.
  const sums = formatSums([{ sha256: sha256(readFileSync(dmg)), name }]);
  const notes = notesFor({ changelog: readFileSync(join(root, "CHANGELOG.md"), "utf8"), tag, commit });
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

async function publish({ root, fetch, sleep, log, tag, dir, state, progress }) {
  const release = readRelease({ root, tag, dir });
  const { label, prerelease, name } = release;
  const { token } = state;
  if (!token) throw new Error(E1);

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

  const retryable = (status) => status === 408 || status === 429 || status >= 500;
  // The error of one failed attempt that may be sent again; `retry` is the reason in the Retrying line.
  const transient = (error, why) => Object.assign(error, { retry: String(why) });
  const failed = (status, method, path) => retryable(status) ? transient(answered(status, method, path), status) : answered(status, method, path);
  const lost = (method, path, error) => transient(unreachable(method, path, error), error?.message ?? error);

  // Up to ATTEMPTS tries of `attempt(n)`. Order per retry: log, sleep, attempt (whose re-check comes before its send).
  // When the tries run out, `retry` is removed, so an outer `retrying` never sends the same request again.
  async function retrying(method, path, attempt) {
    for (let n = 1; ; n++) {
      try {
        return await attempt(n);
      } catch (error) {
        if (error?.retry === undefined || n === ATTEMPTS) { if (error) delete error.retry; throw error; }
        log(`Retrying ${method} ${path} (attempt ${n + 1} of ${ATTEMPTS}) in ${RETRY_WAITS[n - 1] / 1000}s: ${error.retry}.`);
        await sleep(RETRY_WAITS[n - 1]);
      }
    }
  }
  // One authenticated attempt. 401 or 403 is E1 on every call (with the draft suffix once the draft exists). The token
  // never follows a redirect: `redirect: "manual"` on every call, and a 3xx is only followed by `download`.
  async function once(method, host, path, { body, headers = {}, expect, e1On404 = false } = {}) {
    let res;
    try {
      res = await fetch(`${host}${path}`, { method, headers: { ...base, ...headers }, body, redirect: "manual" });
    } catch (error) {
      throw lost(method, path, error);
    }
    if (res.status === 401 || res.status === 403 || (e1On404 && res.status === 404)) {
      throw new Error(state.draft ? `${E1}${suffix()}` : E1);
    }
    if (!expect.includes(res.status)) throw failed(res.status, method, path);
    return res;
  }
  const call = (method, host, path, options) => retrying(method, path, () => once(method, host, path, options));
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
  const readReleases = async () => json(await call("GET", API, listPath, { expect: [200], e1On404: true }), "GET", listPath, Array.isArray);
  checkReleaseList({ list: await readReleases(), tag, suffix: suffix() });

  // 2. No tag ref: target_commitish is ignored for an existing tag.
  const refRes = await call("GET", API, `${R}/git/ref/tags/${tag}`, { expect: [200, 404] });
  if (refRes.status === 200) throw new Error(`tag ${tag} already exists in ${REPO}; nothing was changed`);

  // 3 and 4. install.sh on the releases repo's main, committed only when the bytes differ; the draft targets that commit.
  let target;
  let maybeCommitted = false;
  const script = join(root, "scripts", "install-mac.sh");
  if (existsSync(script)) {
    const bytes = readFileSync(script);
    const contentsPath = `${R}/contents/install.sh`;
    const getPath = `${contentsPath}?ref=main`;
    // A retry starts again from the GET, so a PUT that landed but lost its answer is seen as unchanged.
    target = await retrying("PUT", contentsPath, async (n) => {
      const current = await call("GET", API, getPath, { expect: [200, 404] });
      const remoteSha = current.status === 200 ? (await json(current, "GET", getPath, (data) => isSha(data?.sha))).sha : undefined;
      if (gitBlobSha(bytes) === remoteSha) {
        // Attempt 2 or 3 follows a PUT whose answer was lost: it may have made the head of main.
        maybeCommitted = n > 1;
        log("install.sh: unchanged");
        return undefined;
      }
      const put = await once("PUT", API, contentsPath, {
        body: JSON.stringify({
          message: `chore: publish install.sh of ${tag}`,
          content: bytes.toString("base64"),
          branch: "main",
          ...(remoteSha ? { sha: remoteSha } : {}),
        }),
        expect: [200, 201],
      });
      const sha = (await json(put, "PUT", contentsPath, (data) => isSha(data?.commit?.sha))).commit.sha;
      progress.installCommit = sha;
      log(`install.sh: committed ${sha.slice(0, 7)} to ${REPO} main`);
      return sha;
    });
  } else log("install.sh: scripts/install-mac.sh is not in this tag; skipped");
  if (!target) {
    const headPath = `${R}/git/ref/heads/main`;
    target = (await json(await call("GET", API, headPath, { expect: [200] }), "GET", headPath, (data) => isSha(data?.object?.sha))).object.sha;
    if (maybeCommitted) progress.installCommit = target;
  }

  // 5. The draft. From here on every failure says that the draft stays.
  const releasesPath = `${R}/releases`;
  // A retry first reads the list: a draft of this tag is the one a lost answer made (step 1 saw no release of the tag).
  const isId = (value) => Number.isInteger(value) && value > 0;
  const draftBody = JSON.stringify({
    tag_name: tag, target_commitish: target, name: `Test Bench ${label}`, body: release.notes, draft: true, prerelease,
  });
  const id = await retrying("POST", releasesPath, async (n) => {
    if (n > 1) {
      const list = await readReleases();
      const mine = list.find((item) => item?.tag_name === tag);
      if (mine?.draft === true && isId(mine.id)) {
        state.draft = true;
        progress.draft = true;
        return mine.id;
      }
      // A release of the tag that cannot be adopted: the earlier POST may still have made a draft of this run.
      if (mine) {
        state.draft = true;
        throw new Error(`release ${tag} already exists in ${REPO} and is not a draft this run can use; a draft of this run may also be there.${suffix()}`);
      }
    }
    let created;
    try {
      created = await once("POST", API, releasesPath, { body: draftBody, expect: [201] });
    } catch (error) {
      // A lost answer or a 408, 429 or 5xx may still have made the draft: the caller's Left note names it.
      if (error?.retry !== undefined) progress.draft = true;
      throw error;
    }
    state.draft = true;
    progress.draft = true;
    return (await json(created, "POST", releasesPath, (data) => isId(data?.id))).id;
  });

  // 6 and 7. The assets. A retry first reads the draft's assets: one of the file's name that is uploaded with the
  // file's size is kept, any other one of that name is deleted before the upload is sent again.
  const assetIds = {};
  for (const [file, bytes] of [[name, release.dmg], [SUMS, release.sumsBytes]]) {
    const path = `${R}/releases/${id}/assets?name=${encodeURIComponent(file)}`;
    assetIds[file] = await retrying("POST", path, async (n) => {
      if (n > 1) {
        const assetsPath = `${R}/releases/${id}/assets?per_page=100`;
        const assets = await json(await call("GET", API, assetsPath, { expect: [200] }), "GET", assetsPath, Array.isArray);
        const left = assets.find((asset) => asset?.name === file);
        if (left?.state === "uploaded" && left.size === bytes.length && isId(left.id)) return left.id;
        if (isId(left?.id)) await call("DELETE", API, `${R}/releases/assets/${left.id}`, { expect: [204, 404] });
      }
      const res = await once("POST", UPLOADS, path, { body: bytes, headers: { "content-type": "application/octet-stream" }, expect: [201] });
      return (await json(res, "POST", path, (data) => isId(data?.id))).id;
    });
  }

  // 8 and 9. Download both back. The API answers with a redirect to the asset host, which is fetched with no header
  // at all, https only, at most 3 hops; any failure names the API path, never the redirect URL.
  // A transient status or error on any hop, or a body that cannot be read, starts the whole download again.
  function download(assetId) {
    const path = `${R}/releases/assets/${assetId}`;
    return retrying("GET", path, async () => {
      let res = await once("GET", API, path, { headers: { accept: "application/octet-stream" }, expect: [200, 301, 302, 303, 307, 308] });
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
          throw lost("GET", path, error);
        }
      }
      if (res.status !== 200) throw failed(res.status, "GET", path);
      try {
        return Buffer.from(await res.arrayBuffer());
      } catch (error) {
        throw lost("GET", path, error);
      }
    });
  }
  const expected = parseSums(release.sumsBytes.toString("utf8"))[0].sha256;
  const stays = (file) => new Error(`uploaded ${file} does not match ${SUMS}; release ${tag} stays a draft in ${REPO}`);
  if (sha256(await download(assetIds[name])) !== expected) throw stays(name);
  if (!(await download(assetIds[SUMS])).equals(release.sumsBytes)) throw stays(SUMS);

  // 10. Publish: an rc is a pre-release, a final is the latest.
  await sendJson("PATCH", `${R}/releases/${id}`, { draft: false, make_latest: prerelease ? "false" : "true" }, [200]);
  log(`published ${tag}: https://github.com/${REPO}/releases/tag/${tag}`);
}

// The seam for tests and for release-mac.mjs: the checkout folder, the token, fetch, sleep, the log and the progress record
// (install.sh commit, draft made; read by the caller after a failure) are injected.
export async function run(argv, deps = {}) {
  const {
    root = ROOT, token = "", fetch = globalThis.fetch, sleep = (ms) => new Promise((done) => setTimeout(done, ms)), log = console.log, progress = {},
  } = deps;
  const state = { token: String(token).trim(), draft: false };
  // The token is replaced before newlines are folded, so a token with a line break inside is still matched.
  const redact = (text) => (state.token ? String(text).replaceAll(state.token, "***") : String(text)).replace(/\s*\n\s*/g, " ");
  const say = (line) => log(redact(line));
  try {
    const { positionals, values } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { tag: { type: "string" }, out: { type: "string" }, dir: { type: "string" }, commit: { type: "string" } },
    });
    const [command, ...rest] = positionals;
    const commit = values.commit;
    if (command === "assemble" && rest.length === 0 && values.tag && values.out && !values.dir && (commit === undefined || /^[0-9a-f]{40}$/.test(commit))) {
      assemble({ root, tag: values.tag, out: values.out, commit, log: say });
    } else if (command === "publish" && rest.length === 0 && values.tag && values.dir && !values.out && commit === undefined) {
      await publish({ root, fetch, sleep, log: say, tag: values.tag, dir: values.dir, state, progress });
    } else {
      throw new Error(USAGE);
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
