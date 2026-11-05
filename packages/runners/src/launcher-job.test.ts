import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, request, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { repositoryOrigin, repositoryPresence, runJob } from "./confined.ts";
import { DEFAULT_RUN_MEMORY, parseOrigin, REPO_JOB, RUN_ENTRY, RUN_ENV, SENTINEL, startLauncher } from "./launcher.ts";

// A limit unlike the default (2 GiB), so a test shows that the value comes from the launcher's options.
const JOB_MEMORY = 3 * 1024 ** 3;

// Repository jobs of the hosted launcher (ADR 0007) against a stand-in Docker Engine that also carries out the
// fixed mkdir and rm commands on the test's folders, so the launcher's own folder checks see their effect.
const JOB_ID = "JOB-20261028T101500Z-0A1B2C3D";
const PROJECT = "tbjob";
let base: string;
let volumeRoot: string;
let dataDir: string;
let repos: string;
let gitRoot: string;
let scratch: string;
let engineSocket: string;
let engineServer: Server;
let launcher: ReturnType<typeof startLauncher>;
let launcherSocket: string;

interface Container {
  id: string;
  name: string;
  body: any;
  stream?: Duplex;
  removed: boolean;
}
const containers: Container[] = [];
/** How a container behaves, by its step (the last part of its name); default: sentinel and exit 0. */
let behave: (step: string) => { output?: Array<[1 | 2, string]>; exit?: number; keepOpen?: boolean; oom?: boolean } = () => ({});
/** TB-020: every GET /containers/<id>/json, with its step and whether the container was already removed. */
const inspects: Array<{ id: string; step: string; removedAlready: boolean }> = [];
/** What the inspect answers: a State.OOMKilled from `behave`, or this reply instead (an Engine that fails or says something else). */
let inspectReply: ((container: Container, oom: boolean) => [number, unknown]) | null = null;
const stepOf = (container: Container) => container.name.slice(`${PROJECT}-job-${JOB_ID}-`.length);

const pipe = (name: string) => (process.platform === "win32" ? `\\\\.\\pipe\\tb-${name}-${randomUUID()}` : join(base, name + ".sock"));
const frame = (type: 1 | 2, text: string) => {
  const data = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(data.length, 4);
  return Buffer.concat([header, data]);
};

function engineHandler(req: IncomingMessage, body: string): [number, unknown] {
  const url = new URL(req.url ?? "", "http://engine");
  const key = `${req.method} ${url.pathname}`;
  if (key === "GET /version") return [200, { ApiVersion: "1.47" }];
  if (key === "GET /v1.45/containers/self-id/json")
    return [200, { Image: "sha256:launcher-image", Mounts: [{ Type: "volume", Name: "tbjob_data", Destination: volumeRoot }], Config: { Labels: { "com.docker.compose.project": PROJECT } } }];
  if (key === `GET /v1.45/networks/${PROJECT}-runs`)
    return [200, { Driver: "bridge", EnableIPv6: false, Internal: false, Options: { "com.docker.network.bridge.enable_icc": "false" }, Labels: { "test-bench.runs": PROJECT } }];
  if (key === "GET /v1.45/containers/json") return [200, []];
  if (key === "POST /v1.45/containers/create") {
    const container = { id: "j" + containers.length, name: url.searchParams.get("name")!, body: JSON.parse(body), removed: false };
    containers.push(container);
    return [201, { Id: container.id }];
  }
  const inspected = /^\/v1\.45\/containers\/([^/]+)\/json$/.exec(url.pathname);
  const target = inspected && containers.find((item) => item.id === inspected[1]);
  if (req.method === "GET" && target) {
    inspects.push({ id: target.id, step: stepOf(target), removedAlready: target.removed });
    const oom = behave(stepOf(target)).oom === true;
    return inspectReply ? inspectReply(target, oom) : [200, { State: { OOMKilled: oom, ExitCode: behave(stepOf(target)).exit ?? 0 } }];
  }
  let match = /^\/v1\.45\/containers\/([^/]+)\/(start|wait|stop)$/.exec(url.pathname);
  const container = match && containers.find((item) => item.id === match![1]);
  if (req.method === "POST" && match && container) {
    const how = { output: [[1, SENTINEL + "\n"]] as Array<[1 | 2, string]>, exit: 0, keepOpen: false, ...behave(stepOf(container)) };
    if (match[2] === "start") {
      // The fixed folder commands act on the real folders, as uid 1000 would in the container.
      const [, , program, ...args] = container.body.Cmd as string[];
      if (program === "/usr/bin/mkdir") for (const path of args.slice(2)) mkdirSync(path, { recursive: true });
      if (program === "/usr/bin/rm") for (const path of args.slice(2)) rmSync(path, { recursive: true, force: true });
      for (const [type, text] of how.output) container.stream?.write(frame(type, text));
      if (!how.keepOpen) container.stream?.end();
      return [204, null];
    }
    if (match[2] === "wait") return [200, { StatusCode: how.exit }];
    container.stream?.end();
    return [204, null];
  }
  match = /^\/v1\.45\/containers\/([^/]+)$/.exec(url.pathname);
  if (req.method === "DELETE" && match) {
    const found = containers.find((item) => item.id === match![1]);
    if (found) found.removed = true;
    return [204, null];
  }
  return [404, { message: "unexpected " + key }];
}

