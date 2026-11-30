// The automatic case review (TB-061a, ADR 0046): a fixed catalogue of checks computed from the case and its context, never
// stored and never sent to a model. Browser-safe: it imports only `case-rules.ts` and `case-similarity.ts`.
import { CASE_RULES, type RuleCase, statedPreconditions } from "./case-rules.ts";
import { caseBigrams, couldMatch, DUPLICATE_AT, similarity } from "./case-similarity.ts";

export const GROUPS = ["structure", "business", "flow", "coverage", "automation"] as const;
export type CheckGroup = (typeof GROUPS)[number];
export type CheckSeverity = "blocker" | "major" | "minor";
export type CheckOutcome = "met" | "not-met" | "flag" | "not-applicable";
export type CheckId = "S1" | "S2" | "S3" | "S4" | "S5" | "S6" | "S7" | "B1" | "B2" | "B3" | "F1" | "F2" | "F3" | "F4" | "C3" | "A1";

export interface CheckDefinition {
  id: CheckId;
  group: CheckGroup;
  severity: CheckSeverity;
  /** The TB-050 authoring rule the check belongs to. */
  rule: number | null;
  title: string;
}

/** The catalogue in display order. C1 and C2 are requirement and flow level, not case checks. */
export const CHECKS: ReadonlyArray<CheckDefinition> = [
  { id: "S1", group: "structure", severity: "minor", rule: 1, title: "Title states one objective" },
  { id: "S2", group: "structure", severity: "blocker", rule: 2, title: "Every step has an action and an expected result" },
  { id: "S3", group: "structure", severity: "major", rule: 3, title: "Expected results are observable" },
  { id: "S4", group: "structure", severity: "major", rule: 4, title: "Test data is explicit" },
  { id: "S5", group: "structure", severity: "major", rule: 5, title: "Preconditions and postconditions are stated" },
  { id: "S6", group: "structure", severity: "minor", rule: 6, title: "Case is independent of other cases" },
  { id: "S7", group: "structure", severity: "minor", rule: 10, title: "One action per step, in UI wording" },
  { id: "B1", group: "business", severity: "blocker", rule: 7, title: "Linked to at least one requirement or risk" },
  { id: "B2", group: "business", severity: "major", rule: null, title: "Linked requirement is current" },
  { id: "B3", group: "business", severity: "major", rule: null, title: "Values in expected results appear in the requirement" },
  { id: "F1", group: "flow", severity: "major", rule: null, title: "Case is linked to a flow and its mapping is current" },
  { id: "F2", group: "flow", severity: "blocker", rule: null, title: "Mapped steps follow the flow in order" },
  { id: "F3", group: "flow", severity: "blocker", rule: null, title: "Start is reachable" },
  { id: "F4", group: "flow", severity: "major", rule: null, title: "End state matches the postconditions" },
  { id: "C3", group: "coverage", severity: "minor", rule: 9, title: "No duplicate case" },
  { id: "A1", group: "automation", severity: "minor", rule: null, title: "Ready to automate" },
];

export interface Check extends CheckDefinition {
  outcome: CheckOutcome;
  /** True exactly when the outcome is "flag". */
  heuristic: boolean;
  label: null | "secret-like";
  /** A fixed template: the title when met; never test data. */
  hint: string;
  /** Step numbers the hint names. */
  steps: number[];
}

/** The case as the checks see it: the rule fields plus what the screen shows. */
export interface CheckCase extends RuleCase {
  key: string;
  status: string;
  version: number;
  executionType: string;
}

/** A requirement text prepared once: its normalised text and its number tokens ("5" is a token of "5 tries", not of "15" or "1.5"). */
export interface RequirementIndex {
  text: string;
  numbers: Set<string>;
}

export interface CheckContext {
  /** Linked requirement texts, each through `normaliseText`; null when no requirement is linked, [] when none has text. */
  requirementTexts: string[] | null;
  /** The same texts indexed once per request by the loader (`indexRequirement`); built here from `requirementTexts` when absent. */
  requirementIndexes?: RequirementIndex[];
  /** The keys of the project's cases; the case's own key is ignored. */
  otherCaseKeys: Set<string>;
  /** Duplicate candidates: non-deprecated cases sharing a requirement; the case itself is ignored by key. */
  similar: Array<{ key: string; bigrams: Set<string> }>;
  /** The case's own bigrams when the loader already has them (it holds one per candidate); computed here when absent. */
  ownBigrams?: Set<string>;
  /**
   * TB-058d: true when the case has a review flag (a linked requirement changed after its last version), "removed" when a
   * linked requirement was removed from its document; null when no linked requirement has a document (changes not recorded).
   */
  requirementChanged: boolean | "removed" | null;
  /** The linked flow's model and the case's mapping (TB-061b, ADR 0047); null when the case has no flow link. */
  flow: FlowContext | null;
}

