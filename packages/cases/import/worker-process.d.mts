import type { CanonicalCase } from "./case-model.mjs";
export function sandboxDeadlineMs(): number;
export function useTestDeadline(): void;
export function runImportWorker(
  format: string,
  input: Buffer,
  options?: { timeoutMs?: number; maxOutputBytes?: number },
): Promise<{ ok: true; result: { schemaVersion: 1 | 2; cases: CanonicalCase[] } } | { ok: false; code: string; message?: string }>;
export function runSandboxed(
  script: string,
  args: string[],
  input: Buffer,
  options?: { timeoutMs?: number; maxOutputBytes?: number },
): Promise<Record<string, unknown>>;