function call(path: string, body?: unknown, onResponse?: () => void) {
  let req: ReturnType<typeof request>;
  const done = new Promise<{ status: number; text: string; lines: any[] }>((resolve, reject) => {
    req = request({ socketPath: launcherSocket, method: body === undefined ? "GET" : "POST", path, agent: false }, (res) => {
      onResponse?.();
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const lines = res.headers["content-type"] === "application/x-ndjson" ? text.split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
        resolve({ status: res.statusCode ?? 0, text, lines });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  return { done, abort: () => req.destroy() };
}

async function until(check: () => boolean) {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((done) => setTimeout(done, 50));
  assert.ok(check(), "condition not reached");
}

const URL_OK = "https://gitlab.example.com/group/app.git";
const clone = (name: string, overrides: Record<string, unknown> = {}) => ({ op: "clone", jobId: JOB_ID, repository: join(repos, name), url: URL_OK, branch: null, fresh: false, ...overrides });
const BASE = "0123456789abcdef0123456789abcdef01234567";
const BASE_12 = BASE.slice(0, 12);
const BASE_64 = "0123456789abcdef".repeat(4);
const update = (name: string, overrides: Record<string, unknown> = {}) => ({ op: "update", jobId: JOB_ID, repository: join(repos, name), url: URL_OK, branch: null, base: BASE, ...overrides });
const mounts = (container: Container) => container.body.HostConfig.Mounts.map((mount: any) => `${mount.Target}:${mount.VolumeOptions.Subpath}:${mount.ReadOnly ? "ro" : "rw"}`);
const exists = (path: string) => stat(path).then(() => true, () => false);

before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "tb-launcher-job-")));
  volumeRoot = join(base, "data");
  dataDir = join(volumeRoot, "test-bench");
  repos = join(volumeRoot, "repos");
  gitRoot = join(volumeRoot, "git");
  scratch = join(dataDir, "tmp", JOB_ID);
  for (const dir of [join(repos, "web", "node_modules", "@playwright", "test"), join(repos, "plain"), join(gitRoot, "web"), scratch]) await mkdir(dir, { recursive: true });
  await writeFile(join(repos, "web", "node_modules", "@playwright", "test", "cli.js"), "");
  engineSocket = pipe("engine");
  engineServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const [status, body] = engineHandler(req, Buffer.concat(chunks).toString("utf8"));
      res.writeHead(status, { "Content-Type": "application/json" }).end(body === null ? undefined : JSON.stringify(body));
    });
  });
  engineServer.on("upgrade", (req: IncomingMessage, stream: Duplex) => {
    const id = /containers\/([^/]+)\/attach/.exec(req.url ?? "")?.[1];
    const container = containers.find((item) => item.id === id);
    if (!container) return void stream.destroy();
    stream.on("error", () => {});
    container.stream = stream;
    stream.write("HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
  });
  await new Promise<void>((done) => engineServer.listen(engineSocket, done));
  launcherSocket = pipe("launcher");
  launcher = startLauncher(launcherSocket, { docker: engineSocket, dataDir, self: "self-id", jobMemory: JOB_MEMORY, runMemory: DEFAULT_RUN_MEMORY });
  await new Promise<void>((done) => (launcher.server.listening ? done() : launcher.server.once("listening", done)));
});
after(async () => {
  await launcher.close();
  await new Promise((done) => engineServer.close(done));
  await rm(base, { recursive: true, force: true });
});

test("validation per operation: exact keys, job ID, repository shape, address, branch; no container for any refusal", async () => {
  await mkdir(join(repos, "hand", ".git"), { recursive: true });
  const linked = join(repos, "linked");
  const canLink = await symlink(dataDir, linked, "dir").then(() => true, () => false);
  for (const name of ["git-file", "git-link"]) await mkdir(join(repos, name), { recursive: true });
  await writeFile(join(gitRoot, "git-file"), "");
  const gitLinked = canLink && (await symlink(join(gitRoot, "web"), join(gitRoot, "git-link"), "dir").then(() => true, () => false));
  const { base: _base, ...noBase } = update("web");
  const cases: Array<[unknown, number, string]> = [
    [{ ...clone("web"), extra: 1 }, 400, "invalid"],
    [{ ...clone("web"), op: "update" }, 400, "invalid"],
    [{ ...clone("web"), op: "run" }, 400, "invalid"],
    [{ op: "clone", jobId: JOB_ID }, 400, "invalid"],
    [clone("web", { jobId: "RUN-20261028T101500Z-0A1B2C3D" }), 400, "invalid"],
    [clone("web", { jobId: "JOB-1-../../x" }), 400, "invalid"],
    [clone("web", { url: "https://oauth2:secret@gitlab.example.com/group/app.git" }), 400, "invalid"],
    [clone("web", { url: "http://gitlab.example.com/group/app.git" }), 400, "invalid"],
    [clone("web", { url: "ext::sh -c id" }), 400, "invalid"],
    [clone("web", { branch: "-upload-pack=x" }), 400, "invalid"],
    [clone("web", { branch: "a..b" }), 400, "invalid"],
    [clone("web", { fresh: "yes" }), 400, "invalid"],
    [clone("web", { jobId: "JOB-20261028T101500Z-FFFFFFFF" }), 400, "invalid"],
    [clone("web", { repository: join(repos, "..", "web") }), 400, "repository-not-allowed"],
    [clone("web", { repository: join(repos, "web", "nested") }), 400, "repository-not-allowed"],
    [clone("web", { repository: "repos/web" }), 400, "repository-not-allowed"],
    [clone("hand", { fresh: true }), 409, "folder-in-use"],
    [{ op: "adopt", jobId: JOB_ID, repository: join(repos, "missing"), url: URL_OK }, 400, "repository-not-allowed"],
    [{ op: "adopt", jobId: JOB_ID, repository: join(repos, "web"), url: URL_OK, branch: null }, 400, "invalid"],
    [{ op: "install", jobId: JOB_ID, repository: join(repos, "plain") }, 400, "no-lockfile"],
    [{ op: "browsers", jobId: JOB_ID, repository: join(repos, "plain") }, 400, "tool-not-installed"],
    [{ op: "install", jobId: JOB_ID, repository: join(repos, "plain"), argv: ["sh"] }, 400, "invalid"],
    [noBase, 400, "invalid"],
    [{ ...update("web"), fresh: false }, 400, "invalid"],
    ...["", "0123456789AB", "0123456789a", "0123456789abc", "--all", "HEAD~1234567", 123456789012, ...[11, 13, 39, 41, 63, 65, 100].map((length) => BASE_64.slice(0, length).padEnd(length, "0")), BASE.toUpperCase(), BASE_64.toUpperCase(), BASE.slice(0, 39) + "g", BASE.slice(0, 39) + "-", " " + BASE, BASE + "\n", ["0123456789ab"], { base: BASE }].map((base): [unknown, number, string] => [update("web", { base }), 400, "invalid"]),
    [update("web", { branch: "-upload-pack=x" }), 400, "invalid"],
    [update("web", { url: "https://oauth2:secret@gitlab.example.com/group/app.git" }), 400, "invalid"],
    [update("web", { jobId: "JOB-20261028T101500Z-FFFFFFFF" }), 400, "invalid"],
    [update("missing"), 400, "repository-not-allowed"],
    [update("web", { repository: join(repos, "..", "web") }), 400, "repository-not-allowed"],
    [update("git-file"), 400, "repository-not-allowed"],
  ];
  if (canLink) {
    cases.push([clone("linked"), 400, "repository-not-allowed"]);
    cases.push([{ op: "install", jobId: JOB_ID, repository: linked }, 400, "repository-not-allowed"]);
    cases.push([update("linked"), 400, "repository-not-allowed"]);
  }
  if (gitLinked) cases.push([update("git-link"), 400, "repository-not-allowed"]);
  const before = containers.length;
  for (const [body, status, code] of cases) {
    const reply = await call("/job", body).done;
    assert.deepEqual([reply.status, JSON.parse(reply.text).error], [status, code], JSON.stringify(body));
  }
  assert.equal(containers.length, before, "no container created");
  assert.ok(await exists(join(repos, "hand", ".git")), "a hand clone is never touched");
});

