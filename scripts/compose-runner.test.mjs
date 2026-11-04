import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Static checks for TB-008 (ADR 0005, C1/C2/C9): the `runner` service, who holds the Docker socket, and the root stage
// of every run container. No Docker; deploy/compose.yaml and deploy/run-entry.sh are read as text. The container-level
// proof is packages/runners/e2e/hosted-runs.mjs.
const path = (rel) => fileURLToPath(new URL(`../${rel}`, import.meta.url));
const read = (rel) => readFileSync(path(rel), "utf8");
// shortcut: reads only the block and flow styles this compose file uses, switch to a YAML parser if it grows
const withoutComments = (text) => text.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
const compose = withoutComments(read("deploy/compose.yaml"));
const local = withoutComments(read("deploy/local.example.yaml"));
const service = (text, name) => text.split(new RegExp(`^  ${name}:\\n`, "m"))[1]?.split(/^(?:  )?\S/m)[0] ?? "";
const keyOf = (block, key) => block.split(new RegExp(`^    ${key}:`, "m"))[1]?.split(/^    \S/m)[0];
const listOf = (text) =>
  (text ?? "")
    .replace(/^\s*!override/, "")
    .trim()
    .replace(/^\[|\]$/g, "")
    .split(/\n\s*-\s+|,/)
    .map((s) => s.replace(/^\s*-\s+/, "").trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
const scalar = (text) => text?.trim().replace(/^["']|["']$/g, "");

const runner = service(compose, "runner");
const app = service(compose, "app");
const SERVICES = ["caddy", "app", "pdf", "runner"];
const DOCKER_SOCKET = "/var/run/docker.sock";

test("TB-008 C1: the runner service runs as uid 1000 with the socket's group, no capability, no network, read-only", () => {
  assert.ok(runner, "compose has no runner service");
  assert.match(scalar(keyOf(runner, "user")) ?? "", /^1000(:1000)?$/, "user is uid 1000");
  const groups = listOf(keyOf(runner, "group_add"));
  assert.equal(groups.length, 1, "exactly one extra group");
  assert.match(groups[0], /^\$\{TB_DOCKER_GID:\?[^}]*\}$|^\d+$/, "the Docker socket's group, required from the environment");
  assert.equal(keyOf(runner, "cap_add"), undefined, "no capability is added");
  assert.deepEqual(listOf(keyOf(runner, "cap_drop")), ["ALL"]);
  assert.equal(scalar(keyOf(runner, "network_mode")), "none");
  assert.equal(scalar(keyOf(runner, "read_only")), "true");
  assert.ok(listOf(keyOf(runner, "security_opt")).includes("no-new-privileges:true"));
  assert.ok(!listOf(keyOf(runner, "security_opt")).some((o) => /unconfined/.test(o)), "no unconfined profile");
  assert.equal(keyOf(runner, "privileged"), undefined);
  for (const key of ["pid", "ipc", "uts", "userns_mode", "cgroup", "devices", "ports", "expose"])
    assert.equal(keyOf(runner, key), undefined, `runner sets no ${key}`);
});

test("TB-008 C1: the runner service has no secrets and no hostname (the launcher finds its container by the one Docker sets)", () => {
  assert.equal(keyOf(runner, "secrets"), undefined, "no secrets");
  assert.equal(keyOf(runner, "hostname"), undefined, "no hostname");
  assert.equal(keyOf(runner, "domainname"), undefined, "no domainname");
  // TB-020 (ADR 0011), TB-023 (ADR 0015): the allowed variables are the job and run memory limits, plain sizes and no secret.
  const envLines = (keyOf(runner, "environment") ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  assert.deepEqual(envLines.map((l) => l.split(":")[0]), ["TB_JOB_MEMORY", "TB_RUN_MEMORY"], "environment holds only TB_JOB_MEMORY and TB_RUN_MEMORY: nothing else for the launcher to leak or be steered by");
  assert.equal(envLines[1], "TB_RUN_MEMORY: ${TB_RUN_MEMORY-3g}", "unset gives 3g, an empty line stays empty and is refused");
  assert.match(compose, /^secrets:\n(?:  .*\n)*?  vault_passphrase:/m, "control: the secrets exist in this file");
});

test("TB-008 C1: the runner starts the launcher on the socket app is given, in a volume app holds read-only", () => {
  assert.match(keyOf(runner, "entrypoint") ?? "", /launcher\.ts/);
  assert.match(keyOf(runner, "entrypoint") ?? "", /\/run\/runner\/run\.sock/);
  const mounts = listOf(keyOf(runner, "volumes"));
  assert.ok(mounts.includes("runner-socket:/run/runner"), `runner mounts: ${mounts}`);
  assert.ok(mounts.includes("data:/data:ro"), "the data volume is read-only to the launcher");
  assert.match(compose, /^volumes:\n(?:  .*\n)*?  runner-socket:/m, "runner-socket is a named volume");
  assert.match(compose, /^  runner-socket:\n    driver_opts: \{ type: tmpfs[^\n]*uid=1000,gid=1000,mode=0700/m, "a tmpfs owned by uid 1000, mode 700");
});

test("TB-008 C1: only the runner service mounts docker.sock, on the VM and on the laptop override", () => {
  for (const [file, text] of [["compose.yaml", compose], ["local.example.yaml", local]]) {
    for (const name of SERVICES) {
      const mounts = listOf(keyOf(service(text, name), "volumes"));
      const socket = mounts.filter((m) => /docker\.sock/.test(m));
      assert.deepEqual(socket, name === "runner" ? [`${DOCKER_SOCKET}:${DOCKER_SOCKET}`] : [], `${file}: ${name}`);
    }
  }
  // Nothing outside the services' volume lists names the socket either (a shorthand under another key).
  const lineCount = (text) => text.split("\n").filter((l) => /docker\.sock/.test(l)).length;
  assert.equal(lineCount(compose), 1, "compose.yaml names the socket on one line");
  assert.equal(lineCount(local), 1, "local.example.yaml names the socket on one line");
});

test("TB-008 C1: app adds no capability, keeps Docker's default seccomp and mounts the runner socket read-only", () => {
  assert.ok(app, "compose has no app service");
  assert.equal(keyOf(app, "cap_add"), undefined);
  assert.equal(keyOf(app, "security_opt"), undefined);
  assert.equal(keyOf(app, "privileged"), undefined);
  assert.deepEqual(listOf(keyOf(app, "volumes")).filter((m) => m.includes("/run/runner")), ["runner-socket:/run/runner:ro"]);
  const appLocal = service(local, "app");
  assert.deepEqual(listOf(keyOf(appLocal, "volumes")).filter((m) => m.includes("/run/runner")), ["runner-socket:/run/runner:ro"], "local.example app");
});

test("TB-008 C1: the laptop override gives runner the same hardening (it changes volumes only)", () => {
  const runnerLocal = service(local, "runner");
  assert.ok(runnerLocal, "local.example.yaml has a runner block");
  assert.deepEqual(Object.keys(Object.fromEntries(["volumes", "user", "cap_add", "cap_drop", "network_mode", "read_only", "security_opt", "group_add", "environment", "secrets", "hostname", "privileged"].filter((k) => keyOf(runnerLocal, k) !== undefined).map((k) => [k, 1]))), ["volumes"]);
  assert.deepEqual(listOf(keyOf(runnerLocal, "volumes")).filter((m) => m.includes("/data")), ["tb-data:/data:ro"]);
  assert.doesNotMatch(local, /cap_add|privileged|unconfined|seccomp/);
});

test("TB-008 C1: entrypoint.sh gives the server the launcher's socket", () => {
  const entry = withoutComments(read("deploy/entrypoint.sh"));
  assert.match(entry, /--run-socket \/run\/runner\/run\.sock \\\n/, "passed as --run-socket /run/runner/run.sock");
  assert.match(entry, /--pdf-socket \/run\/pdf\/print\.sock/, "control: the pdf socket flag is still there");
  assert.equal(entry.match(/--run-socket/g)?.length, 1);
});

// ---- deploy/run-entry.sh: the root stage of every run container ----
const script = read("deploy/run-entry.sh");
const lines = script.split("\n");
const code = lines.filter((l) => l.trim() && !l.trim().startsWith("#"));
const lastLine = code.at(-1) ?? "";
const BUILTINS = new Set(["set", "cd", "echo", "exit", "exec"]);

test("TB-008 C2: run-entry.sh is a POSIX shell script that stops on error", () => {
  assert.equal(lines[0], "#!/bin/sh");
  assert.ok(code.includes("set -eu"), "set -eu");
  assert.ok(!script.includes("\r"), "LF line endings");
});

test("TB-008 C2: run-entry.sh starts every command by an absolute path (the environment is not trusted, so PATH is not searched)", () => {
  const commands = code
    .join("\n")
    .split(/&&|\|\||;|\{|\}|\n/)
    .map((c) => c.trim().replace(/^exec\s+/, "").replace(/^!\s*/, ""))
    .filter(Boolean);
  assert.ok(commands.length >= 4, `parsed commands: ${commands}`);
  for (const command of commands) {
    const [word] = command.split(/\s+/);
    assert.ok(word.startsWith("/") || BUILTINS.has(word), `not an absolute path or builtin: ${command}`);
  }
  assert.ok(commands.some((c) => c.startsWith("/usr/bin/ip ")), "ip by absolute path");
  assert.ok(commands.some((c) => c.startsWith("/usr/bin/setpriv ")), "setpriv by absolute path");
});

test("TB-008 C2: run-entry.sh changes to / before it does anything else, so the working directory is not the run's", () => {
  const firstAfterSet = code.filter((l) => l !== "set -eu")[0];
  assert.equal(firstAfterSet, "cd /");
});

test("TB-008 C2: run-entry.sh adds both prohibit routes before it drops privileges", () => {
  const at = (re) => code.findIndex((l) => re.test(l));
  const routes = at(/\/usr\/bin\/ip route add prohibit 169\.254\.0\.0\/16\b/);
  const azure = at(/\/usr\/bin\/ip route add prohibit 168\.63\.129\.16\/32\b/);
  const drop = at(/\/usr\/bin\/setpriv\b/);
  assert.ok(routes >= 0 && azure >= 0 && drop >= 0, "route lines and setpriv are present");
  assert.ok(routes < drop && azure < drop, "both routes come before setpriv");
  // Both routes in one chain whose failure is the only way past: `a && b || { ...; exit 125; }`.
  const chain = code.find((l) => /prohibit 169/.test(l)) ?? "";
  assert.match(chain, /prohibit 169\.254\.0\.0\/16 && \/usr\/bin\/ip route add prohibit 168\.63\.129\.16\/32 \|\|/, "the second route runs only when the first succeeded");
  assert.ok(chain.length > 0 && chain === code[routes], "one line holds the routes");
});

test("TB-008 C2: run-entry.sh exits 125 before it runs the command when a route cannot be added", () => {
  const failure = code.find((l) => /\|\|/.test(l)) ?? "";
  assert.match(failure, /\|\| \{[^}]*exit 125; \}/, "the failure branch exits 125");
  assert.match(failure, />&2/, "the failure is reported on stderr");
  assert.ok(code.indexOf(failure) < code.findIndex((l) => /setpriv/.test(l)), "the failure branch precedes the exec");
  // With `set -e`, the only other way to reach setpriv is the success of both routes; nothing swallows a failure.
  assert.ok(!code.some((l) => /\|\|\s*(true|:)\b/.test(l)), "no failure is ignored");
});

test("TB-008 C2: run-entry.sh drops to uid 1000 without groups or capabilities and runs run-exec.mjs under tini", () => {
  assert.match(lastLine, /^exec \/usr\/bin\/setpriv --reuid=1000 --regid=1000 --clear-groups --inh-caps=-all --bounding-set=-all \/usr\/bin\/tini -g -- \/usr\/local\/bin\/node \/app\/packages\/runners\/src\/run-exec\.mjs "\$@"$/);
});

test('TB-008 C2: run-entry.sh never expands "$@" or any argument except in the final exec', () => {
  const argument = /\$(?:@|\*|[0-9]|\{[^}]*\}|#|!|\$)|\beval\b|\bsh -c\b|\bbash\b|`|\$\(/;
  for (const line of code.slice(0, -1)) assert.doesNotMatch(line, argument, `line before the exec: ${line}`);
  assert.equal(lastLine.match(/\$/g)?.length, 1, "one expansion in the last line");
  assert.equal(lastLine.match(/"\$@"/g)?.length, 1, 'only a quoted "$@"');
  assert.ok(!code.some((l) => /\bread\b|\bsource\b|^\.\s/.test(l)), "reads nothing and sources nothing");
});

test("TB-008 C2: the Dockerfile ships what run-entry.sh calls", () => {
  const dockerfile = read("Dockerfile");
  assert.match(dockerfile, /apt-get install[^\n]*\biproute2\b/, "iproute2 provides /usr/bin/ip");
  assert.match(dockerfile, /chmod 755 [^\n]*\/app\/deploy\/run-entry\.sh/, "run-entry.sh is executable");
});
