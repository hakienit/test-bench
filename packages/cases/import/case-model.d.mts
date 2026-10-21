export interface CanonicalCase {
  id: string;
  module: string;
  title: string;
  category: string;
  priority: string;
  preconditions: string[];
  steps: Array<{ action: string; expected: string }>;
  tags: string[];
}
export const CASE_HEADERS: readonly string[];
export const LIMITS: Readonly<Record<string, number>>;
export function normalizeCases(payload: unknown): { schemaVersion: 1; cases: CanonicalCase[] };
export function rowsFromCases(cases: CanonicalCase[]): string[][];