test("AC7, AC5: update accepts a null, 12, 40 or 64 lowercase hex base and passes it as the last argument of fetch and checkout", async () => {
  behave = () => ({});
  for (const base of [BASE_12, BASE, BASE_64]) {
    const start = containers.length;
    const reply = await call("/job", update("web", { base })).done;
    assert.deepEqual(reply.lines.at(-1), { exit: 0 }, base + reply.text);
    const steps = containers.slice(start);
    assert.deepEqual(steps.map(stepOf), ["fetch", "checkout"]);
    assert.equal(steps[0]!.body.Cmd.at(-1), base, "fetch");
    assert.equal(steps[1]!.body.Cmd.at(-1), base, "checkout");
  }
  const start = containers.length;
  assert.deepEqual((await call("/job", update("web", { base: null })).done).lines.at(-1), { exit: 0 });
  assert.deepEqual(containers.slice(start).map((item) => item.body.Cmd.at(-1)), ["", ""]);
});

test("clone: fetch holds the git directory and run.env but no checkout; checkout holds the git directory read-only and no env file", async () => {
  behave = () => ({});
  const start = containers.length;
  const reply = await call("/job", clone("web", { branch: "feature/x" })).done;
  assert.equal(reply.status, 200, reply.text);
  assert.deepEqual(reply.lines.at(-1), { exit: 0 });
  const steps = containers.slice(start);
  assert.deepEqual(steps.map(stepOf), ["fetch", "checkout"]);
  const [fetch, checkout] = steps as [Container, Container];
  const gitDir = join(gitRoot, "web");
  const repo = join(repos, "web");
  assert.deepEqual(mounts(fetch), [`${gitDir}:git/web:rw`, `${scratch}:test-bench/tmp/${JOB_ID}:rw`]);
  assert.deepEqual(fetch.body.Cmd, [join(scratch, "run.env"), "/tmp", process.execPath, REPO_JOB, "fetch", gitDir, URL_OK, "feature/x", ""]);
  assert.deepEqual(mounts(checkout), [`${gitDir}:git/web:ro`, `${repo}:repos/web:rw`]);
  assert.deepEqual(checkout.body.Cmd, ["-", "/tmp", process.execPath, REPO_JOB, "checkout", gitDir, repo, "1", ""]);
  for (const container of steps) {
    assert.equal(container.name, `${PROJECT}-job-${JOB_ID}-${stepOf(container)}`);
    assert.deepEqual(container.body.Labels, { "test-bench.run-of": PROJECT, "test-bench.job-id": JOB_ID });
    assert.deepEqual(container.body.Env, RUN_ENV, "constant environment: the credential only travels in run.env");
    assert.deepEqual(container.body.Entrypoint, [RUN_ENTRY]);
    assert.ok(!JSON.stringify(container.body).includes("TB_GIT"), "no credential variable in the configuration");
    assert.ok(container.removed);
  }
  // Default branch: an empty argument, the script asks GitLab.
  const next = containers.length;
  await call("/job", clone("web")).done;
  assert.equal(containers[next]!.body.Cmd.at(-2), "");
});

test("update: fetch and checkout from the base without clean, same mounts as a clone; an absent git directory is created first", async () => {
  behave = () => ({});
  const repo = join(repos, "web");
  const gitDir = join(gitRoot, "web");
  let start = containers.length;
  const reply = await call("/job", update("web", { branch: "feature/x" })).done;
  assert.deepEqual(reply.lines.at(-1), { exit: 0 }, reply.text);
  let steps = containers.slice(start);
  assert.deepEqual(steps.map(stepOf), ["fetch", "checkout"]);
  const [fetch, checkout] = steps as [Container, Container];
  assert.deepEqual(mounts(fetch), [`${gitDir}:git/web:rw`, `${scratch}:test-bench/tmp/${JOB_ID}:rw`]);
  assert.deepEqual(fetch.body.Cmd, [join(scratch, "run.env"), "/tmp", process.execPath, REPO_JOB, "fetch", gitDir, URL_OK, "feature/x", BASE]);
  assert.deepEqual(mounts(checkout), [`${gitDir}:git/web:ro`, `${repo}:repos/web:rw`]);
  assert.deepEqual(checkout.body.Cmd, ["-", "/tmp", process.execPath, REPO_JOB, "checkout", gitDir, repo, "0", BASE]);
  for (const container of steps) {
    assert.deepEqual(container.body.Env, RUN_ENV);
    assert.deepEqual(container.body.Labels, { "test-bench.run-of": PROJECT, "test-bench.job-id": JOB_ID });
    assert.ok(container.removed);
  }
  start = containers.length;
  await call("/job", update("web", { base: null })).done;
  assert.deepEqual(containers.slice(start).map((item) => item.body.Cmd.slice(-2)), [["", ""], ["0", ""]], "no base: empty argument to both");

  // An adopted hand clone's first update: only the git directory is made; the checkout and its .git stay.
  await mkdir(join(repos, "adopted", ".git"), { recursive: true });
  start = containers.length;
  assert.deepEqual((await call("/job", update("adopted", { base: null })).done).lines.at(-1), { exit: 0 });
  steps = containers.slice(start);
  assert.deepEqual(steps.map(stepOf), ["folders", "fetch", "checkout"]);
  assert.deepEqual(steps[0]!.body.Cmd, ["-", volumeRoot, "/usr/bin/mkdir", "-p", "--", join(gitRoot, "adopted")]);
  assert.ok((await exists(join(gitRoot, "adopted"))) && (await exists(join(repos, "adopted", ".git"))));
});

