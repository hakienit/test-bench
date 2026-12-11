import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

// TB-094 AC57: no file in the repository holds a string that GitHub push protection reads as a real token. Test values are
// built from parts at run time (for example ["glpat", "x".repeat(20)].join("-")), so the bytes are the same at run time
// and no tracked file holds the whole string. A hit is reported as path:line (format name), never as the matched text.
const root = fileURLToPath(new URL("..", import.meta.url));

/** Approximation of the formats push protection detects, at their real lengths. */
const PATTERNS = new Map([
  // A lookbehind, not \b: `_` is a word character, so \b would not see a token glued to it (x_ghp_...).
  ["github", /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{36}\b/],
  ["github-fine-grained", /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{82}\b/],
  ["gitlab", /\bglpat-[A-Za-z0-9_-]{20,}/],
  ["aws", /\bAKIA[0-9A-Z]{16}\b/],
  ["aws-session", /(?<![A-Za-z0-9])ASIA[0-9A-Z]{16}\b/],
  ["slack", /(?<![A-Za-z0-9])xox[abepr]-[0-9A-Za-z-]{20,}/],
  ["slack-webhook", /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{8,}\/B[A-Z0-9]{8,}\/[A-Za-z0-9]{24,}/],
  ["google", /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/],
  ["npm", /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{36}\b/],
  ["huggingface", /(?<![A-Za-z0-9])hf_[A-Za-z]{34}\b/],
  ["stripe", /(?<![A-Za-z0-9])[rs]k_live_[A-Za-z0-9]{24,}/],
  ["anthropic", /\bsk-ant-[A-Za-z0-9_-]{32,}/],
  ["openai", /\bsk-(?!ant-)[A-Za-z0-9_-]{32,}/],
  ["private-key", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/],
  ["pgp-private-key", /-----BEGIN PGP PRIVATE KEY BLOCK-{5}/],
]);

/** One value per format, built from parts so that this file does not match its own patterns. */
const CONTROLS = new Map([
  ["github", ["gh", "p", "_", "a".repeat(36)].join("")],
  ["github-fine-grained", ["github", "pat", "b".repeat(82)].join("_")],
  ["gitlab", ["glpat", "x".repeat(20)].join("-")],
  ["aws", ["AK", "IA", "A".repeat(16)].join("")],
  ["aws-session", ["AS", "IA", "A".repeat(16)].join("")],
  ["slack", ["xo", "xb"].join("") + "-" + "1".repeat(20)],
  ["slack-webhook", ["https:/", "hooks.slack.com", "services", "T" + "A".repeat(8), "B" + "A".repeat(8), "e".repeat(24)].join("/")],
  ["google", ["AI", "za"].join("") + "f".repeat(35)],
  ["npm", ["np", "m_"].join("") + "g".repeat(36)],
  ["huggingface", ["h", "f_"].join("") + "h".repeat(34)],
  ["stripe", ["sk", "live", "i".repeat(24)].join("_")],
  ["anthropic", ["sk", "ant", "c".repeat(32)].join("-")],
  ["openai", ["sk", "d".repeat(32)].join("-")],
  ["private-key", ["-----BEGIN", "RSA", "PRIVATE KEY-----"].join(" ")],
  ["pgp-private-key", ["-----BEGIN", "PGP", "PRIVATE KEY", "BLOCK-----"].join(" ")],
]);

/** Paths that may match, with the reason. Each entry must exist and must still match, so a stale entry fails. */
const ALLOWLIST = new Map([
  ["apps/desktop/e2e/fixtures/browser-site/key.pem", "self-signed localhost TLS key of the browser-site e2e fixture; it protects nothing"],
]);

/** Short values and near misses that must stay unmatched, one per format boundary. */
const NEAR_MISSES = new Map([
  ["github", ["gh", "p", "_", "a".repeat(35)].join("")],
  ["github-fine-grained", ["github", "pat", "b".repeat(81)].join("_")],
  ["gitlab", ["glpat", "x".repeat(19)].join("-")],
  ["aws", ["AK", "IA", "A".repeat(15)].join("")],
  ["aws-session", ["AS", "IA", "A".repeat(15)].join("")],
  ["slack", ["xo", "xb"].join("") + "-" + "1".repeat(19)],
  ["slack-webhook", ["https:/", "hooks.slack.com", "services", "T" + "A".repeat(8), "B" + "A".repeat(8), "e".repeat(23)].join("/")],
  ["google", ["AI", "za"].join("") + "f".repeat(34)],
  ["npm", ["np", "m_"].join("") + "g".repeat(35)],
  ["huggingface", ["h", "f_"].join("") + "h".repeat(33)],
  ["stripe", ["sk", "live", "i".repeat(23)].join("_")],
  ["anthropic", ["sk", "ant", "c".repeat(31)].join("-")],
  ["openai", ["sk", "d".repeat(31)].join("-")],
  ["pgp-private-key", ["-----BEGIN", "PGP", "PRIVATE KEY", "BLOCK----"].join(" ")],
]);

