import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

// TB-093 criteria 58, 59 and 61 for the update helper (private/specs/TB-093b-plan.md D4): `bash apps/desktop/update-helper.sh <pid> <bundle> <stage>
// <result>` runs on a temporary folder with `sleep`, `mv`, `rm` and `open` replaced by stubs that record their call. The stubs are the only programs on
// PATH, so a call to anything else fails and shows in the test. The stubs fail on demand (the nth `mv`, the nth `open`). The real `/bin/mv` and
// `/bin/rm` do the work when a stub does not fail, so the trees really move. The helper runs on Linux too (CI).
const SCRIPT = fileURLToPath(new URL("../update-helper.sh", import.meta.url));
const scriptText = () => readFileSync(SCRIPT, "utf8").replaceAll("\r\n", "\n");
/** Lines that are not comments: the text the shell runs. */
const scriptCode = () => scriptText().split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

/** The stub reads the number of the current call (it is already in the log) with builtins only: PATH holds nothing else. */
const COUNT = String.raw`count() { local n=0 l; while IFS= read -r l; do case "$l" in "$1 "*) n=$((n+1));; esac; done < "$LOG"; echo "$n"; }`;
/** `FAIL_<TOOL>` is a comma list of call numbers that fail; `FAIL_<TOOL>_FROM` fails that call and every later one. */
const failing = (tool: string) => String.raw`
n=$(count ${tool})
case ",\${FAIL_${tool.toUpperCase()}:-}," in *",$n,"*) echo "${tool}: injected failure" >&2; exit 1;; esac
if [ -n "\${FAIL_${tool.toUpperCase()}_FROM:-}" ] && [ "$n" -ge "$FAIL_${tool.toUpperCase()}_FROM" ]; then echo "${tool}: injected failure" >&2; exit 1; fi
`;
const STUBS: Record<string, string> = {
  sleep: String.raw`
if [ -n "\${SLEEP_REAL:-}" ]; then exec /bin/sleep "$@"; fi
exit 0
`,
  mv: `${failing("mv")}
if [ -n "\${KILL_ON_MV:-}" ] && [ "$n" = "$KILL_ON_MV" ]; then kill -TERM "$PPID"; exit 1; fi
exec /bin/mv "$@"
`,
  rm: String.raw`exec /bin/rm "$@"`,
  open: `
if [ -e "$RESULT" ]; then read -r seen < "$RESULT"; else seen=none; fi
printf '%s\\n' "$seen" >> "$OPENLOG"
${failing("open")}
exit 0
`,
};
const stubSource = (name: string, body: string) => `#!/bin/bash\n${COUNT}\nprintf '%s\\n' "${name} $*" >> "$LOG"\n${body.replaceAll("\\$", "$")}`;

/** A fake app tree: a plist, an executable with a Mach-O arm64 header, and one more file, so that tree equality means something. */
function writeApp(app: string, marker: string): void {
  mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
  mkdirSync(join(app, "Contents/Resources"), { recursive: true });
  writeFileSync(join(app, "Contents/Info.plist"), `<?xml version="1.0"?>\n<plist><dict><key>CFBundleShortVersionString</key><string>${marker}</string></dict></plist>\n`);
  writeFileSync(join(app, "Contents/MacOS/Test Bench"), Buffer.concat([Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]), Buffer.from(`${marker}\0padding`)]));
  chmodSync(join(app, "Contents/MacOS/Test Bench"), 0o755);
  writeFileSync(join(app, "Contents/Resources/app.asar"), `asar of ${marker}\n`);
}

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (path: string, rel: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const key = `${rel}/${entry.name}`;
      const full = join(path, entry.name);
      if (entry.isDirectory()) {
        out[key] = "dir";
        walk(full, key);
      } else out[key] = `${statSync(full).mode}:${sha(readFileSync(full))}`;
    }
  };
  if (existsSync(dir)) walk(dir, "");
  return out;
}

interface Run { status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }

