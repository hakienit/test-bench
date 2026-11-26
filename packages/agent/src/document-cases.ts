// Test cases from requirement documents (TB-058b, ADR 0040): the techniques, the strict output schema, the prompt and the
// parser that turns one call's output into proposals. Model output is untrusted: it only ever becomes proposal rows.
import { CATEGORIES, PRIORITIES } from "@test-bench/core";
import { AUTHORING, data, DATA_RULE } from "./scenarios.ts";
import { credentialLike, quoteFound } from "./text-guard.ts";

export const TECHNIQUES = {
  "equivalence-partitioning": "Equivalence partitioning: split each input into classes the requirement treats alike (valid and invalid) and test one value per class.",
  "boundary-values": "Boundary value analysis: test the values at, just below and just above each limit the requirement states.",
  "decision-table": "Decision table: for rules that combine conditions, test each combination of conditions that leads to a different outcome.",
  "state-transition": "State transition: for behaviour that depends on a state, test each allowed transition and at least one transition the requirement forbids.",
  negative: "Negative testing: test invalid input, missing data and actions the requirement does not allow, and the error behaviour it states.",
  security: "Security testing: test the access rules, input handling and data protection the requirement states (who may do what, what is refused).",
} as const;
export type Technique = keyof typeof TECHNIQUES;
export const TECHNIQUE_IDS = Object.keys(TECHNIQUES) as Technique[];

/** Proposals kept per requirement over a job (criterion 52); the prompt asks for no more. */
export const PER_REQUIREMENT = 15;

/** The fields a proposal may carry but the server decides (criterion 46): dropped before the strict check. */
const IGNORED = ["key", "status", "executionType", "automation", "source", "owner"];

type Schema = {
  type: string;
  enum?: readonly string[];
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  items?: Schema;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: false;
};

const string = (min: number, max: number): Schema => ({ type: "string", minLength: min, maxLength: max });
const strings = (items: number, length: number): Schema => ({ type: "array", maxItems: items, items: string(0, length) });
const object = (properties: Record<string, Schema>): Schema => ({ type: "object", additionalProperties: false, properties, required: Object.keys(properties) });

const PROPOSAL = object({
  requirementKey: string(1, 60),
  technique: { type: "string", enum: TECHNIQUE_IDS },
  title: string(1, 300),
  objective: string(0, 1000),
  priority: { type: "string", enum: PRIORITIES },
  category: { type: "string", enum: CATEGORIES },
  preconditions: strings(20, 2000),
  testData: strings(50, 2000),
  steps: { type: "array", minItems: 1, maxItems: 100, items: object({ action: string(1, 2000), data: string(0, 2000), expected: string(1, 2000) }) },
  postconditions: strings(20, 2000),
  basis: string(1, 300),
  assumptions: strings(10, 500),
});

/** Passed to Claude with `--json-schema` and enforced again here on every answer (criterion 44). */
export const PROPOSALS_SCHEMA: Schema = object({ proposals: { type: "array", items: PROPOSAL } });

/** True when the value fits the schema: the subset above, every object closed. */
function fits(value: unknown, schema: Schema): boolean {
  switch (schema.type) {
    case "string":
      return (
        typeof value === "string" &&
        value.length >= (schema.minLength ?? 0) &&
        value.length <= (schema.maxLength ?? Infinity) &&
        (!schema.enum || schema.enum.includes(value))
      );
    case "array":
      return (
        Array.isArray(value) &&
        value.length >= (schema.minItems ?? 0) &&
        value.length <= (schema.maxItems ?? Infinity) &&
        value.every((item) => fits(item, schema.items!))
      );
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
      const keys = Object.keys(value);
      return keys.every((key) => Object.hasOwn(schema.properties!, key)) && schema.required!.every((key) => keys.includes(key) && fits((value as Record<string, unknown>)[key], schema.properties![key]!));
    }
  }
  return false;
}

export interface DocumentRequirement {
  key: string;
  anchor: string;
  title: string;
  text: string;
}

