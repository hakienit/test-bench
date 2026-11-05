// Desktop release steps (ADR 0019, deploy/README.md section 9). One plain stderr line and exit 1 on refusal.
//   check   --tag <tag>                 versions of the desktop app, the server and CHANGELOG.md match the tag
//   upload  --tag <tag> --dir <dir>     CI only, protected tag: the Linux and Windows installers and SHA256SUMS.ci
//   mac     --tag <tag>                 the PM's Mac: build the dmg from a clean checkout of the tag, then SHA256SUMS
//                                       (the CI lines byte for byte plus the dmg line)
//   release --tag <tag> --notes <file>  clean checkout of the tag; every file matches SHA256SUMS, then the GitLab
//                                       release with four links
// Files go to the generic package test-bench-desktop/<label>, each name written once (the project denies generic
// duplicates). The token comes only from the environment (CI_JOB_TOKEN in CI, GITLAB_TOKEN elsewhere) and goes only
// into a request header to an https API; GITLAB_TOKEN is removed from process.env first, so no child process sees it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { installerFileName, main as buildDesktop, PLATFORMS } from "./desktop-package.mjs";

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

function readVersions(root, tag) {
  const main = readFileSync(join(root, "apps", "server", "src", "main.ts"), "utf8");
  return checkVersions({
    tag,
    desktopVersion: JSON.parse(readFileSync(join(root, "apps", "desktop", "package.json"), "utf8")).version,
    serverVersion: /^export const VERSION = "(.+)"/m.exec(main)?.[1],
    changelog: readFileSync(join(root, "CHANGELOG.md"), "utf8"),
  });
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

// Requests to one project. Errors carry method, path, HTTP status and GitLab's message only.
function gitlab({ api, project, header, token, fetch }) {
  if (!api.startsWith("https://")) throw new Error("Refusing a GitLab API that is not https.");
  if (!token) throw new Error("No GitLab token: set GITLAB_TOKEN in this shell only (CI uses CI_JOB_TOKEN).");
  const base = `${api}/projects/${project}`;
  const request = async (method, path, { body, json, missing } = {}) => {
    const headers = { [header]: token };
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
  return {
    fileUrl: (label, file) => `${base}${filePath(label, file)}`,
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

async function upload({ tag, dir }, { env, fetch, root, log }) {
  const { label } = parseTag(tag);
  if (!env.CI_JOB_TOKEN) throw new Error("upload runs only in GitLab CI (no CI_JOB_TOKEN).");
  if (!env.CI_API_V4_URL || !env.CI_PROJECT_ID) throw new Error("upload needs CI_API_V4_URL and CI_PROJECT_ID.");
  if (env.CI_COMMIT_TAG !== tag) throw new Error(`Tag ${tag} is not the tag of this pipeline (${env.CI_COMMIT_TAG ?? "none"}).`);
  if (env.CI_COMMIT_REF_PROTECTED !== "true") throw new Error(`Tag ${tag} is not protected; protect v* tags first.`);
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

function cleanCheckout(git, tag) {
  preflight({
    porcelain: git(["status", "--porcelain", "--untracked-files=all"]) ?? "",
    head: git(["rev-parse", "HEAD"]) ?? "",
    tagCommit: git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]),
    tag,
  });
}

async function mac({ tag }, { env, token, fetch, git, build, root, platform, log }) {
  const { label } = parseTag(tag);
  if (platform !== "darwin-arm64") throw new Error("mac runs only on an Apple silicon Mac.");
  cleanCheckout(git, tag);
  readVersions(root, tag);
  const origin = originApi(env, git);
  const api = gitlab({ ...origin, header: "PRIVATE-TOKEN", token, fetch });
  const sums = async () => {
    const text = (await api.get(label, CI_SUMS))?.toString("utf8");
    if (text === undefined) throw new Error(`The CI upload for ${label} is not finished; wait for desktop-upload.`);
    if (await api.get(label, SUMS)) throw new Error(`${SUMS} already published for ${label}; tag a new rc instead.`);
    return text;
  };
  await sums(); // before a long build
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
  cleanCheckout(git, tag);
  readVersions(root, tag);
  const api = gitlab({ ...originApi(env, git), header: "PRIVATE-TOKEN", token, fetch });
  if (await api.request("GET", `/releases/${encodeURIComponent(tag)}`, { missing: true })) {
    throw new Error(`A release for ${tag} already exists.`);
  }
  const sumsBytes = await api.get(label, SUMS);
  if (!sumsBytes) throw new Error(`No ${SUMS} for ${label} yet; wait for desktop-upload and run the mac step.`);
  const names = PLATFORMS.map((target) => installerFileName(target, label));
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
    env: process.env, fetch: globalThis.fetch, git: runGit, build: buildDesktop, root: ROOT,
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
