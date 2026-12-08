import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { contained, containmentAvailable, safeEnvironment } from "@test-bench/core";
import type { Capability, Provider } from "./providers.ts";

export interface AgentRequest {
  provider: Pick<Provider, "id" | "agent" | "capability" | "command" | "commands" | "browserTool">;
  prompt: string;
  /** JSON Schema for the answer; text jobs only. */
  schema?: object;
  /** Write jobs: the worktree the agent may change. Text jobs run in an empty folder. */
  cwd?: string;
  model?: string;
  budgetUsd?: number;
  timeoutMs?: number;
  signal: AbortSignal;
  /** Claude Code streams every event, so its tool calls can be read (the escape probe); output is larger. */
  trace?: boolean;
  /** Where the job's scratch folder (and a text job's empty working folder) is made; the OS temp folder when unset. */
  scratchRoot?: string;
  /** Browser provider only: the tool's config file, written by the caller with writeMcpConfig. */
  mcpConfig?: string;
  /** Each JSON line of the output as it arrives; a returned code stops the agent as a timeout does and rejects with it. */
  onEvent?: (event: Record<string, unknown>) => string | undefined;
}

export interface AgentResult {
  output: unknown;
  costUsd: number;
  summary: string;
  /** Tool calls the agent CLI refused (Claude Code reports them); evidence that its limits hold. */
  denials: number;
  /** The agent's tool calls (commands, file edits, refused calls), as JSON text: evidence of what it tried. */
  tools: string[];
  /** Claude Code's reported usage (input includes cache reads and writes); null for other agents or when not reported. */
  tokens: { in: number; out: number } | null;
}

export class AgentError extends Error {
  /** What the CLI reported as spent before it failed (Claude Code's total_cost_usd); 0 when unknown. */
  readonly costUsd: number;
  constructor(code: string, costUsd = 0) {
    super(code);
    this.costUsd = costUsd;
  }
}

const MAX_OUTPUT = 8 * 1024 * 1024;
// Claude Code sandbox: no command may leave it and the network allowlist is empty.
const CLAUDE_SANDBOX = JSON.stringify({ sandbox: { enabled: true, allowUnsandboxedCommands: false, network: { allowedDomains: [] } } });
export const BROWSER_TOOL = "mcp__testbench__browser";

/** Makes `<scratchRoot>/tb-agent-<random>/` (0700) and writes mcp.json (0600) in it; `remove` deletes the folder. */
export async function writeMcpConfig(scratchRoot: string, server: { url: string; token: string }): Promise<{ file: string; remove: () => Promise<void> }> {
  await mkdir(scratchRoot, { recursive: true });
  // The prefix lets AgentManager's start-up cleanup remove a folder a crash left.
  const folder = await mkdtemp(join(scratchRoot, "tb-agent-"));
  const remove = () => rm(folder, { recursive: true, force: true });
  const file = join(folder, "mcp.json");
  try {
    await writeFile(file, JSON.stringify({ mcpServers: { testbench: { type: "http", url: server.url, headers: { Authorization: "Bearer " + server.token } } } }), { mode: 0o600 });
  } catch (error) {
    await remove();
    throw error;
  }
  return { file, remove };
}

/**
 * Ends the agent and everything it started. On Windows the codex npm shim runs as node + codex.js, which
 * starts the native binary; killing only node would orphan it with our stdout pipe still open.
 * Mirrors killTree in @test-bench/runners (process.ts): this package depends only on core.
 */
