import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

// TB-006: deploy/deploy.sh runs with `az`, `docker` and `sleep` stubbed on PATH and TB_ROOT in a temp
// directory; scripts/check-deploy-output.sh runs against fixture logs; the shell lines of build-image and
// .deploy are cut out of .gitlab-ci.yml and run the same way (ci-config.test.mjs only reads the YAML).
// Needs `sh`: skipped without it unless CI is set, so the Linux runner always runs these.
const sh = spawnSync("sh", ["-c", "exit 0"]).status === 0;
const skip = !sh && !process.env.CI ? "sh is not on PATH" : false;
// Forward slashes: Git Bash on Windows accepts them, and they survive `sh -c` quoting.
const posix = (p) => p.replaceAll("\\", "/");
const deploySh = posix(fileURLToPath(new URL("../deploy/deploy.sh", import.meta.url)));
const checkSh = posix(fileURLToPath(new URL("./check-deploy-output.sh", import.meta.url)));
const quote = (v) => `'${v.replaceAll("'", `'\\''`)}'`;
// Git Bash on Windows needs SystemRoot to start.
const systemRoot = process.env.SystemRoot && { SystemRoot: process.env.SystemRoot };

const work = mkdtempSync(join(tmpdir(), "tb-deploy-"));
after(() => rmSync(work, { recursive: true, force: true }));
let seq = 0;
const fresh = () => {
  const dir = join(work, String(seq++));
  mkdirSync(dir);
  return dir;
};

const bin = join(work, "bin");
mkdirSync(bin);
const stub = (name, body) => {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
};
stub("az", 'echo "az $*" >>"$STUB_LOG"');
stub("sleep", "exit 0"); // the health loop waits 5 s per round
stub(
  "docker",
  `echo "docker $*" >>"$STUB_LOG"
case "$1" in
  create) echo cid-stub ;;
  cp) for last; do :; done; mkdir -p "$last"; : >"$last/deploy.sh"; : >"$last/compose.yaml" ;;
  inspect)
    for last; do :; done
    case "$last" in
      runner-stub) echo "$STUB_RUNNER_HEALTH" ;;
      pdf-stub)
        n=$(cat "$STUB_PDF_COUNT" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" >"$STUB_PDF_COUNT"
        if [ "$n" -le "\${STUB_PDF_STARTING:-0}" ]; then echo starting; else echo "$STUB_PDF_HEALTH"; fi ;;
      *) echo "$STUB_HEALTH" ;;
    esac ;;
  compose)
    service=app
    for a in "$@"; do [ "$a" = runner ] && service=runner; [ "$a" = pdf ] && service=pdf; done
    for a in "$@"; do
      case "$a" in
        ps) if [ "$service" != pdf ] || [ -z "$STUB_PDF_MISSING" ]; then echo "$service-stub"; fi ;;
        logs)
          if [ "$service" = pdf ]; then echo "pdf log: DEPLOY OK $STUB_REF"; echo "pdf log: chromium failed"
          else echo "app log: DEPLOY OK $STUB_REF"; echo "app log: crashed"; fi ;;
      esac
    done ;;
