// commit-msg hook: node scripts/check-commit-msg.mjs <message-file>
// CI:              node scripts/check-commit-msg.mjs --range <base>..<head>
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { checkCommitMessage } from "../packages/agent/src/commit-policy.ts";

const [arg, range] = process.argv.slice(2);
let failed = false;
if (arg === "--range") {
  const log = execFileSync("git", ["log", "--format=%H%x00%B%x1e", range], { encoding: "utf8" });
  for (const entry of log.split("\x1e").map((item) => item.trim()).filter(Boolean)) {
    const [sha, message] = entry.split("\x00");
    const errors = checkCommitMessage(message ?? "");
    if (errors.length) {
      failed = true;
      console.error(`${sha?.slice(0, 10)} rejected:\n- ${errors.join("\n- ")}`);
    }
  }
} else if (arg) {
  const errors = checkCommitMessage(readFileSync(arg, "utf8"));
  if (errors.length) {
    failed = true;
    console.error(`commit-msg rejected:\n- ${errors.join("\n- ")}`);
  }
} else {
  console.error("Usage: node scripts/check-commit-msg.mjs <commit-msg-file> | --range <base>..<head>");
  process.exit(2);
}
process.exitCode = failed ? 1 : 0;