/** What F1-F4 read of a flow and a case's mapping: transitions name states, mapped steps name transitions. */
export interface FlowContext {
  states: Array<{ name: string; initial: boolean }>;
  transitions: Array<{ id: string; from: string; to: string }>;
  /** The case version the mapping was written for. */
  forVersion: number;
  steps: Array<{ step: number; transitionId: string }>;
}

export const NO_CONTEXT: CheckContext = { requirementTexts: null, otherCaseKeys: new Set(), similar: [], requirementChanged: null, flow: null };

const filled = (value: string | undefined) => !!value?.trim();
const anyFilled = (values: string[]) => values.some(filled);
const rule = (id: number) => CASE_RULES.find((item) => item.id === id)!.check!;

/** Lower-case, whitespace collapsed: the form a requirement text is compared in (B3). */
export const normaliseText = (value: string) => value.toLowerCase().replace(/\s+/g, " ").trim();

// Credentials: assignments of a secret-looking name, and well-known token shapes.
const SECRET_NAME = String.raw`(?<![A-Za-z])(?:password|passwd|pwd|passcode|pass|pin|secret|token|api[\s_-]?key|private[\s_-]?key|client[\s_-]?secret)["']?\s*[=:]`;
const TOKEN_SHAPES = [
  /(?<![\w-])eyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]{5,}/, // no start inside a run of "eyJ-": linear on hostile text
  /\bghp_\w{8,}/,
  /\bgithub_pat_\w{8,}/,
  /\bglpat-[\w-]{6,}/,
  /\bAKIA[0-9A-Z]{16}/,
  /\bxox[abprs]-[\w-]{8,}/,
  /\bsk-[\w-]{20,}/,
  /\bBearer\s+[\w.~+/=-]{16,}/i,
  /\bBasic\s+(?![a-z]+\b)[A-Za-z0-9+/=]{12,}/, // not "Basic authentication"
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/,
];
const SECRET_PATTERNS = [new RegExp(SECRET_NAME + String.raw`\s*["']?\S`, "i"), ...TOKEN_SHAPES];

/** True when the text looks like a credential. A heuristic: callers flag, never block. Strict: masking uses it. */
export const secretLike = (value: string) => SECRET_PATTERNS.some((pattern) => pattern.test(value));