esac
exit 0`,
);

const acr = "acr.example.io";
const hex = "0123456789abcdef".repeat(4);
const digestRef = `${acr}/test-bench@sha256:${hex}`;
const tagRef = `${acr}/test-bench:3f2a9c1`;

// `ref` is set by literal assignment inside the script: a newline in an argument would be lost when
// Windows starts Git Bash. undefined passes no argument.
const deploy = (ref, health = "healthy", runnerHealth = "healthy", { pdf = "healthy", pdfStarting = 0, pdfMissing = false } = {}) => {
  const dir = fresh();
  const root = join(dir, "root");
  mkdirSync(root);
  const log = join(dir, "stub.log");
  writeFileSync(log, "");
  const env = {
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    TB_ROOT: posix(root),
    STUB_LOG: posix(log),
    STUB_HEALTH: health,
    STUB_RUNNER_HEALTH: runnerHealth,
    STUB_PDF_HEALTH: pdf,
    STUB_PDF_STARTING: String(pdfStarting),
    STUB_PDF_COUNT: posix(join(dir, "pdf.count")),
    STUB_PDF_MISSING: pdfMissing ? "1" : "",
    STUB_REF: ref ?? "",
    ...systemRoot,
  };
  const script = ref === undefined ? `exec sh ${deploySh}` : `REF=${quote(ref)}\nexec sh ${deploySh} "$REF"`;
  const r = spawnSync("sh", ["-c", script], { encoding: "utf8", env });
  return { ...r, root, calls: readFileSync(log, "utf8").split("\n").filter(Boolean) };
};
const lastLine = (out) => out.split("\n").filter(Boolean).at(-1);

for (const [name, ref] of [["AC9: digest reference", digestRef], ["AC10: tag reference", tagRef]]) {
  test(`${name}: pulls exactly it, records it in release/image.env, last stdout line is DEPLOY OK <ref>`, { skip }, () => {
    const r = deploy(ref);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(lastLine(r.stdout), `DEPLOY OK ${ref}`);
    assert.deepEqual(r.calls.filter((c) => c.startsWith("docker pull")), [`docker pull ${ref}`]);
    assert.equal(readFileSync(join(r.root, "release", "image.env"), "utf8"), `TB_IMAGE=${ref}\n`);
  });
}

test("AC10: a host with a port and a 128-character tag are accepted", { skip }, () => {
  for (const ref of [`localhost:5000/test-bench:v1.2.3-rc.1`, `${acr}/test-bench:_${"a".repeat(127)}`]) {
    const r = deploy(ref);
    assert.equal(r.status, 0, `${ref}: ${r.stderr}`);
    assert.equal(lastLine(r.stdout), `DEPLOY OK ${ref}`);
  }
});

const marker = join(work, "injected").replaceAll("\\", "/");
const invalid = {
  "no argument": undefined,
  empty: "",
  "trailing newline": `${digestRef}\n`,
  "newline then command": `${tagRef}\ntouch ${marker}`,
  "newline then valid ref": `x\n${digestRef}`,
  space: `${acr}/test-bench:v1 --privileged`,
  "leading space": ` ${digestRef}`,
  "command substitution": `${acr}/test-bench:$(touch ${marker})`,
  "backticks": `${acr}/test-bench:\`touch ${marker}\``,
  semicolon: `${tagRef};touch ${marker}`,
  quote: `${acr}/test-bench:v1'`,
  "double quote": `${acr}/test-bench:v1"`,
  "other repository": `${acr}/other@sha256:${hex}`,
  "nested repository": `${acr}/test-bench/extra:v1`,
  "no host": `test-bench:v1`,
  "host starts with a dash": `-x/test-bench@sha256:${hex}`,
  "host starts with a dot": `.x/test-bench:v1`,
  "scheme": `https://${acr}/test-bench:v1`,
  "bare repository": `${acr}/test-bench`,
  "empty tag": `${acr}/test-bench:`,
  "tag starts with a dot": `${acr}/test-bench:.v1`,
  "tag starts with a dash": `${acr}/test-bench:-v1`,
  "tag of 129 characters": `${acr}/test-bench:${"a".repeat(129)}`,
  "uppercase hex digest": `${acr}/test-bench@sha256:${hex.toUpperCase()}`,
  "63 hex digest": `${acr}/test-bench@sha256:${hex.slice(1)}`,
  "65 hex digest": `${acr}/test-bench@sha256:${hex}0`,
  "other algorithm": `${acr}/test-bench@sha512:${hex}`,
  "tag and digest": `${acr}/test-bench:v1@sha256:${hex}`,
};

for (const [name, ref] of Object.entries(invalid)) {
  test(`AC11: ${name} is refused with exit 2 before any az or docker call`, { skip }, () => {
    const r = deploy(ref);
    if (ref === undefined) {
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /^DEPLOY FAILED: /m);
    } else {
      assert.equal(r.status, 2, `exit ${r.status}: ${r.stderr}`);
      assert.match(r.stderr, /^DEPLOY FAILED: invalid image reference$/m);
    }
    assert.deepEqual(r.calls, [], "az or docker was called");
    assert.doesNotMatch(r.stdout, /DEPLOY OK/);
    assert.ok(!existsSync(marker), "the reference was executed");
    assert.ok(!existsSync(join(r.root, "release")), "nothing was deployed");
  });
}

for (const health of ["unhealthy", "starting"]) {
  test(`AC12: an app that is ${health} fails with exit 1 and no DEPLOY OK on stdout`, { skip }, () => {
    const r = deploy(digestRef, health);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, health === "unhealthy" ? /^DEPLOY FAILED: app is unhealthy$/m : /^DEPLOY FAILED: /m);
    assert.doesNotMatch(r.stdout, /DEPLOY OK/);
  });
}

