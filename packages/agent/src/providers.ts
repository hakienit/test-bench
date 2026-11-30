import { type Db, getMeta, setMeta } from "@test-bench/core";
import { findCommand, probe } from "./command.ts";

/** What a job needs: text (no tools at all) or write (edit and run commands inside its worktree). */
export type Capability = "text" | "write";
export type AgentName = "claude" | "codex" | "script";

export interface Provider {
  id: string;
  label: string;
  agent: AgentName;
  capability: Capability;
  /** os: an OS sandbox or container holds the agent; tool: only the agent CLI's own permission layer does. */
  isolation: "os" | "tool";
  /** Binary found on this machine. */
  available: boolean;
  /** Version string of the agent CLI, part of the verification key. */
  version: string | null;
  /** The escape probe passed for this provider and CLI version. */
  verified: boolean;
  detail: string;
  command: string[] | null;
}

interface Candidate {
  id: string;
  label: string;
  agent: AgentName;
  capability: Capability;
  isolation: "os" | "tool";
  platforms: NodeJS.Platform[];
  detail: string;
}

/**
 * Isolation providers, strongest first per capability. A write job only ever runs on a provider
 * whose escape probe passed on this machine for the installed CLI version.
 */
const CANDIDATES: Candidate[] = [
  {
    id: "codex-sandbox",
    label: "Codex CLI sandbox",
    agent: "codex",
    capability: "write",
    isolation: "os",
    platforms: ["win32", "darwin", "linux"],
    detail: "codex exec --sandbox workspace-write: writes only in the worktree, no network.",
  },
  {
    id: "claude-sandbox",
    label: "Claude Code OS sandbox",
    agent: "claude",
    capability: "write",
    isolation: "os",
    platforms: ["darwin", "linux"],
    detail: "Claude Code with its Seatbelt/bubblewrap sandbox; not available on native Windows (use WSL2).",
  },
  {
    id: "claude-restricted",
    label: "Claude Code restricted mode",
    agent: "claude",
    capability: "write",
    isolation: "tool",
    platforms: ["win32", "darwin", "linux"],
    detail:
      "claude --restricted with file tools only: no commands, no web, files confined to the worktree. Enforced by Claude Code, not by the OS; off until you allow tool-level isolation.",
  },
  {
    id: "claude-text",
    label: "Claude Code, no tools",
    agent: "claude",
    capability: "text",
    isolation: "tool",
    platforms: ["win32", "darwin", "linux"],
    detail: "claude -p with every tool disabled: prompt in, JSON out.",
  },
  {
    id: "codex-text",
    label: "Codex CLI, read-only",
    agent: "codex",
    capability: "text",
    isolation: "os",
    platforms: ["win32", "darwin", "linux"],
    detail: "codex exec --sandbox read-only with an output schema.",
  },
];

const metaKey = (id: string) => "isolation." + id;
/** Revision of the escape probe; a write provider verified by an older one is unverified until probed again. */
export const PROBE_REVISION = 2;

export async function detectProviders(db: Db | null, path = process.env.PATH ?? ""): Promise<Provider[]> {
  const commands = new Map<string, string[] | null>();
  const versions = new Map<string, string | null>();
  for (const agent of ["claude", "codex"] as const) {
    const command = await findCommand(agent, path);
    commands.set(agent, command);
    versions.set(agent, command ? await probe(command, ["--version"]) : null);
  }
  return CANDIDATES.map((candidate) => {
    const command = candidate.platforms.includes(process.platform) ? (commands.get(candidate.agent) ?? null) : null;
    const version = command ? (versions.get(candidate.agent) ?? null) : null;
    const raw = db ? getMeta(db, metaKey(candidate.id)) : undefined;
    const record: { version?: unknown; probe?: unknown; at?: unknown } | null = raw ? JSON.parse(raw) : null;
    return {
      id: candidate.id,
      label: candidate.label,
      agent: candidate.agent,
      capability: candidate.capability,
      isolation: candidate.isolation,
      available: Boolean(command),
      version,
      // A CLI whose version could not be read matches nothing: a failure record also carries version null.
      // Text providers keep older records: their jobs have no worktree, and the probe's new steps are write-only.
      verified: Boolean(
        command &&
          typeof version === "string" &&
          record?.version === version &&
          (candidate.capability === "text" || (record.probe === PROBE_REVISION && typeof record.at === "string")),
      ),
      detail: candidate.platforms.includes(process.platform) ? candidate.detail : "Not supported on " + process.platform + ".",
      command,
    };
  });
}

export function recordVerification(db: Db, provider: Provider, passed: boolean) {
  // A pass without a readable CLI version would match nothing later; store it as a failure.
  if (passed && typeof provider.version === "string") setMeta(db, metaKey(provider.id), JSON.stringify({ version: provider.version, probe: PROBE_REVISION, at: new Date().toISOString() }));
  else setMeta(db, metaKey(provider.id), JSON.stringify({ version: null, probe: PROBE_REVISION, failedAt: new Date().toISOString() }));
}

/**
 * The provider a job runs on: verified, of the wanted capability and agent, first in order. Code
 * jobs use tool-level isolation only when the workspace allows it. Text jobs have no tools at all,
 * so the agent CLI's own switch is the whole boundary there.
 */
export function chooseProvider(providers: Provider[], capability: Capability, agent?: AgentName, allowToolIsolation = false): Provider | null {
  return (
    providers.find(
      (item) =>
        item.capability === capability &&
        item.available &&
        item.verified &&
        (!agent || item.agent === agent) &&
        (capability === "text" || item.isolation === "os" || allowToolIsolation),
    ) ?? null
  );
}
