/**
 * Containment of agent and suite process trees (ADR 0062). POSIX keeps its process-group kill. Windows has no
 * helper: the spike (TB-037 C0) showed a contained process can reach the job handle through its parent, so Windows
 * write agents are refused and suite runs fall back to today's tree kill with a note.
 */

/** POSIX: true. Windows: false, without starting anything. */
export async function containmentAvailable(): Promise<boolean> {
  return process.platform !== "win32";
}

/** The argv and extra environment that start `argv` contained: unchanged, since POSIX needs no wrapper and Windows has no helper. */
export function contained(argv: string[]): { argv: string[]; env: Record<string, string> } {
  return { argv, env: {} };
}