// TB-008: the stack is not deployed until the runner service, which starts every run, is healthy too.
test("TB-008: a healthy app and a healthy runner end with DEPLOY OK <ref>, and the runner's health was asked for", { skip }, () => {
  const r = deploy(digestRef, "healthy", "healthy");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lastLine(r.stdout), `DEPLOY OK ${digestRef}`);
  assert.ok(r.calls.some((c) => c.endsWith(" ps -q runner")), "the runner container was looked up: " + r.calls.join(" | "));
  assert.ok(r.calls.some((c) => c.startsWith("docker inspect") && c.endsWith("runner-stub")), "the runner's health was inspected");
});

for (const runnerHealth of ["unhealthy", "starting"]) {
  test(`TB-008: a healthy app with a runner that is ${runnerHealth} fails with exit 1, a DEPLOY FAILED line naming the runner, and no DEPLOY OK`, { skip }, () => {
    const r = deploy(digestRef, "healthy", runnerHealth);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /^DEPLOY FAILED: .*runner/m);
    assert.doesNotMatch(r.stdout, /DEPLOY OK/);
  });
}

// TB-026: the stack is not deployed until the pdf service, whose chromium self-check delays its first
// healthcheck, is healthy too. Order: app, runner, pdf.
const pdfInspections = (r) => r.calls.filter((c) => c.startsWith("docker inspect") && c.endsWith("pdf-stub")).length;

test("TB-026 AC1, AC2, AC3: app, runner and pdf healthy end with exit 0 and DEPLOY OK <ref> last, pdf looked up and inspected", { skip }, () => {
  const r = deploy(digestRef);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lastLine(r.stdout), `DEPLOY OK ${digestRef}`);
  assert.ok(r.calls.some((c) => c.endsWith(" ps -q pdf")), "the pdf container was looked up: " + r.calls.join(" | "));
  assert.ok(pdfInspections(r) >= 1, "the pdf health was inspected");
});

test("TB-026 AC4, AC5, AC6, AC7: an unhealthy pdf fails with exit 1, names pdf, has no DEPLOY OK, and its log tail is on stderr only", { skip }, () => {
  const r = deploy(digestRef, "healthy", "healthy", { pdf: "unhealthy" });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /^DEPLOY FAILED: pdf is unhealthy$/m);
  assert.doesNotMatch(r.stdout, /DEPLOY OK/);
  assert.ok(r.calls.some((c) => c.includes("logs --tail 50 pdf")), "the pdf log was read: " + r.calls.join(" | "));
  assert.ok(r.stderr.includes("pdf log: chromium failed"), "the log text is on stderr");
  assert.ok(!r.stdout.includes("pdf log:"), r.stdout);
});

test("TB-026 AC8: a pdf that stays starting for 40 rounds fails with exit 1 and DEPLOY FAILED: pdf is starting", { skip }, () => {
  const r = deploy(digestRef, "healthy", "healthy", { pdf: "starting" });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /^DEPLOY FAILED: pdf is starting$/m);
  assert.doesNotMatch(r.stdout, /DEPLOY OK/);
  assert.equal(pdfInspections(r), 40);
});

test("TB-026 AC9: a pdf that is starting for 3 inspections and then healthy passes after 4 inspections", { skip }, () => {
  const r = deploy(digestRef, "healthy", "healthy", { pdfStarting: 3 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lastLine(r.stdout), `DEPLOY OK ${digestRef}`);
  assert.equal(pdfInspections(r), 4);
});

test("TB-026 AC10: a missing pdf container fails with exit 1 and DEPLOY FAILED: pdf is missing", { skip }, () => {
  const r = deploy(digestRef, "healthy", "healthy", { pdfMissing: true });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /^DEPLOY FAILED: pdf is missing$/m);
  assert.doesNotMatch(r.stdout, /DEPLOY OK/);
});

test("TB-026 AC11: with runner and pdf both unhealthy the runner is named and pdf is never looked at", { skip }, () => {
  const r = deploy(digestRef, "healthy", "unhealthy", { pdf: "unhealthy" });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /^DEPLOY FAILED: runner is unhealthy$/m);
  assert.doesNotMatch(r.stderr, /DEPLOY FAILED: pdf/);
  assert.equal(pdfInspections(r), 0);
  assert.ok(!r.calls.some((c) => c.endsWith(" ps -q pdf")), "pdf was looked up after the runner failed");
});

