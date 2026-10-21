// Fails when a production dependency of any workspace package has a non-permissive licence (AC6).
import { execFileSync } from "node:child_process";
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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Run through pnpm's own entry: Windows cannot spawn pnpm.cmd without a shell.
  const pnpm = process.env.npm_execpath;
  if (!pnpm) throw new Error("Run through pnpm: pnpm licences");
  const output = execFileSync(process.execPath, [pnpm, "-r", "licenses", "list", "--prod", "--json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const bad = disallowed(JSON.parse(output));
  for (const item of bad) process.stderr.write("licence not allowed: " + item + "\n");
  process.exitCode = bad.length ? 1 : 0;
}