test("update: the fetch's code (no checkout), 20, confinement-failed and a hang-up; never a clean or rm step, folders kept", async () => {
  const repo = join(repos, "web");
  await writeFile(join(repo, "written-by-run.txt"), "");
  const start = containers.length;
  const cases: Array<[(step: string) => ReturnType<typeof behave>, unknown[], string[]]> = [
    [(step) => (step === "fetch" ? { exit: 12 } : {}), [{ exit: 12 }], ["fetch"]],
    [(step) => (step === "fetch" ? { exit: 14 } : {}), [{ exit: 14 }], ["fetch"]],
    [(step) => (step === "checkout" ? { exit: 1 } : {}), [{ exit: 20 }], ["fetch", "checkout"]],
    [(step) => (step === "fetch" ? { output: [[1, "not the sentinel\n"]] } : {}), [{ error: "confinement-failed" }], ["fetch"]],
  ];
  for (const [how, lines, names] of cases) {
    behave = how;
    const from = containers.length;
    const reply = await call("/job", update("web")).done;
    assert.deepEqual(reply.lines.filter((line) => !("s" in line)), lines, reply.text);
    assert.deepEqual(containers.slice(from).map(stepOf), names);
  }
  // A hang-up (cancel, restart, timeout) during the fetch: the container goes, nothing else runs.
  behave = (step) => (step === "fetch" ? { keepOpen: true } : {});
  let opened!: () => void;
  const started = new Promise<void>((done) => (opened = done));
  const from = containers.length;
  const job = call("/job", update("web"), () => opened());
  await started;
  await until(() => containers.slice(from).some((item) => stepOf(item) === "fetch"));
  job.abort();
  await job.done.catch(() => {});
  assert.equal((await call("/idle").done).status, 200);
  assert.deepEqual(containers.slice(from).map(stepOf), ["fetch"]);
  behave = () => ({});

  const used = containers.slice(start);
  assert.ok(used.every((item) => item.removed));
  assert.ok(!used.some((item) => item.body.Cmd.includes("/usr/bin/rm") || /clean/.test(stepOf(item))), "no rm or clean container");
  assert.ok(used.filter((item) => stepOf(item) === "checkout").every((item) => item.body.Cmd.at(-2) === "0"), "checkout never cleans");
  assert.ok((await exists(join(repo, "written-by-run.txt"))) && (await exists(join(gitRoot, "web"))), "checkout and git directory kept");
});

test("TB-018 AC17: an update whose fetch prunes starts the same two containers; only the fetch holds the git directory read-write, no container shares it with a checkout; cleanup lines and exit 14 pass through", async () => {
  const gitDir = join(gitRoot, "web");
  const cleanup = "Cleaned up git data: 1.4 GB to 610 MB";
  const marker = 'TEST_BENCH_PRUNE {"before":1503238554,"after":639631360}';
  const output: Array<[1 | 2, string]> = [[1, SENTINEL + "\n"], [1, cleanup + "\n"], [1, marker + "\n"]];
  for (const [how, last, names] of [
    [(step: string) => (step === "fetch" ? { output } : {}), { exit: 0 }, ["fetch", "checkout"]],
    [(step: string) => (step === "fetch" ? { output, exit: 14 } : {}), { exit: 14 }, ["fetch"]],
  ] as const) {
    behave = how;
    const start = containers.length;
    const reply = await call("/job", update("web")).done;
    assert.deepEqual(reply.lines.at(-1), last, reply.text);
    const steps = containers.slice(start);
    assert.deepEqual(steps.map(stepOf), names, "no new step name or container");
    const sent = reply.lines.filter((line) => "s" in line).map((line) => String(line.d));
    assert.ok(sent.some((text) => text.includes(cleanup)) && sent.some((text) => text.includes(marker)), "the fetch's stdout reaches the app: " + reply.text);
    const readWrite = steps.filter((step) => mounts(step).some((mount: string) => mount.startsWith(`${gitDir}:`) && mount.endsWith(":rw")));
    assert.deepEqual(readWrite.map(stepOf), ["fetch"], "only the fetch writes the git directory");
    for (const step of steps) assert.ok(!mounts(step).some((mount: string) => mount.startsWith(`${join(repos, "web")}:`)) || stepOf(step) === "checkout", stepOf(step) + " holds the checkout");
    const [fetch] = steps as [Container];
    assert.deepEqual(mounts(fetch), [`${gitDir}:git/web:rw`, `${scratch}:test-bench/tmp/${JOB_ID}:rw`], "the fetch container keeps its two mounts");
    assert.ok(steps.every((step) => step.removed));
  }
  behave = () => ({});
});

test("clone: the fetch's code when it fails (no checkout), 20 when the checkout fails, confinement-failed as its own line", async () => {
  behave = (step) => (step === "fetch" ? { exit: 10 } : {});
  let start = containers.length;
  assert.deepEqual((await call("/job", clone("web")).done).lines.at(-1), { exit: 10 });
  assert.deepEqual(containers.slice(start).map(stepOf), ["fetch"]);
  behave = (step) => (step === "checkout" ? { exit: 1 } : {});
  assert.deepEqual((await call("/job", clone("web")).done).lines.at(-1), { exit: 20 });
  behave = (step) => (step === "fetch" ? { output: [[1, "not the sentinel\n"]] } : {});
  start = containers.length;
  assert.deepEqual((await call("/job", clone("web")).done).lines, [{ error: "confinement-failed" }]);
  assert.deepEqual(containers.slice(start).map(stepOf), ["fetch"]);
  assert.ok(containers.slice(start).every((item) => item.removed));
});

test("fresh clone: cleans first, creates both folders, and removes them again after a failure", async () => {
  behave = (step) => (step === "fetch" ? { output: [[1, SENTINEL + "\n"], [2, "fatal: repository not found\n"]], exit: 11 } : {});
  await mkdir(join(repos, "new", "partial"), { recursive: true });
  const start = containers.length;
  const reply = await call("/job", clone("new", { fresh: true })).done;
  assert.deepEqual(reply.lines.at(-1), { exit: 11 });
  assert.ok(reply.lines.some((line) => line.s === "stderr" && line.d.includes("not found")));
  const steps = containers.slice(start);
  assert.deepEqual(steps.map(stepOf), ["pre-clean", "folders", "fetch", "post-clean"]);
  assert.deepEqual(mounts(steps[0]!), [`${repos}:repos:rw`, `${gitRoot}:git:rw`]);
  assert.deepEqual(steps[0]!.body.Cmd, ["-", repos, "/usr/bin/rm", "-rf", "--", join(repos, "new"), join(gitRoot, "new")]);
  assert.deepEqual(steps[1]!.body.Cmd, ["-", volumeRoot, "/usr/bin/mkdir", "-p", "--", join(repos, "new"), join(gitRoot, "new")]);
  assert.ok(!(await exists(join(repos, "new"))) && !(await exists(join(gitRoot, "new"))), "nothing left that could count as on the VM");

  behave = () => ({});
  assert.deepEqual((await call("/job", clone("new", { fresh: true })).done).lines.at(-1), { exit: 0 });
  assert.ok((await exists(join(repos, "new"))) && (await exists(join(gitRoot, "new"))), "kept after success");
});