/** One sandbox per test: the Applications folder with the old bundle and a stage that holds the new one, the stub folder, the log and the result path. */
function sandbox(t: TestContext) {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "tb-helper-")));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const apps = join(work, "Applications");
  const box = {
    work,
    apps,
    bundle: join(apps, "Test Bench.app"),
    stage: join(apps, ".test-bench-update-abc123"),
    updates: join(work, "updates"),
    result: join(work, "updates", "update-result"),
    stubs: join(work, "stubs"),
    log: join(work, "calls.log"),
    openLog: join(work, "open-sees.log"),
  };
  for (const path of [box.apps, box.updates, box.stubs]) mkdirSync(path, { recursive: true });
  writeApp(box.bundle, "OLD");
  writeApp(join(box.stage, "new.app"), "NEW");
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(box.stubs, name), stubSource(name, body));
    chmodSync(join(box.stubs, name), 0o755);
  }
  writeFileSync(box.log, "");
  writeFileSync(box.openLog, "");
  /** A process id that is gone. */
  const deadPid = () => String(spawnSync("/bin/sh", ["-c", "exit 0"]).pid);
  const env = (extra: Record<string, string>) => ({ PATH: box.stubs, LOG: box.log, OPENLOG: box.openLog, RESULT: box.result, ...extra });
  /** The helper with the four arguments (`args` replaces them); async so that Node can reap a process the helper waits for. */
  const run = (extra: Record<string, string> = {}, args?: string[]): Promise<Run> =>
    new Promise((resolve, reject) => {
      const child: ChildProcess = spawn("/bin/bash", [SCRIPT, ...(args ?? [deadPid(), box.bundle, box.stage, box.result])], { env: env(extra), cwd: box.work, timeout: 60_000 });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk));
      child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk));
      child.on("error", reject);
      child.on("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
    });
  return {
    ...box,
    deadPid,
    env,
    run,
    calls: () => readFileSync(box.log, "utf8").split("\n").filter(Boolean),
    called: (name: string) => readFileSync(box.log, "utf8").split("\n").filter((line) => line.startsWith(`${name} `)),
    /** What the result file held at each `open` call, in order. */
    seenAtOpen: () => readFileSync(box.openLog, "utf8").split("\n").filter(Boolean),
    resultText: () => (existsSync(box.result) ? readFileSync(box.result, "utf8") : undefined),
    parentEntries: () => readdirSync(box.apps).sort(),
  };
}
type Box = ReturnType<typeof sandbox>;

/** Criterion 61: the helper runs only these four tools, and `rm` only on the stage. */
function assertToolsOnly(box: Box): void {
  for (const line of box.calls()) assert.match(line, /^(sleep|mv|rm|open) /, `a tool outside sleep, mv, rm and open: ${line}`);
  for (const line of box.called("rm")) assert.equal(line, `rm -rf ${box.stage}`, "rm runs only on the stage");
  const moves = new Set([
    `mv ${box.bundle} ${box.stage}/old.app`,
    `mv ${box.stage}/new.app ${box.bundle}`,
    `mv ${box.stage}/old.app ${box.bundle}`,
    `mv ${box.bundle} ${box.stage}/failed.app`,
  ]);
  for (const line of box.called("mv")) assert.ok(moves.has(line), `a move outside the four of the plan: ${line}`);
  for (const line of box.called("open")) assert.equal(line, `open ${box.bundle}`, "open gets the bundle and nothing else");
}

/** Criterion 58: the old bundle is back at its path, complete and unchanged, and no stage remains. */
function assertOldBack(box: Box, before: Record<string, string>): void {
  assert.deepEqual(snapshot(box.bundle), before, "the old bundle is tree-identical to before");
  assert.deepEqual(box.parentEntries(), ["Test Bench.app"], "no stage and nothing else is left beside the bundle");
}

test("TB-093 AC58: the first move fails: the old app stays, the stage goes, the result says swap, and the old app is opened", async (t) => {
  const box = sandbox(t);
  const before = snapshot(box.bundle);
  const result = await box.run({ FAIL_MV: "1" });
  assert.equal(result.status, 1, result.stderr);
  assertOldBack(box, before);
  assert.equal(box.resultText(), "swap\n");
  assert.equal(box.calls().at(-1), `open ${box.bundle}`, "the last call opens the bundle");
  assert.deepEqual(box.seenAtOpen(), ["swap"], "the reason is written before the old app is opened");
  assert.deepEqual(box.called("mv"), [`mv ${box.bundle} ${box.stage}/old.app`]);
  assertToolsOnly(box);
});

test("TB-093 AC58: the second move fails: the old app is moved back, the stage goes, the result says swap, and the old app is opened", async (t) => {
  const box = sandbox(t);
  const before = snapshot(box.bundle);
  const result = await box.run({ FAIL_MV: "2" });
  assert.equal(result.status, 1, result.stderr);
  assertOldBack(box, before);
  assert.equal(box.resultText(), "swap\n");
  assert.equal(box.calls().at(-1), `open ${box.bundle}`);
  assert.deepEqual(box.seenAtOpen(), ["swap"]);
  assert.deepEqual(box.called("mv"), [`mv ${box.bundle} ${box.stage}/old.app`, `mv ${box.stage}/new.app ${box.bundle}`, `mv ${box.stage}/old.app ${box.bundle}`]);
  assertToolsOnly(box);
});

