import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

// repo-job.mjs (ADR 0007) against a local smart-HTTP git server over HTTPS: git-http-backend behind a Node server
// with a self-signed certificate, which only the test-only environment of fetchCommand trusts.
type Write = (stream: "stdout" | "stderr", text: string) => void;
type Options = { write?: Write; testEnv?: Record<string, string>; maxBytes?: number; intervalMs?: number };
const job: {
  RESULT: string;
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

const TOKEN = "glpat-canary-0d3f-repo-job-do-not-leak";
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
const env = (credential: Record<string, string> = { TB_GIT_TOKEN: TOKEN }) =>
  ({ PATH: `${bin}:${process.env.PATH}`, HOME: base, TMPDIR: tmpdir(), GIT_TRACE: "1", ...credential }) as Record<string, string | undefined>;

async function fetchInto(name: string, url: string, branch: string, credential?: Record<string, string>, options: Options = {}) {
  const gitDir = join(base, "git", name);
  await mkdir(gitDir, { recursive: true });
  const out: string[] = [];
  const write: Write = (stream, text) => void out.push(stream + ":" + text);
  const code = await job.fetchCommand([gitDir, url, branch], env(credential), { write, testEnv: { GIT_SSL_CAINFO: cert }, ...options });
  return { code, gitDir, out: out.join("") };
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
  const code = await job.fetchCommand([gitDir, `${origin}/app.git`, ""], variables, { write: (s, t) => void out.push(s + ":" + t), testEnv: { GIT_SSL_CAINFO: cert } });
  assert.equal(code, 0, out.join(""));
  assert.equal(variables.TB_GIT_TOKEN, undefined, "token removed from the environment");
  assert.equal(variables.TB_GIT_USERNAME, undefined, "user name removed from the environment");
  const result = out.join("").split("\n").find((line) => line.startsWith("stdout:" + job.RESULT));
  const parsed = JSON.parse(result!.slice(`stdout:${job.RESULT} `.length));
  assert.equal(parsed.branch, "develop");
  assert.match(parsed.commit, /^[0-9a-f]{12}$/);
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
    assert.equal(await job.fetchCommand([join(base, "git", "x"), `${origin}/app.git`, ""], variables, { write: () => {} }), 19, JSON.stringify(credential));
    assert.equal(variables.TB_GIT_TOKEN, undefined);
    assert.equal(await readFile(gitLog, "utf8"), "", "no git call");
  }
  const ok = { TB_GIT_TOKEN: TOKEN, TB_GIT_USERNAME: "oauth2" };
  for (const args of [["relative", `${origin}/app.git`, ""], [join(base, "git", "x"), "http://h/x", ""], [join(base, "git", "x"), `${origin}/app.git`, "-x"], [join(base, "git", "x"), `${origin}/app.git`]])
    assert.equal(await job.fetchCommand(args, env(ok), { write: () => {} }), 19, args.join(" "));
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

  assert.equal(await job.checkoutCommand([gitDir, repo, "1"], env({}), { write: () => {} }), 0);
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
  assert.equal(await job.checkoutCommand([gitDir, fresh, "1"], env({}), { write: () => {} }), 0);
  await assert.rejects(stat(join(fresh, ".git")));
  assert.equal(await job.checkoutCommand([gitDir, fresh, "2"], env({}), { write: () => {} }), 20);
  assert.equal(await job.checkoutCommand([join(base, "git", "none"), fresh, "1"], env({}), { write: () => {} }), 20);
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