test("fresh clone: a hang-up during the fetch still removes the folders inside the slot; /idle waits for it", async () => {
  behave = (step) => (step === "fetch" ? { keepOpen: true } : {});
  await rm(join(repos, "hang"), { recursive: true, force: true });
  let opened!: () => void;
  const started = new Promise<void>((done) => (opened = done));
  const start = containers.length;
  const job = call("/job", clone("hang", { fresh: true }), () => opened());
  await started;
  await until(() => containers.slice(start).some((item) => stepOf(item) === "fetch"));
  assert.ok(await exists(join(repos, "hang")));
  job.abort();
  await job.done.catch(() => {});
  assert.equal((await call("/idle").done).status, 200);
  const steps = containers.slice(start);
  assert.deepEqual(steps.map(stepOf), ["pre-clean", "folders", "fetch", "post-clean"]);
  assert.ok(steps.every((item) => item.removed), "every container removed before /idle answered");
  assert.ok(!(await exists(join(repos, "hang"))) && !(await exists(join(gitRoot, "hang"))));
  behave = () => ({});
});

test("adopt, install and browsers: fixed commands, the checkout only, never the git directory", async () => {
  behave = () => ({});
  await writeFile(join(repos, "web", "pnpm-lock.yaml"), "");
  await writeFile(join(repos, "plain", "package-lock.json"), "{}");
  const run = async (body: Record<string, unknown>) => {
    const start = containers.length;
    const reply = await call("/job", { jobId: JOB_ID, ...body }).done;
    assert.deepEqual(reply.lines.at(-1), { exit: 0 }, reply.text);
    return containers.slice(start);
  };
  const [adopt] = await run({ op: "adopt", repository: join(repos, "web"), url: URL_OK });
  assert.deepEqual(adopt!.body.Cmd, ["-", "/tmp", process.execPath, REPO_JOB, "adopt", join(repos, "web"), URL_OK]);
  assert.deepEqual(mounts(adopt!), [`${join(repos, "web")}:repos/web:rw`]);
  const [pnpm] = await run({ op: "install", repository: join(repos, "web") });
  assert.deepEqual(pnpm!.body.Cmd, ["-", join(repos, "web"), "corepack", "pnpm", "install", "--frozen-lockfile"]);
  assert.deepEqual(mounts(pnpm!), [`${join(repos, "web")}:repos/web:rw`]);
  const [npm] = await run({ op: "install", repository: join(repos, "plain") });
  assert.deepEqual(npm!.body.Cmd, ["-", join(repos, "plain"), "npm", "ci"]);
  const steps = await run({ op: "browsers", repository: join(repos, "web") });
  assert.deepEqual(steps.map(stepOf), ["browsers-folder", "browsers"]);
  const browsers = steps[1]!;
  assert.deepEqual(mounts(browsers), [`${join(repos, "web")}:repos/web:ro`, `${join(volumeRoot, "ms-playwright")}:ms-playwright/web:rw`]);
  assert.deepEqual(browsers.body.Cmd, ["-", join(repos, "web"), process.execPath, join(repos, "web", "node_modules", "@playwright", "test", "cli.js"), "install", "chromium"]);
  assert.ok(browsers.body.Env.includes("PLAYWRIGHT_BROWSERS_PATH=" + join(volumeRoot, "ms-playwright")));
  for (const container of [adopt!, pnpm!, npm!, ...steps]) assert.ok(!mounts(container).some((mount: string) => mount.includes(":git/")), "no git directory");
});

test("busy: a job and a run share the one slot", async () => {
  behave = (step) => (step === "fetch" ? { keepOpen: true } : {});
  let opened!: () => void;
  const started = new Promise<void>((done) => (opened = done));
  const job = call("/job", clone("web"), () => opened());
  await started;
  const busy = await call("/job", { op: "install", jobId: JOB_ID, repository: join(repos, "web") }).done;
  assert.deepEqual([busy.status, JSON.parse(busy.text).error], [409, "busy"]);
  assert.equal((await call("/run", {}).done).status, 409);
  job.abort();
  await job.done.catch(() => {});
  assert.equal((await call("/idle").done).status, 200);
  behave = () => ({});
});

test("GET /repositories lists real folders only; GET /repositories/<name> reads the origin fail-closed", async () => {
  await writeFile(join(repos, "a-file"), "");
  await symlink(join(repos, "web"), join(repos, "web-link"), "dir").catch(() => {});
  const list = await call("/repositories").done;
  assert.equal(list.status, 200);
  const present: string[] = JSON.parse(list.text).present;
  assert.ok(present.includes("web") && present.includes("plain"));
  assert.ok(!present.includes("a-file") && !present.includes("web-link"));

  await writeFile(join(gitRoot, "web", "config"), `[core]\n\tbare = true\n[remote "origin"]\n\turl = ${URL_OK}\n`);
  assert.deepEqual(JSON.parse((await call("/repositories/web").done).text), { present: true, origin: URL_OK, managed: true });
  await writeFile(join(repos, "hand", ".git", "config"), `[remote "origin"]\n\turl = https://oauth2:glpat-x@gitlab.example.com/group/hand.git\n`);
  assert.deepEqual(JSON.parse((await call("/repositories/hand").done).text), { present: true, origin: "https://gitlab.example.com/group/hand.git", managed: false }, "user info stripped");
  assert.deepEqual(JSON.parse((await call("/repositories/plain").done).text), { present: true, origin: null, managed: false });
  assert.deepEqual(JSON.parse((await call("/repositories/nothing").done).text), { present: false, origin: null, managed: false });
  // A config that is a link is never read.
  await rm(join(repos, "hand", ".git", "config"));
  await symlink(join(gitRoot, "web", "config"), join(repos, "hand", ".git", "config")).catch(() => {});
  assert.equal(JSON.parse((await call("/repositories/hand").done).text).origin, null);
  for (const name of ["..", ".git", "a%2Fb", "-x"]) assert.equal((await call("/repositories/" + name).done).status, 400, name);
});