test("TB-093 AC58: open fails: the new app is moved aside, the old one comes back, the stage goes, the result says launch, and the old app is opened", async (t) => {
  const box = sandbox(t);
  const before = snapshot(box.bundle);
  const result = await box.run({ FAIL_OPEN: "1" });
  assert.equal(result.status, 1, result.stderr);
  assertOldBack(box, before);
  assert.equal(box.resultText(), "launch\n");
  assert.deepEqual(box.called("open"), [`open ${box.bundle}`, `open ${box.bundle}`], "the new app was opened once, then the old app");
  assert.equal(box.calls().at(-1), `open ${box.bundle}`, "the last call opens the bundle");
  assert.deepEqual(box.seenAtOpen(), ["none", "launch"], "the reason is written before the old app is opened");
  assert.deepEqual(box.called("mv"), [
    `mv ${box.bundle} ${box.stage}/old.app`,
    `mv ${box.stage}/new.app ${box.bundle}`,
    `mv ${box.bundle} ${box.stage}/failed.app`,
    `mv ${box.stage}/old.app ${box.bundle}`,
  ]);
  assertToolsOnly(box);
});

test("TB-093 AC58: the old app cannot be moved back either: the stage stays with the only complete bundle, nothing is opened, nothing is removed", async (t) => {
  const box = sandbox(t);
  const before = snapshot(box.bundle);
  const result = await box.run({ FAIL_MV_FROM: "2" });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(box.resultText(), "swap\n");
  assert.deepEqual(snapshot(join(box.stage, "old.app")), before, "the complete old bundle is in the stage, unchanged");
  assert.equal(existsSync(box.bundle), false, "no partial bundle is at the bundle path");
  assert.deepEqual(box.called("open"), [], "nothing is opened");
  assert.deepEqual(box.called("rm"), [], "the stage that holds the only complete bundle is not removed");
  assertToolsOnly(box);
});

test("TB-093 AC58: a helper that is killed while the bundle path is empty puts the old app back (the EXIT trap)", async (t) => {
  const box = sandbox(t);
  const before = snapshot(box.bundle);
  // Call 2 fails, call 3 (the move back) kills the helper with SIGTERM and moves nothing; the trap then moves the old app back by call 4.
  const result = await box.run({ FAIL_MV: "2", KILL_ON_MV: "3" });
  assert.equal(result.signal, "SIGTERM", `the helper ended by the signal: ${JSON.stringify(result)}`);
  assert.deepEqual(snapshot(box.bundle), before, "the old bundle is back at its path");
  assert.deepEqual(box.called("rm"), [], "nothing was removed while the stage held the only complete bundle");
});

test("TB-093 AC59: on success the stage and the old app are gone, the parent holds only the new bundle, and it was opened", async (t) => {
  const box = sandbox(t);
  const fresh = snapshot(join(box.stage, "new.app"));
  const result = await box.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(box.parentEntries(), ["Test Bench.app"], "nothing extra next to the bundle");
  assert.deepEqual(snapshot(box.bundle), fresh, "the bundle is the staged new app");
  assert.equal(box.resultText(), undefined, "no result file on success");
  assert.deepEqual(box.called("open"), [`open ${box.bundle}`], "one open, of the bundle");
  assert.equal(box.calls().at(-1), `rm -rf ${box.stage}`, "the last step removes the stage (and with it the old app)");
  assert.deepEqual(box.called("mv"), [`mv ${box.bundle} ${box.stage}/old.app`, `mv ${box.stage}/new.app ${box.bundle}`]);
  assertToolsOnly(box);
});

test("TB-093 AC58: a live process is waited for: the swap starts only after it ends", async (t) => {
  const box = sandbox(t);
  const waited = spawn("/bin/sleep", ["1"], { stdio: "ignore" });
  t.after(() => waited.kill());
  assert.ok(waited.pid, "the process to wait for started");
  const result = await box.run({ SLEEP_REAL: "1" }, [String(waited.pid), box.bundle, box.stage, box.result]);
  assert.equal(result.status, 0, result.stderr);
  const calls = box.calls();
  const firstMove = calls.findIndex((line) => line.startsWith("mv "));
  assert.ok(firstMove > 0, "the helper called a tool before the first move");
  assert.ok(calls.slice(0, firstMove).every((line) => line === "sleep 0.1"), `only waiting before the first move: ${calls.slice(0, firstMove)}`);
  assert.deepEqual(box.parentEntries(), ["Test Bench.app"]);
  assertToolsOnly(box);
});

