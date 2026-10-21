import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeEnvironment } from "@test-bench/core";
import type { Capability, Provider } from "./providers.ts";

export interface AgentRequest {
  provider: Pick<Provider, "id" | "agent" | "capability" | "command">;
  prompt: string;
  /** JSON Schema for the answer; text jobs only. */
  schema?: object;
  /** Write jobs: the worktree the agent may change. Text jobs run in an empty folder. */
  cwd?: string;
  model?: string;
  budgetUsd?: number;
  timeoutMs?: number;
  signal: AbortSignal;
}

export interface AgentResult {
  output: unknown;
  costUsd: number;
  summary: string;
  /** Tool calls the agent CLI refused (Claude Code reports them); evidence that its limits hold. */
  denials: number;
}

export class AgentError extends Error {}

const MAX_OUTPUT = 8 * 1024 * 1024;
// Claude Code sandbox: no command may leave it and the network allowlist is empty.
const CLAUDE_SANDBOX = JSON.stringify({ sandbox: { enabled: true, allowUnsandboxedCommands: false, network: { allowedDomains: [] } } });

/**
 * Ends the agent and everything it started. On Windows the codex npm shim runs as node + codex.js, which
 * starts the native binary; killing only node would orphan it with our stdout pipe still open.
 * Mirrors killTree in @test-bench/runners (process.ts): this package depends only on core.
 */
function killTree(child: ChildProcess) {
  try {
    if (process.platform === "win32" && child.pid)
      spawn(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      }).once("error", () => child.kill("SIGKILL"));
    else if (child.pid) process.kill(-child.pid, "SIGKILL");
  } catch {
    // Already stopped.
  }
}

function args(request: AgentRequest, files: { schema: string; answer: string }, capability: Capability): string[] {
  const model = request.model ? ["--model", request.model] : [];
  if (request.provider.agent === "claude") {
    // No settings files at all: a worktree's .claude/settings.json is agent-writable and its hooks run outside the sandbox.
    // The sandbox itself comes from --settings, which still applies.
    const common = ["-p", "--output-format", "json", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence", ...model];
    const budget = request.budgetUsd ? ["--max-budget-usd", String(request.budgetUsd)] : [];
    if (capability === "text")
      return [...common, ...budget, "--tools", "", "--permission-mode", "dontAsk", "--max-turns", "3", "--json-schema", JSON.stringify(request.schema ?? {})];
    if (request.provider.id === "claude-restricted")
      // Restricted mode drops command and web tools, ignores settings files and confines file tools to the worktree;
      // anything that would ask for permission is refused.
      return [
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
    return [...common, ...budget, "--tools", "Read,Edit,Write,Glob,Grep,Bash", "--permission-mode", "acceptEdits", "--max-turns", "60", "--settings", CLAUDE_SANDBOX];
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
export async function runAgent(request: AgentRequest): Promise<AgentResult> {
  const command = request.provider.command;
  if (!command) throw new AgentError("agent-not-installed");
  const scratch = await mkdtemp(join(tmpdir(), "tb-agent-"));
  const files = { schema: join(scratch, "schema.json"), answer: join(scratch, "answer.txt") };
  try {
    await writeFile(files.schema, JSON.stringify(request.schema ?? {}), { mode: 0o600 });
    const capability = request.provider.capability;
    const cwd = capability === "write" ? request.cwd : join(scratch, "empty");
    if (!cwd) throw new AgentError("worktree-required");
    if (capability === "text") await mkdir(cwd);
    const env = { ...safeEnvironment(process.env), TEST_BENCH_AGENT_CAPABILITY: capability };
    if (request.signal.aborted) throw new AgentError("agent-cancelled");
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(command[0]!, [...command.slice(1), ...args(request, files, capability)], {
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
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_OUTPUT) stop("agent-output-limit");
        else chunks.push(chunk);
      });
      child.stderr.resume();
      child.stdin.on("error", () => {});
      child.once("error", () => {
        failure ??= "agent-not-installed";
        finish(null);
      });
      child.once("close", (code) => finish(code));
      child.stdin.end(request.prompt);
    });
    return await parse(request, stdout, files.answer);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function parse(request: AgentRequest, stdout: string, answerFile: string): Promise<AgentResult> {
  const capability = request.provider.capability;
  if (request.provider.agent === "claude") {
    let result: Record<string, unknown>;
    try {
      result = JSON.parse(stdout.trim().split("\n").pop() ?? "");
    } catch {
      throw new AgentError("agent-output-invalid");
    }
    if (result.is_error) throw new AgentError(result.subtype === "error_max_budget_usd" ? "agent-budget-exceeded" : "agent-failed");
    const costUsd = typeof result.total_cost_usd === "number" ? result.total_cost_usd : 0;
    const denials = Array.isArray(result.permission_denials) ? result.permission_denials.length : 0;
    if (capability === "text") {
      if (result.structured_output === undefined) throw new AgentError("agent-output-invalid");
      return { output: result.structured_output, costUsd, summary: "", denials };
    }
    return { output: null, costUsd, summary: String(result.result ?? "").slice(0, 4000), denials };
  }
  if (request.provider.agent === "codex") {
    const answer = await readFile(answerFile, "utf8").catch(() => "");
    if (capability === "text") {
      try {
        return { output: JSON.parse(answer), costUsd: 0, summary: "", denials: 0 };
      } catch {
        throw new AgentError("agent-output-invalid");
      }
    }
    return { output: null, costUsd: 0, summary: answer.slice(0, 4000), denials: 0 };
  }
  // Script agent (tests): prints JSON for text jobs, a summary for write jobs.
  if (capability === "text") {
    try {
      return { output: JSON.parse(stdout), costUsd: 0, summary: "", denials: 0 };
    } catch {
      throw new AgentError("agent-output-invalid");
    }
  }
  return { output: null, costUsd: 0, summary: stdout.slice(0, 4000), denials: 0 };
}
