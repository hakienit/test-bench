import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

// shortcut: reads only the flow style this file uses, switch to a YAML parser if the file grows
const text = readFileSync(fileURLToPath(new URL("../.gitlab-ci.yml", import.meta.url)), "utf8");
const parts = text.split(/^([.\w-]+):/m); // [preamble, key, body, key, body, ...]
const blocks = new Map();
for (let i = 1; i < parts.length; i += 2) blocks.set(parts[i], parts[i + 1]);

const body = (job) => {
  assert.ok(blocks.has(job), `job ${job} missing`);
  return blocks.get(job);
};
const noComments = (s) => s.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
const readScript = (b) => b.match(/^  script:\n((?:    .*\n?|\s*\n)*)/m)?.[1];
const parentOf = (job) => body(job).match(/^  extends: (\S+)$/m)?.[1];
// A job's own value, else the one of the job it extends.
const inherited = (job, read) => read(body(job)) ?? (parentOf(job) && inherited(parentOf(job), read));
const needsOf = (job) => {
  const m = inherited(job, (b) => b.match(/^  needs: \[(.*)\]\s*$/m));
  assert.ok(m, `${job} has no flow-style needs`);
  return m[1].split(",").map((s) => s.trim());
};
const scriptOf = (job) =>
  inherited(job, (b) => {
    const script = readScript(b);
    return script && noComments(script);
  });
// The script entries as the shell sees them: a folded (>) or literal (|) block is one entry, so is a
// quoted scalar. Comments are dropped.
const itemsOf = (job) => {
  const items = [];
  for (const line of noComments(inherited(job, readScript) ?? "").split("\n")) {
    if (!line.trim()) continue;
    if (line.startsWith("    - ")) items.push({ head: line.slice(6).trim(), rest: [] });
    else items.at(-1).rest.push(line.trim());
  }
  return items.map(({ head, rest }) => {
    if (/^[>|][+-]?$/.test(head)) return rest.join(head[0] === ">" ? " " : "\n");
    const value = [head, ...rest].join(" ");
    if (/^"[\s\S]*"$/.test(value)) return JSON.parse(value);
    if (/^'[\s\S]*'$/.test(value)) return value.slice(1, -1).replaceAll("''", "'");
    return value;
  });
};
// `artifacts:` of a job, flow or block style: the dotenv file and the expire_in in days.
const artifactsOf = (job) => {
  const section = noComments(body(job)).split(/^  artifacts:/m)[1]?.split(/\n(?=  \S)/)[0].replace(/\s+/g, " ");
  assert.ok(section, `${job} has no artifacts`);
  const [, n, unit] = section.match(/expire_in:\s*(\d+)\s*(day|week|month|year)s?\b/) ?? [];
  return {
    dotenv: section.match(/dotenv:\s*([\w.-]+)/)?.[1],
    days: n && Number(n) * { day: 1, week: 7, month: 30, year: 365 }[unit],
    reports: /reports:/.test(section),
  };
};
const rulesOf = (job) => {
  const section = body(job).split(/^  rules:\n/m)[1]?.split(/^  \S/m)[0]; // up to the next job key
  assert.ok(section, `${job} has no rules`);
  const rules = [];
  for (const line of section.split("\n").filter((l) => l.trim() && !l.trim().startsWith("#"))) {
    const cond = line.match(/^    - if: (.+)$/);
    const when = line.match(/^      when: (\S+)$/);
    if (cond) rules.push({ cond: cond[1], when: "on_success" });
    else if (when && rules.length) rules.at(-1).when = when[1];
    else assert.fail(`${job}: unsupported rules line: ${line}`);
  }
  return rules;
};

// The hosted switch (top-level variable HOSTED_PIPELINE, "false" by default): ctx.hosted === false is the
// default pipeline, anything else is a pipeline with HOSTED_PIPELINE=true, which is what the tests below
// check unless they say otherwise.
const switchCond = '$HOSTED_PIPELINE != "true"';
const isSwitch = (rule) => rule.cond === switchCond && rule.when === "never";
// The first rule whose condition is true decides; undefined means the job is not in the pipeline.
const ruleFor = (job, ctx) => {
  const rule = rulesOf(job).find(({ cond }) => {
    if (cond === switchCond) return ctx.hosted === false;
    const tag = cond.match(/^\$CI_COMMIT_TAG =~ \/(.+)\/$/);
    if (tag) return Boolean(ctx.tag) && new RegExp(tag[1]).test(ctx.tag);
    if (cond === "$CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH") return ctx.defaultBranch === true;
    if (cond === '$CI_PIPELINE_SOURCE == "merge_request_event"') return ctx.mr === true;
    return assert.fail(`${job}: unsupported condition: ${cond}`);
  });
  return rule && rule.when !== "never" ? rule : undefined;
};
const tagCtx = (tag) => ({ tag });
const defaultBranchCtx = { defaultBranch: true };

test("AC1: deploy-production needs deploy-staging and build-image", () => {
  const needs = needsOf("deploy-production");
  assert.ok(needs.includes("deploy-staging"), `needs: ${needs}`);
  assert.ok(needs.includes("build-image"), `needs: ${needs}`);
});

test("AC2: no needs entry of deploy-production is optional", () => {
  const needs = needsOf("deploy-production");
  for (const entry of needs) assert.match(entry, /^[\w-]+$/, `unsupported needs entry: ${entry}`);
  assert.doesNotMatch(body("deploy-production"), /optional/);
});

for (const tag of ["v1.2.3", "v10.0.1"]) {
  test(`AC3: tag ${tag} that runs deploy-production also runs deploy-staging`, () => {
    assert.ok(ruleFor("deploy-production", tagCtx(tag)), "deploy-production should run");
    assert.ok(ruleFor("deploy-staging", tagCtx(tag)), "deploy-staging should run");
  });
}

