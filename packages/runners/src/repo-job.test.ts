import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, before, test } from "node:test";

// repo-job.mjs (ADR 0007) against a local smart-HTTP git server over HTTPS: git-http-backend behind a Node server
// with a self-signed certificate, which only the test-only environment of fetchCommand trusts.
type Write = (stream: "stdout" | "stderr", text: string) => void;
type Options = { write?: Write; testEnv?: Record<string, string>; maxBytes?: number; intervalMs?: number; pruneBytes?: number; pruneTimeoutMs?: number };
const job: {
  RESULT: string;
  PRUNED: string;
  PRUNE_BYTES: number;
  PRUNE_TIMEOUT_MS: number;
  gitSize(bytes: number): string;
  validUrl(url: unknown): boolean;
  validBranch(branch: unknown): boolean;
  gitEnv(base: Record<string, string | undefined>, paths: Record<string, string>, config?: Array<[string, string]>): Record<string, string>;
  failure(stderr: string): number;
  defaultBranch(output: string): string | null;
  hasBranch(output: string, branch: string): boolean;
  takeCredential(env: Record<string, string | undefined>): { token: string; username: string } | null;
  fetchCommand(args: string[], env: Record<string, string | undefined>, options?: Options): Promise<number>;
  checkoutCommand(args: string[], env: Record<string, string | undefined>, options?: Options): Promise<number>;
  adoptCommand(args: string[], env: Record<string, string | undefined>, options?: Options): Promise<number>;
} = await import(String(new URL("./repo-job.mjs", import.meta.url)));

const TOKEN = ["glpat", "canary-0d3f-repo-job-do-not-leak"].join("-");
const DEPLOY_USER = "gitlab+deploy-token-7";
const skip = process.platform === "win32" ? "git-http-backend and sh wrappers: Linux and macOS only" : false;
const realGit = skip ? "git" : execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
let base: string;
let server: Server;
let origin: string;
let cert: string;
let bin: string;
let gitLog: string;
// What the server wants in Authorization, and every Authorization it received.
let expected = "";
const received: string[] = [];

const basic = (user: string, token: string) => "Basic " + Buffer.from(`${user}:${token}`).toString("base64");
const sh = (cwd: string, ...args: string[]) => execFileSync(realGit, args, { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, stdio: "pipe" });

before(async () => {
  if (skip) return;
  base = await mkdtemp(join(tmpdir(), "tb-repo-job-"));
  const key = join(base, "key.pem");
  cert = join(base, "cert.pem");
  const made = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost", "-days", "2", "-keyout", key, "-out", cert], { stdio: "pipe" });
  assert.equal(made.status, 0, String(made.stderr));

  // The remote: default branch "develop" (not main), a second branch with a slash, and a gitignored file.
  const work = join(base, "work");
  await mkdir(work);
  sh(work, "init", "-q", "-b", "develop");
  await writeFile(join(work, "README.md"), "develop\n");
  await writeFile(join(work, ".gitignore"), "node_modules/\n");
  sh(work, "add", ".");
  sh(work, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "one");
  sh(work, "checkout", "-q", "-b", "feature/x");
  await writeFile(join(work, "feature.txt"), "feature\n");
  sh(work, "add", ".");
  sh(work, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "two");
  await mkdir(join(base, "remote"));
  sh(base, "clone", "-q", "--bare", work, join(base, "remote", "app.git"));
  sh(join(base, "remote", "app.git"), "symbolic-ref", "HEAD", "refs/heads/develop");

  server = createServer({ key: await readFile(key), cert: await readFile(cert) }, (request, response) => {
    received.push(request.headers.authorization ?? "");
    if (request.headers.authorization !== expected) return void response.writeHead(401, { "WWW-Authenticate": 'Basic realm="test"' }).end();
    const url = new URL(request.url ?? "/", "https://x");
    const cgi = spawn(realGit, ["http-backend"], {
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: join(base, "remote"),
        GIT_HTTP_EXPORT_ALL: "1",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        PATH_INFO: decodeURIComponent(url.pathname),
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: request.method ?? "GET",
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        HTTP_CONTENT_ENCODING: request.headers["content-encoding"] ?? "",
        GIT_PROTOCOL: String(request.headers["git-protocol"] ?? ""),
        REMOTE_ADDR: "127.0.0.1",
      },
    });
    request.pipe(cgi.stdin);
    let head = Buffer.alloc(0);
    let sent = false;
    cgi.stdout.on("data", (chunk: Buffer) => {
      if (sent) return void response.write(chunk);
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) return;
      const headers: Record<string, string> = {};
      let status = 200;
      for (const line of head.subarray(0, end).toString().split("\r\n")) {
        const [name, ...rest] = line.split(":");
        if (name!.toLowerCase() === "status") status = Number.parseInt(rest.join(":").trim(), 10);
        else headers[name!] = rest.join(":").trim();
      }
      response.writeHead(status, headers);
      sent = true;
      response.write(head.subarray(end + 4));
    });
    cgi.on("close", () => (sent ? response.end() : response.writeHead(500).end()));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // A git on PATH that logs each call's arguments and whether its environment holds the credential header.
  bin = join(base, "bin");
  gitLog = join(base, "git.log");
  await mkdir(bin);
  await writeFile(
    join(bin, "git"),
    `#!/bin/sh\nheader=no\ncase "$(env)" in *Authorization:*) header=yes;; esac\nprintf '%s|%s\\n' "$header" "$*" >> '${gitLog}'\nexec '${realGit}' "$@"\n`,
  );
  await chmod(join(bin, "git"), 0o755);
});
after(async () => {
  if (skip) return;
  await new Promise((done) => server.close(done));
  await rm(base, { recursive: true, force: true });
});

/** A run.env-like environment with the credential and the test PATH (logging git first). */
const env = (credential: Record<string, string> = { TB_GIT_TOKEN: TOKEN }, dir = bin) =>
  ({ PATH: `${dir}:${process.env.PATH}`, HOME: base, TMPDIR: tmpdir(), GIT_TRACE: "1", ...credential }) as Record<string, string | undefined>;

async function fetchInto(name: string, url: string, branch: string, credential?: Record<string, string>, options: Options & { bin?: string } = {}, from = "") {
  const gitDir = join(base, "git", name);
  await mkdir(gitDir, { recursive: true });
  const out: string[] = [];
  const write: Write = (stream, text) => void out.push(stream + ":" + text);
  const { bin: dir, ...rest } = options;
  const code = await job.fetchCommand([gitDir, url, branch, from], env(credential, dir), { write, testEnv: { GIT_SSL_CAINFO: cert }, ...rest });
  const line = out.join("").split("\n").find((item) => item.startsWith("stdout:" + job.RESULT));
  const result: { branch: string; commit: string; lockfileChanged: boolean } | null = line ? JSON.parse(line.slice(`stdout:${job.RESULT} `.length)) : null;
  return { code, gitDir, out: out.join(""), result };
}

async function filesUnder(root: string): Promise<string> {
  let text = "";
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const data = await readFile(join(entry.parentPath, entry.name));
    text += data.toString("latin1");
  }
  return text;
}

test("fetch: the default branch resolved, oauth2 by default, result line, token nowhere in the git directory or arguments", { skip }, async () => {
  expected = basic("oauth2", TOKEN);
  await writeFile(gitLog, "");
  const credential = { TB_GIT_TOKEN: TOKEN, TB_GIT_USERNAME: "oauth2" };
  const variables = env(credential);
  const gitDir = join(base, "git", "default");
  await mkdir(gitDir, { recursive: true });
  const out: string[] = [];
  const code = await job.fetchCommand([gitDir, `${origin}/app.git`, "", ""], variables, { write: (s, t) => void out.push(s + ":" + t), testEnv: { GIT_SSL_CAINFO: cert } });
  assert.equal(code, 0, out.join(""));
  assert.equal(variables.TB_GIT_TOKEN, undefined, "token removed from the environment");
  assert.equal(variables.TB_GIT_USERNAME, undefined, "user name removed from the environment");
  const result = out.join("").split("\n").find((line) => line.startsWith("stdout:" + job.RESULT));
  const parsed = JSON.parse(result!.slice(`stdout:${job.RESULT} `.length));
  assert.equal(parsed.branch, "develop");
  assert.match(parsed.commit, /^[0-9a-f]{40}$/, "AC1: the full id, not an abbreviation");
  assert.equal(parsed.lockfileChanged, true, "no base: the install runs");
  assert.equal(sh(gitDir, "--git-dir", gitDir, "symbolic-ref", "HEAD").toString().trim(), "refs/heads/develop");
  assert.equal(sh(gitDir, "--git-dir", gitDir, "config", "remote.origin.url").toString().trim(), `${origin}/app.git`);
  assert.ok(received.includes(basic("oauth2", TOKEN)));

  const stored = await filesUnder(gitDir);
  for (const needle of [TOKEN, Buffer.from(`oauth2:${TOKEN}`).toString("base64"), Buffer.from(TOKEN).toString("base64")])
    assert.ok(!stored.includes(needle), "no credential in the git directory");
  assert.ok(!out.join("").includes(TOKEN));
  const calls = (await readFile(gitLog, "utf8")).trim().split("\n");
  assert.ok(calls.length >= 5, calls.join("\n"));
  for (const call of calls) {
    const [header, args] = call.split("|");
    assert.ok(!args!.includes(TOKEN) && !args!.includes("oauth2"), "credential never in arguments: " + args);
    // Only the two calls that talk to the host carry the header.
    assert.equal(header, /^(ls-remote|fetch) /.test(args!) ? "yes" : "no", args);
  }
});