test("TB-093 AC58: a process that is already gone is not waited for", async (t) => {
  const box = sandbox(t);
  const result = await box.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(box.called("sleep"), [], "no wait for a pid that is gone");
});

// Alone: about 2 s (600 stub processes). The stub `sleep` returns at once, so the 60 s of the contract cost no time.
test("TB-093 AC58: a process that never ends gives stuck: no swap, nothing opened, the stage removed", async (t) => {
  const box = sandbox(t);
  const never = spawn("/bin/sleep", ["120"], { stdio: "ignore" });
  t.after(() => never.kill());
  assert.ok(never.pid, "the process that never ends started");
  const before = snapshot(box.bundle);
  const result = await box.run({}, [String(never.pid), box.bundle, box.stage, box.result]);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(box.resultText(), "stuck\n");
  assert.deepEqual(box.called("mv"), [], "nothing was swapped");
  assert.deepEqual(box.called("open"), [], "nothing was opened: the old app still runs");
  assert.equal(box.called("sleep").length, 600, "600 waits of 0.1 s");
  for (const line of box.called("sleep")) assert.equal(line, "sleep 0.1");
  assert.deepEqual(box.called("rm"), [`rm -rf ${box.stage}`]);
  assertOldBack(box, before);
});

test("TB-093 AC58: every bad argument exits 2 and touches nothing", async (t) => {
  const box = sandbox(t);
  const other = join(box.work, "elsewhere");
  writeApp(join(other, ".test-bench-update-x", "new.app"), "NEW");
  mkdirSync(join(box.apps, ".test-bench-update-nonew"), { recursive: true });
  const pid = box.deadPid();
  const good = { pid, bundle: box.bundle, stage: box.stage, result: box.result };
  const bad: Array<[string, Partial<typeof good>]> = [
    ["pid with letters", { pid: "abc" }],
    ["pid with a trailing letter", { pid: "12a" }],
    ["pid negative", { pid: "-1" }],
    ["pid with a space", { pid: "1 2" }],
    ["pid empty", { pid: "" }],
    ["bundle relative", { bundle: "Test Bench.app" }],
    ["bundle that does not end in .app", { bundle: join(box.apps, "Test Bench") }],
    ["bundle with /../", { bundle: `${box.apps}/../Applications/Test Bench.app` }],
    ["bundle empty", { bundle: "" }],
    ["stage in another folder", { stage: join(other, ".test-bench-update-x") }],
    ["stage with another name", { stage: join(box.apps, "stage-abc123") }],
    ["stage that is only the prefix", { stage: join(box.apps, ".test-bench-update-") }],
    ["stage without new.app", { stage: join(box.apps, ".test-bench-update-nonew") }],
    ["stage that does not exist", { stage: join(box.apps, ".test-bench-update-missing") }],
    ["stage empty", { stage: "" }],
    ["result relative", { result: "update-result" }],
    ["result empty", { result: "" }],
  ];
  const before = snapshot(box.work);
  for (const [name, change] of bad) {
    const args = { ...good, ...change };
    const result = await box.run({}, [args.pid, args.bundle, args.stage, args.result]);
    assert.equal(result.status, 2, `${name}: exit status 2; stderr: ${result.stderr}`);
    assert.deepEqual(box.calls(), [], `${name}: no tool was called`);
    assert.deepEqual(snapshot(box.work), before, `${name}: nothing changed`);
  }
});

test("TB-093 AC58: too few arguments end the helper with no tool call and no change", async (t) => {
  const box = sandbox(t);
  const before = snapshot(box.work);
  for (const args of [[], [box.deadPid()], [box.deadPid(), box.bundle, box.stage]]) {
    const result = await box.run({}, args);
    assert.notEqual(result.status, 0, `exit status of ${args.length} arguments`);
    assert.deepEqual(box.calls(), []);
    assert.deepEqual(snapshot(box.work), before);
  }
});

test("TB-093 AC61: the helper runs only sleep, mv, rm and open, and gives open the bundle alone", async (t) => {
  const knobs: Array<Record<string, string>> = [{}, { FAIL_MV: "1" }, { FAIL_MV: "2" }, { FAIL_OPEN: "1" }];
  for (const extra of knobs) {
    const box = sandbox(t);
    await box.run(extra);
    assert.ok(box.calls().length > 0, "the helper ran");
    assertToolsOnly(box);
  }
});