test("AC4: tag v1.2.3-rc.1 runs deploy-staging but not deploy-production", () => {
  assert.equal(ruleFor("deploy-production", tagCtx("v1.2.3-rc.1")), undefined);
  assert.ok(ruleFor("deploy-staging", tagCtx("v1.2.3-rc.1")));
});

test("AC5: a default-branch commit without tag runs neither staging nor production", () => {
  assert.equal(ruleFor("deploy-staging", defaultBranchCtx), undefined);
  assert.equal(ruleFor("deploy-production", defaultBranchCtx), undefined);
});

test("AC6: deploy-production is manual for the tag v1.2.3", () => {
  assert.equal(ruleFor("deploy-production", tagCtx("v1.2.3")).when, "manual");
});

// TB-006 AC4: both deploy jobs pass the one build-image digest, never a tag built from the commit.
test("AC7 (TB-006 AC4): both deploy jobs use the .deploy script with the build-image DEPLOY_IMAGE", () => {
  for (const job of ["deploy-staging", "deploy-production"]) {
    assert.match(body(job), /^  extends: \.deploy$/m, `${job} must extend .deploy`);
    assert.doesNotMatch(body(job), /^  script:/m, `${job} must have no own script`);
    const calls = itemsOf(job).filter((i) => i.includes("deploy.sh"));
    assert.equal(calls.length, 1, `${job}: deploy.sh is called once`);
    assert.ok(calls[0].includes("deploy.sh $DEPLOY_IMAGE"), `${job}: ${calls[0]}`);
    assert.doesNotMatch(scriptOf(job), /CI_COMMIT_SHORT_SHA/, `${job} script`);
    assert.doesNotMatch(ownVariables(job), /DEPLOYED?_IMAGE/, `${job} must not set the dotenv variables`);
  }
  assert.doesNotMatch(scriptOf(".deploy"), /CI_COMMIT_SHORT_SHA/);
});

test("TB-006 AC5: .deploy needs build-image with its artifacts, deploy-production also deploy-staging", () => {
  assert.ok(needsOf(".deploy").includes("build-image"), `needs: ${needsOf(".deploy")}`);
  assert.doesNotMatch(noComments(body(".deploy")), /artifacts:\s*false/);
  assert.doesNotMatch(noComments(body("deploy-production")), /artifacts:\s*false/);
  assert.deepEqual([...needsOf("deploy-staging")], ["build-image"]);
  assert.deepEqual([...needsOf("deploy-production")].sort(), ["build-image", "deploy-staging"]);
});

test("AC8: deploy-staging is manual for the tag v1.2.3", () => {
  assert.equal(ruleFor("deploy-staging", tagCtx("v1.2.3")).when, "manual");
});

// Allowlists: a key nobody listed (allow_failure, before_script, default, include ...) can change what
// "deploy-staging succeeded" means. AC7 pins `extends: .deploy` and .deploy has no `extends`, so no
// other template is inherited.
const deployKeys = ["extends", "needs", "resource_group", "environment", "variables", "rules"];
const allowedKeys = {
  "deploy-staging": deployKeys,
  "deploy-production": deployKeys,
  ".deploy": ["stage", "image", "needs", "script", "artifacts"],
};
// An indent-2 line that is not `key:` (quoted key, `key :`) stays whole and fails the allowlist.
const keysOf = (job) =>
  body(job)
    .split("\n")
    .filter((l) => /^  \S/.test(l) && !l.startsWith("  #"))
    .map((l) => l.match(/^  ([\w-]+):/)?.[1] ?? l);

