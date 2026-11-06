#!/usr/bin/env node
// TB-008 container check (ADR 0005, C8). Usage:
//   node packages/runners/e2e/hosted-runs.mjs <image> [--expect-exposed] [--suites] [--upgrade-from <older image>]
// Brings up the image's own /app/deploy/compose.yaml (with its local.example.yaml, as the laptop trial does) under a
// random project name with its own volumes and secrets and no published port, signs in through the API with
// `docker exec` into `app`, prepares two probe repositories (through `runner`'s prepare.ts when the image has a
// runner, through `app` otherwise), and runs the probe suite (probe/) as a Member of two projects. Prints one line
// per check and, last, `RUN CHECK OK` or `RUN CHECK FAILED: <ids>`; exit 0 or 1. Everything it created is removed.
//   --expect-exposed   the image is the one built before the fix: it must show the exposures of criteria 1, 2, 3, 4, 7
//   --suites           also run the sample project's own Vitest and Playwright suites (needs the network for installs)
//   --upgrade-from     first start the stack on that image and create a run, then switch to <image> like deploy.sh
// TB-020 (ADR 0011), with a runner: MEM01 a job that eats memory under TB_JOB_MEMORY=512m ends `prepare: out-of-memory`,
// MEM02 an invalid value ends `prepare: invalid-job-memory`, MEM03 the prepare container carries Memory and MemorySwap
// (the default 2 GiB, then an override), MEM04 compose passes the default to `runner`; with --suites the peak memory
// (cgroup memory.peak) of the npm and chromium installs is logged.
// TB-023 (ADR 0015), with a runner: RUNMEM01 a live run container has Memory = MemorySwap = 3g and the three tmpfs sizes,
// RUNMEM02 compose passes TB_RUN_MEMORY=3g to `runner`, RUNMEM03 under TB_RUN_MEMORY=1g a suite that eats memory ends
// error / out-of-memory with app, pdf and caddy up and the next run starting, RUNMEM04 a suite that fills /tmp past 1g fails
// with ENOSPC as a normal suite failure; PRB30 checks that a suite run container is capped at 3 GiB.
// Touches only containers, networks and volumes named or labelled with its random project, and one temp folder.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");
const PROBE = join(HERE, "probe");
/** The exposures the old image must show (spec criterion 22). */
export const REQUIRED_EXPOSURES = ["PRB01", "PRB02", "PRB03", "PRB04", "PRB07"];

const sha = (value) => createHash("sha256").update(value).digest("hex");
const hex = (bytes) => randomBytes(bytes).toString("hex");
const log = (text) => console.log(text);
const slashes = (path) => path.replaceAll("\\", "/");

export function parseArgs(argv) {
  const options = { image: null, expectExposed: false, suites: false, upgradeFrom: null, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--expect-exposed") options.expectExposed = true;
    else if (arg === "--suites") options.suites = true;
    else if (arg === "--keep") options.keep = true; // debugging: leave the stack up and print how to remove it
    else if (arg === "--upgrade-from") options.upgradeFrom = argv[++i] ?? null;
    else if (!arg.startsWith("-") && !options.image) options.image = arg;
    else throw new Error("Usage: node hosted-runs.mjs <image> [--expect-exposed] [--suites] [--upgrade-from <image>]");
  }
  if (!options.image || options.image.startsWith("-") || (options.upgradeFrom !== null && !options.upgradeFrom)) throw new Error("Usage: node hosted-runs.mjs <image> [--expect-exposed] [--suites] [--upgrade-from <image>]");
  return options;
}

/** The verdict line from the failing ids of the probe runs. */
export function verdict(failed, expectExposed, driverFailed = []) {
  const probe = new Set(failed);
  if (expectExposed) {
    const missed = REQUIRED_EXPOSURES.filter((id) => !probe.has(id));
    const ids = [...missed.map((id) => id + "(not exposed)"), ...driverFailed];
    return ids.length ? `RUN CHECK FAILED: ${ids.join(",")}` : "RUN CHECK OK";
  }
  const ids = [...[...probe].sort(), ...driverFailed];
  return ids.length ? `RUN CHECK FAILED: ${ids.join(",")}` : "RUN CHECK OK";
}

