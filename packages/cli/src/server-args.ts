/**
 * The arguments of `test-bench start` for the server, plus the user's SSH agent socket (ADR 0022) when the shell has
 * one and the user did not name another. An argument, never the environment: the server gives it only to the git
 * children of a clone. One word with `=`, so a value starting with `-` cannot be read as another option.
 */
export function serverArgs(args: string[], env: NodeJS.ProcessEnv): string[] {
  const socket = env.SSH_AUTH_SOCK?.trim();
  const given = args.some((arg) => arg === "--ssh-auth-sock" || arg.startsWith("--ssh-auth-sock="));
  return socket && !given ? [...args, `--ssh-auth-sock=${socket}`] : args;
}