export function documentCasesPrompt(input: { requirements: DocumentRequirement[]; techniques: Technique[] }) {
  return [
    "You are a senior QA engineer. Design manual test cases for the requirements below with the test design techniques listed.",
    DATA_RULE,
    `Techniques. Use each one only for requirements where it applies; skip a technique a requirement gives no ground for:\n${input.techniques.map((id) => `- ${id}: ${TECHNIQUES[id]}`).join("\n")}`,
    `Write at most ${PER_REQUIREMENT} cases per requirement. Set requirementKey to the key of the requirement the case tests, exactly as given, and technique to the one technique the case applies.`,
    AUTHORING,
    "Rule: state only what the requirement says; mark anything else `assumption`: every behaviour, value or rule a case uses that the requirement does not state goes into its assumptions list.",
    "Set basis to the sentence or phrase of the requirement text the case rests on, copied word for word, at most 300 characters.",
    "Never write a literal password, token or key in a case. Describe it, for example: a password of 7 characters with no digit.",
    ...input.requirements.map((item) => data("requirement", `Key: ${item.key}\nSection: ${item.anchor}\nTitle: ${item.title}\n\n${item.text}`)),
  ].join("\n\n");
}

export type ProposalFlag = "unsupported" | "secret-like" | "assumption";

export interface ParsedProposal {
  requirementKey: string;
  technique: Technique;
  title: string;
  objective: string;
  priority: string;
  category: string;
  preconditions: string[];
  testData: string[];
  steps: Array<{ action: string; data: string; expected: string }>;
  postconditions: string[];
  basis: string;
  assumptions: string[];
  flags: ProposalFlag[];
}

/**
 * One call's output: `{ ok: false }` when it fails the strict schema (after the ignored fields are dropped), else the
 * proposals of the call's requirements. A proposal for a key outside the call is dropped (`notSelected`, criterion 45);
 * one of a technique not chosen is dropped (`invalid`). `batchTexts` are the texts as sent, in `batchKeys` order.
 */
export function parseProposals(
  output: unknown,
  batchKeys: string[],
  batchTexts: string[],
  techniques: readonly string[] = TECHNIQUE_IDS,
): { ok: false } | { ok: true; proposals: ParsedProposal[]; dropped: { notSelected: number; invalid: number } } {
  const list = (output as { proposals?: unknown } | null)?.proposals;
  if (!Array.isArray(list)) return { ok: false };
  const cleaned = list.map((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return item;
    const copy = { ...(item as Record<string, unknown>) };
    for (const key of IGNORED) delete copy[key];
    return copy;
  });
  if (!fits({ ...(output as object), proposals: cleaned }, PROPOSALS_SCHEMA)) return { ok: false };
  const texts = new Map(batchKeys.map((key, index) => [key, batchTexts[index] ?? ""]));
  const dropped = { notSelected: 0, invalid: 0 };
  const proposals: ParsedProposal[] = [];
  for (const item of cleaned as Array<Omit<ParsedProposal, "flags">>) {
    const text = texts.get(item.requirementKey);
    if (text === undefined) {
      dropped.notSelected++;
      continue;
    }
    if (!techniques.includes(item.technique)) {
      dropped.invalid++;
      continue;
    }
    const flags: ProposalFlag[] = [];
    if (!quoteFound(item.basis, text)) flags.push("unsupported");
    // Assumptions are scanned too: they become precondition lines of the case on accept (ADR 0052).
    if ([...item.testData, ...item.preconditions, ...item.steps.map((step) => step.data), ...item.assumptions].some(credentialLike)) flags.push("secret-like");
    if (item.assumptions.length) flags.push("assumption");
    // An explicit field list: nothing else of the model's object travels on.
    const { requirementKey, technique, title, objective, priority, category, preconditions, testData, steps, postconditions, basis, assumptions } = item;
    proposals.push({
      requirementKey,
      technique,
      title,
      objective,
      priority,
      category,
      preconditions,
      testData,
      steps: steps.map(({ action, data, expected }) => ({ action, data, expected })),
      postconditions,
      basis,
      assumptions,
      flags,
    });
  }
  return { ok: true, proposals, dropped };
}