test("TB-093 AC61: the helper text has no sudo, osascript, xattr, eval or source", () => {
  const text = scriptText();
  for (const word of ["sudo", "osascript", "xattr", "eval", "source"]) assert.ok(!new RegExp(`\\b${word}\\b`).test(text), `the helper must not contain ${word}`);
  assert.ok(!/(^|[\s;&|(`"'=])\/(usr\/)?(s?bin|libexec)\//m.test(scriptCode()), "tools are called by bare name, not by path");
});

test("TB-093 AC58: the helper writes into the bundle path only through mv, and removes only the stage", () => {
  const code = scriptCode();
  for (const line of code.split("\n").filter((text) => /\brm\b/.test(text))) assert.match(line, /\brm -rf "\$\{?stage\}?"/, `rm only on the stage: ${line}`);
  const targets = [...code.matchAll(/(?<![0-9&])>>?(?!&)\s*(\S+)/g)].map((match) => match[1]);
  for (const target of targets) assert.ok(/^"\$\{?result\}?"$/.test(target!) || target === "/dev/null", `a redirection that is not the result file: ${target}`);
  assert.ok(!/\b(cp|touch|tee|ditto|install|chmod|chflags|ln)\b/.test(code), "no other tool writes");
});

test("TB-093 AC61: the helper is one function called on the last line, and the first k lines run nothing", (t) => {
  const lines = scriptText().split("\n");
  if (lines.at(-1) === "") lines.pop();
  assert.equal(lines.at(-1), 'main "$@"', "the last line is exactly main \"$@\"");
  assert.ok(lines.length > 20, "the helper has a body");
  let endOfHeredoc: string | null = null;
  const top = lines.slice(1).filter((line) => {
    if (endOfHeredoc !== null) {
      if (line === endOfHeredoc) endOfHeredoc = null;
      return false;
    }
    endOfHeredoc = line.match(/<<-?\s*['"]?(\w+)['"]?/)?.[1] ?? null;
    return /^\S/.test(line) && !line.startsWith("#");
  });
  assert.deepEqual(top, ["set -euo pipefail", "main() {", "}", 'main "$@"'], "every other statement is inside main()");
  // Valid arguments and a pid that is gone: a prefix that reached the swap would move the trees.
  const box = sandbox(t);
  const args = [box.deadPid(), box.bundle, box.stage, box.result];
  const before = snapshot(box.work);
  for (let k = 1; k < lines.length; k += 1) {
    spawnSync("/bin/bash", ["-s", "--", ...args], { env: box.env({}), cwd: box.work, input: `${lines.slice(0, k).join("\n")}\n`, timeout: 30_000 });
    assert.deepEqual(box.calls(), [], `the first ${k} lines of ${lines.length} ran a tool`);
    assert.equal(existsSync(box.result), false, `the first ${k} lines wrote a result`);
  }
  assert.deepEqual(snapshot(box.work), before, "no prefix changed a tree");
});

test("TB-093 AC61: the helper is bash 3.2 code and starts with set -euo pipefail", () => {
  const text = scriptText();
  const lines = text.split("\n");
  assert.equal(lines[0], "#!/bin/bash");
  assert.equal(lines.find((line, i) => i > 0 && line.trim() !== "" && !line.startsWith("#")), "set -euo pipefail", "the first statement");
  const code = scriptCode();
  const banned: Array<[RegExp, string]> = [
    [/\bmapfile\b/, "mapfile"],
    [/\breadarray\b/, "readarray"],
    [/\$\{[^}]*(,,|\^\^)[^}]*\}/, "${x,,} or ${x^^}"],
    [/\|&/, "|&"],
    [/&>>/, "&>>"],
    [/\bcoproc\b/, "coproc"],
    [/\blocal\s+-n\b/, "local -n"],
    [/\bread\s+-[a-zA-Z]*[Ni]/, "read -N or read -i"],
    [/;;&/, ";;& in case"],
    [/\b(declare|local|typeset)\s+-[a-zA-Z]*[Ag]/, "declare -A or declare -g"],
  ];
  for (const [pattern, name] of banned) assert.ok(!pattern.test(code), `the helper must not use ${name}`);
  // An empty array expanded under set -u fails on bash 3.2: only the guarded form ${a[@]+"${a[@]}"} is allowed.
  for (const use of code.matchAll(/\$\{(\w+)\[[@*]\]([^}]*)\}/g)) assert.ok(use[2]!.startsWith("+"), `an unguarded array expansion: ${use[0]}`);
});
