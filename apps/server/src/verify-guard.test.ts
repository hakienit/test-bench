import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Provider } from "@test-bench/agent";
import { type Db, InputError, openDb, prepareDataDir } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";

let base: string;
let db: Db;
let agent: AgentManager;
let gate: string;
let spawns: string;
let available = true;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-verify-guard-"));
  const dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  const vault = Vault.open(db, new MemoryProvider());
  agent = new AgentManager(db, vault, new RunManager(db, vault, dataDir), dataDir);
  gate = join(base, "gate");
  spawns = join(base, "spawns.log");
  // Logs each start, then answers only once the gate file exists: the probe stays in flight until the test opens it.
  const cli = join(base, "slow-agent.mjs");
  await writeFile(
    cli,
    `import { appendFileSync, existsSync } from "node:fs";
appendFileSync(${JSON.stringify(spawns)}, "spawn\\n");
process.stdin.resume();
process.stdin.on("end", () => {
  const wait = () => (existsSync(${JSON.stringify(gate)}) ? console.log(JSON.stringify({ report: "refused" })) : setTimeout(wait, 20));
  wait();
});`,
  );
  const provider: Provider = { id: "script", label: "Script", agent: "script", capability: "text", isolation: "os", available: true, version: "1", verified: false, detail: "", command: [process.execPath, cli] };
  agent.providerSource = async () => [{ ...provider, available }];
});

after(async () => {
  db.close();
  await rm(base, { recursive: true, force: true });
});

const spawnCount = async () => (await readFile(spawns, "utf8").catch(() => "")).split("\n").filter(Boolean).length;

test("verifyProvider: a second probe while one runs is agent-busy and spawns nothing; a later one runs", async () => {
  const first = agent.verifyProvider("script");
  const second = agent.verifyProvider("script").then(() => "ran", (error: unknown) => error);
  await appendFile(gate, "open");
  const [result, refused] = await Promise.all([first, second]);
  assert.ok(refused instanceof InputError && refused.code === "agent-busy" && refused.field === "ai", String(refused));
  assert.equal(typeof result.passed, "boolean");
  assert.equal(await spawnCount(), 1, "the refused probe started no agent");
  await agent.verifyProvider("script");
  assert.equal(await spawnCount(), 2, "a probe after the first one finished runs");
});

test("verifyProvider: a probe that fails releases the guard", async () => {
  available = false;
  await assert.rejects(agent.verifyProvider("script"), (error: unknown) => error instanceof InputError && error.code === "provider-unavailable");
  available = true;
  const count = await spawnCount();
  await agent.verifyProvider("script");
  assert.equal(await spawnCount(), count + 1);
});
