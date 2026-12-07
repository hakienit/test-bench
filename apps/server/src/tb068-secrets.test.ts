// TB-068 step 2: TS-SEC-01 (a canary secret after runs that leak it), TS-RES-10 (every report kind and layout) and
// TS-SEC-02 (loopback-only bind, a run's child process sees no credential-like variable) against one real `main.ts`
// process on a throwaway data directory, started with --insecure-memory-key. The suites are a temporary Playwright
// project (no browser needed) and the sample project's own vitest unit suite with SAMPLE_LEAK=1.
// Alone: 12 s on a quiet laptop (four runs, the server start and stop); no test timeout is set, the runs wait with `until`.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";
import { REPORT_FORMATS, REPORT_STYLES, type ReportKind } from "@test-bench/reports";
import { HOST } from "./server.ts";

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));
const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), "../../../examples/sample-project");
const TOKEN = "tb068-token-0123456789abcdef";
const CANARY = "canary-8d41c7e2-not-a-real-secret";
const CASE_LINE = "API_TOKEN=planted-case-line-7e21";
// Credential-like names and fake values planted in the environment of the server's own parent process.
const PLANTED: Record<string, string> = {
  MY_API_TOKEN: "planted-env-value-1f3a",
  DEPLOY_PASSWORD: "planted-env-value-77c2",
  SERVICE_ACCOUNT_KEY: "planted-env-value-b9d0",
  SSH_PASSPHRASE: "planted-env-value-04e8",
};
// Forms a leaked value can take on a surface: plain, URL-encoded, base64 and base64url.
// A Basic header holds base64("user:" + secret): the value starts at one of three byte offsets, so the middle of each alignment is a form too.
const BASIC_FORMS = [0, 1, 2].map((offset) => Buffer.from("x".repeat(offset) + CANARY).toString("base64").slice(4, -4));
const FORMS = [CANARY, encodeURIComponent(CANARY), Buffer.from(CANARY).toString("base64"), Buffer.from(CANARY).toString("base64url"), ...BASIC_FORMS];

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

let base = "";
let port = 0;
let server: ChildProcess | null = null;
let output = "";
let stopped: Promise<number | null> | null = null;
let ids: { project: string; unit: string; leak: string; env: string; case: string; cycle: string } | null = null;
let runs: { unit: string; leak: string; rerun: string; env: string; basic: string } | null = null;

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address() as { port: number };
      probe.close(() => done(free));
    }),
  );
}

/** One HTTP call as the signed-in person; `agent: false` as idle keep-alive sockets close after 5 s. */
function call(method: string, path: string, json?: unknown): Promise<Reply> {
  const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    Cookie: "test_bench_session=" + TOKEN,
    ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
  };
  return new Promise((done, fail) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => done({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", fail);
    req.end(body);
  });
}
const parse = (reply: Reply): Json => JSON.parse(reply.body.toString("utf8"));
async function ok(method: string, path: string, json?: unknown, status = 200): Promise<Json> {
  const reply = await call(method, path, json);
  assert.equal(reply.status, status, `${method} ${path}: ${reply.body.toString("utf8").slice(0, 300)}`);
  return reply.headers["content-type"]?.toString().includes("json") ? parse(reply) : reply.body;
}

async function until(what: string, read: () => Promise<boolean>, ms = 120_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await read())) {
    if (Date.now() > end) assert.fail("timed out waiting for " + what);
    await new Promise((done) => setTimeout(done, 100));
  }
}

/** Every file of a zip (DOCX, XLSX) through the central directory, as text. */
function unzipAll(zip: Buffer): string[] {
  const out: string[] = [];
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) return out;
  let at = zip.readUInt32LE(end + 16);
  for (let i = zip.readUInt16LE(end + 10); i > 0; i--) {
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const skip = nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + size);
    out.push((method === 8 ? inflateRawSync(data) : data).toString("utf8"));
    at += 46 + skip;
  }
  return out;
}

/** What a reader of the bytes sees: the text itself, and the files inside a zip container. */
const readable = (bytes: Buffer): string[] => [bytes.toString("utf8"), bytes.toString("latin1"), ...(bytes.subarray(0, 2).toString() === "PK" ? unzipAll(bytes) : [])];

