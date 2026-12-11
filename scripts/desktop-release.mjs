// Desktop release steps (ADR 0019, deploy/README.md section 9). One plain stderr line and exit 1 on refusal.
//   check   --tag <tag>                 versions of the desktop app, the server and CHANGELOG.md match the tag
//   upload  --tag <tag> --dir <dir>     CI only, protected tag: the Linux and Windows installers and SHA256SUMS.ci
//   mac     --tag <tag>                 the PM's Mac: install without dependency scripts and build the dmg from a clean
//                                       checkout of the tag, then SHA256SUMS (the CI lines byte for byte plus the dmg line)
//   release --tag <tag> --notes <file>  clean checkout of the tag; every file matches SHA256SUMS, then the GitLab
//                                       release with four links
// Files go to the generic package test-bench-desktop/<label>, each name written once (the project denies generic
// duplicates). mac and release trust the CI files (installers, SHA256SUMS.ci) only when GitLab lists them as uploaded
// by a pipeline of the tag's commit in this project: a Developer can upload package files too.
// The token comes only from the environment (CI_JOB_TOKEN in CI, GITLAB_TOKEN elsewhere) and goes only into a
// request header to an https API; GITLAB_TOKEN is removed from process.env first, so no child process sees it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { installerFileName, main as buildDesktop, pnpm as runPnpm, PLATFORMS } from "./desktop-package.mjs";

const PACKAGE = "test-bench-desktop";
const SUMS = "SHA256SUMS";
const CI_SUMS = "SHA256SUMS.ci";

export function parseTag(tag) {
  const match = /^v(\d+\.\d+\.\d+)(-rc\.(\d+))?$/.exec(tag ?? "");
  if (!match) throw new Error(`Not a release tag: ${tag} (expected vX.Y.Z or vX.Y.Z-rc.N).`);
  return { version: match[1], label: tag.slice(1), prerelease: Boolean(match[2]) };
}

const headingOf = (version) => new RegExp(`^## ${version.replaceAll(".", "\\.")}( \\(.*\\))?$`, "m");

// Every mismatch in one message (AC5). serverVersion is undefined when main.ts has no VERSION line.
export function checkVersions({ tag, desktopVersion, serverVersion, changelog }) {
  const { version, label } = parseTag(tag);
  const problems = [];
  if (desktopVersion !== version) problems.push(`apps/desktop/package.json has ${desktopVersion}`);
  if (serverVersion !== version) {
    problems.push(serverVersion === undefined ? "apps/server/src/main.ts has no VERSION" : `apps/server/src/main.ts has ${serverVersion}`);
  }
  if (!headingOf(version).test(changelog)) problems.push(`CHANGELOG.md has no "## ${version}" heading`);
  if (problems.length > 0) throw new Error(`Release check failed for ${tag}: ${problems.join("; ")}.`);
  return label;
}

// AC3: a dirty tree (untracked files included) or a HEAD that is not the tag builds nothing.
export function preflight({ porcelain, head, tagCommit, tag }) {
  if (porcelain.trim()) throw new Error("Uncommitted changes in the working tree; commit or remove them before a release build.");
  if (!tagCommit) throw new Error(`Tag ${tag} does not exist here; fetch tags first.`);
  if (head !== tagCommit) {
    throw new Error(`HEAD is ${head.slice(0, 7)}, not the commit of ${tag} (${tagCommit.slice(0, 7)}); check out the tag first.`);
  }
}

// `<64 lowercase hex><two spaces><file name>\n` per line (sha256sum -c and shasum -a 256 -c read it).
export function parseSums(text) {
  if (text !== "" && !text.endsWith("\n")) throw new Error(`${SUMS} is malformed: no newline at the end.`);
  const entries = [];
  for (const [i, line] of text.split("\n").slice(0, -1).entries()) {
    const match = /^([0-9a-f]{64}) {2}([\w.-]+)$/.exec(line);
    if (!match) throw new Error(`${SUMS} is malformed at line ${i + 1}.`);
    if (entries.some((entry) => entry.name === match[2])) throw new Error(`${SUMS} lists ${match[2]} twice.`);
    entries.push({ sha256: match[1], name: match[2] });
  }
  return entries;
}