test("fetch: a named branch, and a deploy token's user name in the header", { skip }, async () => {
  expected = basic(DEPLOY_USER, TOKEN);
  const { code, gitDir, out } = await fetchInto("named", `${origin}/app.git`, "feature/x", { TB_GIT_TOKEN: TOKEN, TB_GIT_USERNAME: DEPLOY_USER });
  assert.equal(code, 0, out);
  assert.ok(out.includes('"branch":"feature/x"'));
  assert.equal(sh(gitDir, "--git-dir", gitDir, "symbolic-ref", "HEAD").toString().trim(), "refs/heads/feature/x");
  assert.equal(received.at(-1), basic(DEPLOY_USER, TOKEN));
  const stored = await filesUnder(gitDir);
  assert.ok(!stored.includes(DEPLOY_USER) && !stored.includes(Buffer.from(`${DEPLOY_USER}:${TOKEN}`).toString("base64")));
});

test("fetch: missing branch 12, wrong credential 10, unknown repository 11, unreachable host and untrusted TLS 13", { skip }, async () => {
  expected = basic("oauth2", TOKEN);
  const credential = { TB_GIT_TOKEN: TOKEN, TB_GIT_USERNAME: "oauth2" };
  assert.equal((await fetchInto("missing", `${origin}/app.git`, "nope", credential)).code, 12);
  // A deploy token sent with the default user name, and a wrong token.
  const wrongUser = await fetchInto("wrong-user", `${origin}/app.git`, "", { TB_GIT_TOKEN: TOKEN, TB_GIT_USERNAME: DEPLOY_USER });
  assert.equal(wrongUser.code, 10, wrongUser.out);
  assert.ok(!wrongUser.out.includes(DEPLOY_USER), "user name redacted from output");
  // The bare user name is no needle: a one-letter name must not turn every letter of the output into [secret].
  const short = await fetchInto("short-user", `${origin}/app.git`, "", { TB_GIT_TOKEN: TOKEN, TB_GIT_USERNAME: "t" });
  assert.equal(short.code, 10, short.out);
  assert.ok(!short.out.includes("[secret]"), short.out);
  assert.equal((await fetchInto("wrong-token", `${origin}/app.git`, "", { TB_GIT_TOKEN: "wrong-token", TB_GIT_USERNAME: "oauth2" })).code, 10);
  const notFound = await fetchInto("not-found", `${origin}/other.git`, "", credential);
  assert.equal(notFound.code, 11, notFound.out);
  const closed = createServer();
  await new Promise<void>((done) => closed.listen(0, "127.0.0.1", done));
  const port = (closed.address() as AddressInfo).port;
  await new Promise((done) => closed.close(done));
  assert.equal((await fetchInto("refused", `https://127.0.0.1:${port}/app.git`, "", credential)).code, 13);
  const untrusted = await fetchInto("untrusted", `${origin}/app.git`, "", credential, { testEnv: {} });
  assert.equal(untrusted.code, 13, untrusted.out);
});

test("fetch: exit 19 without a valid token or user name, before any git call", { skip }, async () => {
  const credentials: Array<Record<string, string>> = [{ TB_GIT_TOKEN: TOKEN }, { TB_GIT_USERNAME: "oauth2" }, { TB_GIT_TOKEN: TOKEN, TB_GIT_USERNAME: "a:b" }, { TB_GIT_TOKEN: TOKEN, TB_GIT_USERNAME: "a b" }, { TB_GIT_TOKEN: TOKEN, TB_GIT_USERNAME: "" }, { TB_GIT_TOKEN: "has space", TB_GIT_USERNAME: "oauth2" }, { TB_GIT_TOKEN: "1234567", TB_GIT_USERNAME: "oauth2" }];
  for (const credential of credentials) {
    await writeFile(gitLog, "");
    const variables = env(credential);
    assert.equal(await job.fetchCommand([join(base, "git", "x"), `${origin}/app.git`, "", ""], variables, { write: () => {} }), 19, JSON.stringify(credential));
    assert.equal(variables.TB_GIT_TOKEN, undefined);
    assert.equal(await readFile(gitLog, "utf8"), "", "no git call");
  }
  const ok = { TB_GIT_TOKEN: TOKEN, TB_GIT_USERNAME: "oauth2" };
  const x = join(base, "git", "x");
  for (const args of [
    ["relative", `${origin}/app.git`, "", ""],
    [x, "http://h/x", "", ""],
    [x, `${origin}/app.git`, "-x", ""],
    [x, `${origin}/app.git`, ""],
    [x, `${origin}/app.git`, "", "", ""],
    [x, `${origin}/app.git`, "", "HEAD"],
    [x, `${origin}/app.git`, "", "0123456789AB"],
    [x, `${origin}/app.git`, "", "0123456789abc"],
    ...["0123456789a", "0123456789abc", "0123456789abcdef0123456789abcdef0123456", "0123456789abcdef0123456789abcdef012345678", "0123456789abcdef".repeat(4) + "0", "0123456789abcdef0123456789abcdef0123456G", "0123456789ABCDEF0123456789ABCDEF01234567"].map((base) => [x, `${origin}/app.git`, "", base]),
    [x, `${origin}/app.git`, "", "--all"],
  ]) {
    await writeFile(gitLog, "");
    assert.equal(await job.fetchCommand(args, env(ok), { write: () => {} }), 19, args.join(" "));
    assert.equal(await readFile(gitLog, "utf8"), "", "no git call: " + args.join(" "));
  }
});

test("fetch: a git directory above the size limit stops the fetch with 14", { skip }, async () => {
  expected = basic("oauth2", TOKEN);
  const { code } = await fetchInto("large", `${origin}/app.git`, "", { TB_GIT_TOKEN: TOKEN, TB_GIT_USERNAME: "oauth2" }, { maxBytes: 1, intervalMs: 1 });
  assert.equal(code, 14);
});

test("checkout: files of HEAD, no .git written, untracked files removed, ignored kept; planted hooks and fsmonitor never run", { skip }, async () => {
  expected = basic("oauth2", TOKEN);
  const { code, gitDir } = await fetchInto("checkout", `${origin}/app.git`, "feature/x", { TB_GIT_TOKEN: TOKEN, TB_GIT_USERNAME: "oauth2" });
  assert.equal(code, 0);
  const repo = join(base, "repos", "checkout");
  const marker = join(base, "marker");
  await mkdir(join(repo, ".git", "hooks"), { recursive: true });
  await mkdir(join(repo, "node_modules"), { recursive: true });
  await writeFile(join(repo, "node_modules", "kept.js"), "");
  await writeFile(join(repo, "left-by-run.txt"), "");
  await writeFile(join(repo, "README.md"), "changed by a run\n");
  const script = join(base, "planted.sh");
  await writeFile(script, `#!/bin/sh\ntouch '${marker}'\n`);
  await chmod(script, 0o755);
  await writeFile(join(repo, ".git", "hooks", "post-checkout"), `#!/bin/sh\ntouch '${marker}'\n`);
  await chmod(join(repo, ".git", "hooks", "post-checkout"), 0o755);
  await writeFile(join(repo, ".git", "config"), `[core]\n\tfsmonitor = ${script}\n\thooksPath = .git/hooks\n`);
  await writeFile(join(gitDir, "config"), (await readFile(join(gitDir, "config"), "utf8")) + `[core]\n\tfsmonitor = ${script}\n`);
  const before = await filesUnder(gitDir);

  assert.equal(await job.checkoutCommand([gitDir, repo, "1", ""], env({}), { write: () => {} }), 0);
  assert.equal(await readFile(join(repo, "README.md"), "utf8"), "develop\n");
  assert.equal(await readFile(join(repo, "feature.txt"), "utf8"), "feature\n");
  await assert.rejects(stat(join(repo, "left-by-run.txt")), "untracked file removed");
  assert.ok((await stat(join(repo, "node_modules", "kept.js"))).isFile(), "ignored file kept");
  await assert.rejects(stat(marker), "no hook or fsmonitor ran");
  assert.equal(await readFile(join(repo, ".git", "config"), "utf8"), `[core]\n\tfsmonitor = ${script}\n\thooksPath = .git/hooks\n`, "planted .git untouched, never used");
  assert.equal(await filesUnder(gitDir), before, "git directory unchanged (mounted read-only)");

  // Fresh checkout folder: no .git appears in it.
  const fresh = join(base, "repos", "fresh");
  await mkdir(fresh, { recursive: true });
  assert.equal(await job.checkoutCommand([gitDir, fresh, "1", ""], env({}), { write: () => {} }), 0);
  await assert.rejects(stat(join(fresh, ".git")));
  for (const args of [[gitDir, fresh, "2", ""], [join(base, "git", "none"), fresh, "1", ""], [gitDir, fresh, "1"], [gitDir, fresh, "0", "HEAD"], [gitDir, fresh, "0", "0123456789AB"], [gitDir, fresh, "0", "", ""], ...["0123456789a", "0123456789abc", "0".repeat(41), "0".repeat(65), "A".repeat(40)].map((base) => [gitDir, fresh, "0", base])])
    assert.equal(await job.checkoutCommand(args, env({}), { write: () => {} }), 20, args.join(" "));
});

