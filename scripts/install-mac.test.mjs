import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// TB-093 criteria 35-46: scripts/install-mac.sh run with every external tool replaced by a stub that records its call.
// The stubs are the only programs on PATH, so a call to anything else fails and a call to anything not listed shows in the log.
// The script runs on Linux too (CI): the real `mktemp`, `cp`, `mv`, `rm`, `mkdir` and node (for the hash) are called by absolute path
// from the stubs only. Contract: private/specs/TB-093a-plan.md C8.
const root = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = join(root, "scripts/install-mac.sh");
const scriptText = () => readFileSync(SCRIPT, "utf8").replaceAll("\r\n", "\n");
const scriptCode = () => scriptText().split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
const REPO = "https://github.com/hakienit/test-bench-releases";
const ALLOWED = ["curl", "shasum", "hdiutil", "ditto", "codesign", "xattr", "defaults", "uname", "sw_vers", "sysctl", "pgrep", "mktemp", "mv", "rm", "mkdir"];
const CURL_FLAGS = "-q -fsSL --proto =https --proto-redir =https";
const REAL_MKTEMP = ["/usr/bin/mktemp", "/bin/mktemp"].find((path) => existsSync(path));

const MSG = {
  macOnly: "This installer is for macOS only.",
  rosetta: "This Terminal runs under Rosetta. Open Terminal without Rosetta and run the command again.",
  silicon: "This installer needs a Mac with Apple silicon.",
  macOS14: "This installer needs macOS 14 or newer.",
  badVersion: "TB_VERSION must look like 1.2.3 or 1.2.3-rc.4.",
  quit: "Quit Test Bench first, then run the command again.",
  noRelease: "No release of Test Bench was found.",
  noApp: "The disk image holds no Test Bench.app; nothing was installed.",
  copyFailed: "Copying the app failed; the installed app was not changed.",
  checksFailed: "The downloaded app did not pass its checks; the installed app was not changed.",
  putBack: "Installing failed; the previous app was put back.",
};
const noLine = (dmg) => `SHA256SUMS has no line for ${dmg}; nothing was installed.`;
const mismatch = (dmg) => `The checksum of ${dmg} did not match SHA256SUMS; nothing was installed.`;
const older = (installed, wanted) => `Test Bench ${installed} is installed. ${wanted} is older, and the data of a newer version may not open in it. Nothing was installed.`;
const dmgName = (version) => `test-bench-${version}-macos-arm64.dmg`;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const STUBS = {
  curl: String.raw`
out="" fmt="" url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift 2;;
    -w) fmt=$2; shift 2;;
    --proto|--proto-redir) shift 2;;
    -*) shift;;
    *) url=$1; shift;;
  esac
done
case "$url" in
  */releases/latest)
    if [ -n "\${LATEST_FAIL:-}" ]; then echo "curl: (22) The requested URL returned error: 404" >&2; exit 22; fi
    [ -n "$fmt" ] && printf '%s' "$LATEST_URL"
    exit 0;;
  */releases/download/*)
    name=\${url##*/}; tag=\${url%/*}; tag=\${tag##*/}
    if [ ! -f "$FIX/$tag/$name" ]; then echo "curl: (22) The requested URL returned error: 404" >&2; exit 22; fi
    /bin/cp "$FIX/$tag/$name" "$out"
    exit 0;;
esac
echo "curl: unexpected address $url" >&2; exit 6
`,
  hdiutil: String.raw`
case "$1" in
  attach)
    shift; mp=""; dmg=""
    while [ $# -gt 0 ]; do
      case "$1" in -mountpoint) mp=$2; shift 2;; -*) shift;; *) dmg=$1; shift;; esac
    done
    [ -f "$dmg" ] || { echo "hdiutil: attach failed - no such file" >&2; exit 1; }
    v=\${dmg##*/}; v=\${v#test-bench-}; v=\${v%-macos-arm64.dmg}
    /bin/mkdir -p "$mp"
    [ -n "\${HDIUTIL_EMPTY:-}" ] || /bin/cp -R "$FIX/app-$v/Test Bench.app" "$mp/Test Bench.app"
    exit 0;;
  detach)
    /bin/rm -rf "$2/Test Bench.app"
    exit 0;;
esac
exit 1
`,
  ditto: String.raw`
if [ -n "\${DITTO_FAIL:-}" ]; then
  /bin/mkdir -p "$2"; echo partial > "$2/partial"
  echo "ditto: No space left on device" >&2; exit 1
fi
/bin/cp -R "$1" "$2"
`,
  defaults: String.raw`
f="$2.fake"
if [ ! -f "$f" ]; then echo "The domain/default pair of ($2, $3) does not exist" >&2; exit 1; fi
while IFS== read -r k v; do
  if [ "$k" = "$3" ]; then printf '%s\n' "$v"; exit 0; fi
done < "$f"
echo "The domain/default pair of ($2, $3) does not exist" >&2; exit 1
`,
  codesign: String.raw`exit \${CODESIGN_RC:-0}`,
  xattr: String.raw`
case "\${XATTR_MODE:-ok}" in
  noattr) echo "xattr: No such xattr: com.apple.quarantine" >&2; exit 1;;
  fail) echo "xattr: [Errno 1] Operation not permitted" >&2; exit 1;;
esac
exit 0
`,
  pgrep: String.raw`exit \${PGREP_RC:-1}`,
  uname: String.raw`
case "$1" in -m) echo "\${UNAME_M:-arm64}";; *) echo "\${UNAME_S:-Darwin}";; esac
`,
  sw_vers: String.raw`echo "\${SW_VERS:-15.1}"`,
  sysctl: String.raw`
case "$2" in
  sysctl.proc_translated) v=\${SYSCTL_TRANSLATED:-0};;
  hw.optional.arm64) v=\${SYSCTL_ARM64:-1};;
  *) v=fail;;
esac
if [ "$v" = fail ]; then echo "sysctl: unknown oid '$2'" >&2; exit 1; fi
echo "$v"
`,
  mktemp: String.raw`
if [ -n "\${MKTEMP_FAIL_UNDER:-}" ]; then
  for a in "$@"; do
    case "$a" in "$MKTEMP_FAIL_UNDER"/*) echo "mktemp: mkstemp failed on $a: Permission denied" >&2; exit 1;; esac
  done
fi
exec "$REAL_MKTEMP" "$@"
`,
  mv: String.raw`
if [ -n "\${MV_FAIL_STAGED:-}" ]; then
  case "$1" in */.test-bench-install.*/"Test Bench.app") echo "mv: rename failed" >&2; exit 1;; esac
fi
exec /bin/mv "$@"
`,
  rm: String.raw`exec /bin/rm "$@"`,
  mkdir: String.raw`exec /bin/mkdir "$@"`,
  shasum: String.raw`
[ -z "\${SHASUM_FAIL:-}" ] || exit 1
h=$("$NODE" -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$3")
printf '%s  %s\n' "$h" "$3"
`,
};