const docker = (args, options = {}) => spawnSync("docker", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
const why = (result) => (result.stderr || result.error?.message || result.stdout || "").trim().slice(-600);
function must(result, what) {
  if (result.status !== 0) throw new Error(`${what} failed (${result.status}): ${why(result)}`);
  return result.stdout.trim();
}

/** Runs inside `app`: one request to the server on loopback with the public origin's Host and Origin. */
const API_SCRIPT = `
import { request } from "node:http";
let input = "";
for await (const chunk of process.stdin) input += chunk;
const { method, path, body, cookie } = JSON.parse(input);
const data = body === undefined ? undefined : JSON.stringify(body);
const headers = { Host: "localhost", Origin: "https://localhost", ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}), ...(cookie ? { Cookie: cookie } : {}) };
const reply = await new Promise((resolve, reject) => {
  const call = request({ host: "127.0.0.1", port: 4319, method, path, headers, timeout: 60000 }, (response) => {
    const chunks = [];
    response.on("data", (chunk) => chunks.push(chunk));
    response.on("end", () => resolve({ status: response.statusCode, setCookie: response.headers["set-cookie"] ?? null, raw: Buffer.concat(chunks).toString("base64") }));
  });
  call.on("error", reject);
  call.end(data);
});
process.stdout.write(JSON.stringify(reply));
`;

function main(options) {
  const project = "tbqa" + hex(4);
  if (/^test-bench/.test(project)) throw new Error("refusing a project name that could clash with a real stack");
  const work = mkdtempSync(join(tmpdir(), "tb-hosted-runs-"));
  const started = Date.now();
  const failed = new Set(); // probe case ids that failed in any probe run
  const messages = new Map();
  const driverFailed = [];
  const table = [];
  const state = { project, work, hasRunner: false, app: "", image: options.upgradeFrom ?? options.image, origin: null };
  const note = (id, ok, detail) => {
    table.push([id, ok ? "pass" : "FAIL", detail]);
    log(`${ok ? "  ok  " : " FAIL "} ${id}: ${detail}`);
    if (!ok && !driverFailed.includes(id)) driverFailed.push(id);
  };
  const compose = (args, extra = {}) =>
    docker(["compose", "-p", project, "--project-directory", work, "--env-file", join(work, ".env"), "--env-file", join(work, "release", "image.env"), "-f", join(work, "release", "compose.yaml"), "-f", join(work, "local.yaml"), "-f", join(work, "qa.yaml"), ...args], extra);
  const composeOk = (args, what) => must(compose(args), what);

  /** One API call as `account`; binary-safe. */
  const api = (method, path, { body, cookie } = {}) => {
    const result = docker(["exec", "-i", state.app, "node", "--input-type=module", "-e", API_SCRIPT], { input: JSON.stringify({ method, path, body, cookie }) });
    if (result.status !== 0) throw new Error(`api ${method} ${path} failed: ${why(result)}`);
    const reply = JSON.parse(result.stdout);
    const raw = Buffer.from(reply.raw, "base64");
    let json = null;
    try {
      json = raw.length ? JSON.parse(raw.toString("utf8")) : null;
    } catch {
      json = null;
    }
    return { status: reply.status, json, raw, cookie: reply.setCookie?.[0]?.split(";")[0] ?? null };
  };
  const expectStatus = (reply, status, what) => {
    if (reply.status !== status) throw new Error(`${what}: expected ${status}, got ${reply.status} ${reply.raw.toString("utf8").slice(0, 200)}`);
    return reply.json;
  };

  const cleanup = () => {
    const leftovers = [];
    try {
      compose(["down", "-v", "--remove-orphans", "-t", "5"]);
    } catch {
      // Removed by name below.
    }
    const byLabel = (label) => docker(["ps", "-aq", "--filter", `label=${label}`]).stdout.split("\n").filter(Boolean);
    for (const id of [...byLabel(`test-bench.run-of=${project}`), ...byLabel(`com.docker.compose.project=${project}`)]) docker(["rm", "-f", "-v", id]);
    docker(["network", "rm", project + "-runs"]);
    docker(["network", "rm", project + "_default"]);
    for (const name of docker(["volume", "ls", "-q", "--filter", `name=^${project}_`]).stdout.split("\n").filter(Boolean)) docker(["volume", "rm", "-f", name]);
    const left = [
      ...docker(["ps", "-aq", "--filter", `name=${project}`]).stdout.split("\n").filter(Boolean).map((id) => "container " + id),
      ...docker(["volume", "ls", "-q", "--filter", `name=${project}`]).stdout.split("\n").filter(Boolean).map((name) => "volume " + name),
      ...docker(["network", "ls", "-q", "--filter", `name=${project}`]).stdout.split("\n").filter(Boolean).map((id) => "network " + id),
    ];
    leftovers.push(...left);
    try {
      state.origin?.close();
      rmSync(work, { recursive: true, force: true });
    } catch (error) {
      leftovers.push("folder " + work + ": " + error.message);
    }
    return leftovers;
  };

  return (async () => {
    let outcome = "RUN CHECK FAILED: harness";
    try {
      outcome = await scenario();
    } catch (error) {
      log(`HARNESS ERROR: ${error.stack ?? error}`);
      outcome = "RUN CHECK FAILED: harness(" + String(error.message).split("\n")[0].slice(0, 160) + ")";
    } finally {
      const leftovers = options.keep ? (log("KEPT: project " + project + " (remove: docker compose -p " + project + " down -v, then the folder " + work + ")"), []) : cleanup();
      log(leftovers.length ? `CLEANUP INCOMPLETE: ${leftovers.join("; ")}` : `CLEANUP OK (project ${project}, ${Math.round((Date.now() - started) / 1000)} s)`);
      if (leftovers.length) outcome += " cleanup";
    }
    log(outcome);
    return outcome;
  })();

  async function scenario() {
    const image = options.image;
    for (const name of [options.upgradeFrom, image].filter(Boolean)) must(docker(["image", "inspect", "--format", "{{.Id}}", name]), "image " + name);
    log(`image ${image}${options.upgradeFrom ? " (upgrading from " + options.upgradeFrom + ")" : ""}, project ${project}, folder ${work}`);

    // ---- stack folder, like deploy/README.md section 7 ----
    const extract = (name) => {
      const id = must(docker(["create", name]), "docker create");
      try {
        rmSync(join(work, "release"), { recursive: true, force: true });
        mkdirSync(join(work, "release"), { recursive: true });
        must(docker(["cp", id + ":/app/deploy/.", join(work, "release")]), "docker cp deploy files");
      } finally {
        docker(["rm", "-f", id]);
      }
      cpSync(join(work, "release", "local.example.yaml"), join(work, "local.yaml"));
      writeFileSync(join(work, "release", "image.env"), `TB_IMAGE=${name}\n`);
    };
    extract(state.image);
    writeFileSync(join(work, "qa.yaml"), 'services:\n  caddy:\n    ports: !override []\n');
    const gid = must(docker(["run", "--rm", "--pull", "never", "-v", "/var/run/docker.sock:/var/run/docker.sock", "--entrypoint", "stat", image, "-c", "%g", "/var/run/docker.sock"]), "docker socket group");
    const adminPassword = hex(12);
    mkdirSync(join(work, "secrets"));
    writeFileSync(join(work, "secrets", "vault_passphrase"), hex(24) + "\n");
    writeFileSync(join(work, "secrets", "admin_password"), adminPassword + "\n");
    writeFileSync(join(work, ".env"), `TB_ROOT=${slashes(work)}\nTB_DATA=tb-data\nTB_HOSTNAME=localhost\nTB_ADMIN_USERNAME=admin\nTB_DOCKER_GID=${gid}\n`);

    const config = composeOk(["config"], "compose config");
    if (/published:|host_ip/.test(config) && /published:\s*"?\d+/.test(config)) throw new Error("the stack would publish a port; refusing to start it");

    const bring = async (name) => {
      state.image = name;
      composeOk(["up", "--no-start", "--pull", "never", "--remove-orphans"], "compose up --no-start");
      must(docker(["run", "--rm", "--pull", "never", "--user", "root", "--entrypoint", "sh", "-v", `${project}_tb-data:/data`, name, "-c", "chown 1000:1000 /data && chmod 700 /data"]), "chown data volume");
      composeOk(["up", "-d", "--pull", "never", "--remove-orphans"], "compose up -d");
      state.app = must(compose(["ps", "-q", "app"]), "app container");
      state.hasRunner = compose(["config", "--services"]).stdout.split("\n").includes("runner");
      for (const end = Date.now() + 120_000; ; await sleep(1000)) {
        const health = (service) => docker(["inspect", "--format", "{{.State.Health.Status}}", must(compose(["ps", "-q", service]), service)]).stdout.trim();
        if (health("app") === "healthy" && (!state.hasRunner || health("runner") === "healthy")) break;
        if (Date.now() > end) throw new Error("the stack did not become healthy: " + compose(["ps"]).stdout);
      }
    };
    log("starting the stack ...");
    await bring(state.image);
    log(`stack up: runner service ${state.hasRunner ? "present" : "absent"}`);

    // ---- accounts, two projects, secrets, suites ----
    const admin = signIn("admin", adminPassword, hex(10) + "Aa1!");
    const roles = expectStatus(api("GET", "/api/v1/roles", { cookie: admin }), 200, "roles").roles;
    const memberRole = roles.find((r) => !r.locked && r.permissions.includes("runs.start") && /member/i.test(r.name)) ?? roles.find((r) => !r.locked && r.permissions.includes("runs.start"));
    if (!memberRole) throw new Error("no Member role with runs.start");

    function signIn(username, temp, final) {
      const login = api("POST", "/api/v1/auth/login", { body: { username, password: temp } });
      expectStatus(login, 200, "login " + username);
      if (login.json.user.mustChangePassword) expectStatus(api("PUT", "/api/v1/me/password", { cookie: login.cookie, body: { current: temp, password: final } }), 204, "change password " + username);
      return login.cookie;
    }
    const newUser = (username) => {
      const temp = "Temp-" + hex(8);
      expectStatus(api("POST", "/api/v1/users", { cookie: admin, body: { username, password: temp } }), 201, "create user " + username);
      return signIn(username, temp, hex(10) + "Bb2!");
    };

    // The application under test: a server on this laptop that run containers reach through host.docker.internal.
    const origin = createServer((_, response) => response.end("app-under-test"));
    await new Promise((done) => origin.listen(0, "127.0.0.1", done));
    state.origin = origin;
    const baseUrl = `http://host.docker.internal:${origin.address().port}`;

    const makeProject = (key, name) => {
      const project = { key, name, repo: "probe-" + key.toLowerCase(), user: "member-" + key.toLowerCase(), x: "px-" + hex(12), file: '{"probe":"' + hex(8) + '"}', y: "py-" + hex(12), canary: "canary-" + hex(16), runs: [] };
      project.cookie = newUser(project.user);
      const created = expectStatus(api("POST", "/api/v1/projects", { cookie: admin, body: { name } }), 201, "create project " + name);
      project.id = created.id;
      expectStatus(api("PUT", `/api/v1/projects/${project.id}/members`, { cookie: admin, body: { username: project.user, roleId: memberRole.id } }), 200, "add member");
      project.repoId = expectStatus(api("POST", `/api/v1/projects/${project.id}/repositories`, { cookie: admin, body: { name: project.repo, location: "/data/repos/" + project.repo } }), 201, "create repository").id;
      project.envId = expectStatus(api("POST", `/api/v1/projects/${project.id}/environments`, { cookie: admin, body: { name: "probe", baseUrl } }), 201, "create environment").id;
      for (const [name, value, kind] of [["PROBE_X", project.x, "env"], ["PROBE_FILE", project.file, "file"], ["PROBE_Y", project.y, "env"], ["PROBE_CANARY", project.canary, "env"]])
        expectStatus(api("PUT", `/api/v1/projects/${project.id}/secrets`, { cookie: admin, body: { name, value, kind } }), 200, "set secret " + name);
      return project;
    };
    const A = makeProject("A", "Probe A " + hex(2));
    const B = makeProject("B", "Probe B " + hex(2));
    const viewer = newUser("viewer-a");
    expectStatus(api("PUT", `/api/v1/projects/${A.id}/members`, { cookie: admin, body: { username: "viewer-a", roleId: "viewer" } }), 200, "add viewer");
    const outsider = newUser("outsider");

    // ---- repositories ----
    const caddyIp = (() => {
      const info = JSON.parse(must(docker(["inspect", must(compose(["ps", "-q", "caddy"]), "caddy")]), "inspect caddy"))[0];
      return Object.values(info.NetworkSettings.Networks).map((n) => n.IPAddress).find(Boolean);
    })();
    const files = (own, other) => ({
      "package.json": JSON.stringify({ name: own.repo, private: true, type: "module" }),
      ".needle": other.canary,
      "node_modules/vitest/vitest.mjs": readFileSync(join(PROBE, "vitest.mjs"), "utf8"),
      "node_modules/vitest/checks.mjs": readFileSync(join(PROBE, "checks.mjs"), "utf8"),
      "node_modules/vitest/package.json": JSON.stringify({ name: "vitest", version: "0.0.0-probe", type: "module" }),
    });
    const WRITER = (payload) => `const z=require("zlib"),f=require("fs"),p=require("path");for(const [n,c] of Object.entries(JSON.parse(z.gunzipSync(Buffer.from("${payload}","base64")).toString()))){f.mkdirSync(p.dirname(n),{recursive:true});f.writeFileSync(n,c)}`;
    /** Runs `command` in /data/repos/<repo>: through runner's prepare.ts when the image has one (a run-like container), through app otherwise. */
    const inRepo = (repo, command, what, timeout = 600_000) => {
      if (state.hasRunner) return must(docker(["exec", "-i", must(compose(["ps", "-q", "runner"]), "runner"), "node", "/app/packages/runners/src/prepare.ts", "repo", repo, "--", ...command], { timeout }), what);
      must(docker(["exec", state.app, "mkdir", "-p", "/data/repos/" + repo]), "mkdir repo");
      return must(docker(["exec", "-e", "NODE_ENV=development", "-w", "/data/repos/" + repo, state.app, ...command], { timeout }), what);
    };
    const prepareRepo = (own, other) => inRepo(own.repo, ["node", "-e", WRITER(gzipSync(JSON.stringify(files(own, other))).toString("base64"))], "prepare repo " + own.repo);
    prepareRepo(A, B);
    prepareRepo(B, A);
    log(`repositories prepared ${state.hasRunner ? "through runner prepare.ts" : "through app (this image has no runner)"}`);

    // ---- suites: the probe, a held one, a fast one ----
    const suiteEnv = (own, other, extra = {}) => ({
      PROBE_OWN_REPO: own.repo,
      PROBE_OTHER_PROJECT: other.id,
      PROBE_OTHER_REPO: "/data/repos/" + other.repo,
      PROBE_OTHER_RUN: other.runs.at(-1) ?? "",
      PROBE_NEEDLE_FILE: `/data/repos/${own.repo}/.needle`,
      PROBE_X_SHA256: sha(own.x),
      PROBE_FILE_SHA256: sha(own.file),
      PROBE_TARGETS: JSON.stringify([{ host: caddyIp, port: 2019 }, { host: caddyIp, port: 4319 }]),
      PROBE_SERVER_PORT: "4319",
      PROBE_BROWSERS_REPO: sample?.repo ?? "",
      PROBE_RUN_TOKEN: hex(6),
      ...extra,
    });
    const makeSuite = (own, other, name, extra) => {
      const suite = expectStatus(
        api("POST", `/api/v1/projects/${own.id}/suites`, { cookie: admin, body: { name, kind: "vitest", repositoryId: own.repoId, secretNames: ["PROBE_X", "PROBE_FILE"], env: suiteEnv(own, other, extra), timeoutMinutes: 10 } }),
        201,
        "create suite " + name,
      );
      return suite.id;
    };
    // With --suites the sample project's browsers exist before the probe runs, so PRB32 can look for them.
    const sample = options.suites ? await prepareSample() : null;
    const suiteIds = { A: makeSuite(A, B, "probe"), B: makeSuite(B, A, "probe") };

    const startRun = (own, suiteId, body = {}, cookie = own.cookie) => api("POST", `/api/v1/suites/${suiteId}/runs`, { cookie, body: { environmentId: own.envId, ...body } });
    const waitRun = async (id, cookie, timeoutMs = 240_000, until = (run) => ["passed", "failed", "error", "cancelled"].includes(run.status)) => {
      for (const end = Date.now() + timeoutMs; ; await sleep(1000)) {
        const run = expectStatus(api("GET", `/api/v1/runs/${id}`, { cookie }), 200, "run " + id);
        if (until(run)) return run;
        if (Date.now() > end) throw new Error(`run ${id} did not finish: ${run.status}`);
      }
    };
    const runContainers = (extra = []) => docker(["ps", "-aq", "--filter", `label=test-bench.run-of=${project}`, ...extra]).stdout.split("\n").filter(Boolean);
    const results = (id, cookie) => expectStatus(api("GET", `/api/v1/runs/${id}/results?limit=500`, { cookie }), 200, "results").items;

    const holdMs = state.hasRunner ? 6000 : 0;
    const probeRun = async (own, other, label, { inspect = false } = {}) => {
      const env = suiteEnv(own, other, inspect ? { PROBE_HOLD_MS: String(holdMs) } : {});
      expectStatus(api("PATCH", `/api/v1/suites/${suiteIds[own.key]}`, { cookie: admin, body: { env } }), 200, "update suite env");
      const run = expectStatus(startRun(own, suiteIds[own.key]), 201, "start run " + label);
      let config = null;
      if (inspect && state.hasRunner) {
        for (const end = Date.now() + 120_000; !config && Date.now() < end; await sleep(250)) {
          const id = runContainers()[0];
          if (id) config = JSON.parse(docker(["inspect", id]).stdout || "[]")[0] ?? null;
        }
      }
      const done = await waitRun(run.id, own.cookie);
      own.runs.push(run.id);
      return { run, done, env, config, items: results(run.id, own.cookie), token: env.PROBE_RUN_TOKEN };
    };

    const probes = [];
    const record = (label, probe, counts = true) => {
      const bad = probe.items.filter((item) => item.status === "failed");
      const probeItems = probe.items.filter((item) => /^PRB\d\d/.test(item.caseId));
      log(`${label}: run ${probe.run.id} ${probe.done.status}${probe.done.errorCode ? " (" + probe.done.errorCode + ")" : ""}, ${probeItems.length} probe cases, ${bad.length} failed`);
      for (const item of bad) log(`    ${item.caseId} FAILED: ${item.message ?? ""}`);
      if (counts) for (const item of bad) (failed.add(item.caseId), messages.set(item.caseId, item.message));
      if (!probeItems.length) throw new Error(`${label}: the probe produced no results (run ${probe.done.status} ${probe.done.errorCode ?? ""})`);
    };

    // ---- C21: a run made by the older image must still open after the switch ----
    let legacy = null;
    if (options.upgradeFrom) {
      log("creating a run on the older image ...");
      const old = await probeRun(B, A, "legacy B");
      record("legacy B (older image)", old, false);
      legacy = { id: old.run.id, status: old.done.status, items: old.items, images: expectStatus(api("GET", `/api/v1/runs/${old.run.id}/images`, { cookie: B.cookie }), 200, "legacy images"), events: expectStatus(api("GET", `/api/v1/runs/${old.run.id}/events`, { cookie: B.cookie }), 200, "legacy events").length };
      log("switching to the new image like deploy.sh ...");
      extract(options.image);
      await bring(options.image);
      state.app = must(compose(["ps", "-q", "app"]), "app container");
      for (const project of [A, B]) {
        const login = api("GET", "/api/v1/me", { cookie: project.cookie });
        if (login.status !== 200) throw new Error("a session did not survive the upgrade: " + login.status);
      }
      prepareRepo(A, B);
      prepareRepo(B, A);
      const now = expectStatus(api("GET", `/api/v1/runs/${legacy.id}`, { cookie: B.cookie }), 200, "legacy run after");
      const items = results(legacy.id, B.cookie);
      // TB-059 (criterion 7): the older run's PNG files are registered on their first list; no file moves.
      const images = expectStatus(api("GET", `/api/v1/runs/${legacy.id}/artifacts`, { cookie: B.cookie }), 200, "legacy artifacts after").items.filter((item) => item.kind === "screenshot" || item.kind === "visual-diff");
      const picture = images.length ? api("GET", `/api/v1/artifacts/${images[0].id}`, { cookie: B.cookie }) : null;
      const events = expectStatus(api("GET", `/api/v1/runs/${legacy.id}/events`, { cookie: B.cookie }), 200, "legacy events after").length;
      note(
        "PRB21",
        now.status === legacy.status && items.length === legacy.items.length && JSON.stringify(items.map((i) => [i.caseId, i.status])) === JSON.stringify(legacy.items.map((i) => [i.caseId, i.status])) && images.length === legacy.images.length && images.length > 0 && picture?.status === 200 && picture.raw.subarray(1, 4).toString() === "PNG" && events === legacy.events && events > 0,
        `older run ${legacy.id} after the upgrade: ${items.length} results, ${images.length} image(s), ${events} events (before: ${legacy.items.length}, ${legacy.images.length}, ${legacy.events})`,
      );
    }

    // ---- the probe runs: B0, A (with the container inspected while it holds), B2 ----
    const b0 = await probeRun(B, A, "B0");
    record("B first run", b0);
    const a = await probeRun(A, B, "A", { inspect: true });
    record("A run", a);
    const b2 = await probeRun(B, A, "B2");
    record("B second run", b2);

    if (!options.expectExposed) {
      for (const id of failed) log(`  (probe failure ${id})`);
    } else {
      log("exposures reported by the probe: " + ([...failed].sort().join(", ") || "none"));
    }

    // ---- PRB13: nothing of a run is left ----
    {
      const problems = [];
      const lingering = runContainers();
      if (lingering.length) problems.push(lingering.length + " run container(s) still exist");
      const scratch = docker(["exec", state.app, "sh", "-c", `ls -A /data/test-bench/tmp/${a.run.id} 2>&1`]);
      if (scratch.status === 0 && scratch.stdout.trim()) problems.push("scratch folder still holds: " + scratch.stdout.trim().slice(0, 100));
      const survivors = docker(["exec", "-e", "T=" + a.token, state.app, "node", "-e", `const fs=require("fs");const n="probe-"+"orphan-"+process.env.T;const hit=fs.readdirSync("/proc").filter(p=>/^\\d+$/.test(p)).filter(p=>{try{return fs.readFileSync("/proc/"+p+"/cmdline","utf8").includes(n)&&Number(p)!==process.pid}catch{return false}});console.log(hit.length)`]);
      if (survivors.status === 0 && survivors.stdout.trim() !== "0") problems.push(survivors.stdout.trim() + " process(es) of the run survive in app");
      note("PRB13", !problems.length, problems.join("; ") || "no process, container or scratch file of the finished run is left");
    }

    // ---- PRB16: results, events, artifacts, redaction ----
    {
      const problems = [];
      const events = expectStatus(api("GET", `/api/v1/runs/${a.run.id}/events`, { cookie: A.cookie }), 200, "events");
      if (!events.some((event) => event.code === "test-finished")) problems.push("no test-finished event");
      const images = expectStatus(api("GET", `/api/v1/runs/${a.run.id}/artifacts`, { cookie: A.cookie }), 200, "artifacts").items.filter((item) => item.kind === "screenshot" || item.kind === "visual-diff");
      const picture = images.length ? api("GET", `/api/v1/artifacts/${images[0].id}`, { cookie: A.cookie }) : null;
      if (!picture || picture.status !== 200 || picture.raw.subarray(1, 4).toString() !== "PNG") problems.push("the artifact image does not come back");
      const everything = JSON.stringify([events, a.items, expectStatus(api("GET", `/api/v1/runs/${a.run.id}`, { cookie: A.cookie }), 200, "run")]);
      for (const [name, value] of [["PROBE_X", A.x], ["PROBE_FILE", A.file], ["PROBE_Y", A.y], ["other canary", B.canary], ["own canary", A.canary]])
        if (everything.includes(value)) problems.push(`the value of ${name} is stored in the run's results, events or record`);
      const redacted = a.items.find((item) => item.caseId === "RED01");
      if (!redacted?.title.includes("[secret]")) problems.push("RED01's title was not redacted: " + redacted?.title);
      if (a.items.length < 20) problems.push("only " + a.items.length + " results");
      note("PRB16", !problems.length, problems.join("; ") || `${a.items.length} results, ${events.length} events, ${images.length} image(s) served, secret values redacted`);
    }

    // ---- PRB20: who may start a run ----
    {
      const probe = (cookie) => api("POST", `/api/v1/suites/${suiteIds.A}/runs`, { cookie, body: {} }).status;
      const codes = { viewer: probe(viewer), outsider: probe(outsider), memberOfB: probe(B.cookie), signedOut: probe(undefined) };
      note("PRB20", codes.viewer === 403 && codes.outsider === 404 && codes.memberOfB === 404 && codes.signedOut === 401, `Viewer ${codes.viewer}, non-member ${codes.outsider}, member of another project ${codes.memberOfB}, signed out ${codes.signedOut} (want 403, 404, 404, 401)`);
      await sleep(500);
    }

    // ---- PRB30: the run container, as Docker stored it ----
    if (state.hasRunner) {
      const c = a.config;
      if (!c) note("PRB30", false, "no run container was seen while the run was active");
      else {
        const problems = [];
        const h = c.HostConfig;
        if (JSON.stringify(c.Config.Healthcheck?.Test) !== JSON.stringify(["NONE"])) problems.push("Healthcheck.Test is " + JSON.stringify(c.Config.Healthcheck?.Test));
        if (c.Config.User !== "0:0") problems.push("User " + c.Config.User);
        // Docker merges the image's own ENV (node and tool versions) into the stored list; the template adds only these three.
        const imageEnv = JSON.parse(must(docker(["image", "inspect", "--format", "{{json .Config.Env}}", options.image]), "image env")).map((e) => e.split("=")[0]);
        const extra = c.Config.Env.map((e) => e.split("=")[0]).filter((name) => !imageEnv.includes(name) && !["HOME", "PATH", "TMPDIR"].includes(name));
        if (extra.length) problems.push("Env names beyond the image's and the three: " + extra);
        if (c.Config.Env.some((e) => /^(PROBE_|TEST_BENCH_|LD_|NODE_OPTIONS)/.test(e))) problems.push("the suite's variables are in the container configuration");
        if (JSON.stringify([...h.CapAdd].sort()) !== JSON.stringify(["CAP_NET_ADMIN", "CAP_SETGID", "CAP_SETPCAP", "CAP_SETUID"])) problems.push("CapAdd " + h.CapAdd);
        if (JSON.stringify(h.CapDrop) !== JSON.stringify(["ALL"])) problems.push("CapDrop " + h.CapDrop);
        if (h.NetworkMode !== project + "-runs") problems.push("NetworkMode " + h.NetworkMode);
        if (!h.ReadonlyRootfs || h.Privileged || h.PidMode || h.IpcMode !== "private") problems.push(`ReadonlyRootfs ${h.ReadonlyRootfs} Privileged ${h.Privileged} PidMode '${h.PidMode}' IpcMode ${h.IpcMode}`);
        if (!h.SecurityOpt?.includes("no-new-privileges:true")) problems.push("SecurityOpt " + h.SecurityOpt);
        if (h.Binds?.length) problems.push("Binds " + h.Binds);
        if (h.LogConfig?.Type !== "none") problems.push("LogConfig " + h.LogConfig?.Type);
        if (!(h.PidsLimit > 0)) problems.push("no PidsLimit");
        // TB-023: a suite run is capped at 3 GiB, swap equal (the default of TB_RUN_MEMORY); RUNMEM01 reads the tmpfs sizes.
        if (h.Memory !== 3 * 1024 ** 3 || h.MemorySwap !== 3 * 1024 ** 3) problems.push(`Memory ${h.Memory} MemorySwap ${h.MemorySwap}: want 3 GiB each`);
        const wantMounts = [`/data/repos/${A.repo}`, `/data/test-bench/artifacts/${a.run.id}`, `/data/test-bench/tmp/${a.run.id}`].sort();
        const gotMounts = c.Mounts.map((m) => m.Destination).filter((d) => d !== "/data/ms-playwright").sort();
        if (JSON.stringify(gotMounts) !== JSON.stringify(wantMounts)) problems.push("Mounts " + gotMounts.join(","));
        if (c.Mounts.some((m) => m.Destination.startsWith("/data/ms-playwright") && m.RW)) problems.push("browsers mounted read-write");
        const all = JSON.stringify(c);
        for (const [name, value] of [["PROBE_X", A.x], ["PROBE_FILE", A.file], ["PROBE_Y", A.y], ["canary", B.canary], ["canary", A.canary]]) if (all.includes(value)) problems.push(`${name} is in the container configuration Docker stores`);
        if (all.includes(A.x.slice(3)) || all.includes(adminPassword)) problems.push("a secret is in the container configuration");
        note("PRB30", !problems.length, problems.join("; ") || "no health check, constant environment (HOME, PATH, TMPDIR), exactly the three run folders, no secret, no bind");
      }
    } else log("  skip  PRB30: this image has no run containers");

    // ---- PRB31: cancelling right after the start never wedges the launcher ----
    {
      const problems = [];
      const outcomes = [];
      for (const delay of [0, 150, 400, 800]) {
        const run = expectStatus(startRun(A, suiteIds.A), 201, "run to cancel");
        await sleep(delay);
        const cancel = api("POST", `/api/v1/runs/${run.id}/cancel`, { cookie: A.cookie });
        const ended = await waitRun(run.id, A.cookie, 90_000);
        const next = expectStatus(startRun(A, suiteIds.A), 201, "run after the cancel");
        const after = await waitRun(next.id, A.cookie, 120_000);
        outcomes.push(`${delay} ms: cancel ${cancel.status}, run ${ended.status}${ended.errorCode ? "/" + ended.errorCode : ""}, next ${after.status}`);
        // The cancelled run is cancelled, or had already ended; the next one must run to its end, not end runner-unavailable.
        if (![204, 400, 409].includes(cancel.status)) problems.push(`cancel after ${delay} ms answered ${cancel.status}`);
        if (ended.status === "error" && ended.errorCode === "runner-unavailable") problems.push(`the cancelled run after ${delay} ms ended runner-unavailable`);
        if (!["passed", "failed"].includes(after.status) || after.errorCode === "runner-unavailable") problems.push(`the run after the cancel at ${delay} ms ended ${after.status}/${after.errorCode}`);
      }
      let left = runContainers();
      for (const end = Date.now() + 40_000; left.length && Date.now() < end; left = runContainers()) await sleep(1000);
      if (left.length) problems.push(left.length + " run container(s) left");
      note("PRB31", !problems.length, problems.join("; ") || outcomes.join("; "));
    }

    // ---- PRB17: the server goes away in the middle of a run (killed, then restarted; and stopped, then started) ----
    const waitApp = async () => {
      state.app = must(compose(["ps", "-q", "app"]), "app container");
      for (const end = Date.now() + 120_000; docker(["inspect", "--format", "{{.State.Health.Status}}", state.app]).stdout.trim() !== "healthy" && Date.now() < end; ) await sleep(1000);
    };
    const interrupted = async (how) => {
      expectStatus(api("PATCH", `/api/v1/suites/${suiteIds.A}`, { cookie: admin, body: { env: suiteEnv(A, B, { PROBE_HOLD_MS: "300000" }) } }), 200, "hold env");
      const first = expectStatus(startRun(A, suiteIds.A), 201, "hold run");
      const second = expectStatus(startRun(A, suiteIds.A), 201, "queued run");
      // Held only after the checks: wait until the probe has written its report, i.e. the run sits in the hold.
      await waitRun(first.id, A.cookie, 120_000, (run) => run.status === "running");
      if (state.hasRunner) for (const end = Date.now() + 60_000; !runContainers().length && Date.now() < end; ) await sleep(500);
      const before = runContainers().length;
      if (how === "kill") must(docker(["kill", state.app]), "kill app");
      else composeOk(["stop", "-t", "20", "app"], "stop app");
      composeOk(["start", "app"], "start app");
      await waitApp();
      const run1 = expectStatus(api("GET", `/api/v1/runs/${first.id}`, { cookie: A.cookie }), 200, "run after restart");
      const run2 = expectStatus(api("GET", `/api/v1/runs/${second.id}`, { cookie: A.cookie }), 200, "queued run after restart");
      let left = runContainers();
      for (const end = Date.now() + 40_000; left.length && Date.now() < end; left = runContainers()) await sleep(1000);
      return { run1, run2, before, left: left.length };
    };
    {
      const r = await interrupted("kill");
      note("PRB17", r.run1.status === "error" && r.run1.errorCode === "server-restarted" && r.run2.status === "cancelled" && r.run2.errorCode === "server-restarted" && !r.left && (!state.hasRunner || r.before === 1),
        `server killed mid-run: running run -> ${r.run1.status}/${r.run1.errorCode}, queued run -> ${r.run2.status}/${r.run2.errorCode}, run containers before ${state.hasRunner ? r.before : "n/a"}, after ${r.left}`);
      const g = await interrupted("stop");
      note("PRB17b", g.run1.status === "cancelled" && g.run2.status === "cancelled" && !g.left, `server stopped mid-run: running run -> ${g.run1.status}/${g.run1.errorCode}, queued run -> ${g.run2.status}/${g.run2.errorCode}, run containers after ${g.left}`);
      expectStatus(api("PATCH", `/api/v1/suites/${suiteIds.A}`, { cookie: admin, body: { env: suiteEnv(A, B) } }), 200, "reset env");
    }

    // ---- PRB18: the launcher is stopped ----
    if (state.hasRunner) {
      composeOk(["stop", "-t", "5", "runner"], "stop runner");
      const run = expectStatus(startRun(A, suiteIds.A), 201, "run with the runner stopped");
      const done = await waitRun(run.id, A.cookie, 90_000);
      const items = results(run.id, A.cookie);
      const spawned = docker(["exec", state.app, "sh", "-c", "ls /tmp /home/node 2>/dev/null | grep -c probe-left"]).stdout.trim();
      note("PRB18", done.status === "error" && done.errorCode === "runner-unavailable" && !items.length && spawned === "0", `with runner stopped the run ends ${done.status}/${done.errorCode}, ${items.length} results, probe files in app: ${spawned}`);
      composeOk(["start", "runner"], "start runner");
      for (const end = Date.now() + 90_000; docker(["inspect", "--format", "{{.State.Health.Status}}", must(compose(["ps", "-q", "runner"]), "runner")]).stdout.trim() !== "healthy" && Date.now() < end; ) await sleep(1000);
      const again = expectStatus(startRun(A, suiteIds.A), 201, "run after the runner is back");
      const back = await waitRun(again.id, A.cookie);
      note("PRB18b", ["passed", "failed"].includes(back.status), `after the runner is started again the run ends ${back.status}`);
    } else log("  skip  PRB18: this image has no runner");

    // ---- TB-020 (ADR 0011): the memory limit of repository job containers, through the operator's prepare.ts ----
    if (state.hasRunner) {
      const runnerId = () => must(compose(["ps", "-q", "runner"]), "runner");
      const execArgs = (env, repo, command) => [
        "exec", "-i", ...Object.entries(env).flatMap(([name, value]) => ["-e", `${name}=${value}`]), runnerId(),
        "node", "/app/packages/runners/src/prepare.ts", "repo", repo, "--", ...command,
      ];
      const prepareIn = (env, repo, command, timeout = 300_000) => docker(execArgs(env, repo, command), { timeout });
      const GIB = 1024 ** 3;
      // 64 MiB steps, each touched, until the kernel kills it: 512m is far below what it wants.
      const HOG = "const a=[];for(;;)a.push(Buffer.alloc(64<<20,1))";
      const hog = prepareIn({ TB_JOB_MEMORY: "512m" }, A.repo, ["node", "-e", HOG]);
      note("MEM01", hog.status === 1 && /prepare: out-of-memory/.test(hog.stderr ?? ""), `TB_JOB_MEMORY=512m, a job that eats memory: exit ${hog.status}, stderr ${JSON.stringify((hog.stderr ?? "").trim().slice(-120))} (want exit 1 and "prepare: out-of-memory")`);
      const bad = prepareIn({ TB_JOB_MEMORY: "lots" }, A.repo, ["true"]);
      note("MEM02", bad.status === 1 && /prepare: invalid-job-memory/.test(bad.stderr ?? ""), `TB_JOB_MEMORY=lots: exit ${bad.status}, stderr ${JSON.stringify((bad.stderr ?? "").trim().slice(-120))} (want exit 1 and "prepare: invalid-job-memory")`);
      // The configuration Docker stores for a prepare container while it holds: Memory and MemorySwap equal, default then override.
      const limits = [];
      for (const [env, want] of [[{}, 2 * GIB], [{ TB_JOB_MEMORY: "3g" }, 3 * GIB]]) {
        const holding = spawn("docker", execArgs(env, A.repo, ["node", "-e", "setTimeout(()=>{},12000)"]), { stdio: "ignore" });
        const ended = new Promise((done) => holding.once("exit", done));
        let config = null;
        for (const end = Date.now() + 60_000; !config && Date.now() < end; await sleep(250)) {
          const id = docker(["ps", "-q", "--filter", "label=test-bench.prepare=1", "--filter", `label=test-bench.run-of=${project}`]).stdout.split("\n").filter(Boolean)[0];
          if (id) config = JSON.parse(docker(["inspect", id]).stdout || "[]")[0] ?? null;
        }
        await ended;
        limits.push(config && config.HostConfig.Memory === want && config.HostConfig.MemorySwap === want ? `${want / GIB} GiB ok` : `want ${want / GIB} GiB, got Memory ${config?.HostConfig.Memory} MemorySwap ${config?.HostConfig.MemorySwap}`);
      }
      note("MEM03", limits.every((text) => text.endsWith("ok")), "prepare container, default then TB_JOB_MEMORY=3g: " + limits.join("; "));
      const passed = docker(["exec", runnerId(), "printenv", "TB_JOB_MEMORY"]);
      note("MEM04", passed.stdout.trim() === "2g", `compose passes TB_JOB_MEMORY to runner: '${passed.stdout.trim()}' (want 2g, the default)`);
    } else log("  skip  MEM01 to MEM04: this image has no runner");

    // ---- TB-023 (ADR 0015): the memory limit and sized tmpfs of suite run containers ----
    // RUNMEM03 recreates `runner` under TB_RUN_MEMORY=1g and restores it afterwards.
    if (state.hasRunner) {
      const GIB3 = 3 * 1024 ** 3;
      const h = a.config?.HostConfig;
      const tmpfs = h?.Tmpfs ?? {};
      const sized = (path, size) => new RegExp(`(^|,)size=${size}(,|$)`).test(tmpfs[path] ?? "");
      note(
        "RUNMEM01",
        h?.Memory === GIB3 && h?.MemorySwap === GIB3 && sized("/tmp", "1g") && sized("/home/node", "256m") && sized("/run", "16m"),
        `live run container: Memory ${h?.Memory} MemorySwap ${h?.MemorySwap} (want ${GIB3}), Tmpfs ${JSON.stringify(tmpfs)} (want size=1g, size=256m, size=16m)`,
      );
      const runnerEnv = docker(["exec", must(compose(["ps", "-q", "runner"]), "runner"), "printenv", "TB_RUN_MEMORY"]);
      note("RUNMEM02", runnerEnv.stdout.trim() === "3g", `compose passes TB_RUN_MEMORY to runner: '${runnerEnv.stdout.trim()}' (want 3g, the default)`);

      // A stand-in tool that fills /tmp (mode "fill") or eats memory (mode "memory"); it writes a CTRF report like the probe.
      const STRESS = [
        'import { mkdirSync, openSync, writeFileSync, writeSync } from "node:fs";',
        'import { dirname } from "node:path";',
        "const mode = process.env.STRESS_MODE;",
        'if (mode === "memory") { const hog = []; for (;;) hog.push(Buffer.alloc(64 << 20, 1)); }',
        'let code = "none";',
        'try { const fd = openSync("/tmp/fill.bin", "w"); const chunk = Buffer.alloc(16 << 20, 1); for (let i = 0; i < 96; i++) writeSync(fd, chunk); } catch (error) { code = error.code ?? String(error); }',
        'const status = code === "none" ? "passed" : "failed";',
        'const test = { name: "FILL01: write 1.5 GiB to /tmp", status, duration: 1, filePath: "stress.mjs", retries: 0, flaky: false, message: status === "failed" ? "write failed: " + code : undefined, extra: { caseId: "FILL01", errorCode: null } };',
        "const target = process.env.TEST_BENCH_CTRF; mkdirSync(dirname(target), { recursive: true });",
        'writeFileSync(target, JSON.stringify({ reportFormat: "CTRF", specVersion: "0.0.0", results: { tool: { name: "stress" }, summary: { tests: 1, passed: status === "passed" ? 1 : 0, failed: status === "failed" ? 1 : 0, skipped: 0, pending: 0, other: 0, start: 0, stop: 1 }, tests: [test] } }));',
        'process.exitCode = status === "failed" ? 1 : 0;',
      ].join("\n");
      const stressRepo = "probe-stress";
      const stressFiles = { "package.json": JSON.stringify({ name: stressRepo, private: true, type: "module" }), "node_modules/vitest/vitest.mjs": STRESS, "node_modules/vitest/package.json": JSON.stringify({ name: "vitest", version: "0.0.0-stress", type: "module" }) };
      const stressRepoId = expectStatus(api("POST", `/api/v1/projects/${A.id}/repositories`, { cookie: admin, body: { name: stressRepo, location: "/data/repos/" + stressRepo } }), 201, "create stress repository").id;
      inRepo(stressRepo, ["node", "-e", WRITER(gzipSync(JSON.stringify(stressFiles)).toString("base64"))], "prepare stress repo");
      const stressSuite = expectStatus(api("POST", `/api/v1/projects/${A.id}/suites`, { cookie: admin, body: { name: "stress", kind: "vitest", repositoryId: stressRepoId, env: { STRESS_MODE: "fill" }, timeoutMinutes: 10 } }), 201, "create stress suite").id;
      const stressRun = async (mode) => {
        expectStatus(api("PATCH", `/api/v1/suites/${stressSuite}`, { cookie: admin, body: { env: { STRESS_MODE: mode } } }), 200, "stress mode " + mode);
        const run = expectStatus(startRun(A, stressSuite), 201, "start stress " + mode);
        const done = await waitRun(run.id, A.cookie, 300_000);
        return { run, done, items: results(run.id, A.cookie) };
      };
      const runnerHealthy = async () => {
        for (const end = Date.now() + 90_000; docker(["inspect", "--format", "{{.State.Health.Status}}", must(compose(["ps", "-q", "runner"]), "runner")]).stdout.trim() !== "healthy" && Date.now() < end; ) await sleep(1000);
      };

      // RUNMEM04, under the default limits: /tmp is 1g, so the write fails before the 3 GiB memory limit is near.
      const fill = await stressRun("fill");
      const filled = fill.items.find((item) => item.caseId === "FILL01");
      note(
        "RUNMEM04",
        fill.done.status === "failed" && fill.done.errorCode === "suite-failed" && filled?.status === "failed" && /ENOSPC/.test(filled.message ?? ""),
        `a suite that writes 1.5 GiB to /tmp: run ${fill.done.status}/${fill.done.errorCode}, FILL01 ${filled?.status} ${JSON.stringify(filled?.message)} (want failed/suite-failed and ENOSPC)`,
      );

      const envFile = join(work, ".env");
      const originalEnv = readFileSync(envFile, "utf8");
      const services = compose(["config", "--services"]).stdout.split("\n").filter((name) => ["app", "pdf", "caddy"].includes(name));
      const startedAt = (service) => docker(["inspect", "--format", "{{.State.StartedAt}} {{.RestartCount}} {{.State.Running}}", must(compose(["ps", "-q", service]), service)]).stdout.trim();
      try {
        writeFileSync(envFile, originalEnv + "TB_RUN_MEMORY=1g\n");
        composeOk(["up", "-d", "--pull", "never", "runner"], "recreate runner with TB_RUN_MEMORY=1g");
        await runnerHealthy();
        const before = Object.fromEntries(services.map((name) => [name, startedAt(name)]));
        const hog = await stressRun("memory");
        let left = runContainers();
        for (const end = Date.now() + 40_000; left.length && Date.now() < end; left = runContainers()) await sleep(1000);
        const after = Object.fromEntries(services.map((name) => [name, startedAt(name)]));
        const restarted = services.filter((name) => before[name] !== after[name] || !after[name].endsWith("true"));
        const next = await waitRun(expectStatus(startRun(A, suiteIds.A), 201, "run after the memory kill").id, A.cookie);
        note(
          "RUNMEM03",
          hog.done.status === "error" && hog.done.errorCode === "out-of-memory" && !hog.items.length && !restarted.length && !left.length && ["passed", "failed"].includes(next.status),
          `TB_RUN_MEMORY=1g, a suite that eats memory: run ${hog.done.status}/${hog.done.errorCode}, ${hog.items.length} results, services restarted or stopped: ${restarted.join(",") || "none"}, run containers left ${left.length}, next run ${next.status}/${next.errorCode}`,
        );
      } finally {
        writeFileSync(envFile, originalEnv);
        composeOk(["up", "-d", "--pull", "never", "runner"], "restore runner");
        await runnerHealthy();
      }
    } else log("  skip  RUNMEM01 to RUNMEM04: this image has no runner");

    // ---- PRB15: the sample project's own suites ----
    if (sample) await runSample(sample);

    const diffs = [...failed];
    for (const id of REQUIRED_EXPOSURES) log(`  criterion ${id}: ${failed.has(id) ? "EXPOSED: " + messages.get(id) : "closed"}`);
    log(`probe cases failed in any run: ${diffs.sort().join(", ") || "none"}`);
    return verdict(diffs, options.expectExposed, options.expectExposed ? [] : driverFailed);

    // The sample project's own Vitest and Playwright suites, installed from the network like an operator would.
    async function prepareSample() {
      const S = makeProject("S", "Sample " + hex(2));
      // One folder of browsers per repository (new image: /data/ms-playwright/<repo>, mounted at /data/ms-playwright in that repository's runs).
      S.browsers = state.hasRunner ? "/data/ms-playwright" : "/data/ms-playwright/" + S.repo;
      const dir = join(ROOT, "examples", "sample-project");
      const tracked = ["package.json", "playwright.config.mjs", "vitest.config.mjs", "tests/math.test.mjs", "e2e/page.spec.mjs"];
      inRepo(S.repo, ["node", "-e", WRITER(gzipSync(JSON.stringify(Object.fromEntries(tracked.map((name) => [name, readFileSync(join(dir, name), "utf8")])))).toString("base64"))], "write sample project");
      log("installing the sample project's dependencies (npm) ...");
      // TB-020: with a runner the install runs under the default cap; its cgroup's memory.peak is read at the end of the same command.
      const PEAK = 'echo "MEMORY_PEAK=$(cat /sys/fs/cgroup/memory.peak 2>/dev/null || echo n/a)"';
      const peak = (text) => /MEMORY_PEAK=(\S+)/.exec(text)?.[1] ?? "n/a";
      const mib = (bytes) => (/^\d+$/.test(bytes) ? Math.round(Number(bytes) / 1024 ** 2) + " MiB" : bytes);
      if (state.hasRunner) {
        const out = inRepo(S.repo, ["sh", "-c", `npm install --no-audit --no-fund --no-progress; code=$?; ${PEAK}; exit $code`], "npm install");
        log(`MEMORY npm install of the sample project under the default cap: peak ${mib(peak(out))}`);
      } else inRepo(S.repo, ["npm", "install", "--no-audit", "--no-fund", "--no-progress"], "npm install");
      log("installing Playwright's chromium ...");
      if (state.hasRunner) {
        // The same download into the job container's tmpfs, only to read its peak; the real install follows below.
        const probe = docker(["exec", "-i", must(compose(["ps", "-q", "runner"]), "runner"), "node", "/app/packages/runners/src/prepare.ts", "repo", S.repo, "--", "sh", "-c", `PLAYWRIGHT_BROWSERS_PATH=/tmp/pw node node_modules/@playwright/test/cli.js install chromium >/dev/null 2>&1; code=$?; ${PEAK}; echo "EXIT=$code"`], { timeout: 900_000 });
        log(`MEMORY chromium install under the default cap: peak ${mib(peak(probe.stdout ?? ""))}, ${/EXIT=(\d+)/.exec(probe.stdout ?? "")?.[0] ?? "no exit line: " + why(probe)}`);
      }
      if (state.hasRunner) must(docker(["exec", "-i", must(compose(["ps", "-q", "runner"]), "runner"), "node", "/app/packages/runners/src/prepare.ts", "browsers", S.repo], { timeout: 900_000 }), "prepare browsers");
      else must(docker(["exec", "-e", "PLAYWRIGHT_BROWSERS_PATH=" + S.browsers, "-w", "/data/repos/" + S.repo, state.app, "node", "node_modules/@playwright/test/cli.js", "install", "chromium"], { timeout: 900_000 }), "playwright install");
      return S;
    }

    async function runSample(S) {
      for (const [name, value, kind] of [["SAMPLE_TOKEN", "st-" + hex(10), "env"], ["SAMPLE_KEY_FILE", '{"ok":true}', "file"]])
        expectStatus(api("PUT", `/api/v1/projects/${S.id}/secrets`, { cookie: admin, body: { name, value, kind } }), 200, "set secret " + name);
      const suites = [
        ["vitest", "vitest", {}, ["SAMPLE_TOKEN", "SAMPLE_KEY_FILE"], ["ENV01", "ENV02", "SUM01", "SUM02", "SUM03"]],
        ["playwright", "playwright", { PLAYWRIGHT_BROWSERS_PATH: S.browsers }, [], ["UI01", "UI02"]],
      ];
      for (const [name, kind, env, secretNames, want] of suites) {
        const suite = expectStatus(api("POST", `/api/v1/projects/${S.id}/suites`, { cookie: admin, body: { name, kind, repositoryId: S.repoId, env, secretNames, timeoutMinutes: 10 } }), 201, "create suite " + name);
        const run = expectStatus(startRun(S, suite.id), 201, "start " + name);
        const done = await waitRun(run.id, S.cookie, 420_000);
        const items = results(run.id, S.cookie);
        const ids = items.map((item) => item.caseId).sort();
        const images = kind === "playwright" ? expectStatus(api("GET", `/api/v1/runs/${run.id}/artifacts`, { cookie: S.cookie }), 200, "artifacts").items.filter((item) => item.kind === "screenshot" || item.kind === "visual-diff").length : 0;
        const detail = `${name} run ${run.id}: ${done.status}${done.errorCode ? "/" + done.errorCode : ""}, ${done.passed}/${done.total} passed, cases ${ids.join(",")}, ${images} image(s)`;
        note(`PRB15-${name}`, done.status === "passed" && JSON.stringify(ids) === JSON.stringify(want) && items.every((item) => item.status === "passed") && (kind !== "playwright" || images >= 1), detail);
      }
    }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }
  const outcome = await main(options);
  process.exit(outcome === "RUN CHECK OK" ? 0 : 1);
}
