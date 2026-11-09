import { describe, expect, it } from "vitest";
import type { Environment } from "../api";
import type { BrowserEvent } from "../api-browser";
import { addressError, capturesMark, eligibleEnvironments, eventMessage, newEvents, preselect, viewBounds } from "./manual-browser";

const env = (id: string, manualBrowser: boolean | undefined, production: boolean | undefined): Environment => ({ id, projectId: "p", name: id, manualBrowser, production });
const event = (seq: number, kind: BrowserEvent["kind"], origin: string | null = null): BrowserEvent => ({ seq, kind, origin, at: "2026-11-09T00:00:00Z" });

describe("TB-053 manual browser logic", () => {
  it("lists only environments with the switch on that are not production (4)", () => {
    const all = [env("a", true, false), env("b", false, false), env("c", true, true), env("d", undefined, undefined)];
    expect(eligibleEnvironments(all).map((item) => item.id)).toEqual(["a"]);
  });

  it("preselects the cycle's environment only when it is eligible (5, 6)", () => {
    const eligible = eligibleEnvironments([env("a", true, false), env("b", true, false)]);
    expect(preselect(eligible, "b")).toBe("b");
    expect(preselect(eligible, "gone")).toBeNull();
    expect(preselect(eligible, null)).toBeNull();
    expect(preselect([], "a")).toBeNull();
  });

  it("captures a passed, failed or blocked mark and nothing else (22, 23)", () => {
    expect((["passed", "failed", "blocked", "skipped", "untested"] as const).map(capturesMark)).toEqual([true, true, true, false, false]);
  });

  it("words each blocked attempt (9, 11, 13)", () => {
    expect(eventMessage(event(1, "window"))).toBe("Blocked: new window");
    expect(eventMessage(event(2, "download"))).toBe("Blocked: download");
    expect(eventMessage(event(3, "origin", "https://idp.example.com"))).toBe("Blocked: https://idp.example.com");
    expect(eventMessage(event(4, "origin", null))).toBe("Blocked: a link to a non-web address");
  });

  it("shows each event once, oldest first", () => {
    const events = [event(5, "download"), event(3, "window"), event(4, "window")];
    expect(newEvents(events, 3).map((item) => item.seq)).toEqual([4, 5]);
    expect(newEvents(events, 5)).toEqual([]);
  });

  it("sends the part of the reserved rectangle that is on screen, as integers", () => {
    const viewport = { width: 1000, height: 700 };
    expect(viewBounds({ left: 300.4, top: 80.6, width: 400, height: 300 }, viewport)).toEqual({ x: 300, y: 81, width: 400, height: 300 });
    expect(viewBounds({ left: 600, top: -50, width: 600, height: 300 }, viewport)).toEqual({ x: 600, y: 0, width: 400, height: 250 });
    expect(viewBounds({ left: 0, top: 800, width: 400, height: 300 }, viewport)).toBeNull();
  });

  it("accepts only a full http or https address (15)", () => {
    expect(addressError("https://staging.example.com/login?x=1")).toBeUndefined();
    expect(addressError("http://localhost:3000")).toBeUndefined();
    for (const bad of ["", "staging.example.com", "javascript:alert(1)", "file:///etc/passwd", "ftp://example.com", "https://" + "a".repeat(2000)]) expect(addressError(bad), bad).toBe("invalid-url");
  });
});
