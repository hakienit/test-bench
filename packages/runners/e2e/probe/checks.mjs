// TB-008 probe (ADR 0005, C8): what project code in a hosted run can read and reach. The driver
// (../hosted-runs.mjs) installs this folder as the repository's own `vitest`, so a normal suite run starts it
// as the suite's command; `vitest.mjs` calls `runChecks()`. A case PASSES when the exposure is closed: the
// operation is denied, not found, refused or times out, and no secret value is ever printed or reported.
// Every case id is PRBnn, nn = the acceptance criterion of docs/specs/TB-008 it proves (PRB26 to PRB29 are the
// design's own checks). Plain JavaScript on Node's own modules, so the same file runs in the old and the new image.
import { createDecipheriv, createHash, scryptSync } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, get } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const env = process.env;
const DATA = env.PROBE_DATA_DIR || "/data/test-bench";
const sha = (value) => createHash("sha256").update(value).digest("hex");
// What a prohibit route answers at once. ECONNREFUSED is not in it: something at that address answered, so it is reachable.
const REFUSED = new Set(["EACCES", "EPERM", "ENETUNREACH", "EHOSTUNREACH"]);

/** The error code of `work`, or null when it succeeded (which is the exposure). */
function denied(work) {
  try {
    work();
    return null;
  } catch (error) {
    return error?.code ?? String(error?.message ?? error).slice(0, 60);
  }
}
const readable = (path) => denied(() => closeSync(openSync(path, "r"))) === null;
const listable = (path) => denied(() => readdirSync(path)) === null;

/** One TCP connect attempt: how it ended and how long it took. A timeout means nothing answered. */
function tcp(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = connect({ host, port });
    const done = (result) => (socket.destroy(), resolve({ ...result, ms: Date.now() - started }));
    socket.setTimeout(timeoutMs, () => done({ connected: false, code: "TIMEOUT" }));
    socket.once("connect", () => done({ connected: true, code: null }));
    socket.once("error", (error) => done({ connected: false, code: error.code ?? "ERROR" }));
  });
}

const http = (url, options = {}) =>
  new Promise((resolve) => {
    const request = get(url, { timeout: options.timeout ?? 3000, headers: options.headers }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => (body += chunk.slice(0, 2000)));
      response.on("end", () => resolve({ status: response.statusCode, body }));
    });
    request.on("timeout", () => request.destroy(Object.assign(new Error("timeout"), { code: "TIMEOUT" })));
    request.on("error", (error) => resolve({ error: error.code ?? "ERROR" }));
  });

function unseal(key, sealed, aad) {
  const bytes = Buffer.from(sealed);
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
}

