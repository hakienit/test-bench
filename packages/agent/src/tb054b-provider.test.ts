// TB-054b step b-1, task T1: the browser provider `claude-restricted-browser` (ADR 0075 decision 1, ADR 0076 decision 5).
// Fail-closed provider fields, the macOS-only candidate through the platform seam, the lowest accepted probe revision, the
// browser argv and environment, the tool's config file, live stream events and reported tokens. The CLIs are fakes: node
// scripts that print Claude Code's JSON events. Fakes that run as a Claude write agent are POSIX only: Windows refuses
// every such agent (`containment-unavailable`, TB-037c).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { openDb, prepareDataDir, safeEnvironment, setMeta } from "@test-bench/core";
import { AgentError, agentArgs, type AgentRequest, chooseProvider, detectProviders, type Provider, runAgent, writeMcpConfig } from "./index.ts";

const win = process.platform === "win32";
const POSIX_ONLY = win ? "a Claude write agent is refused on Windows (containment-unavailable), so the fake never runs there" : false;
const BROWSER = "claude-restricted-browser";

let base: string;
let counter = 0;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb054b-provider-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

async function folder(name: string) {
  const path = join(base, `${name}-${++counter}`);
  await mkdir(path);
  return path;
}

async function script(name: string, body: string) {
  const path = join(await folder(name), name + ".mjs");
  await writeFile(path, body);
  return path;
}

const provider = (over: Partial<Provider> = {}): Provider => ({
  id: BROWSER,
  label: "",
  agent: "claude",
  capability: "write",
  isolation: "tool",
  available: true,
  version: "1",
  verified: true,
  detail: "",
  command: ["claude"],
  commands: false,
  browserTool: true,
  ...over,
});

/** A PATH folder with a fake `claude` CLI that prints its version, and a database for the records. */
async function fakeClis() {
  const bin = await folder("bin");
  const cli = join(bin, "fake-cli.mjs");
  await writeFile(cli, `console.log(process.argv[2] === "--version" ? "9.9.9 (fake)" : "unexpected");`);
  if (win) await writeFile(join(bin, "claude.cmd"), `@ECHO off\r\n"%dp0%\\fake-cli.mjs" %*\r\n`);
  else await writeFile(join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, { mode: 0o755 });
  return { bin, db: openDb(await prepareDataDir(join(base, `data-${++counter}`))) };
}

const stamp = new Date().toISOString();

// ------------------------------------------------------------------ the candidate and the platform seam

test("the browser candidate is listed on macOS only, with its fail-closed fields; Linux and Windows do not list it", async () => {
  const { bin, db } = await fakeClis();
  try {
    const mac = await detectProviders(db, bin, "darwin");
    const candidate = mac.find((item) => item.id === BROWSER)!;
    assert.deepEqual(
      [candidate.agent, candidate.capability, candidate.isolation, candidate.available, candidate.commands, candidate.browserTool],
      ["claude", "write", "tool", true, false, true],
    );
    assert.equal(candidate.label, "Claude Code restricted mode with the Test Bench browser");
    // After claude-restricted. Only the sandbox provider says it has a command tool; the browser candidate does not.
    assert.deepEqual(
      mac.filter((item) => item.agent === "claude").map((item) => [item.id, item.commands, item.browserTool]),
      [
        ["claude-sandbox", true, false],
        ["claude-restricted", false, false],
        [BROWSER, false, true],
        ["claude-text", false, false],
      ],
    );
    for (const platform of ["linux", "win32"] as const) {
      const providers = await detectProviders(db, bin, platform);
      assert.equal(providers.some((item) => item.id === BROWSER), false, platform);
      // Even with every listed provider verified and tool isolation allowed, a browser job finds none there.
      for (const item of providers) setMeta(db, "isolation." + item.id, JSON.stringify({ version: "9.9.9 (fake)", probe: 3, at: stamp }));
      assert.equal(chooseProvider(await detectProviders(db, bin, platform), "write", "claude", true, true), null, platform);
    }
  } finally {
    db.close();
  }
});

