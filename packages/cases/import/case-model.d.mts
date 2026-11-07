export interface AutomationLinkInput {
  specFile: string;
  testTitle: string;
  commit: string | null;
  forVersion?: number;
}
export interface CanonicalCase {
  id: string;
  module: string;
  title: string;
  category: string;
  priority: string;
  preconditions: string[];
  steps: Array<{ action: string; expected: string; data?: string }>;
  tags: string[];
  /** Schema 2 keys (ADR 0030): absent in a v1 case, so an existing case keeps its own; all present in a v2 case. */
  owner?: string;
  status?: string;
  requirementKeys?: string[];
  riskKeys?: string[];
  objective?: string;
  testData?: string[];
  postconditions?: string[];
  executionType?: string;
  /** A number, null, or the text a CSV cell held (core refuses it with the case key). */
  estimateMinutes?: number | string | null;
  automation?: AutomationLinkInput | null;
}
export const CASE_HEADERS: readonly string[];
export const CASE_HEADERS_V1: readonly string[];
export const LIMITS: Readonly<Record<string, number>>;
export function normalizeCases(payload: unknown): { schemaVersion: 1 | 2; cases: CanonicalCase[] };
export function rowsFromCases(cases: CanonicalCase[]): string[][];