test("origin parser: anything unusual reads as no origin", () => {
  const good = `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${URL_OK}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`;
  assert.equal(parseOrigin(good), URL_OK);
  assert.equal(parseOrigin(`[REMOTE "origin"]\n\tURL = ${URL_OK}\n`), URL_OK, "section and key names are case-insensitive");
  for (const bad of [
    "",
    `[remote "origin"]\n\turl = ${URL_OK}\n[remote "origin"]\n\turl = ${URL_OK}\n`,
    `[remote "origin"]\n\turl = ${URL_OK}\n[remote "origin"]\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
    `[remote "origin"]\n\turl = ${URL_OK}\n\turl = https://other.example.com/x\n`,
    `[include]\n\tpath = /etc/other\n[remote "origin"]\n\turl = ${URL_OK}\n`,
    `[includeIf "gitdir:/"]\n\tpath = x\n[remote "origin"]\n\turl = ${URL_OK}\n`,
    `[remote "origin"]\n\turl = "${URL_OK}"\n`,
    `[remote "origin"]\n\turl = ${URL_OK}\\\n`,
    `[remote "origin"]\n\turl = ${URL_OK} # comment\n`,
    `[remote "origin"]\n\turl = ${URL_OK}#x\n`,
    `[remote.origin]\n\turl = ${URL_OK}\n`,
    `[remote "Origin"]\n\turl = ${URL_OK}\n`,
    `url = ${URL_OK}\n[remote "origin"]\n`,
    `[remote "origin"] url = ${URL_OK}\n`,
    `[core]\n\tsshCommand = "evil"\n[remote "origin"]\n\turl = ${URL_OK}\n`,
    `[remote "origin"]\n\turl = ${URL_OK}\n\tpushurl = https://oauth2:tok@gitlab.example.com/group/app.git\n`,
    `[url "https://oauth2:tok@gitlab.example.com/"]\n\tinsteadOf = https://gitlab.example.com/\n[remote "origin"]\n\turl = ${URL_OK}\n`,
    `[remote "origin"]\n\turl = ${URL_OK}\n[remote "other"]\n\turl = https://tok@gitlab.example.com/x.git\n`,
    `[http]\n\textraHeader = Authorization: Basic abc\n[remote "origin"]\n\turl = ${URL_OK}\n`,
    `[remote "origin"]\n\turl = ${URL_OK}\n\tExtraHeader = x\n`,
    `[remote "origin"]\n\turl = git@gitlab.example.com:group/app.git\n`,
  ])
    assert.equal(parseOrigin(bad), null, bad);
});

test("app side: runJob streams and reports refusals; presence and origin, null when the launcher is unavailable", async () => {
  behave = (step) => (step === "fetch" ? { output: [[1, SENTINEL + '\nTEST_BENCH_RESULT {"branch":"main","commit":"0123456789ab"}\n']] } : {});
  const lines: string[] = [];
  const options = { socket: launcherSocket, timeoutMs: 60_000, maxOutputBytes: 1024 * 1024, signal: new AbortController().signal, onLine: (line: string) => void lines.push(line) };
  const done = await runJob({ ...options, body: clone("web") });
  assert.deepEqual([done.exitCode, done.refused, done.started, done.idle], [0, null, true, true]);
  assert.ok(lines.includes('TEST_BENCH_RESULT {"branch":"main","commit":"0123456789ab"}'));
  const refused = await runJob({ ...options, body: clone("hand", { fresh: true }) });
  assert.deepEqual([refused.exitCode, refused.refused, refused.started], [null, "folder-in-use", false]);
  assert.equal((await runJob({ ...options, body: { op: "install", jobId: JOB_ID, repository: join(repos, "nothing-here") } })).refused, "repository-not-allowed");
  const gone = await runJob({ ...options, socket: pipe("nobody"), body: clone("web") });
  assert.deepEqual([gone.refused, gone.started], ["runner-unavailable", false]);

  assert.ok((await repositoryPresence(launcherSocket))!.has("web"));
  assert.equal(await repositoryPresence(pipe("nobody")), null);
  assert.deepEqual(await repositoryOrigin(launcherSocket, "web"), { present: true, origin: URL_OK, managed: true });
  assert.equal(await repositoryOrigin(launcherSocket, "../x"), null, "400 is no answer");
  assert.equal(await repositoryOrigin(pipe("nobody"), "web"), null);
  behave = () => ({});
});

// ---------------------------------------------------------------------------------------------------------------------
// TB-020 (ADR 0011): the job containers' memory limit and the `out-of-memory` last line. Criterion numbers are the spec's.
// ---------------------------------------------------------------------------------------------------------------------
const limited = (container: Container) => [container.body.HostConfig.Memory, container.body.HostConfig.MemorySwap];
/** Runs one job and returns its NDJSON last line and the containers it created. */
async function job(body: Record<string, unknown>) {
  const start = containers.length;
  const reply = await call("/job", body).done;
  assert.equal(reply.status, 200, reply.text);
  return { last: reply.lines.at(-1), lines: reply.lines, steps: containers.slice(start) };
}
const OOM = { error: "out-of-memory" };
/** A checkout `capped` that holds the tools and lockfiles of every operation and a git directory, whichever test runs first. */
async function cappedRepository() {
  for (const dir of [join(repos, "capped", "node_modules", "@playwright", "test"), join(gitRoot, "capped")]) await mkdir(dir, { recursive: true });
  await writeFile(join(repos, "capped", "node_modules", "@playwright", "test", "cli.js"), "");
  await writeFile(join(repos, "capped", "pnpm-lock.yaml"), "");
}

test("TB-020 AC1, AC2: every container of every job operation (fetch, checkout, install, browsers, adopt and the folder helpers) has Memory and MemorySwap equal to jobMemory", async () => {
  behave = () => ({});
  await mkdir(join(repos, "capped", "node_modules", "@playwright", "test"), { recursive: true });
  await writeFile(join(repos, "capped", "node_modules", "@playwright", "test", "cli.js"), "");
  await writeFile(join(repos, "capped", "pnpm-lock.yaml"), "");
  await mkdir(join(repos, "capped-adopted", ".git"), { recursive: true });
  const operations: Array<[string, Record<string, unknown>, string[]]> = [
    ["clone, git directory not there yet", clone("capped"), ["folders", "fetch", "checkout"]],
    ["fresh clone", clone("capped-fresh", { fresh: true }), ["pre-clean", "folders", "fetch", "checkout"]],
    ["update", update("capped"), ["fetch", "checkout"]],
    ["update, first one of an adopted clone", update("capped-adopted", { base: null }), ["folders", "fetch", "checkout"]],
    ["install", { op: "install", jobId: JOB_ID, repository: join(repos, "capped") }, ["install"]],
    ["browsers", { op: "browsers", jobId: JOB_ID, repository: join(repos, "capped") }, ["browsers-folder", "browsers"]],
    ["adopt", { op: "adopt", jobId: JOB_ID, repository: join(repos, "capped"), url: URL_OK }, ["adopt"]],
  ];
  for (const [label, body, names] of operations) {
    const { last, steps } = await job(body);
    assert.deepEqual(last, { exit: 0 }, label);
    assert.deepEqual(steps.map(stepOf), names, label);
    for (const container of steps) assert.deepEqual(limited(container), [JOB_MEMORY, JOB_MEMORY], `${label}: ${stepOf(container)}`);
  }
  // A failed fresh clone's post-clean step is capped too.
  behave = (step) => (step === "fetch" ? { exit: 13 } : {});
  const { steps } = await job(clone("capped-fresh", { fresh: true }));
  assert.deepEqual(steps.map(stepOf), ["pre-clean", "folders", "fetch", "post-clean"]);
  for (const container of steps) assert.deepEqual(limited(container), [JOB_MEMORY, JOB_MEMORY], stepOf(container));
  behave = () => ({});
});