/** Every call is appended to $LOG as `<name> <args joined by a space>` before the stub acts. */
const stubSource = (name, body) => `#!/bin/bash\nprintf '%s\\n' "${name} $*" >> "$LOG"\n${body.replaceAll("\\$", "$")}`;

const snapshot = (dir) => {
  const out = {};
  const walk = (path, rel) => {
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
};

/** One sandbox per test: stub folder, release fixtures, HOME, install folder, TMPDIR and the call log. */
function sandbox(t) {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "tb-install-")));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const box = {
    work,
    stubs: join(work, "stubs"),
    fix: join(work, "fix"),
    home: join(work, "home"),
    dir: join(work, "Applications"),
    tmp: join(work, "tmp"),
    log: join(work, "calls.log"),
  };
  for (const path of [box.stubs, box.fix, box.home, box.dir, box.tmp]) mkdirSync(path, { recursive: true });
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(box.stubs, name), stubSource(name, body));
    chmodSync(join(box.stubs, name), 0o755);
  }
  writeFileSync(box.log, "");
  const info = (version, bundleId = "dev.testbench.desktop", label) =>
    `CFBundleIdentifier=${bundleId}\nCFBundleShortVersionString=${version}\n${label === undefined ? "" : `TestBenchVersionLabel=${label}\n`}`;
  const writeApp = (parent, version, bundleId, marker, label) => {
    const app = join(parent, "Test Bench.app");
    mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
    writeFileSync(join(app, "Contents/Info.fake"), info(version, bundleId, label));
    writeFileSync(join(app, "Contents/MacOS/test-bench"), `binary ${marker}\n`);
  };
  /** Publish `version` (as written after TB_VERSION or `v`): dmg, SHA256SUMS (`sums`: good, bad, missing, noline, suffix, star, upper) and the app the fake dmg holds. */
  box.release = (version, { sums = "good", appVersion = version.replace(/-rc\.\d+$/, ""), bundleId } = {}) => {
    const tag = join(box.fix, `v${version}`);
    mkdirSync(tag, { recursive: true });
    const dmg = dmgName(version);
    const bytes = Buffer.from(`dmg bytes of ${version}`);
    writeFileSync(join(tag, dmg), bytes);
    writeApp(join(box.fix, `app-${version}`), appVersion, bundleId, `new ${version}`);
    const other = `${sha("other")}  test-bench-${version}-windows-x64-setup.exe`;
    const lines = {
      good: [`${sha(bytes)}  ${dmg}`, other],
      star: [`${sha(bytes)} *${dmg}`, other],
      upper: [`${sha(bytes).toUpperCase()}  ${dmg}`, other],
      bad: [`${sha("different")}  ${dmg}`, other],
      noline: [other],
      suffix: [`${sha(bytes)}  x-${dmg}`, other],
    }[sums];
    if (lines) writeFileSync(join(tag, "SHA256SUMS"), `${lines.join("\n")}\n`);
    return dmg;
  };
  box.install = (version, marker = `old ${version}`, label) => writeApp(box.dir, version, undefined, marker, label);
  box.installedApp = () => join(box.dir, "Test Bench.app");
  box.data = () => {
    const folder = join(box.home, "Library/Application Support/TestBench");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "test-bench.db"), "my projects\n");
    return folder;
  };
  box.env = (extra = {}) => {
    const env = {
      PATH: box.stubs,
      HOME: box.home,
      TB_INSTALL_DIR: box.dir,
      TMPDIR: box.tmp,
      LOG: box.log,
      FIX: box.fix,
      NODE: process.execPath,
      REAL_MKTEMP,
      LATEST_URL: `${REPO}/releases/tag/v0.2.0`,
      ...extra,
    };
    for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
    return env;
  };
  box.run = (extra = {}, input) => {
    const result = spawnSync("/bin/bash", input === undefined ? [SCRIPT] : [], { env: box.env(extra), cwd: box.work, encoding: "utf8", input, timeout: 60_000 });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, last: result.stdout.trimEnd().split("\n").at(-1) };
  };
  box.calls = () => readFileSync(box.log, "utf8").split("\n").filter(Boolean);
  box.called = (name) => box.calls().filter((line) => line === name || line.startsWith(`${name} `));
  box.leftovers = () => [...readdirSync(box.dir).filter((name) => name.startsWith(".test-bench-install.")), ...readdirSync(box.tmp)];
  return box;
}

