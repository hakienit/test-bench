// The 11 case authoring rules (TB-050). Browser-safe: no imports, so the form, the review screen and the AI prompts share one text.

export type RuleBasis = "S" | "2" | "C";

/** The fields a rule can look at; a case row, a form value or a proposal all fit. */
export interface RuleCase {
  title: string;
  objective: string;
  preconditions: string[];
  postconditions: string[];
  testData: string[];
  steps: Array<{ action: string; expected: string; data?: string }>;
  requirementKeys: string[];
  riskKeys: string[];
}

export const RULE_BASIS: Record<RuleBasis, string> = {
  S: "Standard or official documentation",
  "2": "Secondary source",
  C: "Community convention",
};

const filled = (value: string | undefined) => !!value?.trim();
const anyFilled = (values: string[]) => values.some(filled);

/** The start of a precondition line that records an AI draft's assumption (ADR 0052). */
export const ASSUMPTION_PREFIX = "Assumption: ";

/** The preconditions followed by one prefixed line per assumption, whitespace collapsed; empty assumptions skipped. */
export function withAssumptions(preconditions: string[] = [], assumptions: string[] = []): string[] {
  const lines = assumptions.map((item) => item.replace(/\s+/g, " ").trim()).filter(Boolean);
  return [...preconditions, ...lines.map((item) => ASSUMPTION_PREFIX + item)];
}

/** The filled precondition lines that are not assumptions: what rule 5 and S5 count. */
export const statedPreconditions = (lines: string[]) => lines.filter((line) => filled(line) && !line.trimStart().startsWith(ASSUMPTION_PREFIX));

/** `check` is set for rules a computer can judge; the others are tick boxes that are never stored. */
export const CASE_RULES: ReadonlyArray<{ id: number; text: string; basis: RuleBasis; check?: (c: RuleCase) => boolean }> = [
  {
    id: 1,
    text: "One objective per case, stated in the title; a different expected outcome is a different case.",
    basis: "S",
    check: (c) => filled(c.objective) && filled(c.title),
  },
  {
    id: 2,
    text: "Each step is one user action with an observable expected result; checkpoint steps are marked.",
    basis: "S",
    check: (c) => c.steps.length > 0 && c.steps.every((step) => filled(step.action) && filled(step.expected)),
  },
  { id: 3, text: 'Expected results are observable and unambiguous (value, message, state), never "works correctly".', basis: "2" },
  {
    id: 4,
    text: "Test data is explicit (concrete values and their source) or marked as a parameter.",
    basis: "S",
    check: (c) => anyFilled(c.testData) || c.steps.some((step) => filled(step.data)),
  },
  {
    id: 5,
    text: "Preconditions state the state and role, not a procedure; postconditions say what to clean up.",
    basis: "S",
    check: (c) => statedPreconditions(c.preconditions).length > 0 && anyFilled(c.postconditions),
  },
  { id: 6, text: "Cases are independent: each runs alone, in any order, repeatedly; cases that change data restore it.", basis: "C" },
  {
    id: 7,
    text: "Every case traces to a requirement, risk or coverage item, both ways.",
    basis: "S",
    check: (c) => anyFilled(c.requirementKeys) || anyFilled(c.riskKeys),
  },
  {
    id: 8,
    text: "Use a design technique where inputs vary (equivalence partitions, boundary values, decision table, state transition) and record it.",
    basis: "S",
  },
  { id: 9, text: "No duplicates: a case has a purpose no other case covers.", basis: "2" },
  { id: 10, text: "Wording uses visible UI labels, not coordinates or selectors; common flows reuse shared steps.", basis: "C" },
  { id: 11, text: "Fix a wrong step during the run instead of working around it.", basis: "S" },
];

/** `met` is null for a rule that only a person can judge. */
export function ruleResults(c: RuleCase): Array<{ id: number; met: boolean | null }> {
  return CASE_RULES.map(({ id, check }) => ({ id, met: check ? check(c) : null }));
}

/** "1. <text>" per line: the prompts use the same text as the form. */
export function rulesText(): string {
  return CASE_RULES.map(({ id, text }) => `${id}. ${text}`).join("\n");
}