export function formatSums(entries) {
  const text = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(({ sha256, name }) => `${sha256}  ${name}\n`).join("");
  parseSums(text);
  return text;
}

// AC7: the existing text stays byte for byte; the new lines are appended.
export function mergeSums(existing, entries) {
  const listed = new Set(parseSums(existing).map((entry) => entry.name));
  for (const { name } of entries) if (listed.has(name)) throw new Error(`${SUMS} already lists ${name}.`);
  return existing + formatSums(entries);
}

// The API of the GitLab that hosts `origin`: https only, the project path URL-encoded. No credentials kept.
export function gitlabFromRemote(url) {
  let host;
  let path;
  const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/)(.+)$/.exec(url);
  if (/^[a-z]+:\/\//i.test(url)) {
    const parsed = new URL(url);
    if (parsed.protocol === "http:") throw new Error("Refusing a GitLab API over http; the origin remote must use https or ssh.");
    if (parsed.protocol !== "https:" && parsed.protocol !== "ssh:") throw new Error(`Cannot use a ${parsed.protocol} origin remote.`);
    host = parsed.protocol === "https:" ? parsed.host : parsed.hostname;
    path = decodeURIComponent(parsed.pathname);
  } else if (scp) {
    [, host, path] = scp;
  } else {
    throw new Error("Cannot read the GitLab project from the origin remote.");
  }
  // ponytail: GitHub support comes with TB-093/TB-094; until then a GitLab token must never be sent to github.com.
  if (/(^|\.)github\.com\.?$/i.test(host.replace(/:\d+$/, ""))) throw new Error("The origin remote is on github.com, which this release command does not support yet (GitHub comes with TB-093 and TB-094); a GitLab token is never sent there.");
  path = path.replace(/^\/+/, "").replace(/\.git$/, "").replace(/\/+$/, "");
  if (!path.includes("/")) throw new Error("Cannot read the GitLab project from the origin remote.");
  return { api: `https://${host}/api/v4`, project: encodeURIComponent(path) };
}