test("AC13: DEPLOY OK <ref> inside the app log of a failed deploy appears on stderr only", { skip }, () => {
  const r = deploy(digestRef, "unhealthy");
  assert.equal(r.status, 1);
  assert.ok(r.calls.some((c) => c.includes("logs")), "the app log was read");
  assert.ok(r.stderr.includes(`app log: DEPLOY OK ${digestRef}`), "the log text is on stderr");
  assert.ok(!r.stdout.includes("DEPLOY OK"), r.stdout);
});

// scripts/check-deploy-output.sh <log> <ref>: `az vm run-command` output is "[stdout]" then the script's
// stdout, "[stderr]" then its stderr. Only the last non-empty line of the first stdout section counts.
const check = (content, ref = digestRef, { file = true } = {}) => {
  const dir = fresh();
  const log = join(dir, "deploy.log");
  if (file) writeFileSync(log, content);
  // Quoted inside `sh -c`: Git Bash expands * and [a] in arguments it is started with.
  const env = { PATH: process.env.PATH, ...systemRoot };
  return spawnSync("sh", ["-c", `exec sh ${checkSh} ${quote(posix(log))} ${quote(ref)}`], { encoding: "utf8", env });
};
const ok = `DEPLOY OK ${digestRef}`;
const header = "Enable succeeded: \n";

const passes = {
  "AC15: the success line is the last line of the stdout section": `${header}[stdout]\npulling\n${ok}\n[stderr]\n`,
  "AC15: no [stderr] marker, success line last in the file": `${header}[stdout]\n${ok}\n`,
  "AC15: no newline after the last line": `${header}[stdout]\n${ok}`,
  "AC15: empty lines after the success line": `${header}[stdout]\n${ok}\n\n\n[stderr]\n`,
  "AC15: stderr noise after the section": `${header}[stdout]\n${ok}\n[stderr]\nwarning: x\nDEPLOY FAILED: no\n`,
  "AC15: an earlier DEPLOY OK for another image, the right one last": `${header}[stdout]\nDEPLOY OK ${acr}/test-bench@sha256:${"f".repeat(64)}\n${ok}\n[stderr]\n`,
};
for (const [name, content] of Object.entries(passes)) {
  test(name, { skip }, () => {
    const r = check(content);
    assert.equal(r.status, 0, r.stderr);
  });
}

const fails = {
  "AC16: prefix before the success line": `[stdout]\nlog: ${ok}\n[stderr]\n`,
  "AC16: text after the success line on its line": `[stdout]\n${ok} done\n[stderr]\n`,
  "AC16: trailing space": `[stdout]\n${ok} \n[stderr]\n`,
  "AC16: leading space": `[stdout]\n ${ok}\n[stderr]\n`,
  "AC16: lower case": `[stdout]\ndeploy ok ${digestRef}\n`,
  "AC16: the ref is only the start of the logged ref": `[stdout]\n${ok}0\n`,
  "AC17: success line for a different image": `[stdout]\nDEPLOY OK ${acr}/test-bench@sha256:${"f".repeat(64)}\n[stderr]\n`,
  "AC17: success line only in the stderr section": `${header}[stdout]\nfine\n[stderr]\n${ok}\n`,
  "AC17: the stderr section holds [stdout] then the success line": `${header}[stdout]\nfine\n[stderr]\nnoise\n[stdout]\n${ok}\n`,
  "AC17: a second [stderr] and [stdout] pair": `[stdout]\nfine\n[stderr]\n[stdout]\n[stderr]\n[stdout]\n${ok}\n`,
  "AC17: success line not last in the section": `[stdout]\n${ok}\nand then more\n[stderr]\n`,
  "AC17: no [stdout] marker": `${ok}\n`,
  "AC17: marker is not the whole line": `[stdout] x\n${ok}\n`,
  "AC17: marker with leading space": ` [stdout]\n${ok}\n`,
  "AC17: only the [stdout] marker": `[stdout]\n`,
  "AC17: empty stdout section": `${header}[stdout]\n[stderr]\n${ok}\n`,
  "AC17: a failed deploy": `[stdout]\n[stderr]\napp log: ${ok}\nDEPLOY FAILED: app is unhealthy\n`,
  "AC17: CRLF line ends": `[stdout]\r\n${ok}\r\n[stderr]\r\n`,
  "AC17: CRLF on the success line only": `[stdout]\n${ok}\r\n[stderr]\n`,
  "AC17: empty file": "",
  "AC17: only newlines": "\n\n",
};
for (const [name, content] of Object.entries(fails)) {
  test(`${name} fails the check`, { skip }, () => {
    const r = check(content);
    assert.equal(r.status, 1, `exit ${r.status}`);
    assert.match(r.stderr, /^DEPLOY CHECK FAILED: \S/m);
  });
}