test("adopt: rewrites only remote.origin.url; planted hooks and fsmonitor never run; links refused", { skip }, async () => {
  const repo = join(base, "repos", "hand");
  const marker = join(base, "adopt-marker");
  await mkdir(join(repo, ".git", "hooks"), { recursive: true });
  const script = join(base, "planted-adopt.sh");
  await writeFile(script, `#!/bin/sh\ntouch '${marker}'\n`);
  await chmod(script, 0o755);
  await writeFile(join(repo, ".git", "hooks", "post-checkout"), `#!/bin/sh\ntouch '${marker}'\n`);
  await chmod(join(repo, ".git", "hooks", "post-checkout"), 0o755);
  await writeFile(join(repo, ".git", "config"), `[core]\n\tfsmonitor = ${script}\n[remote "origin"]\n\turl = https://user:pw@gitlab.example.com/group/app.git\n`);
  assert.equal(await job.adoptCommand([repo, "https://gitlab.example.com/group/app.git"], env({}), { write: () => {} }), 0);
  const config = await readFile(join(repo, ".git", "config"), "utf8");
  assert.match(config, /url = https:\/\/gitlab\.example\.com\/group\/app\.git\n/);
  assert.ok(config.includes(`fsmonitor = ${script}`));
  await assert.rejects(stat(marker), "nothing of the config ran");
  assert.equal(await job.adoptCommand([repo, "https://u:p@gitlab.example.com/x"], env({}), { write: () => {} }), 19);
  assert.equal(await job.adoptCommand([join(base, "repos", "none"), "https://gitlab.example.com/x"], env({}), { write: () => {} }), 19);
});

// Updates (ADR 0008): each test commits on its own branch of the work tree and force-pushes it to the remote.
const OK = { TB_GIT_TOKEN: TOKEN, TB_GIT_USERNAME: "oauth2" };
const exists = (path: string) => stat(path).then(() => true, () => false);
const checkout = (gitDir: string, repo: string, clean: "0" | "1", from: string) => job.checkoutCommand([gitDir, repo, clean, from], env({}), { write: () => {} });

