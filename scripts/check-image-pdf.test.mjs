import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as script from "./check-image-pdf.mjs";

// Static checks for TB-004 (ADR 0002): no Docker. The image-level runs are done by scripts/check-image-pdf.mjs.
const path = (rel) => fileURLToPath(new URL(`../${rel}`, import.meta.url));
const PROFILE = "deploy/pdf-seccomp.json";
const NEWUSER = 268435456; // CLONE_NEWUSER, 0x10000000

// shortcut: reads only the block and flow styles this compose file uses, switch to a YAML parser if it grows
const withoutComments = (text) => text.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
const compose = withoutComments(readFileSync(path("deploy/compose.yaml"), "utf8"));
const service = (name) => compose.split(new RegExp(`^  ${name}:\\n`, "m"))[1]?.split(/^(?:  )?\S/m)[0] ?? "";
const appBlock = service("app");
const pdfBlock = service("pdf");
/** The text under a service key (one scalar, a flow list or a block list), or undefined when the key is absent. */
const keyOf = (block, key) => block.split(new RegExp(`^    ${key}:`, "m"))[1]?.split(/^    \S/m)[0];
/** Items of a flow or block list, quotes removed. */
const listOf = (text) =>
  (text ?? "")
    .trim()
    .replace(/^\[|\]$/g, "")
    .split(/\n\s*-\s+|,/)
    .map((s) => s.replace(/^\s*-\s+/, "").trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
const scalar = (text) => text?.trim().replace(/^["']|["']$/g, "");

let parsed; // one parse, so a rule found under two names is the same object
const profile = () => (parsed ??= JSON.parse(readFileSync(path(PROFILE), "utf8")));
const rulesFor = (name) => profile().syscalls.filter((r) => r.names.includes(name));
const needsAdmin = (rule) => (rule.includes?.caps ?? []).includes("CAP_SYS_ADMIN");
const describe = (rule) => JSON.stringify({ names: rule.names, action: rule.action, args: rule.args, includes: rule.includes });

test("AC4: compose pdf service refers to release/pdf-seccomp.json and is closed in", () => {
  assert.ok(pdfBlock, "compose has no pdf service");
  const options = listOf(keyOf(pdfBlock, "security_opt"));
  assert.ok(options.some((o) => /^seccomp=\S*release\/pdf-seccomp\.json$/.test(o)), `security_opt: ${options}`);
  assert.ok(options.includes("no-new-privileges:true"), `security_opt: ${options}`);
  assert.ok(!options.some((o) => /unconfined/.test(o)), "no unconfined seccomp or AppArmor");
  assert.equal(scalar(keyOf(pdfBlock, "network_mode")), "none");
  assert.equal(scalar(keyOf(pdfBlock, "read_only")), "true");
  assert.deepEqual(listOf(keyOf(pdfBlock, "cap_drop")), ["ALL"]);
  assert.deepEqual(listOf(keyOf(pdfBlock, "cap_add")), ["SYS_CHROOT"], "pdf adds exactly SYS_CHROOT (chromium's sandbox chroots) and nothing else");
  assert.ok(!keyOf(pdfBlock, "privileged"));
});

test("AC4: the pdf service holds the socket volume only: no data, no secrets, no ports", () => {
  assert.deepEqual(listOf(keyOf(pdfBlock, "volumes")), ["pdf-socket:/run/pdf"]);
  assert.equal(keyOf(pdfBlock, "secrets"), undefined, "no secrets");
  assert.equal(keyOf(pdfBlock, "ports"), undefined, "no ports");
  assert.equal(keyOf(pdfBlock, "expose"), undefined, "no network, so nothing to expose");
  assert.match(compose, /^volumes:\n(?:  .*\n)*?  pdf-socket:/m, "pdf-socket is a named volume");
});

test("AC4: the app service runs under Docker's default seccomp profile and adds no capability", () => {
  assert.ok(appBlock, "compose has no app service");
  assert.equal(keyOf(appBlock, "security_opt"), undefined, "app has no security_opt");
  assert.doesNotMatch(appBlock, /seccomp|unconfined/);
  assert.equal(keyOf(appBlock, "cap_add"), undefined, "app adds no capability");
  assert.equal(keyOf(appBlock, "privileged"), undefined);
  assert.ok(listOf(keyOf(appBlock, "volumes")).some((v) => v === "pdf-socket:/run/pdf:ro"), "app shares the socket volume read-only");
});

const SOCKET = "/run/pdf/print.sock";
const mounts = (block) => listOf(keyOf(block, "volumes")).filter((v) => v.startsWith("pdf-socket:"));

test("TB-004 review: app mounts the socket volume read-only (run code must not replace print.sock), pdf read-write", () => {
  assert.deepEqual(mounts(appBlock), ["pdf-socket:/run/pdf:ro"], "compose app");
  assert.deepEqual(mounts(pdfBlock), ["pdf-socket:/run/pdf"], "compose pdf");
  const local = withoutComments(readFileSync(path("deploy/local.example.yaml"), "utf8"));
  const app = local.split(/^  app:\n/m)[1]?.split(/^(?:  )?\S/m)[0] ?? "";
  assert.deepEqual(listOf(keyOf(app, "volumes").replace(/^\s*!override/, "")).filter((v) => v.startsWith("pdf-socket:")), ["pdf-socket:/run/pdf:ro"], "local.example app");
  assert.doesNotMatch(local, /^  pdf:/m, "local.example does not touch the pdf service");
});

test("TB-004 review: the pdf-socket volume is a small tmpfs owned by uid 1000, mode 0700", () => {
  const volume = compose.split(/^  pdf-socket:\n/m)[1]?.split(/^\S|^  \S/m)[0] ?? "";
  assert.match(volume, /type:\s*"?tmpfs/, "tmpfs, not disk");
  const options = volume.match(/\bo:\s*"?([^"\n]+)/)?.[1] ?? "";
  assert.match(options, /(^|,)uid=1000(,|$)/, options);
  assert.match(options, /(^|,)mode=0?700(,|$)/, options);
  assert.match(options, /(^|,)size=\d+k?(,|$)/, "a size cap: the volume only holds a socket");
});

test("TB-004 review: hosted wiring: entrypoint.sh passes the socket path the pdf service listens on", () => {
  const entrypoint = withoutComments(readFileSync(path("deploy/entrypoint.sh"), "utf8"));
  assert.match(entrypoint, new RegExp(`--pdf-socket ${SOCKET.replaceAll(".", "\\.")}(\\s|\\\\|$)`), "entrypoint.sh --pdf-socket");
  const listens = JSON.parse(keyOf(pdfBlock, "entrypoint")).at(-1);
  assert.equal(listens, SOCKET, "the pdf service listens where the app looks");
  assert.ok(JSON.parse(keyOf(pdfBlock, "healthcheck").match(/test:\s*(\[.*\])/)[1]).join(" ").includes(`socketPath:'${SOCKET}'`), "health check asks the same socket");
});

test("AC4: deploy/pdf-seccomp.json exists and app-seccomp.json is gone", () => {
  assert.ok(existsSync(path(PROFILE)), `${PROFILE} is missing`);
  assert.ok(!existsSync(path("deploy/app-seccomp.json")), "the profile was renamed, not copied");
});

test("AC4: the profile parses and denies by default", () => {
  const p = profile();
  assert.equal(p.defaultAction, "SCMP_ACT_ERRNO");
  assert.ok(Array.isArray(p.syscalls) && p.syscalls.length > 0);
});

const NEWPID = 536870912; // CLONE_NEWPID, 0x20000000
const NS_FLAGS = 2114060288; // every namespace flag Docker's own rule looks at
const s390 = ["s390", "s390x"];
// What a container without CAP_SYS_ADMIN may do: [mask, value] per call. Docker's rule (no namespace flag at all),
// CLONE_NEWUSER (ADR 0002 change 1), and clone with CLONE_NEWPID alone (change 2, pending the security pass).
const DOCKER = [NS_FLAGS, 0];
const ALLOWED = { clone: [DOCKER, [NEWUSER, NEWUSER], [NS_FLAGS, NEWPID]], unshare: [[NEWUSER, NEWUSER]] };
const pair = (a) => [a.value, a.valueTwo ?? 0];
const openRules = (name) => rulesFor(name).filter((r) => r.action === "SCMP_ACT_ALLOW" && !needsAdmin(r));

for (const name of ["clone", "unshare"]) {
  test(`AC4: ${name} is allowed without CAP_SYS_ADMIN only under known namespace masks`, () => {
    const open = openRules(name);
    for (const r of open) {
      assert.equal(r.args?.length, 1, `unconditional or odd allow: ${describe(r)}`);
      const [a] = r.args;
      assert.equal(a.op, "SCMP_CMP_MASKED_EQ", describe(r));
      assert.ok(ALLOWED[name].some((p) => p[0] === pair(a)[0] && p[1] === pair(a)[1]), `unexpected mask: ${describe(r)}`);
    }
    assert.ok(open.some((r) => pair(r.args[0])[0] === NEWUSER && pair(r.args[0])[1] === NEWUSER), `no rule allows ${name} with CLONE_NEWUSER`);
  });
}

test("AC4: the CLONE_NEWPID widening is exactly one clone rule, and no rule requires another namespace flag", () => {
  const all = [...new Set(["clone", "unshare"].flatMap(openRules))];
  const pid = all.filter((r) => pair(r.args[0])[1] === NEWPID);
  assert.equal(pid.length, 1, "exactly one rule allows CLONE_NEWPID");
  assert.deepEqual(pid[0].names, ["clone"], "only clone, never unshare");
  assert.equal(pid[0].args[0].value, NS_FLAGS, "the mask covers every namespace flag, so NEWPID must be alone");
  assert.equal(pid[0].args[0].index, 0);
  const userns = all.filter((r) => pair(r.args[0])[0] === NEWUSER);
  assert.equal(userns.length, 1, "exactly one CLONE_NEWUSER rule");
  assert.deepEqual(userns[0].names, ["clone", "unshare"]);
  for (const flag of [0x20000, 0x2000000, 0x4000000, 0x8000000, 0x40000000]) {
    // NEWNS, NEWCGROUP, NEWUTS, NEWIPC, NEWNET: no rule may reach them through a value or a mask.
    for (const r of all) {
      const [mask, value] = pair(r.args[0]);
      assert.ok(!(mask & flag && value & flag), `namespace flag 0x${flag.toString(16)} allowed by ${describe(r)}`);
    }
  }
});

test("AC4: both new clone/unshare rules exclude s390 and s390x (their clone takes flags in argument 1)", () => {
  const added = [...new Set(["clone", "unshare"].flatMap(openRules))].filter((r) => [NEWUSER, NEWPID].includes(pair(r.args[0])[1]));
  assert.equal(added.length, 2);
  for (const r of added) assert.deepEqual(r.excludes?.arches, s390, describe(r));
});

for (const name of ["mount", "umount2", "pivot_root", "setns", "bpf"]) {
  // bpf also has Docker's rule gated by CAP_BPF; the app adds no capability, so any gate keeps it closed.
  test(`AC4: ${name} is never allowed outside a rule gated by a capability`, () => {
    for (const r of rulesFor(name).filter((r) => r.action === "SCMP_ACT_ALLOW")) {
      assert.ok(name === "bpf" ? r.includes?.caps?.length : needsAdmin(r), describe(r));
    }
  });
}

test("AC4: the one added capability opens only chroot: chroot is allowed only behind CAP_SYS_CHROOT, and no other rule uses that gate", () => {
  const gated = profile().syscalls.filter((r) => r.action === "SCMP_ACT_ALLOW" && (r.includes?.caps ?? []).includes("CAP_SYS_CHROOT"));
  assert.ok(gated.length >= 1, "no rule for chroot behind CAP_SYS_CHROOT");
  for (const r of gated) assert.deepEqual(r.names, ["chroot"], describe(r));
  for (const r of rulesFor("chroot").filter((r) => r.action === "SCMP_ACT_ALLOW")) assert.ok((r.includes?.caps ?? []).includes("CAP_SYS_CHROOT"), "chroot is never unconditional: " + describe(r));
});

test("AC4: the laptop override keeps the socket volumes on app and adds no seccomp or capability", () => {
  const local = withoutComments(readFileSync(path("deploy/local.example.yaml"), "utf8"));
  const app = local.split(/^  app:\n/m)[1]?.split(/^(?:  )?\S/m)[0] ?? "";
  assert.deepEqual(listOf(keyOf(app, "volumes").replace(/^\s*!override/, "")), ["tb-data:/data", "pdf-socket:/run/pdf:ro", "runner-socket:/run/runner:ro"]);
  assert.doesNotMatch(local, /security_opt|cap_add|seccomp|unconfined|privileged|^  pdf:/m);
});

const flagValues = (args, ...flags) => args.flatMap((a, i) => (flags.includes(a) && i + 1 < args.length ? [args[i + 1]] : flags.some((f) => a.startsWith(f + "=")) ? [a.slice(a.indexOf("=") + 1)] : []));

test("AC12: the script exports pdfArgs(image, profile, volume), an argument array without a shell", () => {
  const args = script.pdfArgs("test-bench:x", "/tmp/pdf-seccomp.json", "qa-vol");
  assert.ok(Array.isArray(args) && args.every((a) => typeof a === "string"));
  assert.equal(args[0], "run");
  assert.ok(args.includes("test-bench:x"));
  for (const bad of ["--no-sandbox", "unconfined", "host"]) assert.ok(!args.some((a) => a.includes(bad)), bad);
  for (const bad of ["--privileged", "--pid", "--ipc", "--user", "-p", "--publish"]) assert.ok(!args.some((a) => a === bad || a.startsWith(bad + "=")), bad);
  assert.deepEqual(flagValues(args, "--cap-add"), ["SYS_CHROOT"], "exactly one capability is added");
  assert.ok(args.indexOf("--cap-drop") >= 0 && args.indexOf("--cap-drop") < args.indexOf("--cap-add"), "ALL is dropped before SYS_CHROOT is added");
  assert.ok(!args.some((a) => a === "sh" || a === "bash" || a === "-c"), "no shell");
});

test("AC12: compose's pdf settings equal the script's pdfArgs", () => {
  const args = script.pdfArgs("test-bench:x", "/tmp/release/pdf-seccomp.json", "qa-vol");
  assert.deepEqual(flagValues(args, "--network", "--net"), [scalar(keyOf(pdfBlock, "network_mode"))], "network");
  assert.ok(args.includes("--read-only") || flagValues(args, "--read-only").includes("true"), "read-only");
  assert.deepEqual(flagValues(args, "--cap-drop"), listOf(keyOf(pdfBlock, "cap_drop")), "cap_drop");
  assert.deepEqual(flagValues(args, "--cap-add"), listOf(keyOf(pdfBlock, "cap_add")), "cap_add");
  assert.deepEqual(flagValues(args, "--memory"), ["2g"], "the check runs under 2g");
  assert.equal(scalar(keyOf(pdfBlock, "mem_limit")), "2g", "compose mem_limit");
  const options = flagValues(args, "--security-opt");
  assert.ok(options.includes("no-new-privileges:true"), `security-opt: ${options}`);
  assert.deepEqual(options.filter((o) => o.startsWith("seccomp=")), ["seccomp=/tmp/release/pdf-seccomp.json"], "profile");
  const composeOptions = listOf(keyOf(pdfBlock, "security_opt"));
  assert.deepEqual([...composeOptions].map((o) => o.replace(/^seccomp=.*\/release\//, "seccomp=/tmp/release/")).sort(), [...options].sort(), "security_opt");
  assert.deepEqual(flagValues(args, "-v", "--volume").map((v) => v.replace(/^qa-vol/, "pdf-socket")), listOf(keyOf(pdfBlock, "volumes")), "volumes");
  assert.deepEqual(flagValues(args, "--tmpfs").sort(), listOf(keyOf(pdfBlock, "tmpfs")).sort(), "tmpfs");
  assert.equal(args.includes("-p") || args.includes("--publish") || args.some((a) => a.startsWith("--secret")), false, "no ports or secrets");
  // Limits compose sets must be the ones the check runs under (same values, either spelling).
  const limit = (flags, key) => [scalar(keyOf(pdfBlock, key)), flagValues(args, ...flags)[0]];
  for (const [composeValue, scriptValue] of [limit(["--pids-limit"], "pids_limit"), limit(["--memory", "-m"], "mem_limit")]) if (composeValue) assert.equal(scriptValue?.toLowerCase(), composeValue.toLowerCase());
});

test("AC12: compose's pdf entrypoint, HOME and health check equal the script's", () => {
  const args = script.pdfArgs("test-bench:x", "/tmp/release/pdf-seccomp.json", "qa-vol");
  const entrypoint = JSON.parse(keyOf(pdfBlock, "entrypoint"));
  assert.equal(flagValues(args, "--entrypoint")[0], entrypoint[0], "entrypoint program");
  assert.deepEqual(args.slice(args.indexOf("test-bench:x") + 1), entrypoint.slice(1), "arguments after the image");
  assert.deepEqual(flagValues(args, "--env", "-e"), ["HOME=" + keyOf(pdfBlock, "environment").match(/HOME:\s*(\S+)/)[1]], "environment");
  const health = JSON.parse(keyOf(pdfBlock, "healthcheck").match(/test:\s*(\[.*\])/)[1]);
  assert.deepEqual(health.slice(1), script.HEALTH, "health check command");
});

test("AC12: the printing client runs as app does: uid 1000, no network, Docker's default seccomp, the socket volume", () => {
  const args = script.clientArgs("test-bench:x", "qa-vol");
  assert.ok(Array.isArray(args) && args.every((a) => typeof a === "string"));
  assert.deepEqual(flagValues(args, "--network"), ["none"]);
  assert.deepEqual(flagValues(args, "--user"), ["1000:1000"]);
  assert.deepEqual(flagValues(args, "--volume", "-v"), ["qa-vol:/run/pdf:ro"]);
  for (const bad of ["--security-opt", "--cap-add", "--privileged", "--cap-drop"]) assert.ok(!args.includes(bad), bad + ": the client must run under the defaults");
  assert.ok(!args.some((a) => /unconfined|--no-sandbox/.test(a)));
});

test("AC12: the script spawns docker without a shell", () => {
  const code = withoutComments(readFileSync(path("scripts/check-image-pdf.mjs"), "utf8"));
  assert.doesNotMatch(code, /shell:\s*true|\bexec\(|execSync/);
});

test("AC12: pdfLine accepts only a non-empty %PDF- size line", () => {
  assert.equal(script.pdfLine("noise\nPDF bytes 7329 %PDF-\n"), "PDF bytes 7329 %PDF-");
  for (const out of ["", "PDF bytes 0 %PDF-", "PDF bytes 12 %XXX-", "PDF FAILED (exit 1)", "xPDF bytes 5 %PDF-x"]) assert.equal(script.pdfLine(out), null, out);
});

test("AC12: CI build-image runs the PDF check before every docker push and cannot ignore its failure", () => {
  const ci = readFileSync(path(".gitlab-ci.yml"), "utf8");
  const job = ci.split(/^build-image:\n/m)[1]?.split(/^\S/m)[0];
  assert.ok(job, "build-image job missing");
  assert.doesNotMatch(job, /^  allow_failure:\s*true/m, "the job may not fail silently");
  const lines = job.split("\n").map((line, at) => ({ line, at })).filter(({ line }) => /^    - /.test(line));
  const checks = lines.filter(({ line }) => line.includes("scripts/check-image-pdf.mjs"));
  const pushes = lines.filter(({ line }) => /\bdocker push\b/.test(line));
  assert.ok(pushes.length >= 1, "no docker push found");
  assert.equal(checks.length, 1, "exactly one check line");
  assert.match(checks[0].line, /^    - node scripts\/check-image-pdf\.mjs "\$IMAGE:\$CI_COMMIT_SHORT_SHA"\s*$/, "the check takes the image it just built, on a line of its own");
  assert.doesNotMatch(checks[0].line, /\|\||;|&&|\bif\b/, "no || true, no condition");
  for (const push of pushes) assert.ok(checks[0].at < push.at, `the check (line ${checks[0].at}) must come before: ${push.line.trim()}`);
  const build = lines.find(({ line }) => /\bdocker build\b/.test(line));
  assert.ok(build && build.at < checks[0].at, "the image is built before it is checked");
});

test("AC4: pdf.ts keeps chromium's sandbox on", () => {
  const code = withoutComments(readFileSync(path("packages/reports/src/pdf.ts"), "utf8"));
  assert.doesNotMatch(code, /--no-sandbox/);
  assert.doesNotMatch(code, /--disable-setuid-sandbox/);
});

// TB-009 AC5: the script starts docker without its own `env`, so the TLS settings of build-image reach every call.
test("TB-009 AC5: the first docker call sees DOCKER_HOST, DOCKER_TLS_VERIFY and DOCKER_CERT_PATH", { skip: process.platform === "win32" && "POSIX sh stub" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "tb-docker-stub-"));
  try {
    const seen = join(dir, "seen");
    writeFileSync(join(dir, "docker"), `#!/bin/sh\necho "$DOCKER_HOST|$DOCKER_TLS_VERIFY|$DOCKER_CERT_PATH" >> "${seen}"\nexit 1\n`);
    chmodSync(join(dir, "docker"), 0o755);
    const env = { ...process.env, PATH: dir + delimiter + process.env.PATH, DOCKER_HOST: "tcp://docker:2376", DOCKER_TLS_VERIFY: "1", DOCKER_CERT_PATH: "/certs/client" };
    const run = spawnSync(process.execPath, [path("scripts/check-image-pdf.mjs"), "test-bench:x"], { env, encoding: "utf8" });
    assert.notEqual(run.status, 0, "the stub fails, so the script fails");
    assert.equal((existsSync(seen) ? readFileSync(seen, "utf8") : "no docker call reached the stub").split("\n")[0], "tcp://docker:2376|1|/certs/client", run.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// TB-016: no Docker is reached; each case stops at the usage error or never runs the main block.
const USAGE = "Usage: node scripts/check-image-pdf.mjs <image>";
const bareEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
/** Copies the script to <root>/real/scripts and links <root>/link to <root>/real; the fn gets the real, linked and importer paths. */
async function withCopy(fn) {
  const root = await mkdtemp(join(tmpdir(), "check-image-pdf-"));
  try {
    mkdirSync(join(root, "real", "scripts"), { recursive: true });
    const real = join(root, "real", "scripts", "check-image-pdf.mjs");
    await copyFile(path("scripts/check-image-pdf.mjs"), real);
    symlinkSync(join(root, "real"), join(root, "link"), process.platform === "win32" ? "junction" : "dir");
    const importer = join(root, "real", "importer.mjs");
    writeFileSync(importer, `import ${JSON.stringify(pathToFileURL(real).href)};\n`);
    return await fn({ real, link: join(root, "link", "scripts", "check-image-pdf.mjs"), importer });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const startScript = (file) => spawnSync(process.execPath, [file], { env: bareEnv, encoding: "utf8" });

test("TB-016 AC1: started through a symlinked path with no image, it prints the usage and exits 1", async () => {
  // Without realpath the main block was skipped and the script exited 0 having checked nothing.
  await withCopy(({ link }) => {
    const result = startScript(link);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.ok(result.stderr.includes(USAGE), result.stderr);
  });
});

test("TB-016 AC2: started by its real path with no image, it prints the usage and exits 1", async () => {
  await withCopy(({ real }) => {
    const result = startScript(real);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.ok(result.stderr.includes(USAGE), result.stderr);
  });
});

test("TB-016 AC3: a module that imports the script prints nothing and exits 0", async () => {
  await withCopy(({ importer }) => {
    const result = startScript(importer);
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""]);
  });
});