function assertNoCanary(label: string, bytes: Buffer) {
  for (const text of readable(bytes)) for (const form of FORMS) assert.ok(!text.includes(form), `${label} holds the canary as ${form === CANARY ? "plain text" : form}`);
}

async function startServer(env: NodeJS.ProcessEnv) {
  // Another test file may take the free port first; then this server exits and the next try uses a new port.
  for (let attempt = 1; ; attempt++) {
    port = await freePort();
    output = "";
    const child = spawn(process.execPath, [MAIN, "--port", String(port), "--data-dir", join(base, "data"), "--insecure-memory-key", "--insecure-token", TOKEN], {
      env,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    child.stdout!.on("data", (chunk: Buffer) => (output += chunk));
    child.stderr!.on("data", (chunk: Buffer) => (output += chunk));
    const exit = new Promise<number | null>((done) => child.once("exit", done));
    const ready = await Promise.race([new Promise<boolean>((done) => child.on("message", (m: { type?: string }) => m?.type === "ready" && done(true))), exit.then(() => false)]);
    if (ready) {
      server = child;
      stopped = exit;
      return;
    }
    if (attempt === 3) assert.fail("the server ended three times before it was ready: " + output);
  }
}

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-068-secrets-"));
  const repo = join(base, "leak-repo");
  await mkdir(join(repo, "e2e"), { recursive: true });
  // The tool is the sample project's own Playwright; the folder only links to it.
  await symlink(join(SAMPLE, "node_modules"), join(repo, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  await writeFile(join(repo, "playwright.config.mjs"), 'import { defineConfig } from "@playwright/test";\nexport default defineConfig({ testDir: "e2e" });\n');
  await writeFile(
    join(repo, "e2e", "leak.spec.mjs"),
    `import { test } from "@playwright/test";
test("LEAK01 prints the secret and fails with it in the message", () => {
  const value = process.env.SAMPLE_TOKEN;
  console.log("stdout " + value);
  console.error("stderr " + value + " url " + encodeURIComponent(value) + " b64 " + Buffer.from(value).toString("base64"));
  throw new Error("expected the token to be rejected, got " + value);
});
`,
  );
  await writeFile(
    join(repo, "e2e", "envprint.spec.mjs"),
    `import { test } from "@playwright/test";
test("ENVP01 prints its environment", () => {
  console.log("ENV_JSON=" + JSON.stringify(process.env));
});
`,
  );
  // A request with the secret in an Authorization: Basic header, so the real Playwright trace holds it base64 encoded with a user name.
  await writeFile(
    join(repo, "e2e", "basic.spec.mjs"),
    `import { createServer } from "node:http";
import { test } from "@playwright/test";
test("BASIC01 sends the secret in a Basic header and fails", async ({ request }) => {
  const server = createServer((_, response) => response.end("ok"));
  await new Promise((listening) => server.listen(0, "127.0.0.1", listening));
  try {
    const header = "Basic " + Buffer.from("user:" + process.env.SAMPLE_TOKEN).toString("base64");
    await request.get("http://127.0.0.1:" + server.address().port + "/", { headers: { Authorization: header } });
    throw new Error("rejected with " + header);
  } finally {
    server.close();
  }
});
`,
  );
  await startServer({ ...process.env, ...PLANTED });

  const project = (await ok("POST", "/projects", { name: "Canary" }, 201)).id;
  await ok("PUT", `/projects/${project}/secrets`, { name: "SAMPLE_TOKEN", value: CANARY });
  await ok("PUT", `/projects/${project}/secrets`, { name: "SAMPLE_KEY_FILE", kind: "file", value: '{"ok":true}' });
  const sample = (await ok("POST", `/projects/${project}/repositories`, { name: "sample", location: SAMPLE }, 201)).id;
  const leakRepo = (await ok("POST", `/projects/${project}/repositories`, { name: "leak", location: repo }, 201)).id;
  const unit = (await ok("POST", `/projects/${project}/suites`, { name: "Unit", kind: "vitest", repositoryId: sample, env: { SAMPLE_LEAK: "1" }, secretNames: ["SAMPLE_TOKEN", "SAMPLE_KEY_FILE"] }, 201)).id;
  const leak = (await ok("POST", `/projects/${project}/suites`, { name: "Leak", kind: "playwright", repositoryId: leakRepo, targets: [{ id: "all", label: "All", args: ["leak\\.spec"] }], secretNames: ["SAMPLE_TOKEN"] }, 201)).id;
  const basic = (await ok("POST", `/projects/${project}/suites`, { name: "Basic", kind: "playwright", repositoryId: leakRepo, targets: [{ id: "all", label: "All", args: ["basic\\.spec"] }], secretNames: ["SAMPLE_TOKEN"] }, 201)).id;
  const env = (await ok("POST", `/projects/${project}/suites`, { name: "Env", kind: "playwright", repositoryId: leakRepo, targets: [{ id: "all", label: "All", args: ["envprint\\.spec"] }], secretNames: ["SAMPLE_TOKEN"] }, 201)).id;
  const item = await ok("POST", `/projects/${project}/cases`, { key: "CRED-01", title: "Sign in with a stored token", testData: [CASE_LINE], steps: [{ action: "Open", expected: "Open" }] }, 201);
  const cycle = (await ok("POST", `/projects/${project}/cycles`, { name: "Canary cycle", tester: "Test Person", caseIds: [item.id] }, 201)).id;
  await ok("POST", `/cycles/${cycle}/results`, { results: [{ caseId: item.id, status: "failed", note: "failed with the token" }] });
  ids = { project, unit, leak, env, case: item.id, cycle };

  const finished = async (run: string) => {
    await until("run " + run + " to end", async () => !["queued", "running"].includes((await ok("GET", `/runs/${run}`)).status));
    return run;
  };
  const start = async (suite: string) => finished((await ok("POST", `/suites/${suite}/runs`, {}, 201)).id);
  const unitRun = await start(unit);
  const leakRun = await start(leak);
  const rerun = await finished((await ok("POST", `/runs/${leakRun}/rerun-failed`, {}, 201)).id);
  const envRun = await start(env);
  const basicRun = await start(basic);
  runs = { unit: unitRun, leak: leakRun, rerun, env: envRun, basic: basicRun };
});

after(async () => {
  const child = server;
  if (child && child.exitCode === null) {
    child.kill("SIGKILL");
    await stopped;
  }
  await rm(base, { recursive: true, force: true });
});

test("TS-SEC-01 step 1: the leaking runs happened (two failed runs with the mask in their messages, a rerun of the failed case)", async () => {
  assert.ok(ids && runs);
  for (const id of [runs.unit, runs.leak, runs.rerun, runs.basic]) {
    const run = await ok("GET", `/runs/${id}`);
    assert.equal(run.status, "failed", id);
    const failed = (await ok("GET", `/runs/${id}/results?status=failed`)).items;
    assert.ok(failed.length >= 1, id + " has a failed case");
    // The control: the value was in the message and has been replaced, not never printed.
    assert.match(JSON.stringify(failed), /\[(secret|redacted)\]/, id + ": the failing message carries a mask where the value was");
  }
  assert.equal((await ok("GET", `/runs/${runs.rerun}`)).rerunOf, runs.leak);
  assert.equal((await ok("GET", `/runs/${runs.unit}/results?status=failed`)).items[0].caseId, "ENV02");
});

/** Every project-scoped read of the API; the label names it in a failure. */
function surfaces(): Array<[string, string]> {
  assert.ok(ids && runs);
  const { project } = ids;
  const list: Array<[string, string]> = [
    ["projects", "/projects"],
    ["project", `/projects/${project}`],
    ["overview", "/overview"],
    ["summary", `/projects/${project}/summary`],
    ["dashboard", `/projects/${project}/dashboard`],
    ["environments", `/projects/${project}/environments`],
    ["repositories", `/projects/${project}/repositories`],
    ["secrets", `/projects/${project}/secrets`],
    ["suites", `/projects/${project}/suites`],
    ["cases", `/projects/${project}/cases`],
    ["case", `/cases/${ids.case}`],
    ["case versions", `/cases/${ids.case}/versions`],
    ["cycles", `/projects/${project}/cycles`],
    ["cycle", `/cycles/${ids.cycle}`],
    ["traceability", `/projects/${project}/traceability`],
    ["defects", `/projects/${project}/defects`],
    ["quarantine", `/projects/${project}/quarantine`],
    ["tracker", `/projects/${project}/tracker`],
    ["jobs", `/projects/${project}/jobs`],
    ["runs", "/runs?limit=200"],
    ["runs of the project", `/runs?projectId=${project}`],
    ["queue", "/queue"],
    ["audit log", "/audit?limit=500"],
    ["project export", `/projects/${project}/export`],
    ["search plain", `/projects/${project}/search?q=${encodeURIComponent(CANARY)}`],
    ["search part", `/projects/${project}/search?q=canary`],
    ["search token", `/projects/${project}/search?q=token`],
  ];
  for (const run of Object.values(runs)) {
    list.push(
      [`run ${run}`, `/runs/${run}`],
      [`results ${run}`, `/runs/${run}/results?limit=200`],
      [`events ${run}`, `/runs/${run}/events`],
      [`artifacts ${run}`, `/runs/${run}/artifacts`],
      [`compare ${run}`, `/runs/${run}/compare`],
      [`gate ${run}`, `/runs/${run}/gate`],
    );
  }
  return list;
}

test("TS-SEC-01 step 2: no API read of the project and its runs holds the canary", async () => {
  assert.ok(ids && runs);
  let reads = 0;
  for (const [label, path] of surfaces()) {
    const reply = await call("GET", path);
    // A refusal or an error page would pass a search for the canary for the wrong reason.
    assert.equal(reply.status, 200, `${label} answers 200: ${reply.body.toString("utf8").slice(0, 200)}`);
    assertNoCanary(label, reply.body);
    reads++;
  }
  assert.ok(reads > 40);
  // The marker proves the searched surfaces hold what the run printed: the run's own record names its failed case.
  assert.match((await call("GET", `/runs/${runs.leak}/results`)).body.toString("utf8"), /LEAK01/);
});

/** The downloads of every artifact of the three leaking runs: [run, name, bytes]. */
async function downloads(): Promise<Array<[string, string, Buffer]>> {
  assert.ok(runs);
  const out: Array<[string, string, Buffer]> = [];
  for (const run of [runs.unit, runs.leak, runs.rerun, runs.basic]) {
    for (const artifact of (await ok("GET", `/runs/${run}/artifacts`)).items) {
      const file = await call("GET", `/artifacts/${artifact.id}`);
      assert.equal(file.status, 200, "download " + artifact.name);
      out.push([run, artifact.name as string, file.body]);
    }
  }
  return out;
}

test("TS-SEC-01 step 2: the stored logs of the runs are clean, with the printed value replaced in every form", async () => {
  const files = await downloads();
  const logs = files.filter(([, name]) => /\.(log|txt)$/i.test(name) && /stdout|stderr|log/i.test(name));
  assert.ok(logs.length >= 2, "the runs kept log artifacts, got " + files.map(([, name]) => name).join(","));
  let text = "";
  for (const [run, name, bytes] of logs) {
    assertNoCanary(`log ${name} of ${run}`, bytes);
    text += bytes.toString("utf8");
  }
  assert.match(text, /stdout \[secret\]/, "the printed line is in the stored log with the value replaced");
  assert.match(text, /stderr \[secret\] url \[secret\] b64 \[secret\]/, "and so are its URL-encoded and base64 forms");
});

// Playwright's own failure files (trace.zip, error-context.md) hold the failing message and the requests: they are stored redacted (TB-069).
test("TS-SEC-01 step 2: no artifact download holds the canary, trace.zip included, and a Basic header's password is masked in a real trace", async () => {
  const leaked = [];
  const traces: string[] = [];
  for (const [run, name, bytes] of await downloads()) {
    if (readable(bytes).some((text) => FORMS.some((form) => text.includes(form)))) leaked.push(`${name} of ${run}`);
    if (name === "trace.zip" && run === runs!.basic) traces.push(...readable(bytes));
  }
  assert.deepEqual(leaked, [], "artifacts holding the canary");
  // The controls: the Basic run kept a trace, the request is in it with its header, and the user name part is still there.
  assert.ok(traces.length, "the Basic run kept a trace.zip");
  assert.ok(traces.some((text) => text.includes("Basic dXNl")), "the trace holds the Authorization: Basic header with its secret masked");
});

test("TS-RES-10: every report kind, format and layout (PDF aside) after the leaking runs holds no canary; the case's own credential-like line is shown as its text", async () => {
  assert.ok(ids && runs);
  const { project, cycle } = ids;
  const targets: Array<[ReportKind, string]> = [
    ...[runs.unit, runs.leak, runs.rerun].map((run): [ReportKind, string] => ["run", `/runs/${run}/report`]),
    ["cycle", `/cycles/${cycle}/report`],
    ["cases", `/projects/${project}/cases/export`],
    ["summary", `/projects/${project}/reports/summary`],
    ["gate", `/projects/${project}/reports/gate`],
  ];
  const seen = new Map<string, string>();
  let built = 0;
  let expected = 0;
  for (const [kind, path] of targets) {
    // PDF prints the same HTML in a browser; its bytes are compressed, so the HTML below is what is searched.
    for (const format of REPORT_FORMATS[kind].filter((item) => item !== "pdf")) {
      for (const style of REPORT_STYLES) {
        expected++;
        const reply = await call("GET", `${path}?format=${format}&style=${style}&release=${encodeURIComponent("1.0")}&author=${encodeURIComponent("Test Person")}`);
        assert.equal(reply.status, 200, `${kind} ${format} ${style}: ${reply.body.toString("utf8").slice(0, 200)}`);
        assert.ok(reply.body.length > 20, `${kind} ${format} ${style} is not empty`);
        assertNoCanary(`${kind} report as ${format}/${style}`, reply.body);
        seen.set(`${kind}/${format}/${style}`, readable(reply.body).join("\n"));
        built++;
      }
    }
  }
  // 3 run reports x 4 formats, 1 cycle x 3, cases x 5, summary x 1, gate x 2, each in 3 layouts.
  assert.equal(built, (3 * 4 + 3 + 5 + 1 + 2) * 3);
  assert.equal(built, expected);
  // TB-055c: the cases export as a workbook with a cycle's results (local mode, this server), outside the count above.
  const workbook = await call("GET", `/projects/${project}/cases/export?format=xlsx&layout=workbook&cycleId=${cycle}`);
  assert.equal(workbook.status, 200, `cases workbook: ${workbook.body.toString("utf8").slice(0, 200)}`);
  assertNoCanary("cases export as a workbook with results", workbook.body);
  const sheet = readable(workbook.body).join("\n");
  assert.ok(sheet.includes(CASE_LINE) && sheet.includes("failed with the token"), "the workbook shows the case's own line and the cycle's note");
  // Controls: the reports hold what the run and the case hold, so an empty report does not pass for clean.
  assert.match(seen.get(`run/html/analysis`)!, /LEAK01|ENV02/);
  assert.match([...seen.entries()].filter(([key]) => key.startsWith("run/html/")).map(([, text]) => text).join("\n"), /\[(secret|redacted)\]/, "a failing message in a report shows a mask where the value was");
  for (const format of ["json", "csv", "xlsx"]) assert.ok(seen.get(`cases/${format}/formal`)!.includes(CASE_LINE), `the case export as ${format} shows the case's own line`);
  for (const format of ["html", "docx"]) assert.ok(seen.get(`cases/${format}/formal`)!.includes("CRED-01"), `the Test specification as ${format} lists the case`);
  assert.ok(seen.get("summary/html/executive")!.includes("Canary"), "the summary names the project");
});

test("TS-SEC-02 step 1: the server listens on 127.0.0.1 only; this computer's own network address and ::1 refuse the connection", async (t) => {
  assert.equal(HOST, "127.0.0.1");
  const reach = (host: string) =>
    new Promise<string>((done) => {
      const socket = connect({ host, port, timeout: 5000 });
      socket.once("connect", () => (socket.destroy(), done("connected")));
      socket.once("timeout", () => (socket.destroy(), done("timeout")));
      socket.once("error", (error: NodeJS.ErrnoException) => done(error.code ?? "error"));
    });
  assert.equal(await reach("127.0.0.1"), "connected", "the control: the loopback address answers");
  assert.notEqual(await reach("::1"), "connected", "the IPv6 loopback address is not served");
  const lan = Object.values(networkInterfaces()).flatMap((list) => list ?? []).filter((item) => item.family === "IPv4" && !item.internal);
  if (!lan.length) return t.skip("this computer has no network address besides loopback");
  for (const { address } of lan) assert.notEqual(await reach(address), "connected", `${address}:${port} must not answer`);
});

test("TS-SEC-02 step 2: a run's child sees its own secret and the safe set, and no credential-like variable of the server's parent", async () => {
  assert.ok(runs);
  const logs: string[] = [];
  for (const artifact of (await ok("GET", `/runs/${runs.env}/artifacts`)).items) {
    if (/stdout/i.test(artifact.name)) logs.push((await call("GET", `/artifacts/${artifact.id}`)).body.toString("utf8"));
  }
  const line = logs.join("\n").split("\n").find((item) => item.startsWith("ENV_JSON="));
  assert.ok(line, "the env run printed its environment; logs: " + logs.join("\n").slice(0, 500));
  const env = JSON.parse(line.slice("ENV_JSON=".length)) as Record<string, string>;
  const names = Object.keys(env).map((name) => name.toUpperCase());
  // Controls: the declared secret and a path variable reached the child.
  assert.ok(names.includes("SAMPLE_TOKEN"), "the suite's own secret is in its environment: " + names.join(","));
  assert.ok(names.includes("PATH"));
  assert.notEqual(env.SAMPLE_TOKEN, CANARY, "the printed value is redacted in the stored log");
  for (const [name, value] of Object.entries(PLANTED)) {
    assert.ok(!names.includes(name), name + " reached the child");
    assert.ok(!logs.join("\n").includes(value), name + "'s value reached the child");
  }
  const credentialLike = names.filter((name) => /TOKEN|SECRET|PASSWORD|PASSPHRASE|CREDENTIAL|API_?KEY|PRIVATE|AUTH/.test(name) && name !== "SAMPLE_TOKEN");
  assert.deepEqual(credentialLike, [], "credential-like names in the child's environment");
});

test("TS-SEC-01 step 4: the terminal output of `start` has no value", () => {
  assert.match(output, /^Test Bench 0\.1\.0\nData: .+\nOpen: http:\/\/127\.0\.0\.1:\d+\/\?token=/);
  assert.ok(!output.includes(CANARY), "the terminal output holds the canary");
  for (const value of Object.values(PLANTED)) assert.ok(!output.includes(value), "the terminal output holds a planted environment value");
});

/** The files of the data directory (as paths under it) whose bytes show the canary in any form. */
async function dataFilesWithCanary(): Promise<{ files: number; names: string[]; leaked: string[] }> {
  const root = join(base, "data");
  const out = { files: 0, names: [] as string[], leaked: [] as string[] };
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) {
        out.files++;
        out.names.push(entry.name);
        if (readable(await readFile(path)).some((text) => FORMS.some((form) => text.includes(form)))) out.leaked.push(path.slice(root.length + 1).replaceAll("\\", "/"));
      }
    }
  };
  await walk(root);
  return out;
}

// Runs after the sweep and the server stop (declared last on purpose: node runs a file's tests in order).
test("TS-SEC-01 step 3: after a clean stop (exit 0) no file under the data directory holds the canary in clear text", async () => {
  const child = server;
  assert.ok(child && stopped);
  child.send({ type: "shutdown" });
  assert.equal(await stopped, 0, "an IPC shutdown ends the server cleanly: " + output);
  const found = await dataFilesWithCanary();
  assert.ok(found.names.includes("bench.db"), "the database was searched: " + found.names.join(","));
  assert.ok((await stat(join(base, "data", "bench.db"))).size > 100_000);
  assert.ok(found.files >= 5, "logs, evidence and the database were searched, got " + found.files);
  assert.deepEqual(found.leaked, [], "files holding the canary");
  assert.ok(!output.includes(CANARY), "the output after the stop holds the canary");
});