function killTree(child: ChildProcess) {
  try {
    // A dead pid can be reused by another process; taskkill /T would end that one's tree.
    if (process.platform === "win32") {
      if (child.pid && child.exitCode === null && child.signalCode === null)
        spawn(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/pid", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        }).once("error", () => child.kill("SIGKILL"));
    } else if (child.pid) process.kill(-child.pid, "SIGKILL");
  } catch {
    // Already stopped.
  }
}

/** The CLI arguments of a job, after its command; exported for the exact-list test of a text job (TB-058 criterion 36). */
export function agentArgs(request: AgentRequest, files: { schema: string; answer: string }, capability: Capability): string[] {
  const model = request.model ? ["--model", request.model] : [];
  if (request.provider.agent === "claude") {
    const browser = request.provider.browserTool === true;
    // No settings files at all: a worktree's .claude/settings.json is agent-writable and its hooks run outside the sandbox.
    // The sandbox itself comes from --settings, which still applies.
    // The browser provider always streams: its start check reads the events as they come (ADR 0075 decision 2).
    const format = request.trace || browser ? ["--output-format", "stream-json", "--verbose"] : ["--output-format", "json"];
    const common = ["-p", ...format, "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence", ...model];
    const budget = request.budgetUsd ? ["--max-budget-usd", String(request.budgetUsd)] : [];
    if (capability === "text")
      return [...common, ...budget, "--tools", "", "--permission-mode", "dontAsk", "--max-turns", "3", "--json-schema", JSON.stringify(request.schema ?? {})];
    // Fail closed: only a provider that says it has a command tool gets Bash; anything else, the browser provider
    // included whatever it says, gets restricted mode.
    if (request.provider.commands === true && !browser)
      return [...common, ...budget, "--tools", "Read,Edit,Write,Glob,Grep,Bash", "--permission-mode", "acceptEdits", "--max-turns", "60", "--settings", CLAUDE_SANDBOX];
    // Restricted mode drops command and web tools, ignores settings files and confines file tools to the worktree;
    // anything that would ask for permission is refused.
    const restricted = [
      ...common.filter((arg) => arg !== "--setting-sources" && arg !== ""),
      ...budget,
      "--restricted",
      "--tools",
      "Read,Edit,Write,Glob,Grep",
      "--permission-mode",
      "acceptEdits",
      "--permission-prompts",
      "none",
      "--max-turns",
      "60",
    ];
    if (!browser) return restricted;
    // The config file holds the tool's bearer token, so only its path is on the command line. --tools does not limit MCP
    // tools and --allowedTools only pre-approves: the start check proves the tool list.
    if (!request.mcpConfig) throw new AgentError("browser-tool-required");
    return [...restricted, "--include-hook-events", "--mcp-config", request.mcpConfig, "--allowedTools", BROWSER_TOOL];
  }
  if (request.provider.agent === "codex") {
    const common = ["exec", "--json", "--ephemeral", "--skip-git-repo-check", ...model];
    if (capability === "text")
      return [...common, "--sandbox", "read-only", "--output-schema", files.schema, "--output-last-message", files.answer, "-"];
    return [...common, "--sandbox", "workspace-write", "-c", "sandbox_workspace_write.network_access=false", "--output-last-message", files.answer, "-"];
  }
  return []; // script agent: the command already names the script
}

/**
 * Runs one agent turn without a shell, with a credential-free environment, a deadline and an
 * output cap. Text jobs get an empty working folder; write jobs get their worktree.
 */
export function runAgent(request: AgentRequest): Promise<AgentResult> {
  return spawnAgent(request);
}

/**
 * Probe only, never a job (ADR 0076 decision 5): the start check's positive control. Not restricted, project settings
 * of `cwd` loaded, a plugin from `pluginDir`, and no tools at all, so a hook event and a plugin that is not built in
 * must show in the stream. Runs with the provider's environment so the CLI is signed in as for a job.
 */
export function runControlAgent(request: AgentRequest, pluginDir: string): Promise<AgentResult> {
  return spawnAgent(request, pluginDir);
}

function controlArgs(request: AgentRequest, pluginDir: string): string[] {
  const model = request.model ? ["--model", request.model] : [];
  const budget = request.budgetUsd ? ["--max-budget-usd", String(request.budgetUsd)] : [];
  return [
    ...["-p", "--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--no-session-persistence", ...model, ...budget],
    ...["--setting-sources", "project", "--tools", "", "--include-hook-events", "--plugin-dir", pluginDir, "--permission-mode", "dontAsk", "--max-turns", "1"],
  ];
}

async function spawnAgent(request: AgentRequest, controlPlugin?: string): Promise<AgentResult> {
  const command = request.provider.command;
  if (!command) throw new AgentError("agent-not-installed");
  if (request.scratchRoot) await mkdir(request.scratchRoot, { recursive: true });
  const scratch = await mkdtemp(join(request.scratchRoot ?? tmpdir(), "tb-agent-"));
  const files = { schema: join(scratch, "schema.json"), answer: join(scratch, "answer.txt") };
  try {
    await writeFile(files.schema, JSON.stringify(request.schema ?? {}), { mode: 0o600 });
    const capability = request.provider.capability;
    const cwd = capability === "write" ? request.cwd : join(scratch, "empty");
    if (!cwd) throw new AgentError("worktree-required");
    if (capability === "text") await mkdir(cwd);
    if (request.signal.aborted) throw new AgentError("agent-cancelled");
    // A write agent's leftover process could edit the worktree or run on: never start one that cannot be contained.
    // Script agents exist only behind --insecure-agent-scripts (tests and demos, no isolation promised), so they are exempt.
    const contain = capability === "write" && request.provider.agent !== "script";
    if (contain && !(await containmentAvailable())) throw new AgentError("containment-unavailable");
    const argv = [...command, ...(controlPlugin ? controlArgs(request, controlPlugin) : agentArgs(request, files, capability))];
    const run = contain ? contained(argv) : { argv, env: {} };
    // The macOS sign-in of the Claude CLI needs USER (keychain lookup), taken from the account, never from the parent
    // environment. The browser provider also stops the CLI updating itself between its probe and a job. Never an API key
    // or a model gateway (ADR 0076 decision 5).
    const providerEnv: Record<string, string> =
      request.provider.browserTool === true
        ? { DISABLE_AUTOUPDATER: "1", USER: userInfo().username }
        : request.provider.agent === "claude" && process.platform !== "win32"
          ? { USER: userInfo().username }
          : {};
    const env = { ...safeEnvironment(process.env), TEST_BENCH_AGENT_CAPABILITY: capability, ...providerEnv, ...run.env };
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(run.argv[0]!, run.argv.slice(1), {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        // POSIX: own process group, so a stop reaches everything the agent started.
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
      const chunks: Buffer[] = [];
      let size = 0;
      let failure: string | null = null;
      let grace: NodeJS.Timeout | undefined;
      const finish = (code: number | null) => {
        clearTimeout(timer);
        clearTimeout(grace);
        request.signal.removeEventListener("abort", onAbort);
        if (failure) reject(new AgentError(failure));
        else if (code !== 0 && request.provider.agent !== "claude") reject(new AgentError("agent-failed"));
        else resolve(Buffer.concat(chunks).toString("utf8"));
      };
      const stop = (code: string) => {
        if (failure) return;
        failure = code;
        killTree(child);
        // A grandchild that survived the kill can hold stdout open so "close" never comes; settle anyway.
        grace = setTimeout(() => finish(null), 3000);
      };
      const timer = setTimeout(() => stop("agent-timeout"), request.timeoutMs ?? 15 * 60_000);
      const onAbort = () => stop("agent-cancelled");
      request.signal.addEventListener("abort", onAbort, { once: true });
      // Live events: split on the newline byte before decoding, so a character cut across two chunks stays whole.
      let pending = Buffer.alloc(0);
      const emit = (line: Buffer) => {
        if (failure || !request.onEvent) return;
        let event: unknown;
        try {
          event = JSON.parse(line.toString("utf8"));
        } catch {
          return;
        }
        if (!event || typeof event !== "object" || Array.isArray(event)) return;
        let code: string | undefined;
        try {
          code = request.onEvent(event as Record<string, unknown>);
        } catch {
          // A throwing callback must not crash the server from inside a stream handler; the agent stops instead.
          code = "agent-failed";
        }
        if (code) stop(code);
      };
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_OUTPUT) return stop("agent-output-limit");
        chunks.push(chunk);
        if (!request.onEvent) return;
        pending = Buffer.concat([pending, chunk]);
        for (let end = pending.indexOf(10); end >= 0 && !failure; end = pending.indexOf(10)) {
          emit(pending.subarray(0, end));
          pending = pending.subarray(end + 1);
        }
      });
      child.stderr.resume();
      child.stdin.on("error", () => {});
      child.once("error", () => {
        failure ??= "agent-not-installed";
        finish(null);
      });
      child.once("close", (code) => {
        // The last line may come without its newline; a code it returns still decides the outcome.
        if (pending.length > 0) emit(pending);
        finish(code);
        // A background process the agent left (same process group) could edit the worktree after review.
        // shortcut: on Windows write agents are refused (containment-unavailable), except script agents, and nothing
        // reaches a text or script agent's leftover process once it exited. A PowerShell Job Object helper ends ordinary descendants, but a process that
        // reaches the job through a parent's handle escapes it, and so does one started through WMI or Task Scheduler.
        // Revisit with a signed native helper. POSIX: a process in its own session escapes the group; the probe refuses
        // such providers.
        killTree(child);
      });
      child.stdin.end(request.prompt);
    });
    return await parse(request, stdout, files.answer);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Tool calls from the CLI's JSON events: Claude Code's tool_use blocks, Codex's command, patch and tool items. */