/** A run that must abort with exactly one stderr line and exit 1. */
const assertAborts = (result, message, { exact = true } = {}) => {
  assert.equal(result.status, 1, `exit status; stderr: ${result.stderr}`);
  if (exact) assert.equal(result.stderr.trim(), message);
  else assert.ok(result.stderr.includes(message), `stderr must contain: ${message}\nstderr: ${result.stderr}`);
  assert.ok(!result.stdout.includes("installed in"), "no success line after an abort");
};

test("TB-093 AC35: a Mac with no Test Bench gets the latest final release, and the last line says where", (t) => {
  const box = sandbox(t);
  box.release("0.2.0");
  const result = box.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.last, `Test Bench 0.2.0 installed in ${box.installedApp()}`);
  assert.match(readFileSync(join(box.installedApp(), "Contents/Info.fake"), "utf8"), /CFBundleShortVersionString=0\.2\.0\n/);
  assert.equal(readFileSync(join(box.installedApp(), "Contents/MacOS/test-bench"), "utf8"), "binary new 0.2.0\n");
  assert.deepEqual(box.leftovers(), [], "no staging folder and no temporary folder left");
  const calls = box.calls();
  assert.ok(calls.includes(`curl ${CURL_FLAGS} -o /dev/null -w %{url_effective} ${REPO}/releases/latest`), calls.join("\n"));
  assert.ok(calls.some((line) => new RegExp(`^curl ${escapeRe(CURL_FLAGS)} -o \\S+/SHA256SUMS ${escapeRe(`${REPO}/releases/download/v0.2.0/SHA256SUMS`)}$`).test(line)), "SHA256SUMS download");
  assert.ok(calls.some((line) => new RegExp(`^curl ${escapeRe(CURL_FLAGS)} -o \\S+/${escapeRe(dmgName("0.2.0"))} ${escapeRe(`${REPO}/releases/download/v0.2.0/${dmgName("0.2.0")}`)}$`).test(line)), "dmg download");
  assert.ok(calls.some((line) => /^hdiutil attach -nobrowse -readonly -noautoopen -mountpoint \S+\/mnt \S+\.dmg$/.test(line)), "attach flags");
  assert.equal(box.called("hdiutil").filter((line) => line.startsWith("hdiutil detach ")).length, 1, "the image is detached");
});

test("TB-093 AC35: macOS 14.0 is enough, a starred checksum line and capital hex are accepted", (t) => {
  for (const [sums, SW_VERS] of [["star", "14.0"], ["upper", "26.0"]]) {
    const box = sandbox(t);
    box.release("0.2.0", { sums });
    const result = box.run({ SW_VERS });
    assert.equal(result.status, 0, `${sums}: ${result.stderr}`);
    assert.equal(result.last, `Test Bench 0.2.0 installed in ${box.installedApp()}`);
  }
});

test("TB-093 AC35: the script also works when piped to bash, as the install command does", (t) => {
  const box = sandbox(t);
  box.release("0.2.0");
  const result = box.run({}, scriptText());
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.last, `Test Bench 0.2.0 installed in ${box.installedApp()}`);
});