test("guard: deploy-staging is never allowed to fail", () => {
  assert.doesNotMatch(text, /^["']?(default|include|workflow)["']?\s*:/m);
  for (const [job, allowed] of Object.entries(allowedKeys)) {
    for (const key of keysOf(job)) assert.ok(allowed.includes(key), `${job}: key not allowed: ${key}`);
    assert.doesNotMatch(body(job), /allow_failure|<<:|(^|[\s[{,])[&*]\w/m, `${job}: allow_failure, anchor or alias`);
  }
});

// TB-002: one smoke job after each deploy job, same environment, same lock, no credentials.
const envs = { dev: "DEV_URL", staging: "STG_URL", production: "PROD_URL" };
const resourceGroupOf = (job) => body(job).match(/^  resource_group: (\S+)$/m)?.[1];
const ownRules = (job) => rulesOf(job).filter((r) => !isSwitch(r)); // without the hosted switch rule
const bareRules = (job) => ownRules(job).map((r) => r.cond);
const smokeJobs = [".smoke", ...Object.keys(envs).map((env) => `smoke-${env}`)];

test("TB-002 AC1: stages end with smoke, after deploy", () => {
  assert.equal(text.match(/^stages: \[(.*)\]\s*$/m)?.[1], "test, image, deploy, smoke");
});

for (const [env, urlVariable] of Object.entries(envs)) {
  const smokeJob = `smoke-${env}`;
  const deployJob = `deploy-${env}`;

  test(`TB-002 AC1: ${smokeJob} extends .smoke and needs exactly ${deployJob}`, () => {
    assert.match(body(smokeJob), /^  extends: \.smoke$/m);
    assert.deepEqual(needsOf(smokeJob), [deployJob]);
  });

  test(`TB-002 AC1: ${smokeJob} has the deploy rule's condition, no when, so it starts by itself`, () => {
    assert.deepEqual(bareRules(smokeJob), bareRules(deployJob));
    assert.equal(rulesOf(smokeJob).filter((r) => r.when !== "on_success").length, 1, "only the switch rule has a when");
    assert.doesNotMatch(body(smokeJob).replace(/^      when: never\n/m, ""), /^\s+when:/m, "no when key");
    for (const rule of ownRules(smokeJob)) assert.equal(rule.when, "on_success");
  });

  test(`TB-002 AC1: ${smokeJob} runs in the pipelines where ${deployJob} runs, and in no other`, () => {
    const contexts = [defaultBranchCtx, ...["v1.2.3", "v1.2.3-rc.1", "v10.0.1", "v1.2", "release-1"].map(tagCtx), {}];
    for (const ctx of contexts) {
      assert.equal(Boolean(ruleFor(smokeJob, ctx)), Boolean(ruleFor(deployJob, ctx)), JSON.stringify(ctx));
    }
  });

  test(`TB-002 AC2: ${smokeJob} depends on ${deployJob} with no optional, so a failed deploy skips it`, () => {
    assert.match(body(smokeJob), /^  needs: \[[\w-]+\]\s*$/m);
    assert.doesNotMatch(body(smokeJob), /optional|when:\s*(always|on_failure)/);
  });

  test(`TB-002 AC3: ${smokeJob} shares the resource_group of ${deployJob}`, () => {
    assert.ok(resourceGroupOf(deployJob), `${deployJob} has a resource_group`);
    assert.equal(resourceGroupOf(smokeJob), resourceGroupOf(deployJob));
  });

  test(`TB-002 AC4: ${smokeJob} reads ${urlVariable}`, () => {
    assert.match(body(smokeJob), new RegExp(`^    SMOKE_URL_VARIABLE: ${urlVariable}$`, "m"));
  });
}

test("TB-002 AC1: .smoke is a node job in the smoke stage that runs the smoke script on the named variable", () => {
  assert.match(body(".smoke"), /^  stage: smoke$/m);
  assert.match(body(".smoke"), /^  image: node:\S+$/m); // exact tag: TB-005 AC11
  assert.deepEqual(scriptOf(".smoke").split("\n").map((l) => l.trim()).filter(Boolean), [
    '- node scripts/smoke.mjs "$SMOKE_URL_VARIABLE"',
  ]);
});

// The smoke job must not be able to pass or soften by a stray key (allow_failure, before_script, needs
// of another job, extra variables with credentials).
test("TB-002 AC13: smoke jobs use only listed keys, no allow_failure, anchors or aliases", () => {
  const smokeKeys = ["extends", "needs", "resource_group", "variables", "rules"];
  const allowed = { ".smoke": ["stage", "image", "script"] };
  for (const env of Object.keys(envs)) allowed[`smoke-${env}`] = smokeKeys;
  for (const [job, keys] of Object.entries(allowed)) {
    for (const key of keysOf(job)) assert.ok(keys.includes(key), `${job}: key not allowed: ${key}`);
    assert.doesNotMatch(body(job), /allow_failure|<<:|(^|[\s[{,])[&*]\w/m, `${job}: allow_failure, anchor or alias`);
  }
  for (const env of Object.keys(envs)) {
    const vars = body(`smoke-${env}`).split(/^  variables:\n/m)[1].split(/^  \S/m)[0];
    assert.deepEqual(vars.split("\n").filter((l) => l.trim()).map((l) => l.trim().split(":")[0]), ["SMOKE_URL_VARIABLE"]);
  }
});

test("TB-002 AC13: no job rolls back, and deploy.sh only ever gets the build-image digest", () => {
  const lines = noComments(text).split("\n");
  for (const job of smokeJobs) {
    const code = noComments(body(job));
    assert.doesNotMatch(code, /rollback|previous|CI_COMMIT_BEFORE_SHA/i, `${job} rolls back`);
  }
  const deployCalls = lines.filter((l) => l.includes("deploy.sh"));
  assert.equal(deployCalls.length, 1, "deploy.sh is called once, by .deploy");
  assert.ok(deployCalls[0].includes("deploy.sh $DEPLOY_IMAGE"), deployCalls[0]);
  assert.doesNotMatch(deployCalls[0], /CI_COMMIT_SHORT_SHA/);
  assert.ok(scriptOf(".deploy").includes("deploy.sh"));
  for (const env of Object.keys(envs)) assert.doesNotMatch(body(`smoke-${env}`), /deploy\.sh/);
});

test("TB-002: deploy-production still needs exactly build-image and deploy-staging", () => {
  assert.deepEqual([...needsOf("deploy-production")].sort(), ["build-image", "deploy-staging"]);
});

// TB-005: each job sees only the secrets it uses. Reads only `script` and `variables` (comments removed),
// because a comment above one job falls inside the block of the job before it.
const engines = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")).engines.node;
// [major, minor, patch] against an engines range such as ">=24.15": equal counts as at least.
const atLeast = (version, range) => {
  const minimum = range.match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/).slice(1).map((n) => Number(n ?? 0));
  const at = version.findIndex((n, i) => n !== minimum[i]);
  return at < 0 || version[at] > minimum[at];
};
const jobs = [...blocks.keys()].filter((job) => !["stages", "variables"].includes(job));
const deployJobs = ["deploy-dev", "deploy-staging", "deploy-production"];
const ownScript = (job) => noComments(readScript(body(job)) ?? "");
const ownVariables = (job) => noComments(body(job).split(/^  variables:\n/m)[1]?.split(/^  \S/m)[0] ?? "");
const chainOf = (job) => [job, ...(parentOf(job) ? chainOf(parentOf(job)) : [])];
// script and variables of the job and of every job it extends
const configOf = (job) => chainOf(job).map((j) => `${ownScript(j)}\n${ownVariables(j)}`).join("\n");
const environmentOf = (job) => {
  const code = noComments(body(job));
  const at = code.search(/^  environment:/m);
  if (at < 0) return {};
  const entry = code.slice(at).split(/\n(?=  \S)/)[0]; // the key and its deeper lines
  return {
    name: entry.match(/\bname:\s*([\w-]+)/)?.[1] ?? entry.match(/^  environment:\s*([\w-]+)\s*$/)?.[1],
    action: entry.match(/\baction:\s*([\w-]+)/)?.[1],
  };
};
const installLinesOf = (job) => ownScript(job).split("\n").filter((l) => /\bpnpm (install|i)\b/.test(l));

for (const [ac, job] of [["AC1", "check"], ["AC2", "visual"], ["perf", "perf"]]) {
  test(`TB-005 ${ac}: every pnpm install line of ${job} has --ignore-scripts`, () => {
    const lines = installLinesOf(job);
    assert.ok(lines.length > 0, `${job} has no pnpm install line`);
    for (const line of lines) assert.match(line, /(^|\s)--ignore-scripts(\s|$)/, line);
  });
}

test("TB-005 AC5: no job outside the deploy jobs names an _AZURE_ or _VM_ variable", () => {
  for (const job of jobs.filter((j) => !deployJobs.includes(j) && j !== ".deploy")) {
    assert.doesNotMatch(configOf(job), /_AZURE_|_VM_/, job);
  }
  // .deploy gets its values from the deploy jobs under neutral names, never from one environment's prefix
  assert.doesNotMatch(configOf(".deploy"), /\b(DEV|STG|PROD)_/);
});

for (const [job, prefix] of [["deploy-dev", "DEV_"], ["deploy-staging", "STG_"], ["deploy-production", "PROD_"]]) {
  test(`TB-005 AC6: ${job} maps only ${prefix} names`, () => {
    const names = [...ownVariables(job).matchAll(/\$\{?(\w+)/g)].map((m) => m[1]);
    assert.ok(names.length > 0, `${job} maps no variable`);
    for (const name of names) assert.ok(name.startsWith(prefix), `${job}: ${name}`);
    assert.doesNotMatch(ownScript(job), /\$\{?\w*(DEV|STG|PROD)_/, `${job} script names a prefixed variable`);
  });
}

test("TB-005 AC7: only build-image names ACR_USERNAME or ACR_PASSWORD", () => {
  const named = jobs.filter((job) => /ACR_(USERNAME|PASSWORD)/.test(`${ownScript(job)}\n${ownVariables(job)}`));
  assert.deepEqual(named, ["build-image"]);
});

test("TB-005 AC8: build-image declares environment registry without a deployment, deploy jobs their own", () => {
  const registry = environmentOf("build-image");
  assert.equal(registry.name, "registry");
  assert.ok(["access", "prepare"].includes(registry.action), `action: ${registry.action}`);
  for (const [job, name] of [["deploy-dev", "dev"], ["deploy-staging", "staging"], ["deploy-production", "production"]]) {
    assert.equal(environmentOf(job).name, name, job);
  }
});

// An environment-scoped secret reaches every job that names the environment, `action: access` or `verify`
// included, so only these jobs may declare `environment:`, own or inherited.
test("TB-005 AC8: no job but build-image and the deploy jobs declares an environment, extends included", () => {
  const withEnvironment = (j) => /^  ["']?environment["']?\s*:/m.test(noComments(body(j)));
  for (const job of jobs.filter((j) => !["build-image", ...deployJobs].includes(j))) {
    for (const j of chainOf(job)) assert.ok(!withEnvironment(j), `${job} declares an environment (in ${j})`);
  }
});

test("TB-005 AC8: build-image names only registry, each deploy job only its own environment", () => {
  const namesOf = (job) => chainOf(job).map((j) => environmentOf(j).name).filter(Boolean);
  assert.deepEqual(namesOf("build-image"), ["registry"]);
  for (const [job, name] of [["deploy-dev", "dev"], ["deploy-staging", "staging"], ["deploy-production", "production"]]) {
    assert.deepEqual(namesOf(job), [name], job);
  }
});

test("TB-005 AC9: check, policy, perf and smoke jobs name no ACR_, _AZURE_ or _VM_ variable", () => {
  for (const job of ["check", "policy", "perf", ...smokeJobs]) assert.doesNotMatch(configOf(job), /ACR_|_AZURE_|_VM_/, job);
});

test("TB-005 AC9: smoke jobs name no environment variable but DEV_URL, STG_URL, PROD_URL", () => {
  for (const job of smokeJobs) {
    const named = [...configOf(job).matchAll(/\b(?:DEV|STG|PROD)_\w+/g)].map((m) => m[0]);
    for (const name of named) assert.ok(Object.values(envs).includes(name), `${job}: ${name}`);
  }
});

test("TB-005 AC10: every image and service has an exact version or a digest", () => {
  const code = noComments(text);
  assert.doesNotMatch(code, /^\s+(image|services):\s*$/m, "block-style image or services is not read by this test");
  const refs = [
    ...[...code.matchAll(/^\s+image: (\S+)\s*$/gm)].map((m) => m[1]),
    ...[...code.matchAll(/^\s+services: \[(.*)\]\s*$/gm)].flatMap((m) => m[1].split(",").map((s) => s.trim())),
  ];
  assert.ok(refs.length >= 6, `images and services read: ${refs}`);
  for (const ref of refs) {
    const tag = ref.match(/:([^:/@]+)$/)?.[1];
    assert.ok(/@sha256:[0-9a-f]{64}$/.test(ref) || /^v?\d+\.\d+\.\d+/.test(tag ?? ""), `no exact version or digest: ${ref}`);
  }
});

test("TB-005 AC11: check, policy and .smoke use the same node image, exact and at least engines.node", () => {
  const images = ["check", "policy", ".smoke"].map((job) => body(job).match(/^  image: (\S+)\s*$/m)?.[1]);
  assert.ok(images[0], "check has no image");
  assert.deepEqual(images, [images[0], images[0], images[0]]);
  const version = images[0].match(/^node:(\d+)\.(\d+)\.(\d+)(@sha256:[0-9a-f]{64})?$/);
  assert.ok(version, `not node:x.y.z: ${images[0]}`);
  assert.ok(atLeast(version.slice(1, 4).map(Number), engines), `${images[0]} is older than engines.node ${engines}`);
  for (const job of ["check", "policy"]) assert.doesNotMatch(body(job), /(^|[\s[{,])[&*]\w/m, `${job}: anchor or alias`);
});

// TB-006: every deploy job deploys the one digest build-image resolved, and passes only on the exact
// success line. build-image writes the digest to a dotenv report; these tests only read the YAML. The
// shell lines of build-image and .deploy run in scripts/deploy-sh.test.mjs.
const buildItems = () => itemsOf("build-image");
const buildScript = () => buildItems().join("\n");
const deployItems = () => itemsOf(".deploy");
const indexOfItem = (items, pattern) => items.findIndex((i) => pattern.test(i));
const gateLine = () => deployItems().find((i) => i.includes("DEPLOY_IMAGE") && /exit 1/.test(i) && !i.includes("DEPLOYED_IMAGE"));
const rerunLine = () => deployItems().find((i) => i.includes("DEPLOYED_IMAGE") && /exit 1/.test(i));

test("TB-006 AC1: build-image writes DEPLOY_IMAGE=<registry>/test-bench@<digest> to build.env, a dotenv artifact", () => {
  const code = buildScript();
  assert.match(code, /write_image_env\(\)\s*\{/, "function write_image_env");
  assert.match(code, /DEPLOY_IMAGE=\$IMAGE@/, "value is $IMAGE@<digest>");
  assert.match(code, />\s*build\.env/, "written to build.env");
  const artifacts = artifactsOf("build-image");
  assert.ok(artifacts.reports);
  assert.equal(artifacts.dotenv, "build.env");
});

test("TB-006 AC2: the reuse path writes build.env too, and the last script line does for a fresh push", () => {
  const items = buildItems();
  const reuse = items.find((i) => i.includes("docker manifest inspect"));
  assert.match(reuse, /then\s+write_image_env\s*\|\|\s*exit 1;\s*exit 0;\s*fi\s*$/, reuse);
  assert.ok(indexOfItem(items, /write_image_env\(\)/) <= items.indexOf(reuse), "function defined before the reuse check");
  assert.equal(items.at(-1).trim(), "write_image_env");
  const push = indexOfItem(items, /docker push "\$IMAGE:\$CI_COMMIT_SHORT_SHA"/);
  assert.ok(push >= 0 && push < items.length - 1, "the digest is resolved after the push");
});

test("TB-006 AC22: both dotenv artifacts are kept at least 90 days", () => {
  for (const [job, dotenv] of [["build-image", "build.env"], [".deploy", "deployed.env"]]) {
    const artifacts = artifactsOf(job);
    assert.ok(artifacts.reports, `${job}: artifacts:reports`);
    assert.equal(artifacts.dotenv, dotenv, job);
    assert.ok(artifacts.days >= 90, `${job}: expire_in is ${artifacts.days} days`);
  }
});

test("TB-006 AC18: .deploy runs the exact-line check on the requested image, no grep of DEPLOY OK", () => {
  assert.doesNotMatch(scriptOf(".deploy"), /grep/);
  assert.doesNotMatch(scriptOf(".deploy"), /DEPLOY OK/);
  const items = deployItems();
  const run = indexOfItem(items, /az vm run-command invoke/);
  const check = indexOfItem(items, /check-deploy-output\.sh/);
  assert.match(items[run], /--scripts "\/opt\/test-bench\/deploy\.sh \$DEPLOY_IMAGE"/);
  assert.match(items[run], /\|\s*tee deploy\.log\s*$/);
  assert.equal(items[check].trim(), 'sh scripts/check-deploy-output.sh deploy.log "$DEPLOY_IMAGE"');
  assert.ok(check > run, "check runs after the deploy");
});

test("TB-006: .deploy script order: image refusal, rerun guard, az login, deploy, check, deployed.env", () => {
  const items = deployItems();
  const order = [
    items.indexOf(gateLine()),
    items.indexOf(rerunLine()),
    indexOfItem(items, /^az login\b/),
    indexOfItem(items, /az vm run-command invoke/),
    indexOfItem(items, /check-deploy-output\.sh/),
    indexOfItem(items, /^echo "DEPLOYED_IMAGE=\$DEPLOY_IMAGE" > deployed\.env$/),
  ];
  assert.ok(order.every((n) => n >= 0), `missing step: ${order}`);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), `wrong order: ${order}`);
  assert.equal(new Set(order).size, order.length);
});

// TB-007: the Dockerfile builds on the exact Node version CI tests with. Reads only the FROM lines.
const fromLines = readFileSync(fileURLToPath(new URL("../Dockerfile", import.meta.url)), "utf8").match(/^FROM\s.*$/gim) ?? [];
const fromVersion = (line) => line.match(/^FROM node:(\d+\.\d+\.\d+)-bookworm-slim( AS \w+)?$/)?.[1];
const ciNodeVersion = () => body("check").match(/^  image: node:(\d+\.\d+\.\d+)(?:@sha256:[0-9a-f]{64})?\s*$/m)?.[1];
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

test("TB-007 AC3: the Dockerfile Node version equals the image of the check job", () => {
  assert.ok(ciNodeVersion(), "check has no node:x.y.z image");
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

// TB-009: build-image reaches its dind service over TLS, and corepack checks the pnpm download.
const buildVariable = (name) => ownVariables("build-image").match(new RegExp(`^ +${name}: *(.*?) *$`, "m"))?.[1];

test("TB-009 AC1: build-image DOCKER_HOST is tcp://docker:2376 and no line of the file has 2375", () => {
  assert.equal(buildVariable("DOCKER_HOST"), "tcp://docker:2376");
  assert.doesNotMatch(text, /2375/);
});

test('TB-009 AC2: build-image DOCKER_TLS_CERTDIR is the quoted string "/certs"', () => {
  assert.equal(buildVariable("DOCKER_TLS_CERTDIR"), '"/certs"');
});

test('TB-009 AC3: build-image DOCKER_TLS_VERIFY is the quoted string "1"', () => {
  assert.equal(buildVariable("DOCKER_TLS_VERIFY"), '"1"');
});

test('TB-009 AC4: build-image DOCKER_CERT_PATH is "/certs/client"', () => {
  assert.equal(buildVariable("DOCKER_CERT_PATH"), '"/certs/client"');
});

test("TB-009 AC6: packageManager is pnpm@9.15.9 with a sha512 hash", () => {
  const { packageManager } = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"));
  assert.match(packageManager, /^pnpm@9\.15\.9\+sha512\.[0-9a-f]{128}$/);
});

// TB-031: the desktop installers are built and uploaded in tag pipelines only (ADR 0019). Read from the YAML only;
// the commands run in scripts/desktop-release.test.mjs and scripts/desktop-package.test.mjs.
const desktopJobs = ["desktop-linux", "desktop-windows", "desktop-upload"];
const desktopBuilds = ["desktop-linux", "desktop-windows"];
const desktopKeys = ["stage", "image", "needs", "script", "artifacts", "rules", "variables"];

test("TB-031 AC2: the three desktop jobs run for v1.2.3, v0.1.0 and v1.2.3-rc.1, on success, and in no other pipeline", () => {
  const contexts = [defaultBranchCtx, {}, ...["v1.2", "release-1", "v1.2.3-beta.1", "v1.2.3-rc", "v1.2.3-rc.", "1.2.3", "v1.2.3.4"].map(tagCtx)];
  for (const job of desktopJobs) {
    assert.deepEqual(bareRules(job), [String.raw`$CI_COMMIT_TAG =~ /^v\d+\.\d+\.\d+(-rc\.\d+)?$/`], `${job}: the one rule`);
    for (const tag of ["v1.2.3", "v0.1.0", "v1.2.3-rc.1"]) {
      assert.equal(ruleFor(job, tagCtx(tag))?.when, "on_success", `${job} for ${tag}`);
    }
    for (const ctx of contexts) assert.equal(ruleFor(job, ctx), undefined, `${job} must not run for ${JSON.stringify(ctx)}`);
  }
});

test("TB-031 AC2: desktop-upload needs exactly both builds, each build needs exactly check, stages as before", () => {
  assert.deepEqual([...needsOf("desktop-upload")].sort(), desktopBuilds);
  for (const job of desktopBuilds) assert.deepEqual(needsOf(job), ["check"], job);
  assert.equal(text.match(/^stages: \[(.*)\]\s*$/m)?.[1], "test, image, deploy, smoke");
  assert.match(body("desktop-upload"), /^  stage: deploy$/m);
  for (const job of desktopBuilds) assert.match(body(job), /^  stage: image$/m, job);
});

test("TB-031 AC2: desktop jobs use only listed keys, no allow_failure, when, environment, anchor or alias", () => {
  for (const job of desktopJobs) {
    for (const key of keysOf(job)) assert.ok(desktopKeys.includes(key), `${job}: key not allowed: ${key}`);
    assert.doesNotMatch(noComments(body(job)), /allow_failure|<<:|(^|[\s[{,])[&*]\w|^\s*when:|^  environment:/m, `${job}: allow_failure, when, environment, anchor or alias`);
    for (const rule of rulesOf(job)) assert.equal(rule.when, "on_success", job);
    assert.match(body(job), /^  image: \S+\s*$/m, `${job}: image`);
  }
});

test("TB-031 AC2: desktop jobs hold no secret: no ACR_, _AZURE_, _VM_, GITLAB_TOKEN, no variable but non-secret ones", () => {
  for (const job of desktopJobs) {
    assert.doesNotMatch(configOf(job), /ACR_|_AZURE_|_VM_|GITLAB_TOKEN/, job);
    assert.doesNotMatch(noComments(body(job)), /GITLAB_TOKEN|PRIVATE-TOKEN/, job);
    // The predefined CI_JOB_TOKEN is the only token a job may name; the upload reads it from the environment.
    for (const [name] of noComments(body(job)).matchAll(/\b\w*(TOKEN|SECRET|PASSWORD|PASSPHRASE)\w*/g)) assert.equal(name, "CI_JOB_TOKEN", `${job}: ${name}`);
    assert.doesNotMatch(ownVariables(job), /TOKEN|SECRET|PASSWORD|KEY/i, `${job}: variables`);
  }
});

test("TB-031 AC2: the images are exact: node:24.22.1 for linux and upload, a digest-pinned Wine image for windows", () => {
  const imageOf = (job) => body(job).match(/^  image: (\S+)\s*$/m)?.[1];
  assert.equal(imageOf("desktop-linux"), "node:24.22.1");
  assert.equal(imageOf("desktop-upload"), "node:24.22.1");
  assert.match(imageOf("desktop-windows"), /@sha256:[0-9a-f]{64}$/);
  assert.match(imageOf("desktop-windows"), /wine/i);
  assert.match(noComments(body("desktop-windows")), /24\.22\.1/, "Node 24.22.1 in the Windows job");
});

for (const [job, target, artifact] of [
  ["desktop-linux", "linux-x64", "apps/desktop/dist/app/test-bench-*-linux-x64.deb"],
  ["desktop-windows", "win32-x64", "apps/desktop/dist/app/test-bench-*-windows-x64-setup.exe"],
]) {
  test(`TB-031 AC5: ${job} installs without scripts, runs the release check, then builds the ${target} installer`, () => {
    const items = itemsOf(job);
    const install = indexOfItem(items, /^pnpm install --frozen-lockfile --ignore-scripts$/);
    const check = indexOfItem(items, /^node scripts\/desktop-release\.mjs check --tag "\$CI_COMMIT_TAG"$/);
    const pack = indexOfItem(items, /^node scripts\/desktop-package\.mjs .*--installer/);
    assert.ok(indexOfItem(items, /^corepack enable$/) >= 0, "corepack enable");
    assert.ok(install > 0 && check > install && pack > check, `order install, check, package: ${install}, ${check}, ${pack}`);
    assert.match(items[pack], new RegExp(`--target ${target}(\\s|$)`), items[pack]);
    assert.match(items[pack], /--label "\$\{CI_COMMIT_TAG#v\}"/, items[pack]);
    for (const line of installLinesOf(job)) assert.match(line, /(^|\s)--ignore-scripts(\s|$)/, line);
  });

  test(`TB-031 AC1: ${job} keeps only ${artifact} for 30 days`, () => {
    const section = noComments(body(job)).split(/^  artifacts:/m)[1]?.split(/\n(?=  \S)/)[0].replace(/\s+/g, " ");
    assert.ok(section, `${job} has no artifacts`);
    const escaped = artifact.replaceAll(".", "\\.").replaceAll("*", "\\*");
    assert.match(section, new RegExp(`paths:\\s*\\[\\s*${escaped}\\s*\\]|- ${escaped}`));
    assert.equal(artifactsOf(job).days, 30);
  });
}

test("TB-031 AC1: desktop-upload publishes with the tag it runs for and the directory the builds wrote", () => {
  const items = itemsOf("desktop-upload");
  assert.deepEqual(items.filter((i) => i.includes("desktop-release.mjs")), ['node scripts/desktop-release.mjs upload --tag "$CI_COMMIT_TAG" --dir apps/desktop/dist/app']);
  assert.doesNotMatch(noComments(body("desktop-upload")), /artifacts:\s*false/);
});

// TB-066: `perf` runs the PERF: tests that `pnpm check` skips. It is the one job allowed to fail, nothing needs it, and it
// never runs for a tag.
test("TB-066: perf is the only job with allow_failure: true, and no job needs it", () => {
  for (const job of jobs) {
    const code = noComments(body(job));
    if (job === "perf") assert.match(code, /^  allow_failure: true$/m);
    else assert.doesNotMatch(code, /allow_failure/, `${job} must not allow failure`);
    const needs = code.match(/^  needs:(.*)$/m);
    if (needs) assert.ok(/^\s*\[/.test(needs[1]) && !/\bperf\b/.test(needs[1]), `${job} needs: ${needs[1]}`);
  }
  assert.doesNotMatch(noComments(text), /^\s+needs:\s*$/m, "block-style needs is not read by this test");
});

test("TB-066: perf runs by itself in scheduled pipelines, by hand on a branch, never for a tag", () => {
  assert.deepEqual(rulesOf("perf"), [
    { cond: "$CI_COMMIT_TAG", when: "never" },
    { cond: '$CI_PIPELINE_SOURCE == "schedule"', when: "on_success" },
    { cond: "$CI_COMMIT_BRANCH", when: "manual" },
  ]);
  assert.deepEqual(keysOf("perf"), ["image", "allow_failure", "script", "rules"]);
  assert.deepEqual(itemsOf("perf").slice(-1), ["eatmydata pnpm test:perf"]);
});

test("TB-066: pnpm check and pnpm test never run the PERF: tier", () => {
  const { scripts } = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"));
  assert.equal(scripts["test:perf"], "pnpm -r --workspace-concurrency=1 --no-bail --if-present test:perf");
  for (const name of ["check", "test"]) assert.doesNotMatch(scripts[name], /perf/, name);
  for (const job of jobs.filter((j) => j !== "perf")) assert.doesNotMatch(configOf(job), /test:perf/, job);
});

// Hosted switch: no hosted stack is deployed, so the default pipeline runs only check, visual (manual), perf (scheduled
// or manual), policy (merge requests), desktop-e2e (merge requests, default branch) and the desktop jobs. The jobs above are checked with the switch on (ruleFor without ctx.hosted).
const hostedJobs = ["build-image", "deploy-dev", "deploy-staging", "deploy-production", "smoke-dev", "smoke-staging", "smoke-production"];
const alwaysJobs = ["policy", "check", "visual", "perf", "desktop-e2e", ...desktopJobs];
const hostedTemplates = [".deploy", ".smoke"];

test("hosted switch: HOSTED_PIPELINE defaults to the string \"false\" at the top level", () => {
  assert.match(text, /^variables:\n  HOSTED_PIPELINE: "false"\n(?!  )/m);
  assert.equal(text.match(/^\s*HOSTED_PIPELINE:/gm).length, 1, "defined once");
});

test("hosted switch: every job of the file is a listed hosted job, a hosted template or an always-on job", () => {
  assert.deepEqual([...jobs].sort(), [...hostedJobs, ...hostedTemplates, ...alwaysJobs].sort());
});

test("hosted switch: every hosted job has the never-rule first, and only the hosted jobs name the switch", () => {
  for (const job of hostedJobs) {
    const [first, ...rest] = rulesOf(job);
    assert.deepEqual(first, { cond: switchCond, when: "never" }, `${job}: first rule`);
    assert.ok(rest.length > 0 && !rest.some((r) => r.cond.includes("HOSTED_PIPELINE")), `${job}: one switch rule`);
  }
  for (const job of [...alwaysJobs, ...hostedTemplates]) assert.doesNotMatch(noComments(body(job)), /HOSTED_PIPELINE/, job);
});

test("hosted switch: with the default no hosted job is in any pipeline, check and the desktop jobs are unchanged", () => {
  const off = (ctx) => ({ ...ctx, hosted: false });
  const contexts = [defaultBranchCtx, {}, ...["v1.2.3", "v1.2.3-rc.1", "release-1"].map(tagCtx)];
  for (const ctx of contexts) {
    for (const job of hostedJobs) assert.equal(ruleFor(job, off(ctx)), undefined, `${job} for ${JSON.stringify(ctx)}`);
    for (const job of desktopJobs) assert.equal(Boolean(ruleFor(job, off(ctx))), Boolean(ruleFor(job, ctx)), job);
  }
  // with the switch on the hosted jobs run as before
  assert.ok(ruleFor("build-image", defaultBranchCtx) && ruleFor("deploy-dev", defaultBranchCtx));
  assert.ok(ruleFor("deploy-production", tagCtx("v1.2.3")));
});

test("hosted switch: no job outside the hosted path needs a hosted job, and the desktop jobs need only check", () => {
  for (const job of [...alwaysJobs, ...hostedTemplates.slice(1)]) {
    if (!/^  needs:/m.test(body(job))) continue;
    for (const need of needsOf(job)) assert.ok(!hostedJobs.includes(need), `${job} needs hosted job ${need}`);
  }
  for (const job of desktopBuilds) assert.deepEqual(needsOf(job), ["check"], job);
  assert.deepEqual(needsOf("desktop-upload").sort(), desktopBuilds);
});

// TB-039: the Electron suites run on every merge request and default-branch pipeline on Linux under xvfb, with no secret and no way to be skipped.
const e2eKeys = ["image", "variables", "script", "artifacts", "rules"];
// The suite runs under `env -i`: appEnv copies the job environment into the app, so only these names are passed.
const e2eAllowed = ["PATH", "HOME", "DISPLAY", "XAUTHORITY", "CI", "TB_E2E_NO_SANDBOX"];
const e2eRun = () => itemsOf("desktop-e2e").at(-1);

test("TB-044 D1: desktop-e2e runs in merge request and default-branch pipelines, on success, never for a tag", () => {
  assert.deepEqual(rulesOf("desktop-e2e"), [
    { cond: '$CI_PIPELINE_SOURCE == "merge_request_event"', when: "on_success" },
    { cond: "$CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH", when: "on_success" },
  ]);
  assert.equal(ruleFor("desktop-e2e", defaultBranchCtx)?.when, "on_success");
  for (const tag of ["v1.2.3", "v1.2.3-rc.1"]) assert.equal(ruleFor("desktop-e2e", tagCtx(tag)), undefined, tag);
});

test("TB-039 AC8: desktop-e2e has only the contract keys and is never allowed to fail", () => {
  assert.deepEqual(keysOf("desktop-e2e"), e2eKeys);
  assert.doesNotMatch(noComments(body("desktop-e2e")), /allow_failure|when: *manual|environment|<<:|(^|[\s[{,])[&*]\w/m);
});

test("TB-039 AC8: desktop-e2e keeps the report and results, also when the job fails", () => {
  const section = noComments(body("desktop-e2e")).split(/^  artifacts:/m)[1].split(/\n(?=  \S)/)[0];
  assert.match(section, /when: always/);
  assert.match(section, /paths: \[apps\/desktop\/playwright-report\/, apps\/desktop\/test-results\/\]/);
  assert.equal(artifactsOf("desktop-e2e").days, 14);
});

test("TB-039 AC5: desktop-e2e uses the image of check", () => {
  const image = (job) => body(job).match(/^  image: (\S+)$/m)?.[1];
  assert.ok(image("check"));
  assert.equal(image("desktop-e2e"), image("check"));
});

test("TB-039 AC4: desktop-e2e installs without dependency scripts and runs only Electron's own install script", () => {
  const installs = itemsOf("desktop-e2e").filter((i) => /\binstall\b|install\.js/.test(i) && !i.startsWith("apt-get"));
  assert.deepEqual(installs, [
    "pnpm install --frozen-lockfile --ignore-scripts",
    'env -i PATH="$PATH" HOME="$HOME" node apps/desktop/node_modules/electron/install.js',
  ]);
});

test("TB-044 D1: Electron's install script runs under env -i with only PATH and HOME", () => {
  const step = itemsOf("desktop-e2e").find((i) => i.includes("electron/install.js"));
  const m = step.match(/^env -i((?: [A-Z0-9_]+="?\$\w+"?)+) node apps\/desktop\/node_modules\/electron\/install\.js$/);
  assert.ok(m, `no env -i before install.js: ${step}`);
  assert.deepEqual(m[1].trim().split(" ").map((a) => a.split("=")[0]), ["PATH", "HOME"]);
});

test("TB-039 AC5: the last desktop-e2e step runs pnpm test:e2e:desktop under xvfb-run", () => {
  assert.match(e2eRun(), /^xvfb-run -a -s "-screen 0 1920x1080x24 -noreset" sh -c 'openbox >\/dev\/null 2>&1 & exec env -i /);
  assert.match(e2eRun(), / pnpm test:e2e:desktop'$/);
});

test("TB-039 AC9: the suite runs under env -i and only the allowlisted names are passed", () => {
  const m = e2eRun().match(/ & exec env -i((?: [A-Z0-9_]+=\S*)+) pnpm test:e2e:desktop'$/);
  assert.ok(m, `no env -i before the suite: ${e2eRun()}`);
  assert.deepEqual(m[1].trim().split(" ").map((a) => a.split("=")[0]), e2eAllowed);
});

test("TB-039 AC9: desktop-e2e names no CI/CD variable or credential, and sets only TB_E2E_NO_SANDBOX", () => {
  assert.doesNotMatch(noComments(body("desktop-e2e")), /ACR_|_AZURE_|_VM_|GITLAB_TOKEN|TOKEN|SECRET|PASSWORD|CI_JOB_|CI_REGISTRY/);
  assert.deepEqual(
    [...ownVariables("desktop-e2e").matchAll(/^\s+(\w+):/gm)].map((m) => m[1]),
    ["TB_E2E_NO_SANDBOX"],
  );
});

test("TB-039 AC10: TB_E2E_NO_SANDBOX appears in .gitlab-ci.yml only inside desktop-e2e", () => {
  for (const [job, b] of blocks) {
    if (job === "desktop-e2e") continue;
    assert.doesNotMatch(noComments(b), /TB_E2E_NO_SANDBOX/, job);
  }
  assert.doesNotMatch(noComments(parts[0]), /TB_E2E_NO_SANDBOX/);
  assert.match(noComments(body("desktop-e2e")), /^    TB_E2E_NO_SANDBOX: "1"$/m);
});