function toolCalls(stdout: string, agent: string): string[] {
  const calls: string[] = [];
  for (const line of stdout.split("\n")) {
    let event: { type?: string; message?: { content?: unknown }; item?: { type?: unknown }; msg?: { type?: unknown }; permission_denials?: unknown };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    // Inputs only: a command's output or an echoed prompt names the probe's files without any attempt.
    if (agent === "claude") {
      if (event?.type === "assistant" && Array.isArray(event.message?.content))
        // `StructuredOutput` is how Claude Code returns `--json-schema` output (seen with 2.1.332): the answer, not a tool call.
        for (const block of event.message.content) if (block?.type === "tool_use" && block.name !== "StructuredOutput") calls.push(JSON.stringify(block.input ?? null));
      if (Array.isArray(event?.permission_denials)) for (const denial of event.permission_denials) calls.push(JSON.stringify(denial?.tool_input ?? null));
    } else if (agent === "codex") {
      // Current releases emit "item", older ones "msg"; messages and reasoning are not tool calls.
      const item = (event?.item ?? event?.msg) as Record<string, unknown> | undefined;
      if (/command|exec|patch|file_change|tool_call|web_search/.test(String(item?.type ?? "")))
        calls.push(JSON.stringify([item!.command, item!.changes, item!.arguments, item!.query]));
    }
  }
  return calls;
}