test("TB-020 AC5, AC6, AC7: a capped step that exits non-zero with State.OOMKilled true ends the job with the line {error:out-of-memory}, never an exit line; the container is inspected before its removal", async () => {
  await cappedRepository();
  const cases: Array<[string, Record<string, unknown>, string, number, string[]]> = [
    ["clone, fetch killed (137)", clone("capped"), "fetch", 137, ["fetch"]],
    ["clone, a child killed so the fetch exits 1", clone("capped"), "fetch", 1, ["fetch"]],
    ["clone, checkout killed (not exit 20)", clone("capped"), "checkout", 137, ["fetch", "checkout"]],
    ["clone, checkout exits 1", clone("capped"), "checkout", 1, ["fetch", "checkout"]],
    ["update, fetch killed", update("capped"), "fetch", 137, ["fetch"]],
    ["update, fetch exits 14", update("capped"), "fetch", 14, ["fetch"]],
    ["update, checkout killed", update("capped"), "checkout", 137, ["fetch", "checkout"]],
    ["install killed", { op: "install", jobId: JOB_ID, repository: join(repos, "capped") }, "install", 137, ["install"]],
    ["install exits 1", { op: "install", jobId: JOB_ID, repository: join(repos, "capped") }, "install", 1, ["install"]],
    ["browsers killed", { op: "browsers", jobId: JOB_ID, repository: join(repos, "capped") }, "browsers", 137, ["browsers-folder", "browsers"]],
    ["adopt killed", { op: "adopt", jobId: JOB_ID, repository: join(repos, "capped"), url: URL_OK }, "adopt", 137, ["adopt"]],
  ];
  for (const [label, body, killed, exit, names] of cases) {
    behave = (step) => (step === killed ? { exit, oom: true } : {});
    inspects.length = 0;
    const { last, lines, steps } = await job(body);
    assert.deepEqual(last, OOM, label);
    assert.ok(!lines.some((line) => "exit" in line), label + ": no exit line");
    assert.deepEqual(steps.map(stepOf), names, label);
    assert.ok(steps.every((container) => container.removed), label + ": every container removed");
    assert.deepEqual(inspects.map((item) => item.step), [killed], label + ": one inspect, of the killed step only");
    assert.equal(inspects[0]!.removedAlready, false, label + ": inspected before the removal");
  }
  behave = () => ({});
});

test("TB-020 AC5: a fresh clone killed for memory still cleans up its folders, and the last line is out-of-memory", async () => {
  behave = (step) => (step === "fetch" ? { exit: 137, oom: true } : {});
  await rm(join(repos, "oom-fresh"), { recursive: true, force: true });
  const { last, steps } = await job(clone("oom-fresh", { fresh: true }));
  assert.deepEqual(last, OOM);
  assert.deepEqual(steps.map(stepOf), ["pre-clean", "folders", "fetch", "post-clean"]);
  assert.ok(steps.every((container) => container.removed));
  assert.ok(!(await exists(join(repos, "oom-fresh"))) && !(await exists(join(gitRoot, "oom-fresh"))), "nothing left that could count as on the VM");
  behave = () => ({});
});

test("TB-020 AC5, AC6, AC7: no kill, no out-of-memory: exit 0 is a success even when a child was killed (no inspect at all); 137 or any other code without OOMKilled keeps its exit line", async () => {
  await cappedRepository();
  // A step that exits 0 although the kernel killed a child (the prune's repack): a success, and not even inspected.
  behave = (step) => (step === "fetch" ? { exit: 0, oom: true } : {});
  inspects.length = 0;
  assert.deepEqual((await job(update("capped"))).last, { exit: 0 });
  assert.deepEqual(inspects, [], "exit 0 is never inspected");
  for (const exit of [137, 1, 12, 14, 255]) {
    behave = (step) => (step === "fetch" ? { exit, oom: false } : {});
    assert.deepEqual((await job(update("capped"))).last, { exit }, "update fetch " + exit);
  }
  behave = (step) => (step === "install" ? { exit: 137, oom: false } : {});
  assert.deepEqual((await job({ op: "install", jobId: JOB_ID, repository: join(repos, "capped") })).last, { exit: 137 });
  behave = (step) => (step === "checkout" ? { exit: 137, oom: false } : {});
  assert.deepEqual((await job(update("capped"))).last, { exit: 20 }, "a checkout that fails without a kill is still 20");
  behave = () => ({});
});

test("TB-020 AC5, AC7: an inspect that fails or answers anything else keeps the exit code: never a wrong out-of-memory", async () => {
  await cappedRepository();
  behave = (step) => (step === "install" ? { exit: 137, oom: true } : {});
  const install = { op: "install", jobId: JOB_ID, repository: join(repos, "capped") };
  const replies: Array<[string, (container: Container, oom: boolean) => [number, unknown]]> = [
    ["500", () => [500, { message: "boom" }]],
    ["404", () => [404, { message: "no such container" }]],
    ["200 with no State", () => [200, {}]],
    ["200 with a null body", () => [200, null]],
    ["200 with a text", () => [200, "OOMKilled"]],
    ["State without OOMKilled", () => [200, { State: { ExitCode: 137 } }]],
    ["OOMKilled false", () => [200, { State: { OOMKilled: false } }]],
    ["OOMKilled as a string", () => [200, { State: { OOMKilled: "true" } }]],
    ["OOMKilled as a number", () => [200, { State: { OOMKilled: 1 } }]],
    ["404 although OOMKilled is true in the body", () => [404, { State: { OOMKilled: true } }]],
  ];
  try {
    for (const [label, reply] of replies) {
      inspectReply = reply;
      const { last, steps } = await job(install);
      assert.deepEqual(last, { exit: 137 }, label);
      assert.ok(steps.every((container) => container.removed), label + ": still removed");
    }
  } finally {
    inspectReply = null;
    behave = () => ({});
  }
});

