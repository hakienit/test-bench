// Clean history rules, shared by this repository's git hooks and CI and by the commits and merge
// requests Test Bench creates in project repositories.

export const COMMIT_TYPES = ["feat", "fix", "refactor", "perf", "test", "docs", "chore", "ci"];
const SUBJECT = new RegExp(`^(${COMMIT_TYPES.join("|")})(\\([^)]+\\))?!?: \\S`);
// Subjects git writes itself.
const GENERATED = /^(Merge|Revert|fixup!|squash!) /;
const AI = /\b(claude|anthropic|openai|chatgpt|gpt-?\d|codex|copilot|gemini|cursor|devin|windsurf|tabnine)\b/i;

/** Lines that credit an AI tool: co-author trailers, "generated with/by ...", robot marks. */
export function attributionLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .filter(
      (line) =>
        /^\s*co-authored-by:/i.test(line) ||
        /^\s*(assisted|generated|written|created|authored)[- ]by:/i.test(line) ||
        (/\b(generated|written|created|authored|assisted)\s+(with|by|using)\b/i.test(line) && AI.test(line)) ||
        /noreply@anthropic\.com|@openai\.com|users\.noreply\.github\.com.*copilot/i.test(line) ||
        /\u{1F916}/u.test(line),
    );
}

/** Errors for a commit message; empty when it may be committed. Lines starting with # are git comments. */
export function checkCommitMessage(message: string): string[] {
  const text = message
    .split(/\r?\n/)
    .filter((line) => !line.startsWith("#"))
    .join("\n");
  const subject = text.split("\n").find((line) => line.trim()) ?? "";
  const errors: string[] = [];
  if (!GENERATED.test(subject) && !SUBJECT.test(subject))
    errors.push(`Subject must be "<type>(<scope>): <description>" with type ${COMMIT_TYPES.join("|")}.`);
  if (subject.length > 100) errors.push("Keep the subject under 100 characters.");
  if (attributionLines(text).length) errors.push("Remove the AI attribution line: commits carry no co-author or generated-by credit.");
  return errors;
}

/**
 * Errors for a merge request description. Credit for automated work goes in one "Contributors"
 * section naming Test Bench; AI tools or vendors are never credited.
 */
export function checkMergeRequestDescription(description: string): string[] {
  const errors: string[] = [];
  if (attributionLines(description).length) errors.push("Remove the AI attribution line from the description.");
  const contributors = /^#{1,6}\s*contributors\s*$/im.exec(description);
  if (contributors) {
    const section = description.slice(contributors.index + contributors[0].length).split(/^#{1,6}\s/m)[0] ?? "";
    if (AI.test(section)) errors.push("The Contributors section names people and Test Bench only, not AI tools or vendors.");
  }
  return errors;
}

/** Appends the Contributors section Test Bench signs its merge requests with. */
export function withTestBenchContributor(description: string, detail: { jobId: string; runId: string | null }): string {
  const body = description.replace(/\n{0,2}^#{1,6}\s*contributors\s*$[\s\S]*/im, "").trimEnd();
  const line = `- Test Bench: automated job \`${detail.jobId.slice(0, 8)}\`` + (detail.runId ? `, verified by run \`${detail.runId}\`` : "");
  return (body ? body + "\n\n" : "") + "## Contributors\n\n" + line + "\n";
}

export const BRANCH_PREFIXES = ["feature", "feat", "fix", "refactor", "perf", "test", "docs", "chore"];
const BRANCH = new RegExp(`^(${BRANCH_PREFIXES.join("|")})\\/[a-z0-9]+(-[a-z0-9]+)*$`);

/** Branch names: <prefix>/<kebab-description>, or one of the shared branches. */
export function checkBranchName(name: string, shared = ["main", "develop", "master"]): string | null {
  if (shared.includes(name) || BRANCH.test(name)) return null;
  return `Use <prefix>/<kebab-description> with prefix ${BRANCH_PREFIXES.join("|")}.`;
}