test("AC17: a missing log file fails the check", { skip }, () => {
  const r = check("", digestRef, { file: false });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^DEPLOY CHECK FAILED: \S/m);
});

test("AC16: the requested ref is compared literally, not as a pattern", { skip }, () => {
  const dotted = `${acr}/test-bench@sha256:${hex}`;
  const near = `acrXexample.io/test-bench@sha256:${hex}`; // "." must not match any character
  assert.equal(check(`[stdout]\nDEPLOY OK ${near}\n`, dotted).status, 1);
  assert.equal(check(`[stdout]\nDEPLOY OK anything\n`, "*").status, 1);
  assert.equal(check(`[stdout]\nDEPLOY OK a\n`, "[a]").status, 1);
  assert.equal(check(`[stdout]\nDEPLOY OK *\n`, "*").status, 0);
  assert.equal(check(`[stdout]\nDEPLOY OK ${tagRef}\n`, tagRef).status, 0, "a tag reference works the same");
});

// The shell lines of .gitlab-ci.yml, taken as written: a plain `- ` entry of one line, and a function
// of a literal block (dedented). They run in `sh` with the CI variables set by literal assignment.
const ci = readFileSync(fileURLToPath(new URL("../.gitlab-ci.yml", import.meta.url)), "utf8");
const ciLine = (what, pick) => {
  const line = ci.split("\n").find((l) => l.startsWith("    - ") && pick(l));
  assert.ok(line, `no ${what} line in .gitlab-ci.yml`);
  return line.slice(6);
};
const gateLine = () => ciLine("DEPLOY_IMAGE refusal", (l) => l.includes("DEPLOY_IMAGE") && /exit 1/.test(l) && !l.includes("DEPLOYED_IMAGE"));
const rerunLine = () => ciLine("production rerun guard", (l) => l.includes("DEPLOYED_IMAGE") && /exit 1/.test(l));
// The text of the literal block (`- |`) entry that holds `needle`.
const blockWith = (needle) => {
  const lines = ci.split("\n");
  const at = lines.findIndex((l) => l.includes(needle));
  assert.ok(at >= 0, `no ${needle} in .gitlab-ci.yml`);
  let start = at;
  while (!/^    - \|\s*$/.test(lines[start])) assert.ok(--start >= 0, `${needle} is not in a literal block`);
  let end = at;
  while (/^( {6}|\s*$)/.test(lines[end + 1])) end++;
  return lines.slice(start + 1, end + 1).map((l) => l.slice(6)).join("\n");
};
// `vars` values are set by literal assignment (keeps a trailing newline); undefined leaves the variable unset.
const runSh = (script, vars, { env = {}, cwd } = {}) => {
  const setup = Object.entries(vars).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${quote(v)}; export ${k}`);
  return spawnSync("sh", ["-c", `${setup.join("\n")}\n${script}`], { encoding: "utf8", cwd, env: { PATH: process.env.PATH, ...systemRoot, ...env } });
};

const registry = acr;
const good = digestRef;

test("TB-006 AC6: the DEPLOY_IMAGE refusal is one line that names the variable and exits 1", { skip }, () => {
  const gate = gateLine();
  const touched = join(work, "injected-gate").replaceAll("\\", "/");
  const bad = {
    unset: undefined,
    empty: "",
    "tag form": `${registry}/test-bench:abc1234`,
    "trailing newline": `${good}\n`,
    "newline inside": `${good}\nrm -rf x`,
    "; rm": `${good}; rm -rf /`,
    "$( )": `${registry}/test-bench@sha256:$(echo ${hex})`,
    "uppercase hex": `${registry}/test-bench@sha256:${hex.toUpperCase()}`,
    "63 hex": `${registry}/test-bench@sha256:${hex.slice(1)}`,
    "65 hex": `${registry}/test-bench@sha256:${hex}0`,
    "other repo": `${registry}/other@sha256:${hex}`,
    "other registry": `evil.example.io/test-bench@sha256:${hex}`,
    "registry dot is literal": `acrXexample.io/test-bench@sha256:${hex}`,
    "leading space": ` ${good}`,
    "no digest": `${registry}/test-bench`,
    "single quote after the digest": `${good}'`,
    "single quote then command": `${good}'; touch ${touched}; '`,
  };
  for (const [name, value] of Object.entries(bad)) {
    const r = runSh(gate, { ACR_LOGIN_SERVER: registry, DEPLOY_IMAGE: value });
    assert.equal(r.status, 1, `${name}: exit ${r.status} ${r.stderr}`);
    assert.match(r.stderr, /DEPLOY_IMAGE/, `${name}: message names the variable`);
  }
  assert.ok(!existsSync(touched), "a value was executed");
  const ok = runSh(gate, { ACR_LOGIN_SERVER: registry, DEPLOY_IMAGE: good });
  assert.equal(ok.status, 0, ok.stderr);
});