// Each name assignment with a value after it; the lookahead leaves the value, so a second assignment on the line is found too.
const ASSIGNMENTS = new RegExp(SECRET_NAME + String.raw`(?=\s*["']?\S)`, "gi");
// A word of letters or of digits between quotes and punctuation; anchored at the start, so one pass per word.
const PLAIN_WORD = /^[("'“‘]*(?:\p{L}+|\p{N}+)[)"'”’,.;:!?]*$/u;
const DESCRIBING = /\b(?:vault|stored|from|characters?|chars|digits?|letters?|length|empty|blank|generated|random)\b/i;

/**
 * The value after `=` or `:` describes the secret instead of being one (TB-067 decision 5): the rest of its line (up to a next
 * assignment), one trailing "(...)" dropped, has 3 or more words and a describing word; and every word of the whole value,
 * the parentheses included, is all letters or all digits once its surrounding quotes and punctuation are set aside.
 */
function described(line: string): boolean {
  const value = line.trim();
  const rest = value.replace(/\([^()]*\)$/, "").trim();
  return rest.split(/\s+/).length >= 3 && DESCRIBING.test(rest) && value.split(/\s+/).every((word) => PLAIN_WORD.test(word));
}

/**
 * `secretLike` minus values that describe the secret ("password: stored in the test vault", "Password: 7 characters, letters
 * and digits"): what S4 and the draft flag use. Token shapes always count.
 */
export function credentialLike(value: string): boolean {
  if (TOKEN_SHAPES.some((pattern) => pattern.test(value))) return true;
  const matches = [...value.matchAll(ASSIGNMENTS)];
  // A value ends at its line's end or at the next assignment, which is judged on its own: linear on long lines.
  return matches.some((match, index) => !described(value.slice(match.index + match[0].length, matches[index + 1]?.index).split("\n", 1)[0]!));
}

const stepList = (numbers: number[]) => "steps " + numbers.join(", ");

const VAGUE = "works correctly|as expected|properly|successfully";
const VAGUE_ONE = new RegExp(`\\b(?:${VAGUE})\\b`, "i");
const VAGUE_ALL = new RegExp(`\\b(?:${VAGUE})\\b`, "gi");
const words = (value: string) => value.match(/[\p{L}\p{N}]+/gu)?.length ?? 0;

const SELECTOR = [
  /(?<!:)\/\/[A-Za-z]/, // XPath, not the slashes of a URL
  /\[@/,
  /(?:^|\s)[#.][A-Za-z_][\w-]*\s*>/,
  /\b(?:css|xpath)=/i,
  /\bx\s*=\s*\d+\s*,\s*y\s*=\s*\d+/i,
  /\(\s*\d+\s*,\s*\d+\s*\)/,
];

const QUOTED = /"([^"]{1,200})"|(?<![\p{L}\p{N}])'([^']{1,200})'(?![\p{L}\p{N}])|“([^”]{1,200})”|‘([^’]{1,200})’/gu;
const NUMBER = /\b\d+(?:[.,]\d+)?\b/g;

// A name of a secret just before a value ("password is "x"", "PIN 1234"): the value is masked even though it looks plain.
const SECRET_BEFORE =
  /(?<![A-Za-z])(?:password|passwd|pwd|passcode|pass|pin|secret|token|api[\s_-]?key|private[\s_-]?key|client[\s_-]?secret)(?![A-Za-z])[^\p{L}\p{N}]*(?:for\s+\S+\s+)?(?:(?:is|are|was)[^\p{L}\p{N}]*)?$/iu;
const CONTEXT = 30;
const MAX_VALUES = 200;
/** Duplicate candidates compared per case. */
export const MAX_COMPARED = 50;
/** Characters of requirement text B3 may scan for quoted values per case; beyond it B3 cannot decide and says so. */
const SCAN_BUDGET = 2_000_000;
const TOO_LONG = "requirement text too long to check";

interface Value {
  value: string;
  number: boolean;
  /** Looks like a credential, alone or with its 30 characters of context: never quoted back. */
  secret: boolean;
}

const sensitive = (value: string, before: string) => secretLike(value) || secretLike(before + value) || SECRET_BEFORE.test(before);

/** Numbers and quoted strings of one expected result. */
function expectedValues(expected: string): Value[] {
  const values: Value[] = [];
  const rest = expected.replace(QUOTED, (...args: Array<string | number | undefined>) => {
    const offset = args[args.length - 2] as number;
    const value = args.slice(1, 5).find((group) => group !== undefined) as string | undefined;
    if (value?.trim()) {
      const clean = value.replace(/\s+/g, " ").trim();
      values.push({ value: clean, number: false, secret: sensitive(clean, expected.slice(Math.max(0, offset - CONTEXT), offset)) });
    }
    return " ";
  });
  for (const match of rest.matchAll(NUMBER))
    values.push({ value: match[0], number: true, secret: SECRET_BEFORE.test(rest.slice(Math.max(0, match.index - CONTEXT), match.index)) });
  return values;
}

/** Index one normalised requirement text; the loader does this once per requirement and request. */
export const indexRequirement = (text: string): RequirementIndex => ({ text, numbers: new Set(text.match(NUMBER) ?? []) });

// Callers that give texts only (a proposal, a test) pay the indexing once per array.
const indexed = new WeakMap<string[], RequirementIndex[]>();

/**
 * The most similar item of `pool` at or above DUPLICATE_AT, the first of equals; null when none. C3 and the duplicate flag of
 * a proposal (TB-058c) share it.
 */
export function closest<T extends { bigrams: Set<string> }>(own: Set<string>, pool: T[]): { item: T; score: number } | null {
  // shortcut: at most MAX_COMPARED candidates, the closest in size first; more near-twins under one requirement need an index.
  let list = pool.filter((other) => couldMatch(own, other.bigrams));
  if (list.length > MAX_COMPARED) list = list.sort((x, y) => Math.abs(x.bigrams.size - own.size) - Math.abs(y.bigrams.size - own.size)).slice(0, MAX_COMPARED);
  let best: { item: T; score: number } | null = null;
  for (const item of list) {
    const score = similarity(own, item.bigrams, DUPLICATE_AT);
    if (score >= DUPLICATE_AT && score > (best?.score ?? 0)) best = { item, score };
  }
  return best;
}

/**
 * Up to MAX_COMPARED items of `sorted` (ascending bigram count) whose size can reach the duplicate level, the closest in size
 * first, found by binary search; `accept` leaves out the case itself or a later proposal.
 */
export function nearest<T extends { bigrams: Set<string> }>(sorted: T[], size: number, accept: (item: T) => boolean): T[] {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle]!.bigrams.size < size) low = middle + 1;
    else high = middle;
  }
  const smallest = Math.ceil((size * 2) / 3);
  const largest = Math.floor((size * 3) / 2);
  let left = low - 1;
  let right = low;
  const picked: T[] = [];
  while (picked.length < MAX_COMPARED) {
    const before = left >= 0 && sorted[left]!.bigrams.size >= smallest ? sorted[left]! : null;
    const after = right < sorted.length && sorted[right]!.bigrams.size <= largest ? sorted[right]! : null;
    if (!before && !after) break;
    const next = before && (!after || size - before.bigrams.size <= after.bigrams.size - size) ? sorted[left--]! : sorted[right++]!;
    if (accept(next)) picked.push(next);
  }
  return picked;
}

