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
}

export interface GateCheck {
  rule: "completed" | "maxFailed" | "minPassRate" | "maxFlaky" | "requireEnvironment";
  limit: number | boolean | null;
  actual: number | string | null;
  met: boolean;
}
