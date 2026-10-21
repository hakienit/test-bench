// pre-commit hook: the fast checks. Tests and builds run in CI and pnpm check.
import { spawnSync } from "node:child_process";

for (const script of ["guard", "typecheck"]) {
  // One command string: Windows needs a shell to resolve pnpm.cmd.
  const result = spawnSync(`pnpm ${script}`, { stdio: "inherit", shell: true });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
