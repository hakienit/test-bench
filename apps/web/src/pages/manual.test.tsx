import { describe, expect, it } from "vitest";
import { caseStatus } from "./manual";

const steps = (...statuses: string[]) => statuses.map((status) => ({ status: status as never, actual: "" }));

describe("caseStatus", () => {
  it("fails on any failed step, then blocks, and passes only when every step is done", () => {
    expect(caseStatus(steps("passed", "failed", "blocked"), 3)).toBe("failed");
    expect(caseStatus(steps("passed", "blocked", "untested"), 3)).toBe("blocked");
    expect(caseStatus(steps("passed", "untested"), 2)).toBe("untested");
    expect(caseStatus(steps("passed", "skipped"), 2)).toBe("passed");
    expect(caseStatus(steps("skipped", "skipped"), 2)).toBe("skipped");
  });
});
