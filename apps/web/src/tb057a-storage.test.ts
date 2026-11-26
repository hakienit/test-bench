import { afterEach, describe, expect, it, vi } from "vitest";
import { readPref, writePref } from "./storage";

// TB-057 criterion 20 and the review fix: a value that storage refused to take (quota, blocked) is read back from memory,
// and a later write that succeeds goes back to storage and drops the memory copy.

afterEach(() => {
  vi.restoreAllMocks();
  writePref("tb057-key", null);
  localStorage.clear();
});

describe("preferences when storage refuses a write", () => {
  it("a quota failure on setItem keeps the value in memory and readPref returns it", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    writePref("tb057-key", "hidden");
    expect(readPref("tb057-key")).toBe("hidden");
    vi.restoreAllMocks();
    expect(localStorage.getItem("tb057-key"), "nothing reached storage").toBeNull();
    expect(readPref("tb057-key"), "memory still answers").toBe("hidden");
  });

  it("a later write that succeeds goes to storage and replaces the memory copy; removing it removes both", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    writePref("tb057-key", "old");
    writePref("tb057-key", "new");
    expect(localStorage.getItem("tb057-key")).toBe("new");
    expect(readPref("tb057-key")).toBe("new");
    writePref("tb057-key", null);
    expect(readPref("tb057-key")).toBeNull();
    expect(localStorage.getItem("tb057-key")).toBeNull();
  });

  it("blocked reads and writes: the value lives in memory for the session, and null clears it", () => {
    for (const method of ["getItem", "setItem", "removeItem"] as const)
      vi.spyOn(Storage.prototype, method).mockImplementation(() => {
        throw new DOMException("blocked", "SecurityError");
      });
    writePref("tb057-key", "x");
    expect(readPref("tb057-key")).toBe("x");
    writePref("tb057-key", null);
    expect(readPref("tb057-key")).toBeNull();
  });

  it("with working storage a value is plainly stored and read", () => {
    writePref("tb057-key", "v");
    expect(localStorage.getItem("tb057-key")).toBe("v");
    expect(readPref("tb057-key")).toBe("v");
  });
});
