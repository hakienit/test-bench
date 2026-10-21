import { describe, expect, it } from "vitest";
import type { Run } from "../api";
import { csv, dailyRates } from "./history";

const run = (createdAt: string, status: Run["status"], passed: number, total: number, flaky = 0) =>
  ({ id: "RUN-" + createdAt, label: 'Unit, "fast"', status, createdAt, passed, total, flaky, failed: total - passed, skipped: 0, durationMs: 1 }) as Run;

describe("history", () => {
  it("sums finished runs per day and marks bad and flaky-heavy days", () => {
    const rates = dailyRates([
      run("2026-10-02T09:00:00Z", "passed", 10, 10, 4),
      run("2026-10-01T09:00:00Z", "failed", 7, 10),
      run("2026-10-01T10:00:00Z", "passed", 10, 10),
      run("2026-10-01T11:00:00Z", "cancelled", 0, 10),
    ]);
    expect(rates.map((rate) => [rate.date, rate.passed, rate.total, rate.tone])).toEqual([
      ["2026-10-01", 17, 20, "passed"],
      ["2026-10-02", 10, 10, "flaky"],
    ]);
    expect(dailyRates([run("2026-10-03T00:00:00Z", "failed", 1, 2)])[0]!.tone).toBe("failed");
  });

  it("quotes CSV cells with commas and quotes", () => {
    expect(csv([run("2026-10-01T09:00:00Z", "passed", 1, 1)]).split("\n")[1]).toContain('"Unit, ""fast"""');
    const formula = { ...run("2026-10-01T09:00:00Z", "passed", 1, 1), label: "=HYPERLINK(1)" };
    expect(csv([formula]).split("\n")[1]).toContain(",'=HYPERLINK(1),");
  });
});
