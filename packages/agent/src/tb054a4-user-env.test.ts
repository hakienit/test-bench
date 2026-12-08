// TB-054a-4: a Claude provider child gets USER (from the account, never from the parent environment) on macOS and Linux,
// so the CLI finds its keychain login; nothing else is added and no ANTHROPIC_* variable ever passes. The CLIs are fakes:
// a node script that records its own environment to a file the test names.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { safeEnvironment } from "@test-bench/core";
import { type AgentRequest, type Provider, runAgent } from "./index.ts";

const win = process.platform === "win32";
const POSIX_ONLY = win ? "a Claude write agent is refused on Windows (containment-unavailable), so the fake never runs there" : false;
const account = userInfo().username;

let base: string;
let counter = 0;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb054a4-user-env-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

const provider = (over: Partial<Provider>): Provider => ({
  id: "claude-restricted",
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
  ...over,
});

// The providers of criteria 1 to 4, with the fields detectProviders gives them.
const CLAUDE = {
  "claude-sandbox": { id: "claude-sandbox", capability: "write", commands: true },
  "claude-restricted": { id: "claude-restricted", capability: "write" },
  "claude-text": { id: "claude-text", capability: "text" },
} as const;
const BROWSER = { id: "claude-restricted-browser", capability: "write", browserTool: true } as const;
const CODEX = {
  "codex-sandbox": { id: "codex-sandbox", agent: "codex", capability: "write" },
  "codex-text": { id: "codex-text", agent: "codex", capability: "text" },
} as const;

