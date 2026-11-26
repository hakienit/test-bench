export { AgentError, agentArgs, type AgentRequest, type AgentResult, runAgent } from "./agents.ts";
export * from "./document-cases.ts";
export { findCommand } from "./command.ts";
export { type ProbeResult, runEscapeProbe } from "./escape.ts";
export {
  agentBranch,
  assertSafeBranch,
  commitWorktree,
  createWorktree,
  type Diff,
  git,
  GitError,
  keepStagedOnly,
  linkModules,
  openMergeRequest,
  pushBranch,
  removeWorktree,
  revertHunks,
  unlinkModules,
  worktreeDiff,
} from "./git.ts";
export { type AgentName, type Capability, chooseProvider, detectProviders, type Provider, recordVerification } from "./providers.ts";
export * from "./scenarios.ts";
export * from "./commit-policy.ts";
export { credentialLike, instructionLike, quoteFound, REDACTION_KINDS, type RedactionKind, redactor, secretLike } from "./text-guard.ts";