test("TB-093 AC35: the version comes from the release address; a prerelease or a malformed address finds no release", (t) => {
  for (const LATEST_URL of [`${REPO}/releases/tag/v0.2.0-rc.1`, `${REPO}/releases`, `${REPO}/releases/tag/v0.2`, `${REPO}/releases/tag/v0.2.0/../x`, ""]) {
    const box = sandbox(t);
    box.release("0.2.0");
    const result = box.run({ LATEST_URL });
    assertAborts(result, MSG.noRelease);
    assert.equal(box.called("curl").length, 1, `only the address lookup runs for ${JSON.stringify(LATEST_URL)}`);
    assert.equal(existsSync(box.installedApp()), false);
  }
  const box = sandbox(t);
  assertAborts(box.run({ LATEST_FAIL: "1" }), MSG.noRelease, { exact: false });
});

test("TB-093 AC36: a dmg whose SHA-256 differs from its SHA256SUMS line is not mounted, copied or installed", (t) => {
  const box = sandbox(t);
  box.install("0.1.0");
  box.data();
  const before = snapshot(box.dir);
  const home = snapshot(box.home);
  const dmg = box.release("0.2.0", { sums: "bad" });
  assertAborts(box.run(), mismatch(dmg));
  assert.deepEqual(box.called("hdiutil"), []);
  assert.deepEqual(box.called("ditto"), []);
  assert.deepEqual(box.called("mv"), []);
  assert.deepEqual(box.leftovers(), [], "the temporary folder is gone");
  assert.deepEqual(snapshot(box.dir), before, "the installed app is byte-identical");
  assert.deepEqual(snapshot(box.home), home);
});

test("TB-093 AC37: a missing SHA256SUMS, or one with no line for the dmg, aborts the same way", (t) => {
  const missing = sandbox(t);
  missing.install("0.1.0");
  missing.release("0.2.0", { sums: "missing" });
  const before = snapshot(missing.dir);
  const missingResult = missing.run();
  assertAborts(missingResult, "Could not download", { exact: false });
  assert.match(missingResult.stderr, /Could not download .*SHA256SUMS.*; nothing was installed\./);
  for (const sums of ["noline", "suffix"]) {
    const box = sandbox(t);
    box.install("0.1.0");
    const dmg = box.release("0.2.0", { sums });
    const snap = snapshot(box.dir);
    assertAborts(box.run(), noLine(dmg));
    assert.deepEqual(box.called("hdiutil"), [], `${sums}: no mount`);
    assert.deepEqual(box.leftovers(), [], `${sums}: nothing left`);
    assert.deepEqual(snapshot(box.dir), snap, `${sums}: installed app untouched`);
  }
  assert.deepEqual(snapshot(missing.dir), before);
  assert.deepEqual(missing.called("hdiutil"), []);
  assert.deepEqual(missing.leftovers(), []);
});

test("TB-093 AC37: a dmg that cannot be downloaded aborts and installs nothing", (t) => {
  const box = sandbox(t);
  const dmg = box.release("0.2.0");
  rmSync(join(box.fix, "v0.2.0", dmg));
  const result = box.run();
  assertAborts(result, `Could not download ${dmg}; nothing was installed.`, { exact: false });
  assert.deepEqual(box.called("hdiutil"), []);
  assert.deepEqual(box.leftovers(), []);
});

test("TB-093 AC38: each unsupported computer stops with a plain line before any download", (t) => {
  const cases = [
    ["a system that is not macOS", { UNAME_S: "Linux", UNAME_M: "x86_64", SYSCTL_TRANSLATED: "fail", SYSCTL_ARM64: "fail" }, MSG.macOnly],
    ["an Intel Mac (sysctl has no such key and fails)", { UNAME_M: "x86_64", SYSCTL_TRANSLATED: "fail", SYSCTL_ARM64: "fail" }, MSG.silicon],
    ["an Intel Mac whose key answers 0", { UNAME_M: "x86_64", SYSCTL_TRANSLATED: "0", SYSCTL_ARM64: "0" }, MSG.silicon],
    ["an arm64 uname that the hardware key does not confirm", { SYSCTL_ARM64: "0" }, MSG.silicon],
    ["a shell under Rosetta", { UNAME_M: "x86_64", SYSCTL_TRANSLATED: "1", SYSCTL_ARM64: "1" }, MSG.rosetta],
    ["macOS 13", { SW_VERS: "13.6.4" }, MSG.macOS14],
    ["macOS 10.15", { SW_VERS: "10.15.7" }, MSG.macOS14],
  ];
  for (const [name, env, message] of cases) {
    const box = sandbox(t);
    box.release("0.2.0");
    assertAborts(box.run(env), message);
    assert.deepEqual(box.called("curl"), [], `${name}: no download`);
    assert.equal(existsSync(box.installedApp()), false, name);
  }
});