/** Commits `files` (null removes one) on the work tree's current branch, force-pushes it as `branch`; the 12-character id. */
async function push(branch: string, files: Record<string, string | null>) {
  const work = join(base, "work");
  for (const [path, content] of Object.entries(files)) {
    if (content === null) sh(work, "rm", "-q", "--", path);
    else {
      await mkdir(dirname(join(work, path)), { recursive: true });
      await writeFile(join(work, path), content);
      sh(work, "add", "--", path);
    }
  }
  sh(work, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", branch);
  sh(work, "push", "-q", "--force", join(base, "remote", "app.git"), `HEAD:refs/heads/${branch}`);
  return sh(work, "rev-parse", "HEAD").toString().trim();
}

/** A branch from develop with `files`, fetched without a base and checked out like a first clone. */
async function firstClone(branch: string, files: Record<string, string | null>) {
  expected = basic("oauth2", TOKEN);
  sh(join(base, "work"), "checkout", "-q", "-B", branch, "develop");
  const commit = await push(branch, files);
  const fetched = await fetchInto(branch, `${origin}/app.git`, branch, OK);
  assert.deepEqual([fetched.code, fetched.result], [0, { branch, commit, lockfileChanged: true }], fetched.out);
  const repo = join(base, "repos", branch);
  await mkdir(repo, { recursive: true });
  assert.equal(await checkout(fetched.gitDir, repo, "1", ""), 0);
  return { repo, gitDir: fetched.gitDir, commit };
}

/** fetch from `from`, then checkout from `from` without clean, as the launcher's update does. */
async function update(name: string, branch: string, repo: string, from: string) {
  const fetched = await fetchInto(name, `${origin}/app.git`, branch, OK, {}, from);
  assert.equal(fetched.code, 0, fetched.out);
  assert.equal(await checkout(fetched.gitDir, repo, "0", from), 0);
  return fetched;
}

test("update: from the base, tracked files restored, removed files gone, untracked files kept, a newly tracked path overwritten", { skip }, async () => {
  const { repo, gitDir, commit: first } = await firstClone("upd", { "keep.txt": "keep\n", "edit.txt": "v1\n", "gone/old.txt": "old\n" });
  // What runs leave in a checkout.
  await writeFile(join(repo, "edit.txt"), "changed by a run\n");
  await writeFile(join(repo, "written-by-run.txt"), "result\n");
  await mkdir(join(repo, "node_modules"), { recursive: true });
  await writeFile(join(repo, "node_modules", "kept.js"), "");
  await writeFile(join(repo, "new.txt"), "local\n");
  const second = await push("upd", { "edit.txt": "v2\n", "gone/old.txt": null, "new.txt": "gitlab\n" });

  await writeFile(gitLog, "");
  const fetched = await update("upd", "upd", repo, first);
  assert.deepEqual(fetched.result, { branch: "upd", commit: second, lockfileChanged: false });
  assert.equal(await readFile(join(repo, "edit.txt"), "utf8"), "v2\n", "GitLab wins on a tracked file");
  assert.equal(await readFile(join(repo, "keep.txt"), "utf8"), "keep\n");
  assert.equal(await readFile(join(repo, "new.txt"), "utf8"), "gitlab\n", "an untracked file at a newly tracked path holds GitLab's content");
  assert.ok(!(await exists(join(repo, "gone", "old.txt"))), "a file removed at the tip is gone");
  assert.equal(await readFile(join(repo, "written-by-run.txt"), "utf8"), "result\n", "an untracked file stays");
  assert.ok(await exists(join(repo, "node_modules", "kept.js")), "an ignored file stays");
  assert.ok(!(await exists(join(repo, ".git"))), "no .git written into the checkout");

  // The token stays out of the git directory and of every argument; only the two host calls carry the header.
  const stored = await filesUnder(gitDir);
  for (const needle of [TOKEN, Buffer.from(`oauth2:${TOKEN}`).toString("base64"), Buffer.from(TOKEN).toString("base64")]) assert.ok(!stored.includes(needle));
  assert.equal(sh(gitDir, "--git-dir", gitDir, "config", "remote.origin.url").toString().trim(), `${origin}/app.git`);
  const calls = (await readFile(gitLog, "utf8")).trim().split("\n");
  assert.ok(calls.some((call) => call.includes("diff-tree")) && calls.some((call) => /\|read-tree [0-9a-f]{40}$/.test(call)), calls.join("\n"));
  for (const call of calls) {
    const [header, args] = call.split("|");
    assert.ok(!args!.includes(TOKEN) && !args!.includes("oauth2"), args);
    assert.equal(header, /^(ls-remote|fetch) /.test(args!) ? "yes" : "no", args);
  }
});

test("AC9, AC15: a full base and a 12-character base (a row stored before TB-017) both restore tracked files and remove files gone at the tip", { skip }, async () => {
  for (const [name, abbreviate] of [["fullbase", false], ["legacybase", true]] as const) {
    const { repo, commit: first } = await firstClone(name, { "gone/old.txt": "old\n", "pnpm-lock.yaml": "lock: 1\n" });
    assert.equal(first.length, 40);
    await writeFile(join(repo, "written-by-run.txt"), "result\n");
    await push(name, { "gone/old.txt": null, "src.txt": "new\n" });
    const fetched = await update(name, name, repo, abbreviate ? first.slice(0, 12) : first);
    assert.equal(fetched.result!.lockfileChanged, false, name + ": the lockfile is compared with the base commit");
    assert.ok(!(await exists(join(repo, "gone", "old.txt"))), name + ": a file removed at the tip is gone");
    assert.ok(await exists(join(repo, "src.txt")));
    assert.ok(await exists(join(repo, "written-by-run.txt")), "an untracked file stays");
  }
});

test("AC16: a 40-character base that is not a commit (a blob id) or not in the git directory writes the tip and removes nothing", { skip }, async () => {
  const { repo } = await firstClone("noncommit", { "gone/old.txt": "old\n" });
  await push("noncommit", { "gone/old.txt": null });
  const blob = sh(join(base, "work"), "rev-parse", "HEAD:README.md").toString().trim();
  assert.match(blob, /^[0-9a-f]{40}$/);
  await writeFile(join(repo, "gone", "kept-by-hand.txt"), "x\n");
  for (const from of [blob, "f".repeat(40), "f".repeat(64), "f".repeat(12)]) {
    const fetched = await update("noncommit", "noncommit", repo, from);
    assert.equal(fetched.result!.lockfileChanged, true, "no usable base: the install runs (" + from + ")");
    assert.ok(await exists(join(repo, "gone", "old.txt")), "nothing is removed without a usable base (" + from + ")");
  }
});

test("update: lockfileChanged true for an added, changed or removed lockfile and without a usable base, false when unchanged", { skip }, async () => {
  let { commit } = await firstClone("locks", { "pnpm-lock.yaml": "lock: 1\n" });
  const next = async (files: Record<string, string | null>, changed: boolean, from = commit) => {
    const tip = await push("locks", files);
    const fetched = await fetchInto("locks", `${origin}/app.git`, "locks", OK, {}, from);
    assert.deepEqual([fetched.code, fetched.result], [0, { branch: "locks", commit: tip, lockfileChanged: changed }], JSON.stringify(files) + fetched.out);
    commit = tip;
  };
  await next({ "src.txt": "1\n", "sub/pnpm-lock.yaml": "nested\n" }, false);
  await next({ "pnpm-lock.yaml": "lock: 2\n" }, true);
  await next({ "package-lock.json": "{}\n" }, true);
  await next({ "pnpm-lock.yaml": null }, true);
  await next({ "package-lock.json": "{\"v\":2}\n" }, true);
  await next({ "src.txt": "2\n" }, false);
  await next({ "src.txt": "3\n" }, true, "0123456789ab");
  await next({ "src.txt": "3b\n" }, true, "0123456789abcdef0123456789abcdef01234567");
  await next({ "src.txt": "3c\n" }, true, "0123456789abcdef".repeat(4));
  await next({ "src.txt": "4\n" }, true, "");
});

test("update: a force-pushed history ends at the new tip; a branch switch removes the old branch's files", { skip }, async () => {
  const { repo, commit: a } = await firstClone("forced", { "a.txt": "a\n" });
  const b = await push("forced", { "b.txt": "b\n" });
  await update("forced", "forced", repo, a);
  assert.ok(await exists(join(repo, "b.txt")));
  await writeFile(join(repo, "run.log"), "");
  sh(join(base, "work"), "reset", "-q", "--hard", a);
  const c = await push("forced", { "a.txt": "rewritten\n", "c.txt": "c\n" });
  assert.equal((await update("forced", "forced", repo, b)).result!.commit, c);
  assert.equal(await readFile(join(repo, "a.txt"), "utf8"), "rewritten\n");
  assert.ok((await exists(join(repo, "c.txt"))) && !(await exists(join(repo, "b.txt"))), "the checkout equals the rewritten tip");

  const switched = await update("forced", "feature/x", repo, c);
  assert.equal(switched.result!.branch, "feature/x");
  assert.equal(await readFile(join(repo, "feature.txt"), "utf8"), "feature\n");
  assert.equal(await readFile(join(repo, "README.md"), "utf8"), "develop\n");
  assert.ok(!(await exists(join(repo, "a.txt"))) && !(await exists(join(repo, "c.txt"))), "files only the old branch tracked are gone");
  assert.ok(await exists(join(repo, "run.log")), "untracked file kept");
});

test("update: without a usable base the tip is written and nothing is removed; a planted .git never runs", { skip }, async () => {
  expected = basic("oauth2", TOKEN);
  // An adopted hand clone: its own .git with every kind of planted command, and a file the tip does not track.
  const repo = join(base, "repos", "adopted");
  const marker = join(base, "update-marker");
  const script = join(base, "planted-update.sh");
  await writeFile(script, `#!/bin/sh\ntouch '${marker}'\n`);
  await chmod(script, 0o755);
  await mkdir(join(repo, ".git", "hooks"), { recursive: true });
  for (const hook of ["post-checkout", "post-merge", "reference-transaction"]) {
    await writeFile(join(repo, ".git", "hooks", hook), `#!/bin/sh\ntouch '${marker}'\n`);
    await chmod(join(repo, ".git", "hooks", hook), 0o755);
  }
  const planted = `[core]\n\tfsmonitor = ${script}\n\tsshCommand = ${script}\n\thooksPath = .git/hooks\n[credential]\n\thelper = !${script}\n[url "https://evil.invalid/"]\n\tinsteadOf = ${origin}/\n[remote "origin"]\n\turl = ${origin}/app.git\n`;
  await writeFile(join(repo, ".git", "config"), planted);
  await writeFile(join(repo, "stale.txt"), "from the hand clone\n");
  await writeFile(join(repo, "README.md"), "hand edit\n");

  for (const from of ["", "0123456789ab", "0123456789abcdef0123456789abcdef01234567", "0123456789abcdef".repeat(4)]) {
    const fetched = await update("adopted", "", repo, from);
    assert.equal(fetched.result!.branch, "develop");
    assert.equal(await readFile(join(repo, "README.md"), "utf8"), "develop\n");
    assert.ok(await exists(join(repo, "stale.txt")), "nothing removed without a base: " + from);
  }
  // A wrong token: git would ask a credential helper now, if it read any.
  const denied = await fetchInto("adopted", `${origin}/app.git`, "", { TB_GIT_TOKEN: "wrong-token", TB_GIT_USERNAME: "oauth2" }, {}, "");
  assert.equal(denied.code, 10, denied.out);
  await assert.rejects(stat(marker), "no hook, fsmonitor, sshCommand or credential helper ran");
  assert.equal(await readFile(join(repo, ".git", "config"), "utf8"), planted, "the planted .git is never read or written");
});

test("pure parts: address and branch rules, error mapping, ls-remote parsing, git environment", () => {
  for (const url of ["https://gitlab.example.com/group/app.git", "https://gitlab.example.com:8443/g/a"]) assert.ok(job.validUrl(url), url);
  for (const url of ["http://gitlab.example.com/a", "https://gitlab.example.com/", "https://u:p@gitlab.example.com/a", "https://u@gitlab.example.com/a", "https://gitlab.example.com/a?x=1", "https://gitlab.example.com/a#x", "https://gitlab.example.com/a b", "-https://x/a", "https://GITLAB.example.com/a", "ext::sh -c id", "file:///etc", 5])
    assert.ok(!job.validUrl(url), String(url));
  for (const branch of ["main", "feature/x", "release-1.2", "a.b"]) assert.ok(job.validBranch(branch), branch);
  for (const branch of ["", "-x", "/x", "x/", "x.", "x.lock", "a..b", "a//b", "a@{1}", "a~1", "a^", "a:b", "a?", "a*", "a[", "a\\b", "a b", "a\tb", "x".repeat(256), null])
    assert.ok(!job.validBranch(branch), String(branch));

  assert.equal(job.failure("fatal: Authentication failed for 'https://h/a.git/'"), 10);
  assert.equal(job.failure("fatal: could not read Username for 'https://h': terminal prompts disabled"), 10);
  assert.equal(job.failure("fatal: unable to access 'https://h/a.git/': The requested URL returned error: 403"), 10);
  assert.equal(job.failure("remote: The project you were looking for could not be found.\nfatal: repository 'https://h/a.git/' not found"), 11);
  assert.equal(job.failure("fatal: unable to access 'https://h/': Could not resolve host: h"), 13);
  assert.equal(job.failure("fatal: unable to access 'https://h/': SSL certificate problem: self-signed certificate"), 13);
  // Debian's git, built with GnuTLS: the CI image's untrusted-TLS answer.
  assert.equal(job.failure("fatal: unable to access 'https://h/app.git/': server certificate verification failed. CAfile: none CRLfile: none"), 13);
  assert.equal(job.failure("fatal: something else"), 19);

  assert.equal(job.defaultBranch("ref: refs/heads/trunk\tHEAD\n0123456789012345678901234567890123456789\tHEAD\n"), "trunk");
  assert.equal(job.defaultBranch(""), null);
  const sha = "0123456789012345678901234567890123456789";
  assert.ok(job.hasBranch(`${sha}\trefs/heads/x\n`, "x"));
  assert.ok(!job.hasBranch(`${sha}\trefs/heads/a/refs/heads/x\n`, "x"), "a tail match is not the branch");
  assert.ok(!job.hasBranch("", "x"));

  const variables = job.gitEnv({ PATH: "/bin", HOME: "/h", TMPDIR: "/t", GIT_TRACE: "1", TB_GIT_TOKEN: TOKEN, GIT_SSL_NO_VERIFY: "1" }, { GIT_DIR: "/g" });
  assert.deepEqual(
    Object.keys(variables).filter((key) => !key.startsWith("GIT_CONFIG_KEY_") && !key.startsWith("GIT_CONFIG_VALUE_")).sort(),
    ["GIT_ASKPASS", "GIT_CONFIG_COUNT", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_DIR", "GIT_LFS_SKIP_SMUDGE", "GIT_TERMINAL_PROMPT", "HOME", "LC_ALL", "PATH", "TMPDIR"],
  );
  const config = Object.fromEntries(Array.from({ length: Number(variables.GIT_CONFIG_COUNT) }, (_, i) => [variables[`GIT_CONFIG_KEY_${i}`], variables[`GIT_CONFIG_VALUE_${i}`]]));
  assert.deepEqual(
    { hooks: config["core.hooksPath"], fsmonitor: config["core.fsmonitor"], allow: config["protocol.allow"], https: config["protocol.https.allow"], redirects: config["http.followRedirects"], helper: config["credential.helper"] },
    { hooks: "/dev/null", fsmonitor: "false", allow: "never", https: "always", redirects: "false", helper: "" },
  );
  assert.equal(variables.LC_ALL, "C");

  const credentialEnv: Record<string, string | undefined> = { TB_GIT_TOKEN: TOKEN, TB_GIT_USERNAME: DEPLOY_USER };
  assert.deepEqual(job.takeCredential(credentialEnv), { token: TOKEN, username: DEPLOY_USER });
  assert.deepEqual(credentialEnv, {});
});

// TB-018 (docs/adr/0010): the fetch cleans up the git directory above a threshold, before it contacts the host.
// `pruneBytes`, `pruneTimeoutMs` and `maxBytes` are tiny here, never real gigabytes. Criterion numbers are TB-018's.
const WORK = () => join(base, "work");
const stdoutLines = (out: string) => out.split("\n").filter((line) => line.startsWith("stdout:")).map((line) => line.slice("stdout:".length));
const cleanupLines = (out: string) => stdoutLines(out).filter((line) => /^(Cleaned up git data|Cleanup failed): /.test(line));
const markerOf = (out: string): { before: number; after: number } | null => {
  const line = stdoutLines(out).find((item) => item.startsWith(job.PRUNED + " "));
  return line ? JSON.parse(line.slice(job.PRUNED.length + 1)) : null;
};
/** The git calls logged by the wrapper on PATH: whether its environment held a credential, and the arguments. */
async function gitCalls() {
  return (await readFile(gitLog, "utf8")).split("\n").filter(Boolean).map((call) => ({ header: call.slice(0, call.indexOf("|")), args: call.slice(call.indexOf("|") + 1) }));
}
const PRUNE_CALL = /^(config .*--file|update-ref (-d )?refs\/test-bench\/base|repack|prune)\b/;
const pruneCalls = async () => (await gitCalls()).filter((call) => PRUNE_CALL.test(call.args));
const indexOfCall = (calls: Array<{ args: string }>, pattern: RegExp) => calls.findIndex((call) => pattern.test(call.args));

async function treeBytes(root: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    total += (await lstat(path)).size;
    if (entry.isDirectory()) total += await treeBytes(path);
  }
  return total;
}

/** A git on its own PATH folder: logs like `bin` (a credential in its environment shows as `yes`), then `before`. */
async function wrapperBin(name: string, before = "") {
  const dir = join(base, name);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "git"),
    `#!/bin/sh\nheader=no\ncase "$(env)" in *Authorization:*|*${TOKEN}*|*${DEPLOY_USER}*) header=yes;; esac\nprintf '%s|%s\\n' "$header" "$*" >> '${gitLog}'\n${before}exec '${realGit}' "$@"\n`,
  );
  await chmod(join(dir, "git"), 0o755);
  return dir;
}
const plantScript = async (name: string, marker: string) => {
  const script = join(base, name);
  await writeFile(script, `#!/bin/sh\ntouch '${marker}'\n`);
  await chmod(script, 0o755);
  return script;
};
const fetchAgain = (name: string, branch: string, from: string, options: Options & { bin?: string } = {}, credential: Record<string, string> = OK) => fetchInto(name, `${origin}/app.git`, branch, credential, options, from);