/** Tracked and not-yet-tracked files that are not ignored. Failure of git fails the test; it never passes silently. */
function listFiles() {
  try {
    const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
    return out.toString("utf8").split("\0").filter(Boolean);
  } catch (error) {
    assert.fail(`git ls-files failed (in a container, check the git safe.directory setting): ${error.message}`);
  }
}

/** The text of a file, or null when it is binary or no longer on disk (deleted but still in the index). */
function readText(path) {
  let buffer;
  try {
    buffer = readFileSync(`${root}${path}`);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "EISDIR") return null;
    throw error;
  }
  return buffer.subarray(0, 8000).includes(0) ? null : buffer.toString("utf8");
}

/** `path:line (format)` for every line that matches a pattern. */
function scan(path, text) {
  const hits = [];
  text.split("\n").forEach((line, index) => {
    for (const [name, pattern] of PATTERNS) if (pattern.test(line)) hits.push(`${path}:${index + 1} (${name})`);
  });
  return hits;
}

test("TB-094 AC57: every pattern matches a value built from parts, so a broken pattern cannot pass the scan", () => {
  assert.deepEqual([...CONTROLS.keys()], [...PATTERNS.keys()]);
  for (const [name, pattern] of PATTERNS) assert.ok(pattern.test(CONTROLS.get(name)), `pattern ${name} does not match its control`);
});

test("TB-094 AC57: a control matches only its own format, and a value one character short matches none", () => {
  for (const [name, value] of CONTROLS) {
    const matched = [...PATTERNS].filter(([, pattern]) => pattern.test(value)).map(([other]) => other);
    assert.deepEqual(matched, [name], `control ${name} matched ${matched.join(",")}`);
  }
  for (const [name, value] of NEAR_MISSES) assert.ok(!PATTERNS.get(name).test(value), `pattern ${name} matched a value one character short`);
});

test("TB-094 AC57: the slack and stripe prefixes are all matched, and a token glued to a word character is still found", () => {
  for (const kind of ["a", "b", "e", "p", "r"]) assert.ok(PATTERNS.get("slack").test(["xo", "x" + kind].join("") + "-" + "1".repeat(20)), `slack xox${kind} not matched`);
  assert.ok(PATTERNS.get("stripe").test(["rk", "live", "i".repeat(24)].join("_")), "stripe rk_live not matched");
  assert.ok(PATTERNS.get("aws").test(CONTROLS.get("aws")) && !PATTERNS.get("aws-session").test(CONTROLS.get("aws")));
  for (const name of ["github", "github-fine-grained"]) assert.ok(PATTERNS.get(name).test("x_" + CONTROLS.get(name)), `${name} glued to a word character not matched`);
  assert.ok(!PATTERNS.get("github").test("x" + CONTROLS.get("github")), "github matched after a letter, which is not a token boundary");
});

test("TB-094 AC57: the scan reports path and line and format, never the matched text", () => {
  const hits = scan("x.txt", `fine\nvalue ${CONTROLS.get("gitlab")}\n`);
  assert.deepEqual(hits, ["x.txt:2 (gitlab)"]);
  assert.ok(!hits.join("\n").includes("x".repeat(20)));
});

test("TB-094 AC57: no file holds a token-shaped value at its real length, except the allowlist", () => {
  const hits = [];
  for (const path of listFiles()) {
    if (ALLOWLIST.has(path)) continue;
    const text = readText(path);
    if (text !== null) hits.push(...scan(path, text));
  }
  assert.deepEqual(hits, [], `token-shaped values (build them from parts, see CLAUDE.md Repository rules):\n${hits.join("\n")}`);
});

test("TB-094 AC57: every allowlisted path exists, has a reason, and still matches", () => {
  for (const [path, reason] of ALLOWLIST) {
    assert.ok(reason.length > 0, `${path} has no reason`);
    const text = readText(path);
    assert.notEqual(text, null, `${path} is allowlisted but missing or binary`);
    assert.ok(scan(path, text).length > 0, `${path} is allowlisted but no longer matches; remove the entry`);
  }
});