test("TB-006 AC6: an ACR_LOGIN_SERVER that starts with a dash is refused", { skip }, () => {
  const r = runSh(gateLine(), { ACR_LOGIN_SERVER: "-x", DEPLOY_IMAGE: `-x/test-bench@sha256:${hex}` });
  assert.equal(r.status, 1, `exit ${r.status} ${r.stderr}`);
  assert.match(r.stderr, /DEPLOY_IMAGE/);
});

test("TB-006 G1: production refuses unless staging deployed this DEPLOY_IMAGE, other environments do not", { skip }, () => {
  const rerun = rerunLine();
  const other = `${registry}/test-bench@sha256:${"f".repeat(64)}`;
  const run = (env, deployed) => runSh(rerun, { CI_ENVIRONMENT_NAME: env, DEPLOY_IMAGE: good, DEPLOYED_IMAGE: deployed });
  for (const [name, deployed] of [["unset", undefined], ["empty", ""], ["different digest", other], ["prefix only", good.slice(0, -1)]]) {
    const r = run("production", deployed);
    assert.equal(r.status, 1, `production, DEPLOYED_IMAGE ${name}: exit ${r.status}`);
    assert.match(r.stderr, /deploy-staging/, `${name}: the message tells to rerun deploy-staging`);
  }
  assert.equal(run("production", good).status, 0, "production, same image");
  for (const env of ["staging", "dev"]) {
    for (const deployed of [undefined, other, good]) assert.equal(run(env, deployed).status, 0, `${env}: ${deployed}`);
  }
});

