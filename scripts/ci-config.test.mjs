import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const path = (rel) => fileURLToPath(new URL(`../${rel}`, import.meta.url));

// A reader for the YAML subset the workflows use, so this test needs no dependency: block mappings and sequences,
// plain and quoted scalars, `|` literal blocks, flow sequences `[a, b]` and comments. Every scalar stays a string.
// It throws on anything else (anchors, aliases, merge keys, flow mappings, folded blocks, tabs, documents), so a
// change of style fails here instead of being read wrong.
function parseYaml(src) {
  const lines = src.split("\n");
  let i = 0;
  const fail = (message) => {
    throw new Error(`YAML line ${i + 1}: ${message}: ${lines[i] ?? "<end>"}`);
  };
  if (src.includes("\t")) fail("tab");
  const indentOf = (line) => line.match(/^ */)[0].length;
  const skip = () => {
    while (i < lines.length && /^\s*(#.*)?$/.test(lines[i])) i++;
  };
  const scalar = (raw) => {
    let m;
    if ((m = raw.match(/^("(?:[^"\\]|\\.)*")\s*(?:#.*)?$/))) return JSON.parse(m[1]);
    if ((m = raw.match(/^'((?:[^']|'')*)'\s*(?:#.*)?$/))) return m[1].replaceAll("''", "'");
    if ((m = raw.match(/^\[([^[\]{}]*)\]\s*(?:#.*)?$/))) return m[1].split(",").map((s) => s.trim()).filter(Boolean).map(scalar);
    if (/^["'[\]{}&*!|>%@`]|^<<|^---|^-$/.test(raw)) fail("unsupported value");
    return raw.replace(/\s+#.*$/, "");
  };
  // The lines deeper than `parent`, minus the indent of the first; one trailing newline (`|`) or none (`|-`).
  const literal = (parent, chomp) => {
    const body = [];
    while (i < lines.length && (/^\s*$/.test(lines[i]) || indentOf(lines[i]) > parent)) body.push(lines[i++]);
    while (body.length && !body.at(-1).trim()) body.pop();
    if (!body.length) fail("empty literal block");
    const cut = indentOf(body[0]);
    const text = body.map((l) => l.slice(cut)).join("\n");
    return chomp === "-" ? text : `${text}\n`;
  };
  const value = (raw, parent) => {
    const block = raw.match(/^\|([-+]?)\s*(?:#.*)?$/);
    if (block) {
      i++;
      return literal(parent, block[1]);
    }
    if (raw.startsWith(">")) fail("folded block");
    i++;
    return scalar(raw);
  };
  const node = (indent) => (/^\s*-( |$)/.test(lines[i]) ? sequence(indent) : mapping(indent));
  const mapping = (indent) => {
    const map = {};
    for (skip(); i < lines.length; skip()) {
      const at = indentOf(lines[i]);
      if (at < indent) break;
      if (at > indent) fail("unexpected indent");
      const m = lines[i].slice(at).match(/^([A-Za-z_][\w-]*):(?:\s+(.*))?$/);
      if (!m) fail("unsupported key");
      const [, key, raw = ""] = m;
      if (Object.hasOwn(map, key)) fail(`duplicate key ${key}`);
      if (raw && !raw.startsWith("#")) {
        map[key] = value(raw, indent);
        continue;
      }
      i++;
      skip();
      const next = i < lines.length ? indentOf(lines[i]) : -1;
      if (next > indent) map[key] = node(next);
      else if (next === indent && /^\s*-( |$)/.test(lines[i])) map[key] = sequence(indent);
      else map[key] = null;
    }
    return map;
  };
  const sequence = (indent) => {
    const list = [];
    for (skip(); i < lines.length && indentOf(lines[i]) === indent && /^\s*-( |$)/.test(lines[i]); skip()) {
      const raw = lines[i].slice(indent + 1).trim();
      if (/^[A-Za-z_][\w-]*:(\s|$)/.test(raw)) {
        lines[i] = `${" ".repeat(indent + 2)}${raw}`; // `- key: v` is a mapping two columns in
        list.push(mapping(indent + 2));
      } else if (!raw || raw.startsWith("#")) fail("nested block under a dash");
      else list.push(value(raw, indent));
    }
    return list;
  };
  skip();
  const doc = node(0);
  skip();
  if (i < lines.length) fail("unexpected line");
  return doc;
}

const files = readdirSync(path(".github/workflows")).filter((f) => /\.ya?ml$/.test(f)).sort();
const workflows = new Map(files.map((f) => {
  const text = readFileSync(path(`.github/workflows/${f}`), "utf8");
  return [f, { text, doc: parseYaml(text) }];
}));
const ci = workflows.get("ci.yml")?.doc;
const nightly = workflows.get("nightly.yml")?.doc;
const release = workflows.get("release.yml")?.doc;
const STRICT = ["ci.yml", "nightly.yml"]; // the check workflows: no secret, no needs, no environment
// The one runner that is not a Linux container: the dmg is built on Apple silicon.
const MAC_RUNNER = "macos-26";
const isMac = (file, name) => file === "release.yml" && name === "mac";
// [file, name, job] of every job in every workflow
// A container is `image` plus `options: --init`: without an init process the container's PID 1 never reaps, and a killed
// process stays a zombie that a liveness check still counts. The tests below read the image as `container`.
for (const { doc } of workflows.values()) {
  for (const j of Object.values(doc.jobs ?? {})) {
    if (j.container && typeof j.container === "object") {
      assert.equal(j.container.options, "--init", "a job container runs with --init");
      j.container = j.container.image;
    }
  }
}
const allJobs = [...workflows].flatMap(([file, { doc }]) => Object.entries(doc.jobs ?? {}).map(([name, job]) => [file, name, job]));
const job = (doc, name) => {
  assert.ok(doc?.jobs?.[name], `job ${name} missing`);
  return doc.jobs[name];
};
const steps = (j) => {
  assert.ok(Array.isArray(j.steps) && j.steps.length > 0, "a job without steps");
  return j.steps;
};
const runsOf = (j) => steps(j).filter((s) => s.run !== undefined).map((s) => s.run);
const allSteps = allJobs.flatMap(([file, name, j]) => steps(j).map((s) => [`${file} ${name}`, s]));
const allRuns = allSteps.filter(([, s]) => s.run !== undefined);
const allUses = allSteps.filter(([, s]) => s.uses !== undefined);
const SAFE_DIRECTORY = 'git config --global --add safe.directory "$GITHUB_WORKSPACE"';
const BRANCH_RULE = "github.event_name == 'pull_request' || github.ref == 'refs/heads/main'";
const pkg = JSON.parse(readFileSync(path("package.json"), "utf8"));
const engines = pkg.engines.node;
// [major, minor, patch] against an engines range such as ">=24.15": equal counts as at least.
const atLeast = (version, range) => {
  const minimum = range.match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/).slice(1).map((n) => Number(n ?? 0));
  const at = version.findIndex((n, i) => n !== minimum[i]);
  return at < 0 || version[at] > minimum[at];
};

test("the reader reads the subset and refuses every other style", () => {
  assert.deepEqual(parseYaml('a:\n  b: "x" # c\n  l: [p, "q"]\n  s:\n    - k: v\n      m: |\n        one\n          two\n    - w\n  e:  # c\nz: \'it\'\'s\'\n'), {
    a: { b: "x", l: ["p", "q"], s: [{ k: "v", m: "one\n  two\n" }, "w"], e: null },
    z: "it's",
  });
  for (const bad of ["a: &x 1\n", "a: *x\n", "<<: x\n", "a: {b: 1}\n", "a: >\n  x\n", "a:\n\tb: 1\n", "---\na: 1\n", "a: 1\na: 2\n", "a:\n - b\n  c: 1\n"]) {
    assert.throws(() => parseYaml(bad), /YAML line/, JSON.stringify(bad));
  }
});

test("TB-094: the workflows are ci.yml, nightly.yml and release.yml, each with jobs", () => {
  assert.deepEqual(files, ["ci.yml", "nightly.yml", "release.yml"]);
  assert.ok(allJobs.length >= 9, `jobs read: ${allJobs.map(([f, n]) => `${f} ${n}`)}`);
  assert.ok(allRuns.length >= 15 && allUses.length >= 5, "steps read");
});

test("TB-094 AC1: ci.yml runs on push to branches only, no tags, and on pull_request", () => {
  assert.deepEqual(Object.keys(ci.on), ["push", "pull_request"]);
  assert.deepEqual(ci.on.push, { branches: ["**"] });
  assert.equal(ci.on.pull_request, null);
});

test("TB-094 AC2 (TB-005 AC11): policy, check, desktop-e2e and perf use one exact node:x.y.z container, at least engines.node", () => {
  const containers = [job(ci, "policy"), job(ci, "check"), job(ci, "desktop-e2e"), job(nightly, "perf"),
    job(release, "preflight"), job(release, "check"), job(release, "publish")].map((j) => j.container);
  // The publish job holds the releases token, so its image also carries the index digest of the same tag.
  assert.match(job(release, "publish").container, /^node:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  containers[6] = containers[6].replace(/@sha256:[0-9a-f]{64}$/, "");
  assert.deepEqual(containers, Array(7).fill(containers[0]));
  const version = containers[0].match(/^node:(\d+)\.(\d+)\.(\d+)$/);
  assert.ok(version, `not node:x.y.z: ${containers[0]}`);
  assert.ok(atLeast(version.slice(1).map(Number), engines), `${containers[0]} is older than engines.node ${engines}`);
  assert.equal(job(ci, "check")["runs-on"], "ubuntu-24.04");
});

test("TB-094 AC3: check runs safe.directory, then corepack, a frozen install without scripts, eatmydata and pnpm check", () => {
  const check = job(ci, "check");
  assert.match(steps(check)[0].uses, /^actions\/checkout@/);
  assert.deepEqual(runsOf(check), [
    SAFE_DIRECTORY,
    "corepack enable",
    "pnpm install --frozen-lockfile --ignore-scripts",
    "apt-get update -qq && apt-get install -y -qq eatmydata > /dev/null",
    "eatmydata pnpm check",
  ]);
  assert.equal(steps(check).length, 6);
  for (const [where, s] of allSteps) assert.doesNotMatch(JSON.stringify(s), /pnpm@|corepack (prepare|use|install)|action-setup|npm (i|install) .*pnpm/, where);
});

test("TB-094 AC6 (TB-044): desktop-e2e runs for pull requests and pushes to main only", () => {
  assert.equal(job(ci, "desktop-e2e").if, BRANCH_RULE);
});

test("TB-094 AC7: desktop-e2e runs the former steps", () => {
  assert.deepEqual(runsOf(job(ci, "desktop-e2e")), [
    "corepack enable",
    "pnpm install --frozen-lockfile --ignore-scripts",
    'env -i PATH="$PATH" HOME="$HOME" node apps/desktop/node_modules/electron/install.js',
    "apt-get update -qq && apt-get install -y -qq xvfb xauth openbox libgtk-3-0 libnss3 libgbm1 libasound2 libxss1 libxtst6 > /dev/null",
    `xvfb-run -a -s "-screen 0 1920x1080x24 -noreset" sh -c 'openbox >/dev/null 2>&1 & exec env -i PATH="$PATH" HOME="$HOME" DISPLAY="$DISPLAY" XAUTHORITY="$XAUTHORITY" CI="$CI" TB_E2E_NO_SANDBOX=1 pnpm test:e2e:desktop'`,
  ]);
});

test("TB-094 AC8: desktop-e2e uploads the report and the results for 14 days, also when it fails", () => {
  const upload = steps(job(ci, "desktop-e2e")).at(-1);
  assert.match(upload.uses, /^actions\/upload-artifact@/);
  assert.equal(upload.if, "always()");
  assert.equal(upload.with.path, "apps/desktop/playwright-report/\napps/desktop/test-results/\n");
  assert.equal(upload.with["retention-days"], "14");
});

test("TB-094 AC10: nightly runs perf daily and by hand, visual by hand only, never on push or pull_request", () => {
  assert.deepEqual(Object.keys(nightly.on), ["schedule", "workflow_dispatch"]);
  assert.equal(nightly.on.schedule.length, 1);
  assert.match(nightly.on.schedule[0].cron, /^\d{1,2} \d{1,2} \* \* \*$/, "daily");
  assert.deepEqual(nightly.on.workflow_dispatch.inputs.job.options, ["perf", "visual"]);
  assert.equal(job(nightly, "perf").if, "github.event_name == 'schedule' || inputs.job == 'perf'");
  assert.equal(job(nightly, "visual").if, "github.event_name == 'workflow_dispatch' && inputs.job == 'visual'");
  assert.equal(job(nightly, "visual").container, "mcr.microsoft.com/playwright:v1.63.0-noble");
  assert.deepEqual(runsOf(job(nightly, "perf")).slice(-1), ["eatmydata pnpm test:perf"]);
  assert.deepEqual(runsOf(job(nightly, "visual")).slice(-1), ["pnpm test:visual"]);
});

test("TB-094 AC12: policy checks commits, branch name and description of a pull request, and the commits of a push to main", () => {
  const policy = job(ci, "policy");
  assert.equal(policy.if, BRANCH_RULE);
  const [checkout, safe, commits, branch, description, push] = steps(policy);
  assert.equal(checkout.with["fetch-depth"], "0");
  assert.equal(safe.run, SAFE_DIRECTORY);
  const pr = "github.event_name == 'pull_request'";
  assert.deepEqual(commits, {
    if: pr,
    env: { PR_BASE: "${{ github.event.pull_request.base.sha }}", PR_HEAD: "${{ github.event.pull_request.head.sha }}" },
    run: 'node scripts/check-commit-msg.mjs --range "$PR_BASE..$PR_HEAD"',
  });
  assert.deepEqual(branch, { if: pr, env: { HEAD_REF: "${{ github.head_ref }}" }, run: 'node scripts/check-branch-name.mjs --name "$HEAD_REF"' });
  assert.deepEqual(description, { if: pr, run: "node scripts/check-pr-description.mjs" });
  assert.equal(push.if, "github.event_name == 'push'");
  assert.deepEqual(push.env, { BEFORE: "${{ github.event.before }}" });
  assert.match(push.run, /range="\$BEFORE\.\.\$GITHUB_SHA"/);
  assert.match(push.run, /^node scripts\/check-commit-msg\.mjs --range "\$range"$/m);
  assert.equal(steps(policy).length, 6);
});

test("TB-094 AC15: every action is from actions/, pinned to a 40-hex commit with its version in a comment", () => {
  for (const [where, s] of allUses) assert.match(s.uses, /^actions\/[\w.-]+@[0-9a-f]{40}$/, where);
  const lines = [...workflows.values()].flatMap(({ text }) => text.split("\n").filter((l) => /^\s*(- )?uses:/.test(l)));
  assert.equal(lines.length, allUses.length);
  for (const line of lines) assert.match(line, /@[0-9a-f]{40} +# v\d+\.\d+\.\d+$/, line);
});

test("TB-094 AC16: every workflow grants contents: read only, no job widens it, and ci and nightly name no secrets.", () => {
  for (const [file, { text, doc }] of workflows) {
    assert.deepEqual(doc.permissions, { contents: "read" }, file);
    if (STRICT.includes(file)) assert.doesNotMatch(text, /secrets\./, file);
  }
  for (const [file, name, j] of allJobs) assert.equal(j.permissions, undefined, `${file} ${name}: permissions`);
});

test("TB-094 AC35: release.yml names one secret, RELEASES_REPO_TOKEN, in the env of the last step of publish only", () => {
  assert.equal(workflows.get("release.yml").text.match(/secrets\./g)?.length, 1);
  const publish = job(release, "publish");
  assert.deepEqual(steps(publish).at(-1).env, { TAG: "${{ needs.preflight.outputs.tag }}", RELEASES_REPO_TOKEN: "${{ secrets.RELEASES_REPO_TOKEN }}" });
  assert.equal(publish.environment, "release");
  assert.equal(publish["runs-on"], "ubuntu-24.04");
  for (const s of steps(publish)) {
    assert.doesNotMatch(s.run ?? "", /pnpm/, "publish runs no pnpm");
    assert.doesNotMatch(s.uses ?? "", /^actions\/setup-node@/, "publish sets up no Node");
  }
  assert.deepEqual(runsOf(publish), ['node scripts/release-publish.mjs publish --tag "$TAG" --dir release']);
  const download = steps(publish).find((s) => s.uses?.startsWith("actions/download-artifact@"));
  assert.deepEqual(download?.with, { name: "release", path: "release" });
});

test("TB-094 AC17: no workflow has a pull_request_target or workflow_run trigger", () => {
  for (const [file, { text, doc }] of workflows) {
    assert.doesNotMatch(text, /pull_request_target|workflow_run/, file);
    assert.ok(doc.on && typeof doc.on === "object", `${file}: on`);
  }
});

test("TB-094: every checkout drops its credentials, no run step holds an expression, no action cache", () => {
  const checkouts = allUses.filter(([, s]) => s.uses.startsWith("actions/checkout@"));
  assert.equal(checkouts.length, allJobs.length, "one checkout per job");
  for (const [where, s] of checkouts) assert.equal(s.with?.["persist-credentials"], "false", where);
  for (const [where, s] of allRuns) assert.ok(!s.run.includes("${{"), `${where}: run holds an expression: ${s.run}`);
  for (const [where, s] of allUses) assert.doesNotMatch(s.uses, /^actions\/cache\b/, where);
});

test("TB-094 AC43: .gitlab-ci.yml and .gitlab/ are gone", () => {
  for (const gone of [".gitlab-ci.yml", ".gitlab"]) assert.ok(!existsSync(path(gone)), gone);
});

test("TB-094 AC43 (TB-005 AC1, AC2): every pnpm install in every workflow skips dependency scripts", () => {
  const installs = allRuns.flatMap(([where, s]) => s.run.split("\n").filter((l) => /\bpnpm (install|i|add)\b/.test(l)).map((l) => [where, l]));
  for (const name of ["ci.yml check", "ci.yml desktop-e2e", "nightly.yml perf", "nightly.yml visual", "release.yml check", "release.yml mac"]) {
    assert.ok(installs.some(([where]) => where === name), `${name} has no pnpm install`);
  }
  for (const [where, line] of installs) assert.match(line, /(^|\s)--ignore-scripts(\s|$)/, `${where}: ${line}`);
});

test("TB-094 AC43 (TB-005 AC10): every container is an exact version or a digest, every runner ubuntu-24.04 except release.yml mac", () => {
  for (const [file, name, j] of allJobs) {
    assert.doesNotMatch(j["runs-on"], /-latest|-large/, `${file} ${name}`);
    if (isMac(file, name)) {
      assert.equal(j["runs-on"], MAC_RUNNER);
      assert.equal(j.container, undefined, "the mac job runs without a container");
      continue;
    }
    assert.equal(typeof j.container, "string", `${file} ${name}: container`);
    const tag = j.container.match(/:([^:/@]+)$/)?.[1];
    assert.ok(/@sha256:[0-9a-f]{64}$/.test(j.container) || /^v?\d+\.\d+\.\d+/.test(tag ?? ""), `${file} ${name}: ${j.container}`);
    assert.equal(j["runs-on"], "ubuntu-24.04", `${file} ${name}`);
    assert.equal(j.services, undefined, `${file} ${name}: services are not checked here`);
  }
});

test("TB-094 AC46: no workflow names the private name list", () => {
  for (const [file, { text }] of workflows) assert.doesNotMatch(text, /denylist/i, file);
});

test("TB-094 AC50: no workflow defines a hosted job (build-image, deploy-*, smoke-*)", () => {
  for (const [file, name] of allJobs) assert.doesNotMatch(name, /^(build-image|deploy-|smoke-)/, `${file} ${name}`);
});

// TB-039 AC8, widened to every job of ci.yml and nightly.yml: a key nobody listed (continue-on-error, permissions,
// needs, services, strategy) can soften a job or widen its token.
test("TB-039 AC8: ci and nightly jobs use only listed keys, and nothing may continue on error", () => {
  const keys = ["if", "runs-on", "container", "timeout-minutes", "env", "steps"];
  for (const [file, name, j] of allJobs.filter(([f]) => STRICT.includes(f))) {
    for (const key of Object.keys(j)) assert.ok(keys.includes(key), `${file} ${name}: key not allowed: ${key}`);
    assert.match(j["timeout-minutes"], /^\d+$/, `${file} ${name}: timeout-minutes`);
    for (const s of steps(j)) assert.equal(s["continue-on-error"], undefined, `${file} ${name}`);
  }
});

test("TB-039 AC8 (TB-094): release jobs use only listed keys, environment only on publish, nothing continues on error", () => {
  const keys = ["if", "needs", "runs-on", "container", "environment", "timeout-minutes", "outputs", "steps"];
  for (const [name, j] of Object.entries(release.jobs)) {
    for (const key of Object.keys(j)) assert.ok(keys.includes(key), `release.yml ${name}: key not allowed: ${key}`);
    assert.match(j["timeout-minutes"], /^\d+$/, `release.yml ${name}: timeout-minutes`);
    if (name !== "publish") assert.equal(j.environment, undefined, `release.yml ${name}: environment`);
    for (const s of steps(j)) assert.equal(s["continue-on-error"], undefined, `release.yml ${name}`);
  }
  assert.doesNotMatch(workflows.get("release.yml").text, /continue-on-error/);
});

const needsOf = (j) => (j.needs === undefined ? [] : Array.isArray(j.needs) ? j.needs : [j.needs]);

test("TB-094 AC19: release.yml runs on a v*.*.* tag push and by hand with a required tag and a dry_run that defaults to true", () => {
  assert.deepEqual(release.on, {
    push: { tags: ["v*.*.*"] },
    workflow_dispatch: {
      inputs: {
        tag: { description: "Release tag, for example v0.1.0-rc.8", required: "true", type: "string" },
        dry_run: { description: "Build only and publish nothing", type: "boolean", default: "true" },
      },
    },
  });
});

test("TB-094 AC20-22: preflight is the only job without needs, every other job waits for it, and it runs the release check", () => {
  const jobs = release.jobs;
  assert.deepEqual(Object.keys(jobs), ["preflight", "check", "mac", "publish"]);
  assert.deepEqual(Object.keys(jobs).filter((n) => needsOf(jobs[n]).length === 0), ["preflight"]);
  const reaches = (name, seen = new Set()) => name === "preflight" || needsOf(jobs[name]).some((n) => !seen.has(n) && reaches(n, seen.add(n)));
  for (const name of Object.keys(jobs)) assert.ok(reaches(name), `${name} does not wait for preflight`);
  const pre = job(release, "preflight");
  const [checkout, safe, last] = steps(pre);
  assert.equal(checkout.with["fetch-depth"], "0", "preflight reads origin/main and the tags");
  assert.equal(safe.run, SAFE_DIRECTORY);
  assert.deepEqual(last, {
    id: "preflight",
    env: { TAG: "${{ inputs.tag || github.ref_name }}", DRY_RUN: "${{ inputs.dry_run }}" },
    run: 'node scripts/desktop-release.mjs preflight --tag "$TAG"',
  });
  assert.deepEqual(pre.outputs, Object.fromEntries(["tag", "label", "sha", "dry_run"].map((k) => [k, `\${{ steps.preflight.outputs.${k} }}`])));
  // Every later job checks out the commit preflight decided, never a ref name from input.
  for (const name of ["check", "mac", "publish"]) {
    assert.equal(steps(job(release, name))[0].with.ref, "${{ needs.preflight.outputs.sha }}", name);
  }
});

test("TB-094 AC23: release check runs the steps of ci.yml check, and mac needs it", () => {
  assert.deepEqual(runsOf(job(release, "check")), runsOf(job(ci, "check")));
  assert.ok(needsOf(job(release, "mac")).includes("check"));
});

test("TB-094 AC24: mac runs on the pinned arm64 label with the check container's Node, and runs no pnpm check, notices or secret", () => {
  const mac = job(release, "mac");
  assert.equal(mac["runs-on"], MAC_RUNNER);
  assert.match(mac["timeout-minutes"], /^\d+$/);
  const setup = steps(mac).filter((s) => s.uses?.startsWith("actions/setup-node@"));
  assert.equal(setup.length, 1);
  assert.equal(setup[0].with["node-version"], ciNodeVersion());
  assert.equal(setup[0].with.cache, undefined);
  assert.equal(setup[0].with["package-manager-cache"], "false");
  for (const s of steps(mac)) assert.doesNotMatch(JSON.stringify(s), /pnpm check|notices|secrets\./);
  // The runner smoke check comes before anything is installed or built.
  const smoke = runsOf(mac).findIndex((r) => /uname -m.*arm64/.test(r) && r.includes("codesign") && r.includes("hdiutil info"));
  assert.ok(smoke >= 0, "no smoke step");
  assert.ok(smoke < runsOf(mac).indexOf("pnpm install --frozen-lockfile --ignore-scripts"), "smoke after install");
});

test("TB-094 AC25: the mac build is the darwin-arm64 installer with the GitHub release source and no Apple identity", () => {
  const build = steps(job(release, "mac")).find((s) => s.run?.includes("desktop-package.mjs"));
  assert.equal(build.run, 'node scripts/desktop-package.mjs --installer --target darwin-arm64 --label "$LABEL" --release-source https://api.github.com/repos/hakienit/test-bench-releases');
  assert.deepEqual(build.env, { LABEL: "${{ needs.preflight.outputs.label }}" });
  assert.doesNotMatch(JSON.stringify(build), /CSC_|APPLE|identity|secrets\./);
});

test("TB-094 AC27, AC29, AC30: mac checks the sums, keeps release/ 14 days, and a dry run ends with the would-publish step", () => {
  const mac = steps(job(release, "mac"));
  assert.ok(runsOf(job(release, "mac")).includes("cd release && shasum -a 256 -c SHA256SUMS"));
  const upload = mac.find((s) => s.uses?.startsWith("actions/upload-artifact@"));
  assert.deepEqual(upload.with, { name: "release", path: "release/", "retention-days": "14", "if-no-files-found": "error" });
  assert.deepEqual(mac.at(-1), {
    if: "needs.preflight.outputs.dry_run == 'true'",
    env: { TAG: "${{ needs.preflight.outputs.tag }}" },
    run: 'node scripts/release-publish.mjs publish --tag "$TAG" --dir release --dry-run',
  });
  assert.match(job(release, "publish").if, /needs\.preflight\.outputs\.dry_run == 'false'/);
});

test("TB-094 AC38: every release job runs only in hakienit/test-bench", () => {
  for (const [name, j] of Object.entries(release.jobs)) assert.ok(j.if?.startsWith("github.repository == 'hakienit/test-bench'"), `${name}: ${j.if}`);
});

test("TB-094 AC39: release runs of one tag never overlap and never cancel each other", () => {
  assert.match(release.concurrency.group, /inputs\.tag/);
  assert.match(release.concurrency.group, /github\.ref_name/);
  assert.equal(release.concurrency["cancel-in-progress"], "false");
});

test("TB-039 AC4: desktop-e2e installs without dependency scripts and runs only Electron's own install script", () => {
  const installs = runsOf(job(ci, "desktop-e2e")).filter((r) => /\binstall\b|install\.js/.test(r) && !r.startsWith("apt-get"));
  assert.deepEqual(installs, [
    "pnpm install --frozen-lockfile --ignore-scripts",
    'env -i PATH="$PATH" HOME="$HOME" node apps/desktop/node_modules/electron/install.js',
  ]);
});

test("TB-044 D1: Electron's install script runs under env -i with only PATH and HOME", () => {
  const step = runsOf(job(ci, "desktop-e2e")).find((r) => r.includes("electron/install.js"));
  const m = step.match(/^env -i((?: [A-Z0-9_]+="?\$\w+"?)+) node apps\/desktop\/node_modules\/electron\/install\.js$/);
  assert.ok(m, `no env -i before install.js: ${step}`);
  assert.deepEqual(m[1].trim().split(" ").map((a) => a.split("=")[0]), ["PATH", "HOME"]);
});

test("TB-039 AC5: desktop-e2e uses the container of check, and its last run step is the suite under xvfb-run", () => {
  assert.equal(job(ci, "desktop-e2e").container, job(ci, "check").container);
  const last = runsOf(job(ci, "desktop-e2e")).at(-1);
  assert.match(last, /^xvfb-run -a -s "-screen 0 1920x1080x24 -noreset" sh -c 'openbox >\/dev\/null 2>&1 & exec env -i /);
  assert.match(last, / pnpm test:e2e:desktop'$/);
});

test("TB-039 AC9: the suite runs under env -i and only the allowlisted names are passed", () => {
  const last = runsOf(job(ci, "desktop-e2e")).at(-1);
  const m = last.match(/ & exec env -i((?: [A-Z0-9_]+=\S*)+) pnpm test:e2e:desktop'$/);
  assert.ok(m, `no env -i before the suite: ${last}`);
  assert.deepEqual(m[1].trim().split(" ").map((a) => a.split("=")[0]), ["PATH", "HOME", "DISPLAY", "XAUTHORITY", "CI", "TB_E2E_NO_SANDBOX"]);
});

test("TB-039 AC9: desktop-e2e names no credential and sets only TB_E2E_NO_SANDBOX", () => {
  const e2e = job(ci, "desktop-e2e");
  assert.doesNotMatch(JSON.stringify(e2e), /TOKEN|SECRET|PASSWORD|secrets\.|github\.token/i);
  assert.deepEqual(e2e.env, { TB_E2E_NO_SANDBOX: "1" });
});

test("TB-039 AC10: TB_E2E_NO_SANDBOX is set only in the desktop-e2e env", () => {
  for (const [file, { doc }] of workflows) assert.equal(doc.env, undefined, `${file}: top-level env`);
  for (const [file, name, j] of allJobs) {
    if (file === "ci.yml" && name === "desktop-e2e") continue;
    assert.doesNotMatch(JSON.stringify(j), /TB_E2E_NO_SANDBOX/, `${file} ${name}`);
  }
});

// TB-066: the PERF: tier runs in its own workflow, so a red perf never touches the ci status.
test("TB-066: perf exists only in nightly.yml, and no ci.yml job names test:perf", () => {
  assert.deepEqual(allJobs.filter(([, name]) => name === "perf").map(([file]) => file), ["nightly.yml"]);
  for (const [name, j] of Object.entries(ci.jobs)) assert.doesNotMatch(JSON.stringify(j), /test:perf/, name);
});

test("TB-066: pnpm check and pnpm test never run the PERF: tier", () => {
  assert.equal(pkg.scripts["test:perf"], "pnpm -r --workspace-concurrency=1 --no-bail --if-present test:perf");
  for (const name of ["check", "test"]) assert.doesNotMatch(pkg.scripts[name], /perf/, name);
});

// TB-007: the Dockerfile builds on the exact Node version CI tests with. Reads only the FROM lines.
const fromLines = readFileSync(path("Dockerfile"), "utf8").match(/^FROM\s.*$/gim) ?? [];
const fromVersion = (line) => line.match(/^FROM node:(\d+\.\d+\.\d+)-bookworm-slim( AS \w+)?$/)?.[1];
const ciNodeVersion = () => job(ci, "check").container.match(/^node:(\d+\.\d+\.\d+)(?:@sha256:[0-9a-f]{64})?$/)?.[1];
const twoFroms = () => assert.equal(fromLines.length, 2, `FROM lines: ${fromLines}`);

test("TB-007 AC1: both FROM lines are node:x.y.z-bookworm-slim, no floating or partial tag", () => {
  twoFroms();
  for (const line of fromLines) assert.ok(fromVersion(line), `not node:x.y.z-bookworm-slim: ${line}`);
});

test("TB-007 AC2: the build stage and the final stage use the same image", () => {
  twoFroms();
  const image = (line) => line.replace(/ AS \w+$/, "");
  assert.equal(image(fromLines[0]), image(fromLines[1]));
});

test("TB-007 AC3: the Dockerfile Node version equals the container of the check job", () => {
  assert.ok(ciNodeVersion(), "check has no node:x.y.z container");
  twoFroms();
  for (const line of fromLines) assert.equal(fromVersion(line), ciNodeVersion(), line);
});

test("TB-007 AC4: the Dockerfile Node version is at least engines.node", () => {
  twoFroms();
  for (const line of fromLines) {
    assert.ok(fromVersion(line), `not node:x.y.z-bookworm-slim: ${line}`);
    assert.ok(atLeast(fromVersion(line).split(".").map(Number), engines), `${line} is older than engines.node ${engines}`);
  }
});

test("TB-009 AC6: packageManager is pnpm@9.15.9 with a sha512 hash", () => {
  assert.match(pkg.packageManager, /^pnpm@9\.15\.9\+sha512\.[0-9a-f]{128}$/);
});
