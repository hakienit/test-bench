import { afterEach, describe, expect, it, vi } from "vitest";
import { readPref, writePref } from "./storage";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("browser preferences", () => {
  it("reads back what it wrote", () => {
    writePref("test-bench-x", "a");
    expect(readPref("test-bench-x")).toBe("a");
    writePref("test-bench-x", null);
    expect(readPref("test-bench-x")).toBeNull();
  });

  it("blocked storage: the written value is read back from memory, and removed again", () => {
    // Only writes throw (a full or read-only store): reads still work and must not hide the memory value.
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    writePref("test-bench-y", "kept");
    expect(readPref("test-bench-y")).toBe("kept");
    writePref("test-bench-y", null);
    expect(readPref("test-bench-y")).toBeNull();
  });

  it("a later successful write replaces the memory value", () => {
    const set = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new Error("blocked");
    });
    writePref("test-bench-z", "memory");
    set.mockRestore();
    writePref("test-bench-z", "stored");
    expect(localStorage.getItem("test-bench-z")).toBe("stored");
    expect(readPref("test-bench-z")).toBe("stored");
  });
});