// write_image_env runs with a `docker` stub: it logs every call and answers `buildx imagetools` with
// $STUB_OUT (the registry by tag); every other docker call fails. `pushed` is what the push step captures.
test("TB-006 AC1: write_image_env takes the digest the push printed, imagetools only on the reuse path", { skip }, () => {
  const entry = blockWith("write_image_env() {");
  const dir = fresh();
  const stubBin = join(dir, "bin");
  mkdirSync(stubBin);
  const log = join(dir, "docker.log");
  writeFileSync(log, "");
  writeFileSync(join(stubBin, "docker"), `#!/bin/sh
echo "docker $*" >>"$STUB_LOG"
[ "$1" = buildx ] || exit 99
[ -z "$STUB_FAIL" ] || exit 1
printf "%s" "$STUB_OUT"
`);
  chmodSync(join(stubBin, "docker"), 0o755);
  const env = { PATH: `${posix(stubBin)}${delimiter}${process.env.PATH}`, STUB_LOG: posix(log) };
  const sha = "3f2a9c1";
  const run = ({ pushed, registry: out = "", fail = "", ciPushed }) => {
    writeFileSync(log, "");
    const cwd = fresh();
    // `pushed=` is assigned after the entry's own `unset pushed`, as the push step does; ciPushed is a CI/CD variable.
    const assign = pushed === undefined ? "" : `\npushed=${quote(pushed)}`;
    const vars = { IMAGE: `${acr}/test-bench`, CI_COMMIT_SHORT_SHA: sha, STUB_OUT: out, STUB_FAIL: fail, pushed: ciPushed };
    const r = runSh(`${entry}${assign}\nwrite_image_env\necho "rc=$?"`, vars, { env, cwd });
    const file = join(cwd, "build.env");
    return {
      rc: r.stdout.match(/rc=(\d+)/)?.[1],
      env: existsSync(file) ? readFileSync(file, "utf8") : null,
      calls: readFileSync(log, "utf8").split("\n").filter(Boolean),
      stderr: r.stderr,
    };
  };
  const other = "fedcba9876543210".repeat(4);
  const pushOut = (line) => `The push refers to repository [${acr}/test-bench]\n5f70bf18a086: Pushed\n${line}`;
  const line = `${sha}: digest: sha256:${hex} size: 2412`;

  // fresh push: the digest of the push, even when the registry answers another one for the tag
  const fresh1 = run({ pushed: pushOut(line), registry: `sha256:${other}` });
  assert.equal(fresh1.rc, "0", fresh1.stderr);
  assert.equal(fresh1.env, `DEPLOY_IMAGE=${acr}/test-bench@sha256:${hex}\n`);
  assert.deepEqual(fresh1.calls, [], "the fresh path asked the registry");
  const both = run({ pushed: pushOut(`${acr}-cache: x\ncache: digest: sha256:${other} size: 1\n${line}`), registry: `sha256:${other}` });
  assert.equal(both.env, `DEPLOY_IMAGE=${acr}/test-bench@sha256:${hex}\n`, "only the line of this commit's tag counts");

  // reuse path: nothing pushed, the registry by tag; a CI/CD variable named pushed does not switch the path
  for (const ciPushed of [undefined, pushOut(line)]) {
    const reuse = run({ registry: `sha256:${other}`, ciPushed });
    assert.equal(reuse.rc, "0", reuse.stderr);
    assert.equal(reuse.env, `DEPLOY_IMAGE=${acr}/test-bench@sha256:${other}\n`, `ciPushed ${ciPushed === undefined ? "unset" : "set"}`);
    assert.equal(reuse.calls.length, 1);
    assert.match(reuse.calls[0], new RegExp(`^docker buildx imagetools inspect ${acr}/test-bench:${sha} `));
  }

  // refused, build.env stays unwritten; the registry holds a good digest, so no fallback may take it
  const refused = {
    "fresh: empty push output": { pushed: "", registry: `sha256:${other}` },
    "fresh: no digest line": { pushed: pushOut(`${sha}: Pushed`), registry: `sha256:${other}` },
    "fresh: digest line of another tag only": { pushed: pushOut(`cache: digest: sha256:${hex} size: 1`), registry: `sha256:${other}` },
    "fresh: line has a prefix": { pushed: pushOut(`x${line}`), registry: `sha256:${other}` },
    "fresh: line has a suffix": { pushed: pushOut(`${line} more`), registry: `sha256:${other}` },
    "fresh: no size": { pushed: pushOut(`${sha}: digest: sha256:${hex}`), registry: `sha256:${other}` },
    "fresh: two lines for the tag": { pushed: pushOut(`${line}\n${sha}: digest: sha256:${other} size: 2412`), registry: `sha256:${other}` },
    "fresh: uppercase hex": { pushed: pushOut(`${sha}: digest: sha256:${hex.toUpperCase()} size: 1`) },
    "fresh: 63 hex": { pushed: pushOut(`${sha}: digest: sha256:${hex.slice(1)} size: 1`) },
    "fresh: 65 hex": { pushed: pushOut(`${sha}: digest: sha256:${hex}0 size: 1`) },
    "fresh: other algorithm": { pushed: pushOut(`${sha}: digest: sha512:${hex} size: 1`) },
    "reuse: empty answer": { registry: "" },
    "reuse: registry error": { fail: "1" },
    "reuse: uppercase hex": { registry: `sha256:${hex.toUpperCase()}` },
    "reuse: 63 hex": { registry: `sha256:${hex.slice(1)}` },
    "reuse: 65 hex": { registry: `sha256:${hex}0` },
    "reuse: no algorithm": { registry: hex },
    "reuse: other algorithm": { registry: `sha512:${hex}` },
    "reuse: a tag, not a digest": { registry: "latest" },
    "reuse: digest and more text": { registry: `sha256:${hex} extra` },
    "reuse: two lines": { registry: `sha256:${hex}\nsha256:${hex}` },
  };
  for (const [name, input] of Object.entries(refused)) {
    const r = run(input);
    assert.notEqual(r.rc, "0", `${name}: write_image_env returned 0`);
    assert.equal(r.env, null, `${name}: build.env was written`);
    assert.match(r.stderr, /^build-image: no registry digest for /m, name);
  }
});