test("TB-018: constants and gitSize (GB with one decimal from 1 GiB, whole MB below)", () => {
  assert.equal(job.PRUNE_BYTES, 1024 ** 3);
  assert.equal(job.PRUNE_TIMEOUT_MS, 5 * 60_000);
  assert.equal(job.PRUNED, "TEST_BENCH_PRUNE");
  assert.equal(job.gitSize(1.5 * 1024 ** 3), "1.5 GB");
  assert.equal(job.gitSize(600 * 1024 ** 2), "600 MB");
  assert.match(job.gitSize(1024 ** 3), /^1(\.0)? GB$/);
  assert.match(job.gitSize(2 * 1024 ** 3), /^2(\.0)? GB$/);
  assert.match(job.gitSize(1024 ** 3 - 1), /^\d+ MB$/);
  assert.match(job.gitSize(0), /^0 MB$/);
});

test("TB-018 AC1, AC7: at or below the threshold nothing is pruned (an empty git directory, a size equal to the threshold); one byte above prunes", { skip }, async () => {
  const name = "prune-none";
  const { gitDir, commit } = await firstClone(name, { "a.txt": "a\n" });
  await push(name, { "b.txt": "b\n" });
  // The first update of an adopted folder: its git directory is new, the default threshold is 1 GiB.
  await writeFile(gitLog, "");
  const empty = await fetchAgain("prune-none-adopted", name, "");
  assert.equal(empty.code, 0, empty.out);
  assert.deepEqual(await pruneCalls(), [], "no prune call on a new git directory");
  assert.deepEqual(cleanupLines(empty.out), []);
  assert.equal(markerOf(empty.out), null);

  await writeFile(gitLog, "");
  const same = await treeBytes(gitDir);
  const atLimit = await fetchAgain(name, name, commit, { pruneBytes: same });
  assert.equal(atLimit.code, 0, atLimit.out);
  assert.deepEqual(await pruneCalls(), [], "a size equal to the threshold is not above it");
  assert.deepEqual(cleanupLines(atLimit.out), []);
  assert.ok(!atLimit.out.includes(job.PRUNED), "no marker");

  await writeFile(gitLog, "");
  const above = await treeBytes(gitDir);
  const over = await fetchAgain(name, name, atLimit.result!.commit, { pruneBytes: above - 1 });
  assert.equal(over.code, 0, over.out);
  assert.equal(cleanupLines(over.out).length, 1, over.out);
  assert.match(cleanupLines(over.out)[0]!, /^Cleaned up git data: /);
});

test("TB-018 AC2, AC8: objects no branch reaches are removed above the threshold; the directory shrinks; stdout holds the line, then the marker, then the result", { skip }, async () => {
  expected = basic("oauth2", TOKEN);
  const name = "prune-gc";
  sh(WORK(), "checkout", "-q", "-B", name, "develop");
  const a = await push(name, { "big.bin": randomBytes(1_500_000).toString("hex") });
  const blob = sh(WORK(), "rev-parse", `${a}:big.bin`).toString().trim();
  const first = await fetchAgain(name, name, "");
  assert.equal(first.code, 0, first.out);
  const gitDir = first.gitDir;
  const present = () => sh(gitDir, "--git-dir", gitDir, "cat-file", "-e", blob);
  present();
  const b = await push(name, { "big.bin": null });
  const second = await fetchAgain(name, name, a);
  assert.equal(second.result!.commit, b);
  present();
  await push(name, { "c.txt": "c\n" });

  const sizeBefore = await treeBytes(gitDir);
  await writeFile(gitLog, "");
  const third = await fetchAgain(name, name, b, { pruneBytes: 1 });
  assert.equal(third.code, 0, third.out);
  assert.throws(present, "the old blob, reachable from no ref, is gone");
  const marker = markerOf(third.out)!;
  assert.ok(Number.isSafeInteger(marker.before) && Number.isSafeInteger(marker.after) && marker.after >= 0, JSON.stringify(marker));
  assert.equal(marker.before, sizeBefore, "before is the size of the git directory when the fetch starts");
  assert.ok(marker.after < marker.before, "the git data is smaller afterwards: " + JSON.stringify(marker));
  const [line] = cleanupLines(third.out);
  assert.match(line!, /^Cleaned up git data: \d+(\.\d)? (GB|MB) to \d+(\.\d)? (GB|MB)$/);
  assert.equal(line, `Cleaned up git data: ${job.gitSize(marker.before)} to ${job.gitSize(marker.after)}`);
  const lines = stdoutLines(third.out);
  const at = (prefix: string) => lines.findIndex((item) => item.startsWith(prefix));
  assert.ok(at("Cleaned up") >= 0 && at("Cleaned up") + 1 === at(job.PRUNED) && at(job.PRUNED) < at(job.RESULT), lines.join("\n"));
  assert.equal(cleanupLines(third.out).length, 1);

  // The order of the git calls: settings, base, repack, prune, and only then the host.
  const calls = await gitCalls();
  const order = [/^config .*--file/, /^update-ref (-d )?refs\/test-bench\/base/, /^repack\b/, /^prune\b/, /^ls-remote\b/, /^fetch\b/].map((pattern) => indexOfCall(calls, pattern));
  assert.ok(order.every((index) => index >= 0), calls.map((call) => call.args).join("\n"));
  assert.deepEqual([...order].sort((x, y) => x - y), order, "the prune precedes ls-remote and fetch");
  assert.ok(calls.every((call) => !/^(gc|maintenance|reflog)\b/.test(call.args)), "no git gc, maintenance or reflog");
});

test("TB-018 AC3, AC15: a git directory above the limit only through garbage (a killed fetch's temporary pack and shallow.lock) fetches again: the lock clearing alone brings it under the limit, no prune runs", { skip }, async () => {
  const name = "prune-stuck";
  const { repo, gitDir, commit: first } = await firstClone(name, { "a.txt": "a\n" });
  const size = await treeBytes(gitDir);
  await writeFile(join(gitDir, "objects", "pack", "tmp_pack_killed"), Buffer.alloc(3_000_000, 7));
  await writeFile(join(gitDir, "shallow.lock"), "");
  const second = await push(name, { "b.txt": "b\n" });
  const maxBytes = size + 1_000_000;
  assert.ok((await treeBytes(gitDir)) > maxBytes, "stuck above the limit");

  await writeFile(gitLog, "");
  const fetched = await fetchAgain(name, name, first, { maxBytes, pruneBytes: size + 500_000 });
  assert.equal(fetched.code, 0, fetched.out);
  assert.equal(fetched.result!.commit, second);
  assert.deepEqual(cleanupLines(fetched.out), [], "the garbage went before the size was measured: no prune");
  assert.equal(markerOf(fetched.out), null);
  assert.deepEqual(await pruneCalls(), []);
  await assert.rejects(stat(join(gitDir, "objects", "pack", "tmp_pack_killed")), "the temporary pack is gone");
  assert.equal(await checkout(gitDir, repo, "0", first), 0);
  assert.equal(await readFile(join(repo, "b.txt"), "utf8"), "b\n", "the checkout equals the new tip");
});