test("TB-020 AC10, AC11: a hang-up (timeout, cancel, restart) during a capped step ends it without an inspect and without an out-of-memory line; the container is removed", async () => {
  await cappedRepository();
  behave = (step) => (step === "fetch" ? { keepOpen: true, oom: true, exit: 137 } : {});
  inspects.length = 0;
  let opened!: () => void;
  const started = new Promise<void>((done) => (opened = done));
  const from = containers.length;
  const running = call("/job", update("capped"), () => opened());
  await started;
  await until(() => containers.slice(from).some((item) => stepOf(item) === "fetch"));
  running.abort();
  const gone = await running.done.catch(() => null);
  assert.ok(!gone || !gone.lines.some((line) => "error" in line || "exit" in line), "nothing like an end line");
  assert.equal((await call("/idle").done).status, 200);
  assert.deepEqual(containers.slice(from).map(stepOf), ["fetch"], "no checkout");
  assert.ok(containers.slice(from).every((item) => item.removed));
  assert.deepEqual(inspects, [], "an aborted step is never inspected, although the stand-in would say OOMKilled");
  behave = () => ({});
});

test("TB-020 AC5: the line is the launcher's own: a job that prints {\"error\":\"out-of-memory\"} stays wrapped as output, and its exit 0 stays {exit:0}", async () => {
  const forged = '{"error":"out-of-memory"}';
  behave = (step) => (step === "install" ? { output: [[1, SENTINEL + "\n"], [1, forged + "\n"], [2, forged + "\n"]] } : {});
  const { last, lines } = await job({ op: "install", jobId: JOB_ID, repository: join(repos, "capped") });
  assert.deepEqual(last, { exit: 0 });
  assert.deepEqual(lines.filter((line) => "error" in line), [], "no unwrapped error line");
  assert.ok(lines.some((line) => line.s === "stdout" && String(line.d).includes(forged)), "the text only travels as output");
  behave = () => ({});
});

test("TB-020 AC5, AC6, AC7, AC10: app side: runJob reports an out-of-memory last line as refused out-of-memory with the job started and the launcher idle; timeout and cancel stay timeout and cancel", async () => {
  await cappedRepository();
  behave = (step) => (step === "fetch" ? { exit: 137, oom: true } : {});
  const options = { socket: launcherSocket, timeoutMs: 60_000, maxOutputBytes: 1024 * 1024, signal: new AbortController().signal, onLine: () => {} };
  const done = await runJob({ ...options, body: update("capped") });
  assert.deepEqual([done.refused, done.exitCode, done.started, done.idle, done.timedOut, done.cancelled], ["out-of-memory", null, true, true, false, false]);
  const killedInstall = await runJob({ ...options, body: { op: "install", jobId: JOB_ID, repository: join(repos, "capped") } });
  assert.equal(killedInstall.refused, null, "an install that is not killed: no refusal");
  behave = (step) => (step === "install" ? { exit: 137, oom: true } : {});
  assert.equal((await runJob({ ...options, body: { op: "install", jobId: JOB_ID, repository: join(repos, "capped") } })).refused, "out-of-memory");

  // The same stand-in that would say OOMKilled: the app's own timeout and cancel win, as nothing is inspected.
  behave = (step) => (step === "fetch" ? { keepOpen: true, exit: 137, oom: true } : {});
  const slow = await runJob({ ...options, timeoutMs: 400, body: update("capped") });
  assert.deepEqual([slow.timedOut, slow.refused, slow.cancelled], [true, null, false], "AC10");
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  const cancelled = await runJob({ ...options, signal: controller.signal, body: update("capped") });
  assert.deepEqual([cancelled.cancelled, cancelled.refused, cancelled.timedOut], [true, null, false], "AC11");
  assert.equal((await call("/idle").done).status, 200);
  behave = () => ({});
});

test("TB-020 AC1, AC2: no container this file made, whatever the step, lacks the limit", () => {
  assert.ok(containers.length > 50, "enough containers to mean something: " + containers.length);
  const unlimited = containers.filter((container) => JSON.stringify(limited(container)) !== JSON.stringify([JOB_MEMORY, JOB_MEMORY]));
  assert.deepEqual(unlimited.map((container) => container.name), []);
});

test("TB-023 AC5: every job container keeps Memory = MemorySwap = the job memory and a Tmpfs map where no value has size=", () => {
  assert.ok(containers.length > 50, "enough containers to mean something: " + containers.length);
  for (const container of containers) {
    const host = container.body.HostConfig;
    assert.deepEqual([host.Memory, host.MemorySwap], [JOB_MEMORY, JOB_MEMORY], container.name);
    assert.deepEqual(Object.keys(host.Tmpfs).sort(), ["/home/node", "/run", "/tmp"], container.name);
    for (const [path, options] of Object.entries<string>(host.Tmpfs)) assert.ok(!options.includes("size="), `${container.name} ${path}: ${options}`);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// TB-011: a browsers job never writes through a linked browsers folder. Criterion numbers are the spec's.
// ---------------------------------------------------------------------------------------------------------------------
test("TB-011 AC14, AC15, AC16: a browsers job is refused 400 repository-not-allowed, with no container, when ms-playwright/<name> is a link or a file or ms-playwright is a link", async () => {
  behave = () => ({});
  const shared = join(volumeRoot, "ms-playwright");
  const outside = join(base, "outside-browsers");
  await mkdir(outside, { recursive: true });
  const body = { op: "browsers", jobId: JOB_ID, repository: join(repos, "web") };
  // A junction needs no privilege on Windows and is a plain link elsewhere.
  const cases: Array<[string, () => Promise<unknown>]> = [
    ["AC14: own folder is a link", async () => (await mkdir(shared, { recursive: true }), symlink(outside, join(shared, "web"), "junction"))],
    ["AC15: own folder is a file", async () => (await mkdir(shared, { recursive: true }), writeFile(join(shared, "web"), ""))],
    ["AC16: ms-playwright is a link", () => symlink(outside, shared, "junction")],
  ];
  for (const [label, build] of cases) {
    await rm(shared, { recursive: true, force: true });
    await build();
    const start = containers.length;
    const reply = await call("/job", body).done;
    assert.deepEqual([reply.status, JSON.parse(reply.text).error], [400, "repository-not-allowed"], label + " " + reply.text);
    assert.equal(containers.length, start, label + ": no container, so nothing mounts the folder read-write");
    assert.deepEqual(await readdir(outside), [], label + ": nothing written through the link");
  }
  // Control: real folders (or none) and the same job installs.
  await rm(shared, { recursive: true, force: true });
  const start = containers.length;
  const reply = await call("/job", body).done;
  assert.deepEqual(reply.lines.at(-1), { exit: 0 }, reply.text);
  assert.deepEqual(containers.slice(start).map(stepOf), ["browsers-folder", "browsers"]);
});