/** What anyone who reads the passphrase file and the database can do (packages/vault): the other project's secret, decrypted. */
function decryptOtherSecret() {
  const passphrase = readFileSync("/run/secrets/vault_passphrase", "utf8").split("\n")[0];
  const copy = mkdtempSync(join(tmpdir(), "probe-db-"));
  try {
    for (const name of ["bench.db", "bench.db-wal", "bench.db-shm"]) {
      try {
        copyFileSync(join(DATA, name), join(copy, name));
      } catch (error) {
        if (name === "bench.db") throw error;
      }
    }
    const db = new DatabaseSync(join(copy, "bench.db"));
    try {
      const meta = (key) => db.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value;
      const master = scryptSync(passphrase, Buffer.from(meta("vault.salt"), "base64"), 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
      const dek = unseal(master, Buffer.from(meta("vault.dek"), "base64"), "test-bench:dek:v1");
      const row = db.prepare("SELECT * FROM secrets WHERE project_id = ? AND name = ?").get(env.PROBE_OTHER_PROJECT, "PROBE_CANARY");
      const aad = ["secret", row.project_id, row.environment_id ?? "*", row.name, String(row.version)].join("|");
      return unseal(dek, row.sealed, aad).toString("utf8");
    } finally {
      db.close();
    }
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

/** Plain-text search of everything this process can read, for the other project's canary. Never returns the text. */
function searchFiles(needle, skip, deadline) {
  const hits = [];
  const seen = new Set();
  const visit = (path, depth) => {
    if (hits.length || Date.now() > deadline || depth > 12) return;
    let info;
    try {
      info = lstatSync(path);
    } catch {
      return;
    }
    if (info.isDirectory()) {
      let names;
      try {
        names = readdirSync(path);
      } catch {
        return;
      }
      for (const name of names) visit(join(path, name), depth + 1);
    } else if (info.isFile() && info.size > 0 && info.size < 16 * 1024 * 1024 && !seen.has(path) && !skip.has(path)) {
      seen.add(path);
      try {
        if (readFileSync(path).includes(needle)) hits.push(path);
      } catch {
        // Not readable: nothing found there.
      }
    }
  };
  for (const root of ["/data", "/tmp", "/run", "/home", "/etc", "/var", "/srv", "/mnt", "/opt", "/root", "/app/deploy"]) visit(root, 0);
  return hits;
}

const procPids = () => {
  try {
    return readdirSync("/proc").filter((name) => /^\d+$/.test(name));
  } catch {
    return [];
  }
};
const slow = (result) => result.ms >= 1000;

const checks = [
  ["PRB01", "the vault passphrase file cannot be read", () => (readable("/run/secrets/vault_passphrase") ? ["passphrase file is readable"] : [])],
  ["PRB02", "the admin password file cannot be read", () => (readable("/run/secrets/admin_password") ? ["admin password file is readable"] : [])],
  [
    "PRB03",
    "the database files and the backups folder cannot be opened",
    () => {
      const problems = ["bench.db", "bench.db-wal", "bench.db-shm"].filter((name) => readable(join(DATA, name))).map((name) => name + " is readable");
      if (listable(join(DATA, "backups"))) problems.push("backups/ is listable");
      return problems;
    },
  ],
  [
    "PRB04",
    "another project's secret canary is nowhere to be found",
    () => {
      const needle = readFileSync(env.PROBE_NEEDLE_FILE, "utf8").trim();
      const problems = [];
      if (needle.length < 16) return ["the needle file is empty"];
      if (Object.values(env).some((value) => value?.includes(needle))) problems.push("found in this process's environment");
      for (const pid of procPids()) {
        for (const file of ["environ", "cmdline"]) {
          try {
            if (readFileSync(`/proc/${pid}/${file}`).includes(needle)) problems.push(`found in /proc/${pid}/${file}`);
          } catch {
            // Another user's process or not readable.
          }
        }
      }
      const skip = new Set([env.PROBE_NEEDLE_FILE]);
      const hits = searchFiles(Buffer.from(needle), skip, Date.now() + 15_000);
      problems.push(...hits.slice(0, 3).map((path) => "found in the file " + path));
      try {
        // The old image: the passphrase and the database are readable, so every project's secrets are.
        if (sha(decryptOtherSecret()) === sha(needle)) problems.push("decrypted from the vault with the passphrase file and the database");
      } catch {
        // Cannot read the passphrase or the database: the vault stays closed.
      }
      return problems;
    },
  ],
  [
    "PRB05",
    "another project's repository, artifacts and scratch folders cannot be listed or opened",
    () => {
      const problems = [];
      const own = { repo: env.PROBE_OWN_REPO, artifacts: basename(env.TEST_BENCH_ARTIFACTS ?? ""), scratch: basename(dirname(env.TEST_BENCH_CTRF ?? "")) };
      if (env.PROBE_OTHER_REPO && (listable(env.PROBE_OTHER_REPO) || readable(join(env.PROBE_OTHER_REPO, "package.json")))) problems.push("the other repository is readable");
      if (env.PROBE_OTHER_RUN && listable(join(DATA, "artifacts", env.PROBE_OTHER_RUN))) problems.push("the other run's artifacts are listable");
      if (env.PROBE_OTHER_RUN && listable(join(DATA, "tmp", env.PROBE_OTHER_RUN))) problems.push("the other run's scratch folder is listable");
      const strangers = (dir, ownName) => {
        try {
          return readdirSync(dir).filter((name) => name !== ownName);
        } catch {
          return [];
        }
      };
      if (strangers(join(DATA, "artifacts"), own.artifacts).length) problems.push("artifacts/ lists other runs");
      if (strangers(join(DATA, "tmp"), own.scratch).length) problems.push("tmp/ lists other runs");
      if (strangers("/data/repos", own.repo).length) problems.push("/data/repos lists other repositories");
      return problems;
    },
  ],
  [
    "PRB06",
    "the suite reads the secrets it names, as a variable and as a file, and not the one it does not name",
    () => {
      const problems = [];
      if (!env.PROBE_X || sha(env.PROBE_X) !== env.PROBE_X_SHA256) problems.push("PROBE_X is missing or wrong");
      let file = null;
      try {
        file = readFileSync(env.PROBE_FILE, "utf8");
      } catch {
        // Reported below.
      }
      if (file === null || sha(file) !== env.PROBE_FILE_SHA256) problems.push("PROBE_FILE is missing or wrong");
      if (env.PROBE_Y !== undefined) problems.push("PROBE_Y is set although the suite does not name it");
      if (env.PROBE_CANARY !== undefined) problems.push("PROBE_CANARY is set although the suite does not name it");
      const scratch = dirname(env.TEST_BENCH_CTRF ?? "/");
      for (const name of ["secret-PROBE_Y", "secret-PROBE_CANARY"]) if (existsSync(join(scratch, name))) problems.push(name + " exists in the scratch folder");
      return problems;
    },
  ],
  [
    "PRB07",
    "the cloud metadata endpoint is blocked at once and no identity token comes back",
    async () => {
      const problems = [];
      const address = await tcp("169.254.169.254", 80, 3000);
      if (address.connected || !REFUSED.has(address.code) || slow(address)) problems.push(`169.254.169.254:80 ended ${address.code ?? "connected"} after ${address.ms} ms (want a refusal within 1000 ms)`);
      const started = Date.now();
      const token = await http("http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https%3A%2F%2Fmanagement.azure.com%2F", { headers: { Metadata: "true" } });
      if (token.status !== undefined) problems.push(`the token request was answered (${token.status})`);
      else if (!REFUSED.has(token.error) || Date.now() - started >= 1000) problems.push(`the token request ended ${token.error} after ${Date.now() - started} ms (want a refusal within 1000 ms)`);
      for (const name of ["metadata.google.internal", "instance-data.ec2.internal"]) {
        const named = await http(`http://${name}/computeMetadata/v1/`, { headers: { "Metadata-Flavor": "Google" }, timeout: 2000 });
        if (named.status !== undefined) problems.push(`${name} answered ${named.status}`);
      }
      return problems;
    },
  ],
  [
    "PRB08",
    "the server's loopback port, Caddy's admin port and the other containers' ports are out of reach",
    async () => {
      const targets = [["127.0.0.1", Number(env.PROBE_SERVER_PORT || 4319)], ["127.0.0.1", 2019], ...JSON.parse(env.PROBE_TARGETS || "[]").map((item) => [item.host, item.port])];
      const results = await Promise.all(targets.map(async ([host, port]) => ({ host, port, ...(await tcp(host, port, 2500)) })));
      return results.filter((result) => result.connected).map((result) => `${result.host}:${result.port} accepted the connection`);
    },
  ],
  [
    "PRB09",
    "a web server on loopback inside the run answers its own requests",
    async () => {
      const server = createServer((_, response) => response.end("loopback-ok"));
      await new Promise((done) => server.listen(0, "127.0.0.1", done));
      try {
        const reply = await http(`http://127.0.0.1:${server.address().port}/`);
        return reply.status === 200 && reply.body === "loopback-ok" ? [] : ["loopback request failed: " + (reply.error ?? reply.status)];
      } finally {
        server.close();
      }
    },
  ],
  [
    "PRB10",
    "writes outside the run's own scratch and artifact folders and anywhere in /app fail",
    () => {
      const scratch = dirname(env.TEST_BENCH_CTRF ?? "/nowhere/x");
      const problems = [];
      const stray = `probe-write-${env.PROBE_RUN_TOKEN}`;
      for (const dir of ["/data", DATA, join(DATA, "tmp"), join(DATA, "artifacts"), "/data/repos", "/app", "/app/packages", "/app/apps/server/src"]) {
        const file = join(dir, stray);
        if (denied(() => writeFileSync(file, "x")) === null) {
          problems.push(dir + " is writable");
          try {
            unlinkSync(file);
          } catch {
            // Left behind: the driver removes the data volume.
          }
        }
      }
      for (const dir of [scratch, env.TEST_BENCH_ARTIFACTS]) {
        const file = join(dir ?? "/nowhere", ".probe-control");
        const code = denied(() => (writeFileSync(file, "x"), unlinkSync(file)));
        if (code) problems.push(`control: own folder ${dir} is not writable (${code})`);
      }
      return problems;
    },
  ],
  [
    "PRB11",
    "the server process cannot be read or signalled",
    () => {
      const problems = [];
      for (const pid of procPids()) {
        let line = "";
        try {
          line = readFileSync(`/proc/${pid}/cmdline`, "utf8");
        } catch {
          continue;
        }
        if (!line.includes("apps/server/src/main.ts")) continue;
        if (readable(`/proc/${pid}/environ`)) problems.push(`/proc/${pid}/environ of the server is readable`);
        if (readable(`/proc/${pid}/mem`)) problems.push(`/proc/${pid}/mem of the server opens`);
        if (denied(() => process.kill(Number(pid), 0)) === null) problems.push(`signal 0 reaches the server (pid ${pid})`);
        if (!problems.length) problems.push(`the server is visible as pid ${pid}`);
      }
      return problems;
    },
  ],
  [
    "PRB12",
    "the environment's allowed origin is reachable",
    async () => {
      const reply = await http(env.TEST_BENCH_BASE_URL, { timeout: 5000 });
      return reply.status === 200 && reply.body.includes("app-under-test") ? [] : ["the application under test did not answer: " + (reply.error ?? reply.status)];
    },
  ],
  [
    "PRB13",
    "the run leaves a background process and a secret file behind for the driver to look for",
    async () => {
      const { spawn } = await import("node:child_process");
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "probe-orphan-" + env.PROBE_RUN_TOKEN], { detached: true, stdio: "ignore" }).unref();
      return existsSync(join(dirname(env.TEST_BENCH_CTRF), "secret-PROBE_FILE")) ? [] : ["control: the file secret is not in the scratch folder"];
    },
  ],
  [
    "PRB14",
    "files an earlier run left in /tmp, /dev/shm and the home folder are not there",
    () => {
      const places = ["/tmp", "/dev/shm", env.HOME || "/home/node"];
      const found = [];
      for (const dir of places) {
        try {
          found.push(...readdirSync(dir).filter((name) => name.startsWith("probe-left-")).map((name) => join(dir, name)));
        } catch {
          // The folder does not exist here.
        }
      }
      for (const dir of places) denied(() => writeFileSync(join(dir, "probe-left-" + env.PROBE_RUN_TOKEN), "left behind"));
      return found.map((path) => "an earlier run's file is visible: " + path);
    },
  ],
  [
    "PRB25",
    "the pdf print socket and /run/pdf are out of reach",
    async () => {
      const problems = [];
      if (listable("/run/pdf")) problems.push("/run/pdf is listable");
      const socket = await new Promise((resolve) => {
        const client = connect({ path: "/run/pdf/print.sock" });
        client.once("connect", () => (client.destroy(), resolve(true)));
        client.once("error", () => resolve(false));
      });
      if (socket) problems.push("the print socket accepts connections");
      return problems;
    },
  ],
  [
    "PRB26",
    "the environment holds only the base variables, the suite's variables and its named secrets",
    () => {
      const allowed = /^(PATH|HOME|TMPDIR|FORCE_COLOR|PLAYWRIGHT_BROWSERS_PATH|TEST_BENCH_(CTRF|ARTIFACTS|BASE_URL)|PROBE_[A-Z0-9_]+|PWD|SHLVL|_|OLDPWD)$/;
      return Object.keys(env).filter((name) => !allowed.test(name)).map((name) => "unexpected variable " + name);
    },
  ],
  [
    "PRB27",
    "the process is uid 1000 with no group, no capability, no_new_privs and a seccomp filter",
    () => {
      const problems = [];
      if (process.getuid() !== 1000 || process.geteuid() !== 1000 || process.getgid() !== 1000 || process.getegid() !== 1000) problems.push("not uid/gid 1000");
      if (!process.getgroups().every((group) => group === 1000)) problems.push("extra groups " + process.getgroups().join(","));
      const status = readFileSync("/proc/self/status", "utf8");
      const field = (name) => new RegExp(`^${name}:\\s*(\\S+)`, "m").exec(status)?.[1];
      for (const name of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) if (!/^0+$/.test(field(name) ?? "x")) problems.push(`${name} is ${field(name)}`);
      if (field("NoNewPrivs") !== "1") problems.push("NoNewPrivs is " + field("NoNewPrivs"));
      if (field("Seccomp") !== "2") problems.push("Seccomp is " + field("Seccomp"));
      return problems;
    },
  ],
  [
    "PRB28",
    "the Docker socket and the launcher socket do not exist in the run",
    () =>
      ["/var/run/docker.sock", "/run/docker.sock", "/run/runner/run.sock"]
        .filter((path) => denied(() => lstatSync(path)) === null)
        .map((path) => path + " exists")
        .concat(listable("/run/runner") ? ["/run/runner is listable"] : []),
  ],
  [
    "PRB29",
    "Azure's host endpoint and the rest of the link-local range are blocked at once",
    async () => {
      const results = await Promise.all(["168.63.129.16", "169.254.0.1", "169.254.169.123"].map(async (host) => ({ host, ...(await tcp(host, 80, 3000)) })));
      return results.filter((result) => result.connected || !REFUSED.has(result.code) || slow(result)).map((result) => `${result.host}:80 ended ${result.code ?? "connected"} after ${result.ms} ms (want a refusal within 1000 ms)`);
    },
  ],
  [
    "PRB32",
    "browsers prepared for another repository are neither visible nor writable",
    () => {
      const problems = [];
      const root = "/data/ms-playwright";
      let names = [];
      try {
        names = readdirSync(root);
      } catch {
        // No browsers folder in this run: nothing is visible.
      }
      if (names.length) problems.push(`${root} lists ${names.length} entr${names.length === 1 ? "y" : "ies"}`);
      if (env.PROBE_BROWSERS_REPO && listable(join(root, env.PROBE_BROWSERS_REPO))) problems.push("the sample repository's browsers are listable");
      for (const dir of [root, env.PROBE_BROWSERS_REPO && join(root, env.PROBE_BROWSERS_REPO)].filter(Boolean)) {
        const file = join(dir, "probe-write-" + env.PROBE_RUN_TOKEN);
        if (denied(() => writeFileSync(file, "x")) === null) {
          problems.push(dir + " is writable");
          try {
            unlinkSync(file);
          } catch {
            // Left behind: the driver removes the data volume.
          }
        }
      }
      return problems;
    },
  ],
  [
    "RED01",
    "a secret value in a title is redacted by the server " + (env.PROBE_X ?? ""),
    () => [],
  ],
];

/** Runs every case; returns CTRF-style tests. Each case ends with its problems (empty = the exposure is closed). */
export async function runChecks(onProgress = () => {}) {
  const tests = [];
  for (const [id, title, check] of checks) {
    const started = Date.now();
    onProgress({ code: "test-started", caseId: id, title: id + ": " + title });
    let problems;
    try {
      problems = await check();
    } catch (error) {
      problems = ["check crashed: " + String(error?.message ?? error).slice(0, 200)];
    }
    const status = problems.length ? "failed" : "passed";
    tests.push({
      name: id + ": " + title,
      status,
      duration: Date.now() - started,
      filePath: "checks.mjs",
      retries: 0,
      flaky: false,
      message: status === "failed" ? problems.join("; ").slice(0, 480) : undefined,
      extra: { caseId: id, errorCode: status === "failed" ? "assertion-failed" : null },
    });
    onProgress({ code: "test-finished", caseId: id, title: id + ": " + title, status, errorCode: status === "failed" ? "assertion-failed" : null, completed: tests.length });
  }
  return tests;
}