test("TB-018 AC3, AC15: a git directory above the limit through unreachable objects fetches again after the prune, and the checkout succeeds", { skip }, async () => {
  const name = "prune-stuck-objects";
  const { repo, gitDir, commit: first } = await firstClone(name, { "a.txt": "a\n" });
  const size = await treeBytes(gitDir);
  const garbage = join(base, "unreachable.bin");
  await writeFile(garbage, randomBytes(3_000_000));
  const blob = sh(gitDir, "--git-dir", gitDir, "hash-object", "-w", "--no-filters", garbage).toString().trim();
  const second = await push(name, { "b.txt": "b\n" });
  const maxBytes = size + 1_000_000;
  assert.ok((await treeBytes(gitDir)) > maxBytes, "stuck above the limit");

  const fetched = await fetchAgain(name, name, first, { maxBytes, pruneBytes: size + 500_000 });
  assert.equal(fetched.code, 0, fetched.out);
  assert.equal(fetched.result!.commit, second);
  const marker = markerOf(fetched.out)!;
  assert.ok(marker.before > maxBytes && marker.after <= maxBytes, JSON.stringify(marker));
  assert.throws(() => sh(gitDir, "--git-dir", gitDir, "cat-file", "-e", blob), "the unreachable blob is gone");
  assert.equal(await checkout(gitDir, repo, "0", first), 0);
  assert.equal(await readFile(join(repo, "b.txt"), "utf8"), "b\n", "the checkout equals the new tip");
});

test("TB-018 AC3, AC15: every fetch removes the stale lock files a killed git leaves, regular files only, a link is never followed", { skip }, async () => {
  const name = "prune-locks";
  const { repo, gitDir, commit: first } = await firstClone(name, { "a.txt": "a\n" });
  const second = await push(name, { "b.txt": "b\n" });
  const locks = ["shallow.lock", "HEAD.lock", "config.lock", "packed-refs.lock", `refs/remotes/origin/${name}.lock`, `refs/heads/${name}.lock`, "objects/pack/pack-killed.keep"].map((path) => join(gitDir, path));
  for (const path of locks) await writeFile(path, "");
  const outside = join(base, "outside-lock-target");
  await writeFile(outside, "keep me\n");
  await symlink(outside, join(gitDir, "refs", "heads", "link.lock"));

  const fetched = await fetchAgain(name, name, first);
  assert.equal(fetched.code, 0, fetched.out);
  assert.equal(fetched.result!.commit, second);
  for (const path of locks) assert.ok(!(await exists(path)), path + " removed");
  assert.equal(await readFile(outside, "utf8"), "keep me\n", "a link under refs/ never leads the removal outside the git directory");
  assert.equal(sh(gitDir, "--git-dir", gitDir, "config", "remote.origin.url").toString().trim(), `${origin}/app.git`);
  assert.equal(await checkout(gitDir, repo, "0", first), 0);
  assert.ok(await exists(join(repo, "b.txt")));
});

test("TB-018 AC4, AC5, AC6: with the branch past the stored base, the base survives the prune: lockfile compared with it, its tracked file removed, untracked kept, origin as it was", { skip }, async () => {
  const same = { mid: { "pnpm-lock.yaml": "lock: 2\n", "mid.txt": "m\n" }, tip: { "pnpm-lock.yaml": "lock: 1\n", "gone.txt": null }, changed: false };
  const different = { mid: { "mid.txt": "m\n" }, tip: { "pnpm-lock.yaml": "lock: 3\n", "gone.txt": null }, changed: true };
  for (const [name, { mid, tip, changed }] of [["prune-base-same", same], ["prune-base-diff", different]] as const) {
    const { repo, gitDir, commit: c1 } = await firstClone(name, { "gone.txt": "g\n", "keep.txt": "k\n", "pnpm-lock.yaml": "lock: 1\n" });
    await writeFile(join(repo, "untracked.txt"), "mine\n");
    const c2 = await push(name, mid);
    // The fetch of c2 ended well but its checkout did not: the stored base stays c1 and the branch is already at c2.
    assert.equal((await fetchAgain(name, name, c1)).result!.commit, c2);
    const c3 = await push(name, tip);

    await writeFile(gitLog, "");
    const fetched = await fetchAgain(name, name, c1, { pruneBytes: 1 });
    assert.deepEqual([fetched.code, fetched.result], [0, { branch: name, commit: c3, lockfileChanged: changed }], name + "\n" + fetched.out);
    assert.equal(cleanupLines(fetched.out).length, 1, "the prune ran");
    const calls = await gitCalls();
    const pin = indexOfCall(calls, /^update-ref refs\/test-bench\/base\b/);
    assert.ok(pin >= 0 && pin < indexOfCall(calls, /^repack\b/), "the base is pinned before any object is dropped");
    assert.equal(sh(gitDir, "--git-dir", gitDir, "rev-parse", "refs/test-bench/base").toString().trim(), c1);

    assert.equal(await checkout(gitDir, repo, "0", c1), 0);
    assert.ok(!(await exists(join(repo, "gone.txt"))), name + ": the file tracked at the base and gone at the tip is removed");
    assert.equal(await readFile(join(repo, "keep.txt"), "utf8"), "k\n");
    assert.equal(await readFile(join(repo, "untracked.txt"), "utf8"), "mine\n", "an untracked file stays");
    assert.equal(sh(gitDir, "--git-dir", gitDir, "config", "remote.origin.url").toString().trim(), `${origin}/app.git`);
    assert.equal(sh(gitDir, "--git-dir", gitDir, "rev-parse", "HEAD").toString().trim(), c3);

    // Without a usable base nothing is pinned: the old pin is deleted and the install runs.
    const unbased = await fetchAgain(name, name, "", { pruneBytes: 1 });
    assert.deepEqual([unbased.code, unbased.result!.lockfileChanged], [0, true]);
    assert.throws(() => sh(gitDir, "--git-dir", gitDir, "rev-parse", "--verify", "--quiet", "refs/test-bench/base"), name + ": no pin without a base");
  }
});

test("TB-018 AC12: reachable data still above the limit after the prune ends 14 before any call to the host; refs and HEAD stay", { skip }, async () => {
  const name = "prune-large";
  const { gitDir, commit: first } = await firstClone(name, { "a.txt": "a\n" });
  await push(name, { "b.txt": "b\n" });
  // The pin refs/test-bench/base is the prune's own; branches and HEAD must stay.
  const state = () => sh(gitDir, "--git-dir", gitDir, "for-each-ref", "refs/heads", "refs/remotes").toString() + sh(gitDir, "--git-dir", gitDir, "symbolic-ref", "HEAD").toString();
  const refs = state();
  await writeFile(gitLog, "");
  const fetched = await fetchAgain(name, name, first, { pruneBytes: 1, maxBytes: 1, intervalMs: 60_000 });
  assert.equal(fetched.code, 14, fetched.out);
  assert.equal(fetched.result, null, "no result line");
  assert.equal(cleanupLines(fetched.out).length, 1, "the cleanup line is reported before the exit");
  assert.ok(markerOf(fetched.out));
  assert.ok((await gitCalls()).every((call) => !/^(ls-remote|fetch)\b/.test(call.args)), "no call to the host");
  assert.equal(state(), refs, "refs and HEAD unchanged");
});

// Settings a prune must never read a command from: any key outside what `git init --bare` and the fetch write.
const PLANTED: Array<[string, (marker: string, script: string) => Promise<string> | string]> = [
  ["gc.recentObjectsHook", (marker) => `touch '${marker}'`],
  ["core.fsmonitor", (_marker, script) => script],
  ["core.sshCommand", (_marker, script) => script],
  ["credential.helper", (_marker, script) => "!" + script],
  ["core.hooksPath", async (marker) => {
    const hooks = join(base, "planted-hooks-" + basename(marker));
    await mkdir(hooks, { recursive: true });
    await writeFile(join(hooks, "pre-auto-gc"), `#!/bin/sh\ntouch '${marker}'\n`);
    await chmod(join(hooks, "pre-auto-gc"), 0o755);
    return hooks;
  }],
  ["url.https://nowhere.invalid/.insteadOf", () => "https://never-used.invalid/"],
];

test("TB-018 AC14, AC19: a git setting outside the fixed list (hook, fsmonitor, ssh command, credential helper, rewrite) means no prune: Cleanup failed, the fetch goes on, no planted command runs", { skip }, async () => {
  for (const [index, [key, value]] of PLANTED.entries()) {
    const name = "prune-planted-" + index;
    const { gitDir, commit: first } = await firstClone(name, { "a.txt": "a\n" });
    const second = await push(name, { "b.txt": "b\n" });
    const marker = join(base, "planted-marker-" + index);
    sh(gitDir, "config", "--file", join(gitDir, "config"), key, await value(marker, await plantScript("planted-" + index + ".sh", marker)));
    await writeFile(gitLog, "");
    const fetched = await fetchAgain(name, name, first, { pruneBytes: 1 });
    assert.equal(fetched.code, 0, key + "\n" + fetched.out);
    assert.equal(fetched.result!.commit, second, key);
    assert.deepEqual(cleanupLines(fetched.out), ["Cleanup failed: unexpected git settings"], key);
    assert.equal(markerOf(fetched.out), null, key);
    assert.deepEqual((await pruneCalls()).filter((call) => /^(repack|prune|update-ref)\b/.test(call.args)), [], key + ": nothing ran after the refusal");
    await assert.rejects(stat(marker), key + ": the planted command did not run");
  }
});

