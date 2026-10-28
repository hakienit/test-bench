// Fails when a production dependency of any workspace package has a non-permissive licence (AC6).
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const ALLOWED = new Set([
  "MIT",
  "ISC",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "0BSD",
  "BlueOak-1.0.0",
  "CC0-1.0",
  "OFL-1.1",
  "Unlicense",
  "Zlib",
  // Non-SPDX "BSD" names one of the permissive BSD licences.
  "BSD",
]);

/** SPDX expressions: OR needs one allowed choice, AND needs every part allowed. */
export function allowed(expression) {
  // Innermost parentheses first: each group becomes "MIT" (allowed) or "" (not), so "GPL-3.0 AND (MIT OR ISC)" stays an AND.
  for (let group; (group = expression.match(/\(([^()]*)\)/)); ) expression = expression.replace(group[0], flat(group[1]) ? "MIT" : "");
  return flat(expression);
}

const flat = (expression) => expression.split(/\s+OR\s+/).some((choice) => choice.split(/\s+AND\s+/).every((part) => ALLOWED.has(part.trim())));

/** Input: `pnpm licenses list --json` output, keyed by licence. Returns "name (licence)" entries. */
export function disallowed(byLicence) {
  return Object.entries(byLicence)
    .filter(([licence]) => !allowed(licence))
    .flatMap(([licence, packages]) => packages.map((item) => item.name + " (" + licence + ")"));
}

/**
 * Command and arguments that run pnpm from `npm_execpath`. A JS entry runs through node because Windows
 * cannot spawn pnpm.cmd without a shell; a native pnpm binary (standalone install) runs directly.
 */
export function pnpmCommand(execpath, args) {
  return /\.[cm]?js$/i.test(execpath) ? [process.execPath, [execpath, ...args]] : [execpath, args];
}

// realpath: node resolves the main module's symlinks, argv[1] keeps them, so compare the real paths.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const pnpm = process.env.npm_execpath;
  if (!pnpm) throw new Error("Run through pnpm: pnpm licences");
  const [command, args] = pnpmCommand(pnpm, ["-r", "licenses", "list", "--prod", "--json"]);
  const output = execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const bad = disallowed(JSON.parse(output));
  for (const item of bad) process.stderr.write("licence not allowed: " + item + "\n");
  process.exitCode = bad.length ? 1 : 0;
}