// The CHANGELOG section of the version, then the not-verified list (AC29).
export function releaseBody({ changelog, version, prerelease, notes }) {
  const lines = changelog.split("\n");
  const start = lines.findIndex((line) => headingOf(version).test(line));
  if (start < 0) throw new Error(`CHANGELOG.md has no "## ${version}" heading.`);
  const end = lines.findIndex((line, i) => i > start && line.startsWith("## "));
  const section = lines.slice(start + 1, end < 0 ? undefined : end).join("\n").trim();
  return `${prerelease ? "Pre-release for testing.\n\n" : ""}${section}\n\n### Not verified\n\n${notes.trim()}\n`;
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
// Upload order: the .deb, then the .exe (SHA256SUMS.ci last).
const ciFiles = (label) => ["linux-x64", "win32-x64"].map((target) => installerFileName(target, label));

// `files` is GitLab's package files list of test-bench-desktop/<label>. The package holds each expected name once and
// nothing else; each CI file was uploaded only by pipelines of `tag` at `commit` in project `projectId` (a personal
// token records no pipeline, a branch job records its branch). Returns the SHA-256 GitLab computed per name.
export function checkPackageFiles(files, { label, tag, commit, projectId, others = [] }) {
  const ci = [...ciFiles(label), CI_SUMS];
  const expected = [...ci, ...others];
  const names = files.map((file) => file.file_name);
  const unexpected = names.filter((name) => !expected.includes(name));
  if (unexpected.length > 0) {
    throw new Error(`The package ${PACKAGE}/${label} holds ${[...new Set(unexpected)].join(", ")}, which no release step writes; not trusted.`);
  }
  for (const name of expected) {
    const count = names.filter((other) => other === name).length;
    if (count === 0) throw new Error(`${name} is not in the package ${PACKAGE}/${label}; not trusted.`);
    if (count > 1) throw new Error(`${name} is in the package ${PACKAGE}/${label} ${count} times; not trusted.`);
  }
  const fromTag = (pipeline) => pipeline?.ref === tag && pipeline.sha === commit && pipeline.project_id === projectId;
  for (const file of files.filter((entry) => ci.includes(entry.file_name))) {
    if (!Array.isArray(file.pipelines) || file.pipelines.length === 0 || !file.pipelines.every(fromTag)) {
      throw new Error(`${file.file_name} in ${PACKAGE}/${label} was not uploaded by a pipeline of ${tag} (${commit.slice(0, 7)}) in this project; not trusted.`);
    }
  }
  return Object.fromEntries(files.map((file) => [file.file_name, file.file_sha256]));
}

// The server constant and the desktop version line: read by `check` and written by `bumpVersion`, so they cannot drift.
const SERVER_VERSION_LINE = /^(export const VERSION = ")(.+)(")/m;
const DESKTOP_VERSION_LINE = /^(\s*"version": ")([^"]*)(")/m;

// What `pnpm release` writes on main before it tags: the three places `checkVersions` compares, nothing else changes
// (byte for byte). `subjects` fill a new CHANGELOG section when there is no Unreleased one to rename.
export function bumpVersion({ tag, desktopJson, mainTs, changelog, date, subjects }) {
  const { version } = parseTag(tag);
  const heading = `## ${version} (${date})`;
  const unreleasedVersion = new RegExp(`^## ${version.replaceAll(".", "\\.")} \\(unreleased\\)$`, "im");
  let log = changelog;
  if (unreleasedVersion.test(log)) log = log.replace(unreleasedVersion, heading);
  else if (!headingOf(version).test(log)) {
    const unreleased = /^## unreleased[ \t]*$/im;
    if (unreleased.test(log)) log = log.replace(unreleased, heading);
    else {
      const bullets = subjects.map((subject) => `- ${subject}`).join("\n") || "- No changes recorded since the previous release.";
      const at = log.search(/^## /m);
      log = at < 0 ? `${log.replace(/\n*$/, "\n\n")}${heading}\n\n${bullets}\n` : `${log.slice(0, at)}${heading}\n\n${bullets}\n\n${log.slice(at)}`;
    }
  }
  let desktop = desktopJson;
  if (JSON.parse(desktop).version !== version) {
    desktop = desktop.replace(DESKTOP_VERSION_LINE, (_, a, __, c) => a + version + c);
    if (JSON.parse(desktop).version !== version) throw new Error('apps/desktop/package.json has no "version" line to set.');
  }
  let server = mainTs;
  const current = SERVER_VERSION_LINE.exec(server)?.[2];
  if (current === undefined) throw new Error("apps/server/src/main.ts has no VERSION line to set.");
  if (current !== version) server = server.replace(SERVER_VERSION_LINE, (_, a, __, c) => a + version + c);
  return { desktopJson: desktop, mainTs: server, changelog: log, changed: desktop !== desktopJson || server !== mainTs || log !== changelog };
}

function readVersions(root, tag) {
  const main = readFileSync(join(root, "apps", "server", "src", "main.ts"), "utf8");
  return checkVersions({
    tag,
    desktopVersion: JSON.parse(readFileSync(join(root, "apps", "desktop", "package.json"), "utf8")).version,
    serverVersion: SERVER_VERSION_LINE.exec(main)?.[2],
    changelog: readFileSync(join(root, "CHANGELOG.md"), "utf8"),
  });
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

// Requests to one project. Errors carry method, path, HTTP status and GitLab's message only.
export function gitlab({ api, project, header, token, fetch }) {
  if (!api.startsWith("https://")) throw new Error("Refusing a GitLab API that is not https.");
  if (!token) throw new Error("No GitLab token: set GITLAB_TOKEN in this shell only (CI uses CI_JOB_TOKEN).");
  const base = `${api}/projects/${project}`;
  const request = async (method, path, { body, json, missing } = {}) => {
    const headers = { [header]: header === "Authorization" ? `Bearer ${token}` : token };
    if (json) headers["Content-Type"] = "application/json";
    const url = `${base}${path}`;
    let response = await fetch(url, { method, headers, body: json ? JSON.stringify(json) : body, redirect: "manual" });
    if (REDIRECTS.has(response.status)) {
      // The token goes to this GitLab host only. A download may redirect to storage: follow that once, https only,
      // with no headers (a presigned address needs none). The address is never put in a message: it may carry a signature.
      const where = `${method} /projects/${project}${path}`;
      if (method !== "GET") throw new Error(`${where} was redirected; refusing to follow a redirect for ${method}.`);
      const location = response.headers.get("location");
      const target = location ? new URL(location, url) : null;
      if (target?.protocol !== "https:") throw new Error(`${where} was redirected to a missing or non-https address; refusing it.`);
      response = await fetch(target.href, { method: "GET", redirect: "manual" });
    }
    if (missing && response.status === 404) return null;
    if (!response.ok) {
      let message = "";
      try {
        const reply = (await response.json()).message;
        if (reply) message = `: ${typeof reply === "string" ? reply : JSON.stringify(reply)}`;
      } catch {
        // no JSON body
      }
      throw new Error(`${method} /projects/${project}${path} failed with HTTP ${response.status}${message}`.replaceAll(token, "[token]"));
    }
    return response;
  };
  const filePath = (label, file) => `/packages/generic/${PACKAGE}/${encodeURIComponent(label)}/${encodeURIComponent(file)}`;
  // shortcut: one page of 100 only, refused when GitLab says there is more; page through if that ever happens.
  const list = async (path) => {
    const response = await request("GET", path);
    if (response.headers.get("x-next-page")) throw new Error(`GET /projects/${project}${path} has more than one page; not trusted.`);
    return response.json();
  };
  return {
    fileUrl: (label, file) => `${base}${filePath(label, file)}`,
    projectId: async () => {
      const { id } = await (await request("GET", "")).json();
      if (!Number.isInteger(id)) throw new Error(`GET /projects/${project} gave no project id.`);
      return id;
    },
    // The package files of test-bench-desktop/<label>, each with the pipelines that uploaded it.
    files: async (label) => {
      const query = `package_type=generic&package_name=${PACKAGE}&package_version=${encodeURIComponent(label)}&per_page=100`;
      // package_name matches by substring, and older GitLab versions ignore package_version.
      const packages = (await list(`/packages?${query}`)).filter((entry) => entry.name === PACKAGE && entry.version === label);
      if (packages.length !== 1) throw new Error(`Found ${packages.length} packages ${PACKAGE}/${label}, expected one; not trusted.`);
      return list(`/packages/${encodeURIComponent(packages[0].id)}/package_files?per_page=100`);
    },
    get: async (label, file) => {
      const response = await request("GET", filePath(label, file), { missing: true });
      return response && Buffer.from(await response.arrayBuffer());
    },
    put: (label, file, body) => request("PUT", filePath(label, file), { body }),
    request,
  };
}

function originApi(env, git) {
  if (env.CI_API_V4_URL) return { api: env.CI_API_V4_URL, project: encodeURIComponent(env.CI_PROJECT_ID ?? "") };
  const url = git(["remote", "get-url", "origin"]);
  if (!url) throw new Error("No origin remote; cannot find the GitLab project.");
  return gitlabFromRemote(url);
}

async function upload({ tag, dir }, { env, fetch, git, root, log }) {
  const { label } = parseTag(tag);
  if (!env.CI_JOB_TOKEN) throw new Error("upload runs only in GitLab CI (no CI_JOB_TOKEN).");
  if (!env.CI_API_V4_URL || !env.CI_PROJECT_ID) throw new Error("upload needs CI_API_V4_URL and CI_PROJECT_ID.");
  if (env.CI_COMMIT_TAG !== tag) throw new Error(`Tag ${tag} is not the tag of this pipeline (${env.CI_COMMIT_TAG ?? "none"}).`);
  // Only what is on the default branch is published: a tag on any other commit is refused (PM 2026-11-06, in place
  // of protected tags, which need a Maintainer).
  const branch = env.CI_DEFAULT_BRANCH || "main";
  if (!/^[0-9a-f]{40}$/.test(env.CI_COMMIT_SHA ?? "")) throw new Error("upload needs CI_COMMIT_SHA.");
  if (git(["fetch", "--quiet", "origin", `refs/heads/${branch}`]) === null) throw new Error(`Cannot fetch ${branch} to check ${tag}.`);
  if (git(["merge-base", "--is-ancestor", env.CI_COMMIT_SHA, "FETCH_HEAD"]) === null) {
    throw new Error(`Tag ${tag} points to a commit that is not on ${branch}; publish only what is on ${branch}.`);
  }
  if (!dir) throw new Error("upload needs --dir <dir>.");
  const files = ciFiles(label).map((name) => ({ name, path: join(resolve(root, dir), name) }));
  for (const { name, path } of files) if (!existsSync(path)) throw new Error(`${name} is missing in ${dir}.`);
  const api = gitlab({ api: env.CI_API_V4_URL, project: encodeURIComponent(env.CI_PROJECT_ID), header: "JOB-TOKEN", token: env.CI_JOB_TOKEN, fetch });
  if (await api.get(label, CI_SUMS)) throw new Error(`${CI_SUMS} already published for ${label}; tag a new rc instead.`);
  const entries = [];
  for (const { name, path } of files) {
    const bytes = readFileSync(path);
    await api.put(label, name, bytes);
    entries.push({ sha256: sha256(bytes), name });
    log(`Uploaded ${name}`);
  }
  await api.put(label, CI_SUMS, Buffer.from(formatSums(entries)));
  log(`Uploaded ${CI_SUMS} for ${label}`);
}

// Returns the commit of the tag.
function cleanCheckout(git, tag) {
  const tagCommit = git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]);
  preflight({
    porcelain: git(["status", "--porcelain", "--untracked-files=all"]) ?? "",
    head: git(["rev-parse", "HEAD"]) ?? "",
    tagCommit,
    tag,
  });
  return tagCommit;
}

async function mac({ tag }, { env, token, fetch, git, build, pnpm, root, platform, log }) {
  const { label } = parseTag(tag);
  if (platform !== "darwin-arm64") throw new Error("mac runs only on an Apple silicon Mac.");
  const commit = cleanCheckout(git, tag);
  readVersions(root, tag);
  const origin = originApi(env, git);
  const api = gitlab({ ...origin, header: "Authorization", token, fetch });
  const projectId = await api.projectId();
  const sums = async () => {
    const bytes = await api.get(label, CI_SUMS);
    if (!bytes) throw new Error(`The CI upload for ${label} is not finished; wait for desktop-upload.`);
    if (await api.get(label, SUMS)) throw new Error(`${SUMS} already published for ${label}; tag a new rc instead.`);
    const digests = checkPackageFiles(await api.files(label), { label, tag, commit, projectId });
    if (sha256(bytes) !== digests[CI_SUMS]) throw new Error(`${CI_SUMS} for ${label} is not the file GitLab lists; not trusted.`);
    return bytes.toString("utf8");
  };
  await sums(); // before a long build
  // Dependency scripts would run as this user on the machine that holds the token; the build needs none
  // (desktop-package.mjs fetches and checks the Electron binary itself). GITLAB_TOKEN is already out of process.env.
  pnpm(["install", "--frozen-lockfile", "--ignore-scripts"], root);
  // The app checks this project for updates (ADR 0020); the address is never in tracked source.
  await build(["--installer", "--target", "darwin-arm64", "--label", label, "--release-source", `${origin.api}/projects/${origin.project}`]);
  const name = installerFileName("darwin-arm64", label);
  const bytes = readFileSync(join(root, "apps", "desktop", "dist", "app", name));
  const merged = mergeSums(await sums(), [{ sha256: sha256(bytes), name }]);
  await api.put(label, name, bytes);
  log(`Uploaded ${name}`);
  await api.put(label, SUMS, Buffer.from(merged));
  log(`Uploaded ${SUMS} for ${label} (three lines)`);
}

async function release({ tag, notes }, { env, token, fetch, git, root, log }) {
  const { version, label, prerelease } = parseTag(tag);
  if (!notes) throw new Error("release needs --notes <file> (the not-verified list, or that every checklist step passed).");
  const notesText = readFileSync(resolve(root, notes), "utf8");
  if (!notesText.trim()) throw new Error(`${notes} is empty; list what was not verified, or say every checklist step passed.`);
  const commit = cleanCheckout(git, tag);
  readVersions(root, tag);
  const api = gitlab({ ...originApi(env, git), header: "Authorization", token, fetch });
  if (await api.request("GET", `/releases/${encodeURIComponent(tag)}`, { missing: true })) {
    throw new Error(`A release for ${tag} already exists.`);
  }
  const sumsBytes = await api.get(label, SUMS);
  if (!sumsBytes) throw new Error(`No ${SUMS} for ${label} yet; wait for desktop-upload and run the mac step.`);
  const names = PLATFORMS.map((target) => installerFileName(target, label));
  const dmg = installerFileName("darwin-arm64", label);
  const ciSums = await api.get(label, CI_SUMS);
  const digests = checkPackageFiles(await api.files(label), { label, tag, commit, projectId: await api.projectId(), others: [dmg, SUMS] });
  if (!ciSums || sha256(ciSums) !== digests[CI_SUMS]) throw new Error(`${CI_SUMS} for ${label} is not the file GitLab lists; not released.`);
  // The installer lines of the CI pipeline, byte for byte, as the mac step writes them: the .deb and .exe hashes are CI's.
  if (!sumsBytes.toString("utf8").startsWith(ciSums.toString("utf8"))) {
    throw new Error(`${SUMS} for ${label} does not start with the lines of ${CI_SUMS}; not released.`);
  }
  const entries = parseSums(sumsBytes.toString("utf8"));
  if (entries.length !== 3 || !names.every((name) => entries.some((entry) => entry.name === name))) {
    throw new Error(`${SUMS} for ${label} must list exactly ${names.join(", ")}; not released.`);
  }
  const dir = mkdtempSync(join(tmpdir(), `test-bench-release-${label}-`));
  try {
    writeFileSync(join(dir, SUMS), sumsBytes);
    for (const name of names) {
      const bytes = await api.get(label, name);
      if (!bytes) throw new Error(`${name} is not in the package ${PACKAGE}/${label}; not released.`);
      writeFileSync(join(dir, name), bytes);
      if (sha256(bytes) !== entries.find((entry) => entry.name === name).sha256) {
        throw new Error(`${name}: SHA-256 does not match ${SUMS}; not released.`);
      }
      log(`${name}: OK`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const link = (name, linkType) => ({ name, url: api.fileUrl(label, name), direct_asset_path: `/${name}`, link_type: linkType });
  const response = await api.request("POST", "/releases", {
    json: {
      tag_name: tag,
      name: `Test Bench ${label}${prerelease ? " (pre-release)" : ""}`,
      description: releaseBody({ changelog: readFileSync(join(root, "CHANGELOG.md"), "utf8"), version, prerelease, notes: notesText }),
      assets: { links: [...names.map((name) => link(name, "package")), link(SUMS, "other")] },
    },
  });
  const created = await response.json().catch(() => ({}));
  log(`Released Test Bench ${label}${created?._links?.self ? `: ${created._links.self}` : ""}`);
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function runGit(args) {
  const result = spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
  if (result.error) throw result.error;
  return result.status === 0 ? result.stdout.trim() : null;
}

// The seam for tests: every input from outside (environment, network, git, the build) is injected.
export async function run(argv, deps = {}) {
  const ctx = {
    env: process.env, fetch: globalThis.fetch, git: runGit, build: buildDesktop, pnpm: runPnpm, root: ROOT,
    platform: `${process.platform}-${process.arch}`, log: console.log, ...deps,
  };
  // The api-scope token stays in this process: git and the desktop build start children with process.env.
  ctx.token = ctx.env.GITLAB_TOKEN;
  delete process.env.GITLAB_TOKEN;
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { tag: { type: "string" }, dir: { type: "string" }, notes: { type: "string" } },
  });
  const [command, ...rest] = positionals;
  if (rest.length > 0 || !values.tag) throw new Error("Usage: desktop-release.mjs check|upload|mac|release --tag <tag> [--dir <dir>] [--notes <file>]");
  if (command === "check") ctx.log(`Release check passed: ${readVersions(ctx.root, values.tag)}`);
  else if (command === "upload") await upload(values, ctx);
  else if (command === "mac") await mac(values, ctx);
  else if (command === "release") await release(values, ctx);
  else throw new Error(`Unknown command: ${command ?? "none"} (check, upload, mac or release).`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
