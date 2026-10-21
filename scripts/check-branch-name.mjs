// pre-push hook (refs on stdin) or CI: node scripts/check-branch-name.mjs --name <branch>
import { readFileSync } from "node:fs";
import { checkBranchName } from "../packages/agent/src/commit-policy.ts";

let names;
if (process.argv[2] === "--name") names = [process.argv[3] ?? ""];
else {
  // pre-push feeds one line per ref: <local ref> <local sha> <remote ref> <remote sha>
  names = readFileSync(0, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" "))
    .filter(([, sha, ref]) => !/^0+$/.test(sha ?? "") && ref?.startsWith("refs/heads/"))
    .map(([, , ref]) => ref.slice("refs/heads/".length));
}
const bad = names.map((name) => [name, checkBranchName(name)]).filter(([, error]) => error);
for (const [name, error] of bad) console.error(`Branch "${name}" rejected: ${error}`);
if (bad.length) console.error("Push under a valid name: git push origin <local>:<prefix>/<kebab-description>");
process.exitCode = bad.length ? 1 : 0;
