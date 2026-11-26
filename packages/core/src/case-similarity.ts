// How alike two cases are (TB-061, ADR 0046): Dice overlap of word bigrams. Browser-safe: no imports.

/** Two cases at or above this overlap count as duplicates. */
export const DUPLICATE_AT = 0.8;

const normalise = (parts: string[]) =>
  parts
    .join(" ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** Title plus each step's action and expected result, lower-cased, everything but letters and digits as one space. */
export function similarityText(c: { title: string; steps: Array<{ action: string; expected: string }> }): string {
  return normalise([c.title, ...c.steps.flatMap((step) => [step.action, step.expected])]);
}

/** Test data lines then each step's data, normalised like `similarityText`. */
export function dataText(c: { testData?: string[]; steps: Array<{ data?: string }> }): string {
  return normalise([...(c.testData ?? []), ...c.steps.map((step) => step.data ?? "")]);
}

/** FNV-1a, 32 bits, as 8 hex digits. */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, "0");
}

/**
 * The bigrams duplicates are measured on (TB-067): those of `similarityText`, each prefixed by a hash of `dataText`, so two
 * cases with different data share no gram and score 0; no prefix when the case has no data.
 */
export function caseBigrams(c: { title: string; testData?: string[]; steps: Array<{ action: string; expected: string; data?: string }> }): Set<string> {
  const grams = bigrams(similarityText(c));
  const data = dataText(c);
  if (!data) return grams;
  const prefix = fnv1a(data) + "|";
  return new Set([...grams].map((gram) => prefix + gram));
}

/** `caseBigrams` of a stored case from its title and its `steps` and `test_data` JSON columns. */
export const storedCaseBigrams = (title: string, steps: string, testData: string | null) =>
  caseBigrams({ title, steps: JSON.parse(steps), testData: JSON.parse(testData || "[]") });

/** The first words that count: a case longer than this is compared by its start. */
const MAX_WORDS = 600;

/** Word bigrams; a text of one word is its own single item, an empty text has none. */
export function bigrams(text: string): Set<string> {
  const words = text.split(" ", MAX_WORDS).filter(Boolean);
  if (words.length === 1) return new Set(words);
  const grams = new Set<string>();
  for (let index = 0; index + 1 < words.length; index++) grams.add(words[index] + " " + words[index + 1]);
  return grams;
}

/** Sizes alone rule out a Dice of 0.8 or more when the smaller set is under two thirds of the larger. */
export const couldMatch = (a: Set<string>, b: Set<string>) => Math.min(a.size, b.size) * 3 >= Math.max(a.size, b.size) * 2;

/**
 * Dice coefficient, 0 to 1; 0 when either side is empty. With `floor` the count stops as soon as the score cannot reach it
 * and answers 0 then: the exact value is only needed from `floor` upward.
 */
export function similarity(a: Set<string>, b: Set<string>, floor = 0): number {
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  const need = Math.ceil((floor * (a.size + b.size)) / 2 - 1e-9);
  let shared = 0;
  let left = small.size;
  for (const gram of small) {
    if (large.has(gram)) shared++;
    if (shared + --left < need) return 0;
  }
  return (2 * shared) / (a.size + b.size);
}