test("TB-093 AC39: with Test Bench running the script asks to quit it, kills nothing and downloads nothing", (t) => {
  const box = sandbox(t);
  box.install("0.1.0");
  box.release("0.2.0");
  const before = snapshot(box.dir);
  assertAborts(box.run({ PGREP_RC: "0" }), MSG.quit);
  assert.deepEqual(box.called("pgrep"), ["pgrep -x Test Bench"]);
  assert.deepEqual(box.called("curl"), []);
  assert.ok(!/\b(kill|pkill|killall|osascript)\b/.test(box.calls().join("\n")), "nothing is killed");
  assert.ok(!/\b(kill|pkill|killall|osascript)\b/.test(scriptCode()), "the script text holds no kill");
  assert.deepEqual(snapshot(box.dir), before);
  assert.deepEqual(box.leftovers(), []);
});

test("TB-093 AC40: the latest version already installed prints already up to date and changes nothing", (t) => {
  const box = sandbox(t);
  box.install("0.2.0");
  box.release("0.2.0");
  const before = snapshot(box.dir);
  const result = box.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.last, "Test Bench is already up to date (0.2.0).");
  assert.deepEqual(snapshot(box.dir), before, "the app folder is byte-identical");
  assert.deepEqual(box.leftovers(), []);
  assert.equal(box.called("curl").length, 1, "only the address lookup");
  for (const name of ["hdiutil", "ditto", "mv", "codesign", "xattr", "shasum"]) assert.deepEqual(box.called(name), [], name);
  assert.deepEqual(box.called("defaults").map((line) => line.split(" ").at(-1)), ["CFBundleShortVersionString", "TestBenchVersionLabel"]);
});

// TB-094 AC26b: an rc and its final share X.Y.Z; the installed app's TestBenchVersionLabel tells them apart.
test("TB-094 AC26b: an installed X.Y.Z-rc.N upgrades to its final X.Y.Z when TB_VERSION is not set", (t) => {
  const box = sandbox(t);
  box.install("0.2.0", "rc build", "0.2.0-rc.7");
  box.release("0.2.0");
  const result = box.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.last, `Test Bench 0.2.0 installed in ${box.installedApp()}`);
  assert.equal(readFileSync(join(box.installedApp(), "Contents/MacOS/test-bench"), "utf8"), "binary new 0.2.0\n");
  assert.ok(box.called("defaults").some((line) => line.endsWith(" TestBenchVersionLabel")), "the label is read");
  assert.deepEqual(box.leftovers(), []);
});

test("TB-094 AC26b: an installed final, a label of another form or no label key is up to date", (t) => {
  for (const label of ["0.2.0", "0.1.0-rc.7", "0.2.0-rc.", "0.2.0-rc.7x", "0.2.0-rc.7-1", "0.2.0-beta.1", "0.2.00-rc.7", "", undefined]) {
    const box = sandbox(t);
    box.install("0.2.0", "installed", label);
    box.release("0.2.0");
    const before = snapshot(box.dir);
    const result = box.run();
    assert.equal(result.status, 0, `${label}: ${result.stderr}`);
    assert.equal(result.last, "Test Bench is already up to date (0.2.0).", String(label));
    assert.deepEqual(snapshot(box.dir), before, `${label}: the app folder is byte-identical`);
    assert.equal(box.called("curl").length, 1, `${label}: only the address lookup`);
  }
});

test("TB-094 AC26b: TB_VERSION set skips the label, and an installed rc is not touched by an older final", (t) => {
  const box = sandbox(t);
  box.install("0.2.0", "rc build", "0.2.0-rc.7");
  box.release("0.1.0");
  const result = box.run({ TB_VERSION: "0.1.0" });
  assertAborts(result, older("0.2.0", "0.1.0"));
  assert.deepEqual(box.called("defaults").filter((line) => line.endsWith(" TestBenchVersionLabel")), [], "the label is read only on the latest path");
});

test("TB-093 AC40: TB_VERSION of the installed version reinstalls it", (t) => {
  const box = sandbox(t);
  box.install("0.2.0", "damaged");
  box.release("0.2.0");
  const result = box.run({ TB_VERSION: "0.2.0" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.last, `Test Bench 0.2.0 installed in ${box.installedApp()}`);
  assert.equal(readFileSync(join(box.installedApp(), "Contents/MacOS/test-bench"), "utf8"), "binary new 0.2.0\n");
  assert.deepEqual(box.leftovers(), []);
});

test("TB-093 AC41: an older version is replaced, the data folder is untouched and the old app leaves no trace", (t) => {
  const box = sandbox(t);
  box.install("0.1.0");
  box.release("0.2.0");
  const data = box.data();
  const before = snapshot(data);
  const result = box.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.last, `Test Bench 0.2.0 installed in ${box.installedApp()}`);
  assert.equal(readFileSync(join(box.installedApp(), "Contents/MacOS/test-bench"), "utf8"), "binary new 0.2.0\n");
  assert.deepEqual(snapshot(data), before, "the data folder is untouched");
  assert.deepEqual(readdirSync(box.dir), ["Test Bench.app"], "no old.app and no staging folder");
  assert.deepEqual(box.leftovers(), []);
  assert.ok(!box.calls().some((line) => line.includes("Library")), "the script never names ~/Library");
});

