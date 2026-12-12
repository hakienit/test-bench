// Desktop release helpers (ADR 0019 formats and version rule; ADR 0079 and 0082 for where releases are published).
//   check --tag <tag>       versions of the desktop app, the server and CHANGELOG.md match the tag (local build)
//   preflight --tag <tag>   first job of .github/workflows/release.yml: tag form, mode (GITHUB_EVENT_NAME, DRY_RUN), the
//                           tag's commit on origin/main, versions at that commit; writes tag, label, sha and dry_run to
//                           GITHUB_OUTPUT only after every check passed. A dry run of a tag not made yet builds origin/main.
// The other functions are pure and are used by `pnpm release` (release-mac.mjs) and the publish script
// (release-publish.mjs): parseTag, checkVersions, parseSums, formatSums, releaseBody, bumpVersion. One plain stderr line
// and exit 1 on refusal. This file makes no network request and reads no token; preflight runs read-only git commands.
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const SUMS = "SHA256SUMS";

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

// The CHANGELOG section of the version, then the not-verified list (AC29).
export function releaseBody({ changelog, version, prerelease, notes }) {
  const lines = changelog.split("\n");
  const start = lines.findIndex((line) => headingOf(version).test(line));
  if (start < 0) throw new Error(`CHANGELOG.md has no "## ${version}" heading.`);
  const end = lines.findIndex((line, i) => i > start && line.startsWith("## "));
  const section = lines.slice(start + 1, end < 0 ? undefined : end).join("\n").trim();
  return `${prerelease ? "Pre-release for testing.\n\n" : ""}${section}\n\n### Not verified\n\n${notes.trim()}\n`;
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

// `read(path)` gives the file text, or null when it is missing (then it shows up as a mismatch).
function readVersions(tag, read) {
  let desktopVersion;
  try {
    desktopVersion = JSON.parse(read("apps/desktop/package.json") ?? "{}").version;
  } catch {
    desktopVersion = undefined;
  }
  return checkVersions({
    tag,
    desktopVersion,
    serverVersion: SERVER_VERSION_LINE.exec(read("apps/server/src/main.ts") ?? "")?.[2],
    changelog: read("CHANGELOG.md") ?? "",
  });
}

const readFrom = (root) => (rel) => readFileSync(join(root, rel), "utf8");

// The release workflow's first job (criteria 20-22). `git(args)` gives the trimmed stdout, or null on a non-zero exit.
// Each refusal is one thrown line, and nothing after it runs.
export function preflight({ tag, event, dryRunInput, git, log }) {
  const { label } = parseTag(tag);
  let dryRun;
  if (event === "push") dryRun = false; // a tag push always publishes
  else if (event === "workflow_dispatch") dryRun = dryRunInput !== "false";
  else throw new Error(`Not a release event: ${event}.`);
  const main = git(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main^{commit}"]);
  if (!main) throw new Error("origin/main is missing; the checkout needs fetch-depth 0.");
  let sha = git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]);
  if (!sha) {
    if (!dryRun) throw new Error(`Tag ${tag} does not exist.`);
    sha = main;
    log(`dry run: tag ${tag} does not exist yet; building origin/main ${sha.slice(0, 7)} as ${label}`);
  } else if (git(["merge-base", "--is-ancestor", sha, main]) === null) {
    throw new Error(`Tag ${tag} is not on main: ${sha.slice(0, 7)} is not an ancestor of origin/main. Nothing was built.`);
  }
  readVersions(tag, (rel) => git(["show", `${sha}:${rel}`]));
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`Not a commit id: ${sha}.`);
  return { tag, label, sha, dryRun };
}

function runGit(args, cwd) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  if (result.error) throw new Error(`Cannot run git: ${result.error.message}`);
  return result.status === 0 ? result.stdout.trim() : null;
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// The seam for tests: the checkout folder, the environment and the log are injected.
export async function run(argv, deps = {}) {
  const ctx = { root: ROOT, env: process.env, log: console.log, ...deps };
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: { tag: { type: "string" } } });
  const [command, ...rest] = positionals;
  if (rest.length > 0 || !values.tag) throw new Error("Usage: desktop-release.mjs check|preflight --tag <tag>");
  if (command === "check") ctx.log(`Release check passed: ${readVersions(values.tag, readFrom(ctx.root))}`);
  else if (command === "preflight") {
    const out = preflight({
      tag: values.tag, event: ctx.env.GITHUB_EVENT_NAME, dryRunInput: ctx.env.DRY_RUN,
      git: (args) => runGit(args, ctx.root), log: ctx.log,
    });
    if (ctx.env.GITHUB_OUTPUT) {
      appendFileSync(ctx.env.GITHUB_OUTPUT, `tag=${out.tag}\nlabel=${out.label}\nsha=${out.sha}\ndry_run=${out.dryRun}\n`);
    }
    ctx.log(`Release check passed: ${out.label} at ${out.sha} (${out.dryRun ? "dry run" : "publish"})`);
  } else throw new Error(`Unknown command: ${command ?? "none"} (check, preflight).`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
