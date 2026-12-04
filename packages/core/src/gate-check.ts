// Release gate shapes (TB-073, ADR 0057) without imports, so the browser bundle and the reports model can share them.

export interface GateRules {
  /** Blocking failures (not under active quarantine) allowed. */
  maxFailed: number;
  /** Lowest pass rate in percent, one decimal; null: off. */
  minPassRate: number | null;
  /** Cases that passed only on a retry allowed; null: off. */
  maxFlaky: number | null;
  /** The run must record an environment (ADR 0055). */
  requireEnvironment: boolean;
  // Performance budgets (TB-077, ADR 0061): present only when on; they apply to Lighthouse runs.
  /** Worst largest contentful paint over the run's URLs, ms. */
  maxLcpMs?: number;
  /** Worst total blocking time, ms. */
  maxTbtMs?: number;
  /** Worst cumulative layout shift, at most 3 decimals. */
  maxCls?: number;
  /** Lowest performance score, 0-100. */
  minPerformanceScore?: number;
  /** Load thresholds (TB-082, ADR 0066): present only when on; a run with a load summary breaches none of them. */
  loadThresholds?: true;
  /** Open high findings (TB-081, ADR 0069): present only when on; the project's register holds no open high or critical finding. */
  noOpenHighFindings?: true;
  /** New serious accessibility violations (TB-080, ADR 0070): present only when on, 0 included; 0-100,000 over a run's scans. */
  maxNewSerious?: number;
}

export interface GateCheck {
  rule: "completed" | "maxFailed" | "minPassRate" | "maxFlaky" | "requireEnvironment" | "maxLcpMs" | "maxTbtMs" | "maxCls" | "minPerformanceScore" | "loadThresholds" | "noOpenHighFindings" | "maxNewSerious";
  limit: number | boolean | null;
  actual: number | string | null;
  met: boolean;
}