/** A fake CLI that writes its environment to its own file, then prints a Claude Code result (a Codex child ignores it). */
async function spawned(over: Partial<Provider>, parent: Record<string, string> = {}, mockPlatform?: NodeJS.Platform): Promise<Record<string, string>> {
  const dir = join(base, `run-${++counter}`);
  await mkdir(dir);
  const seen = join(dir, "seen.json");
  const fake = join(dir, "fake.mjs");
  const result = { type: "result", subtype: "success", is_error: false, result: "done", structured_output: {}, total_cost_usd: 0, permission_denials: [] };
  await writeFile(fake, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(seen)}, JSON.stringify(process.env));\nconsole.log(${JSON.stringify(JSON.stringify(result))});\n`);
  const cwd = join(dir, "wt");
  await mkdir(cwd);
  const request: AgentRequest = { provider: provider({ ...over, command: [process.execPath, fake] }), prompt: "p", signal: new AbortController().signal, cwd, mcpConfig: join(dir, "mcp.json") };
  const saved = Object.fromEntries(Object.keys(parent).map((key) => [key, process.env[key]]));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.assign(process.env, parent);
  if (mockPlatform) Object.defineProperty(process, "platform", { ...platform, value: mockPlatform });
  try {
    // A Codex fake prints no answer file, so its job may be rejected; its environment was recorded before that.
    await runAgent(request).catch((error: unknown) => {
      if (over.agent !== "codex") throw error;
    });
  } finally {
    if (mockPlatform) Object.defineProperty(process, "platform", platform);
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
  return JSON.parse(await readFile(seen, "utf8")) as Record<string, string>;
}

// macOS CoreFoundation sets this one inside the child itself at start-up; it was not passed to it.
const keys = (env: Record<string, string>) => Object.keys(env).filter((key) => key !== "__CF_USER_TEXT_ENCODING").sort();
const safeKeys = () => Object.keys(safeEnvironment(process.env));

for (const [id, over] of Object.entries(CLAUDE)) {
  test(`AC1: ${id} child has USER equal to os.userInfo().username, and nothing else is added`, { skip: POSIX_ONLY }, async () => {
    const env = await spawned(over);
    assert.equal(env.USER, account);
    assert.deepEqual(keys(env), [...safeKeys(), "TEST_BENCH_AGENT_CAPABILITY", "USER"].sort());
  });

  test(`AC2: ${id} child ignores a different USER in the parent environment`, { skip: POSIX_ONLY }, async () => {
    const other = "not-" + account + "-" + counter;
    const env = await spawned(over, { USER: other });
    assert.notEqual(other, account);
    assert.equal(env.USER, account);
  });

  test(`AC7: ${id} child gets no ANTHROPIC_* variable and no key beyond the list, whatever the parent holds`, { skip: POSIX_ONLY }, async () => {
    const parent = {
      ANTHROPIC_API_KEY: "sk-should-not-pass",
      ANTHROPIC_BASE_URL: "http://gateway.invalid",
      ANTHROPIC_AUTH_TOKEN: "token-should-not-pass",
      ANTHROPIC_MODEL: "model-should-not-pass",
      LOGNAME: "logname-should-not-pass",
    };
    const env = await spawned(over, parent);
    assert.deepEqual(Object.keys(env).filter((key) => key.startsWith("ANTHROPIC_")), []);
    assert.deepEqual(keys(env), [...safeKeys(), "TEST_BENCH_AGENT_CAPABILITY", "USER"].sort());
    assert.equal(Object.values(env).some((value) => value.endsWith("-should-not-pass") || value.startsWith("sk-should")), false);
  });
}

test("AC3: the browser provider child has the safe variables, TEST_BENCH_AGENT_CAPABILITY, DISABLE_AUTOUPDATER=1 and USER", { skip: POSIX_ONLY }, async () => {
  const env = await spawned(BROWSER, { USER: "not-" + account });
  assert.deepEqual(keys(env), [...safeKeys(), "DISABLE_AUTOUPDATER", "TEST_BENCH_AGENT_CAPABILITY", "USER"].sort());
  assert.deepEqual([env.DISABLE_AUTOUPDATER, env.USER, env.TEST_BENCH_AGENT_CAPABILITY], ["1", account, "write"]);
});

test("AC7: the browser provider child gets no ANTHROPIC_* variable and no key beyond the list", { skip: POSIX_ONLY }, async () => {
  const env = await spawned(BROWSER, { ANTHROPIC_API_KEY: "sk-should-not-pass", ANTHROPIC_BASE_URL: "http://gateway.invalid", ANTHROPIC_FOO: "x" });
  assert.deepEqual(Object.keys(env).filter((key) => key.startsWith("ANTHROPIC_")), []);
  assert.deepEqual(keys(env), [...safeKeys(), "DISABLE_AUTOUPDATER", "TEST_BENCH_AGENT_CAPABILITY", "USER"].sort());
});

for (const [id, over] of Object.entries(CODEX)) {
  test(`AC4: ${id} child has no USER, even when the parent has one`, { skip: POSIX_ONLY }, async () => {
    const env = await spawned(over, { USER: "not-" + account });
    assert.equal("USER" in env, false);
    assert.deepEqual(keys(env), [...safeKeys(), "TEST_BENCH_AGENT_CAPABILITY"].sort());
  });
}

test("AC5: safeEnvironment has no USER, with a USER in the parent environment", () => {
  assert.equal("USER" in safeEnvironment({ USER: "someone", PATH: "/bin", HOME: "/home/x", TMPDIR: "/tmp" }), false);
  const saved = process.env.USER;
  process.env.USER = "someone";
  try {
    assert.equal("USER" in safeEnvironment(process.env), false);
    assert.equal("USER" in safeEnvironment(), false);
  } finally {
    if (saved === undefined) delete process.env.USER;
    else process.env.USER = saved;
  }
});

test("AC6: on Windows a Claude provider child gets no USER, and the environment is the safe variables plus the capability", async () => {
  // A text job: a Claude write agent is refused on Windows, a text agent is not. The platform is mocked for the spawn only.
  const env = await spawned(CLAUDE["claude-text"], { USER: "someone", ANTHROPIC_API_KEY: "sk-should-not-pass" }, "win32");
  assert.equal("USER" in env, false);
  assert.deepEqual(Object.keys(env).filter((key) => key.startsWith("ANTHROPIC_")), []);
  // Windows keeps its system variables (SystemRoot and the like): a real Windows child has them, the mock child shows only what the parent had.
  const windowsKeys = (() => {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...descriptor, value: "win32" });
    try {
      return Object.keys(safeEnvironment(process.env));
    } finally {
      Object.defineProperty(process, "platform", descriptor);
    }
  })();
  assert.deepEqual(keys(env), [...windowsKeys, "TEST_BENCH_AGENT_CAPABILITY"].sort());
});
