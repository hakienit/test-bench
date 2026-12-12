import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import test from "node:test";

// TB-093 criteria 50 and 61, read from the source (private/specs/TB-093b-plan.md T5): the in-app update never writes the download mark and never calls
// xattr; the helper is packaged; the one process the shell starts for the swap is a fixed call with a small environment. What a packaged app does
// is in the hand checks (093c); these tests catch a packaging or source miss that the unpackaged e2e cannot see.

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replaceAll("\r\n", "\n");
/** The text the machine runs: no whole-line comments and no trailing `// ` or ` # ` comment. A URL (`https://`) stays. */
const code = (text: string) =>
  text
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*|#)/.test(line))
    .map((line) => line.replace(/\s+(\/\/|#)\s.*$/, ""))
    .join("\n");

const sources = readdirSync(new URL("./", import.meta.url))
  .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
  .map((name) => ({ name: `src/${name}`, text: read(name) }));
/** The two files of T1 outside src/; a file that is not there yet fails the test that needs it, not the whole file. */
const others = () =>
  ["update-helper.sh", "banner-preload.cjs"].map((name) => {
    assert.ok(existsSync(new URL(`../${name}`, import.meta.url)), `apps/desktop/${name} exists`);
    return { name, text: read(`../${name}`) };
  });

test("TB-093 AC50: the desktop sources and the helper contain no xattr and no com.apple.quarantine", () => {
  assert.ok(sources.length >= 5, `sources found: ${sources.length}`);
  for (const { name, text } of [...sources, ...others()]) {
    const body = code(text);
    assert.ok(!/\bxattr\b/.test(body), `${name} names xattr`);
    assert.ok(!body.includes("com.apple.quarantine"), `${name} names com.apple.quarantine`);
  }
});

test("TB-093 AC50: the Windows mark stays: markDownloaded still writes the Zone.Identifier stream", () => {
  assert.ok(code(read("./updater.ts")).includes("Zone.Identifier"), "updater.ts writes the Windows mark");
});

/** The `files:` list of electron-builder.yml (the lines `  - <glob>` right after `files:`). */
const packagedFiles = () => {
  const lines = read("../electron-builder.yml").split("\n");
  const start = lines.findIndex((line) => line === "files:");
  assert.ok(start >= 0, "electron-builder.yml has a files: list");
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const entry = line.match(/^ {2}- (\S+)\s*$/);
    if (!entry) break;
    out.push(entry[1]!);
  }
  return out;
};

test("TB-093 AC61: electron-builder.yml packages the banner preload and the helper, and both files exist", () => {
  const files = packagedFiles();
  for (const needed of ["dist/main/**", "static/**", "preload.cjs", "updates-preload.cjs", "banner-preload.cjs", "update-helper.sh"]) assert.ok(files.includes(needed), `files: lists ${needed}; found ${files}`);
  for (const file of ["banner-preload.cjs", "update-helper.sh"]) assert.ok(existsSync(new URL(`../${file}`, import.meta.url)), `apps/desktop/${file} exists`);
});

/** The text of the first call `name(` ... `)` in `text`, with its parentheses balanced; strings are not special-cased (the call holds none with a bare paren). */
function callOf(text: string, name: string): string | undefined {
  const start = text.indexOf(name);
  if (start < 0) return undefined;
  let depth = 0;
  for (let i = text.indexOf("(", start); i < text.length; i += 1) {
    if (text[i] === "(") depth += 1;
    if (text[i] === ")" && (depth -= 1) === 0) return text.slice(start, i + 1);
  }
  return undefined;
}

test("TB-093 AC61: the helper starts as /bin/bash, detached, with no stdio, cwd / and an environment of PATH and HOME only", () => {
  const main = code(read("./main.ts"));
  const call = callOf(main, 'spawn("/bin/bash"');
  assert.ok(call, 'main.ts calls spawn("/bin/bash", ...) for the helper');
  const flat = call.replace(/\s+/g, " ");
  assert.match(flat, /detached: true/);
  assert.match(flat, /stdio: "ignore"/);
  assert.match(flat, /cwd: "\/"/);
  assert.match(flat, /env: \{ PATH(: \w+)?, HOME: homedir\(\) \}/, "the environment is PATH and HOME only");
  assert.ok(!flat.includes("process.env"), "the helper does not get the process environment");
  assert.ok(!/shell\s*:/.test(flat), "no shell option");
  assert.match(flat, /String\(process\.pid\)/, "the first argument is the pid of the app");
  assert.match(main, /0o700/, "the helper copy is written with mode 0o700");
});

test("TB-093 AC61: no source of the shell starts a process through a shell", () => {
  for (const { name, text } of sources) assert.ok(!/shell\s*:\s*true/.test(code(text)), `${name} starts a process with shell: true`);
});
