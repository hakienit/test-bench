// CI (job policy, pull requests): checks the pull request description against the template and the attribution
// rule. It reads the body from the event file (GITHUB_EVENT_PATH), never from a workflow expression, so the text is
// never parsed as shell code. Locally: node scripts/check-pr-description.mjs <file>
import { readFileSync } from "node:fs";
import { checkMergeRequestDescription } from "../packages/agent/src/commit-policy.ts";

const fail = (error) => {
  console.error("MR description: " + error);
  process.exit(1);
};

let text;
if (process.argv[2]) text = readFileSync(process.argv[2], "utf8");
else {
  let pr;
  try {
    pr = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf8")).pull_request;
  } catch {}
  if (!pr) fail("No pull request event to read (GITHUB_EVENT_PATH); pass a file to check a description locally.");
  text = pr.body ?? "";
}
const errors = checkMergeRequestDescription(text);
for (const heading of ["Summary", "Verification"])
  if (!new RegExp(`^#{1,6}\\s*${heading}\\b`, "im").test(text)) errors.push(`Add the "${heading}" section from the merge request template.`);
for (const error of errors) console.error("MR description: " + error);
process.exitCode = errors.length ? 1 : 0;