test("TB-093 AC41: a failing copy leaves the old app complete and no staging folder", (t) => {
  const box = sandbox(t);
  box.install("0.1.0");
  box.release("0.2.0");
  box.data();
  const before = snapshot(box.dir);
  const home = snapshot(box.home);
  assertAborts(box.run({ DITTO_FAIL: "1" }), MSG.copyFailed, { exact: false });
  assert.deepEqual(snapshot(box.dir), before, "the old tree is byte-identical");
  assert.deepEqual(snapshot(box.home), home);
  assert.deepEqual(box.leftovers(), [], "no .test-bench-install.* folder and no temporary folder");
  assert.deepEqual(box.called("mv"), [], "the old app was never moved");
  assert.equal(box.called("hdiutil").filter((line) => line.startsWith("hdiutil detach ")).length, 1, "the image is detached");
});

test("TB-093 AC41: a staged app that fails its checks is never swapped in", (t) => {
  const cases = [
    ["codesign fails", {}, { CODESIGN_RC: "1" }],
    ["wrong bundle identifier", { bundleId: "dev.other.app" }, {}],
    ["version differs from the release", { appVersion: "0.9.9" }, {}],
  ];
  for (const [name, release, env] of cases) {
    const box = sandbox(t);
    box.install("0.1.0");
    box.release("0.2.0", release);
    const before = snapshot(box.dir);
    assertAborts(box.run(env), MSG.checksFailed);
    assert.deepEqual(snapshot(box.dir), before, name);
    assert.deepEqual(box.leftovers(), [], name);
    assert.deepEqual(box.called("xattr"), [], name);
  }
});

test("TB-093 AC41: when the swap fails the previous app is put back", (t) => {
  const box = sandbox(t);
  box.install("0.1.0");
  box.release("0.2.0");
  const before = snapshot(box.dir);
  assertAborts(box.run({ MV_FAIL_STAGED: "1" }), MSG.putBack, { exact: false });
  assert.deepEqual(snapshot(box.dir), before);
  assert.deepEqual(box.leftovers(), []);
});

test("TB-093 AC42: TB_VERSION lower than the installed version is refused with the data warning, nothing is downloaded", (t) => {
  const box = sandbox(t);
  box.install("0.2.0");
  box.release("0.1.0");
  const before = snapshot(box.dir);
  assertAborts(box.run({ TB_VERSION: "0.1.0" }), older("0.2.0", "0.1.0"));
  assert.deepEqual(box.called("curl"), []);
  assert.deepEqual(snapshot(box.dir), before);
  assert.deepEqual(box.leftovers(), []);
});

test("TB-093 AC42: TB_VERSION higher than or equal to the installed version installs that version, an rc included", (t) => {
  for (const [installed, wanted, appVersion] of [["0.2.0", "0.3.0", "0.3.0"], ["0.2.0", "0.2.0", "0.2.0"], ["0.2.0", "0.2.0-rc.3", "0.2.0"], ["0.9.0", "0.10.0", "0.10.0"]]) {
    const box = sandbox(t);
    box.install(installed);
    box.release(wanted, { appVersion });
    const result = box.run({ TB_VERSION: wanted, LATEST_URL: `${REPO}/releases/tag/v9.9.9` });
    assert.equal(result.status, 0, `${installed} -> ${wanted}: ${result.stderr}`);
    assert.equal(result.last, `Test Bench ${wanted} installed in ${box.installedApp()}`);
    assert.ok(box.calls().some((line) => line.endsWith(`${REPO}/releases/download/v${wanted}/${dmgName(wanted)}`)), "the pinned version is downloaded");
    assert.deepEqual(box.called("curl").filter((line) => line.includes("/releases/latest")), [], "TB_VERSION skips the lookup");
  }
});

test("TB-093 AC42: versions compare number by number, not as text", (t) => {
  const box = sandbox(t);
  box.install("0.10.0");
  box.release("0.9.0");
  assertAborts(box.run({ TB_VERSION: "0.9.0" }), older("0.10.0", "0.9.0"));
});

test("TB-093 AC42: without TB_VERSION, a higher installed X.Y.Z than the latest final is refused, not replaced", (t) => {
  const box = sandbox(t);
  box.install("0.3.0");
  box.release("0.2.0");
  const before = snapshot(box.dir);
  assertAborts(box.run(), older("0.3.0", "0.2.0"));
  assert.equal(box.called("curl").length, 1, "only the address lookup");
  assert.deepEqual(box.called("hdiutil"), []);
  assert.deepEqual(snapshot(box.dir), before);
  assert.deepEqual(box.leftovers(), []);
});