test("TB-018 AC19: only a hooks/pre-auto-gc file in the git directory (config clean): the prune runs and the hook does not", { skip }, async () => {
  const name = "prune-hook";
  const { gitDir, commit: first } = await firstClone(name, { "a.txt": "a\n" });
  await push(name, { "b.txt": "b\n" });
  const marker = join(base, "hook-marker");
  await mkdir(join(gitDir, "hooks"), { recursive: true });
  await writeFile(join(gitDir, "hooks", "pre-auto-gc"), `#!/bin/sh\ntouch '${marker}'\n`);
  await chmod(join(gitDir, "hooks", "pre-auto-gc"), 0o755);
  const fetched = await fetchAgain(name, name, first, { pruneBytes: 1 });
  assert.equal(fetched.code, 0, fetched.out);
  assert.match(cleanupLines(fetched.out)[0] ?? "", /^Cleaned up git data: /, "the prune ran");
  await assert.rejects(stat(marker), "the hook did not run");
});

test("TB-018 AC14, AC15: a prune past its time is killed: Cleanup failed: took too long, the fetch goes on to the tip; the next fetch and checkout end at the tip with a connected object store", { skip }, async () => {
  const name = "prune-slow";
  const slow = await wrapperBin("bin-slow", 'case " $* " in *" repack "*) exec sleep 20;; esac\n');
  const { repo, gitDir, commit: first } = await firstClone(name, { "a.txt": "a\n", "pnpm-lock.yaml": "lock: 1\n" });
  const second = await push(name, { "b.txt": "b\n" });
  await writeFile(gitLog, "");
  const started = Date.now();
  const fetched = await fetchAgain(name, name, first, { pruneBytes: 1, pruneTimeoutMs: 3000, bin: slow });
  assert.ok(Date.now() - started < 15_000, "the deadline stopped the child, no wait for the sleep");
  assert.equal(fetched.code, 0, fetched.out);
  assert.equal(fetched.result!.commit, second);
  assert.deepEqual(cleanupLines(fetched.out), ["Cleanup failed: took too long"]);
  assert.equal(markerOf(fetched.out), null);
  const calls = await gitCalls();
  assert.equal(indexOfCall(calls, /^prune\b/), -1, "the remaining prune steps were skipped: " + calls.map((call) => call.args).join(" | "));
  assert.ok(indexOfCall(calls, /^fetch\b/) >= 0, "the fetch went on");
  assert.equal(await checkout(gitDir, repo, "0", first), 0);
  assert.ok(await exists(join(repo, "b.txt")));

  // AC15: the next update, with a real prune this time.
  const third = await push(name, { "c.txt": "c\n" });
  const again = await fetchAgain(name, name, second, { pruneBytes: 1 });
  assert.equal(again.code, 0, again.out);
  assert.equal(again.result!.commit, third);
  assert.match(cleanupLines(again.out)[0] ?? "", /^Cleaned up git data: /);
  assert.equal(await checkout(gitDir, repo, "0", second), 0);
  assert.equal(await readFile(join(repo, "c.txt"), "utf8"), "c\n", "the checkout equals the new tip");
  sh(gitDir, "--git-dir", gitDir, "fsck", "--connectivity-only");
});

test("TB-018 AC18: no prune call carries the credential in its environment or arguments; the token and user name are in no output line, marker or file of the git directory", { skip }, async () => {
  const name = "prune-secret";
  const spy = await wrapperBin("bin-spy");
  const credential = { TB_GIT_TOKEN: TOKEN, TB_GIT_USERNAME: DEPLOY_USER };
  expected = basic(DEPLOY_USER, TOKEN);
  const first = await fetchAgain(name, "", "", { bin: spy }, credential);
  assert.equal(first.code, 0, first.out);
  const tip = first.result!.commit;
  await writeFile(gitLog, "");
  expected = basic(DEPLOY_USER, TOKEN);
  const fetched = await fetchAgain(name, "", tip, { pruneBytes: 1, bin: spy }, credential);
  assert.equal(fetched.code, 0, fetched.out);
  assert.equal(cleanupLines(fetched.out).length, 1, "the prune ran");

  const calls = await gitCalls();
  const prune = calls.filter((call) => PRUNE_CALL.test(call.args));
  assert.ok(prune.length >= 4, "settings, base, repack and prune were all called: " + calls.map((call) => call.args).join(" | "));
  for (const call of calls) {
    assert.ok(!call.args.includes(TOKEN) && !call.args.includes(DEPLOY_USER), "credential in arguments: " + call.args);
    assert.equal(call.header, /^(ls-remote|fetch)\b/.test(call.args) ? "yes" : "no", call.args);
  }
  const needles = [TOKEN, DEPLOY_USER, Buffer.from(`${DEPLOY_USER}:${TOKEN}`).toString("base64"), Buffer.from(TOKEN).toString("base64")];
  for (const needle of needles) {
    assert.ok(!fetched.out.includes(needle), "output holds " + needle.slice(0, 8));
    assert.ok(!(await filesUnder(fetched.gitDir)).includes(needle), "git directory holds " + needle.slice(0, 8));
  }
});

// TB-018 fix round 1.
test("TB-018: gitSize rounds down, so nothing under 1 GiB reads 1024 MB and nothing under 2 GiB reads 2.0 GB", () => {
  assert.equal(job.gitSize(1024 ** 3 - 1), "1023 MB");
  assert.equal(job.gitSize(1024 ** 2 - 1), "0 MB");
  assert.equal(job.gitSize(1024 ** 2), "1 MB");
  assert.equal(job.gitSize(1024 ** 3), "1.0 GB");
  assert.equal(job.gitSize(1.5 * 1024 ** 3), "1.5 GB");
  assert.equal(job.gitSize(2 * 1024 ** 3 - 1), "1.9 GB");
  assert.equal(job.gitSize(2 * 1024 ** 3), "2.0 GB");
});

test("TB-018 AC3, AC15: every fetch removes half-written packs (.tmp-*, tmp_*) a killed git left, regular files only; real packs stay and a link is never followed", { skip }, async () => {
  const name = "prune-tmp-packs";
  const { repo, gitDir, commit: first } = await firstClone(name, { "a.txt": "a\n" });
  const second = await push(name, { "b.txt": "b\n" });
  const pack = join(gitDir, "objects", "pack");
  // A small fetch leaves loose objects, so a pack-named file stands in for a real pack.
  const realPacks = ["pack-notgarbage.txt", "pack-notgarbage.keepme"];
  for (const file of realPacks) await writeFile(join(pack, file), "stays\n");
  const garbage = [".tmp-123-pack", ".tmp-123-idx", "tmp_pack_AbC123", "tmp_idx_XyZ789"].map((file) => join(pack, file));
  for (const path of garbage) await writeFile(path, Buffer.alloc(1000, 1));
  const outside = join(base, "outside-tmp-pack-target");
  await writeFile(outside, "keep me\n");
  await symlink(outside, join(pack, ".tmp-link-pack"));
  await mkdir(join(pack, ".tmp-dir-pack"));
  await writeFile(join(pack, ".tmp-dir-pack", "inner"), "inner\n");

  // The default threshold: no prune runs, the clearing is part of every fetch.
  const fetched = await fetchAgain(name, name, first);
  assert.equal(fetched.code, 0, fetched.out);
  assert.equal(fetched.result!.commit, second);
  assert.deepEqual(cleanupLines(fetched.out), []);
  for (const path of garbage) assert.ok(!(await exists(path)), path + " removed");
  assert.equal(await readFile(outside, "utf8"), "keep me\n", "a link never leads the removal outside the git directory");
  assert.ok(await exists(join(pack, ".tmp-dir-pack", "inner")), "a directory is not removed");
  const after = await readdir(pack);
  for (const file of realPacks) assert.ok(after.includes(file), file + " stays");
  assert.equal(await checkout(gitDir, repo, "0", first), 0);
  assert.ok(await exists(join(repo, "b.txt")));
});

