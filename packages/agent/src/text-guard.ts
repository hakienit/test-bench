// Guards over untrusted requirement text (TB-058, ADR 0039/0040); shared by document intake, generation and case review.
import { credentialLike, normaliseText, secretLike } from "@test-bench/core/case-checks";

// One definition of a credential shape for the case review and the proposal flags (TB-061a); `credentialLike` for the flag
// (TB-067), the strict `secretLike` wherever a value is masked.
export { credentialLike, secretLike };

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

export const REDACTION_KINDS = ["private-key", "token", "password", "api-key", "email", "card", "phone"] as const;
export type RedactionKind = (typeof REDACTION_KINDS)[number];

// Kind and pattern, in the order they apply: key blocks and token shapes before assignments, so `token=ghp_...` counts
// once; cards before phones, which are both runs of digits. Every pattern is linear on hostile text (a 100,000-character
// run of one character): a match cannot start inside a run of what it repeats (left anchors), and a quantifier with
// something after it is bounded.
const BEFORE: Array<[RedactionKind, RegExp]> = [
  ["private-key", /-----BEGIN (?:[A-Z]{1,20} ){0,4}PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z]{1,20} ){0,4}PRIVATE KEY-----|$)/g],
  [
    "token",
    /(?<![\w-])eyJ[\w-]{5,4096}\.[\w-]{5,4096}\.[\w-]{5,}|\bghp_\w{8,}|\bgithub_pat_\w{8,}|\bglpat-[\w-]{6,}|\bAKIA[0-9A-Z]{16}\b|\bxox[abprs]-[\w-]{8,}|\bsk-[\w-]{20,}|(?<=\bBearer\s{1,4})[\w.~+/=-]{16,}/g,
  ],
];
const AFTER: Array<[RedactionKind, RegExp]> = [
  ["email", /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}(?![A-Za-z])/g],
  // A whole run of 13 to 19 digits, never a slice of a longer list of numbers.
  ["card", /(?<!\d[ -]?|-)\d(?:[ -]?\d){12,18}(?![ -]?\d)/g],
  ["phone", /(?<![\w+]|\d[ ().-])\+?\(?\d[\d ().-]{7,24}\d(?!\w|[ ().-]\d)/g],
];
// `password=`, `token: "..."`, `api_key=`: name, separator, optional quote, value (not one already replaced).
const ASSIGNMENT = /(?<![A-Za-z])(password|passwd|pwd|token|api[_-]?key)(["']?\s{0,4}([=:])\s{0,4}(["']?))(?!\[REDACTED:)([^\s"',;]+)/gi;

function luhn(digits: string): boolean {
  let sum = 0;
  for (let index = 0; index < digits.length; index++) {
    let digit = Number(digits[digits.length - 1 - index]);
    if (index % 2) digit = digit * 2 > 9 ? digit * 2 - 9 : digit * 2;
    sum += digit;
  }
  return sum % 10 === 0;
}

/**
 * Whether a match is a value to hide: a card passes Luhn; a phone has 9 to 15 digits and a `+`, a dash, dot or bracket, or
 * spaces after a leading 0 (a trunk prefix) — plain space-separated numbers ("100 200 300") are test values, not phones.
 */
function wanted(kind: RedactionKind, match: string): boolean {
  const digits = match.replace(/\D/g, "");
  if (kind === "card") return luhn(digits);
  if (kind !== "phone") return true;
  if (digits.length < 9 || digits.length > 15) return false;
  if (match.startsWith("+")) return true;
  // Amounts with thousands dots ("1.000.000.000"), dates and times ("2024-01-15 10", "15.01.2024"), IPv4 addresses.
  if (/^\d{1,3}(?:\.\d{3})+$/.test(match) || /^\d{4}-\d{1,2}-\d{1,2}(?!\d)|^\d{1,2}[.-]\d{1,2}[.-]\d{2,4}(?!\d)/.test(match) || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(match)) return false;
  return /[().-]/.test(match) || (match.startsWith("0") && match.includes(" "));
}

/**
 * A redactor for one job (criterion 42): each value becomes `[REDACTED:<kind>-<n>]`, the same value the same label in
 * every text of the job; `counts` holds how many values of each kind were replaced, never the values. A heuristic: false
 * negatives are expected; the notice, not redaction, is the consent (ADR 0040).
 */
export function redactor() {
  const labels = new Map<string, string>();
  const counts: Partial<Record<RedactionKind, number>> = {};
  const next: Partial<Record<RedactionKind, number>> = {};
  const label = (kind: RedactionKind, value: string) => {
    counts[kind] = (counts[kind] ?? 0) + 1;
    const id = kind + ":" + value;
    let found = labels.get(id);
    if (!found) {
      next[kind] = (next[kind] ?? 0) + 1;
      found = `[REDACTED:${kind}-${next[kind]}]`;
      labels.set(id, found);
    }
    return found;
  };
  const apply = (text: string, patterns: Array<[RedactionKind, RegExp]>) =>
    patterns.reduce((out, [kind, pattern]) => out.replace(pattern, (match) => (wanted(kind, match) ? label(kind, match) : match)), text);
  const redact = (text: string) => {
    const assigned = apply(text, BEFORE).replace(ASSIGNMENT, (match, name: string, between: string, separator: string, quote: string, value: string) => {
      // "Password: at least 8 characters" describes a field; a value after "=", in quotes or with a digit or sign is one.
      if (separator === ":" && !quote && /^[A-Za-z]+$/.test(value)) return match;
      const kind: RedactionKind = /^(password|passwd|pwd)$/i.test(name) ? "password" : /^token$/i.test(name) ? "token" : "api-key";
      return name + between + label(kind, value);
    });
    return apply(assigned, AFTER);
  };
  return { redact, counts };
}

/** Whether a model's evidence quote appears in the text, ignoring case and runs of whitespace (criterion 47). */
export function quoteFound(quote: string, text: string): boolean {
  const needle = normaliseText(quote);
  return needle !== "" && normaliseText(text).includes(needle);
}