/** All catalogue checks for one case, in catalogue order. Pure: the same case and context give the same results. */
export function checkCase(c: CheckCase, ctx: CheckContext = NO_CONTEXT): Check[] {
  const out = new Map<CheckId, Check>();
  const set = (id: CheckId, outcome: CheckOutcome, hint?: string, extra: { steps?: number[]; label?: "secret-like" } = {}) => {
    const definition = CHECKS.find((item) => item.id === id)!;
    out.set(id, { ...definition, outcome, heuristic: outcome === "flag", label: extra.label ?? null, hint: hint ?? definition.title, steps: extra.steps ?? [] });
  };
  const steps = c.steps.map((step, index) => ({ ...step, number: index + 1 }));
  const unlinked = !anyFilled(c.requirementKeys);

  // S1
  if (!rule(1)(c)) set("S1", "not-met", "title or objective is empty");
  else {
    const problems: string[] = [];
    if (/\S\s+and\s+\S/i.test(c.title)) problems.push('title joins two objectives with "and"');
    if (c.title.trim().length < 10) problems.push("title is under 10 characters");
    if (problems.length) set("S1", "flag", problems.join("; "));
    else set("S1", "met");
  }

  // S2
  if (!steps.length) set("S2", "not-met", "no steps");
  else if (!rule(2)(c)) {
    const empty = steps.filter((step) => !filled(step.action) || !filled(step.expected)).map((step) => step.number);
    set("S2", "not-met", `${stepList(empty)}: action or expected result empty`, { steps: empty });
  } else set("S2", "met");

  // S3
  const vague = steps.filter((step) => VAGUE_ONE.test(step.expected) && words(step.expected.replace(VAGUE_ALL, " ")) < 4).map((step) => step.number);
  if (vague.length) set("S3", "flag", `${stepList(vague)}: expected result is not observable`, { steps: vague });
  else set("S3", "met");

  // S4: the hints name a line or step, never the value.
  if (!rule(4)(c)) set("S4", "not-met", "no test data and no step data");
  else {
    const named: string[] = [];
    const dataSteps: number[] = [];
    c.testData.forEach((line, index) => {
      if (credentialLike(line)) named.push(`test data line ${index + 1} looks like a credential`);
    });
    for (const step of steps)
      if (credentialLike(step.data ?? "")) {
        named.push(`step ${step.number} data looks like a credential`);
        dataSteps.push(step.number);
      }
    if (named.length) set("S4", "flag", named.join("; "), { label: "secret-like", steps: dataSteps });
    else set("S4", "met");
  }

  // S5
  if (!rule(5)(c)) {
    const missing = [statedPreconditions(c.preconditions).length ? "" : "preconditions", anyFilled(c.postconditions) ? "" : "postconditions"].filter(Boolean);
    set("S5", "not-met", missing.join(" and ") + " empty");
  } else set("S5", "met");

  // S6: a whole token equal to another case's key.
  const named = new Set<string>();
  for (const part of [...c.preconditions, ...steps.flatMap((step) => [step.action, step.expected, step.data ?? ""])])
    for (const token of part.match(/[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/g) ?? []) if (token !== c.key && ctx.otherCaseKeys.has(token)) named.add(token);
  if (named.size) set("S6", "flag", "names case " + [...named].join(", "));
  else set("S6", "met");

  // S7
  const long = steps.filter((step) => /[.!?]\s+\p{Lu}/u.test(step.action)).map((step) => step.number);
  const selectors = steps.filter((step) => SELECTOR.some((pattern) => pattern.test(`${step.action}\n${step.expected}\n${step.data ?? ""}`))).map((step) => step.number);
  if (long.length || selectors.length) {
    const parts = [long.length && `${stepList(long)}: more than one sentence`, selectors.length && `${stepList(selectors)}: selector or coordinate text`].filter(Boolean);
    set("S7", "flag", parts.join("; "), { steps: [...new Set([...long, ...selectors])].sort((a, b) => a - b) });
  } else set("S7", "met");

  // B1
  if (!rule(7)(c)) set("B1", "not-met", "no requirement or risk linked");
  else set("B1", "met");

  // B2: from the document versions' review flags and removals (TB-058d).
  if (unlinked) set("B2", "not-applicable", "no requirement linked");
  else if (ctx.requirementChanged === null) set("B2", "not-applicable", "requirement changes not recorded");
  else if (ctx.requirementChanged === "removed") set("B2", "not-met", "requirement removed from its document");
  else if (ctx.requirementChanged) set("B2", "not-met", "requirement changed since the case's last version");
  else set("B2", "met");

  // B3
  if (ctx.requirementTexts === null) set("B3", "not-applicable", "no requirement linked");
  else if (!ctx.requirementTexts.length) set("B3", "not-applicable", "requirement has no text");
  else {
    let indexes = ctx.requirementIndexes;
    if (!indexes) {
      indexes = indexed.get(ctx.requirementTexts);
      if (!indexes) indexed.set(ctx.requirementTexts, (indexes = ctx.requirementTexts.map(indexRequirement)));
    }
    const chars = indexes.reduce((sum, item) => sum + item.text.length, 0);
    // A quoted value is searched in every text; the budget bounds those scans however many requirements a case links.
    let quotedLeft = Math.floor(SCAN_BUDGET / Math.max(1, chars));
    let undecided = false;
    const missing: Array<{ item: Value; step: number }> = [];
    const known = new Map<string, boolean>(); // each distinct value is looked up once per case
    // The hint shows five values, so the scan stops there; MAX_VALUES bounds the lookups of a case whose values are all found.
    scan: for (const step of steps)
      for (const item of expectedValues(step.expected)) {
        const id = (item.number ? "n" : "s") + item.value;
        let found = known.get(id);
        if (found === undefined) {
          if (known.size >= MAX_VALUES) break scan;
          if (item.number) found = indexes.some((index) => index.numbers.has(item.value));
          else if (quotedLeft-- > 0) {
            const needle = normaliseText(item.value);
            found = indexes.some((index) => index.text.includes(needle));
          } else {
            undecided = true;
            continue;
          }
          known.set(id, found);
        }
        if (!found && !missing.some((other) => other.item.value === item.value && other.step === step.number)) missing.push({ item, step: step.number });
        if (missing.length >= 5) break scan;
      }
    if (!missing.length) {
      if (undecided) set("B3", "not-applicable", TOO_LONG);
      else set("B3", "met");
    } else {
      const quote = (item: Value) => (item.secret ? "[secret-like value]" : `"${item.value}"`);
      set("B3", "flag", "not in the requirement text: " + missing.map((entry) => `${quote(entry.item)} (step ${entry.step})`).join(", "), {
        steps: [...new Set(missing.map((entry) => entry.step))],
      });
    }
  }

  // F1-F4 (TB-061b): a stale entry (step above the step count, transition no longer in the flow) fails F1 and counts as unmapped.
  const flow = ctx.flow;
  if (!flow) for (const id of ["F1", "F2", "F3", "F4"] as const) set(id, "not-applicable", "no flow linked");
  else {
    const byId = new Map(flow.transitions.map((item) => [item.id, item]));
    const entries = [...flow.steps].sort((a, b) => a.step - b.step);
    const removed = entries.filter((entry) => !byId.has(entry.transitionId)).map((entry) => entry.step);
    const beyond = entries.filter((entry) => entry.step > steps.length).map((entry) => entry.step);
    const stale: string[] = [];
    if (flow.forVersion !== c.version) stale.push(`mapping written for v${flow.forVersion}, case is v${c.version}`);
    if (removed.length) stale.push("mapping names a removed transition");
    if (beyond.length) stale.push(`mapping names ${beyond.length === 1 ? "step " + beyond[0] : stepList(beyond)}, case has ${steps.length}`);
    if (stale.length) set("F1", "not-met", stale.join("; "), { steps: [...new Set([...removed, ...beyond])].sort((a, b) => a - b) });
    else set("F1", "met");

    const mapped = entries.filter((entry) => entry.step <= steps.length && byId.has(entry.transitionId)).map((entry) => ({ step: entry.step, ...byId.get(entry.transitionId)! }));
    const unmapped = steps.length - mapped.length;
    const suffix = unmapped > 0 ? `; ${unmapped} step${unmapped === 1 ? "" : "s"} not mapped` : "";
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    if (!mapped.length) for (const id of ["F2", "F3", "F4"] as const) set(id, "not-applicable", "no step mapped");
    else {
      const first = mapped[0]!;
      const last = mapped.at(-1)!;
      const met = (id: CheckId) => set(id, "met", CHECKS.find((item) => item.id === id)!.title + suffix);

      // F2: gaps of unmapped steps are allowed; each mapped transition starts where the previous mapped one ended.
      const broken = mapped.slice(1).flatMap((entry, index) => (same(mapped[index]!.to, entry.from) ? [] : [[mapped[index]!.step, entry.step] as const]));
      if (broken.length)
        set("F2", "not-met", `steps ${broken.map(([a, b]) => `${a} and ${b}`).join(", ")} do not chain` + suffix, {
          steps: [...new Set(broken.flat())].sort((a, b) => a - b),
        });
      else met("F2");

      // F3: the initial state, or a state reached from it over any transition.
      const initial = flow.states.find((state) => state.initial)?.name ?? "";
      const reached = new Set([initial.toLowerCase()]);
      for (const queue = [...reached]; queue.length; ) {
        const state = queue.shift()!;
        for (const item of flow.transitions) {
          const to = item.to.toLowerCase();
          if (item.from.toLowerCase() === state && !reached.has(to)) (reached.add(to), queue.push(to));
        }
      }
      if (reached.has(first.from.toLowerCase())) met("F3");
      else set("F3", "not-met", `step ${first.step} starts at "${first.from}", not reachable from "${initial}"` + suffix, { steps: [first.step] });

      // F4: the end state as a whole word of the postconditions, ignoring case ("Locked" is not in "Unlocked").
      const end = normaliseText(last.to).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`(?<![\\p{L}\\p{N}])${end}(?![\\p{L}\\p{N}])`, "u").test(normaliseText(c.postconditions.join("\n")))) met("F4");
      else set("F4", "not-met", `ends in "${last.to}", not in the postconditions` + suffix, { steps: [last.step] });
    }
  }

  // C3
  if (unlinked) set("C3", "not-applicable", "no requirement linked");
  else {
    const own = ctx.ownBigrams ?? caseBigrams(c);
    const best = closest(
      own,
      ctx.similar.filter((other) => other.key !== c.key),
    );
    if (best) set("C3", "not-met", `similar to ${best.item.key} (${Math.round(best.score * 100)}%)`);
    else set("C3", "met");
  }

  // A1
  if (c.executionType !== "automation_candidate" && c.executionType !== "automated") set("A1", "not-applicable", "not an automation case");
  else {
    const failing = (["S2", "S3", "S4", "S6", "S7"] as const).filter((id) => out.get(id)!.outcome !== "met");
    if (failing.length) set("A1", "not-met", "not met: " + failing.join(", "));
    else set("A1", "met");
  }

  return CHECKS.map((definition) => out.get(definition.id)!);
}

/** Whole percent of met over met, not met and flag; null when nothing applies. */
export function caseScore(results: Check[]): number | null {
  const counted = results.filter((item) => item.outcome !== "not-applicable");
  return counted.length ? Math.round((100 * counted.filter((item) => item.outcome === "met").length) / counted.length) : null;
}

export function groupScores(results: Check[]): Record<CheckGroup, number | null> {
  return Object.fromEntries(GROUPS.map((group) => [group, caseScore(results.filter((item) => item.group === group))])) as Record<CheckGroup, number | null>;
}

/** "Blocked" when a blocker check is not met. */
export const caseVerdict = (results: Check[]): "Blocked" | "Clear" =>
  results.some((item) => item.severity === "blocker" && item.outcome === "not-met") ? "Blocked" : "Clear";
