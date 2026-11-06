import { describe, expect, it } from "vitest";
import { ApiError, errorMessage, HOSTED_MESSAGES, HOSTED_RUN_ERRORS, MESSAGES, RUN_ERRORS } from "./api";

// TB-044 F1: a local instance has no VM, so the repository-not-ready texts must not send a tester there.

describe("repository-not-ready wording", () => {
  const refused = new ApiError(409, "repository-not-ready");

  it("F1: local, a refused run start reads the clone wording and never mentions the VM", () => {
    const text = errorMessage(refused);
    expect(text).toBe(errorMessage(refused, false));
    expect(text).toContain("clon");
    expect(text).toContain("Repositories tab");
    expect(text).not.toMatch(/\bVM\b/);
    expect(MESSAGES["repository-not-ready"]).not.toMatch(/\bVM\b/);
  });

  it("F1: hosted keeps its VM wording for the same code", () => {
    const text = errorMessage(refused, true);
    expect(text).toContain("VM");
    expect(text).toContain("Repositories tab");
    expect(text).toBe(HOSTED_MESSAGES["repository-not-ready"]);
    expect(text).not.toBe(errorMessage(refused));
  });

  it("F1: the hosted flag changes nothing for a code without a hosted text", () => {
    for (const code of ["repository-busy", "git-not-found", "folder-in-use"]) {
      expect(errorMessage(new ApiError(409, code), true)).toBe(errorMessage(new ApiError(409, code)));
      expect(HOSTED_MESSAGES[code]).toBeUndefined();
    }
    expect(errorMessage(new ApiError(500, "some-new-code"), true)).toBe("The request failed (some-new-code).");
    expect(errorMessage(new Error("boom"), true)).toBe("The server cannot be reached.");
  });

  it("F1: a run that ended repository-not-ready: the local text has no VM, the hosted override has", () => {
    expect(RUN_ERRORS["repository-not-ready"]).not.toMatch(/\bVM\b/);
    expect(RUN_ERRORS["repository-not-ready"]).toContain("Repositories tab");
    expect(HOSTED_RUN_ERRORS["repository-not-ready"]).toContain("VM");
    expect(HOSTED_RUN_ERRORS["repository-not-ready"]).toContain("Repositories tab");
  });
});