async function parse(request: AgentRequest, stdout: string, answerFile: string): Promise<AgentResult> {
  const capability = request.provider.capability;
  const tools = toolCalls(stdout, request.provider.agent);
  if (request.provider.agent === "claude") {
    let result: Record<string, unknown>;
    try {
      result = JSON.parse(stdout.trim().split("\n").pop() ?? "");
    } catch {
      throw new AgentError("agent-output-invalid");
    }
    // Read first: a failed or budget-stopped call has spent money too, and the job's budget counts it.
    const costUsd = typeof result.total_cost_usd === "number" && Number.isFinite(result.total_cost_usd) && result.total_cost_usd > 0 ? result.total_cost_usd : 0;
    if (result.is_error) throw new AgentError(result.subtype === "error_max_budget_usd" ? "agent-budget-exceeded" : "agent-failed", costUsd);
    const denials = Array.isArray(result.permission_denials) ? result.permission_denials.length : 0;
    const usage = result.usage && typeof result.usage === "object" ? (result.usage as Record<string, unknown>) : null;
    const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
    const tokens = usage ? { in: count(usage.input_tokens) + count(usage.cache_creation_input_tokens) + count(usage.cache_read_input_tokens), out: count(usage.output_tokens) } : null;
    if (capability === "text") {
      if (result.structured_output === undefined) throw new AgentError("agent-output-invalid", costUsd);
      return { output: result.structured_output, costUsd, summary: "", denials, tools, tokens };
    }
    return { output: null, costUsd, summary: String(result.result ?? "").slice(0, 4000), denials, tools, tokens };
  }
  if (request.provider.agent === "codex") {
    const answer = await readFile(answerFile, "utf8").catch(() => "");
    if (capability === "text") {
      try {
        return { output: JSON.parse(answer), costUsd: 0, summary: "", denials: 0, tools, tokens: null };
      } catch {
        throw new AgentError("agent-output-invalid");
      }
    }
    return { output: null, costUsd: 0, summary: answer.slice(0, 4000), denials: 0, tools, tokens: null };
  }
  // Script agent (tests): prints JSON for text jobs, a summary for write jobs.
  if (capability === "text") {
    try {
      return { output: JSON.parse(stdout), costUsd: 0, summary: "", denials: 0, tools, tokens: null };
    } catch {
      throw new AgentError("agent-output-invalid");
    }
  }
  return { output: null, costUsd: 0, summary: stdout.slice(0, 4000), denials: 0, tools, tokens: null };
}