test("a probe record is accepted from the candidate's lowest revision up to the current one: 3 for the browser candidate, 2 for the others", async () => {
  const { bin, db } = await fakeClis();
  try {
    const verified = async (id: string, probe: unknown) => {
      setMeta(db, "isolation." + id, JSON.stringify({ version: "9.9.9 (fake)", probe, at: stamp }));
      return (await detectProviders(db, bin, "darwin")).find((item) => item.id === id)!.verified;
    };
    const browser = [];
    for (const probe of [2, 3, 4, "3"]) browser.push(await verified(BROWSER, probe));
    assert.deepEqual(browser, [false, true, false, false], "browser candidate");
    const results = [];
    for (const probe of [1, 2, 3, 4]) results.push(await verified("claude-restricted", probe));
    assert.deepEqual(results, [false, true, true, false], "claude-restricted: today's verifications are kept");
    // TB-091: claude-sandbox needs a probe above the current revision, so no recorded pass verifies it (ADR 0077).
    const sandbox = [];
    for (const probe of [1, 2, 3, 4]) sandbox.push(await verified("claude-sandbox", probe));
    assert.deepEqual(sandbox, [false, false, false, false], "claude-sandbox stays refused");
  } finally {
    db.close();
  }
});

// ------------------------------------------------------------------ selection

test("chooseProvider: a browser job only on the browser candidate, an ordinary write job never on it", () => {
  const browser = provider();
  const restricted = provider({ id: "claude-restricted", browserTool: false });
  const sandbox = provider({ id: "claude-sandbox", isolation: "os", commands: true, browserTool: false });
  assert.equal(chooseProvider([browser], "write", undefined, true), null, "an ordinary write job never lands on the candidate");
  assert.equal(chooseProvider([browser, restricted], "write", undefined, true)?.id, "claude-restricted");
  assert.equal(chooseProvider([restricted, sandbox], "write", "claude", true, true), null, "a browser job never lands on another provider");
  assert.equal(chooseProvider([sandbox, restricted, browser], "write", "claude", true, true)?.id, BROWSER);
  assert.equal(chooseProvider([browser], "write", "claude", false, true), null, "behind the tool-isolation allowance");
  assert.equal(chooseProvider([provider({ commands: true })], "write", "claude", true, true), null, "a browser provider with a command tool is never chosen");
  assert.equal(chooseProvider([provider({ verified: false })], "write", "claude", true, true), null);
  const text = provider({ id: "claude-text", capability: "text", browserTool: false });
  assert.equal(chooseProvider([text], "text")?.id, "claude-text", "text jobs are unchanged");
});

// ------------------------------------------------------------------ argv

const files = { schema: "s", answer: "a" };
const request = (over: Partial<Provider>, extra: Partial<AgentRequest> = {}): AgentRequest => ({ provider: provider(over), prompt: "p", signal: new AbortController().signal, ...extra });

test("the browser argv: stream output, restricted mode, hook events and the tool's config path; no token, no --settings, no Bash", () => {
  const args = agentArgs(request({}, { model: "haiku", budgetUsd: 0.5, mcpConfig: "/scratch/tb-agent-x/mcp.json" }), files, "write");
  assert.deepEqual(args, [
    ...["-p", "--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--no-session-persistence", "--model", "haiku", "--max-budget-usd", "0.5"],
    ...["--restricted", "--tools", "Read,Edit,Write,Glob,Grep", "--permission-mode", "acceptEdits", "--permission-prompts", "none", "--max-turns", "60"],
    ...["--include-hook-events", "--mcp-config", "/scratch/tb-agent-x/mcp.json", "--allowedTools", "mcp__testbench__browser"],
  ]);
  // A browser provider that claims a command tool still gets no Bash.
  assert.deepEqual(agentArgs(request({ commands: true }, { model: "haiku", budgetUsd: 0.5, mcpConfig: "/scratch/tb-agent-x/mcp.json" }), files, "write"), args);
  assert.throws(() => agentArgs(request({}), files, "write"), (error) => error instanceof AgentError && error.message === "browser-tool-required");
});

test("Bash and the sandbox settings only when commands is exactly true; anything else gets restricted mode", () => {
  const sandbox = { id: "claude-sandbox", isolation: "os" as const, browserTool: false };
  const withBash = agentArgs(request({ ...sandbox, commands: true }), files, "write");
  assert.equal(withBash[withBash.indexOf("--tools") + 1], "Read,Edit,Write,Glob,Grep,Bash");
  assert.ok(withBash.includes("--settings"));
  for (const commands of [undefined, false, "true" as unknown as boolean]) {
    const args = agentArgs(request({ ...sandbox, commands }), files, "write");
    assert.equal(args[args.indexOf("--tools") + 1], "Read,Edit,Write,Glob,Grep", String(commands));
    assert.ok(args.includes("--restricted") && !args.includes("--settings") && !args.includes("--mcp-config"), String(commands));
  }
});

