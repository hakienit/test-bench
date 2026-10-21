import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Switches used by Test Bench's runner tests: SAMPLE_FAIL, SAMPLE_SLOW, SAMPLE_LEAK.
describe("sum", () => {
  it("SUM01 adds two numbers", () => {
    expect(1 + 2).toBe(3);
  });

  it("SUM02 fails on request", () => {
    expect(process.env.SAMPLE_FAIL === "1" ? 1 : 3).toBe(3);
  });

  it("SUM03 waits on request", async () => {
    if (process.env.SAMPLE_SLOW === "1") await new Promise((done) => setTimeout(done, 60_000));
  }, 120_000);
});

describe("secrets", () => {
  it("ENV01 receives variable and file secrets", () => {
    if (!process.env.SAMPLE_TOKEN) return;
    expect(process.env.SAMPLE_TOKEN.length).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(process.env.SAMPLE_KEY_FILE, "utf8")).ok).toBe(true);
  });

  it("ENV02 leaks the secret in a failure message on request", () => {
    if (process.env.SAMPLE_LEAK === "1") expect(process.env.SAMPLE_TOKEN).toBe("something else");
  });
});
