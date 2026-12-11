// Desktop release helpers (ADR 0019 formats and version rule; ADR 0079 for where releases are published).
//   check --tag <tag>   versions of the desktop app, the server and CHANGELOG.md match the tag
// The other functions are pure and are used by `pnpm release` (release-mac.mjs) and, from TB-094b, by the release
// workflow: parseTag, checkVersions, parseSums, formatSums, releaseBody, bumpVersion. One plain stderr line and exit 1
// on refusal. This file makes no network request and reads no token.
import { readFileSync } from "node:fs";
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

function readVersions(root, tag) {
  const main = readFileSync(join(root, "apps", "server", "src", "main.ts"), "utf8");
  return checkVersions({
    tag,
    desktopVersion: JSON.parse(readFileSync(join(root, "apps", "desktop", "package.json"), "utf8")).version,
    serverVersion: SERVER_VERSION_LINE.exec(main)?.[2],
    changelog: readFileSync(join(root, "CHANGELOG.md"), "utf8"),
  });
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// The seam for tests: the checkout folder and the log are injected.
export async function run(argv, deps = {}) {
  const ctx = { root: ROOT, log: console.log, ...deps };
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: { tag: { type: "string" } } });
  const [command, ...rest] = positionals;
  if (rest.length > 0 || !values.tag) throw new Error("Usage: desktop-release.mjs check --tag <tag>");
  if (command === "check") ctx.log(`Release check passed: ${readVersions(ctx.root, values.tag)}`);
  else throw new Error(`Unknown command: ${command ?? "none"} (check).`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