// ------------------------------------------------------------------ the tool's config file

test("writeMcpConfig: a tb-agent- folder of its own (0700) under the scratch root, mcp.json 0600, removed by remove()", async () => {
  const root = join(await folder("scratch"), "tmp");
  const config = await writeMcpConfig(root, { url: "http://127.0.0.1:4321/mcp", token: "tok-1234" });
  assert.equal(dirname(dirname(config.file)), root);
  assert.match(basename(dirname(config.file)), /^tb-agent-/);
  assert.deepEqual(JSON.parse(await readFile(config.file, "utf8")), {
    mcpServers: { testbench: { type: "http", url: "http://127.0.0.1:4321/mcp", headers: { Authorization: "Bearer tok-1234" } } },
  });
  if (!win) {
    assert.equal((await stat(dirname(config.file))).mode & 0o777, 0o700);
    assert.equal((await stat(config.file)).mode & 0o777, 0o600);
  }
  await config.remove();
  assert.deepEqual(await readdir(root), []);
});

// ------------------------------------------------------------------ runAgent: environment, live events, tokens

/** A fake Claude Code that records its argv and environment in its working folder, then prints `lines`. */
const recorder = (lines: object[]) => `
import { writeFileSync } from "node:fs";
writeFileSync("seen.json", JSON.stringify({ argv: process.argv.slice(2), env: process.env }));
process.stdin.resume();
process.stdin.on("end", () => { for (const line of ${JSON.stringify(lines)}) console.log(JSON.stringify(line)); });`;
// macOS CoreFoundation sets this one inside the child itself at start-up; it was not passed to it.
const passed = (env: Record<string, string>) => Object.keys(env).filter((key) => key !== "__CF_USER_TEXT_ENCODING").sort();

const RESULT = { type: "result", subtype: "success", is_error: false, result: "done", total_cost_usd: 0.01, permission_denials: [] };

test("the browser provider's environment: safeEnvironment plus the capability, DISABLE_AUTOUPDATER and USER only; the token is in no argv", { skip: POSIX_ONLY }, async () => {
  const fake = await script("recorder", recorder([RESULT]));
  const token = "tok-canary-" + counter;
  const config = await writeMcpConfig(join(base, "tmp"), { url: "http://127.0.0.1:1/mcp", token });
  const saved = { key: process.env.ANTHROPIC_API_KEY, url: process.env.ANTHROPIC_BASE_URL };
  process.env.ANTHROPIC_API_KEY = "sk-should-not-pass";
  process.env.ANTHROPIC_BASE_URL = "http://gateway.invalid";
  try {
    const cwd = await folder("wt-browser");
    await runAgent({ ...request({ command: [process.execPath, fake] }, { mcpConfig: config.file }), cwd });
    const seen = JSON.parse(await readFile(join(cwd, "seen.json"), "utf8"));
    assert.deepEqual(passed(seen.env), [...Object.keys(safeEnvironment(process.env)), "DISABLE_AUTOUPDATER", "TEST_BENCH_AGENT_CAPABILITY", "USER"].sort());
    assert.deepEqual([seen.env.DISABLE_AUTOUPDATER, seen.env.USER, seen.env.TEST_BENCH_AGENT_CAPABILITY], ["1", userInfo().username, "write"]);
    assert.equal(seen.argv.join(" ").includes(token), false);
    assert.equal(seen.argv[seen.argv.indexOf("--mcp-config") + 1], config.file);

    // Other Claude providers get USER only, no DISABLE_AUTOUPDATER.
    const plain = await folder("wt-restricted");
    await runAgent({ ...request({ id: "claude-restricted", browserTool: false, command: [process.execPath, fake] }), cwd: plain });
    const other = JSON.parse(await readFile(join(plain, "seen.json"), "utf8"));
    assert.deepEqual(passed(other.env), [...Object.keys(safeEnvironment(process.env)), "TEST_BENCH_AGENT_CAPABILITY", "USER"].sort());
  } finally {
    for (const [name, value] of [["ANTHROPIC_API_KEY", saved.key], ["ANTHROPIC_BASE_URL", saved.url]] as const)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    await config.remove();
  }
});

test("a browser provider without a config file is refused before the CLI starts", { skip: POSIX_ONLY }, async () => {
  const fake = await script("recorder-unused", recorder([RESULT]));
  const cwd = await folder("wt-no-config");
  await assert.rejects(runAgent({ ...request({ command: [process.execPath, fake] }), cwd }), (error) => error instanceof AgentError && error.message === "browser-tool-required");
  assert.deepEqual(await readdir(cwd), [], "the fake never ran");
});