test("TB-093 AC42: a TB_VERSION that is not X.Y.Z or X.Y.Z-rc.N is refused before any call that could use it", (t) => {
  for (const TB_VERSION of ["1.2", "v1.2.3", "1.2.3-rc", "1.2.3-beta.1", "1.2.3-rc.1-x", "1.2.3/../../x", "1.2.3; touch pwned", "$(touch pwned)", " 1.2.3", "1.2.3\n"]) {
    const box = sandbox(t);
    assertAborts(box.run({ TB_VERSION }), MSG.badVersion);
    assert.deepEqual(box.called("curl"), [], JSON.stringify(TB_VERSION));
    assert.equal(existsSync(join(box.work, "pwned")), false);
  }
});

test("TB-093 AC43: a folder that cannot be written is named, the script runs no sudo, and TB_INSTALL_DIR under the home folder installs", (t) => {
  assert.ok(!scriptText().includes("sudo"), "the script text holds no sudo");
  const box = sandbox(t);
  box.release("0.2.0");
  const failing = box.run({ MKTEMP_FAIL_UNDER: box.dir });
  assertAborts(failing, `Cannot write to ${box.dir}. Run the command again with TB_INSTALL_DIR="$HOME/Applications" to install for your user only.`, { exact: false });
  assert.deepEqual(box.called("curl"), [], "no download");
  assert.ok(!box.calls().some((line) => line.includes("sudo")), "no sudo call");
  assert.equal(existsSync(box.installedApp()), false);
  const mine = join(box.home, "Applications");
  mkdirSync(mine);
  const result = box.run({ TB_INSTALL_DIR: mine, MKTEMP_FAIL_UNDER: box.dir });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.last, `Test Bench 0.2.0 installed in ${mine}/Test Bench.app`);
});

test("TB-093 AC43: the default folder is /Applications and a missing folder outside the home folder is not created", (t) => {
  assert.match(scriptText(), /TB_INSTALL_DIR:-\/Applications\}/);
  const box = sandbox(t);
  box.release("0.2.0");
  for (const dir of [join(box.work, "Missing/Applications"), `${box.home}-evil/Applications`]) {
    assertAborts(box.run({ TB_INSTALL_DIR: dir }), `${dir} does not exist. Create it, then run the command again.`);
    assert.deepEqual(box.called("mkdir"), [], dir);
    assert.deepEqual(box.called("curl"), [], dir);
  }
});

test("TB-093 AC43: a missing install folder under the home folder is created, and nothing else is", (t) => {
  const box = sandbox(t);
  box.release("0.2.0");
  const dir = join(box.home, "Applications");
  const result = box.run({ TB_INSTALL_DIR: dir });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.last, `Test Bench 0.2.0 installed in ${dir}/Test Bench.app`);
  const made = box.called("mkdir");
  assert.equal(made.length, 1, made.join("\n"));
  assert.match(made[0], new RegExp(`^mkdir (-p )?${escapeRe(dir)}$`));
});

test("TB-093 AC43: a TB_INSTALL_DIR that is not an absolute path is refused before any download", (t) => {
  for (const dir of ["Applications", "./Applications", "../Applications", "-rf", "-Applications/x", "~/Applications"]) {
    const box = sandbox(t);
    box.release("0.2.0");
    assertAborts(box.run({ TB_INSTALL_DIR: dir }), "TB_INSTALL_DIR must be an absolute path.");
    assert.deepEqual(box.called("curl"), [], `no download for ${dir}`);
    assert.deepEqual(box.called("mkdir"), [], `no mkdir for ${dir}`);
    assert.deepEqual(box.leftovers(), [], dir);
  }
});

test("TB-093 AC45: every curl call starts with -q, so a ~/.curlrc cannot change a download", (t) => {
  const box = sandbox(t);
  box.install("0.1.0");
  box.release("0.2.0");
  assert.equal(box.run().status, 0);
  const curls = box.called("curl");
  assert.equal(curls.length, 3, curls.join("\n"));
  for (const line of curls) assert.ok(line.startsWith("curl -q "), `-q must be the first argument: ${line}`);
});

test("TB-093 AC44: the only xattr call removes the quarantine mark from the installed app, after the app is in place", (t) => {
  const box = sandbox(t);
  box.install("0.1.0");
  box.release("0.2.0");
  assert.equal(box.run().status, 0);
  assert.deepEqual(box.called("xattr"), [`xattr -dr com.apple.quarantine ${box.installedApp()}`]);
  const calls = box.calls();
  const lastMove = calls.findLastIndex((line) => line.startsWith("mv "));
  assert.ok(calls.findIndex((line) => line.startsWith("xattr ")) > lastMove, "xattr runs after the app is moved into place");
});