test("TB-018: an old branch's refs and objects go on a later fetch while HEAD is the new branch; HEAD's branch, its origin twin and the base pin stay; a symref origin/HEAD goes, its target stays", { skip }, async () => {
  const old = "prune-oldref-a";
  const current = "prune-oldref-b";
  const { gitDir, commit: oldTip } = await firstClone(old, { "big.bin": randomBytes(500_000).toString("hex") });
  const blob = sh(WORK(), "rev-parse", `${oldTip}:big.bin`).toString().trim();
  const present = () => sh(gitDir, "--git-dir", gitDir, "cat-file", "-e", blob);
  sh(WORK(), "checkout", "-q", "-B", current, "develop");
  const first = await push(current, { "b.txt": "b\n" });
  // The same git directory now follows another branch: the old one's refs stay behind.
  const moved = await fetchAgain(old, current, "");
  assert.equal(moved.result!.commit, first, moved.out);
  const refs = () => sh(gitDir, "--git-dir", gitDir, "for-each-ref", "--format=%(refname)").toString().split("\n").filter(Boolean).sort();
  assert.ok(refs().includes(`refs/heads/${old}`) && refs().includes(`refs/remotes/origin/${old}`), "the old refs are still there");
  sh(gitDir, "--git-dir", gitDir, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${current}`);
  present();
  const second = await push(current, { "c.txt": "c\n" });

  const fetched = await fetchAgain(old, current, first, { pruneBytes: 1 });
  assert.equal(fetched.code, 0, fetched.out);
  assert.equal(fetched.result!.commit, second);
  assert.equal(cleanupLines(fetched.out).length, 1);
  assert.match(cleanupLines(fetched.out)[0]!, /^Cleaned up git data: /);
  assert.deepEqual(refs(), [`refs/heads/${current}`, `refs/remotes/origin/${current}`, "refs/test-bench/base"], "no old branch, no origin/HEAD");
  assert.throws(present, "the old branch's blob is gone");
  assert.equal(sh(gitDir, "--git-dir", gitDir, "rev-parse", "refs/test-bench/base").toString().trim(), first);
  assert.equal(sh(gitDir, "--git-dir", gitDir, "symbolic-ref", "HEAD").toString().trim(), `refs/heads/${current}`);
  assert.equal(sh(gitDir, "--git-dir", gitDir, "rev-parse", `refs/remotes/origin/${current}`).toString().trim(), second);
  sh(gitDir, "--git-dir", gitDir, "fsck", "--connectivity-only");
});

test("TB-018: the stored base on an old branch is pinned, so its objects survive the deletion of the old branch refs", { skip }, async () => {
  const old = "prune-oldbase-a";
  const current = "prune-oldbase-b";
  const { gitDir, commit: oldTip } = await firstClone(old, { "big.txt": "old tip\n" });
  sh(WORK(), "checkout", "-q", "-B", current, "develop");
  await push(current, { "b.txt": "b\n" });
  assert.equal((await fetchAgain(old, current, "")).code, 0);
  const fetched = await fetchAgain(old, current, oldTip, { pruneBytes: 1 });
  assert.equal(fetched.code, 0, fetched.out);
  assert.equal(cleanupLines(fetched.out).length, 1);
  assert.ok(!sh(gitDir, "--git-dir", gitDir, "for-each-ref", "refs/heads", "refs/remotes").toString().includes(old), "the old branch refs are gone");
  assert.equal(sh(gitDir, "--git-dir", gitDir, "rev-parse", "refs/test-bench/base").toString().trim(), oldTip);
  sh(gitDir, "--git-dir", gitDir, "cat-file", "-e", `${oldTip}^{commit}`);
});

test("TB-018: the prune's git children run in their own process group and a deadline kills the group: a child a wrapper repack leaves behind is gone", { skip }, async () => {
  const name = "prune-group";
  const pidFile = join(base, "group-child.pid");
  const wrapper = await wrapperBin("bin-group", `case " $* " in *" repack "*) sleep 60 </dev/null >/dev/null 2>&1 & echo $! > '${pidFile}'; wait;; esac\n`);
  const { gitDir, commit: first } = await firstClone(name, { "a.txt": "a\n" });
  const second = await push(name, { "b.txt": "b\n" });
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  let pid = 0;
  try {
    const fetched = await fetchAgain(name, name, first, { pruneBytes: 1, pruneTimeoutMs: 2000, bin: wrapper });
    assert.equal(fetched.code, 0, fetched.out);
    assert.equal(fetched.result!.commit, second);
    assert.deepEqual(cleanupLines(fetched.out), ["Cleanup failed: took too long"]);
    pid = Number((await readFile(pidFile, "utf8")).trim());
    assert.ok(Number.isInteger(pid) && pid > 1, "the wrapper's background child started");
    for (let tries = 0; tries < 100 && alive(pid); tries++) await new Promise((done) => setTimeout(done, 50));
    assert.ok(!alive(pid), "the background child of the killed repack is gone");
    sh(gitDir, "--git-dir", gitDir, "fsck", "--connectivity-only");
  } finally {
    if (pid > 1 && alive(pid)) process.kill(pid, "SIGKILL");
  }
});

test("TB-018: the repack gets pack.threads, pack.windowMemory and core.bigFileThreshold, no other git call does", { skip }, async () => {
  const name = "prune-pack-config";
  const log = join(base, "pack-config.log");
  const wrapper = await wrapperBin("bin-pack-config", `n=$(env | grep -E '^GIT_CONFIG_(KEY|VALUE)_[0-9]+=(pack\\.threads|pack\\.windowMemory|core\\.bigFileThreshold|256m|64m)$' | wc -l)\nprintf '%s|%s\\n' "$n" "$*" >> '${log}'\n`);
  const { commit: first } = await firstClone(name, { "a.txt": "a\n" });
  await push(name, { "b.txt": "b\n" });
  const fetched = await fetchAgain(name, name, first, { pruneBytes: 1, bin: wrapper });
  assert.equal(fetched.code, 0, fetched.out);
  assert.equal(cleanupLines(fetched.out).length, 1);
  const calls = (await readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => ({ settings: Number(line.slice(0, line.indexOf("|"))), args: line.slice(line.indexOf("|") + 1) }));
  const top = calls.filter((call) => /^(init|config|update-ref|symbolic-ref|for-each-ref|rev-parse|repack|prune|ls-remote|fetch|diff-tree)\b/.test(call.args));
  assert.ok(top.some((call) => /^repack\b/.test(call.args)));
  for (const call of top) assert.equal(call.settings, /^repack\b/.test(call.args) ? 5 : 0, call.args);
});

test("TB-018: a git killed by a signal reports 'Cleanup failed: git was stopped'; a git that exits 3 reports 'git exited with code 3'; the fetch goes on", { skip }, async () => {
  for (const [label, script, reason] of [
    ["stopped", 'kill -9 $$', "git was stopped"],
    ["exit3", "exit 3", "git exited with code 3"],
  ] as const) {
    const name = "prune-" + label;
    const wrapper = await wrapperBin("bin-" + label, `case " $* " in *" repack "*) ${script};; esac\n`);
    const { gitDir, commit: first } = await firstClone(name, { "a.txt": "a\n" });
    const second = await push(name, { "b.txt": "b\n" });
    await writeFile(gitLog, "");
    const fetched = await fetchAgain(name, name, first, { pruneBytes: 1, bin: wrapper });
    assert.equal(fetched.code, 0, fetched.out);
    assert.equal(fetched.result!.commit, second, label);
    assert.deepEqual(cleanupLines(fetched.out), ["Cleanup failed: " + reason], label);
    assert.equal(markerOf(fetched.out), null, label);
    assert.equal(indexOfCall(await gitCalls(), /^prune\b/), -1, label + ": no prune after a failed repack");
    sh(gitDir, "--git-dir", gitDir, "fsck", "--connectivity-only");
  }
});

test("TB-018: a failing symbolic-ref, for-each-ref or update-ref -d ends the cleanup with the exit code and runs no repack", { skip }, async () => {
  for (const [label, pattern, code] of [
    ["symbolic-ref", "*' symbolic-ref -q '*", 5],
    ["for-each-ref", "*' for-each-ref '*", 4],
    ["update-ref-d", "*' update-ref --no-deref -d '*", 6],
  ] as const) {
    const name = "prune-refs-" + label;
    const wrapper = await wrapperBin("bin-refs-" + label, `case " $* " in ${pattern}) exit ${code};; esac\n`);
    const { gitDir, commit: first } = await firstClone(name, { "a.txt": "a\n" });
    const second = await push(name, { "b.txt": "b\n" });
    // A branch ref to delete, so the update-ref -d call happens.
    sh(gitDir, "--git-dir", gitDir, "update-ref", "refs/heads/old-branch", first);
    await writeFile(gitLog, "");
    const fetched = await fetchAgain(name, name, first, { pruneBytes: 1, bin: wrapper });
    assert.equal(fetched.code, 0, fetched.out);
    assert.equal(fetched.result!.commit, second, label);
    assert.deepEqual(cleanupLines(fetched.out), [`Cleanup failed: git exited with code ${code}`], label);
    assert.equal(markerOf(fetched.out), null, label);
    const calls = await gitCalls();
    assert.equal(indexOfCall(calls, /^repack\b/), -1, label + ": no repack");
    assert.equal(indexOfCall(calls, /^prune\b/), -1, label + ": no prune");
  }
});

test("TB-018 SEC: every key `git init --bare --template=` writes under the hardened environment, and every key of a fetched git directory, is in the prune allowlist", { skip }, async () => {
  const source = await readFile(new URL("./repo-job.mjs", import.meta.url), "utf8");
  const literal = /const PRUNE_KEYS = new Set\(\[([^\]]*)\]\)/.exec(source);
  assert.ok(literal, "PRUNE_KEYS is a Set literal in repo-job.mjs");
  const allowed = new Set([...literal[1]!.matchAll(/"([^"]+)"/g)].map((match) => match[1]!));
  assert.ok(allowed.size > 0);
  const keys = (gitDir: string, hardened: Record<string, string>) =>
    execFileSync(realGit, ["config", "--file", join(gitDir, "config"), "--name-only", "--list"], { env: hardened, encoding: "utf8" })
      .split("\n")
      .filter(Boolean)
      .map((key) => key.toLowerCase());

  const gitDir = join(base, "git", "init-keys");
  await mkdir(gitDir, { recursive: true });
  const hardened = job.gitEnv({ PATH: process.env.PATH, HOME: base, TMPDIR: tmpdir() }, { GIT_DIR: gitDir });
  execFileSync(realGit, ["init", "--bare", "--quiet", "--template="], { env: hardened, stdio: "pipe" });
  const written = keys(gitDir, hardened);
  assert.ok(written.length > 0, "init writes a config");
  for (const key of written) assert.ok(allowed.has(key), `init wrote ${key}, not in PRUNE_KEYS`);

  const { gitDir: fetchedDir } = await firstClone("prune-init-keys", { "a.txt": "a\n" });
  for (const key of keys(fetchedDir, hardened)) assert.ok(allowed.has(key), `a fetched git directory holds ${key}, not in PRUNE_KEYS`);
});