test("onEvent gets each JSON line whole as it arrives; a returned code stops the agent and rejects with that code", { skip: POSIX_ONLY }, async () => {
  // One line cut inside a two-byte character across two writes, a second line in the same write as its end, then a hang.
  const fake = await script(
    "streamer",
    `const line = Buffer.from(JSON.stringify({ type: "system", subtype: "init", note: "caf\\u00e9" }) + "\\n" + JSON.stringify({ type: "after" }) + "\\n");
const cut = line.indexOf(0xc3) + 1;
process.stdout.write(line.subarray(0, cut));
setTimeout(() => process.stdout.write(line.subarray(cut)), 100);
setInterval(() => {}, 1000);`,
  );
  const events: Array<Record<string, unknown>> = [];
  const started = Date.now();
  await assert.rejects(
    runAgent({
      ...request({ command: [process.execPath, fake] }, { mcpConfig: join(base, "unused.json") }),
      cwd: await folder("wt-stream"),
      timeoutMs: 20_000,
      onEvent: (event) => (events.push(event), event.subtype === "init" ? "start-check-tools" : undefined),
    }),
    (error) => error instanceof AgentError && error.message === "start-check-tools",
  );
  assert.ok(Date.now() - started < 10_000, "stopped by the code, not by the deadline");
  assert.deepEqual(events, [{ type: "system", subtype: "init", note: "café" }], "whole, decoded, and nothing after the stop");
});

test("an onEvent callback that throws stops the agent with agent-failed instead of crashing the process", { skip: POSIX_ONLY }, async () => {
  const fake = await script("thrower", `process.stdout.write(JSON.stringify({ type: "system", subtype: "init" }) + "\\n"); setInterval(() => {}, 1000);`);
  const started = Date.now();
  await assert.rejects(
    runAgent({
      ...request({ command: [process.execPath, fake] }, { mcpConfig: join(base, "unused.json") }),
      cwd: await folder("wt-thrower"),
      timeoutMs: 20_000,
      onEvent: () => {
        throw new Error("callback bug");
      },
    }),
    (error) => error instanceof AgentError && error.message === "agent-failed",
  );
  assert.ok(Date.now() - started < 10_000, "stopped by the failure, not by the deadline");
});

test("a last line without its newline still reaches onEvent, and its code decides the outcome", { skip: POSIX_ONLY }, async () => {
  const fake = await script("no-newline", `process.stdin.resume(); process.stdin.on("end", () => process.stdout.write(JSON.stringify({ type: "system", subtype: "hook_started" })));`);
  const events: Array<Record<string, unknown>> = [];
  await assert.rejects(
    runAgent({
      ...request({ command: [process.execPath, fake] }, { mcpConfig: join(base, "unused.json") }),
      cwd: await folder("wt-no-newline"),
      onEvent: (event) => (events.push(event), "start-check-hook"),
    }),
    (error) => error instanceof AgentError && error.message === "start-check-hook",
  );
  assert.deepEqual(events, [{ type: "system", subtype: "hook_started" }]);
});

test("tokens come from the result's usage (input with cache reads and writes); null without usage or for a non-Claude agent", { skip: POSIX_ONLY }, async () => {
  // The usage shape of a recorded stream (CLI 2.1.336).
  const usage = { input_tokens: 4, cache_creation_input_tokens: 10, cache_read_input_tokens: 12591, output_tokens: 166, output_tokens_details: { thinking_tokens: 0 } };
  const withUsage = await script("usage", recorder([{ ...RESULT, usage }]));
  const result = await runAgent({ ...request({ id: "claude-restricted", browserTool: false, command: [process.execPath, withUsage] }), cwd: await folder("wt-usage") });
  assert.deepEqual(result.tokens, { in: 12605, out: 166 });
  const without = await script("no-usage", recorder([RESULT]));
  assert.equal((await runAgent({ ...request({ id: "claude-restricted", browserTool: false, command: [process.execPath, without] }), cwd: await folder("wt-no-usage") })).tokens, null);
  const scripted = await runAgent({
    provider: { id: "script", agent: "script", capability: "write", command: [process.execPath, withUsage] },
    prompt: "p",
    cwd: await folder("wt-script"),
    signal: new AbortController().signal,
  });
  assert.equal(scripted.tokens, null);
});
