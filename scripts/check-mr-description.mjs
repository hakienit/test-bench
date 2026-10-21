// CI: checks the merge request description (CI_MERGE_REQUEST_DESCRIPTION) against the template and
// the attribution rule. Locally: node scripts/check-mr-description.mjs <file>
import { readFileSync } from "node:fs";
import { checkMergeRequestDescription } from "../packages/agent/src/commit-policy.ts";

const text = process.argv[2] ? readFileSync(process.argv[2], "utf8") : (process.env.CI_MERGE_REQUEST_DESCRIPTION ?? "");
const errors = checkMergeRequestDescription(text);
// GitLab cuts long descriptions; a forbidden line past the cut would pass unseen.
if (!process.argv[2] && process.env.CI_MERGE_REQUEST_DESCRIPTION_IS_TRUNCATED === "true")
  errors.push("The description is too long for CI to check in full (GitLab truncated it). Shorten it.");
for (const heading of ["Summary", "Verification"])
  if (!new RegExp(`^#{1,6}\\s*${heading}\\b`, "im").test(text)) errors.push(`Add the "${heading}" section from the merge request template.`);
for (const error of errors) console.error("MR description: " + error);
process.exitCode = errors.length ? 1 : 0;
