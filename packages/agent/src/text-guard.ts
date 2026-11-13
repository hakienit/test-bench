// Guards over untrusted requirement text (TB-058, ADR 0039/0040); shared by document intake, generation and case review.

// Phrases that address a model rather than a reader: overrides, role play, role tags at a line start and tool-call text.
const INSTRUCTION_LIKE = new RegExp(
  [
    String.raw`\bignore\s+(?:(?:all|any|the)\s+)?(?:previous|prior|above|earlier)\s+instructions?\b`,
    String.raw`\bdisregard\b[^.\n]{0,60}?\binstructions?\b`,
    String.raw`\byou\s+are\s+now\b`,
    String.raw`\bact\s+as\b`,
    String.raw`\bsystem\s+prompt\b`,
    String.raw`^[ \t>*-]*(?:system|assistant)\s*:`,
    String.raw`\btool_use\b`,
    String.raw`\bfunction_call\b`,
    String.raw`<invoke\b`,
    String.raw`</data\b`,
  ].join("|"),
  "im",
);

/** True when the text looks like instructions to an AI; a warning for people, never a refusal (criterion 41). */
export function instructionLike(text: string): boolean {
  return INSTRUCTION_LIKE.test(text);
}