test("TB-093 AC44: an app with no quarantine mark is fine; any other xattr failure is not", (t) => {
  const none = sandbox(t);
  none.release("0.2.0");
  const result = none.run({ XATTR_MODE: "noattr" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.last, `Test Bench 0.2.0 installed in ${none.installedApp()}`);
  const broken = sandbox(t);
  broken.release("0.2.0");
  const failed = broken.run({ XATTR_MODE: "fail" });
  assert.notEqual(failed.status, 0);
  assert.ok(!failed.stdout.includes("installed in"));
});

test("TB-093 AC45: only the allowed tools run, every download is checked before the image is mounted, nothing from the image runs", (t) => {
  const box = sandbox(t);
  box.install("0.1.0");
  box.release("0.2.0");
  const result = box.run();
  assert.equal(result.status, 0, result.stderr);
  const calls = box.calls();
  for (const line of calls) assert.ok(ALLOWED.includes(line.split(" ")[0]), `tool not on the allowed list: ${line}`);
  const index = (prefix) => calls.findIndex((line) => line.startsWith(prefix));
  const shasum = index("shasum ");
  const attach = index("hdiutil attach ");
  assert.ok(shasum >= 0 && attach > shasum, "shasum runs before hdiutil attach");
  const lastCurl = calls.findLastIndex((line) => line.startsWith("curl "));
  assert.ok(lastCurl < shasum, "every download is finished and checked before the mount");
  assert.ok(index("ditto ") > attach);
  const mount = calls.filter((line) => /\/mnt(\s|\/|$)/.test(line));
  for (const line of mount) {
    assert.ok(line.startsWith("hdiutil attach ") || line.startsWith("hdiutil detach ") || line.startsWith("ditto "), `a call that names the mount: ${line}`);
    if (line.startsWith("ditto ")) assert.match(line, /^ditto \S+\/mnt\/Test Bench\.app \S+\/Test Bench\.app$/, "ditto reads the app from the mount and writes outside it");
  }
  assert.equal(calls.filter((line) => line.startsWith("shasum ")).length, 1);
  assert.match(calls[shasum], /^shasum -a 256 \S+\.dmg$/);
  assert.ok(!calls.some((line) => /\.test-bench-install\.\S*\/Test Bench\.app\/Contents/.test(line) && !/^(defaults read|codesign --verify --deep --strict)/.test(line)), "the staged app is only read and verified");
});

test("TB-093 AC45: the script text calls no tool by path, names no PlistBuddy and never touches ~/Library", () => {
  const body = scriptText().split("\n").slice(1).join("\n");
  assert.ok(!/PlistBuddy/.test(body), "no PlistBuddy");
  assert.ok(!/Library/.test(body), "no ~/Library");
  assert.ok(!/(^|[\s;&|(`"'=])\/(usr\/)?(s?bin|libexec)\//m.test(body), "tools are called by bare name");
});

test("TB-093 AC46: the script cut at any line runs no install step; the body is one function called on the last line", (t) => {
  const text = scriptText();
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  assert.equal(lines.at(-1), 'main "$@"', "the last line is exactly main \"$@\"");
  assert.ok(lines.length > 20, "the script has a body");
  // Heredoc bodies may start in column 0; they are data, not statements.
  let endOfHeredoc = null;
  const top = lines.slice(1).filter((line) => {
    if (endOfHeredoc !== null) {
      if (line === endOfHeredoc) endOfHeredoc = null;
      return false;
    }
    endOfHeredoc = line.match(/<<-?\s*['"]?(\w+)['"]?/)?.[1] ?? null;
    return /^\S/.test(line) && !line.startsWith("#");
  });
  assert.deepEqual(top, ["set -euo pipefail", "main() {", "}", 'main "$@"'], "every other statement is inside main()");
  const box = sandbox(t);
  box.release("0.2.0");
  for (let k = 1; k < lines.length; k += 1) {
    const result = box.run({}, `${lines.slice(0, k).join("\n")}\n`);
    assert.equal(readFileSync(box.log, "utf8"), "", `the first ${k} lines of ${lines.length} ran a tool: ${result.stdout}${result.stderr}`);
    assert.equal(existsSync(box.installedApp()), false, `the first ${k} lines installed an app`);
    assert.deepEqual(box.leftovers(), [], `the first ${k} lines left a folder`);
  }
});

test("TB-093 AC35-46: the script is bash 3.2 code, starts with set -euo pipefail and holds no bash 4 construct", () => {
  const text = scriptText();
  const lines = text.split("\n");
  assert.equal(lines[0], "#!/bin/bash");
  assert.equal(lines.find((line, i) => i > 0 && line.trim() !== "" && !line.startsWith("#")), "set -euo pipefail", "the first statement");
  const code = lines.filter((line) => !line.trim().startsWith("#")).join("\n");
  const banned = [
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
  for (const [pattern, name] of banned) assert.ok(!pattern.test(code), `the script must not use ${name}`);
  assert.ok(!/\bsudo\b/.test(text), "no sudo");
});
